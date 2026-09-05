import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { DramaDatabase } from "../database.js";
import { builderExecutionSettingsSchema, builderExecutionStages, type BuilderExecutionSettings } from "../../shared/builder-execution.js";
import { assertProjectWritable } from "../project-folders.js";
import { builderConflict, readBuilderVersion, saveBuilderVersion } from "./builder-store.js";
import { codexExecutable } from "../codex-runtime.js";

export const executionScopes = { draft: "execution:draft", confirmed: "execution:confirmed" } as const;

function profiles() {
  const adapter = existsSync(resolve(process.env.DRAMAFLOW_ROOT || process.cwd(), "scripts/adapters/screenplay-text-provider.py"));
  return {
    sensenova: adapter && existsSync(`${process.env.HOME}/.hermes/profiles/sensenova-screenwriting/.env`),
    codex_cli: existsSync(codexExecutable()),
  };
}

const safeDefaults: BuilderExecutionSettings = {
  mode: "manual_steps", routes: [], skillRetrieval: "required_per_creative_stage",
  fallbackPolicy: "quota_exhausted_only", maxRevisionsPerEpisode: 3,
};

function safeProjection(version: ReturnType<typeof readBuilderVersion<BuilderExecutionSettings>>) {
  if (!version) return { version: null, requiresResave: false };
  const direct = builderExecutionSettingsSchema.safeParse(version.data);
  if (direct.success) return { version: { ...version, data: direct.data }, requiresResave: false };
  const raw = version.data as unknown as Record<string, unknown>;
  const routes = Array.isArray(raw.routes)
    ? raw.routes.filter(route => route && typeof route === "object"
      && ["sensenova", "codex_cli"].includes(String((route as Record<string, unknown>).provider)))
    : [];
  const cleaned = builderExecutionSettingsSchema.safeParse({ ...raw, routes });
  return { version: { ...version, data: cleaned.success ? cleaned.data : safeDefaults }, requiresResave: true };
}

export function readExecutionWorkspace(database: DramaDatabase, projectId: string) {
  const draft = safeProjection(readBuilderVersion<BuilderExecutionSettings>(database, projectId, executionScopes.draft));
  const confirmed = safeProjection(readBuilderVersion<BuilderExecutionSettings>(database, projectId, executionScopes.confirmed));
  return { draft: draft.version, confirmed: confirmed.version, localProfiles: profiles(),
    requiresResave: draft.requiresResave || confirmed.requiresResave,
    recentRuns: database.listWritingRuns(projectId).filter(run => run.contractRevision === "script-builder-v1"
      && run.expectedSchema.manifestId && run.expectedSchema.batchStart).slice(0, 30) };
}

function validate(data: BuilderExecutionSettings, complete: boolean) {
  const seen = new Set<string>();
  for (const route of data.routes) {
    const key = `${route.stage}:${route.priority}`;
    if (seen.has(key)) throw builderConflict("同一阶段不能有重复优先级");
    seen.add(key);
  }
  if (complete) for (const stage of builderExecutionStages) {
    const routes = data.routes.filter(item => item.stage === stage).sort((a, b) => a.priority - b.priority);
    if (!routes.length || routes.some((item, index) => item.priority !== index + 1)) throw builderConflict(`阶段${stage}缺少路由，或优先级不连续`);
    if (routes.some((item, index) => index && item.provider === routes[index - 1].provider && item.model === routes[index - 1].model)) throw builderConflict(`阶段${stage}存在重复模型，不能伪装成备用路由`);
  }
}

export function saveExecutionDraft(database: DramaDatabase, projectId: string, input: unknown, expectedId: string | null) {
  assertProjectWritable(database, projectId);
  const data = builderExecutionSettingsSchema.parse(input);
  validate(data, false);
  return saveBuilderVersion(database, projectId, executionScopes.draft, data, { expectedId, metadata: { credentialsStored: false, startsProduction: false } });
}

export function confirmExecutionSettings(database: DramaDatabase, projectId: string, draftId: string) {
  assertProjectWritable(database, projectId);
  const draft = readBuilderVersion<BuilderExecutionSettings>(database, projectId, executionScopes.draft);
  if (!draft || draft.artifact.id !== draftId || draft.artifact.status === "stale") throw builderConflict("执行设置草稿已更新或过期");
  const parsed = builderExecutionSettingsSchema.safeParse(draft.data);
  if (!parsed.success) throw builderConflict("执行设置含已退役或不再支持的提供商，请重新保存后再确认");
  validate(parsed.data, true);
  const current = readBuilderVersion<BuilderExecutionSettings>(database, projectId, executionScopes.confirmed);
  if (current?.artifact.metadata.draftId === draftId && current.artifact.status === "approved") return current;
  return saveBuilderVersion(database, projectId, executionScopes.confirmed, parsed.data, { expectedId: current?.artifact.id ?? null,
    inputIds: [draftId], metadata: { draftId, credentialsStored: false, startsProduction: false, confirmedBy: "user", profilesAtConfirm: profiles() },
    beforeCommit: id => database.updateWritingArtifactStatus(id, "approved") });
}
