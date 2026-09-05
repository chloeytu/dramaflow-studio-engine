import { z } from "zod";

export const builderExecutionStages = ["analysis", "facts_dialogue", "structure", "scenes", "prose", "review", "revision"] as const;
const providerRouteSchema = z.object({
  stage: z.enum(builderExecutionStages), priority: z.number().int().positive().max(3),
  provider: z.enum(["sensenova", "codex_cli"]),
  model: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/),
  reasoningEffort: z.enum(["max", "provider_default_maximum_available"]),
}).strict().superRefine((route, context) => {
  if (route.provider === "sensenova" && !["glm-5.2", "deepseek-v4-flash"].includes(route.model)) context.addIssue({ code: "custom", message: "SenseNova只允许账户已核验的模型" });
  const fixed = route.provider === "sensenova" && route.model === "deepseek-v4-flash";
  if ((fixed && route.reasoningEffort !== "provider_default_maximum_available") || (!fixed && route.reasoningEffort !== "max")) context.addIssue({ code: "custom", message: fixed ? "该模型没有可调强度，使用服务端最高可用固定配置" : "正式阶段必须使用max" });
});

export const builderExecutionSettingsSchema = z.object({
  mode: z.enum(["manual_steps", "automatic_batches"]),
  routes: z.array(providerRouteSchema).max(builderExecutionStages.length * 3).default([]),
  skillRetrieval: z.literal("required_per_creative_stage"),
  fallbackPolicy: z.literal("quota_exhausted_only"),
  maxRevisionsPerEpisode: z.literal(3),
}).strict();

export type BuilderExecutionSettings = z.infer<typeof builderExecutionSettingsSchema>;
export type BuilderExecutionRoute = BuilderExecutionSettings["routes"][number];
export type BuilderExecutionStage = typeof builderExecutionStages[number];

export interface BuilderExecutionWorkspace {
  draft: import("./script-builder.js").BuilderVersion<BuilderExecutionSettings> | null;
  confirmed: import("./script-builder.js").BuilderVersion<BuilderExecutionSettings> | null;
  localProfiles: { sensenova: boolean; codex_cli: boolean };
  requiresResave: boolean;
  recentRuns: import("./types.js").WritingRun[];
}
