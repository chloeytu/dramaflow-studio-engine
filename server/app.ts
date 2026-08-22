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
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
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
  type StoryboardReferenceKind,
  type StoryboardShot,
} from "../shared/types.js";
import { API_ORIGINS, APP_DATA_DIR, TEMP_DIR } from "./config.js";
import { ContentSafetyPreflight } from "./content-safety-preflight.js";
import { DramaDatabase } from "./database.js";
import { events, type DramaEvent } from "./events.js";
import {
  chooseDirectoryMac,
  ensureProjectFolders,
  importAsset,
  inspectVideoFile,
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
import { collectScripts, sha256 } from "./writing/parser.js";
import type { Scheduler } from "./scheduler.js";
import type { PlatformAdapter } from "./platforms/types.js";
import type { AssetGenerator } from "./codex-asset-generator.js";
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
import { WritingAutomationCoordinator } from "./writing/automation.js";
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
import { SeriesDownloader } from "./series-downloader.js";
import { NovelDownloadCoordinator } from "./novel-downloader.js";
import { SeriesAnalysisCoordinator, discoverSeriesEpisodes } from "./series-analysis.js";
import { getLeleSettings, installLelePackage, updateLeleSettings } from "./lele-video-script.js";
import { ControlCenter } from "./control-center.js";
import { WorkCenter } from "./work-center.js";
import {
  createAssetTransferPackage,
  installAssetTransferPackage,
  inspectAssetTransferPackage,
} from "./asset-transfer.js";
import { ControlCommandExecutor } from "./control-executor.js";
import {
  autoEditRequestSchema,
  buildAutoEditPlan,
  listAutoEditPlans,
  writeAutoEditPlan,
} from "./auto-editing.js";
import {
  audioLicenseSummary,
  audioProviderStatuses,
  createEpisodeAudioPostJob,
  getAudioPostJob,
  getAudioPostSettings,
  listAudioPostJobs,
  markAudioPostPackaged,
  runAudioPostJob,
  updateAudioPostSettings,
} from "./audio-post-production.js";

const execFileAsync = promisify(execFile);

function videoPromptForStoryboardShot(shot: StoryboardShot) {
  const desiredLabel = storyboardReferenceSpec(shot).fieldLabel;
  const prompt = shot.sourceText.replace(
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
  roughCutCoordinator?: RoughCutCoordinator;
  subtitleEraseCoordinator?: SubtitleEraseCoordinator;
  controlCenter?: ControlCenter;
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
  roughCutCoordinator,
  subtitleEraseCoordinator,
  controlCenter,
}: AppDependencies) {
  const app = Fastify({ logger: true, bodyLimit: 50 * 1024 * 1024 });
  await app.register(cors, {
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
    origin(origin, callback) {
      if (!origin || API_ORIGINS.includes(origin)) callback(null, true);
      else callback(new Error("不允许的来源"), false);
    },
  });
  await app.register(multipart, {
    limits: { fileSize: 50 * 1024 * 1024, files: 100 },
  });
  const writing = new WritingService(database);
  const control = controlCenter ?? new ControlCenter(database);
  const workCenter = new WorkCenter(database.db);
  const controlExecutor = new ControlCommandExecutor(database, control, scheduler);
  const writingAutomation = new WritingAutomationCoordinator(database);
  writingAutomation.recoverInterruptedRuns();
  writingAutomation.recoverQueuedRuns();
  app.addHook("onClose", async () => writingAutomation.stopAll());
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
  const seriesDownloader = new SeriesDownloader();
  const novelDownloader = new NovelDownloadCoordinator(database);
  const seriesAnalysis = new SeriesAnalysisCoordinator(database);
  const contentPreflight = new ContentSafetyPreflight(database);
  app.addHook("onClose", async () => seriesDownloader.stopAll());
  app.addHook("onClose", async () => novelDownloader.stop());
  app.addHook("onClose", async () => seriesAnalysis.stop());

  app.get("/health", async () => ({
    ok: true,
    service: "DramaFlow Core",
    now: new Date().toISOString(),
  }));

  app.get("/api/dashboard", async () => database.dashboard());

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
      payload: z.record(z.string(), z.unknown()).default({}),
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
      status: z.enum(["open", "diagnosing", "awaiting_approval", "resolved", "ignored"]).optional(),
    }).parse(request.query ?? {});
    return control.listIncidents(query.status);
  });

  app.post("/api/control/incidents/record", async (request, reply) => {
    const body = z.object({
      idempotencyKey: z.string().min(1).max(500).optional(),
      projectId: z.string().uuid().nullable().optional(),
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

  app.get("/api/control/diagnosis-jobs", async (request) => {
    const query = z.object({
      status: z.enum(["queued", "running", "completed", "failed"]).optional(),
    }).parse(request.query ?? {});
    return control.listDiagnosisJobs(query.status);
  });

  app.post("/api/control/diagnosis-jobs/:id/claim", async (request) => {
    const { id } = request.params as { id: string };
    const body = z.object({
      claimedBy: z.string().min(1).max(200),
      leaseSeconds: z.coerce.number().int().min(120).max(1800).default(900),
    }).parse(request.body);
    return control.claimDiagnosisJob(id, body.claimedBy, body.leaseSeconds);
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

  app.get("/api/series-analysis/capabilities", async () => ({
    ...seriesAnalysis.capabilities(),
    defaultOutputDir: database.setting("seriesAnalysisLastOutputDir", join(homedir(), "Desktop", "漫剧剧本解析")),
  }));

  app.get("/api/series-analysis/lele-settings", async () => {
    const settings=getLeleSettings(database);
    return {baseUrl:settings.baseUrl,model:settings.model,prompt:settings.prompt,retryCount:settings.retryCount,configured:settings.configured};
  });

  app.post("/api/series-analysis/lele-install", async (request, reply) => {
    const {sourceDir}=z.object({sourceDir:z.string().trim().min(1).max(2_000).optional()}).parse(request.body??{});
    const result=installLelePackage(sourceDir); events.publish("series-analysis.lele-installed",result);
    return reply.send(result);
  });

  app.post("/api/series-analysis/lele-settings", async (request) => {
    const body=z.object({baseUrl:z.string().trim().min(1).max(2_000),model:z.string().trim().min(1).max(200).optional(),prompt:z.string().trim().min(80).max(100_000).optional(),retryCount:z.coerce.number().int().min(1).max(5).optional(),apiKey:z.string().trim().max(2_000).optional()}).parse(request.body);
    const settings=updateLeleSettings(database,body);
    return {baseUrl:settings.baseUrl,model:settings.model,prompt:settings.prompt,retryCount:settings.retryCount,configured:settings.configured};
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
      frameIntervalSeconds: z.coerce.number().int().min(2).max(30).default(5), analysisDepth: z.enum(["standard", "deep"]).default("deep"), engine:z.enum(["lele","evidence"]).default("lele"), whisperModelPath: z.string().trim().max(2_000).optional(), rightsConfirmed: z.literal(true),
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

  app.post("/api/projects", async (request, reply) => {
    const body = z
      .object({
        name: z.string().min(1),
        rootPath: z.string().min(1),
        visualStyle: z.enum(PROJECT_VISUAL_STYLES).default("modern"),
        visualStyleNotes: z.string().trim().max(2000).default(""),
      })
      .parse(request.body);
    ensureProjectFolders({
      rootPath: body.rootPath,
    });
    const project = database.createProject(body.name, body.rootPath, body.visualStyle, body.visualStyleNotes);
    events.publish("project.created", project);
    return reply.code(201).send(project);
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
    return { plans: listAutoEditPlans(id) };
  });

  app.post("/api/projects/:id/auto-edit-plans", async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = database.getProject(id);
    if (!project) return reply.code(404).send({ error: "项目不存在" });
    const body = autoEditRequestSchema.parse(request.body ?? {});
    const inferredAssets = [...chooseLatestDownloaded(database.listTasks(
      "WHERE t.project_id = ? AND (t.scope_id IS NULL OR scope.kind = 'formal')",
      [id],
    )).values()]
      .filter((task) => Boolean(task.outputPath))
      .sort((left, right) => left.episodeNumber - right.episodeNumber || left.shotNumber - right.shotNumber)
      .map((task) => ({
        path: task.outputPath!, kind: "video" as const,
        label: `EP${String(task.episodeNumber).padStart(3, "0")} SH${String(task.shotNumber).padStart(2, "0")}`,
        episodeNumber: task.episodeNumber, shotNumber: task.shotNumber,
        sourceTaskId: task.id, subtitleErased: false, manuallyEdited: false,
      }));
    const plan = buildAutoEditPlan(body, {
      projectId: project.id,
      projectName: project.name,
      inferredAssets,
    });
    const planPath = writeAutoEditPlan(plan);
    events.publish("auto-edit.plan-created", { projectId: id, planId: plan.id, planPath });
    return reply.code(201).send({ ...plan, planPath });
  });

  app.get("/api/projects/:id/audio-post", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    return {
      settings: getAudioPostSettings(id),
      providers: await audioProviderStatuses(id),
      jobs: listAudioPostJobs(id),
      licenseSummary: audioLicenseSummary(),
    };
  });

  app.patch("/api/projects/:id/audio-post/settings", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    const body = z.object({
      enabled: z.boolean().optional(),
      autoStartAfterEpisodeCut: z.boolean().optional(),
      generateVoiceover: z.boolean().optional(),
      generateMusic: z.boolean().optional(),
      generateSoundEffects: z.boolean().optional(),
      ttsEndpoint: z.string().url().max(500).optional(),
      musicEndpoint: z.string().url().max(500).optional(),
      foleyEndpoint: z.union([z.literal(""), z.string().url().max(500)]).optional(),
    }).parse(request.body ?? {});
    const settings = updateAudioPostSettings(id, body);
    events.publish("audio-post.settings", { projectId: id });
    return settings;
  });

  app.post("/api/rough-cuts/:batchId/audio-post/:episodeNumber", async (request, reply) => {
    const { batchId, episodeNumber: rawEpisode } = request.params as { batchId: string; episodeNumber: string };
    const episodeNumber = z.coerce.number().int().positive().parse(rawEpisode);
    const batch = database.getRoughCutBatch(batchId);
    if (!batch) return reply.code(404).send({ error: "粗剪批次不存在" });
    const project = database.getProject(batch.projectId);
    if (!project || !batch.manifestPath || !existsSync(batch.manifestPath)) {
      return reply.code(409).send({ error: "粗剪清单尚未生成" });
    }
    const manifest = JSON.parse(readFileSync(batch.manifestPath, "utf8"));
    const job = createEpisodeAudioPostJob({ database, projectId: project.id, projectName: project.name,
      batch, manifest, episodeNumber });
    if (!job) return reply.code(409).send({ error: "声音后期未启用或该集尚未完整剪好" });
    events.publish("audio-post.planned", { projectId: project.id, batchId, episodeNumber, jobId: job.id });
    return reply.code(201).send(job);
  });

  app.post("/api/audio-post/jobs/:jobId/run", async (request, reply) => {
    const { jobId } = request.params as { jobId: string };
    if (!getAudioPostJob(jobId)) return reply.code(404).send({ error: "声音封装任务不存在" });
    const job = await runAudioPostJob(jobId);
    events.publish("audio-post.updated", { projectId: job.projectId, jobId: job.id, status: job.status });
    return job;
  });

  app.post("/api/audio-post/jobs/:jobId/package", async (request, reply) => {
    const { jobId } = request.params as { jobId: string };
    const job = getAudioPostJob(jobId);
    if (!job) return reply.code(404).send({ error: "声音封装任务不存在" });
    if (job.status !== "ready_to_package" && job.status !== "packaged") {
      return reply.code(409).send({ error: "配音、音乐或音效尚未全部生成" });
    }
    if (!roughCutCoordinator) return reply.code(503).send({ error: "自动粗剪协调器未启动" });
    const batch = database.getRoughCutBatch(job.roughCutBatchId);
    if (!batch) return reply.code(404).send({ error: "关联粗剪批次不存在" });
    await roughCutCoordinator.rebuild(batch.projectId, batch.batchStart, { forceInstall: true });
    const updated = markAudioPostPackaged(jobId);
    events.publish("audio-post.packaged", { projectId: updated.projectId, jobId: updated.id });
    return updated;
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
    const draftRoot = body.draftRoot ?? (current.draftRoot || defaultRoughCutDraftRoot());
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
      episodeNumbers: z.array(z.number().int().positive()).max(10).optional(),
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
    const body = z.object({ overrides: z.array(z.object({
      taskId: z.string().uuid(), sourceChecksum: z.string().regex(/^[a-f0-9]{64}$/i),
      keepStartSec: z.number().min(0), keepEndSec: z.number().positive(),
      reason: z.string().trim().min(1).max(500),
    })).min(1).max(200) }).parse(request.body);
    const saved = body.overrides.map((item) => database.putRoughCutTrimOverride(item));
    const result = roughCutCoordinator
      ? await roughCutCoordinator.rebuild(batch.projectId, batch.batchStart)
      : batch;
    return { saved, batch: result };
  });

  app.post("/api/rough-cuts/:batchId/axis-overrides", async (request, reply) => {
    const { batchId } = request.params as { batchId: string };
    const batch = database.getRoughCutBatch(batchId);
    if (!batch) return reply.code(404).send({ error: "粗剪批次不存在" });
    const correctionSchema = z.object({
      sourceStartSec: z.number().min(0),
      sourceEndSec: z.number().positive(),
      mirrorHorizontal: z.literal(true),
      reason: z.string().trim().min(1).max(500),
      confidence: z.number().min(0.8).max(1),
      reviewedBy: z.enum(["codex_desktop", "manual"]),
      verifiedAt: z.string().datetime(),
    }).refine((value) => value.sourceEndSec > value.sourceStartSec, {
      message: "越轴镜像结束时间必须晚于开始时间",
    });
    const body = z.object({ overrides: z.array(z.object({
      taskId: z.string().uuid(),
      sourceChecksum: z.string().regex(/^[a-f0-9]{64}$/i),
      corrections: z.array(correctionSchema).min(1).max(50),
      reviewNote: z.string().trim().max(1000).default(""),
    })).min(1).max(200) }).parse(request.body);
    const currentItems = database.listRoughCutItems(batch.id);
    for (const item of body.overrides) {
      const current = currentItems.find((candidate) =>
        candidate.taskId === item.taskId && candidate.checksum === item.sourceChecksum);
      if (!current) return reply.code(400).send({ error: "越轴修正必须对应当前粗剪批次正在使用的素材版本" });
      try {
        buildRoughCutEditSegments(current.keepStartSec, current.keepEndSec, item.corrections, 30);
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    const saved = body.overrides.map((item) => database.putRoughCutAxisOverride(item));
    const result = roughCutCoordinator
      ? await roughCutCoordinator.rebuild(batch.projectId, batch.batchStart)
      : batch;
    return { saved, batch: result };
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

  app.get("/api/writing/projects/:projectId/ai-usage", async (request) => {
    const { projectId } = request.params as { projectId: string };
    return writing.aiUsage(z.string().uuid().parse(projectId));
  });

  app.post("/api/writing/projects/:projectId/delivery-package/import-path", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = z.object({ path: z.string().trim().min(1), rebindProject: z.boolean().optional() }).parse(request.body);
    const result = writing.importDeliveryPackage(z.string().uuid().parse(projectId), body.path, { rebindProject: body.rebindProject });
    events.publish("writing.delivery_package.imported", {
      projectId,
      count: result.imported.length,
    });
    return reply.code(201).send(result);
  });

  app.patch("/api/writing/projects/:projectId/config", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const body = z
      .object({
        seasonNumber: z.coerce.number().int().positive().optional(),
        seasonEpisodeCount: z.coerce.number().int().min(1).max(500).optional(),
        sourceChapterStart: z.coerce.number().int().positive().optional(),
        sourceChapterEnd: z.coerce.number().int().positive().optional(),
        seasonTotalSec: z.coerce.number().int().positive().optional(),
        frozenThroughEpisode: z.coerce.number().int().min(0).optional(),
        batchSize: z.coerce.number().int().min(1).max(20).optional(),
        minNewEpisodeSec: z.coerce.number().int().positive().optional(),
        maxNewEpisodeSec: z.coerce.number().int().positive().optional(),
        format: z.string().trim().min(1).optional(),
        genreMode: z.string().trim().min(1).optional(),
        theme: z.string().trim().min(1).optional(),
        sourceFidelityMode: z.enum(["close", "balanced", "free"]).optional(),
        targetChaptersPerEpisode: z.coerce.number().min(1).max(4).optional(),
        maxChaptersPerEpisode: z.coerce.number().int().min(1).max(4).optional(),
        discoveryChapterStart: z.coerce.number().int().positive().optional(),
        discoveryChapterEnd: z.coerce.number().int().positive().optional(),
        selectedSourceEnd: z.union([z.coerce.number().int().positive(), z.null()]).optional(),
        excludedChapterRanges: z.array(z.object({ start: z.number().int().positive(), end: z.number().int().positive() })).optional(),
        priorSeasonPolicy: z.enum(["inherit", "identity_only", "none"]).optional(),
        targetEpisodeSec: z.coerce.number().int().positive().optional(),
        actionGranularity: z.enum(["light", "shootable_medium", "director_detailed"]).optional(),
        ensemblePolicy: z.enum(["per_episode", "conflict_arc_continuous", "three_of_five"]).optional(),
        majorConflictArcMinEpisodes: z.coerce.number().int().min(1).max(10).optional(),
        majorConflictArcMaxEpisodes: z.coerce.number().int().min(1).max(10).optional(),
        sidePlotPolicy: z.enum(["preserve_all", "mainline_full_side_selective", "strong_events_only"]).optional(),
        contractRevision: z.enum(["toonflow-hybrid-v3", "dramaflow-season-v4"]).optional(),
      })
      .refine(
        (value) =>
          value.sourceChapterStart == null ||
          value.sourceChapterEnd == null ||
          value.sourceChapterEnd >= value.sourceChapterStart,
        "原著结束章不能早于开始章",
      )
      .refine(
        (value) =>
          value.minNewEpisodeSec == null ||
          value.maxNewEpisodeSec == null ||
          value.maxNewEpisodeSec >= value.minNewEpisodeSec,
        "单集最长时长不能小于最短时长",
      )
      .refine(
        (value) => value.batchSize == null || value.batchSize === 5,
        "冲突驱动改编 V3 固定为每批 5 集",
      )
      .refine(
        (value) =>
          value.targetChaptersPerEpisode == null ||
          value.maxChaptersPerEpisode == null ||
          value.targetChaptersPerEpisode <= value.maxChaptersPerEpisode,
        "目标章节密度不能高于单集章节上限",
      )
      .refine((value) => value.discoveryChapterStart == null || value.discoveryChapterEnd == null || value.discoveryChapterEnd >= value.discoveryChapterStart, "发现范围结束章不能早于开始章")
      .refine((value) => value.majorConflictArcMinEpisodes == null || value.majorConflictArcMaxEpisodes == null || value.majorConflictArcMaxEpisodes >= value.majorConflictArcMinEpisodes, "主要冲突弧最长集数不能小于最短集数")
      .parse(request.body);
    return writing.saveConfig(z.string().uuid().parse(projectId), body);
  });

  app.post("/api/writing/projects/:projectId/source/import-path", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const body = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    const result = writing.importNovel(z.string().uuid().parse(projectId), body.path);
    events.publish("writing.source.imported", { projectId, documentId: result.document.id });
    return result;
  });

  app.post("/api/writing/projects/:projectId/source-scope/:artifactId/select", async (request) => {
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    const body = z.object({ candidateId: z.enum(["conservative", "balanced", "expansive"]), note: z.string().trim().max(5000).optional() }).parse(request.body);
    const result = writing.selectSourceScope(z.string().uuid().parse(projectId), artifactId, body.candidateId, body.note);
    events.publish("writing.source_scope.selected", { projectId, artifactId, candidateId: body.candidateId, endChapter: result.config.selectedSourceEnd });
    return result;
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
    try {
      const result = writing.confirmProjectAssetExtraction(projectId, runId);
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
    if (!database.getProject(id)) return reply.code(404).send({ error: "项目不存在" });
    return database.refreshProjectAssetPlan(id) ?? {
      plan: null,
      definitions: [],
      variants: [],
      occurrences: [],
    };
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
    const directory = join(project.rootPath, "assets", "identity-references");
    mkdirSync(directory, { recursive: true });
    const extension = /\.(png|jpe?g|webp)$/i.exec(part.filename)?.[1]?.toLowerCase() ?? "png";
    const safeName = definition.canonicalName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-");
    const destination = join(directory, `${safeName}_${variant.variantCode}_${randomUUID().slice(0, 8)}.${extension}`);
    const temp = join(TEMP_DIR, `${randomUUID()}-${basename(part.filename)}`);
    mkdirSync(TEMP_DIR, { recursive: true });
    await pipeline(part.file, createWriteStream(temp));
    try {
      renameSync(temp, destination);
      const updated = database.setProjectAssetReference(variantId, destination);
      events.publish("project.asset.reference.updated", { projectId: variant.projectId, variantId, path: destination });
      return updated;
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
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
      variantIds: z.array(z.string().uuid()).optional(),
      provider: z.enum(["auto", "codex", "grsai"]).default("auto"),
    }).parse(request.body ?? {});
    if (body.provider === "grsai" && !readGrsaiApiKey()) {
      return reply.code(400).send({ error: "尚未配置 GRS AI API Key" });
    }
    const requested = database.listProjectAssetVariants(id)
      .filter((variant) => variant.status !== "archived")
      .filter((variant) => !body.variantIds?.length || body.variantIds.includes(variant.id));
    const allVariants = database.listProjectAssetVariants(id)
      .filter((variant) => variant.status !== "archived");
    const definitions = database.listProjectAssetDefinitions(id)
      .filter((definition) => definition.status !== "archived");
    const blocked = requested.filter((variant) => {
      const definition = definitions.find((item) => item.id === variant.assetId);
      const agePrefix = /^(A(?:18|28))-/.exec(variant.variantCode)?.[1];
      if (!["Chloey", "Mika"].includes(definition?.canonicalName ?? "") || !agePrefix) return false;
      return !allVariants.some((candidate) =>
        candidate.assetId === variant.assetId &&
        candidate.variantCode.startsWith(`${agePrefix}-`) &&
        Boolean(candidate.referencePath),
      );
    });
    const blockedIds = new Set(blocked.map((item) => item.id));
    const slotIds = requested
      .filter((variant) => !blockedIds.has(variant.id) && variant.sourceSlotId)
      .map((variant) => variant.sourceSlotId!);
    const count = slotIds.length
      ? assetGenerator.enqueueProjectAssets(id, slotIds, body.provider)
      : 0;
    events.publish("project.assets.generation.queued", { projectId: id, count, blockedCount: blocked.length });
    return {
      count,
      blocked: blocked.map((variant) => ({ variantId: variant.id, variantCode: variant.variantCode, reason: "缺少该年龄阶段身份参考图" })),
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
    return writing.artifactContent(z.string().uuid().parse(projectId), artifactId);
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
    const textFiles = ((artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [])
      .map((item) => item.path)
      .filter((path): path is string => Boolean(path && existsSync(path)));
    const selected = body.episode == null
      ? textFiles[0]
      : textFiles.find((path) => Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0) === body.episode);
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
    const selected = ((artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [])
      .map((item) => item.path)
      .filter((path): path is string => Boolean(path && existsSync(path)))
      .find((path) => Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0) === query.episode);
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
        sourceBreakdownArtifactId: z.string().uuid().optional(),
        shotCountTargets: z.array(z.object({
          episode: z.coerce.number().int().min(1).max(999),
          shotCount: z.coerce.number().int().min(1),
        })).min(1).max(5).optional(),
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

  app.post("/api/writing/runs/:runId/callback", async (request) => {
    const { runId } = request.params as { runId: string };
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

  app.post("/api/writing/runs/:runId/episodes/:episode/callback", async (request) => {
    const { runId, episode } = request.params as { runId: string; episode: string };
    const body = z.object({
      schemaVersion: z.literal("1.0"), runId: z.string().uuid(), manifestId: z.string().min(1),
      projectId: z.string().uuid(), artifactType: z.literal("episode-script"), artifactId: z.string().min(1),
      version: z.coerce.number().int().positive(), status: z.literal("awaiting_human"),
      jsonPath: z.string().trim().min(1), markdownPath: z.string().trim().min(1), textPath: z.string().trim().min(1),
      jsonSha256: z.string().regex(/^[a-f\d]{64}$/), markdownSha256: z.string().regex(/^[a-f\d]{64}$/),
      textSha256: z.string().regex(/^[a-f\d]{64}$/),
      telemetry: z.object({
        provider: z.string().trim().min(1).max(100).optional(),
        pricingProfile: z.string().trim().min(1).max(100).optional(),
        calls: z.array(z.object({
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
          usage: z.object({
            input_tokens: z.number().int().nonnegative().optional(),
            output_tokens: z.number().int().nonnegative().optional(),
            total_tokens: z.number().int().nonnegative().optional(),
            input_tokens_details: z.object({
              cached_tokens: z.number().int().nonnegative().optional(),
              cache_write_tokens: z.number().int().nonnegative().optional(),
            }).passthrough().optional(),
            output_tokens_details: z.object({
              reasoning_tokens: z.number().int().nonnegative().optional(),
            }).passthrough().optional(),
          }).passthrough().optional(),
        })).max(20),
      }).optional(),
    }).parse(request.body);
    const callbackToken = z.string().min(20).parse(request.headers["x-dramaflow-callback-token"]);
    const result = writing.episodeCallback(runId, z.coerce.number().int().min(1).max(100).parse(episode), body, callbackToken);
    if (result.assembled) {
      const downstreamRuns = "downstreamRuns" in result ? result.downstreamRuns ?? [] : [];
      for (const downstream of downstreamRuns) {
        try {
          writingAutomation.launch(downstream.id);
        } catch {
          // The accepted batch remains authoritative; a review launch can be
          // resumed independently without regenerating the five scripts.
        }
      }
    }
    events.publish("writing.episode.completed", { runId, episode: Number(episode), assembled: result.assembled });
    return result;
  });

  app.patch("/api/writing/runs/:runId/progress", async (request) => {
    const { runId } = request.params as { runId: string };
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

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/approve", async (request) => {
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

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/codex-verify", async (request) => {
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    const body = z.object({ evidence: z.string().trim().min(20).max(20_000) }).parse(request.body);
    const artifact = writing.verifyForProvisionalChain(
      z.string().uuid().parse(projectId),
      artifactId,
      body.evidence,
    );
    events.publish("writing.artifact.codex_verified", { projectId, artifactId });
    return artifact;
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/manual-revision", async (request, reply) => {
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    const body = z.object({
      scripts: z.array(z.object({
        episode: z.number().int().min(1).max(100),
        text: z.string().min(1).max(100_000),
        baseSha256: z.string().regex(/^[a-f\d]{64}$/).optional(),
        title: z.string().trim().min(1).optional(),
        sourceBeatIds: z.array(z.string().trim().min(1)).optional(),
        sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1).optional(),
        sourceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1).optional(),
        appliedAdaptationDecisionIds: z.array(z.string().regex(/^SAD-U\d{2}-\d{2}$/)).optional(),
        previousHookPayoff: z.object({ hookId: z.string().min(1), payoff: z.string().min(1) }).optional(),
        coreEvent: z.string().trim().min(1).optional(),
        emotionalExplosion: z.string().trim().min(1).optional(),
        endHook: z.object({
          hookId: z.string().min(1),
          visibleObjectOrAction: z.string().min(1),
          question: z.string().min(1),
        }).optional(),
        nextEpisodeObligation: z.string().trim().min(1).optional(),
      })).length(5),
      batch: z.object({
        batchStoryCore: z.string().trim().min(1),
        coreConflict: z.string().trim().min(1),
        emotionalHook: z.string().trim().min(1),
        ledgerDelta: z.array(z.unknown()),
        continuityDelta: z.array(z.unknown()),
        hookPayoffAudit: z.array(z.unknown()).optional(),
        personaVoiceAudit: z.array(z.unknown()).optional(),
        causalityAudit: z.array(z.unknown()).optional(),
        adaptationExecutionAudit: z.array(z.unknown()).optional(),
      }).optional(),
      inputArtifactIds: z.array(z.string().uuid()).min(1).optional(),
      startReviews: z.boolean().optional(),
      reviewMarkdown: z.string().min(1).max(500_000).optional(),
      note: z.string().trim().max(5000).optional(),
    }).parse(request.body);
    const result = writing.manualReviseEpisodeBatch(
      z.string().uuid().parse(projectId),
      artifactId,
      body.scripts,
      body.note,
      {
        batch: body.batch,
        inputArtifactIds: body.inputArtifactIds,
        startReviews: body.startReviews,
        reviewMarkdown: body.reviewMarkdown,
      },
    );
    events.publish("writing.artifact.manually_revised", { projectId, artifactId: result.artifact.id });
    return reply.code(201).send(result);
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/manual-structured-revision", async (request, reply) => {
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    const body = z.object({
      data: z.unknown(),
      note: z.string().trim().max(5000).optional(),
    }).parse(request.body);
    const result = writing.manualReviseStructuredArtifact(
      z.string().uuid().parse(projectId),
      artifactId,
      body.data,
      body.note,
    );
    events.publish("writing.artifact.manually_revised", { projectId, artifactId: result.artifact.id });
    return reply.code(201).send(result);
  });

  app.post("/api/writing/projects/:projectId/legacy-cutover", async (request) => {
    const { projectId } = request.params as { projectId: string };
    const body = z.object({
      preserveArtifactIds: z.array(z.string().uuid()).optional(),
      bridgeArtifactId: z.string().uuid().optional(),
      boundaryEpisode: z.number().int().min(36).max(100),
      reason: z.string().trim().min(1).max(5000),
    }).parse(request.body);
    const result = writing.legacyCutover(z.string().uuid().parse(projectId), body);
    events.publish("writing.lineage.legacy_cutover", {
      projectId,
      boundaryEpisode: body.boundaryEpisode,
      bridgeArtifactId: body.bridgeArtifactId ?? null,
    });
    return result;
  });

  app.post("/api/writing/projects/:projectId/artifacts/:artifactId/request-changes", async (request) => {
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    const body = z.object({ note: z.string().trim().min(1).max(5000) }).parse(request.body);
    const artifact = writing.requestChanges(z.string().uuid().parse(projectId), artifactId, body.note);
    events.publish("writing.artifact.changes_requested", { projectId, artifactId });
    return artifact;
  });

  app.post("/api/writing/projects/:projectId/canon-overrides", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = z
      .object({
        decisions: z
          .array(
            z.object({
              conflictId: z.string().trim().min(1),
              decision: z.string().trim().min(1),
              evidence: z.string().trim().min(1).optional(),
            }),
          )
          .min(1),
        note: z.string().trim().max(5000).optional(),
      })
      .parse(request.body);
    const artifact = writing.createCanonOverride(
      z.string().uuid().parse(projectId),
      body.decisions,
      body.note,
    );
    events.publish("writing.canon_override.created", {
      projectId,
      artifactId: artifact.id,
    });
    return reply.code(201).send(artifact);
  });

  app.post("/api/writing/projects/:projectId/export", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = z
      .object({ artifactIds: z.array(z.string().uuid()).optional() })
      .parse(request.body ?? {});
    const result = writing.exportApproved(z.string().uuid().parse(projectId), body.artifactIds);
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
    let scope = database.createRemakeStoryboardScope({
      projectId: project.id,
      episodeNumber,
      sourceScriptPath: tempScriptPath,
      sourceScriptSha256: scriptChecksum,
      breakdownPath: tempBreakdownPath,
      breakdownSha256: breakdownChecksum,
      breakdownMode: mode,
      shotCount: parsed.length,
      status: "ready",
      preview: {
        directStoryboardImport: true,
        originalFilename: filename,
        sourceEpisodeNumber,
        targetEpisodeNumber: episodeNumber,
      },
    });
    try {
      const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
      const sourceRoot = join(project.rootPath, episode, "remakes", scope.code, "sources");
      mkdirSync(sourceRoot, { recursive: true });
      const scriptPath = join(sourceRoot, "source-script.txt");
      const breakdownPath = join(sourceRoot, `breakdown${extname(filename).toLowerCase() || ".txt"}`);
      copyFileSync(tempScriptPath, scriptPath);
      copyFileSync(tempBreakdownPath, breakdownPath);
      scope = database.updateStoryboardScope(scope.id, {
        sourceScriptPath: scriptPath,
        breakdownPath,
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
    const slots = database.listStoryboardAssetSlots(project.id, episodeNumber, scope.id);
    const assetQueuePath = writeAssetGenerationQueue(
      project,
      episodeNumber,
      slots,
      shots,
    );
    events.publish("storyboards.imported", {
      projectId: project.id,
      episodeNumber,
      shotCount: shots.length,
      scopeId: scope.id,
    });
    return {
      scope,
      scopeId: scope.id,
      displayVersion: scope.version + 1,
      shotCount: shots.length,
      assetCount: slots.length,
      pendingAssetCount: slots.filter((slot) => slot.state === "needs_generation").length,
      assetQueuePath,
      shots,
      slots,
    };
  };

  app.post("/api/storyboards/import", async (request, reply) => {
    const query = z.object({
      projectId: z.string().uuid(),
      episodeNumber: z.coerce.number().int().positive(),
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
    );
  });

  app.post("/api/storyboards/import-batch", async (request, reply) => {
    const { projectId } = z.object({ projectId: z.string().uuid() }).parse(request.query);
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
        );
        return {
          index,
          filename: upload.filename,
          episodeNumber,
          ok: true as const,
          scopeId: result.scopeId,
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
    return {
      total: results.length,
      importedCount,
      failedCount: results.length - importedCount,
      results,
    };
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
      if (/反面场景.*必须先完成.*正面场景图/.test(message)) {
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
        slotIds: z.array(z.string().uuid()).optional(),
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
    if (body.scopeId && queuedSlotIds.length) {
      const mismatched = queuedSlotIds.some((id) => {
        const slot = database.getStoryboardAssetSlot(id);
        return !slot || slot.projectId !== body.projectId || slot.episodeNumber !== body.episodeNumber || slot.scopeId !== requestedScope.id;
      });
      if (mismatched) return reply.code(400).send({ error: "资产框不属于当前故事板范围" });
    }
    let count: number;
    try {
      count = assetGenerator.enqueue(
        body.projectId,
        body.episodeNumber,
        queuedSlotIds,
        body.provider,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/反面场景.*必须先完成.*正面场景图/.test(message)) {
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
          : `已交给本机 Codex 排队生成 ${count} 张资产图${reservedCount ? `；另有 ${reservedCount} 张等待前序集自动回填` : ""}；网络失败时自动切换 GRS AI`,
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
        whisperModelPath: z.string().trim().max(2000).optional(),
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
    return database.dashboard();
  });

  app.setErrorHandler((error, _request, reply) => {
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
