import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  EditBoard,
  EditBoardVideoVersion,
  GenerationTask,
  Platform,
  ShotVideoRevision,
  StoryboardShot,
} from "../shared/types.js";
import { APP_DATA_DIR } from "./config.js";
import { buildCodexExecArgs, codexExecutable } from "./codex-runtime.js";
import { DramaDatabase } from "./database.js";
import { events, type DramaEvent } from "./events.js";
import { probeVideo } from "./rough-cuts.js";
import type { Scheduler } from "./scheduler.js";

const execFileAsync = promisify(execFile);
const SEEDANCE_SKILL = "/Users/chloey/.codex/skills/seedance25-30s-shot-breakdown/SKILL.md";
const SEEDANCE_VALIDATOR = "/Users/chloey/.codex/skills/seedance25-30s-shot-breakdown/scripts/validate_storyboard_30s.py";

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function pathWithin(path: string, root: string) {
  const normalizedPath = resolve(path);
  const normalizedRoot = resolve(root);
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}${sep}`);
}

export function resolveTaskVideo(database: DramaDatabase, taskId: string) {
  const task = database.getTask(taskId);
  if (!task?.outputPath) throw new Error("任务没有已登记的视频产物");
  const artifact = database.latestArtifactForPath(task.id, task.outputPath);
  if (!artifact) throw new Error("视频缺少下载归档回执");
  if (!existsSync(task.outputPath)) throw new Error("视频文件已离线");
  const project = database.getProject(task.projectId);
  if (!project) throw new Error("项目不存在");
  const realPath = realpathSync(task.outputPath);
  const roots = [project.rootPath, project.videoOutputRoot]
    .filter(Boolean)
    .filter(existsSync)
    .map((root) => realpathSync(root));
  if (!roots.some((root) => pathWithin(realPath, root))) {
    throw new Error("视频归档路径越出项目授权目录");
  }
  const stat = statSync(realPath);
  if (!stat.isFile() || stat.size !== artifact.size) {
    throw new Error("视频文件已与归档回执不一致");
  }
  return { task, artifact, path: realPath, stat };
}

async function boardVersion(database: DramaDatabase, task: GenerationTask): Promise<EditBoardVideoVersion> {
  const accountKey = task.assignedPlatform === "xiaoyunque"
    ? task.xiaoyunqueAccountId
    : task.jimengAccountId;
  const title = `第${task.episodeNumber}集-shot${task.shotNumber}-v${task.version}`;
  try {
    const media = resolveTaskVideo(database, task.id);
    let durationSec: number | null = null;
    try {
      durationSec = (await probeVideo(media.path)).durationSec;
    } catch {
      // A corrupt/offline media file remains visible as a registered version,
      // but it is never silently substituted with another local path.
    }
    return {
      taskId: task.id,
      title,
      version: task.version,
      platform: task.assignedPlatform ?? (task.platform === "auto" ? null : task.platform),
      accountKey,
      status: task.status,
      prompt: task.prompt,
      remoteUrl: task.remoteUrl,
      videoUrl: `/api/tasks/${task.id}/video`,
      archived: true,
      offline: false,
      checksum: media.artifact.checksum,
      size: media.artifact.size,
      durationSec,
      downloadedAt: media.artifact.createdAt,
    };
  } catch {
    const artifact = task.outputPath ? database.latestArtifactForPath(task.id, task.outputPath) : null;
    return {
      taskId: task.id,
      title,
      version: task.version,
      platform: task.assignedPlatform ?? (task.platform === "auto" ? null : task.platform),
      accountKey,
      status: task.status,
      prompt: task.prompt,
      remoteUrl: task.remoteUrl,
      videoUrl: null,
      archived: Boolean(artifact),
      offline: Boolean(artifact),
      checksum: artifact?.checksum ?? null,
      size: artifact?.size ?? null,
      durationSec: null,
      downloadedAt: artifact?.createdAt ?? null,
    };
  }
}

export async function buildEditBoard(database: DramaDatabase, projectId: string): Promise<EditBoard> {
  const project = database.getProject(projectId);
  if (!project) throw new Error("项目不存在");
  const shots = database.listStoryboardShots(projectId).filter((shot) => shot.scopeKind === "formal").sort(
    (left, right) => left.episodeNumber - right.episodeNumber || left.shotNumber - right.shotNumber,
  );
  const tasks = database.listTasks(
    "WHERE t.project_id = ? AND scope.kind = 'formal'",
    [projectId],
  );
  const selections = new Map(database.listShotVideoSelections(projectId).map((selection) => [
    `${selection.scopeId}:${selection.shotNumber}`,
    selection.taskId,
  ]));
  const revisions = database.listShotVideoRevisions(projectId);
  const revisionsByShot = new Map<string, ShotVideoRevision>();
  for (const revision of revisions) {
    if (!revisionsByShot.has(revision.shotId)) revisionsByShot.set(revision.shotId, revision);
  }
  const episodes = new Map<number, EditBoard["episodes"][number]>();
  for (const shot of shots) {
    const shotTasks = tasks
      .filter((task) => task.scopeId === shot.scopeId && task.shotNumber === shot.shotNumber)
      .sort((left, right) => right.version - left.version || right.updatedAt.localeCompare(left.updatedAt));
    const versions = await Promise.all(shotTasks.map((task) => boardVersion(database, task)));
    const revision = revisionsByShot.get(shot.id) ?? null;
    const currentTaskId = selections.get(`${shot.scopeId}:${shot.shotNumber}`) ?? null;
    const candidateTaskId = revision && !["approved", "rejected"].includes(revision.status)
      ? revision.candidateTaskId
      : null;
    const episode = episodes.get(shot.episodeNumber) ?? {
      episodeId: shot.episodeId,
      episodeNumber: shot.episodeNumber,
      slots: [],
    };
    episode.slots.push({
      shotId: shot.id,
      scopeId: shot.scopeId,
      episodeId: shot.episodeId,
      episodeNumber: shot.episodeNumber,
      shotNumber: shot.shotNumber,
      title: shot.title,
      sourceText: shot.sourceText,
      current: versions.find((version) => version.taskId === currentTaskId) ?? null,
      candidate: versions.find((version) => version.taskId === candidateTaskId) ?? null,
      versions,
      revision: revision ? {
        ...revision,
        assetSnapshot: revision.assetSnapshot.map((asset) => ({ ...asset, path: "" })),
      } : null,
    });
    episodes.set(shot.episodeNumber, episode);
  }
  return {
    projectId,
    projectName: project.name,
    accounts: database.listPlatformAccounts(projectId),
    episodes: [...episodes.values()].sort((left, right) => left.episodeNumber - right.episodeNumber),
    pendingAssociationCount: database.pendingVideoAssociationCount(projectId),
  };
}

function stripModelWrapper(value: string) {
  const trimmed = value.trim();
  const fenced = /^```(?:text|markdown)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return (fenced?.[1] ?? trimmed).trim();
}

function revisionPrompt(shot: StoryboardShot, previous: StoryboardShot | null, next: StoryboardShot | null, instruction: string) {
  return [
    `你正在修订 EP${shot.episodeNumber} 的固定槽位 shot ${shot.shotNumber}。`,
    `必须完整读取并使用技能合同：${SEEDANCE_SKILL}`,
    "这是单 Shot 修订：不能改写、合并、拆分、移动前后 Shot 的剧情，不能改变本集 Shot 顺序。",
    "输出且只输出一份可通过 Seedance 2.5 30 秒校验器的完整中文拆镜正文，不要代码围栏，不要解释。",
    "拆镜正文禁止写 @素材、资产ID、locationId、文件路径、图像编号或绑定表；资产由编译层后置绑定。",
    "",
    `【用户修改要求】\n${instruction.trim()}`,
    `【固定原剧本范围】\n${shot.sourceText.trim()}`,
    `【当前 Shot 提示词】\n${(shot.compiledPromptText ?? shot.sourceText).trim()}`,
    `【前一 Shot 连续性，只读】\n${previous?.sourceText.trim() || "无"}`,
    `【后一 Shot 连续性，只读】\n${next?.sourceText.trim() || "无"}`,
  ].join("\n");
}

async function runCodexRevision(projectRoot: string, workingDirectory: string, prompt: string) {
  mkdirSync(workingDirectory, { recursive: true });
  const outputPath = join(workingDirectory, "authored-prompt.txt");
  const args = buildCodexExecArgs(projectRoot, { reasoningEffort: "high" });
  args.splice(args.length - 1, 0, "-o", outputPath);
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(codexExecutable(), args, {
      cwd: projectRoot,
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("exit", (code) => code === 0
      ? resolvePromise()
      : reject(new Error(stderr.trim() || `Codex 拆镜修订退出：${code}`)));
    child.stdin.end(prompt);
  });
  if (!existsSync(outputPath)) throw new Error("Codex 未返回拆镜正文");
  return stripModelWrapper(await import("node:fs/promises").then(({ readFile }) => readFile(outputPath, "utf8")));
}

function assertAuthoredPromptHasNoAssetBindings(prompt: string) {
  const forbidden = [
    /@/u,
    /(?:资产|素材|asset)[ _-]?(?:id|编号)[：:=]?\s*[\w-]+/iu,
    /locationId/iu,
    /(?:file:\/\/|\/Volumes\/|\/Users\/|[A-Z]:\\)/u,
    /(?:参考图|图像|视频) ?\d+\s*=/u,
  ];
  if (forbidden.some((pattern) => pattern.test(prompt))) {
    throw new Error("拆镜正文含有资产 ID、文件路径或编译层绑定内容");
  }
}

async function validateAuthoredPrompt(workingDirectory: string, sourceText: string, prompt: string) {
  assertAuthoredPromptHasNoAssetBindings(prompt);
  const promptPath = join(workingDirectory, "validated-prompt.txt");
  const sourcePath = join(workingDirectory, "source-shot.txt");
  writeFileSync(promptPath, `${prompt.trim()}\n`, "utf8");
  writeFileSync(sourcePath, `${sourceText.trim()}\n`, "utf8");
  try {
    await execFileAsync("python3", [SEEDANCE_VALIDATOR, promptPath, "--source-script", sourcePath]);
  } catch (error) {
    const output = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(`Seedance 2.5 30秒拆镜校验未通过：${output.stdout || output.stderr || output.message || "未知错误"}`);
  }
}

function fileChecksum(path: string) {
  // The exact bytes are frozen before a paid task can enter a scheduler batch.
  return sha256(readFileSync(path));
}

export class ShotRevisionCoordinator {
  private running = new Set<string>();
  private eventListener = (event: DramaEvent) => {
    if (event.type !== "task.downloaded") return;
    const taskId = (event.payload as { taskId?: string } | undefined)?.taskId;
    if (!taskId) return;
    const revision = this.database.revisionForCandidateTask(taskId);
    if (!revision || ["approved", "rejected"].includes(revision.status)) return;
    this.database.updateShotVideoRevision(revision.id, { status: "candidate_ready", errorMessage: null });
    events.publish("shot-video-revision.candidate-ready", {
      projectId: revision.projectId,
      revisionId: revision.id,
      taskId,
    });
  };

  constructor(private readonly database: DramaDatabase, private readonly scheduler: Scheduler) {}

  start() {
    events.on("event", this.eventListener);
    for (const project of this.database.listProjects()) {
      for (const revision of this.database.listShotVideoRevisions(project.id)) {
        if (["rewriting", "validating"].includes(revision.status)) this.enqueue(revision.id);
      }
    }
  }

  stop() {
    events.off("event", this.eventListener);
  }

  enqueue(revisionId: string) {
    if (this.running.has(revisionId)) return;
    this.running.add(revisionId);
    queueMicrotask(() => void this.run(revisionId).finally(() => this.running.delete(revisionId)));
  }

  private async run(revisionId: string) {
    const revision = this.database.getShotVideoRevision(revisionId);
    if (!revision || !["rewriting", "validating"].includes(revision.status)) return;
    try {
      const project = this.database.getProject(revision.projectId);
      const shot = this.database.getStoryboardShot(revision.shotId);
      if (!project || !shot) throw new Error("修订对应的项目或 Shot 已不存在");
      const account = this.database.listPlatformAccounts(project.id).find((item) =>
        item.platform === revision.requestedPlatform && item.accountKey === revision.requestedAccountKey && item.enabled,
      );
      if (!account) throw new Error("所选平台账号已停用或不存在");
      if (revision.requestedPlatform === "jimeng" && account.backend !== "cli") {
        throw new Error("即梦修订任务只允许 CLI 后端，不进入画布流程");
      }
      const shots = this.database.listStoryboardShots(project.id, shot.episodeNumber, shot.scopeId);
      const index = shots.findIndex((candidate) => candidate.id === shot.id);
      const workingDirectory = join(APP_DATA_DIR, "shot-video-revisions", revision.id);
      mkdirSync(workingDirectory, { recursive: true });
      const prompt = revisionPrompt(shot, shots[index - 1] ?? null, shots[index + 1] ?? null, revision.instruction);
      writeFileSync(join(workingDirectory, "request.txt"), prompt, "utf8");
      const authoredPrompt = await runCodexRevision(project.rootPath, workingDirectory, prompt);
      this.database.updateShotVideoRevision(revision.id, { status: "validating", authoredPrompt });
      events.publish("shot-video-revision.validating", { projectId: project.id, revisionId });
      await validateAuthoredPrompt(workingDirectory, shot.sourceText, authoredPrompt);
      const params = {
        executionBackend: account.backend,
        workflow: "video_2_5_30s" as const,
        model: "seedance2.5",
        referenceMode: "全能参考" as const,
        fixedReferenceAssetName: "2秒黑屏",
        aspectRatio: "9:16",
        duration: 30,
        resolution: "480p",
      };
      const task = this.database.createTask({
        projectId: project.id,
        episodeNumber: shot.episodeNumber,
        scopeId: shot.scopeId,
        shotNumber: shot.shotNumber,
        prompt: authoredPrompt,
        platform: revision.requestedPlatform,
        jimengAccountId: revision.requestedPlatform === "jimeng" ? account.accountKey : "account1",
        xiaoyunqueAccountId: revision.requestedPlatform === "xiaoyunque" ? account.accountKey : "account1",
        params,
      });
      const synced = this.database.syncTaskAssetsFromStoryboardShot(task.id);
      if (!synced?.assets.length) throw new Error("修订任务未能绑定已批准的故事板与资产");
      const assetSnapshot = synced.assets.map((asset) => {
        if (!existsSync(asset.path)) throw new Error(`绑定资产已离线：${asset.entityName ?? asset.path}`);
        return {
          id: asset.id,
          kind: asset.kind,
          path: asset.path,
          checksum: fileChecksum(asset.path),
          sortOrder: asset.sortOrder,
        };
      });
      const compiledPrompt = JSON.stringify({ authoredPrompt, assetBindings: assetSnapshot }, null, 2);
      this.database.updateTask(synced.id, { status: "ready" });
      this.database.updateShotVideoRevision(revision.id, {
        candidateTaskId: synced.id,
        status: "queued",
        authoredPrompt,
        compiledPrompt,
        promptChecksum: sha256(authoredPrompt),
        assetSnapshot,
        errorMessage: null,
      });
      const batch = this.database.createBatch(
        project.id,
        `第${shot.episodeNumber}集-shot${shot.shotNumber}-v${synced.version}`,
        [synced.id],
      );
      this.database.setBatchStatus(batch.id, "running");
      this.scheduler.start();
      events.publish("shot-video-revision.queued", {
        projectId: project.id,
        revisionId,
        taskId: synced.id,
        batchId: batch.id,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.database.updateShotVideoRevision(revisionId, { status: "failed", errorMessage: message });
      events.publish("shot-video-revision.failed", { revisionId, error: message });
    }
  }
}

export function newRevisionIdempotencyKey() {
  return randomUUID();
}
