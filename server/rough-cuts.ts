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
import type { SubtitleEraseCoordinator } from "./subtitle-erasure.js";
import { buildRoughCutExecutionPolicy, type RoughCutExecutionPolicy } from "./rough-cut-routing.js";
import {
  audioTracksForManifest,
  createEpisodeAudioPostJob,
  getAudioPostJob,
  getAudioPostSettings,
  markAudioPostPackaged,
  runAudioPostJob,
} from "./audio-post-production.js";

const execFileAsync = promisify(execFile);
export const CAPCUT_MATE_TAG = "v8.0.70";
export const CAPCUT_MATE_COMMIT = "3c7755fc6cbe1c36b649d0fee11a300adb96a66b";
export const ROUGH_CUT_ANALYZER_VERSION = "conservative-edges-axis-v2";
const BUILD_DEBOUNCE_MS = 3_000;
const DEFERRED_RETRY_MS = 30_000;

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
  sourceDurationSec: number;
  keepStartSec: number;
  keepEndSec: number;
  confidence: number;
  reasons: string[];
  manualReview: boolean;
  axisReviewStatus: "not_reviewed" | "confirmed";
  axisCorrections: RoughCutAxisCorrection[];
  editSegments: RoughCutEditSegment[];
  analyzerKey: string;
  timelineStartSec: number;
  timelineEndSec: number;
}

export interface RoughCutManifest {
  schemaVersion: "dramaflow-rough-cut/v4";
  generatedAt: string;
  projectId: string;
  projectName: string;
  batchStart: number;
  batchEnd: number;
  draftName: string;
  width: 1080;
  height: 1920;
  fps: 30;
  completedEpisodes: number[];
  executionPolicy: RoughCutExecutionPolicy;
  axisContinuityPolicy: {
    reviewMode: "codex_desktop";
    applyConfirmedCorrectionsOnly: true;
    preserveAudioAndDuration: true;
  };
  audioPostPolicy: {
    enabled: boolean;
    autoStartAfterEpisodeCut: boolean;
    sourceVolume: number;
    dialoguePriority: true;
    bgmDuckUnderDialogueDb: 14;
  };
  audioTracks: Array<{
    kind: "voice" | "music" | "sfx";
    path: string;
    startSec: number;
    endSec: number;
    volume: number;
    fadeInSec: number;
    fadeOutSec: number;
    duckWindows: Array<{ startSec: number; endSec: number; volume: number }>;
  }>;
  items: RoughCutManifestItem[];
}

function safeDraftName(name: string) {
  return name.replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 120) || "DramaFlow";
}

export function roughCutRange(episodeNumber: number, groupSize = 10) {
  const batchStart = Math.floor((episodeNumber - 1) / groupSize) * groupSize + 1;
  return { batchStart, batchEnd: batchStart + groupSize - 1 };
}

export function roughCutDraftName(projectName: string, batchStart: number, batchEnd: number) {
  return `${safeDraftName(projectName)}_EP${String(batchStart).padStart(3, "0")}-${String(batchEnd).padStart(3, "0")}_自动粗剪`;
}

function roundQuarter(value: number) {
  return Math.round(value * 4) / 4;
}

function roundFrame(value: number, fps = 30) {
  return Math.round(value * fps) / fps;
}

/**
 * Split one retained source interval into contiguous draft segments, applying
 * only confirmed horizontal-mirror ranges. This never changes source coverage,
 * playback order, audio duration, or total timeline duration.
 */
export function buildRoughCutEditSegments(
  keepStartSec: number,
  keepEndSec: number,
  corrections: RoughCutAxisCorrection[] = [],
  fps = 30,
): RoughCutEditSegment[] {
  if (!Number.isFinite(keepStartSec) || !Number.isFinite(keepEndSec) || keepEndSec <= keepStartSec) {
    throw new Error("粗剪保留区间无效");
  }
  const start = roundFrame(keepStartSec, fps);
  const end = roundFrame(keepEndSec, fps);
  const frame = 1 / fps;
  const normalized = corrections.map((correction) => {
    const rangeStart = roundFrame(correction.sourceStartSec, fps);
    const rangeEnd = roundFrame(correction.sourceEndSec, fps);
    if (correction.mirrorHorizontal !== true ||
      !Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) ||
      rangeStart < start - frame / 2 || rangeEnd > end + frame / 2 ||
      rangeEnd - rangeStart < frame / 2) {
      throw new Error("越轴镜像区间无效或超出粗剪保留范围");
    }
    if (!correction.reason.trim() || correction.confidence < 0.8 || correction.confidence > 1 ||
      !correction.verifiedAt) {
      throw new Error("越轴镜像必须有理由、0.8 以上置信度和复核时间");
    }
    return { ...correction, sourceStartSec: Math.max(start, rangeStart), sourceEndSec: Math.min(end, rangeEnd) };
  }).sort((left, right) => left.sourceStartSec - right.sourceStartSec || left.sourceEndSec - right.sourceEndSec);

  for (let index = 1; index < normalized.length; index += 1) {
    if (normalized[index].sourceStartSec < normalized[index - 1].sourceEndSec - frame / 2) {
      throw new Error("越轴镜像区间不能互相重叠");
    }
  }
  const boundaries = [...new Set([
    start,
    ...normalized.flatMap((correction) => [correction.sourceStartSec, correction.sourceEndSec]),
    end,
  ].map((value) => roundFrame(value, fps)))].sort((left, right) => left - right);
  const segments: RoughCutEditSegment[] = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const sourceStartSec = boundaries[index];
    const sourceEndSec = boundaries[index + 1];
    if (sourceEndSec - sourceStartSec < frame / 2) continue;
    const midpoint = (sourceStartSec + sourceEndSec) / 2;
    const active = normalized.find((correction) =>
      midpoint >= correction.sourceStartSec && midpoint < correction.sourceEndSec);
    const segment: RoughCutEditSegment = {
      sourceStartSec,
      sourceEndSec,
      mirrorHorizontal: Boolean(active),
      reasons: active ? [active.reason] : [],
    };
    const previous = segments.at(-1);
    if (previous && previous.mirrorHorizontal === segment.mirrorHorizontal &&
      Math.abs(previous.sourceEndSec - segment.sourceStartSec) < frame / 2 &&
      JSON.stringify(previous.reasons) === JSON.stringify(segment.reasons)) {
      previous.sourceEndSec = segment.sourceEndSec;
    } else {
      segments.push(segment);
    }
  }
  const total = segments.reduce((sum, segment) => sum + segment.sourceEndSec - segment.sourceStartSec, 0);
  if (Math.abs(total - (end - start)) > frame / 2) throw new Error("越轴分段改变了素材总时长");
  return segments;
}

export function normalizeTrimDecision(
  durationSec: number,
  candidate?: Partial<TrimDecision> | null,
): TrimDecision {
  const full: TrimDecision = {
    keepStartSec: 0,
    keepEndSec: roundQuarter(durationSec),
    confidence: 0,
    reasons: ["未达到可靠裁切门槛，保留完整素材"],
    manualReview: Boolean(candidate?.manualReview),
    source: "full",
  };
  if (!Number.isFinite(durationSec) || durationSec <= 0 || !candidate) return full;
  const confidence = Number(candidate.confidence ?? 0);
  if (!Number.isFinite(confidence) || confidence < 0.8) return { ...full, confidence: Math.max(0, confidence) };
  const rawStart = Number(candidate.keepStartSec ?? 0);
  const rawEnd = Number(candidate.keepEndSec ?? durationSec);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) return full;
  const maxEdgeTrim = Math.min(2.5, durationSec * 0.2);
  let start = Math.max(0, Math.min(rawStart - 0.25, maxEdgeTrim));
  let end = Math.min(durationSec, Math.max(rawEnd + 0.25, durationSec - maxEdgeTrim));
  start = roundQuarter(start);
  end = roundQuarter(end);
  const minimumKeep = Math.min(durationSec, Math.max(Math.min(8, durationSec), durationSec * 0.8));
  if (end - start < minimumKeep) {
    const missing = minimumKeep - (end - start);
    start = roundQuarter(Math.max(0, start - missing / 2));
    end = roundQuarter(Math.min(durationSec, end + missing / 2));
  }
  if (end <= start || end - start < minimumKeep - 0.26) return full;
  return {
    keepStartSec: start,
    keepEndSec: end,
    confidence,
    reasons: candidate.reasons?.filter(Boolean) ?? [],
    manualReview: Boolean(candidate.manualReview),
    source: candidate.source === "local" ? "local" : "vision",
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

async function jianyingIsRunning() {
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "comm="]);
    return stdout.split("\n").some((line) => /JianyingPro|CapCut/i.test(line));
  } catch {
    return false;
  }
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
  const { stdout } = await execFileAsync("git", ["-C", toolsRoot, "rev-parse", "HEAD"]);
  if (stdout.trim() !== CAPCUT_MATE_COMMIT) throw new Error("CapCut Mate 固定版本校验失败");
  for (const notice of ["LICENSE", "NOTICE"]) {
    if (!existsSync(join(toolsRoot, notice))) throw new Error(`CapCut Mate 安装缺少 ${notice}`);
  }
  await execFileAsync("uv", ["sync", "--frozen", "--project", toolsRoot], { maxBuffer: 32 * 1024 * 1024 });
  return toolsRoot;
}

function runWorker(toolRoot: string, manifestPath: string, outputRoot: string, draftName: string) {
  return new Promise<void>((resolvePromise, reject) => {
    const child = spawn("uv", ["run", "--project", toolRoot, "python",
      join(process.cwd(), "scripts", "capcut-mate-worker.py"), manifestPath, outputRoot, draftName], {
      cwd: process.cwd(), env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolvePromise() : reject(new Error(stderr.trim() || `草稿 worker 退出：${code}`)));
  });
}

export class RoughCutCoordinator {
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Set<string>();
  private audioPostTimers = new Map<string, NodeJS.Timeout>();
  private audioPostQueue: Promise<void> = Promise.resolve();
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
    for (const timer of this.audioPostTimers.values()) clearTimeout(timer);
    this.audioPostTimers.clear();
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
      void this.rebuild(projectId, batchStart).catch(() => undefined);
    }, BUILD_DEBOUNCE_MS));
  }

  private enqueueAudioPost(jobId: string) {
    const pending = this.audioPostTimers.get(jobId);
    if (pending) clearTimeout(pending);
    this.audioPostTimers.delete(jobId);
    this.audioPostQueue = this.audioPostQueue.catch(() => undefined).then(async () => {
      const current = getAudioPostJob(jobId);
      if (!current || current.status === "packaged") return;
      if (current.status === "ready_to_package") {
        const settings = this.database.getRoughCutSettings(current.projectId);
        const batch = this.database.getRoughCutBatch(current.roughCutBatchId);
        if (!settings.installConfirmed || !batch) return;
        const rebuilt = await this.rebuild(current.projectId, batch.batchStart);
        if (rebuilt?.status === "installed") {
          const packaged = markAudioPostPackaged(jobId);
          events.publish("audio-post.packaged", { projectId: packaged.projectId, jobId: packaged.id });
        } else if (["analyzing", "building", "waiting"].includes(rebuilt?.status ?? "")) {
          this.scheduleAudioPost(jobId, 10_000);
        }
        return;
      }
      const updated = await runAudioPostJob(jobId);
      events.publish("audio-post.updated", {
        projectId: updated.projectId,
        jobId: updated.id,
        status: updated.status,
      });
      if (updated.status === "generating") this.scheduleAudioPost(jobId, 5_000);
      else if (["waiting_provider", "needs_gpu"].includes(updated.status)) this.scheduleAudioPost(jobId, 60_000);
      else if (updated.status === "ready_to_package") this.scheduleAudioPost(jobId, 1_000);
    }).catch((error) => {
      const current = getAudioPostJob(jobId);
      events.publish("audio-post.failed", {
        projectId: current?.projectId,
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private scheduleAudioPost(jobId: string, delayMs: number) {
    const prior = this.audioPostTimers.get(jobId);
    if (prior) clearTimeout(prior);
    this.audioPostTimers.set(jobId, setTimeout(() => {
      this.audioPostTimers.delete(jobId);
      this.enqueueAudioPost(jobId);
    }, delayMs));
  }

  async rebuild(projectId: string, batchStart: number, options: {
    forceInstall?: boolean; preview?: boolean; episodeNumbers?: number[];
  } = {}) {
    const key = `${projectId}:${batchStart}`;
    if (this.running.has(key)) return this.database.findRoughCutBatch(projectId, batchStart);
    this.running.add(key);
    try {
      return await this.rebuildInternal(projectId, batchStart, options);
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
    const batchEnd = batchStart + 9;
    const batch = this.database.ensureRoughCutBatch({
      projectId, batchStart, batchEnd,
      draftName: settings.draftNameOverride || roughCutDraftName(project.name, batchStart, batchEnd),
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
      const latest = await chooseLatestValidDownloaded(tasks, async (task) => {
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
      if (options.episodeNumbers?.length) {
        const allowed = new Set(options.episodeNumbers);
        completedEpisodes = completedEpisodes.filter((episode) => allowed.has(episode));
        for (let index = missingEpisodes.length - 1; index >= 0; index -= 1) {
          if (!allowed.has(missingEpisodes[index].episodeNumber)) missingEpisodes.splice(index, 1);
        }
      }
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
      const manifestItems: RoughCutManifestItem[] = [];
      let timeline = 0;
      const visionRequestCount = 0;
      let visionCacheHitCount = 0;
      const visionFailureCount = 0;
      const visionInputTokens = 0;
      const visionOutputTokens = 0;
      for (const selectedItem of selected) {
        const { task, sourcePath, originalSourcePath, subtitleEraseJobId, subtitleErased } = selectedItem;
        await inspectVideoFile(sourcePath);
        const checksum = await fileSha256(sourcePath);
        const probe = await probeVideo(sourcePath);
        const analyzerKey = createHash("sha256").update(JSON.stringify({
          checksum, version: ROUGH_CUT_ANALYZER_VERSION, model: settings.analysisModel,
          mode: settings.trimMode,
        })).digest("hex");
        let decision = this.database.getRoughCutAnalysis<TrimDecision>(analyzerKey);
        if (decision) {
          visionCacheHitCount += 1;
        } else {
          const local = localTrimCandidate(probe);
          decision = local ?? normalizeTrimDecision(probe.durationSec, null);
          decision = { ...decision, reasons: [...decision.reasons,
            "未调用外部模型接口；画面语义边界由 Codex 桌面复核"] };
          this.database.putRoughCutAnalysis(analyzerKey, decision);
        }
        const trimOverride = this.database.getRoughCutTrimOverride(task.id, checksum);
        if (trimOverride) {
          if (trimOverride.keepEndSec > probe.durationSec + 0.01 ||
            trimOverride.keepEndSec - trimOverride.keepStartSec < 0.5) {
            throw new Error(`Shot ${String(task.shotNumber).padStart(2, "0")} 的人工裁切覆盖超出素材范围`);
          }
          decision = {
            keepStartSec: roundQuarter(trimOverride.keepStartSec),
            keepEndSec: roundQuarter(trimOverride.keepEndSec),
            confidence: 1, reasons: [trimOverride.reason], manualReview: false, source: "manual",
          };
        }
        const axisOverride = this.database.getRoughCutAxisOverride(task.id, checksum);
        const axisCorrections = axisOverride?.corrections ?? [];
        const editSegments = buildRoughCutEditSegments(
          decision.keepStartSec,
          decision.keepEndSec,
          axisCorrections,
          30,
        );
        const duration = editSegments.reduce(
          (sum, segment) => sum + segment.sourceEndSec - segment.sourceStartSec,
          0,
        );
        const axisReasons = axisCorrections.map((correction) =>
          `越轴镜像 ${correction.sourceStartSec.toFixed(2)}s–${correction.sourceEndSec.toFixed(2)}s：${correction.reason}`);
        manifestItems.push({
          taskId: task.id, episodeNumber: task.episodeNumber, shotNumber: task.shotNumber,
          sourcePath, originalSourcePath, subtitleEraseJobId, subtitleErased,
          checksum, sourceDurationSec: probe.durationSec,
          keepStartSec: decision.keepStartSec, keepEndSec: decision.keepEndSec,
          confidence: decision.confidence, reasons: [...decision.reasons, ...axisReasons],
          manualReview: decision.manualReview, analyzerKey,
          axisReviewStatus: axisOverride ? "confirmed" : "not_reviewed",
          axisCorrections,
          editSegments,
          timelineStartSec: timeline, timelineEndSec: timeline + duration,
        });
        timeline += duration;
      }
      const audioPostSettings = getAudioPostSettings(projectId);
      const audioTracks = audioTracksForManifest(projectId, batch.id);
      const manifest: RoughCutManifest = {
        schemaVersion: "dramaflow-rough-cut/v4", generatedAt: now(),
        projectId, projectName: project.name, batchStart, batchEnd,
        draftName: batch.draftName, width: 1080, height: 1920, fps: 30,
        completedEpisodes,
        executionPolicy: buildRoughCutExecutionPolicy(),
        axisContinuityPolicy: {
          reviewMode: "codex_desktop",
          applyConfirmedCorrectionsOnly: true,
          preserveAudioAndDuration: true,
        },
        audioPostPolicy: {
          enabled: audioPostSettings.enabled,
          autoStartAfterEpisodeCut: audioPostSettings.autoStartAfterEpisodeCut,
          sourceVolume: audioTracks.some((track) => track.kind === "voice") ? 0.18 : 1,
          dialoguePriority: true,
          bgmDuckUnderDialogueDb: 14,
        },
        audioTracks,
        items: manifestItems,
      };
      const manifestFolder = join(APP_DATA_DIR, "rough-cuts", projectId);
      mkdirSync(manifestFolder, { recursive: true });
      const manifestPath = join(manifestFolder, `EP${String(batchStart).padStart(3, "0")}-${String(batchEnd).padStart(3, "0")}.json`);
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
      for (const episodeNumber of completedEpisodes) {
        try {
          const audioJob = createEpisodeAudioPostJob({
            database: this.database, projectId, projectName: project.name,
            batch, manifest, episodeNumber,
          });
          if (audioJob) events.publish("audio-post.planned", {
            projectId, batchId: batch.id, episodeNumber, jobId: audioJob.id,
          });
          if (audioJob) this.enqueueAudioPost(audioJob.id);
        } catch (audioError) {
          events.publish("audio-post.failed", {
            projectId, batchId: batch.id, episodeNumber,
            error: audioError instanceof Error ? audioError.message : String(audioError),
          });
        }
      }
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
    if (await jianyingIsRunning()) throw new RoughCutDeferredError("剪映正在运行，草稿更新已排队；关闭剪映后会自动重试");
    const finalName = preview ? `${batch.draftName}_测试` : batch.draftName;
    const finalPath = join(draftRoot, finalName);
    const existingFingerprint = directoryFingerprint(finalPath);
    if (existingFingerprint && batch.installedFingerprint && existingFingerprint !== batch.installedFingerprint) {
      this.database.updateRoughCutBatch(batch.id, {
        status: "paused_external_edit", draftPath: finalPath,
        errorMessage: "检测到剪映已修改或迁移自动草稿，已停止覆盖",
      });
      return;
    }
    const toolRoot = await ensureCapCutMateRuntime();
    const stagingParent = join(dirname(draftRoot), ".dramaflow-rough-cut-staging");
    mkdirSync(stagingParent, { recursive: true });
    const stagingName = `${safeDraftName(finalName)}.${randomUUID()}.partial`;
    await runWorker(toolRoot, manifestPath, stagingParent, stagingName);
    const stagingPath = join(stagingParent, stagingName);
    for (const required of ["draft_content.json", "draft_info.json", "draft_meta_info.json"]) {
      if (!existsSync(join(stagingPath, required))) throw new Error(`草稿缺少 ${required}`);
    }
    const backupRoot = join(dirname(draftRoot), ".dramaflow-rough-cut-backups", batch.id);
    mkdirSync(backupRoot, { recursive: true });
    const backupPath = join(backupRoot, "previous");
    if (existsSync(backupPath)) rmSync(backupPath, { recursive: true, force: true });
    if (existsSync(finalPath)) renameSync(finalPath, backupPath);
    try {
      renameSync(stagingPath, finalPath);
    } catch (error) {
      if (!existsSync(finalPath) && existsSync(backupPath)) renameSync(backupPath, finalPath);
      throw error;
    }
    const metaPath = join(finalPath, "draft_meta_info.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    meta.draft_name = finalName;
    meta.draft_fold_path = finalPath;
    meta.draft_root_path = draftRoot;
    writeFileSync(metaPath, JSON.stringify(meta), "utf8");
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
    if (await jianyingIsRunning()) throw new Error("请先关闭剪映，再处理草稿冲突");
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
