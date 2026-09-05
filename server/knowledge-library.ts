import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type {
  EvidenceUnit,
  KnowledgeCard,
  KnowledgeCardMaturity,
  KnowledgeCardScore,
  KnowledgeCardStatus,
  KnowledgeCardVersion,
  KnowledgeCase,
  KnowledgeFeedback,
  KnowledgeFeedbackOutcome,
  KnowledgeEvidencePreview,
  KnowledgeMechanismContent,
  KnowledgeRightsStatus,
  KnowledgeRun,
  KnowledgeRunMode,
  KnowledgeSearchMode,
  KnowledgeSearchResult,
  KnowledgeSource,
  NovelEpisodeAlignment,
  SeriesAnalysisJob,
} from "../shared/types.js";
import { APP_DATA_DIR, ONNX_MODEL_CACHE_DIR, now } from "./config.js";
import type { DramaDatabase } from "./database.js";
import { chineseInteger, decodeText, parseNovelChapters, sha256 as textSha256 } from "./writing/parser.js";
import { parseSeriesSrt, type SeriesAnalysisCoordinator } from "./series-analysis.js";
import { readSeriesEvidenceQuality, SERIES_EVIDENCE_REVIEW_VERSION } from "./series-evidence-quality.js";
import type { SeriesLibraryService } from "./series-library.js";
import { runKnowledgeLearning, sealLearningPacket, KNOWLEDGE_LEARNING_VERSION, type LearningEvidence, type LearningRuntime } from "./knowledge-learning.js";
import { renderKnowledgeDialogueBible } from "./knowledge-dialogue.js";
import { knowledgeReferenceSnapshot, readKnowledgeProjectContext } from "./knowledge-project-context.js";
import { recallNovelChapters } from "./knowledge-retrieval.js";
import { ruleIndependenceIssues, sealRuleReview, runRuleReview, readRuleReviewDecision, type RuleCaseEvidence, type RuleReviewPacket } from "./knowledge-rule-review.js";

type LearnedBatch = Awaited<ReturnType<typeof runKnowledgeLearning>>;

type Row = Record<string, unknown>;
type RulePair = { key: string; leftId: string; rightId: string; fingerprint: string; packet?: RuleReviewPacket; error: string | null };

const TERMINAL_RUNS = new Set(["completed", "partial", "failed", "cancelled", "interrupted"]);
const TERMINAL_ANALYSIS = new Set(["completed", "partial", "failed", "cancelled", "interrupted"]);
const VECTOR_MODEL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const MAX_LOG = 100_000;
const GENERIC_SPEAKERS = new Set(["人物", "角色甲", "角色乙", "男人", "女人", "众人", "旁白", "系统"]);


function hash(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function json<T>(value: unknown, fallback: T): T {
  try { return JSON.parse(String(value ?? "")) as T; } catch { return fallback; }
}

function mapCase(row: Row): KnowledgeCase {
  const metrics = json<KnowledgeCase["metrics"]>(row.metrics_json, {
    novelChapters: 0, seriesEpisodes: 0, parsedEpisodes: 0, alignedEpisodes: 0,
    publishedCards: 0, reviewCards: 0, unresolvedEpisodes: 0,
  });
  return {
    id: String(row.id), title: String(row.title), novelLibraryItemId: String(row.novel_library_item_id),
    seriesLibraryItemId: String(row.series_library_item_id), rightsStatus: String(row.rights_status) as KnowledgeRightsStatus,
    analysisAuthorized: Number(row.analysis_authorized) === 1, fullTextAuthorized: Number(row.full_text_authorized) === 1,
    globalMechanismAuthorized: Number(row.global_mechanism_authorized) === 1, status: String(row.status) as KnowledgeCase["status"],
    sourceFingerprint: String(row.source_fingerprint), activeRunId: row.active_run_id ? String(row.active_run_id) : null,
    metrics, createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function mapRun(row: Row): KnowledgeRun {
  return {
    id: String(row.id), caseId: String(row.case_id), mode: String(row.mode) as KnowledgeRunMode,
    status: String(row.status) as KnowledgeRun["status"], stage: String(row.stage), episodeStart: Number(row.episode_start),
    episodeEnd: Number(row.episode_end), progressCurrent: Number(row.progress_current), progressTotal: Number(row.progress_total),
    linkedSeriesAnalysisJobId: row.linked_series_analysis_job_id ? String(row.linked_series_analysis_job_id) : null,
    outputDir: String(row.output_dir), error: row.error ? String(row.error) : null, log: String(row.log ?? ""),
    retryOf: row.retry_of ? String(row.retry_of) : null, createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

function mapSource(row: Row): KnowledgeSource {
  return {
    id: String(row.id), caseId: String(row.case_id), kind: String(row.kind) as KnowledgeSource["kind"], title: String(row.title),
    sourceUrl: row.source_url ? String(row.source_url) : null, localPath: String(row.local_path), checksum: String(row.checksum),
    rightsStatus: String(row.rights_status) as KnowledgeRightsStatus, fullTextAuthorized: Number(row.full_text_authorized) === 1,
    globalMechanismAuthorized: Number(row.global_mechanism_authorized) === 1,
    metadata: json<Record<string, unknown>>(row.metadata_json, {}), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function mapCard(row: Row): KnowledgeCard {
  return {
    id: String(row.id), caseId: String(row.case_id), mechanismKey: String(row.mechanism_key),
    status: String(row.status) as KnowledgeCardStatus, maturity: String(row.maturity) as KnowledgeCardMaturity,
    manualMaturity: Number(row.manual_maturity) === 1,
    suspensionReason: row.suspension_reason === "fulltext_revoked" || row.suspension_reason === "manual" ? row.suspension_reason : null,
    activeVersion: Number(row.active_version), supportingCaseIds: json<string[]>(row.supporting_case_ids_json, []),
    content: json<KnowledgeMechanismContent>(row.content_json, {} as KnowledgeMechanismContent),
    score: json<KnowledgeCardScore>(row.score_json, { evidence: 0, causality: 0, transferability: 0, originality: 0, total: 0, hardFailures: [] }),
    evidenceRefs: json<string[]>(row.evidence_refs_json, []), rankWeight: Number(row.rank_weight ?? 1),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function queryTerms(text: string) {
  const terms = new Set(text.toLowerCase().match(/[a-z\d_]{2,}/g) ?? []);
  for (const run of text.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let size = 2; size <= Math.min(4, run.length); size += 1) {
      for (let index = 0; index <= run.length - size; index += 1) terms.add(run.slice(index, index + size));
    }
  }
  return terms;
}

function ftsQuery(query: string) {
  const normalized = query.replace(/["*:^(){}\[\]]/g, " ").trim();
  if (normalized.length < 3) return null;
  const phrases = [...new Set([
    normalized,
    ...(normalized.match(/[\u3400-\u9fff]{3,8}/g) ?? []),
    ...(normalized.toLowerCase().match(/[a-z\d_]{3,}/g) ?? []),
  ])].slice(0, 12);
  return phrases.map((term) => `"${term.replace(/"/g, "")}"`).join(" OR ");
}

function normalizedChinese(value: string) {
  return value.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

export function originalityFailures(content: KnowledgeMechanismContent, prohibitedTerms: string[], sourceText: string) {
  // Tags/level/medium are also public content; names cannot escape through metadata fields.
  const strings=(value:unknown):string[]=>typeof value==="string"?[value]:Array.isArray(value)?value.flatMap(strings):value&&typeof value==="object"?Object.values(value).flatMap(strings):[];
  const serialized = strings(content).join("\n");
  const normalized = normalizedChinese(serialized);
  const failures: string[] = [];
  for (const term of prohibitedTerms.map(normalizedChinese).filter((term) => term.length >= 2)) {
    if (normalized.includes(term)) failures.push(`包含受限专名：${term}`);
  }
  const compactSource = normalizedChinese(sourceText);
  for (let index = 0; index <= normalized.length - 13; index += 1) {
    const span = normalized.slice(index, index + 13);
    if (compactSource.includes(span)) {
      failures.push("与来源存在超过12字的连续重合");
      break;
    }
  }
  return [...new Set(failures)];
}

function cardText(content: KnowledgeMechanismContent) {
  return `${content.problem}\n${content.mechanism}\n${content.procedure.join("\n")}\n${content.useWhen.join(" ")}\n${content.avoidWhen.join(" ")}\n${content.test}\n${content.risks.join(" ")}\n${content.tags.join(" ")}\n${Object.values(content.facets ?? {}).flat().join(" ")}`;
}

type KnowledgeNovelChapter = {
  number: number;
  declaredNumber: number;
  title: string;
  startOffset: number;
  endOffset: number;
  content: string;
  checksum: string;
};

function knowledgeNovelChapters(documentId: string, documentChecksum: string, raw: string, expectedCount: number) {
  try {
    const strict = parseNovelChapters(documentId, documentChecksum, raw, 1, Number.MAX_SAFE_INTEGER);
    if (!expectedCount || strict.length === expectedCount) return strict.map((chapter): KnowledgeNovelChapter => ({
      number: chapter.chapterNumber, declaredNumber: chapter.chapterNumber, title: chapter.title,
      startOffset: chapter.startOffset, endOffset: chapter.endOffset,
      content: raw.slice(chapter.startOffset, chapter.endOffset).replace(/^[^\n]*\n?/, "").trim(), checksum: chapter.checksum,
    }));
  } catch {
    // Some downloaded catalogues contain a few incorrect or missing printed
    // chapter numbers while retaining one immutable divider per catalog item.
  }
  const divider = /^[\t ]*-{20,}[\t ]*$/gm;
  const boundaries = [...raw.matchAll(divider)];
  const segments: Array<{ start: number; end: number; text: string }> = [];
  let start = 0;
  for (const boundary of boundaries) {
    const end = boundary.index ?? start;
    segments.push({ start, end, text: raw.slice(start, end) });
    start = end + boundary[0].length;
  }
  if (start < raw.length) segments.push({ start, end: raw.length, text: raw.slice(start) });
  const headingPatterns = [
    /^[\t ]*(?:#{1,6}[\t ]*)?第[\t ]*([零〇一二三四五六七八九十百千万\d]+)[\t ]*章(?:[\t ]+|[：:、.-]*)(.*?)[\t ]*$/m,
    /^[\t ]*([零〇一二三四五六七八九十百千万两]+)[\t ]*章[\t ]+(.*?)[\t ]*$/m,
    /^[\t ]*第[\t ]*(\d+)[\t ]+(.*?)[\t ]*$/m,
  ];
  const chapters = segments.flatMap((segment) => {
    const match = headingPatterns.map((pattern) => pattern.exec(segment.text)).find(Boolean);
    if (!match || match.index == null) return [];
    const declaredNumber = chineseInteger(match[1]);
    const bodyStart = match.index + match[0].length;
    const content = segment.text.slice(bodyStart).trim();
    return [{ segment, declaredNumber, title: match[2]?.trim() || "未命名章节", content }];
  });
  if (expectedCount && chapters.length !== expectedCount) {
    throw new Error(`小说目录声明 ${expectedCount} 章，但原文件仅识别 ${chapters.length} 个可定位章节段`);
  }
  return chapters.map((chapter, index): KnowledgeNovelChapter => ({
    number: index + 1,
    declaredNumber: chapter.declaredNumber,
    title: chapter.title,
    startOffset: chapter.segment.start,
    endOffset: chapter.segment.end,
    content: chapter.content,
    checksum: textSha256(chapter.content),
  }));
}

const STRUCTURE_SIGNAL_RULES = {
  goal: /(?:想要|要去|必须|打算|准备|决定|企图|目标|任务|不得不)/u,
  action: /(?:抓|杀|救|查|骗|逼|打|偷|抢|拿|给|派|送|追|逃|审|谈|买|卖|闯|潜入|公开|拒绝)/u,
  resistance: /(?:阻止|反对|拒绝|威胁|怀疑|审问|追杀|围堵|背叛|暴露|陷阱|危险|敌人|对手)/u,
  result: /(?:于是|因此|结果|终于|成功|失败|得到|失去|拿到|救下|死了|逃走|落网|奖励|惩罚)/u,
  stateChange: /(?:成为|变成|升任|降职|受伤|死亡|信任|怀疑|暴露|觉醒|升级|获得|失去|翻脸|决裂)/u,
  promise: /(?:答应|承诺|发誓|约定|以后|一定|早晚|等着|会让|必须完成|报仇|偿还|兑现)/u,
} as const;

type StructureSignals = Record<keyof typeof STRUCTURE_SIGNAL_RULES, string[]>;

function structuralSignals(text: string): StructureSignals {
  const sentences = text.split(/(?<=[。！？!?])|\n+/).map((sentence) => sentence.trim()).filter(Boolean);
  return Object.fromEntries(Object.entries(STRUCTURE_SIGNAL_RULES).map(([key, pattern]) => [key,
    sentences.filter((sentence) => pattern.test(sentence)).slice(0, 6).map((sentence) => sentence.slice(0, 96)),
  ])) as StructureSignals;
}

function signalTerms(signals: StructureSignals) {
  return Object.fromEntries(Object.entries(signals).map(([key, phrases]) => [key, new Set((phrases as string[]).flatMap((phrase) => [...queryTerms(phrase)]).filter((term) => term.length >= 2))])) as Record<keyof StructureSignals, Set<string>>;
}

export class KnowledgeLibraryService {
  private readonly root = join(APP_DATA_DIR, "knowledge", "cases");
  private readonly timer: ReturnType<typeof setInterval>;
  private pumping = false;
  private vectorExtractor: Promise<any> | null = null;
  private readonly learningControllers = new Map<string, AbortController>();
  private ruleController: AbortController | null = null;
  private ruleSignature = "";
  private rulePairsCache: RulePair[] = [];
  private stopped = false;

  constructor(
    private readonly database: DramaDatabase,
    private readonly seriesLibrary: SeriesLibraryService,
    private readonly seriesAnalysis: SeriesAnalysisCoordinator,
    private readonly learningRuntime?: LearningRuntime,
  ) {
    mkdirSync(this.root, { recursive: true });
    this.database.db.prepare(`UPDATE knowledge_runs SET status='queued',stage='resume',updated_at=?
      WHERE status IN ('indexing','aligning','distilling','validating')`).run(now());
    // Legacy keyword matches are recall candidates, not completed causal review.
    for (const item of this.listCases()) this.refreshCaseMetrics(item.id);
    this.database.db.prepare("UPDATE knowledge_rule_reviews SET status='queued',error='核心重启，复用已完成复核断点后续跑' WHERE status='running'").run();
    this.timer = setInterval(() => void this.pump(), 2500);
    this.timer.unref();
    queueMicrotask(() => void this.pump());
  }

  stop() { this.stopped = true; clearInterval(this.timer); for (const controller of this.learningControllers.values()) controller.abort(); this.ruleController?.abort(); }

  listCases() {
    return (this.database.db.prepare("SELECT * FROM knowledge_cases ORDER BY updated_at DESC").all() as Row[]).map(mapCase);
  }

  getCase(id: string) {
    const row = this.database.db.prepare("SELECT * FROM knowledge_cases WHERE id=?").get(id) as Row | undefined;
    return row ? mapCase(row) : null;
  }

  listSources(caseId: string) {
    return (this.database.db.prepare("SELECT * FROM knowledge_sources WHERE case_id=? ORDER BY created_at").all(caseId) as Row[]).map(mapSource);
  }

  listRuns(caseId?: string) {
    const rows = caseId
      ? this.database.db.prepare("SELECT * FROM knowledge_runs WHERE case_id=? ORDER BY created_at DESC").all(caseId)
      : this.database.db.prepare("SELECT * FROM knowledge_runs ORDER BY created_at DESC").all();
    return (rows as Row[]).map(mapRun);
  }

  getRun(id: string) {
    const row = this.database.db.prepare("SELECT * FROM knowledge_runs WHERE id=?").get(id) as Row | undefined;
    return row ? mapRun(row) : null;
  }

  listCards(values: { caseId?: string; status?: KnowledgeCardStatus } = {}) {
    const conditions: string[] = [];
    const params: string[] = [];
    if (values.caseId) { conditions.push("case_id=?"); params.push(values.caseId); }
    if (values.status) { conditions.push("status=?"); params.push(values.status); }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    return (this.database.db.prepare(`SELECT * FROM knowledge_cards ${where} ORDER BY rank_weight DESC,updated_at DESC`).all(...params) as Row[]).map(mapCard);
  }

  getCard(id: string) {
    const row = this.database.db.prepare("SELECT * FROM knowledge_cards WHERE id=?").get(id) as Row | undefined;
    return row ? mapCard(row) : null;
  }

  listCardVersions(cardId: string) {
    return (this.database.db.prepare("SELECT * FROM knowledge_card_versions WHERE card_id=? ORDER BY version DESC").all(cardId) as Row[])
      .map((row): KnowledgeCardVersion => ({
        id: String(row.id), cardId: String(row.card_id), version: Number(row.version),
        content: json<KnowledgeMechanismContent>(row.content_json, {} as KnowledgeMechanismContent),
        score: json<KnowledgeCardScore>(row.score_json, { evidence: 0, causality: 0, transferability: 0, originality: 0, total: 0, hardFailures: [] }),
        evidenceRefs: json<string[]>(row.evidence_refs_json, []), createdAt: String(row.created_at),
      }));
  }

  listAlignments(caseId: string) {
    return (this.database.db.prepare("SELECT * FROM knowledge_alignments WHERE case_id=? ORDER BY episode_number").all(caseId) as Row[])
      .map((row): NovelEpisodeAlignment => ({
        id: String(row.id), caseId: String(row.case_id), episodeNumber: Number(row.episode_number),
        chapterStart: row.chapter_start == null ? null : Number(row.chapter_start), chapterEnd: row.chapter_end == null ? null : Number(row.chapter_end),
        status: String(row.status) as NovelEpisodeAlignment["status"], score: Number(row.score), rationale: String(row.rationale),
        evidenceUnitIds: json<string[]>(row.evidence_unit_ids_json, []), createdAt: String(row.created_at),
        chapterNumbers: json<number[]>(row.chapter_numbers_json, []),
        method: row.method === KNOWLEDGE_LEARNING_VERSION ? "codex_causal_review" : "lexical_candidate",
        sceneMappings: json<NovelEpisodeAlignment["sceneMappings"]>(row.scene_mappings_json, []),
      }));
  }

  listArtifacts(caseId: string) {
    return (this.database.db.prepare("SELECT * FROM knowledge_artifacts WHERE case_id=? ORDER BY created_at DESC").all(caseId) as Row[])
      .map((row) => ({ id: String(row.id), caseId: String(row.case_id), runId: row.run_id ? String(row.run_id) : null,
        kind: String(row.kind), title: String(row.title), path: String(row.path), checksum: String(row.checksum),
        metadata: json<Record<string, unknown>>(row.metadata_json, {}), createdAt: String(row.created_at) }));
  }

  artifactForOpen(caseId: string, artifactId: string) {
    if (!this.getCase(caseId)?.analysisAuthorized) throw new Error("本案例尚未授权本机分析");
    const artifact = this.listArtifacts(caseId).find(item => item.id === artifactId);
    if (!artifact || !existsSync(artifact.path) || !statSync(artifact.path).isFile()) throw new Error("资料产物不存在");
    const actual = realpathSync(artifact.path);
    if (!actual.startsWith(`${realpathSync(join(this.root, caseId))}/`) || ![".json", ".md", ".txt", ".srt"].includes(extname(actual).toLowerCase())) throw new Error("只允许打开本案例登记的文本证据产物");
    if (hash(readFileSync(actual)) !== artifact.checksum) throw new Error("资料产物已变化，须先复核版本，不能打开为已登记证据");
    return { ...artifact, path: actual };
  }

  evidencePreview(caseId: string, unitId: string): KnowledgeEvidencePreview {
    const item = this.getCase(caseId);
    if (!item?.analysisAuthorized || !item.fullTextAuthorized) throw new Error("查看原文摘录需要本案例的本机全文授权");
    const unit = this.database.db.prepare("SELECT * FROM knowledge_evidence_units WHERE id=? AND case_id=?").get(unitId, caseId) as Row | undefined;
    if (!unit) throw new Error("本案例中不存在该证据坐标");
    const source = this.listSources(caseId).find(candidate => candidate.id === unit.source_id);
    if (!source || !source.fullTextAuthorized || !existsSync(source.localPath)) throw new Error("证据来源不可用或未授权");
    const bytes = readFileSync(source.localPath);
    if (hash(bytes) !== source.checksum) throw new Error("证据来源已变化，不能把新内容当作已核旧版");
    let content: string | undefined;
    if (unit.source_kind === "novel" && unit.unit_kind === "chapter") {
      const chapter = knowledgeNovelChapters(source.id, source.checksum, decodeText(bytes), item.metrics.novelChapters).find(chapter => chapter.number === Number(unit.chapter_number));
      if (chapter && chapter.checksum === unit.checksum) content = chapter.content;
    } else if (unit.source_kind === "screenplay" && unit.unit_kind === "line") {
      content = bytes.toString("utf8").split(/\r?\n/).find(line => hash(line) === unit.checksum);
    }
    if (!content) throw new Error("已登记证据单元无法与来源版本核对");
    const metadata = json<Record<string, unknown>>(unit.metadata_json, {});
    return { id: unitId, caseId, sourceKind: String(unit.source_kind), locator: String(unit.locator), sourceChecksum: source.checksum,
      unitChecksum: String(unit.checksum), excerpt: content.slice(0, 300), truncated: content.length > 300,
      reviewRequired: metadata.reviewRequired === true, evidenceCoordinates: Array.isArray(metadata.evidence) ? metadata.evidence.filter((value): value is string => typeof value === "string") : [] };
  }

  createCase(values: {
    title?: string;
    novelLibraryItemId: string;
    seriesLibraryItemId: string;
    rightsStatus: KnowledgeRightsStatus;
    analysisAuthorized: true;
    fullTextAuthorized?: boolean;
    globalMechanismAuthorized?: boolean;
  }) {
    if (!values.analysisAuthorized) throw new Error("必须确认有权分析本机材料");
    const novel = this.database.listNovelLibraryItems().find((item) => item.id === values.novelLibraryItemId);
    const series = this.seriesLibrary.get(values.seriesLibraryItemId);
    if (!novel) throw new Error("小说书库条目不存在");
    if (!series) throw new Error("短剧资料条目不存在");
    const novelPath = novel.outputFiles.find((path) => existsSync(path));
    if (!novelPath) throw new Error("小说原文文件已离线");
    if (series.status === "offline") throw new Error("短剧视频目录已离线");
    const fingerprint = hash(`${novel.checksumByPath[novelPath] ?? hash(readFileSync(novelPath))}\n${series.episodes.map((episode) => episode.sha256).join("\n")}`);
    const existing = this.database.db.prepare("SELECT * FROM knowledge_cases WHERE source_fingerprint=?").get(fingerprint) as Row | undefined;
    if (existing) return mapCase(existing);
    const id = randomUUID();
    const timestamp = now();
    const metrics: KnowledgeCase["metrics"] = {
      novelChapters: novel.chapterCount, seriesEpisodes: series.episodeCount, parsedEpisodes: 0,
      alignedEpisodes: 0, publishedCards: 0, reviewCards: 0, unresolvedEpisodes: series.episodeCount,
    };
    this.database.db.prepare(`INSERT INTO knowledge_cases(
      id,title,novel_library_item_id,series_library_item_id,rights_status,analysis_authorized,
      full_text_authorized,global_mechanism_authorized,status,source_fingerprint,metrics_json,created_at,updated_at
    ) VALUES(?,?,?,?,?,1,?,?, 'ready',?,?,?,?)`).run(
      id, values.title?.trim() || `${novel.title} ↔ ${series.title}`, novel.id, series.id, values.rightsStatus,
      values.fullTextAuthorized ? 1 : 0, values.globalMechanismAuthorized ? 1 : 0, fingerprint, JSON.stringify(metrics), timestamp, timestamp,
    );
    const insertSource = this.database.db.prepare(`INSERT INTO knowledge_sources(
      id,case_id,kind,title,source_url,local_path,checksum,rights_status,full_text_authorized,
      global_mechanism_authorized,metadata_json,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    insertSource.run(randomUUID(), id, "novel", novel.title, novel.sourceUrl, novelPath,
      novel.checksumByPath[novelPath] ?? hash(readFileSync(novelPath)), values.rightsStatus,
      values.fullTextAuthorized ? 1 : 0, values.globalMechanismAuthorized ? 1 : 0,
      JSON.stringify({ author: novel.author, chapterCount: novel.chapterCount, provider: novel.provider }), timestamp, timestamp);
    insertSource.run(randomUUID(), id, "series", series.title, series.sourceUrl, series.rootPath,
      hash(series.episodes.map((episode) => episode.sha256).join("\n")), values.rightsStatus,
      values.fullTextAuthorized ? 1 : 0, values.globalMechanismAuthorized ? 1 : 0,
      JSON.stringify({ episodeCount: series.episodeCount, totalDurationSeconds: series.totalDurationSeconds }), timestamp, timestamp);
    return this.getCase(id)!;
  }

  startRun(caseId: string, mode: KnowledgeRunMode, retryOf: string | null = null) {
    const item = this.getCase(caseId);
    if (!item) throw new Error("资料案例不存在");
    if (!item.analysisAuthorized) throw new Error("案例未授权分析");
    const series = this.seriesLibrary.get(item.seriesLibraryItemId);
    if (!series || series.status === "offline") throw new Error("短剧视频目录已离线");
    const active = this.listRuns(caseId).find((run) => !TERMINAL_RUNS.has(run.status));
    if (active) return active;
    const canaryEpisodes=series.episodes.filter(episode=>episode.episode<=3);
    const completedCanary = this.listRuns(caseId).some((run) => {
      if(run.mode!=="canary"||run.status!=="completed"||!run.linkedSeriesAnalysisJobId)return false;
      const analysis=this.seriesAnalysis.get(run.linkedSeriesAnalysisJobId);
      if(analysis?.engine!=="evidence"||!canaryEpisodes.length)return false;
      return canaryEpisodes.every(source=>{
        const episode=analysis.episodes.find(episode=>episode.episode===source.episode);
        if(episode?.status!=="completed"||episode.sha256!==source.sha256||!episode.breakdownPath||!episode.provenancePath||!episode.transcriptPath)return false;
        try { return readSeriesEvidenceQuality(dirname(episode.breakdownPath),episode.breakdownPath,episode.provenancePath,parseSeriesSrt(readFileSync(episode.transcriptPath,"utf8"))).passed; }
        catch { return false; }
      });
    });
    if(mode==="full"&&!completedCanary)throw new Error("前三集试跑尚未通过当前证据门禁，不能启动全剧；请先完成或重试canary");
    const episodeStart = mode === "canary" ? series.episodes[0].episode : series.episodes.find(episode=>episode.episode>3)?.episode;
    const episodeEnd = mode === "canary" ? Math.min(3, series.episodes.at(-1)!.episode) : series.episodes.at(-1)!.episode;
    if (episodeStart == null || episodeStart > episodeEnd) throw new Error("没有需要处理的集数");
    const id = randomUUID();
    const outputDir = join(this.root, caseId, mode === "canary" ? "canary" : "full");
    mkdirSync(outputDir, { recursive: true });
    const timestamp = now();
    this.database.db.prepare(`INSERT INTO knowledge_runs(
      id,case_id,mode,status,stage,episode_start,episode_end,progress_total,output_dir,retry_of,created_at,updated_at
    ) VALUES(?,?,?,'queued','queued',?,?,?,?,?,?,?)`).run(
      id, caseId, mode, episodeStart, episodeEnd, episodeEnd - episodeStart + 1, outputDir, retryOf, timestamp, timestamp,
    );
    this.database.db.prepare("UPDATE knowledge_cases SET active_run_id=?,status='running',updated_at=? WHERE id=?").run(id, timestamp, caseId);
    queueMicrotask(() => void this.pump());
    return this.getRun(id)!;
  }

  cancelRun(id: string) {
    const run = this.getRun(id);
    if (!run) return null;
    this.learningControllers.get(id)?.abort();
    if (run.linkedSeriesAnalysisJobId) this.seriesAnalysis.cancel(run.linkedSeriesAnalysisJobId);
    this.updateRun(id, { status: "cancelled", stage: "cancelled", error: "已由用户取消", completedAt: now() });
    this.database.db.prepare("UPDATE knowledge_cases SET status='partial',updated_at=? WHERE id=?").run(now(), run.caseId);
    return this.getRun(id);
  }

  retryRun(id: string) {
    const run = this.getRun(id);
    if (!run) return null;
    if (!TERMINAL_RUNS.has(run.status)) throw new Error("资料库任务仍在执行");
    return this.startRun(run.caseId, run.mode, run.id);
  }

  private updateRun(id: string, patch: Partial<KnowledgeRun>) {
    const columns: Record<string, string> = {
      status: "status", stage: "stage", progressCurrent: "progress_current", progressTotal: "progress_total",
      linkedSeriesAnalysisJobId: "linked_series_analysis_job_id", error: "error", log: "log", completedAt: "completed_at",
    };
    const entries = Object.entries(patch).filter(([key, value]) => columns[key] && value !== undefined);
    if (!entries.length) return;
    this.database.db.prepare(`UPDATE knowledge_runs SET ${entries.map(([key]) => `${columns[key]}=?`).join(",")},updated_at=? WHERE id=?`)
      .run(...entries.map(([, value]) => value as string | number | null), now(), id);
  }

  private log(id: string, line: string) {
    const run = this.getRun(id);
    if (run) this.updateRun(id, { log: `${run.log}${line}\n`.slice(-MAX_LOG) });
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const runs = this.listRuns().filter((run) => !TERMINAL_RUNS.has(run.status));
      for (const run of runs) await this.advance(run);
      void this.advanceRuleReviews();
    } finally { this.pumping = false; }
  }

  private async advance(run: KnowledgeRun) {
    try {
      if (run.status === "queued") {
        this.updateRun(run.id, { status: "indexing", stage: "index_sources" });
        this.log(run.id, "开始校验并索引小说原文");
        await this.indexNovel(run.caseId);
        const item = this.getCase(run.caseId)!;
        const series = this.seriesLibrary.get(item.seriesLibraryItemId)!;
        const expected=series.episodes.filter(episode=>episode.episode>=run.episodeStart&&episode.episode<=run.episodeEnd);
        const reusable=this.seriesAnalysis.list().find(job=>job.engine!=="evidence"&&resolve(job.sourceDir)===resolve(series.rootPath)&&TERMINAL_ANALYSIS.has(job.status)&&expected.every(source=>job.episodes.some(episode=>episode.episode===source.episode&&episode.sha256===source.sha256&&episode.screenplayPath&&existsSync(episode.screenplayPath))));
        const analysis = reusable ?? this.seriesAnalysis.start({
          sourceDir: series.rootPath, outputDir: series.rootPath, title: series.title,
          episodeStart: run.episodeStart, episodeEnd: run.episodeEnd, analysisDepth: "deep", engine: "quick",
          rightsConfirmed: true,
        });
        this.updateRun(run.id, { status: "parsing", stage: "candidate_parse", linkedSeriesAnalysisJobId: analysis.id });
        this.log(run.id, reusable?`复用已登记同源候选稿：第${run.episodeStart}—${run.episodeEnd}集；不重复调用百炼，接续Codex证据解析`:`已启动百炼快速候选稿：第${run.episodeStart}—${run.episodeEnd}集；不附加模型审计，候选稿不参与蒸馏，后续证据解析走Codex`);
        return;
      }
      if (run.status !== "parsing" || !run.linkedSeriesAnalysisJobId) return;
      const analysis = this.seriesAnalysis.get(run.linkedSeriesAnalysisJobId);
      if (!analysis) throw new Error("关联的剧本解析任务不存在");
      this.updateRun(run.id, { progressCurrent: analysis.progressCurrent, progressTotal: analysis.progressTotal });
      if (!TERMINAL_ANALYSIS.has(analysis.status)) {
        if (analysis.engine === "evidence") {
          const completed = analysis.episodes.filter(episode => {
            if (episode.status !== "completed" || !episode.screenplayPath || !existsSync(episode.screenplayPath)) return false;
            return !this.analysisEpisodeIndexed(run.caseId, episode);
          });
          if (completed.length) {
            await this.indexAnalysis(run, { ...analysis, episodes: completed });
            this.refreshCaseMetrics(run.caseId);
            this.log(run.id, `已登记通过证据门禁的第${completed.map(episode => episode.episode).join("、")}集；其余剧集继续解析`);
          }
        }
        return;
      }
      if (analysis.status === "interrupted") {
        if (!existsSync(analysis.sourceDir)) {
          if (run.stage !== "source_offline") {
            this.updateRun(run.id, { stage: "source_offline", error: "源视频目录已离线，保留进度；目录恢复后自动从检查点继续" });
            this.log(run.id, "源视频目录离线，暂停重试；不把后续未执行集数记为解析失败，不追加模型请求");
          }
          return;
        }
        const retried = this.seriesAnalysis.retry(analysis.id);
        if (!retried) throw new Error(analysis.error ?? "剧本证据解析已中断");
        this.updateRun(run.id, { linkedSeriesAnalysisJobId: retried.id, stage: analysis.engine === "evidence" ? "evidence_parse" : "candidate_parse", error: null });
        this.log(run.id, "解析中断后已从有效检查点自动重试");
        return;
      }
      if (run.stage === "candidate_parse") {
        const candidatePaths=analysis.episodes.filter(episode=>episode.episode>=run.episodeStart&&episode.episode<=run.episodeEnd).flatMap(episode=>[episode.screenplayPath,episode.provenancePath]).filter((path):path is string=>Boolean(path)&&existsSync(path!));
        for (const path of candidatePaths) {
          this.insertArtifact(run.caseId, run.id, "candidate_screenplay", `全模态候选稿 · ${basename(path)}`, path,
            { validated: false, providerJobId: analysis.id, engine: analysis.engine });
        }
        const missingCandidates=Array.from({length:run.episodeEnd-run.episodeStart+1},(_,index)=>run.episodeStart+index)
          .filter(number=>!analysis.episodes.some(episode=>episode.episode===number&&episode.screenplayPath&&existsSync(episode.screenplayPath)&&readFileSync(episode.screenplayPath,"utf8").trim()));
        if(missingCandidates.length)throw new Error(`百炼提取尚未完成：第${missingCandidates.join("、")}集缺少候选稿；${analysis.error??analysis.status}。保留已提取结果，重试补齐后再进入Codex证据解析，不以其他模式代跑。`);
        const item = this.getCase(run.caseId)!;
        const series = this.seriesLibrary.get(item.seriesLibraryItemId)!;
        const evidence = this.seriesAnalysis.start({
          sourceDir: series.rootPath, outputDir: join(run.outputDir, "evidence"), title: series.title,
          episodeStart: run.episodeStart, episodeEnd: run.episodeEnd, analysisDepth: "deep", engine: "evidence", candidateJobId: analysis.id,
          transcriptRoot: series.rootPath, rightsConfirmed: true,
        });
        this.updateRun(run.id, { stage: "evidence_parse", linkedSeriesAnalysisJobId: evidence.id, progressCurrent: 0, progressTotal: evidence.progressTotal });
        this.log(run.id, "候选稿已隔离保存，开始生成 breakdown + screenplay + provenance 证据合同");
        return;
      }
      if (["failed", "cancelled"].includes(analysis.status)) throw new Error(analysis.error ?? "剧本证据解析失败");
      this.updateRun(run.id, { status: "aligning", stage: "alignment" });
      await this.indexAnalysis(run, analysis);
      const learned = await this.buildAlignments(run, analysis);
      this.updateRun(run.id, { status: "distilling", stage: "distillation" });
      await this.distill(run, analysis, learned);
      this.updateRun(run.id, { status: "validating", stage: "validation" });
      const failedEpisodes = analysis.episodes.filter((episode) => episode.status !== "completed").length;
      const learningIssues = learned.reduce((sum, batch) => sum + batch.review.alignmentDecisions.filter(decision => !decision.accepted).length + batch.review.moduleIssues.length, 0);
      const finalStatus = failedEpisodes || learningIssues ? "partial" : "completed";
      this.updateRun(run.id, { status: finalStatus, stage: "complete", progressCurrent: analysis.progressCurrent,
        progressTotal: analysis.progressTotal, error: [failedEpisodes ? `${failedEpisodes} 集未通过证据校验` : "", learningIssues ? `${learningIssues} 项因果/模块复核未通过，相关机制未自动发布` : ""].filter(Boolean).join("；") || null, completedAt: now() });
      this.refreshCaseMetrics(run.caseId);
      const item = this.getCase(run.caseId)!;
      this.database.db.prepare("UPDATE knowledge_cases SET active_run_id=NULL,status=?,updated_at=? WHERE id=?")
        .run(finalStatus === "completed" ? "published" : "partial", now(), run.caseId);
      if (run.mode === "canary" && finalStatus === "completed") {
        if(this.seriesLibrary.get(item.seriesLibraryItemId)?.episodes.some(episode=>episode.episode>3)) {
          this.log(run.id, "3集试跑已通过，自动进入第4集至全剧流水线");
          this.startRun(item.id, "full");
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.getRun(run.id)?.status === "cancelled") return;
      this.updateRun(run.id, { status: "failed", stage: "failed", error: message, completedAt: now() });
      this.database.db.prepare("UPDATE knowledge_cases SET status='failed',updated_at=? WHERE id=?").run(now(), run.caseId);
      this.log(run.id, `失败：${message}`);
    }
  }

  private async indexNovel(caseId: string) {
    const item = this.getCase(caseId)!;
    const source = this.listSources(caseId).find((candidate) => candidate.kind === "novel");
    if (!source || !existsSync(source.localPath)) throw new Error("小说原文已离线");
    if (hash(readFileSync(source.localPath)) !== source.checksum) throw new Error("小说原文校验和已变化，需重新配对案例");
    const raw = decodeText(readFileSync(source.localPath));
    const chapters = knowledgeNovelChapters(source.id, source.checksum, raw, item.metrics.novelChapters);
    this.database.db.exec("BEGIN IMMEDIATE");
    try {
      const oldUnits = this.database.db.prepare("SELECT id,unit_kind,chapter_number FROM knowledge_evidence_units WHERE case_id=? AND source_id=?").all(caseId, source.id) as Array<{ id: string; unit_kind: string; chapter_number: number }>;
      const stableIds=new Map(oldUnits.map(unit=>[`${unit.unit_kind}:${unit.chapter_number}`,unit.id]));
      for (const unit of oldUnits) this.database.db.prepare("DELETE FROM knowledge_fulltext_fts WHERE unit_id=?").run(unit.id);
      this.database.db.prepare("DELETE FROM knowledge_evidence_units WHERE case_id=? AND source_id=?").run(caseId, source.id);
      const insertUnit = this.database.db.prepare(`INSERT INTO knowledge_evidence_units(
        id,case_id,source_id,source_kind,unit_kind,locator,chapter_number,checksum,confidence,metadata_json,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
      const insertFts = this.database.db.prepare(`INSERT INTO knowledge_fulltext_fts(case_id,source_id,unit_id,source_kind,locator,content) VALUES(?,?,?,?,?,?)`);
      for (const chapter of chapters) {
        const unitId = stableIds.get(`chapter:${chapter.number}`)??randomUUID();
        const locator = `第${chapter.number}章《${chapter.title}》`;
        insertUnit.run(unitId, caseId, source.id, "novel", "chapter", locator, chapter.number,
          chapter.checksum, 1, JSON.stringify({ title: chapter.title, declaredChapterNumber: chapter.declaredNumber,
            numberingRepaired: chapter.declaredNumber !== chapter.number, startOffset: chapter.startOffset, endOffset: chapter.endOffset }), now());
        if (item.fullTextAuthorized) insertFts.run(caseId, source.id, unitId, "novel", locator, chapter.content);
        const signals = structuralSignals(chapter.content);
        const structurePayload = { schema: "dramaflow-novel-event-signals/v1", chapter: chapter.number,
          goal: signals.goal, action: signals.action, resistance: signals.resistance, result: signals.result,
          stateChange: signals.stateChange, promiseRecovery: signals.promise };
        insertUnit.run(stableIds.get(`beat:${chapter.number}`)??randomUUID(), caseId, source.id, "novel", "beat", `${locator}:结构`, chapter.number,
          hash(JSON.stringify(structurePayload)), 0.72, JSON.stringify(structurePayload), now());
      }
      this.database.db.exec("COMMIT");
    } catch (error) {
      this.database.db.exec("ROLLBACK");
      throw error;
    }
    const metrics = { ...item.metrics, novelChapters: chapters.length };
    this.database.db.prepare("UPDATE knowledge_cases SET metrics_json=?,updated_at=? WHERE id=?").run(JSON.stringify(metrics), now(), caseId);
  }

  private upsertDerivedSource(caseId: string, kind: KnowledgeSource["kind"], title: string, path: string, metadata: Record<string, unknown>) {
    const item = this.getCase(caseId)!;
    const content = readFileSync(path), checksum = hash(content), originalPath = path;
    const evidenceVersion = typeof metadata.evidenceVersion === "string" ? metadata.evidenceVersion : "";
    if(evidenceVersion && !/^[a-f0-9]{64}$/.test(evidenceVersion))throw new Error("证据版本须为内容校验指纹");
    const existing = this.database.db.prepare("SELECT * FROM knowledge_sources WHERE case_id=? AND kind=? AND checksum=? AND (local_path=? OR json_extract(metadata_json,'$.originalPath')=?) AND COALESCE(json_extract(metadata_json,'$.evidenceVersion'),'')=?")
      .get(caseId, kind, checksum, originalPath, originalPath, evidenceVersion) as Row | undefined;
    const root = join(this.root, caseId, ".sources");
    mkdirSync(root, { recursive: true });
    // The script can stay byte-identical while its source coordinates or review
    // status change. Keep those evidence editions separate; old card references
    // must never silently acquire the revised provenance.
    path = join(root, `${checksum}${evidenceVersion ? `-${evidenceVersion}` : ""}${extname(originalPath)}`);
    if (!existsSync(path)) writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    if (hash(readFileSync(path)) !== checksum) throw new Error("派生来源的不可变快照校验失败");
    if (existing) {
      this.database.db.prepare("UPDATE knowledge_sources SET local_path=?,metadata_json=?,updated_at=? WHERE id=?")
        .run(path, JSON.stringify({ ...json<Record<string, unknown>>(existing.metadata_json, {}), ...metadata, originalPath }), now(), String(existing.id));
      return this.listSources(caseId).find(source => source.id === existing.id)!;
    }
    const id = randomUUID();
    const timestamp = now();
    this.database.db.prepare(`INSERT INTO knowledge_sources(
      id,case_id,kind,title,local_path,checksum,rights_status,full_text_authorized,global_mechanism_authorized,metadata_json,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, caseId, kind, title, path, checksum, item.rightsStatus,
      item.fullTextAuthorized ? 1 : 0, item.globalMechanismAuthorized ? 1 : 0, JSON.stringify({ ...metadata, originalPath }), timestamp, timestamp);
    return this.listSources(caseId).find((source) => source.id === id)!;
  }

  private insertArtifact(caseId: string, runId: string, kind: string, title: string, path: string, metadata: Record<string, unknown> = {}) {
    const content = readFileSync(path);
    const checksum = hash(content);
    const originalPath = path;
    const root = join(this.root, caseId, ".artifacts");
    mkdirSync(root, { recursive: true });
    path = join(root, `${checksum}${extname(path)}`);
    if (!existsSync(path)) writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    if (hash(readFileSync(path)) !== checksum) throw new Error("不可变产物快照校验失败，禁止覆盖旧版");
    this.database.db.prepare(`INSERT OR IGNORE INTO knowledge_artifacts(id,case_id,run_id,kind,title,path,checksum,metadata_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), caseId, runId, kind, title, path, checksum, JSON.stringify({ ...metadata, originalPath }), now());
  }

  private analysisEpisodeIndexed(caseId: string, episode: SeriesAnalysisJob["episodes"][number]) {
    const paths = [["screenplay", episode.screenplayPath], ["breakdown", episode.breakdownPath],
      ["provenance", episode.provenancePath], ["transcript", episode.transcriptPath]] as const;
    for (const [kind, path] of paths) {
      if (!path || !existsSync(path)) return false;
      const checksum = hash(readFileSync(path));
      const artifact = this.database.db.prepare("SELECT path FROM knowledge_artifacts WHERE case_id=? AND kind=? AND checksum=? AND json_extract(metadata_json,'$.episode')=?")
        .get(caseId, kind, checksum, episode.episode) as {path: string} | undefined;
      if (!artifact || !existsSync(artifact.path) || hash(readFileSync(artifact.path)) !== checksum) return false;
    }
    const source = this.episodeEvidenceSource(caseId, episode);
    return Boolean(source && existsSync(source.localPath) && hash(readFileSync(source.localPath)) === source.checksum);
  }

  private episodeEvidenceVersion(episode: SeriesAnalysisJob["episodes"][number]) {
    const paths = [episode.screenplayPath, episode.breakdownPath, episode.provenancePath, episode.transcriptPath];
    if(paths.some(path=>!path||!existsSync(path)))throw new Error("证据版本缺少完整的四份合同产物");
    return hash(JSON.stringify({schema:"knowledge-episode-evidence/v1",checksums:paths.map(path=>hash(readFileSync(path!)))}));
  }

  private episodeEvidenceSource(caseId: string, episode: SeriesAnalysisJob["episodes"][number]) {
    const evidenceVersion = this.episodeEvidenceVersion(episode);
    return this.listSources(caseId).find(source=>source.kind==="screenplay" &&
      source.metadata.originalPath===episode.screenplayPath && source.metadata.evidenceVersion===evidenceVersion);
  }

  private async indexAnalysis(run: KnowledgeRun, analysis: SeriesAnalysisJob) {
    const item = this.getCase(run.caseId)!;
    for (const episode of analysis.episodes.filter((candidate) => candidate.status === "completed")) {
      if (!episode.screenplayPath || !existsSync(episode.screenplayPath)) continue;
      if(!episode.breakdownPath||!episode.provenancePath||!episode.transcriptPath)throw new Error(`第${episode.episode}集缺少可重验的证据合同，不能入库蒸馏`);
      const quality=readSeriesEvidenceQuality(dirname(episode.breakdownPath),episode.breakdownPath,episode.provenancePath,parseSeriesSrt(readFileSync(episode.transcriptPath,"utf8")));
      if(!quality.passed)throw new Error(`第${episode.episode}集证据精度未过门，禁止入库蒸馏：${quality.issues.slice(0,3).map(issue=>issue.detail).join("；")}`);
      const evidenceVersion = this.episodeEvidenceVersion(episode);
      const screenplay = this.upsertDerivedSource(run.caseId, "screenplay", `EP${String(episode.episode).padStart(3, "0")} 还原剧本`, episode.screenplayPath, { episode: episode.episode, evidenceVersion, currentEvidence: true });
      const priorSources=this.listSources(run.caseId).filter(source=>source.kind==="screenplay"&&source.id!==screenplay.id&&Number(source.metadata.episode)===episode.episode);
      for(const prior of priorSources) {
        // Only the selection pointer changes. Historical facts, unit IDs and card
        // references remain immutable and available for direct evidence review.
        this.database.db.prepare("UPDATE knowledge_sources SET metadata_json=json_set(metadata_json,'$.currentEvidence',json('false')) WHERE id=?").run(prior.id);
        this.database.db.prepare("DELETE FROM knowledge_fulltext_fts WHERE source_id=?").run(prior.id);
      }
      const provenance = episode.provenancePath && existsSync(episode.provenancePath)
        ? json<{ lines?: Array<{ line?: string; text?: string; confidence?: number; evidence?: string[]; reviewRequired?: boolean }> }>(readFileSync(episode.provenancePath, "utf8"), {}) : {};
      const lines = provenance.lines ?? readFileSync(episode.screenplayPath, "utf8").split(/\r?\n/)
        .filter((line) => /^(?:△|【音效】|【字幕】|[^#人\s][^:：]{0,30}[：:])/.test(line.trim()))
        .map((text, index) => ({ line: `L${String(index + 1).padStart(4, "0")}`, text, confidence: 0.6, evidence: [], reviewRequired: true }));
      const insertUnit = this.database.db.prepare(`INSERT OR IGNORE INTO knowledge_evidence_units(
        id,case_id,source_id,source_kind,unit_kind,locator,episode_number,checksum,confidence,metadata_json,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
      const insertFts = this.database.db.prepare(`INSERT INTO knowledge_fulltext_fts(case_id,source_id,unit_id,source_kind,locator,content) VALUES(?,?,?,?,?,?)`);
      for (const [index, line] of lines.entries()) {
        if (!line.text?.trim()) continue;
        const locator = `EP${String(episode.episode).padStart(3, "0")}:${line.line ?? `L${String(index + 1).padStart(4, "0")}`}`;
        const existing = this.database.db.prepare("SELECT id FROM knowledge_evidence_units WHERE case_id=? AND source_id=? AND unit_kind='line' AND locator=? AND checksum=?").get(run.caseId, screenplay.id, locator, hash(line.text)) as { id: string } | undefined;
        const unitId = existing?.id ?? randomUUID();
        insertUnit.run(unitId, run.caseId, screenplay.id, "screenplay", "line", locator, episode.episode,
          hash(line.text), Number(line.confidence ?? 0.6), JSON.stringify({ evidence: line.evidence ?? [], reviewRequired: line.reviewRequired === true, evidenceVersion, semanticReviewVersion: SERIES_EVIDENCE_REVIEW_VERSION, runId: run.id }), now());
        this.database.db.prepare("DELETE FROM knowledge_fulltext_fts WHERE unit_id=?").run(unitId);
        if (item.fullTextAuthorized) insertFts.run(run.caseId, screenplay.id, unitId, "screenplay", locator, line.text);
      }
      for (const [kind, path] of [["screenplay", episode.screenplayPath], ["breakdown", episode.breakdownPath], ["provenance", episode.provenancePath], ["transcript", episode.transcriptPath]] as const) {
        this.insertArtifact(run.caseId, run.id, kind, basename(path), path, { episode: episode.episode });
      }
    }
  }

  private novelChapters(caseId: string) {
    const source = this.listSources(caseId).find((candidate) => candidate.kind === "novel")!;
    const raw = decodeText(readFileSync(source.localPath));
    const item = this.getCase(caseId)!;
    const chapters = knowledgeNovelChapters(source.id, source.checksum, raw, item.metrics.novelChapters);
    return { raw, chapters: chapters.map((chapter) => ({
      number: chapter.number, title: chapter.title, content: chapter.content,
      unitId: (this.database.db.prepare("SELECT id FROM knowledge_evidence_units WHERE source_id=? AND chapter_number=? AND unit_kind='chapter'").get(source.id, chapter.number) as { id?: string } | undefined)?.id ?? "",
    })) };
  }

  private async buildAlignments(run: KnowledgeRun, analysis: SeriesAnalysisJob) {
    const item = this.getCase(run.caseId)!;
    const series = this.seriesLibrary.get(item.seriesLibraryItemId)!;
    const { chapters } = this.novelChapters(run.caseId);
    const novelSource = this.listSources(run.caseId).find(source => source.kind === "novel")!;
    if (hash(readFileSync(novelSource.localPath)) !== novelSource.checksum) throw new Error("小说在证据解析期间发生变化；停止学习，保留旧版本");
    // Full learning includes the validated canary, not only the 4–80 continuation.
    const episodes = new Map<number, SeriesAnalysisJob["episodes"][number]>();
    const candidates = run.mode === "full" ? [analysis, ...this.seriesAnalysis.list().filter(job => job.engine === "evidence" && resolve(job.sourceDir) === resolve(series.rootPath))] : [analysis];
    for (const job of candidates) for (const episode of job.episodes) {
      if (episodes.has(episode.episode) || episode.status !== "completed" || !episode.breakdownPath || !episode.provenancePath || !episode.transcriptPath || !episode.screenplayPath) continue;
      if (!series.episodes.some(source => source.episode === episode.episode && source.sha256 === episode.sha256)) continue;
      if (run.mode === "canary" && (episode.episode < run.episodeStart || episode.episode > run.episodeEnd)) continue;
      if (hash(readFileSync(episode.sourceVideo)) !== episode.sha256) throw new Error(`第${episode.episode}集源视频已变化，不能用旧证据学习`);
      await new Promise<void>(done => setImmediate(done));
      const quality = readSeriesEvidenceQuality(dirname(episode.breakdownPath), episode.breakdownPath, episode.provenancePath, parseSeriesSrt(readFileSync(episode.transcriptPath, "utf8")));
      if (quality.passed) episodes.set(episode.episode, episode);
    }
    const ordered = [...episodes.values()].sort((a, b) => a.episode - b.episode);
    const coveredAnalysis = { ...analysis, episodes: ordered };
    // Includes canary episodes and any coordinate-only revisions. Index the exact
    // evidence edition before selecting unit IDs for a new immutable learning run.
    await this.indexAnalysis(run, coveredAnalysis);
    const { combined } = this.sourceCorpus(run, coveredAnalysis);
    const prohibited = [item.title, ...this.listSources(run.caseId).map(source => source.title), ...this.speakerNames(coveredAnalysis)];
    const evidenceFor = (episode: SeriesAnalysisJob["episodes"][number]): LearningEvidence[] => {
      const source = this.episodeEvidenceSource(run.caseId, episode);
      if (!source) throw new Error(`第${episode.episode}集没有对应已索引证据版本`);
      const provenance = JSON.parse(readFileSync(episode.provenancePath!, "utf8"));
      const provenanceLines = provenance.lines as Array<{ line: string; text: string; kind?: string; evidence?: string[]; reviewRequired?: boolean; confidence?: number }>;
      const scenes = new Map<string, string>(); let scene = "", lineIndex = 0;
      for (const text of readFileSync(episode.screenplayPath!, "utf8").split(/\r?\n/)) {
        const heading = /^###\s+(\d+-\d+)\s/.exec(text.trim()); if (heading) scene = heading[1];
        if (provenanceLines[lineIndex]?.text.trim() === text.trim()) { scenes.set(provenanceLines[lineIndex].line, scene); lineIndex++; }
      }
      return provenanceLines.filter(line => line.reviewRequired !== true && Number(line.confidence) >= .65).map(line => {
        const locator = `EP${String(episode.episode).padStart(3, "0")}:${line.line}`;
        const checksum = hash(line.text);
        const unit = this.database.db.prepare("SELECT id FROM knowledge_evidence_units WHERE source_id=? AND locator=? AND checksum=?").get(source.id, locator, checksum) as { id: string } | undefined;
        if (!unit) throw new Error(`已核行未建立可定位索引：${locator}`);
        if (!scenes.get(line.line)) throw new Error(`已核行未找到实际剧本场景：${locator}`);
        return { id: unit.id, sourceKind: "screenplay", locator, text: line.text, checksum, sourceChecksum: episode.sha256!, episodeNumber: episode.episode, chapterNumber: null, reviewRequired: false, sceneNumber: scenes.get(line.line)!, evidenceCoordinates: line.evidence ?? [], lineKind: line.kind };
      });
    };
    const controller = new AbortController(); this.learningControllers.set(run.id, controller);
    const learned: LearnedBatch[] = [];
    try {
      let batchSize = 3;
      for (let offset = 0; offset < ordered.length;) {
        if (controller.signal.aborted) throw new Error("资料学习已取消");
        const batch = ordered.slice(offset, offset + batchSize);
        const scriptEvidence = batch.flatMap(evidenceFor);
        const sceneQueries = batch.flatMap(episode => {
          const breakdown = JSON.parse(readFileSync(episode.breakdownPath!, "utf8"));
          return breakdown.scenes.map((scene: { sceneNumber: string }) => ({ episodeNumber: episode.episode, sceneNumber: scene.sceneNumber,
            lines: scriptEvidence.filter(line => line.episodeNumber === episode.episode && line.sceneNumber === scene.sceneNumber).map(line => line.text) }));
        });
        const recall = recallNovelChapters(chapters, sceneQueries);
        const selected = recall.selected;
        let packet: ReturnType<typeof sealLearningPacket>;
        try { packet = sealLearningPacket({
          schema: "dramaflow-knowledge-learning-input/v1", caseId: run.caseId,
          episodes: batch.map(episode => { const breakdown = JSON.parse(readFileSync(episode.breakdownPath!, "utf8")); return { episodeNumber: episode.episode, sceneNumbers: breakdown.scenes.map((scene: { sceneNumber: string }) => scene.sceneNumber), uncertaintyCount: breakdown.transcriptCoverage?.uncertainCueIds?.length ?? 0 }; }),
          evidence: [...scriptEvidence, ...selected.map((chapter): LearningEvidence => ({ id: chapter.unitId, sourceKind: "novel", locator: `第${chapter.number}章《${chapter.title}》`, text: chapter.content, checksum: hash(chapter.content), sourceChecksum: novelSource.checksum, episodeNumber: null, chapterNumber: chapter.number, reviewRequired: false }))],
          retrieval: { method: "scene_bm25_candidate_selection", version: recall.version, scenes: recall.scenes, novelChaptersSearched: chapters.length, selectedChapterNumbers: selected.map(chapter => chapter.number), exhaustiveSemanticSearch: false },
          boundaries: { analysisAuthorized: true, globalMechanismAuthorized: item.globalMechanismAuthorized, sourceFingerprint: item.sourceFingerprint, caseHypothesisOnly: true },
          craftCards: ["CORE-SCENE-001", "CORE-STATE-001", "CORE-CAUSE-001", "SHORT-END-001"],
        }); } catch (error) {
          if (batch.length > 1 && error instanceof Error && error.message.includes("超过160000字符")) {
            batchSize = batch.length - 1; this.log(run.id, "双源证据包过大，缩小批次；不截断来源内容，不调用模型"); continue;
          }
          throw error;
        }
        this.updateRun(run.id, { stage: "causal_learning", progressCurrent: offset, progressTotal: ordered.length });
        this.log(run.id, `Codex双源机制学习 EP${batch[0].episode}—${batch.at(-1)!.episode}：${scriptEvidence.length}条已核行，${selected.length}个候选章；关键词只用于召回，随后独立复核，不调用百炼`);
        const result = await runKnowledgeLearning({ packet, outputDir: join(this.root, run.caseId), originality: content => originalityFailures(content, prohibited, combined), signal: controller.signal, log: message => this.log(run.id, message), runtime: this.learningRuntime });
        const current = this.getCase(run.caseId)!;
        if (!current.analysisAuthorized || current.fullTextAuthorized !== item.fullTextAuthorized || current.globalMechanismAuthorized !== item.globalMechanismAuthorized || controller.signal.aborted) throw new Error("学习期间授权已变化，暂停应用结果；保留私有断点");
        learned.push(result);
        this.recordLearningBatch(run, result);
        offset += batch.length; batchSize = 3;
      }
    } finally { this.learningControllers.delete(run.id); }
    this.recordAlignments(run, learned, series.episodes.filter(episode => run.mode === "full" || (episode.episode >= run.episodeStart && episode.episode <= run.episodeEnd)).map(episode => episode.episode));
    return learned;
  }

  private recordAlignments(run: KnowledgeRun, learned: LearnedBatch[], episodeNumbers: number[]) {
    const upsert = this.database.db.prepare(`INSERT INTO knowledge_alignments(id,case_id,episode_number,chapter_start,chapter_end,status,score,rationale,evidence_unit_ids_json,created_at,chapter_numbers_json,scene_mappings_json,method)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(case_id,episode_number) DO UPDATE SET chapter_start=excluded.chapter_start,chapter_end=excluded.chapter_end,status=excluded.status,score=excluded.score,rationale=excluded.rationale,evidence_unit_ids_json=excluded.evidence_unit_ids_json,created_at=excluded.created_at,chapter_numbers_json=excluded.chapter_numbers_json,scene_mappings_json=excluded.scene_mappings_json,method=excluded.method`);
    for (const episodeNumber of episodeNumbers) {
      const result = learned.find(batch => batch.draft.alignments.some(alignment => alignment.episodeNumber === episodeNumber));
      const mappings: NonNullable<NovelEpisodeAlignment["sceneMappings"]> = result?.draft.alignments.filter(alignment => alignment.episodeNumber === episodeNumber).map(alignment => {
        const review = result.review.alignmentDecisions.find(decision => decision.episodeNumber === episodeNumber && decision.sceneNumber === alignment.sceneNumber)!;
        const chapterNumbers = [...new Set(alignment.novelEventIds.map(id => result.draft.events.find(event => event.id === id)?.chapterNumber).filter((number): number is number => number != null))].sort((a, b) => a - b);
        const namespace = hash(JSON.stringify(result.draft)).slice(0, 16) + ":";
        return { ...alignment, novelEventIds: alignment.novelEventIds.map(id => namespace + id), seriesEventIds: alignment.seriesEventIds.map(id => namespace + id), chapterNumbers, status: review.accepted ? alignment.status : "insufficient_evidence", reviewAccepted: review.accepted, reviewReasons: review.reasons };
      }) ?? [];
      const numbers = [...new Set(mappings.filter(mapping => mapping.status === "mapped").flatMap(mapping => mapping.chapterNumbers))].sort((a, b) => a - b);
      const matched = mappings.filter(mapping => mapping.status === "mapped").length;
      const status = !mappings.length || mappings.some(mapping => mapping.status === "insufficient_evidence") ? "insufficient_evidence" : matched ? "mapped" : "unmatched";
      const evidenceRefs = [...new Set(mappings.flatMap(mapping => mapping.evidenceRefs))];
      upsert.run(randomUUID(), run.caseId, episodeNumber, numbers[0] ?? null, numbers.at(-1) ?? null, status, mappings.length ? matched / mappings.length : 0,
        mappings.length ? mappings.map(mapping => `${mapping.sceneNumber} ${mapping.status}：${mapping.rationale}；复核：${mapping.reviewReasons.join("；")}`).join("\n") : "本集没有通过证据合同的可用结果，不进行机制对齐",
        JSON.stringify(evidenceRefs), now(), JSON.stringify(numbers), JSON.stringify(mappings), KNOWLEDGE_LEARNING_VERSION);
    }
  }

  private recordLearningBatch(run: KnowledgeRun, result: LearnedBatch) {
    const item = this.getCase(run.caseId)!;
    const packet = JSON.parse(readFileSync(result.inputPath, "utf8"));
    if (!item.analysisAuthorized || packet.caseId !== run.caseId || packet.boundaries.sourceFingerprint !== item.sourceFingerprint || packet.boundaries.globalMechanismAuthorized !== item.globalMechanismAuthorized) throw new Error("学习结果的来源或授权已变化，不能登记");
    const scope = packet.episodes.map((episode: { episodeNumber: number }) => `EP${episode.episodeNumber}`).join("、");
    for (const [kind, path] of [["learning_input", result.inputPath], ["causal_case_analysis", result.draftPath], ["causal_review", result.reviewPath]]) {
      this.insertArtifact(run.caseId, run.id, kind, `${kind} · ${scope}`, path, { private: true, version: KNOWLEDGE_LEARNING_VERSION, inputFingerprint: packet.inputFingerprint });
    }
    for (const card of result.cards) this.upsertCard(run.caseId, card.key, card.content, card.score, card.evidenceRefs, card.status);
    this.recordAlignments(run, [result], packet.episodes.map((episode: {episodeNumber: number}) => episode.episodeNumber));
    this.refreshCaseMetrics(run.caseId);
  }

  private evidenceRefsForRun(run: KnowledgeRun) {
    // Unknown lines and historical unreviewed outputs cannot become mechanism evidence.
    return (this.database.db.prepare(`SELECT id FROM knowledge_evidence_units WHERE case_id=? AND
      episode_number BETWEEN ? AND ? AND json_extract(metadata_json,'$.runId')=?
      AND json_extract(metadata_json,'$.semanticReviewVersion')=?
      AND json_extract(metadata_json,'$.reviewRequired')=0 ORDER BY episode_number,locator LIMIT 120`)
      .all(run.caseId, run.episodeStart, run.episodeEnd,run.id,SERIES_EVIDENCE_REVIEW_VERSION) as Array<{ id: string }>).map((row) => row.id);
  }

  private verifiedDialogueLines(episode: SeriesAnalysisJob["episodes"][number]) {
    if(episode.status!=="completed"||!episode.provenancePath||!existsSync(episode.provenancePath))return [];
    const provenance=json<{lines?:Array<{line:string;text:string;kind:string;reviewRequired?:boolean;confidence?:number;evidence?:string[]}>}>(readFileSync(episode.provenancePath,"utf8"),{});
    return (provenance.lines??[]).filter(line=>line.kind==="dialogue"&&line.reviewRequired!==true&&Number(line.confidence??0)>=.65&&line.evidence?.length);
  }

  private speakerNames(analysis: SeriesAnalysisJob) {
    const names = new Set<string>();
    for (const episode of analysis.episodes) {
      if (!episode.screenplayPath || !existsSync(episode.screenplayPath)) continue;
      const text = readFileSync(episode.screenplayPath, "utf8");
      for (const match of text.matchAll(/^([^#△【\s][^:：\n]{0,24})(?:\(O\.S\.\)|\(V\.O\.\))?[：:]/gm)) {
        const name = match[1].trim().replace(/[（(](?:O\.S\.|V\.O\.)[）)]$/i,"");
        if (!GENERIC_SPEAKERS.has(name) && name.length >= 2) names.add(name);
      }
    }
    return [...names];
  }

  private sourceCorpus(run: KnowledgeRun, analysis: SeriesAnalysisJob) {
    const novel = this.listSources(run.caseId).find((source) => source.kind === "novel")!;
    const novelText = decodeText(readFileSync(novel.localPath));
    const scripts = analysis.episodes.filter((episode) => episode.screenplayPath && existsSync(episode.screenplayPath))
      .map((episode) => readFileSync(episode.screenplayPath!, "utf8")).join("\n");
    return { novelText, scripts, combined: `${novelText}\n${scripts}` };
  }

  private writeDialogueCard(run: KnowledgeRun, learned: LearnedBatch[]) {
    const priorVersions = readdirSync(run.outputDir).flatMap(name => { const match = /^台词对标卡_v(\d+)\.md$/.exec(name); return match ? [Number(match[1])] : []; });
    const version = "v" + String(Math.max(0, ...priorVersions) + 1).padStart(3, "0");
    const path = join(run.outputDir, "台词对标卡_" + version + ".md");
    const content = renderKnowledgeDialogueBible({
      title: this.getCase(run.caseId)!.title, version, date: now().slice(0, 10),
      sources: this.listSources(run.caseId).map(source => "- " + source.kind + "：" + source.localPath + "｜SHA-256 " + source.checksum).join("\n"),
      batches: learned.map(batch => ({ packet: JSON.parse(readFileSync(batch.inputPath, "utf8")), draft: batch.draft, review: batch.review })),
    });
    writeFileSync(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    this.insertArtifact(run.caseId, run.id, "dialogue_bible", "案例私有台词对标卡", path, { private: true, templateVersion: "1.0", learningVersion: KNOWLEDGE_LEARNING_VERSION });
    return path;
  }

  private async distill(run: KnowledgeRun, analysis: SeriesAnalysisJob, learned: LearnedBatch[]) {
    const item = this.getCase(run.caseId)!;
    for (const batch of learned) for (const card of batch.cards) {
      this.upsertCard(run.caseId, card.key, card.content, card.score, card.evidenceRefs, card.status);
    }
    this.promoteCrossCaseRules();
    const dialogueCardPath = this.writeDialogueCard(run, learned);
    const alignments = this.listAlignments(run.caseId).filter(alignment => run.mode === "full" || (alignment.episodeNumber >= run.episodeStart && alignment.episodeNumber <= run.episodeEnd));
    const expected = run.mode === "full" ? item.metrics.seriesEpisodes : run.episodeEnd - run.episodeStart + 1;
    const covered = [...new Set(learned.flatMap(batch => batch.draft.alignments.map(alignment => alignment.episodeNumber)))];
    const modules = Object.fromEntries(["underlyingLogic", "genreMatrix", "characterPressureSystem", "opening", "longArc", "dialogueHooks", "voiceLock", "projectBibleRules"].map(key => [key,
      learned.map(batch => ({
        episodeNumbers: [...new Set(batch.draft.alignments.map(alignment => alignment.episodeNumber))],
        ...batch.draft.modules[key as keyof typeof batch.draft.modules],
        reviewIssues: batch.review.moduleIssues,
        inputFingerprint: batch.draft.inputFingerprint,
      })),
    ]));
    const events = learned.flatMap(batch => batch.draft.events.map(event => ({
      ...event, id: hash(JSON.stringify(batch.draft)).slice(0, 16) + ":" + event.id,
      inputFingerprint: batch.draft.inputFingerprint,
    })));
    const structure = {
      schema: "dramaflow-knowledge-case/v2", learningVersion: KNOWLEDGE_LEARNING_VERSION,
      caseId: run.caseId, runId: run.id, mode: run.mode, modules, events, alignments,
      evidenceIntegrity: { expectedEpisodes: expected, coveredEpisodes: covered, unprocessedEpisodes: Array.from({ length: expected }, (_, index) => run.mode === "full" ? index + 1 : run.episodeStart + index).filter(episode => !covered.includes(episode)) },
      scope: "章索引为全量；事件与七维映射来自本批实际读取的双源证据。未检索到不能断言整部小说没有对应事件；单案例机制不是通用规律。",
      privateDialogueArtifact: basename(dialogueCardPath),
      candidateCards: learned.flatMap(batch => batch.cards.map(card => ({ key: card.key, status: card.status, score: card.score, evidenceRefs: card.evidenceRefs }))),
      createdAt: now(),
    };
    const content = JSON.stringify(structure, null, 2);
    const structurePath = join(run.outputDir, "三层案例结构-" + hash(content).slice(0, 16) + ".json");
    if (!existsSync(structurePath)) writeFileSync(structurePath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    this.insertArtifact(run.caseId, run.id, "case_structure", "双源因果案例结构与匿名机制", structurePath, { schema: structure.schema, learningVersion: KNOWLEDGE_LEARNING_VERSION });
    await this.indexCardVectors(this.listCards({ caseId: run.caseId }).filter(card => card.status === "published"));
  }

  private upsertCard(caseId: string, key: string, content: KnowledgeMechanismContent, score: KnowledgeCardScore, evidenceRefs: string[], status: KnowledgeCardStatus) {
    const existingRow = this.database.db.prepare("SELECT * FROM knowledge_cards WHERE case_id=? AND mechanism_key=?").get(caseId, key) as Row | undefined;
    const timestamp = now();
    if (!existingRow) {
      const id = randomUUID();
      this.database.db.prepare(`INSERT INTO knowledge_cards(
        id,case_id,mechanism_key,status,maturity,active_version,supporting_case_ids_json,content_json,score_json,evidence_refs_json,created_at,updated_at
      ) VALUES(?,?,?,?,'case_hypothesis',1,?,?,?,?,?,?)`).run(id, caseId, key, status, JSON.stringify([caseId]), JSON.stringify(content), JSON.stringify(score), JSON.stringify(evidenceRefs), timestamp, timestamp);
      this.database.db.prepare(`INSERT INTO knowledge_card_versions(id,card_id,version,content_json,score_json,evidence_refs_json,created_at) VALUES(?,?,?,?,?,?,?)`)
        .run(randomUUID(), id, 1, JSON.stringify(content), JSON.stringify(score), JSON.stringify(evidenceRefs), timestamp);
      return;
    }
    const existing = mapCard(existingRow);
    // Source coordinates are part of the immutable claim, not mutable display metadata.
    const normalizedRefs=(refs:string[])=>JSON.stringify([...new Set(refs)].sort());
    const unchanged = hash(JSON.stringify(existing.content)) === hash(JSON.stringify(content)) && hash(JSON.stringify(existing.score)) === hash(JSON.stringify(score)) && normalizedRefs(existing.evidenceRefs)===normalizedRefs(evidenceRefs);
    const nextStatus=existing.status==="suspended"||existing.status==="rejected"?existing.status:status;
    if (unchanged) {
      this.database.db.prepare("UPDATE knowledge_cards SET status=?,updated_at=? WHERE id=?")
        .run(nextStatus, timestamp, existing.id);
      return;
    }
    const version = existing.activeVersion + 1;
    this.database.db.prepare(`INSERT INTO knowledge_card_versions(id,card_id,version,content_json,score_json,evidence_refs_json,created_at) VALUES(?,?,?,?,?,?,?)`)
      .run(randomUUID(), existing.id, version, JSON.stringify(content), JSON.stringify(score), JSON.stringify(evidenceRefs), timestamp);
    this.database.db.prepare(`UPDATE knowledge_cards SET status=?,active_version=?,content_json=?,score_json=?,evidence_refs_json=?,maturity='case_hypothesis',manual_maturity=0,supporting_case_ids_json=?,updated_at=? WHERE id=?`)
      .run(nextStatus, version, JSON.stringify(content), JSON.stringify(score), JSON.stringify(evidenceRefs), JSON.stringify([caseId]), timestamp, existing.id);
  }

  private ruleCaseEvidence(card: KnowledgeCard): RuleCaseEvidence {
    const item = this.getCase(card.caseId)!;
    if (!item.analysisAuthorized || !item.globalMechanismAuthorized) throw new Error("规则支持案例缺少分析或全局机制授权");
    const sources = this.listSources(card.caseId);
    const novel = sources.find(source => source.kind === "novel");
    const series = this.seriesLibrary.get(item.seriesLibraryItemId);
    if (!novel || !series) throw new Error("规则支持案例缺少已登记双源");
    const readSources = new Map<string, { bytes: Buffer; chapters?: ReturnType<typeof knowledgeNovelChapters> }>();
    const evidence = card.evidenceRefs.map(id => {
      const unit = this.database.db.prepare("SELECT * FROM knowledge_evidence_units WHERE id=? AND case_id=?").get(id, card.caseId) as Row | undefined;
      const source = sources.find(source => source.id === unit?.source_id);
      if (!unit || !source) throw new Error("规则卡引用了缺失或其他案例的证据");
      let loaded = readSources.get(source.id);
      if (!loaded) {
        const bytes = readFileSync(source.localPath);
        if (hash(bytes) !== source.checksum) throw new Error("规则支持来源已变动，禁止使用旧校验结论");
        loaded = {bytes, chapters: source.kind === "novel" ? knowledgeNovelChapters(source.id, source.checksum, decodeText(bytes), item.metrics.novelChapters) : undefined};
        readSources.set(source.id, loaded);
      }
      const metadata = json<Record<string, unknown>>(unit.metadata_json, {});
      let text: string | undefined;
      if (unit.source_kind === "novel" && unit.unit_kind === "chapter") {
        const chapter = loaded.chapters?.find(chapter => chapter.number === Number(unit.chapter_number) && chapter.checksum === unit.checksum);
        text = chapter?.content;
      } else if (unit.source_kind === "screenplay" && unit.unit_kind === "line" && metadata.reviewRequired === false && metadata.semanticReviewVersion === SERIES_EVIDENCE_REVIEW_VERSION) {
        text = loaded.bytes.toString("utf8").split(/\r?\n/).find(line => hash(line) === unit.checksum);
      }
      if (!text) throw new Error("规则支持只能使用可核对的小说章节和已核成片行");
      return {id, sourceKind: String(unit.source_kind), locator: String(unit.locator), text, checksum: hash(text), sourceChecksum: source.checksum};
    });
    return {cardId: card.id, version: card.activeVersion, caseId: card.caseId, content: card.content,
      novelChecksum: novel.checksum, videoChecksums: series.episodes.map(episode => episode.sha256), evidence};
  }

  private rulePairs(force = false) {
    const cards = this.listCards({status: "published"}).filter(card => card.score.total >= 90 && !card.score.hardFailures.length &&
      [card.score.evidence, card.score.causality, card.score.transferability, card.score.originality].every(score => score >= 20));
    const sourceStates = new Map<string, unknown>();
    for (const caseId of new Set(cards.map(card => card.caseId))) {
      const item = this.getCase(caseId)!;
      sourceStates.set(caseId, [item.analysisAuthorized, item.globalMechanismAuthorized, item.fullTextAuthorized, item.sourceFingerprint,
        this.seriesLibrary.get(item.seriesLibraryItemId)?.episodes.map(episode => [episode.episode, episode.sha256]),
        this.listSources(caseId).map(source => {
          try { const stats = statSync(source.localPath); return [source.id, source.checksum, stats.size, stats.mtimeMs, stats.ctimeMs, stats.ino]; }
          catch { return [source.id, source.checksum, "offline"]; }
        })]);
    }
    const signature = hash(JSON.stringify(cards.map(card => [card.id, card.activeVersion, card.content, card.score, card.evidenceRefs,
      sourceStates.get(card.caseId)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))));
    if (!force && signature === this.ruleSignature) return this.rulePairsCache;
    const pairs: RulePair[] = [], built = new Map<string, RuleCaseEvidence>();
    for (let a = 0; a < cards.length; a++) for (let b = a + 1; b < cards.length; b++) {
      if (cards[a].mechanismKey !== cards[b].mechanismKey) continue;
      const [left, right] = [cards[a], cards[b]].sort((x, y) => x.id.localeCompare(y.id));
      try {
        for (const card of [left, right]) if (!built.has(card.id)) built.set(card.id, this.ruleCaseEvidence(card));
        const packet = sealRuleReview(left.mechanismKey, built.get(left.id)!, built.get(right.id)!);
        pairs.push({key: left.mechanismKey, leftId: left.id, rightId: right.id, fingerprint: packet.inputFingerprint, packet,
          error: ruleIndependenceIssues(packet.left, packet.right).join("；") || null});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        pairs.push({key: left.mechanismKey, leftId: left.id, rightId: right.id, fingerprint: hash(JSON.stringify([signature, left.id, right.id, message])), error: message});
      }
    }
    this.ruleSignature = signature; this.rulePairsCache = pairs; return pairs;
  }

  private promoteCrossCaseRules() {
    const pairs = this.rulePairs();
    const accepted: RuleReviewPacket[] = [], conflicts = new Set<string>();
    for (const pair of pairs) {
      if (pair.error || !pair.packet) continue;
      const row = this.database.db.prepare("SELECT status,decision_json,artifact_root FROM knowledge_rule_reviews WHERE input_fingerprint=?").get(pair.fingerprint) as Row | undefined;
      if (row?.status !== "completed" || !row.decision_json) continue;
      try {
        const result = readRuleReviewDecision(pair.packet, String(row.artifact_root));
        if (JSON.stringify(result.review) !== JSON.stringify(JSON.parse(String(row.decision_json)))) continue;
        if (result.review.criticalCounterexample) conflicts.add(pair.key);
        if (result.allowed) accepted.push(pair.packet);
      } catch { /* Old/tampered review is not a promotion receipt. */ }
    }
    for (const card of this.listCards({status: "published"})) {
      const support = new Set([card.caseId]);
      if (!conflicts.has(card.mechanismKey)) for (const packet of accepted) {
        if (packet.left.cardId === card.id || packet.right.cardId === card.id) { support.add(packet.left.caseId); support.add(packet.right.caseId); }
      }
      const maturity: KnowledgeCardMaturity = card.manualMaturity || support.size >= 2 ? "cross_case_rule" : "case_hypothesis";
      const cases = [...support].sort();
      if (maturity !== card.maturity || JSON.stringify(cases) !== JSON.stringify([...card.supportingCaseIds].sort())) {
        this.database.db.prepare("UPDATE knowledge_cards SET maturity=?,supporting_case_ids_json=?,updated_at=? WHERE id=?").run(maturity, JSON.stringify(cases), now(), card.id);
      }
    }
  }

  private async advanceRuleReviews() {
    if (this.ruleController || this.stopped) return;
    const controller = new AbortController(); this.ruleController = controller;
    try {
      for (const pair of this.rulePairs()) {
        if (this.stopped) return;
        this.database.db.prepare(`INSERT OR IGNORE INTO knowledge_rule_reviews(id,mechanism_key,input_fingerprint,left_card_id,right_card_id,status,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(randomUUID(), pair.key, pair.fingerprint, pair.leftId, pair.rightId, pair.error ? "blocked" : "queued", pair.error, now(), now());
        const row = this.database.db.prepare("SELECT id,status FROM knowledge_rule_reviews WHERE input_fingerprint=?").get(pair.fingerprint) as {id: string; status: string};
        if (pair.error || !pair.packet || row.status !== "queued") continue;
        this.database.db.prepare("UPDATE knowledge_rule_reviews SET status='running',error=NULL,updated_at=? WHERE id=?").run(now(), row.id);
        try {
          const result = await runRuleReview(pair.packet, this.root, {runtime: this.learningRuntime, signal: controller.signal, log: () => {}});
          if (this.stopped) return;
          const current = this.rulePairs(true).some(current => current.fingerprint === pair.fingerprint && !current.error);
          this.database.db.prepare("UPDATE knowledge_rule_reviews SET status=?,decision_json=?,allowed=?,artifact_root=?,error=?,updated_at=? WHERE id=?")
            .run(current ? "completed" : "stale", JSON.stringify(result.review), current && result.allowed ? 1 : 0, result.root, current ? null : "复核期间版本或授权发生变化，不能应用旧结果", now(), row.id);
        } catch (error) {
          if (this.stopped) return;
          this.database.db.prepare("UPDATE knowledge_rule_reviews SET status='failed',error=?,updated_at=? WHERE id=?")
            .run(error instanceof Error ? error.message : String(error), now(), row.id);
        }
      }
      if (!this.stopped) this.promoteCrossCaseRules();
    } catch { /* Next explicit input change/retry can resume; never launch an alternate provider. */ }
    finally { this.ruleController = null; }
  }

  listRuleReviews() {
    const current = new Set(this.rulePairs().map(pair => pair.fingerprint));
    return (this.database.db.prepare("SELECT * FROM knowledge_rule_reviews ORDER BY created_at DESC").all() as Row[]).map(row => ({
      id: String(row.id), mechanismKey: String(row.mechanism_key), leftCardId: String(row.left_card_id), rightCardId: String(row.right_card_id),
      status: String(row.status), current: current.has(String(row.input_fingerprint)), allowed: Number(row.allowed) === 1, error: row.error ? String(row.error) : null,
      decision: row.decision_json ? json<Record<string, unknown>>(row.decision_json, {}) : null,
    }));
  }

  retryRuleReview(id: string) {
    const row = this.database.db.prepare("SELECT input_fingerprint,status FROM knowledge_rule_reviews WHERE id=?").get(id) as Row | undefined;
    if (!row) throw new Error("规则复核不存在");
    if (row.status !== "failed") throw new Error("只能重试执行失败的复核；资料冲突须先生成修订版本");
    if (!this.rulePairs(true).some(pair => pair.fingerprint === row.input_fingerprint && !pair.error)) throw new Error("规则输入或授权已变化，请使用新版本复核");
    this.database.db.prepare("UPDATE knowledge_rule_reviews SET status='queued',error=NULL,updated_at=? WHERE id=?").run(now(), id);
    void this.advanceRuleReviews();
    return {ok: true};
  }

  private refreshCaseMetrics(caseId: string) {
    const item = this.getCase(caseId)!;
    const parsed = Number((this.database.db.prepare("SELECT COUNT(DISTINCT episode_number) count FROM knowledge_evidence_units WHERE case_id=? AND source_kind='screenplay'").get(caseId) as { count: number }).count);
    const aligned = Number((this.database.db.prepare("SELECT COUNT(*) count FROM knowledge_alignments WHERE case_id=? AND status='mapped' AND method=?").get(caseId, KNOWLEDGE_LEARNING_VERSION) as { count: number }).count);
    const reviewed = Number((this.database.db.prepare("SELECT COUNT(*) count FROM knowledge_alignments WHERE case_id=? AND status IN ('mapped','series_original','unmatched') AND method=?").get(caseId, KNOWLEDGE_LEARNING_VERSION) as { count: number }).count);
    const unresolved = Math.max(0, item.metrics.seriesEpisodes - reviewed);
    const published = Number((this.database.db.prepare("SELECT COUNT(*) count FROM knowledge_cards WHERE case_id=? AND status='published'").get(caseId) as { count: number }).count);
    const review = Number((this.database.db.prepare("SELECT COUNT(*) count FROM knowledge_cards WHERE case_id=? AND status='review'").get(caseId) as { count: number }).count);
    const chapters = Number((this.database.db.prepare("SELECT COUNT(*) count FROM knowledge_evidence_units WHERE case_id=? AND source_kind='novel' AND unit_kind='chapter'").get(caseId) as { count: number }).count);
    const metrics = { ...item.metrics, novelChapters: chapters, parsedEpisodes: parsed, alignedEpisodes: aligned,
      publishedCards: published, reviewCards: review, unresolvedEpisodes: unresolved };
    this.database.db.prepare("UPDATE knowledge_cases SET metrics_json=?,updated_at=? WHERE id=?").run(JSON.stringify(metrics), now(), caseId);
  }

  async setFullTextAuthorization(caseId: string, authorized: boolean) {
    const item = this.getCase(caseId);
    if (!item) throw new Error("资料案例不存在");
    this.database.db.prepare("UPDATE knowledge_cases SET full_text_authorized=?,updated_at=? WHERE id=?").run(authorized ? 1 : 0, now(), caseId);
    this.database.db.prepare("UPDATE knowledge_sources SET full_text_authorized=?,updated_at=? WHERE case_id=?").run(authorized ? 1 : 0, now(), caseId);
    this.database.db.prepare("DELETE FROM knowledge_fulltext_fts WHERE case_id=?").run(caseId);
    if (!authorized) {
      for (const run of this.listRuns(caseId)) this.learningControllers.get(run.id)?.abort();
      this.database.db.prepare("UPDATE knowledge_cards SET status='suspended',suspension_reason='fulltext_revoked',updated_at=? WHERE case_id=? AND status='published'").run(now(), caseId);
      return this.getCase(caseId)!;
    }
    await this.indexNovel(caseId);
    for (const source of this.listSources(caseId).filter((candidate) => candidate.kind === "screenplay" && candidate.metadata.currentEvidence !== false && existsSync(candidate.localPath))) {
      const content = readFileSync(source.localPath);
      // Legacy records can still point at an edited working file. Never index its new bytes as the old version.
      if (hash(content) !== source.checksum) continue;
      const byChecksum = new Map(content.toString("utf8").split(/\r?\n/).map(line => [hash(line), line]));
      const units = this.database.db.prepare("SELECT id,locator,checksum FROM knowledge_evidence_units WHERE source_id=? AND unit_kind='line'").all(source.id) as Array<{ id: string; locator: string; checksum: string }>;
      for (const unit of units) {
        const line = byChecksum.get(unit.checksum);
        if (!line?.trim()) continue;
        this.database.db.prepare(`INSERT INTO knowledge_fulltext_fts(case_id,source_id,unit_id,source_kind,locator,content) VALUES(?,?,?,?,?,?)`)
          .run(caseId, source.id, unit.id, "screenplay", unit.locator, line);
      }
    }
    this.database.db.prepare("UPDATE knowledge_cards SET status='review',suspension_reason=NULL,updated_at=? WHERE case_id=? AND status='suspended' AND suspension_reason='fulltext_revoked'").run(now(), caseId);
    return this.getCase(caseId)!;
  }

  reviewCard(id: string, decision: "publish" | "promote" | "reject" | "suspend") {
    const card = this.getCard(id);
    if (!card) return null;
    const status: KnowledgeCardStatus = decision === "publish" || decision === "promote" ? "published" : decision === "reject" ? "rejected" : "suspended";
    if (status === "published") {
      const item = this.getCase(card.caseId)!;
      if (!item.analysisAuthorized || !item.globalMechanismAuthorized) throw new Error("本案例尚未授权全局机制使用");
      if (card.suspensionReason === "fulltext_revoked" && !item.fullTextAuthorized) throw new Error("全文授权已撤销，须重新授权后才能恢复引用");
      if (card.score.hardFailures.length) throw new Error("卡片存在硬门失败；先生成修订版本，不能直接发布");
    }
    this.database.db.prepare("UPDATE knowledge_cards SET status=?,maturity=?,manual_maturity=?,suspension_reason=?,updated_at=? WHERE id=?")
      .run(status, decision === "promote" ? "cross_case_rule" : card.maturity, decision === "promote" ? 1 : card.manualMaturity ? 1 : 0, decision === "suspend" ? "manual" : null, now(), id);
    if (status === "published") this.promoteCrossCaseRules();
    this.refreshCaseMetrics(card.caseId);
    return this.getCard(id);
  }

  rollbackCard(id: string, targetVersion: number, expectedVersion?: number) {
    const card = this.getCard(id);
    if (!card) return null;
    if (expectedVersion !== undefined && card.activeVersion !== expectedVersion) throw new Error("当前版本已变化，请刷新后再选择回滚目标");
    const version = this.database.db.prepare("SELECT * FROM knowledge_card_versions WHERE card_id=? AND version=?").get(id, targetVersion) as Row | undefined;
    if (!version) throw new Error("卡片历史版本不存在");
    const next = card.activeVersion + 1;
    const timestamp = now();
    const score = JSON.parse(String(version.score_json)) as KnowledgeCardScore;
    const item = this.getCase(card.caseId)!;
    const parts = [score.evidence, score.causality, score.transferability, score.originality];
    const validScore = parts.every(part => Number.isFinite(part) && part >= 0 && part <= 25) && parts.reduce((a, b) => a + b, 0) === score.total;
    const status: KnowledgeCardStatus = card.status === "suspended" || card.status === "rejected" ? card.status
      : !item.analysisAuthorized || !item.globalMechanismAuthorized || !validScore || score.hardFailures.length || score.total < 70 ? "candidate"
      : score.total >= 90 && parts.every(part => part >= 20) ? "published" : "review";
    this.database.db.exec("BEGIN IMMEDIATE");
    try {
      this.database.db.prepare(`INSERT INTO knowledge_card_versions(id,card_id,version,content_json,score_json,evidence_refs_json,created_at) VALUES(?,?,?,?,?,?,?)`)
        .run(randomUUID(), id, next, String(version.content_json), String(version.score_json), String(version.evidence_refs_json), timestamp);
      // A rollback is a new claim version, not a transfer of the current version's approval.
      this.database.db.prepare(`UPDATE knowledge_cards SET active_version=?,content_json=?,score_json=?,evidence_refs_json=?,status=?,maturity='case_hypothesis',manual_maturity=0,supporting_case_ids_json=?,updated_at=? WHERE id=?`)
        .run(next, String(version.content_json), String(version.score_json), String(version.evidence_refs_json), status, JSON.stringify([card.caseId]), timestamp, id);
      this.database.db.exec("COMMIT");
    } catch (error) { this.database.db.exec("ROLLBACK"); throw error; }
    this.promoteCrossCaseRules();
    this.refreshCaseMetrics(card.caseId);
    return this.getCard(id);
  }

  feedback(cardId: string, values: { projectId?: string | null; outcome: KnowledgeFeedbackOutcome; notes?: string }) {
    const card = this.getCard(cardId);
    if (!card) throw new Error("机制卡不存在");
    const delta: Record<KnowledgeFeedbackOutcome, number> = { adopted: 0.1, adopted_after_revision: 0.05, rejected: -0.1, production_failed: -0.2, review_passed: 0.15 };
    const id = randomUUID();
    this.database.db.prepare(`INSERT INTO knowledge_card_feedback(id,card_id,project_id,outcome,notes,created_at) VALUES(?,?,?,?,?,?)`)
      .run(id, cardId, values.projectId ?? null, values.outcome, values.notes?.trim() ?? "", now());
    const rank = Math.max(0.2, Math.min(3, card.rankWeight + delta[values.outcome]));
    this.database.db.prepare("UPDATE knowledge_cards SET rank_weight=?,updated_at=? WHERE id=?").run(rank, now(), cardId);
    // Outcome feedback only changes ranking; it is not an automatic content or maturity edit.
    const row = this.database.db.prepare("SELECT * FROM knowledge_card_feedback WHERE id=?").get(id) as Row;
    return { id: String(row.id), cardId: String(row.card_id), projectId: row.project_id ? String(row.project_id) : null,
      outcome: String(row.outcome) as KnowledgeFeedbackOutcome, notes: String(row.notes), createdAt: String(row.created_at) } satisfies KnowledgeFeedback;
  }

  listFeedback(cardId: string): KnowledgeFeedback[] {
    return (this.database.db.prepare("SELECT * FROM knowledge_card_feedback WHERE card_id=? ORDER BY created_at DESC,id DESC").all(cardId) as Row[])
      .map(row => ({id:String(row.id), cardId:String(row.card_id), projectId:row.project_id ? String(row.project_id) : null,
        outcome:String(row.outcome) as KnowledgeFeedbackOutcome, notes:String(row.notes), createdAt:String(row.created_at)}));
  }

  bindCardToProject(cardId: string, projectId: string) {
    const card = this.getCard(cardId);
    if (!card || card.status !== "published") throw new Error("只能使用已发布机制卡");
    if (!this.database.getProject(projectId)) throw new Error("片场项目不存在");
    const item = this.getCase(card.caseId)!;
    if (!item.analysisAuthorized || !item.globalMechanismAuthorized || card.suspensionReason === "fulltext_revoked") throw new Error("本案例的机制引用未获授权或已暂停");
    const snapshot = knowledgeReferenceSnapshot(card);
    this.database.db.prepare(`INSERT INTO knowledge_case_project_bindings(case_id,card_id,project_id,content_snapshot_json,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(card_id,project_id) DO UPDATE SET content_snapshot_json=excluded.content_snapshot_json,created_at=excluded.created_at`)
      .run(card.caseId, card.id, projectId, JSON.stringify(snapshot), now());
    return { cardId, projectId, version: card.activeVersion, content: card.content, maturity: card.maturity };
  }

  projectContext(projectId: string) {
    if (!this.database.getProject(projectId)) throw new Error("片场项目不存在");
    return readKnowledgeProjectContext(this.database, projectId);
  }

  unbindCardFromProject(cardId: string, projectId: string) {
    if (!this.database.getProject(projectId)) throw new Error("片场项目不存在");
    this.database.db.prepare("DELETE FROM knowledge_case_project_bindings WHERE card_id=? AND project_id=?").run(cardId, projectId);
    return this.projectContext(projectId);
  }

  private async extractor() {
    if (!this.vectorExtractor) {
      this.vectorExtractor = import("@huggingface/transformers").then(async ({ pipeline }) =>
        await pipeline("feature-extraction", VECTOR_MODEL, { dtype: "q8", cache_dir: ONNX_MODEL_CACHE_DIR, local_files_only: true }))
        .catch(error => { this.vectorExtractor = null; throw error; });
    }
    return await this.vectorExtractor;
  }

  private async embed(texts: string[]) {
    if (!texts.length) return [] as Float32Array[];
    const extractor = await this.extractor();
    const output = await extractor(texts, { pooling: "mean", normalize: true });
    const dimensions = output.dims.at(-1) as number;
    return texts.map((_, index) => Float32Array.from(output.data.slice(index * dimensions, (index + 1) * dimensions)));
  }

  private async indexCardVectors(cards: KnowledgeCard[]) {
    const pending = cards.filter((card) => {
      const checksum = textSha256(cardText(card.content));
      const row = this.database.db.prepare("SELECT model_id,content_checksum FROM knowledge_card_vectors WHERE card_id=?").get(card.id) as { model_id?: string; content_checksum?: string } | undefined;
      return row?.model_id !== VECTOR_MODEL || row.content_checksum !== checksum;
    });
    if (!pending.length) return;
    try {
      const vectors = await this.embed(pending.map((card) => cardText(card.content)));
      const insert = this.database.db.prepare(`INSERT INTO knowledge_card_vectors(card_id,model_id,dimensions,content_checksum,vector_blob,updated_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(card_id) DO UPDATE SET model_id=excluded.model_id,dimensions=excluded.dimensions,
        content_checksum=excluded.content_checksum,vector_blob=excluded.vector_blob,updated_at=excluded.updated_at`);
      for (const [index, card] of pending.entries()) insert.run(card.id, VECTOR_MODEL, vectors[index].length,
        textSha256(cardText(card.content)), Buffer.from(vectors[index].buffer), now());
    } catch {
      // Lexical retrieval remains deterministic when the local ONNX model is unavailable.
    }
  }

  async search(query: string, mode: KnowledgeSearchMode, values: { caseId?: string; limit?: number; genre?: string; level?: string; maturity?: KnowledgeCardMaturity } = {}) {
    const limit = Math.max(1, Math.min(50, values.limit ?? 12));
    if (mode === "fulltext") {
      const expression = ftsQuery(query);
      if (!expression) return [];
      const conditions = ["knowledge_fulltext_fts MATCH ?", "c.full_text_authorized=1"];
      const params: Array<string | number> = [expression];
      if (values.caseId) { conditions.push("f.case_id=?"); params.push(values.caseId); }
      params.push(limit);
      const rows = this.database.db.prepare(`SELECT f.unit_id,f.source_kind,f.locator,f.case_id,
        snippet(knowledge_fulltext_fts,5,'[',']','…',24) snippet,bm25(knowledge_fulltext_fts) rank,c.title case_title
        FROM knowledge_fulltext_fts f JOIN knowledge_cases c ON c.id=f.case_id
        WHERE ${conditions.join(" AND ")} ORDER BY rank LIMIT ?`).all(...params) as Row[];
      return rows.map((row): KnowledgeSearchResult => ({ mode, id: String(row.unit_id), title: `${row.case_title} · ${row.locator}`,
        snippet: String(row.snippet), score: Number((-Number(row.rank)).toFixed(4)), matchedTerms: [...queryTerms(query)].slice(0, 8),
        maturity: null, evidencePointer: String(row.locator), nextAction: "在授权证据层打开来源定位",
        metadata: { caseId: String(row.case_id), sourceKind: String(row.source_kind) } }));
    }
    if (mode === "case") {
      const terms = queryTerms(query);
      return this.listCases().filter(item => !values.caseId || item.id === values.caseId).map((item) => {
        const text = `${item.title} ${JSON.stringify(item.metrics)}`.toLowerCase();
        const matched = [...terms].filter((term) => text.includes(term));
        return { mode, id: item.id, title: item.title, snippet: `${item.metrics.novelChapters} 章 · ${item.metrics.seriesEpisodes} 集 · ${item.metrics.publishedCards} 张已发布卡`,
          score: matched.length, matchedTerms: matched, maturity: null, evidencePointer: null, nextAction: "打开案例三层资料",
          metadata: { status: item.status, metrics: item.metrics } } satisfies KnowledgeSearchResult;
      }).filter((result) => !query.trim() || result.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
    }
    const cards = this.listCards({ status: "published", caseId: values.caseId }).filter(card => {
      const item = this.getCase(card.caseId);
      return item?.analysisAuthorized && item.globalMechanismAuthorized && !card.score.hardFailures.length && card.suspensionReason !== "fulltext_revoked"
        && (!values.genre || card.content.tags.includes(values.genre)) && (!values.level || card.content.level === values.level)
        && (!values.maturity || card.maturity === values.maturity);
    });
    if (!cards.length) return [];
    const lexicalTerms = queryTerms(query);
    let queryVector: Float32Array | null = null;
    if (query.trim()) {
      await this.indexCardVectors(cards);
      try { [queryVector] = await this.embed([query]); } catch { /* lexical fallback; never download or call an API */ }
    }
    return cards.map((card) => {
      const text = cardText(card.content).toLowerCase();
      const matched = [...lexicalTerms].filter((term) => text.includes(term));
      let semantic = 0;
      if (queryVector) {
        const row = this.database.db.prepare("SELECT model_id,content_checksum,dimensions,vector_blob FROM knowledge_card_vectors WHERE card_id=?").get(card.id) as { model_id?: string; content_checksum?: string; dimensions?: number; vector_blob?: Uint8Array } | undefined;
        if (row?.vector_blob && row.dimensions === queryVector.length && row.model_id === VECTOR_MODEL && row.content_checksum === textSha256(cardText(card.content))) {
          const bytes = row.vector_blob;
          const vector = new Float32Array(bytes.buffer, bytes.byteOffset, row.dimensions);
          for (let index = 0; index < vector.length; index += 1) semantic += vector[index] * queryVector[index];
        }
      }
      // Quality/feedback may rank a relevant result, never create relevance.
      if (query.trim() && !matched.length && semantic < .35) return null;
      const score = (matched.length * 2 + semantic * 8 + card.score.total / 20) * card.rankWeight;
      const evidence = card.evidenceRefs.flatMap(id => {
        const row = this.database.db.prepare("SELECT id,locator FROM knowledge_evidence_units WHERE id=? AND case_id=?").get(id, card.caseId) as { id: string; locator: string } | undefined;
        return row ? [row] : [];
      });
      return { mode, id: card.id, title: card.content.problem, snippet: card.content.mechanism, score: Number(score.toFixed(4)),
        matchedTerms: matched.slice(0, 10), maturity: card.maturity, evidencePointer: evidence[0]?.locator ?? null,
        nextAction: "检查适用/禁用条件后绑定到项目", metadata: { caseId: card.caseId, mechanismKey: card.mechanismKey,
          tags: card.content.tags, level: card.content.level, score: card.score, useWhen: card.content.useWhen, avoidWhen: card.content.avoidWhen,
          procedure: card.content.procedure, risks: card.content.risks, counterexample: card.content.counterexample, test: card.content.test, evidence, version: card.activeVersion } } satisfies KnowledgeSearchResult;
    }).filter((result): result is NonNullable<typeof result> => result !== null)
      .sort((left, right) => right.score - left.score).slice(0, limit);
  }
}
