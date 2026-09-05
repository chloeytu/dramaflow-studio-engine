import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALIGNMENT_DIMENSIONS, LEARNING_MODULES, sealLearningPacket, validateLearningDraft, evaluateLearningReview, runKnowledgeLearning } from "../build-local/server/knowledge-learning.js";
import { renderKnowledgeDialogueBible } from "../build-local/server/knowledge-dialogue.js";

const hash = text => createHash("sha256").update(text).digest("hex");
const copy = value => structuredClone(value);
const ids = ["novel-c1", "script-l1", "script-l2"];
function fixture() {
  const packet = sealLearningPacket({
    schema: "dramaflow-knowledge-learning-input/v1", caseId: "case-fixture",
    episodes: [{ episodeNumber: 1, sceneNumbers: ["1-1"], uncertaintyCount: 4 }],
    evidence: [
      { id: ids[0], sourceKind: "novel", locator: "第1章", text: "为了救下同伴，行动者冒险揭开封印；追兵据此发现了踪迹。", chapterNumber: 1, episodeNumber: null },
      { id: ids[1], sourceKind: "screenplay", locator: "EP001:L0001", text: "△ 行动者解开封印，把被困者拉出门。", episodeNumber: 1, chapterNumber: null },
      { id: ids[2], sourceKind: "screenplay", locator: "EP001:L0002", text: "△ 门顶警报亮起，追兵转身望向入口。", episodeNumber: 1, chapterNumber: null },
    ].map(row => ({ ...row, checksum: hash(row.text), sourceChecksum: hash(row.sourceKind), reviewRequired: false })),
    retrieval: { method: "lexical_candidate_selection", novelChaptersSearched: 1222, selectedChapterNumbers: [1], exhaustiveSemanticSearch: false },
    boundaries: { analysisAuthorized: true, globalMechanismAuthorized: true, sourceFingerprint: "source-fixture", caseHypothesisOnly: true },
    craftCards: ["CORE-CAUSE-001"],
  });
  const single = (finding, evidenceRefs) => ({ finding, evidenceRefs: [...evidenceRefs] });
  const events = ["novel", "screenplay"].map(kind => ({
    id: kind + "-event", sourceKind: kind, episodeNumber: kind === "novel" ? null : 1, chapterNumber: kind === "novel" ? 1 : null, sceneNumber: kind === "novel" ? null : "1-1",
    ...Object.fromEntries(["actorFunction", "goal", "action", "counterforce", "outcome", "stateBefore", "stateAfter"].map(key => [key, single("可定位的" + key, kind === "novel" ? [ids[0]] : ids.slice(1))])),
    promises: [], uncertainties: [],
  }));
  const draft = {
    schema: "dramaflow-knowledge-learning/v1", inputFingerprint: packet.inputFingerprint, events,
    voices: [],
    alignments: [{ episodeNumber: 1, sceneNumber: "1-1", status: "mapped", novelEventIds: ["novel-event"], seriesEventIds: ["screenplay-event"], rationale: "两端同为主动救助引来追踪；地点可变。", dimensions: Object.fromEntries(ALIGNMENT_DIMENSIONS.map(key => [key, single("对照" + key, ids)])), evidenceRefs: ids }],
    mechanisms: [{ key: "rescue-exposure-cost", content: { problem: "脱困没有下一层压力", mechanism: "解除当前限制的主动选择同步增加可追踪性。", procedure: ["明确当下要救助的对象", "令解限行为产生可观察的代价", "让反力因代价找到新的行动机会"], useWhen: ["救助与隐蔽目标相冲突"], avoidWhen: ["风险与行为无关"], test: "取消主动解限后，追踪能否仍按原因发生？", risks: ["代价被偶然事件代替"], counterexample: "假设测试：若任何选择都引来同一追踪，就不能归因于这次行动。", tags: ["选择代价", "反力升级"], medium: ["short-cn"], level: "scene" }, causalChain: Object.fromEntries(["condition", "choice", "counterforce", "consequence"].map(key => [key, single("原因链" + key, ids)])), evidenceRefs: ids, counterexampleStatus: "hypothetical_test", counterexampleEvidenceRefs: [], transferTest: { changedRoles: "改变援助关系而非换名", changedSetting: "以不同制度空间承载限制", changedEventOrder: "重建另一条因果顺序", falsification: "行动撤去后代价依旧则不成立" } }],
    modules: Object.fromEntries(LEARNING_MODULES.map(key => [key, { summary: "仅本场的" + key, evidenceRefs: ids, uncertainties: [] }])), unresolved: ["其他章节未经语义审查，不判定原创"],
  };
  const reviewFor = candidate => ({ schema: "dramaflow-knowledge-learning-review/v1", inputFingerprint: packet.inputFingerprint, draftChecksum: hash(JSON.stringify(candidate)), alignmentDecisions: [{ episodeNumber: 1, sceneNumber: "1-1", accepted: true, reasons: ["两端都有主动解除限制及追踪后果"] }], mechanismDecisions: candidate.mechanisms.map(card => ({ key: card.key, checkedEvidenceRefs: ids, score: { evidence: 24, causality: 24, transferability: 23, originality: 24 }, reasons: { evidence: "两端来源明确", causality: "动作导致可见反力", transferability: "跨情境测试已明确，未声称实拍成功", originality: "抽象机制不携带样本表达" }, hardFailures: [] })), moduleIssues: [] });
  return { packet, draft, reviewFor };
}

test("causal learning requires complete scene coverage and seven paired dimensions", () => {
  const f = fixture();
  assert.equal(validateLearningDraft(f.draft, f.packet).alignments[0].status, "mapped");
  const missing = copy(f.draft); missing.alignments = [];
  assert.throws(() => validateLearningDraft(missing, f.packet), /遗漏场景/);
  const shallow = copy(f.draft); shallow.alignments[0].dimensions.outcome = null;
  assert.throws(() => validateLearningDraft(shallow, f.packet), /七维/);
  const oneSided = copy(f.draft); oneSided.alignments[0].dimensions.goal.evidenceRefs = [ids[0]];
  assert.throws(() => validateLearningDraft(oneSided, f.packet), /每个对照维度/);
});

test("candidate retrieval cannot be laundered into original-scene proof or fabricated evidence", () => {
  const f = fixture();
  const original = copy(f.draft); original.alignments[0].status = "series_original";
  assert.throws(() => validateLearningDraft(original, f.packet), /局部候选检索/);
  const invented = copy(f.draft); invented.mechanisms[0].evidenceRefs.push("invented");
  assert.throws(() => validateLearningDraft(invented, f.packet), /证据包之外/);
  const wrongEpisode = copy(f.draft); wrongEpisode.events[1].episodeNumber = 2;
  assert.throws(() => validateLearningDraft(wrongEpisode, f.packet), /来源章\/集不一致/);
  const scenePacket = copy(f.packet); scenePacket.evidence[1].sceneNumber = "1-2";
  assert.throws(() => validateLearningDraft(f.draft, scenePacket), /其他场景/);
  const unrelatedChapter = copy(f.packet);
  unrelatedChapter.evidence.push({ ...unrelatedChapter.evidence[0], id: "novel-c2", chapterNumber: 2 });
  const wrongDimension = copy(f.draft); wrongDimension.alignments[0].dimensions.goal.evidenceRefs = ["novel-c2", ids[1]];
  assert.throws(() => validateLearningDraft(wrongDimension, unrelatedChapter), /未对齐章节|当前映射事件/);
});

test("packet input excludes unresolved evidence, altered bytes, duplicate references and oversized silent truncation", () => {
  for (const kind of ["uncertain", "changed", "duplicate"]) {
    const { packet } = fixture(); const { inputFingerprint, ...raw } = packet;
    if (kind === "uncertain") raw.evidence[0].reviewRequired = true;
    if (kind === "changed") raw.evidence[0].text += "改动";
    if (kind === "duplicate") raw.evidence.push(raw.evidence[0]);
    assert.throws(() => sealLearningPacket(raw), /重复、待核或校验不符/);
  }
  const { packet } = fixture(); const { inputFingerprint, ...raw } = packet;
  raw.evidence[0].text = "超长材料".repeat(40_001); raw.evidence[0].checksum = hash(raw.evidence[0].text);
  assert.throws(() => sealLearningPacket(raw), /必须拆批/);
});

test("private voice profiles resolve exact speaker samples and preserve the fixed template", () => {
  const f = fixture();
  const line = f.packet.evidence[1]; line.text = "行动者：关门，别让他们找到入口。"; line.checksum = hash(line.text); line.lineKind = "dialogue"; line.sceneNumber = "1-1";
  const claim = { finding: "用当下可执行命令改变对方行动；只判断本场", evidenceRefs: [line.id] };
  f.draft.voices = [{ speaker: "行动者", baseline: null, purpose: claim, lexicalDomain: claim, syntax: claim, powerStrategy: claim, relationships: [], sampleRefs: [line.id], risks: ["不同关系样本不足"], test: "交换说话人后检查命令的目的是否仍成立", uncertainties: ["没有年龄和亲近关系依据"] }];
  const draft = validateLearningDraft(f.draft, f.packet);
  const document = renderKnowledgeDialogueBible({ title: "测试案例", version: "v002", date: "2026-08-31", sources: "测试输入版本", batches: [{ packet: f.packet, draft, review: f.reviewFor(draft) }] });
  for (let section = 0; section <= 9; section++) assert.match(document, new RegExp(`## ${section}\\. `));
  assert.ok(document.includes(line.text)); assert.match(document, /EP001:L0001/); assert.match(document, /待读演/); assert.match(document, /词汇域/); assert.match(document, /权力策略/);
  const wrong = copy(f.draft); wrong.voices[0].speaker = "另一人物";
  assert.throws(() => validateLearningDraft(wrong, f.packet), /不是该人物/);
  const guessed = copy(f.draft); guessed.voices[0].uncertainties = [];
  assert.throws(() => validateLearningDraft(guessed, f.packet), /必须标待定/);
  const action = copy(f.packet); action.evidence[1].lineKind = "action";
  assert.throws(() => validateLearningDraft(f.draft, action), /不是该人物/);
});

test("cross-chapter promise recovery remains traceable without relaxing event-local facts", () => {
  const f = fixture();
  f.packet.evidence.push({ ...f.packet.evidence[0], id: "novel-c72", chapterNumber: 72, locator: "第72章", text: "此前留下的信号终于被同伴发现。", checksum: hash("此前留下的信号终于被同伴发现。") });
  f.draft.events[0].promises.push({ kind: "recovery", finding: "第1章铺设的线索在第72章回收；不代表第1章已发生回收", evidenceRefs: [ids[0], "novel-c72"] });
  f.draft.alignments[0].dimensions.semanticSimilarity.evidenceRefs.push("novel-c72");
  assert.doesNotThrow(() => validateLearningDraft(f.draft, f.packet));
  const futureFact = copy(f.draft); futureFact.events[0].stateAfter.evidenceRefs = ["novel-c72"];
  assert.throws(() => validateLearningDraft(futureFact, f.packet), /来源章\/集不一致/);
  const mixed = copy(f.draft); mixed.events[0].promises[0].evidenceRefs.push(ids[1]);
  assert.throws(() => validateLearningDraft(mixed, f.packet), /不得混入另一来源/);
  const noSetup = copy(f.draft); noSetup.events[0].promises[0].evidenceRefs = ["novel-c72"];
  assert.throws(() => validateLearningDraft(noSetup, f.packet), /铺垫坐标/);
});

test("rejected candidate chapters are compared separately, not added to mapped coordinates", () => {
  const f = fixture();
  f.packet.evidence.push({...f.packet.evidence[0], id: "candidate-47", chapterNumber: 47});
  f.packet.retrieval.selectedChapterNumbers.push(47);
  f.draft.alignments[0].candidateComparisons = [{chapterNumber: 47, finding: "另一候选的目标不同，不采用该章映射", evidenceRefs: ["candidate-47", ids[0]]}];
  const accepted = validateLearningDraft(f.draft, f.packet);
  assert.deepEqual(accepted.alignments[0].novelEventIds, ["novel-event"]);
  const promoted = copy(f.draft); promoted.alignments[0].dimensions.goal.evidenceRefs.push("candidate-47");
  assert.throws(() => validateLearningDraft(promoted, f.packet), /未对齐章节/);
  const missing = copy(f.draft); missing.alignments[0].candidateComparisons[0].evidenceRefs = [ids[0]];
  assert.throws(() => validateLearningDraft(missing, f.packet), /该章实际出处/);
});

test("independent review is bound to actual draft hash and exact card/scene sets", () => {
  const f = fixture(); const draft = validateLearningDraft(f.draft, f.packet);
  assert.equal(evaluateLearningReview(f.reviewFor(draft), draft, f.packet, () => []).cards[0].status, "published");
  const stale = f.reviewFor(draft); stale.draftChecksum = "old";
  assert.throws(() => evaluateLearningReview(stale, draft, f.packet, () => []), /候选版本不符/);
  const missing = f.reviewFor(draft); missing.mechanismDecisions = [];
  assert.throws(() => evaluateLearningReview(missing, draft, f.packet, () => []), /未逐张覆盖/);
  const duplicate = f.reviewFor(draft); duplicate.alignmentDecisions.push(duplicate.alignmentDecisions[0]);
  assert.throws(() => evaluateLearningReview(duplicate, draft, f.packet, () => []), /遗漏或重复/);
});

test("four score boundaries, hard failures and authorization cannot be averaged away", () => {
  const f = fixture(); const draft = validateLearningDraft(f.draft, f.packet);
  for (const [parts, expected] of [[[25, 25, 20, 20], "published"], [[25, 25, 21, 19], "review"], [[20, 20, 20, 20], "review"], [[17, 17, 17, 17], "candidate"]]) {
    const review = f.reviewFor(draft); review.mechanismDecisions[0].score = Object.fromEntries(["evidence", "causality", "transferability", "originality"].map((key, i) => [key, parts[i]]));
    assert.equal(evaluateLearningReview(review, draft, f.packet, () => []).cards[0].status, expected);
  }
  assert.equal(evaluateLearningReview(f.reviewFor(draft), draft, f.packet, () => ["包含来源人名"]).cards[0].status, "candidate");
  const rejected = f.reviewFor(draft); rejected.alignmentDecisions[0].accepted = false;
  assert.equal(evaluateLearningReview(rejected, draft, f.packet, () => []).cards[0].status, "candidate");
  const unchecked = f.reviewFor(draft); unchecked.mechanismDecisions[0].checkedEvidenceRefs = [ids[0]];
  assert.equal(evaluateLearningReview(unchecked, draft, f.packet, () => []).cards[0].status, "candidate");
  const privatePacket = copy(f.packet); privatePacket.boundaries.globalMechanismAuthorized = false;
  assert.equal(evaluateLearningReview(f.reviewFor(draft), draft, privatePacket, () => []).cards[0].status, "candidate");
});

test("local two-pass orchestration uses immutable checkpoints, never a model call on reuse", async () => {
  const f = fixture(); const outputDir = await mkdtemp(join(tmpdir(), "dramaflow-learning-")); let calls = 0;
  const runtime = { async run({ prompt, outputPath }) {
    calls++;
    assert.match(prompt, /不调用百炼/); assert.match(prompt, /不创建子代理/);
    await writeFile(outputPath, JSON.stringify(calls === 1 ? f.draft : f.reviewFor(validateLearningDraft(f.draft, f.packet))));
  } };
  const options = { packet: f.packet, outputDir, originality: () => [], runtime, log() {} };
  const first = await runKnowledgeLearning(options);
  assert.equal(calls, 2); assert.equal(first.cards[0].status, "published");
  const original = await readFile(first.draftPath, "utf8");
  await runKnowledgeLearning(options);
  assert.equal(calls, 2); assert.equal(await readFile(first.draftPath, "utf8"), original);
  await unlink(first.draftPath); await unlink(first.reviewPath);
  await runKnowledgeLearning(options);
  assert.equal(calls, 2, "completed checksummed attempt receipts rebuild missing canonical files without another model turn");
  assert.equal(await readFile(first.draftPath, "utf8"), original);
  await writeFile(first.inputPath, "{}");
  await assert.rejects(runKnowledgeLearning(options), /输入被改动/);
  assert.equal(calls, 2);
});

test("a failed Codex turn cannot publish saved partial output or trigger an automatic paid fallback", async () => {
  const f = fixture(); const outputDir = await mkdtemp(join(tmpdir(), "dramaflow-learning-failure-")); let calls = 0;
  await assert.rejects(runKnowledgeLearning({ packet: f.packet, outputDir, originality: () => [], log() {}, runtime: { async run({ outputPath }) { calls++; await writeFile(outputPath, JSON.stringify(f.draft)); throw new Error("Selected model is at capacity"); } } }), /at capacity/);
  assert.equal(calls, 1);
  const dirs = await readdir(join(outputDir, ".learning"));
  assert.ok(!(await readdir(join(outputDir, ".learning", dirs[0]))).includes("draft.json"));
  assert.ok(!(await readdir(join(outputDir, ".learning", dirs[0]))).some(file => file.endsWith(".receipt.json")), "failed execution cannot masquerade as a completed attempt");
});
