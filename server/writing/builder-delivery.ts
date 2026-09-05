import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { DramaDatabase } from "../database.js";
import type { BuilderRequirements, BuilderVersion } from "../../shared/script-builder.js";
import type { BuilderAnalysis, BuilderDialogue, BuilderFacts } from "../../shared/builder-craft.js";
import type { BuilderStructure } from "../../shared/builder-structure.js";
import { seasonReviewDimensions, seasonReviewSchema, type BuilderDeliveryPackage, type BuilderDeliveryReadiness,
  type BuilderSeasonReview, type SeasonReview } from "../../shared/builder-delivery.js";
import type { BuilderBatch, GenerationReceipt } from "../../shared/builder-batch.js";
import { assertProjectWritable, isInside } from "../project-folders.js";
import { builderConflict, readBuilderVersion, saveBuilderVersion } from "./builder-store.js";
import { readCraftDocuments } from "./builder-craft.js";
import { structureScopes } from "./builder-structure.js";
import { readBatch, verifyGenerationReceipt } from "./builder-batch.js";
import { readContinuityContext, readLearningContext } from "./builder-continuity.js";
import { sha256, writingRoot } from "./parser.js";
import { readSelectedReferenceContext } from "./builder-references.js";
import { OVERSEAS_SCOPE, currentOverseasContext, readOverseasSkillStatus } from "./builder-overseas.js";
import type { OverseasBible } from "../../shared/builder-overseas.js";

export const deliveryScopes = { review: "delivery:season-review", package: "delivery:package" } as const;

function expectedStarts(count: number) {
  return Array.from({ length: Math.ceil(count / 5) }, (_, index) => index * 5 + 1);
}

export function deliveryReadiness(database: DramaDatabase, projectId: string): BuilderDeliveryReadiness {
  const requirements = readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:confirmed");
  const count = requirements?.data.episodeCount ?? null;
  const starts = count ? expectedStarts(count) : [];
  const missingBatchStarts: number[] = [], unfinishedBatchStarts: number[] = [], staleBatchStarts: number[] = [];
  for (const start of starts) {
    const batch = readBatch(database, projectId, start);
    if (!batch) missingBatchStarts.push(start);
    else {
      if (batch.artifact.status === "stale") staleBatchStarts.push(start);
      if (batch.data.status !== "closed") unfinishedBatchStarts.push(start);
    }
  }
  // A season-review run must not make its own immutable input unreadable while
  // it is queued/running. Only unfinished upstream batch work blocks readiness.
  const activeRunIds = database.listWritingRuns(projectId).filter(run => run.contractRevision === "script-builder-v1"
    && run.expectedSchema.manifestId && run.expectedSchema.actionKind !== "season_review"
    && ["queued", "running", "validating"].includes(run.status)).map(run => run.id);
  const reasons: string[] = [];
  if (!requirements || requirements.artifact.status !== "approved" || !count) reasons.push("项目需求尚未确认");
  if (requirements?.data.projectKind === "overseas") {
    const overseas = readBuilderVersion<OverseasBible>(database, projectId, OVERSEAS_SCOPE);
    if (!overseas || overseas.artifact.status === "stale" || overseas.data.requirementsId !== requirements.artifact.id) {
      reasons.push("海外剧开发档案缺失或已失效");
    } else {
      const pending = overseas.data.reviewGates.filter(item => item.status !== "checked" && item.status !== "waived");
      if (pending.length) reasons.push(`海外质量门尚有 ${pending.length} 项未完成`);
    }
    if (!readOverseasSkillStatus().protectedRetrievalAvailable) reasons.push("海外短剧机制库尚未激活或授权已过期");
  }
  const structure = readBuilderVersion<BuilderStructure>(database, projectId, structureScopes.confirmed);
  if (!structure || structure.artifact.status !== "approved") reasons.push("整体结构尚未确认或已失效");
  if (missingBatchStarts.length) reasons.push(`缺少批次：${missingBatchStarts.join("、")}`);
  if (unfinishedBatchStarts.length) reasons.push(`批次尚未结束：${unfinishedBatchStarts.join("、")}`);
  if (staleBatchStarts.length) reasons.push(`批次上游已变化：${staleBatchStarts.join("、")}`);
  if (activeRunIds.length) reasons.push("仍有模型任务正在排队或执行");
  return { readyForSeasonReview: reasons.length === 0, episodeCount: count, expectedBatchStarts: starts,
    missingBatchStarts, unfinishedBatchStarts, staleBatchStarts, activeRunIds, reasons };
}

function currentInputs(database: DramaDatabase, projectId: string) {
  const readiness = deliveryReadiness(database, projectId);
  if (!readiness.readyForSeasonReview || !readiness.episodeCount) throw builderConflict(`全剧复核尚未就绪：${readiness.reasons.join("；")}`);
  const requirements = readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:confirmed")!;
  const overseas = currentOverseasContext(database, projectId, requirements);
  const structure = readBuilderVersion<BuilderStructure>(database, projectId, structureScopes.confirmed)!;
  const craft = readCraftDocuments(database, projectId);
  if (!craft.analysis || !craft.facts || !craft.dialogue || [craft.analysis, craft.facts, craft.dialogue].some(item => item.artifact.status === "stale")) {
    throw builderConflict("原著分析、人物规则、声文分析或台词圣经缺失/已失效");
  }
  const batches = readiness.expectedBatchStarts.map(start => readBatch(database, projectId, start)!) as BuilderVersion<BuilderBatch>[];
  return { readiness, requirements, overseas, structure, analysis: craft.analysis as BuilderVersion<BuilderAnalysis>,
    facts: craft.facts as BuilderVersion<BuilderFacts>, dialogue: craft.dialogue as BuilderVersion<BuilderDialogue>, batches };
}

export function seasonReviewInput(database: DramaDatabase, projectId: string) {
  const inputs = currentInputs(database, projectId);
  const episodes = inputs.batches.flatMap(batch => batch.data.episodes.map(item => ({ episode: item.episode, text: item.text,
    checksum: item.checksum, revisionCount: item.revisionCount, state: item.state, remainingIssueIds: item.remainingIssueIds }))).sort((a, b) => a.episode - b.episode);
  const sourceCoverage = inputs.analysis.data.events.map(event => ({ eventId: event.id, title: event.title,
    episodeNumbers: inputs.structure.data.episodes.filter(card => card.sourceEventIds.includes(event.id)).map(card => card.episode),
    decision: inputs.structure.data.eventDecisions.find(item => item.eventId === event.id) ?? null }));
  const continuity = readContinuityContext(database, projectId, inputs.readiness.episodeCount! + 1);
  const learning = readLearningContext(database, projectId, inputs.readiness.episodeCount! + 1);
  const inputDependencies: Record<string, string[]> = {
    [inputs.requirements.artifact.id]: [], [inputs.structure.artifact.id]: [], [inputs.analysis.artifact.id]: [],
    [inputs.facts.artifact.id]: [], [inputs.dialogue.artifact.id]: [], ...(inputs.overseas ? { [inputs.overseas.version.id]: [] } : {}),
    ...continuity.inputDependencies, ...learning.inputDependencies,
    ...Object.fromEntries(inputs.batches.map(batch => [batch.artifact.id, []])),
  };
  const payload = { requirements: inputs.requirements.data, overseas: inputs.overseas,
    references: readSelectedReferenceContext(database, projectId, inputs.requirements.data),
    structure: inputs.structure.data, analysis: {
    assets: inputs.analysis.data.assets, events: inputs.analysis.data.events,
  }, characters: inputs.facts.data.characters, dialogue: inputs.dialogue.data, episodes, sourceCoverage,
    continuity, learning, unresolvedBatchIssues: inputs.batches.flatMap(batch => batch.data.remainingIssues), inputDependencies,
    instructions: "累计回读全剧。只根据实际集文、结构、来源事件、声音卡和连续性检查主线闭合、人物成长、声线演变、情绪兑现、未回收状态、重复、来源覆盖与时长分布；不直接改稿。" };
  return { ...payload, inputChecksum: sha256(JSON.stringify(payload)) };
}

export function acceptSeasonReview(database: DramaDatabase, projectId: string, raw: unknown, rawReceipt: unknown, allowTestDouble = false) {
  const input = seasonReviewInput(database, projectId);
  const report = seasonReviewSchema.parse(raw);
  const receipt = verifyGenerationReceipt(database, projectId, rawReceipt, input.inputChecksum, ["adaptation_review"], raw as object, allowTestDouble);
  if (report.inputChecksum !== input.inputChecksum) throw builderConflict("全剧复核针对的不是当前全剧版本");
  const seen = new Set<string>(), issueIds = new Set<string>();
  const corpus = `${input.episodes.map(item => item.text).join("\n")}\n${JSON.stringify(input.structure)}\n${JSON.stringify(input.dialogue)}`;
  for (const check of report.checks) {
    if (seen.has(check.dimension) || !corpus.includes(check.quote)) throw builderConflict("全剧复核维度重复或证据不属于实际剧本/结构");
    if (check.episodeNumbers.some(number => number > input.requirements.episodeCount!)) throw builderConflict("全剧复核集数超出项目体量");
    seen.add(check.dimension);
  }
  for (const dimension of seasonReviewDimensions) if (!seen.has(dimension)) throw builderConflict("全剧复核没有覆盖全部维度");
  for (const issue of report.issues) {
    if (issueIds.has(issue.id) || !corpus.includes(issue.quote) || issue.episodeNumbers.some(number => number > input.requirements.episodeCount!)) {
      throw builderConflict("全剧问题ID重复、证据不存在或集数越界");
    }
    issueIds.add(issue.id);
  }
  for (const check of report.checks) if ((check.verdict === "issue") !== report.issues.some(issue => issue.dimension === check.dimension)) {
    throw builderConflict("全剧复核结论与问题表矛盾");
  }
  const previous = readBuilderVersion<BuilderSeasonReview>(database, projectId, deliveryScopes.review);
  const data: BuilderSeasonReview = { inputChecksum: input.inputChecksum, report, receipt, inputDependencies: input.inputDependencies };
  return saveBuilderVersion(database, projectId, deliveryScopes.review, data, { expectedId: previous?.artifact.id ?? null,
    inputIds: Object.keys(input.inputDependencies), metadata: { issueCount: report.issues.length, userApproval: false, published: false,
      builderDependencies: input.inputDependencies }, beforeCommit: artifactId => database.updateWritingRun(receipt.runId, {
        status: "awaiting_human", outputArtifactId: artifactId, errorMessage: null,
        progressMessage: "全剧累计复核已登记，等待交付包与用户统一审核", heartbeatAt: new Date().toISOString(),
      }) });
}

function packageIntegrity(value: BuilderVersion<BuilderDeliveryPackage> | null) {
  if (!value) return null;
  try {
    return value.data.files.every(file => sha256(readFileSync(file.path)) === file.checksum && statSync(file.path).size === file.bytes)
      ? "verified" as const : "missing_or_changed" as const;
  } catch { return "missing_or_changed" as const; }
}

export function readDeliveryWorkspace(database: DramaDatabase, projectId: string) {
  const packageVersion = readBuilderVersion<BuilderDeliveryPackage>(database, projectId, deliveryScopes.package);
  return { readiness: deliveryReadiness(database, projectId),
    seasonReview: readBuilderVersion<BuilderSeasonReview>(database, projectId, deliveryScopes.review),
    package: packageVersion, packageIntegrity: packageIntegrity(packageVersion) };
}

function writeNew(path: string, value: string) {
  writeFileSync(path, value, { flag: "wx" });
  return { path, checksum: sha256(value), bytes: Buffer.byteLength(value) };
}

export function createDeliveryPackage(database: DramaDatabase, projectId: string) {
  const project = assertProjectWritable(database, projectId);
  const inputs = currentInputs(database, projectId);
  const review = readBuilderVersion<BuilderSeasonReview>(database, projectId, deliveryScopes.review);
  const currentPackage = readBuilderVersion<BuilderDeliveryPackage>(database, projectId, deliveryScopes.package);
  const currentInput = seasonReviewInput(database, projectId);
  if (!review || review.artifact.status === "stale" || review.data.inputChecksum !== currentInput.inputChecksum) throw builderConflict("请先完成当前全剧版本的累计复核");
  if (currentPackage && currentPackage.artifact.status !== "stale" && currentPackage.data.seasonReviewId === review.artifact.id
    && packageIntegrity(currentPackage) === "verified") return currentPackage;
  const directory = join(writingRoot(project.rootPath), "delivery", `package-${randomUUID()}`);
  if (!isInside(project.rootPath, directory)) throw builderConflict("交付目录不属于当前项目");
  mkdirSync(directory, { recursive: true });
  try {
    const scripts = inputs.batches.flatMap(batch => batch.data.episodes).sort((a, b) => a.episode - b.episode)
      .map(item => `# 第${item.episode}集\n\n${item.text.trim()}\n`).join("\n");
    const mapping = inputs.structure.data.episodes.map(card => ({ episode: card.episode, sourceEventIds: card.sourceEventIds,
      adaptationReason: card.adaptationReason, result: card.result, hook: card.hook }));
    const revision = { batches: inputs.batches.map(batch => ({ batchStart: batch.data.batchStart, status: batch.data.status,
      episodes: batch.data.episodes.map(item => ({ episode: item.episode, revisionCount: item.revisionCount, state: item.state,
        revisions: item.revisions, remainingIssueIds: item.remainingIssueIds })), reviews: batch.data.reviews,
      remainingIssues: batch.data.remainingIssues })), seasonReview: review.data };
    const first = writeNew(join(directory, "全剧剧本.md"), scripts);
    const second = writeNew(join(directory, "来源映射.json"), `${JSON.stringify(mapping, null, 2)}\n`);
    const third = writeNew(join(directory, "修订与剩余问题.json"), `${JSON.stringify(revision, null, 2)}\n`);
    const manifestBody = { schema: "builder-delivery-manifest/v1", projectId, requirementsId: inputs.requirements.artifact.id,
      overseasBibleId: inputs.overseas?.version.id ?? null,
      structureId: inputs.structure.artifact.id, dialogueId: inputs.dialogue.artifact.id, seasonReviewId: review.artifact.id,
      files: [first, second, third], createdAt: new Date().toISOString(), published: false };
    const fourth = writeNew(join(directory, "交付清单.json"), `${JSON.stringify(manifestBody, null, 2)}\n`);
    const files = [
      { kind: "scripts_markdown" as const, ...first }, { kind: "source_mapping" as const, ...second },
      { kind: "revision_ledger" as const, ...third }, { kind: "package_manifest" as const, ...fourth },
    ];
    const data: BuilderDeliveryPackage = { requirementsId: inputs.requirements.artifact.id, structureId: inputs.structure.artifact.id,
      dialogueId: inputs.dialogue.artifact.id, batchIds: inputs.batches.map(batch => batch.artifact.id), seasonReviewId: review.artifact.id,
      status: "awaiting_user_review", files, episodeCount: inputs.readiness.episodeCount!, unresolvedIssueCount:
        inputs.batches.reduce((sum, batch) => sum + batch.data.remainingIssues.length, 0) + review.data.report.issues.length,
      createdAt: new Date().toISOString() };
    return saveBuilderVersion(database, projectId, deliveryScopes.package, data, { expectedId: currentPackage?.artifact.id ?? null,
      inputIds: [inputs.requirements.artifact.id, inputs.structure.artifact.id, inputs.dialogue.artifact.id, review.artifact.id,
        ...(inputs.overseas ? [inputs.overseas.version.id] : []),
        ...inputs.batches.map(batch => batch.artifact.id)], metadata: { userApproval: false, published: false,
        packageDirectory: directory, issueCount: data.unresolvedIssueCount } });
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
}

export function approveDeliveryPackage(database: DramaDatabase, projectId: string, packageId: string) {
  assertProjectWritable(database, projectId);
  const current = readBuilderVersion<BuilderDeliveryPackage>(database, projectId, deliveryScopes.package);
  if (!current || current.artifact.id !== packageId || current.artifact.status === "stale") throw builderConflict("交付包已更新或失效");
  if (packageIntegrity(current) !== "verified") throw builderConflict("交付文件缺失或哈希变化，不能批准");
  const input = seasonReviewInput(database, projectId);
  const review = readBuilderVersion<BuilderSeasonReview>(database, projectId, deliveryScopes.review);
  if (!review || review.artifact.id !== current.data.seasonReviewId || review.data.inputChecksum !== input.inputChecksum) throw builderConflict("全剧版本或复核已变化");
  database.updateWritingArtifactStatus(current.artifact.id, "approved");
  database.updateWritingArtifactMetadata(current.artifact.id, { ...current.artifact.metadata, userApproval: true,
    approvedAt: new Date().toISOString(), published: false });
  return readBuilderVersion<BuilderDeliveryPackage>(database, projectId, deliveryScopes.package)!;
}
