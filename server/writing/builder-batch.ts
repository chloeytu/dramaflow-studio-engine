import { readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { jsonrepair } from "jsonrepair";
import type { DramaDatabase } from "../database.js";
import type { WritingStage } from "../../shared/types.js";
import type { BuilderVersion } from "../../shared/script-builder.js";
import type { BuilderFacts } from "../../shared/builder-craft.js";
import type { BuilderScenes, BuilderStructure } from "../../shared/builder-structure.js";
import { generationReceiptSchema, reviewSchema, reviewDimensions, type BuilderBatch, type BatchReview, type GenerationReceipt } from "../../shared/builder-batch.js";
import { assertProjectWritable, isInside } from "../project-folders.js";
import { BUILDER_CONTRACT, builderConflict, readBuilderArtifact, readBuilderVersion, saveBuilderVersion } from "./builder-store.js";
import { craftScopes, current, requirements } from "./builder-craft.js";
import { batchEpisodes, batchScope, buildEpisodeWritingInput, currentBatchStart, sceneScope, structureScopes } from "./builder-structure.js";
import { sha256 } from "./parser.js";
import { readContinuityContext, readLearningContext, validateContinuityUpdates } from "./builder-continuity.js";

export function readBatch(database: DramaDatabase, projectId: string, start: number) {
  return readBuilderVersion<BuilderBatch>(database, projectId, batchScope(start));
}

export function parseBuilderStructuredOutput(text:string) {
  const trimmed=text.trim();
  if(!trimmed)throw builderConflict("模型没有返回可用内容");
  let jsonText=trimmed;
  if(/^```/.test(trimmed)) {
    const fenced=/^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
    if(!fenced)throw builderConflict("结构化输出含无法安全解包的Markdown围栏");
    jsonText=fenced[1].trim();
  }
  if(!jsonText.startsWith("{")||!jsonText.endsWith("}"))throw builderConflict("结构化输出必须是单一JSON对象");
  const keyCompleted=jsonText.replace(/{(\s*)("(?:[^"\\]|\\.)*")(\s*),(\s*)"title"(\s*):/g,
    '{$1"id": $2$3,$4"title"$5:');
  try { return JSON.parse(keyCompleted) as unknown; }
  catch {
    try { return JSON.parse(jsonrepair(keyCompleted)) as unknown; }
    catch { throw builderConflict("结构化输出不是有效JSON"); }
  }
}

export function batchTextChecksum(batch: BuilderBatch) {
  return sha256(JSON.stringify(batch.episodes.map(item => ({ episode: item.episode, checksum: item.checksum })).sort((a, b) => a.episode - b.episode)));
}

function mergeDependencies(...records: Array<Record<string, string[]>>) {
  const merged: Record<string, string[]> = {};
  for (const record of records) for (const [id, keys] of Object.entries(record)) {
    if (id in merged && (!merged[id].length || !keys.length)) merged[id] = [];
    else merged[id] = [...new Set([...(merged[id] ?? []), ...keys])];
  }
  return merged;
}

function validateCanonicalSceneHeadings(text: string, episode: number, sceneCards: BuilderScenes["scenes"]) {
  const expected = sceneCards.filter(item => item.episode === episode).sort((a, b) => a.order - b.order);
  const headings = [...text.normalize("NFKC").matchAll(/^\s*(?:#{1,6}\s*)?(\d{1,3})[-—–.](\d{1,3})\s+([^\n]+)$/gm)]
    .filter(match => Number(match[1]) === episode)
    .map(match => ({ order: Number(match[2]), heading: match[3].trim() }));
  if (headings.length !== expected.length) throw builderConflict(`第${episode}集正文场头数量与锁定分场不一致`);
  for (const scene of expected) {
    const heading = headings.find(item => item.order === scene.order);
    if (!heading) throw builderConflict(`第${episode}集缺少第${scene.order}场场头`);
    if (!heading.heading.includes(scene.location)) throw builderConflict(`第${episode}集第${scene.order}场必须逐字使用规范场景名“${scene.location}”`);
  }
}

function checkCurrent(database: DramaDatabase, projectId: string, start: number, allowStale = false) {
  assertProjectWritable(database, projectId);
  const req = requirements(database, projectId);
  const batch = readBatch(database, projectId, start);
  if (!batch) throw builderConflict("当前五集尚未准备");
  if (!allowStale && (batch.artifact.status === "stale" || batch.data.requirementsId !== req.artifact.id)) throw builderConflict("批次上游已变更，先核对分集与分场；正文及累计修订次数保留");
  if (currentBatchStart(database, projectId, req.data.episodeCount!) !== start) throw builderConflict("只能处理当前批次，不重开已关闭批次或跨批抢写");
  return batch;
}

/** Read every immutable version; a missing history is a migration problem, not a zero count. */
export function lifetimeRevisionCounts(database: DramaDatabase, projectId: string, start: number) {
  const counts: Record<number, number> = {};
  for (const artifact of database.listWritingArtifacts(projectId, "builder_document", batchScope(start))) {
    const history = readBuilderArtifact<BuilderBatch>(database, projectId, artifact.id).data;
    for (const episode of history.episodes) counts[episode.episode] = Math.max(counts[episode.episode] ?? 0, episode.revisionCount);
  }
  return counts;
}

function saveBatch(database: DramaDatabase, projectId: string, data: BuilderBatch, previous: BuilderVersion<BuilderBatch> | null, receipt?: GenerationReceipt) {
  const counts = lifetimeRevisionCounts(database, projectId, data.batchStart);
  for (const item of data.episodes) if (item.revisionCount < (counts[item.episode] ?? 0) || item.revisionCount > 3) throw builderConflict("累计修订次数不能减少或超过三次");
  const dependencies: Record<string, string[]> = { [data.requirementsId]: [], [data.scenesId]: [],
    [data.structureId]: ["premise", "emotionalArc", "ending", "eventDecisions", ...data.episodeNumbers.map(n => `episodes:${n}`)] };
  for (const item of [...data.episodes, ...data.reviews]) for (const [id, keys] of Object.entries(item.inputDependencies)) {
    dependencies[id] = id in dependencies && (!dependencies[id].length || !keys.length) ? [] : [...new Set([...(dependencies[id] ?? []), ...keys])];
  }
  const inputIds = Object.keys(dependencies);
  const changedKeys: string[] = [];
  for (const episode of data.episodes) if (previous?.data.episodes.find(item => item.episode === episode.episode)?.checksum !== episode.checksum) changedKeys.push(`episodes:${episode.episode}`);
  if (!isDeepStrictEqual(previous?.data.remainingIssues, data.remainingIssues)) changedKeys.push("risks", "continuity");
  if (!isDeepStrictEqual(previous?.data.reviews.at(-1)?.report.continuity, data.reviews.at(-1)?.report.continuity)) changedKeys.push("continuity");
  return saveBuilderVersion(database, projectId, batchScope(data.batchStart), data, {
    expectedId: previous?.artifact.id ?? null, inputIds, changedKeys,
    metadata: { episodeNumbers: data.episodeNumbers, revisionCounts: Object.fromEntries(data.episodes.map(item => [item.episode, item.revisionCount])),
      productionStatus: data.status, userApproval: false, published: false,
      builderDependencies: dependencies },
    beforeCommit: artifactId => {
      if (receipt) database.updateWritingRun(receipt.runId, { status: "awaiting_human", outputArtifactId: artifactId, errorMessage: null,
        progressMessage: "本次输出已按实际批次状态登记；不代表用户批准或发布", heartbeatAt: new Date().toISOString() });
    },
  });
}

export function initializeBatch(database: DramaDatabase, projectId: string, start: number) {
  assertProjectWritable(database, projectId);
  const req = requirements(database, projectId);
  const previous = readBatch(database, projectId, start);
  if (previous) { checkCurrent(database, projectId, start); return previous; }
  if (database.listWritingArtifacts(projectId).some(item => ["episode_batch", "episode_script"].includes(item.kind))) throw builderConflict("本项目存在旧正文，先迁移旧修订次数；不能按新流程从零计数");
  if (currentBatchStart(database, projectId, req.data.episodeCount!) !== start) throw builderConflict("先完成当前批次");
  const structure = current<BuilderStructure>(database, projectId, structureScopes.confirmed);
  const scenes = current<BuilderScenes>(database, projectId, sceneScope(start, true));
  if (structure.artifact.status !== "approved" || scenes.artifact.status !== "approved") throw builderConflict("需确认整季与锁定当前分场");
  return saveBatch(database, projectId, { batchStart: start, episodeNumbers: batchEpisodes(start, req.data.episodeCount!),
    requirementsId: req.artifact.id, structureId: structure.artifact.id, scenesId: scenes.artifact.id,
    status: "drafting", episodes: [], reviews: [], round: null, remainingIssues: [] }, null);
}

export function verifyGenerationReceipt(database: DramaDatabase, projectId: string, raw: unknown, inputChecksum: string,
  stage: WritingStage[], expectedContent: string | object, allowTestDouble: boolean) {
  const receipt = generationReceiptSchema.parse(raw);
  const project = assertProjectWritable(database, projectId);
  const run = database.getWritingRun(receipt.runId);
  if (!run || run.projectId !== projectId || run.contractRevision !== BUILDER_CONTRACT || !stage.includes(run.stage)
    || !["running", "validating"].includes(run.status)) throw builderConflict("生成回执不属于本项目当前执行请求");
  if (receipt.transport === "test_double" && !allowTestDouble) throw builderConflict("测试替身不能登记为真实模型结果");
  if (receipt.inputChecksum !== inputChecksum || run.expectedSchema.inputChecksum !== inputChecksum) throw builderConflict("回执输入不是本轮五集共同版本或当前单集资料包");
  if (run.expectedSchema.model !== receipt.requestedModel || run.expectedSchema.provider !== receipt.provider || run.expectedSchema.reasoningEffort !== receipt.reasoningEffort) throw builderConflict("实际模型或推理强度与本次明确路由不符");
  const aliases = Array.isArray(run.expectedSchema.responseModelAliases) ? run.expectedSchema.responseModelAliases : [];
  if (![receipt.requestedModel, ...aliases].includes(receipt.responseModel)) throw builderConflict("服务端返回的模型不在本次明确路由中，不能静默回退");
  if (!isInside(realpathSync(project.rootPath), realpathSync(run.expectedOutputPath))) throw builderConflict("生成输出不在本项目内");
  const bytes = readFileSync(run.expectedOutputPath);
  let matches = false;
  try { matches = typeof expectedContent === "string" ? bytes.toString("utf8").trim() === expectedContent.trim()
    : isDeepStrictEqual(parseBuilderStructuredOutput(bytes.toString("utf8")), expectedContent); } catch { /* Invalid structured output is not a review. */ }
  if (sha256(bytes) !== receipt.outputChecksum || !matches) throw builderConflict("生成回执与实际输出内容不符");
  return receipt;
}

export function draftInput(database: DramaDatabase, projectId: string, start: number) {
  const batch = checkCurrent(database, projectId, start);
  if (batch.data.status !== "drafting") throw builderConflict("当前不在初稿阶段；五集写齐后才能审改");
  const episode = batch.data.episodeNumbers.find(n => !batch.data.episodes.some(item => item.episode === n));
  if (!episode) throw builderConflict("当前批次已写齐，不重复起草");
  const input = buildEpisodeWritingInput(database, projectId, start, episode);
  const priorVersion = start > 1 ? readBatch(database, projectId, start - 5) : null;
  const priorBatch = priorVersion?.data;
  const continuity = readContinuityContext(database, projectId, start);
  const previous = batch.data.episodes.at(-1) ?? priorBatch?.episodes.at(-1) ?? null;
  const inputDependencies = mergeDependencies(input.inputDependencies, continuity.inputDependencies,
    priorVersion ? { [priorVersion.artifact.id]: ["continuity", "learning", "risks", `episodes:${start - 1}`] } : {});
  const payload = { ...input, previousEpisode: previous ? { episode: previous.episode, text: previous.text,
    checksum: previous.checksum, status: previous.state, unresolvedIssueIds: previous.remainingIssueIds } : null,
    continuityRisks: priorBatch?.remainingIssues ?? [], continuity,
    inputDependencies,
    batchPolicy: "先写齐本批所有集数再合审。前集待人工问题只作风险参考，不作为正式设定。" };
  return { ...payload, inputChecksum: sha256(JSON.stringify(payload)) };
}

export function acceptInitialDraft(database: DramaDatabase, projectId: string, start: number, text: string, rawReceipt: unknown, allowTestDouble = false) {
  const previous = checkCurrent(database, projectId, start);
  const input = draftInput(database, projectId, start);
  if (!text.trim()) throw builderConflict("未生成正文，不登记进度");
  const receipt = verifyGenerationReceipt(database, projectId, rawReceipt, input.inputChecksum, ["single_episode_write", "five_episode_write"], text, allowTestDouble);
  validateCanonicalSceneHeadings(text, input.episode, input.sceneCards);
  const data = structuredClone(previous.data);
  data.episodes.push({ episode: input.episode, text: text.trim(), checksum: sha256(text.trim()), revisionCount: 0,
    receipt, inputDependencies: input.inputDependencies, state: "draft", remainingIssueIds: [], revisions: [] });
  if (data.episodes.length === data.episodeNumbers.length) data.status = "review_ready";
  return saveBatch(database, projectId, data, previous, receipt);
}

export function reviewInput(database: DramaDatabase, projectId: string, start: number) {
  const batch = checkCurrent(database, projectId, start);
  if (!["review_ready", "recheck_ready"].includes(batch.data.status) || batch.data.episodes.length !== batch.data.episodeNumbers.length) throw builderConflict("必须先写齐本批五集，再以同一组版本合审；修订轮也须先处理全部待改集");
  const fullEpisodeInputs = batch.data.episodeNumbers.map(episode => buildEpisodeWritingInput(database, projectId, start, episode));
  const references = fullEpisodeInputs[0]?.references ?? { items: [], totalBytes: 0, policy: "" };
  const episodeInputs = fullEpisodeInputs.map(({ references: _references, ...input }) => input);
  const payload = { batch: batch.data, episodeInputs, references, continuity: readContinuityContext(database, projectId, start), batchInputChecksum: batchTextChecksum(batch.data),
    instructions: "对本批同一组全文合审；按实际原文、分集、分场和声音卡定位问题。检查旧问题回潮及通顺度，不直接改稿。统计只作线索，不以字数或标点替代语义判断。" };
  return { ...payload, inputChecksum: sha256(JSON.stringify(payload)) };
}

function adoptedMechanismIds(database: DramaDatabase, projectId: string, start: number) {
  const ids = new Set<string>();
  for (const run of database.listWritingRuns(projectId)) {
    if (run.contractRevision !== BUILDER_CONTRACT || Number(run.expectedSchema.batchStart) !== start) continue;
    try {
      const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as { projectId?: string; batchStart?: number; skillReceiptPath?: string };
      if (manifest.projectId !== projectId || manifest.batchStart !== start || !manifest.skillReceiptPath
        || dirname(manifest.skillReceiptPath) !== dirname(run.manifestPath)) continue;
      const intake = JSON.parse(readFileSync(manifest.skillReceiptPath, "utf8")) as { adopted?: Array<{ anonymousId?: string }> };
      for (const item of intake.adopted ?? []) if (item.anonymousId) ids.add(item.anonymousId);
    } catch { /* Incomplete and retired runs cannot authorize a learned rule. */ }
  }
  return ids;
}

function validateBatchLearning(database: DramaDatabase, projectId: string, batch: BuilderBatch, scenes: BuilderScenes, report: BatchReview) {
  if (!report.learning.promotions.length && !report.learning.noPromotionsReason.trim()) {
    throw builderConflict("本批没有晋升写法时需说明实际复检结果，不能省略五集学习环节");
  }
  const requirementsVersion = requirements(database, projectId);
  const facts = current<BuilderFacts>(database, projectId, craftScopes.facts);
  const decisions = new Map(facts.data.decisions.map(item => [item.id, item]));
  const priorIssues = new Map(batch.reviews.flatMap(item => item.report.issues).map(item => [item.id, item]));
  const mechanismIds = adoptedMechanismIds(database, projectId, batch.batchStart);
  const previousRules = new Set(readLearningContext(database, projectId, batch.batchStart).entries.map(item => item.id));
  const seen = new Set<string>();
  for (const promotion of report.learning.promotions) {
    if (seen.has(promotion.id) || previousRules.has(promotion.id)) throw builderConflict("五集学习规则ID重复；新证据必须保留为新记录，不能覆盖旧规则");
    seen.add(promotion.id);
    if (!batch.episodeNumbers.includes(promotion.episode)) throw builderConflict("五集学习正例不属于当前批次");
    if (promotion.fromEpisode < batch.batchStart || promotion.fromEpisode > requirementsVersion.data.episodeCount!
      || (promotion.toEpisode && (promotion.toEpisode < promotion.fromEpisode || promotion.toEpisode > requirementsVersion.data.episodeCount!))) {
      throw builderConflict("五集学习规则作用域越界或倒置，不能追溯冒充早期既有规则");
    }
    const draft = batch.episodes.find(item => item.episode === promotion.episode);
    const scene = scenes.scenes.find(item => item.episode === promotion.episode && item.id === promotion.sceneId);
    if (!draft || !scene || !draft.text.includes(promotion.positiveQuote)) throw builderConflict("五集学习正例没有当前正文和场次证据");
    if (promotion.characterIds.some(id => !scene.characterIds.includes(id))) throw builderConflict("五集学习规则引用了该场未出场人物");
    if (report.issues.some(item => item.episode === promotion.episode && item.dimension === promotion.category)) {
      throw builderConflict("同集同维度仍有未解决问题，不能把该写法晋升为已验证规则");
    }
    if (new Set(promotion.sourceIds).size !== promotion.sourceIds.length) throw builderConflict("五集学习来源ID重复占位");
    if (promotion.sourceType === "user_decision") {
      for (const id of promotion.sourceIds) {
        const decision = decisions.get(id);
        if (!decision || decision.status !== "active" || (decision.fromEpisode && decision.fromEpisode > promotion.episode)
          || (decision.toEpisode && decision.toEpisode < promotion.episode)) throw builderConflict("五集学习引用的用户裁决不存在、已废止或不适用于该集");
      }
    } else if (promotion.sourceType === "resolved_issue") {
      const sources = promotion.sourceIds.map(id => priorIssues.get(id));
      if (sources.some(item => !item) || promotion.sourceIds.some(id => report.issues.some(item => item.id === id))) {
        throw builderConflict("只有此前真实问题且本轮已经消失，才能作为复检后晋升来源");
      }
      if (!sources.some(item => item && (item.quote.includes(promotion.negativeExample) || promotion.negativeExample.includes(item.quote)))) {
        throw builderConflict("复检晋升的反例必须来自此前问题原句，不能现编反例");
      }
    } else if (promotion.sourceIds.some(id => !mechanismIds.has(id))) {
      throw builderConflict("五集学习引用的Skill机制不在本批真实现场摄取卡中");
    }
  }
}

export function acceptBatchReview(database: DramaDatabase, projectId: string, start: number, raw: unknown, rawReceipt: unknown, allowTestDouble = false) {
  const previous = checkCurrent(database, projectId, start);
  const input = reviewInput(database, projectId, start);
  const report = reviewSchema.parse(raw);
  const receipt = verifyGenerationReceipt(database, projectId, rawReceipt, input.inputChecksum, ["adaptation_review"], raw as object, allowTestDouble);
  if (report.inputChecksum !== input.inputChecksum) throw builderConflict("审查针对的不是本批当前全文");
  const checks = new Set<string>();
  const issueIds = new Set<string>();
  const sceneCards = current<BuilderScenes>(database, projectId, sceneScope(start, true));
  for (const check of report.checks) {
    const draft = input.batch.episodes.find(item => item.episode === check.episode);
    const key = `${check.episode}:${check.dimension}`;
    if (!draft || !draft.text.includes(check.quote) || checks.has(key)) throw builderConflict("审查证据不属于实际全文，或同维度重复占位");
    checks.add(key);
  }
  for (const episode of input.batch.episodeNumbers) for (const dimension of reviewDimensions) if (!checks.has(`${episode}:${dimension}`)) throw builderConflict("合审须覆盖本批每集的因果、声音、表演、连续性、节奏和时长");
  for (const issue of report.issues) {
    const draft = input.batch.episodes.find(item => item.episode === issue.episode);
    if (!draft || !draft.text.includes(issue.quote) || issueIds.has(issue.id)) throw builderConflict("问题ID重复或没有该集原句证据，不能驱动重写");
    if (!sceneCards.data.scenes.some(item => item.id === issue.sceneId && item.episode === issue.episode)) throw builderConflict("问题未定位到本集实际场次");
    if (issue.affectedEpisodes.some(n => n > requirements(database, projectId).data.episodeCount!)) throw builderConflict("问题影响集数超出项目体量");
    issueIds.add(issue.id);
  }
  for (const check of report.checks) {
    const hasIssue = report.issues.some(item => item.episode === check.episode && item.dimension === check.dimension);
    if ((check.verdict === "issue") !== hasIssue) throw builderConflict("维度结论与问题表矛盾，不能一边通过一边要求重写");
  }
  validateContinuityUpdates(database, projectId, input.batch, sceneCards.data, report);
  validateBatchLearning(database, projectId, input.batch, sceneCards.data, report);
  const data = structuredClone(previous.data);
  const inputDependencies: Record<string, string[]> = { ...input.continuity.inputDependencies };
  for (const item of input.episodeInputs) for (const [id, keys] of Object.entries(item.inputDependencies)) {
    inputDependencies[id] = id in inputDependencies && (!inputDependencies[id].length || !keys.length) ? [] : [...new Set([...(inputDependencies[id] ?? []), ...keys])];
  }
  data.reviews.push({ report, receipt, inputDependencies }); data.remainingIssues = report.issues;
  const targets: number[] = [];
  for (const draft of data.episodes) {
    const issues = report.issues.filter(item => item.episode === draft.episode);
    draft.remainingIssueIds = issues.map(item => item.id);
    draft.state = !issues.length ? "reviewed" : draft.revisionCount >= 3 ? "manual_review" : "draft";
    if (draft.state === "draft") targets.push(draft.episode);
  }
  if (!targets.length) { data.status = "closed"; data.round = null; }
  else {
    data.round = { number: data.reviews.length, inputChecksum: input.batchInputChecksum,
      inputEpisodes: data.episodes.map(item => ({ episode: item.episode, text: item.text, checksum: item.checksum })),
      targetEpisodes: targets, completedEpisodes: [], issueIds: report.issues.filter(item => targets.includes(item.episode)).map(item => item.id) };
    data.status = report.issues.some(item => targets.includes(item.episode) && ["structure", "scenes"].includes(item.rollbackLayer)) ? "upstream_required" : "revision_ready";
  }
  return saveBatch(database, projectId, data, previous, receipt);
}

export function revisionInput(database: DramaDatabase, projectId: string, start: number) {
  const batch = checkCurrent(database, projectId, start);
  const round = batch.data.round;
  if (batch.data.status !== "revision_ready" || !round) throw builderConflict("尚未形成共同修订轮，或结构问题需先退回上游");
  const episode = round.targetEpisodes.find(n => !round.completedEpisodes.includes(n));
  if (!episode) throw builderConflict("本轮待改集已处理齐，先做整批复检，不能追加改某一集");
  const count = lifetimeRevisionCounts(database, projectId, start)[episode] ?? 0;
  if (count >= 3) throw builderConflict("该集累计已修改三次，保留问题并交人工，不再自动改写");
  const input = buildEpisodeWritingInput(database, projectId, start, episode);
  const continuity = readContinuityContext(database, projectId, start);
  const inputDependencies = mergeDependencies(input.inputDependencies, continuity.inputDependencies);
  const payload = { ...input, episode, round: round.number, continuity,
    inputDependencies,
    revisionOrdinal: count + 1, batchSnapshot: round.inputEpisodes, batchInputChecksum: round.inputChecksum,
    issues: batch.data.remainingIssues, currentEpisodeIssueIds: batch.data.remainingIssues.filter(item => item.episode === episode).map(item => item.id),
    instructions: "只按问题ID修订当前集。五集共同版本和统一问题表必须保留；不借修台词新增事实，不修没有证据的问题。" };
  return { ...payload, inputChecksum: sha256(JSON.stringify(payload)) };
}

export function acceptRevision(database: DramaDatabase, projectId: string, start: number, text: string, rawReceipt: unknown, allowTestDouble = false) {
  const previous = checkCurrent(database, projectId, start);
  const input = revisionInput(database, projectId, start);
  const receipt = verifyGenerationReceipt(database, projectId, rawReceipt, input.inputChecksum, ["revision"], text, allowTestDouble);
  validateCanonicalSceneHeadings(text, input.episode, input.sceneCards);
  const data = structuredClone(previous.data);
  const draft = data.episodes.find(item => item.episode === input.episode)!;
  const checksum = sha256(text.trim());
  if (!text.trim() || checksum === draft.checksum) {
    database.updateWritingRun(receipt.runId, { status: "failed", errorMessage: "未返回实际修改，修订次数未增加；需处理执行失败，不自动重复调用" });
    throw builderConflict("没有实际修改正文，未消耗修订次数；保留本次服务记录，不能冒充问题已修复");
  }
  draft.revisions.push({ ordinal: input.revisionOrdinal, before: draft.checksum, after: checksum,
    issueIds: input.currentEpisodeIssueIds, receipt });
  draft.revisionCount = input.revisionOrdinal; draft.text = text.trim(); draft.checksum = checksum; draft.receipt = receipt;
  draft.inputDependencies = input.inputDependencies;
  data.round!.completedEpisodes.push(input.episode);
  if (data.round!.targetEpisodes.every(n => data.round!.completedEpisodes.includes(n))) data.status = "recheck_ready";
  return saveBatch(database, projectId, data, previous, receipt);
}

/** Returning from upstream never creates an initial draft or clears the lifetime counter. */
export function resumeBatchAfterUpstream(database: DramaDatabase, projectId: string, start: number) {
  const previous = checkCurrent(database, projectId, start, true);
  const req = requirements(database, projectId);
  const structure = current<BuilderStructure>(database, projectId, structureScopes.confirmed);
  const scenes = current<BuilderScenes>(database, projectId, sceneScope(start, true));
  if (previous.data.status !== "upstream_required" && previous.artifact.status !== "stale") throw builderConflict("本批没有待处理的上游变更");
  const data = structuredClone(previous.data);
  if (previous.data.status === "upstream_required" && scenes.artifact.id === data.scenesId) throw builderConflict("先锁定经过修复的新分场，不能只改标签恢复正文");
  if (previous.data.status === "upstream_required") {
    const oldScenes = readBuilderArtifact<BuilderScenes>(database, projectId, data.scenesId).data;
    const oldStructure = readBuilderArtifact<BuilderStructure>(database, projectId, data.structureId).data;
    if (isDeepStrictEqual(oldScenes.scenes, scenes.data.scenes) && isDeepStrictEqual(oldStructure, structure.data)) throw builderConflict("分集和分场没有实际修复；不能只换版本号反复审查");
  }
  for (const episode of data.episodeNumbers) buildEpisodeWritingInput(database, projectId, start, episode);
  data.requirementsId = req.artifact.id; data.structureId = structure.artifact.id; data.scenesId = scenes.artifact.id;
  // New upstream facts trigger a joint review, never an unevidenced blanket rewrite.
  // If drafting was interrupted, finish the batch first. Existing drafts/counters stay intact.
  data.round = null;
  for (const draft of data.episodes) draft.state = draft.revisionCount >= 3 ? "manual_review" : "draft";
  data.status = data.episodes.length === data.episodeNumbers.length ? "review_ready" : "drafting";
  return saveBatch(database, projectId, data, previous);
}
