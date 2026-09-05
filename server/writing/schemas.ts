import { z } from "zod";
import type { WritingArtifactKind, WritingStage } from "../../shared/types.js";
import { analyzeAnimatedContentSafety, animatedContentSafetyError, animatedContentSafetyText } from "./content-safety.js";

const nonEmptyText = z.string().trim().min(1);
const substantialText = (min: number, max: number, label: string) => z.string().trim()
  .min(min, `${label}至少${min}字，禁止用标签、口号或一句话冒充完整内容`)
  .max(max, `${label}最多${max}字，请压缩重复说明而不是删除因果`);

function recursiveTextLength(value: unknown): number {
  if (typeof value === "string") return value.trim().length;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + recursiveTextLength(item), 0);
  if (value && typeof value === "object") return Object.values(value).reduce((sum, item) => sum + recursiveTextLength(item), 0);
  return 0;
}

const TEMPLATE_ONLY_REASON = /^(?:为了)?(?:增强|加强|提升|丰富|突出|制造)(?:剧情)?(?:冲突|节奏|情感|爽点|悬念|戏剧性|可看性|代入感)(?:，|、|和|与|并)*(?:增强|加强|提升|丰富|突出|制造)?(?:冲突|节奏|情感|爽点|悬念|戏剧性|可看性|代入感)?[。！!]?$/;

function rejectTemplateOnlyReason(value: string, label: string, context: z.RefinementCtx) {
  const normalized = value.replace(/\s+/g, "").trim();
  if (TEMPLATE_ONLY_REASON.test(normalized)) {
    context.addIssue({ code: "custom", message: `${label}不能只写“增强冲突/提升节奏”等通用结论，必须写具体事件、人物选择、信息时点和代价` });
  }
}

const structuralAdaptationOperationSchema = z.enum(["reorder", "merge", "rewrite", "original_bridge"]);

const remixCandidateSchema = z.object({
  id: z.string().regex(/^RMX-[A-C]$/),
  premise: substantialText(12, 180, "重组方案命题"),
  eventOrder: z.array(nonEmptyText).min(2),
  eventTransformations: z.array(substantialText(12, 180, "事件变形")).min(1),
  viewerKnowledgeTiming: substantialText(15, 220, "观众信息时点"),
  protagonistChoice: substantialText(15, 220, "主角选择"),
  pressureAction: substantialText(15, 200, "对手施压动作"),
  dramaticGain: substantialText(25, 260, "具体戏剧收益"),
  continuityCost: substantialText(15, 220, "连续性代价"),
  rejectedTradeoff: substantialText(15, 220, "方案取舍"),
}).superRefine((value, context) => {
  rejectTemplateOnlyReason(value.dramaticGain, `${value.id} 戏剧收益`, context);
});

const structuralAdaptationDecisionSchema = z.object({
  decisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/),
  operation: structuralAdaptationOperationSchema,
  sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  sourceOrder: z.array(nonEmptyText).min(1),
  adaptedOrder: z.array(nonEmptyText).min(1),
  exactChange: substantialText(25, 320, "结构性改编动作"),
  preservedSourceFunctions: z.array(substantialText(8, 180, "保留的原著功能")).min(1),
  whyNeededHere: substantialText(35, 360, "具体改编必要性"),
  ifUnchanged: substantialText(25, 300, "不改的具体后果"),
  characterIntegrity: z.array(z.object({
    character: nonEmptyText,
    sourceDrive: substantialText(10, 180, "原著人物驱动力"),
    preservedByAction: substantialText(15, 220, "人物内核保护动作"),
  })).min(1),
  continuityRepairs: z.array(z.object({
    brokenOrMovedLink: substantialText(10, 220, "被移动的因果"),
    repairBeat: substantialText(10, 220, "补缝动作"),
    payoffEpisode: z.number().int().min(36).max(100),
  })).min(1),
  targetEpisodes: z.array(z.number().int().min(36).max(100)).min(1),
  selectedRemixId: z.string().regex(/^RMX-[A-C]$/),
}).superRefine((value, context) => {
  rejectTemplateOnlyReason(value.whyNeededHere, `${value.decisionId} 改编必要性`, context);
  if (value.operation === "merge" && value.sourceEventIds.length < 2) {
    context.addIssue({ code: "custom", message: `${value.decisionId} 合并必须引用至少两个原著事件` });
  }
  if (value.operation === "reorder" && value.sourceOrder.join("→") === value.adaptedOrder.join("→")) {
    context.addIssue({ code: "custom", message: `${value.decisionId} 标注调序，但原顺序与改编顺序没有变化` });
  }
  if (value.operation === "original_bridge" && value.sourceEventIds.length < 2) {
    context.addIssue({ code: "custom", message: `${value.decisionId} 原创桥接必须指出它连接的至少两个原著事件状态` });
  }
});

const appliedAdaptationActionSchema = z.object({
  decisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/),
  operation: structuralAdaptationOperationSchema,
  sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  executionBeat: substantialText(25, 240, "本集执行节拍"),
  preservedFunction: substantialText(20, 220, "本集保留功能"),
  causalRepairUsed: substantialText(20, 220, "本集因果补缝"),
});

const sourceSpanSchema = z.object({
  id: z.string().regex(/^SS-C\d{4}-\d{3}$/),
  projectId: z.string().uuid(), graphVersion: z.literal(2), sourceDocumentId: z.string().uuid(),
  chapterNumber: z.number().int().min(1),
  sourceBeatIds: z.array(z.string().regex(/^SB-C\d{4}-\d{3}$/)),
  paragraphStart: z.number().int().nonnegative(), paragraphEnd: z.number().int().nonnegative(),
  sourceText: nonEmptyText.max(5000), checksum: z.string().regex(/^[a-f\d]{64}$/),
});

const stateChangeSchema = z.object({
  entity: nonEmptyText, field: nonEmptyText, before: z.string().nullable(), after: nonEmptyText,
});

const storyEventSchema = z.object({
  id: z.string().regex(/^SE-C\d{4}-\d{3}$/),
  projectId: z.string().uuid(), graphVersion: z.literal(2), eventKey: nonEmptyText,
  sourceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).length(1),
  chapterStart: z.number().int().min(1), chapterEnd: z.number().int().min(1),
  threadIds: z.array(z.string().regex(/^THR-[A-Z0-9-]+$/)), participants: z.array(nonEmptyText),
  protagonistRelevance: z.enum(["direct", "causal", "context", "none"]),
  protagonistCausalDistance: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  evidenceQuote: z.string().trim().min(4).max(25), trigger: nonEmptyText, actorGoal: nonEmptyText,
  action: nonEmptyText, obstacle: nonEmptyText, result: nonEmptyText, cost: z.string().nullable(),
  stateChanges: z.array(stateChangeSchema), informationRevealed: z.array(nonEmptyText),
  visualPotential: nonEmptyText, productionComplexity: z.enum(["low", "medium", "high"]),
  adaptationRecommendation: z.enum(["keep", "compress", "merge", "reorder", "rewrite", "delete", "transfer_function"]),
  atomicityVerified: z.literal(true),
  selectionTier: z.enum(["core", "support", "context"]),
  confidence: z.number().min(0).max(1), status: z.enum(["candidate", "verified", "rejected"]),
});

const storyEdgeSchema = z.object({
  id: z.string().regex(/^EDGE-[A-Z0-9-]+$/), projectId: z.string().uuid(), graphVersion: z.literal(2),
  fromEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/), toEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
  type: z.enum(["causes", "enables", "blocks", "foreshadows", "pays_off", "contradicts", "duplicates", "same_arc", "requires_state"]),
  evidence: nonEmptyText,
  evidenceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1),
  evidenceQuote: z.string().trim().min(4).max(25),
  confidence: z.number().min(0).max(1),
});

const storyThreadSchema = z.object({
  id: z.string().regex(/^THR-[A-Z0-9-]+$/), projectId: z.string().uuid(), graphVersion: z.literal(2),
  name: nonEmptyText, kind: z.enum(["mainline", "relationship", "resource", "ability", "antagonist", "mystery"]),
  ownerCharacters: z.array(nonEmptyText), eventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  status: z.enum(["active", "closed", "deleted_from_adaptation"]), premise: nonEmptyText,
});

const causalLinkSchema = z.object({
  id: z.string().regex(/^CAUSE-[A-Z0-9-]+$/),
  projectId: z.string().uuid(), graphVersion: z.literal(2),
  fromEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
  toEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
  relation: z.enum(["causes", "enables", "blocks", "requires_state"]),
  sourceStateCreated: nonEmptyText,
  targetStateRequired: nonEmptyText,
  mechanism: nonEmptyText,
  counterfactualTest: z.object({
    withoutFromEvent: nonEmptyText,
    expectedImpactOnTarget: nonEmptyText,
    passes: z.literal(true),
  }),
  evidenceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1),
  evidenceQuote: z.string().trim().min(4).max(25),
  notMerelySequential: z.literal(true),
  confidence: z.number().min(0).max(1),
});

const seedInventorySchema = z.object({
  id: z.string().regex(/^SEED-[A-Z0-9-]+$/),
  projectId: z.string().uuid(), graphVersion: z.literal(2),
  elementType: z.enum(["prop", "dialogue", "action"]),
  element: nonEmptyText,
  introductionEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
  introductionBeat: nonEmptyText,
  introductionSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1),
  introductionQuote: z.string().trim().min(4).max(25),
  payoffEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/).nullable(),
  payoffBeat: z.string().nullable(),
  payoffSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)),
  payoffQuote: z.string().trim().min(4).max(25).nullable(),
  function: z.enum(["problem_solution", "emotional_impact", "identity_reversal", "threat_escalation", "world_reveal", "aftertaste"]),
  status: z.enum(["Linked", "Unlinked"]),
  gapChapters: z.number().int().nonnegative().nullable(),
  redWarning: z.string().nullable(),
});

const tempoModelSchema = z.object({
  actionDensity: z.array(z.number().int().min(0).max(10)).length(10),
  internalArcs: z.object({
    张煜: z.array(z.number().int().min(-10).max(10)).length(10),
    沈酥月: z.array(z.number().int().min(-10).max(10)).length(10),
  }),
  valueAxes: z.object({ 张煜: nonEmptyText, 沈酥月: nonEmptyText }),
  segmentEvidence: z.array(z.object({
    segment: z.number().int().min(1).max(10),
    chapterStart: z.number().int().min(1), chapterEnd: z.number().int().min(1),
    externalConflict: nonEmptyText,
    zhangYuShift: nonEmptyText,
    shenSuyueShift: nonEmptyText,
    evidenceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  })).length(10),
  pacingDiagnosis: nonEmptyText,
});

const macroEventScoresSchema = z.object({
  protagonistRelevance: z.number().int().min(0).max(5),
  causalReach: z.number().int().min(0).max(5),
  plotAdvance: z.number().int().min(0).max(5),
  conflictStrength: z.number().int().min(0).max(5),
  choiceAndCost: z.number().int().min(0).max(5),
  emotionalImpact: z.number().int().min(0).max(5),
  gratification: z.number().int().min(0).max(5),
  hookPotential: z.number().int().min(0).max(5),
  visualPotential: z.number().int().min(0).max(5),
  adaptationYield: z.number().int().min(0).max(5),
  productionFeasibility: z.number().int().min(0).max(5),
  total: z.number().int().min(0).max(55),
});

const mainlineCharacterFunctionSchema = z.enum([
  "opposes_goal",
  "forces_choice",
  "costly_help",
  "information_leverage",
  "resource_leverage",
  "relationship_pressure",
  "payoff_witness",
  "seed_payoff_carrier",
  "legacy_closure",
  "comedy_collision",
]);

const macroConflictSystemSchema = z.object({
  protagonistWant: nonEmptyText,
  opposingForceType: z.enum(["character", "nature", "resource", "time", "relationship", "institution", "mixed"]),
  pressureCarriers: z.array(nonEmptyText).min(1),
  counterWant: nonEmptyText,
  contestedStake: nonEmptyText,
  whyBothCannotWin: nonEmptyText,
  pressureActions: z.array(nonEmptyText).min(1),
  protagonistChoice: nonEmptyText,
  reversalOpportunity: nonEmptyText,
  visibleReactionTarget: nonEmptyText,
  residualConsequence: nonEmptyText,
});

const macroSupportingCharacterSchema = z.object({
  characterName: nonEmptyText,
  relationToProtagonists: nonEmptyText,
  functions: z.array(mainlineCharacterFunctionSchema).min(1),
  externalWant: nonEmptyText,
  concreteInteraction: nonEmptyText,
  mainlineChange: nonEmptyText,
  removalCounterfactual: nonEmptyText,
});

const macroGratificationEngineSchema = z.object({
  oppression: nonEmptyText,
  audienceMisread: nonEmptyText,
  protagonistLeverage: nonEmptyText,
  reversal: nonEmptyText,
  visibleReaction: nonEmptyText,
  pricePaid: nonEmptyText,
});

const macroComedyEngineSchema = z.object({
  setup: nonEmptyText,
  characterCollision: nonEmptyText,
  visiblePunchline: nonEmptyText,
  storyFunction: nonEmptyText,
}).nullable();

const macroEventSchema = z.object({
  id: z.string().regex(/^ME-C\d{4}-C\d{4}-\d{2}$/),
  projectId: z.string().uuid(), graphVersion: z.literal(2),
  title: nonEmptyText,
  chapterStart: z.number().int().min(1), chapterEnd: z.number().int().min(1),
  sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  sourceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1),
  participants: z.array(nonEmptyText),
  protagonistRelevance: z.enum(["direct", "causal", "unrelated"]),
  protagonistReason: nonEmptyText,
  boundaryReason: nonEmptyText,
  completeEvent: z.object({
    setup: nonEmptyText,
    trigger: nonEmptyText,
    protagonistGoal: nonEmptyText,
    opposition: nonEmptyText,
    escalation: z.array(nonEmptyText).min(1),
    choice: nonEmptyText,
    climax: nonEmptyText,
    outcome: nonEmptyText,
    aftermath: nonEmptyText,
  }),
  stateChanges: z.object({
    character: z.array(nonEmptyText), relationship: z.array(nonEmptyText),
    resource: z.array(nonEmptyText), ability: z.array(nonEmptyText), information: z.array(nonEmptyText),
  }),
  plotAdvance: nonEmptyText,
  conflictSystem: macroConflictSystemSchema,
  supportingCharacterFunctions: z.array(macroSupportingCharacterSchema),
  gratificationEngine: macroGratificationEngineSchema,
  comedyEngine: macroComedyEngineSchema,
  audienceValue: z.object({
    gratification: z.array(nonEmptyText),
    emotionalPayoff: z.array(nonEmptyText),
    hook: nonEmptyText,
    weaknessRisks: z.array(nonEmptyText),
  }),
  scores: macroEventScoresSchema,
  adaptationRecommendation: z.enum(["keep", "compress", "merge", "rewrite", "delete"]),
});

const macroEventSelectionSchema = z.object({
  macroEventId: z.string().regex(/^ME-C\d{4}-C\d{4}-\d{2}$/),
  rank: z.number().int().min(1).max(100),
  coverageRole: z.enum(["opening", "escalation", "midpoint", "crisis", "climax", "ending", "support"]),
  seasonFunction: nonEmptyText,
  selectionReason: nonEmptyText,
  proposedEpisodeCount: z.number().int().min(1).max(10),
});

const macroEventOmissionSchema = z.object({
  sourceEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
  reason: z.enum(["unrelated_to_protagonists", "repetitive", "expository", "duplicate_function", "non_visual", "production_cost", "continuity_conflict"]),
  explanation: nonEmptyText,
  functionTransferredToMacroEventId: z.string().regex(/^ME-C\d{4}-C\d{4}-\d{2}$/).nullable(),
});

const sourceIndexData = z.object({
  graphVersion: z.literal(2), parsedChapterCount: z.number().int().min(1),
  semanticRevision: z.enum(["2.1", "2.2"]),
  verification: z.object({
    sourceSpansVerified: z.literal(true), referenceIntegrityVerified: z.literal(true),
    graphSemanticsVerified: z.literal(true), animalTransferVerified: z.literal(true),
    macroEventsVerified: z.literal(true).optional(),
    causalityVerified: z.literal(true).optional(),
    seedPayoffVerified: z.literal(true).optional(),
    tempoVerified: z.literal(true).optional(),
  }),
  seasonScope: z.object({ start: z.number().int().min(1), end: z.number().int().min(1) }),
  sourceDocumentId: z.string().uuid(), sourceDocumentSha256: z.string().regex(/^[a-f\d]{64}$/),
  sourceSpans: z.array(sourceSpanSchema).min(1),
  events: z.array(storyEventSchema).min(1), edges: z.array(storyEdgeSchema).min(1),
  threads: z.array(storyThreadSchema).min(4),
  keyEventSelection: z.array(z.object({
    id: z.string().regex(/^KEY-SE-C\d{4}-\d{3}$/), projectId: z.string().uuid(), graphVersion: z.literal(2),
    eventId: z.string().regex(/^SE-C\d{4}-\d{3}$/), priority: z.number().int().min(1).max(100),
    seasonFunction: nonEmptyText, selectionReason: nonEmptyText,
    targetEpisodeRange: z.tuple([z.number().int().min(1).max(1000), z.number().int().min(1).max(1000)]),
  })).min(1),
  macroEventSelectionCount: z.number().int().min(1).max(100).optional(),
  macroEventCatalog: z.array(macroEventSchema).optional(),
  macroEventSelection: z.array(macroEventSelectionSchema).optional(),
  macroEventOmissions: z.array(macroEventOmissionSchema).optional(),
  causalLinks: z.array(causalLinkSchema).optional(),
  seedInventory: z.array(seedInventorySchema).optional(),
  tempoModel: tempoModelSchema.optional(),
  animalFunctionTransfers: z.array(z.object({
    id: z.string().regex(/^AFT-[A-Z0-9-]+$/), projectId: z.string().uuid(), graphVersion: z.literal(2),
    sourceAnimal: nonEmptyText, disposition: z.enum(["preserve_permanent", "wild_only", "delete_identity"]),
    functions: z.array(nonEmptyText).min(1), transferTo: z.array(nonEmptyText).min(1),
    sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1), approvalRequired: z.boolean(),
    approvalStatus: z.enum(["not_required", "pending", "approved", "rejected"]),
    approvalArtifactId: z.string().uuid().nullable(),
  })).min(3),
}).superRefine((value, context) => {
  const spanIds = new Set(value.sourceSpans.map((item) => item.id));
  const eventIds = new Set(value.events.map((item) => item.id));
  const threadIds = new Set(value.threads.map((item) => item.id));
  const scopeLength = value.seasonScope.end - value.seasonScope.start + 1;
  if (scopeLength < 1 || value.parsedChapterCount < value.seasonScope.end) {
    context.addIssue({ code: "custom", message: "取材范围必须有效，且不能超过原著实际解析章数" });
  }
  if (spanIds.size !== value.sourceSpans.length || eventIds.size !== value.events.length || threadIds.size !== value.threads.length) {
    context.addIssue({ code: "custom", message: "事件图的跨度、事件和线程 ID 必须唯一" });
  }
  const coveredChapters = new Set(value.events.flatMap((item) => {
    const result: number[] = [];
    for (let chapter = item.chapterStart; chapter <= item.chapterEnd; chapter += 1) result.push(chapter);
    return result;
  }));
  const expectedChapters = new Set<number>();
  for (let chapter = value.seasonScope.start; chapter <= value.seasonScope.end; chapter += 1) expectedChapters.add(chapter);
  if (coveredChapters.size !== expectedChapters.size || [...coveredChapters].some((chapter) => !expectedChapters.has(chapter))) {
    context.addIssue({ code: "custom", message: `事件图必须完整且只能覆盖当前取材范围第${value.seasonScope.start}–${value.seasonScope.end}章` });
  }
  if (value.events.length < scopeLength + Math.ceil(scopeLength * 0.1)) {
    context.addIssue({ code: "custom", message: "原子事件数量过少，疑似仍按一章一摘要处理" });
  }
  if (value.edges.length < Math.min(100, Math.ceil(scopeLength * 0.45))) {
    context.addIssue({ code: "custom", message: "事件关系数量不足，无法支持完整范围的逻辑审计" });
  }
  const eventCountByChapter = new Map<number, number>();
  for (const event of value.events) eventCountByChapter.set(event.chapterStart, (eventCountByChapter.get(event.chapterStart) ?? 0) + 1);
  if ([...eventCountByChapter.values()].filter((count) => count > 1).length < Math.ceil(scopeLength * 0.2)) {
    context.addIssue({ code: "custom", message: "事件图仍疑似一章一摘要：至少20%的章节必须拆出多个原子事件" });
  }
  for (const span of value.sourceSpans) {
    if (span.paragraphEnd < span.paragraphStart || span.sourceDocumentId !== value.sourceDocumentId || span.projectId !== value.sourceSpans[0]?.projectId || span.graphVersion !== value.graphVersion) {
      context.addIssue({ code: "custom", message: `原文跨度无效：${span.id}` });
    }
  }
  for (const event of value.events) {
    if (event.chapterEnd < event.chapterStart || event.sourceSpanIds.some((id) => !spanIds.has(id)) || event.threadIds.some((id) => !threadIds.has(id))) {
      context.addIssue({ code: "custom", message: `事件引用无效：${event.id}` });
    }
    if ((event.protagonistRelevance === "direct") !== (event.protagonistCausalDistance === 0)) {
      context.addIssue({ code: "custom", message: `事件主角相关性与因果距离矛盾：${event.id}` });
    }
    const spans = event.sourceSpanIds.map((id) => value.sourceSpans.find((span) => span.id === id)!);
    if (spans.some((span) => span.chapterNumber !== event.chapterStart) || event.chapterStart !== event.chapterEnd) {
      context.addIssue({ code: "custom", message: `原子事件只能引用同章单一连续跨度：${event.id}` });
    }
    if (spans.some((span) => span.paragraphEnd - span.paragraphStart + 1 > 20 || span.sourceText.split("\n").some((line) => line.trim() === "……"))) {
      context.addIssue({ code: "custom", message: `事件仍可能跨场景，拒绝原子性声明：${event.id}` });
    }
    if (event.protagonistRelevance === "direct" && !event.participants.some((name) => ["张煜", "沈酥月"].includes(name))) {
      context.addIssue({ code: "custom", message: `直接主角事件没有主角参与者：${event.id}` });
    }
    const semanticFields = [event.trigger, event.actorGoal, event.action, event.obstacle, event.result]
      .map((text) => text.replace(/[\s，。！？；：“”‘’]/g, ""));
    if (new Set(semanticFields).size < 3) {
      context.addIssue({ code: "custom", message: `事件语义字段疑似机械复制，没有形成触发—行动—结果：${event.id}` });
    }
    if (event.projectId !== value.sourceSpans[0]?.projectId || event.graphVersion !== value.graphVersion) {
      context.addIssue({ code: "custom", message: `事件项目或图版本与封套不一致：${event.id}` });
    }
  }
  const directedPairs = new Set<string>();
  const causalAdjacency = new Map<string, string[]>();
  for (const edge of value.edges) {
    if (!eventIds.has(edge.fromEventId) || !eventIds.has(edge.toEventId) || edge.fromEventId === edge.toEventId) {
      context.addIssue({ code: "custom", message: `事件边引用无效：${edge.id}` });
    }
    const pair = `${edge.fromEventId}->${edge.toEventId}`;
    if (directedPairs.has(pair)) context.addIssue({ code: "custom", message: `同一事件端点存在重复/冲突边：${pair}` });
    directedPairs.add(pair);
    if (edge.projectId !== value.sourceSpans[0]?.projectId || edge.graphVersion !== value.graphVersion) {
      context.addIssue({ code: "custom", message: `事件边项目或图版本与封套不一致：${edge.id}` });
    }
    if (edge.evidenceSpanIds.some((id) => !spanIds.has(id))) {
      context.addIssue({ code: "custom", message: `事件边引用了不存在的证据跨度：${edge.id}` });
    }
    const edgeText = edge.evidenceSpanIds.map((id) => value.sourceSpans.find((span) => span.id === id)?.sourceText ?? "").join("\n");
    if (!edgeText.includes(edge.evidenceQuote)) {
      context.addIssue({ code: "custom", message: `事件边逐字证据不在原文跨度内：${edge.id}` });
    }
    const from = value.events.find((item) => item.id === edge.fromEventId)!;
    const to = value.events.find((item) => item.id === edge.toEventId)!;
    if (["causes", "enables", "foreshadows", "requires_state"].includes(edge.type) && from.chapterStart > to.chapterStart) {
      context.addIssue({ code: "custom", message: `正向因果/铺垫边发生时间倒置：${edge.id}` });
    }
    if (["causes", "enables", "requires_state"].includes(edge.type)) {
      causalAdjacency.set(edge.fromEventId, [...(causalAdjacency.get(edge.fromEventId) ?? []), edge.toEventId]);
    }
  }
  const visitState = new Map<string, number>();
  const visit = (id: string): boolean => {
    if (visitState.get(id) === 1) return true;
    if (visitState.get(id) === 2) return false;
    visitState.set(id, 1);
    for (const next of causalAdjacency.get(id) ?? []) if (visit(next)) return true;
    visitState.set(id, 2);
    return false;
  };
  if (value.events.some((event) => visit(event.id))) {
    context.addIssue({ code: "custom", message: "causes/enables/requires_state 因果子图不得成环" });
  }
  for (const thread of value.threads) {
    if (thread.eventIds.some((id) => !eventIds.has(id)) || thread.projectId !== value.sourceSpans[0]?.projectId || thread.graphVersion !== value.graphVersion) context.addIssue({ code: "custom", message: `故事线程引用或归属无效：${thread.id}` });
  }
  const selected = new Set(value.keyEventSelection.map((item) => item.eventId));
  if (selected.size !== value.keyEventSelection.length || value.keyEventSelection.some((item) => !eventIds.has(item.eventId))) {
    context.addIssue({ code: "custom", message: "关键事件分级必须唯一且引用现有事件" });
  }
  if (new Set(value.keyEventSelection.map((item) => item.priority)).size !== value.keyEventSelection.length) {
    context.addIssue({ code: "custom", message: "关键事件 priority 必须唯一，才能形成稳定排序" });
  }
  if (value.semanticRevision === "2.1" && value.keyEventSelection.filter((item) => Number(item.eventId.slice(4, 8)) >= 122).length < 20) {
    context.addIssue({ code: "custom", message: "C122–220 至少需要20个显式关键事件" });
  }
  if (value.semanticRevision === "2.2") {
    for (const key of ["macroEventsVerified", "causalityVerified", "seedPayoffVerified", "tempoVerified"] as const) {
      if (value.verification[key] !== true) context.addIssue({ code: "custom", message: `Graph V2.2 监督门未通过：${key}` });
    }
    const macroCatalog = value.macroEventCatalog ?? [];
    const macroSelection = value.macroEventSelection ?? [];
    const omissions = value.macroEventOmissions ?? [];
    const causalLinks = value.causalLinks ?? [];
    const seeds = value.seedInventory ?? [];
    const selectionCount = value.macroEventSelectionCount ?? 0;
    if (!selectionCount || macroCatalog.length < selectionCount || macroSelection.length !== selectionCount) {
      context.addIssue({ code: "custom", message: "Graph V2.2 必须先扫描完整范围建立宏观事件目录，再精确选出配置数量的完整事件" });
    }
    if (omissions.length > 0) {
      context.addIssue({ code: "custom", message: "Graph V2.2 是完整事实层，macroEventOmissions必须为空；选优只能决定篇幅，不能删除剧情事件" });
    }
    if (value.events.some((event) => ["delete", "transfer_function"].includes(event.adaptationRecommendation))) {
      context.addIssue({ code: "custom", message: "原著事件图不得建议删除剧情事件或迁移人物功能；改写/删除只能在下游绑定用户批准" });
    }
    if (!value.tempoModel) context.addIssue({ code: "custom", message: "Graph V2.2 缺少外部动作/内部转变双轨节奏模型" });
    if (!causalLinks.length) context.addIssue({ code: "custom", message: "Graph V2.2 缺少通过反事实检查的真实因果链" });
    if (!seeds.length) context.addIssue({ code: "custom", message: "Graph V2.2 缺少物理化伏笔种子与回扣清单" });

    const macroIds = new Set(macroCatalog.map((item) => item.id));
    const selectedMacroIds = new Set(macroSelection.map((item) => item.macroEventId));
    if (macroIds.size !== macroCatalog.length || selectedMacroIds.size !== macroSelection.length || macroSelection.some((item) => !macroIds.has(item.macroEventId))) {
      context.addIssue({ code: "custom", message: "宏观事件或入选事件 ID 必须唯一且引用有效" });
    }
    if (new Set(macroSelection.map((item) => item.rank)).size !== macroSelection.length) {
      context.addIssue({ code: "custom", message: "宏观事件入选排名必须唯一" });
    }
    const requiredRoles = new Set(["opening", "escalation", "midpoint", "crisis", "climax", "ending"]);
    if (selectionCount >= 6) {
      for (const item of macroSelection) requiredRoles.delete(item.coverageRole);
      if (requiredRoles.size) context.addIssue({ code: "custom", message: `入选完整事件缺少整季结构角色：${[...requiredRoles].join("、")}` });
    }
    const assignedEventIds = new Set<string>();
    for (const macro of macroCatalog) {
      if (macro.chapterEnd < macro.chapterStart || macro.chapterStart < value.seasonScope.start || macro.chapterEnd > value.seasonScope.end) {
        context.addIssue({ code: "custom", message: `宏观事件越出取材范围或章节倒置：${macro.id}` });
      }
      if (macro.sourceEventIds.some((id) => !eventIds.has(id)) || macro.sourceSpanIds.some((id) => !spanIds.has(id))) {
        context.addIssue({ code: "custom", message: `宏观事件引用了不存在的原子事件或原文证据：${macro.id}` });
      }
      for (const id of macro.sourceEventIds) {
        if (assignedEventIds.has(id)) context.addIssue({ code: "custom", message: `原子事件被重复划入多个完整事件：${id}` });
        assignedEventIds.add(id);
      }
      const scoreValues = Object.entries(macro.scores).filter(([key]) => key !== "total").map(([, score]) => score);
      if (scoreValues.reduce((sum, score) => sum + score, 0) !== macro.scores.total) {
        context.addIssue({ code: "custom", message: `宏观事件总分不是各维度之和：${macro.id}` });
      }
      if (selectedMacroIds.has(macro.id) && (macro.protagonistRelevance === "unrelated" || macro.adaptationRecommendation === "delete")) {
        context.addIssue({ code: "custom", message: `与主角无关或建议删除的事件不能入选：${macro.id}` });
      }
      if (selectedMacroIds.has(macro.id) && !macro.conflictSystem.pressureCarriers.length) {
        context.addIssue({ code: "custom", message: `入选完整事件缺少具体冲突承载者：${macro.id}` });
      }
    }
    const selectedMacros = macroCatalog.filter((item) => selectedMacroIds.has(item.id));
    const characterConflictCount = selectedMacros.filter((item) => ["character", "mixed"].includes(item.conflictSystem.opposingForceType)).length;
    if (characterConflictCount < Math.ceil(selectionCount * 0.6)) {
      context.addIssue({ code: "custom", message: "入选事件中由人物反向欲望驱动的冲突不足60%，不能只靠天气、动物或物料故障推进" });
    }
    const supportingCastCount = selectedMacros.filter((item) => item.supportingCharacterFunctions.length > 0).length;
    if (supportingCastCount < Math.ceil(selectionCount * 0.5)) {
      context.addIssue({ code: "custom", message: "至少一半入选事件必须有与双主角发生具体因果互动的配角，不能只剩主角二人" });
    }
    const comedyCount = selectedMacros.filter((item) => item.comedyEngine != null).length;
    if (comedyCount < Math.ceil(selectionCount * 0.2)) {
      context.addIssue({ code: "custom", message: "入选事件缺少足够的动作型喜剧潜力，至少20%应有不破坏主线的角色碰撞笑点" });
    }
    const omittedIds = new Set<string>();
    for (const omission of omissions) {
      if (!eventIds.has(omission.sourceEventId) || assignedEventIds.has(omission.sourceEventId) || omittedIds.has(omission.sourceEventId)) {
        context.addIssue({ code: "custom", message: `删除台账存在无效、重复或已被采用的原子事件：${omission.sourceEventId}` });
      }
      if (omission.functionTransferredToMacroEventId && !macroIds.has(omission.functionTransferredToMacroEventId)) {
        context.addIssue({ code: "custom", message: `删除事件的功能迁移目标不存在：${omission.sourceEventId}` });
      }
      omittedIds.add(omission.sourceEventId);
    }
    for (const eventId of eventIds) {
      if (!assignedEventIds.has(eventId) && !omittedIds.has(eventId)) {
        context.addIssue({ code: "custom", message: `原子事件既未归入完整事件，也未写入删除台账：${eventId}` });
      }
    }

    const auditedPairs = new Set(causalLinks.map((link) => `${link.fromEventId}->${link.toEventId}:${link.relation}`));
    for (const edge of value.edges.filter((item) => ["causes", "enables", "blocks", "requires_state"].includes(item.type))) {
      if (!auditedPairs.has(`${edge.fromEventId}->${edge.toEventId}:${edge.type}`)) {
        context.addIssue({ code: "custom", message: `旧关系边没有驱动机制与反事实证据，不能宣称为因果：${edge.id}` });
      }
    }
    const causalAdjacencyV22 = new Map<string, string[]>();
    for (const link of causalLinks) {
      if (!eventIds.has(link.fromEventId) || !eventIds.has(link.toEventId) || link.fromEventId === link.toEventId) {
        context.addIssue({ code: "custom", message: `因果链引用无效：${link.id}` });
      }
      const evidenceText = link.evidenceSpanIds.map((id) => value.sourceSpans.find((span) => span.id === id)?.sourceText ?? "").join("\n");
      if (link.evidenceSpanIds.some((id) => !spanIds.has(id)) || !evidenceText.includes(link.evidenceQuote)) {
        context.addIssue({ code: "custom", message: `因果链缺少可回到原文的逐字证据：${link.id}` });
      }
      causalAdjacencyV22.set(link.fromEventId, [...(causalAdjacencyV22.get(link.fromEventId) ?? []), link.toEventId]);
    }
    const causalVisit = new Map<string, number>();
    const hasCausalCycle = (id: string): boolean => {
      if (causalVisit.get(id) === 1) return true;
      if (causalVisit.get(id) === 2) return false;
      causalVisit.set(id, 1);
      for (const next of causalAdjacencyV22.get(id) ?? []) if (hasCausalCycle(next)) return true;
      causalVisit.set(id, 2);
      return false;
    };
    if (value.events.some((event) => hasCausalCycle(event.id))) context.addIssue({ code: "custom", message: "经审计的因果子图不得成环" });

    const seedIds = new Set<string>();
    for (const seed of seeds) {
      if (seedIds.has(seed.id) || !eventIds.has(seed.introductionEventId) || seed.introductionSpanIds.some((id) => !spanIds.has(id))) {
        context.addIssue({ code: "custom", message: `伏笔种子 ID、引入事件或证据无效：${seed.id}` });
      }
      seedIds.add(seed.id);
      const introductionEvidence = seed.introductionSpanIds.map((id) => value.sourceSpans.find((span) => span.id === id)?.sourceText ?? "").join("\n");
      if (!introductionEvidence.includes(seed.introductionQuote)) {
        context.addIssue({ code: "custom", message: `伏笔引入逐字证据不在原文跨度内：${seed.id}` });
      }
      if (seed.status === "Linked" && (!seed.payoffEventId || !seed.payoffBeat || !seed.payoffSpanIds.length || seed.gapChapters === null || !seed.payoffQuote)) {
        context.addIssue({ code: "custom", message: `已闭环伏笔缺少回扣事件、证据或跨度：${seed.id}` });
      }
      if (seed.status === "Unlinked" && !seed.redWarning) {
        context.addIssue({ code: "custom", message: `未回扣伏笔必须发出红色警告：${seed.id}` });
      }
      if (seed.payoffEventId && (!eventIds.has(seed.payoffEventId) || seed.payoffSpanIds.some((id) => !spanIds.has(id)))) {
        context.addIssue({ code: "custom", message: `伏笔回扣引用无效：${seed.id}` });
      }
      if (seed.payoffQuote) {
        const payoffEvidence = seed.payoffSpanIds.map((id) => value.sourceSpans.find((span) => span.id === id)?.sourceText ?? "").join("\n");
        if (!payoffEvidence.includes(seed.payoffQuote)) context.addIssue({ code: "custom", message: `伏笔回扣逐字证据不在原文跨度内：${seed.id}` });
      }
    }
  }
  const permanent = new Set(["小肥", "阿花", "阿珍"]);
  const transferByAnimal = new Map(value.animalFunctionTransfers.map((item) => [item.sourceAnimal.trim(), item]));
  for (const animal of permanent) {
    const transfer = transferByAnimal.get(animal);
    if (!transfer || transfer.disposition !== "preserve_permanent" || transfer.transferTo.length !== 1 || transfer.transferTo[0] !== animal) {
      context.addIssue({ code: "custom", message: `永久三宠必须完整锁定且只能保留自身：${animal}` });
    }
  }
  for (const transfer of value.animalFunctionTransfers) {
    if (transfer.sourceEventIds.some((id) => !eventIds.has(id))) context.addIssue({ code: "custom", message: `动物迁移引用无效：${transfer.id}` });
    if (permanent.has(transfer.sourceAnimal) && transfer.disposition !== "preserve_permanent") {
      context.addIssue({ code: "custom", message: `永久宠物不得删除或迁移身份：${transfer.sourceAnimal}` });
    }
    if (["隼妈", "豹妈"].includes(transfer.sourceAnimal) && transfer.disposition === "preserve_permanent") {
      context.addIssue({ code: "custom", message: `禁用动物不得转为永久宠物：${transfer.sourceAnimal}` });
    }
    if (transfer.approvalRequired !== (transfer.approvalStatus !== "not_required")) {
      context.addIssue({ code: "custom", message: `动物迁移审批标志与状态矛盾：${transfer.sourceAnimal}` });
    }
    if (transfer.approvalStatus === "approved" && !transfer.approvalArtifactId) {
      context.addIssue({ code: "custom", message: `动物迁移声明已批准但缺少批准产物：${transfer.sourceAnimal}` });
    }
    if (["pending", "rejected"].includes(transfer.approvalStatus)) {
      context.addIssue({ code: "custom", message: `未获批准的动物功能迁移不能驱动下游：${transfer.sourceAnimal}` });
    }
  }
  for (const event of value.events) {
    if (event.participants.some((name) => permanent.has(name)) && ["delete", "transfer_function"].includes(event.adaptationRecommendation)) {
      context.addIssue({ code: "custom", message: `涉及永久三宠的事件不得删除或迁移身份：${event.id}` });
    }
  }
  for (const key of value.keyEventSelection) {
    if (key.targetEpisodeRange[0] > key.targetEpisodeRange[1]) {
      context.addIssue({ code: "custom", message: `关键事件目标集范围倒置：${key.id}` });
    }
  }
});

const episodeCalibrationSchema = z.object({
  episode: z.number().int().min(1).max(35), scriptDocumentId: z.string().uuid(),
  formalSceneBodySha256: z.string().regex(/^[a-f\d]{64}$/),
  sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)),
  coreEvents: z.array(nonEmptyText).min(1), endState: z.array(nonEmptyText).min(1),
  nextEpisodeHook: nonEmptyText, speakingCharacters: z.array(nonEmptyText),
  permanentAnimals: z.array(z.enum(["小肥", "阿花", "阿珍"])), temporaryAnimals: z.array(nonEmptyText),
  antagonistThreads: z.array(nonEmptyText), hiddenThreads: z.array(nonEmptyText),
  sourceDeviations: z.array(nonEmptyText), downstreamTreatment: z.array(nonEmptyText),
  formalBodyEvidence: z.array(z.object({ sceneRef: nonEmptyText, evidence: nonEmptyText.max(80) })).min(1),
});

const scriptQualityBenchmarkSchema = z.object({
  authorityPolicy: z.enum([
    "ep01_10_expression_ep01_35_continuity",
    "user_template_scripts_expression_ep01_35_continuity",
  ]),
  sourceEpisodes: z.array(z.number().int().min(1).max(10)).length(10),
  episodeProfiles: z.array(z.object({
    episode: z.number().int().min(1).max(10),
    openingWithin5Seconds: z.literal(true),
    openingEvidence: z.array(nonEmptyText.max(120)).min(1),
    problemEstablishedWithinFirstSixth: z.literal(true),
    coreConflict: nonEmptyText,
    visibleSituationChanges: z.array(nonEmptyText).min(3),
    sceneCount: z.number().int().min(1).max(8),
    dialogueLineCount: z.number().int().nonnegative(),
    gratificationLoop: z.array(nonEmptyText).min(4),
    relationshipReward: nonEmptyText,
    endHook: nonEmptyText,
    zhangYuVoiceAnchors: z.array(nonEmptyText.max(80)).min(1),
    shenSuyueVoiceAnchors: z.array(nonEmptyText.max(80)).min(1),
  })).length(10),
  hardBenchmarks: z.array(z.object({
    metric: nonEmptyText,
    threshold: nonEmptyText,
    test: nonEmptyText,
  })).min(10),
  dialogueRules: z.array(nonEmptyText).min(5),
  usageRule: z.literal("quality-comparison-not-continuity-override"),
}).superRefine((value, context) => {
  if (value.sourceEpisodes.some((episode, index) => episode !== index + 1) || value.episodeProfiles.some((item, index) => item.episode !== index + 1)) {
    context.addIssue({ code: "custom", message: "EP01–10历史观察样本必须连续完整；后续表达质量权威由 authorityPolicy 决定" });
  }
});

const calibrationData = z.object({
  graphVersion: z.literal(2),
  scriptAuthorityPolicy: z.literal("formal_scene_body_over_synopsis_title_and_supplements"),
  qualityBenchmark: scriptQualityBenchmarkSchema,
  frozenEpisodes: z.array(z.number().int()).length(35),
  episodeLedger: z.array(episodeCalibrationSchema).length(35),
  styleDna: z.object({
    storyCore: nonEmptyText, conflictPattern: z.array(nonEmptyText).min(3),
    gratificationPattern: z.array(nonEmptyText).min(3), relationshipPattern: z.array(nonEmptyText).min(2),
    visualHookPattern: z.array(nonEmptyText).min(3), dialogueRules: z.array(nonEmptyText).min(3),
  }),
  ep35TransitionSnapshot: z.object({
    id: nonEmptyText, projectId: z.string().uuid(), graphVersion: z.literal(2), afterEpisode: z.literal(35),
    sourceArtifactId: z.string().nullable(),
    characters: z.array(z.object({ name: nonEmptyText, state: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) })).min(2),
    relationships: z.array(z.object({ from: nonEmptyText, to: nonEmptyText, state: nonEmptyText, evidence: nonEmptyText })),
    resources: z.array(z.object({ name: nonEmptyText, amount: nonEmptyText, condition: nonEmptyText, evidence: nonEmptyText })),
    locations: z.array(z.object({ name: nonEmptyText, state: nonEmptyText, evidence: nonEmptyText })),
    activeThreads: z.array(z.object({ threadId: nonEmptyText, state: nonEmptyText, deadlineEpisode: z.number().int().nullable() })).min(4),
    openHooks: z.array(z.object({ hookId: nonEmptyText, setup: nonEmptyText, deadlineEpisode: z.number().int().nullable() })),
    canonConflicts: z.array(z.object({ id: nonEmptyText, evidence: nonEmptyText, resolution: nonEmptyText })),
  }),
  legacyThreadLedger: z.array(z.object({
    threadId: nonEmptyText, characters: z.array(nonEmptyText), lastEpisode: z.number().int().min(1).max(35),
    lastEvidence: nonEmptyText, disposition: z.enum(["continue", "merge", "payoff", "close_and_fade"]),
    deadlineEpisode: z.number().int().min(36).max(40), finalAction: nonEmptyText,
    emotionalResult: nonEmptyText, causalAftermath: nonEmptyText, exitDestination: nonEmptyText,
  })).min(4),
  repairObligations: z.array(z.object({ id: nonEmptyText, evidence: nonEmptyText, requiredAction: nonEmptyText, deadlineEpisode: z.number().int().min(36).max(40) })).min(1),
  conflicts: z.array(z.object({ id: nonEmptyText, evidence: nonEmptyText, authority: nonEmptyText, resolution: nonEmptyText })),
  durationEvidence: z.array(z.object({ episode: z.number().int().min(1).max(35), seconds: z.number().nonnegative(), source: nonEmptyText })).length(35),
}).superRefine((value, context) => {
  if (value.frozenEpisodes.some((episode, index) => episode !== index + 1) || value.episodeLedger.some((item, index) => item.episode !== index + 1)) {
    context.addIssue({ code: "custom", message: "冻结剧本与校准账本必须连续覆盖 EP01–35" });
  }
  const bannedAnimals = ["隼妈", "豹妈"];
  for (const episode of value.episodeLedger) {
    if ([...episode.permanentAnimals, ...episode.temporaryAnimals].some((name) => bannedAnimals.includes(name))) {
      context.addIssue({ code: "custom", message: `EP${episode.episode} 出现被禁止的宠物身份` });
    }
  }
  const pets = value.ep35TransitionSnapshot.resources.filter((item) => item.name.startsWith("宠物:")).map((item) => item.name.slice(3));
  if (pets.some((name) => !["小肥", "阿花", "阿珍"].includes(name)) || !["小肥", "阿花", "阿珍"].every((name) => pets.includes(name))) {
    context.addIssue({ code: "custom", message: "EP35长期宠物状态必须且只能是小肥、阿花、阿珍" });
  }
});

const adaptationDecisionSchema = z.object({
  id: z.string().regex(/^AD-SE-C\d{4}-\d{3}$/), projectId: z.string().uuid(), graphVersion: z.literal(2),
  eventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
  treatment: z.enum(["keep", "merge", "advance", "rewrite", "original", "delete", "compress", "reorder", "transfer_function"]),
  protagonistImpact: nonEmptyText, deletionCounterfactual: nonEmptyText,
  lostInformation: z.array(nonEmptyText), migratedToEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)),
  targetEpisodes: z.array(z.number().int().min(36).max(100)), reason: nonEmptyText,
  approvalRequired: z.boolean(),
  approvalArtifactId: z.string().uuid().nullable(),
});

const characterAdaptationRoleSchema = z.object({
  tier: z.enum([
    "protagonist",
    "core_opponent",
    "arc_opponent",
    "supporting_ally",
    "supporting_rival",
    "witness_reaction",
    "information_resource",
    "legacy_exit",
    "pet_companion",
    "source_only_deleted",
  ]),
  persistence: z.enum(["season_long", "multi_unit", "single_unit", "one_scene", "close_and_fade", "deleted"]),
  externalWant: nonEmptyText,
  relationToProtagonists: z.array(z.object({
    protagonist: z.enum(["张煜", "沈酥月"]),
    wantsFromProtagonist: nonEmptyText,
    protagonistWantsFromCharacter: nonEmptyText,
    pressureOrLeverage: nonEmptyText,
  })),
  mainlineFunctions: z.array(mainlineCharacterFunctionSchema),
  concreteInteractions: z.array(nonEmptyText),
  mainlineChange: nonEmptyText,
  removalCounterfactual: nonEmptyText,
  independentSubplotPolicy: z.enum(["forbidden", "allowed_only_when_colliding_with_mainline", "source_only_deleted"]),
  contrastDetail: nonEmptyText,
  agencyPattern: nonEmptyText,
  memoryPoint: nonEmptyText,
  conflictDelivery: nonEmptyText,
  payoffDelivery: nonEmptyText,
  comedyMechanism: nonEmptyText,
  seasonEntry: nonEmptyText,
  seasonExitOrDestiny: nonEmptyText,
});

const canonData = z.object({
  graphVersion: z.literal(2),
  permissionMatrix: z.object({
    decision: z.object({ canWriteScript: z.literal(false), canApprove: z.literal(false), outputs: z.array(nonEmptyText).min(3) }),
    execution: z.object({ canChangeMainline: z.literal(false), canApprove: z.literal(false), outputs: z.array(nonEmptyText).min(2) }),
    supervision: z.object({ canEditAuthorDraft: z.literal(false), canApprove: z.literal(false), outputs: z.array(nonEmptyText).min(2) }),
    human: z.object({ canApprove: z.literal(true), canOverrideCanon: z.literal(true) }),
  }),
  protagonistGate: z.object({
    protagonists: z.tuple([z.literal("张煜"), z.literal("沈酥月")]),
    test: nonEmptyText, defaultForUnrelated: z.literal("retain_actor_ownership_or_approved_omit"),
  }),
  petCanon: z.object({ permanent: z.tuple([z.literal("小肥"), z.literal("阿花"), z.literal("阿珍")]), forbidden: z.array(z.enum(["隼妈", "豹妈"])).length(2), allowNewPermanentPets: z.literal(false) }),
  mainlineDecisions: z.array(adaptationDecisionSchema).min(240),
  fullNovelScan: z.object({ chapterStart: z.literal(1), chapterEnd: z.literal(959), complete: z.literal(true) }),
  fullNovelCharacterCanon: z.array(z.object({
    characterId: nonEmptyText, name: nonEmptyText, desire: z.unknown(), fear: z.unknown(), values: z.unknown(),
    normalBehavior: z.unknown(), pressureBehavior: z.unknown(), abilityBoundary: z.unknown(), informationBoundary: z.unknown(),
    relationships: z.array(z.unknown()), speechFingerprint: z.unknown(), sourceDestiny: z.unknown(),
    sourceCoreTraits: z.array(z.unknown()), adaptableElements: z.array(z.unknown()),
    highRiskChanges: z.array(z.unknown()), sourceEvidence: z.array(z.unknown()).min(1),
    adaptationRole: characterAdaptationRoleSchema,
  }).passthrough()).min(2),
  characters: z.array(z.unknown()), relationships: z.array(z.unknown()),
  factions: z.array(z.unknown()), resources: z.array(z.unknown()),
  abilities: z.array(z.unknown()), injuries: z.array(z.unknown()),
  locations: z.array(z.unknown()), showRules: z.array(z.unknown()),
  foreshadowing: z.array(z.unknown()), futureCausalityProtections: z.array(z.unknown()),
  repairObligations: z.array(z.unknown()), conflicts: z.array(z.unknown()),
  canonOverrides: z.array(z.object({ userConfirmed: z.literal(true) }).passthrough()),
}).superRefine((value, context) => {
  const ids = value.mainlineDecisions.map((item) => item.eventId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", message: "每个原著事件只能有一条主线改编决策" });
  for (const item of value.mainlineDecisions) {
    if (item.treatment === "transfer_function" || item.migratedToEventIds.length > 0) {
      context.addIssue({ code: "custom", message: `${item.eventId} 不得在Canon层迁移人物功能或行动归属` });
    }
    const changesFuture = item.targetEpisodes.some((episode) => episode >= 61) && ["advance", "rewrite", "original", "delete", "reorder"].includes(item.treatment);
    if (changesFuture && (!item.approvalRequired || !item.approvalArtifactId)) {
      context.addIssue({ code: "custom", message: `${item.eventId} 对EP61+的调序、改写、原创或删除必须绑定用户批准产物` });
    }
    if (!changesFuture && item.approvalArtifactId && !item.approvalRequired) {
      context.addIssue({ code: "custom", message: `${item.eventId} 批准产物与approvalRequired标志不一致` });
    }
  }
  const characters = value.fullNovelCharacterCanon;
  for (const protagonist of ["张煜", "沈酥月"] as const) {
    if (!characters.some((item) => item.name === protagonist && item.adaptationRole.tier === "protagonist")) {
      context.addIssue({ code: "custom", message: `${protagonist} 必须以主角层进入完整人物 Canon` });
    }
  }
  const retained = characters.filter((item) => !["source_only_deleted", "pet_companion"].includes(item.adaptationRole.tier));
  for (const item of retained) {
    if (item.adaptationRole.tier !== "protagonist" && (
      item.adaptationRole.relationToProtagonists.length === 0 ||
      item.adaptationRole.mainlineFunctions.length === 0 ||
      item.adaptationRole.concreteInteractions.length === 0
    )) {
      context.addIssue({ code: "custom", message: `保留配角 ${item.name} 缺少与双主角的具体互动或主线功能` });
    }
  }
  if (!characters.some((item) => ["core_opponent", "arc_opponent"].includes(item.adaptationRole.tier))) {
    context.addIssue({ code: "custom", message: "人物 Canon 至少需要一个有反向欲望的核心/阶段对手" });
  }
  if (!characters.some((item) => ["supporting_ally", "supporting_rival", "witness_reaction", "information_resource"].includes(item.adaptationRole.tier))) {
    context.addIssue({ code: "custom", message: "人物 Canon 不能只有主角和反派，至少需要一个推动主线的有效配角" });
  }
});

const gratificationBeat = z.object({
  oppression: nonEmptyText,
  audienceMisread: nonEmptyText,
  protagonistCountermove: nonEmptyText,
  visibleReaction: nonEmptyText,
  reactionCarrier: nonEmptyText,
  payoffType: z.enum(["competence", "counterattack", "resource_reversal", "relationship_choice", "antagonist_backfire", "public_recognition", "comedy_reversal"]),
  pricePaid: nonEmptyText,
});

const unitCastMember = z.object({
  character: nonEmptyText,
  role: z.enum(["protagonist", "opponent", "ally", "rival", "witness", "information_resource", "legacy_exit", "pet_companion"]),
  unitWant: nonEmptyText,
  concreteAction: nonEmptyText,
  interactionWithProtagonists: nonEmptyText,
  mainlineFunction: z.array(mainlineCharacterFunctionSchema).min(1),
  unitEndState: nonEmptyText,
});

const seasonCastMember = z.object({
  character: nonEmptyText,
  tier: z.enum(["core_opponent", "arc_opponent", "supporting_ally", "supporting_rival", "witness_reaction", "information_resource", "legacy_exit"]),
  sourceBasis: nonEmptyText,
  relationToProtagonists: nonEmptyText,
  externalWant: nonEmptyText,
  pressureOrHelpAction: nonEmptyText,
  mainlineFunctions: z.array(mainlineCharacterFunctionSchema).min(1),
  contrastAndMemoryPoint: nonEmptyText,
  dialogueFingerprint: nonEmptyText,
  gratificationOrComedyFunction: nonEmptyText,
  activeUnits: z.array(z.string().regex(/^U\d{2}$/)).min(1),
  entryDesign: nonEmptyText,
  exitOrDestiny: nonEmptyText,
  retentionReason: nonEmptyText,
  removalCounterfactual: nonEmptyText,
});

const fiveEpisodeUnit = z.object({
  unitId: z.string().regex(/^U\d{2}$/),
  episodeStart: z.number().int(), episodeEnd: z.number().int(),
  title: substantialText(4, 40, "五集单元标题"),
  unitSynopsis: substantialText(300, 800, "五集单元故事梗概"),
  storyCore: substantialText(55, 220, "五集故事核心"),
  coreConflict: substantialText(80, 320, "五集核心冲突"),
  emotionalHook: substantialText(45, 220, "五集情感钩子"),
  flatVersionToKill: substantialText(45, 220, "平淡版诊断"),
  unitDilemma: substantialText(55, 240, "五集不可兼得选择"),
  sourceMacroEventIds: z.array(z.string().regex(/^ME-C\d{4}-C\d{4}-\d{2}$/)).min(1),
  sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(2),
  sourceChapterRange: z.object({ start: z.number().int().min(1).max(959), end: z.number().int().min(1).max(959) }),
  sourceUseReason: substantialText(80, 320, "原著素材选择理由"),
  sourceFunctions: z.array(nonEmptyText).min(2),
  candidateRemixes: z.array(remixCandidateSchema).refine((items) => items.length === 0 || items.length === 3, "只有发生结构性改编时才提交恰好三种候选方案，否则必须为空"),
  selectedRemixId: z.string().regex(/^RMX-[A-C]$/).nullable(),
  selectionProof: z.object({
    sourceBaseline: substantialText(40, 420, "原著直接顺拍基线"),
    ifKeepSourceOrder: substantialText(30, 360, "保留原顺序的具体结果"),
    whySelectedWinsHere: substantialText(50, 520, "选中方案比较结论"),
    uniqueStoryEvidence: z.array(substantialText(8, 180, "本故事独有证据")).min(2),
    rejectedOptionReasons: z.array(z.object({
      remixId: z.string().regex(/^RMX-[A-C]$/),
      reason: substantialText(15, 240, "落选方案原因"),
    })).length(2),
  }).superRefine((value, context) => {
    rejectTemplateOnlyReason(value.whySelectedWinsHere, "选中方案比较结论", context);
  }).nullable(),
  structuralAdaptations: z.array(structuralAdaptationDecisionSchema),
  entryState: nonEmptyText, antagonistMove: z.unknown(), hiddenThreadProgress: z.unknown(),
  opponentCounterWant: nonEmptyText,
  gratificationBeats: z.array(gratificationBeat).min(3), causalEscalation: z.array(z.unknown()).min(5),
  activeCast: z.array(unitCastMember).min(4),
  supportingCharacterTurn: nonEmptyText,
  comedyBeat: z.object({
    setup: nonEmptyText,
    characterCollision: nonEmptyText,
    visiblePunchline: nonEmptyText,
    storyConsequence: nonEmptyText,
  }),
  dramaticSpine: z.object({
    ignite: nonEmptyText,
    escalate: nonEmptyText,
    reverse: nonEmptyText,
    falseWinOrLoss: nonEmptyText,
    irreversibleClimax: nonEmptyText,
  }),
  falseVictory: nonEmptyText,
  lowestPoint: nonEmptyText,
  irreversibleChoice: nonEmptyText, concreteCost: nonEmptyText,
  climax: nonEmptyText, emotionalResidue: nonEmptyText,
  exitState: nonEmptyText, nextUnitHandoff: nonEmptyText,
  episodeSkeletons: z.array(z.object({
    episode: z.number().int().min(36).max(100),
    coreEvent: substantialText(45, 240, "单集核心事件"),
    emotionalExplosion: substantialText(20, 160, "单集情绪爆点"),
    endHook: substantialText(15, 130, "单集结尾钩子"),
    protagonistPresence: z.object({
      protagonists: z.array(z.enum(["张煜", "沈酥月"])).min(1).max(2),
      currentTimelineVisibleAction: substantialText(15, 180, "单集主角当前时空可见行动"),
      plotEffect: substantialText(15, 180, "单集主角行动剧情后果"),
    }),
  }).superRefine((episode, context) => {
    const combined = `${episode.coreEvent}${episode.emotionalExplosion}${episode.endHook}`;
    if (combined.length < 100) {
      context.addIssue({ code: "custom", message: `EP${episode.episode} 核心事件、情绪爆点和结尾钩子合计至少100字，必须交代完整因果而不是靠单字段灌水` });
    }
    if (/本集还必须让.+主动施压改变原方案|这一动作必须改变信任、权力、资源或危险等级|下一集首个戏剧节拍必须直接兑现/.test(combined)) {
      context.addIssue({ code: "custom", message: `EP${episode.episode} 含有写作提示或合同复述，必须改成该集专属的人物动作、结果和钩子` });
    }
  })).length(5),
}).passthrough().superRefine((value, context) => {
  const hasStructuralChange = value.structuralAdaptations.length > 0;
  if (!hasStructuralChange && (value.candidateRemixes.length > 0 || value.selectedRemixId || value.selectionProof)) {
    context.addIssue({ code: "custom", message: `${value.unitId} 没有结构性改编，不得生成三案比较或改编理由` });
  }
  if (hasStructuralChange) {
    if (value.candidateRemixes.length !== 3 || !value.selectedRemixId || !value.selectionProof) {
      context.addIssue({ code: "custom", message: `${value.unitId} 发生结构性改编时必须提交三种真实候选方案和选择证明` });
    } else {
      if (!value.candidateRemixes.some((item) => item.id === value.selectedRemixId)) {
        context.addIssue({ code: "custom", message: `${value.unitId} selectedRemixId 无对应候选方案` });
      }
      const optionOrders = value.candidateRemixes.map((item) => item.eventOrder.join("→"));
      if (new Set(optionOrders).size !== optionOrders.length) {
        context.addIssue({ code: "custom", message: `${value.unitId} 三种重组方案的事件顺序必须真正不同，不能只换说法` });
      }
      const rejectedIds = new Set(value.selectionProof.rejectedOptionReasons.map((item) => item.remixId));
      const expectedRejectedIds = new Set(value.candidateRemixes.filter((item) => item.id !== value.selectedRemixId).map((item) => item.id));
      if (rejectedIds.size !== 2 || [...expectedRejectedIds].some((id) => !rejectedIds.has(id))) {
        context.addIssue({ code: "custom", message: `${value.unitId} 必须分别解释两个未选方案为何在本单元落败` });
      }
    }
  }
  for (const decision of value.structuralAdaptations) {
    if (decision.selectedRemixId !== value.selectedRemixId) {
      context.addIssue({ code: "custom", message: `${decision.decisionId} 必须来自本单元已选重组方案` });
    }
    if (decision.targetEpisodes.some((episode) => episode < value.episodeStart || episode > value.episodeEnd)) {
      context.addIssue({ code: "custom", message: `${decision.decisionId} 的执行集数越出 ${value.unitId}` });
    }
  }
  if (!value.activeCast.some((item) => item.character === "张煜" && item.role === "protagonist") ||
      !value.activeCast.some((item) => item.character === "沈酥月" && item.role === "protagonist")) {
    context.addIssue({ code: "custom", message: `${value.unitId} 必须让双主角都参与五集核心冲突` });
  }
  if (!value.activeCast.some((item) => item.role === "opponent")) {
    context.addIssue({ code: "custom", message: `${value.unitId} 缺少有反向欲望并采取行动的对手` });
  }
  if (!value.activeCast.some((item) => ["ally", "rival", "witness", "information_resource", "legacy_exit"].includes(item.role))) {
    context.addIssue({ code: "custom", message: `${value.unitId} 缺少与主角发生因果互动的有效配角` });
  }
  if (value.sourceChapterRange.start > value.sourceChapterRange.end) {
    context.addIssue({ code: "custom", message: `${value.unitId} 原著章段起点不得晚于终点` });
  }
  if (value.episodeSkeletons.some((item, index) => item.episode !== value.episodeStart + index)) {
    context.addIssue({ code: "custom", message: `${value.unitId} 五条单集骨架必须连续对应本单元集数` });
  }
});

const relationshipNodeSchema = z.object({
  id: nonEmptyText,
  name: nonEmptyText,
  tier: z.enum(["protagonist", "core_opponent", "arc_opponent", "supporting_ally", "supporting_rival", "witness_reaction", "information_resource", "legacy_exit", "pet_companion"]),
  originalIdentity: substantialText(20, 220, "人物原著身份"),
  wantAndLogic: substantialText(30, 300, "人物欲望与行为逻辑"),
  mainlineFunction: substantialText(30, 300, "人物主线功能"),
  dialogueStyle: substantialText(20, 240, "人物台词风格"),
  seasonPath: substantialText(40, 420, "人物本季路径"),
  sourceBasis: z.array(nonEmptyText).min(1),
});

const relationshipEdgeSchema = z.object({
  from: nonEmptyText,
  to: nonEmptyText,
  relationshipType: nonEmptyText,
  startState: substantialText(20, 220, "关系起点"),
  mutualNeedAndConflict: substantialText(40, 360, "人物相互需求与冲突"),
  concreteProgression: z.array(substantialText(15, 220, "关系推进节点")).min(3),
  endState: substantialText(20, 220, "关系终点"),
});

const seasonArcSchema = z.object({
  arcId: z.string().regex(/^A\d{2}$/),
  name: substantialText(4, 40, "中程故事弧标题"),
  episodeStart: z.number().int().min(1).max(100),
  episodeEnd: z.number().int().min(1).max(100),
  targetSeconds: z.number().int().positive(),
  sourceMacroEventIds: z.array(z.string().regex(/^ME-C\d{4}-C\d{4}-\d{2}$/)).min(1),
  sourceChapterRange: z.object({ start: z.number().int().min(1).max(959), end: z.number().int().min(1).max(959) }),
  arcSynopsis: substantialText(420, 1200, "中程故事弧梗概"),
  coreConflict: substantialText(50, 360, "中程弧核心冲突"),
  causalProgression: z.array(substantialText(15, 240, "中程弧因果步骤")).min(5).max(10),
  protagonistChoice: substantialText(30, 260, "中程弧主角选择"),
  climaxAndPayoff: substantialText(40, 360, "中程弧高潮与兑现"),
  emotionalTurn: substantialText(30, 260, "中程弧情感转折"),
  costAndResidue: substantialText(30, 260, "中程弧代价与余味"),
  nextArcHandoff: substantialText(25, 220, "下一弧因果交接"),
  activeCharacterIds: z.array(nonEmptyText).min(2),
}).superRefine((value, context) => {
  if (value.episodeStart > value.episodeEnd || value.sourceChapterRange.start > value.sourceChapterRange.end) {
    context.addIssue({ code: "custom", message: `${value.arcId} 集数或原著章段范围倒置` });
  }
});

const dialogueDnaSchema = z.object({
  character: nonEmptyText,
  sourceSamples: z.array(z.object({ chapter: z.number().int().min(1).max(959), quote: nonEmptyText, chineseCharacters: z.number().int().nonnegative() })).min(2),
  shortDramaAnchors: z.array(nonEmptyText),
  speechFingerprint: substantialText(40, 320, "人物台词DNA"),
  usageRule: substantialText(45, 240, "人物台词使用规则"),
}).superRefine((value, context) => {
  if (["张煜", "沈酥月"].includes(value.character) && value.sourceSamples.length < 8) {
    context.addIssue({ code: "custom", message: `${value.character} 的原著台词DNA至少需要8句逐字样本` });
  }
  // EP01-10 anchors are retained only as project-history evidence. Expression
  // quality is governed by the user's three complete script templates, so the
  // season contract must not force these anchors into future dialogue writing.
});

const seasonData = z.object({
  creativeContractVersion: z.literal(3),
  adaptationReasoningVersion: z.literal(2),
  architectureRevision: z.literal("source-driven-120m-v1"),
  sourceContextSha256: z.string().regex(/^[a-f\d]{64}$/),
  scopeStatement: substantialText(120, 600, "整季范围说明"),
  fullSeasonStorySkeleton: substantialText(4200, 9000, "完整季故事骨架"),
  oneSentenceStoryCore: substantialText(55, 180, "一句话故事核心"),
  storyEngine: substantialText(260, 900, "整季故事发动机"),
  relationshipHumanGuide: substantialText(1000, 3200, "人物关系人读说明"),
  relationshipGraph: z.object({ nodes: z.array(relationshipNodeSchema).min(5), edges: z.array(relationshipEdgeSchema).min(4) }),
  dialogueDna: z.array(dialogueDnaSchema).min(2),
  castSystem: z.object({
    retentionRule: nonEmptyText,
    deletionRule: nonEmptyText,
    coreOpponents: z.array(seasonCastMember).min(1),
    supportingCharacters: z.array(seasonCastMember).min(1),
    legacyCharacters: z.array(seasonCastMember),
  }),
  characterDestinyMap: z.array(z.object({ character: nonEmptyText, sourceDestiny: substantialText(15, 220, "原著命运"), seasonEnd: substantialText(25, 260, "本季命运"), protected: substantialText(20, 240, "命运保护线") })).min(2),
  antagonistContinuationPlan: z.array(z.object({ antagonist: nonEmptyText, category: z.enum(["core", "arc", "legacy"]), episodeRange: nonEmptyText, progression: substantialText(50, 520, "对手推进计划"), sourceBasis: z.array(nonEmptyText).min(1), exitOrCarry: substantialText(25, 240, "对手结算") })).min(2),
  hiddenThreadPayoffPlan: z.array(z.object({ thread: nonEmptyText, introduction: nonEmptyText, physicalSeed: substantialText(15, 160, "物理伏笔"), payoff: substantialText(20, 220, "伏笔兑现"), status: nonEmptyText })).min(1),
  legacyThreadDispositionPlan: z.array(z.object({
    threadId: nonEmptyText,
    action: z.enum(["continue", "merge", "payoff", "close_and_fade"]),
    lastEvidence: z.unknown(), reason: nonEmptyText, targetEpisode: z.number().int().min(36).max(100),
    finalAction: z.unknown().optional(), emotionalResult: z.unknown().optional(),
    causalAftermath: z.unknown().optional(), exitDestination: z.unknown().optional(),
  }).superRefine((item, context) => {
    if (item.action === "close_and_fade" && [item.finalAction, item.emotionalResult, item.causalAftermath, item.exitDestination].some((value) => value == null)) {
      context.addIssue({ code: "custom", message: "close_and_fade 必须写最后行动、情绪结果、因果后果和退场去向" });
    }
  })).min(1),
  totalEpisodes: z.literal(100), seasonDurationSeconds: z.number().int().positive(),
  first35DurationSeconds: z.number().nonnegative(),
  remainingDurationSeconds: z.number().positive(),
  sourceMaterialAllocation: z.array(z.object({
    macroEventId: z.string().regex(/^ME-C\d{4}-C\d{4}-\d{2}$/),
    title: nonEmptyText,
    chapterRange: nonEmptyText,
    usage: z.enum(["frozen_ep01_35", "bridge_ep36_40", "preserve_full", "compress_in_place", "merge_same_ownership", "approved_rewrite", "approved_omit"]),
    episodeRange: nonEmptyText,
    storyFunction: substantialText(30, 260, "原著事件在本季承担的功能"),
    structuralDecisionIds: z.array(z.string().regex(/^SAD-U\d{2}-\d{2}$/)),
  }).superRefine((item, context) => {
    const requiresApproval = ["approved_rewrite", "approved_omit"].includes(item.usage);
    if (requiresApproval && item.structuralDecisionIds.length === 0) {
      context.addIssue({ code: "custom", message: `${item.macroEventId} 改写/删除必须绑定用户批准的结构决定` });
    }
    if (!requiresApproval && item.structuralDecisionIds.length > 0) {
      context.addIssue({ code: "custom", message: `${item.macroEventId} 普通保留/压缩不得伪挂结构改编决定` });
    }
  })).min(20),
  arcs: z.array(seasonArcSchema).min(8).max(12),
  fiveEpisodeUnits: z.array(fiveEpisodeUnit).length(13),
  emotionalCurve: z.array(z.object({ unitId: z.string().regex(/^U\d{2}$/), externalPressure: z.number().int().min(0).max(10), relationshipTemperature: z.number().int().min(-10).max(10), trigger: substantialText(35, 220, "情绪曲线触发事件"), internalShift: substantialText(45, 260, "人物内部转变"), audienceLanding: substantialText(30, 180, "观众情绪落点") })).length(13),
  endingDesign: z.object({
    ultimateConflict: nonEmptyText, protagonistChoice: nonEmptyText, materialOutcome: nonEmptyText,
    relationshipOutcome: nonEmptyText, antagonistAndThreadClosure: nonEmptyText,
    seasonClosure: nonEmptyText, nextSeasonWindow: nonEmptyText,
    fullEndingSequence: substantialText(650, 1800, "季终完整戏剧序列"),
  }),
  episodeBudgets: z.array(z.object({ episode: z.number().int().min(36).max(100), seconds: z.number().int().positive() })).length(65),
  resourceCurve: z.unknown(), abilityCurve: z.unknown(), relationshipCurve: z.unknown(),
}).superRefine((value, context) => {
  const contentSafetyIssues = analyzeAnimatedContentSafety(animatedContentSafetyText(value));
  if (contentSafetyIssues.length) context.addIssue({ code: "custom", message: animatedContentSafetyError(contentSafetyIssues) });
  if (
    value.first35DurationSeconds + value.remainingDurationSeconds !==
    value.seasonDurationSeconds
  ) {
    context.addIssue({ code: "custom", message: "全季时长预算总和必须等于声明的全季秒数" });
  }
  if (
    value.episodeBudgets.some((item, index) => item.episode !== index + 36) ||
    value.episodeBudgets.reduce((sum, item) => sum + item.seconds, 0) !==
      value.remainingDurationSeconds
  ) {
    context.addIssue({ code: "custom", message: "EP36–100 预算必须连续且总和等于剩余时长" });
  }
  if (value.remainingDurationSeconds / 65 < 30 || value.remainingDurationSeconds / 65 > 180) {
    context.addIssue({ code: "custom", message: "EP36–100 平均时长必须在可制作的 30–180 秒范围内，并以项目 manifest 当前预算为准" });
  }
  value.fiveEpisodeUnits.forEach((unit, index) => {
    const start = 36 + index * 5;
    if (unit.unitId !== `U${String(index + 1).padStart(2, "0")}` || unit.episodeStart !== start || unit.episodeEnd !== start + 4) {
      context.addIssue({ code: "custom", message: "13 个五集故事单元必须按 U01–U13 连续覆盖 EP36–100" });
    }
  });
  const structuralDecisionIds = value.fiveEpisodeUnits.flatMap((unit) => unit.structuralAdaptations.map((decision) => decision.decisionId));
  if (new Set(structuralDecisionIds).size !== structuralDecisionIds.length) {
    context.addIssue({ code: "custom", message: "整季结构性改编 decisionId 不得重复" });
  }
  const allocatedDecisionIds = value.sourceMaterialAllocation.flatMap((item) => item.structuralDecisionIds);
  for (const id of allocatedDecisionIds) {
    if (!structuralDecisionIds.includes(id)) context.addIssue({ code: "custom", message: `原著素材分配引用了不存在的结构性改编决策 ${id}` });
  }
  for (const id of structuralDecisionIds) {
    if (!allocatedDecisionIds.includes(id)) context.addIssue({ code: "custom", message: `${id} 没有回挂到原著素材分配，无法追溯其来源` });
  }
  const sortedArcs = [...value.arcs].sort((a, b) => a.episodeStart - b.episodeStart);
  if (sortedArcs[0]?.episodeStart !== 1 || sortedArcs.at(-1)?.episodeEnd !== 100 || sortedArcs.some((arc, index) => index > 0 && arc.episodeStart !== sortedArcs[index - 1].episodeEnd + 1)) {
    context.addIssue({ code: "custom", message: "8–12个中程故事弧必须无断档覆盖完整EP01–100，不能只写EP36之后" });
  }
  if (value.arcs.reduce((sum, arc) => sum + arc.targetSeconds, 0) !== value.seasonDurationSeconds) {
    context.addIssue({ code: "custom", message: "中程故事弧时长合计必须精确等于当前全季预算" });
  }
  if (!value.scopeStatement.includes("EP01–100") || !value.scopeStatement.includes(String(value.seasonDurationSeconds)) || !value.scopeStatement.includes("EP36–40")) {
    context.addIssue({ code: "custom", message: "整季范围说明必须明确EP01–100、当前全季预算秒数，并声明EP36–40只是桥接而非全季核心" });
  }
});

const hookPayoffSchema = z.object({ hookId: nonEmptyText, payoff: nonEmptyText });
const endHookSchema = z.object({ hookId: nonEmptyText, visibleObjectOrAction: nonEmptyText, question: nonEmptyText });

const outlineData = z.object({
  creativeContractVersion: z.literal(3),
  adaptationReasoningVersion: z.literal(2),
  graphVersion: z.literal(2),
  allocations: z.array(z.object({
    id: z.string().regex(/^ALLOC-EP\d{3}-[A-Z0-9-]+$/), projectId: z.string().uuid(), graphVersion: z.literal(2),
    episodeNumber: z.number().int().min(36).max(100), eventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
    treatment: z.enum(["keep", "merge", "advance", "rewrite", "original", "delete", "compress", "reorder", "transfer_function"]),
    dramaticFunction: nonEmptyText, sourceOrder: z.number().int().nonnegative(),
  })).min(65),
  episodes: z.array(z.object({
    episode: z.number().int().min(36).max(100),
    unitId: z.string().regex(/^U\d{2}$/),
    targetSeconds: z.number().int().positive(),
    sourceChapterRange: nonEmptyText,
    sourceMode: z.enum(["原著事实", "EP01-35连续性", "功能迁移", "授权改编"]),
    contentCard: z.string().trim().min(220).max(700),
    sourceBeatIds: z.array(z.string().regex(/^SB-C\d{4}-\d{3}$/)).min(1),
    sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
    sourceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1),
    appliedAdaptationDecisionIds: z.array(z.string().regex(/^SAD-U\d{2}-\d{2}$/)),
    adaptationActions: z.array(appliedAdaptationActionSchema), corePromise: nonEmptyText,
    dramaticQuestion: nonEmptyText,
    viewerExpectation: nonEmptyText,
    withheldInformation: nonEmptyText,
    mustPreserveFunction: z.array(nonEmptyText).min(1),
    approvedCreativeFreedom: z.array(nonEmptyText).min(1),
    previousHookPayoff: hookPayoffSchema, coreEvent: nonEmptyText,
    dramaticEngine: z.object({ want: nonEmptyText, opposition: nonEmptyText, stakes: nonEmptyText }),
    emotionalExplosion: nonEmptyText, gratificationBeat: nonEmptyText,
    antagonistMove: z.unknown(), hiddenThreadAction: z.unknown(),
    openingAnomaly: nonEmptyText, goal: nonEmptyText, obstacle: nonEmptyText,
    causalChain: z.array(z.unknown()).min(3), choiceAndCost: nonEmptyText,
    whyThisEpisode: nonEmptyText, valueBefore: nonEmptyText, valueAfter: nonEmptyText,
    sceneValueTurns: z.array(z.object({
      scene: nonEmptyText, before: nonEmptyText, after: nonEmptyText, trigger: nonEmptyText,
    })).min(2).max(4),
    setupCollisionPayoff: z.object({ setup: nonEmptyText, collision: nonEmptyText, payoff: nonEmptyText }),
    antiFlatAudit: z.object({
      proceduralSummary: nonEmptyText,
      whyNotJustSuccess: nonEmptyText,
      humanChoice: nonEmptyText,
      counterWill: nonEmptyText,
    }),
    titlePayoff: nonEmptyText,
    outcome: nonEmptyText, turnOrPayoff: nonEmptyText, endHook: endHookSchema,
    nextEpisodeObligation: nonEmptyText, relationshipDelta: z.unknown(), resourceDelta: z.unknown(),
    scenes: z.array(z.unknown()).min(2).max(4), characters: z.array(z.string()).max(4),
    locations: z.array(z.string()).max(2), continuityIn: z.array(z.unknown()),
    continuityOut: z.array(z.unknown()), originalityRisk: z.enum(["low", "medium", "high"]),
    approvalRequired: z.boolean(),
  })).length(65),
}).superRefine((value, context) => {
  const contentSafetyIssues = analyzeAnimatedContentSafety(animatedContentSafetyText(value));
  if (contentSafetyIssues.length) context.addIssue({ code: "custom", message: animatedContentSafetyError(contentSafetyIssues) });
  if (value.episodes.some((item, index) => item.episode !== index + 36)) {
    context.addIssue({ code: "custom", message: "集纲必须按 EP36–100 连续覆盖" });
  }
  value.episodes.forEach((episode, index) => {
    const expectedUnit = `U${String(Math.floor(index / 5) + 1).padStart(2, "0")}`;
    if (episode.unitId !== expectedUnit) context.addIssue({ code: "custom", message: `EP${episode.episode} 必须属于 ${expectedUnit}` });
    if (index > 0 && episode.previousHookPayoff.hookId !== value.episodes[index - 1].endHook.hookId) {
      context.addIssue({ code: "custom", message: `EP${episode.episode} 没有兑现上一集 hookId` });
    }
  });
  const allocated = new Set(value.allocations.map((item) => `${item.episodeNumber}:${item.eventId}`));
  for (const episode of value.episodes) {
    for (const eventId of episode.sourceEventIds) {
      if (!allocated.has(`${episode.episode}:${eventId}`)) context.addIssue({ code: "custom", message: `EP${episode.episode} 的事件 ${eventId} 未进入分集分配表` });
    }
    const declared = new Set(episode.appliedAdaptationDecisionIds);
    const executed = new Set(episode.adaptationActions.map((item) => item.decisionId));
    if (declared.size !== episode.appliedAdaptationDecisionIds.length || executed.size !== episode.adaptationActions.length ||
        declared.size !== executed.size || [...declared].some((id) => !executed.has(id))) {
      context.addIssue({ code: "custom", message: `EP${episode.episode} 的结构性改编决策引用与执行记录不一致` });
    }
    for (const action of episode.adaptationActions) {
      if (action.sourceEventIds.some((eventId) => !episode.sourceEventIds.includes(eventId))) {
        context.addIssue({ code: "custom", message: `EP${episode.episode} 的 ${action.decisionId} 引用了本集未分配的原著事件` });
      }
    }
  }
});

const scriptBatchData = z.object({
  creativeContractVersion: z.literal(3),
  adaptationReasoningVersion: z.literal(2),
  batchStart: z.number().int().min(36).max(100),
  batchEnd: z.number().int().min(36).max(100),
  unitId: z.string().regex(/^U\d{2}$/), batchStoryCore: nonEmptyText,
  coreConflict: nonEmptyText, emotionalHook: nonEmptyText,
  approvedOutlineVersion: z.number().int().positive(),
  scripts: z.array(z.object({
    episode: z.number().int(), targetSeconds: z.number().positive(),
    estimatedSeconds: z.number().positive(), scenes: z.array(z.unknown()).min(2).max(4),
    cleanTextPath: z.string().min(1), sourceBeatIds: z.array(z.string()),
    sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
    sourceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1),
    appliedAdaptationDecisionIds: z.array(z.string().regex(/^SAD-U\d{2}-\d{2}$/)),
    previousHookPayoff: hookPayoffSchema, coreEvent: nonEmptyText,
    emotionalExplosion: nonEmptyText, endHook: endHookSchema,
    nextEpisodeObligation: nonEmptyText,
  })).length(5),
  ledgerDelta: z.array(z.unknown()), continuityDelta: z.array(z.unknown()),
  hookPayoffAudit: z.array(z.unknown()).min(5),
  personaVoiceAudit: z.array(z.unknown()).min(5),
  causalityAudit: z.array(z.unknown()).min(5),
  adaptationExecutionAudit: z.array(z.object({
    decisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/),
    episode: z.number().int().min(36).max(100),
    executedAsApproved: z.boolean(),
    scriptEvidence: substantialText(15, 240, "结构性改编成稿证据"),
    deviation: z.string().nullable(),
  })),
}).superRefine((value, context) => {
  if (
    value.batchEnd - value.batchStart !== 4 ||
    value.scripts.some((item, index) => item.episode !== value.batchStart + index)
  ) {
    context.addIssue({ code: "custom", message: "五集批次必须连续且与批次起止集一致" });
  }
  value.scripts.forEach((script) => {
    if (script.estimatedSeconds < 55 || script.estimatedSeconds > 145) {
      context.addIssue({ code: "custom", message: `EP${script.episode} 估时超出自动候选的明显异常范围55–145秒` });
    }
  });
  const declared = new Set(value.scripts.flatMap((script) => script.appliedAdaptationDecisionIds));
  const audited = new Set(value.adaptationExecutionAudit.map((item) => item.decisionId));
  if (declared.size !== audited.size || [...declared].some((id) => !audited.has(id))) {
    context.addIssue({ code: "custom", message: "剧本批次必须逐项审计所有被集纲引用的结构性改编决策" });
  }
  if (value.adaptationExecutionAudit.some((item) => !item.executedAsApproved && !item.deviation?.trim())) {
    context.addIssue({ code: "custom", message: "剧本偏离已批准结构性改编时必须声明具体偏差，不能静默换方案" });
  }
});

const marketDimensionSchema = z.object({
  key: z.enum(["opening", "completion", "lane", "compliance", "ai_production", "follow_through", "lifecycle"]),
  label: nonEmptyText,
  weight: z.number().int().positive(),
  score: z.number().min(0).max(100),
  grade: z.enum(["S", "A", "B", "C"]),
  standard: substantialText(15, 400, "市场维度标准"),
  evidence: z.array(z.object({
    episode: z.number().int().min(61).max(100), sceneRef: nonEmptyText,
    quote: nonEmptyText.max(180), textPath: nonEmptyText,
  })).min(2),
  diagnosis: substantialText(15, 500, "市场诊断"),
  passed: z.boolean(),
  modificationPlan: z.string().nullable(),
  mustPreserve: z.array(nonEmptyText),
});

const reviewModificationPlanSchema = z.object({
  targetLayer: z.enum(["script", "scene_plan", "unit_outline", "adaptation_strategy", "season_plan"]),
  priority: z.number().int().min(1).max(20),
  episodes: z.array(z.number().int().min(61).max(100)).min(1),
  issueIds: z.array(z.string().regex(/^ISS-[A-Z0-9-]+$/)),
  change: substantialText(15, 500, "修改方案"),
  mustPreserve: z.array(nonEmptyText),
});

const marketScorecardSchema = z.object({
  revision: z.literal("hongguo-market-2026-08-r1"),
  batchStart: z.number().int().min(61).max(96),
  batchEnd: z.number().int().min(65).max(100),
  totalScore: z.number().min(0).max(100),
  grade: z.enum(["S", "A", "B", "C"]),
  verdict: z.enum(["pass", "revise", "block"]),
  dimensions: z.array(marketDimensionSchema).length(7),
  weakestDimension: nonEmptyText,
  priorityOrder: z.array(nonEmptyText).min(1),
  modificationPlans: z.array(reviewModificationPlanSchema),
}).superRefine((value, context) => {
  if (value.batchEnd - value.batchStart !== 4) context.addIssue({ code: "custom", message: "市场评分必须覆盖连续五集" });
  const keys = value.dimensions.map((item) => item.key);
  if (new Set(keys).size !== 7 || value.dimensions.reduce((sum, item) => sum + item.weight, 0) !== 100) {
    context.addIssue({ code: "custom", message: "市场评分必须包含七个唯一维度且权重合计100" });
  }
  const weighted = value.dimensions.reduce((sum, item) => sum + item.score * item.weight / 100, 0);
  if (Math.abs(weighted - value.totalScore) > 0.2) context.addIssue({ code: "custom", message: "市场总分必须等于七维加权分" });
  const completion = value.dimensions.find((item) => item.key === "completion")?.score ?? 0;
  const lifecycle = value.dimensions.find((item) => item.key === "lifecycle")?.score ?? 0;
  const compliance = value.dimensions.find((item) => item.key === "compliance");
  if (value.verdict === "pass" && (value.totalScore < 75 || completion < 70 || lifecycle < 70 || compliance?.passed === false)) {
    context.addIssue({ code: "custom", message: "市场审稿未达到75分、完播/生命周期70分或合规硬门时不得通过" });
  }
  if (value.dimensions.some((item) => item.score < 70 && !item.modificationPlan?.trim())) {
    context.addIssue({ code: "custom", message: "任一市场维度低于70分必须给出具体修改方案" });
  }
});

const reviewData = z.object({
  profile: z.enum(["story-rhythm", "source-continuity", "production-facts", "market-adaptability"]),
  batchStart: z.number().int(), batchEnd: z.number().int(),
  reviewedArtifactId: z.string().min(1),
  reviewedTextFiles: z.array(z.object({ episode: z.number().int(), path: nonEmptyText, sha256: z.string().regex(/^[a-f\d]{64}$/) })).length(5),
  independentSceneChainAudit: z.array(z.object({
    episode: z.number().int().min(36).max(100),
    dominantDramaticQuestion: substantialText(12, 180, "从正文独立还原的主导戏剧问题"),
    evidencePoints: z.array(z.object({
      sceneRef: nonEmptyText,
      function: z.enum(["want", "resistance", "counteraction", "new_leverage", "forced_choice", "irreversible_change", "next_consequence"]),
      evidence: nonEmptyText.max(160),
      evidenceSha256: z.string().regex(/^[a-f\d]{64}$/),
    })).min(5).max(10),
    causalLinks: z.array(substantialText(10, 220, "正文因果连接")).min(4),
    irreversibleChange: substantialText(12, 180, "不可逆状态变化"),
    verdict: z.enum(["pass", "revise", "block"]),
  })),
  issues: z.array(z.object({
    issueId: z.string().regex(/^ISS-[A-Z0-9-]+$/), severity: z.enum(["blocking", "major", "minor"]),
    episode: z.number().int(), sceneRef: nonEmptyText, textPath: nonEmptyText,
    evidence: nonEmptyText.max(160), evidenceSha256: z.string().regex(/^[a-f\d]{64}$/),
    sourceEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/).nullable(),
    rule: nonEmptyText, recommendation: nonEmptyText, mustPreserve: z.array(nonEmptyText),
  })),
  adaptationDecisionChecks: z.array(z.object({
    decisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/),
    episodes: z.array(z.number().int().min(36).max(100)).min(1),
    verdict: z.enum(["matched", "deviated"]),
    scriptEvidence: substantialText(15, 240, "改编决策审稿证据"),
    issueId: z.string().regex(/^ISS-[A-Z0-9-]+$/).nullable(),
  })).optional(),
  marketScorecard: marketScorecardSchema.optional(),
  verdict: z.enum(["pass", "revise", "block"]),
}).superRefine((value, context) => {
  if (value.batchEnd - value.batchStart !== 4 || value.reviewedTextFiles.some((file, index) => file.episode !== value.batchStart + index)) {
    context.addIssue({ code: "custom", message: "审稿必须逐一读取并声明五集真实 TXT" });
  }
  const reviewedPaths = value.reviewedTextFiles.map((file) => file.path);
  if (new Set(reviewedPaths).size !== 5) {
    context.addIssue({ code: "custom", message: "审稿的五集 TXT 路径必须互不重复" });
  }
  for (const file of value.reviewedTextFiles) {
    const filenameEpisode = Number(file.path.match(/EP(\d{3})\.txt$/i)?.[1] ?? 0);
    if (filenameEpisode !== file.episode) {
      context.addIssue({ code: "custom", message: `EP${file.episode} 的审稿路径与文件名集号不一致` });
    }
  }
  if (value.verdict === "pass" && value.issues.some((item) => item.severity !== "minor")) {
    context.addIssue({ code: "custom", message: "存在 blocking/major 问题时不得判定通过" });
  }
  if (value.verdict !== "pass" && value.issues.length === 0) {
    context.addIssue({ code: "custom", message: "退修或阻断必须提交至少一条带正文证据的问题" });
  }
  if (value.profile === "story-rhythm") {
    if (value.independentSceneChainAudit.length !== 5 ||
        value.independentSceneChainAudit.some((item, index) => item.episode !== value.batchStart + index)) {
      context.addIssue({ code: "custom", message: "故事节奏审稿必须从五集真实TXT各自独立重建场景因果链" });
    }
    if (value.verdict === "pass" && value.independentSceneChainAudit.some((item) => item.verdict !== "pass")) {
      context.addIssue({ code: "custom", message: "任一单集独立场景链未通过时，故事节奏总审不得pass" });
    }
  } else if (value.independentSceneChainAudit.length > 0) {
    context.addIssue({ code: "custom", message: "独立场景链重建只由story-rhythm负责，避免四路重复复述作者结论" });
  }
  if (value.profile === "source-continuity") {
    for (const check of value.adaptationDecisionChecks ?? []) {
      if (check.verdict === "deviated" && !check.issueId) {
        context.addIssue({ code: "custom", message: `${check.decisionId} 偏离批准改编方案时必须绑定具体问题编号` });
      }
    }
  } else if ((value.adaptationDecisionChecks ?? []).length > 0) {
    context.addIssue({ code: "custom", message: "结构性改编兑现只由 source-continuity 路审稿，其他审稿不得重复做形式检查" });
  }
  if (value.profile === "market-adaptability") {
    if (!value.marketScorecard) context.addIssue({ code: "custom", message: "市场适配审稿必须提交七维评分表" });
    else if (value.marketScorecard.batchStart !== value.batchStart || value.marketScorecard.batchEnd !== value.batchEnd || value.marketScorecard.verdict !== value.verdict) {
      context.addIssue({ code: "custom", message: "市场评分范围和结论必须与审稿主体一致" });
    }
  } else if (value.marketScorecard) {
    context.addIssue({ code: "custom", message: "七维市场评分只由market-adaptability提交" });
  }
});

const revisionData = scriptBatchData.extend({
  revisionOrder: z.object({
    sourceArtifactId: nonEmptyText, issueIds: z.array(z.string().regex(/^ISS-[A-Z0-9-]+$/)).min(1),
    fixedIssueIds: z.array(z.string().regex(/^ISS-[A-Z0-9-]+$/)).min(1),
    unchangedAssertions: z.array(nonEmptyText).min(1),
    changeLog: z.array(z.object({ issueId: z.string().regex(/^ISS-[A-Z0-9-]+$/), episode: z.number().int(), sceneRef: nonEmptyText, before: nonEmptyText, after: nonEmptyText })).min(1),
  }),
});

const coordinationData = z.object({
  workflow: z.unknown(), dependencies: z.unknown(), reviewSummary: z.unknown(),
  humanDecision: z.unknown(), canonUpdate: z.unknown(), nextBatchGate: z.unknown(),
});

const storyKernelData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  oneSentenceCore: substantialText(40, 100, "一句话故事核"),
  protagonist: substantialText(2, 80, "主角"),
  uniqueMethod: substantialText(8, 160, "独特方法"),
  opposingForce: substantialText(8, 180, "对抗力量"),
  externalGoal: substantialText(8, 180, "外部目标"),
  coreEmotionalNeed: substantialText(15, 220, "核心情感诉求"),
  positiveValue: substantialText(8, 140, "正价值"),
  negativeValue: substantialText(8, 140, "负价值"),
  seasonFailureCost: substantialText(15, 220, "失败代价"),
  endingTransformation: substantialText(20, 260, "季终改变"),
  fourActBeats: z.array(z.object({
    beatNumber: z.number().int().min(1).max(20),
    act: z.enum(["起", "承", "转", "合"]),
    name: nonEmptyText,
    episodeRange: z.tuple([z.number().int().min(1).max(100), z.number().int().min(1).max(100)]),
    event: substantialText(120, 260, "四幕节拍事件"),
    protagonistAction: substantialText(20, 220, "节拍主角行动"),
    audienceExpectation: substantialText(20, 220, "节拍观众预期"),
    emotionalEffect: substantialText(15, 180, "节拍情绪效果"),
    sourceEventIds: z.array(nonEmptyText).min(1),
  })).length(20),
}).superRefine((value, context) => {
  if (value.fourActBeats.some((beat, index) => beat.beatNumber !== index + 1)) context.addIssue({ code: "custom", message: "四幕二十节拍必须按1–20连续编号" });
  const beatCharacters = value.fourActBeats.reduce((sum, beat) => sum + beat.event.length + beat.protagonistAction.length + beat.audienceExpectation.length + beat.emotionalEffect.length, 0);
  if (beatCharacters < 3000) context.addIssue({ code: "custom", message: `四幕二十节拍正文只有${beatCharacters}字，至少3000字` });
});

const conflictArchitectureData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  historicalBoundaryEpisode: z.literal(60),
  ep60Exit: substantialText(120, 500, "EP60出口状态"),
  macroEvents: z.array(z.object({
    macroEventId: nonEmptyText,
    title: nonEmptyText,
    sourceChapterStart: z.number().int().min(1).max(959),
    sourceChapterEnd: z.number().int().min(1).max(959),
    protagonistGoal: substantialText(15, 220, "宏事件主角目标"),
    cause: substantialText(20, 260, "宏事件起因"),
    escalation: z.array(substantialText(15, 220, "宏事件升级")).min(2),
    climax: substantialText(20, 260, "宏事件高潮"),
    result: substantialText(20, 260, "宏事件结果"),
    aftermath: substantialText(20, 260, "宏事件后果"),
    conflictArcIds: z.array(nonEmptyText).min(1),
    sourceSpanIds: z.array(nonEmptyText).min(1),
  })).min(8),
  conflicts: z.array(z.object({
    conflictId: nonEmptyText,
    macroEventId: nonEmptyText,
    conflictScale: z.enum(["small", "major"]),
    sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(2),
    protagonistWant: substantialText(12, 180, "冲突主角欲望"),
    opposingWant: substantialText(12, 180, "反向欲望或现实反力"),
    contestedObject: substantialText(4, 120, "争夺对象"),
    cannotBothWinBecause: substantialText(15, 220, "不可同时获胜原因"),
    startEpisode: z.number().int().min(56).max(100),
    deadlineEpisode: z.number().int().min(61).max(100),
    closureProof: substantialText(15, 220, "冲突结清证据"),
    eventPayloads: z.array(z.object({
      sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
      dramaticFunction: z.enum(["ignite", "countermove", "reversal", "relationship_choice", "cost", "payoff", "handoff_seed"]),
      characterAction: substantialText(12, 220, "原文事件中的人物行动"),
      counteraction: substantialText(12, 220, "事件反动作"),
      emotionalEffect: substantialText(10, 180, "事件情绪变化"),
      stateChange: substantialText(12, 220, "事件状态改变"),
    })).min(2).max(5),
    beats: z.array(z.object({
      phase: z.enum(["ignite", "escalate", "turn", "cost", "climax", "handoff"]),
      episode: z.number().int().min(61).max(100),
      action: substantialText(8, 180, "冲突行动"),
      counteraction: substantialText(8, 180, "冲突反动作"),
      stateChange: substantialText(8, 180, "冲突状态变化"),
    })).min(2).max(6),
  })).min(8),
  relays: z.array(z.object({
    macroEventId: nonEmptyText,
    closingConflictId: nonEmptyText,
    closureProof: substantialText(15, 220, "接力结清证据"),
    nextConflictId: nonEmptyText,
    nextConflictSeed: substantialText(10, 180, "下一冲突种子"),
    ignitionMechanism: substantialText(15, 240, "点火机制"),
    handoffEpisode: z.number().int().min(61).max(100),
  })).min(7),
  unusedEventLedger: z.array(z.object({
    sourceEventId: nonEmptyText,
    decision: z.enum(["allocate", "compress_in_place", "merge_same_ownership", "approved_rewrite", "approved_omit"]),
    reason: substantialText(10, 220, "原著事件处理去向"),
    approvalDecisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/).nullable(),
  })).superRefine((items, context) => {
    for (const item of items) {
      const requiresApproval = ["approved_rewrite", "approved_omit"].includes(item.decision);
      if (requiresApproval !== Boolean(item.approvalDecisionId)) {
        context.addIssue({ code: "custom", message: `${item.sourceEventId} 改写/删除必须绑定用户批准，普通保留/压缩不得伪挂批准` });
      }
    }
  }),
}).superRefine((value, context) => {
  const macroIds = new Set(value.macroEvents.map((item) => item.macroEventId));
  const conflictIds = new Set(value.conflicts.map((item) => item.conflictId));
  for (const event of value.macroEvents) {
    const eventCharacters = event.protagonistGoal.length + event.cause.length +
      event.escalation.reduce((sum, beat) => sum + beat.length, 0) +
      event.climax.length + event.result.length + event.aftermath.length;
    if (eventCharacters < 600 || eventCharacters > 1500) {
      context.addIssue({ code: "custom", message: `${event.macroEventId} 完整宏事件正文为${eventCharacters}字，必须在600–1500字内写清起因、升级、高潮、结果和后续影响` });
    }
  }
  for (const conflict of value.conflicts) {
    if (!macroIds.has(conflict.macroEventId)) context.addIssue({ code: "custom", message: `${conflict.conflictId} 未绑定合法宏事件` });
    const life = conflict.deadlineEpisode - conflict.startEpisode + 1;
    if (life > 5) context.addIssue({ code: "custom", message: `${conflict.conflictId} 具体冲突超过5集；应保留宏事件但切换新冲突点` });
    const phases = new Set(conflict.beats.map((beat) => beat.phase));
    if (conflict.conflictScale === "major" && (conflict.beats.length < 4 || !phases.has("turn") || !phases.has("climax"))) {
      context.addIssue({ code: "custom", message: `${conflict.conflictId} 重要冲突至少需要4个节拍并包含转向与高潮，不得用任务摘要冒充3–5集` });
    }
    if (!phases.has("climax") && !phases.has("handoff")) {
      context.addIssue({ code: "custom", message: `${conflict.conflictId} 缺少可见高潮或结清接力节拍` });
    }
    const payloadSourceIds = new Set(conflict.eventPayloads.flatMap((payload) => payload.sourceEventIds));
    if (conflict.sourceEventIds.some((eventId) => !payloadSourceIds.has(eventId))) {
      context.addIssue({ code: "custom", message: `${conflict.conflictId} 声明的原文事件没有全部落入事件载荷` });
    }
  }
  for (const relay of value.relays) {
    if (!conflictIds.has(relay.closingConflictId) || !conflictIds.has(relay.nextConflictId)) context.addIssue({ code: "custom", message: "冲突接力引用了不存在的冲突点" });
  }
});

const episodeScenePlanData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  episode: z.number().int().min(61).max(100),
  targetSeconds: z.number().int().min(60).max(115),
  dominantDramaticQuestion: substantialText(18, 180, "分场主导戏剧问题"),
  coreEmotion: substantialText(2, 60, "分场核心情绪"),
  sourceChapterStart: z.number().int().min(1).max(959),
  sourceChapterEnd: z.number().int().min(1).max(959),
  sourceSpanIds: z.array(nonEmptyText).min(1),
  protagonistPresence: z.object({
    protagonists: z.array(z.enum(["张煜", "沈酥月"])).min(1).max(2),
    currentTimelineVisibleAction: substantialText(15, 220, "主角当前时空可见行动"),
    actionReactionChain: substantialText(25, 300, "主角有效行动反应链"),
    plotEffect: substantialText(15, 220, "主角行动剧情后果"),
  }),
  dialoguePreserveList: z.array(z.object({
    speaker: nonEmptyText, scriptLine: nonEmptyText,
    mode: z.enum(["exact", "light_edit", "adapted", "new_bridge"]),
    sourceChapter: z.number().int().min(1).max(959).nullable(),
    sourceSpanId: z.string().nullable(), sourceLine: z.string().nullable(), changeReason: z.string().nullable(),
  })).min(8).max(30),
  scenes: z.array(z.object({
    sceneId: z.string().regex(/^S[1-4]$/), location: nonEmptyText, timeOfDay: nonEmptyText,
    characterWant: substantialText(8, 160, "分场人物欲望"), resistance: substantialText(8, 180, "分场阻力"),
    action: substantialText(12, 220, "分场行动"), counteraction: substantialText(12, 220, "分场反动作"),
    informationChange: substantialText(8, 180, "分场信息变化"), emotionChange: substantialText(8, 180, "分场情绪变化"),
    propState: substantialText(6, 160, "分场道具状态"), stateChange: substantialText(12, 220, "分场状态改变"),
    nextCausalLink: substantialText(12, 220, "分场下一因果"), sourceSpanIds: z.array(nonEmptyText).min(1),
  })).min(2).max(4),
  nextEpisodeObligation: substantialText(10, 180, "下集义务"),
}).superRefine((value, context) => {
  const chapterCount = value.sourceChapterEnd - value.sourceChapterStart + 1;
  if (chapterCount < 1) context.addIssue({ code: "custom", message: `EP${value.episode} 原著章节范围倒置` });
  if (chapterCount > 4) context.addIssue({ code: "custom", message: `EP${value.episode} 分场覆盖${chapterCount}章原著，超过单集4章硬上限` });
  if (value.scenes.some((scene, index) => scene.sceneId !== `S${index + 1}`)) context.addIssue({ code: "custom", message: "分场大纲必须按S1开始连续编号" });
  const capacity = recursiveTextLength(value);
  if (capacity < 600) context.addIssue({ code: "custom", message: `单集分场大纲只有${capacity}字，至少600字` });
  if (value.dialoguePreserveList.some((entry) => entry.mode === "new_bridge" && !entry.changeReason?.trim())) context.addIssue({ code: "custom", message: "新增桥接台词必须声明缺少该句会产生的因果断裂" });
});

const fingerprintSchema = z.object({
  coreDesire: substantialText(4, 80, "核心欲望指纹"),
  conflictObject: substantialText(4, 80, "冲突对象指纹"),
  contestedObject: substantialText(2, 80, "争夺对象指纹"),
  resolutionMethod: substantialText(4, 100, "解决方式指纹"),
  protagonistCost: substantialText(2, 100, "主角代价指纹"),
  emotionChange: substantialText(4, 100, "情绪变化指纹"),
  payoffType: z.enum(["advantage", "belonging", "order", "limited-mysticism", "relationship", "survival-result"]),
  hookType: z.enum(["object", "action", "danger", "decision", "information", "relationship-consequence"]),
});

const hybridEpisodeCardSchema = z.object({
  episode: z.number().int().min(61).max(100),
  targetSeconds: z.number().int().min(60).max(115),
  sourceChapterStart: z.number().int().min(1).max(959),
  sourceChapterEnd: z.number().int().min(1).max(959),
  chapterDensityMode: z.enum(["climax_single", "fast_conflict", "standard", "slow_build"]),
  chapterDensityReason: substantialText(12, 180, "章节密度理由"),
  sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  protagonistPresence: z.object({
    protagonists: z.array(z.enum(["张煜", "沈酥月"])).min(1).max(2),
    currentTimelineVisibleAction: substantialText(15, 220, "主角当前时空可见行动"),
    actionReactionChain: substantialText(25, 300, "主角有效行动反应链"),
    plotEffect: substantialText(15, 220, "主角行动剧情后果"),
  }),
  sourceTreatmentLedger: z.array(z.object({
    sourceEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
    treatment: z.enum(["preserve_full", "compress_in_place", "merge_same_ownership", "approved_rewrite", "approved_omit"]),
    fidelityScore: z.number().int().min(-4).max(13),
    originalActor: nonEmptyText,
    preservedMotivationActionResult: substantialText(20, 260, "原人物动机行动结果保护"),
    targetSceneId: z.string().regex(/^S[1-4]$/).nullable(),
    approvalDecisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/).nullable(),
  })).min(1),
  outline: substantialText(420, 700, "单集完整集纲"),
  coreEvent: substantialText(20, 180, "本集核心事件"),
  dominantDramaticQuestion: substantialText(18, 180, "主导戏剧问题"),
  sceneChain: z.array(z.object({
    sceneId: z.string().regex(/^S[1-4]$/),
    scenePurpose: substantialText(8, 100, "场景功能"),
    characterWant: substantialText(8, 140, "人物当场欲望"),
    resistance: substantialText(8, 160, "反向阻力"),
    action: substantialText(8, 160, "人物行动"),
    counteraction: substantialText(8, 180, "反动作"),
    stateChange: substantialText(8, 180, "场末状态变化"),
    nextCausalLink: substantialText(8, 180, "下一场因果"),
    sourceSpanIds: z.array(z.string().regex(/^SS-C\d{4}-\d{3}$/)).min(1),
  })).min(2).max(4),
  midpointComplication: substantialText(15, 180, "中点复杂化"),
  forcedChoice: substantialText(15, 180, "带价选择"),
  irreversibleValueChange: substantialText(15, 180, "不可逆价值变化"),
  endConsequence: substantialText(15, 180, "集末具体后果"),
  coreEmotion: substantialText(4, 60, "本集核心情绪"),
  supportingEmotion: substantialText(2, 60, "本集辅助情绪"),
  emotionalExplosion: substantialText(15, 180, "情绪爆点"),
  openingContinuity: substantialText(15, 160, "开场承接"),
  protagonistGoal: substantialText(8, 120, "主角目标"),
  opposingAction: substantialText(8, 160, "对手施压动作"),
  midEpisodeChange: substantialText(15, 180, "中段局势变化"),
  protagonistChoice: substantialText(15, 180, "主角选择"),
  visibleResult: substantialText(15, 180, "可见结果"),
  endingHook: substantialText(10, 140, "结尾具体钩子"),
  nextEpisodeObligation: substantialText(10, 160, "下集承接义务"),
  informationGap: z.object({
    audienceKnows: substantialText(4, 120, "观众信息"),
    protagonistsKnow: substantialText(4, 120, "主角信息"),
    opponentKnows: substantialText(4, 120, "对手信息"),
    emotionalEffect: substantialText(4, 120, "信息差效果"),
  }),
  locations: z.array(nonEmptyText).min(1).max(2),
  speakingCharacters: z.array(nonEmptyText).min(2).max(6),
  continuityInputs: z.array(nonEmptyText).min(1),
  continuityOutputs: z.array(nonEmptyText).min(1),
  approvedStructuralDecisionIds: z.array(z.string().regex(/^SAD-U\d{2}-\d{2}$/)),
  fingerprints: fingerprintSchema,
  conflictPhase: z.enum(["ignite", "escalate", "turn", "cost", "climax", "handoff"]),
}).superRefine((value, context) => {
  const chapterCount = value.sourceChapterEnd - value.sourceChapterStart + 1;
  if (chapterCount < 1) context.addIssue({ code: "custom", message: `EP${value.episode} 原著章节范围倒置` });
  if (chapterCount > 4) context.addIssue({ code: "custom", message: `EP${value.episode} 合并${chapterCount}章原著，超过单集4章硬上限` });
  if (value.sceneChain.some((scene, index) => scene.sceneId !== `S${index + 1}`)) {
    context.addIssue({ code: "custom", message: `EP${value.episode} 场景链必须按S1开始连续编号` });
  }
  if (value.sceneChain.slice(0, -1).some((scene) => /无后续|无需承接|不再承接|(?:本集|故事|场景)?已(?:经)?(?:结束|解决)/u.test(scene.nextCausalLink))) {
    context.addIssue({ code: "custom", message: `EP${value.episode} 前场必须用具体后果点燃下一场，不能声明无后续` });
  }
  const ledgerIds = value.sourceTreatmentLedger.map((item) => item.sourceEventId);
  if (new Set(ledgerIds).size !== ledgerIds.length || value.sourceEventIds.some((id) => !ledgerIds.includes(id)) || ledgerIds.some((id) => !value.sourceEventIds.includes(id))) {
    context.addIssue({ code: "custom", message: `EP${value.episode} 原著事件处理账本必须与sourceEventIds一一对应` });
  }
  for (const item of value.sourceTreatmentLedger) {
    const requiresApproval = ["approved_rewrite", "approved_omit"].includes(item.treatment);
    if (requiresApproval !== Boolean(item.approvalDecisionId)) {
      context.addIssue({ code: "custom", message: `EP${value.episode} ${item.sourceEventId} 改写/删除必须绑定批准决定，普通保留/压缩不得伪挂批准` });
    }
    if (item.treatment === "approved_omit" && item.targetSceneId !== null) {
      context.addIssue({ code: "custom", message: `EP${value.episode} ${item.sourceEventId} 已批准删除时不得伪造落地场次` });
    }
    if (item.treatment !== "approved_omit" && item.targetSceneId === null) {
      context.addIssue({ code: "custom", message: `EP${value.episode} ${item.sourceEventId} 未删除事件必须落到具体场次` });
    }
  }
});

const adaptationStrategyData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  projectCore: substantialText(25, 220, "项目改编核心"),
  sourceLoyaltyRule: substantialText(30, 400, "原著忠实规则"),
  dramatizationRule: substantialText(30, 400, "精彩化改编规则"),
  protagonistBranchDeletionGate: substantialText(30, 400, "无关支线删除门"),
  protagonistPresenceRule: substantialText(60, 500, "逐集主角有效出场规则"),
  eventTreatmentStandard: substantialText(120, 900, "原著事件保留与压缩标准"),
  reverseCoverageAuditRule: substantialText(80, 600, "原著反向覆盖审查规则"),
  conflictEngine: z.object({
    primary: substantialText(20, 220, "主冲突发动机"),
    emotional: substantialText(20, 220, "情感发动机"),
    auxiliary: substantialText(20, 220, "辅助爽点发动机"),
    order: substantialText(20, 220, "秩序爽点发动机"),
  }),
  dialogueVoicePolicy: substantialText(30, 400, "人物声音策略"),
  visualPerformancePolicy: substantialText(30, 400, "表演与画面策略"),
  structuralDecisions: z.array(structuralAdaptationDecisionSchema),
  protectedCanon: z.array(nonEmptyText).min(5),
}).superRefine((value, context) => {
  const projectRuleCharacters = [
    value.projectCore,
    value.sourceLoyaltyRule,
    value.dramatizationRule,
    value.protagonistBranchDeletionGate,
    value.dialogueVoicePolicy,
    value.visualPerformancePolicy,
    ...Object.values(value.conflictEngine),
  ].reduce((sum, text) => sum + text.length, 0);
  if (projectRuleCharacters < 1800) {
    context.addIssue({ code: "custom", message: `改编策略项目总规则只有${projectRuleCharacters}字，至少1800字；必须讲清原著忠实边界、精彩化方法、支线删除门、冲突爽点、台词和画面执行` });
  }
  const seen = new Set<string>();
  for (const decision of value.structuralDecisions) {
    if (seen.has(decision.decisionId)) {
      context.addIssue({ code: "custom", message: `结构性改编决策编号重复：${decision.decisionId}` });
    }
    seen.add(decision.decisionId);
    const decisionCharacters = recursiveTextLength(decision);
    if (decisionCharacters < 450) {
      context.addIssue({ code: "custom", message: `${decision.decisionId} 完整结构改动说明只有${decisionCharacters}字，至少450字；必须写清原著基线、具体改法、戏剧收益、人物保护、连续性代价和补缝` });
    }
  }
});

const hybridSeasonAnchorData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  oneSentenceStoryCore: substantialText(40, 100, "一句话故事核心"),
  fullSeasonStorySkeleton: substantialText(5000, 10000, "EP01–100完整季故事骨架"),
  seasonCoreConflict: substantialText(40, 360, "全季核心矛盾"),
  protagonists: z.array(z.object({
    name: z.enum(["张煜", "沈酥月"]),
    externalGoal: substantialText(15, 180, "主角外部目标"),
    internalArc: substantialText(25, 260, "主角内部人物弧"),
    dialogueVoice: substantialText(20, 220, "主角台词声音"),
  })).length(2),
  relationshipDestinies: z.array(z.object({
    character: nonEmptyText, level: z.enum(["主角", "核心对手", "阶段对手", "有效配角", "旧线退场", "固定宠物"]),
    relationToProtagonists: substantialText(15, 180, "人物关系"),
    stageFunction: substantialText(15, 180, "阶段作用"),
    destiny: substantialText(15, 180, "本季命运"),
  })).min(8),
  mediumArcs: z.array(z.object({
    title: nonEmptyText, episodeStart: z.number().int().min(1).max(100), episodeEnd: z.number().int().min(1).max(100),
    sourceChapterStart: z.number().int().min(1).max(959),
    sourceChapterEnd: z.number().int().min(1).max(959),
    sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
    story: substantialText(300, 650, "中程故事弧"),
    externalTurn: substantialText(20, 180, "外部转折"), internalTurn: substantialText(20, 180, "内部转折"),
  }).superRefine((arc, context) => {
    if (arc.sourceChapterStart > arc.sourceChapterEnd) {
      context.addIssue({ code: "custom", message: `${arc.title} 的原文章节范围倒置` });
    }
    const sourceEventChapters = arc.sourceEventIds.map((id) => Number(id.slice(4, 8)));
    if (sourceEventChapters.some((chapter) => chapter < arc.sourceChapterStart || chapter > arc.sourceChapterEnd)) {
      context.addIssue({ code: "custom", message: `${arc.title} 的原文事件编号超出声明的第${arc.sourceChapterStart}–${arc.sourceChapterEnd}章` });
    }
  })).min(8).max(12),
  unitBriefs: z.array(z.object({
    unitId: z.string().regex(/^U(?:0[1-9]|1[0-3])$/), episodeStart: z.number().int().min(36).max(96), episodeEnd: z.number().int().min(40).max(100),
    macroEventIds: z.array(nonEmptyText).min(1),
    coreConflictId: nonEmptyText,
    unitSynopsis: substantialText(500, 1000, "五集完整故事"),
    storyCore: substantialText(40, 220, "单元故事核心"), coreConflict: substantialText(60, 260, "单元核心冲突"),
    emotionalHook: substantialText(15, 160, "单元情感钩子"), sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
    entryState: substantialText(15, 180, "单元入口"), exitState: substantialText(15, 180, "单元出口"),
    secondaryEventLines: z.array(z.object({
      sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
      dramaticFunction: z.enum(["countermove", "information_reveal", "relationship_pressure", "resource_reversal", "false_victory", "cost", "handoff_seed"]),
      setup: substantialText(12, 180, "次级事件铺设"),
      pressureAction: substantialText(12, 200, "次级事件施压动作"),
      payoff: substantialText(12, 200, "次级事件兑现"),
      stateChange: substantialText(12, 200, "次级事件状态改变"),
    })).min(2).max(4),
    characterActionChains: z.array(z.object({
      character: nonEmptyText,
      sourceBasis: z.array(nonEmptyText).min(1),
      activeEpisodes: z.array(z.number().int().min(36).max(100)).min(2).max(5),
      entryCause: substantialText(12, 180, "人物入场因果"),
      characterWant: substantialText(8, 160, "人物当前欲望"),
      activeActions: z.array(substantialText(10, 180, "人物连续行动")).min(2).max(5),
      mainlineChange: substantialText(15, 220, "人物对主线的改变"),
      exitOrHandoff: substantialText(12, 180, "人物退场或交接"),
    })).min(1).max(4),
    episodeProgression: z.array(z.object({
      episode: z.number().int().min(36).max(100),
      sourceChapterStart: z.number().int().min(1).max(959).optional(),
      sourceChapterEnd: z.number().int().min(1).max(959).optional(),
      chapterDensityMode: z.enum(["climax_single", "fast_conflict", "standard", "slow_build"]).optional(),
      chapterDensityReason: substantialText(12, 180, "章节密度理由").optional(),
      sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
      protagonistPresence: z.object({
        protagonists: z.array(z.enum(["张煜", "沈酥月"])).min(1).max(2),
        currentTimelineVisibleAction: substantialText(15, 220, "单集主角当前时空可见行动"),
        actionReactionChain: substantialText(25, 300, "单集主角有效行动反应链"),
        plotEffect: substantialText(15, 220, "单集主角行动剧情后果"),
      }),
      sourceTreatmentLedger: z.array(z.object({
        sourceEventId: z.string().regex(/^SE-C\d{4}-\d{3}$/),
        treatment: z.enum(["preserve_full", "compress_in_place", "merge_same_ownership", "approved_rewrite", "approved_omit"]),
        fidelityScore: z.number().int().min(-4).max(13),
        originalActor: nonEmptyText,
        preservedMotivationActionResult: substantialText(20, 260, "原人物动机行动结果保护"),
        approvalDecisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/).nullable(),
      })).min(1),
      previousHookPayoff: substantialText(12, 160, "上集钩子兑现"),
      goal: substantialText(10, 160, "本集目标"),
      pressureAction: substantialText(12, 180, "本集施压或反动作"),
      turnOrNewLeverage: substantialText(12, 180, "本集转向或新筹码"),
      emotionalTurn: substantialText(12, 160, "本集情绪转变"),
      stateChange: substantialText(15, 200, "本集不可逆状态改变"),
      endHook: z.object({
        visibleActionOrObject: substantialText(8, 140, "集末可见动作或物件"),
        resultCausesNext: substantialText(12, 180, "结果如何迫使下集发生"),
      }),
    })).length(5),
    unitHandoff: z.object({
      closureProof: substantialText(15, 200, "第五集结清证据"),
      nextPersonOrEvent: substantialText(8, 160, "下一人物或事件"),
      ignitionMechanism: substantialText(15, 220, "下一单元点火机制"),
      placementEpisode: z.number().int().min(40).max(100),
      payoffDeadline: z.enum(["same_episode_end", "next_episode_first_5_seconds"]),
    }),
  }).superRefine((unit, context) => {
    if (unit.episodeProgression.some((episode, index) => episode.episode !== unit.episodeStart + index)) {
      context.addIssue({ code: "custom", message: `${unit.unitId} 五条逐集递进必须连续对应本单元集数` });
    }
    if (unit.unitHandoff.placementEpisode !== unit.episodeEnd) {
      context.addIssue({ code: "custom", message: `${unit.unitId} 下一单元人物或事件必须在第五集放入，不得用“随后/第二天”硬切` });
    }
    for (const episode of unit.episodeProgression) {
      if (episode.episode <= 60) continue;
      if (episode.sourceChapterStart == null || episode.sourceChapterEnd == null || !episode.chapterDensityMode || !episode.chapterDensityReason) {
        context.addIssue({ code: "custom", message: `EP${episode.episode} 必须声明原著章节范围、密度模式和剧情理由` });
        continue;
      }
      const chapterCount = episode.sourceChapterEnd - episode.sourceChapterStart + 1;
      if (chapterCount < 1) context.addIssue({ code: "custom", message: `EP${episode.episode} 原著章节范围倒置` });
      if (chapterCount > 4) context.addIssue({ code: "custom", message: `EP${episode.episode} 合并${chapterCount}章原著，超过单集4章硬上限` });
      const ledgerIds = episode.sourceTreatmentLedger.map((item) => item.sourceEventId);
      if (new Set(ledgerIds).size !== ledgerIds.length || episode.sourceEventIds.some((id) => !ledgerIds.includes(id)) || ledgerIds.some((id) => !episode.sourceEventIds.includes(id))) {
        context.addIssue({ code: "custom", message: `EP${episode.episode} 原著事件处理账本必须与sourceEventIds一一对应` });
      }
      for (const item of episode.sourceTreatmentLedger) {
        const requiresApproval = ["approved_rewrite", "approved_omit"].includes(item.treatment);
        if (requiresApproval !== Boolean(item.approvalDecisionId)) {
          context.addIssue({ code: "custom", message: `EP${episode.episode} ${item.sourceEventId} 改写/删除必须绑定批准决定` });
        }
      }
    }
    const declaredSourceIds = new Set(unit.sourceEventIds);
    const usedSourceIds = new Set([
      ...unit.secondaryEventLines.flatMap((line) => line.sourceEventIds),
      ...unit.episodeProgression.flatMap((episode) => episode.sourceEventIds),
    ]);
    if ([...declaredSourceIds].some((eventId) => !usedSourceIds.has(eventId))) {
      context.addIssue({ code: "custom", message: `${unit.unitId} 声明的原文事件没有全部进入五集递进或次级事件线` });
    }
    for (const chain of unit.characterActionChains) {
      if (chain.activeEpisodes.some((episode) => episode < unit.episodeStart || episode > unit.episodeEnd)) {
        context.addIssue({ code: "custom", message: `${unit.unitId} 人物 ${chain.character} 的行动集数越出单元` });
      }
    }
  })).length(13),
  expectationResets: z.array(z.object({
    nearEpisode: z.number().int().min(41).max(100), establishedExpectation: substantialText(15, 180, "已建预期"),
    breakAction: substantialText(15, 180, "打破动作"), strongerExpectation: substantialText(15, 180, "更强新预期"),
    sourceSupport: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  })).length(3),
  commercialClimaxes: z.array(z.object({ nearEpisode: z.union([z.literal(50), z.literal(70), z.literal(90), z.literal(100)]), payoff: substantialText(25, 220, "商业高潮") })).length(4),
  curves: z.object({
    emotion: z.array(z.number().int().min(0).max(10)).length(10),
    resources: z.array(z.number().int().min(0).max(10)).length(10),
    ability: z.array(z.number().int().min(0).max(10)).length(10),
    relationship: z.array(z.number().int().min(0).max(10)).length(10),
    foreshadowing: z.array(z.number().int().min(0).max(10)).length(10),
  }),
  sourceMacroEventDisposition: z.array(z.object({
    macroEventId: nonEmptyText,
    decision: z.enum(["preserve_full", "compress_in_place", "merge_same_ownership", "approved_rewrite", "approved_omit"]),
    assignedUnitId: z.string().regex(/^U(?:0[1-9]|1[0-3])$/).nullable(),
    retainedFunction: substantialText(8, 160, "保留功能"), reason: substantialText(12, 220, "具体处置理由"),
    approvalDecisionId: z.string().regex(/^SAD-U\d{2}-\d{2}$/).nullable(),
  }).superRefine((item, context) => {
    const requiresApproval = ["approved_rewrite", "approved_omit"].includes(item.decision);
    if (requiresApproval !== Boolean(item.approvalDecisionId)) {
      context.addIssue({ code: "custom", message: `${item.macroEventId} 改写/删除必须绑定用户批准，普通保留/压缩不得伪挂批准` });
    }
    if (item.decision === "approved_omit" && item.assignedUnitId !== null) {
      context.addIssue({ code: "custom", message: `${item.macroEventId} 已批准删除时不得伪造分配单元` });
    }
    if (item.decision !== "approved_omit" && item.assignedUnitId === null) {
      context.addIssue({ code: "custom", message: `${item.macroEventId} 未删除事件必须分配到单元` });
    }
  })).min(20),
  ep01To60State: substantialText(300, 1200, "EP01–60已演状态"),
  ep61Entry: substantialText(120, 600, "EP61唯一入口"),
  endingDesign: substantialText(500, 900, "EP100结局动作链"),
}).strict().superRefine((value, context) => {
  if (value.unitBriefs.some((unit, index) => unit.episodeStart !== 36 + index * 5 || unit.episodeEnd !== 40 + index * 5)) {
    context.addIssue({ code: "custom", message: "13个五集单元简案必须连续覆盖EP36–100" });
  }
  const sortedArcs = [...value.mediumArcs].sort((a, b) => a.episodeStart - b.episodeStart);
  if (sortedArcs[0]?.episodeStart !== 1 || sortedArcs.at(-1)?.episodeEnd !== 100 || sortedArcs.some((arc, index) => index > 0 && arc.episodeStart !== sortedArcs[index - 1].episodeEnd + 1)) {
    context.addIssue({ code: "custom", message: "中程故事弧必须无缝覆盖EP01–100" });
  }
  const arcCharacters = value.mediumArcs.reduce((sum, arc) => sum + arc.story.length, 0);
  if (arcCharacters < 3600) {
    context.addIssue({ code: "custom", message: `整季中程故事弧正文合计只有${arcCharacters}字，至少3600字；必须支撑完整EP01–100，不能用十段简介冒充全季骨架` });
  }
  const relationshipCharacters = value.relationshipDestinies.reduce((sum, item) =>
    sum + item.relationToProtagonists.length + item.stageFunction.length + item.destiny.length, 0);
  if (relationshipCharacters < 1600) {
    context.addIssue({ code: "custom", message: `人物关系与命运说明合计只有${relationshipCharacters}字，至少1600字；必须让人看懂人物是谁、怎样推动主角和最后去哪` });
  }
  const unitCharacters = value.unitBriefs.reduce((sum, unit) =>
    sum + recursiveTextLength(unit), 0);
  if (unitCharacters < 13000) {
    context.addIssue({ code: "custom", message: `13个五集单元骨架合计只有${unitCharacters}字，至少13000字；必须保留完整五集故事、原文事件载荷、人物行动链、逐集情绪转变和结清接力，不得用一句任务摘要代替` });
  }
  if (!/湾鳄|毒肉/u.test(value.ep61Entry) || !/温水|火山|硫磺|水洞/u.test(value.ep61Entry)) {
    context.addIssue({ code: "custom", message: "EP61入口必须先兑现湾鳄首领吞毒肉，并由低温生存异常直接点燃火山、温水洞或硫磺线" });
  }
});

const architectureReviewData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  reviewerIndependence: z.literal("independent-red-team-no-authoring"),
  reviewedArtifacts: z.object({
    adaptationStrategyArtifactId: nonEmptyText,
    storyKernelArtifactId: nonEmptyText,
    conflictArchitectureArtifactId: nonEmptyText,
    seasonPlanArtifactId: nonEmptyText,
  }),
  verdict: z.enum(["pass", "revise", "block"]),
  executiveConclusion: substantialText(120, 1200, "骨架审稿总评"),
  standardAudits: z.array(z.object({
    auditId: z.string().regex(/^AR-[A-Z0-9-]+$/),
    dimension: z.enum([
      "story-core", "source-evidence", "ep01-60-continuity", "conflict-causality",
      "character-arcs", "cast-and-antagonists", "emotion-and-expectation",
      "macro-event-allocation", "unit-handoffs", "ending-payoff",
      "production-and-compliance", "completeness-and-contract",
    ]),
    requirement: substantialText(12, 300, "审稿标准"),
    evidence: z.array(z.object({
      source: z.enum(["source", "approved-script", "canon", "story-kernel", "conflict-architecture", "season-plan", "standard"]),
      ref: nonEmptyText,
      finding: substantialText(12, 500, "审稿证据"),
    })).min(1),
    verdict: z.enum(["pass", "major", "block"]),
    issueId: z.string().regex(/^ISS-ARCH-[A-Z0-9-]+$/).nullable(),
  })).min(12),
  issues: z.array(z.object({
    issueId: z.string().regex(/^ISS-ARCH-[A-Z0-9-]+$/),
    severity: z.enum(["major", "block"]),
    rootLayer: z.enum(["adaptation-strategy", "story-kernel", "conflict-architecture", "season-plan", "upstream-evidence"]),
    standard: substantialText(12, 300, "违反标准"),
    evidenceRefs: z.array(nonEmptyText).min(2),
    problem: substantialText(30, 700, "结构问题"),
    downstreamRisk: substantialText(20, 500, "下游风险"),
    minimumRevision: substantialText(25, 700, "最小返修要求"),
    preserve: z.array(nonEmptyText).min(1),
  })),
  sourceCoverageAudit: z.object({
    macroEventIdsChecked: z.array(nonEmptyText).min(1),
    missingOrDistorted: z.array(nonEmptyText),
    protagonistPresenceGaps: z.array(z.number().int().min(61).max(100)),
    actorOwnershipViolations: z.array(nonEmptyText),
    unapprovedRewriteOrOmissionIds: z.array(nonEmptyText),
    conclusion: substantialText(30, 600, "原著覆盖结论"),
  }),
  historicalContinuityAudit: z.object({
    approvedEpisodeRange: z.literal("EP01-60"),
    obligationsChecked: z.array(nonEmptyText).min(1),
    conflicts: z.array(nonEmptyText),
    conclusion: substantialText(30, 600, "已演连续性结论"),
  }),
  downstreamGate: z.object({
    unitOutliningAllowed: z.boolean(),
    requiredRevisionLayers: z.array(z.enum(["adaptation-strategy", "story-kernel", "conflict-architecture", "season-plan", "upstream-evidence"])),
    reason: substantialText(20, 500, "下游门禁理由"),
  }),
}).strict().superRefine((value, context) => {
  const issueIds = new Set(value.issues.map((issue) => issue.issueId));
  for (const audit of value.standardAudits) {
    if (audit.verdict === "pass" && audit.issueId !== null) context.addIssue({ code: "custom", message: `${audit.auditId} 已通过，不得绑定问题编号` });
    if (audit.verdict !== "pass" && (!audit.issueId || !issueIds.has(audit.issueId))) context.addIssue({ code: "custom", message: `${audit.auditId} 未通过时必须绑定真实骨架问题` });
  }
  const hasBlockingIssue = value.issues.length > 0 || value.standardAudits.some((audit) => audit.verdict !== "pass");
  if (value.verdict === "pass" && hasBlockingIssue) context.addIssue({ code: "custom", message: "存在 major/block 问题时骨架专项审稿不得通过" });
  if (value.verdict !== "pass" && !hasBlockingIssue) context.addIssue({ code: "custom", message: "骨架专项审稿不通过时必须提交证据化问题" });
  if (value.downstreamGate.unitOutliningAllowed !== (value.verdict === "pass")) context.addIssue({ code: "custom", message: "五集单元门禁必须与骨架审稿结论一致" });
  if (value.verdict === "pass" && (value.sourceCoverageAudit.missingOrDistorted.length > 0 || value.sourceCoverageAudit.protagonistPresenceGaps.length > 0 || value.sourceCoverageAudit.actorOwnershipViolations.length > 0 || value.sourceCoverageAudit.unapprovedRewriteOrOmissionIds.length > 0)) {
    context.addIssue({ code: "custom", message: "原著反向覆盖、主角逐集出场、人物行动归属或改写审批仍有缺口时不得通过骨架审稿" });
  }
  if (value.verdict === "pass" && value.downstreamGate.requiredRevisionLayers.length > 0) context.addIssue({ code: "custom", message: "审稿通过时不得保留待返修层级" });
  if (value.verdict !== "pass" && value.downstreamGate.requiredRevisionLayers.length === 0) context.addIssue({ code: "custom", message: "审稿不通过时必须指出返修层级" });
});

const unitOutlineData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  unitId: z.string().regex(/^U(?:0[6-9]|1[0-3])$/),
  batchStart: z.number().int().min(61).max(96),
  batchEnd: z.number().int().min(65).max(100),
  unitStory: substantialText(1000, 1800, "五集单元完整故事"),
  storyCore: substantialText(20, 180, "五集故事核心"),
  coreConflict: substantialText(25, 220, "五集核心冲突"),
  emotionalHook: substantialText(20, 180, "五集情感钩子"),
  protagonistDilemma: substantialText(20, 180, "主角两难"),
  opponent: z.object({
    name: nonEmptyText,
    contraryDesire: substantialText(12, 160, "对手反向欲望"),
    pressureActions: z.array(substantialText(8, 140, "逐集施压动作")).length(5),
  }),
  supportingCharacters: z.array(z.object({
    name: nonEmptyText,
    desire: substantialText(6, 100, "配角欲望"),
    activeAction: substantialText(8, 140, "配角主动行动"),
    positionChange: substantialText(8, 140, "配角立场变化"),
  })).min(1),
  humanMainlineInteraction: z.object({
    character: nonEmptyText,
    role: z.enum(["human_opponent", "human_support", "human_rival", "human_information"]),
    sourceBasis: substantialText(12, 220, "人类角色原著依据"),
    collisionMode: z.enum(["direct_scene", "causal_attack_on_assets", "rule_or_information_intervention", "setup_payoff_chain"]),
    activeEpisodes: z.array(z.number().int().min(61).max(100)).min(1).max(5),
    interactionWithProtagonists: substantialText(20, 240, "与双主角的直接或因果互动"),
    activeAction: substantialText(20, 240, "人类角色主动行动"),
    mainlineChange: substantialText(20, 240, "人类角色造成的主线变化"),
    removalCounterfactual: substantialText(20, 240, "删除反事实"),
  }).nullable(),
  escalatingPayoffs: z.array(z.object({
    suppression: substantialText(8, 140, "压制"),
    misjudgment: substantialText(8, 140, "误判"),
    counterMove: substantialText(8, 160, "翻筹码"),
    visibleReaction: substantialText(8, 160, "可见反应"),
    cost: substantialText(4, 120, "代价"),
  })).length(3),
  fiveBeatSpine: z.object({
    ignition: substantialText(15, 160, "点燃"),
    pressure: substantialText(15, 160, "加压"),
    turn: substantialText(15, 160, "转向"),
    costOrFalseWin: substantialText(15, 160, "代价或假胜"),
    climaxPayoff: substantialText(15, 180, "高潮兑现"),
  }),
  entryState: substantialText(20, 220, "单元入口"),
  exitState: substantialText(20, 220, "单元出口"),
  nextUnitObligation: substantialText(20, 220, "下一单元具体承接"),
  allocatedSourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  conflictRelay: z.object({
    macroEventId: nonEmptyText,
    coreConflictId: nonEmptyText,
    startEpisode: z.number().int().min(56).max(100),
    deadlineEpisode: z.number().int().min(61).max(100),
    closureProof: substantialText(15, 220, "冲突结清证据"),
    nextConflictId: nonEmptyText,
    nextConflictSeed: substantialText(10, 180, "下一冲突种子"),
    ignitionMechanism: substantialText(15, 240, "冲突点火机制"),
    handoffEpisode: z.number().int().min(61).max(100),
  }),
  audienceEmotionRide: z.array(z.object({
    episode: z.number().int().min(61).max(100),
    coreEmotion: substantialText(2, 60, "核心情绪"),
    auxiliaryEmotion: substantialText(2, 60, "辅助情绪"),
    expectationBuilt: substantialText(8, 160, "建立预期"),
    pressureAmplified: substantialText(8, 180, "放大压力"),
    expectationBreak: substantialText(8, 180, "超预期变化"),
    visiblePayoff: substantialText(8, 180, "可见兑现"),
  })).length(5),
  episodes: z.array(hybridEpisodeCardSchema).length(5),
  structuralDecisions: z.array(structuralAdaptationDecisionSchema),
}).superRefine((value, context) => {
  if (value.batchEnd - value.batchStart !== 4 || value.episodes.some((item, index) => item.episode !== value.batchStart + index)) {
    context.addIssue({ code: "custom", message: "五集单元必须连续，且恰好包含五张420–700字集纲" });
  }
  if (value.batchStart !== 61 + (Number(value.unitId.slice(1)) - 6) * 5) {
    context.addIssue({ code: "custom", message: `${value.unitId} 与集数范围不匹配` });
  }
  const episodeOutlineCharacters = value.episodes.reduce((sum, episode) => sum + episode.outline.length, 0);
  if (episodeOutlineCharacters < 2100) {
    context.addIssue({ code: "custom", message: `${value.unitId} 五张人读集纲合计只有${episodeOutlineCharacters}字，至少2100字；每集应为420–700字的完整事件而非压缩摘要` });
  }
  {
    const interaction = value.humanMainlineInteraction;
    if (interaction) {
      const forbiddenFillers = new Set(["张煜", "沈酥月", "小肥", "阿花", "阿珍", "仙人掌", "湾鳄", "湾鳄首领", "豺群", "狼群"]);
      if ([...forbiddenFillers].some((name) => interaction.character === name || interaction.character.startsWith(`${name}与`))) {
        context.addIssue({ code: "custom", message: `${value.unitId} humanMainlineInteraction 不能由双主角、三宠、阶段动物或自然威胁充当` });
      }
      const active = new Set(interaction.activeEpisodes);
      if (active.size !== interaction.activeEpisodes.length || interaction.activeEpisodes.some((episode) => episode < value.batchStart || episode > value.batchEnd)) {
        context.addIssue({ code: "custom", message: `${value.unitId} 人类角色行动集号不得重复或越界` });
      }
    }
  }
  const conflictLife = value.conflictRelay.deadlineEpisode - value.conflictRelay.startEpisode + 1;
  if (conflictLife > 5) context.addIssue({ code: "custom", message: `${value.unitId} 具体冲突跨越${conflictLife}集，超过3–5集闭环上限；宏事件可继续，但必须切换新冲突` });
  if (value.conflictRelay.handoffEpisode < value.batchStart || value.conflictRelay.handoffEpisode > value.batchEnd) {
    context.addIssue({ code: "custom", message: `${value.unitId} 必须在本单元内由结清结果点燃下一冲突` });
  }
});

const crossUnitReviewData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  reviewedUnitIds: z.array(z.string().regex(/^U(?:0[6-9]|1[0-3])$/)).min(1).max(3),
  reviewSummary: substantialText(120, 500, "跨单元监督总结"),
  causalityAudit: substantialText(120, 600, "跨单元因果审计"),
  continuityAudit: substantialText(120, 600, "人物物资连续性审计"),
  sourceCoverageAudit: substantialText(120, 600, "原著事件覆盖审计"),
  antagonistAudit: substantialText(120, 600, "对手与配角行动审计"),
  repetitionAudit: substantialText(120, 600, "重复结构指纹审计"),
  nextAction: substantialText(80, 320, "监督后的下一步"),
  seamChecks: z.array(z.object({
    fromUnit: nonEmptyText, toUnit: nonEmptyText,
    causalHandoff: substantialText(15, 220, "因果交接"),
    continuityProblems: z.array(nonEmptyText),
    verdict: z.enum(["pass", "revise", "block"]),
  })),
  repeatedFingerprintFindings: z.array(z.object({
    episodes: z.array(z.number().int().min(41).max(100)).min(2),
    matchingFields: z.array(nonEmptyText).min(4),
    recommendation: substantialText(15, 220, "重复结构重构建议"),
  })),
  sourceCoverageProblems: z.array(nonEmptyText),
  antagonistContinuityProblems: z.array(nonEmptyText),
  protagonistPresenceProblems: z.array(nonEmptyText),
  actorOwnershipProblems: z.array(nonEmptyText),
  unapprovedRewriteOrOmissionProblems: z.array(nonEmptyText),
  verdict: z.enum(["pass", "revise", "block"]),
}).superRefine((value, context) => {
  const auditCharacters = value.reviewSummary.length + value.causalityAudit.length + value.continuityAudit.length +
    value.sourceCoverageAudit.length + value.antagonistAudit.length + value.repetitionAudit.length + value.nextAction.length;
  if (auditCharacters < 800) {
    context.addIssue({ code: "custom", message: `跨单元监督正文只有${auditCharacters}字，至少800字；必须给出因果、连续性、原著覆盖、对手行动、重复结构和下一步的具体证据` });
  }
  if (value.verdict === "pass" && [value.sourceCoverageProblems, value.antagonistContinuityProblems, value.protagonistPresenceProblems, value.actorOwnershipProblems, value.unapprovedRewriteOrOmissionProblems].some((items) => items.length > 0)) {
    context.addIssue({ code: "custom", message: "跨单元仍有原著覆盖、人物行动归属、主角出场或审批缺口时不得pass" });
  }
});

const singleEpisodeScriptData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  episode: z.number().int().min(61).max(100),
  targetSeconds: z.number().int().min(60).max(115),
  estimatedSeconds: z.number().int().min(1).max(300),
  cleanTextPath: nonEmptyText,
  cleanTextSha256: z.string().regex(/^[a-f\d]{64}$/),
  sourceChapterStart: z.number().int().min(1).max(959),
  sourceChapterEnd: z.number().int().min(1).max(959),
  sourceEventIds: z.array(z.string().regex(/^SE-C\d{4}-\d{3}$/)).min(1),
  protagonistsPresent: z.array(z.enum(["张煜", "沈酥月"])).min(1).max(2),
  protagonistActionReactionChain: substantialText(25, 300, "剧本主角有效行动反应链"),
  protagonistPlotEffect: substantialText(15, 220, "剧本主角行动剧情后果"),
  previousEpisodeSha256: z.string().regex(/^[a-f\d]{64}$/).nullable(),
  unitOutlineSha256: z.string().regex(/^[a-f\d]{64}$/),
  scenePlanSha256: z.string().regex(/^[a-f\d]{64}$/),
  adaptationDecisionIds: z.array(z.string().regex(/^SAD-U\d{2}-\d{2}$/)),
  dialogueSourceAudit: z.array(z.object({
    speaker: nonEmptyText,
    scriptLine: nonEmptyText,
    mode: z.enum(["exact", "light_edit", "adapted", "new_bridge"]),
    sourceChapter: z.number().int().min(1).max(959).nullable(),
    sourceSpanId: z.string().nullable(),
    sourceLine: z.string().nullable(),
    changeReason: z.string().nullable(),
  })).min(1),
  revisionAudit: z.object({
    sourceArtifactId: z.string().uuid(),
    fixedIssueIds: z.array(z.string().regex(/^ISS-[A-Z0-9-]+$/)),
    unchangedExact: z.boolean(),
    changeLog: z.array(z.object({
      issueId: z.string().regex(/^ISS-[A-Z0-9-]+$/),
      sceneRef: nonEmptyText,
      before: nonEmptyText,
      after: nonEmptyText,
    })),
  }).optional(),
}).superRefine((value, context) => {
  const chapterCount = value.sourceChapterEnd - value.sourceChapterStart + 1;
  if (chapterCount < 1) context.addIssue({ code: "custom", message: `EP${value.episode} 原著章节范围倒置` });
  if (chapterCount > 4) context.addIssue({ code: "custom", message: `EP${value.episode} 剧本覆盖${chapterCount}章原著，超过单集4章硬上限` });
});

const hybridScriptBatchData = z.object({
  contractRevision: z.literal("toonflow-hybrid-v3"),
  batchStart: z.number().int().min(61).max(96),
  batchEnd: z.number().int().min(65).max(100),
  unitId: z.string().regex(/^U(?:0[6-9]|1[0-3])$/),
  unitOutlineArtifactId: z.string().uuid(),
  scripts: z.array(singleEpisodeScriptData).length(5),
  assembly: z.literal("deterministic-from-five-immutable-episode-scripts"),
}).superRefine((value, context) => {
  if (value.batchEnd - value.batchStart !== 4 || value.scripts.some((item, index) => item.episode !== value.batchStart + index)) {
    context.addIssue({ code: "custom", message: "V3剧本批次必须由连续五个不可变单集剧本确定性组装" });
  }
  for (let index = 1; index < value.scripts.length; index += 1) {
    if (value.scripts[index].previousEpisodeSha256 !== value.scripts[index - 1].cleanTextSha256) {
      context.addIssue({ code: "custom", message: `EP${value.scripts[index].episode} 未依赖前一集最新TXT校验和` });
    }
  }
});

const shotBreakdownData = z.object({
  batchStart: z.number().int().min(1).max(999),
  batchEnd: z.number().int().min(1).max(999),
  breakdownMode: z.enum(["15s", "30s"]).default("15s"),
  secondsPerShot: z.union([z.literal(15), z.literal(30)]).default(15),
  episodes: z.array(z.object({
    episode: z.number().int().min(1).max(999),
    targetSeconds: z.number().int().positive(),
    shotCount: z.number().int().min(1),
    cleanTextPath: z.string().min(1),
  })).min(1).max(5),
}).superRefine((value, context) => {
  if (value.batchEnd - value.batchStart !== value.episodes.length - 1 || value.episodes.some((item, index) => item.episode !== value.batchStart + index)) {
    context.addIssue({ code: "custom", message: "拆镜批次必须连续覆盖本次声明的1–5集" });
  }
  if ((value.breakdownMode === "15s" && value.secondsPerShot !== 15) ||
      (value.breakdownMode === "30s" && value.secondsPerShot !== 30)) {
    context.addIssue({ code: "custom", message: "拆镜模式与单条时长不一致" });
  }
  if (value.breakdownMode === "15s" && value.episodes.some((item) => item.shotCount !== 6)) {
    context.addIssue({ code: "custom", message: "15秒拆镜每集必须包含6个shot" });
  }
});

const sourceScopeProposalData = z.object({
  contractRevision: z.literal("dramaflow-season-v4"),
  discoveryRange: z.object({ start: z.number().int().min(1), end: z.number().int().min(1) }),
  excludedRanges: z.array(z.object({ start: z.number().int().min(1), end: z.number().int().min(1) })),
  parsedChapterCount: z.number().int().min(1),
  targetEpisodes: z.number().int().min(1),
  targetEpisodeSeconds: z.number().int().positive(),
  capacityContract: z.object({
    scenesPerEpisode: z.tuple([z.literal(2), z.literal(4)]),
    causalBeatsPerEpisode: z.tuple([z.literal(5), z.literal(8)]),
    requiresTurn: z.literal(true),
    requiresCostlyChoice: z.literal(true),
    requiresResultHook: z.literal(true),
  }),
  chapterCards: z.array(z.object({
    chapter: z.number().int().min(1), title: nonEmptyText,
    eventCount: z.number().int().nonnegative(),
    mainlineWeight: z.number().min(0).max(10),
    conflictCapacity: z.number().min(0),
    characters: z.array(nonEmptyText), hooks: z.array(nonEmptyText),
  })).min(1),
  macroEvents: z.array(z.object({
    id: nonEmptyText, title: nonEmptyText,
    chapterStart: z.number().int().min(1), chapterEnd: z.number().int().min(1),
    conflictCapacityEpisodes: z.number().positive(),
    closureStrength: z.number().min(0).max(10),
    mainline: z.boolean(), characters: z.array(nonEmptyText).min(1), openHooks: z.array(nonEmptyText),
  })).min(3),
  endpointCandidates: z.array(z.object({
    id: z.enum(["conservative", "balanced", "expansive"]),
    label: nonEmptyText,
    endChapter: z.number().int().min(1),
    estimatedEpisodes: z.number().min(1),
    capacityFit: z.number().min(0).max(100),
    conflictClosure: z.number().min(0).max(100),
    characterArcClosure: z.number().min(0).max(100),
    unresolvedHookRisk: z.number().min(0).max(100),
    ensembleContinuity: z.number().min(0).max(100),
    productionFeasibility: z.number().min(0).max(100),
    evidence: z.array(nonEmptyText).min(2),
    openObligations: z.array(nonEmptyText),
    excludedAfterEndpoint: z.array(nonEmptyText),
  })).length(3),
  recommendationId: z.enum(["conservative", "balanced", "expansive"]),
  approvalRequired: z.literal(true),
}).superRefine((value, context) => {
  if (value.discoveryRange.start > value.discoveryRange.end || value.discoveryRange.end > value.parsedChapterCount) {
    context.addIssue({ code: "custom", message: "发现范围无效" });
  }
  if (new Set(value.endpointCandidates.map((item) => item.id)).size !== 3) {
    context.addIssue({ code: "custom", message: "必须提交保守、平衡、进取三个不同候选" });
  }
  for (const candidate of value.endpointCandidates) {
    if (candidate.endChapter < value.discoveryRange.start || candidate.endChapter > value.discoveryRange.end) {
      context.addIssue({ code: "custom", message: `${candidate.label}结束章越出发现范围` });
    }
  }
  if (value.chapterCards.some((item) => item.chapter < value.discoveryRange.start || item.chapter > value.discoveryRange.end)) {
    context.addIssue({ code: "custom", message: "章节卡包含被排除章段" });
  }
});

const v4Evidence = z.object({
  chapter: z.number().int().min(221).max(959),
  quote: z.string().trim().min(2).max(120),
}).passthrough();

const v4Hook = z.object({
  hookId: nonEmptyText,
  sourceSetupChapter: z.number().int().min(221).max(959),
  sourcePayoffChapter: z.number().int().min(221).max(959).nullable(),
  dramaSetup: z.object({ episode: z.number().int().min(1).max(100), scene: nonEmptyText }),
  reminders: z.array(z.object({ episode: z.number().int().min(1).max(100), scene: nonEmptyText })),
  plannedPayoff: z.object({ episode: z.number().int().min(1).max(100), scene: nonEmptyText }).nullable(),
  actualPayoff: z.object({ episode: z.number().int().min(1).max(100), scene: nonEmptyText }).nullable(),
  status: z.enum(["planned", "active", "paid", "open_declared"]),
  overdueReason: z.string().nullable(),
}).passthrough();

const v4EventGraphData = z.object({
  contractRevision: z.literal("dramaflow-season-v4"),
  sourceRange: z.object({ start: z.number().int().min(221), end: z.number().int().min(221).max(959) }),
  events: z.array(z.object({
    eventId: nonEmptyText,
    chapterStart: z.number().int().min(221).max(959),
    chapterEnd: z.number().int().min(221).max(959),
    characters: z.array(nonEmptyText).min(1),
    event: substantialText(8, 1000, "原著事件"),
    line: z.enum(["mainline", "side"]),
    treatment: z.enum(["keep", "compress_in_place", "select", "delete"]),
    targetEpisodes: z.array(z.number().int().min(1).max(100)),
    targetScenes: z.array(nonEmptyText),
    evidence: z.array(v4Evidence).min(1),
  }).passthrough()).min(1),
  deletionLedger: z.array(z.object({
    eventId: nonEmptyText,
    evidence: z.array(v4Evidence).min(1),
    counterfactual: substantialText(8, 500, "删除反事实"),
    changesFateOrCoreIdentity: z.literal(false),
    userApprovalRequired: z.boolean(),
  }).passthrough()),
  hookLedger: z.array(v4Hook),
  mainlineCoverageComplete: z.literal(true),
  unassignedMainlineEventIds: z.array(nonEmptyText).length(0),
  transferredCharacterFunctions: z.array(nonEmptyText).length(0),
}).passthrough().superRefine((value, context) => {
  if (value.sourceRange.start > value.sourceRange.end) context.addIssue({ code: "custom", message: "正式事件图取材范围倒置" });
  for (const event of value.events) {
    if (event.chapterStart > event.chapterEnd || event.chapterStart < value.sourceRange.start || event.chapterEnd > value.sourceRange.end) {
      context.addIssue({ code: "custom", message: `${event.eventId}越出已批准连续取材范围` });
    }
    if (event.line === "mainline" && (event.treatment === "delete" || event.targetEpisodes.length === 0 || event.targetScenes.length === 0)) {
      context.addIssue({ code: "custom", message: `${event.eventId}主线事件未完整分配到目标集场` });
    }
  }
});

const v4Character = z.object({
  characterId: nonEmptyText, standardName: nonEmptyText, aliases: z.array(nonEmptyText),
  firstEvidence: v4Evidence, lastEvidence: v4Evidence,
  desire: nonEmptyText, fear: nonEmptyText, abilities: z.array(nonEmptyText), informationBoundary: z.array(nonEmptyText),
  speechSamples: z.array(v4Evidence).min(1), relationshipChanges: z.array(nonEmptyText),
  activeConflictArcs: z.array(nonEmptyText), entryExit: nonEmptyText, currentState: nonEmptyText,
}).passthrough();

const v4CanonData = z.object({
  contractRevision: z.literal("dramaflow-season-v4"),
  sourceRange: z.object({ start: z.number().int().min(221), end: z.number().int().min(221).max(959) }),
  characters: z.array(v4Character).min(1),
  relationships: z.array(z.object({ relationshipId: nonEmptyText, characterIds: z.array(nonEmptyText).min(2), changes: z.array(nonEmptyText) }).passthrough()),
  locations: z.array(z.object({ locationId: nonEmptyText, standardName: nonEmptyText, aliases: z.array(nonEmptyText), subspaces: z.array(nonEmptyText), evidence: z.array(v4Evidence).min(1) }).passthrough()).min(1),
  emotionalArcs: z.array(z.object({ characterId: nonEmptyText, wound: nonEmptyText, falseBelief: nonEmptyText, desire: nonEmptyText, trigger: nonEmptyText, pressureChoice: nonEmptyText, cost: nonEmptyText, newState: nonEmptyText }).passthrough()).min(1),
  hookLedger: z.array(v4Hook),
}).passthrough().superRefine((value, context) => {
  for (const [label, ids] of [["角色", value.characters.map((item) => item.characterId)], ["地点", value.locations.map((item) => item.locationId)]] as const) {
    if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", message: `${label}稳定ID重复` });
  }
});

const v4StrategyData = z.object({
  contractRevision: z.literal("dramaflow-season-v4"), sourceRange: z.object({ start: z.number().int().min(221), end: z.number().int().max(959) }),
  sourceLoyalty: substantialText(20, 2000, "原著忠实边界"), conflictEngine: substantialText(20, 2000, "冲突引擎"),
  payoffEngine: substantialText(20, 2000, "兑现引擎"), dialogueVoice: substantialText(20, 2000, "台词声音"),
  visualRules: z.array(nonEmptyText).min(3), actionGranularity: z.literal("director_detailed"),
}).passthrough();

const v4KernelData = z.object({
  contractRevision: z.literal("dramaflow-season-v4"), oneSentenceKernel: substantialText(20, 500, "一句话故事核"),
  acts: z.array(z.object({ act: z.number().int().min(1).max(4), beats: z.array(z.object({ beat: nonEmptyText, episodeStart: z.number().int().min(1).max(100), episodeEnd: z.number().int().min(1).max(100), emotionalTurn: nonEmptyText }).passthrough()).min(4) }).passthrough()).length(4),
}).passthrough();

const v4ConflictArc = z.object({
  arcId: nonEmptyText, scale: z.enum(["major", "secondary"]), episodeStart: z.number().int().min(1).max(100), episodeEnd: z.number().int().min(1).max(100),
  protagonistGoal: nonEmptyText, opponentId: nonEmptyText, opponentActions: z.array(nonEmptyText).min(1), supportingCharacterIds: z.array(nonEmptyText).min(1),
  causalBeats: z.array(nonEmptyText).min(3), turn: nonEmptyText, costlyChoice: nonEmptyText, closure: nonEmptyText, nextRelay: nonEmptyText,
}).passthrough().superRefine((value, context) => {
  const life = value.episodeEnd - value.episodeStart + 1;
  if (value.episodeStart > value.episodeEnd || (value.scale === "major" && (life < 3 || life > 5)) || (value.scale === "secondary" && (life < 1 || life > 2))) {
    context.addIssue({ code: "custom", message: `${value.arcId}冲突寿命不符合主要3–5集/次级1–2集` });
  }
});
const v4ConflictData = z.object({ contractRevision: z.literal("dramaflow-season-v4"), conflictArcs: z.array(v4ConflictArc).min(1), hookLedger: z.array(v4Hook) }).passthrough();

const v4EpisodeCard = z.object({
  episode: z.number().int().min(1).max(100), dominantQuestion: nonEmptyText,
  sceneCount: z.number().int().min(2).max(4), causalBeats: z.array(nonEmptyText).min(5).max(8),
  turn: nonEmptyText, costlyChoice: nonEmptyText, resultHookId: nonEmptyText,
  conflictArcIds: z.array(nonEmptyText).min(1), opponentAction: nonEmptyText, supportingAction: nonEmptyText,
  emotionalTurn: nonEmptyText, sourceEventIds: z.array(nonEmptyText).min(1),
}).passthrough();
const v4SeasonData = z.object({
  contractRevision: z.literal("dramaflow-season-v4"), episodes: z.array(v4EpisodeCard).length(100),
  conflictArcs: z.array(v4ConflictArc).min(1),
  productionBatches: z.array(z.object({ batchId: nonEmptyText, episodeStart: z.number().int().min(1).max(100), episodeEnd: z.number().int().min(1).max(100), conflictArcIds: z.array(nonEmptyText).min(1) }).passthrough()).length(20),
  hookLedger: z.array(v4Hook),
}).passthrough().superRefine((value, context) => {
  if (value.episodes.some((item, index) => item.episode !== index + 1)) context.addIssue({ code: "custom", message: "整季骨架必须连续覆盖EP01–100" });
  if (value.productionBatches.some((item, index) => item.episodeStart !== index * 5 + 1 || item.episodeEnd !== index * 5 + 5)) context.addIssue({ code: "custom", message: "20个生产批次必须连续覆盖EP01–100" });
});

const v4ArchitectureReviewData = z.object({ contractRevision: z.literal("dramaflow-season-v4"), verdict: z.enum(["pass", "revise", "block"]), issues: z.array(z.unknown()), downstreamGate: z.object({ unitOutliningAllowed: z.boolean() }) }).passthrough();
const v4UnitData = z.object({
  contractRevision: z.literal("dramaflow-season-v4"), batchId: nonEmptyText,
  episodeStart: z.number().int().min(1).max(100), episodeEnd: z.number().int().min(1).max(100),
  conflictArcIds: z.array(nonEmptyText).min(1), story: substantialText(1000, 1800, "五集生产批次故事"), episodes: z.array(v4EpisodeCard).length(5),
}).passthrough().superRefine((value, context) => {
  if (value.episodeEnd - value.episodeStart !== 4 || value.episodes.some((item, index) => item.episode !== value.episodeStart + index)) context.addIssue({ code: "custom", message: "生产批次必须连续覆盖五集" });
});

const v4Scene = z.object({
  sceneId: nonEmptyText, locationId: nonEmptyText, seconds: z.number().int().positive(),
  causalBeats: z.array(nonEmptyText).min(1), emotionalValueBefore: nonEmptyText, emotionalValueAfter: nonEmptyText,
  blocking: z.array(nonEmptyText).min(1), movement: z.array(nonEmptyText).min(1), propOperations: z.array(nonEmptyText),
  sightlines: z.array(nonEmptyText).min(1), pauses: z.array(nonEmptyText), bodyReactions: z.array(nonEmptyText).min(1), counterActions: z.array(nonEmptyText).min(1), visibleResult: nonEmptyText,
}).passthrough();
const v4ScenePlanData = z.object({ contractRevision: z.literal("dramaflow-season-v4"), episode: z.number().int().min(1).max(100), targetSeconds: z.literal(90), scenes: z.array(v4Scene).min(2).max(4), hookId: nonEmptyText }).passthrough().superRefine((value, context) => {
  if (value.scenes.reduce((sum, scene) => sum + scene.seconds, 0) !== 90) context.addIssue({ code: "custom", message: "分场秒数合计必须严格为90秒" });
});

const v4EpisodeScriptData = z.object({ contractRevision: z.literal("dramaflow-season-v4"), episode: z.number().int().min(1).max(100), targetSeconds: z.literal(90), scenes: z.array(v4Scene).min(2).max(4), hookId: nonEmptyText, cleanTextPath: nonEmptyText, cleanTextSha256: z.string().regex(/^[a-f\d]{64}$/) }).passthrough().superRefine((value, context) => {
  if (value.scenes.reduce((sum, scene) => sum + scene.seconds, 0) !== 90) context.addIssue({ code: "custom", message: "单集场景预算必须严格为90秒" });
});
const v4BatchData = z.object({ contractRevision: z.literal("dramaflow-season-v4"), batchStart: z.number().int().min(1).max(100), batchEnd: z.number().int().min(1).max(100), scripts: z.array(v4EpisodeScriptData).length(5), hookLedger: z.array(v4Hook) }).passthrough();
const v4CrossReviewData = z.object({ contractRevision: z.literal("dramaflow-season-v4"), reviewedUnitIds: z.array(nonEmptyText).min(1), verdict: z.enum(["pass", "revise", "block"]), issues: z.array(z.unknown()) }).passthrough();
const v4ReviewData = z.object({ contractRevision: z.literal("dramaflow-season-v4"), profile: z.enum(["story-rhythm", "source-continuity", "production-facts", "market-adaptability"]), verdict: z.enum(["pass", "revise", "block"]), issues: z.array(z.unknown()) }).passthrough();

const STAGE_TYPE: Record<WritingStage, string> = {
  source_scope_scan: "source-scope-proposal",
  source_index: "source-index", script_calibration: "existing-calibration",
  story_bible: "story-bible", story_kernel: "story-kernel",
  conflict_architecture: "conflict-architecture", season_architecture: "season-plan",
  architecture_review: "architecture-review",
  adaptation_strategy: "adaptation-strategy", unit_outline: "unit-outline",
  cross_unit_review: "cross-unit-review", single_episode_write: "episode-script",
  episode_outline: "episode-outlines", episode_scene_plan: "episode-scene-plan",
  five_episode_write: "script-batch",
  adaptation_review: "review", revision: "script-batch",
  continuity_update: "coordination",
  shot_breakdown: "shot-breakdown",
};

const DATA_SCHEMAS: Record<WritingStage, z.ZodType> = {
  source_scope_scan: sourceScopeProposalData,
  source_index: z.union([v4EventGraphData, sourceIndexData]), script_calibration: calibrationData,
  story_bible: z.union([v4CanonData, canonData]), story_kernel: z.union([v4KernelData, storyKernelData]),
  conflict_architecture: z.union([v4ConflictData, conflictArchitectureData]),
  season_architecture: z.union([v4SeasonData, hybridSeasonAnchorData, seasonData]),
  architecture_review: z.union([v4ArchitectureReviewData, architectureReviewData]),
  adaptation_strategy: z.union([v4StrategyData, adaptationStrategyData]), unit_outline: z.union([v4UnitData, unitOutlineData]),
  cross_unit_review: z.union([v4CrossReviewData, crossUnitReviewData]), single_episode_write: z.union([v4EpisodeScriptData, singleEpisodeScriptData]),
  episode_outline: outlineData, episode_scene_plan: z.union([v4ScenePlanData, episodeScenePlanData]),
  five_episode_write: z.union([v4BatchData, hybridScriptBatchData, scriptBatchData]),
  adaptation_review: z.union([v4ReviewData, reviewData]), revision: z.union([v4BatchData, revisionData]),
  continuity_update: coordinationData,
  shot_breakdown: shotBreakdownData,
};

const STAGE_ARTIFACT: Record<WritingStage, WritingArtifactKind> = {
  source_scope_scan: "source_scope_proposal",
  source_index: "event_graph", script_calibration: "calibration",
  story_bible: "canon", story_kernel: "story_kernel",
  conflict_architecture: "conflict_architecture", season_architecture: "season_plan",
  architecture_review: "review_architecture",
  adaptation_strategy: "adaptation_strategy", unit_outline: "unit_outline",
  cross_unit_review: "cross_unit_review", single_episode_write: "episode_script",
  episode_outline: "episode_outline", episode_scene_plan: "episode_scene_plan",
  five_episode_write: "episode_batch",
  adaptation_review: "review_story", revision: "episode_batch",
  continuity_update: "continuity_ledger",
  shot_breakdown: "shot_breakdown",
};

export const artifactEnvelopeSchema = z.object({
  schemaVersion: z.literal("1.0"), artifactId: z.string().min(1),
  artifactType: z.string().min(1), version: z.number().int().positive(),
  projectId: z.string().uuid(), generatedAt: z.string().min(1),
  sourceManifestSha256: z.string().regex(/^[a-f\d]{64}$/),
  markdownSha256: z.string().regex(/^[a-f\d]{64}$/),
  status: z.enum(["draft", "awaiting_human", "approved", "rejected", "legacy", "stale"]),
  data: z.unknown(),
});

export function validateWritingOutput(stage: WritingStage, value: unknown) {
  const envelope = artifactEnvelopeSchema.parse(value);
  if (envelope.artifactType !== STAGE_TYPE[stage]) {
    throw new Error(`产物类型应为 ${STAGE_TYPE[stage]}，实际为 ${envelope.artifactType}`);
  }
  const data = DATA_SCHEMAS[stage].parse(envelope.data);
  if (stage === "source_index" && (data as { contractRevision?: string }).contractRevision !== "dramaflow-season-v4") {
    const graph = data as z.infer<typeof sourceIndexData>;
    for (const item of [
      ...graph.sourceSpans, ...graph.events, ...graph.edges, ...graph.threads,
      ...graph.keyEventSelection, ...graph.animalFunctionTransfers,
    ]) {
      if (item.projectId !== envelope.projectId || item.graphVersion !== graph.graphVersion) {
        throw new Error(`Graph V2.1 嵌套对象项目或版本与封套不一致：${item.id}`);
      }
    }
  }
  return { ...envelope, data };
}

export function contractArtifactType(stage: WritingStage) {
  return STAGE_TYPE[stage];
}

export function artifactKindForStage(stage: WritingStage, value?: unknown): WritingArtifactKind {
  if (stage === "adaptation_review") {
    const profile = reviewData.parse((value as { data?: unknown })?.data).profile;
    return profile === "story-rhythm"
      ? "review_story"
      : profile === "source-continuity"
        ? "review_continuity"
        : profile === "production-facts"
          ? "review_production"
          : "review_market";
  }
  return STAGE_ARTIFACT[stage];
}

export function writingOutputSchema(stage: WritingStage) {
  return { schemaVersion: "1.0", stage: STAGE_TYPE[stage], artifactType: STAGE_TYPE[stage], envelope: true };
}
