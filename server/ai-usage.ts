import type {
  AiRunCall,
  AiUsageAggregate,
  AiUsageSummary,
  EpisodeWritingState,
  WritingArtifact,
  WritingReview,
  WritingRun,
} from "../shared/types.js";

export const AI_PRICING_VERSION = "openai-public-2026-08-04";
export const AI_PRICING_SOURCE = "https://developers.openai.com/api/docs/models/compare";

type ModelPricing = {
  model: string;
  inputUsdPerMillion: number;
  cachedInputUsdPerMillion: number;
  cacheWriteUsdPerMillion: number;
  outputUsdPerMillion: number;
  longContextThresholdTokens: number;
  longContextInputMultiplier: number;
  longContextOutputMultiplier: number;
};

const OPENAI_MODEL_PRICING: ModelPricing[] = [
  {
    model: "gpt-5.6-sol",
    inputUsdPerMillion: 5,
    cachedInputUsdPerMillion: 0.5,
    cacheWriteUsdPerMillion: 6.25,
    outputUsdPerMillion: 30,
    longContextThresholdTokens: 272_000,
    longContextInputMultiplier: 2,
    longContextOutputMultiplier: 1.5,
  },
  {
    model: "gpt-5.6-terra",
    inputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.25,
    cacheWriteUsdPerMillion: 3.125,
    outputUsdPerMillion: 15,
    longContextThresholdTokens: 272_000,
    longContextInputMultiplier: 2,
    longContextOutputMultiplier: 1.5,
  },
  {
    model: "gpt-5.6-luna",
    inputUsdPerMillion: 1,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 1.25,
    outputUsdPerMillion: 6,
    longContextThresholdTokens: 272_000,
    longContextInputMultiplier: 2,
    longContextOutputMultiplier: 1.5,
  },
];

export type AiCallTelemetry = {
  provider?: string;
  pricingProfile?: string;
  responseId: string;
  model?: string;
  responseModel?: string;
  effort?: string;
  status?: string;
  requestHash?: string;
  outputHash?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  toolCallCount?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
    };
    output_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
};

/**
 * Build a metadata-only ledger entry for a Codex execution when the executor
 * cannot report provider usage. Keeping this separate from OpenAI response
 * telemetry prevents unknown usage from being priced as zero while still
 * linking the requested route, immutable inputs and output to the run.
 */
export function codexExecutionTelemetry(values: {
  run: WritingRun;
  responseId: string;
  requestedModel: string;
  reasoningEffort: string;
  requestHash: string;
  outputHash: string;
  startedAt?: string;
  completedAt?: string;
}) {
  const startedAt = values.startedAt ?? values.run.createdAt;
  const completedAt = values.completedAt ?? new Date().toISOString();
  const startMs = Date.parse(startedAt);
  const completedMs = Date.parse(completedAt);
  return {
    provider: "codex-execution",
    pricingProfile: "usage-not-reported",
    calls: [{
      responseId: values.responseId,
      model: values.requestedModel,
      effort: values.reasoningEffort,
      status: "completed-metadata-only",
      requestHash: values.requestHash,
      outputHash: values.outputHash,
      startedAt,
      completedAt,
      durationMs:
        Number.isFinite(startMs) && Number.isFinite(completedMs)
          ? Math.max(0, completedMs - startMs)
          : undefined,
    }],
  } satisfies {
    provider: string;
    pricingProfile: string;
    calls: AiCallTelemetry[];
  };
}

function nonNegativeInteger(value: unknown) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function pricingFor(model: string) {
  const normalized = model === "gpt-5.6" ? "gpt-5.6-sol" : model;
  return OPENAI_MODEL_PRICING.find(
    (item) => normalized === item.model || normalized.startsWith(`${item.model}-`),
  );
}

function roundUsd(value: number) {
  return Math.round(value * 100_000_000) / 100_000_000;
}

export function priceAiCall(values: {
  provider: string;
  pricingProfile: string;
  requestedModel: string;
  responseModel: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
}) {
  const model = values.responseModel || values.requestedModel;
  const pricing = pricingFor(model);
  if (
    values.provider !== "openai-responses" ||
    values.pricingProfile !== "openai-public" ||
    !pricing
  ) {
    return {
      pricingVersion: null,
      pricingSource: null,
      inputUsdPerMillion: null,
      cachedInputUsdPerMillion: null,
      cacheWriteUsdPerMillion: null,
      outputUsdPerMillion: null,
      estimatedCostUsd: null,
      estimatedCacheSavingsUsd: null,
    };
  }
  const inputMultiplier =
    values.inputTokens > pricing.longContextThresholdTokens
      ? pricing.longContextInputMultiplier
      : 1;
  const outputMultiplier =
    values.inputTokens > pricing.longContextThresholdTokens
      ? pricing.longContextOutputMultiplier
      : 1;
  const cached = Math.min(values.inputTokens, values.cachedInputTokens);
  const cacheWrite = Math.min(
    Math.max(0, values.inputTokens - cached),
    values.cacheWriteInputTokens,
  );
  const uncached = Math.max(0, values.inputTokens - cached - cacheWrite);
  const estimatedCostUsd =
    (uncached / 1_000_000) * pricing.inputUsdPerMillion * inputMultiplier +
    (cached / 1_000_000) * pricing.cachedInputUsdPerMillion * inputMultiplier +
    (cacheWrite / 1_000_000) * pricing.cacheWriteUsdPerMillion * inputMultiplier +
    (values.outputTokens / 1_000_000) * pricing.outputUsdPerMillion * outputMultiplier;
  const estimatedCacheSavingsUsd =
    (cached / 1_000_000) *
    (pricing.inputUsdPerMillion - pricing.cachedInputUsdPerMillion) *
    inputMultiplier;
  return {
    pricingVersion: AI_PRICING_VERSION,
    pricingSource: AI_PRICING_SOURCE,
    inputUsdPerMillion: pricing.inputUsdPerMillion,
    cachedInputUsdPerMillion: pricing.cachedInputUsdPerMillion,
    cacheWriteUsdPerMillion: pricing.cacheWriteUsdPerMillion,
    outputUsdPerMillion: pricing.outputUsdPerMillion,
    estimatedCostUsd: roundUsd(estimatedCostUsd),
    estimatedCacheSavingsUsd: roundUsd(estimatedCacheSavingsUsd),
  };
}

export function normalizeAiCallTelemetry(
  run: WritingRun,
  telemetry: AiCallTelemetry,
  sequence: number,
) {
  const usage = telemetry.usage ?? {};
  const inputTokens = nonNegativeInteger(usage.input_tokens);
  const cachedInputTokens = nonNegativeInteger(
    usage.input_tokens_details?.cached_tokens,
  );
  const cacheWriteInputTokens = nonNegativeInteger(
    usage.input_tokens_details?.cache_write_tokens,
  );
  const outputTokens = nonNegativeInteger(usage.output_tokens);
  const totalTokens = Math.max(
    inputTokens + outputTokens,
    nonNegativeInteger(usage.total_tokens),
  );
  const reasoningOutputTokens = Math.min(
    outputTokens,
    nonNegativeInteger(usage.output_tokens_details?.reasoning_tokens),
  );
  const provider = telemetry.provider?.trim() || "openai-responses";
  const pricingProfile = telemetry.pricingProfile?.trim() || "unknown";
  const requestedModel = telemetry.model?.trim() || "unknown";
  const responseModel = telemetry.responseModel?.trim() || null;
  return {
    runId: run.id,
    projectId: run.projectId,
    stage: run.stage,
    scopeKey: run.scopeKey,
    provider,
    pricingProfile,
    responseId: telemetry.responseId,
    sequence,
    requestedModel,
    responseModel,
    reasoningEffort: telemetry.effort?.trim() || null,
    status: telemetry.status?.trim() || "unknown",
    requestHash: telemetry.requestHash?.trim() || null,
    outputHash: telemetry.outputHash?.trim() || null,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    toolCallCount: nonNegativeInteger(telemetry.toolCallCount),
    durationMs: nonNegativeInteger(telemetry.durationMs),
    startedAt: telemetry.startedAt?.trim() || null,
    completedAt: telemetry.completedAt?.trim() || null,
    usageJson: usage,
    ...priceAiCall({
      provider,
      pricingProfile,
      requestedModel,
      responseModel,
      inputTokens,
      cachedInputTokens,
      cacheWriteInputTokens,
      outputTokens,
    }),
  };
}

function aggregate(calls: AiRunCall[], key: string, label: string): AiUsageAggregate {
  const priced = calls.filter((call) => call.estimatedCostUsd != null);
  return {
    key,
    label,
    callCount: calls.length,
    runCount: new Set(calls.map((call) => call.runId)).size,
    inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
    cachedInputTokens: calls.reduce((sum, call) => sum + call.cachedInputTokens, 0),
    cacheWriteInputTokens: calls.reduce((sum, call) => sum + call.cacheWriteInputTokens, 0),
    outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
    reasoningOutputTokens: calls.reduce((sum, call) => sum + call.reasoningOutputTokens, 0),
    totalTokens: calls.reduce((sum, call) => sum + call.totalTokens, 0),
    toolCallCount: calls.reduce((sum, call) => sum + call.toolCallCount, 0),
    durationMs: calls.reduce((sum, call) => sum + call.durationMs, 0),
    estimatedCostUsd: roundUsd(
      priced.reduce((sum, call) => sum + (call.estimatedCostUsd ?? 0), 0),
    ),
    estimatedCacheSavingsUsd: roundUsd(
      calls.reduce((sum, call) => sum + (call.estimatedCacheSavingsUsd ?? 0), 0),
    ),
    unpricedCallCount: calls.length - priced.length,
  };
}

function grouped(calls: AiRunCall[], keyFor: (call: AiRunCall) => string) {
  const groups = new Map<string, AiRunCall[]>();
  for (const call of calls) {
    const key = keyFor(call);
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }
  return [...groups.entries()]
    .map(([key, values]) => aggregate(values, key, key))
    .sort((left, right) => right.estimatedCostUsd - left.estimatedCostUsd || left.key.localeCompare(right.key));
}

export function summarizeAiUsage(values: {
  calls: AiRunCall[];
  runs: WritingRun[];
  artifacts: WritingArtifact[];
  reviews: WritingReview[];
  episodeStates: EpisodeWritingState[];
}): AiUsageSummary {
  const total = aggregate(values.calls, "project", "全项目");
  const trackedRunIds = new Set(values.calls.map((call) => call.runId));
  const trackedRuns = values.runs.filter((run) => trackedRunIds.has(run.id));
  const trackedArtifactIds = new Set(
    trackedRuns
      .map((run) => run.outputArtifactId)
      .filter((item): item is string => Boolean(item)),
  );
  const approvedArtifacts = values.artifacts.filter(
    (item) => item.status === "approved" && trackedArtifactIds.has(item.id),
  );
  const approvedArtifactIds = new Set(approvedArtifacts.map((item) => item.id));
  const approvedEpisodes = values.episodeStates.filter(
    (item) =>
      item.status === "approved" &&
      Boolean(item.approvedArtifactId) &&
      approvedArtifactIds.has(item.approvedArtifactId!),
  );
  const terminalRuns = trackedRuns.filter(
    (run) => run.status === "failed" || Boolean(run.outputArtifactId),
  );
  const successfulRuns = terminalRuns.filter((run) => Boolean(run.outputArtifactId));
  const reviewPassCount = values.reviews.filter((review) => review.verdict === "pass").length;
  return {
    currency: "USD",
    estimated: true,
    pricingVersions: [...new Set(values.calls.map((call) => call.pricingVersion).filter((item): item is string => Boolean(item)))],
    total,
    byStage: grouped(values.calls, (call) => call.stage),
    byScope: grouped(values.calls, (call) => call.scopeKey),
    byModel: grouped(
      values.calls,
      (call) => call.responseModel || call.requestedModel,
    ),
    quality: {
      terminalRunCount: terminalRuns.length,
      successfulRunCount: successfulRuns.length,
      failedRunCount: terminalRuns.length - successfulRuns.length,
      runSuccessRate: terminalRuns.length ? successfulRuns.length / terminalRuns.length : null,
      approvedArtifactCount: approvedArtifacts.length,
      awaitingHumanArtifactCount: values.artifacts.filter(
        (item) => item.status === "awaiting_human" && trackedArtifactIds.has(item.id),
      ).length,
      approvedEpisodeCount: approvedEpisodes.length,
      reviewCount: values.reviews.length,
      reviewPassCount,
      reviewPassRate: values.reviews.length ? reviewPassCount / values.reviews.length : null,
      estimatedCostPerApprovedArtifactUsd: approvedArtifacts.length && values.calls.length && total.unpricedCallCount === 0
        ? roundUsd(total.estimatedCostUsd / approvedArtifacts.length)
        : null,
      estimatedCostPerApprovedEpisodeUsd: approvedEpisodes.length && values.calls.length && total.unpricedCallCount === 0
        ? roundUsd(total.estimatedCostUsd / approvedEpisodes.length)
        : null,
    },
  };
}
