import { readFileSync } from "node:fs";
import type { DramaDatabase } from "../database.js";
import { assertProjectWritable } from "../project-folders.js";
import { analysisSchema, factsSchema, dialogueSchema, type BuilderAnalysis, type BuilderFacts, type BuilderDialogue, type CraftSection } from "../../shared/builder-craft.js";
import type { BuilderRequirements, BuilderVersion } from "../../shared/script-builder.js";
import { documentTextFromBytes, sha256 } from "./parser.js";
import { readBuilderSource } from "./builder.js";
import { builderConflict, readBuilderVersion, saveBuilderVersion } from "./builder-store.js";
import type { GenerationReceipt } from "../../shared/builder-batch.js";
import { analysisRequirements } from "./builder-requirements.js";
import { currentOverseasContext } from "./builder-overseas.js";

export const craftScopes = { analysis: "story:analysis", facts: "story:facts", dialogue: "dialogue:bible" } as const;

export function readCraftDocuments(database: DramaDatabase, projectId: string) {
  return {
    analysis: readBuilderVersion<BuilderAnalysis>(database, projectId, craftScopes.analysis),
    facts: readBuilderVersion<BuilderFacts>(database, projectId, craftScopes.facts),
    dialogue: readBuilderVersion<BuilderDialogue>(database, projectId, craftScopes.dialogue),
  };
}

export function current<T>(database: DramaDatabase, projectId: string, scope: string, expectedId?: string): BuilderVersion<T> {
  const version = readBuilderVersion<T>(database, projectId, scope);
  if (!version || (expectedId && version.artifact.id !== expectedId) || ["stale", "legacy"].includes(version.artifact.status)) {
    throw builderConflict(`上游资料未准备或已变化：${scope}；请核对当前版本，不能沿用旧输入`);
  }
  return version;
}

export function requirements(database: DramaDatabase, projectId: string, id?: string) {
  const result = current<BuilderRequirements>(database, projectId, "requirements:confirmed", id);
  if (result.artifact.status !== "approved") throw builderConflict("请先确认本项目需求与改编方向");
  const source = readBuilderSource(database, projectId, result.data.sourceDocumentId!);
  if (source.checksum !== result.artifact.metadata.sourceChecksum) throw builderConflict("已确认原著版本不符，需要重新核对需求");
  return result;
}

function assertIds(items: Array<{ id: string }>, label: string) {
  const ids = items.map(item => item.id);
  if (new Set(ids).size !== ids.length) throw builderConflict(`${label}存在重复ID`);
  return new Set(ids);
}

export function references(ids: string[], allowed: Set<string>, label: string) {
  if (ids.some(id => !allowed.has(id))) throw builderConflict(`${label}引用了本项目当前版本中不存在的条目`);
}

function episodeScope(items: Array<{ fromEpisode?: number; toEpisode?: number }>, count: number) {
  for (const item of items) if ((item.fromEpisode && item.fromEpisode > count) || (item.toEpisode && item.toEpisode > count)
    || (item.fromEpisode && item.toEpisode && item.toEpisode < item.fromEpisode)) throw builderConflict("生效集数超出本项目范围或前后倒置");
}

export function changedKeys(previous: unknown, next: Record<string, unknown>) {
  const before = (previous ?? {}) as Record<string, unknown>;
  const changed: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(next)])) {
    if (["requirementsId", "analysisId", "factsId"].includes(key)) continue;
    const old = before[key], value = next[key];
    if (sha256(JSON.stringify(old ?? null)) === sha256(JSON.stringify(value ?? null))) continue;
    changed.push(key);
    if (Array.isArray(value) && Array.isArray(old)) {
      const indexed = (items: Array<{ id?: string; chapter?: number }>) => new Map(items.map(item => [item.id ?? String(item.chapter), item]));
      const a = indexed(old), b = indexed(value);
      for (const id of new Set([...a.keys(), ...b.keys()])) if (JSON.stringify(a.get(id)) !== JSON.stringify(b.get(id))) changed.push(`${key}:${id}`);
    }
  }
  return changed;
}

export function validateAnalysis(database: DramaDatabase, projectId: string, data: BuilderAnalysis, req: BuilderRequirements,
  allowedChapters?: Set<number>, options: { sourceVolume?: boolean } = {}) {
  const source = readBuilderSource(database, projectId, req.sourceDocumentId!);
  const document = database.getSourceDocument(source.documentId)!;
  const fullText = documentTextFromBytes(document.originalPath, readFileSync(document.snapshotPath)).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = fullText.split("\n");
  const anchorIds = assertIds(data.anchors, "出处锚点");
  if (new Set(data.chapterKinds.map(item => item.chapter)).size !== data.chapterKinds.length) throw builderConflict("章节类型重复登记");
  const expectedChapters = allowedChapters ?? new Set(source.chapters
    .filter(item => item.number >= req.sourceChapterStart! && item.number <= req.sourceChapterEnd!).map(item => item.number));
  const actualChapters = new Set(data.chapterKinds.map(item => item.chapter));
  if (actualChapters.size !== expectedChapters.size || [...expectedChapters].some(chapter => !actualChapters.has(chapter))) {
    throw builderConflict("原著分析必须逐章标明完整正文、概述或待确定，不能静默漏章");
  }
  for (const item of [...data.chapterKinds, ...data.anchors]) {
    if (item.chapter < req.sourceChapterStart! || item.chapter > req.sourceChapterEnd! || !expectedChapters.has(item.chapter)) {
      throw builderConflict("出处章节不在本轮明确取材范围内");
    }
  }
  for (const anchor of data.anchors) {
    const chapter = source.chapters.find(item => item.number === anchor.chapter);
    if (!chapter || anchor.fromLine < chapter.startLine || anchor.toLine > chapter.endLine || anchor.toLine < anchor.fromLine) throw builderConflict(`出处 ${anchor.id} 的行号不在对应章节内`);
    const excerpt = lines.slice(anchor.fromLine - 1, anchor.toLine).join("\n");
    if (!excerpt.includes(anchor.text)) throw builderConflict(`出处 ${anchor.id} 与原文逐字不符；概括不能冒充引句`);
  }
  const events = assertIds(data.events, "事件");
  for (const group of [data.assets, data.events, data.threads, data.alternatives]) assertIds(group, "分析条目");
  for (const item of [...data.assets, ...data.events]) {
    references(item.anchorIds, anchorIds, "分析出处");
    if (item.basis === "source_fact" && !item.anchorIds.length) throw builderConflict("原著事实需要实际出处；没有证据请标为暂定或改编设计");
  }
  for (const item of data.threads) references(item.eventIds, events, "支线事件");
  for (const item of data.events) references(item.prerequisiteIds, events, "事件前置条件");
  const visiting = new Set<string>(), done = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw builderConflict("原著事件前置条件形成循环，需先解决因果冲突");
    if (done.has(id)) return;
    visiting.add(id); data.events.find(item => item.id === id)!.prerequisiteIds.forEach(visit); visiting.delete(id); done.add(id);
  };
  data.events.forEach(item => visit(item.id));
  if (!options.sourceVolume) {
    const directionChosen = !!req.direction?.trim();
    if (directionChosen && data.alternatives.length) throw builderConflict("改编方向已经确认，原著分析不应继续保留三套竞争方案");
    if (!directionChosen && data.alternatives.length !== 3) throw builderConflict("改编方向尚未确认，原著分析必须提供三种驱动力不同的方案");
  }
}

export type SourceAnchorCanonicalization = {
  id: string;
  method: "unique_ordered_fragments" | "declared_ordered_fragments" | "declared_span_normalization" | "declared_single_line_safe_particle";
  originalChapter: number;
  originalFromLine: number;
  originalToLine: number;
  canonicalChapter: number;
  canonicalFromLine: number;
  canonicalToLine: number;
  originalTextChecksum: string;
  canonicalTextChecksum: string;
};

const searchableSourceText = (value: string) => [...value]
  .filter(character => /[\p{L}\p{N}]/u.test(character))
  .join("")
  .toLocaleLowerCase();

const safeParticles = new Set([..."的了着地得吗呢吧啊呀哦嘛啦呐么"]);

const literalAnchorFragments = (value: string) => value
  .split(/(?:…+|\.{3,}|[\r\n]+|[。！？!?，,；;]+)/u)
  .map(searchableSourceText)
  .filter(fragment => fragment.length >= 4);

function declaredSpanCanonicalization(anchor: BuilderAnalysis["anchors"][number], declaredExcerpt: string) {
  const original = searchableSourceText(anchor.text), canonical = searchableSourceText(declaredExcerpt);
  if (!original || !canonical) return null;
  if (original === canonical) return "declared_span_normalization" as const;
  const fragments = literalAnchorFragments(anchor.text);
  if (fragments.length >= 2) {
    let cursor = 0, complete = true;
    for (const fragment of fragments) {
      const start = canonical.indexOf(fragment, cursor);
      if (start < 0) { complete = false; break; }
      cursor = start + fragment.length;
    }
    if (complete) return "declared_ordered_fragments" as const;
  }
  if (anchor.fromLine !== anchor.toLine || original.length < 12 || original.length !== canonical.length) return null;
  const differences = [...original].map((character, index) => [character, [...canonical][index]] as const)
    .filter(([left, right]) => left !== right);
  return differences.length === 1 && safeParticles.has(differences[0][0]) && safeParticles.has(differences[0][1])
    ? "declared_single_line_safe_particle" as const : null;
}

/**
 * Model drafts often flatten source newlines or use an ellipsis between two
 * verbatim fragments. The persisted evidence must still be literal source
 * text. Reconstruct it only when every substantive fragment can be located,
 * in order, inside exactly one indexed chapter represented by this model
 * draft. This also repairs a chapter label shifted across an adjacent chapter
 * boundary, but only when the literal evidence has one unambiguous home.
 * Human workspace edits continue to use validateAnalysis directly and are
 * never silently rewritten.
 */
export function canonicalizeGeneratedAnalysisAnchors(database: DramaDatabase, projectId: string,
  data: BuilderAnalysis, req: BuilderRequirements) {
  const source = readBuilderSource(database, projectId, req.sourceDocumentId!);
  const document = database.getSourceDocument(source.documentId)!;
  const fullText = documentTextFromBytes(document.originalPath, readFileSync(document.snapshotPath))
    .replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = fullText.split("\n");
  const corrections: SourceAnchorCanonicalization[] = [];
  const representedChapters = new Set(data.chapterKinds.map(item => item.chapter));
  for (const anchor of data.anchors) {
    const declaredChapter = source.chapters.find(item => item.number === anchor.chapter);
    const declaredLinesAreInsideChapter = !!declaredChapter
      && anchor.fromLine >= declaredChapter.startLine
      && anchor.toLine <= declaredChapter.endLine
      && anchor.toLine >= anchor.fromLine;
    const declaredExcerpt = declaredLinesAreInsideChapter
      ? lines.slice(anchor.fromLine - 1, anchor.toLine).join("\n") : "";
    if (declaredExcerpt.includes(anchor.text)) continue;

    const declaredMethod = declaredLinesAreInsideChapter ? declaredSpanCanonicalization(anchor, declaredExcerpt) : null;
    if (declaredMethod) {
      const originalText = anchor.text, canonicalText = declaredExcerpt.trim();
      corrections.push({ id: anchor.id, method: declaredMethod, originalChapter: anchor.chapter,
        originalFromLine: anchor.fromLine, originalToLine: anchor.toLine,
        canonicalChapter: anchor.chapter, canonicalFromLine: anchor.fromLine, canonicalToLine: anchor.toLine,
        originalTextChecksum: sha256(originalText), canonicalTextChecksum: sha256(canonicalText) });
      anchor.text = canonicalText;
      continue;
    }

    const fragments = literalAnchorFragments(anchor.text);
    if (!fragments.length) continue;

    const candidates: Array<{ chapter: number; fromLine: number; toLine: number; text: string }> = [];
    for (const chapter of source.chapters.filter(item => representedChapters.has(item.number))) {
      let searchable = "";
      const lineByCharacter: number[] = [];
      for (let lineNumber = chapter.startLine; lineNumber <= chapter.endLine; lineNumber += 1) {
        for (const character of searchableSourceText(lines[lineNumber - 1] ?? "")) {
          searchable += character;
          lineByCharacter.push(lineNumber);
        }
      }
      let firstStart = searchable.indexOf(fragments[0]);
      while (firstStart >= 0) {
        const matches = [{ start: firstStart, end: firstStart + fragments[0].length - 1 }];
        let cursor = matches[0].end + 1;
        for (const fragment of fragments.slice(1)) {
          const start = searchable.indexOf(fragment, cursor);
          if (start < 0) { matches.length = 0; break; }
          const end = start + fragment.length - 1;
          matches.push({ start, end }); cursor = end + 1;
        }
        if (matches.length) {
          const fromLine = lineByCharacter[matches[0].start];
          const toLine = lineByCharacter[matches.at(-1)!.end];
          const text = fromLine && toLine ? lines.slice(fromLine - 1, toLine).join("\n").trim() : "";
          if (fromLine && toLine && text) candidates.push({ chapter: chapter.number, fromLine, toLine, text });
        }
        firstStart = searchable.indexOf(fragments[0], firstStart + 1);
      }
    }
    if (candidates.length !== 1) continue;
    const canonical = candidates[0];
    const originalText = anchor.text;
    corrections.push({ id: anchor.id, method: "unique_ordered_fragments", originalChapter: anchor.chapter,
      originalFromLine: anchor.fromLine, originalToLine: anchor.toLine,
      canonicalChapter: canonical.chapter, canonicalFromLine: canonical.fromLine, canonicalToLine: canonical.toLine,
      originalTextChecksum: sha256(originalText), canonicalTextChecksum: sha256(canonical.text) });
    anchor.chapter = canonical.chapter;
    const canonicalFromLine = canonical.fromLine;
    const canonicalToLine = canonical.toLine;
    anchor.fromLine = canonicalFromLine;
    anchor.toLine = canonicalToLine;
    anchor.text = canonical.text;
  }
  return corrections;
}

function validateFacts(data: BuilderFacts, analysis: BuilderAnalysis, req: BuilderRequirements) {
  const anchors = new Set(analysis.anchors.map(item => item.id));
  const characters = assertIds(data.characters, "人物");
  for (const group of [data.relationships, data.rules, data.knowledge, data.decisions]) assertIds(group, "规则条目");
  for (const item of [...data.characters, ...data.relationships, ...data.rules, ...data.knowledge]) {
    references(item.anchorIds, anchors, "人物或世界规则出处");
    if (item.basis === "source_fact" && !item.anchorIds.length) throw builderConflict("人物或规则标为原著事实时必须有出处");
  }
  for (const item of data.relationships) references(item.characterIds, characters, "人物关系");
  for (const item of data.rules) references(item.knownBy, characters, "规则知情者");
  for (const item of data.knowledge) references([item.characterId], characters, "知识归属");
  const decisions = new Set(data.decisions.map(item => item.id));
  for (const item of data.decisions) {
    references(item.replaces, decisions, "裁决替代关系");
    if (item.replaces.includes(item.id)) throw builderConflict("裁决不能替代自身");
    if (item.status === "active" && item.replaces.some(id => data.decisions.find(value => value.id === id)?.status !== "superseded")) throw builderConflict("被替代裁决必须标记废止，不能与新裁决同时生效");
  }
  episodeScope([...data.relationships, ...data.rules, ...data.knowledge, ...data.decisions], req.episodeCount!);
}

function validateDialogue(database: DramaDatabase, projectId: string, data: BuilderDialogue, analysis: BuilderAnalysis,
  facts: BuilderFacts, req: BuilderRequirements, previous: BuilderDialogue | undefined) {
  const characters = new Set(facts.characters.map(item => item.id));
  const samples = assertIds(data.samples, "台词样本");
  const voiceAnalyses = data.voiceAnalyses ?? [];
  const referenceTransforms = data.referenceTransforms ?? [];
  const voiceProbes = data.voiceProbes ?? [];
  for (const group of [data.voices, voiceAnalyses, referenceTransforms, voiceProbes, data.variants,
    data.relationships, data.warnings, data.recurring, data.growth, data.reviews]) assertIds(group, "声音条目");
  references(data.toneSampleIds, samples, "定调样本");
  if (new Set(data.voices.map(item => item.characterId)).size !== data.voices.length) throw builderConflict("同一人物只维护一张当前声音卡，变化请登记场景或成长变体");
  if (new Set(voiceAnalyses.map(item => item.characterId)).size !== voiceAnalyses.length) throw builderConflict("同一人物只维护一份当前声文分析；压力和对象变化请写进分析维度或测试场");
  for (const sample of data.samples) {
    references([sample.speakerId], characters, "台词说话人");
    if (sample.kind === "source_quote") {
      const anchor = analysis.anchors.find(item => item.id === sample.anchorId);
      if (!anchor || !anchor.text.includes(sample.text)) throw builderConflict("原著台词必须逐字落在已核验的出处锚点中");
      if (analysis.chapterKinds.find(item => item.chapter === anchor.chapter)?.kind !== "full_prose") throw builderConflict("概述或未确定类型的章节不能充当原著逐字声纹");
    } else if (sample.kind === "approved_script_example") {
      const script = sample.scriptArtifactId && database.getWritingArtifact(sample.scriptArtifactId);
      if (!script || script.projectId !== projectId || script.contractRevision !== "script-builder-v1" || !["episode_script", "episode_batch"].includes(script.kind) || script.status !== "approved") throw builderConflict("已审正文样本需要本项目当前流程实际通过的正文版本");
      const bytes = readFileSync(script.path);
      if (sha256(bytes) !== script.checksum || !bytes.toString("utf8").includes(sample.text)) throw builderConflict("已审正文样本与正文版本不符");
    } else if (sample.kind === "user_edit" && !sample.sourceNote.trim()) throw builderConflict("用户手改句必须记录具体修改来源");
  }
  if (previous?.requirementsId === data.requirementsId) {
    for (const old of previous.samples) {
      const sample = data.samples.find(item => item.id === old.id);
      if (sample && sample.kind !== old.kind) throw builderConflict("样本来源层不可改写；新拟句不能晋升为原著引句");
      if (old.kind === "source_quote" && (!sample || sample.text !== old.text || sample.anchorId !== old.anchorId || sample.speakerId !== old.speakerId)) throw builderConflict("原著声纹基线不可覆盖或删除；请保留原样本并调整采用范围");
    }
  }
  for (const item of [...data.voices, ...voiceAnalyses, ...voiceProbes, ...data.variants, ...data.growth]) references([item.characterId], characters, "声音归属");
  for (const item of referenceTransforms) references([item.targetCharacterId], characters, "参考机制目标人物");
  for (const item of [...data.relationships, ...data.warnings]) references(item.characterIds, characters, "关系声纹");
  for (const item of [...data.voices, ...voiceAnalyses, ...voiceProbes, ...data.variants, ...data.relationships, ...data.warnings]) references(item.sampleIds, samples, "声音样本");
  for (const item of data.voices) {
    const actual = data.samples.filter(sample => item.sampleIds.includes(sample.id));
    if (actual.some(sample => sample.speakerId !== item.characterId)) throw builderConflict("人物声纹卡不能借用另一角色的句子证明自己的声音");
    if (item.confidence === "source_supported" && !actual.some(sample => sample.kind === "source_quote")) throw builderConflict("缺少本角色原著样本，只能暂定声音");
    if (item.confidence === "script_tested" && !actual.some(sample => sample.kind === "approved_script_example")) throw builderConflict("尚无已审正文，不得宣称声音已经正文验证");
  }
  for (const item of voiceAnalyses) {
    const actual = data.samples.filter(sample => item.sampleIds.includes(sample.id));
    if (actual.some(sample => sample.speakerId !== item.characterId)) throw builderConflict("声文分析不能借用另一角色的句子证明自己的声音");
    if (item.confidence === "source_supported" && !actual.some(sample => sample.kind === "source_quote")) throw builderConflict("声文分析缺少本角色原著逐字样本，只能标为暂定");
    if (item.confidence === "script_tested" && !actual.some(sample => sample.kind === "approved_script_example")) throw builderConflict("声文分析尚无已审正文证据，不得标为正文验证");
  }
  for (const item of voiceProbes) {
    const actual = data.samples.filter(sample => item.sampleIds.includes(sample.id));
    if (actual.some(sample => sample.speakerId !== item.characterId)) throw builderConflict("声文压力测试只能引用目标角色自己的声音样本");
  }
  const styleReferences = new Set((req.referenceSelections ?? [])
    .filter(item => item.purpose === "style_reference").map(item => item.documentId));
  for (const item of referenceTransforms) {
    if (!styleReferences.has(item.referenceDocumentId)) throw builderConflict("声文参考迁移只能引用本项目当前明确选择的风格参考资料");
  }
  for (const item of data.recurring) references([item.sampleId], samples, "固定句与回环");
  for (const item of data.growth) {
    references(item.anchorIds, new Set(analysis.anchors.map(anchor => anchor.id)), "声音成长事件");
    if (!item.fromEpisode) throw builderConflict("声音成长必须写明启用集数，不能提前用于前集");
  }
  episodeScope([...voiceProbes, ...data.variants, ...data.relationships, ...data.recurring, ...data.growth, ...data.reviews], req.episodeCount!);
}

export function saveCraftDocument(database: DramaDatabase, projectId: string, section: CraftSection, input: unknown, expectedId: string | null,
  generationReceipt?: GenerationReceipt, extraInputs?: Record<string, string[]>,
  modelNormalization?: { sourceAnchors: SourceAnchorCanonicalization[] }) {
  assertProjectWritable(database, projectId);
  const schema = { analysis: analysisSchema, facts: factsSchema, dialogue: dialogueSchema }[section];
  const data = schema.parse(input);
  const req = section === "analysis"
    ? analysisRequirements(database, projectId, data.requirementsId)
    : requirements(database, projectId, data.requirementsId);
  const old = readBuilderVersion(database, projectId, craftScopes[section]);
  if ((old?.artifact.id ?? null) !== expectedId) throw builderConflict("版本已更新，请刷新后保存");
  const inputIds = [req.artifact.id];
  const dependencies: Record<string, string[]> = {};
  const overseas = section === "analysis" ? null : currentOverseasContext(database, projectId, req);
  if (overseas) {
    inputIds.push(overseas.version.id);
    dependencies[overseas.version.id] = [];
  }
  for (const [id, keys] of Object.entries(extraInputs ?? {})) {
    if (!database.getWritingArtifact(id)?.projectId || database.getWritingArtifact(id)?.projectId !== projectId) {
      throw builderConflict("模型合并输入包含其他项目或不存在的版本");
    }
    inputIds.push(id); dependencies[id] = keys;
  }
  if (section === "analysis") validateAnalysis(database, projectId, data as BuilderAnalysis, req.data);
  else {
    const analysis = current<BuilderAnalysis>(database, projectId, craftScopes.analysis, (data as BuilderFacts).analysisId);
    if (analysis.data.requirementsId !== req.artifact.id) throw builderConflict("原著分析尚未按当前需求校准");
    validateAnalysis(database, projectId, analysis.data, req.data);
    inputIds.push(analysis.artifact.id);
    if (section === "facts") validateFacts(data as BuilderFacts, analysis.data, req.data);
    else {
      const dialogue = data as BuilderDialogue;
      const facts = current<BuilderFacts>(database, projectId, craftScopes.facts, dialogue.factsId);
      validateFacts(facts.data, analysis.data, req.data);
      inputIds.push(facts.artifact.id);
      validateDialogue(database, projectId, dialogue, analysis.data, facts.data, req.data, old?.data as BuilderDialogue | undefined);
      dependencies[facts.artifact.id] = [...new Set([...dialogue.voices, ...dialogue.voiceAnalyses, ...dialogue.voiceProbes,
        ...dialogue.referenceTransforms.map(item => ({ characterId: item.targetCharacterId })), ...dialogue.variants, ...dialogue.growth]
        .map(item => `characters:${item.characterId}`))];
    }
  }
  return saveBuilderVersion(database, projectId, craftScopes[section], data, {
    expectedId, inputIds, changedKeys: changedKeys(old?.data, data),
    metadata: { editor: generationReceipt ? "model_draft" : "workspace_edit", sourceDocumentId: req.data.sourceDocumentId,
      sourceChecksum: req.artifact.metadata.sourceChecksum, generationReceipt: generationReceipt ?? null,
      ...(modelNormalization ? { modelNormalization } : {}),
      builderDependencies: dependencies, validation: "references_and_structure_only", semanticReview: "pending" },
    beforeCommit: generationReceipt ? artifactId => database.updateWritingRun(generationReceipt.runId, {
      status: "awaiting_human", outputArtifactId: artifactId, errorMessage: null,
      progressMessage: "模型工作稿已通过结构与出处校验，可在工作区核对修改",
      heartbeatAt: new Date().toISOString(),
    }) : undefined,
  });
}

const activeAt = (item: { fromEpisode?: number; toEpisode?: number }, episode: number) =>
  (!item.fromEpisode || item.fromEpisode <= episode) && (!item.toEpisode || item.toEpisode >= episode);

/** Read-only, explicit per-episode projection. Never discovers neighbouring projects or starts a model. */
export function buildCraftInput(database: DramaDatabase, projectId: string, episode: number, characterIds: string[], ruleIds: string[]) {
  const req = requirements(database, projectId);
  if (!Number.isInteger(episode) || episode < 1 || episode > req.data.episodeCount!) throw builderConflict("输入集数不属于当前体量");
  const analysis = current<BuilderAnalysis>(database, projectId, craftScopes.analysis);
  const facts = current<BuilderFacts>(database, projectId, craftScopes.facts);
  const dialogue = current<BuilderDialogue>(database, projectId, craftScopes.dialogue);
  const overseas = currentOverseasContext(database, projectId, req);
  if (overseas && !overseas.skillStatus.protectedRetrievalAvailable) {
    throw builderConflict("海外短剧机制库尚未完成在线鉴权；正式剧本写作前请先激活或重新验证授权");
  }
  if ([analysis, facts, dialogue].some(item => item.data.requirementsId !== req.artifact.id)) throw builderConflict("资料与当前需求未对齐");
  validateAnalysis(database, projectId, analysis.data, req.data);
  validateFacts(facts.data, analysis.data, req.data);
  validateDialogue(database, projectId, dialogue.data, analysis.data, facts.data, req.data, undefined);
  references(characterIds, new Set(facts.data.characters.map(item => item.id)), "输入角色");
  references(ruleIds, new Set(facts.data.rules.map(item => item.id)), "输入规则");
  const characters = facts.data.characters.filter(item => characterIds.includes(item.id));
  const voices = dialogue.data.voices.filter(item => characterIds.includes(item.characterId));
  if (characters.some(item => !voices.some(voice => voice.characterId === item.id))) throw builderConflict("本集人物缺少声音卡；允许暂定但不能跳过");
  const voiceAnalyses = (dialogue.data.voiceAnalyses ?? []).filter(item => characterIds.includes(item.characterId));
  if (characters.some(item => !voiceAnalyses.some(analysisItem => analysisItem.characterId === item.id))) {
    throw builderConflict("本集人物缺少声文分析；请先补齐句式、信息控制、对象变化、压力变化和非语言回答");
  }
  const requiredVoiceFields = ["lexicalRegister", "sentenceCadence", "speechTactics", "informationPolicy", "listenerShift",
    "pressureShift", "baselineTone", "toneRange", "toneTriggers", "stressDelivery", "performanceCue", "toneMisreadRisk", "writerInstruction"] as const;
  if (voiceAnalyses.some(item => requiredVoiceFields.some(key => !item[key]?.trim()))) {
    throw builderConflict("本集人物声文分析尚未完成；请补齐说话机制、基准语气、语气变化触发、重音停连和防误演提示");
  }
  const voiceProbes = (dialogue.data.voiceProbes ?? []).filter(item => characterIds.includes(item.characterId) && activeAt(item, episode));
  if (characters.filter(item => item.role === "main").some(item => !voiceProbes.some(probe => probe.characterId === item.id))) {
    throw builderConflict("本集主要人物缺少声文压力测试；请先写明对象、目标、压力、策略与通过标准");
  }
  const variants = dialogue.data.variants.filter(item => characterIds.includes(item.characterId) && activeAt(item, episode));
  const relationships = dialogue.data.relationships.filter(item => item.characterIds.every(id => characterIds.includes(id)) && activeAt(item, episode));
  const sampleIds = new Set([...voices, ...voiceAnalyses, ...voiceProbes, ...variants, ...relationships].flatMap(item => item.sampleIds));
  const samples = dialogue.data.samples.filter(item => sampleIds.has(item.id));
  const rules = facts.data.rules.filter(item => ruleIds.includes(item.id) && activeAt(item, episode));
  if (rules.length !== new Set(ruleIds).size) throw builderConflict("本集引用了尚未生效或已失效的规则");
  const knowledge = facts.data.knowledge.filter(item => characterIds.includes(item.characterId) && activeAt(item, episode));
  const anchorIds = new Set([...characters, ...rules, ...knowledge].flatMap(item => item.anchorIds));
  samples.forEach(item => { if (item.anchorId) anchorIds.add(item.anchorId); });
  const anchors = analysis.data.anchors.filter(item => anchorIds.has(item.id));
  const payload = { projectId, episode, requirements: req.data, overseas, characters, knowledge, rules,
    decisions: facts.data.decisions.filter(item => item.status === "active" && activeAt(item, episode)),
    dialogue: { overall: dialogue.data.overall, voices, voiceAnalyses,
      referenceTransforms: (dialogue.data.referenceTransforms ?? []).filter(item => characterIds.includes(item.targetCharacterId)),
      voiceProbes, variants, relationships, samples,
      warnings: dialogue.data.warnings.filter(item => item.characterIds.some(id => characterIds.includes(id))),
      recurring: dialogue.data.recurring.filter(item => sampleIds.has(item.sampleId) && activeAt(item, episode)),
      growth: dialogue.data.growth.filter(item => characterIds.includes(item.characterId) && item.status === "established" && activeAt(item, episode)),
      pendingVerification: ["name_blind", "response", "pressure_probe", "tone_performance", "read_aloud", "reference_boundary"].filter(method =>
        !dialogue.data.reviews.some(item => item.method === method && item.status === "checked" && activeAt(item, episode))) },
    source: { documentId: req.data.sourceDocumentId, checksum: req.artifact.metadata.sourceChecksum, excerpts: anchors },
    provenance: [req, analysis, facts, dialogue].map(item => ({ artifactId: item.artifact.id, version: item.artifact.version, checksum: item.artifact.checksum })),
    validation: "内容已入包；仅验证出处和结构，不代表语义审查、读演或正文生成" };
  return { ...payload, inputChecksum: sha256(JSON.stringify(payload)) };
}
