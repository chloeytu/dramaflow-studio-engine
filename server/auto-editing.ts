import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { APP_DATA_DIR, now } from "./config.js";

export const AUTO_EDIT_PLAN_VERSION = "dramaflow-auto-edit/v1" as const;

export const AUTO_EDIT_PLATFORMS = [
  "douyin",
  "kuaishou",
  "wechat_channels",
  "tiktok",
  "youtube_shorts",
  "instagram_reels",
  "local_review",
  "custom",
] as const;

export const AUTO_EDIT_VIDEO_TYPES = [
  "ai_short_drama",
  "ai_comic_drama",
  "promo",
  "commentary",
  "vlog",
  "custom",
] as const;

const assetSchema = z.object({
  path: z.string().trim().min(1).max(4000),
  kind: z.enum(["video", "audio", "image", "script", "subtitle", "music", "sfx"]),
  label: z.string().trim().max(300).default(""),
  episodeNumber: z.number().int().positive().nullable().default(null),
  shotNumber: z.number().int().positive().nullable().default(null),
  sourceTaskId: z.string().uuid().nullable().default(null),
  subtitleErased: z.boolean().default(false),
  manuallyEdited: z.boolean().default(false),
});

export const autoEditRequestSchema = z.object({
  videoType: z.enum(AUTO_EDIT_VIDEO_TYPES).default("ai_short_drama"),
  publishPlatform: z.enum(AUTO_EDIT_PLATFORMS).default("douyin"),
  targetDurationSec: z.number().positive().max(3600),
  assets: z.array(assetSchema).max(2000).default([]),
  pace: z.enum(["slow_burn", "balanced", "fast", "trailer", "custom"]).default("fast"),
  paceRequirements: z.string().trim().max(4000).default(""),
  subtitle: z.object({
    mode: z.enum(["none", "script_aligned", "speech_recognition", "provided"]).default("script_aligned"),
    language: z.string().trim().min(1).max(40).default("zh-CN"),
    singleLine: z.boolean().default(true),
    maxCharacters: z.number().int().min(4).max(40).nullable().default(11),
    removePunctuation: z.boolean().default(true),
    burnIn: z.boolean().default(true),
    requirements: z.string().trim().max(4000).default(""),
  }).default({
    mode: "script_aligned", language: "zh-CN", singleLine: true,
    maxCharacters: 11, removePunctuation: true, burnIn: true, requirements: "",
  }),
  visual: z.object({
    aspectRatio: z.enum(["9:16", "16:9", "1:1", "4:5", "source"]).default("9:16"),
    cropMode: z.enum(["fit", "fill", "smart_reframe", "source"]).default("fill"),
    transitionStyle: z.enum(["hard_cut", "minimal", "dramatic", "custom"]).default("hard_cut"),
    allowGeneratedFill: z.boolean().default(false),
    requirements: z.string().trim().max(4000).default(""),
  }).default({
    aspectRatio: "9:16", cropMode: "fill", transitionStyle: "hard_cut",
    allowGeneratedFill: false, requirements: "",
  }),
  audio: z.object({
    originalAudio: z.enum(["keep", "duck", "mute"]).default("keep"),
    voiceover: z.enum(["none", "keep_existing", "generate", "replace"]).default("keep_existing"),
    music: z.enum(["none", "light", "dramatic", "custom"]).default("dramatic"),
    soundEffects: z.enum(["none", "scripted", "enhanced"]).default("scripted"),
    musicPath: z.string().trim().max(4000).nullable().default(null),
    voicePath: z.string().trim().max(4000).nullable().default(null),
    requirements: z.string().trim().max(4000).default(""),
  }).default({
    originalAudio: "keep", voiceover: "keep_existing", music: "dramatic",
    soundEffects: "scripted", musicPath: null, voicePath: null, requirements: "",
  }),
  output: z.object({
    container: z.enum(["mp4", "mov"]).default("mp4"),
    videoCodec: z.enum(["h264", "hevc"]).default("h264"),
    audioCodec: z.enum(["aac", "pcm_s16le"]).default("aac"),
    width: z.number().int().min(360).max(7680).nullable().default(null),
    height: z.number().int().min(360).max(7680).nullable().default(null),
    fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).nullable().default(null),
    requirements: z.string().trim().max(4000).default(""),
  }).default({
    container: "mp4", videoCodec: "h264", audioCodec: "aac",
    width: null, height: null, fps: null, requirements: "",
  }),
  draft: z.object({
    mode: z.enum(["new", "automatic_existing", "manual_existing"]).default("new"),
    name: z.string().trim().max(300).default(""),
    path: z.string().trim().max(4000).default(""),
    preferredBackend: z.enum(["auto", "jianying_mcp", "capcut_mate", "computer_use"]).default("auto"),
  }).default({ mode: "new", name: "", path: "", preferredBackend: "auto" }),
  requirements: z.string().trim().max(8000).default(""),
});

export type AutoEditRequest = z.infer<typeof autoEditRequestSchema>;

interface PlatformPreset {
  label: string;
  width: number;
  height: number;
  fps: 24 | 25 | 30 | 50 | 60;
  hardDurationLimitSec: number | null;
  durationLimitSource: string;
  safeArea: { left: number; right: number; top: number; bottom: number };
  evidence: string[];
}

const PLATFORM_PRESETS: Record<(typeof AUTO_EDIT_PLATFORMS)[number], PlatformPreset> = {
  douyin: {
    label: "抖音", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: 900,
    durationLimitSource: "抖音开放平台上传视频接口",
    safeArea: { left: 80, right: 120, top: 120, bottom: 360 },
    evidence: ["https://open.douyin.com/platform/resource/docs/openapi/video-management/douyin/create/upload/"],
  },
  kuaishou: {
    label: "快手", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: null,
    durationLimitSource: "发布时读取快手账号/入口的当前限制",
    safeArea: { left: 80, right: 120, top: 120, bottom: 360 },
    evidence: ["https://open.kuaishou.com/platform/openApi?menu=20"],
  },
  wechat_channels: {
    label: "视频号", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: null,
    durationLimitSource: "发布时读取视频号当前入口限制",
    safeArea: { left: 80, right: 120, top: 140, bottom: 340 },
    evidence: [],
  },
  tiktok: {
    label: "TikTok", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: null,
    durationLimitSource: "发布前读取 creator_info.max_video_post_duration_sec",
    safeArea: { left: 80, right: 140, top: 140, bottom: 360 },
    evidence: ["https://developers.tiktok.com/doc/content-posting-api-get-started/"],
  },
  youtube_shorts: {
    label: "YouTube Shorts", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: 180,
    durationLimitSource: "YouTube Shorts 官方上传规则",
    safeArea: { left: 80, right: 120, top: 120, bottom: 300 },
    evidence: ["https://support.google.com/youtube/answer/15424877"],
  },
  instagram_reels: {
    label: "Instagram Reels", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: null,
    durationLimitSource: "发布时读取 Reels 当前账号/接口限制",
    safeArea: { left: 80, right: 140, top: 140, bottom: 380 },
    evidence: ["https://www.postman.com/meta/instagram/folder/f95kq5e/reels-publishing"],
  },
  local_review: {
    label: "本地审片", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: null,
    durationLimitSource: "无平台时长限制",
    safeArea: { left: 60, right: 60, top: 80, bottom: 240 }, evidence: [],
  },
  custom: {
    label: "自定义", width: 1080, height: 1920, fps: 30, hardDurationLimitSec: null,
    durationLimitSource: "使用用户自定义交付规格",
    safeArea: { left: 80, right: 120, top: 120, bottom: 360 }, evidence: [],
  },
};

const PACE_PRESETS = {
  slow_burn: { minShotSec: 3, maxShotSec: 6, reactionHoldSec: 0.7, cutOnMusicBeat: false },
  balanced: { minShotSec: 2, maxShotSec: 4.5, reactionHoldSec: 0.5, cutOnMusicBeat: false },
  fast: { minShotSec: 1.2, maxShotSec: 3.2, reactionHoldSec: 0.35, cutOnMusicBeat: false },
  trailer: { minShotSec: 0.5, maxShotSec: 2.2, reactionHoldSec: 0.25, cutOnMusicBeat: true },
  custom: { minShotSec: 1, maxShotSec: 6, reactionHoldSec: 0.35, cutOnMusicBeat: false },
} as const;

export interface AutoEditPlanContext {
  projectId: string;
  projectName: string;
  inferredAssets?: AutoEditRequest["assets"];
  planId?: string;
  generatedAt?: string;
}

export interface AutoEditStage {
  id: string;
  skill: string;
  executor: "deterministic" | "codex" | "jianying_mcp" | "capcut_mate" | "computer_use";
  dependsOn: string[];
  inputArtifacts: string[];
  outputArtifact: string;
  gates: string[];
  instructions: string[];
}

export interface AutoEditPlan {
  schemaVersion: typeof AUTO_EDIT_PLAN_VERSION;
  id: string;
  generatedAt: string;
  projectId: string;
  projectName: string;
  request: AutoEditRequest;
  delivery: {
    platform: AutoEditRequest["publishPlatform"];
    platformLabel: string;
    targetDurationSec: number;
    durationToleranceSec: number;
    width: number;
    height: number;
    fps: number;
    container: AutoEditRequest["output"]["container"];
    videoCodec: AutoEditRequest["output"]["videoCodec"];
    audioCodec: AutoEditRequest["output"]["audioCodec"];
    safeArea: PlatformPreset["safeArea"];
    hardDurationLimitSec: number | null;
    durationLimitSource: string;
  };
  pacing: (typeof PACE_PRESETS)[keyof typeof PACE_PRESETS] & {
    preserveDialogue: true;
    preserveReactionShots: true;
    exactDurationStrategy: "flag_story_cut_instead_of_deleting_plot";
  };
  audioMix: {
    integratedLufsTarget: -14;
    truePeakDbtpMax: -1.5;
    dialoguePriority: true;
    bgmDuckUnderDialogueDb: 14;
    bgmFadeSec: 0.35;
    keepOriginalDialogue: boolean;
  };
  backendPolicy: {
    preferred: "jianying_mcp" | "capcut_mate" | "computer_use";
    fallback: "capcut_mate" | "computer_use" | null;
    requireCapabilityPreflight: true;
    manualDraftLocked: boolean;
  };
  stages: AutoEditStage[];
  blockingIssues: string[];
  warnings: string[];
  evidence: string[];
}

function resolveBackend(request: AutoEditRequest): AutoEditPlan["backendPolicy"] {
  if (request.draft.mode === "manual_existing") {
    return {
      preferred: "computer_use", fallback: null, requireCapabilityPreflight: true,
      manualDraftLocked: true,
    };
  }
  if (request.draft.preferredBackend === "computer_use") {
    return {
      preferred: "computer_use", fallback: "capcut_mate", requireCapabilityPreflight: true,
      manualDraftLocked: false,
    };
  }
  if (request.draft.preferredBackend === "capcut_mate") {
    return {
      preferred: "capcut_mate", fallback: "computer_use", requireCapabilityPreflight: true,
      manualDraftLocked: false,
    };
  }
  return {
    preferred: "jianying_mcp", fallback: "capcut_mate", requireCapabilityPreflight: true,
    manualDraftLocked: false,
  };
}

function stageExecutor(
  preferred: AutoEditPlan["backendPolicy"]["preferred"],
): AutoEditStage["executor"] {
  return preferred;
}

function defaultDimensions(aspectRatio: AutoEditRequest["visual"]["aspectRatio"], platform: PlatformPreset) {
  switch (aspectRatio) {
    case "16:9": return { width: 1920, height: 1080 };
    case "1:1": return { width: 1080, height: 1080 };
    case "4:5": return { width: 1080, height: 1350 };
    case "source": return { width: platform.width, height: platform.height };
    default: return { width: platform.width, height: platform.height };
  }
}

function scaleSafeArea(platform: PlatformPreset, width: number, height: number) {
  if (width > height) {
    return {
      left: Math.round(width * 0.05), right: Math.round(width * 0.05),
      top: Math.round(height * 0.06), bottom: Math.round(height * 0.12),
    };
  }
  return {
    left: Math.round(platform.safeArea.left * width / platform.width),
    right: Math.round(platform.safeArea.right * width / platform.width),
    top: Math.round(platform.safeArea.top * height / platform.height),
    bottom: Math.round(platform.safeArea.bottom * height / platform.height),
  };
}

export function buildAutoEditPlan(raw: unknown, context: AutoEditPlanContext): AutoEditPlan {
  const parsed = autoEditRequestSchema.parse(raw);
  const request: AutoEditRequest = {
    ...parsed,
    assets: parsed.assets.length ? parsed.assets : (context.inferredAssets ?? []),
  };
  const platform = PLATFORM_PRESETS[request.publishPlatform];
  const defaults = defaultDimensions(request.visual.aspectRatio, platform);
  const width = request.output.width ?? defaults.width;
  const height = request.output.height ?? defaults.height;
  const fps = request.output.fps ?? platform.fps;
  const pace = PACE_PRESETS[request.pace];
  const backendPolicy = resolveBackend(request);
  const blockingIssues: string[] = [];
  const warnings: string[] = [];
  if ((request.output.width === null) !== (request.output.height === null)) {
    blockingIssues.push("自定义输出尺寸必须同时提供 width 和 height");
  }
  if (!request.assets.length) blockingIssues.push("没有可用素材，素材盘点阶段必须停止并请求补充");
  for (const asset of request.assets) {
    if (!existsSync(asset.path)) blockingIssues.push(`素材离线：${asset.path}`);
  }
  if (platform.hardDurationLimitSec && request.targetDurationSec > platform.hardDurationLimitSec) {
    blockingIssues.push(`目标时长 ${request.targetDurationSec} 秒超过${platform.label}当前硬上限 ${platform.hardDurationLimitSec} 秒`);
  }
  if (request.audio.originalAudio === "mute" && request.audio.voiceover === "none") {
    blockingIssues.push("原音已静音且未配置配音，AI 短剧成片将没有对白");
  }
  if (request.output.container === "mp4" && request.output.audioCodec === "pcm_s16le") {
    blockingIssues.push("MP4 + PCM 不是本工作流支持的平台交付组合；请改用 AAC 或 MOV");
  }
  if (request.draft.mode !== "new" && !request.draft.path) {
    blockingIssues.push("已有草稿模式必须提供草稿绝对路径");
  }
  const targetAspect = request.visual.aspectRatio === "source" ? null
    : request.visual.aspectRatio.split(":").map(Number);
  if (targetAspect) {
    const expectedRatio = targetAspect[0] / targetAspect[1];
    const actualRatio = width / height;
    if (Math.abs(actualRatio - expectedRatio) / expectedRatio > 0.02) {
      blockingIssues.push(`输出尺寸 ${width}×${height} 与画幅 ${request.visual.aspectRatio} 不一致`);
    }
  }
  if (request.publishPlatform === "youtube_shorts" && request.targetDurationSec > 60 && request.audio.music !== "none") {
    warnings.push("超过一分钟的 YouTube Short 使用第三方音乐前必须验证版权；有效 Content ID 声明会导致全局阻断");
  }
  if (request.draft.mode === "manual_existing") {
    warnings.push("人工草稿的视频和音频轨道已锁定；除非另有明确授权，只能修改字幕或输出副本");
  }

  const assemblyExecutor = stageExecutor(backendPolicy.preferred);
  const stages: AutoEditStage[] = [
    {
      id: "intake", skill: "auto-edit-intake", executor: "deterministic", dependsOn: [],
      inputArtifacts: ["用户剪辑需求"], outputArtifact: "normalized_brief.json",
      gates: ["平台规格已解析", "目标时长合法", "草稿是否人工编辑已确认"],
      instructions: ["冻结本轮输入，不在下游悄悄改变平台、时长、画幅或音频策略"],
    },
    {
      id: "materials", skill: "auto-edit-materials", executor: "deterministic", dependsOn: ["intake"],
      inputArtifacts: ["normalized_brief.json", "片场引擎已下载素材"], outputArtifact: "material_manifest.json",
      gates: ["文件存在并可解码", "按集数与 Shot 唯一排序", "硬字幕素材已拒绝或使用验证擦除版", "音视频时长与校验和已记录"],
      instructions: ["数据库优先于目录猜测", "不复制或覆盖原始素材", "混乱命名只提交最小证据给 Codex"],
    },
    {
      id: "pacing", skill: "auto-edit-pacing", executor: "codex", dependsOn: ["materials"],
      inputArtifacts: ["material_manifest.json", "剧本或分镜节拍"], outputArtifact: "pacing_map.json",
      gates: ["对白完整", "动作因果连续", "反应镜头未被节奏目标误删", "所有裁切有源时间码"],
      instructions: ["以冲突、揭示、反应、钩子为剪辑节拍", "目标时长不足时标记 story_cut，不靠删除剧情硬凑"],
    },
    {
      id: "captions", skill: "auto-edit-captions", executor: "codex", dependsOn: ["pacing"],
      inputArtifacts: ["pacing_map.json", "剧本", "整集本地词级时间戳"], outputArtifact: "caption_plan.json",
      gates: ["无漏句/重叠", "声头声尾已验证", "单行且在字幕安全区", "拆条共享同一帧边界"],
      instructions: ["整集 ASR 只运行一次", "缺少唯一时间证据时保留原字幕并 needs_manual"],
    },
    {
      id: "visuals", skill: "auto-edit-visuals", executor: "codex", dependsOn: ["pacing"],
      inputArtifacts: ["pacing_map.json", "平台画布与安全区"], outputArtifact: "visual_plan.json",
      gates: ["主体不被裁切", "字幕与平台 UI 避让", "轴线和镜像修正有成对画面证据", "无无意义转场"],
      instructions: ["剧情短剧默认硬切", "只在时间/空间跃迁或情绪断点使用转场"],
    },
    {
      id: "audio", skill: "auto-edit-audio", executor: "codex", dependsOn: ["pacing"],
      inputArtifacts: ["pacing_map.json", "原音/配音/BGM/音效素材"], outputArtifact: "audio_plan.json",
      gates: ["对白始终可懂", "BGM 在对白下自动闪避", "环境/动作/强调音效分层", "响度和真峰值达标"],
      instructions: ["音乐按情绪段落进入和退出，不从头铺到尾", "先保原音与对白，再加环境、动作和强调层"],
    },
    {
      id: "assembly", skill: "auto-rough-cut", executor: assemblyExecutor, dependsOn: ["captions", "visuals", "audio"],
      inputArtifacts: ["pacing_map.json", "caption_plan.json", "visual_plan.json", "audio_plan.json"],
      outputArtifact: "draft_manifest.json",
      gates: ["后端能力预检通过", "保存前备份", "原子写入", "草稿关闭时才写", "写后结构校验"],
      instructions: ["优先通过剪映 MCP 执行标准轨道操作", "MCP 不可用时新自动草稿可回退 CapCut Mate，人工草稿禁止回退重建"],
    },
    {
      id: "delivery", skill: "auto-edit-delivery", executor: "computer_use", dependsOn: ["assembly"],
      inputArtifacts: ["draft_manifest.json", "平台交付规格"], outputArtifact: "delivery_manifest.json",
      gates: ["连续播放复检", "黑帧/冻结/离线素材/缺音轨检查", "输出时长与规格检查", "版权与平台限制检查", "生成可回滚验收报告"],
      instructions: ["macOS 自动导出能力不足时停在可打开草稿并给出人工导出工单", "不把发布授权等同于导出授权"],
    },
  ];

  return {
    schemaVersion: AUTO_EDIT_PLAN_VERSION,
    id: context.planId ?? randomUUID(),
    generatedAt: context.generatedAt ?? now(),
    projectId: context.projectId,
    projectName: context.projectName,
    request,
    delivery: {
      platform: request.publishPlatform,
      platformLabel: platform.label,
      targetDurationSec: request.targetDurationSec,
      durationToleranceSec: Math.max(1, Math.min(5, Math.round(request.targetDurationSec * 0.05 * 10) / 10)),
      width, height, fps,
      container: request.output.container,
      videoCodec: request.output.videoCodec,
      audioCodec: request.output.audioCodec,
      safeArea: scaleSafeArea(platform, width, height),
      hardDurationLimitSec: platform.hardDurationLimitSec,
      durationLimitSource: platform.durationLimitSource,
    },
    pacing: {
      ...pace,
      preserveDialogue: true,
      preserveReactionShots: true,
      exactDurationStrategy: "flag_story_cut_instead_of_deleting_plot",
    },
    audioMix: {
      integratedLufsTarget: -14,
      truePeakDbtpMax: -1.5,
      dialoguePriority: true,
      bgmDuckUnderDialogueDb: 14,
      bgmFadeSec: 0.35,
      keepOriginalDialogue: request.audio.originalAudio !== "mute",
    },
    backendPolicy,
    stages,
    blockingIssues: [...new Set(blockingIssues)],
    warnings: [...new Set(warnings)],
    evidence: [...new Set(platform.evidence)],
  };
}

export function writeAutoEditPlan(plan: AutoEditPlan) {
  const folder = join(APP_DATA_DIR, "auto-editing", plan.projectId);
  mkdirSync(folder, { recursive: true });
  const finalPath = join(folder, `${plan.id}.json`);
  const temporaryPath = `${finalPath}.partial`;
  writeFileSync(temporaryPath, JSON.stringify(plan, null, 2), "utf8");
  renameSync(temporaryPath, finalPath);
  return finalPath;
}

export function listAutoEditPlans(projectId: string): Array<AutoEditPlan & { planPath: string }> {
  const folder = join(APP_DATA_DIR, "auto-editing", projectId);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const planPath = join(folder, file);
      try {
        const plan = JSON.parse(readFileSync(planPath, "utf8")) as AutoEditPlan;
        if (plan.schemaVersion !== AUTO_EDIT_PLAN_VERSION || plan.projectId !== projectId) return null;
        return { ...plan, planPath };
      } catch {
        return null;
      }
    })
    .filter((plan): plan is AutoEditPlan & { planPath: string } => Boolean(plan))
    .sort((left, right) => right.generatedAt.localeCompare(left.generatedAt) || basename(right.planPath).localeCompare(basename(left.planPath)));
}
