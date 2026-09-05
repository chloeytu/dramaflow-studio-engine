import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DramaDatabase } from "../database.js";
import type { BuilderRequirements, BuilderVersion } from "../../shared/script-builder.js";
import {
  OVERSEAS_METHOD_SOURCES,
  OVERSEAS_SKILL_ID,
  overseasBibleSchema,
  type OverseasBible,
  type OverseasSkillStatus,
} from "../../shared/builder-overseas.js";
import { assertProjectWritable } from "../project-folders.js";
import { builderConflict, readBuilderVersion, saveBuilderVersion } from "./builder-store.js";

export const OVERSEAS_SCOPE = "story:overseas-bible";
const SKILL_ROOT = "/Users/chloey/.codex/skills/overseas-writing-skill";

const parseClientOutput = (value: unknown) => {
  try { return JSON.parse(String(value ?? "{}")) as Record<string, unknown>; }
  catch { return {}; }
};

/** Read-only and credential-safe. It never sends a credential or contacts the cloud. */
export function readOverseasSkillStatus(): OverseasSkillStatus {
  const versionPath = join(SKILL_ROOT, "VERSION");
  if (!existsSync(versionPath)) return {
    installed: false, skillId: OVERSEAS_SKILL_ID, publicVersion: null,
    authorization: "unknown", protectedRetrievalAvailable: false,
    message: "海外短剧技能未安装。",
  };
  let publicVersion = readFileSync(versionPath, "utf8").trim() || null;
  try {
    const onlineVersion = JSON.parse(readFileSync(join(SKILL_ROOT, "online-version.json"), "utf8")) as { public_skill_version?: unknown };
    if (typeof onlineVersion.public_skill_version === "string" && onlineVersion.public_skill_version.trim()) {
      publicVersion = onlineVersion.public_skill_version.trim();
    }
  } catch { /* VERSION remains a safe fallback for older public packages. */ }
  let payload: Record<string, unknown> = {};
  try {
    payload = parseClientOutput(execFileSync("python3", [join(SKILL_ROOT, "scripts", "auth_client.py"), "cache-status"], {
      cwd: SKILL_ROOT, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"],
    }));
  } catch (error) {
    payload = parseClientOutput((error as { stdout?: unknown }).stdout);
  }
  const state = String(payload.auth_state ?? "");
  const authorized = state === "local_cache_valid" || state === "cloud_reverified";
  const missing = state === "credential_missing" || state === "local_cache_missing_refreshable";
  return {
    installed: true,
    skillId: OVERSEAS_SKILL_ID,
    publicVersion,
    authorization: authorized ? "authorized" : missing ? "requires_activation" : state.includes("expired") ? "expired" : "unknown",
    protectedRetrievalAvailable: authorized,
    message: authorized
      ? "本机授权缓存可用；正式创作仍须按技能规则先刷新鉴权并完成任务检索。"
      : "技能已安装；云端机制库尚不可用于创作，请在正式生成前激活或重新验证。",
  };
}

function currentRequirements(database: DramaDatabase, projectId: string, expectedId?: string) {
  const value = readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:confirmed");
  if (!value || value.artifact.status !== "approved" || (expectedId && value.artifact.id !== expectedId)) {
    throw builderConflict("请先确认当前项目需求，再建立海外剧开发档案");
  }
  if (value.data.projectKind !== "overseas") throw builderConflict("当前项目未选择海外短剧轨道");
  return value;
}

function assertUnique(items: Array<{ id: string }>, label: string) {
  if (new Set(items.map(item => item.id)).size !== items.length) throw builderConflict(`${label}存在重复ID`);
}

const overseasChangedKeys = (previous: OverseasBible | undefined, next: OverseasBible) =>
  [...new Set([...Object.keys(previous ?? {}), ...Object.keys(next)])]
    .filter(key => JSON.stringify((previous as Record<string, unknown> | undefined)?.[key] ?? null)
      !== JSON.stringify((next as unknown as Record<string, unknown>)[key] ?? null));

export function validateOverseasBible(data: OverseasBible, requirements: BuilderRequirements) {
  const expected = new Map<string, (typeof OVERSEAS_METHOD_SOURCES)[number]>(OVERSEAS_METHOD_SOURCES.map(item => [item.sourceId, item]));
  for (const source of data.sources) {
    const baseline = expected.get(source.sourceId);
    if (baseline && (source.checksum !== baseline.checksum || source.version !== baseline.version)) {
      throw builderConflict(`方法来源“${source.title}”版本或摘要不符，不能冒充已解析基线`);
    }
  }
  for (const source of expected.values()) if (!data.sources.some(item => item.sourceId === source.sourceId)) {
    throw builderConflict(`海外剧方法来源缺失：${source.title}`);
  }
  if (data.goldenThree.map(item => item.episode).sort().join(",") !== "1,2,3") throw builderConflict("黄金三集必须分别登记 EP1、EP2、EP3");
  for (const [items, label] of [
    [data.localizationBeats, "本地化节拍"], [data.paywallLadder, "付费梯子"],
    [data.dialogueBible.globalRules, "台词规则"], [data.dialogueBible.characterVoices, "人物海外声纹"],
    [data.actionBible.rules, "动作规则"], [data.reviewGates, "海外质量门"],
  ] as const) assertUnique(items, label);
  const count = requirements.episodeCount ?? 0;
  for (const item of data.localizationBeats) {
    if ((item.fromEpisode && item.fromEpisode > count) || (item.toEpisode && item.toEpisode > count)
      || (item.fromEpisode && item.toEpisode && item.toEpisode < item.fromEpisode)) throw builderConflict("本地化节拍生效集数越界或倒置");
  }
  if (data.paywallLadder.some(item => item.episode > count)) throw builderConflict("付费梯子集数超出项目体量");
}

export function readOverseasWorkspace(database: DramaDatabase, projectId: string) {
  return {
    document: readBuilderVersion<OverseasBible>(database, projectId, OVERSEAS_SCOPE),
    skillStatus: readOverseasSkillStatus(),
  };
}

export function saveOverseasBible(database: DramaDatabase, projectId: string, input: unknown, expectedId: string | null) {
  assertProjectWritable(database, projectId);
  const data = overseasBibleSchema.parse(input);
  const requirements = currentRequirements(database, projectId, data.requirementsId);
  validateOverseasBible(data, requirements.data);
  const previous = readBuilderVersion<OverseasBible>(database, projectId, OVERSEAS_SCOPE);
  if ((previous?.artifact.id ?? null) !== expectedId) throw builderConflict("海外剧开发档案已更新，请刷新后保存");
  return saveBuilderVersion(database, projectId, OVERSEAS_SCOPE, data, {
    expectedId,
    inputIds: [requirements.artifact.id],
    changedKeys: overseasChangedKeys(previous?.data, data),
    metadata: {
      editor: "workspace_edit",
      methodVersion: data.methodVersion,
      skillId: OVERSEAS_SKILL_ID,
      publicSkillVersion: readOverseasSkillStatus().publicVersion,
      builderDependencies: { [requirements.artifact.id]: [
        "projectKind", "targetTerritory", "platformModel", "languageMode", "contentRating", "productionFootprint", "rightsStatus",
      ] },
      validation: "schema_sources_and_scope_only",
      semanticReview: "pending",
    },
  });
}

export function currentOverseasContext(database: DramaDatabase, projectId: string, requirements: BuilderVersion<BuilderRequirements>) {
  if (requirements.data.projectKind !== "overseas") return null;
  const document = readBuilderVersion<OverseasBible>(database, projectId, OVERSEAS_SCOPE);
  if (!document || document.artifact.status === "stale" || document.data.requirementsId !== requirements.artifact.id) {
    throw builderConflict("海外剧开发档案缺失或已失效；请先核对市场、台词、动作与质量门");
  }
  validateOverseasBible(document.data, requirements.data);
  const skillStatus = readOverseasSkillStatus();
  return {
    data: document.data,
    version: { id: document.artifact.id, checksum: document.artifact.checksum },
    skillStatus,
    pendingGates: document.data.reviewGates.filter(item => item.status !== "checked" && item.status !== "waived").map(item => item.id),
  };
}
