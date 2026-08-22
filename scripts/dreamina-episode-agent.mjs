#!/usr/bin/env node

import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { DramaDatabase } from "../build-local/server/database.js";
import {
  JimengCliAdapter,
  dreaminaSubmitId,
} from "../build-local/server/platforms/jimeng-cli-adapter.js";
import {
  outputPathFor,
  tempDownloadPath,
  validateAndMoveVideo,
} from "../build-local/server/files.js";

const options = Object.fromEntries(
  process.argv.slice(2).map((item) => {
    const [key, ...parts] = item.replace(/^--/, "").split("=");
    return [key, parts.length ? parts.join("=") : true];
  }),
);
const projectId = String(options["project-id"] || "");
const episodeNumbers = (() => {
  if (options.episodes) {
    const [start, end = start] = String(options.episodes).split("-").map(Number);
    if (Number.isInteger(start) && Number.isInteger(end) && start > 0 && end >= start) {
      return Array.from({ length: end - start + 1 }, (_, index) => start + index);
    }
  }
  const episode = Number(options.episode || 0);
  return Number.isInteger(episode) && episode > 0 ? [episode] : [];
})();
const requestedShots = options.shots
  ? String(options.shots).split(",").map(Number).filter(Number.isFinite)
  : null;
const pollSeconds = Number(options["poll-seconds"] || 30);
const dryRun = Boolean(options["dry-run"]);
const force = Boolean(options.force);
const requestedScopeCode = String(options.scope || options["scope-code"] || "").trim();

if (!projectId || !episodeNumbers.length) {
  throw new Error(
    "usage: dreamina-episode-agent --project-id=<id> (--episode=61 | --episodes=62-75) [--scope=R001] [--shots=1,2,3] [--dry-run]",
  );
}

const database = new DramaDatabase();
const adapter = new JimengCliAdapter(() => 1);
const project = database.getProject(projectId);
if (!project) throw new Error(`project not found: ${projectId}`);

const log = (event, data = {}) => console.log(JSON.stringify({
  time: new Date().toISOString(),
  event,
  ...data,
}));

function videoPromptForStoryboardShot(shot) {
  const desiredLabel = shot.referenceKind === "line_art"
    ? "线稿故事板："
    : shot.referenceKind === "white_model"
      ? "白膜故事板："
      : shot.breakdownMode === "30s"
        ? "角色站位参考图："
        : "故事分镜参考图：";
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

function currentStoryboardShots(episodeNumber) {
  const shots = database.listStoryboardShots(
    projectId,
    episodeNumber,
    undefined,
    Boolean(requestedScopeCode),
  )
    .filter((shot) => !requestedScopeCode || shot.scopeCode === requestedScopeCode)
    .sort((left, right) => left.shotNumber - right.shotNumber);
  if (!shots.length) throw new Error(`EP${episodeNumber}: no current storyboard shots`);
  const selected = requestedShots
    ? shots.filter((shot) => requestedShots.includes(shot.shotNumber))
    : shots;
  if (!selected.length) throw new Error(`EP${episodeNumber}: no requested current storyboard shots`);
  return selected;
}

function sourceFor(episodeNumber, shot) {
  const videoPrompt = videoPromptForStoryboardShot(shot);
  const candidates = database.listTasks(
    "WHERE t.project_id = ? AND e.number = ? AND t.scope_id = ? AND t.shot_number = ?",
    [projectId, episodeNumber, shot.scopeId, shot.shotNumber],
  ).sort((left, right) => right.version - left.version);
  const resumable = candidates.find((task) =>
    task.prompt === videoPrompt &&
    task.params.executionBackend === "cli" &&
    !task.outputPath &&
    Boolean(dreaminaSubmitId(task.remoteId)) &&
    ["submitting", "generating", "needs_reconcile"].includes(task.status)
  );
  if (resumable) return resumable;
  return candidates.find((task) =>
    task.prompt === videoPrompt &&
    task.params.executionBackend === "cli" &&
    task.assets.length &&
    task.assets.every((asset) => existsSync(asset.path))
  ) ?? null;
}

function prepareTask(episodeNumber, shot) {
  const shotNumber = shot.shotNumber;
  const videoPrompt = videoPromptForStoryboardShot(shot);
  let source = sourceFor(episodeNumber, shot);
  if (!source) {
    source = database.createTask({
      projectId,
      episodeNumber,
      scopeId: shot.scopeId,
      shotNumber,
      prompt: videoPrompt,
      platform: "jimeng",
      jimengAccountId: "account1",
      primaryReference: shot.outputPath && existsSync(shot.outputPath)
        ? shot.outputPath
        : undefined,
      params: {
        executionBackend: "cli",
        workflow: "video_2_5_30s",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        referenceMode: "全能参考",
        fixedReferenceAssetName: "2秒黑屏",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    });
  }
  source = database.syncTaskAssetsFromStoryboardShot(source.id) ?? source;
  if (!force && source.params.executionBackend === "cli" && source.outputPath &&
    existsSync(source.outputPath) && ["awaiting_review", "approved"].includes(source.status)) {
    return source;
  }
  const resumeSubmitId = dreaminaSubmitId(source.remoteId);
  const resumable = source.params.executionBackend === "cli" &&
    !source.outputPath &&
    Boolean(resumeSubmitId) &&
    ["submitting", "generating", "needs_reconcile"].includes(source.status);
  const reusable = source.params.executionBackend === "cli" &&
    ["ready", "failed", "needs_reconcile"].includes(source.status) &&
    !source.outputPath && !resumeSubmitId;
  const task = resumable || reusable ? source : database.createNextVersion(source.id);
  const params = {
    ...task.params,
    executionBackend: "cli",
    workflow: "video_2_5_30s",
    workflowProfile: "video_2_5_30s",
    model: "seedance2.5",
    referenceMode: "全能参考",
    fixedReferenceAssetName: "2秒黑屏",
    duration: 30,
    aspectRatio: "9:16",
    resolution: "480p",
  };
  return database.updateTask(task.id, {
    prompt: videoPrompt,
    params,
    platform: "jimeng",
    jimengAccountId: "account1",
    assignedPlatform: "jimeng",
    status: resumable ? "needs_reconcile" : "ready",
    retryCount: 0,
    nextRetryAt: null,
    errorCode: null,
    errorMessage: null,
    remoteId: resumable ? task.remoteId : null,
    remoteUrl: resumable ? task.remoteUrl : null,
    outputPath: null,
  });
}

async function runShot(preparedTask) {
  let task = preparedTask;
  const episodeNumber = task.episodeNumber;
  const shotNumber = task.shotNumber;
  if (!force && task.params.executionBackend === "cli" && task.outputPath &&
    existsSync(task.outputPath) && ["awaiting_review", "approved"].includes(task.status)) {
    log("already_complete", {
      episode: episodeNumber,
      shot: shotNumber,
      taskId: task.id,
      submitId: dreaminaSubmitId(task.remoteId),
      outputPath: task.outputPath,
    });
    return;
  }
  const existingSubmitId = dreaminaSubmitId(task.remoteId);
  if (existingSubmitId) {
    log("resume", { episode: episodeNumber, shot: shotNumber, taskId: task.id, submitId: existingSubmitId });
  } else {
    const audit = await adapter.auditSubmission(task);
    log("audit", {
      episode: episodeNumber,
      shot: shotNumber,
      taskId: task.id,
      version: task.version,
      passed: audit.passed,
      checks: audit.checks.map(({ id, passed, message }) => ({ id, passed, message })),
    });
    if (!audit.passed) throw new Error(`EP${episodeNumber} SH${shotNumber}: audit failed`);
    if (dryRun) return;

    log("submit_start", { episode: episodeNumber, shot: shotNumber, taskId: task.id });
    const submission = await adapter.submit(task);
    task = database.updateTask(task.id, {
      status: "needs_reconcile",
      remoteId: submission.remoteId,
      remoteUrl: submission.remoteUrl,
      errorCode: null,
      errorMessage: null,
    });
    log("submitted", {
      episode: episodeNumber,
      shot: shotNumber,
      taskId: task.id,
      submitId: dreaminaSubmitId(task.remoteId),
    });
  }
  if (dryRun) return;

  for (;;) {
    const observation = await adapter.poll(task);
    log("poll", {
      episode: episodeNumber,
      shot: shotNumber,
      submitId: dreaminaSubmitId(task.remoteId),
      state: observation.state,
      message: observation.message,
    });
    if (observation.state === "ready") break;
    if (observation.state === "failed" || observation.state === "blocked") {
      database.updateTask(task.id, {
        status: "failed",
        errorCode: observation.errorCode ?? "REJECTED",
        errorMessage: observation.message ?? "Dreamina generation failed",
      });
      throw new Error(observation.message ?? `EP${episodeNumber} SH${shotNumber}: generation failed`);
    }
    await delay(pollSeconds * 1000);
  }

  let artifact;
  let destination;
  let downloadError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const temp = tempDownloadPath(task.id);
    log("download_start", { episode: episodeNumber, shot: shotNumber, temp, attempt });
    try {
      await adapter.download(task, temp);
      destination = outputPathFor(project, task, "jimeng");
      artifact = await validateAndMoveVideo(temp, destination);
      downloadError = null;
      break;
    } catch (error) {
      downloadError = error;
      log("download_retry", {
        episode: episodeNumber,
        shot: shotNumber,
        attempt,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (downloadError || !artifact || !destination) throw downloadError;
  database.addArtifact(task.id, destination, artifact.size, artifact.checksum);
  task = database.updateTask(task.id, {
    status: "awaiting_review",
    outputPath: destination,
    errorCode: null,
    errorMessage: null,
  });
  log("complete", {
    episode: episodeNumber,
    shot: shotNumber,
    taskId: task.id,
    submitId: dreaminaSubmitId(task.remoteId),
    outputPath: destination,
    size: artifact.size,
    checksum: artifact.checksum,
  });
}

try {
  for (const episodeNumber of episodeNumbers) {
    const storyboardShots = currentStoryboardShots(episodeNumber);
    const tasks = storyboardShots.map((shot) => prepareTask(episodeNumber, shot));
    const pendingTasks = tasks.filter((task) => !(task.params.executionBackend === "cli" &&
      task.outputPath && existsSync(task.outputPath) &&
      ["awaiting_review", "approved"].includes(task.status)));
    let batch = null;
    try {
      if (!dryRun && pendingTasks.length) {
        // The agent executes sequentially. Keep this batch out of "running"
        // so the background scheduler cannot submit the same tasks in parallel.
        batch = database.createBatch(
          projectId,
          `EP${String(episodeNumber).padStart(3, "0")} · 即梦 CLI Agent`,
          pendingTasks.map((task) => task.id),
        );
        log("batch_created", { batchId: batch.id, taskIds: tasks.map((task) => task.id) });
      }
      for (const task of tasks) await runShot(task);
      if (batch) batch = database.setBatchStatus(batch.id, "completed");
      log("episode_complete", {
        projectId,
        episodeNumber,
        shots: storyboardShots.map((shot) => shot.shotNumber),
        batchId: batch?.id,
      });
    } catch (error) {
      if (batch) database.setBatchStatus(batch.id, "paused");
      throw error;
    }
  }
  log("range_complete", { projectId, episodes: episodeNumbers });
} finally {
  database.close();
}
