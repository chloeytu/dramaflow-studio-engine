import type { DramaDatabase } from "../database.js";
import type { BuilderBatch, BatchReview, ContinuityUpdate, LearnedRulePromotion } from "../../shared/builder-batch.js";
import type { BuilderScenes } from "../../shared/builder-structure.js";
import { readBuilderVersion, builderConflict } from "./builder-store.js";
import { requirements } from "./builder-craft.js";
import { sha256 } from "./parser.js";

export interface ContinuityEntry extends ContinuityUpdate {
  originBatch: number;
  draftChecksum: string;
  riskIssueIds: string[];
  authority: "reviewed_working_reference" | "uncertain_working_reference";
}

export interface LearnedRuleEntry extends LearnedRulePromotion {
  originBatch: number;
  batchArtifactId: string;
  authority: "verified_batch_learning";
}

/** Only processed earlier batches; never imports old project bibles or future episode plans. */
export function readContinuityContext(database: DramaDatabase, projectId: string, beforeEpisode: number) {
  if (!database.getProject(projectId)) throw builderConflict("项目不存在");
  const current = new Map<string, ContinuityEntry>();
  const inputDependencies: Record<string, string[]> = {};
  for (let start = 1; start < beforeEpisode; start += 5) {
    const version = readBuilderVersion<BuilderBatch>(database, projectId, `batch:${start}`);
    if (!version || version.artifact.status === "stale" || version.data.status !== "closed") throw builderConflict("前批连续性尚未完成或已失效，不能静默跳过");
    inputDependencies[version.artifact.id] = ["continuity"];
    const report = version.data.reviews.at(-1)?.report;
    if (!report) throw builderConflict("已结束批次缺少真实合审记录");
    for (const update of report.continuity.updates) {
      const draft = version.data.episodes.find(item => item.episode === update.episode)!;
      const risks = version.data.remainingIssues.filter(item => item.episode === update.episode || item.affectedEpisodes.includes(update.episode)).map(item => item.id);
      const uncertain = update.state === "uncertain" || risks.length > 0 || draft.state === "manual_review";
      current.set(update.id, { ...update, state: uncertain ? "uncertain" : update.state,
        originBatch: start, draftChecksum: draft.checksum, riskIssueIds: risks,
        authority: uncertain ? "uncertain_working_reference" : "reviewed_working_reference" });
    }
  }
  const entries = [...current.values()];
  return { entries, openPromisesAndHooks: entries.filter(item => ["promise", "hook"].includes(item.kind) && item.state !== "resolved"),
    uncertainEntries: entries.filter(item => item.authority === "uncertain_working_reference"), inputDependencies,
    checksum: sha256(JSON.stringify(entries)),
    authority: "仅从本流程已处理前批实际正文提取的工作状态；不是用户批准的事实。争议项必须携带风险，不能当成已兑现结果。" };
}

/**
 * A separate working layer for methods proven by a closed batch. It never
 * mutates source quotes, user decisions or the dialogue bible automatically.
 */
export function readLearningContext(database: DramaDatabase, projectId: string, beforeEpisode: number) {
  if (!database.getProject(projectId)) throw builderConflict("项目不存在");
  const current = new Map<string, LearnedRuleEntry>();
  const inputDependencies: Record<string, string[]> = {};
  for (let start = 1; start < beforeEpisode; start += 5) {
    const version = readBuilderVersion<BuilderBatch>(database, projectId, `batch:${start}`);
    if (!version || version.artifact.status === "stale" || version.data.status !== "closed") throw builderConflict("前批学习记录尚未完成或已失效，不能静默跳过");
    inputDependencies[version.artifact.id] = ["learning"];
    const report = version.data.reviews.at(-1)?.report;
    if (!report) throw builderConflict("已结束批次缺少真实合审记录");
    for (const promotion of report.learning?.promotions ?? []) {
      const earlier = current.get(promotion.id);
      if (earlier && (earlier.rule !== promotion.rule || earlier.scope !== promotion.scope || earlier.category !== promotion.category)) {
        throw builderConflict("五集学习规则ID被静默改指另一条规则；请保留旧记录并使用新ID");
      }
      current.set(promotion.id, { ...promotion, originBatch: start, batchArtifactId: version.artifact.id,
        authority: "verified_batch_learning" });
    }
  }
  const entries = [...current.values()];
  const active = entries.filter(item => item.fromEpisode <= beforeEpisode && (!item.toEpisode || item.toEpisode >= beforeEpisode));
  return { entries, active, inputDependencies, checksum: sha256(JSON.stringify(entries)),
    authority: "仅收录已结束五集最终复检中有正文正例且来源可核的工作方法；不改写原著层、用户裁决、声文分析或台词圣经。" };
}

export function validateContinuityUpdates(database: DramaDatabase, projectId: string, batch: BuilderBatch,
  scenes: BuilderScenes, report: BatchReview) {
  const req = requirements(database, projectId);
  if (!report.continuity.updates.length && !report.continuity.noChangesReason.trim()) throw builderConflict("连续性没有更新时需说明实际核对结果，不能省略此环节");
  const history = readContinuityContext(database, projectId, batch.batchStart);
  const known = new Map(history.entries.map(item => [item.id, item]));
  const seen = new Set<string>();
  let previousEpisode = 0, previousSceneOrder = 0;
  for (const update of report.continuity.updates) {
    const occurrence = `${update.id}:${update.episode}:${update.sceneId}`;
    if (seen.has(occurrence)) throw builderConflict("同一场的同一连续性状态不能并列冲突值；跨场变化按顺序登记");
    if (update.episode < previousEpisode) throw builderConflict("连续性变化应按实际集数顺序登记");
    const draft = batch.episodes.find(item => item.episode === update.episode);
    const scene = scenes.scenes.find(item => item.episode === update.episode && item.id === update.sceneId);
    if (!draft || !scene || !draft.text.includes(update.quote)) throw builderConflict("连续性状态没有实际正文和场次证据");
    if (update.episode === previousEpisode && scene.order < previousSceneOrder) throw builderConflict("同集连续性变化不能倒置实际场次顺序");
    if (update.characterIds.some(id => !scene.characterIds.includes(id))) throw builderConflict("连续性知情或行动人物不在实际场次中");
    const earlier = known.get(update.id);
    if (earlier && (earlier.kind !== update.kind || (update.kind === "knowledge" && JSON.stringify([...earlier.characterIds].sort()) !== JSON.stringify([...update.characterIds].sort())))) throw builderConflict("同一连续性标识不能改指另一种事实；人物知识不能换主人");
    if (update.followsFrom.some(id => id === update.id || !known.has(id))) throw builderConflict("连续性前因须指向此前已登记的状态，不能循环或预支后续事实");
    if (update.followupEpisode && (update.followupEpisode <= update.episode || update.followupEpisode > req.data.episodeCount!)) throw builderConflict("承诺或钩子的追踪集数应在本项目后续范围内");
    if (update.state === "resolved" && !earlier && ["promise", "hook"].includes(update.kind)) throw builderConflict("不能凭空回收未登记的承诺或钩子；同批铺设并兑现可记为已发生结果");
    seen.add(occurrence); previousEpisode = update.episode; previousSceneOrder = scene.order;
    known.set(update.id, { ...update, originBatch: batch.batchStart, draftChecksum: draft.checksum,
      riskIssueIds: [], authority: "reviewed_working_reference" });
  }
}
