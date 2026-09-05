import assert from "node:assert/strict";
import test from "node:test";

const { dialogueSchema } = await import("../build-local/shared/builder-craft.js");

const ids = {
  requirements: "00000000-0000-4000-8000-000000000001",
  analysis: "00000000-0000-4000-8000-000000000002",
  facts: "00000000-0000-4000-8000-000000000003",
};

const base = () => ({
  requirementsId: ids.requirements,
  analysisId: ids.analysis,
  factsId: ids.facts,
  overall: { daily: "", conflict: "", intimacy: "", subtext: "", comedy: "", languageBoundary: "" },
});

test("dialogue drafts remain backward-readable while new voice collections default empty", () => {
  const parsed = dialogueSchema.parse(base());
  assert.deepEqual(parsed.voiceAnalyses, []);
  assert.deepEqual(parsed.referenceTransforms, []);
  assert.deepEqual(parsed.voiceProbes, []);
});

test("voice analysis stores textual strategy and performable tone trajectory together", () => {
  const parsed = dialogueSchema.parse({ ...base(),
    voiceAnalyses: [{ id: "voice-a", characterId: "character-a", sampleIds: [], lexicalRegister: "只说能确认的具体事",
      sentenceCadence: "先结论后安排", speechTactics: "以安排代替直接关心", informationPolicy: "先藏动机，必要时亮证据",
      emotionalLeakage: "停顿和手部动作泄露担心", listenerShift: "面对熟人句尾放软", pressureShift: "遇险时缩短句子",
      baselineTone: "平静克制", toneRange: "亲近时放软，危险时短促", toneTriggers: "异响或对方越界时转硬",
      stressDelivery: "风险词重读，吸气后停半拍，句尾下落", performanceCue: "声音不高但不留商量余地",
      toneMisreadRisk: "不能演成冷漠，底下是保护", nonverbalAnswer: "递出或扣住关键物回答", antiPattern: "不写成全知分析师",
      writerInstruction: "先想要对方安全地做什么", confidence: "provisional" }],
    voiceProbes: [{ id: "probe-a", characterId: "character-a", listener: "同行者", situation: "门外出现异响", goal: "让对方停手",
      pressure: "对方正在推门", expectedTactic: "指出眼前异常并扣住钥匙", mustPreserve: "具体说事", mustAvoid: "长篇解释",
      passCriteria: "对方停止推门并追问", sampleIds: [] }],
  });
  assert.match(parsed.voiceAnalyses[0].stressDelivery, /重读/);
  assert.equal(parsed.voiceProbes[0].passCriteria, "对方停止推门并追问");
});

test("reference transfer cannot omit target differences or forbidden copy boundary", () => {
  const value = { ...base(), referenceTransforms: [{ id: "transfer-a", referenceDocumentId: ids.requirements,
    targetCharacterId: "character-a", transferableMechanism: "先观察再给结论", targetEvidence: "本角色样本支持",
    decisiveDifferences: "", forbiddenTransfer: "不复制经历和原句", testMethod: "在本项目压力场测试", status: "provisional" }] };
  assert.throws(() => dialogueSchema.parse(value), /Too small/);
});

