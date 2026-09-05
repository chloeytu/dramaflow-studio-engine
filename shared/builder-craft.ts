import { z } from "zod";

const text = z.string().trim().max(16000);
const id = z.string().min(1).max(100).regex(/^[\w-]+$/);
const ids = z.array(id).max(500).default([]);
const list = <T extends z.ZodType>(item: T) => z.array(item).max(1000).default([]);
const episode = z.number().int().positive();
const provenance = { anchorIds: ids, basis: z.enum(["source_fact", "adaptation_design", "provisional"]), reason: text };
const scoped = { fromEpisode: episode.optional(), toEpisode: episode.optional() };

export const analysisSchema = z.object({
  requirementsId: z.string().uuid(),
  chapterKinds: list(z.object({ chapter: episode, kind: z.enum(["full_prose", "outline_like", "undetermined"]), note: text }).strict()),
  anchors: list(z.object({ id, chapter: episode, fromLine: episode, toLine: episode, text: text.min(1), context: text }).strict()),
  assets: list(z.object({ id, kind: z.enum(["desire", "wound", "relationship_debt", "secret_evidence", "emotion_payoff", "slow_thread"]), summary: text.min(1), ...provenance }).strict()),
  events: list(z.object({ id, title: text.min(1), prerequisiteIds: ids, trigger: text, actors: text, action: text, result: text,
    knowledgeChange: text, evidenceChange: text, relationshipChange: text, compressionBoundary: text, ...provenance }).strict()),
  threads: list(z.object({ id, name: text.min(1), decision: z.enum(["keep", "remove", "merge", "advance"]), eventIds: ids,
    reason: text, benefit: text, cost: text, downstreamImpact: text }).strict()),
  alternatives: list(z.object({ id, name: text.min(1), driver: text, benefit: text, cost: text }).strict()).refine(v => v.length === 0 || v.length === 3, "方向已确定可留空；需要比较时保留三种不同驱动力"),
}).strict();

export const factsSchema = z.object({
  requirementsId: z.string().uuid(), analysisId: z.string().uuid(),
  characters: list(z.object({ id, name: text.min(1), role: z.enum(["main", "supporting"]), identity: text, ageStage: text,
    desire: text, wound: text, choicePattern: text, boundary: text, growthTrigger: text, ...provenance }).strict()),
  relationships: list(z.object({ id, characterIds: ids, position: text, debt: text, changeTrigger: text, ...scoped, ...provenance }).strict()),
  rules: list(z.object({ id, name: text.min(1), trigger: text, effect: text, limits: text, cost: text, exceptions: text,
    authority: text, evidenceLevel: text, knownBy: ids, ...scoped, ...provenance }).strict()),
  knowledge: list(z.object({ id, characterId: id, known: text, unknown: text, ...scoped, ...provenance }).strict()),
  decisions: list(z.object({ id, text: text.min(1), scope: text.min(1), sourceNote: text.min(1), ...scoped,
    status: z.enum(["active", "superseded"]), replaces: ids }).strict()),
}).strict();

export const dialogueSchema = z.object({
  requirementsId: z.string().uuid(), analysisId: z.string().uuid(), factsId: z.string().uuid(),
  overall: z.object({ daily: text, conflict: text, intimacy: text, subtext: text, comedy: text, languageBoundary: text }).strict(),
  samples: list(z.object({ id, kind: z.enum(["source_quote", "user_edit", "test_line", "approved_script_example"]),
    speakerId: id, listener: text, text: text.min(1), context: text, purpose: text, method: text, nonTransferable: text,
    anchorId: id.optional(), sourceNote: text, scriptArtifactId: z.string().uuid().optional() }).strict()),
  toneSampleIds: ids.refine(v => v.length <= 10, "定调样本最多十句，不够不凑"),
  voices: list(z.object({ id, characterId: id, positioning: text, speakingDesire: text, sentenceRhythm: text, speedVolume: text,
    subtext: text, actionResponse: text, addressHabits: text, taboos: text, confusionBoundary: text, writerNote: text,
    sampleIds: ids, confidence: z.enum(["provisional", "source_supported", "script_tested"]) }).strict()),
  voiceAnalyses: list(z.object({ id, characterId: id, sampleIds: ids, lexicalRegister: text, sentenceCadence: text,
    speechTactics: text, informationPolicy: text, emotionalLeakage: text, listenerShift: text, pressureShift: text,
    baselineTone: text, toneRange: text, toneTriggers: text, stressDelivery: text, performanceCue: text, toneMisreadRisk: text,
    nonverbalAnswer: text, antiPattern: text, writerInstruction: text,
    confidence: z.enum(["provisional", "source_supported", "script_tested"]) }).strict()),
  referenceTransforms: list(z.object({ id, referenceDocumentId: z.string().uuid(), targetCharacterId: id,
    transferableMechanism: text.min(1), targetEvidence: text.min(1), decisiveDifferences: text.min(1),
    forbiddenTransfer: text.min(1), testMethod: text.min(1), status: z.enum(["provisional", "reviewed"]) }).strict()),
  voiceProbes: list(z.object({ id, characterId: id, listener: text.min(1), situation: text.min(1), goal: text.min(1),
    pressure: text.min(1), expectedTactic: text.min(1), mustPreserve: text.min(1), mustAvoid: text.min(1),
    passCriteria: text.min(1), sampleIds: ids, ...scoped }).strict()),
  variants: list(z.object({ id, characterId: id, audience: text, sceneType: text, purpose: text, rhythmChange: text,
    actionResponse: text, sampleIds: ids, ...scoped }).strict()),
  relationships: list(z.object({ id, characterIds: ids, initiative: text, exchangePattern: text, actionDialogueResponse: text,
    change: text, sampleIds: ids, ...scoped }).strict()),
  warnings: list(z.object({ id, characterIds: ids, wrong: text, reason: text, intent: text, remedy: text, sampleIds: ids }).strict()),
  recurring: list(z.object({ id, sampleId: id, authority: text, trigger: text, meaningChange: text,
    status: z.enum(["planned", "planted", "paid_off"]), ...scoped }).strict()),
  growth: list(z.object({ id, characterId: id, trigger: text, changes: text, preserves: text,
    status: z.enum(["planned", "established"]), anchorIds: ids, ...scoped }).strict()),
  reviews: list(z.object({ id, method: z.enum(["name_blind", "response", "context", "rhetoric", "read_aloud", "pressure_probe", "tone_performance", "reference_boundary"]),
    evidence: text.min(1), finding: text.min(1), status: z.enum(["pending", "issues", "checked"]), ...scoped }).strict()),
}).strict();

export type BuilderAnalysis = z.infer<typeof analysisSchema>;
export type BuilderFacts = z.infer<typeof factsSchema>;
export type BuilderDialogue = z.infer<typeof dialogueSchema>;
export type CraftSection = "analysis" | "facts" | "dialogue";
export interface CraftDocuments {
  analysis: import("./script-builder.js").BuilderVersion<BuilderAnalysis> | null;
  facts: import("./script-builder.js").BuilderVersion<BuilderFacts> | null;
  dialogue: import("./script-builder.js").BuilderVersion<BuilderDialogue> | null;
}
