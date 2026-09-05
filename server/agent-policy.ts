import { WRITING_STAGES, type WritingStage } from "../shared/types.js";

export const AGENT_POLICY_VERSION = "dramaflow-agent-policy-v1";

export const WRITING_RUNTIME_POLICY = {
  version: AGENT_POLICY_VERSION,
  maxConcurrentJobs: 2,
  maxJobsPerProject: 2,
  maxRuntimeMs: 2 * 60 * 60 * 1000,
  maxShotBreakdownRuntimeMs: 20 * 60 * 1000,
  callbackTimeoutMs: 15_000,
  terminationGraceMs: 5_000,
  automaticPaidRetries: 0,
} as const;

/** Preserve validated production routes. Cheaper routes need a separate eval
 * and approval before they become production defaults. */
export function writingModelRoute(stage: WritingStage) {
  if (!WRITING_STAGES.includes(stage)) throw new Error(`未知写作阶段：${stage}`);
  const review = ["architecture_review", "cross_unit_review", "adaptation_review"].includes(stage);
  const shotBreakdown = stage === "shot_breakdown";
  const balanced = ["source_index", "script_calibration", "cross_unit_review", "adaptation_review", "continuity_update"].includes(stage);
  return {
    policyVersion: AGENT_POLICY_VERSION,
    tier: balanced ? "balanced" : "reasoning",
    agentRole: review ? "reviewer" : shotBreakdown ? "director" : balanced ? "extractor" : "writer",
    model: balanced ? "gpt-5.6-terra" : "gpt-5.6-sol",
    reasoningEffort: balanced && stage !== "adaptation_review" ? "medium" : "high",
    rationale: review
      ? "审查独立执行；结构与内容硬门禁不允许低成本模型自行放行"
      : shotBreakdown
        ? "拆镜保留导演强模型与高推理质量门，通过逐集并行消除整批串行等待"
        : balanced
          ? "批量抽取、校准和连续性整理使用均衡模型，产物必须经过结构与来源校验"
          : "主线决策、季结构、集纲与成片剧本保留高推理模型",
  };
}

export function agentPolicyCatalog() {
  return {
    version: AGENT_POLICY_VERSION,
    runtime: WRITING_RUNTIME_POLICY,
    tiers: [
      { tier: "deterministic", model: null, tasks: ["queue", "hash", "media_probe", "schema_validation", "archive", "approval_gate"], activation: "production" },
      { tier: "fast", model: "gpt-5.6-luna", tasks: ["triage_proposal", "label_proposal"], activation: "evaluation_only" },
      { tier: "balanced", model: "gpt-5.6-terra", tasks: ["extraction", "calibration", "local_review"], activation: "production" },
      { tier: "reasoning", model: "gpt-5.6-sol", tasks: ["story_architecture", "episode_writing", "director", "architecture_review"], activation: "production" },
      { tier: "specialist", model: null, tasks: ["builtin_image_gen", "provider_video", "jianying_native_caption"], activation: "provider_specific" },
    ],
    writing: Object.fromEntries(WRITING_STAGES.map((stage) => [stage, writingModelRoute(stage)])),
    qualityGate: "schema + source fingerprints + independent review + existing human approval",
    usagePolicy: "unreported token usage and costs remain unknown, never zero",
  };
}
