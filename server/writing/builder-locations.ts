import type { DramaDatabase } from "../database.js";
import { locationRegistrySchema, canonicalLocationName, normalizeLocationName,
  type LocationEntry, type LocationRegistry } from "../../shared/builder-locations.js";
import type { BuilderAnalysis } from "../../shared/builder-craft.js";
import type { BuilderScenes } from "../../shared/builder-structure.js";
import { assertProjectWritable } from "../project-folders.js";
import { changedKeys, craftScopes, current, requirements } from "./builder-craft.js";
import { builderConflict, readBuilderArtifact, readBuilderVersion, saveBuilderVersion } from "./builder-store.js";
import { currentOverseasContext } from "./builder-overseas.js";

export const locationScopes = { draft: "locations:draft", confirmed: "locations:confirmed" } as const;

function latestSceneVersions(database: DramaDatabase, projectId: string) {
  const scopes = [...new Set(database.listWritingArtifacts(projectId, "builder_document")
    .map(item => item.scopeKey).filter(scope => /^scenes:\d+:(?:draft|locked)$/.test(scope)))];
  return scopes.map(scope => readBuilderVersion<BuilderScenes>(database, projectId, scope)).filter(Boolean) as Array<ReturnType<typeof readBuilderVersion<BuilderScenes>> & {}>;
}

export function readLocationRegistryWorkspace(database: DramaDatabase, projectId: string) {
  const draft = readBuilderVersion<LocationRegistry>(database, projectId, locationScopes.draft);
  const confirmed = readBuilderVersion<LocationRegistry>(database, projectId, locationScopes.confirmed);
  const usage = new Map<string, { locationId: string; sceneCards: Array<{ episode: number; sceneId: string }>;
    assets: Array<{ assetId: string; canonicalName: string; status: string }> }>();
  const row = (locationId: string) => {
    const existing = usage.get(locationId);
    if (existing) return existing;
    const created = { locationId, sceneCards: [], assets: [] };
    usage.set(locationId, created); return created;
  };
  for (const version of latestSceneVersions(database, projectId)) {
    for (const scene of version.data.scenes) if (scene.locationId) {
      const target = row(scene.locationId);
      if (!target.sceneCards.some(item => item.episode === scene.episode && item.sceneId === scene.id)) {
        target.sceneCards.push({ episode: scene.episode, sceneId: scene.id });
      }
    }
  }
  for (const asset of database.listProjectAssetDefinitions(projectId)) {
    const locationId = asset.kind === "scene" ? asset.sceneProfile?.locationId : undefined;
    if (!locationId) continue;
    row(locationId).assets.push({ assetId: asset.id, canonicalName: asset.canonicalName, status: asset.status });
  }
  return { draft, confirmed, usage: [...usage.values()].sort((a, b) => a.locationId.localeCompare(b.locationId)) };
}

function validateRegistry(database: DramaDatabase, projectId: string, data: LocationRegistry, complete: boolean,
  previous?: LocationRegistry) {
  const req = requirements(database, projectId, data.requirementsId);
  const analysis = current<BuilderAnalysis>(database, projectId, craftScopes.analysis, data.analysisId);
  if (analysis.data.requirementsId !== req.artifact.id) throw builderConflict("场景名称表未对齐当前原著分析");
  const ids = new Set(data.locations.map(item => item.id));
  if (ids.size !== data.locations.length) throw builderConflict("场景名称表存在重复ID");
  const byId = new Map(data.locations.map(item => [item.id, item]));
  const anchors = new Map(analysis.data.anchors.map(item => [item.id, item]));
  for (const location of data.locations) {
    if (location.parentLocationId === location.id) throw builderConflict(`场景“${location.canonicalName}”不能把自己设为母场景`);
    const parent = location.parentLocationId ? byId.get(location.parentLocationId) : null;
    if (location.parentLocationId && !parent) throw builderConflict(`场景“${location.canonicalName}”引用了不存在的母场景`);
    if (parent && parent.parentLocationId) throw builderConflict("场景名称只允许母场景加一层子区域，避免资产层级失控");
    if (parent) {
      const expected = canonicalLocationName(parent.canonicalName, location.subspaceName);
      if (!location.subspaceName || location.canonicalName !== expected) throw builderConflict(`子区域必须统一命名为“${expected || "母场景·子区域"}”`);
    } else if (location.subspaceName) throw builderConflict(`母场景“${location.canonicalName}”不能填写子区域名`);
    if (location.origin === "source" && complete && !location.evidence.length) throw builderConflict(`原著场景“${location.canonicalName}”缺少出处`);
    if (location.origin === "adaptation" && !location.decision.note.trim()) throw builderConflict(`改编新增场景“${location.canonicalName}”必须说明必要性`);
    for (const evidence of location.evidence) {
      const anchor = anchors.get(evidence.anchorId);
      if (!anchor || !anchor.text.includes(evidence.sourceName)) throw builderConflict(`场景“${location.canonicalName}”的原著名称没有逐字落在所选出处中`);
      if (![location.canonicalName, ...location.aliases].includes(evidence.sourceName)) throw builderConflict(`原著写法“${evidence.sourceName}”必须登记为规范名称或别名`);
    }
    const old = previous?.locations.find(item => item.id === location.id);
    if (complete && old && old.canonicalName !== location.canonicalName) {
      if (location.decision.basis !== "user_override" || !location.decision.note.trim()) throw builderConflict("修改规范场景名必须登记用户裁决与理由");
      if (location.decision.version <= old.decision.version) throw builderConflict("修改规范场景名必须提升裁决版本");
      if (!location.aliases.includes(old.canonicalName)) throw builderConflict("修改后的场景必须保留旧规范名作为别名");
    }
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw builderConflict("母场景与子区域形成循环引用");
    if (visited.has(id)) return;
    visiting.add(id); const parent = byId.get(id)?.parentLocationId; if (parent) visit(parent);
    visiting.delete(id); visited.add(id);
  };
  data.locations.forEach(item => visit(item.id));
  if (complete) {
    if (data.locations.some(item => item.status !== "confirmed")) throw builderConflict("仍有待确认场景，不能锁定名称总表");
    const names = new Map<string, string>();
    for (const location of data.locations) for (const value of [location.canonicalName, ...location.aliases]) {
      const key = normalizeLocationName(value), owner = names.get(key);
      if (owner && owner !== location.id) throw builderConflict(`场景名称或别名“${value}”同时指向多个场景，请先消除歧义`);
      names.set(key, location.id);
    }
  }
  return { req, analysis };
}

export function saveLocationRegistryDraft(database: DramaDatabase, projectId: string, input: unknown, expectedId: string | null,
  generationReceipt?: import("../../shared/builder-batch.js").GenerationReceipt) {
  assertProjectWritable(database, projectId);
  const data = locationRegistrySchema.parse(input);
  const currentConfirmed = readBuilderVersion<LocationRegistry>(database, projectId, locationScopes.confirmed);
  const { req, analysis } = validateRegistry(database, projectId, data, false, currentConfirmed?.data);
  const overseas = currentOverseasContext(database, projectId, req);
  const old = readBuilderVersion<LocationRegistry>(database, projectId, locationScopes.draft);
  if ((old?.artifact.id ?? null) !== expectedId) throw builderConflict("场景名称表版本已更新，请刷新后保存");
  return saveBuilderVersion(database, projectId, locationScopes.draft, data, { expectedId,
    inputIds: [req.artifact.id, analysis.artifact.id, ...(overseas ? [overseas.version.id] : [])], changedKeys: changedKeys(old?.data, data),
    metadata: { editor: generationReceipt ? "model_draft" : "workspace_edit", generationReceipt: generationReceipt ?? null,
      builderDependencies: { [analysis.artifact.id]: ["anchors"], ...(overseas ? { [overseas.version.id]: [] } : {}) }, semanticReview: "pending" },
    beforeCommit: generationReceipt ? artifactId => database.updateWritingRun(generationReceipt.runId, {
      status: "awaiting_human", outputArtifactId: artifactId, errorMessage: null,
      progressMessage: "场景名称总表工作稿已生成，等待核对原著别名与母子区域", heartbeatAt: new Date().toISOString(),
    }) : undefined });
}

function locationChangeKeys(previous: LocationRegistry | undefined, next: LocationRegistry) {
  return changedKeys(previous, next).filter(key => key === "locations" || key.startsWith("locations:"));
}

function synchronizeOpenSceneDraftNames(database: DramaDatabase, projectId: string, registryId: string, data: LocationRegistry) {
  const locations = new Map(data.locations.map(item => [item.id, item.canonicalName]));
  const scopes = [...new Set(database.listWritingArtifacts(projectId, "builder_document").map(item => item.scopeKey)
    .filter(scope => /^scenes:\d+:draft$/.test(scope)))];
  for (const scope of scopes) {
    const version = readBuilderVersion<BuilderScenes>(database, projectId, scope);
    if (!version) continue;
    const changedSceneIds: string[] = [];
    const changedLocationIds = new Set<string>();
    const scenes = version.data.scenes.map(scene => {
      const canonical = scene.locationId ? locations.get(scene.locationId) : null;
      if (!canonical || canonical === scene.location) return scene;
      changedSceneIds.push(scene.id);
      if (scene.locationId) changedLocationIds.add(scene.locationId);
      return { ...scene, location: canonical };
    });
    if (!changedSceneIds.length) continue;
    const dependencies = version.artifact.metadata.builderDependencies as Record<string, string[]> | undefined;
    const inputIds = [...new Set([...Object.keys(dependencies ?? {}), registryId])]
      .filter(id => database.getWritingArtifact(id)?.projectId === projectId);
    saveBuilderVersion(database, projectId, scope, { ...version.data, locationRegistryId: registryId, scenes }, { expectedId: version.artifact.id,
      inputIds, changedKeys: changedSceneIds.map(id => `scenes:${id}`), metadata: { ...version.artifact.metadata,
        editor: "canonical_location_sync", synchronizedFromLocationRegistryId: registryId,
        builderDependencies: { ...(dependencies ?? {}), [registryId]: [...changedLocationIds].map(id => `locations:${id}`) } } });
  }
}

export function confirmLocationRegistry(database: DramaDatabase, projectId: string, draftId: string) {
  assertProjectWritable(database, projectId);
  const draft = readBuilderArtifact<LocationRegistry>(database, projectId, draftId);
  if (draft.artifact.scopeKey !== locationScopes.draft || ["stale", "legacy"].includes(draft.artifact.status)) throw builderConflict("场景名称表草稿已更新或失效");
  const old = readBuilderVersion<LocationRegistry>(database, projectId, locationScopes.confirmed);
  const { req, analysis } = validateRegistry(database, projectId, draft.data, true, old?.data);
  const overseas = currentOverseasContext(database, projectId, req);
  if (old?.artifact.metadata.draftId === draftId && old.artifact.status === "approved") return old;
  const result = saveBuilderVersion(database, projectId, locationScopes.confirmed, draft.data, {
    expectedId: old?.artifact.id ?? null, inputIds: [draftId, req.artifact.id, analysis.artifact.id, ...(overseas ? [overseas.version.id] : [])],
    changedKeys: locationChangeKeys(old?.data, draft.data), metadata: { draftId, confirmedBy: "user",
      confirmedAt: new Date().toISOString(), builderDependencies: { [analysis.artifact.id]: ["anchors"],
        ...(overseas ? { [overseas.version.id]: [] } : {}) } },
    beforeCommit: id => database.updateWritingArtifactStatus(id, "approved"),
  });
  synchronizeOpenSceneDraftNames(database, projectId, result.artifact.id, result.data);
  return result;
}

export function currentLocationRegistry(database: DramaDatabase, projectId: string) {
  const registry = readBuilderVersion<LocationRegistry>(database, projectId, locationScopes.confirmed);
  if (!registry || registry.artifact.status !== "approved") throw builderConflict("请先核对并锁定本项目场景名称总表");
  validateRegistry(database, projectId, registry.data, true, registry.data);
  return registry;
}

// A locked scene may keep using an older approved registry version when a later
// edit changed only unrelated location IDs. Relevant renames invalidate that
// scene through its locations:<id> dependency selector.
export function locationRegistryVersion(database: DramaDatabase, projectId: string, registryId: string, usedLocationIds: string[] = []) {
  const registry = readBuilderArtifact<LocationRegistry>(database, projectId, registryId);
  if (registry.artifact.scopeKey !== locationScopes.confirmed || !registry.artifact.metadata.confirmedBy) {
    throw builderConflict("分场绑定的场景名称总表未确认或已失效");
  }
  if (registry.artifact.status !== "approved") {
    const active = currentLocationRegistry(database, projectId);
    const before = new Map(registry.data.locations.map(item => [item.id, item]));
    const after = new Map(active.data.locations.map(item => [item.id, item]));
    if (usedLocationIds.some(id => JSON.stringify(before.get(id) ?? null) !== JSON.stringify(after.get(id) ?? null))) {
      throw builderConflict("分场引用的场景名称或规则已变化，请重新绑定并复核");
    }
  }
  validateRegistry(database, projectId, registry.data, true, registry.data);
  return registry;
}

export function resolveRegisteredLocation(registry: LocationRegistry, value: string) {
  const key = normalizeLocationName(value);
  const matches = registry.locations.filter(item => [item.canonicalName, ...item.aliases]
    .some(candidate => normalizeLocationName(candidate) === key));
  return matches.length === 1 ? { status: "resolved" as const, location: matches[0] }
    : matches.length > 1 ? { status: "ambiguous" as const, matches }
      : { status: "unregistered" as const, matches: [] as LocationEntry[] };
}
