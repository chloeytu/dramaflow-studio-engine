"use client";

import { useState } from "react";
import type { ScriptBuilderState } from "../../shared/script-builder";
import type { LocationEntry, LocationRegistry } from "../../shared/builder-locations";
import { canonicalLocationName } from "../../shared/builder-locations";
import { builderApi } from "./builder-client";
import { BuilderDevelopmentAction } from "./builder-development-action";

type Props = { projectId: string; state: ScriptBuilderState; onSaved: () => void };
const split = (value: string) => value.split(/[、,，]/).map(item => item.trim()).filter(Boolean);
const join = (value: string[]) => value.join("、");

function blankLocation(): LocationEntry {
  return { id: crypto.randomUUID(), canonicalName: "", parentLocationId: null, subspaceName: "", aliases: [], origin: "source",
    evidence: [], allowedInteriorExterior: ["interior", "exterior"], allowedTimes: [], allowedSeasons: [], allowedWeather: [], allowedStates: [],
    status: "needs_confirmation", decision: { basis: "source_first_complete_name", note: "", version: 1 } };
}

export function BuilderLocationRegistry({ projectId, state, onSaved }: Props) {
  const existing = state.locations.draft;
  const [data, setData] = useState<LocationRegistry>(() => structuredClone(existing?.data ?? {
    requirementsId: state.requirementsConfirmed?.artifact.id ?? crypto.randomUUID(),
    analysisId: state.craft.analysis?.artifact.id ?? crypto.randomUUID(), locations: [],
  }));
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  if (!state.requirementsConfirmed || !state.craft.analysis) return <section className="builder-notice">完成原著分析后建立本项目场景名称总表。</section>;
  const disabled = busy || state.archived || state.folderStatus !== "available";
  const patch = (id: string, value: Partial<LocationEntry>) => {
    setData(previous => ({ ...previous, locations: previous.locations.map(item => item.id === id ? { ...item, ...value } : item) }));
    setDirty(true);
  };
  const parentName = (entry: LocationEntry, parentId = entry.parentLocationId) => parentId
    ? data.locations.find(item => item.id === parentId)?.canonicalName ?? null : null;
  const request = async (confirm = false) => {
    setBusy(true); setError("");
    try {
      if (confirm) await builderApi(`${projectId}/builder/locations/confirm`, { method: "POST", body: JSON.stringify({ draftId: existing!.artifact.id }) });
      else await builderApi(`${projectId}/builder/locations`, { method: "PUT", body: JSON.stringify({ data: { ...data,
        requirementsId: state.requirementsConfirmed!.artifact.id, analysisId: state.craft.analysis!.artifact.id }, expectedId: existing?.artifact.id ?? null }) });
      onSaved();
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  };
  return <section id="builder-location-registry" className="writing-card">
    <h2>场景名称总表</h2>
    <p>原著写法、剧本场头和资产库共用一个场景ID。母场景用原著稳定专名，具体空间统一写成“母场景·子区域”；内外景、昼夜、季节、天气和破损状态只作变体。</p>
    <BuilderDevelopmentAction projectId={projectId} state={state} kind="locations_draft" label="从本项目原著锚点生成／更新名称工作稿"
      ready={state.craft.analysis.artifact.status !== "stale"} onSaved={onSaved} />
    <form onSubmit={event => { event.preventDefault(); void request(); }}>
      {data.locations.map(location => {
        const usage = state.locations.usage.find(item => item.locationId === location.id);
        const parent = parentName(location);
        return <details className="builder-craft-group" key={location.id} open={location.status === "needs_confirmation"}>
          <summary>{location.canonicalName || "待命名场景"} · {location.status === "confirmed" ? "名称已核对" : "待确认"}</summary>
          <fieldset className="builder-craft-entry">
            <div className="builder-card-fields">
              <label>场景ID<input value={location.id} readOnly /></label>
              <label>母场景<select value={location.parentLocationId ?? ""} disabled={disabled} onChange={event => {
                const parentLocationId = event.target.value || null;
                patch(location.id, { parentLocationId, canonicalName: canonicalLocationName(parentName(location, parentLocationId), location.subspaceName) });
              }}><option value="">这是母场景</option>{data.locations.filter(item => item.id !== location.id && !item.parentLocationId).map(item => <option key={item.id} value={item.id}>{item.canonicalName || "待命名母场景"}</option>)}</select></label>
              <label>子区域<input value={location.subspaceName} disabled={disabled || !location.parentLocationId} placeholder={location.parentLocationId ? "大厅／后院" : "母场景留空"} onChange={event => patch(location.id, {
                subspaceName: event.target.value, canonicalName: canonicalLocationName(parent, event.target.value),
              })} /></label>
              <label>规范名称<input value={location.canonicalName} readOnly={!!location.parentLocationId} disabled={disabled} onChange={event => patch(location.id, { canonicalName: event.target.value })} /></label>
              <label>原著别名<input value={join(location.aliases)} disabled={disabled} onChange={event => patch(location.id, { aliases: split(event.target.value) })} /></label>
              <label>来源<select value={location.origin} disabled={disabled} onChange={event => patch(location.id, { origin: event.target.value as LocationEntry["origin"] })}><option value="source">原著场景</option><option value="adaptation">改编新增</option></select></label>
              <label>名称状态<select value={location.status} disabled={disabled} onChange={event => patch(location.id, { status: event.target.value as LocationEntry["status"] })}><option value="needs_confirmation">待确认</option><option value="confirmed">已核对</option></select></label>
              <label>命名依据<select value={location.decision.basis} disabled={disabled} onChange={event => patch(location.id, { decision: { ...location.decision, basis: event.target.value as LocationEntry["decision"]["basis"] } })}><option value="source_stable_name">原著稳定专名</option><option value="source_first_complete_name">原著首次完整称谓</option><option value="user_override">用户裁决</option><option value="adaptation_design">改编设计</option></select></label>
              <label>裁决版本<input type="number" min={1} value={location.decision.version} disabled={disabled} onChange={event => patch(location.id, { decision: { ...location.decision, version: Number(event.target.value) } })} /></label>
              <label>内外景<select multiple value={location.allowedInteriorExterior} disabled={disabled} onChange={event => patch(location.id, { allowedInteriorExterior: Array.from(event.target.selectedOptions).map(option => option.value as "interior" | "exterior") })}><option value="interior">内景</option><option value="exterior">外景</option></select></label>
              <label>允许时段<input value={join(location.allowedTimes)} disabled={disabled} onChange={event => patch(location.id, { allowedTimes: split(event.target.value) })} /></label>
              <label>季节变体<input value={join(location.allowedSeasons)} disabled={disabled} onChange={event => patch(location.id, { allowedSeasons: split(event.target.value) })} /></label>
              <label>天气变体<input value={join(location.allowedWeather)} disabled={disabled} onChange={event => patch(location.id, { allowedWeather: split(event.target.value) })} /></label>
              <label>状态变体<input value={join(location.allowedStates)} disabled={disabled} onChange={event => patch(location.id, { allowedStates: split(event.target.value) })} /></label>
            </div>
            <label>裁决／新增理由<textarea rows={2} value={location.decision.note} disabled={disabled} onChange={event => patch(location.id, { decision: { ...location.decision, note: event.target.value } })} /></label>
            <h4>原著写法与出处</h4>
            {location.evidence.map((evidence, index) => <div className="builder-inline" key={`${evidence.anchorId}:${index}`}>
              <label>原著锚点<select value={evidence.anchorId} disabled={disabled} onChange={event => patch(location.id, { evidence: location.evidence.map((item, n) => n === index ? { ...item, anchorId: event.target.value } : item) })}><option value="">选择出处</option>{state.craft.analysis!.data.anchors.map(anchor => <option value={anchor.id} key={anchor.id}>第{anchor.chapter}章 L{anchor.fromLine}–{anchor.toLine} · {anchor.text.slice(0, 32)}</option>)}</select></label>
              <label>原著逐字场景名<input value={evidence.sourceName} disabled={disabled} onChange={event => patch(location.id, { evidence: location.evidence.map((item, n) => n === index ? { ...item, sourceName: event.target.value } : item) })} /></label>
              <button type="button" className="secondary-button" disabled={disabled} onClick={() => patch(location.id, { evidence: location.evidence.filter((_, n) => n !== index) })}>移除出处</button>
            </div>)}
            <button type="button" className="secondary-button" disabled={disabled} onClick={() => patch(location.id, { evidence: [...location.evidence, { anchorId: "", sourceName: "" }] })}>添加原著出处</button>
            <p>剧本使用：{usage?.sceneCards.length ? usage.sceneCards.map(item => `EP${item.episode}·${item.sceneId}`).join("、") : "尚未使用"}；资产关联：{usage?.assets.length ? usage.assets.map(item => `${item.canonicalName}（${item.status}）`).join("、") : "尚未关联"}</p>
            <button type="button" className="secondary-button" disabled={disabled || !!usage?.sceneCards.length || !!usage?.assets.length} onClick={() => { setData(previous => ({ ...previous, locations: previous.locations.filter(item => item.id !== location.id) })); setDirty(true); }}>移除此未使用场景</button>
          </fieldset>
        </details>;
      })}
      <div className="builder-tabs"><button type="button" className="secondary-button" disabled={disabled} onClick={() => { setData(previous => ({ ...previous, locations: [...previous.locations, blankLocation()] })); setDirty(true); }}>添加母场景／子区域</button></div>
      {error && <p role="alert" className="builder-error">{error}</p>}
      <div className="builder-save"><button className="primary-button" disabled={disabled}>核验出处并保存名称工作稿</button><button type="button" className="secondary-button" disabled={disabled || dirty || !existing || existing.artifact.status === "stale"} onClick={() => void request(true)}>锁定当前场景名称总表</button></div>
      <p>锁定只确认场景身份和命名，不生成资产。改名会保留旧名为别名，并使受影响的锁定分场、正文和已生成资产进入复核。</p>
    </form>
  </section>;
}
