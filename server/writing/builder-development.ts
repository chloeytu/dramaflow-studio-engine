import { readFileSync } from "node:fs";
import type { DramaDatabase } from "../database.js";
import { analysisSchema, dialogueSchema, factsSchema, type BuilderAnalysis, type BuilderDialogue, type BuilderFacts } from "../../shared/builder-craft.js";
import { scenesSchema, structureSchema, type BuilderScenes, type BuilderStructure } from "../../shared/builder-structure.js";
import type { BuilderRequirements, BuilderVersion } from "../../shared/script-builder.js";
import type { WritingStage } from "../../shared/types.js";
import { documentTextFromBytes, sha256 } from "./parser.js";
import { readBuilderSource } from "./builder.js";
import { buildCraftInput, canonicalizeGeneratedAnalysisAnchors, changedKeys, craftScopes, current, requirements, saveCraftDocument,
  validateAnalysis } from "./builder-craft.js";
import { readBuilderVersion, saveBuilderVersion } from "./builder-store.js";
import { readBatch, verifyGenerationReceipt } from "./builder-batch.js";
import { readContinuityContext, readLearningContext } from "./builder-continuity.js";
import { currentBatchStart, batchEpisodes, saveSceneDraft, saveStructureDraft, sceneScope, structureScopes } from "./builder-structure.js";
import { readSelectedReferenceContext } from "./builder-references.js";
import { analysisRequirements } from "./builder-requirements.js";
import { locationRegistrySchema, type LocationRegistry } from "../../shared/builder-locations.js";
import { currentLocationRegistry, locationScopes, saveLocationRegistryDraft } from "./builder-locations.js";
import { currentOverseasContext } from "./builder-overseas.js";

export const developmentActionKinds = ["analysis_draft", "locations_draft", "facts_draft", "dialogue_draft", "structure_draft", "scenes_draft"] as const;
export type DevelopmentActionKind = typeof developmentActionKinds[number];

export const developmentSchema = (kind: DevelopmentActionKind) => ({
  analysis_draft: analysisSchema, locations_draft: locationRegistrySchema, facts_draft: factsSchema, dialogue_draft: dialogueSchema,
  structure_draft: structureSchema, scenes_draft: scenesSchema,
})[kind];

const expectedStage: Record<DevelopmentActionKind, WritingStage> = {
  analysis_draft: "adaptation_strategy", locations_draft: "story_bible", facts_draft: "story_bible", dialogue_draft: "story_bible",
  structure_draft: "season_architecture", scenes_draft: "episode_scene_plan",
};

function sourceRange(database: DramaDatabase, projectId: string, req: BuilderVersion<BuilderRequirements>) {
  const view = readBuilderSource(database, projectId, req.data.sourceDocumentId!);
  const document = database.getSourceDocument(view.documentId)!;
  const bytes = readFileSync(document.snapshotPath);
  if (sha256(bytes) !== document.checksum) throw new Error("原著快照摘要不符，停止模型输入");
  const text = documentTextFromBytes(document.originalPath, bytes).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cards = new Map(database.listSourceChapters(document.id).map(item => [item.chapterNumber, item]));
  const chapters = view.chapters.filter(item => item.number >= req.data.sourceChapterStart! && item.number <= req.data.sourceChapterEnd!).map(item => {
    const card = cards.get(item.number);
    if (!card) throw new Error(`原著第${item.number}章索引缺失`);
    const raw = text.slice(card.startOffset, card.endOffset);
    return { chapter: item.number, title: item.title, startLine: item.startLine, endLine: item.endLine,
      checksum: item.checksum, numberedText: raw.split("\n").map((line, index) => `L${item.startLine + index}\t${line}`).join("\n") };
  });
  return { documentId: document.id, checksum: document.checksum, originalName: document.name, chapters };
}

const DIRECT_ANALYSIS_SOURCE_BYTES = 500_000;
// Leave enough response budget for structured events and literal source
// excerpts. Keep some distance from the 65k-token provider ceiling even though
// the request context itself can be much larger.
const ANALYSIS_VOLUME_SOURCE_BYTES = 120_000;
const volumeScope = (checksum: string, start: number, end: number) => `story:analysis-volume:${checksum.slice(0, 12)}:${start}-${end}`;

function sourceVolumes(source: ReturnType<typeof sourceRange>) {
  const volumes: Array<typeof source.chapters> = [];
  let current: typeof source.chapters = [], bytes = 0;
  for (const chapter of source.chapters) {
    const size = Buffer.byteLength(JSON.stringify(chapter));
    if (current.length && bytes + size > ANALYSIS_VOLUME_SOURCE_BYTES) { volumes.push(current); current = []; bytes = 0; }
    current.push(chapter); bytes += size;
  }
  if (current.length) volumes.push(current);
  return volumes;
}

function analysisDevelopmentInput(database: DramaDatabase, projectId: string, req: BuilderVersion<BuilderRequirements>) {
  const existing = readBuilderVersion<BuilderAnalysis>(database, projectId, craftScopes.analysis);
  const source = sourceRange(database, projectId, req);
  const selectedReferences = readSelectedReferenceContext(database, projectId, req.data, ["process_reference"]);
  const sourceRangeFingerprint = sha256(JSON.stringify({ sourceChecksum: source.checksum,
    chapters: source.chapters.map(item => ({ chapter: item.chapter, checksum: item.checksum })) }));
  const analysisContextFingerprint = sha256(JSON.stringify({ sourceRangeFingerprint, references: selectedReferences }));
  const directionChosen = !!req.data.direction?.trim();
  const common = { kind: "analysis_draft" as const, requirements: req.data,
    references: selectedReferences,
    requirementsVersion: { id: req.artifact.id, checksum: req.artifact.checksum },
    inputDependencies: { [req.artifact.id]: ["source", "range", "direction", "format", "genre", "tone", "fidelity"] } };
  if (Buffer.byteLength(JSON.stringify(source.chapters)) <= DIRECT_ANALYSIS_SOURCE_BYTES) {
    return withChecksum({ ...common, analysisMode: "direct" as const, expectedDraftId: existing?.artifact.id ?? null, source,
      currentSavedDraft: existing ? { id: existing.artifact.id, status: existing.artifact.status, data: existing.data } : null,
      instructions: `逐章区分完整正文与概述；只从带行号原文建立逐字锚点，anchor.text不得含L行号前缀，必须直接复制对应连续原文，保留原人称、助词、全角引号、标点与段间换行，不得概括、改字、缩句或把“他/她”等主体互换；不确定就不要创建该锚点。每个锚点只引一个连续、尽量1至3行的原文片段；多处证据拆成多个锚点，不用省略号连接远处原文。每个稳定地点至少保留一条含原著场景称谓的锚点，供后续场景名称总表核验。提取欲望、伤害、关系债、秘密证据、情绪爽点、事件前因后果及支线取舍。${directionChosen ? "方向已经确认，alternatives必须留空并按当前方向校准支线取舍。" : "方向尚未确认，alternatives必须给出恰好三种驱动力不同、收益与代价清楚的方案，不能替用户选择。"}原著事实必须有锚点；补桥和推断分别标adaptation_design或provisional。` });
  }
  const groups = sourceVolumes(source);
  const versions = groups.map((chapters, index) => {
    const start = chapters[0].chapter, end = chapters.at(-1)!.chapter;
    const scope = volumeScope(source.checksum, start, end);
    const version = readBuilderVersion<BuilderAnalysis>(database, projectId, scope);
    const ready = version && !["stale", "legacy"].includes(version.artifact.status)
      && version.artifact.metadata.sourceChecksum === source.checksum
      && version.artifact.metadata.analysisContextFingerprint === analysisContextFingerprint;
    return { index, start, end, scope, chapters, version: ready ? version : null };
  });
  const pending = versions.find(item => !item.version);
  if (pending) {
    return withChecksum({ ...common, analysisMode: "volume" as const, expectedDraftId:
      readBuilderVersion<BuilderAnalysis>(database, projectId, pending.scope)?.artifact.id ?? null,
      volume: { index: pending.index + 1, count: groups.length, chapterStart: pending.start, chapterEnd: pending.end,
        scope: pending.scope, sourceChecksum: source.checksum, sourceRangeFingerprint, analysisContextFingerprint },
      source: { documentId: source.documentId, checksum: source.checksum, originalName: source.originalName, chapters: pending.chapters },
      currentSavedDraft: null,
      instructions: "只分析当前分卷，不推测未提供章节。逐章标明正文类型，锚点必须来自当前带行号原文；每个anchor.text只引一个连续、尽量1至3行的原文片段，直接复制并保留原人称、助词、全角引号、标点与段间换行，不得概括、改字、缩句或把‘他/她’等主体互换，不确定就不要创建；多处证据拆成多个锚点，不用省略号连接远处原文。每个稳定地点至少保留一条含原著场景称谓的锚点，供后续场景名称总表核验。提取本卷事件、资产与支线，并保留跨卷未决前提。当前分卷是可复用的来源层，不替用户选择改编方向，alternatives必须留空。输出仍使用完整分析Schema，但只填写当前分卷章节。系统会在所有分卷完成后依据当前需求另行合并。" });
  }
  const volumeVersions = versions.map(item => ({ artifactId: item.version!.artifact.id, checksum: item.version!.artifact.checksum,
    chapterStart: item.start, chapterEnd: item.end, data: item.version!.data }));
  return withChecksum({ ...common, analysisMode: "merge" as const, expectedDraftId: existing?.artifact.id ?? null,
    sourceIndex: { documentId: source.documentId, checksum: source.checksum, chapters: source.chapters.map(item => ({
      chapter: item.chapter, title: item.title, startLine: item.startLine, endLine: item.endLine, checksum: item.checksum })) },
    volumeVersions, currentSavedDraft: existing ? { id: existing.artifact.id, status: existing.artifact.status, data: existing.data } : null,
    inputDependencies: { ...common.inputDependencies, ...Object.fromEntries(volumeVersions.map(item => [item.artifactId, []])) },
    instructions: `合并全部已校验分卷为一份当前取材范围的总分析。逐章类型和逐字锚点不得丢失或改字；合并重复人物/事件时保留前置、结果、知识、证据与关系变化，跨卷事件要补齐因果边。${directionChosen ? "当前方向已经确认，alternatives必须留空并据此校准支线取舍。" : "当前方向尚未确认，alternatives必须给出恰好三种驱动力不同、收益与代价清楚的方案，不能替用户选择。"}不得把分卷概括冒充原著逐字事实。` });
}

function withChecksum<T extends object>(payload: T) {
  return { ...payload, inputChecksum: sha256(JSON.stringify(payload)) };
}

export function developmentInput(database: DramaDatabase, projectId: string, kind: DevelopmentActionKind, requestedStart?: number) {
  if (kind === "analysis_draft") {
    return analysisDevelopmentInput(database, projectId, analysisRequirements(database, projectId));
  }
  const req = requirements(database, projectId);
  const analysis = current<BuilderAnalysis>(database, projectId, craftScopes.analysis);
  const overseas = currentOverseasContext(database, projectId, req);
  if (overseas && !overseas.skillStatus.protectedRetrievalAvailable) {
    throw new Error("海外短剧技能已安装，但云端机制库尚未激活或授权已过期；可以继续编辑项目档案，正式生成需先完成在线鉴权");
  }
  const overseasDependencies = overseas ? { [overseas.version.id]: [] as string[] } : {};
  if (kind === "locations_draft") {
    const existing = readBuilderVersion<LocationRegistry>(database, projectId, locationScopes.draft);
    return withChecksum({ kind, expectedDraftId: existing?.artifact.id ?? null, requirements: req.data, overseas,
      requirementsVersion: { id: req.artifact.id, checksum: req.artifact.checksum },
      analysis: { anchors: analysis.data.anchors, chapterKinds: analysis.data.chapterKinds,
        events: analysis.data.events.map(item => ({ id: item.id, title: item.title, actors: item.actors, action: item.action, anchorIds: item.anchorIds })) },
      analysisVersion: { id: analysis.artifact.id, checksum: analysis.artifact.checksum },
      currentSavedDraft: existing ? { id: existing.artifact.id, status: existing.artifact.status, data: existing.data } : null,
      inputDependencies: { [req.artifact.id]: ["sourceDocumentId", "sourceChapterStart", "sourceChapterEnd"], [analysis.artifact.id]: ["anchors", "events"], ...overseasDependencies },
      namingContract: {
        canonical: "原著稳定专名作为母场景；子区域只能写成“母场景·子区域”",
        aliases: "原著简称、旧称和不同写法只作别名；同一个别名不能指向两个场景",
        variants: "内外景、时段、季节、天气和破损状态分别登记，不写进规范空间名",
        provenance: "source必须逐条引用包含sourceName的anchor；没有原著证据只能标adaptation并说明必要性",
      },
      instructions: "生成可编辑的场景名称总表工作稿。先建立母场景，再建立确有必要的子区域；不得凭词尾相似合并不同空间。原著证据不足或别名可能歧义时status写needs_confirmation。不得从其他项目继承名称。" });
  }
  if (kind === "facts_draft") {
    const existing = readBuilderVersion<BuilderFacts>(database, projectId, craftScopes.facts);
    return withChecksum({ kind, expectedDraftId: existing?.artifact.id ?? null, requirements: req.data, overseas,
      references: readSelectedReferenceContext(database, projectId, req.data, ["process_reference"]),
      requirementsVersion: { id: req.artifact.id, checksum: req.artifact.checksum }, analysis: analysis.data,
      analysisVersion: { id: analysis.artifact.id, checksum: analysis.artifact.checksum },
      currentSavedDraft: existing ? { id: existing.artifact.id, status: existing.artifact.status, data: existing.data } : null,
      inputDependencies: { [req.artifact.id]: ["direction", "tone", "scopeNotes", "episodeCount"], [analysis.artifact.id]: [], ...overseasDependencies },
      instructions: "只建立本作品实际存在的人物、关系、知识与规则。source_fact必须引用已核锚点；缺证据标provisional。用户裁决只能来自本项目明确需求或现有已保存裁决，写清作用域和来源，不把通用建议冒充用户命令。不得带入其他项目的人名、宠物、能力或笑点。" });
  }
  const facts = current<BuilderFacts>(database, projectId, craftScopes.facts);
  if (kind === "dialogue_draft") {
    const existing = readBuilderVersion<BuilderDialogue>(database, projectId, craftScopes.dialogue);
    return withChecksum({ kind, expectedDraftId: existing?.artifact.id ?? null, requirements: req.data, overseas,
      references: readSelectedReferenceContext(database, projectId, req.data, ["process_reference", "style_reference"]),
      requirementsVersion: { id: req.artifact.id, checksum: req.artifact.checksum }, analysis: analysis.data,
      analysisVersion: { id: analysis.artifact.id, checksum: analysis.artifact.checksum }, facts: facts.data,
      factsVersion: { id: facts.artifact.id, checksum: facts.artifact.checksum },
      currentSavedDraft: existing ? { id: existing.artifact.id, status: existing.artifact.status, data: existing.data } : null,
      inputDependencies: { [req.artifact.id]: ["genre", "tone", "audience", "format", "scopeNotes"], [analysis.artifact.id]: ["anchors", "chapterKinds"], [facts.artifact.id]: [], ...overseasDependencies },
      dialogueBibleMethod: {
        evidenceOrder: "本项目用户手改句 > 本项目有效已审正文 > 原著逐字句 > 明标新拟测试句",
        required: "整剧口吻、最多十句且不凑数的定调样本、人物声音卡、声文分析、对象/场景变体、关系接话、压力测试、易混警戒线、回环、成长启用集数和复核记录",
        voiceAnalysis: "每个当前人物从自己的样本拆出词汇域、句式停连、说话战术、信息控制、情绪泄漏、对象变化、压力变化、非语言回答和套话风险；不得只写冷酷、温柔、霸气等气质词",
        tonePerformance: "语气单独分析基准、可变范围、触发、语速/音量/音高/重音/停顿/呼吸/句尾、最小表演提示和防误演方向；同一角色可以随关系与压力变声，但变化必须由场面触发且保留人物底层策略",
        referenceTransfer: "外部参考只迁移抽象机制；每次迁移都要写本项目目标证据、与参考角色的决定性差异、禁止照搬的人设/经历/词句/情节，以及可在本项目压力场复测的标准",
        pressureProbe: "主要人物至少准备一个对象—场面—目标—压力—策略—反应测试；通过标准必须落到对方反应或局势变化，不以像不像某个参考角色判定",
        boundaries: "原著引句必须逐字落在full_prose锚点；样本不足标provisional；不靠错字、方言、随机打断、全员碎句或统一标点配额伪造自然；没有实际口读就只登记pending",
        use: "锁定说话目的、节奏、对象、潜台词、信息控制和动作回应，不替代剧情事实；未来成长不得提前启用",
      }, instructions: "生成可编辑的本项目声文分析与台词圣经工作稿。只选真实可核样本；新拟句必须标test_line，不能冒充原著或已审正文。每个有声音卡的人物补一份声文分析并把语气写成演员／配音可执行的变化轨迹；每个主要人物补压力测试。表演提示只在字面可能演错或语气发生转向时使用，不给每句机械加括号。参考资料只能登记机制迁移，若没有本项目证据、关键差异或禁止照搬项则不要采用。" });
  }
  if (kind === "structure_draft") {
    const existing = readBuilderVersion<BuilderStructure>(database, projectId, structureScopes.draft);
    return withChecksum({ kind, expectedDraftId: existing?.artifact.id ?? null, requirements: req.data, overseas,
      references: readSelectedReferenceContext(database, projectId, req.data, ["process_reference", "format_template"]),
      requirementsVersion: { id: req.artifact.id, checksum: req.artifact.checksum }, analysis: analysis.data,
      analysisVersion: { id: analysis.artifact.id, checksum: analysis.artifact.checksum }, facts: facts.data,
      factsVersion: { id: facts.artifact.id, checksum: facts.artifact.checksum },
      currentSavedDraft: existing ? { id: existing.artifact.id, status: existing.artifact.status, data: existing.data } : null,
      inputDependencies: { [req.artifact.id]: [], [analysis.artifact.id]: [], [facts.artifact.id]: [], ...overseasDependencies },
      instructions: "按用户所选集数和时长完整覆盖，不按章节平均分配。每集明确目标、压力、主动策略、不可逆结果、关系变化、兑现、因果接缝和具体追更问题；所有原著事件都有采用位置或明确删减理由。调序、合并、提前必须保留代价和前置条件补桥。" });
  }
  const structure = current<BuilderStructure>(database, projectId, structureScopes.confirmed);
  if (structure.artifact.status !== "approved") throw new Error("整体结构尚未由用户确认");
  const start = requestedStart ?? currentBatchStart(database, projectId, req.data.episodeCount!);
  if (!start || start !== currentBatchStart(database, projectId, req.data.episodeCount!)) throw new Error("只能生成当前未完成的五集分场");
  const episodes = batchEpisodes(start, req.data.episodeCount!);
  const existing = readBuilderVersion<BuilderScenes>(database, projectId, sceneScope(start));
  const prior = start > 1 ? readBatch(database, projectId, start - 5) : null;
  const continuity = readContinuityContext(database, projectId, start);
  const learning = readLearningContext(database, projectId, start);
  const historyDependencies = Object.fromEntries([...new Set([
    ...Object.keys(continuity.inputDependencies), ...Object.keys(learning.inputDependencies),
  ])].map(id => [id, [...new Set([...(continuity.inputDependencies[id] ?? []), ...(learning.inputDependencies[id] ?? [])])]]));
  const registry = currentLocationRegistry(database, projectId);
  return withChecksum({ kind, batchStart: start, expectedDraftId: existing?.artifact.id ?? null, requirements: req.data, overseas,
    references: readSelectedReferenceContext(database, projectId, req.data, ["process_reference", "format_template"]),
    requirementsVersion: { id: req.artifact.id, checksum: req.artifact.checksum }, structure: {
      premise: structure.data.premise, emotionalArc: structure.data.emotionalArc, ending: structure.data.ending,
      episodes: structure.data.episodes.filter(item => episodes.includes(item.episode)), eventDecisions: structure.data.eventDecisions,
    }, structureVersion: { id: structure.artifact.id, checksum: structure.artifact.checksum },
    locationRegistry: registry.data, locationRegistryVersion: { id: registry.artifact.id, checksum: registry.artifact.checksum },
    episodeWritingContexts: episodes.map(episode => {
      const card = structure.data.episodes.find(item => item.episode === episode)!;
      return buildCraftInput(database, projectId, episode, card.characterIds, card.ruleIds);
    }), continuity, learning,
    previousBatch: prior ? { id: prior.artifact.id, status: prior.data.status, lastEpisode: prior.data.episodes.at(-1) ?? null,
      remainingIssues: prior.data.remainingIssues } : null,
    currentSavedDraft: existing ? { id: existing.artifact.id, status: existing.artifact.status, data: existing.data } : null,
    inputDependencies: { [req.artifact.id]: ["episodeSeconds", "minSeconds", "maxSeconds"], [structure.artifact.id]: episodes.map(n => `episodes:${n}`),
      [registry.artifact.id]: registry.data.locations.map(item => `locations:${item.id}`),
      ...overseasDependencies,
      ...historyDependencies,
      ...(prior ? { [prior.artifact.id]: ["continuity", "learning", `episodes:${start - 1}`] } : {}) },
    instructions: "只展开当前五集。locationRegistryId必须使用输入中的当前版本ID；每场locationId必须引用名称总表，location必须逐字复制对应canonicalName，禁止自行造简称、同义词或合并空间。每场登记单一地点、内外景、时间、在场人物、进场动因、站位、目标、阻碍、原策略、策略变化、2至4个状态拍、知识/证据/道具/关系流转、对白意图、最小兑现和退出压力。地点、子区域、内外景或明显时间变化必须另起场，不限场数。复杂动作或不重叠动作达到15秒时填写完整动作拍表；普通对话不造拍表。" });
}

export function acceptDevelopmentDraft(database: DramaDatabase, projectId: string, kind: DevelopmentActionKind, start: number | undefined,
  raw: unknown, rawReceipt: unknown, allowTestDouble = false) {
  const input = developmentInput(database, projectId, kind, start);
  const value = developmentSchema(kind).parse(raw);
  const receipt = verifyGenerationReceipt(database, projectId, rawReceipt, input.inputChecksum, [expectedStage[kind]], value, allowTestDouble);
  if (kind === "analysis_draft") {
    const analysis = value as BuilderAnalysis;
    const sourceAnchorCanonicalizations = canonicalizeGeneratedAnalysisAnchors(database, projectId, analysis, input.requirements);
    if ("analysisMode" in input && input.analysisMode === "volume") {
      if (analysis.requirementsId !== input.requirementsVersion.id) throw new Error("分卷分析未绑定当前需求版本");
      const chapters = new Set(input.source.chapters.map(item => item.chapter));
      validateAnalysis(database, projectId, analysis, input.requirements, chapters, { sourceVolume: true });
      const old = readBuilderVersion<BuilderAnalysis>(database, projectId, input.volume.scope);
      return saveBuilderVersion(database, projectId, input.volume.scope, analysis, { expectedId: input.expectedDraftId,
        inputIds: [input.requirementsVersion.id], changedKeys: changedKeys(old?.data, analysis), metadata: {
          editor: "model_draft", analysisMode: "volume", developmentContinuation: true,
          volume: input.volume, sourceDocumentId: input.source.documentId, sourceChecksum: input.source.checksum,
          sourceRangeFingerprint: input.volume.sourceRangeFingerprint,
          analysisContextFingerprint: input.volume.analysisContextFingerprint,
          modelNormalization: { sourceAnchors: sourceAnchorCanonicalizations },
          generationReceipt: receipt, builderDependencies: { [input.requirementsVersion.id]: [
            "sourceDocumentId", "sourceChapterStart", "sourceChapterEnd", "referenceSelections",
          ] },
        }, beforeCommit: artifactId => database.updateWritingRun(receipt.runId, {
          status: "awaiting_human", outputArtifactId: artifactId, errorMessage: null,
          progressMessage: `原著分卷${input.volume.index}/${input.volume.count}已校验登记，继续同一分析阶段`, heartbeatAt: new Date().toISOString(),
        }) });
    }
    const extraInputs = "analysisMode" in input && input.analysisMode === "merge"
      ? Object.fromEntries(input.volumeVersions.map(item => [item.artifactId, []])) : undefined;
    return saveCraftDocument(database, projectId, "analysis", analysis, input.expectedDraftId, receipt, extraInputs,
      { sourceAnchors: sourceAnchorCanonicalizations });
  }
  const overseasInputs = "overseas" in input && input.overseas ? { [input.overseas.version.id]: [] } : undefined;
  if (kind === "locations_draft") return saveLocationRegistryDraft(database, projectId, value, input.expectedDraftId, receipt);
  if (kind === "facts_draft") return saveCraftDocument(database, projectId, "facts", value, input.expectedDraftId, receipt, overseasInputs);
  if (kind === "dialogue_draft") return saveCraftDocument(database, projectId, "dialogue", value, input.expectedDraftId, receipt, overseasInputs);
  if (kind === "structure_draft") return saveStructureDraft(database, projectId, value, input.expectedDraftId, receipt);
  return saveSceneDraft(database, projectId, value, input.expectedDraftId, receipt);
}
