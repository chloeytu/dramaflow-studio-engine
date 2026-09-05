"use client";

import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Check,
  Database,
  Download,
  FileSearch,
  FileText,
  FolderSearch,
  Gauge,
  Layers3,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Radar,
  Search,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  KnowledgeCard,
  KnowledgeCase,
  KnowledgeRightsStatus,
  KnowledgeRun,
  KnowledgeProjectContext,
  KnowledgeSearchMode,
  KnowledgeSearchResult,
  KnowledgeEvidencePreview,
  KnowledgeRuleReview,
  NovelEpisodeAlignment,
  NovelLibraryItem,
  Project,
  SeriesLibraryItem,
} from "../../shared/types";
import { requestHeaders } from "../../shared/http";
import { KnowledgeCardHistory } from "./knowledge-card-history";
import { ScriptIntelligencePanel } from "./script-intelligence-panel";
import { knowledgeMatrix } from "../../shared/knowledge-matrix";

const API = "http://127.0.0.1:4317";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, headers: requestHeaders(init) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((payload as { error?: string }).error ?? `请求失败：${response.status}`);
  return payload as T;
}

type KnowledgeSnapshot = { cases: KnowledgeCase[]; runs: KnowledgeRun[]; cards: KnowledgeCard[] };
type CaseDetail = {
  artifacts: Array<{ id: string; kind: string; title: string; path: string; metadata: Record<string, unknown> }>;
  alignments: NovelEpisodeAlignment[];
};

const statusLabel: Record<KnowledgeRun["status"], string> = {
  queued: "等待执行", indexing: "索引来源", parsing: "证据解析", aligning: "网文对齐", distilling: "机制蒸馏",
  validating: "安全校验", completed: "已完成", partial: "部分完成", failed: "失败", cancelled: "已取消", interrupted: "已中断",
};

const terminal = new Set<KnowledgeRun["status"]>(["completed", "partial", "failed", "cancelled", "interrupted"]);
const stageLabel: Record<string, string> = {
  queued: "等待执行", index_sources: "校验并索引来源", candidate_parse: "快速提取候选稿",
  evidence_parse: "Codex证据解析", source_offline: "源目录离线，等待恢复", alignment: "双源对齐",
  distillation: "机制蒸馏", validation: "安全校验", complete: "本轮处理结束", failed: "执行失败", cancelled: "已取消",
};

function scoreTone(score: number) {
  return score >= 90 ? "knowledge-score-high" : score >= 70 ? "knowledge-score-review" : "knowledge-score-low";
}

export function ScriptKnowledgeWorkbench({
  projects,
  selectedProjectId,
  onToast,
  renderSources,
}: {
  projects: Project[];
  selectedProjectId?: string | null;
  onToast: (tone: "ok" | "error", text: string) => void;
  renderSources: (openPairing: () => void) => ReactNode;
}) {
  const [tab, setTab] = useState<"sources" | "intelligence" | "overview" | "cases" | "search" | "matrix" | "review">("overview");
  const [snapshot, setSnapshot] = useState<KnowledgeSnapshot>({ cases: [], runs: [], cards: [] });
  const [novels, setNovels] = useState<NovelLibraryItem[]>([]);
  const [series, setSeries] = useState<SeriesLibraryItem[]>([]);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CaseDetail>({ artifacts: [], alignments: [] });
  const [novelId, setNovelId] = useState("");
  const [seriesId, setSeriesId] = useState("");
  const [rightsStatus, setRightsStatus] = useState<KnowledgeRightsStatus>("user-provided-unverified");
  const [analysisAuthorized, setAnalysisAuthorized] = useState(false);
  const [fullTextAuthorized, setFullTextAuthorized] = useState(false);
  const [globalAuthorized, setGlobalAuthorized] = useState(false);
  const [scanPath, setScanPath] = useState("");
  const [query, setQuery] = useState("民国系统流反英雄的奖惩冲突发动机");
  const [searchMode, setSearchMode] = useState<KnowledgeSearchMode>("mechanism");
  const [results, setResults] = useState<KnowledgeSearchResult[]>([]);
  const [genreFilter, setGenreFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState("");
  const [maturityFilter, setMaturityFilter] = useState("");
  const [hasSearched, setHasSearched] = useState(false);
  const [evidencePreview, setEvidencePreview] = useState<KnowledgeEvidencePreview | null>(null);
  const [ruleReviews, setRuleReviews] = useState<KnowledgeRuleReview[]>([]);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const searchSerial = useRef(0);
  const evidenceSerial = useRef(0);
  const [projectId, setProjectId] = useState(selectedProjectId ?? "");
  const [projectContext, setProjectContext] = useState<KnowledgeProjectContext | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const previewEvidence = async (caseId: string, unitId: string) => {
    const serial = ++evidenceSerial.current;
    setBusy(`evidence-${unitId}`); setEvidencePreview(null);
    try {
      const result = await api<KnowledgeEvidencePreview>(`/api/knowledge-cases/${caseId}/evidence/${unitId}`);
      if (serial === evidenceSerial.current) setEvidencePreview(result);
    } catch (error) { onToast("error", error instanceof Error ? error.message : "证据定位失败"); }
    finally { if (serial === evidenceSerial.current) setBusy(null); }
  };
  const openArtifact = async (caseId: string, artifactId: string) => {
    setBusy(`artifact-${artifactId}`);
    try { await api(`/api/knowledge-cases/${caseId}/artifacts/${artifactId}/open`, { method: "POST" }); }
    catch (error) { onToast("error", error instanceof Error ? error.message : "证据产物打开失败"); }
    finally { setBusy(null); }
  };

  const refresh = useCallback(async () => {
    try {
      const [knowledge, novelLibrary, seriesLibrary] = await Promise.all([
        api<KnowledgeSnapshot>("/api/knowledge-cases"),
        api<{ items: NovelLibraryItem[] }>("/api/novel-library"),
        api<{ items: SeriesLibraryItem[] }>("/api/series-library"),
      ]);
      setSnapshot(knowledge);
      setNovels(novelLibrary.items);
      setSeries(seriesLibrary.items);
      setNovelId((current) => current || novelLibrary.items[0]?.id || "");
      setSeriesId((current) => current || seriesLibrary.items[0]?.id || "");
      setSelectedCaseId((current) => current ?? knowledge.cases[0]?.id ?? null);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "资料库读取失败");
    }
  }, [onToast]);

  const hasRunning = snapshot.runs.some((run) => !terminal.has(run.status));
  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => void refresh(), hasRunning ? 1800 : 6500);
    return () => window.clearInterval(interval);
  }, [hasRunning, refresh]);

  useEffect(() => {
    if (!selectedCaseId) return setDetail({ artifacts: [], alignments: [] });
    void api<CaseDetail & Record<string, unknown>>(`/api/knowledge-cases/${selectedCaseId}`)
      .then((result) => setDetail({ artifacts: result.artifacts, alignments: result.alignments }))
      .catch(() => undefined);
  }, [selectedCaseId, snapshot.runs]);

  useEffect(() => {
    let active = true;
    setProjectContext(current => current?.projectId === projectId ? current : null); setContextError(null);
    if (projectId) void api<KnowledgeProjectContext>(`/api/projects/${projectId}/knowledge-context`)
      .then(result => { if (active) setProjectContext(result); })
      .catch(error => { if (active) setContextError(error instanceof Error ? error.message : "引用读取失败"); });
    return () => { active = false; };
  }, [projectId, snapshot.cards]);

  useEffect(() => {
    searchSerial.current++; setResults([]); setHasSearched(false); setEvidencePreview(null);
    evidenceSerial.current++;
    setBusy(current => current === "search" || current?.startsWith("evidence-") ? null : current);
  }, [searchMode, genreFilter, levelFilter, maturityFilter, selectedCaseId]);

  useEffect(() => {
    if (evidencePreview && !snapshot.cases.find(item => item.id === evidencePreview.caseId)?.fullTextAuthorized) {
      evidenceSerial.current++; setEvidencePreview(null);
    }
  }, [snapshot.cases, evidencePreview]);

  useEffect(() => {
    if (tab !== "review") return;
    let active = true;
    void api<{items: KnowledgeRuleReview[]}>("/api/knowledge-rule-reviews")
      .then(result => { if (active) { setRuleReviews(result.items); setRuleError(null); } })
      .catch(error => { if (active) setRuleError(error instanceof Error ? error.message : "规则复核读取失败"); });
    return () => { active = false; };
  }, [tab, snapshot.cards]);

  const retryRuleReview = async (id: string) => {
    setBusy(`rule-${id}`);
    try { await api(`/api/knowledge-rule-reviews/${id}/retry`, {method: "POST"}); await refresh(); onToast("ok", "已重试跨案例复核；只使用Codex，不重新提取视频"); }
    catch (error) { onToast("error", error instanceof Error ? error.message : "规则复核重试失败"); }
    finally { setBusy(null); }
  };

  const createCase = async (event: FormEvent) => {
    event.preventDefault();
    if (!analysisAuthorized) return onToast("error", "请先确认有权分析这两份本机材料");
    setBusy("create");
    try {
      const item = await api<KnowledgeCase>("/api/knowledge-cases", {
        method: "POST",
        body: JSON.stringify({ novelLibraryItemId: novelId, seriesLibraryItemId: seriesId, rightsStatus,
          analysisAuthorized: true, fullTextAuthorized, globalMechanismAuthorized: globalAuthorized }),
      });
      setSelectedCaseId(item.id);
      await refresh();
      setTab("cases");
      onToast("ok", "已建立来源配对；原文件保持原位，仅登记索引与校验和");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "案例创建失败"); }
    finally { setBusy(null); }
  };

  const scanSeries = async () => {
    setBusy("scan");
    try {
      const item = await api<SeriesLibraryItem>("/api/series-library/scan", { method: "POST", body: JSON.stringify({ rootPath: scanPath }) });
      setSeriesId(item.id);
      setScanPath("");
      await refresh();
      onToast("ok", `已登记 ${item.episodeCount} 集并完成哈希校验`);
    } catch (error) { onToast("error", error instanceof Error ? error.message : "短剧目录登记失败"); }
    finally { setBusy(null); }
  };

  const runAction = async (caseId: string, mode: "canary" | "full") => {
    setBusy(`run-${caseId}`);
    try {
      await api(`/api/knowledge-cases/${caseId}/runs`, { method: "POST", body: JSON.stringify({ mode }) });
      await refresh();
      onToast("ok", mode === "canary" ? "已启动第1—3集证据试跑；全部过门后自动续跑全剧" : "已启动全量资料蒸馏");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "任务启动失败"); }
    finally { setBusy(null); }
  };

  const retry = async (run: KnowledgeRun) => {
    setBusy(`retry-${run.id}`);
    try { await api(`/api/knowledge-runs/${run.id}/retry`, { method: "POST" }); await refresh(); onToast("ok", "已从可恢复节点重新排队"); }
    catch (error) { onToast("error", error instanceof Error ? error.message : "重试失败"); }
    finally { setBusy(null); }
  };

  const toggleFullText = async (item: KnowledgeCase) => {
    setBusy(`fulltext-${item.id}`);
    try {
      await api(`/api/knowledge-cases/${item.id}/fulltext`, { method: "PATCH", body: JSON.stringify({ authorized: !item.fullTextAuthorized }) });
      searchSerial.current++; evidenceSerial.current++; setResults([]); setEvidencePreview(null); setHasSearched(false);
      await refresh();
      onToast("ok", item.fullTextAuthorized ? "全文索引已删除，依赖来源的已发布卡已暂停" : "本机全文检索已授权并重建索引");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "授权更新失败"); }
    finally { setBusy(null); }
  };

  const searchKnowledge = async (event?: FormEvent) => {
    event?.preventDefault();
    const serial = ++searchSerial.current;
    setBusy("search");
    try {
      const parameters = new URLSearchParams({ q: query, mode: searchMode });
      if (selectedCaseId && searchMode === "fulltext") parameters.set("caseId", selectedCaseId);
      if (searchMode === "mechanism") {
        if (genreFilter) parameters.set("genre", genreFilter);
        if (levelFilter) parameters.set("level", levelFilter);
        if (maturityFilter) parameters.set("maturity", maturityFilter);
      }
      const response = await api<{ results: KnowledgeSearchResult[] }>(`/api/knowledge-search?${parameters}`);
      if (serial === searchSerial.current) { setResults(response.results); setHasSearched(true); }
    } catch (error) { onToast("error", error instanceof Error ? error.message : "检索失败"); }
    finally { if (serial === searchSerial.current) setBusy(null); }
  };

  const reviewCard = async (card: KnowledgeCard, decision: "publish" | "promote" | "reject") => {
    setBusy(`review-${card.id}`);
    try { await api(`/api/knowledge-cards/${card.id}/review`, { method: "POST", body: JSON.stringify({ decision }) }); await refresh(); onToast("ok", decision === "promote" ? "已由人工批准为通用规则；可随时暂停撤回" : decision === "publish" ? "已发布为案例假设" : "已保留为拒绝版本"); }
    catch (error) { onToast("error", error instanceof Error ? error.message : "审核失败"); }
    finally { setBusy(null); }
  };

  const rollbackCard = async (card: KnowledgeCard) => {
    if (card.activeVersion <= 1) return;
    setBusy(`rollback-${card.id}`);
    try {
      const current = await api<{card:KnowledgeCard;feedback?:unknown[]}>(`/api/knowledge-cards/${card.id}`);
      if (!Array.isArray(current.feedback)) throw new Error("资料库服务尚未加载回滚安全更新，请在服务重启后操作");
      if (current.card.activeVersion !== card.activeVersion) throw new Error("当前版本已变化，请刷新后再选择回滚目标");
      await api(`/api/knowledge-cards/${card.id}/rollback`, { method: "POST", body: JSON.stringify({ targetVersion: card.activeVersion - 1, expectedVersion: card.activeVersion }) });
      await refresh();
      onToast("ok", `已从 v${card.activeVersion - 1} 生成新的回滚版本；历史未被覆盖`);
    } catch (error) { onToast("error", error instanceof Error ? error.message : "回滚失败"); }
    finally { setBusy(null); }
  };

  const bind = async (cardId: string) => {
    if (!projectId) return onToast("error", "请先选择要接收机制上下文的项目");
    setBusy(`bind-${cardId}`);
    try {
      await api(`/api/knowledge-cards/${cardId}/bind`, { method: "POST", body: JSON.stringify({ projectId }) });
      setProjectContext(await api<KnowledgeProjectContext>(`/api/projects/${projectId}/knowledge-context`));
      onToast("ok", "已把机制正文、边界与测试绑定到项目；未传文件路径，也未覆盖剧情圣经或台词卡");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "项目绑定失败"); }
    finally { setBusy(null); }
  };

  const unbind = async (cardId: string) => {
    setBusy(`unbind-${cardId}`);
    try {
      setProjectContext(await api<KnowledgeProjectContext>(`/api/projects/${projectId}/knowledge-context/${cardId}`, { method: "DELETE" }));
      onToast("ok", "已移除此项目的引用；资料库卡片与历史版本保留");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "移除引用失败"); }
    finally { setBusy(null); }
  };

  const metrics = useMemo(() => ({
    cases: snapshot.cases.length,
    chapters: snapshot.cases.reduce((sum, item) => sum + item.metrics.novelChapters, 0),
    episodes: snapshot.cases.reduce((sum, item) => sum + item.metrics.seriesEpisodes, 0),
    parsed: snapshot.cases.reduce((sum, item) => sum + item.metrics.parsedEpisodes, 0),
    published: snapshot.cards.filter((card) => card.status === "published").length,
    candidates: snapshot.cards.filter((card) => card.status === "candidate").length,
    review: snapshot.cards.filter((card) => card.status === "review").length,
  }), [snapshot]);
  const reviewCards = snapshot.cards.filter((card) => card.status === "review" || (card.status === "candidate" && (card.score.total >= 70 || card.score.hardFailures.length > 0)));
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    snapshot.cards.filter(card => card.status === "published").forEach((card) => [...new Set(card.content.tags)].forEach((tag) => counts.set(tag, (counts.get(tag) ?? 0) + 1)));
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [snapshot.cards]);
  const matrix = useMemo(() => knowledgeMatrix(snapshot.cards), [snapshot.cards]);

  return <div className="knowledge-workbench">
    <section className="knowledge-hero">
      <div><span><Database size={15} /> 三层剧本资料系统 · V1</span><h1>剧本资料库</h1><p>从素材获取、来源登记和案例配对开始，经过证据解析与网文对齐，最终沉淀匿名机制。按机制学习节奏，不复制角色名、桥段、台词或集序。</p></div>
      <div className="knowledge-hero-rule"><ShieldCheck size={20} /><strong>本机原位管理</strong><small>原文与视频不移动 · 全文检索默认关闭 · 卡片版本不可变</small></div>
    </section>

    <nav className="knowledge-tabs" aria-label="剧本资料库页面">
      {([['sources','素材中心',Download],['intelligence','选题情报',Radar],['overview','总览与配对',Gauge],['cases','案例库',Layers3],['search','机制检索',Search],['matrix','类型矩阵',Database],['review','审核与版本',RotateCcw]] as const).map(([id,label,Icon]) =>
        <button key={id} type="button" className={tab === id ? "active" : ""} onClick={() => setTab(id)}><Icon size={15} />{label}{id === "review" && reviewCards.length ? <b>{reviewCards.length}</b> : null}</button>)}
    </nav>

    <section className={`knowledge-sources ${tab === "sources" ? "" : "knowledge-panel-hidden"}`} aria-hidden={tab !== "sources"}>
      <header className="knowledge-sources-head">
        <div><span>资料库上游</span><h2>素材获取与登记</h2><p>漫剧、小说和原剧本先在这里下载或解析；完成记录会自动进入案例配对候选，不需要重复选择文件夹。</p></div>
        <div className="knowledge-source-flow" aria-label="资料库运转流程"><span>下载与解析</span><ArrowRight size={14}/><span>配成案例</span><ArrowRight size={14}/><span>证据与机制</span></div>
      </header>
      {renderSources(() => setTab("overview"))}
    </section>

    {tab === "intelligence" && <ScriptIntelligencePanel onToast={onToast} onOpenSources={() => setTab("sources")} onExploreMechanism={(topicQuery) => { setQuery(topicQuery); setSearchMode("mechanism"); setGenreFilter(""); setLevelFilter(""); setMaturityFilter(""); setResults([]); setHasSearched(false); setTab("search"); }}/>} 

    {tab === "overview" && <div className="knowledge-overview">
      <div className="knowledge-metrics">
        <article><strong>{metrics.cases}</strong><span>配对案例</span></article><article><strong>{metrics.chapters}</strong><span>已索引章节</span></article>
        <article><strong>{metrics.parsed}/{metrics.episodes}</strong><span>证据通过集数（可含待核项）</span></article><article><strong>{metrics.published}</strong><span>已发布机制卡</span></article><article><strong>{metrics.review} / {metrics.candidates}</strong><span>待审核 / 候选待修复</span></article>
      </div>
      <section className="knowledge-layer-map">
        <article><i>01</i><div><h3>授权全文与证据层</h3><p>来源、哈希、字幕、抽帧、时间码、还原剧本与逐条出处。全文摘录只在明确授权后可搜。</p></div></article>
        <ArrowRight size={18} /><article><i>02</i><div><h3>结构化案例层</h3><p>章节—事件—因果—人物状态，与集—场—节拍—钩子建立多对多证据映射。</p></div></article>
        <ArrowRight size={18} /><article><i>03</i><div><h3>匿名机制与规则层</h3><p>只留下适用条件、禁用条件、步骤、失败模式、反例、可证伪测试和证据坐标。</p></div></article>
      </section>
      <form className="knowledge-create" onSubmit={createCase}>
        <header><div><span>从下载记录开始</span><h2>配成案例</h2></div><small>三个授权分别确认，彼此不捆绑。</small></header>
        <div className="knowledge-create-grid">
          <label>网文原文<select value={novelId} onChange={(event) => setNovelId(event.target.value)}><option value="">选择小说书库记录</option>{novels.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.chapterCount}章</option>)}</select></label>
          <label>短剧视频<select value={seriesId} onChange={(event) => setSeriesId(event.target.value)}><option value="">选择短剧资料记录</option>{series.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.episodeCount}集</option>)}</select></label>
          <label>权利状态<select value={rightsStatus} onChange={(event) => setRightsStatus(event.target.value as KnowledgeRightsStatus)}><option value="owned">我拥有材料</option><option value="licensed">已获授权</option><option value="user-provided-unverified">用户提供 · 待核权</option></select></label>
        </div>
        {!series.length && <div className="knowledge-scan"><FolderSearch size={16} /><input value={scanPath} onChange={(event) => setScanPath(event.target.value)} placeholder="补录已下载短剧目录，例如 /Volumes/.../剧名"/><button type="button" disabled={!scanPath || busy === "scan"} onClick={() => void scanSeries()}>{busy === "scan" ? <LoaderCircle className="spin" size={14}/> : <RefreshCw size={14}/>}扫描登记</button></div>}
        <div className="knowledge-consents">
          <label><input type="checkbox" checked={analysisAuthorized} onChange={(event) => setAnalysisAuthorized(event.target.checked)}/><span><strong>我确认有权分析本机材料</strong><small>必选；用于生成带出处的私有案例。</small></span></label>
          <label><input type="checkbox" checked={fullTextAuthorized} onChange={(event) => setFullTextAuthorized(event.target.checked)}/><span><strong>授权本机全文检索</strong><small>可选；SQLite FTS5 trigram，只显示短摘录和定位。</small></span></label>
          <label><input type="checkbox" checked={globalAuthorized} onChange={(event) => setGlobalAuthorized(event.target.checked)}/><span><strong>允许去表达化结果进入全局检索</strong><small>可选；必须通过专名、台词和连续文本复用检查。</small></span></label>
        </div>
        <button className="primary-button" disabled={!novelId || !seriesId || !analysisAuthorized || busy === "create"}>{busy === "create" ? <LoaderCircle className="spin" size={15}/> : <Layers3 size={15}/>}建立案例配对</button>
      </form>
    </div>}

    {tab === "cases" && <div className="knowledge-cases-layout">
      <aside>{snapshot.cases.map((item) => <button type="button" key={item.id} className={selectedCaseId === item.id ? "active" : ""} onClick={() => setSelectedCaseId(item.id)}><strong>{item.title}</strong><small>{item.metrics.novelChapters}章 · {item.metrics.parsedEpisodes}/{item.metrics.seriesEpisodes}集 · {item.metrics.publishedCards}卡</small></button>)}{!snapshot.cases.length && <p>尚无案例。先在“总览”将一部小说与一部短剧配对。</p>}</aside>
      <section>{snapshot.cases.filter((item) => item.id === selectedCaseId).map((item) => {
        const runs = snapshot.runs.filter((run) => run.caseId === item.id);
        const latest = runs[0];
        return <div key={item.id} className="knowledge-case-detail">
          <header><div><span className={`knowledge-case-status ${item.status}`}>{item.status}</span><h2>{item.title}</h2><p>源指纹 {item.sourceFingerprint.slice(0, 16)}… · 创建于 {new Date(item.createdAt).toLocaleString("zh-CN", { hour12:false })}</p></div><button type="button" className="secondary-button" disabled={busy === `fulltext-${item.id}`} onClick={() => void toggleFullText(item)}>{item.fullTextAuthorized ? "撤销全文授权" : "授权全文检索"}</button></header>
          <div className="knowledge-rights"><span className="on"><Check size={13}/>本机分析</span><span className={item.fullTextAuthorized ? "on" : ""}>{item.fullTextAuthorized ? <Check size={13}/> : <AlertTriangle size={13}/>}全文检索</span><span className={item.globalMechanismAuthorized ? "on" : ""}>{item.globalMechanismAuthorized ? <Check size={13}/> : <AlertTriangle size={13}/>}全局机制</span><span>{item.rightsStatus}</span></div>
          <div className="knowledge-case-metrics"><span><b>{item.metrics.novelChapters}</b>章已定位</span><span><b>{item.metrics.parsedEpisodes}/{item.metrics.seriesEpisodes}</b>集有证据</span><span><b>{item.metrics.alignedEpisodes}</b>集已核对齐</span><span><b>{item.metrics.unresolvedEpisodes}</b>集待语义结论</span></div>
          <div className="knowledge-run-actions"><button className="primary-button" type="button" disabled={Boolean(latest && !terminal.has(latest.status)) || busy === `run-${item.id}`} onClick={() => void runAction(item.id, "canary")}><Play size={14}/>第1—3集试跑</button><button className="secondary-button" type="button" disabled={Boolean(latest && !terminal.has(latest.status)) || busy === `run-${item.id}`} onClick={() => void runAction(item.id, "full")}><Sparkles size={14}/>全量运行</button>{latest && ["partial","failed","cancelled","interrupted"].includes(latest.status) && <button className="secondary-button" type="button" onClick={() => void retry(latest)}><RefreshCw size={14}/>重试失败范围</button>}</div>
          {latest && <article className="knowledge-run-card"><header><strong>{latest.mode === "canary" ? "试跑" : "全量"} · EP{latest.episodeStart}—EP{latest.episodeEnd}</strong><span>{latest.stage === "source_offline" ? "等待源目录恢复" : statusLabel[latest.status]}</span></header><div><i style={{width:`${latest.progressTotal ? latest.progressCurrent/latest.progressTotal*100 : 2}%`}}/></div><p>{stageLabel[latest.stage] ?? latest.stage} · {latest.progressCurrent}/{latest.progressTotal}集有处理结果</p>{latest.error && <em><AlertTriangle size={13}/>{latest.error}</em>}</article>}
          <div className="knowledge-evidence-summary"><article><FileText size={17}/><div><strong>{detail.artifacts.length} 个派生产物</strong><small>还原剧本、拆解、出处合同、声音锁和案例结构</small></div></article><article><BookOpen size={17}/><div><strong>{detail.alignments.length} 集对齐记录</strong><small>{detail.alignments.filter((alignment) => alignment.method === "codex_causal_review").length} 集已做因果复核 · {detail.alignments.filter((alignment) => alignment.method !== "codex_causal_review").length} 集为旧版候选</small></div></article></div>
          <details className="knowledge-artifacts"><summary>逐集／逐场对齐证据</summary>{detail.alignments.map(alignment => <article key={alignment.id}>
            <strong>第{alignment.episodeNumber}集 · {alignment.method === "codex_causal_review" ? "双源因果复核" : "关键词候选，尚未语义确认"}</strong>
            {(alignment.sceneMappings?.length ?? 0) > 0 ? alignment.sceneMappings!.map(mapping => <div key={mapping.sceneNumber}>
              <p><b>{mapping.sceneNumber}</b><span>{mapping.status === "mapped" ? `对应第${mapping.chapterNumbers.join("、")}章` : mapping.status === "unmatched" ? "所检索候选中未匹配" : mapping.status === "series_original" ? "短剧原创" : "证据不足，待复核"}</span></p>
              <p>{mapping.rationale}</p><small>{mapping.reviewReasons.join("；")}</small><p><code>{mapping.evidenceRefs.join(" · ")}</code></p>
              {(mapping.candidateComparisons?.length ?? 0) > 0 && <details><summary>未采用候选章对比（不计入映射章节）</summary>{mapping.candidateComparisons!.map((comparison, index) => <p key={index}>第{comparison.chapterNumber}章：{comparison.finding}<br/><code>{comparison.evidenceRefs.join(" · ")}</code></p>)}</details>}
            </div>) : <p>{alignment.rationale}</p>}
          </article>)}</details>
          <details className="knowledge-artifacts"><summary>三层产物与证据定位</summary>{detail.artifacts.map((artifact) => <p key={artifact.id}><b>{artifact.kind}</b><span>{artifact.title}</span><button type="button" className="secondary-button" disabled={busy === `artifact-${artifact.id}`} onClick={() => void openArtifact(item.id, artifact.id)}>核验并打开</button><code>{artifact.path}</code></p>)}</details>
        </div>;
      })}</section>
    </div>}

    {tab === "search" && <div className="knowledge-search-page">
      <form onSubmit={searchKnowledge}>
        <div className="knowledge-search-box"><Search size={19}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="找同类型机制、复仇回档冲突发动机、系统流开局奖励设计…"/><button className="primary-button" disabled={busy === "search"}>{busy === "search" ? <LoaderCircle className="spin" size={14}/> : "检索"}</button></div>
        <div className="knowledge-search-modes">{([['mechanism','匿名机制'],['case','案例'],['fulltext','授权全文']] as const).map(([mode,label]) => <button type="button" key={mode} className={searchMode === mode ? "active" : ""} onClick={() => setSearchMode(mode)}>{label}</button>)}{searchMode === "fulltext" && <span>全文模式只返回短摘录与章/集/场/时间码</span>}</div>
        {searchMode === "mechanism" && <div className="knowledge-search-filters">
          <label>题材 / 机制标签<select value={genreFilter} onChange={event => setGenreFilter(event.target.value)}><option value="">全部标签</option>{[...new Set(snapshot.cards.filter(card => card.status === "published").flatMap(card => card.content.tags))].sort().map(tag => <option key={tag}>{tag}</option>)}</select></label>
          <label>结构层级<select value={levelFilter} onChange={event => setLevelFilter(event.target.value)}><option value="">全部层级</option>{[...new Set(snapshot.cards.filter(card => card.status === "published").map(card => card.content.level))].sort().map(level => <option key={level}>{level}</option>)}</select></label>
          <label>成熟度<select value={maturityFilter} onChange={event => setMaturityFilter(event.target.value)}><option value="">全部成熟度</option><option value="case_hypothesis">案例假设</option><option value="cross_case_rule">通用规则</option></select></label>
        </div>}
      </form>
      <div className="knowledge-project-bind"><label>用于当前项目<select value={projectId} onChange={(event) => setProjectId(event.target.value)}><option value="">选择项目</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label><small>只传机制正文、边界和测试；不传本机文件路径。</small></div>
      {contextError && <p role="alert">项目引用读取失败：{contextError}</p>}
      {projectContext && <details className="knowledge-artifacts"><summary>项目已选机制：{projectContext.items.length} 张可用 · {projectContext.bindings.filter(binding => binding.status === "paused").length} 张暂停</summary>
        {projectContext.bindings.map(binding => {
          const reference = projectContext.items.find(item => item.cardId === binding.cardId);
          return <article key={binding.cardId}><strong>{reference?.content.problem ?? "已暂停的机制引用"} · v{binding.version ?? "未登记"}</strong>
            {reference ? <><p>{reference.content.mechanism}</p><p>适用：{reference.content.useWhen.join("；")}。禁用：{reference.content.avoidWhen.join("；")}</p><p>测试：{reference.content.test}</p><small>固定选中版本，仅供后续用户启动的写作参考；不自动覆盖圣经或台词卡。</small></> : <p>{binding.reason}</p>}
            <button type="button" className="secondary-button" disabled={busy === `unbind-${binding.cardId}`} onClick={() => void unbind(binding.cardId)}>移除项目引用</button>
          </article>;
        })}
        {!projectContext.bindings.length && <p>尚未选择机制卡；不会自动注入资料库内容。</p>}
      </details>}
      {evidencePreview && <aside className="knowledge-evidence-preview" aria-live="polite">
        <header><strong>{evidencePreview.locator}</strong><button type="button" className="secondary-button" onClick={() => { evidenceSerial.current++; setEvidencePreview(null); }}>关闭摘录</button></header>
        <p>{evidencePreview.excerpt}{evidencePreview.truncated ? "…（仅显示短摘录）" : ""}</p>
        <small>{evidencePreview.reviewRequired ? "待核证据，不作为确定机制依据" : "来源版本已核对；不代表全文台词全部听清"}</small>
        <p>逐条出处：{evidencePreview.evidenceCoordinates.join("；") || "小说章节定位"}</p><code>来源 SHA-256 {evidencePreview.sourceChecksum}</code>
      </aside>}
      <section className="knowledge-results">{results.map((result) => <article key={`${result.mode}-${result.id}`}>
        <header><span>{result.mode === "mechanism" ? result.maturity === "cross_case_rule" ? "通用规则" : "案例假设" : result.mode === "fulltext" ? "授权证据" : "结构案例"}</span><b title="检索排序分，不是卡片质量分">相关度 {result.score.toFixed(2)}</b></header>
        <h3>{result.title}</h3><p>{result.snippet}</p>
        {Array.isArray(result.metadata.useWhen) && <div className="knowledge-condition"><strong>适用</strong>{(result.metadata.useWhen as string[]).map((item) => <span key={item}>{item}</span>)}</div>}
        {Array.isArray(result.metadata.avoidWhen) && <div className="knowledge-condition avoid"><strong>禁用</strong>{(result.metadata.avoidWhen as string[]).map((item) => <span key={item}>{item}</span>)}</div>}
        {Array.isArray(result.metadata.procedure) && <details><summary>执行步骤与失败模式 · v{String(result.metadata.version ?? "")}</summary><ol>{(result.metadata.procedure as string[]).map((item, index) => <li key={index}>{item}</li>)}</ol><p>{(result.metadata.risks as string[] ?? []).join("；")}</p></details>}
        {typeof result.metadata.counterexample === "string" && <blockquote>反例：{result.metadata.counterexample}</blockquote>}
        {typeof result.metadata.test === "string" && <blockquote>可证伪测试：{result.metadata.test}</blockquote>}
        <div className="knowledge-evidence-links">
          {Array.isArray(result.metadata.evidence) && (result.metadata.evidence as Array<{id: string; locator: string}>).map(ref => <button key={ref.id} type="button" className="secondary-button" disabled={busy === `evidence-${ref.id}`} onClick={() => void previewEvidence(String(result.metadata.caseId), ref.id)}>{ref.locator}</button>)}
          {result.mode === "fulltext" && <button type="button" className="secondary-button" onClick={() => void previewEvidence(String(result.metadata.caseId), result.id)}>核对来源与摘录</button>}
        </div>
        <footer><code>{result.evidencePointer ?? "无全文暴露"}</code>{result.mode === "mechanism" && <button type="button" className="secondary-button" disabled={busy === `bind-${result.id}`} onClick={() => void bind(result.id)}>用于当前项目<ArrowRight size={13}/></button>}{result.mode === "case" && <button type="button" className="secondary-button" onClick={() => { setSelectedCaseId(result.id); setTab("cases"); }}>查看三层资料</button>}</footer>
      </article>)}{!results.length && <div className="knowledge-empty"><FileSearch size={28}/><strong>{hasSearched ? "没有符合条件的结果" : "输入自然语言问题开始检索"}</strong><small>{hasSearched ? "可以调整查询或筛选；候选与待修复卡不会冒充已发布机制。" : "机制检索只看已发布的匿名卡，不会把完整剧本混进结果。"}</small></div>}</section>
    </div>}

    {tab === "matrix" && <div className="knowledge-matrix"><header><div><span>类型统计</span><h2>题材与机制矩阵</h2></div><small>仅统计已发布卡的当前版本；候选、拒绝与暂停卡不计入。</small></header><div>{tagCounts.map(([tag,count]) => <article key={tag}><strong>{tag}</strong><span>{count} 张当前卡</span><i style={{width:`${Math.min(100,count/Math.max(1,tagCounts[0]?.[1]??1)*100)}%`}}/></article>)}{!tagCounts.length && <p>尚无已发布机制卡，不显示未经复核的题材分布。候选判断可在“审核与版本”中查看。</p>}</div></div>}
    {tab === "matrix" && <section className="knowledge-facet-matrix" aria-label="八维机制分类">
      {matrix.map(dimension=><article key={dimension.key}><h3>{dimension.label}</h3><small>{dimension.eligibleCards} 张已发布卡 · {dimension.unclassified} 张未分类</small>
        {dimension.entries.map(entry=><button type="button" key={entry.label} onClick={()=>{setQuery(entry.label);setSearchMode("mechanism");setGenreFilter("");setLevelFilter("");setMaturityFilter("");setResults([]);setHasSearched(false);setTab("search");}}><span>{entry.label}</span><small>{entry.cards} 张卡 / {entry.cases} 个案例</small></button>)}
        {!dimension.entries.length && <p>尚无已复核的此类标签，不从剧名或零散关键词推断。</p>}
      </article>)}
    </section>}

    {tab === "review" && <div className="knowledge-review"><header><div><span>70—89分与规则冲突</span><h2>审核与不可变版本</h2></div><small>人工决定只改变发布状态；内容修改始终生成新版本。</small></header>{reviewCards.map((card) => <article key={card.id}><div className={`knowledge-score ${scoreTone(card.score.total)}`}><strong>{card.score.total}</strong><span>总分</span></div><div><h3>{card.status === "candidate" ? "待修复 · " : ""}{card.content.problem}</h3><p>{card.content.mechanism}</p><small>证据 {card.score.evidence}/25 · 因果 {card.score.causality}/25 · 迁移 {card.score.transferability}/25 · 去表达化 {card.score.originality}/25 · v{card.activeVersion}</small>{card.score.hardFailures.map((failure) => <em key={failure}><AlertTriangle size={12}/>{failure}</em>)}</div><div><button type="button" className="primary-button" disabled={card.score.hardFailures.length > 0} onClick={() => void reviewCard(card,"publish")}>批准案例卡</button><button type="button" className="secondary-button" disabled={card.score.hardFailures.length > 0} onClick={() => void reviewCard(card,"promote")}>人工晋升规则</button><button type="button" className="secondary-button" onClick={() => void reviewCard(card,"reject")}>拒绝</button>{card.activeVersion > 1 && <button type="button" className="secondary-button" disabled={busy === `rollback-${card.id}`} onClick={() => void rollbackCard(card)}>回滚上一版</button>}</div></article>)}{!reviewCards.length && <div className="knowledge-empty"><ShieldCheck size={28}/><strong>当前没有待审核卡</strong><small>90分以上且无硬门失败的案例卡自动发布；单案例仍只标记为“案例假设”。</small></div>}</div>}
    {tab === "review" && <KnowledgeCardHistory cards={snapshot.cards} projects={projects} onChange={refresh} onToast={onToast}/>}
    {tab === "review" && <section className="knowledge-rule-reviews">
      <h3>跨案例规则复核</h3><p>同名机制只是候选。自动晋升需两个独立双源案例、兼容的因果与边界，以及当前版本的独立复核；人工提前批准另行标记。</p>
      {ruleError && <p role="alert">规则队列读取失败：{ruleError}</p>}
      {ruleReviews.map(review => <article key={review.id}>
        <header><strong>{review.mechanismKey}</strong><span>{!review.current ? "历史版本复核" : review.status === "completed" ? review.allowed ? "复核通过" : "暂不晋升" : ({queued:"等待复核",running:"Codex复核中",failed:"执行失败",blocked:"来源/证据阻止晋升",stale:"输入已变化"} as Record<string,string>)[review.status] ?? review.status}</span></header>
        <small>{review.leftCardId} ↔ {review.rightCardId}</small>
        {review.error && <p>{review.error}</p>}
        {Array.isArray(review.decision?.reasons) && <ul>{(review.decision.reasons as string[]).map((reason, index) => <li key={index}>{reason}</li>)}</ul>}
        {review.current && review.status === "failed" && <button type="button" className="secondary-button" disabled={busy === `rule-${review.id}`} onClick={() => void retryRuleReview(review.id)}>重试此复核</button>}
      </article>)}
      {!ruleError && !ruleReviews.length && <p>尚未出现可晋升的跨案例配对。单案例高分卡仍为案例假设，不会凑数晋升。</p>}
    </section>}
  </div>;
}
