import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import {
  createReadStream,
  createWriteStream,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import sharp from "sharp";
import {
  CONTROL_COMMAND_ACTIONS,
  WORK_ITEM_STATUSES,
  JIMENG_ACCOUNT_IDS,
  NOVEL_PROVIDER_IDS,
  PLATFORM_ACCOUNT_IDS,
  PROJECT_VISUAL_STYLES,
  XIAOYUNQUE_ACCOUNT_IDS,
  type GenerationTask,
  type Platform,
  type Project,
  type ProjectAssetExtractionPreview,
  type ProjectAssetWorkflowPlan,
  type SceneAssetReview,
  type StoryboardAssetSlot,
  type StoryboardReferenceKind,
  type StoryboardShot,
} from "../shared/types.js";
import { API_ORIGINS, APP_DATA_DIR, TEMP_DIR } from "./config.js";
import { ContentSafetyPreflight } from "./content-safety-preflight.js";
import { DramaDatabase } from "./database.js";
import { withProjectCharacterDisplayRoles } from "./project-character-roles.js";
import { events, type DramaEvent } from "./events.js";
import {
  chooseDirectoryMac,
  ensureProjectFolders,
  importAsset,
  inspectVideoFile,
  moveFileAcrossFilesystems,
  projectAssetLibraryDirectory,
  safeFileSegment,
} from "./files.js";
import { importManifest } from "./importers.js";
import {
  importStoryboardAsset,
  orderStoryboardReferencesForShot,
  parseStoryboardDocument,
  selectStoryboardReferences,
  sceneStructureTerms,
  storyboardReferenceKind,
  storyboardReferenceSpec,
  detectStoryboardBreakdownMode,
  validateShotBreakdownDialogueFidelity,
  validateShotBreakdownDocument,
  withSceneReverseCounterparts,
  writeAssetGenerationQueue,
  writeStoryboardGenerationQueue,
  writeStoryboardPrompt,
} from "./storyboards.js";
import { collectScripts, episodeNumberForArtifactTextFile, sha256, writingRoot } from "./writing/parser.js";
import type { Scheduler } from "./scheduler.js";
import {
  buildEditBoard,
  resolveTaskVideo,
  ShotRevisionCoordinator,
} from "./edit-board.js";
import { XiaoyunqueCanvasMirrorCoordinator } from "./xiaoyunque-canvas-mirror.js";
import { VideoArchiveIngestCoordinator } from "./video-archive-ingest.js";
import type { PlatformAdapter } from "./platforms/types.js";
import {
  matchingProjectAssetIdentity,
  type AssetGenerator,
} from "./codex-asset-generator.js";
import type { StoryboardGenerator } from "./codex-storyboard-generator.js";
import {
  inspectStoryboardPng,
  nextStoryboardOutputPath,
} from "./codex-storyboard-generator.js";
import {
  buildEpisodeStagingSceneGroups,
  buildStagingScenePlans,
  readGrsaiApiKey,
  saveGrsaiApiKey,
  type GrsaiStoryboardGenerator,
} from "./grsai-storyboard-generator.js";
import { WritingService } from "./writing/service.js";
import {
  exportApprovedWritingArtifacts,
  readLegacyWritingArtifact,
} from "./writing/legacy-writing-archive.js";
import { readScriptBuilder, readBuilderSource } from "./writing/builder.js";
import { assertProjectWritable, bindProjectFolder, projectFolderStatus, relocateProjectFolder, ProjectFolderError } from "./project-folders.js";
import { confirmRequirements, saveRequirementsDraft } from "./writing/builder-requirements.js";
import { buildCraftInput, saveCraftDocument, craftScopes } from "./writing/builder-craft.js";
import { readBuilderArtifact } from "./writing/builder-store.js";
import { saveStructureDraft, confirmStructure, saveSceneDraft, lockScenes, buildEpisodeWritingInput } from "./writing/builder-structure.js";
import { confirmLocationRegistry, saveLocationRegistryDraft } from "./writing/builder-locations.js";
import { readBatch, initializeBatch, draftInput, reviewInput, revisionInput, resumeBatchAfterUpstream } from "./writing/builder-batch.js";
import { readContinuityContext, readLearningContext } from "./writing/builder-continuity.js";
import { saveExecutionDraft, confirmExecutionSettings } from "./writing/builder-execution-settings.js";
import { approveDeliveryPackage, createDeliveryPackage } from "./writing/builder-delivery.js";
import { developmentActionKinds } from "./writing/builder-development.js";
import { registerBuilderReference } from "./writing/builder-references.js";
import { saveOverseasBible } from "./writing/builder-overseas.js";
import { applySceneLibraryImport, previewSceneLibraryImport } from "./scene-library.js";
import {
  applyProjectAssetLibraryImport,
  previewProjectAssetLibraryImport,
  ProjectAssetWorkflowService,
} from "./project-asset-workflow.js";
import { WritingAutomationCoordinator, writingAutomationFor } from "./writing/automation.js";
import type { BuilderMechanismRetriever } from "./writing/builder-skill.js";
import { agentPolicyCatalog } from "./agent-policy.js";
import {
  buildRoughCutEditSegments,
  chooseLatestDownloaded,
  defaultRoughCutDraftRoot,
  type RoughCutCoordinator,
} from "./rough-cuts.js";
import type { SubtitleEraseCoordinator } from "./subtitle-erasure.js";
import { importManualEpisodeSources } from "./manual-handoff.js";
import { captionReportCueSchema, createCaptionWorkOrder, validateCaptionCues } from "./caption-workflows.js";
import type { StoryboardAutomationCoordinator } from "./storyboard-automation.js";
import type { EnsembleBlockingAutomationCoordinator } from "./ensemble-blocking-automation.js";
import { SeriesDownloader } from "./series-downloader.js";
import { NovelDownloadCoordinator } from "./novel-downloader.js";
import { SeriesAnalysisCoordinator, discoverSeriesEpisodes } from "./series-analysis.js";
import { SeriesLibraryService } from "./series-library.js";
import { KnowledgeLibraryService } from "./knowledge-library.js";
import { ScriptIntelligenceService } from "./script-intelligence.js";
import { getLeleSettings, installLelePackage, updateLeleSettings } from "./lele-video-script.js";
import { ControlCenter } from "./control-center.js";
import { WorkCenter } from "./work-center.js";
import { buildTaskboardProjection } from "./taskboard-projection.js";
import { TASKBOARD_MODE, TASKBOARD_ORIGIN } from "./taskboard-service.js";
import {
  createAssetTransferPackage,
  installAssetTransferPackage,
  inspectAssetTransferPackage,
} from "./asset-transfer.js";
import { ControlCommandExecutor } from "./control-executor.js";
import { listLegacyAutoEditPlans, listLegacyAutoEditRuns } from "./auto-edit-history.js";

const execFileAsync = promisify(execFile);

function videoPromptForStoryboardShot(shot: StoryboardShot) {
  const desiredLabel = storyboardReferenceSpec(shot).fieldLabel;
  const prompt = (shot.compiledPromptText ?? shot.sourceText).replace(
    /(?:故事分镜参考图|角色站位参考图|白膜故事板|线稿故事板)：/g,
    desiredLabel,
  );
  if (prompt.includes(desiredLabel)) return prompt;
  const positions = /(【人物位置】\s*[\s\S]*?)(?=\n【[^】]+】|$)/.exec(prompt);
  if (!positions || positions.index == null) {
    return `${prompt.trim()}\n\n${desiredLabel}`;
  }
  const end = positions.index + positions[1].length;
  return `${prompt.slice(0, end).trimEnd()}\n${desiredLabel}\n${prompt.slice(end).trimStart()}`;
}

function writeStoryboardValidation(
  outputPath: string,
  shot: StoryboardShot,
  note: string,
) {
  const inspection = inspectStoryboardPng(outputPath, shot);
  const validationPath = outputPath.replace(/\.png$/i, "-validation.json");
  writeFileSync(
    validationPath,
    JSON.stringify(
      {
        status: "passed",
        checkedAt: new Date().toISOString(),
        expectedLayout: storyboardReferenceKind(shot) === "character_staging"
          ? "16:9 live-action wide shot, slightly high-angle character staging frame, no text"
          : "9:8 master, 4x2, exactly 8 panels",
        file: outputPath,
        ...inspection,
        note,
      },
      null,
      2,
    ),
    "utf8",
  );
  return validationPath;
}

const taskSchema = z.object({
  projectId: z.string().uuid(),
  episodeNumber: z.coerce.number().int().positive(),
  scopeId: z.string().uuid().optional(),
  shotNumber: z.coerce.number().int().positive(),
  prompt: z.string().min(1),
  platform: z.enum(["jimeng", "xiaoyunque", "auto"]).default("auto"),
  jimengAccountId: z.enum(JIMENG_ACCOUNT_IDS).default("account1"),
  xiaoyunqueAccountId: z.enum(XIAOYUNQUE_ACCOUNT_IDS).default("account1"),
  params: z
    .object({
      model: z.string().optional(),
      aspectRatio: z.string().optional(),
      duration: z.coerce.number().optional(),
      resolution: z.string().optional(),
    })
    .optional(),
});

export interface AppDependencies {
  database: DramaDatabase;
  scheduler: Scheduler;
  adapter: (platform: Platform) => PlatformAdapter;
  loginAdapter?: (platform: Platform) => PlatformAdapter;
  assetGenerator?: AssetGenerator;
  storyboardGenerator?: StoryboardGenerator;
  grsaiStoryboardGenerator?: GrsaiStoryboardGenerator;
  storyboardAutomationCoordinator?: StoryboardAutomationCoordinator;
  ensembleBlockingAutomationCoordinator?: EnsembleBlockingAutomationCoordinator;
  roughCutCoordinator?: RoughCutCoordinator;
  subtitleEraseCoordinator?: SubtitleEraseCoordinator;
  controlCenter?: ControlCenter;
  writingAutomationCoordinator?: WritingAutomationCoordinator;
  builderMechanismRetriever?: BuilderMechanismRetriever;
  shotRevisionCoordinator?: ShotRevisionCoordinator;
  xiaoyunqueCanvasMirrorCoordinator?: XiaoyunqueCanvasMirrorCoordinator;
  videoArchiveIngestCoordinator?: VideoArchiveIngestCoordinator;
}

export interface AutoEditEpisodeInventoryItem {
  episodeNumber: number;
  expectedVideoShotsSource: "formal_storyboard" | "formal_tasks";
  expectedShotNumbers: number[];
  admittedVideos: Array<{
    shotNumber: number;
    path: string;
    realPath: string;
    sourceTaskId: string;
    sourceVersion: number;
    expectedChecksum: string;
    actualChecksum: string;
    verifiedSize: number;
    verifiedModifiedAtMs: number;
    verifiedAt: string;
    mediaProbe: {
      schemaVersion: "dramaflow-auto-edit-inventory-media-probe/v1";
      durationSec: number;
      width: number;
      height: number;
      fps: number;
      videoCodecName: string;
      hasAudio: boolean;
    };
  }>;
  missingShots: Array<{
    shotNumber: number;
    reason: "task_missing" | "not_approved" | "download_missing" | "file_offline" | "checksum_missing" |
      "checksum_mismatch" | "file_unstable" | "media_probe_failed";
    latestStatus: GenerationTask["status"] | null;
    path: string | null;
    expectedChecksum: string | null;
    actualChecksum: string | null;
    mediaProbeError: string | null;
  }>;
  extraApprovedShotNumbers: number[];
  duplicateApprovedVideoGroups: Array<{
    kind: "same_real_path" | "same_sha256";
    shotNumbers: number[];
    sourceTaskIds: string[];
    paths: string[];
    realPaths: string[];
    checksum: string;
  }>;
  readyForPlan: boolean;
}

function latestTask(tasks: GenerationTask[]) {
  return [...tasks].sort((left, right) => right.version - left.version ||
    right.updatedAt.localeCompare(left.updatedAt))[0] ?? null;
}

interface AutoEditInventoryFileVerification {
  ok: boolean;
  reason: "file_offline" | "checksum_mismatch" | "file_unstable" | "media_probe_failed" | null;
  actualChecksum: string | null;
  realPath: string | null;
  size: number | null;
  modifiedAtMs: number | null;
  verifiedAt: string;
  mediaProbe: AutoEditEpisodeInventoryItem["admittedVideos"][number]["mediaProbe"] | null;
  mediaProbeError: string | null;
}

async function probeAutoEditInventoryVideo(path: string): Promise<
  AutoEditEpisodeInventoryItem["admittedVideos"][number]["mediaProbe"]> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,duration",
    "-of", "json",
    path,
  ], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 15_000, killSignal: "SIGKILL" });
  const parsed = JSON.parse(String(stdout)) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number;
      avg_frame_rate?: string; duration?: string }>;
  };
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  const durationSec = Number(video?.duration ?? parsed.format?.duration);
  const [rateNumerator, rateDenominator] = String(video?.avg_frame_rate ?? "0/1").split("/").map(Number);
  const fps = rateDenominator ? rateNumerator / rateDenominator : 0;
  const width = Number(video?.width);
  const height = Number(video?.height);
  const videoCodecName = String(video?.codec_name ?? "").trim();
  if (!video || !Number.isFinite(durationSec) || durationSec <= 0 || !Number.isInteger(width) || width <= 0 ||
    !Number.isInteger(height) || height <= 0 || !Number.isFinite(fps) || fps <= 0 || !videoCodecName) {
    throw new Error("ffprobe 未返回有效的视频流、时长、画幅、帧率或编码");
  }
  return {
    schemaVersion: "dramaflow-auto-edit-inventory-media-probe/v1",
    durationSec,
    width,
    height,
    fps,
    videoCodecName,
    hasAudio: Boolean(parsed.streams?.some((stream) => stream.codec_type === "audio")),
  };
}

async function verifyAutoEditInventoryFile(pathValue: string,
  expectedChecksumValue: string): Promise<AutoEditInventoryFileVerification> {
  const path = resolve(pathValue);
  const expectedChecksum = expectedChecksumValue.toLowerCase();
  const verifiedAt = new Date().toISOString();
  let before;
  try {
    before = statSync(path);
    if (!before.isFile()) throw new Error("not a file");
  } catch {
    return { ok: false, reason: "file_offline", actualChecksum: null, realPath: null, size: null,
      modifiedAtMs: null, verifiedAt, mediaProbe: null, mediaProbeError: null };
  }
  const hash = createHash("sha256");
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const stream = createReadStream(path);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", resolvePromise);
      stream.on("error", reject);
    });
  } catch {
    return { ok: false, reason: "file_unstable", actualChecksum: null, realPath: null, size: before.size,
      modifiedAtMs: before.mtimeMs, verifiedAt, mediaProbe: null, mediaProbeError: null };
  }
  const actualChecksum = hash.digest("hex");
  let realPath: string;
  try {
    realPath = realpathSync(path);
  } catch {
    return { ok: false, reason: "file_unstable", actualChecksum, realPath: null, size: null,
      modifiedAtMs: null, verifiedAt, mediaProbe: null, mediaProbeError: null };
  }
  let afterHash;
  try {
    afterHash = statSync(path);
  } catch {
    return { ok: false, reason: "file_unstable", actualChecksum, realPath: null, size: null,
      modifiedAtMs: null, verifiedAt, mediaProbe: null, mediaProbeError: null };
  }
  const stableAfterHash = before.dev === afterHash.dev && before.ino === afterHash.ino &&
    before.size === afterHash.size && before.mtimeMs === afterHash.mtimeMs;
  if (!stableAfterHash) {
    return { ok: false, reason: "file_unstable", actualChecksum, realPath, size: afterHash.size,
      modifiedAtMs: afterHash.mtimeMs, verifiedAt, mediaProbe: null, mediaProbeError: null };
  }
  if (actualChecksum !== expectedChecksum) {
    return { ok: false, reason: "checksum_mismatch", actualChecksum, realPath, size: afterHash.size,
      modifiedAtMs: afterHash.mtimeMs, verifiedAt, mediaProbe: null, mediaProbeError: null };
  }
  let mediaProbe: AutoEditInventoryFileVerification["mediaProbe"] = null;
  let mediaProbeError: string | null = null;
  try {
    mediaProbe = await probeAutoEditInventoryVideo(path);
  } catch (error) {
    mediaProbeError = error instanceof Error ? error.message : String(error);
  }
  let afterProbe;
  try {
    afterProbe = statSync(path);
  } catch {
    return { ok: false, reason: "file_unstable", actualChecksum, realPath: null, size: null,
      modifiedAtMs: null, verifiedAt, mediaProbe: null, mediaProbeError };
  }
  let realPathAfterProbe: string | null = null;
  try { realPathAfterProbe = realpathSync(path); } catch { /* handled as unstable below */ }
  const stableAfterProbe = before.dev === afterProbe.dev && before.ino === afterProbe.ino &&
    before.size === afterProbe.size && before.mtimeMs === afterProbe.mtimeMs &&
    realPathAfterProbe === realPath;
  if (!stableAfterProbe) {
    return { ok: false, reason: "file_unstable", actualChecksum, realPath, size: afterProbe.size,
      modifiedAtMs: afterProbe.mtimeMs, verifiedAt, mediaProbe: null, mediaProbeError };
  }
  if (!mediaProbe) {
    return { ok: false, reason: "media_probe_failed", actualChecksum, realPath, size: afterProbe.size,
      modifiedAtMs: afterProbe.mtimeMs, verifiedAt, mediaProbe: null, mediaProbeError };
  }
  return { ok: true, reason: null, actualChecksum, realPath, size: afterProbe.size,
    modifiedAtMs: afterProbe.mtimeMs, verifiedAt, mediaProbe, mediaProbeError: null };
}

export async function buildAutoEditEpisodeInventory(database: DramaDatabase, projectId: string) {
  const formalTasks = database.listTasks(
    "WHERE t.project_id = ? AND (t.scope_id IS NULL OR scope.kind = 'formal')",
    [projectId],
  );
  const formalStoryboardShots = database.listStoryboardShots(projectId);
  const episodeNumbers = [...new Set([
    ...formalTasks.map((task) => task.episodeNumber),
    ...formalStoryboardShots.map((shot) => shot.episodeNumber),
  ])].sort((left, right) => left - right);
  const inventory: AutoEditEpisodeInventoryItem[] = [];
  for (const episodeNumber of episodeNumbers) {
    const episodeTasks = formalTasks.filter((task) => task.episodeNumber === episodeNumber);
    const storyboardShotNumbers = [...new Set(formalStoryboardShots
      .filter((shot) => shot.episodeNumber === episodeNumber)
      .map((shot) => shot.shotNumber))].sort((left, right) => left - right);
    const taskShotNumbers = [...new Set(episodeTasks.map((task) => task.shotNumber))]
      .sort((left, right) => left - right);
    const expectedShotNumbers = storyboardShotNumbers.length ? storyboardShotNumbers : taskShotNumbers;
    const expectedVideoShotsSource = storyboardShotNumbers.length ? "formal_storyboard" as const : "formal_tasks" as const;
    const approvedDownloaded = chooseLatestDownloaded(episodeTasks.filter((task) => task.status === "approved"));
    const admittedVideos: AutoEditEpisodeInventoryItem["admittedVideos"] = [];
    const missingShots: AutoEditEpisodeInventoryItem["missingShots"] = [];
    for (const shotNumber of expectedShotNumbers) {
      const admitted = approvedDownloaded.get(`${episodeNumber}:${shotNumber}`) ?? null;
      const recorded = admitted?.outputPath
        ? database.latestArtifactForPath(admitted.id, admitted.outputPath) : null;
      if (admitted?.outputPath && recorded?.checksum && /^[a-f0-9]{64}$/iu.test(recorded.checksum)) {
        const verification = await verifyAutoEditInventoryFile(admitted.outputPath, recorded.checksum);
        if (verification.ok && verification.actualChecksum && verification.realPath && verification.size !== null &&
          verification.modifiedAtMs !== null && verification.mediaProbe) {
          admittedVideos.push({
            shotNumber,
            path: admitted.outputPath,
            realPath: verification.realPath,
            sourceTaskId: admitted.id,
            sourceVersion: admitted.version,
            expectedChecksum: recorded.checksum.toLowerCase(),
            actualChecksum: verification.actualChecksum,
            verifiedSize: verification.size,
            verifiedModifiedAtMs: verification.modifiedAtMs,
            verifiedAt: verification.verifiedAt,
            mediaProbe: verification.mediaProbe,
          });
          continue;
        }
        missingShots.push({
          shotNumber,
          reason: verification.reason ?? "file_unstable",
          latestStatus: admitted.status,
          path: admitted.outputPath,
          expectedChecksum: recorded.checksum.toLowerCase(),
          actualChecksum: verification.actualChecksum,
          mediaProbeError: verification.mediaProbeError,
        });
        continue;
      }
      const allForShot = episodeTasks.filter((task) => task.shotNumber === shotNumber);
      const latest = latestTask(allForShot);
      const latestApproved = latestTask(allForShot.filter((task) => task.status === "approved"));
      const reason = !allForShot.length ? "task_missing" as const
        : !latestApproved ? "not_approved" as const
          : !latestApproved.outputPath ? "download_missing" as const
            : !existsSync(latestApproved.outputPath) ? "file_offline" as const
              : "checksum_missing" as const;
      missingShots.push({
        shotNumber,
        reason,
        latestStatus: latest?.status ?? null,
        path: latestApproved?.outputPath ?? latest?.outputPath ?? null,
        expectedChecksum: recorded?.checksum?.toLowerCase() ?? null,
        actualChecksum: null,
        mediaProbeError: null,
      });
    }
    const expected = new Set(expectedShotNumbers);
    const extraApprovedShotNumbers = [...approvedDownloaded.values()]
      .filter((task) => !expected.has(task.shotNumber))
      .map((task) => task.shotNumber)
      .sort((left, right) => left - right);
    const duplicateApprovedVideoGroups: AutoEditEpisodeInventoryItem["duplicateApprovedVideoGroups"] = [];
    const admittedByChecksum = new Map<string, typeof admittedVideos>();
    for (const video of admittedVideos) {
      admittedByChecksum.set(video.actualChecksum,
        [...(admittedByChecksum.get(video.actualChecksum) ?? []), video]);
    }
    for (const [checksum, duplicates] of admittedByChecksum) {
      if (duplicates.length < 2) continue;
      const realPaths = [...new Set(duplicates.map((video) => video.realPath))];
      duplicateApprovedVideoGroups.push({
        kind: realPaths.length === 1 ? "same_real_path" : "same_sha256",
        shotNumbers: duplicates.map((video) => video.shotNumber).sort((left, right) => left - right),
        sourceTaskIds: duplicates.map((video) => video.sourceTaskId),
        paths: duplicates.map((video) => video.path),
        realPaths,
        checksum,
      });
    }
    inventory.push({
      episodeNumber,
      expectedVideoShotsSource,
      expectedShotNumbers,
      admittedVideos,
      missingShots,
      extraApprovedShotNumbers,
      duplicateApprovedVideoGroups,
      readyForPlan: expectedShotNumbers.length > 0 && missingShots.length === 0 &&
        extraApprovedShotNumbers.length === 0 && duplicateApprovedVideoGroups.length === 0,
    });
  }
  return { formalTasks, inventory };
}

export async function buildApp({
  database,
  scheduler,
  adapter,
  loginAdapter = adapter,
  assetGenerator,
  storyboardGenerator,
  grsaiStoryboardGenerator,
  storyboardAutomationCoordinator,
  ensembleBlockingAutomationCoordinator,
  roughCutCoordinator,
  subtitleEraseCoordinator,
  controlCenter,
  writingAutomationCoordinator,
  builderMechanismRetriever,
  shotRevisionCoordinator: providedShotRevisionCoordinator,
  xiaoyunqueCanvasMirrorCoordinator: providedCanvasMirrorCoordinator,
  videoArchiveIngestCoordinator: providedVideoArchiveIngestCoordinator,
}: AppDependencies) {
  const app = Fastify({ logger: true, bodyLimit: 50 * 1024 * 1024 });
  await app.register(cors, {
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    origin(origin, callback) {
      if (!origin || API_ORIGINS.includes(origin)) callback(null, true);
      else callback(new Error("不允许的来源"), false);
    },
  });
  await app.register(multipart, {
    limits: { fileSize: 50 * 1024 * 1024, files: 100 },
  });
  const writing = new WritingService(database);
  const assetWorkflows = new ProjectAssetWorkflowService(database, writing);
  const control = controlCenter ?? new ControlCenter(database);
  const workCenter = new WorkCenter(database.db);
  const controlExecutor = new ControlCommandExecutor(database, control, scheduler, assetGenerator);
  const writingAutomation = writingAutomationCoordinator ?? writingAutomationFor(database);
  const shotRevisionCoordinator = providedShotRevisionCoordinator ?? new ShotRevisionCoordinator(database, scheduler);
  shotRevisionCoordinator.start();
  app.addHook("onClose", async () => shotRevisionCoordinator.stop());
  const xiaoyunqueCanvasMirrorCoordinator = providedCanvasMirrorCoordinator
    ?? new XiaoyunqueCanvasMirrorCoordinator(database);
  xiaoyunqueCanvasMirrorCoordinator.start();
  app.addHook("onClose", async () => xiaoyunqueCanvasMirrorCoordinator.stop());
  const videoArchiveIngestCoordinator = providedVideoArchiveIngestCoordinator
    ?? new VideoArchiveIngestCoordinator(database);
  videoArchiveIngestCoordinator.start();
  app.addHook("onClose", async () => videoArchiveIngestCoordinator.stop());
  app.addHook("preHandler", async (request, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const params = (request.params ?? {}) as Record<string, string>;
    const body = request.body as Record<string, unknown> | undefined;
    const route = request.routeOptions.url ?? "";
    const projectId = params.projectId
      ?? (route.startsWith("/api/projects/:id") ? params.id : undefined)
      ?? (route.startsWith("/api/tasks/:id") ? database.getTask(params.id)?.projectId : undefined)
      ?? (params.runId ? database.getWritingRun(params.runId)?.projectId : undefined)
      ?? (params.artifactId ? database.getWritingArtifact(params.artifactId)?.projectId : undefined)
      ?? (typeof body?.projectId === "string" ? body.projectId : undefined);
    if (!projectId) return;
    // Relocation is the explicit recovery action; archival must also work offline.
    if (route.endsWith("/relocate") || (route === "/api/projects/:id" && request.method === "DELETE")) return;
    if (/\/(?:export|open|reveal)(?:\/|$)/.test(route)) return;
    try { assertProjectWritable(database, projectId); }
    catch (error) {
      return reply.code((error as { statusCode?: number }).statusCode ?? 409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.addHook("onListen", async () => {
    if (
      process.env.DRAMAFLOW_MIGRATION_SAFE_MODE === "1" &&
      process.env.DRAMAFLOW_RECOVER_REQUESTED_WRITING !== "1"
    ) return;
    writingAutomation.recoverInterruptedRuns();
    writingAutomation.recoverQueuedRuns();
  });
  app.addHook("onClose", async () => writingAutomation.stopAll());
  app.addHook("onClose", async () => scheduler.stop());
  const requireCurrentStoryboardLineage = (
    projectId: string,
    episodeNumber: number,
    scopeId: string | null | undefined,
    reply: { code(statusCode: number): { send(payload: unknown): unknown } },
  ) => {
    if (scopeId) {
      const scope = database.getStoryboardScope(scopeId);
      if (!scope || scope.projectId !== projectId || scope.episodeNumber !== episodeNumber) {
        reply.code(400).send({ error: "故事板工作范围与项目或集数不匹配" });
        return false;
      }
      if (scope.status === "archived") {
        reply.code(409).send({ error: "返工版本已归档，不能继续生成或发送" });
        return false;
      }
    }
    const lineage = database.storyboardLineageCheck(projectId, episodeNumber, scopeId);
    if (lineage.valid) return true;
    reply.code(409).send({
      error: lineage.error ?? "拆镜来源版本校验失败",
      lineage,
    });
    return false;
  };
  const novelDownloader = new NovelDownloadCoordinator(database);
  const seriesAnalysis = new SeriesAnalysisCoordinator(database);
  const seriesLibrary = new SeriesLibraryService(database);
  const seriesDownloader = new SeriesDownloader(undefined, seriesLibrary);
  const knowledgeLibrary = new KnowledgeLibraryService(database, seriesLibrary, seriesAnalysis);
  const scriptIntelligence = new ScriptIntelligenceService(database.db);
  const contentPreflight = new ContentSafetyPreflight(database);
  app.addHook("onClose", async () => seriesDownloader.stopAll());
  app.addHook("onClose", async () => novelDownloader.stop());
  app.addHook("onClose", async () => seriesAnalysis.stop());
  app.addHook("onClose", async () => knowledgeLibrary.stop());

  app.get("/health", async () => ({
    ok: true,
    service: "DramaFlow Core",
    now: new Date().toISOString(),
  }));

  app.get("/api/agent-policy", async () => agentPolicyCatalog());

  const dashboardWithCharacterRoles = () => {
    const snapshot = database.dashboard();
    const enrichedById = new Map(snapshot.projects.flatMap((project) =>
      withProjectCharacterDisplayRoles(
        project,
        snapshot.projectAssetDefinitions.filter((definition) => definition.projectId === project.id),
      ).map((definition) => [definition.id, definition] as const)
    ));
    return {
      ...snapshot,
      projectAssetDefinitions: snapshot.projectAssetDefinitions.map((definition) => enrichedById.get(definition.id) ?? definition),
    };
  };

  app.get("/api/dashboard", async () => dashboardWithCharacterRoles());

  app.get("/api/taskboard/projection", async (request, reply) => {
    const query = z.object({ projectId: z.string().uuid() }).parse(request.query);
    const projection = buildTaskboardProjection(database.db, query.projectId);
    if (!projection) return reply.code(404).send({ error: "片场项目不存在" });
    return projection;
  });

  app.get("/api/taskboard/config", async (request) => {
    const query = z.object({ projectId: z.string().uuid().nullable().optional() }).parse(request.query);
    const enabled = !["off", "0"].includes(TASKBOARD_MODE);
    return {
      enabled,
      mode: TASKBOARD_MODE,
      origin: TASKBOARD_ORIGIN,
      projectId: query.projectId ?? null,
      protocolVersion: 1,
      nonce: randomUUID(),
    };
  });

  app.get("/api/taskboard/qa", async (request) => {
    const query = z.object({ projectId: z.string().uuid() }).parse(request.query);
    const runs = database.db.prepare(`
      SELECT r.*, e.number AS episode_number, s.code AS scope_code
      FROM integration_qa_runs r
      JOIN episodes e ON e.id = r.episode_id
      JOIN storyboard_scopes s ON s.id = r.scope_id
      WHERE r.project_id = ?
      ORDER BY e.number, r.created_at
    `).all(query.projectId) as Array<Record<string, unknown>>;
    const events = database.db.prepare(`
      SELECT q.* FROM integration_qa_events q
      JOIN integration_qa_runs r ON r.id = q.run_id
      WHERE r.project_id = ?
      ORDER BY q.run_id, q.sequence
    `).all(query.projectId) as Array<Record<string, unknown>>;
    return {
      projectId: query.projectId,
      runs: runs.map((row) => ({
        id: row.id, episodeNumber: row.episode_number, scopeId: row.scope_id,
        scopeCode: row.scope_code, provider: row.provider, status: row.status,
        formalScriptChecksum: row.formal_script_checksum,
        fixture: JSON.parse(String(row.fixture_json ?? "{}")),
        productionBefore: JSON.parse(String(row.production_before_json ?? "{}")),
        productionAfter: JSON.parse(String(row.production_after_json ?? "{}")),
        createdAt: row.created_at, updatedAt: row.updated_at,
      })),
      events: events.map((row) => ({
        id: row.id, runId: row.run_id, sequence: row.sequence,
        type: row.event_type, status: row.status,
        payload: JSON.parse(String(row.payload_json ?? "{}")), createdAt: row.created_at,
      })),
    };
  });

  const workItemMutationSchema = z.object({
    expectedVersion: z.coerce.number().int().positive(),
    title: z.string().min(1).max(300).optional(),
    description: z.string().max(50_000).optional(),
    status: z.enum(WORK_ITEM_STATUSES).optional(),
    priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
    kind: z.enum(["human", "codex"]).optional(),
    assigneeType: z.enum(["user", "codex", "member"]).nullable().optional(),
    assigneeId: z.string().max(300).nullable().optional(),
    assigneeName: z.string().max(300).nullable().optional(),
    labels: z.array(z.string().min(1).max(80)).max(30).optional(),
    startDate: z.string().date().nullable().optional(),
    dueDate: z.string().date().nullable().optional(),
    autoExecute: z.boolean().optional(),
    codexThreadId: z.string().max(500).nullable().optional(),
    codexWorktree: z.string().max(2_000).nullable().optional(),
    actorName: z.string().max(300).optional(),
  });

  app.get("/api/work-center/snapshot", async (request) => {
    const query = z.object({ projectId: z.string().uuid().optional() }).parse(request.query);
    return workCenter.snapshot(query.projectId);
  });

  app.get("/api/work-items", async (request) => {
    const query = z.object({ projectId: z.string().uuid().optional(), archived: z.coerce.boolean().default(false) }).parse(request.query);
    return { items: workCenter.list(query.projectId, query.archived) };
  });

  app.get("/api/work-items/:id/comments", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const item = workCenter.get(id);
    if (!item) return reply.code(404).send({ error: "协作任务不存在" });
    return { comments: workCenter.comments(item.id) };
  });

  app.post("/api/work-items", async (request, reply) => {
    const body = z.object({
      projectId: z.string().uuid(), title: z.string().min(1).max(300),
      description: z.string().max(50_000).default(""), status: z.enum(WORK_ITEM_STATUSES).default("backlog"),
      priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
      kind: z.enum(["human", "codex"]).default("human"),
      assigneeType: z.enum(["user", "codex", "member"]).nullable().optional(),
      assigneeId: z.string().max(300).nullable().optional(), assigneeName: z.string().max(300).nullable().optional(),
      labels: z.array(z.string().min(1).max(80)).max(30).default([]),
      startDate: z.string().date().nullable().optional(), dueDate: z.string().date().nullable().optional(),
      autoExecute: z.boolean().default(false), createdBy: z.string().max(300).default("本机用户"),
    }).parse(request.body);
    return reply.code(201).send({ item: workCenter.create(body) });
  });

  app.patch("/api/work-items/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = workItemMutationSchema.parse(request.body);
    const { expectedVersion, actorName, ...changes } = body;
    const result = workCenter.update(id, expectedVersion, changes, actorName);
    if (result.kind === "missing") return reply.code(404).send({ error: "协作任务不存在" });
    if (result.kind === "conflict") return reply.code(409).send({ error: "任务已在其他位置更新，请刷新后重试", item: result.item });
    return { item: result.item };
  });

  app.post("/api/work-items/:id/move", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = z.object({ expectedVersion: z.coerce.number().int().positive(), status: z.enum(WORK_ITEM_STATUSES), actorName: z.string().max(300).optional() }).parse(request.body);
    const result = workCenter.update(id, body.expectedVersion, { status: body.status }, body.actorName);
    if (result.kind === "missing") return reply.code(404).send({ error: "协作任务不存在" });
    if (result.kind === "conflict") return reply.code(409).send({ error: "任务已在其他位置更新，请刷新后重试", item: result.item });
    return { item: result.item };
  });

  app.post("/api/work-items/:id/comments", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = z.object({
      body: z.string().min(1).max(50_000), authorType: z.enum(["user", "codex", "member", "system"]).default("user"),
      authorId: z.string().max(300).nullable().optional(), authorName: z.string().max(300).default("本机用户"),
    }).parse(request.body);
    const comment = workCenter.addComment(id, body);
    if (!comment) return reply.code(404).send({ error: "协作任务不存在" });
    return reply.code(201).send({ comment });
  });

  app.post("/api/work-items/:id/archive", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = z.object({ expectedVersion: z.coerce.number().int().positive() }).parse(request.body);
    const result = workCenter.archive(id, body.expectedVersion);
    if (result.kind === "missing") return reply.code(404).send({ error: "协作任务不存在" });
    if (result.kind === "conflict") return reply.code(409).send({ error: "任务已在其他位置更新，请刷新后重试", item: result.item });
    return { item: result.item };
  });

  app.post("/api/work-items/automation/claim", async (request) => {
    const body = z.object({ projectId: z.string().uuid().optional(), actorName: z.string().max(300).default("Codex") }).parse(request.body ?? {});
    return { item: workCenter.claimEligible(body.projectId, body.actorName) };
  });

  app.patch("/api/work-items/:id/sync", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = z.object({
      larkRecordId: z.string().max(500).nullable().optional(),
      syncState: z.enum(["local", "synced", "pending", "conflict", "error"]),
      expectedVersion: z.coerce.number().int().positive().optional(),
    }).parse(request.body);
    const item = workCenter.markSync(id, body);
    if (!item) return reply.code(404).send({ error: "协作任务不存在" });
    return { item };
  });

  app.get("/api/control/snapshot", async () => control.snapshot());

  app.get("/api/control/preflight/scans", async (request) => {
    const query = z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) })
      .parse(request.query ?? {});
    return contentPreflight.list(query.limit);
  });

  app.post("/api/control/preflight/text", async (request, reply) => {
    const body = z.object({ text: z.string().min(1).max(100_000) }).parse(request.body);
    const scan = contentPreflight.scanText(body.text);
    return reply.code(scan.status === "passed" ? 200 : 422).send(scan);
  });

  app.post("/api/control/preflight/image", async (request, reply) => {
    const body = z.object({ path: z.string().min(1) }).parse(request.body);
    const scan = contentPreflight.scanImage(body.path);
    return reply.code(scan.status === "passed" ? 200 : 422).send(scan);
  });

  app.post("/api/control/preflight/audio", async (request, reply) => {
    const body = z.object({
      path: z.string().min(1),
      transcript: z.string().max(200_000).optional(),
    }).parse(request.body);
    const scan = await contentPreflight.scanAudio(body.path, body.transcript);
    return reply.code(scan.status === "passed" ? 200 : 422).send(scan);
  });

  app.get("/api/control/settings", async () => ({
    enabled: database.setting("larkControlEnabled", false),
    ownerOpenId: database.setting("larkOwnerOpenId", ""),
    hostId: database.setting("controlHostId", "home"),
    hostRole: database.setting("controlHostRole", "home"),
    baseToken: database.setting("larkBaseToken", ""),
    chatId: database.setting("larkControlChatId", ""),
    driveFolderToken: database.setting("larkDriveFolderToken", ""),
  }));

  app.patch("/api/control/settings", async (request) => {
    const body = z.object({
      enabled: z.boolean().optional(),
      ownerOpenId: z.string().max(300).optional(),
      hostId: z.string().min(1).max(100).optional(),
      hostRole: z.enum(["home", "office", "worker"]).optional(),
      baseToken: z.string().max(500).optional(),
      chatId: z.string().max(500).optional(),
      driveFolderToken: z.string().max(500).optional(),
    }).parse(request.body);
    const mapping = {
      enabled: "larkControlEnabled",
      ownerOpenId: "larkOwnerOpenId",
      hostId: "controlHostId",
      hostRole: "controlHostRole",
      baseToken: "larkBaseToken",
      chatId: "larkControlChatId",
      driveFolderToken: "larkDriveFolderToken",
    } as const;
    for (const [key, value] of Object.entries(body)) {
      database.setSetting(mapping[key as keyof typeof mapping], value);
    }
    return {
      enabled: database.setting("larkControlEnabled", false),
      ownerOpenId: database.setting("larkOwnerOpenId", ""),
      hostId: database.setting("controlHostId", "home"),
      hostRole: database.setting("controlHostRole", "home"),
      baseToken: database.setting("larkBaseToken", ""),
      chatId: database.setting("larkControlChatId", ""),
      driveFolderToken: database.setting("larkDriveFolderToken", ""),
    };
  });

  app.get("/api/control/commands", async (request) => {
    const query = z.object({
      status: z.enum([
        "pending_confirmation", "awaiting_approval", "queued", "assigned",
        "running", "completed", "failed", "blocked", "cancelled",
      ]).optional(),
      assignedHostId: z.string().min(1).optional(),
    }).parse(request.query ?? {});
    return control.listCommands(query.status, query.assignedHostId);
  });

  app.post("/api/control/commands", async (request, reply) => {
    const body = z.object({
      id: z.string().uuid().optional(),
      idempotencyKey: z.string().min(8).max(300),
      source: z.enum(["lark_message", "lark_base", "local_api", "system"]).default("local_api"),
      sourceMessageId: z.string().nullable().optional(),
      requestedBy: z.string().min(1),
      action: z.enum(CONTROL_COMMAND_ACTIONS),
      risk: z.enum(["low", "medium", "high", "paid", "destructive"]).optional(),
      projectId: z.string().uuid().nullable().optional(),
      episodeNumbers: z.array(z.coerce.number().int().positive()).max(100).default([]),
      taskIds: z.array(z.string().uuid()).max(500).default([]),
      platform: z.enum(["jimeng", "xiaoyunque"]).nullable().optional(),
      accountId: z.enum(PLATFORM_ACCOUNT_IDS).nullable().optional(),
      requestedHostId: z.string().nullable().optional(),
      payload: z.record(z.string(), z.unknown()).default({}),
      pendingConfirmation: z.boolean().default(false),
      requiresApproval: z.boolean().optional(),
    }).parse(request.body);
    const result = control.createCommand(body);
    return reply.code(result.created ? 201 : 200).send(result);
  });

  app.post("/api/control/commands/import-assignment", async (request, reply) => {
    const body = z.object({
      id: z.string().uuid(),
      idempotencyKey: z.string().min(8).max(300),
      requestedBy: z.string().min(1),
      action: z.enum(CONTROL_COMMAND_ACTIONS),
      risk: z.enum(["low", "medium", "high", "paid", "destructive"]),
      projectId: z.string().uuid().nullable().optional(),
      episodeNumbers: z.array(z.coerce.number().int().positive()).max(100).default([]),
      taskIds: z.array(z.string().uuid()).max(500).default([]),
      platform: z.enum(["jimeng", "xiaoyunque"]).nullable().optional(),
      accountId: z.enum(PLATFORM_ACCOUNT_IDS).nullable().optional(),
      requestedHostId: z.string().nullable().optional(),
      assignedHostId: z.string().min(1),
      leaderEpoch: z.coerce.number().int().positive(),
      requiresApproval: z.boolean(),
      payload: z.record(z.string(), z.unknown()).default({}),
      approvalEvidence: z.record(z.string(), z.unknown()).nullable(),
      assignmentEnvelope: z.object({
        version: z.literal(1),
        keyId: z.string().min(1).max(128),
        issuedAt: z.string().datetime(),
        expiresAt: z.string().datetime(),
        bodySha256: z.string().regex(/^[0-9a-f]{64}$/i),
        signature: z.string().regex(/^[0-9a-f]{64}$/i),
      }),
    }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.requestedBy) {
      return reply.code(403).send({ error: "远程分配不是由片场管理员发起" });
    }
    const result = control.importAssignedCommand({
      ...body,
      source: "lark_base",
    });
    return reply.code(result.created ? 201 : 200).send(result);
  });

  app.post("/api/control/commands/parse-lark-message", async (request, reply) => {
    const body = z.object({
      text: z.string().min(1).max(5000),
      messageId: z.string().min(3).max(300),
      requestedBy: z.string().min(1).max(300),
    }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.requestedBy) {
      return reply.code(403).send({ error: "当前飞书用户没有片场生产控制权限" });
    }
    const result = control.parseNaturalLanguage(body);
    return reply.code(result.created ? 201 : 200).send(result);
  });

  app.post("/api/control/commands/:id/cancel", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({ requestedBy: z.string().min(1) }).parse(request.body);
    return control.cancelCommand(id, body.requestedBy);
  });

  app.post("/api/control/commands/:id/route", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      leaderHostId: z.string().min(1),
      leaderEpoch: z.coerce.number().int().nonnegative(),
    }).parse(request.body);
    return control.routeCommand(id, body.leaderHostId, body.leaderEpoch);
  });

  app.post("/api/control/commands/:id/claim", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({ hostId: z.string().min(1) }).parse(request.body);
    return control.claimCommand(id, body.hostId);
  });

  app.post("/api/control/commands/:id/execute", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({ hostId: z.string().min(1) }).parse(request.body);
    return controlExecutor.execute(id, body.hostId);
  });

  app.post("/api/control/commands/:id/progress", async (request) => {
    const { id } = request.params as { id: string };
    const command = control.getCommand(id);
    if (!command) throw new Error("控制命令不存在");
    const body = z.object({
      hostId: z.string().min(1),
      kind: z.enum([
        "accepted", "assigned", "started", "heartbeat", "stage_completed",
        "awaiting_platform", "awaiting_review", "completed", "blocked",
        "approval_required", "failed",
      ]),
      current: z.coerce.number().int().nonnegative().default(0),
      total: z.coerce.number().int().nonnegative().default(0),
      message: z.string().min(1).max(2000),
      metadata: z.record(z.string(), z.unknown()).default({}),
    }).parse(request.body);
    if (command.assignedHostId && command.assignedHostId !== body.hostId) {
      throw new Error("当前主机不能回写其他主机的命令进度");
    }
    return control.addProgress({
      subjectType: "command", subjectId: id, ...body,
    });
  });

  app.post("/api/control/commands/:id/complete", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      hostId: z.string().min(1),
      result: z.record(z.string(), z.unknown()).default({}),
    }).parse(request.body);
    return control.completeCommand(id, body.hostId, body.result);
  });

  app.post("/api/control/commands/:id/reconcile-remote", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      assignedHostId: z.string().min(1),
      leaderEpoch: z.coerce.number().int().positive(),
      status: z.enum(["completed", "failed", "blocked"]),
      result: z.record(z.string(), z.unknown()).nullable().optional(),
      errorMessage: z.string().max(5000).nullable().optional(),
      approvalEvidence: z.record(z.string(), z.unknown()).nullable(),
      assignmentEnvelope: z.object({
        version: z.literal(1),
        keyId: z.string().min(1).max(128),
        issuedAt: z.string().datetime(),
        expiresAt: z.string().datetime(),
        bodySha256: z.string().regex(/^[0-9a-f]{64}$/i),
        signature: z.string().regex(/^[0-9a-f]{64}$/i),
      }),
      resultEnvelope: z.object({
        version: z.literal(1),
        keyId: z.string().min(1).max(128),
        issuedAt: z.string().datetime(),
        expiresAt: z.string().datetime(),
        bodySha256: z.string().regex(/^[0-9a-f]{64}$/i),
        signature: z.string().regex(/^[0-9a-f]{64}$/i),
      }),
    }).parse(request.body);
    return control.reconcileRemoteCommand({ commandId: id, ...body });
  });

  app.post("/api/control/commands/:id/fail", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      hostId: z.string().min(1),
      errorMessage: z.string().min(1).max(5000),
    }).parse(request.body);
    return control.failCommand(id, body.hostId, body.errorMessage);
  });

  app.get("/api/control/hosts", async () => ({
    leader: control.currentLeader(),
    hosts: control.listHosts(),
    accountBindings: control.listAccountBindings(),
  }));

  app.post("/api/control/hosts/register", async (request, reply) => {
    const body = z.object({
      id: z.string().min(1).max(100),
      name: z.string().min(1).max(200),
      role: z.enum(["home", "office", "worker"]).default("worker"),
      capabilities: z.object({
        platforms: z.array(z.enum(["jimeng", "xiaoyunque"])).default([]),
        cliBackends: z.array(z.enum(["jimeng", "xiaoyunque"])).default([]),
        maxConcurrency: z.object({
          jimeng: z.coerce.number().int().nonnegative().optional(),
          xiaoyunque: z.coerce.number().int().nonnegative().optional(),
        }).default({}),
      }),
      activeLoad: z.coerce.number().int().nonnegative().default(0),
    }).parse(request.body);
    return reply.code(201).send(control.registerHost(body));
  });

  app.post("/api/control/hosts/import-heartbeat", async (request) => {
    const body = z.object({
      hostId: z.string().min(1).max(100),
      name: z.string().min(1).max(200),
      role: z.enum(["home", "office", "worker"]),
      status: z.enum(["online", "stale", "offline", "blocked"]),
      capabilities: z.object({
        platforms: z.array(z.enum(["jimeng", "xiaoyunque"])),
        cliBackends: z.array(z.enum(["jimeng", "xiaoyunque"])),
        maxConcurrency: z.object({
          jimeng: z.coerce.number().int().nonnegative().optional(),
          xiaoyunque: z.coerce.number().int().nonnegative().optional(),
        }),
      }),
      activeLoad: z.coerce.number().int().nonnegative(),
      leaderEpoch: z.coerce.number().int().nonnegative(),
      heartbeatAt: z.string().datetime(),
      heartbeatEnvelope: z.object({
        version: z.literal(1),
        keyId: z.string().min(1).max(128),
        issuedAt: z.string().datetime(),
        expiresAt: z.string().datetime(),
        bodySha256: z.string().regex(/^[0-9a-f]{64}$/i),
        signature: z.string().regex(/^[0-9a-f]{64}$/i),
      }),
    }).parse(request.body);
    return control.importRemoteHostHeartbeat(body);
  });

  app.post("/api/control/hosts/:id/heartbeat", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      activeLoad: z.coerce.number().int().nonnegative().optional(),
      status: z.enum(["online", "stale", "offline", "blocked"]).optional(),
      capabilities: z.object({
        platforms: z.array(z.enum(["jimeng", "xiaoyunque"])),
        cliBackends: z.array(z.enum(["jimeng", "xiaoyunque"])),
        maxConcurrency: z.object({
          jimeng: z.coerce.number().int().nonnegative().optional(),
          xiaoyunque: z.coerce.number().int().nonnegative().optional(),
        }),
      }).optional(),
    }).parse(request.body ?? {});
    return control.heartbeatHost(id, body);
  });

  app.post("/api/control/hosts/:id/account-bindings", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      platform: z.enum(["jimeng", "xiaoyunque"]),
      accountId: z.enum(PLATFORM_ACCOUNT_IDS),
      label: z.string().max(200).optional(),
      enabled: z.boolean().default(true),
    }).parse(request.body);
    return reply.code(201).send(control.bindAccount({ hostId: id, ...body }));
  });

  app.post("/api/control/leader/acquire", async (request) => {
    const body = z.object({
      hostId: z.string().min(1),
      ttlSeconds: z.coerce.number().int().min(30).max(300).default(90),
    }).parse(request.body);
    return control.acquireLeader(body.hostId, body.ttlSeconds);
  });

  app.post("/api/control/leader/takeover", async (request) => {
    const body = z.object({
      hostId: z.string().min(1),
      expectedEpoch: z.coerce.number().int().nonnegative(),
      approvedBy: z.string().min(1),
      approvalId: z.string().uuid(),
      ttlSeconds: z.coerce.number().int().min(30).max(300).default(90),
    }).parse(request.body);
    const approval = control.getApproval(body.approvalId);
    if (!approval || approval.status !== "approved" || approval.action !== "takeover_leader") {
      throw new Error("人工接管缺少有效的已批准审批记录");
    }
    if (approval.decidedBy !== body.approvedBy) {
      throw new Error("人工接管审批人与请求中的批准人不一致");
    }
    return control.takeoverLeader(body);
  });

  app.post("/api/control/leader/observe", async (request) => {
    const body = z.object({ epoch: z.coerce.number().int().nonnegative() }).parse(request.body);
    return control.observeLeaderEpoch(body.epoch);
  });

  app.post("/api/control/commands/:id/complete-takeover", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      hostId: z.string().min(1),
      leaderEpoch: z.coerce.number().int().positive(),
      approvalId: z.string().uuid(),
    }).parse(request.body);
    return control.completeTakeoverCommand(id, body);
  });

  app.post("/api/control/commands/:id/takeover-assigned", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      hostId: z.string().min(1),
      approvedBy: z.string().min(1),
      approvalId: z.string().uuid(),
    }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.approvedBy) throw new Error("远程接管审批人不是片场管理员");
    return control.takeoverFromAssignedCommand({ commandId: id, ...body });
  });

  app.get("/api/control/incidents", async (request) => {
    const query = z.object({
      status: z.enum(["open", "diagnosing", "diagnosis_failed", "awaiting_approval", "resolved", "ignored"]).optional(),
    }).parse(request.query ?? {});
    return control.listIncidents(query.status);
  });

  app.post("/api/control/incidents/record", async (request, reply) => {
    const body = z.object({
      idempotencyKey: z.string().min(1).max(500).optional(),
      projectId: z.string().uuid().nullable().optional(),
      assetId: z.string().min(1).max(500).nullable().optional(),
      taskId: z.string().uuid().nullable().optional(),
      platform: z.enum(["jimeng", "xiaoyunque"]).nullable().optional(),
      stage: z.string().min(1).max(200),
      errorCode: z.string().min(1).max(200),
      message: z.string().min(1).max(10_000),
      category: z.enum([
        "input_asset", "image_semantic_quality", "prompt_compliance", "audio_compliance",
        "auth_or_risk_control", "platform_ui_change", "network", "resource_limit",
        "unknown_submission", "output_quality", "archive_or_sync",
      ]).optional(),
      evidence: z.record(z.string(), z.unknown()).default({}),
      notifyLark: z.boolean().optional(),
    }).parse(request.body);
    const incident = control.recordIncident(body);
    events.publish("control.incident.recorded", { incidentId: incident.id, fingerprint: incident.fingerprint });
    return reply.code(201).send(incident);
  });

  app.post("/api/control/incidents/:id/diagnosis", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.record(z.string(), z.unknown()).parse(request.body);
    return control.saveDiagnosis(id, body);
  });

  app.post("/api/control/incidents/:id/resolve", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      resolvedBy: z.string().min(1).max(300),
      reason: z.string().min(1).max(2000),
    }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.resolvedBy) return reply.code(403).send({ error: "只有飞书控制管理员可解除故障隔离" });
    return control.resolveIncident(id, body);
  });

  app.post("/api/control/incidents/:id/reopen", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      reopenedBy: z.string().min(1).max(300),
      reason: z.string().min(1).max(2000),
    }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.reopenedBy) return reply.code(403).send({ error: "只有飞书控制管理员可重新打开故障" });
    return control.reopenIncident(id, body);
  });

  app.post("/api/control/incidents/:id/repair-verifications", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      approvalId: z.string().uuid(),
      verifiedBy: z.string().min(1).max(300),
      method: z.string().min(1).max(500),
      evidence: z.record(z.string(), z.unknown()),
    }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.verifiedBy) {
      return reply.code(403).send({ error: "只有飞书控制管理员可登记修复复检凭证" });
    }
    try {
      return reply.code(201).send(control.createIncidentRepairVerification(id, body));
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/control/diagnosis-jobs", async (request) => {
    const query = z.object({
      status: z.enum(["queued", "running", "completed", "failed"]).optional(),
    }).parse(request.query ?? {});
    return control.listDiagnosisJobs(query.status);
  });

  app.post("/api/control/diagnosis-jobs/:id/retry", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z.object({ requestedBy: z.string().min(1).max(300) }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.requestedBy) return reply.code(403).send({ error: "只有飞书控制管理员可重排Codex诊断" });
    return control.retryDiagnosisJob(id, body.requestedBy);
  });

  app.post("/api/control/diagnosis-jobs/:id/claim", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      claimedBy: z.string().min(1).max(200),
      leaseSeconds: z.coerce.number().int().min(120).max(1800).default(900),
    }).parse(request.body);
    return control.claimDiagnosisJob(id, body.claimedBy, body.leaseSeconds);
  });

  app.post("/api/control/diagnosis-jobs/:id/heartbeat", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      claimedBy: z.string().min(1).max(200),
      leaseSeconds: z.coerce.number().int().min(120).max(1800).default(900),
    }).parse(request.body);
    return control.heartbeatDiagnosisJob(id, body.claimedBy, body.leaseSeconds);
  });

  app.post("/api/control/diagnosis-jobs/:id/complete", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      claimedBy: z.string().min(1).max(200),
      diagnosis: z.record(z.string(), z.unknown()),
    }).parse(request.body);
    return control.completeDiagnosisJob(id, body.claimedBy, body.diagnosis);
  });

  app.post("/api/control/diagnosis-jobs/:id/fail", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      claimedBy: z.string().min(1).max(200),
      message: z.string().min(1).max(5000),
    }).parse(request.body);
    control.failDiagnosisJob(id, body.claimedBy, body.message);
    return { ok: true };
  });

  app.post("/api/control/playbooks", async (request, reply) => {
    const body = z.object({
      id: z.string().uuid().optional(),
      fingerprint: z.string().length(64),
      title: z.string().min(1).max(500),
      conditions: z.record(z.string(), z.unknown()).default({}),
      action: z.record(z.string(), z.unknown()).default({}),
      verification: z.record(z.string(), z.unknown()).default({}),
      automatic: z.boolean().default(false),
      maxAutomaticRuns: z.coerce.number().int().min(0).max(1).default(1),
      validUntil: z.string().datetime().nullable().default(null),
    }).parse(request.body);
    return reply.code(201).send(control.upsertPlaybook(body));
  });

  app.get("/api/control/approvals", async (request) => {
    const query = z.object({
      status: z.enum(["pending", "approved", "rejected", "expired"]).optional(),
    }).parse(request.query ?? {});
    return control.listApprovals(query.status);
  });

  app.post("/api/control/approvals", async (request, reply) => {
    const body = z.object({
      commandId: z.string().uuid().nullable().optional(),
      incidentId: z.string().uuid().nullable().optional(),
      action: z.string().min(1).max(200),
      requestedBy: z.string().min(1),
      reason: z.string().min(1).max(2000),
      ttlMinutes: z.coerce.number().int().min(1).max(10080).default(1440),
    }).parse(request.body);
    return reply.code(201).send(control.requestApproval(body));
  });

  app.post("/api/control/approvals/:id/decision", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      approved: z.boolean(),
      decidedBy: z.string().min(1),
      reason: z.string().max(2000).optional(),
    }).parse(request.body);
    const owner = database.setting<string>("larkOwnerOpenId", "");
    if (owner && owner !== body.decidedBy) throw new Error("只有片场管理员可以审批生产操作");
    return control.decideApproval(id, body);
  });

  app.get("/api/control/assets/replicas", async (request) => {
    const query = z.object({
      assetId: z.string().optional(),
      hostId: z.string().optional(),
      state: z.enum(["available", "missing", "transferring", "invalid"]).optional(),
    }).parse(request.query ?? {});
    return control.listAssetReplicas(query);
  });

  app.post("/api/control/assets/replicas", async (request, reply) => {
    const body = z.object({
      assetId: z.string().optional(),
      version: z.coerce.number().int().positive().default(1),
      checksum: z.string().regex(/^[a-f0-9]{64}$/i),
      hostId: z.string().min(1),
      localPath: z.string().min(1),
      kind: z.string().min(1).max(100),
      state: z.enum(["available", "missing", "transferring", "invalid"]).default("available"),
      verifiedAt: z.string().datetime().nullable().optional(),
      transcript: z.string().max(200_000).optional(),
    }).parse(request.body);
    const extension = extname(body.localPath).toLowerCase();
    let preflight = null;
    if ([".png", ".jpg", ".jpeg", ".webp"].includes(extension)) {
      preflight = contentPreflight.scanImage(body.localPath);
    } else if ([".aac", ".flac", ".m4a", ".mp3", ".ogg", ".wav"].includes(extension)) {
      preflight = await contentPreflight.scanAudio(body.localPath, body.transcript);
    }
    if (preflight && preflight.status !== "passed") {
      return reply.code(422).send({
        error: "资产预检未通过，禁止登记为可用副本",
        preflight,
      });
    }
    if (preflight && preflight.checksum.toLowerCase() !== body.checksum.toLowerCase()) {
      return reply.code(422).send({
        error: "资产登记SHA-256与实际文件不一致",
        expected: body.checksum,
        actual: preflight.checksum,
        preflight,
      });
    }
    const replicaInput = { ...body };
    delete replicaInput.transcript;
    return reply.code(201).send({
      ...control.registerAssetReplica(replicaInput),
      preflight,
    });
  });

  app.post("/api/control/transfers", async (request, reply) => {
    const body = z.object({
      commandId: z.string().uuid().nullable().optional(),
      sourceHostId: z.string().min(1),
      targetHostId: z.string().min(1),
      assetIds: z.array(z.string().min(1)).min(1).max(100),
      retentionDays: z.coerce.number().int().min(1).max(30).default(7),
    }).parse(request.body);
    return reply.code(201).send(createAssetTransferPackage(control, body));
  });

  app.get("/api/control/transfers/:id/inspect", async (request) => {
    const { id } = request.params as { id: string };
    const query = z.object({ packagePath: z.string().optional() }).parse(request.query ?? {});
    const inspected = inspectAssetTransferPackage(control, id, query.packagePath);
    return { transfer: inspected.transfer, manifest: inspected.manifest, packagePath: inspected.packagePath };
  });

  app.post("/api/control/transfers/:id/mark-uploaded", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({ driveFileToken: z.string().min(1) }).parse(request.body);
    return control.updateTransfer(id, { status: "uploaded", driveFileToken: body.driveFileToken });
  });

  app.post("/api/control/transfers/:id/mark-expired", async (request) => {
    const { id } = request.params as { id: string };
    const transfer = control.getTransfer(id);
    if (!transfer) throw new Error("临时素材包不存在");
    if (!transfer.driveFileToken) throw new Error("临时素材包没有飞书文件，不能标记为已清理");
    return control.updateTransfer(id, { status: "expired" });
  });

  app.post("/api/control/transfers/:id/install", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      targetHostId: z.string().min(1),
      packagePath: z.string().optional(),
      targetRoot: z.string().min(1),
    }).parse(request.body);
    return installAssetTransferPackage(control, { transferId: id, ...body });
  });

  app.get("/api/control/outbox", async (request) => {
    const query = z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(request.query ?? {});
    return control.listOutbox(query.limit);
  });

  app.post("/api/control/outbox/:id/ack", async (request) => {
    const { id } = request.params as { id: string };
    control.ackOutbox(id);
    return { ok: true };
  });

  app.post("/api/control/outbox/:id/fail", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({ message: z.string().min(1).max(5000) }).parse(request.body);
    control.failOutbox(id, body.message);
    return { ok: true };
  });

  app.get("/api/settings/grsai", async () => ({
    configured: Boolean(readGrsaiApiKey()),
    model: "gpt-image-2",
    baseUrl: "https://grsai.dakka.com.cn",
  }));

  app.post("/api/settings/grsai", async (request, reply) => {
    const body = z
      .object({ apiKey: z.string().min(20).max(300) })
      .parse(request.body);
    if (!body.apiKey.startsWith("sk-")) {
      return reply.code(400).send({ error: "GRS AI API Key 格式不正确" });
    }
    saveGrsaiApiKey(body.apiKey);
    return {
      configured: true,
      model: "gpt-image-2",
    };
  });

  app.get("/api/settings/openai-writing", async () => ({
    configured: false,
    enabled: false,
    provider: "paused",
    models: [],
    reason: "项目已切换为 Codex 分层执行；ChatGPT Thinking 创作节点暂时停用",
  }));

  app.post("/api/settings/openai-writing", async (_request, reply) => {
    return reply.code(409).send({ error: "ChatGPT Thinking 创作节点已暂停，当前仅使用 Codex 分层执行" });
  });

  app.get("/api/events", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": request.headers.origin ?? API_ORIGINS[0],
    });
    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    const send = (event: DramaEvent) => {
      reply.raw.write(`event: update\ndata: ${JSON.stringify(event)}\n\n`);
    };
    events.on("event", send);
    request.raw.on("close", () => events.off("event", send));
  });

  app.get("/api/projects/:projectId/edit-board", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    if (!database.getProject(projectId)) return reply.code(404).send({ error: "项目不存在" });
    return buildEditBoard(database, projectId);
  });

  app.get("/api/projects/:projectId/platform-accounts", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    if (!database.getProject(projectId)) return reply.code(404).send({ error: "项目不存在" });
    return database.listPlatformAccounts(projectId);
  });

  app.patch("/api/projects/:projectId/platform-accounts/:accountId", async (request, reply) => {
    const { projectId, accountId } = z.object({
      projectId: z.string().uuid(), accountId: z.string().uuid(),
    }).parse(request.params);
    const body = z.object({
      displayName: z.string().trim().min(1).max(80).optional(),
      backend: z.enum(["cli", "canvas"]).optional(),
      canvasMode: z.enum(["none", "mirror", "fixed"]).optional(),
      enabled: z.boolean().optional(),
      expectedOAuthIdentity: z.string().trim().max(200).nullable().optional(),
      points: z.number().finite().min(0).max(1_000_000_000_000).nullable().optional(),
      membershipExpiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
        const parsed = new Date(`${value}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
      }, "会员到期日期无效").nullable().optional(),
      monthlyPointsResetDay: z.number().int().min(1).max(31).nullable().optional(),
      monthlyPointsResetTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
    }).parse(request.body ?? {});
    try {
      const account = database.updatePlatformAccount(projectId, accountId, body);
      events.publish("platform-account.updated", { projectId, accountId });
      return account;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/tasks/:taskId/video", async (request, reply) => {
    const { taskId } = z.object({ taskId: z.string().uuid() }).parse(request.params);
    let media: ReturnType<typeof resolveTaskVideo>;
    try {
      media = resolveTaskVideo(database, taskId);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
    const size = media.stat.size;
    const etag = `"${media.artifact.checksum || `${size}-${Math.trunc(media.stat.mtimeMs)}`}"`;
    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Type", "video/mp4");
    reply.header("ETag", etag);
    reply.header("Cache-Control", "private, max-age=0, must-revalidate");
    if (request.headers["if-none-match"] === etag) return reply.code(304).send();
    const range = request.headers.range;
    if (!range) {
      reply.header("Content-Length", size);
      return reply.send(createReadStream(media.path));
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match || (!match[1] && !match[2])) {
      reply.header("Content-Range", `bytes */${size}`);
      return reply.code(416).send();
    }
    const suffixLength = !match[1] && match[2] ? Number(match[2]) : null;
    const start = suffixLength != null
      ? Math.max(0, size - Math.min(size, suffixLength))
      : Number(match[1]);
    const end = match[2] && match[1] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
      reply.header("Content-Range", `bytes */${size}`);
      return reply.code(416).send();
    }
    const boundedEnd = Math.min(end, size - 1);
    reply.code(206);
    reply.header("Content-Range", `bytes ${start}-${boundedEnd}/${size}`);
    reply.header("Content-Length", boundedEnd - start + 1);
    return reply.send(createReadStream(media.path, { start, end: boundedEnd }));
  });

  app.post("/api/projects/:projectId/shots/:shotId/revisions", async (request, reply) => {
    const { projectId, shotId } = z.object({
      projectId: z.string().uuid(),
      shotId: z.string().uuid(),
    }).parse(request.params);
    const body = z.object({
      instruction: z.string().trim().min(2).max(10_000),
      platform: z.enum(["jimeng", "xiaoyunque"]),
      accountKey: z.string().trim().regex(/^account[1-9]\d*$/),
      idempotencyKey: z.string().trim().min(8).max(200),
    }).parse(request.body);
    const shot = database.getStoryboardShot(shotId);
    if (!shot || shot.projectId !== projectId || shot.scopeKind !== "formal") {
      return reply.code(404).send({ error: "正式故事板 Shot 不存在" });
    }
    const active = database.listShotVideoRevisions(projectId).find((revision) =>
      revision.shotId === shotId && [
        "rewriting", "validating", "queued", "generating", "candidate_ready", "needs_reconcile",
      ].includes(revision.status),
    );
    const existingByKey = database.db.prepare(
      "SELECT id FROM shot_video_revisions WHERE project_id = ? AND idempotency_key = ?",
    ).get(projectId, body.idempotencyKey) as { id: string } | undefined;
    if (existingByKey) return database.getShotVideoRevision(existingByKey.id);
    if (active) return reply.code(409).send({ error: "该 Shot 已有待处理候选版，请先完成对账或审批", revision: active });
    const selection = database.listShotVideoSelections(projectId).find((item) =>
      item.scopeId === shot.scopeId && item.shotNumber === shot.shotNumber,
    );
    const revision = database.createShotVideoRevision({
      projectId,
      shot,
      baseTaskId: selection?.taskId ?? null,
      instruction: body.instruction,
      idempotencyKey: body.idempotencyKey,
      requestedPlatform: body.platform,
      requestedAccountKey: body.accountKey,
    });
    shotRevisionCoordinator.enqueue(revision.id);
    events.publish("shot-video-revision.created", { projectId, revisionId: revision.id, shotId });
    return reply.code(202).send(revision);
  });

  app.post("/api/shot-video-revisions/:id/approve", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    try {
      const revision = database.approveShotVideoRevision(id);
      events.publish("shot-video-revision.approved", {
        projectId: revision.projectId,
        revisionId: revision.id,
        taskId: revision.candidateTaskId,
      });
      return revision;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/shot-video-revisions/:id/reject", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    try {
      const revision = database.rejectShotVideoRevision(id);
      events.publish("shot-video-revision.rejected", {
        projectId: revision.projectId,
        revisionId: revision.id,
        taskId: revision.candidateTaskId,
      });
      return revision;
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/projects/:projectId/episodes/:episodeNumber/jianying-drafts", async (request, reply) => {
    const { projectId, episodeNumber } = z.object({
      projectId: z.string().uuid(),
      episodeNumber: z.coerce.number().int().positive(),
    }).parse(request.params);
    if (!roughCutCoordinator) return reply.code(503).send({ error: "剪映草稿协调器未启动" });
    const selections = database.listShotVideoSelections(projectId).filter((item) =>
      database.getTask(item.taskId)?.episodeNumber === episodeNumber,
    );
    const expected = database.listStoryboardShots(projectId, episodeNumber)
      .filter((shot) => shot.scopeKind === "formal");
    if (!expected.length || selections.length !== expected.length) {
      return reply.code(409).send({ error: "当前集尚未为每个 Shot 选定已批准归档版本" });
    }
    try {
      const batch = await roughCutCoordinator.rebuild(projectId, episodeNumber, {
        forceInstall: true,
        episodeNumbers: [episodeNumber],
      });
      events.publish("jianying-draft.created", { projectId, episodeNumber, batchId: batch?.id });
      return batch;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/projects/:projectId/episodes/:episodeNumber/xiaoyunque-canvas/sync", async (request, reply) => {
    const { projectId, episodeNumber } = z.object({
      projectId: z.string().uuid(),
      episodeNumber: z.coerce.number().int().positive(),
    }).parse(request.params);
    if (!database.getProject(projectId)) return reply.code(404).send({ error: "项目不存在" });
    try {
      const mirror = await xiaoyunqueCanvasMirrorCoordinator.syncEpisode(projectId, episodeNumber);
      return mirror;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/system/choose-directory", async () => ({
    path: chooseDirectoryMac(),
  }));

  app.get("/api/series-downloads", async () => ({
    available: seriesDownloader.available(),
    defaultOutputDir: seriesDownloader.defaultOutputDir(),
    jobs: seriesDownloader.list(),
  }));

  app.get("/api/series-downloads/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const job = seriesDownloader.get(id);
    return job ?? reply.code(404).send({ error: "下载任务不存在" });
  });

  app.post("/api/series-downloads", async (request, reply) => {
    const body = z.object({
      input: z.string().trim().min(1).max(20_000),
      outputDir: z.string().trim().min(1).max(2_000),
      threads: z.coerce.number().int().min(1).max(20).default(3),
      confirmed: z.literal(true),
    }).parse(request.body);
    const job = seriesDownloader.start(body.input, body.outputDir, body.threads);
    events.publish("series-download.started", { jobId: job.id, outputDir: job.outputDir });
    return reply.code(201).send(job);
  });

  app.post("/api/series-downloads/:id/cancel", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const job = seriesDownloader.cancel(id);
    if (!job) return reply.code(404).send({ error: "下载任务不存在" });
    events.publish("series-download.cancelled", { jobId: id });
    return job;
  });

  app.get("/api/series-library", async () => ({ items: seriesLibrary.list() }));

  app.post("/api/series-library/scan", async (request, reply) => {
    const body = z.object({
      rootPath: z.string().trim().min(1).max(4_000),
      title: z.string().trim().min(1).max(200).optional(),
      sourceUrl: z.string().trim().max(4_000).nullable().optional(),
    }).parse(request.body);
    try {
      const item = await seriesLibrary.scan(body.rootPath, { title: body.title, sourceUrl: body.sourceUrl });
      events.publish("series-library.scanned", { id: item.id, rootPath: item.rootPath, episodeCount: item.episodeCount });
      return reply.code(201).send(item);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/series-analysis/capabilities", async () => ({
    ...seriesAnalysis.capabilities(),
    defaultOutputDir: database.setting("seriesAnalysisLastOutputDir", join(homedir(), "Desktop", "漫剧剧本解析")),
  }));

  app.get("/api/series-analysis/lele-settings", async () => {
    const settings=getLeleSettings(database);
    return settings;
  });

  app.post("/api/series-analysis/lele-install", async (request, reply) => {
    const {sourceDir}=z.object({sourceDir:z.string().trim().min(1).max(2_000).optional()}).parse(request.body??{});
    const result=installLelePackage(sourceDir); events.publish("series-analysis.lele-installed",result);
    return reply.send(result);
  });

  app.post("/api/series-analysis/lele-settings", async (request) => {
    const body=z.object({baseUrl:z.string().trim().min(1).max(2_000).optional(),prompt:z.string().trim().min(80).max(100_000).optional(),promptProfile:z.enum(["original","custom"]).optional(),retryCount:z.coerce.number().int().min(0).max(20).optional(),apiKey:z.string().trim().max(2_000).optional()}).parse(request.body);
    const settings=updateLeleSettings(database,body);
    return settings;
  });

  app.post("/api/series-analysis/lele-test", async () => seriesAnalysis.testMultimodalConnection());

  app.post("/api/series-analysis/inspect", async (request) => {
    const { sourceDir } = z.object({ sourceDir: z.string().trim().min(1).max(2_000) }).parse(request.body);
    const episodes = discoverSeriesEpisodes(sourceDir);
    return { title: basename(resolve(sourceDir)), episodes, episodeStart: episodes[0]?.episode ?? null, episodeEnd: episodes.at(-1)?.episode ?? null };
  });

  app.get("/api/series-analysis", async () => ({ jobs: seriesAnalysis.list() }));

  app.get("/api/series-analysis/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return seriesAnalysis.get(id) ?? reply.code(404).send({ error: "解析任务不存在" });
  });

  app.post("/api/series-analysis", async (request, reply) => {
    const body = z.object({
      sourceDir: z.string().trim().min(1).max(2_000), outputDir: z.string().trim().min(1).max(2_000),
      title: z.string().trim().max(200).optional(), episodeStart: z.coerce.number().int().positive().optional(), episodeEnd: z.coerce.number().int().positive().optional(),
      frameIntervalSeconds: z.coerce.number().int().min(2).max(30).default(5), analysisDepth: z.enum(["standard", "deep"]).default("deep"), engine:z.enum(["quick","lele","evidence"]).default("quick"), candidateJobId:z.string().uuid().nullable().optional(), transcriptRoot: z.string().trim().max(2_000).optional(), rightsConfirmed: z.literal(true),
    }).parse(request.body);
    database.setSetting("seriesAnalysisLastOutputDir", body.outputDir);
    const job = seriesAnalysis.start(body);
    events.publish("series-analysis.started", { jobId: job.id, sourceDir: job.sourceDir });
    return reply.code(201).send(job);
  });

  app.post("/api/series-analysis/:id/cancel", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params); const job = seriesAnalysis.cancel(id);
    return job ?? reply.code(404).send({ error: "解析任务不存在" });
  });

  app.post("/api/series-analysis/:id/retry", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params); const job = seriesAnalysis.retry(id);
    return job ?? reply.code(404).send({ error: "解析任务不存在" });
  });

  app.post("/api/series-analysis/open", async (request, reply) => {
    const { path } = z.object({ path: z.string().trim().min(1).max(4_000) }).parse(request.body);
    const allowed = seriesAnalysis.list().some((job) => job.outputFiles.includes(path) || job.episodes.some((episode) => episode.screenplayPath === path || episode.breakdownPath === path || episode.provenancePath === path));
    if (!allowed || !existsSync(path) || !statSync(path).isFile()) return reply.code(404).send({ error: "解析结果不存在" });
    await execFileAsync("/usr/bin/open", [path]); return { ok:true };
  });

  app.post("/api/series-analysis/reveal", async (request, reply) => {
    const { path } = z.object({ path: z.string().trim().min(1).max(4_000) }).parse(request.body);
    const allowed = seriesAnalysis.list().some((job) => job.outputFiles.includes(path) || job.episodes.some((episode) => episode.screenplayPath === path || episode.breakdownPath === path || episode.provenancePath === path));
    if (!allowed || !existsSync(path) || !statSync(path).isFile()) return reply.code(404).send({ error: "解析结果不存在" });
    await execFileAsync("/usr/bin/open", ["-R", path]); return { ok:true };
  });

  app.get("/api/novel-downloads/capabilities", async () => ({
    ...novelDownloader.capabilities(),
    defaultOutputDir: database.setting("novelDownloadLastOutputDir", join(homedir(), "Downloads")),
  }));

  app.post("/api/novel-downloads/install", async (_request, reply) => {
    const result = await novelDownloader.install();
    events.publish("novel-download.components-installed", result.versions);
    return reply.send(result);
  });

  app.get("/api/novel-downloads/tomato-cover", async (request, reply) => {
    const { token } = z.object({ token: z.string().min(16).max(200) }).parse(request.query);
    const cover = await novelDownloader.tomatoCover(token);
    return reply.type(cover.contentType).send(cover.bytes);
  });

  app.post("/api/novel-downloads/search", async (request) => {
    const body = z.object({
      provider: z.enum(NOVEL_PROVIDER_IDS),
      query: z.string().trim().min(1).max(200),
    }).parse(request.body);
    return { items: await novelDownloader.search(body.provider, body.query) };
  });

  app.post("/api/novel-downloads/preview", async (request) => {
    const body = z.object({
      provider: z.enum(NOVEL_PROVIDER_IDS),
      input: z.string().trim().min(1).max(2_000),
    }).parse(request.body);
    return novelDownloader.preview(body.provider, body.input);
  });

  app.post("/api/novel-downloads/health-check", async (request) => {
    const body = z.object({
      provider: z.enum(NOVEL_PROVIDER_IDS),
      input: z.string().trim().min(1).max(2_000),
    }).parse(request.body);
    const result = await novelDownloader.healthCheck(body.provider, body.input);
    events.publish("novel-download.health-checked", result);
    return result;
  });

  app.get("/api/novel-downloads", async () => ({ jobs: novelDownloader.list() }));

  app.get("/api/novel-downloads/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const job = novelDownloader.get(id);
    return job ?? reply.code(404).send({ error: "小说下载任务不存在" });
  });

  app.post("/api/novel-downloads", async (request, reply) => {
    const body = z.object({
      provider: z.enum(NOVEL_PROVIDER_IDS),
      input: z.string().trim().min(1).max(2_000),
      outputDir: z.string().trim().min(1).max(2_000),
      formats: z.array(z.enum(["txt", "epub"])).min(1).max(2).default(["txt"]),
      rangeStart: z.coerce.number().int().positive().nullable().optional(),
      rangeEnd: z.coerce.number().int().positive().nullable().optional(),
      confirmed: z.literal(true),
    }).refine((value) => (value.rangeStart == null) === (value.rangeEnd == null), {
      message: "指定章节范围时必须同时填写开始章和结束章",
    }).refine((value) => value.rangeStart == null || value.rangeEnd == null || value.rangeEnd >= value.rangeStart, {
      message: "结束章不能早于开始章",
    }).parse(request.body);
    const preview = await novelDownloader.preview(body.provider, body.input);
    if (body.rangeEnd != null && body.rangeEnd > preview.chapterCount) {
      return reply.code(400).send({ error: `结束章不能超过目录总章数 ${preview.chapterCount}` });
    }
    database.setSetting("novelDownloadLastOutputDir", body.outputDir);
    const job = novelDownloader.start({
      preview,
      sourceInput: body.input,
      outputDir: body.outputDir,
      formats: [...new Set(body.formats)],
      rangeStart: body.rangeStart,
      rangeEnd: body.rangeEnd,
    });
    events.publish("novel-download.started", { jobId: job.id, provider: job.provider, outputDir: job.outputDir });
    return reply.code(201).send(job);
  });

  app.post("/api/novel-downloads/:id/cancel", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const job = await novelDownloader.cancel(id);
    if (!job) return reply.code(404).send({ error: "小说下载任务不存在" });
    events.publish("novel-download.cancelled", { jobId: id });
    return job;
  });

  app.post("/api/novel-downloads/:id/retry", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const job = novelDownloader.retry(id);
    if (!job) return reply.code(404).send({ error: "小说下载任务不存在" });
    events.publish("novel-download.retried", { jobId: job.id, retryOf: id });
    return reply.code(201).send(job);
  });

  app.get("/api/novel-library", async () => ({ items: database.listNovelLibraryItems() }));

  app.post("/api/novel-library/open", async (request, reply) => {
    const { path } = z.object({ path: z.string().trim().min(1).max(4_000) }).parse(request.body);
    const allowed = database.listNovelLibraryItems().some((item) => item.outputFiles.includes(path));
    if (!allowed || !existsSync(path) || !statSync(path).isFile()) {
      return reply.code(404).send({ error: "书库文件不存在或不属于本机书库" });
    }
    await execFileAsync("/usr/bin/open", [path]);
    return { ok: true };
  });

  app.post("/api/novel-library/reveal", async (request, reply) => {
    const { path } = z.object({ path: z.string().trim().min(1).max(4_000) }).parse(request.body);
    const allowed = database.listNovelLibraryItems().some((item) => item.outputFiles.includes(path));
    if (!allowed || !existsSync(path) || !statSync(path).isFile()) {
      return reply.code(404).send({ error: "书库文件不存在或不属于本机书库" });
    }
    await execFileAsync("/usr/bin/open", ["-R", path]);
    return { ok: true };
  });

  app.get("/api/knowledge-cases", async () => ({
    cases: knowledgeLibrary.listCases(),
    runs: knowledgeLibrary.listRuns(),
    cards: knowledgeLibrary.listCards(),
  }));

  app.get("/api/script-intelligence", async () => scriptIntelligence.snapshot());

  app.post("/api/script-intelligence/import", async (request, reply) => {
    const nullableCount = z.number().int().nonnegative().nullable().optional();
    const body = z.object({ entries: z.array(z.object({
      kind: z.enum(["ranking_entry", "comment", "ip_candidate"]),
      sourceName: z.string().trim().min(1).max(200),
      sourceUrl: z.string().url().max(4_000),
      observedAt: z.string().datetime({ offset: true }),
      audience: z.enum(["male", "female"]),
      title: z.string().trim().min(1).max(500),
      content: z.string().max(20_000).optional(),
      rank: z.number().int().positive().nullable().optional(),
      likes: nullableCount,
      replies: nullableCount,
      tags: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
      sampleBasis: z.string().trim().min(1).max(200).nullable().optional(),
      rightsState: z.enum(["unknown", "available_to_apply", "licensed"]).optional(),
    }).strict()).min(1).max(5_000) }).strict().parse(request.body);
    try { return reply.code(201).send(scriptIntelligence.import(body.entries)); }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/script-intelligence/runs", async (_request, reply) => {
    try { return reply.code(201).send(scriptIntelligence.startRun()); }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.patch("/api/script-intelligence/runs/:runId/recommendations/:candidateEvidenceId", async (request, reply) => {
    const params = z.object({ runId: z.string().uuid(), candidateEvidenceId: z.string().uuid() }).parse(request.params);
    const body = z.object({ status: z.enum(["accepted", "rejected"]), note: z.string().max(2_000).default("") }).strict().parse(request.body);
    try { return scriptIntelligence.select(params.runId, params.candidateEvidenceId, body.status, body.note); }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/knowledge-cases", async (request, reply) => {
    const body = z.object({
      title: z.string().trim().min(1).max(240).optional(),
      novelLibraryItemId: z.string().uuid(),
      seriesLibraryItemId: z.string().uuid(),
      rightsStatus: z.enum(["owned", "licensed", "user-provided-unverified"]),
      analysisAuthorized: z.literal(true),
      fullTextAuthorized: z.boolean().default(false),
      globalMechanismAuthorized: z.boolean().default(false),
    }).parse(request.body);
    try {
      const item = knowledgeLibrary.createCase(body);
      events.publish("knowledge-case.created", { caseId: item.id });
      return reply.code(201).send(item);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/knowledge-cases/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const item = knowledgeLibrary.getCase(id);
    if (!item) return reply.code(404).send({ error: "资料案例不存在" });
    return {
      case: item,
      sources: knowledgeLibrary.listSources(id),
      runs: knowledgeLibrary.listRuns(id),
      cards: knowledgeLibrary.listCards({ caseId: id }),
      artifacts: knowledgeLibrary.listArtifacts(id),
      alignments: knowledgeLibrary.listAlignments(id),
    };
  });

  app.post("/api/knowledge-cases/:id/runs", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { mode } = z.object({ mode: z.enum(["canary", "full"]) }).parse(request.body);
    try {
      const run = knowledgeLibrary.startRun(id, mode);
      events.publish("knowledge-run.started", { runId: run.id, caseId: id, mode });
      return reply.code(201).send(run);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/knowledge-runs/:id/cancel", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const run = knowledgeLibrary.cancelRun(id);
    return run ?? reply.code(404).send({ error: "资料库任务不存在" });
  });

  app.post("/api/knowledge-runs/:id/retry", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    try {
      const run = knowledgeLibrary.retryRun(id);
      return run ? reply.code(201).send(run) : reply.code(404).send({ error: "资料库任务不存在" });
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/knowledge-cases/:id/artifacts", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    if (!knowledgeLibrary.getCase(id)) return reply.code(404).send({ error: "资料案例不存在" });
    return { artifacts: knowledgeLibrary.listArtifacts(id) };
  });

  app.post("/api/knowledge-cases/:id/artifacts/:artifactId/open", async (request, reply) => {
    const { id, artifactId } = z.object({ id: z.string().uuid(), artifactId: z.string().uuid() }).parse(request.params);
    try {
      const artifact = knowledgeLibrary.artifactForOpen(id, artifactId);
      await execFileAsync("/usr/bin/open", [artifact.path]);
      return { ok: true };
    } catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.get("/api/knowledge-cases/:id/alignments", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    if (!knowledgeLibrary.getCase(id)) return reply.code(404).send({ error: "资料案例不存在" });
    return { alignments: knowledgeLibrary.listAlignments(id) };
  });

  app.get("/api/knowledge-cases/:id/evidence/:unitId", async (request, reply) => {
    const { id, unitId } = z.object({ id: z.string().uuid(), unitId: z.string().uuid() }).parse(request.params);
    try { return knowledgeLibrary.evidencePreview(id, unitId); }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.patch("/api/knowledge-cases/:id/fulltext", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { authorized } = z.object({ authorized: z.boolean() }).parse(request.body);
    try {
      return await knowledgeLibrary.setFullTextAuthorization(id, authorized);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/knowledge-cards", async (request) => {
    const query = z.object({
      caseId: z.string().uuid().optional(),
      status: z.enum(["candidate", "review", "published", "rejected", "suspended"]).optional(),
    }).parse(request.query);
    return { cards: knowledgeLibrary.listCards(query) };
  });

  app.get("/api/knowledge-rule-reviews", async () => ({items: knowledgeLibrary.listRuleReviews()}));

  app.post("/api/knowledge-rule-reviews/:id/retry", async (request, reply) => {
    const {id} = z.object({id: z.string().uuid()}).parse(request.params);
    try { return knowledgeLibrary.retryRuleReview(id); }
    catch (error) { return reply.code(409).send({error: error instanceof Error ? error.message : String(error)}); }
  });

  app.get("/api/knowledge-cards/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const card = knowledgeLibrary.getCard(id);
    if (!card) return reply.code(404).send({ error: "机制卡不存在" });
    return { card, versions: knowledgeLibrary.listCardVersions(id), feedback: knowledgeLibrary.listFeedback(id) };
  });

  app.post("/api/knowledge-cards/:id/review", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { decision } = z.object({ decision: z.enum(["publish", "promote", "reject", "suspend"]) }).parse(request.body);
    try {
      const card = knowledgeLibrary.reviewCard(id, decision);
      return card ?? reply.code(404).send({ error: "机制卡不存在" });
    } catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.get("/api/projects/:projectId/knowledge-context", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    try { return knowledgeLibrary.projectContext(projectId); }
    catch (error) { return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.delete("/api/projects/:projectId/knowledge-context/:cardId", async (request, reply) => {
    const { projectId, cardId } = z.object({ projectId: z.string().uuid(), cardId: z.string().uuid() }).parse(request.params);
    try { return knowledgeLibrary.unbindCardFromProject(cardId, projectId); }
    catch (error) { return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/knowledge-cards/:id/rollback", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { targetVersion, expectedVersion } = z.object({ targetVersion: z.coerce.number().int().positive(), expectedVersion: z.number().int().positive().optional() }).parse(request.body);
    try {
      const card = knowledgeLibrary.rollbackCard(id, targetVersion, expectedVersion);
      return card ?? reply.code(404).send({ error: "机制卡不存在" });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/knowledge-cards/:id/feedback", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({
      projectId: z.string().uuid().nullable().optional(),
      outcome: z.enum(["adopted", "adopted_after_revision", "rejected", "production_failed", "review_passed"]),
      notes: z.string().trim().max(2_000).optional(),
    }).parse(request.body);
    try {
      return reply.code(201).send(knowledgeLibrary.feedback(id, body));
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/knowledge-cards/:id/bind", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.body);
    try {
      return knowledgeLibrary.bindCardToProject(id, projectId);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/knowledge-search", async (request, reply) => {
    const query = z.object({
      q: z.string().trim().max(500).default(""),
      mode: z.enum(["mechanism", "case", "fulltext"]).default("mechanism"),
      caseId: z.string().uuid().optional(),
      genre: z.string().trim().max(100).optional(),
      level: z.string().trim().max(100).optional(),
      maturity: z.enum(["case_hypothesis", "cross_case_rule"]).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
    }).parse(request.query);
    try {
      return { results: await knowledgeLibrary.search(query.q, query.mode, query) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/knowledge-artifacts/open", async (request, reply) => {
    const { path } = z.object({ path: z.string().trim().min(1).max(4_000) }).parse(request.body);
    const allowed = knowledgeLibrary.listCases().some((item) => knowledgeLibrary.listArtifacts(item.id).some((artifact) => artifact.path === path));
    if (!allowed || !existsSync(path) || !statSync(path).isFile()) return reply.code(404).send({ error: "资料产物不存在" });
    await execFileAsync("/usr/bin/open", [path]);
    return { ok: true };
  });

  app.post("/api/knowledge-artifacts/reveal", async (request, reply) => {
    const { path } = z.object({ path: z.string().trim().min(1).max(4_000) }).parse(request.body);
    const allowed = knowledgeLibrary.listCases().some((item) => knowledgeLibrary.listArtifacts(item.id).some((artifact) => artifact.path === path));
    if (!allowed || !existsSync(path) || !statSync(path).isFile()) return reply.code(404).send({ error: "资料产物不存在" });
    await execFileAsync("/usr/bin/open", ["-R", path]);
    return { ok: true };
  });

  app.post("/api/projects", async (request, reply) => {
    const body = z
      .object({
        name: z.string().min(1),
        rootPath: z.string().min(1),
        visualStyle: z.enum(PROJECT_VISUAL_STYLES).default("custom"),
        visualStyleNotes: z.string().trim().max(2000).default(""),
      })
      .parse(request.body);
    const { project, created } = bindProjectFolder(database, body);
    if (created) events.publish("project.created", project);
    return reply.code(created ? 201 : 200).send(project);
  });

  app.get("/api/projects", async (request) => {
    const { archived } = request.query as { archived?: string };
    return database.listProjects(archived === "true").map(project => ({ ...project, folderStatus: projectFolderStatus(project) }));
  });

  app.post("/api/projects/:id/relocate", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { rootPath } = z.object({ rootPath: z.string().trim().min(1) }).parse(request.body);
    const result = relocateProjectFolder(database, id, rootPath);
    events.publish("project.updated", { projectId: id });
    return result;
  });

  app.patch("/api/projects/:id/visual-style", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      visualStyle: z.enum(PROJECT_VISUAL_STYLES),
      visualStyleNotes: z.string().trim().max(2000).default(""),
    }).parse(request.body);
    const project = database.updateProjectVisualStyle(id, body.visualStyle, body.visualStyleNotes);
    events.publish("project.updated", { projectId: id });
    return project;
  });

  app.delete("/api/projects/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const project = database.getProject(id);
    if (!project || project.archivedAt) return reply.code(404).send({ error: "项目不存在" });
    const archived = database.archiveProject(id);
    await writingAutomation.stopProject(id);
    events.publish("project.archived", { projectId: id, filesPreserved: true });
    return { project: archived, filesPreserved: true, rootPath: project.rootPath };
  });

  app.post("/api/projects/:id/merge-empty", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      sourceProjectId: z.string().uuid(),
      name: z.string().trim().min(1).max(200),
    }).parse(request.body);
    const target = database.getProject(id);
    const source = database.getProject(body.sourceProjectId);
    if (!target || !source) throw new Error("合并项目不存在");
    if (target.id === source.id) throw new Error("不能合并同一个项目");
    const counts = database.projectProductionCounts(source.id);
    if ([counts.tasks, counts.storyboards, counts.platform_assets, counts.batches].some((value) => Number(value) > 0)) {
      throw new Error("重复项目包含生产数据，已停止自动合并");
    }
    const runtimeScan = database.listSourceDocuments(source.id)
      .find((document) => document.kind === "runtime_scan");
    const runtimePath = runtimeScan?.metadata.sourcePath ?? runtimeScan?.originalPath;
    const runtime = typeof runtimePath === "string" && runtimePath
      ? writing.scanRuntimes(target.id, runtimePath)
      : null;
    const project = database.updateProjectIdentity(target.id, body.name);
    const archived = database.archiveProject(source.id);
    events.publish("project.merged", { projectId: target.id, archivedProjectId: source.id });
    return { project, archived, runtime, reversible: true };
  });

  app.patch("/api/projects/:id/canvases", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) {
      return reply.code(404).send({ error: "项目不存在" });
    }
    const body = z
      .object({
        jimengCanvasUrl: z
          .string()
          .trim()
          .refine(
            (value) =>
              value === "" ||
              /^https:\/\/jimeng\.jianying\.com\//i.test(value),
            "请输入即梦官网的画布链接",
          )
          .optional(),
        jimengCanvasUrl2: z
          .string()
          .trim()
          .refine(
            (value) =>
              value === "" ||
              /^https:\/\/jimeng\.jianying\.com\//i.test(value),
            "请输入即梦官网的画布链接",
          )
          .optional(),
        xiaoyunqueCanvasUrl: z
          .string()
          .trim()
          .refine(
            (value) =>
              value === "" ||
              /^https:\/\/xyq\.jianying\.com\//i.test(value),
            "请输入小云雀官网的画布链接",
          )
          .optional(),
        xiaoyunqueCanvasUrl2: z
          .string()
          .trim()
          .refine(
            (value) =>
              value === "" ||
              /^https:\/\/xyq\.jianying\.com\//i.test(value),
            "请输入小云雀官网的画布链接",
          )
          .optional(),
      })
      .parse(request.body);
    const project = database.updateProjectCanvases(id, body);
    events.publish("project.updated", { projectId: id });
    return project;
  });

  app.patch("/api/projects/:id/storage", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) {
      return reply.code(404).send({ error: "项目不存在" });
    }
    const body = z
      .object({
        videoOutputRoot: z.string().trim().min(1),
      })
      .parse(request.body);
    mkdirSync(body.videoOutputRoot, { recursive: true });
    const project = database.updateProjectStorage(
      id,
      body.videoOutputRoot,
    );
    events.publish("project.updated", { projectId: id });
    return project;
  });

  app.get("/api/projects/:id/storyboard-automation-settings", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) {
      return reply.code(404).send({ error: "项目不存在" });
    }
    return database.getStoryboardAutomationSettings(id);
  });

  app.patch("/api/projects/:id/storyboard-automation-settings", async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = database.getProject(id);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const body = z
      .object({
        enabled: z.boolean().optional(),
        promptOutputRoot: z.string().trim().max(2000).optional(),
        groupSize: z.coerce.number().int().min(1).max(50).optional(),
        breakdownMode: z.enum(["15s", "30s"]).optional(),
        shotCountPolicy: z.enum([
          "adaptive",
          "fixed-2-dialogue-gated-third",
          "fixed-3-4-dialogue-gated-fifth",
        ]).optional(),
        resumeQueued: z.boolean().optional(),
      })
      .parse(request.body);
    const previousSettings = database.getStoryboardAutomationSettings(id);
    const { resumeQueued, ...settingsPatch } = body;
    if (settingsPatch.promptOutputRoot) mkdirSync(settingsPatch.promptOutputRoot, { recursive: true });
    const settings = database.saveStoryboardAutomationSettings(id, settingsPatch);
    events.publish("storyboard.automation.settings.updated", {
      projectId: id,
      enabled: settings.enabled,
    });
    const shouldResumeQueued = resumeQueued ?? (
      body.enabled === true && previousSettings?.enabled !== true
    );
    if (settings.enabled && shouldResumeQueued) storyboardAutomationCoordinator?.resumeEnabledProjects();
    return settings;
  });

  app.post("/api/projects/:id/storyboard-automation/run", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    if (!storyboardAutomationCoordinator) {
      return reply.code(503).send({ error: "自动分镜协调器未启动" });
    }
    const body = z
      .object({
        episodeNumber: z.coerce.number().int().positive().optional(),
        scopeId: z.string().uuid().optional(),
        runIds: z.array(z.string().uuid()).min(1).max(20).optional(),
      })
      .parse(request.body ?? {});
    if (body.episodeNumber) {
      return storyboardAutomationCoordinator.advanceEpisode(
        id,
        body.episodeNumber,
        true,
        body.scopeId,
      );
    }
    if (body.runIds) {
      const launched = await storyboardAutomationCoordinator.launchQueuedBreakdownRuns(
        id,
        body.runIds,
      );
      return { status: "launched", runIds: launched };
    }
    storyboardAutomationCoordinator.resumeEnabledProjects();
    return { status: "resuming" };
  });

  app.get("/api/projects/:id/rough-cuts", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const batches = database.listRoughCutBatches(id);
    return {
      settings: database.getRoughCutSettings(id),
      batches: batches.map((batch) => ({
        ...batch,
        items: database.listRoughCutItems(batch.id),
      })),
      suggestedDraftRoot: defaultRoughCutDraftRoot(),
      subtitleEraseSettings: database.getSubtitleEraseSettings(id),
      subtitleEraseJobs: database.listSubtitleEraseJobs(id),
    };
  });

  app.get("/api/projects/:id/auto-edit-plans", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    return {
      plans: listLegacyAutoEditPlans(id),
      episodeInventory: [],
      recommendedEpisodeNumber: null,
      readOnly: true,
    };
  });

  app.get("/api/projects/:id/auto-edit-plans/:planId/runs", async (request, reply) => {
    const { id, planId } = request.params as { id: string; planId: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const plan = listLegacyAutoEditPlans(id).find((candidate) => candidate.id === planId);
    if (!plan) return reply.code(404).send({ error: "自动剪辑计划不存在" });
    return { runs: listLegacyAutoEditRuns(id, planId), readOnly: true };
  });

  app.patch("/api/projects/:id/subtitle-erase-settings", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      enabled: z.boolean().optional(),
      autoSubmitConfirmed: z.boolean().optional(),
      confirmPointSpend: z.boolean().optional(),
      detectionModel: z.string().trim().min(1).max(100).optional(),
    }).parse(request.body);
    if (body.autoSubmitConfirmed === true && body.confirmPointSpend !== true) {
      return reply.code(400).send({ error: "启用自动擦除必须确认 SoundView 约 50 积分/分钟的消费" });
    }
    const settings = database.updateSubtitleEraseSettings(id, {
      enabled: body.enabled, autoSubmitConfirmed: body.autoSubmitConfirmed,
      detectionModel: body.detectionModel,
    });
    if (settings.autoSubmitConfirmed && subtitleEraseCoordinator) {
      for (const job of database.listSubtitleEraseJobs(id).filter((item) =>
        ["awaiting_confirmation", "waiting_login", "failed"].includes(item.status))) {
        subtitleEraseCoordinator.queue(job.id);
      }
    }
    events.publish("subtitle-erase.settings", { projectId: id });
    return settings;
  });

  app.post("/api/subtitle-erase/open-login", async (_request, reply) => {
    if (!subtitleEraseCoordinator) return reply.code(503).send({ error: "字幕擦除协调器未启动" });
    await subtitleEraseCoordinator.openLogin();
    return { ok: true };
  });

  app.post("/api/subtitle-erase/:jobId/resolve", async (request, reply) => {
    if (!subtitleEraseCoordinator) return reply.code(503).send({ error: "字幕擦除协调器未启动" });
    const { jobId } = request.params as { jobId: string };
    const body = z.object({ hasSubtitles: z.boolean() }).parse(request.body);
    const job = subtitleEraseCoordinator.resolveDetection(jobId, body.hasSubtitles);
    roughCutCoordinator?.schedule(job.projectId, job.episodeNumber);
    return job;
  });

  app.post("/api/subtitle-erase/:jobId/retry", async (request, reply) => {
    if (!subtitleEraseCoordinator) return reply.code(503).send({ error: "字幕擦除协调器未启动" });
    const { jobId } = request.params as { jobId: string };
    const body = z.object({ confirmNoExistingTask: z.boolean().optional() }).parse(request.body ?? {});
    const existing = database.getSubtitleEraseJob(jobId);
    if (!existing) return reply.code(404).send({ error: "字幕擦除任务不存在" });
    if (existing.status === "needs_reconcile" && body.confirmNoExistingTask !== true) {
      return reply.code(409).send({ error: "请先在 SoundView 核对没有同一条正在处理或已完成的任务" });
    }
    return subtitleEraseCoordinator.retry(jobId);
  });

  app.patch("/api/projects/:id/caption-settings", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      enabled: z.boolean().optional(),
      scriptRoot: z.string().trim().max(1000).optional(),
    }).parse(request.body ?? {});
    if (body.scriptRoot && (!existsSync(body.scriptRoot) || !statSync(body.scriptRoot).isDirectory())) {
      return reply.code(400).send({ error: `剧本目录不存在：${body.scriptRoot}` });
    }
    const settings = database.updateCaptionSettings(id, body);
    events.publish("caption.settings", { projectId: id });
    return settings;
  });

  app.post("/api/projects/:id/caption-jobs", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      episodeNumber: z.number().int().positive(),
      roughCutBatchId: z.string().uuid().nullable().optional(),
      draftName: z.string().trim().max(200).optional(),
      draftPath: z.string().trim().max(2000).optional(),
      scriptPath: z.string().trim().max(2000).optional(),
      orientation: z.enum(["portrait", "landscape"]).optional(),
    }).parse(request.body);
    const batch = body.roughCutBatchId ? database.getRoughCutBatch(body.roughCutBatchId) : null;
    if (body.roughCutBatchId && (!batch || batch.projectId !== id)) {
      return reply.code(404).send({ error: "粗剪批次不存在" });
    }
    const draftName = body.draftName || batch?.draftName || "";
    const draftPath = body.draftPath || batch?.draftPath || "";
    if (!draftName && !draftPath) return reply.code(400).send({ error: "请指定剪映草稿名称或路径" });
    const job = createCaptionWorkOrder(database, {
      projectId: id, episodeNumber: body.episodeNumber,
      roughCutBatchId: batch?.id ?? null, draftName: draftName || basename(draftPath),
      draftPath, scriptPath: body.scriptPath, orientation: body.orientation,
    });
    events.publish("caption.queued", { projectId: id, jobId: job.id, episodeNumber: job.episodeNumber });
    return job;
  });

  app.patch("/api/caption-jobs/:jobId", async (request, reply) => {
    const { jobId } = request.params as { jobId: string };
    if (!database.getCaptionJob(jobId)) return reply.code(404).send({ error: "字幕工单不存在" });
    const body = z.object({
      status: z.enum(["queued", "recognizing", "auditing", "needs_manual", "ready", "applied", "verified", "failed"]).optional(),
      errorMessage: z.string().max(4000).nullable().optional(),
    }).parse(request.body ?? {});
    const job = database.updateCaptionJob(jobId, body);
    if (job) events.publish("caption.updated", { projectId: job.projectId, jobId });
    return job;
  });

  app.post("/api/caption-jobs/:jobId/complete-from-report", async (request, reply) => {
    const { jobId } = request.params as { jobId: string };
    const job = database.getCaptionJob(jobId);
    if (!job) return reply.code(404).send({ error: "字幕工单不存在" });
    if (!job.reportPath || !existsSync(job.reportPath)) {
      return reply.code(400).send({ error: `字幕报告不存在：${job.reportPath ?? "未设置"}` });
    }
    const issueSchema = z.object({
      code: z.string().min(1), severity: z.enum(["error", "warning"]),
      cueIndex: z.number().int().nonnegative().nullable(), message: z.string().min(1),
      actual: z.string().optional(), expected: z.string().optional(),
    });
    const report = z.object({
      status: z.enum(["needs_manual", "ready", "applied", "verified", "failed"]),
      recognitionCueCount: z.number().int().nonnegative(),
      cues: z.array(captionReportCueSchema), issues: z.array(issueSchema).default([]),
      notes: z.string().optional(),
    }).parse(JSON.parse(readFileSync(job.reportPath, "utf8")));
    const deterministicIssues = validateCaptionCues(report.cues, job.orientation);
    const issues = [...report.issues, ...deterministicIssues];
    const hasErrors = issues.some((issue) => issue.severity === "error");
    const status = report.status === "failed" ? "failed"
      : report.status === "needs_manual" || hasErrors ? "needs_manual" : report.status;
    const updated = database.updateCaptionJob(jobId, {
      status, recognitionCueCount: report.recognitionCueCount,
      issueCount: issues.length, issues,
      errorMessage: status === "failed" ? (report.notes || "字幕工单执行失败")
        : hasErrors ? "字幕规则验收未通过，已阻止标记完成" : null,
    });
    events.publish("caption.updated", { projectId: job.projectId, jobId, status });
    return updated;
  });

  app.patch("/api/projects/:id/rough-cut-settings", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      enabled: z.boolean().optional(),
      draftRoot: z.string().trim().optional(),
      analysisModel: z.string().trim().min(1).max(100).optional(),
      draftNameOverride: z.string().trim().max(120).optional(),
    }).parse(request.body);
    const current = database.getRoughCutSettings(id);
    const draftRoot = body.draftRoot || current.draftRoot || defaultRoughCutDraftRoot();
    if ((body.enabled ?? current.enabled) && (!existsSync(draftRoot) || !statSync(draftRoot).isDirectory())) {
      return reply.code(400).send({ error: `剪映草稿目录不存在：${draftRoot}` });
    }
    const settings = database.updateRoughCutSettings(id, { ...body, draftRoot });
    if (settings.enabled && roughCutCoordinator) {
      for (const episode of new Set(database.listTasks("WHERE t.project_id = ?", [id]).map((task) => task.episodeNumber))) {
        roughCutCoordinator.schedule(id, episode);
      }
    }
    events.publish("rough-cut.settings", { projectId: id });
    return settings;
  });

  app.post("/api/rough-cuts/:batchId/rebuild", async (request, reply) => {
    if (!roughCutCoordinator) return reply.code(503).send({ error: "自动粗剪协调器未启动" });
    const { batchId } = request.params as { batchId: string };
    const batch = database.getRoughCutBatch(batchId);
    if (!batch) return reply.code(404).send({ error: "粗剪批次不存在" });
    const body = z.object({
      preview: z.boolean().default(false),
      episodeNumbers: z.array(z.number().int().positive()).length(1).optional(),
    }).parse(request.body ?? {});
    return roughCutCoordinator.rebuild(batch.projectId, batch.batchStart, {
      forceInstall: body.preview || database.getRoughCutSettings(batch.projectId).installConfirmed,
      preview: body.preview,
      episodeNumbers: body.episodeNumbers,
    });
  });

  app.post("/api/rough-cuts/:batchId/trim-overrides", async (request, reply) => {
    const { batchId } = request.params as { batchId: string };
    const batch = database.getRoughCutBatch(batchId);
    if (!batch) return reply.code(404).send({ error: "粗剪批次不存在" });
    return reply.code(409).send({
      error: "自动草稿固定使用 concat_full_clips，禁止裁头、裁尾和变速；请修正素材版本、漏片、多片或片尾卡",
      assemblyMode: "concat_full_clips",
      batchId,
    });
  });

  app.post("/api/rough-cuts/:batchId/axis-overrides", async (request, reply) => {
    const { batchId } = request.params as { batchId: string };
    const batch = database.getRoughCutBatch(batchId);
    if (!batch) return reply.code(404).send({ error: "粗剪批次不存在" });
    return reply.code(409).send({
      error: "concat_full_clips 生产模式禁止拆分片段或局部镜像；越轴问题只记录为人工复检，不改动完整源片段",
      assemblyMode: "concat_full_clips",
      batchId,
    });
  });

  app.post("/api/projects/:id/rough-cuts/import-manual-episode", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      episodeNumber: z.number().int().positive(),
      sources: z.array(z.object({
        path: z.string().trim().min(1),
        note: z.string().max(500).optional(),
        subtitleErased: z.boolean().optional(),
      })).min(1).max(200),
    }).parse(request.body);
    const result = await importManualEpisodeSources(database, {
      projectId: id, episodeNumber: body.episodeNumber, sources: body.sources,
    });
    roughCutCoordinator?.schedule(id, body.episodeNumber);
    return reply.code(201).send(result);
  });

  app.post("/api/rough-cuts/:batchId/confirm-install", async (request, reply) => {
    if (!roughCutCoordinator) return reply.code(503).send({ error: "自动粗剪协调器未启动" });
    const { batchId } = request.params as { batchId: string };
    const batch = database.getRoughCutBatch(batchId);
    if (!batch) return reply.code(404).send({ error: "粗剪批次不存在" });
    if (!batch.draftPath || !basename(batch.draftPath).endsWith("_测试")) {
      return reply.code(409).send({ error: "请先生成并在剪映中打开测试草稿" });
    }
    // Opening a preview in Jianying can legitimately rewrite its metadata.
    // Explicit user confirmation accepts that preview and starts a fresh,
    // independently fingerprinted automatic draft.
    database.updateRoughCutBatch(batchId, {
      draftPath: null,
      installedFingerprint: null,
      errorMessage: null,
    });
    database.updateRoughCutSettings(batch.projectId, { installConfirmed: true, enabled: true });
    const updated = await roughCutCoordinator.rebuild(batch.projectId, batch.batchStart, { forceInstall: true });
    events.publish("rough-cut.install-confirmed", { projectId: batch.projectId, batchId });
    return updated;
  });

  app.post("/api/rough-cuts/:batchId/resolve-edit", async (request, reply) => {
    if (!roughCutCoordinator) return reply.code(503).send({ error: "自动粗剪协调器未启动" });
    const { batchId } = request.params as { batchId: string };
    const body = z.object({
      action: z.enum(["lock", "preserve_and_regenerate", "discard_and_regenerate"]),
      confirmDiscard: z.boolean().optional(),
    }).parse(request.body);
    if (body.action === "discard_and_regenerate" && body.confirmDiscard !== true) {
      return reply.code(400).send({ error: "放弃人工改动必须明确确认" });
    }
    const result = await roughCutCoordinator.resolveExternalEdit(batchId, body.action);
    events.publish("rough-cut.updated", { batchId });
    return result;
  });

  app.get("/api/writing/projects/:projectId/summary", async (request) => {
    const { projectId } = request.params as { projectId: string };
    return writing.summary(z.string().uuid().parse(projectId));
  });

  app.get("/api/writing/projects/:projectId/builder", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    if (!database.getProject(z.string().uuid().parse(projectId))) return reply.code(404).send({ error: "项目不存在" });
    return readScriptBuilder(database, projectId);
  });

  app.put("/api/writing/projects/:projectId/builder/requirements", async (request) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const body = z.object({ data: z.unknown(), expectedId: z.string().uuid().nullable() }).parse(request.body);
    return saveRequirementsDraft(database, projectId, body.data, body.expectedId);
  });

  app.post("/api/writing/projects/:projectId/builder/requirements/confirm", async (request) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { draftId } = z.object({ draftId: z.string().uuid() }).parse(request.body);
    return confirmRequirements(database, projectId, draftId);
  });

  app.put("/api/writing/projects/:projectId/builder/craft/:section", async (request) => {
    const { projectId, section } = z.object({ projectId: z.string().uuid(), section: z.enum(["analysis", "facts", "dialogue"]) }).parse(request.params);
    const { data, expectedId } = z.object({ data: z.unknown(), expectedId: z.string().uuid().nullable() }).strict().parse(request.body);
    return saveCraftDocument(database, projectId, section, data, expectedId);
  });

  app.put("/api/writing/projects/:projectId/builder/overseas", async (request) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { data, expectedId } = z.object({ data: z.unknown(), expectedId: z.string().uuid().nullable() }).strict().parse(request.body);
    return saveOverseasBible(database, projectId, data, expectedId);
  });

  app.get("/api/writing/projects/:projectId/builder/craft/:section/history", async (request) => {
    const { projectId, section } = z.object({ projectId: z.string().uuid(), section: z.enum(["analysis", "facts", "dialogue"]) }).parse(request.params);
    return database.listWritingArtifacts(projectId, "builder_document", craftScopes[section]);
  });

  app.get("/api/writing/projects/:projectId/builder/versions/:artifactId", async (request) => {
    const { projectId, artifactId } = z.object({ projectId: z.string().uuid(), artifactId: z.string().uuid() }).parse(request.params);
    return readBuilderArtifact(database, projectId, artifactId);
  });

  app.get("/api/writing/projects/:projectId/builder/input-preview", async (request) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const values = z.object({ episode: z.coerce.number().int().positive(), characters: z.string().default(""), rules: z.string().default("") }).parse(request.query);
    return buildCraftInput(database, projectId, values.episode, values.characters.split(",").filter(Boolean), values.rules.split(",").filter(Boolean));
  });

  app.put("/api/writing/projects/:projectId/builder/locations", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { data, expectedId } = z.object({ data: z.unknown(), expectedId: z.string().uuid().nullable() }).strict().parse(request.body);
    return saveLocationRegistryDraft(database, projectId, data, expectedId);
  });

  app.post("/api/writing/projects/:projectId/builder/locations/confirm", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { draftId } = z.object({ draftId: z.string().uuid() }).strict().parse(request.body);
    return confirmLocationRegistry(database, projectId, draftId);
  });

  app.put("/api/writing/projects/:projectId/builder/structure", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { data, expectedId } = z.object({ data: z.unknown(), expectedId: z.string().uuid().nullable() }).strict().parse(request.body);
    return saveStructureDraft(database, projectId, data, expectedId);
  });

  app.post("/api/writing/projects/:projectId/builder/structure/confirm", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { draftId } = z.object({ draftId: z.string().uuid() }).strict().parse(request.body);
    return confirmStructure(database, projectId, draftId);
  });

  app.put("/api/writing/projects/:projectId/builder/scenes", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { data, expectedId } = z.object({ data: z.unknown(), expectedId: z.string().uuid().nullable() }).strict().parse(request.body);
    return saveSceneDraft(database, projectId, data, expectedId);
  });

  app.post("/api/writing/projects/:projectId/builder/scenes/:start/lock", async request => {
    const { projectId, start } = z.object({ projectId: z.string().uuid(), start: z.coerce.number().int().positive() }).parse(request.params);
    const { draftId } = z.object({ draftId: z.string().uuid() }).strict().parse(request.body);
    return lockScenes(database, projectId, start, draftId);
  });

  app.get("/api/writing/projects/:projectId/builder/batches/:start", async request => {
    const { projectId, start } = z.object({ projectId: z.string().uuid(), start: z.coerce.number().int().positive() }).parse(request.params);
    return readBatch(database, projectId, start);
  });

  app.get("/api/writing/projects/:projectId/builder/continuity", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { beforeEpisode } = z.object({ beforeEpisode: z.coerce.number().int().positive().max(501) }).parse(request.query);
    return readContinuityContext(database, projectId, beforeEpisode);
  });

  app.get("/api/writing/projects/:projectId/builder/learning", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { beforeEpisode } = z.object({ beforeEpisode: z.coerce.number().int().positive().max(501) }).parse(request.query);
    return readLearningContext(database, projectId, beforeEpisode);
  });

  app.put("/api/writing/projects/:projectId/builder/execution", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { data, expectedId } = z.object({ data: z.unknown(), expectedId: z.string().uuid().nullable() }).strict().parse(request.body);
    return saveExecutionDraft(database, projectId, data, expectedId);
  });

  app.post("/api/writing/projects/:projectId/builder/execution/confirm", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { draftId } = z.object({ draftId: z.string().uuid() }).strict().parse(request.body);
    return confirmExecutionSettings(database, projectId, draftId);
  });

  app.post("/api/writing/projects/:projectId/builder/development/:kind/execute", async (request, reply) => {
    const { projectId, kind } = z.object({ projectId: z.string().uuid(), kind: z.enum(developmentActionKinds) }).parse(request.params);
    const { batchStart } = z.object({ batchStart: z.number().int().positive().optional() }).strict().parse(request.body ?? {});
    const result = await writingAutomation.prepareAndLaunchDevelopment(projectId, kind, batchStart, builderMechanismRetriever);
    return reply.code(201).send(result);
  });

  app.post("/api/writing/projects/:projectId/builder/batches/:start/prepare", async request => {
    const { projectId, start } = z.object({ projectId: z.string().uuid(), start: z.coerce.number().int().positive() }).parse(request.params);
    return initializeBatch(database, projectId, start);
  });

  app.post("/api/writing/projects/:projectId/builder/batches/:start/recheck-upstream", async request => {
    const { projectId, start } = z.object({ projectId: z.string().uuid(), start: z.coerce.number().int().positive() }).parse(request.params);
    return resumeBatchAfterUpstream(database, projectId, start);
  });

  app.post("/api/writing/projects/:projectId/builder/batches/:start/execute-next", async (request, reply) => {
    const { projectId, start } = z.object({ projectId: z.string().uuid(), start: z.coerce.number().int().positive() }).parse(request.params);
    z.object({}).strict().parse(request.body ?? {});
    const result = await writingAutomation.prepareAndLaunchBuilder(projectId, start, builderMechanismRetriever);
    return reply.code(201).send(result);
  });

  app.post("/api/writing/projects/:projectId/builder/delivery/review", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    z.object({}).strict().parse(request.body ?? {});
    const result = await writingAutomation.prepareAndLaunchSeasonReview(projectId, builderMechanismRetriever);
    return reply.code(201).send(result);
  });

  app.post("/api/writing/projects/:projectId/builder/delivery/package", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    z.object({}).strict().parse(request.body ?? {});
    return createDeliveryPackage(database, projectId);
  });

  app.post("/api/writing/projects/:projectId/builder/delivery/package/approve", async request => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { packageId } = z.object({ packageId: z.string().uuid() }).strict().parse(request.body);
    return approveDeliveryPackage(database, projectId, packageId);
  });

  app.get("/api/writing/projects/:projectId/builder/batches/:start/input", async request => {
    const { projectId, start } = z.object({ projectId: z.string().uuid(), start: z.coerce.number().int().positive() }).parse(request.params);
    const { stage, episode } = z.object({ stage: z.enum(["episode", "draft", "review", "revision"]), episode: z.coerce.number().int().positive().optional() }).parse(request.query);
    if (stage === "episode") return buildEpisodeWritingInput(database, projectId, start, z.number().int().positive().parse(episode));
    return ({ draft: draftInput, review: reviewInput, revision: revisionInput })[stage](database, projectId, start);
  });

  app.get("/api/writing/projects/:projectId/builder/sources/:documentId", async (request, reply) => {
    const params = z.object({ projectId: z.string().uuid(), documentId: z.string().uuid() }).parse(request.params);
    const { chapter } = z.object({ chapter: z.coerce.number().int().positive().optional() }).parse(request.query);
    const document = database.getSourceDocument(params.documentId);
    if (!document || document.projectId !== params.projectId || document.kind !== "novel") return reply.code(404).send({ error: "本项目原著版本不存在" });
    return readBuilderSource(database, params.projectId, params.documentId, chapter);
  });

  app.get("/api/writing/projects/:projectId/ai-usage", async (request) => {
    const { projectId } = request.params as { projectId: string };
    return writing.aiUsage(z.string().uuid().parse(projectId));
  });

  app.post("/api/writing/projects/:projectId/delivery-package/import-path", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧剧本交付包导入入口已退役；新项目请在构建剧本工作区登记原著、参考资料和需求版本",
    });
  });

  app.patch("/api/writing/projects/:projectId/config", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧项目配置入口已退役；请在构建剧本工作区保存需求草稿并明确确认，保存草稿不会创建任务或改动历史稿",
    });
  });

  app.post("/api/writing/projects/:projectId/source/import-path", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const body = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    const result = writing.importNovel(z.string().uuid().parse(projectId), body.path);
    events.publish("writing.source.imported", { projectId, documentId: result.document.id });
    return result;
  });

  app.post("/api/writing/projects/:projectId/builder/references/import", async (request) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { path } = z.object({ path: z.string().trim().min(1) }).strict().parse(request.body);
    return registerBuilderReference(database, projectId, path);
  });

  app.post("/api/writing/projects/:projectId/source-scope/:artifactId/select", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧取材候选入口已退役；请在构建剧本的需求草稿中明确原著范围并确认版本",
    });
  });

  app.post("/api/writing/projects/:projectId/scripts/import-path", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const body = z.object({
      path: z.string().trim().min(1),
      assetExtraction: z.object({
        enabled: z.boolean().default(true),
        categories: z.array(z.enum(["character", "wardrobe", "animal", "scene", "prop"]))
          .min(1).default(["character", "wardrobe", "animal", "scene", "prop"]),
      }).optional(),
    }).parse(request.body);
    const result = writing.importScripts(z.string().uuid().parse(projectId), body.path, {
      extractProjectAssets: body.assetExtraction?.enabled ?? true,
      assetCategories: body.assetExtraction?.categories,
    });
    events.publish("writing.scripts.imported", {
      projectId,
      count: result.count,
      assetExtractionRunId: result.assetExtractionRunId,
    });
    return result;
  });

  app.get("/api/projects/:projectId/asset-workflows", async (request) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    return database.listProjectAssetWorkflowRuns(projectId);
  });

  app.post("/api/projects/:projectId/asset-workflows/source-files", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const { kind } = z.object({ kind: z.enum(["novel", "script"]) }).parse(request.query);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const allowed = kind === "novel" ? new Set([".txt", ".md", ".docx"]) : new Set([".txt", ".md", ".docx", ".zip"]);
    const uploadRoot = join(project.rootPath, "资料库", "工作记录", "来源上传", `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`, kind);
    mkdirSync(uploadRoot, { recursive: true });
    const saved: string[] = [];
    try {
      for await (const part of request.files()) {
        const extension = extname(part.filename).toLowerCase();
        if (!allowed.has(extension)) throw new Error(`${part.filename} 的格式不支持`);
        const stem = safeFileSegment(basename(part.filename, extension)) || "source";
        let destination = join(uploadRoot, `${stem}${extension}`);
        for (let version = 2; existsSync(destination); version += 1) destination = join(uploadRoot, `${stem}_v${String(version).padStart(3, "0")}${extension}`);
        await pipeline(part.file, createWriteStream(destination));
        saved.push(destination);
      }
      if (!saved.length) throw new Error("没有收到来源文件");
      if (kind === "novel" && saved.length !== 1) throw new Error("原著槽一次只能上传一个 TXT、MD 或 DOCX 文件");
      return reply.code(201).send({
        path: saved.length === 1 ? saved[0] : uploadRoot,
        fileCount: saved.length,
        filenames: saved.map((path) => basename(path)),
      });
    } catch (error) {
      rmSync(dirname(uploadRoot), { recursive: true, force: true });
      return reply.code(400).send({ error: error instanceof Error ? error.message : "来源文件上传失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-workflows", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const body = z.object({
      novelPath: z.string().trim().min(1).max(4_000).optional(),
      scriptPath: z.string().trim().min(1).max(4_000).optional(),
    }).parse(request.body ?? {});
    try {
      const run = assetWorkflows.start(projectId, body);
      events.publish("project.asset-workflow.started", { projectId, runId: run.id });
      return reply.code(202).send(run);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "整剧资产工作流启动失败" });
    }
  });

  app.get("/api/projects/:projectId/asset-workflows/:runId", async (request, reply) => {
    const { projectId, runId } = z.object({ projectId: z.string().uuid(), runId: z.string().uuid() }).parse(request.params);
    try {
      const current = assetWorkflows.get(projectId, runId);
      if (["generating_gate_assets", "awaiting_gate_confirmation"].includes(current.status)) return assetWorkflows.refreshGate(projectId, runId);
      if (["generating_library", "needs_attention"].includes(current.status)) return assetWorkflows.refreshLibrary(projectId, runId);
      return current;
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : "整剧资产工作流不存在" });
    }
  });

  app.patch("/api/projects/:projectId/asset-workflows/:runId/plan", async (request, reply) => {
    const { projectId, runId } = z.object({ projectId: z.string().uuid(), runId: z.string().uuid() }).parse(request.params);
    const raw = request.body as { plan?: unknown } | null;
    const candidate = raw && typeof raw === "object" && "plan" in raw ? raw.plan : raw;
    const plan = z.custom<ProjectAssetWorkflowPlan>((value) => Boolean(
      value && typeof value === "object" &&
      Array.isArray((value as ProjectAssetWorkflowPlan).biographies) &&
      Array.isArray((value as ProjectAssetWorkflowPlan).wardrobePhases) &&
      (value as ProjectAssetWorkflowPlan).extractionPreview,
    ), "资产方案结构不完整").parse(candidate);
    try {
      return assetWorkflows.updatePlan(projectId, runId, plan);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "资产方案保存失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-workflows/:runId/confirm-plan", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { projectId, runId } = z.object({ projectId: z.string().uuid(), runId: z.string().uuid() }).parse(request.params);
    try {
      const result = assetWorkflows.confirmPlan(projectId, runId);
      const identitySlots = result.identityVariantIds.map((id) => database.getProjectAssetVariant(id))
        .filter((variant) => variant?.status !== "ready" && variant?.sourceSlotId).map((variant) => variant!.sourceSlotId!);
      const sceneSlots = result.sceneAnchorVariantIds.map((id) => database.getProjectAssetVariant(id))
        .filter((variant) => variant?.status !== "ready" && variant?.sourceSlotId).map((variant) => variant!.sourceSlotId!);
      const identityQueued = identitySlots.length ? assetGenerator.enqueueProjectAssets(projectId, identitySlots, "codex") : 0;
      const sceneAnchorsQueued = sceneSlots.length ? assetGenerator.enqueueProjectAssets(projectId, sceneSlots, "codex") : 0;
      events.publish("project.asset-workflow.gate-assets.queued", { projectId, runId, identityQueued, sceneAnchorsQueued });
      return { ...result, identityQueued, sceneAnchorsQueued };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "资料与方案确认失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-workflows/:runId/confirm-gate-assets", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { projectId, runId } = z.object({ projectId: z.string().uuid(), runId: z.string().uuid() }).parse(request.params);
    const body = z.object({
      approved: z.literal(true),
      identityVariantIds: z.array(z.string().uuid()).default([]),
    }).parse(request.body);
    try {
      const run = assetWorkflows.get(projectId, runId);
      const definitions = database.listProjectAssetDefinitions(projectId);
      const characterIds = new Set(definitions.filter((definition) => definition.kind === "character_individual" && run.plan?.biographies.some((bio) => bio.canonicalName === definition.canonicalName)).map((definition) => definition.id));
      const requiredIdentities = database.listProjectAssetVariants(projectId).filter((variant) => characterIds.has(variant.assetId) && variant.variantType === "identity");
      if (body.identityVariantIds.length !== requiredIdentities.length || requiredIdentities.some((variant) => !body.identityVariantIds.includes(variant.id))) {
        throw new Error("必须逐个确认所有正式命名人物的身份角色卡");
      }
      for (const variant of requiredIdentities) {
        if (variant.status !== "ready" || !(variant.imagePath || variant.referencePath)) throw new Error(`${variant.label} 尚未生成或上传`);
        database.reviewProjectAssetVariant(variant.id, {
          decision: "pass", reviewer: "user", target: "character", issueCodes: [], notes: "第二次门禁确认身份脸",
          width: null, height: null, identityChecksum: variant.referenceChecksum ?? variant.checksum,
          checkedAt: new Date().toISOString(),
        });
      }
      assetWorkflows.refreshGate(projectId, runId);
      const result = assetWorkflows.confirmGate(projectId, runId);
      const approvedContract = database.getSceneAssetContract(projectId);
      const provider = approvedContract?.provider === "grsai" ? "grsai" as const : "codex" as const;
      const slots = result.libraryVariantIds.map((id) => database.getProjectAssetVariant(id))
        .filter((variant) => variant?.sourceSlotId).map((variant) => variant!.sourceSlotId!);
      const queued = slots.length ? assetGenerator.enqueueProjectAssets(projectId, slots, provider) : 0;
      events.publish("project.asset-workflow.library.queued", { projectId, runId, queued, provider });
      return { ...result, queued, provider };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "身份与场景门禁确认失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-workflows/:runId/retry", async (request, reply) => {
    const { projectId, runId } = z.object({ projectId: z.string().uuid(), runId: z.string().uuid() }).parse(request.params);
    const body = z.object({ variantIds: z.array(z.string().uuid()).optional() }).parse(request.body ?? {});
    try {
      const run = assetWorkflows.get(projectId, runId);
      if (run.status === "failed") return reply.code(202).send(assetWorkflows.retry(projectId, runId));
      if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
      const candidates = database.listProjectAssetVariants(projectId).filter((variant) =>
        (body.variantIds ? body.variantIds.includes(variant.id) : ["validation_failed", "needs_review"].includes(variant.status)) && variant.sourceSlotId);
      for (const variant of candidates) {
        const failures = database.listProjectAssetGenerationAttempts(projectId, variant.id).filter((attempt) => ["failed", "needs_review"].includes(attempt.status));
        if (failures.length >= 1) throw new Error(`${variant.label} 已用完一次自动定点返工，需人工处理`);
      }
      const queued = candidates.length ? assetGenerator.enqueueProjectAssets(projectId, candidates.map((variant) => variant.sourceSlotId!), "codex") : 0;
      return { queued, variantIds: candidates.map((variant) => variant.id) };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "资产返工提交失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-library/import-preview", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const body = z.object({ sourceRoot: z.string().trim().min(1).max(4_000), categories: z.array(z.enum(["character", "wardrobe", "animal", "scene", "prop"])).optional() }).parse(request.body);
    try {
      const preview = previewProjectAssetLibraryImport(database, projectId, body.sourceRoot);
      if (body.categories) {
        preview.files = preview.files.filter((file) => body.categories!.some((category) => category === file.category));
        for (const key of Object.keys(preview.summary) as Array<keyof typeof preview.summary>) preview.summary[key] = preview.files.filter((file) => file.category === key).length;
      }
      return preview;
    }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : "资料库导入预览失败" }); }
  });

  app.post("/api/projects/:projectId/asset-library/import-apply", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const body = z.object({ sourceRoot: z.string().trim().min(1).max(4_000), categories: z.array(z.enum(["character", "wardrobe", "animal", "scene", "prop"])).optional() }).parse(request.body);
    try {
      const preview = previewProjectAssetLibraryImport(database, projectId, body.sourceRoot);
      if (body.categories) preview.files = preview.files.filter((file) => body.categories!.some((category) => category === file.category));
      const result = applyProjectAssetLibraryImport(database, preview);
      events.publish("project.asset-library.imported", { projectId, count: result.applied.length });
      return result;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "资料库导入应用失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-extractions", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      categories: z.array(z.enum(["character", "wardrobe", "animal", "scene", "prop"]))
        .min(1).default(["character", "wardrobe", "animal", "scene", "prop"]),
    }).parse(request.body ?? {});
    const run = writing.startProjectAssetExtraction(id, body.categories);
    events.publish("project.assets.extraction.started", { projectId: id, runId: run.id });
    return run;
  });

  app.get("/api/projects/:projectId/asset-extractions", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    return database.listProjectAssetExtractionRuns(id);
  });

  app.get("/api/projects/:projectId/asset-extractions/:runId", async (request, reply) => {
    const { projectId, runId } = z.object({
      projectId: z.string().uuid(), runId: z.string().uuid(),
    }).parse(request.params);
    const run = database.getProjectAssetExtractionRun(runId);
    if (!run || run.projectId !== projectId) return reply.code(404).send({ error: "整剧资产抽取任务不存在" });
    return run;
  });

  app.patch("/api/projects/:projectId/asset-extractions/:runId", async (request, reply) => {
    const { projectId, runId } = z.object({
      projectId: z.string().uuid(), runId: z.string().uuid(),
    }).parse(request.params);
    const body = z.object({ preview: z.record(z.string(), z.unknown()) }).parse(request.body);
    try {
      const run = writing.updateProjectAssetExtractionPreview(
        projectId, runId, body.preview as unknown as ProjectAssetExtractionPreview,
      );
      events.publish("project.assets.extraction.edited", { projectId, runId });
      return run;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "资产清单更新失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-extractions/:runId/retry", async (request, reply) => {
    const { projectId, runId } = z.object({
      projectId: z.string().uuid(), runId: z.string().uuid(),
    }).parse(request.params);
    const run = database.getProjectAssetExtractionRun(runId);
    if (!run || run.projectId !== projectId) return reply.code(404).send({ error: "整剧资产抽取任务不存在" });
    try {
      return writing.processProjectAssetExtractionRun(runId);
    } catch (error) {
      database.updateProjectAssetExtractionRun(runId, {
        status: "failed", errorMessage: error instanceof Error ? error.message : "整剧资产抽取失败",
      });
      return reply.code(409).send({ error: error instanceof Error ? error.message : "整剧资产抽取失败" });
    }
  });

  app.post("/api/projects/:projectId/asset-extractions/:runId/confirm", async (request, reply) => {
    const { projectId, runId } = z.object({
      projectId: z.string().uuid(), runId: z.string().uuid(),
    }).parse(request.params);
    const body = z.object({ preserveUnmatched: z.boolean().optional() }).parse(request.body ?? {});
    try {
      const result = writing.confirmProjectAssetExtraction(projectId, runId, body);
      events.publish("project.assets.extraction.applied", { projectId, runId });
      return result;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "资产清单应用失败" });
    }
  });

  app.post("/api/projects/:projectId/development-assets/preview", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    return writing.previewDevelopmentAssets(id, body.path);
  });

  app.post("/api/projects/:projectId/development-assets/apply", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    const result = writing.importDevelopmentAssets(id, body.path);
    events.publish("project.assets.planned", {
      projectId: id,
      planningVersion: result.preview.planningVersion,
      episodeCount: result.preview.summary.episodeCount,
      assetCount: result.preview.summary.assetCount,
    });
    return result;
  });

  app.get("/api/projects/:projectId/development-assets", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    const project = database.getProject(id);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    database.normalizeProjectWardrobeLabels(id);
    const snapshot = database.refreshProjectAssetPlan(id) ?? {
      plan: null,
      definitions: [],
      variants: [],
      occurrences: [],
    };
    return { ...snapshot, definitions: withProjectCharacterDisplayRoles(project, snapshot.definitions) };
  });

  app.get("/api/projects/:projectId/character-assets", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const definitions = withProjectCharacterDisplayRoles(project, database.listProjectAssetDefinitions(projectId).filter((item) => item.kind === "character_individual" && item.status !== "archived"));
    const ids = new Set(definitions.map((item) => item.id));
    const variants = database.listProjectAssetVariants(projectId).filter((item) => ids.has(item.assetId) && item.status !== "archived");
    const variantIds = new Set(variants.map((item) => item.id));
    return {
      definitions, variants,
      occurrences: database.listProjectAssetOccurrences(projectId).filter((item) => variantIds.has(item.variantId)),
      attempts: database.listProjectAssetGenerationAttempts(projectId).filter((item) => variantIds.has(item.variantId)),
      summary: {
        characterCount: definitions.length,
        identityCount: variants.filter((item) => item.variantType === "identity").length,
        stateCount: variants.filter((item) => ["state", "age_phase"].includes(item.variantType)).length,
        wardrobeCount: variants.filter((item) => item.variantType === "look").length,
        readyCount: variants.filter((item) => item.status === "ready" && item.imagePath && existsSync(item.imagePath)).length,
        missingFileCount: variants.filter((item) => item.imagePath && !existsSync(item.imagePath)).length,
      },
    };
  });

  app.get("/api/projects/:projectId/scene-assets", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const definitions = database.listProjectAssetDefinitions(projectId).filter((item) => item.kind === "scene" && item.status !== "archived");
    const definitionIds = new Set(definitions.map((item) => item.id));
    const variants = database.listProjectAssetVariants(projectId).filter((item) => definitionIds.has(item.assetId) && item.status !== "archived");
    const variantIds = new Set(variants.map((item) => item.id));
    const occurrences = database.listProjectAssetOccurrences(projectId).filter((item) => variantIds.has(item.variantId));
    const attempts = database.listProjectAssetGenerationAttempts(projectId).filter((item) => variantIds.has(item.variantId));
    const current = variants.filter((item) => item.status === "ready" && item.imagePath && existsSync(item.imagePath));
    return {
      project: { id: project.id, name: project.name, rootPath: project.rootPath, visualStyle: project.visualStyle, visualStyleNotes: project.visualStyleNotes },
      contract: database.getSceneAssetContract(projectId),
      definitions, variants, occurrences, attempts,
      summary: {
        definitionCount: definitions.length,
        variantCount: variants.length,
        currentReadyCount: current.length,
        missingFileCount: variants.filter((item) => item.imagePath && !existsSync(item.imagePath)).length,
        staleCount: variants.filter((item) => item.status === "stale").length,
        needsReviewCount: variants.filter((item) => item.status === "needs_review" || item.status === "reviewing").length,
      },
    };
  });

  app.post("/api/projects/:projectId/scene-assets/import-preview", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({ manifestPath: z.string().trim().min(1) }).parse(request.body);
    try {
      return await previewSceneLibraryImport(project, body.manifestPath);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "场景库预检失败" });
    }
  });

  app.post("/api/projects/:projectId/scene-assets/import-apply", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({ manifestPath: z.string().trim().min(1) }).parse(request.body);
    try {
      const preview = await previewSceneLibraryImport(project, body.manifestPath);
      const notes = "明朝女频仿真人电影场景；真实质朴优先，保留土墙、土炕、木纹、砖石与合理使用痕迹；禁止垃圾、霉烂、坍塌、严重破损，也禁止豪宅式翻新；16:9横屏空场。";
      database.updateProjectVisualStyle(projectId, "ming", notes);
      const result = applySceneLibraryImport(database, database.getProject(projectId)!, preview);
      events.publish("project.scene-assets.imported", { projectId, definitionCount: preview.summary.definitionCount, variantCount: preview.summary.variantCount });
      return result;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "场景库导入失败" });
    }
  });

  app.get("/api/project-asset-variants/:variantId/file", async (request, reply) => {
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const variant = database.getProjectAssetVariant(variantId);
    if (!variant?.imagePath || !existsSync(variant.imagePath)) return reply.code(404).send({ error: "资产文件不存在" });
    return reply.header("Cache-Control", "no-store").type("image/png").send(createReadStream(variant.imagePath));
  });

  app.post("/api/project-asset-variants/:variantId/reveal", async (request, reply) => {
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const variant = database.getProjectAssetVariant(variantId);
    if (!variant?.imagePath || !existsSync(variant.imagePath)) return reply.code(404).send({ error: "资产文件不存在" });
    await execFileAsync("/usr/bin/open", ["-R", variant.imagePath]);
    return { ok: true, path: variant.imagePath };
  });

  app.post("/api/project-asset-variants/:variantId/image", async (request, reply) => {
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const { selectCurrent } = z.object({
      selectCurrent: z.enum(["true", "false"]).default("false"),
    }).parse(request.query);
    const variant = database.getProjectAssetVariant(variantId);
    if (!variant) return reply.code(404).send({ error: "项目资产变体不存在" });
    const definition = database.listProjectAssetDefinitions(variant.projectId).find((item) => item.id === variant.assetId);
    const project = database.getProject(variant.projectId);
    if (!definition || !project) return reply.code(404).send({ error: "资产父定义或项目不存在" });
    const part = await request.file();
    if (!part || !/^image\//i.test(part.mimetype)) return reply.code(400).send({ error: "请选择PNG、JPG或WebP图片" });
    const category = definition.kind === "scene" ? "scene" as const
      : definition.kind === "animal" ? "animal" as const
        : definition.kind === "prop" ? "prop" as const
          : ["look", "age_phase", "state"].includes(variant.variantType) ? "wardrobe" as const
            : "character" as const;
    const directory = projectAssetLibraryDirectory(project, category, variant.label);
    const safeBase = category === "scene"
      ? `${safeFileSegment(definition.canonicalName)}_${safeFileSegment(variant.variantCode)}`
      : category === "wardrobe"
        ? `${safeFileSegment(definition.canonicalName)}_${safeFileSegment(variant.label)}`
        : safeFileSegment(definition.canonicalName);
    const temp = join(TEMP_DIR, `${randomUUID()}-${basename(part.filename)}`);
    mkdirSync(TEMP_DIR, { recursive: true });
    await pipeline(part.file, createWriteStream(temp));
    let destination = "";
    try {
      for (let version = 1; version <= 999; version += 1) {
        const candidate = join(directory, `${safeBase}_v${String(version).padStart(3, "0")}.png`);
        if (!existsSync(candidate)) { destination = candidate; break; }
      }
      if (!destination) throw new Error("场景版本号已用完");
      const isCharacterBoard = definition.kind === "character_individual";
      const normalized = await sharp(temp, { failOn: "error" }).rotate().png().toBuffer({ resolveWithObject: true });
      const sourceWidth = normalized.info.width;
      const sourceHeight = normalized.info.height;
      const expectedRatio = isCharacterBoard ? 1672 / 941 : 16 / 9;
      if (sourceWidth < 800 || sourceHeight < 450 || Math.abs(sourceWidth / sourceHeight - expectedRatio) > 0.03) {
        throw new Error(isCharacterBoard
          ? `人物角色卡必须是横屏16:9资产板，实际${sourceWidth}×${sourceHeight}`
          : `资产图片必须是至少800×450的16:9横屏图，实际${sourceWidth}×${sourceHeight}`);
      }
      if (isCharacterBoard) {
        await sharp(normalized.data).resize(1672, 941, { fit: "fill" }).png().toFile(destination);
      } else {
        await sharp(normalized.data).resize({ width: Math.max(1600, sourceWidth), height: Math.max(900, sourceHeight), fit: "fill" }).png().toFile(destination);
      }
      const metadata = await sharp(destination).metadata();
      const width = metadata.width ?? 0;
      const height = metadata.height ?? 0;
      const checksum = createHash("sha256").update(readFileSync(destination)).digest("hex");
      const confirmed = selectCurrent === "true";
      const target = definition.kind === "scene" ? "scene" as const
        : definition.kind === "animal" ? "animal" as const
          : definition.kind === "prop" ? "prop" as const
            : ["look", "age_phase", "state"].includes(variant.variantType) ? "wardrobe" as const
              : "character" as const;
      const review: SceneAssetReview | null = confirmed ? {
        decision: "pass", reviewer: "user", target, issueCodes: [],
        notes: "用户手动上传并确认为当前资产版本", width, height,
        checkedAt: new Date().toISOString(),
      } : null;
      const attempt = database.recordProjectAssetGenerationAttempt({
        projectId: variant.projectId, variantId, provider: "manual_upload", model: "",
        promptPath: null, outputPath: destination, checksum, status: confirmed ? "passed" : "reviewing",
        review, isCurrent: false,
      });
      const selected = confirmed ? database.selectProjectAssetAttempt(variantId, attempt.id) : null;
      if (confirmed && variant.sourceSlotId) {
        database.updateStoryboardAssetSlot(variant.sourceSlotId, {
          state: "uploaded", imagePath: destination, generationError: null,
          generationProvider: null, providerTaskId: null, generationProgress: 100,
          inheritedFromSlotId: null,
        });
      }
      events.publish("project.scene-assets.uploaded", { projectId: variant.projectId, variantId, attemptId: attempt.id });
      return reply.code(201).send({ attempt, variant: selected, width, height });
    } catch (error) {
      if (destination && existsSync(destination)) unlinkSync(destination);
      return reply.code(409).send({ error: error instanceof Error ? error.message : "资产图片上传失败" });
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  });

  app.get("/api/project-asset-attempts/:attemptId/file", async (request, reply) => {
    const { attemptId } = z.object({ attemptId: z.string().uuid() }).parse(request.params);
    const attempt = database.getProjectAssetGenerationAttempt(attemptId);
    if (!attempt?.outputPath || !existsSync(attempt.outputPath)) return reply.code(404).send({ error: "资产历史版本文件不存在" });
    return reply.header("Cache-Control", "no-store").type("image/png").send(createReadStream(attempt.outputPath));
  });

  app.post("/api/project-asset-attempts/:attemptId/review", async (request, reply) => {
    const { attemptId } = z.object({ attemptId: z.string().uuid() }).parse(request.params);
    const body = z.object({
      decision: z.enum(["pass", "fail", "ignored"]),
      notes: z.string().trim().max(5000).default(""),
      issueCodes: z.array(z.string()).default([]),
      selectIfPassed: z.boolean().default(true),
    }).parse(request.body);
    const attempt = database.getProjectAssetGenerationAttempt(attemptId);
    const variant = attempt ? database.getProjectAssetVariant(attempt.variantId) : null;
    const definition = variant ? database.listProjectAssetDefinitions(variant.projectId).find((item) => item.id === variant.assetId) : null;
    const target = definition?.kind === "scene" ? "scene" as const
      : definition?.kind === "animal" ? "animal" as const
        : definition?.kind === "prop" ? "prop" as const
          : variant && ["look", "age_phase", "state"].includes(variant.variantType) ? "wardrobe" as const
            : "character" as const;
    const review: SceneAssetReview = {
      decision: body.decision, reviewer: "user", target, issueCodes: body.issueCodes,
      notes: body.notes, width: null, height: null, checkedAt: new Date().toISOString(),
    };
    try {
      return database.reviewProjectAssetAttempt(attemptId, review, body.selectIfPassed);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "历史版本审核失败" });
    }
  });

  app.post("/api/projects/:projectId/scene-assets/anchors/generate", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const contract = database.getSceneAssetContract(projectId);
    if (!contract) return reply.code(409).send({ error: "请先确认场景清单并建立风格锚点合同" });
    const body = z.object({
      variantIds: z.array(z.string().uuid()).min(1).max(6).optional(),
      provider: z.enum(["codex", "grsai"]).default("codex"),
      explicitProviderSwitch: z.boolean().default(false),
      dryRun: z.boolean().default(false),
    }).parse(request.body ?? {});
    if (body.provider !== contract.provider && !body.explicitProviderSwitch) return reply.code(409).send({ error: `批次供应商已锁定为${contract.provider}；切换必须显式确认` });
    if (body.provider === "grsai" && !readGrsaiApiKey()) return reply.code(400).send({ error: "尚未配置 GRS AI API Key" });
    const ids = body.variantIds ?? contract.anchorVariantIds;
    const variants = ids.map((id) => database.getProjectAssetVariant(id));
    if (variants.some((item) => !item || item.projectId !== projectId || item.sceneProfile == null)) return reply.code(400).send({ error: "锚点包含不存在或不属于本项目的场景变体" });
    const switchingProvider = body.provider !== contract.provider;
    if (body.dryRun) return { dryRun: true, variantIds: ids, slotIds: variants.map((item) => item?.sourceSlotId).filter(Boolean), provider: body.provider, remakesAnchors: switchingProvider };
    if (switchingProvider) {
      for (const variant of variants) database.markProjectAssetVariantStale(variant!.id, `生图供应商由${contract.provider}切换为${body.provider}，必须重新制作当前风格锚点`);
      database.updateSceneAssetContract(projectId, {
        status: "awaiting_anchor_confirmation",
        provider: body.provider,
        model: body.provider === "codex" ? "imagegen" : "grsai",
        anchorVariantIds: ids,
        approvedAnchorAttemptIds: [],
      });
      const workflow = database.listProjectAssetWorkflowRuns(projectId).find((item) => item.planConfirmedAt && !["failed"].includes(item.status));
      if (workflow) database.updateProjectAssetWorkflowRun(workflow.id, {
        status: "generating_gate_assets",
        gateConfirmedAt: null,
        progress: { ...workflow.progress, sceneAnchorReady: 0, sceneAnchorTotal: ids.length },
      });
    }
    const refreshed = ids.map((id) => database.getProjectAssetVariant(id));
    const slots = refreshed.filter((item) => item?.status !== "ready").map((item) => item?.sourceSlotId).filter((id): id is string => Boolean(id));
    if (refreshed.some((item) => item?.status !== "ready" && !item?.sourceSlotId)) return reply.code(409).send({ error: "部分锚点尚未建立可生成槽位" });
    const count = slots.length ? assetGenerator.enqueueProjectAssets(projectId, slots, body.provider) : 0;
    events.publish("project.scene-assets.anchors.queued", { projectId, count, variantIds: ids });
    return { count, variantIds: ids, provider: body.provider };
  });

  app.post("/api/projects/:projectId/scene-assets/anchors/approve", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const body = z.object({ approved: z.literal(true), variantIds: z.array(z.string().uuid()).min(2).max(6).optional() }).parse(request.body);
    const contract = database.getSceneAssetContract(projectId);
    if (!contract) return reply.code(409).send({ error: "场景锚点合同不存在" });
    const ids = body.variantIds ?? contract.anchorVariantIds;
    const variants = ids.map((id) => database.getProjectAssetVariant(id));
    if (variants.some((item) => !item || item.projectId !== projectId || item.status !== "ready" || item.review?.decision !== "pass")) {
      return reply.code(409).send({ error: "所有代表场景正反锚点必须先通过审核" });
    }
    const attempts = database.listProjectAssetGenerationAttempts(projectId).filter((item) => ids.includes(item.variantId) && item.isCurrent);
    const updated = database.updateSceneAssetContract(projectId, {
      status: "approved", anchorVariantIds: ids, approvedAnchorAttemptIds: attempts.map((item) => item.id),
    });
    events.publish("project.scene-assets.anchors.approved", { projectId, variantIds: ids });
    return updated;
  });

  app.post("/api/projects/:projectId/scene-assets/generate", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const contract = database.getSceneAssetContract(projectId);
    if (!contract || contract.status !== "approved") return reply.code(409).send({ error: "代表性风格锚点尚未确认，已阻止整剧批量生成" });
    const body = z.object({
      variantIds: z.array(z.string().uuid()).min(1).optional(),
      provider: z.enum(["codex", "grsai"]).default("codex"),
      explicitProviderSwitch: z.boolean().default(false),
      autoRetry: z.boolean().default(false),
      dryRun: z.boolean().default(false),
    }).parse(request.body ?? {});
    if (body.provider !== contract.provider && !body.explicitProviderSwitch) return reply.code(409).send({ error: `批次供应商已锁定为${contract.provider}；切换必须显式确认` });
    if (body.provider !== contract.provider) return reply.code(409).send({ error: "切换供应商后必须先通过场景锚点生成接口重做并确认当前正反面风格锚点" });
    if (body.provider === "grsai" && !readGrsaiApiKey()) return reply.code(400).send({ error: "尚未配置 GRS AI API Key" });
    const definitions = database.listProjectAssetDefinitions(projectId).filter((item) => item.kind === "scene" && item.status !== "archived");
    const definitionIds = new Set(definitions.map((item) => item.id));
    const all = database.listProjectAssetVariants(projectId).filter((item) => definitionIds.has(item.assetId) && item.status !== "archived");
    const requested = all.filter((item) => body.variantIds === undefined || body.variantIds.includes(item.id));
    if (body.variantIds && requested.length !== body.variantIds.length) return reply.code(400).send({ error: "部分场景变体不存在或不属于该项目" });
    const byKey = new Map(all.map((item) => [item.variantKey, item]));
    for (const variant of requested) {
      const parentKey = variant.sceneProfile?.parentVariantKey;
      if (parentKey && byKey.get(parentKey)?.status !== "ready") return reply.code(409).send({ error: `${variant.label} 的父变体尚未通过：${parentKey}` });
      if (!variant.sourceSlotId && variant.status !== "ready") return reply.code(409).send({ error: `${variant.label} 尚未建立可生成槽位` });
      if (body.autoRetry) {
        const failures = database.listProjectAssetGenerationAttempts(projectId, variant.id).filter((item) => item.status === "failed" || item.status === "needs_review");
        if (failures.length >= 1) return reply.code(409).send({ error: `${variant.label} 已用完一次自动定点返工，需人工处理` });
      }
    }
    const slotIds = requested.filter((item) => item.status !== "ready" && item.sourceSlotId).map((item) => item.sourceSlotId!);
    if (body.dryRun) return { dryRun: true, variantIds: requested.map((item) => item.id), slotIds, provider: body.provider, concurrency: 2 };
    const count = slotIds.length ? assetGenerator.enqueueProjectAssets(projectId, slotIds, body.provider) : 0;
    events.publish("project.scene-assets.generation.queued", { projectId, count, variantIds: requested.map((item) => item.id) });
    return { count, variantIds: requested.map((item) => item.id), provider: body.provider, concurrency: 2 };
  });

  app.post("/api/project-asset-variants/:variantId/review", async (request, reply) => {
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const variant = database.getProjectAssetVariant(variantId);
    if (!variant) return reply.code(404).send({ error: "项目资产变体不存在" });
    const body = z.object({
      decision: z.enum(["pass", "fail", "ignored"]),
      reviewer: z.enum(["automatic", "user", "import"]).default("user"),
      issueCodes: z.array(z.string().trim().min(1)).default([]),
      notes: z.string().trim().max(5000).default(""),
      width: z.number().int().positive().nullable().default(null),
      height: z.number().int().positive().nullable().default(null),
    }).parse(request.body);
    const review: SceneAssetReview = { ...body, checkedAt: new Date().toISOString() };
    const updated = database.reviewProjectAssetVariant(variantId, review);
    events.publish("project.scene-assets.reviewed", { projectId: variant.projectId, variantId, decision: review.decision });
    return updated;
  });

  app.post("/api/project-asset-variants/:variantId/select-attempt", async (request, reply) => {
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const body = z.object({ attemptId: z.string().uuid() }).parse(request.body);
    try {
      return database.selectProjectAssetAttempt(variantId, body.attemptId);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "场景版本切换失败" });
    }
  });

  app.post("/api/projects/:projectId/wardrobe-assets/reveal", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    if (!database.getProject(projectId)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({ characterName: z.string().trim().min(1).max(120) }).parse(request.body);
    try {
      const result = database.organizeProjectWardrobeAssets(projectId, body.characterName);
      await execFileAsync("/usr/bin/open", [result.directory]);
      return { ok: true, ...result };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "打开角色服装文件夹失败" });
    }
  });

  app.post("/api/project-asset-variants/:variantId/reference", async (request, reply) => {
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const variant = database.getProjectAssetVariant(variantId);
    if (!variant) return reply.code(404).send({ error: "项目资产变体不存在" });
    const definition = database.listProjectAssetDefinitions(variant.projectId)
      .find((item) => item.id === variant.assetId);
    if (!definition || definition.kind !== "character_individual") {
      return reply.code(400).send({ error: "只有单人人物资产可以登记身份参考图" });
    }
    const part = await request.file();
    if (!part || !/^image\//i.test(part.mimetype)) {
      return reply.code(400).send({ error: "请选择人物身份参考图片" });
    }
    const project = database.getProject(variant.projectId)!;
    const directory = join(project.rootPath, "资料库", "人物库", "身份参考");
    mkdirSync(directory, { recursive: true });
    const extension = /\.(png|jpe?g|webp)$/i.exec(part.filename)?.[1]?.toLowerCase() ?? "png";
    const safeName = definition.canonicalName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-");
    const destination = join(directory, `${safeName}_${variant.variantCode}_${randomUUID().slice(0, 8)}.${extension}`);
    const temp = join(TEMP_DIR, `${randomUUID()}-${basename(part.filename)}`);
    mkdirSync(TEMP_DIR, { recursive: true });
    await pipeline(part.file, createWriteStream(temp));
    try {
      moveFileAcrossFilesystems(temp, destination);
      const updated = database.setProjectAssetReference(variantId, destination);
      database.recordProjectAssetGenerationAttempt({
        projectId: variant.projectId, variantId, provider: "manual_upload", model: "",
        promptPath: null, outputPath: destination, checksum: updated.referenceChecksum,
        status: "passed", review: {
          decision: "pass", reviewer: "user", target: "character", issueCodes: [],
          notes: "用户替换并确认身份参考", width: null, height: null,
          identityChecksum: updated.referenceChecksum, checkedAt: new Date().toISOString(),
        }, isCurrent: true,
      });
      events.publish("project.asset.reference.updated", { projectId: variant.projectId, variantId, path: destination });
      return updated;
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  });

  app.get("/api/project-asset-variants/:variantId/reference-file", async (request, reply) => {
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const variant = database.getProjectAssetVariant(variantId);
    if (!variant?.referencePath || !existsSync(variant.referencePath)) {
      return reply.code(404).send({ error: "人物头像参考图不存在" });
    }
    const extension = extname(variant.referencePath).toLowerCase();
    const mime = extension === ".jpg" || extension === ".jpeg"
      ? "image/jpeg"
      : extension === ".webp"
        ? "image/webp"
        : "image/png";
    return reply.header("Cache-Control", "no-store").type(mime).send(createReadStream(variant.referencePath));
  });

  app.post("/api/project-asset-variants/:variantId/codex-remake", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const body = z.object({
      action: z.enum(["revise", "new_look"]),
      instruction: z.string().trim().min(1).max(4000),
      lookLabel: z.string().trim().max(80).optional(),
    }).parse(request.body);
    try {
      const prepared = database.prepareCharacterAssetCodexRemake(
        variantId,
        body.action,
        body.instruction,
        body.lookLabel,
      );
      const eligible = assetGenerator.preflightProjectAssets(
        prepared.variant.projectId,
        [prepared.slot.id],
        { allowAssetQuarantineRetry: true },
      );
      const count = eligible.length
        ? assetGenerator.enqueueProjectAssets(
          prepared.variant.projectId,
          eligible,
          "codex",
          { allowAssetQuarantineRetry: true },
        )
        : 0;
      events.publish("character.asset.codex-remake.queued", {
        projectId: prepared.variant.projectId,
        sourceVariantId: variantId,
        variantId: prepared.variant.id,
        action: body.action,
        created: prepared.created,
        count,
      });
      return { ...prepared, action: body.action, count };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "Codex 角色卡重新制作失败" });
    }
  });

  app.post("/api/project-asset-variants/:variantId/costume-board", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.params);
    const variant = database.getProjectAssetVariant(variantId);
    if (!variant) return reply.code(404).send({ error: "项目资产变体不存在" });
    const body = z.object({
      sceneContext: z.string().trim().min(1).max(180),
      occasion: z.enum(["daily", "home", "work", "date", "formal", "outdoor", "sleep", "disguise"]).default("daily"),
      provider: z.enum(["auto", "codex", "grsai"]).default("auto"),
    }).parse(request.body);
    if (body.provider === "grsai" && !readGrsaiApiKey()) return reply.code(400).send({ error: "尚未配置 GRS AI API Key" });
    try {
      const board = database.createCharacterCostumeBoard(variantId, body.sceneContext, body.occasion);
      const count = board.status === "ready" || board.status === "generating" || !board.sourceSlotId
        ? 0
        : assetGenerator.enqueueProjectAssets(variant.projectId, [board.sourceSlotId], body.provider);
      events.publish("character.costume-board.queued", { projectId: variant.projectId, variantId, boardId: board.id, count });
      return { board: database.getCharacterCostumeBoard(board.id), count };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "服装五选一创建失败" });
    }
  });

  app.get("/api/character-costume-boards/:boardId/file", async (request, reply) => {
    const { boardId } = z.object({ boardId: z.string().uuid() }).parse(request.params);
    const board = database.getCharacterCostumeBoard(boardId);
    if (!board?.imagePath || !existsSync(board.imagePath)) return reply.code(404).send({ error: "服装五选一图片不存在" });
    return reply.header("Cache-Control", "no-store").type("image/png").send(createReadStream(board.imagePath));
  });

  app.post("/api/character-costume-boards/:boardId/select", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { boardId } = z.object({ boardId: z.string().uuid() }).parse(request.params);
    const body = z.object({
      option: z.coerce.number().int().min(1).max(5),
      provider: z.enum(["auto", "codex", "grsai"]).default("auto"),
    }).parse(request.body);
    if (body.provider === "grsai" && !readGrsaiApiKey()) return reply.code(400).send({ error: "尚未配置 GRS AI API Key" });
    try {
      const selected = database.selectCharacterCostumeOption(boardId, body.option);
      const count = selected.variant.status === "ready" || selected.variant.status === "generating" || !selected.slot
        ? 0
        : assetGenerator.enqueueProjectAssets(selected.variant.projectId, [selected.slot.id], body.provider);
      events.publish("character.costume-option.selected", {
        projectId: selected.variant.projectId,
        boardId,
        option: body.option,
        characterLookId: selected.variant.id,
        count,
        reused: selected.reused,
      });
      return { ...selected, count };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "换装生成失败" });
    }
  });

  app.post("/api/projects/:projectId/development-assets/generate", async (request, reply) => {
    if (!assetGenerator) return reply.code(503).send({ error: "资产生成服务尚未启动" });
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      variantIds: z.array(z.string().uuid()).min(1).optional(),
      provider: z.enum(["auto", "codex", "grsai"]).default("auto"),
      explicitProviderSwitch: z.boolean().default(false),
      rewritePrompts: z.boolean().default(true),
      dryRun: z.boolean().default(false),
    }).parse(request.body ?? {});
    const contract = database.getSceneAssetContract(id);
    const workflow = database.listProjectAssetWorkflowRuns(id).find((item) => item.planConfirmedAt && item.status !== "failed");
    const requestedProvider = z.enum(["auto", "codex", "grsai"]).parse(
      body.provider === "auto" && contract ? contract.provider : body.provider,
    );
    if (workflow && contract && requestedProvider !== contract.provider) {
      if (!body.explicitProviderSwitch) return reply.code(409).send({ error: `整剧资产工作流已锁定${contract.provider}；切换生图供应商必须显式确认` });
      return reply.code(409).send({ error: "请先通过场景锚点生成接口切换供应商并重新制作、确认当前正反面风格锚点" });
    }
    if (requestedProvider === "grsai" && !readGrsaiApiKey()) {
      return reply.code(400).send({ error: "尚未配置 GRS AI API Key" });
    }
    const projectVariants = database.listProjectAssetVariants(id);
    const activeProjectVariants = projectVariants.filter((variant) => variant.status !== "archived");
    if (body.variantIds !== undefined) {
      const activeIds = new Set(activeProjectVariants.map((variant) => variant.id));
      const unavailable = body.variantIds.filter((variantId) => !activeIds.has(variantId));
      if (unavailable.length) {
        return reply.code(400).send({ error: `部分项目资产不存在、已归档或不属于该项目：${unavailable.join("、")}` });
      }
    }
    const requested = activeProjectVariants
      .filter((variant) => body.variantIds === undefined || body.variantIds.includes(variant.id));
    const allVariants = activeProjectVariants;
    const definitions = database.listProjectAssetDefinitions(id)
      .filter((definition) => definition.status !== "archived");
    const blocked = requested.filter((variant) => {
      const definition = definitions.find((item) => item.id === variant.assetId);
      if (definition?.kind !== "character_individual" || !["look", "state", "age_phase"].includes(variant.variantType)) return false;
      const identity = matchingProjectAssetIdentity(variant, allVariants);
      return !identity || ![identity.referencePath, identity.imagePath]
        .some((path) => Boolean(path && existsSync(path)));
    });
    const blockedIds = new Set(blocked.map((item) => item.id));
    // Supplying concrete variant IDs is the UI's explicit “generate/retry this
    // asset” action.  It may retry an asset-specific quarantine after the
    // prompt is rebuilt below; broad/background generation keeps the safety
    // gate intact.  Project-wide incidents are never bypassed.
    const allowAssetQuarantineRetry = Boolean(body.variantIds?.length);
    const slotIds = requested
      .filter((variant) => !blockedIds.has(variant.id) && variant.sourceSlotId)
      .map((variant) => variant.sourceSlotId!);
    let eligibleSlotIds = slotIds;
    try {
      if (slotIds.length) {
        eligibleSlotIds = assetGenerator.preflightProjectAssets(id, slotIds, {
          allowAssetQuarantineRetry,
        });
      }
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "项目资产仍在故障隔离中" });
    }
    const eligibleSlotIdSet = new Set(eligibleSlotIds);
    const quarantinedSlotIds = slotIds.filter((slotId) => !eligibleSlotIdSet.has(slotId));
    if (body.dryRun) {
      return {
        dryRun: true,
        eligibleCount: eligibleSlotIds.length,
        quarantinedCount: quarantinedSlotIds.length,
        blocked: blocked.map((variant) => ({
          variantId: variant.id,
          variantCode: variant.variantCode,
          reason: "缺少该年龄阶段的头像/身份母版，已禁止生成服装",
        })),
      };
    }
    const promptRefresh = body.rewritePrompts
      ? writing.refreshProjectAssetVariantPrompts(
        id,
        requested.filter((variant) =>
          !blockedIds.has(variant.id) &&
          Boolean(variant.sourceSlotId && eligibleSlotIdSet.has(variant.sourceSlotId)),
        ).map((variant) => variant.id),
      )
      : { requestedCount: 0, refreshedCount: 0, unchangedCount: 0, planningVersion: null };
    const resetSnapshots: StoryboardAssetSlot[] = [];
    if (body.variantIds?.length) {
      for (const variant of requested) {
        if (
          blockedIds.has(variant.id) ||
          !variant.sourceSlotId ||
          !eligibleSlotIdSet.has(variant.sourceSlotId)
        ) continue;
        const slot = database.getStoryboardAssetSlot(variant.sourceSlotId);
        if (!slot || slot.state === "generating") continue;
        if (["uploaded", "generated", "inherited"].includes(slot.state) || variant.status === "ready") {
          resetSnapshots.push(structuredClone(slot));
          database.updateStoryboardAssetSlot(slot.id, {
            state: "needs_generation",
            generationError: null,
            generationProgress: 0,
            providerTaskId: null,
          });
        }
      }
    }
    let count = 0;
    try {
      count = eligibleSlotIds.length
        ? assetGenerator.enqueueProjectAssets(id, eligibleSlotIds, requestedProvider, {
          allowAssetQuarantineRetry,
        })
        : 0;
    } catch (error) {
      for (const slot of resetSnapshots) {
        database.updateStoryboardAssetSlot(slot.id, {
          state: slot.state,
          generationError: slot.generationError,
          generationProvider: slot.generationProvider,
          providerTaskId: slot.providerTaskId,
          generationProgress: slot.generationProgress,
        });
      }
      return reply.code(409).send({ error: error instanceof Error ? error.message : "项目资产入队失败" });
    }
    events.publish("project.assets.generation.queued", {
      projectId: id,
      count,
      blockedCount: blocked.length,
      quarantinedCount: quarantinedSlotIds.length,
      explicitRetry: allowAssetQuarantineRetry,
      refreshedPromptCount: promptRefresh.refreshedCount,
      unchangedPromptCount: promptRefresh.unchangedCount,
    });
    return {
      count,
      promptRefresh,
      quarantinedCount: quarantinedSlotIds.length,
      explicitRetry: allowAssetQuarantineRetry,
      blocked: blocked.map((variant) => ({ variantId: variant.id, variantCode: variant.variantCode, reason: "缺少该年龄阶段的头像/身份母版，已禁止生成服装" })),
    };
  });

  app.post("/api/projects/:projectId/execution-script/preview", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    return writing.previewExecutionScriptAlignment(id, body.path);
  });

  app.post("/api/projects/:projectId/execution-script/apply", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const id = z.string().uuid().parse(projectId);
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    const result = writing.importExecutionScript(id, body.path);
    events.publish("execution.script.aligned", {
      projectId: id,
      documentId: result.document.id,
      dialogueLineCount: result.alignment.dialogueLines.length,
      dialogueLanguage: result.alignment.dialogueLanguage,
    });
    return result;
  });

  app.post("/api/writing/projects/:projectId/runtimes/scan", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const body = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    const result = writing.scanRuntimes(z.string().uuid().parse(projectId), body.path);
    events.publish("writing.runtimes.updated", { projectId, count: result.episodes.length });
    return result;
  });

  app.patch("/api/writing/projects/:projectId/episodes/:episodeNumber/runtime", async (request) => {
    const { projectId, episodeNumber } = request.params as {
      projectId: string;
      episodeNumber: string;
    };
    const body = z
      .object({ actualRuntimeSec: z.coerce.number().positive().max(3600) })
      .parse(request.body);
    return writing.setRuntime(
      z.string().uuid().parse(projectId),
      z.coerce.number().int().positive().parse(episodeNumber),
      body.actualRuntimeSec,
    );
  });

  app.get("/api/writing/projects/:projectId/source-documents/:documentId/chapters", async (request, reply) => {
    const { projectId, documentId } = request.params as {
      projectId: string;
      documentId: string;
    };
    const document = database.getSourceDocument(documentId);
    if (!document || document.projectId !== projectId) {
      return reply.code(404).send({ error: "原著文档不存在" });
    }
    const seasonOnly = (request.query as { seasonOnly?: string }).seasonOnly === "true";
    return database.listSourceChapters(documentId, seasonOnly);
  });

  app.get("/api/writing/projects/:projectId/graph/summary", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const query = z.object({ graphVersion: z.coerce.number().int().positive().optional() }).parse(request.query);
    return database.storyGraphSummary(z.string().uuid().parse(projectId), query.graphVersion);
  });

  app.get("/api/writing/projects/:projectId/state-snapshot", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const query = z.object({ afterEpisode: z.coerce.number().int().positive().optional() }).parse(request.query);
    return database.latestEntityStateSnapshot(z.string().uuid().parse(projectId), query.afterEpisode);
  });

  app.get("/api/writing/projects/:projectId/issues", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const query = z.object({ artifactId: z.string().uuid().optional() }).parse(request.query);
    return database.listWritingIssues(z.string().uuid().parse(projectId), query.artifactId);
  });

  app.get("/api/writing/projects/:projectId/memories/search", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const query = z.object({
      isolationKey: z.enum(["source-evidence", "approved-writing"]),
      q: z.string().trim().min(1).max(500),
      limit: z.coerce.number().int().min(1).max(50).optional(),
    }).parse(request.query);
    const id = z.string().uuid().parse(projectId);
    return database.searchWritingMemories(id, `${id}:${query.isolationKey}`, query.q, query.limit);
  });

  app.get("/api/writing/projects/:projectId/artifacts", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const query = z
      .object({ kind: z.string().optional(), scopeKey: z.string().optional() })
      .parse(request.query);
    return database.listWritingArtifacts(
      z.string().uuid().parse(projectId),
      query.kind as Parameters<DramaDatabase["listWritingArtifacts"]>[1],
      query.scopeKey,
    );
  });

  app.get("/api/writing/projects/:projectId/artifacts/:artifactId/content", async (request) => {
    const { projectId, artifactId } = request.params as {
      projectId: string;
      artifactId: string;
    };
    return readLegacyWritingArtifact(database, z.string().uuid().parse(projectId), artifactId);
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/reveal-script", async (request, reply) => {
    const params = z.object({
      projectId: z.string().uuid(),
      artifactId: z.string().uuid(),
    }).parse(request.params);
    const body = z.object({ episode: z.coerce.number().int().positive().optional() }).parse(request.body ?? {});
    const artifact = database.getWritingArtifact(params.artifactId);
    if (!artifact || artifact.projectId !== params.projectId || artifact.kind !== "episode_batch") {
      return reply.code(404).send({ error: "剧本批次不存在" });
    }
    if (artifact.status !== "approved") {
      return reply.code(409).send({ error: "只有已批准剧本可以从正式版入口打开" });
    }
    const episodeNumbers = (artifact.metadata.episodeNumbers as unknown[] | undefined) ?? [];
    const textFiles = ((artifact.metadata.textFiles as Array<{ path?: string; episodeNumber?: number }> | undefined) ?? [])
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => Boolean(item.path && existsSync(item.path)));
    const selected = body.episode == null
      ? textFiles[0]?.item.path
      : textFiles.find(({ item, index }) => episodeNumberForArtifactTextFile(item, index, episodeNumbers) === body.episode)?.item.path;
    if (!selected) return reply.code(404).send({ error: "批准版 TXT 文件不存在" });
    await execFileAsync("/usr/bin/open", ["-R", selected]);
    return { ok: true, path: selected };
  });

  app.get("/api/writing/projects/:projectId/artifacts/:artifactId/script-file", async (request, reply) => {
    const params = z.object({
      projectId: z.string().uuid(),
      artifactId: z.string().uuid(),
    }).parse(request.params);
    const query = z.object({ episode: z.coerce.number().int().positive() }).parse(request.query);
    const artifact = database.getWritingArtifact(params.artifactId);
    if (!artifact || artifact.projectId !== params.projectId || artifact.kind !== "episode_batch") {
      return reply.code(404).send({ error: "剧本批次不存在" });
    }
    if (artifact.status !== "approved") {
      return reply.code(409).send({ error: "只有已批准剧本可以从正式版入口下载" });
    }
    const episodeNumbers = (artifact.metadata.episodeNumbers as unknown[] | undefined) ?? [];
    const selected = ((artifact.metadata.textFiles as Array<{ path?: string; episodeNumber?: number }> | undefined) ?? [])
      .find((item, index) => item.path && existsSync(item.path) && episodeNumberForArtifactTextFile(item, index, episodeNumbers) === query.episode)?.path;
    if (!selected) return reply.code(404).send({ error: "批准版 TXT 文件不存在" });
    return reply
      .header("Content-Disposition", `attachment; filename="EP${String(query.episode).padStart(3, "0")}.txt"`)
      .type("text/plain; charset=utf-8")
      .send(createReadStream(selected));
  });

  app.post("/api/writing/projects/:projectId/runs/start", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = z
      .object({
        stage: z.literal("shot_breakdown"),
        scopeKey: z.string().trim().min(1),
        inputArtifactIds: z.array(z.string().uuid()).min(1),
        idempotencyKey: z.string().min(1).max(200).optional(),
        breakdownMode: z.enum(["15s", "30s"]).optional(),
        shotCountPolicy: z.enum([
          "adaptive",
          "fixed-2-dialogue-gated-third",
          "fixed-3-4-dialogue-gated-fifth",
        ]).optional(),
        sourceBreakdownArtifactId: z.string().uuid().optional(),
        shotCountTargets: z.array(z.object({
          episode: z.coerce.number().int().min(1).max(999),
          shotCount: z.coerce.number().int().min(1),
        })).min(1).max(5).optional(),
        remakeEpisodeNumbers: z.array(z.coerce.number().int().min(1).max(999)).min(1).max(5).optional(),
        remakeInstruction: z.string().trim().max(1000).optional(),
        autoExecute: z.boolean().optional(),
      })
      .parse(request.body);
    const run = writing.startRun(z.string().uuid().parse(projectId), body);
    const automation = {
      requested: body.autoExecute === true,
      launched: false,
      error: null as string | null,
    };
    if (body.autoExecute) {
      try {
        if (run.stage === "shot_breakdown" && storyboardAutomationCoordinator) {
          automation.launched = (await storyboardAutomationCoordinator.launchQueuedBreakdownRuns(
            projectId,
            [run.id],
          )).includes(run.id);
        } else {
          automation.launched = writingAutomation.launch(run.id);
        }
      } catch (error) {
        automation.error = error instanceof Error ? error.message : "后台执行启动失败";
      }
    }
    events.publish("writing.run.created", { projectId, runId: run.id });
    return reply.code(201).send(Object.assign(database.getWritingRun(run.id)!, { automation }));
  });

  app.post("/api/writing/runs/:runId/callback", async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const existingRun = database.getWritingRun(z.string().uuid().parse(runId));
    if (!existingRun) return reply.code(404).send({ error: "拆镜任务不存在" });
    if (existingRun.stage !== "shot_breakdown") {
      return reply.code(410).send({ error: "旧创作任务回填入口已退役；历史运行只读保留" });
    }
    const body = z
      .object({
        schemaVersion: z.literal("1.0"),
        runId: z.string().uuid(),
        manifestId: z.string().min(1),
        projectId: z.string().uuid(),
        artifactType: z.string().min(1),
        artifactId: z.string().min(1),
        version: z.coerce.number().int().positive(),
        status: z.literal("awaiting_human"),
        jsonPath: z.string().trim().min(1),
        markdownPath: z.string().trim().min(1),
        jsonSha256: z.string().regex(/^[a-f\d]{64}$/),
        markdownSha256: z.string().regex(/^[a-f\d]{64}$/),
        textFiles: z
          .array(
            z.object({
              path: z.string().trim().min(1),
              sha256: z.string().regex(/^[a-f\d]{64}$/),
            }),
          )
          .optional(),
        telemetry: z
          .object({
            schemaVersion: z.literal("1.0").optional(),
            provider: z.string().trim().min(1).max(100).optional(),
            pricingProfile: z.string().trim().min(1).max(100).optional(),
            calls: z
              .array(
                z.object({
                  provider: z.string().trim().min(1).max(100).optional(),
                  pricingProfile: z.string().trim().min(1).max(100).optional(),
                  responseId: z.string().trim().min(1).max(300),
                  model: z.string().trim().min(1).max(200).optional(),
                  responseModel: z.string().trim().min(1).max(200).optional(),
                  effort: z.string().trim().min(1).max(50).optional(),
                  status: z.string().trim().min(1).max(80).optional(),
                  requestHash: z.string().regex(/^[a-f\d]{64}$/).optional(),
                  outputHash: z.string().regex(/^[a-f\d]{64}$/).optional(),
                  startedAt: z.string().datetime().optional(),
                  completedAt: z.string().datetime().optional(),
                  durationMs: z.number().int().nonnegative().optional(),
                  toolCallCount: z.number().int().nonnegative().optional(),
                  usage: z
                    .object({
                      input_tokens: z.number().int().nonnegative().optional(),
                      output_tokens: z.number().int().nonnegative().optional(),
                      total_tokens: z.number().int().nonnegative().optional(),
                      input_tokens_details: z
                        .object({
                          cached_tokens: z.number().int().nonnegative().optional(),
                          cache_write_tokens: z.number().int().nonnegative().optional(),
                        })
                        .passthrough()
                        .optional(),
                      output_tokens_details: z
                        .object({
                          reasoning_tokens: z.number().int().nonnegative().optional(),
                        })
                        .passthrough()
                        .optional(),
                    })
                    .passthrough()
                    .optional(),
                }),
              )
              .max(200),
          })
          .optional(),
      })
      .parse(request.body);
    const callbackToken = z
      .string()
      .min(20)
      .parse(request.headers["x-dramaflow-callback-token"]);
    const result = writing.callback(runId, body, callbackToken);
    for (const downstream of result.downstreamRuns ?? []) {
      try {
        writingAutomation.launch(downstream.id);
      } catch {
        // Upstream validation remains authoritative. A failed downstream
        // launch can be retried without changing the accepted artifact.
      }
    }
    if (result.artifact.kind === "shot_breakdown") {
      storyboardAutomationCoordinator?.startFromShotBreakdownArtifact(
        result.artifact.id,
      );
    }
    events.publish("writing.run.completed", { runId, artifactId: result.artifact.id });
    return result;
  });

  app.get("/api/writing/runs/:runId/orchestration", async (request) => {
    const { runId } = request.params as { runId: string };
    return writing.getRunOrchestration(z.string().uuid().parse(runId));
  });

  app.get("/api/writing/projects/:projectId/outlines/catalog", async (request) => {
    const { projectId } = request.params as { projectId: string };
    return writing.outlineCatalog(z.string().uuid().parse(projectId));
  });

  app.post("/api/writing/runs/:runId/episodes/:episode/callback", async (request, reply) => {
    const { runId } = request.params as { runId: string; episode: string };
    const existingRun = database.getWritingRun(z.string().uuid().parse(runId));
    if (!existingRun) return reply.code(404).send({ error: "任务不存在" });
    return reply.code(410).send({
      error: "旧逐集创作回填入口已退役；新正文由构建剧本工作区的同一批次队列接收结果",
    });
  });

  app.patch("/api/writing/runs/:runId/progress", async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const existingRun = database.getWritingRun(z.string().uuid().parse(runId));
    if (!existingRun) return reply.code(404).send({ error: "拆镜任务不存在" });
    if (existingRun.stage !== "shot_breakdown") {
      return reply.code(410).send({ error: "旧创作任务进度入口已退役；历史运行只读保留" });
    }
    const body = z.object({
      current: z.coerce.number().int().min(0).max(100),
      total: z.coerce.number().int().min(1).max(100),
      message: z.string().trim().min(1).max(500).optional(),
    }).parse(request.body);
    const callbackToken = z
      .string()
      .min(20)
      .parse(request.headers["x-dramaflow-callback-token"]);
    const run = writing.updateRunProgress(runId, body, callbackToken);
    events.publish("writing.run.progress", {
      projectId: run?.projectId,
      runId,
      current: body.current,
      total: body.total,
      message: body.message,
    });
    return run;
  });

  app.post("/api/writing/projects/:projectId/runs/:runId/retry", async (request, reply) => {
    const { projectId, runId } = request.params as { projectId: string; runId: string };
    const parsedProjectId = z.string().uuid().parse(projectId);
    const previous = database.getWritingRun(z.string().uuid().parse(runId));
    if (!previous || previous.projectId !== parsedProjectId || previous.stage !== "shot_breakdown") {
      return reply.code(404).send({ error: "拆镜任务不存在" });
    }
    const run = writing.retryRun(parsedProjectId, runId);
    if (run.stage === "shot_breakdown" && storyboardAutomationCoordinator) {
      await storyboardAutomationCoordinator.launchQueuedBreakdownRuns(
        parsedProjectId,
        [run.id],
      );
    } else {
      writingAutomation.launch(run.id);
    }
    events.publish("writing.run.created", { projectId, runId: run.id });
    return reply.code(201).send(Object.assign(database.getWritingRun(run.id)!, {
      automation: { requested: true, launched: true, error: null },
    }));
  });

  app.post("/api/writing/projects/:projectId/runs/:runId/reopen", async (request) => {
    const { projectId, runId } = request.params as { projectId: string; runId: string };
    if (!storyboardAutomationCoordinator) throw new Error("拆镜自动化协调器尚未启动");
    const parsedProjectId = z.string().uuid().parse(projectId);
    const parsedRunId = z.string().uuid().parse(runId);
    const previous = database.getWritingRun(parsedRunId);
    if (!previous || previous.projectId !== parsedProjectId || previous.stage !== "shot_breakdown") {
      throw new Error("拆镜任务不存在");
    }
    if (previous.progressTotal === 0) {
      const lastActivity = Date.parse(previous.heartbeatAt ?? previous.updatedAt);
      if (!Number.isFinite(lastActivity) || Date.now() - lastActivity < 15 * 60 * 1000) {
        throw new Error("拆镜任务仍有活动记录，请稍后再恢复");
      }
      database.updateWritingRun(previous.id, {
        status: "failed",
        errorMessage: "旧版任务没有逐集进度协议，已升级为可续跑的新任务",
        progressMessage: "已迁移到新版拆镜任务",
        heartbeatAt: new Date().toISOString(),
      });
      const replacement = writing.retryRun(parsedProjectId, parsedRunId);
      await storyboardAutomationCoordinator.launchQueuedBreakdownRuns(
        parsedProjectId,
        [replacement.id],
      );
      events.publish("writing.run.created", { projectId, runId: replacement.id, replacesRunId: parsedRunId });
      return database.getWritingRun(replacement.id);
    }
    const run = await storyboardAutomationCoordinator.reopenStalledBreakdownRun(
      parsedProjectId,
      parsedRunId,
    );
    events.publish("writing.run.progress", { projectId, runId, resumed: true });
    return run;
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/approve", async (request, reply) => {
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    const body = z.object({
      note: z.string().trim().max(5000).optional(),
      scripts: z.array(z.object({
        episode: z.number().int().min(1).max(100),
        text: z.string().min(1).max(100_000),
        baseSha256: z.string().regex(/^[a-f\d]{64}$/).optional(),
      })).length(5).optional(),
      breakdownMode: z.enum(["15s", "30s"]).optional(),
    }).parse(request.body ?? {});
    const parsedProjectId = z.string().uuid().parse(projectId);
    const currentArtifact = database.getWritingArtifact(z.string().uuid().parse(artifactId));
    if (!currentArtifact || currentArtifact.projectId !== parsedProjectId) {
      return reply.code(404).send({ error: "写作产物不存在" });
    }
    if (!new Set(["episode_batch", "shot_breakdown"]).has(currentArtifact.kind)) {
      return reply.code(410).send({
        error: "旧结构、圣经、集纲与审稿产物仅供历史查看和导出；新创作请使用构建剧本工作区",
      });
    }
    const artifact = body.scripts
      ? writing.approveManuallyEditedEpisodeBatch(parsedProjectId, artifactId, body.scripts, body.note, body.breakdownMode)
      : writing.approve(parsedProjectId, artifactId, body.note, { breakdownMode: body.breakdownMode });
    const automation = database.getStoryboardAutomationSettings(projectId);
    const shotBreakdownRun = (
      artifact as typeof artifact & {
        downstreamRuns?: Array<{ id: string; stage: string; status: string; codexDeepLink: string | null }>;
      }
    ).downstreamRuns?.find(
      (run) => run.stage === "shot_breakdown" && run.status === "queued",
    );
    let downstreamAutomation: {
      enabled: boolean;
      launched: boolean;
      error: string | null;
    } | undefined;
    if (shotBreakdownRun) {
      const project = database.getProject(projectId)!;
      const promptOutputRoot = automation.promptOutputRoot.trim() ||
        join(project.rootPath, "分镜提示词");
      mkdirSync(promptOutputRoot, { recursive: true });
      database.saveStoryboardAutomationSettings(projectId, {
        enabled: true,
        promptOutputRoot,
        breakdownMode: body.breakdownMode ?? automation.breakdownMode,
      });
      if (!storyboardAutomationCoordinator) {
        downstreamAutomation = {
          enabled: true,
          launched: false,
          error: "自动分镜协调器未启动",
        };
      } else if (!shotBreakdownRun.codexDeepLink) {
        downstreamAutomation = {
          enabled: true,
          launched: false,
          error: "拆镜任务缺少 Codex 执行提示词",
        };
      } else {
        const launchedIds = await storyboardAutomationCoordinator.launchQueuedBreakdownRuns(
          projectId,
          [shotBreakdownRun.id],
        );
        const currentRun = database.getWritingRun(shotBreakdownRun.id);
        downstreamAutomation = {
          enabled: true,
          launched: launchedIds.includes(shotBreakdownRun.id),
          error: currentRun?.errorMessage ?? null,
        };
      }
    }
    events.publish("writing.artifact.approved", { projectId, artifactId: artifact.id });
    if (!shotBreakdownRun) return artifact;
    const downstreamRuns = (
      artifact as typeof artifact & { downstreamRuns?: Array<{ id: string }> }
    ).downstreamRuns?.map((run) => database.getWritingRun(run.id) ?? run);
    return Object.assign(artifact, { downstreamRuns, downstreamAutomation });
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/codex-verify", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧Codex临时验证链已退役；新创作请使用构建剧本工作区的真实质量门",
    });
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/manual-revision", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧五集人工修订入口已退役；请在构建剧本工作区按批次修订，历史稿仍可查看和导出",
    });
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/manual-structured-revision", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧结构化修订入口已退役；请在构建剧本工作区修改当前项目版本",
    });
  });

  app.post("/api/writing/projects/:projectId/legacy-cutover", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧项目切线入口已退役；历史产物只读保留，新项目从构建剧本工作区立项",
    });
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/request-changes", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧退修入口已退役；请在构建剧本工作区使用共同问题表与持久修订计数",
    });
  });

  app.post("/api/writing/projects/:projectId/canon-overrides", async (_request, reply) => {
    return reply.code(410).send({
      error: "旧Canon覆盖入口已退役；人物事实与世界规则请在构建剧本工作区按来源版本维护",
    });
  });

  app.post("/api/writing/projects/:projectId/export", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = z
      .object({ artifactIds: z.array(z.string().uuid()).optional() })
      .parse(request.body ?? {});
    const result = exportApprovedWritingArtifacts(database, z.string().uuid().parse(projectId), body.artifactIds);
    return reply.code(201).send(result);
  });

  app.post("/api/tasks", async (request, reply) => {
    const input = taskSchema.parse(request.body);
    const task = database.createTask(input);
    events.publish("task.created", task);
    return reply.code(201).send(task);
  });

  app.patch("/api/tasks/:id", async (request) => {
    const { id } = request.params as { id: string };
    const body = z
      .object({
        prompt: z.string().min(1).optional(),
        platform: z.enum(["jimeng", "xiaoyunque", "auto"]).optional(),
        jimengAccountId: z.enum(JIMENG_ACCOUNT_IDS).optional(),
        xiaoyunqueAccountId: z
          .enum(XIAOYUNQUE_ACCOUNT_IDS)
          .optional(),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(request.body);
    const task = database.updateTask(id, {
      ...body,
      params: body.params as GenerationTask["params"] | undefined,
    });
    if (!task) throw new Error("任务不存在");
    events.publish("task.updated", { taskId: id });
    return task;
  });

  app.post("/api/tasks/:id/assets", async (request, reply) => {
    const { id } = request.params as { id: string };
    const kind = z
      .enum(["primary", "character", "scene", "prop"])
      .parse((request.query as { kind?: string }).kind ?? "primary");
    const task = database.getTask(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const project = database.getProject(task.projectId)!;
    const part = await request.file();
    if (!part) return reply.code(400).send({ error: "请选择图片" });
    mkdirSync(TEMP_DIR, { recursive: true });
    const temp = join(TEMP_DIR, `${randomUUID()}-${basename(part.filename)}`);
    await pipeline(part.file, createWriteStream(temp));
    try {
      const destination = importAsset(project, task, temp, kind);
      database.addAsset(id, kind, destination, task.assets.length);
      events.publish("task.updated", { taskId: id });
      return { path: destination, task: database.getTask(id) };
    } finally {
      unlinkSync(temp);
    }
  });

  app.post("/api/import", async (request, reply) => {
    const projectId = z
      .string()
      .uuid()
      .parse((request.query as { projectId?: string }).projectId);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const part = await request.file();
    if (!part) return reply.code(400).send({ error: "请选择清单文件" });
    mkdirSync(TEMP_DIR, { recursive: true });
    const temp = join(TEMP_DIR, `${randomUUID()}-${basename(part.filename)}`);
    await pipeline(part.file, createWriteStream(temp));
    try {
      const inputs = await importManifest(temp, project);
      const tasks = inputs.map((input) => database.createTask(input));
      events.publish("tasks.imported", { count: tasks.length });
      return { count: tasks.length, tasks };
    } finally {
      unlinkSync(temp);
    }
  });

  const importStoryboardUpload = (
    project: Project,
    episodeNumber: number,
    filename: string,
    bytes: Buffer,
    importMode: "replace-current" | "new-branch" = "replace-current",
  ) => {
    if (!/\.(?:txt|md|markdown)$/i.test(filename)) {
      throw new Error("分镜提示词只支持 TXT、MD 或 MARKDOWN 文件");
    }
    const originalText = bytes.toString("utf8").replace(/^\uFEFF/, "");
    const originalParsed = parseStoryboardDocument(originalText);
    const sourceEpisodes = [...new Set(originalParsed.flatMap((shot) => {
      const match = shot.title.match(/场景\s*0*(\d+)(?=\s*[-－—_])/i);
      return match ? [Number(match[1])] : [];
    }))];
    if (sourceEpisodes.length > 1) {
      throw new Error(`文件内混有多个原集数（${sourceEpisodes.join("、")}），请每个文件只放一集`);
    }
    const sourceEpisodeNumber = sourceEpisodes[0] ?? null;
    // The episode number selected in the upload dialog is the destination.
    // Only rewrite episode identifiers in shot heading lines so dialogue and
    // other numeric story details remain byte-for-byte unchanged.
    const text = originalText.replace(
      /^(.*?场景\s*)0*\d+(?=\s*[-－—_].*?\bshot\s*0*\d+\b)/gim,
      `$1${episodeNumber}`,
    );
    const parsed = parseStoryboardDocument(text);
    if (!parsed.length) throw new Error(`EP${episodeNumber} 未识别到任何 shot`);
    for (const [index, shot] of parsed.entries()) {
      if (shot.shotNumber !== index + 1) {
        throw new Error(`EP${episodeNumber} shot 编号必须从 01 连续排列`);
      }
      if (!new RegExp(`场景\\s*${episodeNumber}(?:\\D|$)`, "i").test(shot.title)) {
        throw new Error(`EP${episodeNumber} shot ${shot.shotNumber} 的场景标题集数不一致`);
      }
    }
    const mode = detectStoryboardBreakdownMode(text);
    if (parsed.some((shot) => detectStoryboardBreakdownMode(shot.sourceText) !== mode)) {
      throw new Error(`EP${episodeNumber} 不能混用 15 秒与 30 秒拆镜格式`);
    }

    const scriptSnapshot = parsed.map((shot) => {
      const script = shot.sourceText.match(
        /【剧本】\s*([\s\S]*?)(?=【\s*(?:15|30)\s*秒分秒运镜及切镜视频提示词\s*】)/i,
      )?.[1]?.trim() ?? "";
      return `${shot.title}\n${script}`.trim();
    }).join("\n\n");
    const tempRoot = join(TEMP_DIR, randomUUID());
    mkdirSync(tempRoot, { recursive: true });
    const tempScriptPath = join(tempRoot, "source-script.txt");
    const tempBreakdownPath = join(tempRoot, "breakdown.txt");
    writeFileSync(tempScriptPath, `${scriptSnapshot}\n`);
    writeFileSync(tempBreakdownPath, text);
    const scriptChecksum = sha256(readFileSync(tempScriptPath));
    const breakdownChecksum = sha256(readFileSync(tempBreakdownPath));
    const preview = {
      directStoryboardImport: true,
      importMode,
      originalFilename: filename,
      sourceEpisodeNumber,
      targetEpisodeNumber: episodeNumber,
    };
    let scope = importMode === "replace-current"
      ? database.getCurrentStoryboardScope(project.id, episodeNumber) ??
        database.ensureFormalStoryboardScope(project.id, episodeNumber)
      : database.createRemakeStoryboardScope({
          projectId: project.id,
          episodeNumber,
          sourceScriptPath: tempScriptPath,
          sourceScriptSha256: scriptChecksum,
          breakdownPath: tempBreakdownPath,
          breakdownSha256: breakdownChecksum,
          breakdownMode: mode,
          shotCount: parsed.length,
          status: "ready",
          preview,
        });
    try {
      const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
      const sourceRoot = scope.kind === "formal"
        ? join(project.rootPath, episode, "storyboard", "current", "sources")
        : join(project.rootPath, episode, "remakes", scope.code, "sources");
      mkdirSync(sourceRoot, { recursive: true });
      const scriptPath = join(sourceRoot, `source-script-${scriptChecksum}.txt`);
      const breakdownPath = join(sourceRoot, `breakdown-${breakdownChecksum}${extname(filename).toLowerCase() || ".txt"}`);
      if (!existsSync(scriptPath)) copyFileSync(tempScriptPath, scriptPath);
      if (!existsSync(breakdownPath)) copyFileSync(tempBreakdownPath, breakdownPath);
      scope = database.updateStoryboardScope(scope.id, {
        status: "ready",
        sourceScriptPath: scriptPath,
        sourceScriptSha256: scriptChecksum,
        breakdownPath,
        breakdownSha256: breakdownChecksum,
        breakdownMode: mode,
        shotCount: parsed.length,
        preview: { ...scope.preview, ...preview },
        validationError: null,
      })!;
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    const shots = database.importStoryboardDocument(
      project.id,
      episodeNumber,
      parsed,
      {
        status: "verified",
        sourceArtifactVersion: scope.version + 1,
        sourceArtifactChecksum: scriptChecksum,
        sourceScriptPath: scope.sourceScriptPath,
        sourceScriptSha256: scriptChecksum,
        breakdownArtifactVersion: scope.version + 1,
        breakdownArtifactChecksum: breakdownChecksum,
      },
      scope.id,
    );
    if (importMode === "replace-current") {
      database.archiveOtherStoryboardScopes(project.id, episodeNumber, scope.id);
    }
    const slots = database.listStoryboardAssetSlots(project.id, episodeNumber, scope.id);
    const assetQueuePath = writeAssetGenerationQueue(
      project,
      episodeNumber,
      slots,
      shots,
    );
    events.publish(importMode === "replace-current" ? "storyboards.replaced" : "storyboards.imported", {
      projectId: project.id,
      episodeNumber,
      shotCount: shots.length,
      scopeId: scope.id,
    });
    return {
      scope,
      scopeId: scope.id,
      replacedCurrent: importMode === "replace-current",
      displayVersion: importMode === "new-branch" ? scope.version + 1 : null,
      shotCount: shots.length,
      assetCount: slots.length,
      pendingAssetCount: slots.filter((slot) => slot.state === "needs_generation").length,
      assetQueuePath,
      shots,
      slots,
    };
  };

  const persistVisibleShotBreakdown = (values: {
    project: Project;
    sourceBatchId: string;
    scopeKey: string;
    episodeNumbers: number[];
    breakdownMode: "15s" | "30s";
    documents: Array<{ episodeNumber: number; text: string; scopeId: string }>;
    source: "storyboard-import" | "manual-edit";
    editedEpisodeNumber?: number;
  }) => {
    const sourceBatch = database.getWritingArtifact(values.sourceBatchId);
    if (!sourceBatch || sourceBatch.projectId !== values.project.id || sourceBatch.kind !== "episode_batch" || sourceBatch.status !== "approved") {
      throw new Error("当前拆镜没有绑定本项目已批准的正式剧本批次");
    }
    const episodes = [...values.episodeNumbers].sort((left, right) => left - right);
    const documents = [...values.documents].sort((left, right) => left.episodeNumber - right.episodeNumber);
    if (documents.length !== episodes.length || documents.some((item, index) => item.episodeNumber !== episodes[index])) {
      throw new Error("拆镜正文必须完整覆盖当前正式剧本批次");
    }
    const scriptFiles = (sourceBatch.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [];
    const settings = database.getStoryboardAutomationSettings(values.project.id);
    const secondsPerShot = values.breakdownMode === "30s" ? 30 : 15;
    const parsedByEpisode = new Map<number, ReturnType<typeof parseStoryboardDocument>>();
    for (const document of documents) {
      const parsed = parseStoryboardDocument(document.text);
      if (!parsed.length) throw new Error(`EP${String(document.episodeNumber).padStart(3, "0")} 未识别到任何 shot`);
      if (values.source === "manual-edit") {
        if (detectStoryboardBreakdownMode(document.text) !== values.breakdownMode) {
          throw new Error(`EP${String(document.episodeNumber).padStart(3, "0")} 的15秒/30秒格式与当前批次不一致`);
        }
        if (values.breakdownMode === "15s" && parsed.length !== 6) {
          throw new Error(`EP${String(document.episodeNumber).padStart(3, "0")} 的15秒拆镜必须保留6条 shot`);
        }
        if (parsed.some((shot, index) => shot.shotNumber !== index + 1)) {
          throw new Error(`EP${String(document.episodeNumber).padStart(3, "0")} 的 shot 编号必须从01连续排列`);
        }
      }
      const scriptFile = scriptFiles.find((item) =>
        item.path && Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0) === document.episodeNumber,
      );
      if (!scriptFile?.path || !scriptFile.sha256 || !existsSync(scriptFile.path) || sha256(readFileSync(scriptFile.path)) !== scriptFile.sha256) {
        throw new Error(`EP${String(document.episodeNumber).padStart(3, "0")} 已批准剧本文件缺失或摘要变化`);
      }
      if (values.source === "manual-edit" && values.breakdownMode === "30s" && document.episodeNumber === values.editedEpisodeNumber) {
        validateShotBreakdownDialogueFidelity(readFileSync(scriptFile.path, "utf8"), document.text, document.episodeNumber);
      }
      parsedByEpisode.set(document.episodeNumber, parsed);
    }

    const fingerprint = sha256(JSON.stringify({
      sourceBatchChecksum: sourceBatch.checksum,
      breakdownMode: values.breakdownMode,
      documents: documents.map((item) => [item.episodeNumber, sha256(item.text.trimEnd())]),
    }));
    let artifact = database.listWritingArtifacts(values.project.id, "shot_breakdown", values.scopeKey)
      .find((candidate) => !["legacy", "stale"].includes(candidate.status) && candidate.metadata.visibleBreakdownFingerprint === fingerprint);
    if (!artifact) {
      const artifactFolder = join(writingRoot(values.project.rootPath), "artifacts", "shot_breakdown", values.scopeKey);
      mkdirSync(artifactFolder, { recursive: true });
      const textFiles = documents.map((document) => {
        const path = join(artifactFolder, `${fingerprint}-EP${String(document.episodeNumber).padStart(3, "0")}.txt`);
        if (!existsSync(path)) writeFileSync(path, `${document.text.trimEnd()}\n`, { flag: "wx" });
        return { path, sha256: sha256(readFileSync(path)) };
      });
      const markdown = `# ${values.scopeKey} ${values.breakdownMode === "30s" ? "Seedance 2.5 30秒" : "15秒"}拆镜提示词\n\n${documents.map((document) =>
        `## EP${String(document.episodeNumber).padStart(3, "0")}\n\n${document.text.trim()}`,
      ).join("\n\n")}\n`;
      const markdownPath = join(artifactFolder, `${fingerprint}.md`);
      if (!existsSync(markdownPath)) writeFileSync(markdownPath, markdown, { flag: "wx" });
      const contractArtifactId = randomUUID();
      const envelope = {
        schemaVersion: "1.0",
        artifactId: contractArtifactId,
        artifactType: "shot-breakdown",
        version: Math.max(0, ...database.listWritingArtifacts(values.project.id, "shot_breakdown", values.scopeKey).map((item) => item.version)) + 1,
        projectId: values.project.id,
        generatedAt: new Date().toISOString(),
        sourceManifestSha256: sha256(JSON.stringify([sourceBatch.id, sourceBatch.checksum, fingerprint])),
        markdownSha256: sha256(readFileSync(markdownPath)),
        status: "awaiting_human",
        data: {
          batchStart: episodes[0],
          batchEnd: episodes.at(-1),
          breakdownMode: values.breakdownMode,
          secondsPerShot,
          episodes: documents.map((document) => ({
            episode: document.episodeNumber,
            targetSeconds: database.getEpisodeWritingState(values.project.id, document.episodeNumber)?.targetDurationSec ?? parsedByEpisode.get(document.episodeNumber)!.length * secondsPerShot,
            shotCount: parsedByEpisode.get(document.episodeNumber)!.length,
            cleanTextPath: textFiles.find((item) => Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0) === document.episodeNumber)!.path,
          })),
        },
      };
      const bytes = Buffer.from(JSON.stringify(envelope, null, 2));
      const checksum = sha256(bytes);
      const artifactPath = join(artifactFolder, `${checksum}.json`);
      if (!existsSync(artifactPath)) writeFileSync(artifactPath, bytes, { flag: "wx" });
      artifact = database.createWritingArtifact({
        projectId: values.project.id,
        kind: "shot_breakdown",
        scopeKey: values.scopeKey,
        path: artifactPath,
        checksum,
        contractRevision: "direct-script-shot-breakdown-v1",
        metadata: {
          episodeNumbers: episodes,
          breakdownMode: values.breakdownMode,
          secondsPerShot,
          shotCounts: Object.fromEntries(documents.map((document) => [String(document.episodeNumber), parsedByEpisode.get(document.episodeNumber)!.length])),
          textFiles,
          markdownPath,
          markdownChecksum: sha256(readFileSync(markdownPath)),
          contractArtifactId,
          visibleBreakdownFingerprint: fingerprint,
          source: values.source,
          ...(values.editedEpisodeNumber ? { manuallyEditedEpisodeNumber: values.editedEpisodeNumber } : {}),
          scopeIdsByEpisode: Object.fromEntries(documents.map((document) => [String(document.episodeNumber), document.scopeId])),
          skillName: values.breakdownMode === "30s" ? "seedance25-30s-shot-breakdown" : "xuebao-shot-breakdown",
          shotCountPolicy: settings.shotCountPolicy,
        },
        inputArtifactIds: [sourceBatch.id],
      });
    }

    const artifactTextFiles = (artifact.metadata.textFiles as Array<{ path: string; sha256: string }> | undefined) ?? [];
    for (const document of documents) {
      const scope = database.getStoryboardScope(document.scopeId);
      const scriptFile = scriptFiles.find((item) =>
        item.path && Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0) === document.episodeNumber,
      )!;
      const breakdownFile = artifactTextFiles.find((item) =>
        Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0) === document.episodeNumber,
      );
      if (!scope || scope.projectId !== values.project.id || scope.episodeNumber !== document.episodeNumber || !breakdownFile) {
        throw new Error(`EP${String(document.episodeNumber).padStart(3, "0")} 的故事板范围无法关联`);
      }
      database.updateStoryboardScope(scope.id, {
        status: "ready",
        sourceScriptPath: scriptFile.path!,
        sourceScriptSha256: scriptFile.sha256!,
        breakdownPath: breakdownFile.path,
        breakdownSha256: breakdownFile.sha256,
        breakdownMode: values.breakdownMode,
        shotCount: parsedByEpisode.get(document.episodeNumber)!.length,
        preview: {
          ...scope.preview,
          visibleShotBreakdownArtifactId: artifact.id,
          source: values.source,
          ...(values.editedEpisodeNumber ? { manuallyEditedEpisodeNumber: values.editedEpisodeNumber } : {}),
        },
      });
      const shots = database.importStoryboardDocument(
        values.project.id,
        document.episodeNumber,
        parsedByEpisode.get(document.episodeNumber)!,
        {
          status: "verified",
          sourceArtifactId: sourceBatch.id,
          sourceArtifactVersion: sourceBatch.version,
          sourceArtifactChecksum: sourceBatch.checksum,
          sourceScriptPath: scriptFile.path!,
          sourceScriptSha256: scriptFile.sha256!,
          breakdownArtifactId: artifact.id,
          breakdownArtifactVersion: artifact.version,
          // A formal/current scope is governed by the five-episode artifact.
          // An explicit branch remains governed by its exact per-episode
          // snapshot so it can stay isolated from the current batch.
          breakdownArtifactChecksum: scope.kind === "formal"
            ? artifact.checksum
            : breakdownFile.sha256,
        },
        scope.id,
      );
      writeAssetGenerationQueue(
        values.project,
        document.episodeNumber,
        database.listStoryboardAssetSlots(values.project.id, document.episodeNumber, scope.id),
        shots,
      );
    }
    events.publish("writing.shot-breakdown.visible", {
      projectId: values.project.id,
      artifactId: artifact.id,
      scopeKey: values.scopeKey,
      source: values.source,
    });
    return artifact;
  };

  app.post("/api/storyboards/import", async (request, reply) => {
    const query = z.object({
      projectId: z.string().uuid(),
      episodeNumber: z.coerce.number().int().positive(),
      importMode: z.enum(["replace-current", "new-branch"]).default("replace-current"),
    }).parse(request.query);
    const project = database.getProject(query.projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const part = await request.file();
    if (!part) return reply.code(400).send({ error: "请选择分镜提示词文件" });
    const chunks: Buffer[] = [];
    for await (const chunk of part.file) chunks.push(Buffer.from(chunk));
    return importStoryboardUpload(
      project,
      query.episodeNumber,
      part.filename,
      Buffer.concat(chunks),
      query.importMode,
    );
  });

  app.post("/api/storyboards/import-batch", async (request, reply) => {
    const { projectId, importMode } = z.object({
      projectId: z.string().uuid(),
      importMode: z.enum(["replace-current", "new-branch"]).default("replace-current"),
    }).parse(request.query);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    let episodeNumbers: number[] | null = null;
    const uploads: Array<{ filename: string; bytes: Buffer }> = [];
    for await (const part of request.parts()) {
      if (part.type === "field" && part.fieldname === "episodeNumbers") {
        episodeNumbers = z.array(z.coerce.number().int().positive()).max(100).parse(
          JSON.parse(String(part.value)),
        );
        continue;
      }
      if (part.type !== "file") continue;
      const chunks: Buffer[] = [];
      for await (const chunk of part.file) chunks.push(Buffer.from(chunk));
      uploads.push({ filename: part.filename, bytes: Buffer.concat(chunks) });
    }
    if (!uploads.length) return reply.code(400).send({ error: "请选择至少一个分镜提示词文件" });
    if (!episodeNumbers || episodeNumbers.length !== uploads.length) {
      return reply.code(400).send({ error: "文件数量与集数映射不一致，请重新选择" });
    }
    const duplicateEpisodes = new Set(
      episodeNumbers.filter((episode, index) => episodeNumbers!.indexOf(episode) !== index),
    );
    const results = uploads.map((upload, index) => {
      const episodeNumber = episodeNumbers![index];
      try {
        if (duplicateEpisodes.has(episodeNumber)) {
          throw new Error(`EP${episodeNumber} 在本次上传中重复，每集只能导入一份`);
        }
        const result = importStoryboardUpload(
          project,
          episodeNumber,
          upload.filename,
          upload.bytes,
          importMode,
        );
        return {
          index,
          filename: upload.filename,
          episodeNumber,
          ok: true as const,
          scopeId: result.scopeId,
          replacedCurrent: result.replacedCurrent,
          displayVersion: result.displayVersion,
          shotCount: result.shotCount,
          assetCount: result.assetCount,
          pendingAssetCount: result.pendingAssetCount,
        };
      } catch (error) {
        return {
          index,
          filename: upload.filename,
          episodeNumber,
          ok: false as const,
          error: error instanceof Error ? error.message : "导入失败",
        };
      }
    });
    const importedCount = results.filter((result) => result.ok).length;
    let visibleBreakdownArtifactId: string | null = null;
    if (importedCount === results.length) {
      const sortedEpisodes = [...episodeNumbers].sort((left, right) => left - right);
      const sourceBatch = database.listWritingArtifacts(project.id, "episode_batch")
        .find((artifact) => artifact.status === "approved" &&
          JSON.stringify(((artifact.metadata.episodeNumbers as number[] | undefined) ?? []).map(Number).sort((left, right) => left - right)) === JSON.stringify(sortedEpisodes));
      const successful = results.filter((result): result is Extract<typeof results[number], { ok: true }> => result.ok);
      const scopes = successful.map((result) => database.getStoryboardScope(result.scopeId)!);
      const modes = [...new Set(scopes.map((scope) => scope.breakdownMode).filter(Boolean))];
      if (sourceBatch && modes.length === 1 && modes[0]) {
        const artifact = persistVisibleShotBreakdown({
          project,
          sourceBatchId: sourceBatch.id,
          scopeKey: sourceBatch.scopeKey,
          episodeNumbers: sortedEpisodes,
          breakdownMode: modes[0],
          documents: scopes.map((scope) => ({
            episodeNumber: scope.episodeNumber,
            text: readFileSync(scope.breakdownPath!, "utf8"),
            scopeId: scope.id,
          })),
          source: "storyboard-import",
        });
        visibleBreakdownArtifactId = artifact.id;
      }
    }
    return {
      total: results.length,
      importedCount,
      failedCount: results.length - importedCount,
      visibleBreakdownArtifactId,
      results,
    };
  });

  app.post("/api/writing/projects/:projectId/shot-breakdowns/sync-imported", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.params);
    const body = z.object({
      scopeKey: z.string().trim().min(1),
      breakdownMode: z.enum(["15s", "30s"]).optional(),
    }).parse(request.body);
    const project = database.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const sourceBatch = database.listWritingArtifacts(projectId, "episode_batch", body.scopeKey)
      .find((artifact) => artifact.status === "approved");
    if (!sourceBatch) return reply.code(404).send({ error: "没有找到当前已批准的正式剧本批次" });
    const episodeNumbers = ((sourceBatch.metadata.episodeNumbers as number[] | undefined) ?? [])
      .map(Number).filter(Number.isInteger).sort((left, right) => left - right);
    const scopes = episodeNumbers.map((episodeNumber) => database.listStoryboardScopes(projectId, episodeNumber)
      .find((scope) => scope.status === "ready" && scope.breakdownPath &&
        (!body.breakdownMode || scope.breakdownMode === body.breakdownMode)));
    if (scopes.some((scope) => !scope)) {
      return reply.code(409).send({ error: "当前五集并非每集都有可用的已导入拆镜，无法组成批次" });
    }
    const modes = [...new Set(scopes.map((scope) => scope!.breakdownMode))];
    if (modes.length !== 1 || !modes[0]) return reply.code(409).send({ error: "五集拆镜模式不一致" });
    const artifact = persistVisibleShotBreakdown({
      project,
      sourceBatchId: sourceBatch.id,
      scopeKey: sourceBatch.scopeKey,
      episodeNumbers,
      breakdownMode: modes[0],
      documents: scopes.map((scope) => ({
        episodeNumber: scope!.episodeNumber,
        text: readFileSync(scope!.breakdownPath!, "utf8"),
        scopeId: scope!.id,
      })),
      source: "storyboard-import",
    });
    return reply.code(201).send({ artifact });
  });

  app.put("/api/writing/projects/:projectId/shot-breakdowns/:artifactId/episodes/:episodeNumber", async (request, reply) => {
    const params = z.object({
      projectId: z.string().uuid(),
      artifactId: z.string().uuid(),
      episodeNumber: z.coerce.number().int().min(1).max(999),
    }).parse(request.params);
    const body = z.object({ text: z.string().trim().min(1).max(250000) }).parse(request.body);
    const project = database.getProject(params.projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const source = database.getWritingArtifact(params.artifactId);
    if (!source || source.projectId !== params.projectId || source.kind !== "shot_breakdown" || ["legacy", "stale"].includes(source.status)) {
      return reply.code(404).send({ error: "当前拆镜版本不存在或已经失效" });
    }
    const episodeNumbers = ((source.metadata.episodeNumbers as number[] | undefined) ?? [])
      .map(Number).filter(Number.isInteger).sort((left, right) => left - right);
    if (!episodeNumbers.includes(params.episodeNumber)) return reply.code(409).send({ error: "所选集数不属于当前拆镜批次" });
    const sourceBatch = database.listWritingArtifacts(params.projectId, "episode_batch", source.scopeKey)
      .find((artifact) => artifact.status === "approved" &&
        JSON.stringify(((artifact.metadata.episodeNumbers as number[] | undefined) ?? []).map(Number).sort((left, right) => left - right)) === JSON.stringify(episodeNumbers));
    if (!sourceBatch) return reply.code(409).send({ error: "当前拆镜对应的正式剧本批次已变化，不能覆盖保存" });
    const sourceTextFiles = (source.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [];
    const declaredScopeIds = source.metadata.scopeIdsByEpisode && typeof source.metadata.scopeIdsByEpisode === "object"
      ? source.metadata.scopeIdsByEpisode as Record<string, unknown>
      : {};
    const documents = episodeNumbers.map((episodeNumber) => {
      const sourceTextPath = sourceTextFiles.find((item) =>
        item.path && Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0) === episodeNumber,
      )?.path;
      if (!sourceTextPath || !existsSync(sourceTextPath)) throw new Error(`EP${String(episodeNumber).padStart(3, "0")} 的拆镜正文缺失`);
      const linkedShot = database.listStoryboardShots(params.projectId, episodeNumber, null, true)
        .find((shot) => shot.breakdownArtifactId === source.id);
      const scopeId = typeof declaredScopeIds[String(episodeNumber)] === "string"
        ? String(declaredScopeIds[String(episodeNumber)])
        : linkedShot?.scopeId;
      if (!scopeId) throw new Error(`EP${String(episodeNumber).padStart(3, "0")} 没有可更新的故事板范围`);
      return {
        episodeNumber,
        text: episodeNumber === params.episodeNumber ? body.text : readFileSync(sourceTextPath, "utf8"),
        scopeId,
      };
    });
    const artifact = persistVisibleShotBreakdown({
      project,
      sourceBatchId: sourceBatch.id,
      scopeKey: source.scopeKey,
      episodeNumbers,
      breakdownMode: source.metadata.breakdownMode === "15s" ? "15s" : "30s",
      documents,
      source: "manual-edit",
      editedEpisodeNumber: params.episodeNumber,
    });
    return { artifact, shots: database.listStoryboardShots(params.projectId, params.episodeNumber, documents.find((item) => item.episodeNumber === params.episodeNumber)!.scopeId) };
  });

  const validateRemakeFiles = (
    projectId: string,
    episodeNumber: number,
    scriptPath: string,
    breakdownPath: string,
  ) => {
    for (const [label, path] of [["剧本", scriptPath], ["分镜", breakdownPath]] as const) {
      const match = /(?:EP\s*0*(\d+)|第\s*0*(\d+)\s*集)/i.exec(basename(path));
      const namedEpisode = Number(match?.[1] ?? match?.[2] ?? 0);
      if (namedEpisode && namedEpisode !== episodeNumber) {
        throw new Error(`${label}文件名集数 EP${namedEpisode} 与所选 EP${episodeNumber} 冲突`);
      }
    }
    const scripts = collectScripts(scriptPath).filter((item) => item.kind === "reference_script");
    if (scripts.length !== 1) throw new Error("返工剧本文件必须且只能包含一集");
    const script = scripts[0]!;
    if (script.episodeNumber && script.episodeNumber !== episodeNumber) {
      throw new Error(`所选 EP${episodeNumber} 与剧本识别集数 EP${script.episodeNumber} 不一致`);
    }
    const breakdownText = readFileSync(breakdownPath, "utf8");
    const parsed = parseStoryboardDocument(breakdownText);
    if (!parsed.length) throw new Error("返工分镜没有识别到 Shot");
    const mode = detectStoryboardBreakdownMode(breakdownText);
    if (mode === "15s" && parsed.length !== 6) {
      throw new Error(`15秒返工分镜固定为6个 Shot，当前识别到${parsed.length}个`);
    }
    const validated = validateShotBreakdownDocument(
      breakdownText,
      episodeNumber,
      parsed.length,
      mode === "30s" ? 30 : 15,
      "adaptive",
    );
    if (mode === "30s") {
      validateShotBreakdownDialogueFidelity(script.text, breakdownText, episodeNumber);
    }
    const formalShots = database.listStoryboardShots(projectId, episodeNumber);
    const formalSlots = database.listStoryboardAssetSlots(projectId, episodeNumber);
    const allFormalSlots = database.listStoryboardAssetSlots(projectId);
    const allFormalShots = database.listStoryboardShots(projectId);
    const entities = validated.flatMap((shot) => [
      ...shot.characters.map((name) => ({ kind: "character" as const, name })),
      ...shot.animals.map((name) => ({ kind: "animal" as const, name })),
      ...shot.scenes.map((name) => ({ kind: "scene" as const, name })),
      ...shot.props.map((name) => ({ kind: "prop" as const, name })),
    ]).filter((item, index, all) => all.findIndex(
      (candidate) => candidate.kind === item.kind && candidate.name === item.name,
    ) === index);
    const standardNames = new Set([
      ...allFormalSlots.map((slot) => slot.entityName),
      ...database.listCharacterIdentities(projectId).map((identity) => identity.canonicalName),
      ...database.listProjectAssetDefinitions(projectId).map((asset) => asset.canonicalName),
    ]);
    const unknownEntities = entities.filter((entity) =>
      !script.text.includes(entity.name) && !standardNames.has(entity.name),
    );
    if (unknownEntities.length) {
      throw new Error(`分镜包含新版剧本和项目标准实体以外的名称：${unknownEntities.map((item) => `${item.kind}:${item.name}`).join("、")}`);
    }
    const slotCanBeReused = (slot: (typeof formalSlots)[number]) => Boolean(
      slot.imagePath && existsSync(slot.imagePath) && slot.state !== "ignored" &&
      (!slot.imageChecksum || sha256(readFileSync(slot.imagePath)) === slot.imageChecksum),
    );
    const formalSlotIdsByShot = new Map(allFormalShots.map((shot) => [
      shot.id,
      new Set(database.storyboardSlotsForShot(shot.id).map((slot) => slot.id)),
    ]));
    const compatibleSlot = (entity: (typeof entities)[number], slot: (typeof formalSlots)[number]) => {
      if (slot.kind !== entity.kind || slot.entityName !== entity.name || !slotCanBeReused(slot)) return false;
      if (entity.kind === "character" && slot.characterLookId) {
        const lookIds = new Set(allFormalSlots.filter((candidate) =>
          candidate.kind === "character" && candidate.entityName === entity.name &&
          candidate.characterLookId && slotCanBeReused(candidate),
        ).map((candidate) => candidate.characterLookId));
        if (lookIds.size > 1) return false;
      }
      if (entity.kind === "scene") {
        const currentTerms = sceneStructureTerms(validated.filter((shot) => shot.scenes.includes(entity.name)).map((shot) => shot.sourceText).join("\n"));
        const priorTerms = new Set(sceneStructureTerms(allFormalShots.filter((shot) =>
          formalSlotIdsByShot.get(shot.id)?.has(slot.id),
        ).map((shot) => shot.sourceText).join("\n")));
        if (!currentTerms.every((term) => priorTerms.has(term))) return false;
      }
      return true;
    };
    const directReuse = entities.filter((entity) => formalSlots.some((slot) => compatibleSlot(entity, slot)));
    const inherited = entities.filter((entity) =>
      !directReuse.some((item) => item.kind === entity.kind && item.name === entity.name) &&
      allFormalSlots.some((slot) => compatibleSlot(entity, slot)),
    );
    const missing = entities.filter((entity) =>
      !directReuse.some((item) => item.kind === entity.kind && item.name === entity.name) &&
      !inherited.some((item) => item.kind === entity.kind && item.name === entity.name),
    );
    const changedShots = validated.filter((shot) =>
      formalShots.find((item) => item.shotNumber === shot.shotNumber)?.sourceText !== shot.sourceText,
    ).map((shot) => shot.shotNumber);
    return {
      script,
      breakdownText,
      parsed: validated,
      mode,
      preview: {
        episodeNumber,
        breakdownMode: mode,
        shotCount: validated.length,
        entities,
        assetAudit: {
          directReuse,
          inherited,
          missing,
          directReuseCount: directReuse.length,
          inheritedCount: inherited.length,
          missingCount: missing.length,
        },
        shotDelta: {
          added: validated.filter((shot) => !formalShots.some((item) => item.shotNumber === shot.shotNumber)).map((shot) => shot.shotNumber),
          removed: formalShots.filter((shot) => !validated.some((item) => item.shotNumber === shot.shotNumber)).map((shot) => shot.shotNumber),
          changed: changedShots,
        },
      },
    };
  };

  app.post("/api/projects/:id/storyboard-remakes/preview", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = z.object({ episodeNumber: z.coerce.number().int().positive() }).parse(request.query);
    const project = database.getProject(id);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    mkdirSync(TEMP_DIR, { recursive: true });
    const uploadTempRoot = join(TEMP_DIR, randomUUID());
    mkdirSync(uploadTempRoot, { recursive: true });
    let scriptTemp: string | null = null;
    let breakdownTemp: string | null = null;
    for await (const part of request.parts()) {
      if (part.type !== "file") continue;
      const extension = part.fieldname === "script"
        ? /\.(?:txt|md|markdown|docx)$/i
        : /\.(?:txt|md|markdown)$/i;
      if (!extension.test(part.filename)) {
        return reply.code(400).send({ error: `${part.fieldname === "script" ? "剧本" : "分镜"}文件格式不支持` });
      }
      const destination = join(uploadTempRoot, part.fieldname, basename(part.filename));
      mkdirSync(dirname(destination), { recursive: true });
      await pipeline(part.file, createWriteStream(destination));
      if (part.fieldname === "script") scriptTemp = destination;
      if (part.fieldname === "breakdown") breakdownTemp = destination;
    }
    if (!scriptTemp || !breakdownTemp) {
      rmSync(uploadTempRoot, { recursive: true, force: true });
      return reply.code(400).send({ error: "必须同时上传新版剧本和新版分镜提示词" });
    }
    try {
      const result = validateRemakeFiles(id, query.episodeNumber, scriptTemp, breakdownTemp);
      const scope = database.createRemakeStoryboardScope({
        projectId: id,
        episodeNumber: query.episodeNumber,
        sourceScriptPath: scriptTemp,
        sourceScriptSha256: sha256(readFileSync(scriptTemp)),
        breakdownPath: breakdownTemp,
        breakdownSha256: sha256(readFileSync(breakdownTemp)),
        breakdownMode: result.mode,
        shotCount: result.parsed.length,
        preview: result.preview,
      });
      const episode = `EP${String(query.episodeNumber).padStart(3, "0")}`;
      const sourceRoot = join(project.rootPath, episode, "remakes", scope.code, "sources");
      mkdirSync(sourceRoot, { recursive: true });
      const scriptPath = join(sourceRoot, `script${extname(scriptTemp).toLowerCase()}`);
      const breakdownPath = join(sourceRoot, `breakdown${extname(breakdownTemp).toLowerCase()}`);
      copyFileSync(scriptTemp, scriptPath);
      copyFileSync(breakdownTemp, breakdownPath);
      const updatedScope = database.updateStoryboardScope(scope.id, { sourceScriptPath: scriptPath, breakdownPath })!;
      events.publish("storyboard.remake.previewed", { projectId: id, episodeNumber: query.episodeNumber, scopeId: scope.id });
      return { scope: updatedScope, preview: result.preview };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "返工文件预检失败" });
    } finally {
      rmSync(uploadTempRoot, { recursive: true, force: true });
    }
  });

  app.get("/api/projects/:id/storyboard-remakes", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = z.object({ episodeNumber: z.coerce.number().int().positive().optional() }).parse(request.query ?? {});
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const scopes = database.listStoryboardScopes(id, query.episodeNumber).filter((scope) => scope.kind === "remake");
    return scopes.map((scope) => ({
      ...scope,
      shots: database.listStoryboardShots(id, scope.episodeNumber, scope.id),
      slots: database.listStoryboardAssetSlots(id, scope.episodeNumber, scope.id),
      tasks: database.listTasks("WHERE t.project_id = ? AND t.scope_id = ?", [id, scope.id]),
    }));
  });

  app.post("/api/storyboard-remakes/:scopeId/confirm", async (request, reply) => {
    const { scopeId } = z.object({ scopeId: z.string().uuid() }).parse(request.params);
    const scope = database.getStoryboardScope(scopeId);
    if (!scope || scope.kind !== "remake") return reply.code(404).send({ error: "返工版本不存在" });
    if (!["draft", "validation_failed"].includes(scope.status)) {
      return reply.code(409).send({ error: scope.status === "archived" ? "返工版本已归档" : "返工版本已经接入，无需重复确认" });
    }
    if (!scope.sourceScriptPath || !scope.breakdownPath || !scope.sourceScriptSha256 || !scope.breakdownSha256) {
      return reply.code(409).send({ error: "返工快照不完整" });
    }
    if (sha256(readFileSync(scope.sourceScriptPath)) !== scope.sourceScriptSha256 ||
        sha256(readFileSync(scope.breakdownPath)) !== scope.breakdownSha256) {
      return reply.code(409).send({ error: "返工文件在预检后发生变化，必须重新上传" });
    }
    try {
      const result = validateRemakeFiles(scope.projectId, scope.episodeNumber, scope.sourceScriptPath, scope.breakdownPath);
      const shots = database.importStoryboardDocument(
        scope.projectId,
        scope.episodeNumber,
        result.parsed,
        {
          status: "verified",
          sourceArtifactChecksum: scope.sourceScriptSha256,
          sourceScriptPath: scope.sourceScriptPath,
          sourceScriptSha256: scope.sourceScriptSha256,
          breakdownArtifactChecksum: scope.breakdownSha256,
        },
        scope.id,
      );
      const updated = database.updateStoryboardScope(scope.id, { status: "ready", validationError: null })!;
      const project = database.getProject(scope.projectId)!;
      const slots = database.listStoryboardAssetSlots(scope.projectId, scope.episodeNumber, scope.id);
      writeAssetGenerationQueue(project, scope.episodeNumber, slots, shots);
      events.publish("storyboard.remake.confirmed", { projectId: scope.projectId, episodeNumber: scope.episodeNumber, scopeId: scope.id });
      if (database.getStoryboardAutomationSettings(scope.projectId).enabled) {
        storyboardAutomationCoordinator?.advanceEpisode(scope.projectId, scope.episodeNumber, false, scope.id);
      }
      return { scope: updated, shots, slots };
    } catch (error) {
      database.updateStoryboardScope(scope.id, { status: "validation_failed", validationError: error instanceof Error ? error.message : "确认接入失败" });
      return reply.code(400).send({ error: error instanceof Error ? error.message : "确认接入失败" });
    }
  });

  app.post("/api/storyboard-remakes/:scopeId/archive", async (request, reply) => {
    const { scopeId } = z.object({ scopeId: z.string().uuid() }).parse(request.params);
    const scope = database.getStoryboardScope(scopeId);
    if (!scope || scope.kind !== "remake") return reply.code(404).send({ error: "返工版本不存在" });
    return database.updateStoryboardScope(scope.id, { status: "archived" });
  });

  app.get("/api/projects/:id/wardrobe-plan", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    if (!database.getProject(id)) {
      return reply.code(404).send({ error: "项目不存在" });
    }
    return {
      plan: database.listWardrobePlans(id)[0] ?? null,
      identities: database.listCharacterIdentities(id),
      looks: database.listCharacterLooks(id),
      assignments: database.listShotCharacterLookAssignments(id),
      preview: database.previewWardrobePlan(id),
    };
  });

  app.post("/api/projects/:id/wardrobe-plan/rebuild", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    if (!database.getProject(id)) {
      return reply.code(404).send({ error: "项目不存在" });
    }
    const result = database.rebuildWardrobePlan(id);
    events.publish("wardrobe.plan.rebuilt", {
      projectId: id,
      plannerVersion: result.plan?.plannerVersion ?? null,
      lookCount: result.looks.length,
      assignmentCount: result.assignments.length,
    });
    return result;
  });

  app.patch(
    "/api/storyboard-shots/:id/wardrobe/:characterId",
    async (request, reply) => {
      const params = z
        .object({ id: z.string().uuid(), characterId: z.string().uuid() })
        .parse(request.params);
      const body = z
        .object({ characterLookId: z.string().uuid(), locked: z.boolean().default(true) })
        .parse(request.body);
      try {
        const assignment = database.setShotCharacterLookAssignment(
          params.id,
          params.characterId,
          body.characterLookId,
          body.locked,
        );
        events.publish("wardrobe.assignment.updated", {
          shotId: params.id,
          characterId: params.characterId,
          characterLookId: body.characterLookId,
          locked: body.locked,
        });
        return assignment;
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : "造型覆盖失败",
        });
      }
    },
  );

  app.post("/api/storyboard-assets/:id/image", async (request, reply) => {
    const { id } = request.params as { id: string };
    const slot = database.getStoryboardAssetSlot(id);
    if (!slot) return reply.code(404).send({ error: "资产框不存在" });
    const project = database.getProject(slot.projectId)!;
    const state = z
      .enum(["uploaded", "generated"])
      .default("uploaded")
      .parse((request.query as { state?: string }).state);
    const part = await request.file();
    if (!part) return reply.code(400).send({ error: "请选择资产图片" });
    if (!/^image\//i.test(part.mimetype)) {
      return reply.code(400).send({ error: "资产参考文件必须是图片" });
    }
    mkdirSync(TEMP_DIR, { recursive: true });
    const temp = join(TEMP_DIR, `${randomUUID()}-${basename(part.filename)}`);
    await pipeline(part.file, createWriteStream(temp));
    try {
      const destination = importStoryboardAsset(
        project,
        slot.episodeNumber,
        slot.kind,
        slot.lookCode
          ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "完整造型"}`
          : slot.entityName,
        temp,
        slot,
      );
      const updated = database.updateStoryboardAssetSlot(id, {
        state,
        imagePath: destination,
        generationProvider: null,
        generationProgress: 0,
        generationError: null,
        inheritedFromSlotId: null,
      });
      const propagated = database.propagateStoryboardAssetToLaterEpisodes(id);
      events.publish("storyboard.asset.updated", {
        slotId: id,
        state,
        propagatedCount: propagated.length,
      });
      return {
        path: destination,
        slot: updated,
        propagatedCount: propagated.length,
      };
    } finally {
      unlinkSync(temp);
    }
  });

  app.patch("/api/storyboard-assets/:id/wardrobe-variant", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { variantId } = z.object({ variantId: z.string().uuid() }).parse(request.body);
    try {
      const slot = database.selectStoryboardCharacterWardrobeVariant(id, variantId);
      events.publish("storyboard.asset.wardrobe-selected", {
        slotId: id,
        projectId: slot.projectId,
        episodeNumber: slot.episodeNumber,
        variantId,
      });
      return slot;
    } catch (error) {
      return reply.code(409).send({
        error: error instanceof Error ? error.message : "服装卡替换失败",
      });
    }
  });

  app.get("/api/storyboard-assets/:id/file", async (request, reply) => {
    const { id } = request.params as { id: string };
    const slot = database.getStoryboardAssetSlot(id);
    if (!slot?.imagePath || !existsSync(slot.imagePath)) {
      return reply.code(404).send({ error: "资产图片不存在" });
    }
    const extension = slot.imagePath.toLocaleLowerCase().split(".").at(-1);
    const mime =
      extension === "png"
        ? "image/png"
        : extension === "webp"
          ? "image/webp"
          : extension === "gif"
            ? "image/gif"
            : "image/jpeg";
    return reply
      .header(
        "Cache-Control",
        "no-store, no-cache, must-revalidate, max-age=0",
      )
      .header("Pragma", "no-cache")
      .type(mime)
      .send(createReadStream(slot.imagePath));
  });

  app.post("/api/storyboard-assets/:id/reveal", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const slot = database.getStoryboardAssetSlot(params.id);
    if (!slot?.imagePath || !existsSync(slot.imagePath)) {
      return reply.code(404).send({ error: "资产图片不存在" });
    }
    await execFileAsync("/usr/bin/open", ["-R", slot.imagePath]);
    return { ok: true };
  });

  app.get("/api/storyboard-shots/:id/file", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = z.object({
      frame: z.coerce.number().int().nonnegative().optional(),
      kind: z.enum(["eight_panel", "character_staging", "white_model", "line_art"]).optional(),
    }).parse(request.query);
    const shot = database.getStoryboardShot(params.id);
    const delivery = query.kind
      ? shot?.referenceDeliveries.find((item) => item.kind === query.kind)
      : null;
    const usesActiveDelivery = Boolean(query.kind && shot?.referenceKind === query.kind);
    const frames = query.kind
      ? delivery?.stagingFrames ?? (usesActiveDelivery ? shot?.stagingFrames ?? [] : [])
      : shot?.stagingFrames ?? [];
    const outputPath = query.frame == null
      ? query.kind
        ? delivery?.outputPath ?? (usesActiveDelivery ? shot?.outputPath : null)
        : shot?.outputPath
      : frames.find((frame) => frame.sceneIndex === query.frame)?.outputPath;
    if (!outputPath || !existsSync(outputPath)) {
      return reply.code(404).send({ error: "故事板交付文件不存在" });
    }
    return reply.type("image/png").send(createReadStream(outputPath));
  });

  app.post("/api/storyboard-shots/:id/reveal", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = z.object({
      frame: z.coerce.number().int().nonnegative().optional(),
      kind: z.enum(["eight_panel", "character_staging", "white_model", "line_art"]).optional(),
    }).parse(request.query);
    const shot = database.getStoryboardShot(params.id);
    const delivery = query.kind
      ? shot?.referenceDeliveries.find((item) => item.kind === query.kind)
      : null;
    const usesActiveDelivery = Boolean(query.kind && shot?.referenceKind === query.kind);
    const frames = query.kind
      ? delivery?.stagingFrames ?? (usesActiveDelivery ? shot?.stagingFrames ?? [] : [])
      : shot?.stagingFrames ?? [];
    const outputPath = query.frame == null
      ? query.kind
        ? delivery?.outputPath ?? (usesActiveDelivery ? shot?.outputPath : null)
        : shot?.outputPath
      : frames.find((frame) => frame.sceneIndex === query.frame)?.outputPath;
    if (!outputPath || !existsSync(outputPath)) {
      return reply.code(404).send({ error: "故事板交付文件不存在" });
    }
    await execFileAsync("/usr/bin/open", ["-R", outputPath]);
    return { ok: true };
  });

  app.patch("/api/storyboard-shots/:id/generation", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        status: z.enum(["generating", "validating", "generated", "failed"]),
        outputPath: z.string().min(1).optional(),
        error: z.string().max(1000).optional(),
      })
      .parse(request.body);
    const shot = database.getStoryboardShot(params.id);
    if (!shot) return reply.code(404).send({ error: "shot 不存在" });
    if (!["queued", "generating", "validating"].includes(shot.status)) {
      return reply.code(409).send({ error: "该八宫格任务已因剧本或资产版本更新而失效，拒绝旧任务回写" });
    }
    const project = database.getProject(shot.projectId)!;

    if (body.status === "generated") {
      if (!body.outputPath) {
        return reply.code(400).send({ error: "完成状态必须提供 outputPath" });
      }
      const resolvedOutput = resolve(body.outputPath);
      const resolvedRoot = `${resolve(project.rootPath)}/`;
      if (!resolvedOutput.startsWith(resolvedRoot)) {
        return reply.code(400).send({ error: "输出文件必须位于项目目录内" });
      }
      const validationPath = writeStoryboardValidation(
        resolvedOutput,
        shot,
        `正常桌面 Codex 任务生成；本地已检查 PNG、大小和 ${storyboardReferenceSpec(shot).aspectRatio} 比例。`,
      );
      const updated = database.updateStoryboardShot(params.id, {
        status: "generated",
        outputPath: resolvedOutput,
        validationPath,
        generationError: null,
        generationFinishedAt: new Date().toISOString(),
      });
      events.publish("storyboard.shot.generated", {
        shotId: params.id,
        path: resolvedOutput,
      });
      return updated;
    }

    const updated = database.updateStoryboardShot(params.id, {
      status: body.status,
      generationError:
        body.status === "failed"
          ? body.error || "Codex 八宫格生成失败"
          : null,
      generationStartedAt:
        body.status === "generating"
          ? shot.generationStartedAt || new Date().toISOString()
          : shot.generationStartedAt,
      generationFinishedAt:
        body.status === "failed" ? new Date().toISOString() : null,
    });
    events.publish(`storyboard.shot.${body.status}`, {
      shotId: params.id,
      error: body.error,
    });
    if (
      body.status === "failed" &&
      grsaiStoryboardGenerator?.isConfigured() &&
      /(network|images\/edits|网络|连接|timeout|timed out)/i.test(
        body.error || "",
      )
    ) {
      const count = grsaiStoryboardGenerator.enqueue(
        shot.projectId,
        shot.episodeNumber,
        [shot.id],
      );
      if (count) {
        events.publish("storyboard.shot.fallback", {
          shotId: shot.id,
          from: "codex",
          to: "grsai",
          model: "gpt-image-2",
        });
        return {
          ...database.getStoryboardShot(shot.id),
          fallback: "grsai",
        };
      }
    }
    return updated;
  });

  app.post("/api/storyboard-shots/:id/upload", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = z.object({
      frame: z.coerce.number().int().nonnegative().optional(),
      kind: z.enum(["eight_panel", "character_staging", "white_model", "line_art"]).optional(),
    }).parse(request.query);
    let shot = database.getStoryboardShot(params.id);
    if (!shot) return reply.code(404).send({ error: "shot 不存在" });
    if (query.kind) {
      if (shot.referenceKind !== query.kind) {
        shot = database.updateStoryboardShot(params.id, {
          referenceKind: query.kind as StoryboardReferenceKind,
          status: "ready",
          promptPath: null,
          outputPath: null,
          validationPath: null,
          generationError: null,
          generationProvider: null,
          providerTaskId: null,
          generationProgress: 0,
          stagingFrames: [],
        });
        if (!shot) return reply.code(404).send({ error: "shot 不存在" });
      }
    }
    const project = database.getProject(shot.projectId)!;
    const frameIndex = query.frame ?? (
      storyboardReferenceKind(shot) === "character_staging" && shot.stagingFrames.length === 1
        ? shot.stagingFrames[0].sceneIndex
        : undefined
    );
    if (frameIndex != null && !shot.stagingFrames.some((frame) => frame.sceneIndex === frameIndex)) {
      return reply.code(404).send({ error: "角色站位分场不存在" });
    }
    const file = await request.file();
    const spec = storyboardReferenceSpec(shot);
    if (!file || !file.mimetype.startsWith("image/")) {
      return reply.code(400).send({ error: `请选择一张${spec.shortLabel}图片` });
    }

    mkdirSync(TEMP_DIR, { recursive: true });
    const sourcePath = join(TEMP_DIR, `${randomUUID()}-${basename(file.filename)}`);
    const outputPath = nextStoryboardOutputPath(project, shot, frameIndex);
    const partialPath = `${outputPath}.uploading.png`;
    try {
      await pipeline(file.file, createWriteStream(sourcePath));
      await execFileAsync(
        "/opt/homebrew/bin/ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-i",
          sourcePath,
          "-vf",
          `scale=${spec.width}:${spec.height}:force_original_aspect_ratio=decrease,pad=${spec.width}:${spec.height}:(ow-iw)/2:(oh-ih)/2:white`,
          "-frames:v",
          "1",
          partialPath,
        ],
        { maxBuffer: 2 * 1024 * 1024 },
      );
      inspectStoryboardPng(partialPath, shot);
      renameSync(partialPath, outputPath);
      const validationPath = writeStoryboardValidation(
        outputPath,
        shot,
        `用户上传的现成${spec.shortLabel}；已转换为 ${spec.width}×${spec.height} PNG 并完成文件与比例校验。`,
      );
      const currentScenePlan = frameIndex == null
        ? null
        : buildStagingScenePlans(shot).find((plan) => plan.sceneIndex === frameIndex) ?? null;
      const stagingFrames = frameIndex == null
        ? shot.stagingFrames
        : shot.stagingFrames.map((frame) => frame.sceneIndex === frameIndex
          ? {
              ...frame,
              sceneName: currentScenePlan?.sceneName ?? frame.sceneName,
              timeRange: currentScenePlan?.timeRange ?? frame.timeRange,
              characterNames: currentScenePlan?.characterNames ?? frame.characterNames,
              propNames: currentScenePlan?.propNames ?? frame.propNames,
              outputPath,
              validationPath,
              status: "generated" as const,
              error: null,
            }
          : frame);
      const updated = database.updateStoryboardShot(params.id, {
        status: "generated",
        outputPath,
        validationPath,
        stagingFrames,
        generationError: null,
        generationFinishedAt: new Date().toISOString(),
      });
      events.publish("storyboard.shot.generated", {
        shotId: params.id,
        path: outputPath,
        source: "upload",
      });
      return updated;
    } catch (error) {
      return reply.code(400).send({
        error:
          error instanceof Error
            ? `${spec.shortLabel}图片处理失败：${error.message}`
            : `${spec.shortLabel}图片处理失败`,
      });
    } finally {
      if (existsSync(sourcePath)) unlinkSync(sourcePath);
      if (existsSync(partialPath)) unlinkSync(partialPath);
    }
  });

  app.post("/api/storyboard-shots/:id/skip", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const shot = database.getStoryboardShot(params.id);
    if (!shot) return reply.code(404).send({ error: "shot 不存在" });
    if (shot.status === "generated") {
      return reply.code(400).send({ error: "已生成的故事板无需跳过" });
    }
    const updated = database.updateStoryboardShot(params.id, {
      status: "skipped",
      generationError: null,
      generationFinishedAt: new Date().toISOString(),
    });
    events.publish("storyboard.shot.skipped", { shotId: params.id });
    return updated;
  });

  app.post("/api/storyboard-shots/:id/regenerate", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const shot = database.getStoryboardShot(params.id);
    if (!shot) return reply.code(404).send({ error: "shot 不存在" });
    if (["queued", "generating", "validating"].includes(shot.status)) {
      return reply
        .code(409)
        .send({ error: "这个 Shot 正在生成中，请先等待完成或释放卡住的任务" });
    }

    const updated = database.updateStoryboardShot(params.id, {
      status: shot.promptPath ? "prompt_ready" : "ready",
      generationError: null,
      generationLogPath: null,
      generationStartedAt: null,
      generationFinishedAt: null,
      generationProvider: null,
      providerTaskId: null,
      generationProgress: 0,
      codexThreadId: null,
      codexTurnId: null,
      stagingFrames: [],
    });
    events.publish("storyboard.shot.regenerate", {
      shotId: params.id,
      previousStatus: shot.status,
      previousOutputPath: shot.outputPath,
    });
    return updated;
  });

  app.post("/api/storyboards/release-stalled", async (request) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().min(1).optional(),
      })
      .parse(request.body);
    const stalled = database
      .listStoryboardShots(body.projectId, body.episodeNumber, body.scopeId)
      .filter((shot) =>
        ["queued", "generating", "validating"].includes(shot.status),
      );
    for (const shot of stalled) {
      database.updateStoryboardShot(shot.id, {
        status: "failed",
        generationError:
          "任务未完成，已手动释放；可仅重试、上传现成八宫格或跳过",
        generationFinishedAt: new Date().toISOString(),
      });
    }
    if (stalled.length) {
      events.publish("storyboards.stalled.released", {
        projectId: body.projectId,
        episodeNumber: body.episodeNumber,
        count: stalled.length,
      });
    }
    return {
      count: stalled.length,
      message: stalled.length
        ? `已释放 ${stalled.length} 个卡住的故事板任务`
        : "没有卡住的故事板任务",
    };
  });

  app.post("/api/storyboards/skip-failed", async (request) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().min(1).optional(),
      })
      .parse(request.body);
    const failed = database
      .listStoryboardShots(body.projectId, body.episodeNumber, body.scopeId)
      .filter((shot) => shot.status === "failed");
    for (const shot of failed) {
      database.updateStoryboardShot(shot.id, {
        status: "skipped",
        generationError: null,
        generationFinishedAt: new Date().toISOString(),
      });
    }
    if (failed.length) {
      events.publish("storyboards.failed.skipped", {
        projectId: body.projectId,
        episodeNumber: body.episodeNumber,
        count: failed.length,
      });
    }
    return { count: failed.length };
  });

  app.post("/api/storyboards/generate-grsai", async (request, reply) => {
    if (!grsaiStoryboardGenerator) {
      return reply.code(503).send({ error: "GRS AI 备用生成器未启动" });
    }
    if (!grsaiStoryboardGenerator.isConfigured()) {
      return reply.code(400).send({
        error: "尚未配置 GRS AI API Key",
      });
    }
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().optional(),
        shotIds: z.array(z.string().uuid()).min(1).optional(),
      })
      .parse(request.body);
    if (!requireCurrentStoryboardLineage(body.projectId, body.episodeNumber, body.scopeId, reply)) return;
    const scopedShotIds = body.shotIds ?? (body.scopeId
      ? database.listStoryboardShots(body.projectId, body.episodeNumber, body.scopeId).map((shot) => shot.id)
      : undefined);
    const count = grsaiStoryboardGenerator.enqueue(
      body.projectId,
      body.episodeNumber,
      scopedShotIds,
    );
    if (!count) {
      return reply.code(400).send({
        error: "没有可交给 GRS AI 的失败或待生成故事板",
      });
    }
    return {
      count,
      provider: "grsai",
      model: "gpt-image-2",
      message: `已交给 GRS AI 备用链路生成 ${count} 张八宫格`,
    };
  });

  app.delete("/api/storyboard-assets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const slot = database.getStoryboardAssetSlot(id);
    if (!slot) return reply.code(404).send({ error: "资产框不存在" });
    const updated = database.updateStoryboardAssetSlot(id, {
      state: "ignored",
      imagePath: null,
      generationProvider: null,
      generationProgress: 0,
      generationError: null,
      inheritedFromSlotId: null,
    });
    const released = database.releaseStoryboardAssetReservations(id);
    events.publish("storyboard.asset.updated", {
      slotId: id,
      state: "ignored",
      releasedReservationCount: released.length,
    });
    return updated;
  });

  app.delete("/api/projects/:id/storyboard-episodes/:episodeNumber", async (request, reply) => {
    const params = z
      .object({
        id: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
      })
      .parse(request.params);
    if (!database.getProject(params.id)) {
      return reply.code(404).send({ error: "项目不存在" });
    }
    const cancelledTasks =
      grsaiStoryboardGenerator?.cancelEpisode?.(
        params.id,
        params.episodeNumber,
      ) ?? 0;
    const result = database.deleteStoryboardEpisode(
      params.id,
      params.episodeNumber,
    );
    events.publish("storyboard.episode.deleted", {
      projectId: params.id,
      ...result,
      cancelledTasks,
    });
    return { ...result, cancelledTasks };
  });

  app.post("/api/storyboard-assets/:id/restore", async (request, reply) => {
    const { id } = request.params as { id: string };
    const slot = database.getStoryboardAssetSlot(id);
    if (!slot) return reply.code(404).send({ error: "资产框不存在" });
    database.updateStoryboardAssetSlot(id, {
      state: slot.imagePath ? "uploaded" : "needs_generation",
      inheritedFromSlotId: null,
    });
    database.autoInheritStoryboardAssets(
      slot.projectId,
      slot.episodeNumber,
      slot.scopeId,
    );
    const updated = database.getStoryboardAssetSlot(id);
    events.publish("storyboard.asset.updated", {
      slotId: id,
      state: updated?.state,
    });
    return updated;
  });

  app.post("/api/storyboards/inherit-assets", async (request, reply) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().min(1).optional(),
      })
      .parse(request.body);
    if (!database.getProject(body.projectId)) {
      return reply.code(404).send({ error: "项目不存在" });
    }
    if (!requireCurrentStoryboardLineage(body.projectId, body.episodeNumber, body.scopeId, reply)) return;
    const createdSceneViews = database.ensureStoryboardSceneCoverage(
      body.projectId,
      body.episodeNumber,
      body.scopeId,
    );
    const inherited = database.autoInheritStoryboardAssets(
      body.projectId,
      body.episodeNumber,
      body.scopeId,
    );
    if (inherited.length) {
      events.publish("storyboard.assets.inherited", {
        projectId: body.projectId,
        episodeNumber: body.episodeNumber,
        count: inherited.length,
      });
    }
    return {
      count: inherited.length + createdSceneViews.length,
      inheritedCount: inherited.length,
      createdSceneViewCount: createdSceneViews.length,
      slots: [...createdSceneViews, ...inherited],
    };
  });

  app.post("/api/storyboards/regenerate-assets", async (request, reply) => {
    if (!assetGenerator) {
      return reply
        .code(503)
        .send({ error: "Codex 图像生成服务尚未启动" });
    }
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().optional(),
        slotIds: z.array(z.string().uuid()).min(1),
        provider: z
          .enum(["auto", "codex", "grsai"])
          .default("grsai"),
      })
      .parse(request.body);
    if (!requireCurrentStoryboardLineage(body.projectId, body.episodeNumber, body.scopeId, reply)) return;
    if (body.provider === "grsai" && !readGrsaiApiKey()) {
      return reply.code(400).send({ error: "尚未配置 GRS AI API Key，请先在系统设置中保存" });
    }
    const requestedScope = database.resolveStoryboardScope(body.projectId, body.episodeNumber, body.scopeId);
    const regenerationSlotIds = withSceneReverseCounterparts(
      body.slotIds,
      database.listStoryboardAssetSlots(
        body.projectId,
        body.episodeNumber,
        requestedScope.id,
      ),
    );
    const selected = regenerationSlotIds.map((id) => database.getStoryboardAssetSlot(id));
    if (selected.some((slot) => !slot)) {
      return reply.code(404).send({ error: "部分资产框不存在" });
    }
    if (
      selected.some(
        (slot) =>
          slot!.projectId !== body.projectId ||
          slot!.episodeNumber !== body.episodeNumber ||
          slot!.scopeId !== requestedScope.id,
      )
    ) {
      return reply.code(400).send({ error: "资产框不属于当前项目或集数" });
    }
    if (selected.some((slot) => slot!.state === "generating")) {
      return reply.code(409).send({ error: "所选资产中有图片仍在生成，请完成后再重做" });
    }
    try {
      assetGenerator.preflight(body.projectId, regenerationSlotIds);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
    for (const slot of selected) {
      database.updateStoryboardAssetSlot(slot!.id, {
        state: "needs_generation",
        generationError: null,
        generationProvider: null,
        providerTaskId: null,
        generationProgress: 0,
        inheritedFromSlotId: null,
      });
    }
    let count: number;
    try {
      count = assetGenerator.enqueue(
        body.projectId,
        body.episodeNumber,
        regenerationSlotIds,
        body.provider,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/反面场景.*必须先完成.*正面场景图|隔离|禁止.*提交/.test(message)) {
        return reply.code(409).send({ error: message });
      }
      throw error;
    }
    events.publish("storyboard.assets.regenerate", {
      projectId: body.projectId,
      episodeNumber: body.episodeNumber,
      count,
      slotIds: regenerationSlotIds,
    });
    return {
      count,
      message: `已保留旧版本，并开始重新生成 ${count} 张资产图`,
    };
  });

  app.post("/api/storyboards/generate-assets", async (request, reply) => {
    if (!assetGenerator) {
      return reply
        .code(503)
        .send({ error: "Codex 图像生成服务尚未启动" });
    }
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().optional(),
        slotIds: z.array(z.string().uuid()).min(1).optional(),
        provider: z
          .enum(["auto", "codex", "grsai"])
          .default("auto"),
      })
      .parse(request.body);
    if (!requireCurrentStoryboardLineage(body.projectId, body.episodeNumber, body.scopeId, reply)) return;
    if (body.provider === "grsai" && !readGrsaiApiKey()) {
      return reply.code(400).send({
        error: "尚未配置 GRS AI API Key，请先在系统设置中保存",
      });
    }
    const requestedScope = database.resolveStoryboardScope(
      body.projectId,
      body.episodeNumber,
      body.scopeId,
    );
    database.autoInheritStoryboardAssets(
      body.projectId,
      body.episodeNumber,
      requestedScope.id,
    );
    const requiredSlotIds = new Set(
      database
        .listStoryboardShots(
          body.projectId,
          body.episodeNumber,
          requestedScope.id,
        )
        .flatMap((shot) => shot.assetSlotIds),
    );
    const scopedSlotIds = body.slotIds ?? database
      .listStoryboardAssetSlots(
        body.projectId,
        body.episodeNumber,
        requestedScope.id,
      )
      .filter(
        (slot) =>
          requiredSlotIds.has(slot.id) &&
          ["needs_generation", "generation_failed"].includes(slot.state),
      )
      .map((slot) => slot.id);
    const queuedSlotIds = body.slotIds
      ? withSceneReverseCounterparts(
          scopedSlotIds,
          database.listStoryboardAssetSlots(
            body.projectId,
            body.episodeNumber,
            requestedScope.id,
          ),
        )
      : scopedSlotIds;
    if (queuedSlotIds.length) {
      const mismatched = queuedSlotIds.some((id) => {
        const slot = database.getStoryboardAssetSlot(id);
        return !slot || slot.projectId !== body.projectId || slot.episodeNumber !== body.episodeNumber || slot.scopeId !== requestedScope.id;
      });
      if (mismatched) return reply.code(400).send({ error: "资产框不属于当前故事板范围" });
    }
    let count: number;
    try {
      assetGenerator.preflight(body.projectId, queuedSlotIds);
      count = assetGenerator.enqueue(
        body.projectId,
        body.episodeNumber,
        queuedSlotIds,
        body.provider,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/反面场景.*必须先完成.*正面场景图|隔离|禁止.*提交/.test(message)) {
        return reply.code(409).send({ error: message });
      }
      throw error;
    }
    const requestedIds = body.slotIds ? new Set(queuedSlotIds) : null;
    const reservedCount = database
      .listStoryboardAssetSlots(
        body.projectId,
        body.episodeNumber,
        requestedScope.id,
      )
      .filter(
        (slot) =>
          (!requestedIds || requestedIds.has(slot.id)) &&
          slot.state === "generating" &&
          Boolean(slot.inheritedFromSlotId) &&
          !slot.imagePath,
      ).length;
    if (!count) {
      if (reservedCount) {
        return {
          count: 0,
          reservedCount,
          message: `${reservedCount} 张重复资产已绑定前序集生成任务，成图后会自动回填，本集不会重复提交`,
        };
      }
      return reply.code(400).send({
        error: "没有可生成的空资产框；生成中、已上传和已继承的图片不会重复提交",
      });
    }
    events.publish("storyboard.assets.queued", {
      projectId: body.projectId,
      episodeNumber: body.episodeNumber,
      count,
    });
    return {
      count,
      reservedCount,
      message:
        body.provider === "grsai"
          ? `已交给 GRS AI 备用链路生成 ${count} 张资产图${reservedCount ? `；另有 ${reservedCount} 张等待前序集自动回填` : ""}`
          : `已交给本机 Codex 排队生成 ${count} 张资产图${reservedCount ? `；另有 ${reservedCount} 张等待前序集自动回填` : ""}；失败后会进入故障与审批流程，不会自动切换付费链路`,
    };
  });

  app.post("/api/storyboards/prepare", async (request, reply) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().optional(),
        shotIds: z.array(z.string().uuid()).min(1).optional(),
        provider: z
          .enum(["codex", "grsai"])
          .default("codex"),
        referenceKind: z
          .enum(["eight_panel", "character_staging", "line_art"])
          .optional(),
        episodeSceneStaging: z.boolean().default(false),
      })
      .parse(request.body);
    if (!requireCurrentStoryboardLineage(body.projectId, body.episodeNumber, body.scopeId, reply)) return;
    const project = database.getProject(body.projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const shots = database.listStoryboardShots(
      body.projectId,
      body.episodeNumber,
      body.scopeId,
    );
    if (!shots.length) {
      return reply.code(400).send({ error: "本集还没有导入 shot 提示词" });
    }
    const requestedReferenceKind = body.episodeSceneStaging
      ? "character_staging"
      : body.referenceKind;
    const allScopeSlots = database.listStoryboardAssetSlots(
      body.projectId,
      body.episodeNumber,
      body.scopeId,
    );
    // Only assets linked to a requested Shot belong to storyboard preflight.
    // Wardrobe migrations can intentionally leave an obsolete, unlinked base
    // slot in the same episode; counting it made the UI show 0 missing assets
    // while this endpoint still reported one hidden empty frame.
    const assetRequirementShots = body.episodeSceneStaging
      ? shots
      : body.shotIds?.length
        ? shots.filter((shot) => body.shotIds!.includes(shot.id))
        : shots;
    const requiredSlotIds = new Set(
      assetRequirementShots.flatMap((shot) => shot.assetSlotIds),
    );
    const slots = allScopeSlots.filter((slot) => requiredSlotIds.has(slot.id));
    const pending = slots.filter(
      (slot) => slot.state !== "ignored" && !slot.imagePath,
    );
    const assetQueuePath = writeAssetGenerationQueue(
      project,
      body.episodeNumber,
      slots,
      shots,
    );
    if (pending.length) {
      return {
        status: "needs_assets",
        message:
          `还有 ${pending.length} 个保留的空资产框；请使用“一键 GRS 补齐”或手动上传图片`,
        pending,
        assetQueuePath,
      };
    }

    const episodeSceneGroups = body.episodeSceneStaging
      ? buildEpisodeStagingSceneGroups(shots)
      : [];
    const requestedShots = body.episodeSceneStaging
      ? shots.filter((shot) => episodeSceneGroups.some(
          (group) => group.representativeShotId === shot.id,
        ))
      : body.shotIds?.length
      ? shots.filter((shot) => body.shotIds!.includes(shot.id))
      : shots;
    const provider = body.episodeSceneStaging
      ? "grsai"
      : requestedShots.length > 0 && requestedShots.every(
      (shot) => (requestedReferenceKind ?? storyboardReferenceKind(shot)) === "line_art",
    )
      ? "grsai"
      : body.provider;
    const targetShots = requestedShots;
    if (!targetShots.length) {
      return reply.code(400).send({ error: "没有找到指定的 shot" });
    }
    if (requestedReferenceKind) {
      for (const shot of targetShots) {
        database.updateStoryboardShot(shot.id, {
          referenceKind: requestedReferenceKind,
          status: "ready",
          promptPath: null,
          outputPath: null,
          validationPath: null,
          generationError: null,
          generationProvider: null,
          providerTaskId: null,
          generationProgress: 0,
          stagingFrames: [],
        });
      }
    }
    const selectedTargetShots = targetShots.map(
      (shot) => database.getStoryboardShot(shot.id) ?? shot,
    );
    const selectedTargetShotIds = selectedTargetShots.map((shot) => shot.id);
    const visualReferenceLabel = targetShots.every(
      (shot) => selectedTargetShots.find((item) => item.id === shot.id)?.referenceKind === "line_art",
    )
        ? "线稿故事板"
        : targetShots.every((shot) => shot.breakdownMode === "30s")
          ? "角色站位图"
          : targetShots.every((shot) => shot.breakdownMode === "15s")
        ? "八宫格"
        : "视觉参考图";
    const shotReferencePlans = selectedTargetShots.map((shot) => {
      const allReferences = orderStoryboardReferencesForShot(
        shot,
        database
          .storyboardSlotsForShot(shot.id)
          .filter(
            (slot) =>
              slot.state !== "ignored" &&
              Boolean(slot.imagePath),
          ),
      );
      return {
        shot,
        ...selectStoryboardReferences(
          allReferences,
          provider === "codex" ? 5 : null,
        ),
      };
    });
    const overflow: Array<{
      shotId: string;
      shotNumber: number;
      referenceCount: number;
      entities: string[];
    }> = shotReferencePlans
      .filter((plan) => plan.requiredOverflow)
      .map((plan) => ({
        shotId: plan.shot.id,
        shotNumber: plan.shot.shotNumber,
        referenceCount: plan.requiredReferences.length,
        entities: plan.requiredReferences.map(
          (reference) => reference.entityName,
        ),
      }));
    if (overflow.length) {
      return {
        status: "too_many_references",
        message:
          "部分 shot 的人物＋场景参考图已超过 Codex 单次 5 张上限，无法保证一致性，已阻止提交；可改用 GRS AI 提交全部参考图",
        overflow,
        preparedCount: 0,
      };
    }
    const prepared = shotReferencePlans.map((plan) => {
      const promptPath = writeStoryboardPrompt(
        project,
        plan.shot,
        plan.references,
        plan.omittedPropReferences,
      );
      const current = database.getStoryboardShot(plan.shot.id)!;
      const preserveStatus = [
        "queued",
        "generating",
        "validating",
        "generated",
        "skipped",
      ].includes(current.status);
      database.updateStoryboardShot(plan.shot.id, {
        status: preserveStatus ? current.status : "prompt_ready",
        promptPath,
        generationError: preserveStatus ? current.generationError : null,
      });
      return {
        shot: plan.shot,
        promptPath,
        references: plan.references,
        omittedPropReferences: plan.omittedPropReferences,
      };
    });
    const omittedPropCount = prepared.reduce(
      (count, item) => count + item.omittedPropReferences.length,
      0,
    );
    const queuePath =
      provider === "codex"
        ? writeStoryboardGenerationQueue(
            project,
            body.episodeNumber,
            prepared,
          )
        : null;
    events.publish("storyboards.prepared", {
      projectId: body.projectId,
      episodeNumber: body.episodeNumber,
      count: prepared.length,
    });
    if (provider === "grsai") {
      if (!grsaiStoryboardGenerator) {
        return reply
          .code(503)
          .send({ error: "GRS AI 备用生成器未启动" });
      }
      if (!grsaiStoryboardGenerator.isConfigured()) {
        return reply.code(400).send({
          error: "尚未配置 GRS AI API Key",
        });
      }
      const queuedCount = grsaiStoryboardGenerator.enqueue(
        body.projectId,
        body.episodeNumber,
        selectedTargetShotIds,
      );
      if (!queuedCount) {
        return {
          status: "already_complete",
          message: `指定${visualReferenceLabel}已经生成完成或正在生成`,
          count: prepared.length,
          queuedCount: 0,
          omittedPropCount,
          queuePath,
        };
      }
      return {
        status: "grsai_ready",
        message:
          (body.episodeSceneStaging
            ? `已按 ${episodeSceneGroups.length} 个物理场景去重，整集角色站位图已开始生成；每个场景只出一张并合并该场全部角色；`
            : `已向 GRS AI · gpt-image-2 排队 ${queuedCount} 张${visualReferenceLabel}；`) +
          "人物、场景和道具参考图均未受本地 5 张上限裁剪",
        count: prepared.length,
        queuedCount,
        sceneCount: body.episodeSceneStaging ? episodeSceneGroups.length : undefined,
        omittedPropCount,
        queuePath,
      };
    }
    if (storyboardGenerator) {
      const eligibleCount = database
        .listStoryboardShots(body.projectId, body.episodeNumber, body.scopeId)
        .filter(
          (shot) =>
            ["prompt_ready", "failed"].includes(shot.status) &&
            selectedTargetShotIds.includes(shot.id),
        ).length;
      if (!eligibleCount) {
        return {
          status: "already_complete",
          message: `本集${visualReferenceLabel}已经全部生成完成`,
          count: prepared.length,
          queuedCount: 0,
          omittedPropCount,
          queuePath,
        };
      }
      const generation = await storyboardGenerator.enqueue(
        body.projectId,
        body.episodeNumber,
        selectedTargetShotIds,
      );
      return {
        status: "codex_ready",
        message: `已打开正常 Codex 任务并填好 ${generation.count} 张${visualReferenceLabel}队列；请在 Codex 中按一次发送，之后会连续生成并实时回填`,
        count: prepared.length,
        queuedCount: generation.count,
        threadId: generation.threadId,
        threadUrl: generation.threadUrl,
        workerPromptPath: generation.workerPromptPath,
        omittedPropCount,
        queuePath,
      };
    }
    return {
      status: "prompt_ready",
      message:
        `已按“一段 shot 一张 8 宫格”准备 ${prepared.length} 张彩色铅笔故事板任务` +
        (omittedPropCount
          ? `；人物与场景参考图均已保留，${omittedPropCount} 个放不下的道具仅取消参考图锁定`
          : ""),
      count: prepared.length,
      omittedPropCount,
      queuePath,
    };
  });

  app.post("/api/ensemble-blocking/detect", async (request, reply) => {
    const body = z.object({ projectId: z.string().uuid(), episodeNumber: z.coerce.number().int().positive(), scopeId: z.string().uuid().optional() }).parse(request.body);
    return { units: database.reconcileEnsembleBlockingUnits(body.projectId, body.episodeNumber, body.scopeId) };
  });

  app.post("/api/ensemble-blocking/run-episode", async (request, reply) => {
    const body = z.object({ projectId: z.string().uuid(), episodeNumber: z.coerce.number().int().positive(), scopeId: z.string().uuid().optional() }).parse(request.body);
    if (!ensembleBlockingAutomationCoordinator) return reply.code(503).send({ error: "群像站位自动化执行器未启用" });
    try {
      const units = database.reconcileEnsembleBlockingUnits(body.projectId, body.episodeNumber, body.scopeId);
      const queued = ensembleBlockingAutomationCoordinator.enqueueMany(units.map((unit) => unit.id));
      return { units: queued, message: queued.length ? `已排队 ${queued.length} 个场景图标记站位单元；后台逐个生成并自动回流` : "本集群像参考图均已完成或正在生成" };
    } catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/ensemble-blocking/force", async (request, reply) => {
    const body = z.object({ shotId: z.string().uuid(), sceneIndex: z.coerce.number().int().nonnegative() }).parse(request.body);
    try { return { unit: database.forceEnsembleBlockingUnit(body.shotId, body.sceneIndex) }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/ensemble-blocking/:id/prepare", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    try { return { unit: database.prepareEnsembleBlockingUnit(id) }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/ensemble-blocking/:id/run", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    z.object({}).passthrough().parse(request.body);
    if (!ensembleBlockingAutomationCoordinator) return reply.code(503).send({ error: "群像站位自动化执行器未启用" });
    try { return { unit: ensembleBlockingAutomationCoordinator.enqueue(id), message: "已启动一键场景图标记站位；完成后两张参考图将自动回流、分析并编译提示词" }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/ensemble-blocking/:id/resume", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    if (!ensembleBlockingAutomationCoordinator) return reply.code(503).send({ error: "群像站位自动化执行器未启用" });
    try { return { unit: ensembleBlockingAutomationCoordinator.resume(id), message: "已从保留的群像站位阶段恢复" }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/ensemble-blocking/:id/analyze", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    try { return { unit: database.analyzeEnsembleBlockingUnit(id) }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.patch("/api/ensemble-blocking/:id/projections", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { cameras } = z.object({ cameras: z.array(z.object({ timeRange: z.string().min(1), yaw: z.number().min(-360).max(360), label: z.string().min(1) })).min(1) }).parse(request.body);
    try { return { unit: database.reprojectEnsembleBlockingUnit(id, cameras) }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post("/api/ensemble-blocking/:id/approve", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    try { return { unit: database.approveEnsembleBlockingUnit(id) }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.get("/api/ensemble-blocking/:id/file", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { kind, packageId } = z.object({ kind: z.enum(["blueprint", "manifest", "topdown", "annotated", "cinematic"]), packageId: z.string().uuid().optional() }).parse(request.query);
    const unit = database.getEnsembleBlockingUnit(id); if (!unit) return reply.code(404).send({ error: "群像站位单元不存在" });
    const selectedPackage = unit.packages.find((item) => item.id === (packageId ?? unit.selectedPackageId));
    const role = kind === "topdown" ? "topdown_scene" : kind === "annotated" ? "annotated_topdown" : kind === "cinematic" ? "cinematic_still" : null;
    const path = kind === "blueprint" ? unit.blueprintPath : kind === "manifest" ? unit.manifestPath : role ? selectedPackage?.artifacts.find((item) => item.role === role)?.path ?? null : null;
    if (!path || !existsSync(path)) return reply.code(404).send({ error: "文件尚未生成" });
    reply.type(extname(path) === ".svg" ? "image/svg+xml" : extname(path) === ".json" ? "application/json" : `image/${extname(path).slice(1) || "png"}`);
    return reply.send(createReadStream(path));
  });

  app.post("/api/storyboards/send-to-video", async (request, reply) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        episodeNumber: z.coerce.number().int().positive(),
        scopeId: z.string().optional(),
        platform: z.enum(["jimeng", "xiaoyunque"]),
        jimengAccountId: z.enum(JIMENG_ACCOUNT_IDS).default("account1"),
        xiaoyunqueAccountId: z
          .enum(XIAOYUNQUE_ACCOUNT_IDS)
          .default("account1"),
        shotIds: z.array(z.string().uuid()).min(1).optional(),
        omitPrimaryReference: z.boolean().default(false),
        confirmEnsembleBlocking: z.boolean().default(false),
      })
      .parse(request.body);
    if (!requireCurrentStoryboardLineage(body.projectId, body.episodeNumber, body.scopeId, reply)) return;
    const project = database.getProject(body.projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const jimengBackend = database.setting<"canvas" | "cli">(
      "jimengBackend",
      "canvas",
    );
    const xiaoyunqueBackend = database.setting<"canvas" | "cli">(
      "xiaoyunqueBackend",
      "canvas",
    );
    const jimengAccount2EnabledAt = database.setting<string | null>(
      "jimengAccount2EnabledAt",
      null,
    );
    if (
      body.platform === "jimeng" &&
      body.jimengAccountId === "account2" &&
      jimengAccount2EnabledAt &&
      Date.now() < Date.parse(jimengAccount2EnabledAt)
    ) {
      return reply.code(409).send({
        error: `即梦账号2（苏打）将在北京时间 ${new Date(
          jimengAccount2EnabledAt,
        ).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })} 后启用`,
      });
    }
    const canvasUrl =
      body.platform === "jimeng"
        ? body.jimengAccountId === "account2"
          ? project.jimengCanvasUrl2
          : project.jimengCanvasUrl
        : body.xiaoyunqueAccountId === "account2"
          ? project.xiaoyunqueCanvasUrl2
          : project.xiaoyunqueCanvasUrl;
    const selectedBackend =
      body.platform === "jimeng" ? jimengBackend : xiaoyunqueBackend;
    const requiresCanvasUrl = selectedBackend === "canvas";
    if (requiresCanvasUrl && !canvasUrl.trim()) {
      return reply.code(400).send({
        error: `请先在系统设置中保存${
          body.platform === "jimeng" ? "即梦" : "小云雀"
        }${
          `账号${
            (body.platform === "jimeng"
              ? body.jimengAccountId
              : body.xiaoyunqueAccountId) === "account2"
              ? "2"
              : "1"
          }`
        }固定画布链接`,
      });
    }

    const scope = database.resolveStoryboardScope(body.projectId, body.episodeNumber, body.scopeId);
    const episodeShots = database.listStoryboardShots(
      body.projectId,
      body.episodeNumber,
      scope.id,
    );
    const targetShots = body.shotIds?.length
      ? episodeShots.filter((shot) => body.shotIds!.includes(shot.id))
      : episodeShots;
    if (!targetShots.length) {
      return reply.code(400).send({ error: "本集没有可发送的 shot" });
    }
    const ensembleChecks = targetShots.map((shot) => ({ shot, result: database.ensembleBlockingPreflightForShot(shot.id) }));
    const ensembleErrors = ensembleChecks.flatMap(({ shot, result }) => result.errors.map((error) => `SH${String(shot.shotNumber).padStart(3, "0")}·${error}`));
    if (ensembleErrors.length) return reply.code(409).send({ error: `群像站位保持审核未通过：${ensembleErrors.join("；")}` });
    if (ensembleChecks.some(({ result }) => result.units.length) && !body.confirmEnsembleBlocking) {
      return reply.code(409).send({ error: "本次任务包含群像站位包，请点击“确认群像包并发送”后再提交" });
    }
    const referenceOverflows = targetShots.flatMap((shot) => {
      const count = database.storyboardSlotsForShot(shot.id).filter((slot) => slot.state !== "ignored" && Boolean(slot.imagePath)).length +
        database.ensembleBlockingPreflightForShot(shot.id).units.length +
        Number(!body.omitPrimaryReference && Boolean(shot.outputPath)) + 1;
      return count > 50 ? [`SH${String(shot.shotNumber).padStart(3, "0")}参考总数${count}超过50`] : [];
    });
    if (referenceOverflows.length) return reply.code(409).send({ error: referenceOverflows.join("；") });
    const wardrobeErrors = scope.kind === "formal" ? targetShots.flatMap((shot) => {
      const result = database.wardrobePreflightForShot(shot.id);
      return result.errors.map(
        (error) =>
          `SH${String(shot.shotNumber).padStart(3, "0")}·${error}`,
      );
    }) : [];
    if (wardrobeErrors.length) {
      return reply.code(409).send({
        error: `发送前角色造型审核未通过：${wardrobeErrors.join("；")}`,
      });
    }
    const missingAssets = targetShots.flatMap((shot) =>
      database
        .storyboardSlotsForShot(shot.id)
        .filter((slot) => slot.state !== "ignored" && !slot.imagePath)
        .map((slot) => ({
          shotNumber: shot.shotNumber,
          entityName: slot.entityName,
        })),
    );
    if (missingAssets.length) {
      return reply.code(409).send({
        error: `发送前审核发现未补齐资产：${missingAssets
          .map(
            (item) =>
              `SH${String(item.shotNumber).padStart(3, "0")}·${
                item.entityName
              }`,
          )
          .join("、")}`,
      });
    }
    const sceneContract = database.getSceneAssetContract(body.projectId);
    if (sceneContract) {
      const sceneSelectionErrors = targetShots.flatMap((shot) =>
        database.storyboardSlotsForShot(shot.id)
          .filter((slot) => slot.kind === "scene" && slot.state !== "ignored")
          .flatMap((slot) => {
            const variantId = slot.boundProjectAssetVariantId ?? slot.projectAssetVariantId;
            if (!variantId) return [`SH${String(shot.shotNumber).padStart(3, "0")}·${slot.entityName}未绑定场景库变体ID`];
            const variant = database.getProjectAssetVariant(variantId);
            if (!variant || variant.projectId !== body.projectId) return [`SH${String(shot.shotNumber).padStart(3, "0")}·${slot.entityName}绑定了未知场景变体`];
            if (variant.status !== "ready" || !["pass", "ignored"].includes(variant.review?.decision ?? "")) {
              return [`SH${String(shot.shotNumber).padStart(3, "0")}·${slot.entityName}场景变体状态为${variant.status}，未通过审核`];
            }
            if (!variant.imagePath || !existsSync(variant.imagePath) || slot.imagePath !== variant.imagePath) {
              return [`SH${String(shot.shotNumber).padStart(3, "0")}·${slot.entityName}未使用场景库当前版本`];
            }
            const checksum = createHash("sha256").update(readFileSync(variant.imagePath)).digest("hex");
            return checksum === variant.checksum ? [] : [`SH${String(shot.shotNumber).padStart(3, "0")}·${slot.entityName}当前场景文件哈希失配`];
          }),
      );
      if (sceneSelectionErrors.length) return reply.code(409).send({
        error: `发送前场景资产审核未通过：${sceneSelectionErrors.join("；")}。禁止猜图、相似图顶替或漏图提交。`,
      });
    }

    const taskIds: string[] = [];
    const skipped: Array<{
      shotNumber: number;
      taskId: string;
      status: string;
    }> = [];
    for (const shot of targetShots) {
      const useSeedance25 = shot.breakdownMode === "30s";
      const primaryReferenceName = `EP${String(body.episodeNumber).padStart(
        3,
        "0",
      )}_SH${String(shot.shotNumber).padStart(3, "0")}_${storyboardReferenceSpec(shot).label}`;
      const omittedReferenceNames = body.omitPrimaryReference
        ? [primaryReferenceName]
        : undefined;
      const wardrobeBindings = scope.kind === "formal"
        ? database
            .listShotCharacterLookAssignments(body.projectId)
            .filter((assignment) => assignment.shotId === shot.id)
            .map((assignment) => {
              const look = database.getCharacterLook(assignment.characterLookId)!;
              return {
                characterId: assignment.characterId,
                characterName: assignment.characterName,
                characterLookId: assignment.characterLookId,
                lookCode: assignment.lookCode,
                lookLabel: assignment.lookLabel,
                checksum: look.checksum!,
                imagePath: look.imagePath!,
                plannerVersion: assignment.plannerVersion,
                reason: assignment.reason,
              };
            })
        : database
            .storyboardSlotsForShot(shot.id)
            .filter((slot) =>
              slot.kind === "character" &&
              Boolean(slot.characterId) &&
              Boolean(slot.characterLookId) &&
              Boolean(slot.imagePath) &&
              Boolean(slot.imageChecksum),
            )
            .map((slot) => ({
              characterId: slot.characterId!,
              characterName: slot.entityName,
              characterLookId: slot.characterLookId!,
              lookCode: slot.lookCode ?? "R001",
              lookLabel: slot.lookLabel ?? "返工造型",
              checksum: slot.imageChecksum!,
              imagePath: slot.imagePath!,
              plannerVersion: `remake:${scope.code}`,
              reason: "返工范围独立绑定；不修改正式服装连续性计划",
            }));
      const generationParams = useSeedance25
        ? {
            executionBackend: selectedBackend,
            workflow: "video_2_5_30s" as const,
            model: "seedance2.5",
            referenceMode: "全能参考" as const,
            fixedReferenceAssetName: "2秒黑屏",
            aspectRatio: "9:16",
            duration: 30,
            resolution: "480p",
            wardrobeBindings,
            omittedReferenceNames,
          }
        : {
            executionBackend: selectedBackend,
            workflow: "agent_2_0_15s" as const,
            model: "seedance2.0",
            aspectRatio: "9:16",
            duration: 15,
            resolution: "720p",
            wardrobeBindings,
            omittedReferenceNames,
          };
      const videoPrompt = videoPromptForStoryboardShot(shot);
      const belongsToCurrentStoryboard = (task: GenerationTask) =>
        !shot.generationFinishedAt ||
        Date.parse(task.createdAt) >= Date.parse(shot.generationFinishedAt);
      const matchingTasks = database
        .listTasks(
          `WHERE t.project_id = ? AND e.number = ? AND
           t.scope_id = ? AND t.shot_number = ? AND t.platform = ? AND ${
             body.platform === "jimeng"
               ? "t.jimeng_account_id"
               : "t.xiaoyunque_account_id"
           } = ?`,
          [
            body.projectId,
            body.episodeNumber,
            scope.id,
            shot.shotNumber,
            body.platform,
            body.platform === "jimeng"
              ? body.jimengAccountId
              : body.xiaoyunqueAccountId,
          ],
        )
        .reverse();
      const taskBackend = (task: GenerationTask) =>
        task.params.executionBackend ?? "canvas";
      const sameExecutionBackend = (task: GenerationTask) =>
        taskBackend(task) === selectedBackend;
      const protectedTask = matchingTasks.find(
        (task) =>
          sameExecutionBackend(task) &&
          belongsToCurrentStoryboard(task) &&
          ([
            "submitting",
            "generating",
            "downloading",
            "awaiting_review",
            "approved",
            "needs_reconcile",
          ].includes(task.status) ||
            (["draft", "ready", "retry_wait"].includes(task.status) &&
              database.taskIsInOpenBatch(task.id))),
      );
      if (protectedTask) {
        skipped.push({
          shotNumber: shot.shotNumber,
          taskId: protectedTask.id,
          status: protectedTask.status,
        });
        continue;
      }

      const reusable = matchingTasks.find(
        (task) =>
          sameExecutionBackend(task) &&
          belongsToCurrentStoryboard(task) &&
          ["draft", "ready", "retry_wait", "failed", "blocked"].includes(
            task.status,
          ),
      );
      if (reusable) database.removeTaskFromPausedBatches(reusable.id);
      const task = reusable
        ? database.updateTask(reusable.id, {
            prompt: videoPrompt,
            params: generationParams,
            platform: body.platform,
            jimengAccountId: body.jimengAccountId,
            xiaoyunqueAccountId: body.xiaoyunqueAccountId,
            status: "ready",
            assignedPlatform: null,
            retryCount: 0,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
            remoteId: null,
            remoteUrl: null,
          })!
        : database.createTask({
            projectId: body.projectId,
            episodeNumber: body.episodeNumber,
            scopeId: scope.id,
            shotNumber: shot.shotNumber,
            prompt: videoPrompt,
            platform: body.platform,
            jimengAccountId: body.jimengAccountId,
            xiaoyunqueAccountId: body.xiaoyunqueAccountId,
            primaryReference:
              !body.omitPrimaryReference &&
              shot.outputPath &&
              existsSync(shot.outputPath)
                ? shot.outputPath
                : undefined,
            params: generationParams,
          });
      const synced = database.syncTaskAssetsFromStoryboardShot(task.id);
      if (!synced) {
        return reply.code(409).send({
          error: `SH${String(shot.shotNumber).padStart(
            3,
            "0",
          )} 无法建立完整视频任务`,
        });
      }
      const readyTask =
        synced.status === "ready"
          ? synced
          : database.updateTask(synced.id, { status: "ready" })!;
      taskIds.push(readyTask.id);
    }

    if (!taskIds.length) {
      return {
        status: "already_queued",
        message: `所选 Shot 已在${
          body.platform === "jimeng"
            ? `即梦账号${body.jimengAccountId === "account2" ? "2" : "1"}`
            : `小云雀账号${
                body.xiaoyunqueAccountId === "account2" ? "2" : "1"
              }`
        }生成流程中或已经完成`,
        createdCount: 0,
        skipped,
      };
    }
    const batch = database.createBatch(
      body.projectId,
      `EP${String(body.episodeNumber).padStart(3, "0")}${scope.kind === "remake" ? ` · 返工-${scope.code}` : ""} · ${
        body.platform === "jimeng" ? "即梦" : "小云雀"
      }${
        `账号${
          (body.platform === "jimeng"
            ? body.jimengAccountId
            : body.xiaoyunqueAccountId) === "account2"
            ? "2"
            : "1"
        }`
      }视频生成`,
      taskIds,
    );
    const runningBatch = database.setBatchStatus(batch.id, "running");
    scheduler.start();
    events.publish("storyboards.video-batch-started", {
      projectId: body.projectId,
      episodeNumber: body.episodeNumber,
      platform: body.platform,
      jimengAccountId: body.jimengAccountId,
      xiaoyunqueAccountId: body.xiaoyunqueAccountId,
      batchId: batch.id,
      taskIds,
    });
    return reply.code(201).send({
      status: "started",
      message: `已将 ${taskIds.length} 个 Shot 送入${
        body.platform === "jimeng"
          ? `即梦账号${body.jimengAccountId === "account2" ? "2" : "1"}`
          : `小云雀账号${
              body.xiaoyunqueAccountId === "account2" ? "2" : "1"
            }`
      }批次；每条发送前都会先执行素材、映射和视觉参考图审核`,
      createdCount: taskIds.length,
      skipped,
      batch: runningBatch,
      tasks: taskIds.map((id) => database.getTask(id)),
    });
  });

  app.post("/api/batches", async (request, reply) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        name: z.string().min(1),
        taskIds: z.array(z.string().uuid()).optional(),
      })
      .parse(request.body);
    const batch = database.createBatch(body.projectId, body.name, body.taskIds);
    events.publish("batch.created", batch);
    return reply.code(201).send(batch);
  });

  for (const action of ["start", "resume", "pause"] as const) {
    app.post(`/api/batches/:id/${action}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const batch = database.getBatch(id);
      if (!batch) return reply.code(404).send({ error: "批次不存在" });
      const next = action === "pause" ? "paused" : "running";
      const updated = database.setBatchStatus(id, next);
      if (next === "running") scheduler.start();
      events.publish("batch.updated", updated);
      return updated;
    });
  }

  app.post("/api/tasks/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = database.getTask(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const updated = database.updateTask(id, {
      status: "approved",
      errorCode: null,
      errorMessage: null,
      nextRetryAt: null,
    });
    events.publish("task.updated", { taskId: id });
    return updated;
  });

  app.post("/api/tasks/:id/reject", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = database.getTask(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const body = z.object({
      reason: z.enum([
        "identity_drift",
        "composition",
        "text_or_subtitle",
        "anatomy",
        "motion",
        "continuity",
        "compliance",
        "other",
      ]).default("other"),
      comment: z.string().max(2000).default(""),
      requestedBy: z.string().max(300).default("local_user"),
    }).parse(request.body ?? {});
    const replacement = database.createNextVersion(id);
    const rejectionLabels = {
      identity_drift: "人物身份漂移",
      composition: "构图问题",
      text_or_subtitle: "画面文字或字幕",
      anatomy: "肢体或结构异常",
      motion: "动作问题",
      continuity: "连续性问题",
      compliance: "内容合规问题",
      other: "其他质量问题",
    } as const;
    const errorMessage = `人工验收未通过：${rejectionLabels[body.reason]}${body.comment ? `；${body.comment}` : ""}`;
    database.updateTask(id, { errorCode: "QUALITY_REJECTED", errorMessage });
    const incident = control.recordIncident({
      projectId: task.projectId,
      taskId: id,
      platform: task.assignedPlatform,
      stage: "human_review",
      errorCode: "QUALITY_REJECTED",
      message: errorMessage,
      category: "output_quality",
      evidence: {
        reason: body.reason,
        comment: body.comment,
        requestedBy: body.requestedBy,
        outputPath: task.outputPath,
        replacementId: replacement.id,
      },
    });
    events.publish("task.rejected", {
      taskId: id,
      replacementId: replacement.id,
      reason: body.reason,
      comment: body.comment,
      incidentId: incident.id,
    });
    return replacement;
  });

  app.post("/api/tasks/:id/retry", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = database.getTask(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const updated = database.updateTask(id, {
      status: "ready",
      assignedPlatform: null,
      retryCount: 0,
      nextRetryAt: null,
      errorCode: null,
      errorMessage: null,
      remoteId: null,
      remoteUrl: null,
    });
    events.publish("task.updated", { taskId: id });
    return updated;
  });

  app.post("/api/tasks/:id/prepare-jimeng", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z
      .object({
        jimengAccountId: z.enum(JIMENG_ACCOUNT_IDS).optional(),
      })
      .parse(request.body ?? {});
    const task = database.syncTaskAssetsFromStoryboardShot(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const live = loginAdapter("jimeng");
    if (!live.prepareSubmission) {
      return reply.code(501).send({ error: "即梦适配器不支持素材预检" });
    }
    const result = await live.prepareSubmission({
      ...task,
      assignedPlatform: "jimeng",
      jimengAccountId: body.jimengAccountId ?? task.jimengAccountId,
    });
    if (result.audit) {
      database.addSubmissionAudit(id, "jimeng", result.audit);
    }
    events.publish("task.jimeng-prepared", {
      taskId: id,
      assetLabels: result.assetLabels,
      auditPassed: result.audit?.passed ?? false,
    });
    return {
      ...result,
      task: database.getTask(id),
      submitted: false,
    };
  });

  app.post("/api/tasks/:id/prepare-xiaoyunque", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z
      .object({
        xiaoyunqueAccountId: z
          .enum(XIAOYUNQUE_ACCOUNT_IDS)
          .default("account1"),
      })
      .parse(request.body ?? {});
    const task = database.syncTaskAssetsFromStoryboardShot(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const live = loginAdapter("xiaoyunque");
    if (!live.prepareSubmission) {
      return reply.code(501).send({ error: "小云雀适配器不支持素材预检" });
    }
    const result = await live.prepareSubmission({
      ...task,
      assignedPlatform: "xiaoyunque",
      xiaoyunqueAccountId: body.xiaoyunqueAccountId,
    });
    if (result.audit) {
      database.addSubmissionAudit(id, "xiaoyunque", result.audit);
    }
    events.publish("task.xiaoyunque-prepared", {
      taskId: id,
      xiaoyunqueAccountId: body.xiaoyunqueAccountId,
      assetLabels: result.assetLabels,
      audioCharacterLabels: result.audioCharacterLabels ?? [],
      auditPassed: result.audit?.passed ?? false,
    });
    return {
      ...result,
      task: database.getTask(id),
      submitted: false,
    };
  });

  app.post("/api/tasks/:id/sync-jimeng-assets", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = database.syncTaskAssetsFromStoryboardShot(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const live = loginAdapter("jimeng");
    if (!live.syncAssetLibrary) {
      return reply.code(501).send({ error: "即梦适配器不支持资产库同步" });
    }
    const result = await live.syncAssetLibrary({
      ...task,
      assignedPlatform: "jimeng",
    });
    events.publish("task.jimeng-assets-synced", {
      taskId: id,
      reused: result.reused,
      uploaded: result.uploaded,
    });
    return {
      ...result,
      task: database.getTask(id),
      submitted: false,
    };
  });

  app.post("/api/tasks/:id/reconcile", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = database.getTask(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    if (task.status !== "needs_reconcile" || !task.assignedPlatform) {
      return reply
        .code(409)
        .send({ error: "只有已分配平台的需对账任务可以执行此操作" });
    }
    const live = loginAdapter(task.assignedPlatform);
    if (!live.reconcile) {
      return reply.code(501).send({ error: "当前平台不支持自动对账" });
    }
    const result = await live.reconcile(task);
    if (!result) {
      return reply
        .code(409)
        .send({ error: "画布中尚未确认该任务的生成等待框" });
    }
    const updated = database.updateTask(id, {
      status: "generating",
      errorCode: null,
      errorMessage: null,
      remoteId: result.remoteId,
      remoteUrl: result.remoteUrl,
    });
    events.publish("task.updated", { taskId: id });
    return updated;
  });

  app.post("/api/tasks/:id/register-archive", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = database.getTask(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    const project = database.getProject(task.projectId);
    if (!project?.videoOutputRoot.trim()) {
      return reply.code(409).send({ error: "项目尚未设置视频素材目录" });
    }
    const body = z.object({ path: z.string().min(1) }).parse(request.body);
    const archiveRoot = resolve(project.videoOutputRoot);
    const path = resolve(body.path);
    const expectedRoot = task.scopeKind === "remake" && task.scopeCode
      ? resolve(archiveRoot, String(task.episodeNumber), `返工-${task.scopeCode}`)
      : resolve(archiveRoot, String(task.episodeNumber));
    const expectedPrefix = task.scopeKind === "remake" && task.scopeCode
      ? `${task.episodeNumber}-${task.scopeCode}-shot ${String(task.shotNumber).padStart(2, "0")}`
      : `${task.episodeNumber}-shot ${String(task.shotNumber).padStart(2, "0")}`;
    if (
      !path.startsWith(`${expectedRoot}${sep}`) ||
      !basename(path).startsWith(expectedPrefix) ||
      !/\.mp4$/i.test(path)
    ) {
      return reply.code(400).send({ error: "归档路径不符合当前项目、集数或 Shot 命名规则" });
    }
    const artifact = await inspectVideoFile(path);
    database.addArtifact(task.id, path, artifact.size, artifact.checksum);
    const updated = database.updateTask(task.id, {
      status: "awaiting_review",
      outputPath: path,
      errorCode: null,
      errorMessage: null,
    });
    events.publish("task.downloaded", { taskId: task.id, destination: path });
    return updated;
  });

  app.post("/api/platforms/:platform/login", async (request) => {
    const platform = z
      .enum(["jimeng", "xiaoyunque"])
      .parse((request.params as { platform: string }).platform);
    const query = z
      .object({
        projectId: z.string().uuid().optional(),
        jimengAccountId: z.enum(JIMENG_ACCOUNT_IDS).default("account1"),
        xiaoyunqueAccountId: z
          .enum(XIAOYUNQUE_ACCOUNT_IDS)
          .default("account1"),
      })
      .parse(request.query);
    await loginAdapter(platform).openLogin(
      query.projectId,
      platform === "jimeng"
        ? query.jimengAccountId
        : query.xiaoyunqueAccountId,
    );
    database.updatePlatform(platform, {
      status: "needs_login",
      message:
        `请在打开的独立浏览器中完成账号${
          (platform === "jimeng"
            ? query.jimengAccountId
            : query.xiaoyunqueAccountId) === "account2"
            ? "2"
            : "1"
        }登录`,
    });
    return { ok: true };
  });

  app.post("/api/platforms/xiaoyunque/canvas", async (request, reply) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        title: z.string().trim().max(50).optional(),
      })
      .parse(request.body);
    const project = database.getProject(body.projectId);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const live = loginAdapter("xiaoyunque");
    if (!live.createCanvas) {
      return reply.code(501).send({ error: "当前小云雀 CLI 不支持创建画布" });
    }
    const result = await live.createCanvas(body.title || project.name);
    const webUrl = result.web_url?.trim() ?? "";
    if (webUrl && /^https:\/\/xyq\.jianying\.com\//i.test(webUrl)) {
      database.updateProjectCanvases(project.id, { xiaoyunqueCanvasUrl: webUrl });
      events.publish("project.updated", { projectId: project.id });
    }
    return reply.code(201).send(result);
  });

  app.get("/api/platforms/:platform/inspect", async (request, reply) => {
    const platform = z
      .enum(["jimeng", "xiaoyunque"])
      .parse((request.params as { platform: string }).platform);
    const query = z
      .object({
        projectId: z.string().uuid().optional(),
        view: z.string().max(50).optional(),
        jimengAccountId: z.enum(JIMENG_ACCOUNT_IDS).default("account1"),
        xiaoyunqueAccountId: z
          .enum(XIAOYUNQUE_ACCOUNT_IDS)
          .default("account1"),
      })
      .parse(request.query);
    const live = loginAdapter(platform);
    if (!live.inspectUi) {
      return reply.code(501).send({ error: "平台不支持页面检查" });
    }
    const localActive = database.listTasks(
      `WHERE t.assigned_platform = ? AND t.status IN (?, ?, ?)${
        platform === "jimeng"
          ? " AND t.jimeng_account_id = ?"
          : " AND t.xiaoyunque_account_id = ?"
      }`,
      [
        platform,
        "submitting",
        "generating",
        "downloading",
        platform === "jimeng"
          ? query.jimengAccountId
          : query.xiaoyunqueAccountId,
      ],
    ).length;
    const session = await live.inspectCapacity(
      localActive,
      query.projectId,
      platform === "jimeng"
        ? query.jimengAccountId
        : query.xiaoyunqueAccountId,
    );
    database.updatePlatform(platform, session);
    events.publish("platform.updated", session);
    return live.inspectUi(
      query.projectId,
      query.view,
      platform === "jimeng"
        ? query.jimengAccountId
        : query.xiaoyunqueAccountId,
    );
  });

  app.patch("/api/platforms/:platform", async (request) => {
    const platform = z
      .enum(["jimeng", "xiaoyunque"])
      .parse((request.params as { platform: string }).platform);
    const body = z
      .object({ maxConcurrency: z.coerce.number().int().min(1).max(50) })
      .parse(request.body);
    const updated = database.updatePlatform(platform, body);
    events.publish("platform.updated", updated);
    return updated;
  });

  app.patch("/api/settings", async (request) => {
    const body = z
      .object({
        simulationMode: z.boolean().optional(),
        jimengBackend: z.enum(["canvas", "cli"]).optional(),
        xiaoyunqueBackend: z.enum(["canvas", "cli"]).optional(),
        retryLimit: z.coerce.number().int().min(0).max(10).optional(),
        contentSafetyRestrictedTerms: z.array(
          z.string().trim().min(1).max(200),
        ).max(1000).optional(),
        jimengAccount2Name: z.string().trim().min(1).max(40).optional(),
        jimengAccount2EnabledAt: z.string().datetime().nullable().optional(),
        xiaoyunqueAccount1Name: z.string().trim().min(1).max(40).optional(),
        xiaoyunqueAccount2Name: z.string().trim().min(1).max(40).optional(),
        xiaoyunqueAccount1ResetDay: z
          .number()
          .int()
          .min(1)
          .max(31)
          .nullable()
          .optional(),
        xiaoyunqueAccount2ResetDay: z
          .number()
          .int()
          .min(1)
          .max(31)
          .nullable()
          .optional(),
        xiaoyunqueAccount1ResetHour: z
          .number()
          .int()
          .min(0)
          .max(23)
          .optional(),
        xiaoyunqueAccount2ResetHour: z
          .number()
          .int()
          .min(0)
          .max(23)
          .optional(),
        jimengCanvasUrl: z
          .string()
          .trim()
          .refine(
            (value) =>
              value === "" ||
              /^https:\/\/jimeng\.jianying\.com\//i.test(value),
            "请输入即梦官网的画布链接",
          )
          .optional(),
      })
      .parse(request.body);
    for (const [key, value] of Object.entries(body)) {
      database.setSetting(key, value);
    }
    events.publish("settings.updated", body);
    return database.dashboard().settings;
  });

  app.post("/api/demo/seed", async () => {
    const root = join(APP_DATA_DIR, "示例项目");
    const project = database.seedDemo(root);
    const tasks = database.listTasks("WHERE t.project_id = ?", [project.id]);
    for (const task of tasks) {
      ensureProjectFolders(project, task.episodeNumber);
      const source = join(
        project.rootPath,
        `EP${String(task.episodeNumber).padStart(3, "0")}`,
        "storyboards",
        `SH${String(task.shotNumber).padStart(3, "0")}_demo.png`,
      );
      writeFileSync(
        source,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n+0AAAAASUVORK5CYII=",
          "base64",
        ),
      );
      database.addAsset(task.id, "primary", source, 0);
    }
    database.setSetting("simulationMode", true);
    events.publish("demo.seeded", { projectId: project.id });
    return dashboardWithCharacterRoles();
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ProjectFolderError || (error instanceof Error && (error as Error & { statusCode?: number }).statusCode === 409)) {
      return reply.code((error as Error & { statusCode?: number }).statusCode ?? 409).send({ error: error.message });
    }
    app.log.error(error);
    const status = error instanceof z.ZodError ? 400 : 500;
    reply.code(status).send({
      error:
        error instanceof z.ZodError
          ? error.issues.map((issue) => issue.message).join("；")
          : error instanceof Error
            ? error.message
            : "未知错误",
    });
  });

  return app;
}
