"use client";

import { AlertTriangle, Check, DatabaseZap, LoaderCircle, Play, Radar, RefreshCw, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { IntelligenceSnapshot } from "../../shared/script-intelligence";
import { requestHeaders } from "../../shared/http";

const API = "http://127.0.0.1:4317";
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, headers: requestHeaders(init) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((payload as { error?: string }).error ?? `请求失败：${response.status}`);
  return payload as T;
}

const importExample = `[
  {
    "kind": "ranking_entry",
    "sourceName": "红果每日榜单快照",
    "sourceUrl": "https://来源页面",
    "observedAt": "2026-09-02T08:00:00+08:00",
    "audience": "female",
    "title": "榜单作品名",
    "rank": 1,
    "tags": ["萌宝", "兽语", "双穿"]
  },
  {
    "kind": "ip_candidate",
    "sourceName": "短剧版权IP库",
    "sourceUrl": "https://www.shortdramas.com/page/copyright/ip/list?tab=comic_playlet_ip",
    "observedAt": "2026-09-02T08:10:00+08:00",
    "audience": "female",
    "title": "候选IP名",
    "content": "列表可见简介与改编信息",
    "tags": ["萌宝", "兽语"],
    "rightsState": "available_to_apply"
  },
  {
    "kind": "comment",
    "sourceName": "哔哩哔哩热评样本",
    "sourceUrl": "https://来源视频",
    "observedAt": "2026-09-02T08:20:00+08:00",
    "audience": "female",
    "title": "对应作品名",
    "content": "评论原文",
    "likes": 238,
    "replies": 12,
    "sampleBasis": "按热度排序前50条"
  }
]`;

export function ScriptIntelligencePanel({
  onToast,
  onExploreMechanism,
  onOpenSources,
}: {
  onToast: (tone: "ok" | "error", text: string) => void;
  onExploreMechanism: (query: string) => void;
  onOpenSources: () => void;
}) {
  const [snapshot, setSnapshot] = useState<IntelligenceSnapshot | null>(null);
  const [busy, setBusy] = useState<"import" | "run" | "refresh" | string | null>(null);
  const [rawImport, setRawImport] = useState("");
  const [importOpen, setImportOpen] = useState(false);

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setBusy("refresh");
    try { setSnapshot(await api<IntelligenceSnapshot>("/api/script-intelligence")); }
    catch (error) { onToast("error", error instanceof Error ? error.message : "情报网读取失败"); }
    finally { if (!quiet) setBusy(null); }
  }, [onToast]);

  const running = snapshot?.runs.some(run => ["queued", "drafting", "reviewing"].includes(run.status)) ?? false;
  useEffect(() => { void refresh(true); }, [refresh]);
  useEffect(() => {
    const interval = window.setInterval(() => void refresh(true), running ? 1800 : 9000);
    return () => window.clearInterval(interval);
  }, [refresh, running]);

  const latestCompletedRun = snapshot?.runs.find(run => run.status === "completed");
  const combos = useMemo(() => ({
    female: snapshot?.topicCombos.filter(item => item.audience === "female").slice(0, 12) ?? [],
    male: snapshot?.topicCombos.filter(item => item.audience === "male").slice(0, 12) ?? [],
  }), [snapshot]);

  const submitImport = async () => {
    setBusy("import");
    try {
      const entries = JSON.parse(rawImport) as unknown;
      if (!Array.isArray(entries)) throw new Error("导入内容必须是JSON数组");
      const result = await api<{ inserted: number; duplicateCount: number }>("/api/script-intelligence/import", { method: "POST", body: JSON.stringify({ entries }) });
      setRawImport(""); setImportOpen(false); await refresh(true);
      onToast("ok", `已登记 ${result.inserted} 条证据；${result.duplicateCount} 条重复未重复写入`);
    } catch (error) { onToast("error", error instanceof Error ? error.message : "证据导入失败"); }
    finally { setBusy(null); }
  };

  const start = async () => {
    setBusy("run");
    try {
      await api("/api/script-intelligence/runs", { method: "POST", body: "{}" });
      await refresh(true); onToast("ok", "已启动市场初审与独立复核；最多输出2个，不足不补位");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "情报分析启动失败"); }
    finally { setBusy(null); }
  };

  const decide = async (candidateEvidenceId: string, status: "accepted" | "rejected") => {
    if (!latestCompletedRun) return;
    setBusy(`decision-${candidateEvidenceId}`);
    try {
      await api(`/api/script-intelligence/runs/${latestCompletedRun.id}/recommendations/${candidateEvidenceId}`, {
        method: "PATCH", body: JSON.stringify({ status, note: status === "accepted" ? "人工选中，等待核权与进一步资料审阅" : "人工排除" }),
      });
      await refresh(true); onToast("ok", status === "accepted" ? "已加入人工候选；未自动申请版权或创建项目" : "已记录排除决定");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "选择记录失败"); }
    finally { setBusy(null); }
  };

  if (!snapshot) return <div className="intelligence-empty"><LoaderCircle className="spin" size={22}/>读取短剧情报网…</div>;
  const latest = snapshot.runs[0];
  return <div className="intelligence-page">
    <header className="intelligence-header">
      <div><span><Radar size={15}/> 短剧情报网</span><h2>红果选题组合与漫剧 IP 初筛</h2><p>排行验证需求，评论定位被喜欢或被嫌弃的具体对象，再用 IP 库候选检验新鲜度和 AI 真人漫剧可拍性。</p></div>
      <div className="intelligence-route"><b>{snapshot.route.model}</b><span>推理 {snapshot.route.reasoningEffort}</span><small>市场初审 + 独立复核 · 每日最多 {snapshot.route.maxDailyRecommendations} 个</small></div>
    </header>

    <section className="intelligence-sources">
      {snapshot.sources.map(source => <article key={source.id}>
        <header><strong>{source.name}</strong><span className={source.status}>{source.status === "ready" ? "可用" : source.status === "stale" ? "已过期" : "未接入"}</span></header>
        <p>{source.access}</p><small>{source.evidenceCount} 条证据 · {source.lastObservedAt ? new Date(source.lastObservedAt).toLocaleString("zh-CN", {hour12:false}) : "尚无快照"}</small><em>{source.note}</em>
      </article>)}
    </section>

    <section className="intelligence-actions">
      <div><strong>证据入口</strong><span>支持采集器、浏览器扩展或人工导出的同一份规范 JSON；缺失数值保持 null。</span></div>
      <button className="secondary-button" type="button" onClick={() => setImportOpen(value => !value)}><Upload size={14}/>导入证据</button>
      <button className="secondary-button" type="button" disabled={busy === "refresh"} onClick={() => void refresh()}><RefreshCw className={busy === "refresh" ? "spin" : ""} size={14}/>刷新</button>
      <button className="primary-button" type="button" disabled={running || busy === "run"} onClick={() => void start()}>{busy === "run" || running ? <LoaderCircle className="spin" size={14}/> : <Play size={14}/>}运行深度推荐</button>
    </section>
    {importOpen && <section className="intelligence-import">
      <header><div><strong>导入不可变来源证据</strong><small>评论必须写 sampleBasis；“可申请”不会升级为“已授权”。</small></div><button type="button" className="secondary-button" onClick={() => setRawImport(importExample)}>填入格式样例</button></header>
      <textarea value={rawImport} onChange={event => setRawImport(event.target.value)} placeholder={importExample}/>
      <button type="button" className="primary-button" disabled={!rawImport.trim() || busy === "import"} onClick={() => void submitImport()}>{busy === "import" ? <LoaderCircle className="spin" size={14}/> : <DatabaseZap size={14}/>}校验并登记</button>
    </section>}

    <section className="intelligence-combos">
      {(["female", "male"] as const).map(audience => <article key={audience}>
        <header><div><span>{audience === "female" ? "女频" : "男频"}</span><h3>近期组合证据</h3></div><small>只按已登记榜单条目统计</small></header>
        <div>{combos[audience].map(combo => <button key={combo.tags.join("+")} type="button" onClick={() => onExploreMechanism(combo.tags.join("+"))}><strong>{combo.tags.join(" + ")}</strong><span>{combo.rankedWorkCount} 部上榜 · 最好 #{combo.bestRank ?? "未录"}</span></button>)}</div>
        {!combos[audience].length && <p>暂无该频道的双标签榜单证据。</p>}
      </article>)}
    </section>

    {latest && <section className={`intelligence-run ${latest.status}`}>
      <div>{latest.status === "failed" ? <AlertTriangle size={18}/> : latest.status === "completed" ? <Check size={18}/> : <LoaderCircle className="spin" size={18}/>}<strong>{latest.stage}</strong></div>
      <span>{latest.model} · {latest.reasoningEffort} · {latest.evidenceCount} 条输入 · {latest.recommendationCount} 个深推</span>
      {latest.error && <em>{latest.error}</em>}
    </section>}

    <section className="intelligence-recommendations">
      {snapshot.latestRecommendations.map(item => <article key={item.candidateEvidenceId}>
        <header><div><span>{item.audience === "female" ? "女频" : "男频"} · {item.rightsState === "licensed" ? "已登记授权依据" : item.rightsState === "available_to_apply" ? "可申请，待核权" : "权利状态未知"}</span><h3>{item.title}</h3></div><b>{item.scores.total}<small>/100 审核分</small></b></header>
        <div className="intelligence-tags">{item.topicCombo.map(tag => <span key={tag}>{tag}</span>)}</div>
        <p>{item.oneLineFit}</p><blockquote>{item.novelty}</blockquote>
        <details><summary>评论对象、改编路径与风险</summary>
          {item.commentFindings.map((finding,index)=><p key={index}><b>{finding.sentiment} · {finding.aspect}</b>{finding.finding}</p>)}
          <p><b>改编路径</b>{item.adaptationPlan}</p><p><b>生产风险</b>{item.productionRisks.join("；")}</p><p><b>独立复核</b>{item.reviewerReasons.join("；")}</p>
        </details>
        <footer><span className={item.selectedStatus}>{item.selectedStatus === "accepted" ? "已选中" : item.selectedStatus === "rejected" ? "已排除" : "待人工决定"}</span><div>
          <a className="secondary-button" href={snapshot.evidence.find(entry => entry.id === item.candidateEvidenceId)?.sourceUrl} target="_blank" rel="noreferrer">查看 IP 来源</a>
          <button type="button" className="secondary-button" onClick={() => onExploreMechanism(item.topicCombo.join("+"))}>关联机制检索</button>
          <button type="button" className="secondary-button" onClick={onOpenSources}>核权后进素材中心</button>
          <button type="button" className="secondary-button" disabled={busy === `decision-${item.candidateEvidenceId}`} onClick={() => void decide(item.candidateEvidenceId,"rejected")}>排除</button>
          <button type="button" className="primary-button" disabled={busy === `decision-${item.candidateEvidenceId}`} onClick={() => void decide(item.candidateEvidenceId,"accepted")}>选中待核权</button>
        </div></footer>
      </article>)}
      {!snapshot.latestRecommendations.length && <div className="intelligence-empty"><Radar size={27}/><strong>{latest?.status === "completed" ? "本轮证据不足，没有硬凑推荐" : "尚无通过独立复核的推荐"}</strong><small>至少登记榜单条目与 IP 候选；评论能提高需求解释力，但不会被当成全量口碑。</small></div>}
    </section>
  </div>;
}
