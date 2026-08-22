import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  AudioPostJob,
  AudioPostSettings,
  AudioProviderStatus,
  GenerationTask,
  RoughCutBatch,
} from "../shared/types.js";
import { APP_DATA_DIR, now } from "./config.js";
import type { DramaDatabase } from "./database.js";
import { dreaminaAudioReferences } from "./platforms/jimeng-cli-adapter.js";
import type { RoughCutManifest } from "./rough-cuts.js";

export const AUDIO_POST_PLAN_VERSION = "dramaflow-audio-post/v1" as const;
export const GPT_SOVITS_COMMIT = "48b1a0169a28582a8984402f82cf438d3bfa6aca";
export const ACE_STEP_COMMIT = "14c0211d5a0653b0f63e27686f4c3f151b4d8629";
export const HUNYUAN_FOLEY_COMMIT = "df7b005b5023df2a9b73e1d66dd51d452799884e";

const TOOL_ROOT = join(APP_DATA_DIR, "tools", "audio-ai");
const SETTINGS_ROOT = join(APP_DATA_DIR, "audio-post", "settings");
const JOBS_ROOT = join(APP_DATA_DIR, "audio-post", "jobs");
const AUDIO_EXTENSIONS = new Set([".wav", ".flac", ".m4a", ".aac", ".mp3", ".ogg"]);

export interface AudioVoiceCue {
  id: string;
  speaker: string;
  text: string;
  startSec: number;
  endSec: number;
  referenceAudioPath: string | null;
  outputPath: string;
  generated: boolean;
}

export interface AudioMusicCue {
  id: string;
  startSec: number;
  endSec: number;
  prompt: string;
  instrumental: true;
  outputPath: string;
  remoteTaskId: string | null;
  generated: boolean;
  volume: number;
  fadeInSec: number;
  fadeOutSec: number;
}

export interface AudioSfxCue {
  id: string;
  shotNumber: number;
  startSec: number;
  endSec: number;
  sourceVideoPath: string;
  sourceStartSec: number;
  sourceEndSec: number;
  prompt: string;
  outputPath: string;
  generated: boolean;
  volume: number;
}

export interface AudioDialogueWindow {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface AudioPostPlan {
  schemaVersion: typeof AUDIO_POST_PLAN_VERSION;
  generatedAt: string;
  projectId: string;
  projectName: string;
  roughCutBatchId: string;
  episodeNumber: number;
  episodeTimeline: { startSec: number; endSec: number; durationSec: number };
  providers: {
    voice: "gpt-sovits";
    music: "ace-step-1.5";
    foley: "hunyuan-video-foley";
  };
  mix: {
    integratedLufsTarget: -14;
    truePeakDbtpMax: -1.5;
    dialoguePriority: true;
    bgmDuckUnderDialogueDb: 14;
    bgmFadeSec: 0.35;
  };
  dialogueWindows?: AudioDialogueWindow[];
  voice: AudioVoiceCue[];
  music: AudioMusicCue[];
  soundEffects: AudioSfxCue[];
  copyright: Array<{
    provider: string;
    codeLicense: string;
    modelLicense: string;
    publicMasterAllowed: boolean;
    evidence: string;
  }>;
  gates: {
    voiceReferencesComplete: boolean;
    musicCommercialUseAllowed: boolean;
    foleyCommercialUseAllowedInChina: boolean;
    loudnessVerified: boolean;
    packaged: boolean;
  };
  blockingIssues: string[];
  warnings: string[];
}

function atomicJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.partial`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8");
  renameSync(temporary, path);
}

function settingsPath(projectId: string) {
  return join(SETTINGS_ROOT, `${projectId}.json`);
}

export function getAudioPostSettings(projectId: string): AudioPostSettings {
  const timestamp = now();
  const defaults: AudioPostSettings = {
    projectId,
    enabled: true,
    autoStartAfterEpisodeCut: true,
    generateVoiceover: true,
    generateMusic: true,
    generateSoundEffects: true,
    ttsProvider: "gpt-sovits",
    musicProvider: "ace-step-1.5",
    foleyProvider: "hunyuan-video-foley",
    ttsEndpoint: "http://127.0.0.1:9880",
    musicEndpoint: "http://127.0.0.1:8001",
    foleyEndpoint: "",
    integratedLufsTarget: -14,
    truePeakDbtpMax: -1.5,
    bgmDuckUnderDialogueDb: 14,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const path = settingsPath(projectId);
  if (!existsSync(path)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(readFileSync(path, "utf8")), projectId };
  } catch {
    return defaults;
  }
}

export function updateAudioPostSettings(
  projectId: string,
  values: Partial<Pick<AudioPostSettings,
    "enabled" | "autoStartAfterEpisodeCut" | "generateVoiceover" |
    "generateMusic" | "generateSoundEffects" | "ttsEndpoint" |
    "musicEndpoint" | "foleyEndpoint"
  >>,
) {
  const current = getAudioPostSettings(projectId);
  const updated: AudioPostSettings = { ...current, ...values, projectId, updatedAt: now() };
  atomicJson(settingsPath(projectId), updated);
  return updated;
}

function installedCommit(folder: string) {
  const gitHead = join(folder, ".git", "HEAD");
  if (!existsSync(gitHead)) return "";
  const head = readFileSync(gitHead, "utf8").trim();
  if (!head.startsWith("ref: ")) return head;
  const ref = join(folder, ".git", head.slice(5));
  return existsSync(ref) ? readFileSync(ref, "utf8").trim() : "";
}

async function endpointReady(endpoint: string, healthPath = "/") {
  if (!endpoint) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const response = await fetch(`${endpoint.replace(/\/$/, "")}${healthPath}`, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function audioProviderStatuses(projectId: string): Promise<AudioProviderStatus[]> {
  const settings = getAudioPostSettings(projectId);
  const gptRoot = join(TOOL_ROOT, "gpt-sovits");
  const aceRoot = join(TOOL_ROOT, "ace-step-1.5");
  const foleyRoot = join(TOOL_ROOT, "hunyuan-video-foley");
  const [voiceReady, musicReady, foleyReady] = await Promise.all([
    endpointReady(settings.ttsEndpoint, "/docs"),
    endpointReady(settings.musicEndpoint, "/health"),
    endpointReady(settings.foleyEndpoint, "/health"),
  ]);
  return [
    {
      id: "gpt-sovits", label: "GPT-SoVITS", role: "voice",
      installed: installedCommit(gptRoot).startsWith(GPT_SOVITS_COMMIT) && existsSync(join(gptRoot, ".venv")), runtimeReady: voiceReady,
      endpoint: settings.ttsEndpoint, commit: GPT_SOVITS_COMMIT, device: "apple_silicon",
      note: "中文零样本克隆；角色必须有同名且获授权的声音参考。",
    },
    {
      id: "ace-step-1.5", label: "ACE-Step 1.5", role: "music",
      installed: installedCommit(aceRoot).startsWith(ACE_STEP_COMMIT) && existsSync(join(aceRoot, ".venv")),
      runtimeReady: musicReady, endpoint: settings.musicEndpoint, commit: ACE_STEP_COMMIT,
      device: "apple_silicon", note: "M4/MLX 本地纯音乐；按剧情段生成，不整集铺一首。",
    },
    {
      id: "hunyuan-video-foley", label: "HunyuanVideo-Foley", role: "foley",
      installed: installedCommit(foleyRoot).startsWith(HUNYUAN_FOLEY_COMMIT), runtimeReady: foleyReady,
      endpoint: settings.foleyEndpoint, commit: HUNYUAN_FOLEY_COMMIT, device: "remote_cuda",
      note: "直接读取实际镜头生成同步 Foley；需 8GB+ CUDA 远端，M4 不伪装可运行。",
    },
  ];
}

function normalizedSpeaker(value: string) {
  return value.normalize("NFKC").replace(/[（(][^）)]*[）)]/g, "").trim();
}

export function extractDialogue(prompt: string) {
  const cues: Array<{ speaker: string; text: string }> = [];
  for (const line of prompt.replace(/\r/g, "").split("\n")) {
    const match = line.trim().match(/^(?:对白\s*[：:]\s*)?([^：:\n]{1,24})\s*[：:]\s*[“"]?(.+?)[”"]?$/u);
    if (!match) continue;
    const speaker = normalizedSpeaker(match[1]);
    const text = match[2].replace(/^[“"]|[”"]$/g, "").trim();
    if (!speaker || !text || /^(?:场景|镜头|动作|画面|运镜|音效|音乐|时长|景别|构图)$/u.test(speaker)) continue;
    cues.push({ speaker, text });
  }
  return cues;
}

function promptSeconds(minutes: string, seconds: string) {
  return Number(minutes) * 60 + Number(seconds);
}

/**
 * Read authored per-shot dialogue timing and project it onto the retained
 * rough-cut interval. These windows protect original production dialogue even
 * when AI voice replacement is disabled.
 */
export function extractTimedDialogueWindows(
  prompt: string,
  item: Pick<RoughCutManifest["items"][number],
    "shotNumber" | "keepStartSec" | "keepEndSec" | "timelineStartSec">,
) {
  const windows: AudioDialogueWindow[] = [];
  const pattern = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})[^\n]*?；对白\s*[：:]\s*([^\n]*?)(?:；【光影】|；音效：|$)/gmu;
  for (const match of prompt.replace(/\r/g, "").matchAll(pattern)) {
    const text = match[5].trim();
    if (!text || /^无[。.]?$/u.test(text)) continue;
    const sourceStartSec = Math.max(item.keepStartSec, promptSeconds(match[1], match[2]));
    const sourceEndSec = Math.min(item.keepEndSec, promptSeconds(match[3], match[4]));
    if (sourceEndSec <= sourceStartSec) continue;
    windows.push({
      id: `dialogue-sh${String(item.shotNumber).padStart(2, "0")}-${String(windows.length + 1).padStart(2, "0")}`,
      startSec: item.timelineStartSec + sourceStartSec - item.keepStartSec,
      endSec: item.timelineStartSec + sourceEndSec - item.keepStartSec,
      text,
    });
  }
  return windows;
}

type MusicPhase = "setup" | "conflict" | "hook" | "resolution";

export function classifyMusicPhase(prompt: string): MusicPhase {
  if (/温馨|归队|安置|团聚|回家|信任|和解|释然|治愈|肩线.*放松|温和笑意/u.test(prompt)) return "resolution";
  if (/结尾钩子|悬念|突然|却发现|震惊|反转|危机逼近|未完待续/u.test(prompt)) return "hook";
  if (/冲突|危险|威胁|追逐|搏斗|卡住|挣扎|对峙|袭击|反杀|争夺|困住|呼吸越来越弱/u.test(prompt)) return "conflict";
  return "setup";
}

function visualMusicPrompt(tasks: GenerationTask[], phase: MusicPhase) {
  const authored = tasks.map((task) => task.prompt).join("\n");
  const emotions = [...authored.matchAll(/【当前段情绪主色】\s*([^\n]+)/gu)]
    .map((match) => match[1].trim()).filter(Boolean).slice(0, 3).join("; ");
  const texture = /雨|水|海|风/u.test(authored) ? "subtle organic water and wind textures" :
    /机械|科技|系统|末世/u.test(authored) ? "restrained hybrid electronic pulse" :
      /古装|宗门|宫|剑/u.test(authored) ? "Chinese cinematic strings and sparse percussion" :
        "modern Chinese cinematic underscore";
  const energy = phase === "setup" ? "low intensity, restrained, leave dialogue space" :
    phase === "conflict" ? "rising tension, controlled percussion, no dominant melody" :
      phase === "resolution" ? "earned warmth and relief, gentle forward motion, soft resolved cadence" :
        "sharp reversal sting into unresolved suspense, short tail";
  return `${texture}; ${energy}; ${emotions ? `story emotions: ${emotions}; ` : ""}instrumental only; no vocals; short-drama underscore; clean edit points`;
}

export function splitMusicWindows(startSec: number, endSec: number) {
  const duration = endSec - startSec;
  if (duration < 30) return [{ phase: "conflict" as const, startSec, endSec }];
  const first = startSec + duration * 0.30;
  const second = startSec + duration * 0.76;
  return [
    { phase: "setup" as const, startSec, endSec: first },
    { phase: "conflict" as const, startSec: first, endSec: second },
    { phase: "hook" as const, startSec: second, endSec },
  ];
}

function musicWindowsFromItems(items: RoughCutManifest["items"], taskById: Map<string, GenerationTask>) {
  const windows: Array<{ phase: MusicPhase; startSec: number; endSec: number; taskIds: string[] }> = [];
  for (const item of items) {
    const task = taskById.get(item.taskId);
    const phase = classifyMusicPhase(task?.prompt ?? "");
    const previous = windows.at(-1);
    if (previous && previous.phase === phase && Math.abs(previous.endSec - item.timelineStartSec) <= 0.05) {
      previous.endSec = item.timelineEndSec;
      if (!previous.taskIds.includes(item.taskId)) previous.taskIds.push(item.taskId);
    } else windows.push({
      phase, startSec: item.timelineStartSec, endSec: item.timelineEndSec, taskIds: [item.taskId],
    });
  }
  return windows;
}

function jobFolder(projectId: string, episodeNumber: number, id: string) {
  return join(JOBS_ROOT, projectId, `EP${String(episodeNumber).padStart(3, "0")}`, id);
}

function findJobFile(jobId: string) {
  if (!existsSync(JOBS_ROOT)) return null;
  const visit = (folder: string): string | null => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        const found = visit(path);
        if (found) return found;
      } else if (entry.isFile() && entry.name === "job.json") {
        try {
          const job = JSON.parse(readFileSync(path, "utf8")) as AudioPostJob;
          if (job.id === jobId) return path;
        } catch { /* ignore corrupt local job files */ }
      }
    }
    return null;
  };
  return visit(JOBS_ROOT);
}

export function listAudioPostJobs(projectId: string): AudioPostJob[] {
  const projectRoot = join(JOBS_ROOT, projectId);
  if (!existsSync(projectRoot)) return [];
  const jobs: AudioPostJob[] = [];
  const visit = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name === "job.json") {
        try { jobs.push(JSON.parse(readFileSync(path, "utf8")) as AudioPostJob); } catch { /* ignore */ }
      }
    }
  };
  visit(projectRoot);
  return jobs.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function getAudioPostJob(jobId: string) {
  const path = findJobFile(jobId);
  if (!path) return null;
  return JSON.parse(readFileSync(path, "utf8")) as AudioPostJob;
}

export function getAudioPostPlan(job: AudioPostJob) {
  return JSON.parse(readFileSync(job.planPath, "utf8")) as AudioPostPlan;
}

function writeJob(job: AudioPostJob) {
  atomicJson(join(job.outputRoot, "job.json"), job);
  return job;
}

export function createEpisodeAudioPostJob(values: {
  database: DramaDatabase;
  projectId: string;
  projectName: string;
  batch: RoughCutBatch;
  manifest: RoughCutManifest;
  episodeNumber: number;
}) {
  const settings = getAudioPostSettings(values.projectId);
  if (!settings.enabled || !settings.autoStartAfterEpisodeCut) return null;
  const items = values.manifest.items.filter((item) => item.episodeNumber === values.episodeNumber);
  if (!items.length) return null;
  const fingerprint = createHash("sha256").update(JSON.stringify(items.map((item) => [
    item.taskId, item.checksum, item.keepStartSec, item.keepEndSec, item.timelineStartSec, item.timelineEndSec,
  ]))).digest("hex");
  const existing = listAudioPostJobs(values.projectId).find((job) =>
    job.roughCutBatchId === values.batch.id && job.episodeNumber === values.episodeNumber &&
    basename(job.outputRoot) === fingerprint.slice(0, 16));
  if (existing) return existing;
  const id = randomUUID();
  const outputRoot = jobFolder(values.projectId, values.episodeNumber, fingerprint.slice(0, 16));
  mkdirSync(outputRoot, { recursive: true });
  for (const folder of ["voice", "music", "sfx", "mix"]) mkdirSync(join(outputRoot, folder), { recursive: true });
  const tasks = items.map((item) => values.database.getTask(item.taskId)).filter((task): task is GenerationTask => Boolean(task));
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const references = new Map<string, string>();
  for (const task of tasks) {
    for (const reference of dreaminaAudioReferences(task).references) references.set(normalizedSpeaker(reference.entityName), reference.path);
  }
  const voice: AudioVoiceCue[] = [];
  const dialogueWindows = items.flatMap((item) => {
    const task = taskById.get(item.taskId);
    return task ? extractTimedDialogueWindows(task.prompt, item) : [];
  });
  for (const item of items) {
    const task = taskById.get(item.taskId);
    if (!task) continue;
    const lines = extractDialogue(task.prompt);
    const weights = lines.map((line) => Math.max(1, [...line.text].length));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || 1;
    let cursor = item.timelineStartSec;
    lines.forEach((line, index) => {
      const duration = (item.timelineEndSec - item.timelineStartSec) * weights[index] / totalWeight;
      const startSec = cursor;
      const endSec = index === lines.length - 1 ? item.timelineEndSec : cursor + duration;
      const cueId = `voice-sh${String(item.shotNumber).padStart(2, "0")}-${String(index + 1).padStart(2, "0")}`;
      voice.push({
        id: cueId, speaker: line.speaker, text: line.text, startSec, endSec,
        referenceAudioPath: references.get(normalizedSpeaker(line.speaker)) ?? null,
        outputPath: join(outputRoot, "voice", `${cueId}.wav`), generated: false,
      });
      cursor = endSec;
    });
  }
  const episodeStart = Math.min(...items.map((item) => item.timelineStartSec));
  const episodeEnd = Math.max(...items.map((item) => item.timelineEndSec));
  const music: AudioMusicCue[] = settings.generateMusic ? musicWindowsFromItems(items, taskById).map((window, index) => ({
    id: `music-${index + 1}-${window.phase}`,
    startSec: window.startSec,
    endSec: window.endSec,
    prompt: visualMusicPrompt(window.taskIds.map((taskId) => taskById.get(taskId)).filter((task): task is GenerationTask => Boolean(task)), window.phase),
    instrumental: true,
    outputPath: join(outputRoot, "music", `${index + 1}-${window.phase}.wav`),
    remoteTaskId: null, generated: false, volume: 0.20, fadeInSec: 0.35, fadeOutSec: 0.35,
  })) : [];
  const soundEffects: AudioSfxCue[] = settings.generateSoundEffects ? items.map((item) => {
    const task = taskById.get(item.taskId);
    return {
      id: `sfx-sh${String(item.shotNumber).padStart(2, "0")}`,
      shotNumber: item.shotNumber, startSec: item.timelineStartSec, endSec: item.timelineEndSec,
      sourceVideoPath: item.sourcePath, sourceStartSec: item.keepStartSec, sourceEndSec: item.keepEndSec,
      prompt: `${task?.prompt.slice(0, 1200) ?? "visible actions"}\nOnly synchronized diegetic ambience, movement and impact sounds. No dialogue, no music.`,
      outputPath: join(outputRoot, "sfx", `shot-${String(item.shotNumber).padStart(2, "0")}.wav`),
      generated: false, volume: 0.72,
    };
  }) : [];
  const missingSpeakers = [...new Set(voice.filter((cue) => !cue.referenceAudioPath).map((cue) => cue.speaker))];
  const blockingIssues = settings.generateVoiceover && missingSpeakers.length
    ? [`声音库缺少同名且获授权的角色参考：${missingSpeakers.join("、")}`] : [];
  const warnings = settings.generateSoundEffects && !settings.foleyEndpoint
    ? ["HunyuanVideo-Foley 需要配置 CUDA 远端 endpoint；已保留逐镜头画面、时间码与提示词工作单。"] : [];
  const plan: AudioPostPlan = {
    schemaVersion: AUDIO_POST_PLAN_VERSION, generatedAt: now(), projectId: values.projectId,
    projectName: values.projectName, roughCutBatchId: values.batch.id, episodeNumber: values.episodeNumber,
    episodeTimeline: { startSec: episodeStart, endSec: episodeEnd, durationSec: episodeEnd - episodeStart },
    providers: { voice: "gpt-sovits", music: "ace-step-1.5", foley: "hunyuan-video-foley" },
    mix: { integratedLufsTarget: -14, truePeakDbtpMax: -1.5, dialoguePriority: true, bgmDuckUnderDialogueDb: 14, bgmFadeSec: 0.35 },
    dialogueWindows, voice: settings.generateVoiceover ? voice : [], music, soundEffects,
    copyright: [
      { provider: "GPT-SoVITS", codeLicense: "MIT", modelLicense: "MIT release evidence; voice personality rights remain project responsibility", publicMasterAllowed: true, evidence: "https://github.com/RVC-Boss/GPT-SoVITS" },
      { provider: "ACE-Step 1.5", codeLicense: "MIT", modelLicense: "MIT", publicMasterAllowed: true, evidence: "https://github.com/ace-step/ACE-Step-1.5" },
      { provider: "HunyuanVideo-Foley", codeLicense: "Tencent Hunyuan Community License", modelLicense: "Tencent Hunyuan Community License (territory restrictions)", publicMasterAllowed: true, evidence: "https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley" },
    ],
    gates: { voiceReferencesComplete: !missingSpeakers.length, musicCommercialUseAllowed: true, foleyCommercialUseAllowedInChina: true, loudnessVerified: false, packaged: false },
    blockingIssues, warnings,
  };
  const planPath = join(outputRoot, "audio_plan.json");
  atomicJson(planPath, plan);
  const status: AudioPostJob["status"] = blockingIssues.length ? "waiting_voice_reference" :
    warnings.length ? "needs_gpu" : "planned";
  return writeJob({
    id, projectId: values.projectId, roughCutBatchId: values.batch.id,
    episodeNumber: values.episodeNumber, status, planPath, outputRoot,
    voiceCueCount: plan.voice.length, musicCueCount: plan.music.length, sfxCueCount: plan.soundEffects.length,
    generatedAssetCount: 0, blockingIssues, warnings, errorMessage: null,
    createdAt: now(), updatedAt: now(),
  });
}

function audioFileReady(path: string) {
  return existsSync(path) && statSync(path).isFile() && statSync(path).size > 44;
}

async function submitVoiceCue(endpoint: string, cue: AudioVoiceCue) {
  if (!cue.referenceAudioPath) throw new Error(`角色 ${cue.speaker} 缺少声音参考`);
  const response = await fetch(`${endpoint.replace(/\/$/, "")}/tts`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: cue.text, text_lang: "zh", ref_audio_path: cue.referenceAudioPath,
      prompt_text: "", prompt_lang: "zh", media_type: "wav", streaming_mode: false,
      text_split_method: "cut5", speed_factor: 1,
    }),
  });
  if (!response.ok) throw new Error(`GPT-SoVITS ${response.status}：${await response.text()}`);
  writeFileSync(cue.outputPath, Buffer.from(await response.arrayBuffer()));
  cue.generated = audioFileReady(cue.outputPath);
}

async function submitMusicCue(endpoint: string, cue: AudioMusicCue) {
  const response = await fetch(`${endpoint.replace(/\/$/, "")}/release_task`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: cue.prompt, lyrics: "[Instrumental]", audio_duration: Math.max(10, cue.endSec - cue.startSec),
      audio_format: "wav", thinking: true, vocal_language: "zh", task_type: "text2music",
    }),
  });
  if (!response.ok) throw new Error(`ACE-Step ${response.status}：${await response.text()}`);
  const payload = await response.json() as { data?: { task_id?: string }; task_id?: string };
  cue.remoteTaskId = payload.data?.task_id ?? payload.task_id ?? null;
  if (!cue.remoteTaskId) throw new Error("ACE-Step 未返回 task_id");
}

async function reconcileMusicCues(endpoint: string, cues: AudioMusicCue[]) {
  const pending = cues.filter((cue) => cue.remoteTaskId && !audioFileReady(cue.outputPath));
  if (!pending.length) return;
  const response = await fetch(`${endpoint.replace(/\/$/, "")}/query_result`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task_id_list: pending.map((cue) => cue.remoteTaskId) }),
  });
  if (!response.ok) throw new Error(`ACE-Step 查询失败 ${response.status}：${await response.text()}`);
  const payload = await response.json() as { data?: unknown };
  const rows = Array.isArray(payload.data) ? payload.data :
    Array.isArray((payload.data as { data?: unknown[] } | undefined)?.data)
      ? (payload.data as { data: unknown[] }).data : [];
  for (const row of rows as Array<{ task_id?: string; status?: number; result?: string | unknown[]; error?: string }>) {
    const cue = pending.find((item) => item.remoteTaskId === row.task_id);
    if (!cue) continue;
    if (row.status === 2) throw new Error(`ACE-Step 音乐生成失败：${row.error ?? cue.id}`);
    if (row.status !== 1) continue;
    const results = typeof row.result === "string" ? JSON.parse(row.result) as Array<{ file?: string }> :
      Array.isArray(row.result) ? row.result as Array<{ file?: string }> : [];
    const file = results.find((item) => item.file)?.file;
    if (!file) throw new Error(`ACE-Step 完成但未返回音频文件：${cue.id}`);
    const audioUrl = new URL(file, `${endpoint.replace(/\/$/, "")}/`).toString();
    const audioResponse = await fetch(audioUrl);
    if (!audioResponse.ok) throw new Error(`ACE-Step 下载失败 ${audioResponse.status}：${cue.id}`);
    writeFileSync(cue.outputPath, Buffer.from(await audioResponse.arrayBuffer()));
    cue.generated = audioFileReady(cue.outputPath);
  }
}

export async function runAudioPostJob(jobId: string) {
  const job = getAudioPostJob(jobId);
  if (!job) throw new Error("声音封装任务不存在");
  const settings = getAudioPostSettings(job.projectId);
  const plan = getAudioPostPlan(job);
  const providers = await audioProviderStatuses(job.projectId);
  const voiceProvider = providers.find((provider) => provider.role === "voice")!;
  const musicProvider = providers.find((provider) => provider.role === "music")!;
  const foleyProvider = providers.find((provider) => provider.role === "foley")!;
  writeJob({ ...job, status: "generating", errorMessage: null, updatedAt: now() });
  try {
    if (musicProvider.runtimeReady) await reconcileMusicCues(settings.musicEndpoint, plan.music);
    if (voiceProvider.runtimeReady) for (const cue of plan.voice.filter((item) => item.referenceAudioPath && !audioFileReady(item.outputPath))) {
      await submitVoiceCue(settings.ttsEndpoint, cue);
    }
    if (musicProvider.runtimeReady) for (const cue of plan.music.filter((item) => !item.remoteTaskId && !audioFileReady(item.outputPath))) {
      await submitMusicCue(settings.musicEndpoint, cue);
    }
    // HunyuanVideo-Foley installations vary by GPU host. The adapter contract is a
    // multipart POST carrying the real video bytes, source range and prompt. This
    // keeps a CUDA host from depending on paths that only exist on the Mac.
    if (foleyProvider.runtimeReady) for (const cue of plan.soundEffects.filter((item) => !audioFileReady(item.outputPath))) {
      const form = new FormData();
      form.set("video", new Blob([readFileSync(cue.sourceVideoPath)]), basename(cue.sourceVideoPath));
      form.set("start_sec", String(cue.sourceStartSec));
      form.set("end_sec", String(cue.sourceEndSec));
      form.set("prompt", cue.prompt);
      const response = await fetch(`${settings.foleyEndpoint.replace(/\/$/, "")}/generate`, {
        method: "POST", body: form,
      });
      if (!response.ok) throw new Error(`HunyuanVideo-Foley ${response.status}：${await response.text()}`);
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.startsWith("audio/")) writeFileSync(cue.outputPath, Buffer.from(await response.arrayBuffer()));
      else {
        const payload = await response.json() as { audio_base64?: string; audio_url?: string };
        if (payload.audio_base64) writeFileSync(cue.outputPath, Buffer.from(payload.audio_base64, "base64"));
        else if (payload.audio_url) {
          const audioResponse = await fetch(new URL(payload.audio_url, settings.foleyEndpoint).toString());
          if (!audioResponse.ok) throw new Error(`HunyuanVideo-Foley 下载失败 ${audioResponse.status}：${cue.id}`);
          writeFileSync(cue.outputPath, Buffer.from(await audioResponse.arrayBuffer()));
        }
      }
      cue.generated = audioFileReady(cue.outputPath);
    }
    atomicJson(job.planPath, plan);
    const generatedAssetCount = [...plan.voice, ...plan.music, ...plan.soundEffects]
      .filter((cue) => audioFileReady(cue.outputPath)).length;
    const waitingMusic = plan.music.some((cue) => cue.remoteTaskId && !audioFileReady(cue.outputPath));
    const missingVoice = plan.voice.some((cue) => !audioFileReady(cue.outputPath));
    const missingMusic = plan.music.some((cue) => !audioFileReady(cue.outputPath));
    const missingFoley = plan.soundEffects.some((cue) => !audioFileReady(cue.outputPath));
    const status: AudioPostJob["status"] = waitingMusic ? "generating" :
      plan.blockingIssues.length ? "waiting_voice_reference" :
      missingFoley && !foleyProvider.runtimeReady ? "needs_gpu" :
        (missingVoice && !voiceProvider.runtimeReady) || (missingMusic && !musicProvider.runtimeReady)
          ? "waiting_provider" :
          missingVoice || missingMusic || missingFoley ? "generating" : "ready_to_package";
    return writeJob({ ...job, generatedAssetCount, status, updatedAt: now() });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeJob({ ...job, status: "failed", errorMessage: message, updatedAt: now() });
    throw error;
  }
}

export function markAudioPostPackaged(jobId: string) {
  const job = getAudioPostJob(jobId);
  if (!job) throw new Error("声音封装任务不存在");
  const plan = getAudioPostPlan(job);
  plan.gates.packaged = true;
  atomicJson(job.planPath, plan);
  return writeJob({ ...job, status: "packaged", errorMessage: null, updatedAt: now() });
}

export function audioTracksForManifest(projectId: string, batchId: string) {
  const tracks: Array<{
    kind: "voice" | "music" | "sfx";
    path: string;
    startSec: number;
    endSec: number;
    volume: number;
    fadeInSec: number;
    fadeOutSec: number;
    duckWindows: Array<{ startSec: number; endSec: number; volume: number }>;
  }> = [];
  for (const job of listAudioPostJobs(projectId).filter((item) => item.roughCutBatchId === batchId)) {
    const plan = getAudioPostPlan(job);
    const dialogueWindows = (plan.dialogueWindows?.length ? plan.dialogueWindows : plan.voice)
      .map((cue) => ({ startSec: cue.startSec, endSec: cue.endSec, volume: 0.04 }));
    for (const cue of plan.voice) if (audioFileReady(cue.outputPath)) tracks.push({
      kind: "voice", path: cue.outputPath, startSec: cue.startSec, endSec: cue.endSec,
      volume: 1, fadeInSec: 0.02, fadeOutSec: 0.03, duckWindows: [],
    });
    for (const cue of plan.music) if (audioFileReady(cue.outputPath)) tracks.push({
      kind: "music", path: cue.outputPath, startSec: cue.startSec, endSec: cue.endSec,
      volume: cue.volume, fadeInSec: cue.fadeInSec, fadeOutSec: cue.fadeOutSec,
      duckWindows: dialogueWindows.filter((window) => window.endSec > cue.startSec && window.startSec < cue.endSec),
    });
    for (const cue of plan.soundEffects) if (audioFileReady(cue.outputPath)) tracks.push({
      kind: "sfx", path: cue.outputPath, startSec: cue.startSec, endSec: cue.endSec,
      volume: cue.volume, fadeInSec: 0.02, fadeOutSec: 0.04, duckWindows: [],
    });
  }
  return tracks;
}

export function sourceVolumeForAudioPost(projectId: string) {
  const settings = getAudioPostSettings(projectId);
  return settings.enabled && settings.generateVoiceover ? 0.18 : 1;
}

export function audioLicenseSummary() {
  return {
    generatedAt: now(),
    voice: { selected: "GPT-SoVITS", reason: "GitHub TTS stars #1; MIT; Chinese zero-shot; official Apple Silicon path" },
    music: { selected: "ACE-Step 1.5", reason: "MIT; native MLX; duration/BPM/key and async API" },
    foley: { selected: "HunyuanVideo-Foley", reason: "actual video-conditioned temporal Foley; remote CUDA required" },
    voiceRegistry: process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR?.trim() || "项目声音资产目录",
    generatedFilesRemainLocal: true,
  };
}
