import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyzeShortDramaScript, detectsUncausedTimeJump } from "../build-local/server/writing/parser.js";
import { WRITING_CONTRACT_REVISION, WRITING_QUALITY_RUBRIC_REVISION } from "../build-local/server/writing/service.js";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("legacy V3 artifacts remain readable while the generic builder owns new creative work", () => {
  const service = source("../server/writing/service.ts");
  assert.equal(WRITING_CONTRACT_REVISION, "toonflow-hybrid-v3");
  assert.equal(WRITING_QUALITY_RUBRIC_REVISION, "conflict-emotion-market-v4");
  assert.match(service, /market-adaptability/);
  assert.match(service, /review_market/);
  assert.match(service, /旧项目专属生成入口已退役，请使用通用构建剧本工作区/);
  assert.doesNotMatch(service, /WRITING_CONTRACT_REVISION\s*=\s*"toonflow-hybrid-v2"/);
});

test("the active app surface exposes the approved whole-series asset workbench before shot breakdown", () => {
  const page = source("../app/page.tsx");
  assert.match(page, /原著\/网文 \+ 正式剧本/);
  assert.match(page, /分析整剧资料与资产/);
  assert.match(page, /第一次确认：资料与方案/);
  assert.match(page, /第二次确认：脸与场景风格/);
  assert.match(page, /选择原著文件/);
  assert.match(page, /选择剧本文件/);
  assert.match(page, /把一个 TXT、MD、DOCX 文件拖到这里/);
  assert.match(page, /dropAssetWorkflowSources/);
  assert.match(page, /15 秒/);
  assert.match(page, /30 秒/);
  assert.match(page, /自动关联故事板与视频/);
  assert.doesNotMatch(page, /网文改编|贴文改编|四路审稿|生成5份分场大纲/);
});

test("EP01-60 is frozen and EP61 is the only creative cutover", () => {
  const service = source("../server/writing/service.ts");
  const schema = source("../server/writing/schemas.ts");
  assert.match(service, /CUTOVER-EP61-CONFLICT-V3/);
  assert.match(schema, /historicalBoundaryEpisode:\s*z\.literal\(60\)/);
  assert.match(schema, /EP61入口必须先兑现湾鳄首领吞毒肉/);
  assert.match(schema, /温水\|火山\|硫磺\|水洞/);
});

test("a concrete conflict cannot be stretched past five episodes", () => {
  const schema = source("../server/writing/schemas.ts");
  assert.match(schema, /具体冲突超过5集/);
  assert.match(schema, /必须在600–1500字内写清起因、升级、高潮、结果和后续影响/);
  assert.match(schema, /宏事件可继续，但必须切换新冲突/);
  assert.match(schema, /必须在本单元内由结清结果点燃下一冲突/);
});

test("legacy conflict architecture schemas keep their read-validation contract", () => {
  const schema = source("../server/writing/schemas.ts");
  assert.match(schema, /conflictScale:\s*z\.enum\(\["small", "major"\]\)/);
  assert.match(schema, /eventPayloads:\s*z\.array/);
  assert.match(schema, /重要冲突至少需要4个节拍并包含转向与高潮/);
  assert.match(schema, /声明的原文事件没有全部落入事件载荷/);
});

test("legacy season-unit schemas and reports remain readable without driving new prompts", () => {
  const schema = source("../server/writing/schemas.ts");
  const review = source("../server/writing/human-review.ts");
  for (const field of ["unitSynopsis", "secondaryEventLines", "characterActionChains", "episodeProgression", "unitHandoff"]) {
    assert.match(schema, new RegExp(`${field}:`));
  }
  assert.match(schema, /下一单元人物或事件必须在第五集放入/);
  assert.match(schema, /至少13000字/);
  assert.match(review, /五集逐集递进/);
  assert.match(review, /同集引出的下一人物\/事件/);
});

test("legacy human-mainline schema remains nullable for historical artifacts", () => {
  const schema = source("../server/writing/schemas.ts");
  assert.match(schema, /humanMainlineInteraction:[\s\S]*\.nullable\(\)/);
});

test("legacy dialogue-source fields remain fail-closed for historical artifacts", () => {
  const schema = source("../server/writing/schemas.ts");
  assert.match(schema, /exact.*light_edit.*adapted.*new_bridge/s);
  assert.match(schema, /新增桥接台词必须声明缺少该句会产生的因果断裂/);
});

test("legacy source-fidelity and ownership fields remain fail-closed for historical artifacts", () => {
  const schema = source("../server/writing/schemas.ts");
  assert.match(schema, /macroEventOmissions必须为空/);
  assert.match(schema, /protagonistPresence:/);
  assert.match(schema, /sourceTreatmentLedger:/);
  assert.match(schema, /preserve_full.*compress_in_place.*merge_same_ownership.*approved_rewrite.*approved_omit/s);
  assert.match(schema, /人物行动归属/);
});

test("archived project-specific safety rules remain schema-readable but are not active-entry requirements", () => {
  const schema = source("../server/writing/schemas.ts");
  const service = source("../server/writing/service.ts");
  assert.match(schema, /EP35长期宠物状态必须且只能是小肥、阿花、阿珍/);
  assert.match(service, /旧项目专属生成入口已退役，请使用通用构建剧本工作区/);
});

test("runtime pacing checks do not turn dialogue volume into the story target", () => {
  const script = "第六十一集\n61-1 水洞 日/内\n人物：张煜、沈酥月\n△湾鳄首领咬住毒肉，身体猛地一沉。\n沈酥月：它倒了，可这水怎么还是热的？\n张煜：先别靠近，水下还有东西。";
  const analysis = analyzeShortDramaScript(script, 90);
  assert.ok(analysis.warnings.length + analysis.errors.length > 0);
  assert.ok(!analysis.errors.some((message) => message.includes("台词回合")));
});

test("uncaused time jumps are rejected while explicit consequences may advance time", () => {
  assert.equal(detectsUncausedTimeJump("第二天，他们又去水洞寻找硫磺。"), true);
  assert.equal(detectsUncausedTimeJump("毒肉让首领沉底，温热水流从洞后涌出，张煜顺着水流钻进裂缝。"), false);
});
