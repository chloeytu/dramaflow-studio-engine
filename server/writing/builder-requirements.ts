import { z } from "zod";
import type { DramaDatabase } from "../database.js";
import type { BuilderRequirements } from "../../shared/script-builder.js";
import { readBuilderSource } from "./builder.js";
import { BUILDER_CONTRACT, readBuilderVersion, saveBuilderVersion } from "./builder-store.js";
import { assertProjectWritable } from "../project-folders.js";
import { builderReferencePurposes, referenceMetadata, validateReferenceSelections } from "./builder-references.js";

const unmet = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

const optionalText = z.string().trim().max(10000).optional();
export const requirementsSchema = z.object({
  sourceDocumentId: z.string().uuid().optional(),
  sourceChapterStart: z.number().int().positive().optional(),
  sourceChapterEnd: z.number().int().positive().optional(),
  episodeCount: z.number().int().min(1).max(500).optional(),
  episodeSeconds: z.number().int().positive().optional(),
  minSeconds: z.number().int().positive().optional(),
  maxSeconds: z.number().int().positive().optional(),
  audience: optionalText, genre: optionalText, tone: optionalText, format: optionalText,
  fidelity: z.enum(["close", "balanced", "free"]).optional(), direction: optionalText, scopeNotes: optionalText,
  projectKind: z.enum(["standard", "overseas"]).optional(),
  targetTerritory: optionalText,
  platformModel: optionalText,
  languageMode: z.enum(["english_only", "bilingual", "chinese_room", "mainland_to_overseas"]).optional(),
  contentRating: optionalText,
  productionFootprint: optionalText,
  rightsStatus: z.enum(["owned", "licensed", "permission_granted", "public_domain", "user_provided_unverified", "unknown"]).optional(),
  referenceSelections: z.array(z.object({ documentId: z.string().uuid(), purpose: z.enum(builderReferencePurposes),
    note: z.string().trim().max(2000).optional() }).strict()).max(20).optional(),
}).strict().superRefine((data, context) => {
  if (data.sourceChapterStart && data.sourceChapterEnd && data.sourceChapterEnd < data.sourceChapterStart) context.addIssue({ code: "custom", message: "取材结束章不能早于开始章" });
  if (data.minSeconds && data.maxSeconds && data.minSeconds > data.maxSeconds) context.addIssue({ code: "custom", message: "时长上下限倒置" });
  if (data.episodeSeconds && ((data.minSeconds && data.episodeSeconds < data.minSeconds) || (data.maxSeconds && data.episodeSeconds > data.maxSeconds))) context.addIssue({ code: "custom", message: "目标时长不在所选范围内" });
});

const changedRequirementKeys = (previous: BuilderRequirements | undefined, next: BuilderRequirements) =>
  [...new Set([...Object.keys(previous ?? {}), ...Object.keys(next)])]
    .filter(key => JSON.stringify((previous as Record<string, unknown> | undefined)?.[key] ?? null)
      !== JSON.stringify((next as Record<string, unknown>)[key] ?? null));

function verifySource(database: DramaDatabase, projectId: string, values: BuilderRequirements) {
  validateReferenceSelections(database, projectId, values.referenceSelections);
  if (!values.sourceDocumentId) return;
  const source = readBuilderSource(database, projectId, values.sourceDocumentId);
  if (values.sourceChapterStart && !source.chapters.some(item => item.number === values.sourceChapterStart)) throw unmet("取材开始章不在所选原著内");
  if (values.sourceChapterEnd && !source.chapters.some(item => item.number === values.sourceChapterEnd)) throw unmet("取材结束章不在所选原著内");
  if (values.sourceChapterStart && values.sourceChapterEnd) {
    const actual = source.chapters.filter(item => item.number >= values.sourceChapterStart! && item.number <= values.sourceChapterEnd!);
    if (actual.length !== values.sourceChapterEnd - values.sourceChapterStart + 1) throw unmet("所选原著范围存在缺章，请先补充或明确排除范围");
  }
}

export function saveRequirementsDraft(database: DramaDatabase, projectId: string, data: unknown, expectedId: string | null) {
  const values = requirementsSchema.parse(data);
  verifySource(database, projectId, values);
  return saveBuilderVersion(database, projectId, "requirements:draft", values, { expectedId });
}

/**
 * Source-first analysis deliberately precedes the user's final adaptation
 * decision.  It may therefore use the current requirements draft, but only
 * after the immutable source version and an explicit contiguous chapter range
 * have been saved.  Once a confirmed requirements version exists, the active
 * chain continues to use that approved version until the user confirms a new
 * one; an unrelated draft must not silently replace production inputs.
 */
export function analysisRequirements(database: DramaDatabase, projectId: string, id?: string) {
  const confirmed = readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:confirmed");
  if (confirmed?.artifact.status === "approved") {
    if (id && confirmed.artifact.id !== id) throw unmet("上游资料已变化：原著分析尚未按当前已确认需求校准");
    verifySource(database, projectId, confirmed.data);
    return confirmed;
  }
  const draft = readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:draft");
  if (!draft || (id && draft.artifact.id !== id) || ["stale", "legacy"].includes(draft.artifact.status)) {
    throw unmet("请先保存本项目原著版本与明确取材范围");
  }
  const values = requirementsSchema.parse(draft.data);
  const missing = (["sourceDocumentId", "sourceChapterStart", "sourceChapterEnd"] as const).filter(key => !values[key]);
  if (missing.length) throw unmet(`原著分析范围待补充：${missing.join("、")}`);
  verifySource(database, projectId, values);
  return { ...draft, data: values };
}

export function confirmRequirements(database: DramaDatabase, projectId: string, draftId: string) {
  assertProjectWritable(database, projectId);
  const draft = readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:draft");
  if (!draft || draft.artifact.id !== draftId) throw unmet("需求草稿已更新，请核对当前版本后确认");
  const values = requirementsSchema.parse(draft.data);
  const required = ["sourceDocumentId", "sourceChapterStart", "sourceChapterEnd", "episodeCount", "episodeSeconds", "minSeconds", "maxSeconds", "audience", "genre", "tone", "format", "fidelity", "direction"] as const;
  const overseasRequired = values.projectKind === "overseas"
    ? (["targetTerritory", "platformModel", "languageMode", "contentRating", "productionFootprint", "rightsStatus"] as const) : [];
  const missing = [...required, ...overseasRequired].filter(key => !values[key]);
  if (missing.length) throw unmet(`需求待补充：${missing.join("、")}`);
  verifySource(database, projectId, values);
  const current = readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:confirmed");
  if (current?.artifact.metadata.draftId === draftId && current.artifact.status === "approved") return current;
  const configuration = {
    seasonNumber: 1, seasonEpisodeCount: values.episodeCount, seasonTotalSec: values.episodeCount! * values.episodeSeconds!,
    sourceChapterStart: values.sourceChapterStart, sourceChapterEnd: values.sourceChapterEnd,
    discoveryChapterStart: values.sourceChapterStart, discoveryChapterEnd: values.sourceChapterEnd, selectedSourceEnd: values.sourceChapterEnd,
    targetEpisodeSec: values.episodeSeconds, minNewEpisodeSec: values.minSeconds, maxNewEpisodeSec: values.maxSeconds,
    format: values.format, genreMode: values.genre, theme: `${values.tone}\n${values.direction}`, sourceFidelityMode: values.fidelity,
    batchSize: 5, frozenThroughEpisode: 0, priorSeasonPolicy: "none" as const, contractRevision: BUILDER_CONTRACT as typeof BUILDER_CONTRACT,
  };
  const result = saveBuilderVersion(database, projectId, "requirements:confirmed", values, {
    expectedId: current?.artifact.id ?? null, inputIds: [draftId],
    changedKeys: changedRequirementKeys(current?.data, values),
    metadata: { draftId, sourceDocumentId: values.sourceDocumentId, sourceChecksum: database.getSourceDocument(values.sourceDocumentId!)!.checksum,
      referenceDocuments: referenceMetadata(database, projectId, values.referenceSelections), confirmedBy: "user", confirmedAt: new Date().toISOString() },
    beforeCommit: id => {
      database.saveAdaptationConfig(projectId, configuration);
      database.updateWritingArtifactStatus(id, "approved");
    },
  });
  // Confirmation authorizes planning, never approves episodes or starts a production queue.
  return { ...result, artifact: database.getWritingArtifact(result.artifact.id)! };
}
