export const ROUGH_CUT_EXECUTION_POLICY_VERSION = "dramaflow-edit-routing-v1";

export type RoughCutTaskKind =
  | "source_inventory"
  | "media_probe"
  | "script_order"
  | "subtitle_detection"
  | "subtitle_erasure_ui"
  | "speech_recognition"
  | "caption_alignment"
  | "caption_semantic_repair"
  | "caption_ui_apply"
  | "axis_continuity"
  | "visual_trim_review"
  | "external_edit_guard"
  | "manual_timeline_repair"
  | "draft_build"
  | "acceptance_validation";

export type RoughCutExecutor = "deterministic" | "jianying_native_caption" | "codex";
export type RoughCutCodexModel = "gpt-5.6-terra" | "gpt-5.6-sol";
export type RoughCutReasoningEffort = "low" | "medium" | "high";

export interface RoughCutRoutingContext {
  ambiguous?: boolean;
  confidence?: number;
  hasWordTimestamps?: boolean;
  explicitlyAuthorized?: boolean;
  trimEnabled?: boolean;
}

export interface RoughCutEscalation {
  model: RoughCutCodexModel;
  reasoningEffort: RoughCutReasoningEffort;
  maxInputTokens: number;
  maxOutputTokens: number;
  condition: string;
}

export interface RoughCutExecutionRoute {
  task: RoughCutTaskKind;
  executor: RoughCutExecutor;
  model: RoughCutCodexModel | null;
  reasoningEffort: RoughCutReasoningEffort | null;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxAttempts: 1;
  maxRuntimeSec: number;
  cacheable: boolean;
  evidencePolicy: string[];
  automaticAction: "execute" | "preserve_and_flag";
  rationale: string;
  escalation: RoughCutEscalation | null;
}

export interface RoughCutExecutionPolicy {
  version: typeof ROUGH_CUT_EXECUTION_POLICY_VERSION;
  apiKeyRequired: false;
  localFirst: true;
  budgetPerEpisode: {
    maxCodexCalls: 4;
    maxInputTokens: 12_000;
    maxOutputTokens: 3_500;
    maxHighReasoningCalls: 1;
  };
  disabledReasoningEfforts: readonly ["xhigh", "max", "ultra"];
  cacheKeyFields: readonly ["source_sha256", "task", "policy_version", "rules_version", "model", "reasoning_effort"];
  routes: RoughCutExecutionRoute[];
}

export interface RoughCutBudgetUsage {
  codexCalls: number;
  inputTokens: number;
  outputTokens: number;
  highReasoningCalls: number;
}

export type RoughCutDispatchDecision =
  | { allowed: true; reserved: RoughCutBudgetUsage }
  | { allowed: false; reason: "CODEX_CALL_BUDGET" | "INPUT_TOKEN_BUDGET" | "OUTPUT_TOKEN_BUDGET" | "HIGH_REASONING_BUDGET" };

const noModel = (
  task: RoughCutTaskKind,
  rationale: string,
  evidencePolicy: string[],
  automaticAction: RoughCutExecutionRoute["automaticAction"] = "execute",
): RoughCutExecutionRoute => ({
  task,
  executor: "deterministic",
  model: null,
  reasoningEffort: null,
  maxInputTokens: 0,
  maxOutputTokens: 0,
  maxAttempts: 1,
  maxRuntimeSec: 120,
  cacheable: true,
  evidencePolicy,
  automaticAction,
  rationale,
  escalation: null,
});

const jianyingNativeCaption = (task: RoughCutTaskKind): RoughCutExecutionRoute => ({
  task,
  executor: "jianying_native_caption",
  model: null,
  reasoningEffort: null,
  maxInputTokens: 0,
  maxOutputTokens: 0,
  maxAttempts: 1,
  maxRuntimeSec: 240,
  cacheable: true,
  evidencePolicy: ["剪映原生识别字幕", "保存剪映字幕时间范围和人工校对回执"],
  automaticAction: "execute",
  rationale: "字幕只通过剪映原生识别生成，不启动片场引擎本地语音模型",
  escalation: null,
});

const codex = (values: Omit<RoughCutExecutionRoute, "executor" | "maxAttempts" | "automaticAction"> & {
  automaticAction?: RoughCutExecutionRoute["automaticAction"];
}): RoughCutExecutionRoute => ({
  ...values,
  executor: "codex",
  maxAttempts: 1,
  automaticAction: values.automaticAction ?? "execute",
});

/**
 * Select the cheapest route that can safely decide the current editing task.
 * Model output is always advisory: deterministic validators and draft guards
 * remain the final gate.
 */
export function selectRoughCutExecutionRoute(
  task: RoughCutTaskKind,
  context: RoughCutRoutingContext = {},
): RoughCutExecutionRoute {
  switch (task) {
    case "source_inventory":
      return noModel(task, "路径、集数、Shot 和校验和均可规则化处理", ["文件路径", "文件名", "SHA-256", "数据库版本记录"]);
    case "media_probe":
      return noModel(task, "ffprobe/ffmpeg 可完成解码、时长和轨道检查", ["ffprobe JSON", "ffmpeg 诊断摘要"]);
    case "script_order":
      if (!context.ambiguous) {
        return noModel(task, "明确的集数和 Shot 编号直接稳定排序", ["标准化集数", "标准化 Shot", "数据库任务ID"]);
      }
      return codex({
        task, model: "gpt-5.6-terra", reasoningEffort: "low",
        maxInputTokens: 1_200, maxOutputTokens: 300, maxRuntimeSec: 60, cacheable: true,
        evidencePolicy: ["仅提交冲突文件名", "相邻 Shot 元数据", "对应剧本小段"],
        rationale: "文件名混乱时用低成本模型消解命名歧义，不读取完整视频",
        escalation: null,
      });
    case "subtitle_detection":
      return codex({
        task, model: "gpt-5.6-terra", reasoningEffort: "low",
        maxInputTokens: 2_200, maxOutputTokens: 350, maxRuntimeSec: 90, cacheable: true,
        evidencePolicy: ["首中尾和字幕区域抽样帧", "分辨率及视频时长", "禁止完整视频上传"],
        rationale: "抽样帧足以判断是否存在烧录字幕，使用高性价比视觉判断",
        escalation: null,
      });
    case "subtitle_erasure_ui":
      return codex({
        task, model: "gpt-5.6-terra", reasoningEffort: "low",
        maxInputTokens: 1_800, maxOutputTokens: 300, maxRuntimeSec: 420, cacheable: false,
        evidencePolicy: ["结构化上传清单", "SoundViewAI 当前页面截图", "下载结果路径"],
        rationale: "网页上传和下载是低推理 UI 操作，保留原片且只处理确认有字幕的文件",
        escalation: null,
      });
    case "speech_recognition":
      return jianyingNativeCaption(task);
    case "caption_alignment":
      if (context.hasWordTimestamps && !context.ambiguous && Number(context.confidence ?? 0) >= 0.8) {
        return noModel(task, "唯一词序匹配和帧量化边界可确定性计算", ["当前识别字幕", "对应词级时间戳", "帧率"]);
      }
      return codex({
        task, model: "gpt-5.6-terra", reasoningEffort: "medium",
        maxInputTokens: 2_500, maxOutputTokens: 700, maxRuntimeSec: 90, cacheable: true,
        evidencePolicy: ["仅提交问题字幕", "前后各三秒转写", "对应剧本台词", "词级时间戳"],
        automaticAction: "preserve_and_flag",
        rationale: "模型只定位语义歧义，缺少可靠时间证据时不得猜测或移动字幕",
        escalation: null,
      });
    case "caption_semantic_repair":
      return codex({
        task, model: "gpt-5.6-terra", reasoningEffort: "medium",
        maxInputTokens: 3_000, maxOutputTokens: 1_000, maxRuntimeSec: 120, cacheable: true,
        evidencePolicy: ["当前问题句", "相邻两句", "对应剧本段", "剪映识别字幕及人工听校记录"],
        rationale: "错字、他她它、中文数字和合理分句需要语义判断，但不需要最高成本模型",
        escalation: {
          model: "gpt-5.6-sol", reasoningEffort: "medium",
          maxInputTokens: 2_000, maxOutputTokens: 600,
          condition: "剧本与配音语义冲突且本地证据完整，只允许升级一次",
        },
      });
    case "caption_ui_apply":
      return codex({
        task, model: "gpt-5.6-terra", reasoningEffort: "low",
        maxInputTokens: 1_600, maxOutputTokens: 300, maxRuntimeSec: 300, cacheable: false,
        evidencePolicy: ["只提交已经校验的字幕编辑列表", "当前剪映时间线截图"],
        rationale: "应用已确定的文字和时间是低推理 UI 操作，应一次批量完成",
        escalation: null,
      });
    case "axis_continuity":
      return codex({
        task, model: "gpt-5.6-sol", reasoningEffort: "medium",
        maxInputTokens: 2_600, maxOutputTokens: 600, maxRuntimeSec: 120, cacheable: true,
        evidencePolicy: ["仅提交切点前后成对关键帧", "人物视线与运动方向摘要", "禁止整集视频"],
        rationale: "越轴是空间连续性判断，使用强模型中等推理并限制为局部边界证据",
        escalation: {
          model: "gpt-5.6-sol", reasoningEffort: "high",
          maxInputTokens: 1_800, maxOutputTokens: 500,
          condition: "遮挡或多人调度导致方向证据冲突，只允许升级一次",
        },
      });
    case "visual_trim_review":
      if (!context.trimEnabled) {
        return noModel(task, "项目未授权自动掐头去尾，完整保留素材", ["项目裁切开关"], "preserve_and_flag");
      }
      return codex({
        task, model: "gpt-5.6-sol", reasoningEffort: "medium",
        maxInputTokens: 3_000, maxOutputTokens: 600, maxRuntimeSec: 120, cacheable: true,
        evidencePolicy: ["首尾联系表", "ffmpeg 黑帧冻帧摘要", "对应 Shot 提示词", "禁止完整视频"],
        rationale: "仅在明确启用时判断明显坏头坏尾，低置信度仍保留完整素材",
        escalation: null,
      });
    case "external_edit_guard":
      return noModel(task, "草稿指纹、进程和修改时间可直接判断", ["草稿指纹", "修改时间", "剪映进程状态"]);
    case "manual_timeline_repair":
      if (!context.explicitlyAuthorized) {
        return noModel(task, "人工时间线默认锁定，未获明确授权不修改", ["人工改动指纹", "用户授权状态"], "preserve_and_flag");
      }
      return codex({
        task, model: "gpt-5.6-sol", reasoningEffort: "high",
        maxInputTokens: 4_000, maxOutputTokens: 1_000, maxRuntimeSec: 240, cacheable: false,
        evidencePolicy: ["目标时间段", "修改前后指纹", "用户明确授权范围", "相邻镜头证据"],
        rationale: "人工时间线修复风险高，仅在明确授权后使用强模型高推理",
        escalation: null,
      });
    case "draft_build":
      return noModel(task, "CapCut Mate 按已验证 manifest 写入草稿", ["已验证 manifest", "本地素材绝对路径"]);
    case "acceptance_validation":
      return noModel(task, "顺序、时长、覆盖、重叠、指纹和 JSON 均必须硬校验", ["草稿 JSON", "媒体指纹", "字幕规则报告"]);
  }
}

export function buildRoughCutExecutionPolicy(): RoughCutExecutionPolicy {
  return {
    version: ROUGH_CUT_EXECUTION_POLICY_VERSION,
    apiKeyRequired: false,
    localFirst: true,
    budgetPerEpisode: {
      maxCodexCalls: 4,
      maxInputTokens: 12_000,
      maxOutputTokens: 3_500,
      maxHighReasoningCalls: 1,
    },
    disabledReasoningEfforts: ["xhigh", "max", "ultra"],
    cacheKeyFields: ["source_sha256", "task", "policy_version", "rules_version", "model", "reasoning_effort"],
    routes: [
      selectRoughCutExecutionRoute("source_inventory"),
      selectRoughCutExecutionRoute("media_probe"),
      selectRoughCutExecutionRoute("script_order"),
      selectRoughCutExecutionRoute("subtitle_detection"),
      selectRoughCutExecutionRoute("subtitle_erasure_ui"),
      selectRoughCutExecutionRoute("speech_recognition"),
      selectRoughCutExecutionRoute("caption_alignment", { hasWordTimestamps: true, confidence: 1 }),
      selectRoughCutExecutionRoute("caption_semantic_repair"),
      selectRoughCutExecutionRoute("caption_ui_apply"),
      selectRoughCutExecutionRoute("axis_continuity"),
      selectRoughCutExecutionRoute("visual_trim_review", { trimEnabled: false }),
      selectRoughCutExecutionRoute("external_edit_guard"),
      selectRoughCutExecutionRoute("manual_timeline_repair"),
      selectRoughCutExecutionRoute("draft_build"),
      selectRoughCutExecutionRoute("acceptance_validation"),
    ],
  };
}

/** Reserve the route's worst-case cost before dispatch so concurrent stages
 * cannot overrun an episode budget. Zero-token local work is always allowed. */
export function authorizeRoughCutDispatch(
  policy: RoughCutExecutionPolicy,
  usage: RoughCutBudgetUsage,
  route: RoughCutExecutionRoute,
): RoughCutDispatchDecision {
  if (route.executor !== "codex") return { allowed: true, reserved: { ...usage } };
  const reserved: RoughCutBudgetUsage = {
    codexCalls: usage.codexCalls + 1,
    inputTokens: usage.inputTokens + route.maxInputTokens,
    outputTokens: usage.outputTokens + route.maxOutputTokens,
    highReasoningCalls: usage.highReasoningCalls + (route.reasoningEffort === "high" ? 1 : 0),
  };
  if (reserved.codexCalls > policy.budgetPerEpisode.maxCodexCalls) {
    return { allowed: false, reason: "CODEX_CALL_BUDGET" };
  }
  if (reserved.inputTokens > policy.budgetPerEpisode.maxInputTokens) {
    return { allowed: false, reason: "INPUT_TOKEN_BUDGET" };
  }
  if (reserved.outputTokens > policy.budgetPerEpisode.maxOutputTokens) {
    return { allowed: false, reason: "OUTPUT_TOKEN_BUDGET" };
  }
  if (reserved.highReasoningCalls > policy.budgetPerEpisode.maxHighReasoningCalls) {
    return { allowed: false, reason: "HIGH_REASONING_BUDGET" };
  }
  return { allowed: true, reserved };
}
