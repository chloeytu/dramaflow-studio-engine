import {
  createHash,
  randomUUID,
} from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFile, spawn } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type {
  GenerationTask,
  RoughCutAxisCorrection,
  RoughCutBatch,
  RoughCutEditSegment,
  RoughCutMissingEpisode,
  RoughCutSettings,
} from "../shared/types.js";
import { APP_DATA_DIR, now } from "./config.js";
import { DramaDatabase } from "./database.js";
import { events, type DramaEvent } from "./events.js";
import { inspectVideoFile } from "./files.js";
import { assertJianyingEditorClosed } from "./jianying-process-gate.js";
import { installStagedJianyingDraftAtomically } from "./jianying-atomic-install.js";
import { validateConcatFullClipsStaging, type ConcatFullClipsStagingExpectation } from
  "./auto-edit-staging-validator.js";
import type { SubtitleEraseCoordinator } from "./subtitle-erasure.js";
import { buildRoughCutExecutionPolicy, type RoughCutExecutionPolicy } from "./rough-cut-routing.js";
import { capCutMateUvExecutableFromIdentity, captureCapCutMateExecutionIdentity,
  compareAutoEditExecutionIdentities, resolvePinnedCapCutMateUvExecutable } from
  "./auto-edit-execution-identity.js";

const execFileAsync = promisify(execFile);
export const CAPCUT_MATE_TAG = "v8.0.70";
export const CAPCUT_MATE_COMMIT = "3c7755fc6cbe1c36b649d0fee11a300adb96a66b";
export const ROUGH_CUT_ANALYZER_VERSION = "concat-full-clips-v2-atomic-preinstall";
const BUILD_DEBOUNCE_MS = 3_000;
const DEFERRED_RETRY_MS = 30_000;

export function capCutMateUvEnvironment(extra: Partial<NodeJS.ProcessEnv> = {}) {
  const uvCacheDir = resolve(extra.UV_CACHE_DIR?.trim() || process.env.UV_CACHE_DIR?.trim() ||
    join(process.cwd(), "build", "auto-edit-runtime", "uv-cache"));
  mkdirSync(uvCacheDir, { recursive: true });
  return { ...process.env, ...extra, UV_CACHE_DIR: uvCacheDir };
}

class RoughCutDeferredError extends Error {}

export interface VideoProbe {
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
  videoDurationSec: number;
  audioDurationSec: number | null;
  avDurationDeltaSec: number;
  averageFrameRate: number;
  blackRanges: Array<[number, number]>;
  freezeRanges: Array<[number, number]>;
}

export interface TrimDecision {
  keepStartSec: number;
  keepEndSec: number;
  confidence: number;
  reasons: string[];
  manualReview: boolean;
  source: "full" | "local" | "vision" | "manual";
  visionInputTokens?: number;
  visionOutputTokens?: number;
  visionFailed?: boolean;
}

export interface RoughCutManifestItem {
  taskId: string;
  episodeNumber: number;
  shotNumber: number;
  sourcePath: string;
  originalSourcePath: string;
  subtitleEraseJobId: string | null;
  subtitleErased: boolean;
  checksum: string;
  sourceChecksum: string;
  sourceDurationUs: number;
  sourceDurationSec: number;
  keepStartSec: number;
  keepEndSec: number;
  speed: 1;
  confidence: number;
  reasons: string[];
  manualReview: boolean;
  axisReviewStatus: "not_reviewed" | "confirmed";
  axisCorrections: RoughCutAxisCorrection[];
  editSegments: RoughCutEditSegment[];
  analyzerKey: string;
  timelineStartSec: number;
  timelineEndSec: number;
  visualScale?: number;
  transformX?: number;
  transformY?: number;
  rotation?: number;
}

export interface RoughCutManifest {
  schemaVersion: "dramaflow-rough-cut/v8";
  generatedAt: string;
  projectId: string;
  projectName: string;
  episodeNumber: number;
  batchStart: number;
  batchEnd: number;
  draftName: string;
  width: 1080;
  height: 1920;
  fps: 30;
  assemblyMode: "concat_full_clips";
  captionTransformY: -0.6;
  captionMaxCharacters?: number;
  captions?: Array<{ text: string; startSec: number; endSec: number }>;
  writerDurationProbeReceiptPath: string;
  completedEpisodes: number[];
  executionPolicy: RoughCutExecutionPolicy;
  axisContinuityPolicy: {
    reviewMode: "codex_desktop";
    applyConfirmedCorrectionsOnly: true;
    preserveAudioAndDuration: true;
  };
  items: RoughCutManifestItem[];
}

function safeDraftName(name: string) {
  return name.replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 120) || "DramaFlow";
}

export function roughCutRange(episodeNumber: number, groupSize = 1) {
  const batchStart = Math.floor((episodeNumber - 1) / groupSize) * groupSize + 1;
  return { batchStart, batchEnd: batchStart + groupSize - 1 };
}

export function roughCutDraftName(projectName: string, batchStart: number, batchEnd: number) {
  const episodePrefix = `EP${String(batchStart).padStart(3, "0")}`;
  if (batchEnd !== batchStart) {
    return `${episodePrefix}-${String(batchEnd).padStart(3, "0")}_${safeDraftName(projectName)}_历史批次_禁止自动安装`;
  }
  return `${episodePrefix}_${safeDraftName(projectName)}_自动粗剪`;
}

/**
 * Compatibility boundary for callers of the retired axis-correction helper.
 * Automatic rough cuts are join-only, so this function may only describe one
 * complete, unmodified source interval.
 */
export function buildRoughCutEditSegments(
  keepStartSec: number,
  keepEndSec: number,
  corrections: RoughCutAxisCorrection[] = [],
  _fps = 30,
): RoughCutEditSegment[] {
  if (!Number.isFinite(keepStartSec) || keepStartSec !== 0 ||
    !Number.isFinite(keepEndSec) || keepEndSec <= 0) {
    throw new Error("自动粗剪只允许从源时间 0 到完整 writer EOF");
  }
  if (corrections.length) {
    throw new Error("concat_full_clips 禁止为越轴修复拆分或镜像视频；只能记录人工复检诊断");
  }
  return [{ sourceStartSec: 0, sourceEndSec: keepEndSec, speed: 1,
    mirrorHorizontal: false, reasons: [] }];
}

export function normalizeTrimDecision(
  durationSec: number,
  candidate?: Partial<TrimDecision> | null,
): TrimDecision {
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error("自动粗剪素材时长无效");
  const confidence = Number(candidate?.confidence ?? 0);
  const diagnosticReasons = candidate?.reasons?.filter(Boolean) ?? [];
  return {
    keepStartSec: 0,
    keepEndSec: durationSec,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    reasons: diagnosticReasons.length
      ? [...diagnosticReasons, "诊断仅供版本/片尾卡复核；自动草稿仍保留完整源，不裁切、不变速"]
      : ["自动草稿固定保留完整源，不裁切、不变速"],
    manualReview: Boolean(candidate?.manualReview),
    source: "full",
    ...(candidate?.visionInputTokens !== undefined ? { visionInputTokens: candidate.visionInputTokens } : {}),
    ...(candidate?.visionOutputTokens !== undefined ? { visionOutputTokens: candidate.visionOutputTokens } : {}),
    ...(candidate?.visionFailed !== undefined ? { visionFailed: candidate.visionFailed } : {}),
  };
}

async function fileSha256(path: string) {
  const hash = createHash("sha256");
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolvePromise);
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

function finiteNumber(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} 必须是有限数值`);
  return value;
}

export function buildRoughCutStagingExpectation(
  manifest: RoughCutManifest,
): ConcatFullClipsStagingExpectation {
  if (manifest.schemaVersion !== "dramaflow-rough-cut/v8" ||
    manifest.assemblyMode !== "concat_full_clips") {
    throw new Error("新剪映草稿安装前验收只接受 concat_full_clips v8 清单");
  }
  if (manifest.captionTransformY !== -0.6) {
    throw new Error("旧自动粗剪字幕必须使用剪映识别字幕系统默认 transform_y=-0.6");
  }
  const sourceVolume = 1;
  let timelineStartUs = 0;
  const clips = manifest.items.map((item, index) => {
    if (!Number.isSafeInteger(item.sourceDurationUs) || item.sourceDurationUs <= 0) {
      throw new Error(`旧自动粗剪第 ${index + 1} 个视频缺少正整数 writer EOF`);
    }
    const durationUs = item.sourceDurationUs;
    const expectation = {
      sourcePath: item.sourcePath,
      durationUs,
      timelineStartUs,
      sourceVolume,
      scale: finiteNumber(item.visualScale ?? 1, `第 ${index + 1} 个视频 scale`),
      transformX: finiteNumber(item.transformX ?? 0, `第 ${index + 1} 个视频 transformX`),
      transformY: finiteNumber(item.transformY ?? 0, `第 ${index + 1} 个视频 transformY`),
      rotation: finiteNumber(item.rotation ?? 0, `第 ${index + 1} 个视频 rotation`),
    };
    timelineStartUs += durationUs;
    return expectation;
  });
  if (!clips.length) throw new Error("旧自动粗剪清单没有完整视频片段");
  const captions = (manifest.captions ?? []).map((cue, index) => {
    const startUs = Math.round(finiteNumber(cue.startSec, `第 ${index + 1} 条字幕开始时间`) * 1_000_000);
    const endUs = Math.round(finiteNumber(cue.endSec, `第 ${index + 1} 条字幕结束时间`) * 1_000_000);
    if (startUs < 0 || endUs <= startUs || endUs > timelineStartUs) {
      throw new Error(`旧自动粗剪第 ${index + 1} 条字幕越过完整视频时间线`);
    }
    return { text: cue.text, startUs, durationUs: endUs - startUs,
      transformY: -0.6, maxCharacters: manifest.captionMaxCharacters ?? 11 };
  });
  return { fps: manifest.fps, durationUs: timelineStartUs, clips, captions, audioTracks: [] };
}

async function validateRoughCutManifestSourceSnapshots(manifest: RoughCutManifest) {
  const subjects = manifest.items.map((item, index) => ({ path: item.sourcePath,
    checksum: item.sourceChecksum, label: `视频 ${index + 1}` }));
  const files = [];
  for (const subject of subjects) {
    const path = resolve(subject.path);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`${subject.label}源文件不存在：${path}`);
    const before = statSync(path);
    const checksum = await fileSha256(path);
    const after = statSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs) throw new Error(`${subject.label}在安装前哈希期间发生变化`);
    if (!/^[a-f0-9]{64}$/u.test(subject.checksum) || checksum !== subject.checksum) {
      throw new Error(`${subject.label}内容指纹与 v7 准入清单不一致`);
    }
    files.push({ label: subject.label, path, realPath: realpathSync(path), size: after.size,
      modifiedAtMs: after.mtimeMs, checksum });
  }
  return { schemaVersion: "dramaflow-legacy-rough-cut-source-snapshot/v1", unchanged: true, files };
}

function parseRanges(text: string, prefix: "black" | "freeze") {
  const starts = [...text.matchAll(new RegExp(`${prefix}_start:([0-9.]+)`, "g"))]
    .map((match) => Number(match[1]));
  const ends = [...text.matchAll(new RegExp(`${prefix}_end:([0-9.]+)`, "g"))]
    .map((match) => Number(match[1]));
  return starts.slice(0, ends.length).map((start, index) => [start, ends[index]] as [number, number]);
}

export async function probeVideo(path: string): Promise<VideoProbe> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height,duration,avg_frame_rate",
    "-of", "json", path,
  ], { maxBuffer: 4 * 1024 * 1024 });
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string; avg_frame_rate?: string }>;
  };
  const durationSec = Number(parsed.format?.duration ?? 0);
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  const audio = parsed.streams?.find((stream) => stream.codec_type === "audio");
  if (!durationSec || !video) throw new Error(`无法读取视频时长或画面流：${basename(path)}`);
  let diagnostics = "";
  try {
    const result = await execFileAsync("ffmpeg", [
      "-hide_banner", "-nostdin", "-xerror", "-i", path,
      "-vf", "blackdetect=d=0.2:pix_th=0.10,freezedetect=n=0.003:d=0.5",
      "-an", "-f", "null", "-",
    ], { maxBuffer: 16 * 1024 * 1024 });
    diagnostics = result.stderr;
  } catch (error) {
    throw new Error(`视频无法完整解码：${basename(path)}（${error instanceof Error ? error.message : String(error)}）`);
  }
  return {
    durationSec,
    width: Number(video.width ?? 0),
    height: Number(video.height ?? 0),
    hasAudio: Boolean(audio),
    videoDurationSec: Number(video.duration ?? durationSec) || durationSec,
    audioDurationSec: audio ? (Number(audio.duration ?? durationSec) || durationSec) : null,
    avDurationDeltaSec: audio ? Math.abs((Number(video.duration ?? durationSec) || durationSec) - (Number(audio.duration ?? durationSec) || durationSec)) : 0,
    averageFrameRate: (() => {
      const [numerator, denominator] = String(video.avg_frame_rate ?? "0/1").split("/").map(Number);
      return denominator ? numerator / denominator : 0;
    })(),
    blackRanges: parseRanges(diagnostics, "black"),
    freezeRanges: parseRanges(diagnostics, "freeze"),
  };
}

export function localTrimCandidate(probe: VideoProbe): TrimDecision | null {
  let start = 0;
  let end = probe.durationSec;
  const reasons: string[] = [];
  let manualReview = false;
  if (probe.avDurationDeltaSec > 0.5) {
    reasons.push(`音视频时长相差 ${probe.avDurationDeltaSec.toFixed(2)} 秒`);
    manualReview = true;
  }
  for (const [from, to] of probe.blackRanges) {
    if (from <= 0.15 && to <= 2.75) {
      start = Math.max(start, to);
      reasons.push(`片头黑帧至 ${to.toFixed(2)} 秒`);
    }
    if (to >= probe.durationSec - 0.15 && from >= probe.durationSec - 2.75) {
      end = Math.min(end, from);
      reasons.push(`片尾黑帧自 ${from.toFixed(2)} 秒`);
    }
  }
  for (const [from, to] of probe.freezeRanges) {
    if (from <= 0.15 && to <= 2.75) {
      start = Math.max(start, to);
      reasons.push(`片头冻结至 ${to.toFixed(2)} 秒`);
    }
    if (to >= probe.durationSec - 0.15 && from >= probe.durationSec - 2.75) {
      end = Math.min(end, from);
      reasons.push(`片尾冻结自 ${from.toFixed(2)} 秒`);
    }
  }
  if (!reasons.length) return null;
  return normalizeTrimDecision(probe.durationSec, {
    keepStartSec: start,
    keepEndSec: end,
    confidence: 0.95,
    reasons,
    manualReview,
    source: "local",
  });
}

function defaultDraftRoot() {
  return join(homedir(), "Movies", "JianyingPro", "User Data", "Projects", "com.lveditor.draft");
}

function directoryFingerprint(root: string) {
  if (!existsSync(root)) return null;
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".backup" || entry.name === "draft_cover.jpg") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && statSync(path).size <= 32 * 1024 * 1024) files.push(path);
    }
  };
  visit(root);
  const hash = createHash("sha256");
  for (const path of files.sort()) {
    hash.update(path.slice(root.length));
    hash.update(readFileSync(path));
  }
  return hash.digest("hex");
}

function batchTasks(database: DramaDatabase, projectId: string, start: number, end: number) {
  return database.listTasks(
    "WHERE t.project_id = ? AND e.number >= ? AND e.number <= ? AND (t.scope_id IS NULL OR scope.kind = 'formal')",
    [projectId, start, end],
  );
}

export function chooseLatestDownloaded(tasks: GenerationTask[]) {
  const latest = new Map<string, GenerationTask>();
  for (const task of tasks) {
    if (!task.outputPath || !existsSync(task.outputPath)) continue;
    const key = `${task.episodeNumber}:${task.shotNumber}`;
    const current = latest.get(key);
    if (!current || task.version > current.version ||
      (task.version === current.version && task.updatedAt > current.updatedAt)) latest.set(key, task);
  }
  return latest;
}

export async function chooseLatestValidDownloaded(
  tasks: GenerationTask[],
  validate: (task: GenerationTask) => Promise<boolean> = async (task) => {
    if (!task.outputPath || !existsSync(task.outputPath)) return false;
    try {
      await inspectVideoFile(task.outputPath);
      const probe = await probeVideo(task.outputPath);
      return probe.durationSec > 0;
    } catch {
      return false;
    }
  },
) {
  const grouped = new Map<string, GenerationTask[]>();
  for (const task of tasks) {
    const key = `${task.episodeNumber}:${task.shotNumber}`;
    grouped.set(key, [...(grouped.get(key) ?? []), task]);
  }
  const latest = new Map<string, GenerationTask>();
  for (const [key, candidates] of grouped) {
    candidates.sort((left, right) => right.version - left.version || right.updatedAt.localeCompare(left.updatedAt));
    for (const candidate of candidates) {
      if (await validate(candidate)) {
        latest.set(key, candidate);
        break;
      }
    }
  }
  return latest;
}

function expectedShots(database: DramaDatabase, projectId: string, episodeNumber: number, tasks: GenerationTask[]) {
  const storyboard = database.listStoryboardShots(projectId, episodeNumber)
    .map((shot) => shot.shotNumber);
  return [...new Set(storyboard.length ? storyboard : tasks.map((task) => task.shotNumber))]
    .sort((left, right) => left - right);
}

export function episodeCompleteness(expected: number[], available: Set<number>) {
  if (!expected.length) return { complete: false, missing: [] as number[], reason: "尚未导入 Shot" };
  const maximum = Math.max(...expected);
  const intended = Array.from({ length: maximum }, (_, index) => index + 1);
  const declaredMissing = intended.filter((shot) => !expected.includes(shot));
  const unavailable = expected.filter((shot) => !available.has(shot));
  const missing = [...new Set([...declaredMissing, ...unavailable])].sort((a, b) => a - b);
  return {
    complete: missing.length === 0,
    missing,
    reason: missing.length ? `缺少 Shot ${missing.map((shot) => String(shot).padStart(2, "0")).join("、")}` : "已完成",
  };
}

async function ensureCapCutMateRuntime() {
  const toolsRoot = join(APP_DATA_DIR, "tools", "capcut-mate", CAPCUT_MATE_COMMIT);
  if (!existsSync(join(toolsRoot, ".git"))) {
    mkdirSync(dirname(toolsRoot), { recursive: true });
    if (existsSync(toolsRoot)) rmSync(toolsRoot, { recursive: true, force: true });
    const installingRoot = `${toolsRoot}.installing-${randomUUID()}`;
    await execFileAsync("git", ["clone", "--depth", "1", "--branch", CAPCUT_MATE_TAG,
      "https://github.com/Hommy-master/capcut-mate.git", installingRoot], { maxBuffer: 16 * 1024 * 1024 });
    const { stdout: installingCommit } = await execFileAsync("git", ["-C", installingRoot, "rev-parse", "HEAD"]);
    if (installingCommit.trim() !== CAPCUT_MATE_COMMIT) {
      rmSync(installingRoot, { recursive: true, force: true });
      throw new Error("CapCut Mate 固定版本校验失败");
    }
    renameSync(installingRoot, toolsRoot);
  }
  for (const notice of ["LICENSE", "NOTICE"]) {
    if (!existsSync(join(toolsRoot, notice))) throw new Error(`CapCut Mate 安装缺少 ${notice}`);
  }
  const uvPath = resolvePinnedCapCutMateUvExecutable();
  await execFileAsync(uvPath, ["sync", "--frozen", "--project", toolsRoot], {
    env: capCutMateUvEnvironment(), maxBuffer: 32 * 1024 * 1024,
  });
  await captureCapCutMateExecutionIdentity(toolsRoot,
    join(process.cwd(), "scripts", "capcut-mate-worker.py"), CAPCUT_MATE_COMMIT);
  return toolsRoot;
}

export async function probePinnedCapCutMateVideoDurations(toolRoot: string, sourcePaths: string[],
  expectedChecksums: string[], requestPath: string) {
  if (!sourcePaths.length || sourcePaths.length !== expectedChecksums.length) {
    throw new Error("旧自动粗剪 writer EOF 探测缺少完整素材或内容指纹");
  }
  const workerPath = join(process.cwd(), "scripts", "capcut-mate-worker.py");
  const executionIdentityBefore = await captureCapCutMateExecutionIdentity(
    toolRoot, workerPath, CAPCUT_MATE_COMMIT);
  const canonicalPaths = sourcePaths.map((path) => realpathSync(resolve(path)));
  const request = {
    schemaVersion: "dramaflow-capcut-mate-media-duration-probe-request/v2",
    capcutMateCommit: CAPCUT_MATE_COMMIT,
    executionIdentityBundleChecksum: executionIdentityBefore.bundleChecksum,
    videoPaths: canonicalPaths,
    audioPaths: [],
  };
  writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf8");
  const uvPath = capCutMateUvExecutableFromIdentity(executionIdentityBefore);
  const { stdout } = await execFileAsync(uvPath, [
    "run", "--frozen", "--no-sync", "--project", toolRoot, "python",
    workerPath, "--probe-media-durations", requestPath,
  ], {
    cwd: process.cwd(), env: capCutMateUvEnvironment({ CAPCUT_MATE_ROOT: toolRoot }),
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout.trim()) as {
    schemaVersion?: string;
    durationAuthority?: string;
    videoItems?: Array<{ sourcePath?: string; sourceDurationUs?: number; fileSnapshot?: {
      realPath?: string; size?: number; modifiedAtMs?: number; checksum?: string;
    } }>;
    audioItems?: unknown[];
  };
  if (parsed.schemaVersion !== "dramaflow-capcut-mate-media-duration-probe/v2" ||
    parsed.durationAuthority !== "pinned_capcut_mate_material" ||
    !Array.isArray(parsed.videoItems) || parsed.videoItems.length !== canonicalPaths.length ||
    !Array.isArray(parsed.audioItems) || parsed.audioItems.length !== 0) {
    throw new Error("锁定版 CapCut Mate 没有返回旧自动粗剪的完整 writer EOF 回执");
  }
  const durationsByPath = new Map<string, number>();
  for (let index = 0; index < canonicalPaths.length; index += 1) {
    const item = parsed.videoItems[index];
    const actualPath = item?.sourcePath ? realpathSync(resolve(item.sourcePath)) : "";
    const sourceDurationUs = item?.sourceDurationUs;
    const snapshot = item?.fileSnapshot;
    if (actualPath !== canonicalPaths[index] || !Number.isSafeInteger(sourceDurationUs) ||
      Number(sourceDurationUs) <= 0 || snapshot?.realPath !== canonicalPaths[index] ||
      !Number.isSafeInteger(snapshot?.size) || Number(snapshot?.size) <= 0 ||
      !Number.isFinite(snapshot?.modifiedAtMs) || snapshot?.checksum !== expectedChecksums[index]) {
      throw new Error(`旧自动粗剪第 ${index + 1} 个 writer EOF 回执与当前批准素材不一致`);
    }
    durationsByPath.set(canonicalPaths[index], Number(sourceDurationUs));
  }
  const executionIdentityAfter = await captureCapCutMateExecutionIdentity(
    toolRoot, workerPath, CAPCUT_MATE_COMMIT);
  if (!compareAutoEditExecutionIdentities(executionIdentityBefore, executionIdentityAfter)) {
    throw new Error("CapCut Mate 或片场引擎 worker 在旧自动粗剪 EOF 探测期间发生代码漂移");
  }
  const receiptPath = requestPath.replace(/_request\.json$/u, "_receipt.json");
  writeFileSync(receiptPath, `${JSON.stringify({
    ...parsed,
    schemaVersion: "dramaflow-capcut-mate-media-duration-probe-receipt/v3",
    capturedAt: now(),
    capcutMateCommit: CAPCUT_MATE_COMMIT,
    executionIdentity: { schemaVersion: "dramaflow-auto-edit-execution-snapshot-binding/v1",
      before: executionIdentityBefore, after: executionIdentityAfter, unchanged: true },
    requestPath,
    requestChecksum: await fileSha256(requestPath),
  }, null, 2)}\n`, "utf8");
  return { durationsByPath, receiptPath };
}

async function runWorker(toolRoot: string, manifestPath: string, outputRoot: string, draftName: string) {
  const workerPath = join(process.cwd(), "scripts", "capcut-mate-worker.py");
  const before = await captureCapCutMateExecutionIdentity(toolRoot, workerPath, CAPCUT_MATE_COMMIT);
  const uvPath = capCutMateUvExecutableFromIdentity(before);
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(uvPath, ["run", "--frozen", "--no-sync", "--project", toolRoot, "python",
      workerPath, manifestPath, outputRoot, draftName], {
      cwd: process.cwd(), env: capCutMateUvEnvironment({ CAPCUT_MATE_ROOT: toolRoot }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolvePromise() : reject(new Error(stderr.trim() || `草稿 worker 退出：${code}`)));
  });
  const after = await captureCapCutMateExecutionIdentity(toolRoot, workerPath, CAPCUT_MATE_COMMIT);
  if (!compareAutoEditExecutionIdentities(before, after)) {
    throw new Error("CapCut Mate 或片场引擎 worker 在草稿写入期间发生代码漂移");
  }
}

export class RoughCutCoordinator {
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Set<string>();
  private eventListener = (event: DramaEvent) => {
    if (!["task.downloaded", "subtitle-erase.completed", "subtitle-erase.updated"].includes(event.type)) return;
    const taskId = (event.payload as { taskId?: string } | undefined)?.taskId;
    const task = taskId ? this.database.getTask(taskId) : null;
    if (task && task.scopeKind !== "remake") this.schedule(task.projectId, task.episodeNumber);
  };

  constructor(
    private readonly database: DramaDatabase,
    private readonly subtitleErasure?: SubtitleEraseCoordinator,
  ) {}

  start() {
    events.on("event", this.eventListener);
    for (const setting of this.database.listRoughCutSettings().filter((item) => item.enabled)) {
      const episodes = this.database.listTasks("WHERE t.project_id = ? AND (t.scope_id IS NULL OR scope.kind = 'formal')", [setting.projectId])
        .map((task) => task.episodeNumber);
      for (const episode of new Set(episodes)) this.schedule(setting.projectId, episode);
    }
  }

  stop() {
    events.off("event", this.eventListener);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  schedule(projectId: string, episodeNumber: number) {
    const settings = this.database.getRoughCutSettings(projectId);
    if (!settings.enabled) return;
    const { batchStart } = roughCutRange(episodeNumber);
    const key = `${projectId}:${batchStart}`;
    const prior = this.timers.get(key);
    if (prior) clearTimeout(prior);
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      void this.rebuild(projectId, batchStart, { episodeNumbers: [episodeNumber] }).catch(() => undefined);
    }, BUILD_DEBOUNCE_MS));
  }

  async rebuild(projectId: string, batchStart: number, options: {
    forceInstall?: boolean; preview?: boolean; episodeNumbers?: number[];
  } = {}) {
    if (options.episodeNumbers && options.episodeNumbers.length !== 1) {
      throw new Error("旧自动粗剪入口也必须逐集执行；一次只能指定一个 episodeNumber");
    }
    const episodeNumber = options.episodeNumbers?.[0] ?? batchStart;
    if (!Number.isSafeInteger(episodeNumber) || episodeNumber <= 0) throw new Error("自动粗剪集数无效");
    const key = `${projectId}:${episodeNumber}`;
    if (this.running.has(key)) return this.database.findRoughCutBatch(projectId, episodeNumber);
    this.running.add(key);
    try {
      return await this.rebuildInternal(projectId, episodeNumber, { ...options, episodeNumbers: [episodeNumber] });
    } finally {
      this.running.delete(key);
    }
  }

  private async rebuildInternal(projectId: string, batchStart: number, options: {
    forceInstall?: boolean; preview?: boolean; episodeNumbers?: number[];
  }) {
    const project = this.database.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const settings = this.database.getRoughCutSettings(projectId);
    const batchEnd = batchStart;
    const requiredDraftPrefix = `EP${String(batchStart).padStart(3, "0")}`;
    const configuredDraftName = settings.draftNameOverride.trim()
      ? safeDraftName(settings.draftNameOverride) : "";
    const draftName = configuredDraftName && new RegExp(
      `^${requiredDraftPrefix}(?:$|[_\\-\\s])`, "iu").test(configuredDraftName)
      ? configuredDraftName
      : roughCutDraftName(configuredDraftName || project.name, batchStart, batchEnd);
    const batch = this.database.ensureRoughCutBatch({
      projectId, batchStart, batchEnd,
      draftName,
    });
    if (batch.status === "locked") return batch;
    if (settings.installConfirmed && batch.draftPath && batch.installedFingerprint) {
      const currentFingerprint = directoryFingerprint(batch.draftPath);
      if (!currentFingerprint || currentFingerprint !== batch.installedFingerprint) {
        const message = currentFingerprint
          ? "检测到剪映已修改自动草稿，已停止分析与覆盖"
          : "自动草稿已被移动或离线，已停止分析与覆盖";
        const paused = this.database.updateRoughCutBatch(batch.id, {
          status: "paused_external_edit",
          errorMessage: message,
        });
        events.publish("rough-cut.updated", { projectId, batchId: batch.id, paused: message });
        return paused;
      }
    }
    this.database.updateRoughCutBatch(batch.id, { status: "analyzing", errorMessage: null });
    events.publish("rough-cut.updated", { projectId, batchId: batch.id });
    try {
      const tasks = batchTasks(this.database, projectId, batchStart, batchEnd);
      const selectedTasks = this.database.listShotVideoSelections(projectId)
        .map((selection) => this.database.getTask(selection.taskId))
        .filter((task): task is GenerationTask => Boolean(
          task && task.episodeNumber >= batchStart && task.episodeNumber <= batchEnd && task.status === "approved",
        ));
      const latest = await chooseLatestValidDownloaded(selectedTasks, async (task) => {
        if (!task.outputPath || !existsSync(task.outputPath)) return false;
        try {
          const inspected = await inspectVideoFile(task.outputPath);
          const recorded = this.database.latestArtifactForPath(task.id, task.outputPath);
          if (recorded && (
            recorded.size !== inspected.size ||
            Boolean(recorded.checksum && recorded.checksum !== inspected.checksum)
          )) return false;
          return (await probeVideo(task.outputPath)).durationSec > 0;
        } catch {
          return false;
        }
      });
      let completedEpisodes: number[] = [];
      const missingEpisodes: RoughCutMissingEpisode[] = [];
      for (let episode = batchStart; episode <= batchEnd; episode += 1) {
        const episodeTasks = tasks.filter((task) => task.episodeNumber === episode);
        if (!episodeTasks.length && !this.database.listStoryboardShots(projectId, episode).length) continue;
        const expected = expectedShots(this.database, projectId, episode, episodeTasks);
        const available = new Set([...latest.values()].filter((task) => task.episodeNumber === episode).map((task) => task.shotNumber));
        const state = episodeCompleteness(expected, available);
        if (state.complete) completedEpisodes.push(episode);
        else missingEpisodes.push({ episodeNumber: episode, missingShots: state.missing, reason: state.reason });
      }
      if (completedEpisodes.length > 1) throw new Error("旧自动粗剪入口检测到跨集清单，已禁止自动安装");
      const selectedRaw = [...latest.values()]
        .filter((task) => completedEpisodes.includes(task.episodeNumber))
        .sort((left, right) => left.episodeNumber - right.episodeNumber || left.shotNumber - right.shotNumber);
      const selected: Array<{ task: GenerationTask; sourcePath: string; originalSourcePath: string;
        subtitleEraseJobId: string | null; subtitleErased: boolean }> = [];
      if (this.subtitleErasure) {
        const blockedEpisodes = new Map<number, string[]>();
        for (const task of selectedRaw) {
          const resolved = await this.subtitleErasure.resolveSource(task);
          if (!resolved.ready) {
            const reasons = blockedEpisodes.get(task.episodeNumber) ?? [];
            reasons.push(`Shot ${String(task.shotNumber).padStart(2, "0")}：${resolved.reason ?? "等待字幕处理"}`);
            blockedEpisodes.set(task.episodeNumber, reasons);
          } else {
            selected.push({ task, sourcePath: resolved.sourcePath,
              originalSourcePath: resolved.originalSourcePath,
              subtitleEraseJobId: resolved.job?.id ?? null,
              subtitleErased: Boolean(resolved.job?.status === "completed") });
          }
        }
        for (const [episodeNumber, reasons] of blockedEpisodes) {
          completedEpisodes = completedEpisodes.filter((episode) => episode !== episodeNumber);
          missingEpisodes.push({ episodeNumber, missingShots: [], reason: reasons.join("；") });
        }
        for (let index = selected.length - 1; index >= 0; index -= 1) {
          if (!completedEpisodes.includes(selected[index].task.episodeNumber)) selected.splice(index, 1);
        }
      } else {
        selected.push(...selectedRaw.map((task) => ({ task, sourcePath: task.outputPath!,
          originalSourcePath: task.outputPath!, subtitleEraseJobId: null, subtitleErased: false })));
      }
      if (!selected.length) {
        return this.database.updateRoughCutBatch(batch.id, {
          status: "waiting", completedEpisodes, missingEpisodes,
          sourceDurationSec: 0, cutDurationSec: 0, manualReviewCount: 0,
          visionRequestCount: 0, visionCacheHitCount: 0, visionFailureCount: 0,
          visionInputTokens: 0, visionOutputTokens: 0,
        });
      }
      const manifestFolder = join(APP_DATA_DIR, "rough-cuts", projectId);
      mkdirSync(manifestFolder, { recursive: true });
      const analyzedSources: Array<{ selectedItem: typeof selected[number]; checksum: string; probe: VideoProbe }> = [];
      for (const selectedItem of selected) {
        await inspectVideoFile(selectedItem.sourcePath);
        analyzedSources.push({ selectedItem, checksum: await fileSha256(selectedItem.sourcePath),
          probe: await probeVideo(selectedItem.sourcePath) });
      }
      const toolRoot = await ensureCapCutMateRuntime();
      const writerProbe = await probePinnedCapCutMateVideoDurations(toolRoot,
        analyzedSources.map((entry) => entry.selectedItem.sourcePath),
        analyzedSources.map((entry) => entry.checksum),
        join(manifestFolder, `EP${String(batchStart).padStart(3, "0")}-writer-eof_request.json`));
      const manifestItems: RoughCutManifestItem[] = [];
      let timeline = 0;
      const visionRequestCount = 0;
      const visionCacheHitCount = 0;
      const visionFailureCount = 0;
      const visionInputTokens = 0;
      const visionOutputTokens = 0;
      for (const analyzed of analyzedSources) {
        const { selectedItem, checksum, probe } = analyzed;
        const { task, sourcePath, originalSourcePath, subtitleEraseJobId, subtitleErased } = selectedItem;
        const sourceDurationUs = writerProbe.durationsByPath.get(realpathSync(resolve(sourcePath)));
        if (!Number.isSafeInteger(sourceDurationUs) || Number(sourceDurationUs) <= 0) {
          throw new Error(`Shot ${task.shotNumber} 缺少锁定 CapCut Mate writer EOF`);
        }
        const sourceDurationSec = Number(sourceDurationUs) / 1_000_000;
        const analyzerKey = createHash("sha256").update(JSON.stringify({
          checksum, version: ROUGH_CUT_ANALYZER_VERSION,
        })).digest("hex");
        const decision: TrimDecision = {
          keepStartSec: 0,
          keepEndSec: sourceDurationSec,
          confidence: 1,
          reasons: ["整片拼接策略：禁止裁头、裁尾和变速"],
          manualReview: false,
          source: "full",
        };
        const axisCorrections: RoughCutAxisCorrection[] = [];
        const editSegments: RoughCutEditSegment[] = [{
          sourceStartSec: 0,
          sourceEndSec: sourceDurationSec,
          sourceStartUs: 0,
          sourceEndUs: Number(sourceDurationUs),
          mirrorHorizontal: false,
          reasons: [],
        }];
        const duration = sourceDurationSec;
        manifestItems.push({
          taskId: task.id, episodeNumber: task.episodeNumber, shotNumber: task.shotNumber,
          sourcePath, originalSourcePath, subtitleEraseJobId, subtitleErased,
          checksum, sourceChecksum: checksum, sourceDurationUs: Number(sourceDurationUs), sourceDurationSec,
          keepStartSec: decision.keepStartSec, keepEndSec: decision.keepEndSec,
          speed: 1,
          confidence: decision.confidence, reasons: decision.reasons,
          manualReview: decision.manualReview, analyzerKey,
          axisReviewStatus: "not_reviewed",
          axisCorrections,
          editSegments: editSegments.map((segment) => ({ ...segment, speed: 1 })),
          timelineStartSec: timeline, timelineEndSec: timeline + duration,
        });
        timeline += duration;
      }
      const manifest: RoughCutManifest = {
        schemaVersion: "dramaflow-rough-cut/v8", generatedAt: now(),
        projectId, projectName: project.name, episodeNumber: batchStart, batchStart, batchEnd,
        draftName: batch.draftName, width: 1080, height: 1920, fps: 30,
        assemblyMode: "concat_full_clips",
        captionTransformY: -0.6,
        writerDurationProbeReceiptPath: writerProbe.receiptPath,
        completedEpisodes,
        executionPolicy: buildRoughCutExecutionPolicy(),
        axisContinuityPolicy: {
          reviewMode: "codex_desktop",
          applyConfirmedCorrectionsOnly: true,
          preserveAudioAndDuration: true,
        },
        items: manifestItems,
      };
      const manifestPath = join(manifestFolder, `EP${String(batchStart).padStart(3, "0")}.json`);
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
      this.database.replaceRoughCutItems(batch.id, manifestItems);
      const sourceDurationSec = manifestItems.reduce((sum, item) => sum + item.sourceDurationSec, 0);
      const manualReviewCount = manifestItems.filter((item) => item.manualReview).length;
      this.database.updateRoughCutBatch(batch.id, {
        completedEpisodes, missingEpisodes, manifestPath,
        sourceDurationSec, cutDurationSec: timeline, manualReviewCount,
        visionRequestCount, visionCacheHitCount, visionFailureCount,
        visionInputTokens, visionOutputTokens,
        status: settings.installConfirmed || options.forceInstall ? "building" : "preview_ready",
      });
      if (!settings.installConfirmed && !options.forceInstall && !options.preview) {
        events.publish("rough-cut.updated", { projectId, batchId: batch.id });
        return this.database.getRoughCutBatch(batch.id);
      }
      await this.installDraft(this.database.getRoughCutBatch(batch.id)!, settings, manifestPath, Boolean(options.preview));
      events.publish("rough-cut.updated", { projectId, batchId: batch.id });
      return this.database.getRoughCutBatch(batch.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof RoughCutDeferredError) {
        const updated = this.database.updateRoughCutBatch(batch.id, { status: "waiting", errorMessage: message });
        if (settings.enabled) {
          const key = `${projectId}:${batchStart}`;
          const prior = this.timers.get(key);
          if (prior) clearTimeout(prior);
          this.timers.set(key, setTimeout(() => {
            this.timers.delete(key);
            void this.rebuild(projectId, batchStart).catch(() => undefined);
          }, DEFERRED_RETRY_MS));
        }
        events.publish("rough-cut.updated", { projectId, batchId: batch.id, waiting: message });
        return updated;
      }
      this.database.updateRoughCutBatch(batch.id, { status: "failed", errorMessage: message });
      events.publish("rough-cut.updated", { projectId, batchId: batch.id, error: message });
      throw error;
    }
  }

  private async installDraft(batch: RoughCutBatch, settings: RoughCutSettings, manifestPath: string, preview: boolean) {
    const draftRoot = resolve(settings.draftRoot || defaultDraftRoot());
    if (!existsSync(draftRoot) || !statSync(draftRoot).isDirectory()) throw new RoughCutDeferredError(`剪映草稿目录不可用，已排队等待：${draftRoot}`);
    const filesystem = statfsSync(draftRoot);
    const freeBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
    if (freeBytes < 64 * 1024 * 1024) throw new RoughCutDeferredError("剪映草稿盘可用空间低于 64 MB，已排队等待");
    try {
      await assertJianyingEditorClosed();
    } catch (error) {
      throw new RoughCutDeferredError(`${error instanceof Error ? error.message : String(error)}；草稿更新已排队等待`);
    }
    const finalName = preview ? `${batch.draftName}_测试` : batch.draftName;
    const finalPath = join(draftRoot, finalName);
    const existingFingerprint = directoryFingerprint(finalPath);
    if (existingFingerprint) {
      const externallyChanged = Boolean(batch.installedFingerprint &&
        existingFingerprint !== batch.installedFingerprint);
      this.database.updateRoughCutBatch(batch.id, {
        status: "paused_external_edit", draftPath: finalPath,
        errorMessage: externallyChanged
          ? "检测到剪映已修改或迁移自动草稿，已停止覆盖"
          : "目标草稿已存在；自动粗剪只允许原子新建，禁止重写已有草稿",
      });
      return;
    }
    const toolRoot = await ensureCapCutMateRuntime();
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as RoughCutManifest;
    const exactStagingExpectation = buildRoughCutStagingExpectation(manifest);
    const stagingParent = join(dirname(draftRoot), ".dramaflow-rough-cut-staging");
    mkdirSync(stagingParent, { recursive: true });
    const stagingName = `${safeDraftName(finalName)}.${randomUUID()}.partial`;
    await runWorker(toolRoot, manifestPath, stagingParent, stagingName);
    const stagingPath = join(stagingParent, stagingName);
    const installation = await installStagedJianyingDraftAtomically({
      stagingPath,
      draftPath: finalPath,
      draftRoot,
      draftName: finalName,
      validateStaging: async (currentStagingPath) => ({
        ...validateConcatFullClipsStaging(
          JSON.parse(readFileSync(join(currentStagingPath, "draft_content.json"), "utf8")),
          exactStagingExpectation,
        ),
        sourceFileSnapshotValidation: await validateRoughCutManifestSourceSnapshots(manifest),
      }),
    });
    const installedManifest = {
      ...manifest,
      preInstallExactValidation: installation.stagingValidation,
      preInstallExactValidationReceipt: {
        schemaVersion: "dramaflow-jianying-preinstall-exact-validation/v1",
        phase: "after_editor_process_gate_before_destination_check_and_atomic_rename",
        processGateCheckedAt: installation.beforeInstallProcessGate.checkedAt,
        validationCompletedAt: installation.stagingValidationCompletedAt,
        installedAt: installation.installedAt,
      },
      stagingPolicy: installation.stagingPolicy,
    };
    const temporaryManifestPath = `${manifestPath}.${randomUUID()}.partial`;
    writeFileSync(temporaryManifestPath, `${JSON.stringify(installedManifest, null, 2)}\n`, "utf8");
    renameSync(temporaryManifestPath, manifestPath);
    const fingerprint = directoryFingerprint(finalPath);
    this.database.updateRoughCutBatch(batch.id, {
      status: preview ? "preview_ready" : "installed", draftPath: finalPath,
      installedFingerprint: fingerprint, errorMessage: null,
    });
  }

  async resolveExternalEdit(batchId: string, action: "lock" | "preserve_and_regenerate" | "discard_and_regenerate") {
    const batch = this.database.getRoughCutBatch(batchId);
    if (!batch) throw new Error("粗剪批次不存在");
    if (action === "lock") return this.database.updateRoughCutBatch(batchId, { status: "locked", errorMessage: null });
    await assertJianyingEditorClosed();
    if (batch.draftPath && existsSync(batch.draftPath)) {
      if (action === "preserve_and_regenerate") {
        renameSync(batch.draftPath, `${batch.draftPath}_人工保留_${new Date().toISOString().replace(/[:.]/g, "-")}`);
      } else {
        const draftRoot = dirname(batch.draftPath);
        const backup = join(dirname(draftRoot), ".dramaflow-rough-cut-backups", batch.id, `discarded-${Date.now()}`);
        mkdirSync(dirname(backup), { recursive: true });
        renameSync(batch.draftPath, backup);
      }
    }
    this.database.updateRoughCutBatch(batchId, { installedFingerprint: null, draftPath: null, status: "waiting", errorMessage: null });
    return this.rebuild(batch.projectId, batch.batchStart, { forceInstall: true });
  }
}

export function defaultRoughCutDraftRoot() {
  return defaultDraftRoot();
}
