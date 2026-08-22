import {
  existsSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import type { WritingRun } from "../shared/types.js";
import type { AssetGenerator } from "./codex-asset-generator.js";
import type { DramaDatabase } from "./database.js";
import { events, type DramaEvent } from "./events.js";
import type { GrsaiStoryboardGenerator } from "./grsai-storyboard-generator.js";
import { readGrsaiApiKey } from "./grsai-storyboard-generator.js";
import {
  orderStoryboardReferencesForShot,
  sceneFrontCounterpart,
  sceneViewRole,
  selectStoryboardReferences,
  writeAssetGenerationQueue,
  writeStoryboardPrompt,
} from "./storyboards.js";

const STALLED_BREAKDOWN_MS = 15 * 60 * 1000;
const CODEX_BIN = process.env.CODEX_BIN || "/Applications/ChatGPT.app/Contents/Resources/codex";

function scopeEpisodeCount(scopeKey: string) {
  const match = scopeKey.match(/EP(\d+)-(\d+)/i);
  if (!match) return 0;
  return Math.max(0, Number(match[2]) - Number(match[1]) + 1);
}

function episodeGroup(episodeNumber: number, groupSize: number) {
  const start = Math.floor((episodeNumber - 1) / groupSize) * groupSize + 1;
  return `${start}-${start + groupSize - 1}`;
}

export function nextArchivePath(
  directory: string,
  episodeNumber: number,
  version: number,
  breakdownMode: "15s" | "30s",
  content: Uint8Array,
) {
  const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
  const suffix = breakdownMode === "30s" ? "Seedance2.5-30秒拆镜提示词" : "拆镜提示词";
  const first = join(directory, `${episode}-${suffix}.txt`);
  if (!existsSync(first)) return first;
  const matches = (path: string) => readFileSync(path).equals(Buffer.from(content));
  if (matches(first)) return first;
  for (let copy = 2; copy <= 999; copy += 1) {
    const candidate = join(
      directory,
      `${episode}-${suffix}-v${String(copy).padStart(2, "0")}.txt`,
    );
    if (existsSync(candidate) && matches(candidate)) return candidate;
  }
  for (let copy = Math.max(2, version); copy <= 999; copy += 1) {
    const candidate = join(
      directory,
      `${episode}-${suffix}-v${String(copy).padStart(2, "0")}.txt`,
    );
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error(`${episode} 拆镜提示词归档版本号已用完`);
}

export class StoryboardAutomationCoordinator {
  private started = false;

  constructor(
    private readonly database: DramaDatabase,
    private readonly assetGenerator: AssetGenerator,
    private readonly storyboardGenerator: GrsaiStoryboardGenerator,
  ) {}

  start() {
    if (this.started) return;
    this.started = true;
    events.on("event", this.onEvent);
    queueMicrotask(() => this.resumeEnabledProjects());
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    events.off("event", this.onEvent);
  }

  private readonly onEvent = (event: DramaEvent) => {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === "storyboard.asset.generated" || event.type === "storyboard.asset.updated") {
      const slot = typeof payload.slotId === "string"
        ? this.database.getStoryboardAssetSlot(payload.slotId)
        : null;
      if (slot) this.advanceEpisode(slot.projectId, slot.episodeNumber, false, slot.scopeId);
      return;
    }
    if (event.type === "storyboard.shot.generated") {
      const shot = typeof payload.shotId === "string"
        ? this.database.getStoryboardShot(payload.shotId)
        : null;
      if (!shot) return;
      const shots = this.database.listStoryboardShots(
        shot.projectId,
        shot.episodeNumber,
        shot.scopeId,
      );
      if (shots.length && shots.every((item) => item.status === "generated" || item.status === "skipped")) {
        const scope = this.database.getStoryboardScope(shot.scopeId);
        if (scope?.kind === "remake") this.database.updateStoryboardScope(scope.id, { status: "completed" });
        events.publish("storyboard.automation.episode.completed", {
          projectId: shot.projectId,
          episodeNumber: shot.episodeNumber,
        });
      }
    }
  };

  resumeEnabledProjects() {
    for (const settings of this.database.listStoryboardAutomationSettings()) {
      if (!settings.enabled) continue;
      void this.launchQueuedBreakdownRuns(settings.projectId);
      const scopes = this.database.listStoryboardScopes(settings.projectId)
        .filter((scope) => !["draft", "validation_failed", "archived"].includes(scope.status));
      for (const scope of scopes) {
        if (!this.database.listStoryboardShots(settings.projectId, scope.episodeNumber, scope.id).length) continue;
        this.advanceEpisode(settings.projectId, scope.episodeNumber, true, scope.id);
      }
    }
  }

  private async launchCodexRun(run: WritingRun) {
    const project = this.database.getProject(run.projectId);
    if (!project) throw new Error("拆镜任务所属项目不存在");
    if (!run.codexDeepLink) throw new Error("拆镜任务缺少 Codex 执行提示词");
    const prompt = new URL(run.codexDeepLink).searchParams.get("prompt")?.trim();
    if (!prompt) throw new Error("拆镜任务的 Codex 提示词为空");
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      parameters?: { codexModelRoute?: { model?: string; reasoningEffort?: string } };
    };
    const route = manifest.parameters?.codexModelRoute ?? {};
    const directPrompt =
      `${prompt}\n` +
      "这是后台自动化任务：直接执行，不要提问、不要等待人工输入、不要打开新的 Codex 页面。" +
      "最终 callback 前必须同时预跑技能校验器与 DramaFlow 的生产导入校验。" +
      "如果 progress 或 callback 请求因 127.0.0.1 连接拒绝、重置或超时失败，不得退出；" +
      "保留已校验产物并每 5 秒重试，最长 5 分钟，服务恢复后继续原 callback，禁止重复生成。";
    const logPath = join(dirname(run.manifestPath), "codex-background.log");
    const logFd = openSync(logPath, "a");
    const child = spawn(
      CODEX_BIN,
      [
        "exec",
        "--dangerously-bypass-approvals-and-sandbox",
        "--dangerously-bypass-hook-trust",
        "--skip-git-repo-check",
        "--json",
        ...(route.model ? ["--model", route.model] : []),
        ...(route.reasoningEffort
          ? ["--config", `model_reasoning_effort="${route.reasoningEffort}"`]
          : []),
        "-C",
        project.rootPath,
        directPrompt,
      ],
      {
        cwd: project.rootPath,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => {
        closeSync(logFd);
        resolve();
      });
      child.once("error", (error) => {
        closeSync(logFd);
        reject(error);
      });
    });
    child.once("exit", (code, signal) => {
      const latest = this.database.getWritingRun(run.id);
      if (!latest || latest.outputArtifactId || !["running", "validating"].includes(latest.status)) return;
      const reason = code === 0
        ? `Codex 后台任务已退出但没有回填拆镜；详情见 ${logPath}`
        : `Codex 后台任务异常退出（${signal ? `信号 ${signal}` : `退出码 ${code ?? "未知"}`}）；详情见 ${logPath}`;
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: reason,
        progressMessage: "Codex 后台拆镜任务已中断",
        heartbeatAt: new Date().toISOString(),
      });
      events.publish("storyboard.automation.blocked", {
        projectId: run.projectId,
        runId: run.id,
        reason,
      });
    });
    child.unref();
  }

  async launchQueuedBreakdownRuns(projectId: string, runIds?: string[]) {
    const requestedIds = runIds ? new Set(runIds) : null;
    const runs = this.database.listWritingRuns(projectId).filter((run) =>
      run.stage === "shot_breakdown" &&
      run.status === "queued" &&
      Boolean(run.codexDeepLink) &&
      (!requestedIds || requestedIds.has(run.id))
    );
    const launched: string[] = [];
    for (const run of runs) {
      this.database.updateWritingRun(run.id, {
        status: "running",
        errorMessage: null,
        progressCurrent: 0,
        progressTotal: scopeEpisodeCount(run.scopeKey),
        progressMessage: "正在启动 Codex 后台拆镜任务",
        heartbeatAt: new Date().toISOString(),
      });
      try {
        await this.launchCodexRun(run);
        this.database.updateWritingRun(run.id, {
          progressMessage: "Codex 已在后台执行拆镜",
          heartbeatAt: new Date().toISOString(),
        });
        launched.push(run.id);
        events.publish("storyboard.automation.breakdown.started", {
          projectId,
          runId: run.id,
          scopeKey: run.scopeKey,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "无法启动 Codex 后台拆镜任务";
        this.database.updateWritingRun(run.id, {
          status: "queued",
          errorMessage: reason,
          progressMessage: "Codex 后台拆镜任务未能启动",
          heartbeatAt: new Date().toISOString(),
        });
        events.publish("storyboard.automation.blocked", {
          projectId,
          runId: run.id,
          reason,
        });
      }
    }
    return launched;
  }

  async reopenStalledBreakdownRun(projectId: string, runId: string) {
    const run = this.database.getWritingRun(runId);
    if (!run || run.projectId !== projectId || run.stage !== "shot_breakdown") {
      throw new Error("拆镜任务不存在");
    }
    if (!["running", "validating"].includes(run.status) || !run.codexDeepLink) {
      throw new Error("当前拆镜任务不需要恢复");
    }
    const lastActivity = Date.parse(run.heartbeatAt ?? run.updatedAt);
    if (Number.isFinite(lastActivity) && Date.now() - lastActivity < STALLED_BREAKDOWN_MS) {
      throw new Error("拆镜任务仍有心跳，请稍后再恢复");
    }
    this.database.updateWritingRun(run.id, {
      status: "running",
      progressTotal: run.progressTotal || scopeEpisodeCount(run.scopeKey),
      progressMessage: `正在恢复 Codex 拆镜任务（已完成 ${run.progressCurrent} 集）`,
      heartbeatAt: new Date().toISOString(),
      errorMessage: null,
    });
    try {
      await this.launchCodexRun(run);
      this.database.updateWritingRun(run.id, {
        progressMessage: `Codex 已在后台恢复拆镜（已完成 ${run.progressCurrent} 集）`,
        heartbeatAt: new Date().toISOString(),
      });
      events.publish("storyboard.automation.breakdown.resumed", {
        projectId,
        runId: run.id,
        scopeKey: run.scopeKey,
      });
      return this.database.getWritingRun(run.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "无法重新打开 Codex 拆镜任务";
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: reason,
        progressMessage: "恢复拆镜任务失败",
        heartbeatAt: new Date().toISOString(),
      });
      throw error;
    }
  }

  startFromShotBreakdownArtifact(artifactId: string) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.kind !== "shot_breakdown") return 0;
    const settings = this.database.getStoryboardAutomationSettings(
      artifact.projectId,
    );
    if (!settings?.enabled) return 0;
    const episodes = (
      (artifact.metadata.episodeNumbers as number[] | undefined) ?? []
    ).slice().sort((a, b) => a - b);
    for (const episodeNumber of episodes) {
      this.database.assertStoryboardLineageCurrent(artifact.projectId, episodeNumber);
      this.archiveEpisodePrompt(artifactId, episodeNumber);
      this.advanceEpisode(artifact.projectId, episodeNumber, false);
    }
    return episodes.length;
  }

  archiveEpisodePrompt(artifactId: string, episodeNumber: number) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact) throw new Error("拆镜产物不存在");
    const project = this.database.getProject(artifact.projectId);
    if (!project) throw new Error("项目不存在");
    const settings = this.database.getStoryboardAutomationSettings(project.id);
    const root = settings?.promptOutputRoot.trim() || join(project.rootPath, "分镜提示词");
    const directory = join(root, episodeGroup(episodeNumber, settings?.groupSize ?? 10));
    mkdirSync(directory, { recursive: true });
    const textFiles = (
      artifact.metadata.textFiles as Array<{ path?: string }> | undefined
    ) ?? [];
    const source = textFiles.find(
      (file) =>
        file.path &&
        Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0) ===
          episodeNumber,
    )?.path;
    let content: Buffer;
    if (source && existsSync(source)) {
      content = readFileSync(source);
    } else {
      const text = this.database
        .listStoryboardShots(project.id, episodeNumber)
        .map((shot) => shot.sourceText.trim())
        .join("\n\n");
      if (!text) throw new Error(`EP${episodeNumber} 没有可归档的拆镜正文`);
      content = Buffer.from(`${text}\n`, "utf8");
    }
    const destination = nextArchivePath(
      directory,
      episodeNumber,
      artifact.version,
      artifact.metadata.breakdownMode === "30s" ? "30s" : "15s",
      content,
    );
    if (!existsSync(destination)) writeFileSync(destination, content);
    events.publish("storyboard.automation.prompt.archived", {
      projectId: project.id,
      episodeNumber,
      path: destination,
    });
    return destination;
  }

  advanceEpisode(
    projectId: string,
    episodeNumber: number,
    retryFailed: boolean,
    scopeId?: string | null,
  ) {
    const settings = this.database.getStoryboardAutomationSettings(projectId);
    if (!settings?.enabled) return { status: "disabled" as const, count: 0 };
    try {
      this.database.assertStoryboardLineageCurrent(projectId, episodeNumber, scopeId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "拆镜来源校验失败";
      events.publish("storyboard.automation.blocked", {
        projectId,
        episodeNumber,
        reason,
      });
      return { status: "blocked" as const, count: 0 };
    }
    if (!readGrsaiApiKey() || !this.storyboardGenerator.isConfigured()) {
      events.publish("storyboard.automation.blocked", {
        projectId,
        episodeNumber,
        reason: "尚未配置 GRS AI API Key",
      });
      return { status: "blocked" as const, count: 0 };
    }
    const project = this.database.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const scope = this.database.resolveStoryboardScope(projectId, episodeNumber, scopeId);
    this.database.autoInheritStoryboardAssets(projectId, episodeNumber, scope.id);
    const slots = this.database.listStoryboardAssetSlots(
      projectId,
      episodeNumber,
      scope.id,
    );
    const shots = this.database.listStoryboardShots(projectId, episodeNumber, scope.id);
    writeAssetGenerationQueue(project, episodeNumber, slots, shots);
    const pendingCandidates = slots.filter((slot) =>
      slot.state === "needs_generation" ||
      (slot.state === "generation_failed" && (
        retryFailed || /应用在生成期间退出|服务重启|从未提交/.test(slot.generationError ?? "")
      )),
    );
    // Reverse-view assets are strict children of the same-episode front
    // master. Queue fronts first and let the asset-completed event advance
    // the episode again; submitting both concurrently can race and make a
    // valid batch look failed before the front image exists.
    const pending = pendingCandidates.filter((slot) => {
      if (slot.kind !== "scene" || sceneViewRole(slot.entityName) !== "reverse") return true;
      const front = sceneFrontCounterpart(slot, slots);
      return Boolean(
        front?.imagePath && ["uploaded", "inherited", "generated"].includes(front.state),
      );
    });
    if (pending.length) {
      if (scope.kind === "remake") this.database.updateStoryboardScope(scope.id, { status: "in_progress" });
      const count = this.assetGenerator.enqueue(
        projectId,
        episodeNumber,
        pending.map((slot) => slot.id),
        "grsai",
      );
      events.publish("storyboard.automation.assets.started", {
        projectId,
        episodeNumber,
        count,
      });
      return { status: "assets" as const, count };
    }
    if (slots.some((slot) => ["generating", "generation_failed", "needs_generation"].includes(slot.state))) {
      return { status: "waiting_assets" as const, count: 0 };
    }

    // Episode staging and per-shot line art remain an explicit human action
    // after assets are complete. Automation prepares assets but does not
    // dispatch either deliverable without the user's whole-episode click.
    const manualChoiceShots = shots.filter((shot) => shot.breakdownMode === "30s");
    if (manualChoiceShots.length) {
      events.publish("storyboard.automation.awaiting.manual-reference-choice", {
        projectId,
        episodeNumber,
        shotIds: manualChoiceShots.map((shot) => shot.id),
        choices: ["character_staging", "line_art"],
      });
      if (manualChoiceShots.length === shots.length) {
        return { status: "awaiting_manual_reference_choice" as const, count: 0 };
      }
    }

    const readyShotIds: string[] = [];
    for (const shot of shots) {
      if (shot.breakdownMode === "30s") continue;
      if (shot.status === "ready") {
        const references = orderStoryboardReferencesForShot(
          shot,
          this.database
            .storyboardSlotsForShot(shot.id)
            .filter((slot) => slot.state !== "ignored" && Boolean(slot.imagePath)),
        );
        // This coordinator always dispatches storyboards to GRS AI. Unlike the
        // local Codex image path, GRS accepts the complete reference set, so do
        // not silently carry Codex's five-image limit into automation.
        const selection = selectStoryboardReferences(references, null);
        if (selection.requiredOverflow) {
          this.database.updateStoryboardShot(shot.id, {
            status: "failed",
            generationError: "人物＋场景参考图超过 5 张，自动流程已暂停此 shot，请人工拆分参考组",
          });
          continue;
        }
        const promptPath = writeStoryboardPrompt(
          project!,
          shot,
          selection.references,
          selection.omittedPropReferences,
        );
        this.database.updateStoryboardShot(shot.id, {
          status: "prompt_ready",
          promptPath,
          generationError: null,
        });
        readyShotIds.push(shot.id);
      } else if (shot.status === "prompt_ready") {
        readyShotIds.push(shot.id);
      } else if (
        retryFailed &&
        shot.status === "failed" &&
        shot.generationProvider === "grsai" &&
        !/超过 5 张/.test(shot.generationError ?? "")
      ) {
        readyShotIds.push(shot.id);
      }
    }
    const count = readyShotIds.length
      ? this.storyboardGenerator.enqueue(
          projectId,
          episodeNumber,
          readyShotIds,
        )
      : 0;
    if (count) {
      if (scope.kind === "remake") this.database.updateStoryboardScope(scope.id, { status: "in_progress" });
      events.publish("storyboard.automation.storyboards.started", {
        projectId,
        episodeNumber,
        count,
      });
    }
    return { status: count ? "storyboards" as const : "idle" as const, count };
  }
}
