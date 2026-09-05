"use client";

import { useEffect, useState } from "react";
import type { ScriptBuilderState } from "../../shared/script-builder";
import { builderApi } from "./builder-client";

export function BuilderDeliveryWorkspace({ projectId, state, onSaved }: {
  projectId: string; state: ScriptBuilderState; onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const active = state.execution.recentRuns.find(run => run.expectedSchema.actionKind === "season_review"
    && ["queued", "running", "validating"].includes(run.status));
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(onSaved, 3_000);
    return () => window.clearInterval(timer);
  }, [active?.id, active?.status, onSaved]);
  const request = async (path: string, body: object = {}) => {
    setBusy(true); setError("");
    try { await builderApi(`${projectId}/builder/delivery/${path}`, { method: "POST", body: JSON.stringify(body) }); onSaved(); }
    catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  };
  const review = state.delivery.seasonReview, pack = state.delivery.package;
  const disabled = busy || state.archived || state.folderStatus !== "available";
  return <section id="builder-delivery" className="writing-card">
    <h2>全剧复核、交付与归档</h2>
    <p>全剧写完后做一次累计回读，交付包保留正文、来源映射、全部修订和剩余问题。生成交付包不等于用户批准；批准也不等于发布或归档。</p>
    <p>复核就绪：{state.delivery.readiness.readyForSeasonReview ? "是" : "否"}；项目体量：{state.delivery.readiness.episodeCount ?? "待设置"}集。</p>
    {!!state.delivery.readiness.reasons.length && <ul>{state.delivery.readiness.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
    <div className="builder-save">
      <button type="button" className="primary-button" disabled={disabled || !!active || !state.execution.confirmed || !state.delivery.readiness.readyForSeasonReview} onClick={() => void request("review")}>启动全剧累计复核</button>
      {active && <span>复核任务：{active.status} · {String(active.expectedSchema.provider)} {String(active.expectedSchema.model)}</span>}
    </div>
    {review && <details className="builder-craft-group" open><summary>全剧复核 v{review.artifact.version} · {review.data.report.issues.length}条问题</summary>
      <p>{review.data.report.summary}</p>
      {review.data.report.checks.map(check => <blockquote key={check.dimension}><strong>{check.dimension} · {check.verdict}</strong><p>涉及：第{check.episodeNumbers.join("、")}集</p><p>引句：{check.quote}</p><p>{check.evidence}</p></blockquote>)}
      {review.data.report.issues.map(issue => <blockquote key={issue.id}><strong>{issue.id} · {issue.severity} · {issue.dimension}</strong><p>第{issue.episodeNumbers.join("、")}集：{issue.quote}</p><p>{issue.reason}</p><p>建议：{issue.suggestion}；返回层：{issue.rollbackLayer}</p></blockquote>)}
    </details>}
    <div className="builder-save">
      <button type="button" className="secondary-button" disabled={disabled || !review || review.artifact.status === "stale" || !!active} onClick={() => void request("package")}>生成当前全剧交付包</button>
      {pack && <span>交付包 v{pack.artifact.version} · 完整性 {state.delivery.packageIntegrity === "verified" ? "已核验" : "缺失或已变化"}</span>}
    </div>
    {pack && <details className="builder-craft-group" open><summary>交付文件 · 剩余问题{pack.data.unresolvedIssueCount}条</summary>
      {pack.data.files.map(file => <p key={file.kind}><strong>{file.kind}</strong><br/><code>{file.path}</code><br/><small>SHA256 {file.checksum} · {file.bytes} bytes</small></p>)}
      <button type="button" className="primary-button" disabled={disabled || state.delivery.packageIntegrity !== "verified" || pack.artifact.status === "approved"} onClick={() => void request("package/approve", { packageId: pack.artifact.id })}>{pack.artifact.status === "approved" ? "用户已批准当前交付包" : "批准当前交付包"}</button>
      <p>批准后仍不会发布、同步飞书或自动归档。需要归档时使用项目的明确归档操作。</p>
    </details>}
    {error && <p role="alert" className="builder-error">{error}</p>}
  </section>;
}
