import type {KnowledgeCard} from "./types.js";

export const KNOWLEDGE_MATRIX_DIMENSIONS = [
  ["underlyingLogic", "底层冲突逻辑"], ["genre", "题材"], ["pressure", "人物压迫方式"], ["opening", "开篇发动机"],
  ["longArc", "长线结构"], ["dialogueHook", "对白与追更钩子"], ["voice", "声音类型"], ["projectBible", "项目圣经规则"],
] as const;

/** Explicit reviewed classifications only. Do not guess a taxonomy from a title or free-form tags. */
export function knowledgeMatrix(cards: KnowledgeCard[]) {
  const eligible = [...new Map(cards.filter(card => card.status === "published" && !card.score.hardFailures.length)
    .map(card => [card.id, card])).values()];
  return KNOWLEDGE_MATRIX_DIMENSIONS.map(([key, label]) => {
    const entries = new Map<string, {label:string; cardIds:Set<string>; caseIds:Set<string>}>();
    let unclassified = 0;
    for (const card of eligible) {
      const values = [...new Set((card.content.facets?.[key] ?? []).map(value => value.trim()).filter(Boolean))];
      if (!values.length) unclassified++;
      for (const value of values) {
        const entry = entries.get(value) ?? {label:value, cardIds:new Set<string>(), caseIds:new Set<string>()};
        entry.cardIds.add(card.id); entry.caseIds.add(card.caseId); entries.set(value, entry);
      }
    }
    return {key, label, eligibleCards:eligible.length, unclassified, entries:[...entries.values()].map(entry => ({label:entry.label,
      cards:entry.cardIds.size, cases:entry.caseIds.size, cardIds:[...entry.cardIds]})).sort((a,b)=>b.cards-a.cards || a.label.localeCompare(b.label, "zh-CN"))};
  });
}
