import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { codexExecutionTelemetry, priceAiCall, summarizeAiUsage } = await import("../build-local/server/ai-usage.js");
const { DramaDatabase } = await import("../build-local/server/database.js");

test("prices official GPT-5.6 usage with cached input and long-context multipliers", () => {
  const regular = priceAiCall({
    provider: "openai-responses",
    pricingProfile: "openai-public",
    requestedModel: "gpt-5.6-sol",
    responseModel: "gpt-5.6-sol",
    inputTokens: 100_000,
    cachedInputTokens: 10_000,
    cacheWriteInputTokens: 0,
    outputTokens: 10_000,
  });
  assert.equal(regular.estimatedCostUsd, 0.755);
  assert.equal(regular.estimatedCacheSavingsUsd, 0.045);

  const longContext = priceAiCall({
    provider: "openai-responses",
    pricingProfile: "openai-public",
    requestedModel: "gpt-5.6-sol",
    responseModel: null,
    inputTokens: 300_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 10_000,
  });
  assert.equal(longContext.estimatedCostUsd, 3.45);

  const custom = priceAiCall({
    provider: "openai-responses",
    pricingProfile: "custom",
    requestedModel: "gpt-5.6-sol",
    responseModel: null,
    inputTokens: 100_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 10_000,
  });
  assert.equal(custom.estimatedCostUsd, null);
});

test("AI run ledger upserts response telemetry idempotently and preserves pricing snapshot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-ai-usage-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("usage", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const run = database.createWritingRun({
    projectId: project.id,
    stage: "five_episode_write",
    scopeKey: "EP036-040",
    manifestPath: join(root, "manifest.json"),
    expectedOutputPath: join(root, "output.json"),
    expectedSchema: {},
    manifestId: "manifest-1",
    callbackTokenHash: "hash",
    codexDeepLink: null,
    idempotencyKey: "usage-test",
  });
  const base = {
    provider: "openai-responses",
    pricingProfile: "openai-public",
    calls: [{
      responseId: "resp_usage_1",
      model: "gpt-5.6-terra",
      responseModel: "gpt-5.6-terra",
      effort: "high",
      status: "in_progress",
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    }],
  };
  database.recordAiRunTelemetry(run.id, base);
  database.recordAiRunTelemetry(run.id, {
    ...base,
    calls: [{
      ...base.calls[0],
      status: "completed",
      usage: {
        input_tokens: 100_000,
        output_tokens: 10_000,
        total_tokens: 110_000,
        input_tokens_details: { cached_tokens: 10_000 },
        output_tokens_details: { reasoning_tokens: 2_000 },
      },
      durationMs: 12_345,
    }],
  });
  const calls = database.listAiRunCalls(project.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].status, "completed");
  assert.equal(calls[0].estimatedCostUsd, 0.3775);
  assert.equal(calls[0].pricingVersion, "openai-public-2026-08-04");
  assert.equal(calls[0].reasoningOutputTokens, 2_000);
  assert.equal(calls[0].durationMs, 12_345);

  const summary = summarizeAiUsage({
    calls,
    runs: database.listWritingRuns(project.id),
    artifacts: [],
    reviews: [],
    episodeStates: [],
  });
  assert.equal(summary.total.callCount, 1);
  assert.equal(summary.byStage[0].key, "five_episode_write");
  assert.equal(summary.byScope[0].key, "EP036-040");
  assert.equal(summary.byModel[0].key, "gpt-5.6-terra");
  assert.equal(summary.quality.estimatedCostPerApprovedEpisodeUsd, null);
});

test("Codex metadata-only executions are traceable without pretending unknown usage is free", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-codex-usage-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("codex-usage", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const run = database.createWritingRun({
    projectId: project.id,
    stage: "unit_outline",
    scopeKey: "U02",
    manifestPath: join(root, "manifest.json"),
    expectedOutputPath: join(root, "output.json"),
    expectedSchema: { executor: "codex" },
    manifestId: "manifest-codex",
    callbackTokenHash: "hash",
    codexDeepLink: null,
    idempotencyKey: "codex-metadata-test",
  });
  const telemetry = codexExecutionTelemetry({
    run,
    responseId: `codex-run:${run.id}:abcdef`,
    requestedModel: "gpt-5.6-sol",
    reasoningEffort: "high",
    requestHash: "a".repeat(64),
    outputHash: "b".repeat(64),
    startedAt: "2026-08-09T00:00:00.000Z",
    completedAt: "2026-08-09T00:00:05.000Z",
  });
  database.recordAiRunTelemetry(run.id, telemetry);
  database.recordAiRunTelemetry(run.id, telemetry);

  const calls = database.listAiRunCalls(project.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "codex-execution");
  assert.equal(calls[0].pricingProfile, "usage-not-reported");
  assert.equal(calls[0].requestedModel, "gpt-5.6-sol");
  assert.equal(calls[0].responseModel, null);
  assert.equal(calls[0].status, "completed-metadata-only");
  assert.equal(calls[0].durationMs, 5_000);
  assert.equal(calls[0].estimatedCostUsd, null);

  const summary = summarizeAiUsage({
    calls,
    runs: [run],
    artifacts: [{
      id: "artifact-1", projectId: project.id, kind: "unit_outline", scopeKey: "U02",
      version: 1, status: "approved", path: join(root, "output.json"), checksum: "b".repeat(64),
      contractRevision: "toonflow-hybrid-v2", metadata: {}, createdAt: run.createdAt, updatedAt: run.updatedAt,
    }],
    reviews: [],
    episodeStates: [],
  });
  assert.equal(summary.total.unpricedCallCount, 1);
  assert.equal(summary.quality.estimatedCostPerApprovedArtifactUsd, null);
});
