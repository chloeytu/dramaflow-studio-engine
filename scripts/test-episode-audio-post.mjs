#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { DramaDatabase } from "../build-local/server/database.js";
import { RoughCutCoordinator, roughCutRange } from "../build-local/server/rough-cuts.js";
import {
  createEpisodeAudioPostJob,
  getAudioPostJob,
  getAudioPostPlan,
  getAudioPostSettings,
  runAudioPostJob,
  updateAudioPostSettings,
} from "../build-local/server/audio-post-production.js";

const projectId = process.argv[2];
const episodeNumber = Number(process.argv[3]);
if (!projectId || !Number.isInteger(episodeNumber) || episodeNumber < 1) {
  throw new Error("用法：node scripts/test-episode-audio-post.mjs <project-id> <episode-number>");
}

const database = new DramaDatabase();
const project = database.getProject(projectId);
if (!project) throw new Error("项目不存在");
const originalAudio = getAudioPostSettings(projectId);
const originalRoughCut = database.getRoughCutSettings(projectId);
const testName = `EP${String(episodeNumber).padStart(3, "0")}_AI配乐完整测试`;
const { batchStart } = roughCutRange(episodeNumber);
let jobId = null;

function audioSettingsSnapshot(settings) {
  return {
    enabled: settings.enabled,
    autoStartAfterEpisodeCut: settings.autoStartAfterEpisodeCut,
    generateVoiceover: settings.generateVoiceover,
    generateMusic: settings.generateMusic,
    generateSoundEffects: settings.generateSoundEffects,
    ttsEndpoint: settings.ttsEndpoint,
    musicEndpoint: settings.musicEndpoint,
    foleyEndpoint: settings.foleyEndpoint,
  };
}

try {
  // This real-video canary intentionally preserves production dialogue and
  // isolates music generation from unavailable voice/Foley providers.
  updateAudioPostSettings(projectId, {
    enabled: true,
    autoStartAfterEpisodeCut: false,
    generateVoiceover: false,
    generateMusic: true,
    generateSoundEffects: false,
  });
  database.updateRoughCutSettings(projectId, { draftNameOverride: testName });
  const coordinator = new RoughCutCoordinator(database);
  await coordinator.rebuild(projectId, batchStart, { episodeNumbers: [episodeNumber] });
  const batch = database.findRoughCutBatch(projectId, batchStart);
  if (!batch?.manifestPath) throw new Error("未生成粗剪 manifest");
  const manifest = JSON.parse(readFileSync(batch.manifestPath, "utf8"));
  if (!manifest.completedEpisodes.includes(episodeNumber)) throw new Error("目标集尚未形成完整粗剪");

  updateAudioPostSettings(projectId, { autoStartAfterEpisodeCut: true });
  const job = createEpisodeAudioPostJob({
    database, projectId, projectName: project.name, batch, manifest, episodeNumber,
  });
  if (!job) throw new Error("未创建声音封装任务");
  jobId = job.id;
  updateAudioPostSettings(projectId, { autoStartAfterEpisodeCut: false });

  const deadline = Date.now() + 60 * 60 * 1000;
  let current = job;
  while (Date.now() < deadline) {
    current = await runAudioPostJob(job.id);
    console.log(JSON.stringify({
      event: "audio-post-progress",
      jobId: current.id,
      status: current.status,
      generatedAssetCount: current.generatedAssetCount,
      updatedAt: current.updatedAt,
    }));
    if (current.status === "ready_to_package") break;
    if (["failed", "waiting_voice_reference", "needs_gpu", "waiting_provider"].includes(current.status)) {
      throw new Error(`配乐任务未能完成：${current.status} ${current.errorMessage ?? ""}`.trim());
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  if (current.status !== "ready_to_package") throw new Error("配乐任务等待超时");
  const plan = getAudioPostPlan(current);
  console.log(JSON.stringify({
    event: "audio-post-ready",
    job: current,
    plan,
    manifestPath: batch.manifestPath,
  }, null, 2));
} finally {
  updateAudioPostSettings(projectId, audioSettingsSnapshot(originalAudio));
  database.updateRoughCutSettings(projectId, {
    enabled: originalRoughCut.enabled,
    draftRoot: originalRoughCut.draftRoot,
    analysisModel: originalRoughCut.analysisModel,
    installConfirmed: originalRoughCut.installConfirmed,
    draftNameOverride: originalRoughCut.draftNameOverride,
  });
  if (jobId) {
    const job = getAudioPostJob(jobId);
    if (job) console.log(JSON.stringify({ event: "audio-post-final", job }, null, 2));
  }
}
