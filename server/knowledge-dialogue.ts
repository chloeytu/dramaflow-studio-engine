import type { LearningDraft, LearningPacket, LearningReview } from "./knowledge-learning.js";

interface VoiceBatch { packet: LearningPacket; draft: LearningDraft; review: LearningReview }

/** Private fixed-template rendering only. Source quotes are resolved from verified IDs, never model-retyped. */
export function renderKnowledgeDialogueBible(values: {
  title: string; version: string; date: string; sources: string; batches: VoiceBatch[];
}) {
  const { batches } = values;
  const episodes = [...new Set(batches.flatMap(batch => batch.packet.episodes.map(episode => episode.episodeNumber)))].sort((a, b) => a - b);
  const issues = batches.flatMap(batch => batch.review.moduleIssues);
  const scope = (batch: VoiceBatch) => batch.packet.episodes.map(episode => `EP${String(episode.episodeNumber).padStart(3, "0")}`).join("、");
  const fields = (batch: VoiceBatch) => {
    const evidence = new Map(batch.packet.evidence.map(entry => [entry.id, entry]));
    const refs = (ids: string[]) => ids.map(id => {
      const entry = evidence.get(id);
      if (!entry) throw new Error(`台词卡引用缺失：${id}`);
      return `${entry.locator}${entry.sceneNumber ? `／${entry.sceneNumber}` : ""}｜${id}｜来源SHA-256 ${entry.sourceChecksum}｜行SHA-256 ${entry.checksum}${entry.evidenceCoordinates?.length ? `｜${entry.evidenceCoordinates.join("、")}` : ""}`;
    }).join("；");
    const claim = (value: { finding: string; evidenceRefs: string[] } | null) => value ? `${value.finding}（${refs(value.evidenceRefs)}）` : "待定：当前样本依据不足。";
    return { evidence, refs, claim };
  };
  const profiles = batches.flatMap(batch => {
    const { evidence, refs, claim } = fields(batch);
    return batch.draft.voices.map(profile => `### ${profile.speaker}｜${scope(batch)}

**基线**：${claim(profile.baseline)}

**声音定位与目的**：${claim(profile.purpose)}

**词汇域**：${claim(profile.lexicalDomain)}

**句法与接续**：${claim(profile.syntax)}

**权力策略与言外行为**：${claim(profile.powerStrategy)}

**对象／场景变体**：

${profile.relationships.map(relation => `- 面对${relation.counterpart}／${relation.context}：目的 ${claim(relation.purpose)}；接话 ${claim(relation.response)}；变化 ${claim(relation.variation)}`).join("\n") || "样本不足，不能推断不同关系的说话方式。"}

**已核原句（只限本案例参考）**：

${profile.sampleRefs.map((id, index) => `- ${scope(batch)}-${profile.speaker}-A${index + 1}：${evidence.get(id)!.text}\n  - 出处：${refs([id])}。状态：成片证据还原样本，非用户锁定句。`).join("\n")}

**易混／偏离风险**：${profile.risks.join("；") || "尚未发现足够证据判断，不等于无风险。"}

**功能与检验方法**：${profile.test}

**样本状态及待定项**：${profile.uncertainties.join("；") || "本批证据范围内校准；未做演员读演。"}
`);
  }).join("\n");
  const moduleText = (key: keyof LearningDraft["modules"]) => batches.map(batch => {
    const module = batch.draft.modules[key];
    return `- ${scope(batch)}：${module.summary}\n  - 依据：${module.evidenceRefs.length ? fields(batch).refs(module.evidenceRefs) : "暂无"}。待定：${module.uncertainties.join("；") || "仅限当前覆盖范围"}。`;
  }).join("\n");
  const relationships = batches.flatMap(batch => batch.draft.voices.flatMap(profile => profile.relationships.map(relation =>
    `- ${profile.speaker} → ${relation.counterpart}｜${scope(batch)}／${relation.context}：${fields(batch).claim(relation.response)}；场景变体：${fields(batch).claim(relation.variation)}`))).join("\n");
  return `# ${values.title}｜台词对标卡

版本：${values.version}｜更新日期：${values.date}｜模板版本：1.0
状态：案例私有证据分析${issues.length ? "，独立复核仍有待处理项" : "及独立复核结果"}；未经演员读演，不代表生产剧本通过审稿。

## 0. 项目与样本基线

- 本次实际覆盖：${episodes.map(episode => `EP${String(episode).padStart(3, "0")}`).join("、") || "暂无"}。
- 用户要求：只分析成片；不改写或向其他项目继承本剧原句、人名、笑点。
- 依据排序：用户最新明确要求与手改句 → 本案例有效证据 → 私有分析；小说不能填造成片台词。
- 类型／时代／受众／语言边界：
${moduleText("genreMatrix")}
- 输入文件与版本：
${values.sources}

## 1. 整部剧怎样说话

以下是分批样本结论，不冒充全剧统一口吻：

${moduleText("voiceLock")}

## 2. 定调样本

逐字样本见人物卡及完整出处。不为凑十句补写；概括与原句分开，普通样本不是锁定台词。

## 3. 人物台词卡

${profiles || "当前没有足够的已核人物对白建立声音定位；待定，不虚构原句。"}

## 4. 关系对话卡

${relationships || "暂无完整关系接话证据；待补齐前动作—话—回应—新行动，不用单句高光代替。"}

## 5. 易混警戒线与改法

- 按人物卡检验换人后目的、抢话时机和权力策略是否仍成立；不靠口头禅、音量或身份标签区分。
- 未执行正文改写；不把处理建议标为已经改好。
- 独立复核问题：${issues.join("；") || "本批未登记具体模块错误；不等于演员口读已通过。"}

## 6. 固定台词与回环

无用户明确锁定句。所有原句仅作本案例参考；不自动登记为其他项目可复用的回环。

## 7. 成长与声音变体

本版按实际覆盖集和对象／场景分别保留声音结论；未观察到的成长、年龄和知识变化均待定，不能将未来计划提前生效。每五集或用户约定阶段依据新证据复核，不因进度凑更新。

## 8. 写作与复核流程

- 写前：读取当前版本及本场实际条目；本卡约束表达，不替代剧情圣经。
- 换人、接话、情境、重复修辞检查：使用各人物的检验方法，并记录具体问题；不填一排无依据的“通过”。
- 口读检查：待读演；未执行声音表演验证。
- 对外提供的只有去表达化机制内容、适用边界和测试，不传递这些原句或本机路径。

## 9. 修订记录与接续摘要

- ${values.version}／${values.date}：依当前双源分析和独立复核续建私有台词对标卡；保留旧版本，不覆盖原剧本。
- 输入版本：${batches.map(batch => batch.packet.inputFingerprint).join("、")}。
- 接续须带入实际人物声音、关系接话与风险内容；不得只传文件路径。
`;
}
