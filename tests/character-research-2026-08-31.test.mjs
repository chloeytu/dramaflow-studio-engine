import assert from "node:assert/strict";
import test from "node:test";
import { datedCharacterResearchBlock } from "../build-local/server/character-research-2026-08-31.js";
import { characterReferenceQualityBlock, periodStyleKnowledgeBlock } from "../build-local/server/character-prompt-knowledge.js";
import { characterFashionResearchBlock, STANDARD_CHARACTER_REFERENCE_SUFFIX } from "../build-local/server/market-fashion.js";
import { extractProjectAssetPreview } from "../build-local/server/project-asset-extraction.js";

const current = "日本东京2026年夏季，成熟女性的都市日常";
const research = (text, market = "JAPAN") => datedCharacterResearchBlock(market, text, periodStyleKnowledgeBlock(text));

test("Japan editorial candidate keeps evidence, identity and principal-only palette boundaries", () => {
  const block = research(current);
  for (const pattern of [/Vogue Japan 2026-02-01/, /不是东京居民抽样或全国偏好结论/, /气球形内收裙摆/, /不透内层/, /不改定稿发色/, /配角群众不强制分色/]) assert.match(block, pattern);
  assert.doesNotMatch(block, /9[:：]16|1672|941/);
});

test("Japan snapshot needs country, year, summer and explicit adult scope", () => {
  for (const text of ["日本东京夏季成熟女性", "日本东京2026年成熟女性", "日本东京2026年夏季", "日本东京2025年夏季成熟女性"]) assert.equal(research(text), "", text);
  for (const market of ["US", "KOREA", "UNSPECIFIED"]) assert.equal(research(current, market), "");
});

test("Japan snapshot excludes historical, mixed-season and unsuitable occasions", () => {
  for (const suffix of ["1912年大正时期", "江户", "十年前闪回", "冬季", "秋季", "未成年学生", "8岁", "幼儿", "17 years old", "校服", "婚礼", "丧礼", "动作戏", "flashback", "winter", "school uniform"]) assert.equal(research(`${current} ${suffix}`), "", suffix);
});

test("Hansan mosi needs Korean routing and an explicit regional textile", () => {
  const block = research("韩国朝鲜王朝夏季 韩山苎麻", "KOREA");
  for (const pattern of [/Koreana 2025秋/, /不是完整服制/, /交由人工确认/, /不得因白色织物自动判定丧服/]) assert.match(block, pattern);
  assert.equal(research("韩国夏季韩服", "KOREA"), "");
  assert.equal(research("日本夏季韩山苎麻", "JAPAN"), "");
  assert.equal(research("Hansan mosi", "UNSPECIFIED"), "");
});

test("market runtime consumes research without replacing historical routing", () => {
  assert.match(characterFashionResearchBlock({ name: "Tokyo drama", visualStyleNotes: current }, "城市聚会", "日常LOOK"), /日本读者时尚编辑候选/);
  const historic = characterFashionResearchBlock({ name: "韩国历史剧", visualStyleNotes: "韩国朝鲜王朝" }, "夏季韩山苎麻", "礼仪服装");
  assert.match(historic, /时代：朝鲜王朝/);
  assert.match(historic, /传统织物证据/);
  assert.doesNotMatch(historic, /日本读者时尚编辑候选/);
});

test("reference quality adds explicit edit targets and verification, not a new layout", () => {
  for (const mode of ["identity", "look"]) {
    const block = characterReferenceQualityBlock(mode);
    for (const pattern of [/修改对象→目标变化→保持项/, /不绘制到图上/, /要求不是验收结果/]) assert.match(block, pattern);
    assert.doesNotMatch(block, /四视图|9[:：]16|1672/);
  }
});

test("extracted LOOK uses new evidence while retaining the current suffix", () => {
  const preview = extractProjectAssetPreview({
    project: { id: "japan-research-test", name: "Tokyo drama", rootPath: "/tmp/japan-research-test", visualStyle: "modern", visualStyleNotes: current },
    categories: ["character", "wardrobe"],
    episodes: [{ number: 1, title: "第1集", checksum: "japan-research", text: "### 1-1 外景·东京画廊入口·日\n人物：Hana\n△Hana在夏季日间聚会入场。" }],
  });
  const prompt = preview.items.find((item) => item.canonicalName === "Hana").variants.find((variant) => variant.variantType === "look").generationPrompt;
  assert.match(prompt, /日本读者时尚编辑候选/);
  assert.ok(prompt.endsWith(STANDARD_CHARACTER_REFERENCE_SUFFIX));
});
