"use client";

import {useEffect, useState} from "react";
import type {KnowledgeCard, KnowledgeCardVersion, KnowledgeFeedback, KnowledgeFeedbackOutcome, Project} from "../../shared/types";
import {requestHeaders} from "../../shared/http";

const labels = {candidate:"未采用候选", review:"待审核", published:"已发布", rejected:"已拒绝", suspended:"已暂停"};
const outcomes: Record<KnowledgeFeedbackOutcome, string> = {adopted:"采用", adopted_after_revision:"改写后采用", rejected:"拒绝", production_failed:"制作失败", review_passed:"审稿通过"};
type Detail = {card:KnowledgeCard; versions:KnowledgeCardVersion[]; feedback:KnowledgeFeedback[]};
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`http://127.0.0.1:4317${path}`, {...init, headers:requestHeaders(init)});
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? `请求失败：${response.status}`);
  return payload as T;
}

export function KnowledgeCardHistory({cards, projects, onChange, onToast}: {
  cards:KnowledgeCard[]; projects:Project[]; onChange:()=>Promise<void>; onToast:(tone:"ok"|"error", message:string)=>void;
}) {
  const [cardId, setCardId] = useState("");
  const [detail, setDetail] = useState<Detail|null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [targetVersion, setTargetVersion] = useState<number|null>(null);
  const [projectId, setProjectId] = useState("");
  const [outcome, setOutcome] = useState<KnowledgeFeedbackOutcome>("adopted");
  const [notes, setNotes] = useState("");
  const currentVersion = cards.find(card => card.id === cardId)?.activeVersion;
  useEffect(() => {
    let cancelled = false;
    setDetail(null); setTargetVersion(null); setError(""); setLoading(Boolean(cardId));
    if (cardId) void request<Detail>(`/api/knowledge-cards/${cardId}`).then(value => {
      if (!cancelled) setDetail(value);
    }).catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : "历史读取失败"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [cardId, currentVersion, revision]);

  const mutate = async (suffix:string, body:unknown, message:string) => {
    if (!detail || busy) return;
    setBusy(true); setError("");
    try {
      await request(`/api/knowledge-cards/${detail.card.id}/${suffix}`, {method:"POST", body:JSON.stringify(body)});
      setTargetVersion(null); setRevision(value=>value+1); await onChange(); onToast("ok", message);
      if (suffix === "feedback") setNotes("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "操作失败"); }
    finally { setBusy(false); }
  };

  return <section className="knowledge-card-history">
    <header><h3>全部卡片 · 历史版本与使用反馈</h3><p>包括未采用、已发布和暂停卡。回滚生成新版本，不覆盖历史；反馈只调整排序，不改正文或项目绑定。</p></header>
    <label>选择卡片<select value={cardId} disabled={busy} onChange={event=>setCardId(event.target.value)}>
      <option value="">选择要查看的卡片</option>
      {cards.map(card=><option key={card.id} value={card.id}>{labels[card.status]} · v{card.activeVersion} · {card.content.problem}</option>)}
    </select></label>
    {loading && <p role="status">正在读取历史…</p>}
    {error && <p role="alert">{error}</p>}
    {detail && !Array.isArray(detail.feedback) && <p role="status">资料库服务尚未加载版本管理更新，暂不执行回滚或反馈。服务重启后重新选择卡片。</p>}
    {detail && Array.isArray(detail.feedback) && <>
      <div className="knowledge-version-current"><strong>当前 v{detail.card.activeVersion} · {labels[detail.card.status]} · {detail.card.maturity === "cross_case_rule" ? "跨案例规则" : "案例假设"}</strong>
        <small>排序权重 {detail.card.rankWeight.toFixed(2)}{detail.card.manualMaturity ? " · 人工提前批准" : ""}</small>
        {detail.card.status === "published" && <button type="button" className="secondary-button" disabled={busy} onClick={()=>void mutate("review", {decision:"suspend"}, "已暂停检索和项目引用；历史保留")}>暂停检索与引用</button>}
      </div>
      <div className="knowledge-version-list">{detail.versions.map(version=><details key={version.id}>
        <summary>v{version.version} · {version.score.total}分 · {new Date(version.createdAt).toLocaleString("zh-CN")}{version.version === detail.card.activeVersion ? " · 当前" : ""}</summary>
        <p>{version.content.mechanism}</p>
        <dl><dt>适用条件</dt><dd>{version.content.useWhen.join("；")}</dd><dt>禁用条件</dt><dd>{version.content.avoidWhen.join("；")}</dd>
          <dt>执行步骤</dt><dd><ol>{version.content.procedure.map((step,index)=><li key={index}>{step}</li>)}</ol></dd>
          <dt>失败模式与反例</dt><dd>{version.content.risks.join("；")} · {version.content.counterexample}</dd><dt>可证伪测试</dt><dd>{version.content.test}</dd></dl>
        <small>证据 {version.score.evidence}/25 · 因果 {version.score.causality}/25 · 迁移 {version.score.transferability}/25 · 去表达化 {version.score.originality}/25</small>
        {version.score.hardFailures.map((failure,index)=><p key={index}>硬门未过：{failure}</p>)}
        <small>依据ID：{version.evidenceRefs.join("、")}</small>
        {version.version !== detail.card.activeVersion && <button type="button" className="secondary-button" disabled={busy} onClick={()=>setTargetVersion(version.version)}>选择回滚到 v{version.version}</button>}
      </details>)}</div>
      {targetVersion != null && <div className="knowledge-rollback-confirm" role="group" aria-label="确认回滚">
        <p>将 v{targetVersion} 复制为新版本并重新判定发布资格。不会沿用当前版本的人工晋升批准，也不会替换已选择的项目版本。</p>
        <button type="button" className="primary-button" disabled={busy} onClick={()=>void mutate("rollback", {targetVersion,expectedVersion:detail.card.activeVersion}, `已从 v${targetVersion} 新建回滚版本，历史未覆盖`)}>确认生成回滚版本</button>
        <button type="button" className="secondary-button" disabled={busy} onClick={()=>setTargetVersion(null)}>取消</button>
      </div>}
      <form className="knowledge-feedback-form" onSubmit={event=>{event.preventDefault(); void mutate("feedback", {projectId:projectId||null,outcome,notes}, "反馈已记录，仅调整排序权重");}}>
        <h4>记录实际使用结果</h4>
        <label>关联项目<select value={projectId} disabled={busy} onChange={event=>setProjectId(event.target.value)}><option value="">不关联项目</option>{projects.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
        <label>使用结果<select value={outcome} disabled={busy} onChange={event=>setOutcome(event.target.value as KnowledgeFeedbackOutcome)}>{Object.entries(outcomes).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
        <label>实际情况<textarea value={notes} maxLength={4000} disabled={busy} onChange={event=>setNotes(event.target.value)} placeholder="记录实际采用情况、改动或失败原因，不会改写机制卡"/></label>
        <button type="submit" className="secondary-button" disabled={busy}>记录反馈</button>
      </form>
      <div className="knowledge-feedback-list">{detail.feedback.map(feedback=><p key={feedback.id}><strong>{outcomes[feedback.outcome]}</strong> · {new Date(feedback.createdAt).toLocaleString("zh-CN")}{feedback.projectId ? ` · ${projects.find(project=>project.id===feedback.projectId)?.name ?? "历史项目"}` : ""}<br/>{feedback.notes || "未填写备注"}</p>)}{!detail.feedback.length && <p>暂无使用反馈。</p>}</div>
    </>}
    {!cards.length && <p>尚无机制卡；解析和复核后的候选会显示在这里。</p>}
  </section>;
}
