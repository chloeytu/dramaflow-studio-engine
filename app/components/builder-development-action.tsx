"use client";

import { useEffect, useState } from "react";
import type { ScriptBuilderState } from "../../shared/script-builder";
import type { DevelopmentActionKind } from "../../server/writing/builder-development";
import { builderApi } from "./builder-client";

export function BuilderDevelopmentAction({ projectId, state, kind, label, ready, batchStart, onSaved }: {
  projectId: string; state: ScriptBuilderState; kind: DevelopmentActionKind; label: string; ready: boolean;
  batchStart?: number; onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const runs = state.execution.recentRuns.filter(run => run.expectedSchema.actionKind === kind);
  const active = runs.find(run => ["queued", "running", "validating"].includes(run.status));
  const latest = runs[0];
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(onSaved, 3_000);
    return () => window.clearInterval(timer);
  }, [active?.id, active?.status, onSaved]);
  const execute = async () => {
    setBusy(true); setError("");
    try {
      await builderApi(`${projectId}/builder/development/${kind}/execute`, { method: "POST",
        body: JSON.stringify(batchStart ? { batchStart } : {}) });
      onSaved();
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  };
  const disabled = busy || !!active || !ready || !state.execution.confirmed || state.archived || state.folderStatus !== "available";
  return <div className="builder-development-action">
    <div className="builder-save"><button type="button" className="secondary-button" disabled={disabled} onClick={() => void execute()}>{label}</button>
      {!state.execution.confirmed && <span>先保存并确认本项目模型路由。</span>}
      {active && <span>当前任务：{active.status} · {String(active.expectedSchema.provider)} {String(active.expectedSchema.model)}{active.progressMessage ? ` · ${active.progressMessage}` : ""}</span>}
      {!active && latest && <span>最近运行：{latest.status}{latest.progressMessage ? ` · ${latest.progressMessage}` : ""}{latest.errorMessage ? ` · ${latest.errorMessage}` : ""}</span>}
    </div>
    <small>{kind === "analysis_draft" ? "长篇原著会在同一次分析步骤内按章自动分卷、逐卷校验并合并；不会截断原文，也不会越过人工确认进入人物规则。" : "模型只读取已经保存且仍有效的本项目版本；生成结果先成为可编辑工作稿，不会自动确认结构、锁定分场或启动正文。"}</small>
    {error && <p role="alert" className="builder-error">{error}</p>}
  </div>;
}
