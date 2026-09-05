"use client";

import { useState } from "react";
import type { ScriptBuilderState } from "../../shared/script-builder";
import { builderExecutionStages, type BuilderExecutionRoute, type BuilderExecutionSettings } from "../../shared/builder-execution";
import { builderApi } from "./builder-client";

const stageNames: Record<(typeof builderExecutionStages)[number], string> = {
  analysis: "原著分析", facts_dialogue: "人物规则、声文分析与台词", structure: "整体结构", scenes: "当前五集分场",
  prose: "五集正文", review: "五集合审", revision: "定点修订",
};
const providerNames = { sensenova: "SenseNova", codex_cli: "本机 Codex" } as const;
const empty: BuilderExecutionSettings = { mode: "manual_steps", routes: [], skillRetrieval: "required_per_creative_stage", fallbackPolicy: "quota_exhausted_only", maxRevisionsPerEpisode: 3 };

function route(stage: BuilderExecutionRoute["stage"], provider: BuilderExecutionRoute["provider"], priority: number): BuilderExecutionRoute {
  if (provider === "sensenova") return { stage, provider, priority, model: "glm-5.2", reasoningEffort: "max" };
  return { stage, provider, priority, model: "gpt-5.6-sol", reasoningEffort: "max" };
}

function preferred(): BuilderExecutionSettings {
  return { ...empty, mode: "automatic_batches", routes: builderExecutionStages.flatMap(stage => [
    route(stage, "sensenova", 1),
    { ...route(stage, "sensenova", 2), model: "deepseek-v4-flash", reasoningEffort: "provider_default_maximum_available" },
    route(stage, "codex_cli", 3),
  ]), };
}

export function BuilderExecutionSettings({ projectId, state, onSaved }: { projectId: string; state: ScriptBuilderState; onSaved: () => void }) {
  const existing = state.execution.draft;
  const [data, setData] = useState<BuilderExecutionSettings>(() => structuredClone(existing?.data ?? empty));
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const disabled = busy || state.archived || state.folderStatus !== "available";
  const update = (value: BuilderExecutionSettings) => { setData(value); setDirty(true); };
  const patch = (stage: BuilderExecutionRoute["stage"], priority: number, value: Partial<BuilderExecutionRoute>) => update({ ...data,
    routes: data.routes.map(item => item.stage === stage && item.priority === priority ? { ...item, ...value } as BuilderExecutionRoute : item) });
  const request = async (confirm = false) => {
    setBusy(true); setError("");
    try {
      if (confirm) await builderApi(`${projectId}/builder/execution/confirm`, { method: "POST", body: JSON.stringify({ draftId: existing!.artifact.id }) });
      else await builderApi(`${projectId}/builder/execution`, { method: "PUT", body: JSON.stringify({ data, expectedId: existing?.artifact.id ?? null }) });
      onSaved();
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  };
  return <section className="writing-card">
    <h2>本项目的模型与执行方式</h2>
    <p>这是项目设置，不含密钥。保存或确认不会启动生产；只有后续明确执行才会消耗额度。备用模型只在有额度耗尽证据时切换。</p>
    <p>本机配置：SenseNova {state.execution.localProfiles.sensenova ? "可用" : "缺失"}；Codex {state.execution.localProfiles.codex_cli ? "可用" : "缺失"}。</p>
    {state.execution.requiresResave && <p role="alert" className="builder-error">旧执行设置含已退役或不再支持的提供商，当前已禁止运行。请载入现有高强度路由，重新保存并确认。</p>}
    <label>执行方式<select value={data.mode} disabled={disabled} onChange={event => update({ ...data, mode: event.target.value as BuilderExecutionSettings["mode"] })}><option value="manual_steps">逐步手动启动</option><option value="automatic_batches">确定方案后按五集自动推进</option></select></label>
    <button type="button" className="secondary-button" disabled={disabled} onClick={() => update(preferred())}>载入我的现有高强度路由（仍需保存和确认）</button>
    {builderExecutionStages.map(stage => {
      const routes = data.routes.filter(item => item.stage === stage).sort((a, b) => a.priority - b.priority);
      return <details className="builder-craft-group" key={stage}><summary>{stageNames[stage]} · {routes.length ? routes.map(item => `${providerNames[item.provider]} ${item.model}`).join(" → ") : "尚未设置"}</summary>
        {routes.map(item => <fieldset className="builder-craft-entry" key={item.priority}><legend>优先级 {item.priority}</legend>
          <div className="builder-card-fields"><label>提供商<select value={item.provider} disabled={disabled} onChange={event => {
            const next = route(stage, event.target.value as BuilderExecutionRoute["provider"], item.priority); patch(stage, item.priority, next);
          }}>{Object.entries(providerNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
            <label>模型{item.provider === "sensenova" ? <select value={item.model} disabled={disabled} onChange={event => patch(stage, item.priority, { model: event.target.value, reasoningEffort: event.target.value === "deepseek-v4-flash" ? "provider_default_maximum_available" : "max" })}><option value="glm-5.2">glm-5.2</option><option value="deepseek-v4-flash">deepseek-v4-flash</option></select> : <input value={item.model} disabled={disabled} onChange={event => patch(stage, item.priority, { model: event.target.value })} />}</label>
            <label>推理强度<input readOnly value={item.reasoningEffort === "max" ? "max" : "模型无强度开关，采用服务端固定最高可用配置"} /></label></div>
          <button type="button" className="secondary-button" disabled={disabled} onClick={() => update({ ...data, routes: data.routes.filter(row => row !== item).map(row => row.stage === stage && row.priority > item.priority ? { ...row, priority: row.priority - 1 } : row) })}>移除此路由</button>
        </fieldset>)}
        <div className="builder-tabs">{(["sensenova", "codex_cli"] as const).map(provider => <button type="button" className="secondary-button" disabled={disabled || routes.length >= 3} key={provider} onClick={() => update({ ...data, routes: [...data.routes, route(stage, provider, routes.length + 1)] })}>添加 {providerNames[provider]}</button>)}</div>
      </details>;
    })}
    <p className="builder-notice">固定安全规则：创作阶段须执行任务专属 Skill 检索；只在额度耗尽时使用下一路由；每集最多三次实际修改。认证失败、普通429、网络错误和输出格式错误都停止，不冒充额度耗尽。</p>
    {state.execution.confirmed && !state.execution.requiresResave && <p>当前确认设置 v{state.execution.confirmed.artifact.version}：{state.execution.confirmed.data.mode === "automatic_batches" ? "按五集自动推进" : "逐步启动"}。这不等于已启动任何任务。</p>}
    {error && <p role="alert" className="builder-error">{error}</p>}
    <div className="builder-save"><button type="button" className="primary-button" disabled={disabled} onClick={() => void request()}>保存执行设置草稿</button><button type="button" className="secondary-button" disabled={disabled || dirty || !existing} onClick={() => void request(true)}>确认已保存设置</button></div>
    {dirty && <p>有未保存修改；保存后才能确认。</p>}
  </section>;
}
