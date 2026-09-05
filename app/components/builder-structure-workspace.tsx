"use client";

import { useEffect, useRef, useState } from "react";
import type { ScriptBuilderState, BuilderVersion } from "../../shared/script-builder";
import type { BuilderStructure, EpisodeCard, BuilderScenes, SceneCard } from "../../shared/builder-structure";
import type { BuilderBatch } from "../../shared/builder-batch";
import { builderApi } from "./builder-client";
import { FieldInput, type Field, type Entry } from "./builder-craft-workspace";
import { BuilderDevelopmentAction } from "./builder-development-action";

type Props = { projectId: string; state: ScriptBuilderState; onSaved: () => void };
const memo = (key: string, label: string): Field => ({ key, label, kind: "memo" });
const episodeFields: Field[] = [
  { key: "episode", label: "集数", kind: "number" }, { key: "title", label: "本集名称" },
  memo("goal", "主角当集目标"), memo("obstacle", "阻力与压力升级"), memo("strategy", "主动策略／反击工具"),
  memo("result", "实际结果与不可逆变化"), memo("relationshipChange", "关系位置变化"), memo("payoff", "情绪与行动兑现"),
  memo("hook", "具体追更问题／末集闭合"), memo("causalLink", "前后因果接缝"), memo("adaptationReason", "调序、合并或补桥理由与代价"),
  { key: "targetSeconds", label: "目标秒数", kind: "number" },
];
const sceneFields: Field[] = [
  { key: "interiorExterior", label: "内外景", choices: [["interior", "内景"], ["exterior", "外景"]] },
  { key: "time", label: "实际时间／时段" }, memo("positions", "进场站位与动势"), memo("entryDrive", "进场动因"),
  memo("goal", "目标"), memo("obstacle", "阻碍／反行动"), memo("originalStrategy", "原策略"), memo("strategyChange", "策略变化"),
  memo("knowledgeFlow", "人物知识流转"), memo("evidenceFlow", "证据流转及核验"), memo("propFlow", "道具／钱粮／伤势变化"),
  memo("relationshipBefore", "关系前态"), memo("relationshipAfter", "关系后态"), memo("dialogueIntent", "对白意图（不预写候选台词）"),
  memo("minimumPayoff", "本场最小兑现"), memo("exitState", "退出状态"), memo("transitionDrive", "下一场的驱动／本集结束压力"),
  { key: "actionSeconds", label: "不与对白重叠的动作秒数", kind: "number", min: 0 },
  { key: "actionType", label: "动作复杂度", choices: [["ordinary", "普通动作"], ["chase", "追逐"], ["group_conflict", "群体冲突"], ["ritual", "仪式考验"], ["collapse", "崩塌撤离"]] },
];

function Fields({ fields, data, disabled, onChange }: { fields: Field[]; data: object; disabled: boolean; onChange: (key: string, value: Entry[string]) => void }) {
  return <div className="builder-card-fields">{fields.map(field => <FieldInput key={field.key} field={field} value={(data as Entry)[field.key]} disabled={disabled} onChange={value => onChange(field.key, value)} />)}</div>;
}

export function BuilderStructureWorkspace(props: Props) {
  const { state } = props;
  if (!state.requirementsConfirmed || !state.craft.analysis || !state.craft.facts) return <section id="builder-structure" className="builder-notice">保存本作品原著分析与人物事实后，在这里组织整季结构和当前五集分场。</section>;
  return <>
    <section id="builder-structure" className="writing-card">
      <h2>整体结构、分集与分场</h2>
      <p>集数与时长来自本项目约定。先明确全季因果、情绪和结局，再展开当前批次；手工保存不会调用模型，生成按钮只建立可编辑草稿，也不会启动正文。</p>
      <BuilderDevelopmentAction projectId={props.projectId} state={state} kind="structure_draft" label="生成／更新整体结构工作稿"
        ready={state.craft.analysis.artifact.status !== "stale" && state.craft.facts.artifact.status !== "stale"} onSaved={props.onSaved} />
      <StructureEditor key={`${state.structure.draft?.artifact.id}:${state.requirementsConfirmed.artifact.id}:${state.craft.facts.artifact.id}`} {...props} />
    </section>
    {state.structure.confirmed && state.structure.currentBatchStart && <section className="writing-card">
      <h2>当前分场：第{state.structure.currentBatchEpisodes[0]}—{state.structure.currentBatchEpisodes.at(-1)}集</h2>
      <p>地点、内外景或明显时间变化就另起场；不限定场数。先填对白意图，正文阶段再写具体台词。普通动作不额外造拍表。</p>
      <BuilderDevelopmentAction projectId={props.projectId} state={state} kind="scenes_draft" label="生成／更新当前五集分场工作稿"
        ready={state.structure.confirmed.artifact.status === "approved" && state.locations.confirmed?.artifact.status === "approved" && !!state.craft.dialogue && state.craft.dialogue.artifact.status !== "stale"}
        batchStart={state.structure.currentBatchStart} onSaved={props.onSaved} />
      {state.locations.confirmed?.artifact.status === "approved"
        ? <SceneEditor key={`${state.structure.scenesDraft?.artifact.id}:${state.structure.confirmed.artifact.id}:${state.locations.confirmed.artifact.id}`} {...props} />
        : <p className="builder-notice">先核对并锁定本项目场景名称总表，分场不能继续使用自由文本地点。</p>}
    </section>}
    <BatchWorkspace key={`${state.currentBatch?.artifact.id}:${state.structure.currentBatchStart}`} {...props} />
  </>;
}

function StructureEditor({ projectId, state, onSaved }: Props) {
  const existing = state.structure.draft;
  const [data, setData] = useState<BuilderStructure>(() => structuredClone(existing?.data ?? {
    requirementsId: state.requirementsConfirmed!.artifact.id, analysisId: state.craft.analysis!.artifact.id, factsId: state.craft.facts!.artifact.id,
    premise: "", emotionalArc: "", ending: "", episodes: [], eventDecisions: [],
  }));
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [checked, setChecked] = useState(false);
  const disabled = busy || state.archived || state.folderStatus !== "available";
  const stale = existing?.artifact.status === "stale";
  const update = (value: BuilderStructure) => { setData(value); setDirty(true); };
  const events = state.craft.analysis!.data.events.map(item => [item.id, item.title] as [string, string]);
  const refs: Field[] = [
    { key: "sourceEventIds", label: "原著事件（可多选）", kind: "refs", choices: events },
    { key: "characterIds", label: "实际人物", kind: "refs", choices: state.craft.facts!.data.characters.map(item => [item.id, item.name]) },
    { key: "ruleIds", label: "本集需要的规则", kind: "refs", choices: state.craft.facts!.data.rules.map(item => [item.id, item.name]) },
  ];
  const request = async (confirm = false) => {
    setBusy(true); setError("");
    try {
      if (confirm) await builderApi(`${projectId}/builder/structure/confirm`, { method: "POST", body: JSON.stringify({ draftId: existing!.artifact.id }) });
      else await builderApi(`${projectId}/builder/structure`, { method: "PUT", body: JSON.stringify({ data: { ...data,
        requirementsId: state.requirementsConfirmed!.artifact.id, analysisId: state.craft.analysis!.artifact.id, factsId: state.craft.facts!.artifact.id }, expectedId: existing?.artifact.id ?? null }) });
      onSaved();
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  };
  return <form onSubmit={event => { event.preventDefault(); void request(); }}>
    <p>已填 {data.episodes.length} / {state.requirementsConfirmed!.data.episodeCount} 集。{state.structure.confirmed ? `已确认版本 v${state.structure.confirmed.artifact.version}（${state.structure.confirmed.artifact.status === "stale" ? "上游变更待核对" : "结构方案，不等于正文通过"}）。` : "整体方案尚未确认。"}</p>
    {stale && <label className="builder-notice"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />已对照当前上游核对结构，旧文稿仍保留</label>}
    <Fields fields={[memo("premise", "整剧驱动力"), memo("emotionalArc", "情绪推进与兑现"), memo("ending", "季末实际结果")]} data={data} disabled={disabled} onChange={(key, value) => update({ ...data, [key]: value })} />
    {data.episodes.map((item, i) => <details className="builder-craft-group" key={i}>
      <summary>第{item.episode}集 · {item.title || "待命名"}</summary>
      <Fields fields={[...episodeFields, ...refs]} data={item} disabled={disabled} onChange={(key, value) => update({ ...data, episodes: data.episodes.map((row, n) => i === n ? { ...row, [key]: value } as EpisodeCard : row) })} />
      <button type="button" className="secondary-button" disabled={disabled} onClick={() => update({ ...data, episodes: data.episodes.filter((_, n) => n !== i) })}>从本次草稿移除此卡</button>
    </details>)}
    <button type="button" className="secondary-button" disabled={disabled || data.episodes.length >= state.requirementsConfirmed!.data.episodeCount!} onClick={() => {
      const number = Array.from({ length: state.requirementsConfirmed!.data.episodeCount! }, (_, i) => i + 1).find(n => !data.episodes.some(item => item.episode === n))!;
      const blank: EpisodeCard = { episode: number, title: `第${number}集`, targetSeconds: state.requirementsConfirmed!.data.episodeSeconds!,
        sourceEventIds: [], characterIds: [], ruleIds: [], goal: "", obstacle: "", strategy: "", result: "", relationshipChange: "", payoff: "", hook: "", causalLink: "", adaptationReason: "" };
      update({ ...data, episodes: [...data.episodes, blank].sort((a, b) => a.episode - b.episode) });
    }}>添加下一张分集卡</button>
    <details className="builder-craft-group"><summary>事件取舍与前置条件补桥 · {data.eventDecisions.length}条</summary>
      <p>所有原著事件都需有去向；删减、合并、提前须说明代价。删掉前因仍保留结果时，必须写明新的因果依据。</p>
      {data.eventDecisions.map((item, i) => <fieldset className="builder-craft-entry" key={i}>
        <Fields fields={[{ key: "eventId", label: "原著事件", choices: events }, { key: "action", label: "处理", choices: [["keep", "保留"], ["remove", "删减"], ["merge", "合并"], ["advance", "提前"]] }, memo("reason", "理由与代价"), memo("dependencyResolution", "前置条件怎样兑现或补桥")]} data={item} disabled={disabled}
          onChange={(key, value) => update({ ...data, eventDecisions: data.eventDecisions.map((row, n) => n === i ? { ...row, [key]: value } as typeof item : row) })} />
        <button type="button" className="secondary-button" disabled={disabled} onClick={() => update({ ...data, eventDecisions: data.eventDecisions.filter((_, n) => n !== i) })}>移除此取舍</button>
      </fieldset>)}
      <button type="button" className="secondary-button" disabled={disabled} onClick={() => update({ ...data, eventDecisions: [...data.eventDecisions, { eventId: "", action: "keep", reason: "", dependencyResolution: "" }] })}>添加事件取舍</button>
    </details>
    {error && <p role="alert" className="builder-error">{error}</p>}
    <div className="builder-save"><button className="primary-button" disabled={disabled || (stale && !checked)}>保存结构草稿</button>
      <button type="button" className="secondary-button" disabled={disabled || dirty || !existing || stale} onClick={() => void request(true)}>确认已保存的整体方案</button></div>
    {dirty && <p>有未保存修改；保存后才能确认。</p>}
  </form>;
}

function SceneEditor({ projectId, state, onSaved }: Props) {
  const structure = state.structure.confirmed!;
  const start = state.structure.currentBatchStart!;
  const existing = state.structure.scenesDraft;
  const [data, setData] = useState<BuilderScenes>(() => {
    const value = structuredClone(existing?.data ?? { structureId: structure.artifact.id, locationRegistryId: state.locations.confirmed!.artifact.id, batchStart: start, scenes: [] });
    return { ...value, locationRegistryId: state.locations.confirmed!.artifact.id };
  });
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [checked, setChecked] = useState(false);
  const disabled = busy || state.archived || state.folderStatus !== "available" || structure.artifact.status !== "approved";
  const update = (scenes: SceneCard[]) => { setData({ ...data, scenes }); setDirty(true); };
  const patch = (id: string, value: Partial<SceneCard>) => update(data.scenes.map(item => item.id === id ? { ...item, ...value } : item));
  const request = async (lock = false) => {
    setBusy(true); setError("");
    try {
      if (lock) await builderApi(`${projectId}/builder/scenes/${start}/lock`, { method: "POST", body: JSON.stringify({ draftId: existing!.artifact.id }) });
      else await builderApi(`${projectId}/builder/scenes`, { method: "PUT", body: JSON.stringify({ data: { ...data, structureId: structure.artifact.id,
        locationRegistryId: state.locations.confirmed!.artifact.id }, expectedId: existing?.artifact.id ?? null }) });
      onSaved();
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  };
  return <form onSubmit={event => { event.preventDefault(); void request(); }}>
    {structure.artifact.status !== "approved" && <p className="builder-notice">整体方案上游已变化，先核对并重新确认结构。</p>}
    {existing?.artifact.status === "stale" && <label className="builder-notice"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />已按新的整体方案核对这些分场</label>}
    {state.structure.currentBatchEpisodes.map(episode => {
      const card = structure.data.episodes.find(item => item.episode === episode)!;
      const scenes = data.scenes.filter(item => item.episode === episode);
      return <details className="builder-craft-group" key={episode}><summary>第{episode}集 · {card.title} · {scenes.length}场</summary>
        <p>目标：{card.goal}　结果：{card.result}</p>
        {scenes.map(scene => <fieldset className="builder-craft-entry" key={scene.id}><legend>第{scene.order}场</legend>
          <label>规范场景<select value={scene.locationId ?? ""} disabled={disabled} onChange={event => {
            const location = state.locations.confirmed!.data.locations.find(item => item.id === event.target.value);
            patch(scene.id, { locationId: location?.id ?? null, location: location?.canonicalName ?? "" });
          }}><option value="">选择本项目场景</option>{state.locations.confirmed!.data.locations.map(location => <option value={location.id} key={location.id}>{location.canonicalName}</option>)}</select></label>
          {scene.locationId && <p>剧本场头与资产名称：<strong>{scene.location}</strong>；原著写法：{state.locations.confirmed!.data.locations.find(item => item.id === scene.locationId)?.aliases.join("、") || "与规范名相同"}</p>}
          <Fields fields={[...sceneFields, { key: "characterIds", label: "仅列在场人物", kind: "refs", choices: state.craft.facts!.data.characters.filter(item => card.characterIds.includes(item.id)).map(item => [item.id, item.name]) }]} data={scene} disabled={disabled} onChange={(key, value) => patch(scene.id, { [key]: value })} />
          <h4>有效状态拍（2—4个）</h4>
          {scene.stateBeats.map((beat, n) => <div className="builder-inline" key={n}><label>第{n + 1}拍<input value={beat} disabled={disabled} onChange={event => patch(scene.id, { stateBeats: scene.stateBeats.map((value, index) => index === n ? event.target.value : value) })} /></label><button type="button" className="secondary-button" disabled={disabled || scene.stateBeats.length <= 2} onClick={() => patch(scene.id, { stateBeats: scene.stateBeats.filter((_, index) => index !== n) })}>移除此拍</button></div>)}
          <button type="button" className="secondary-button" disabled={disabled || scene.stateBeats.length >= 4} onClick={() => patch(scene.id, { stateBeats: [...scene.stateBeats, ""] })}>添加状态拍</button>
          {(scene.actionType !== "ordinary" || scene.actionSeconds >= 15 || scene.actionBeats.length > 0) && <details className="builder-craft-group" open><summary>复杂动作拍表</summary>
            {scene.actionBeats.map((beat, n) => <fieldset key={n} className="builder-craft-entry"><legend>动作拍{n + 1}</legend>
              <Fields fields={[memo("action", "动作"), memo("positions", "站位"), memo("focus", "镜头重点"), memo("reaction", "受击／对方反应"), memo("soundRhythm", "声音节拍"), memo("returnAnchor", "接回正文锚点"), { key: "seconds", label: "秒数", kind: "number" }]} data={beat} disabled={disabled} onChange={(key, value) => patch(scene.id, { actionBeats: scene.actionBeats.map((row, index) => index === n ? { ...row, [key]: value } as typeof beat : row) })} />
              <button type="button" className="secondary-button" disabled={disabled} onClick={() => patch(scene.id, { actionBeats: scene.actionBeats.filter((_, index) => index !== n) })}>移除此动作拍</button>
            </fieldset>)}
            <button type="button" className="secondary-button" disabled={disabled} onClick={() => patch(scene.id, { actionBeats: [...scene.actionBeats, { action: "", positions: "", focus: "", reaction: "", soundRhythm: "", returnAnchor: "", seconds: 1 }] })}>添加动作拍</button>
          </details>}
          <button type="button" className="secondary-button" disabled={disabled} onClick={() => {
            let order = 0; update(data.scenes.filter(item => item.id !== scene.id).map(item => item.episode === episode ? { ...item, order: ++order } : item));
          }}>从草稿移除此场并重排序号</button>
        </fieldset>)}
        <button type="button" className="secondary-button" disabled={disabled} onClick={() => {
          const blank: SceneCard = { id: crypto.randomUUID(), episode, order: scenes.length + 1, locationId: null, characterIds: [], interiorExterior: "exterior", stateBeats: ["", ""], actionSeconds: 0, actionType: "ordinary", actionBeats: [],
            location: "", time: "", positions: "", entryDrive: "", goal: "", obstacle: "", originalStrategy: "", strategyChange: "", knowledgeFlow: "", evidenceFlow: "", propFlow: "", relationshipBefore: "", relationshipAfter: "", dialogueIntent: "", minimumPayoff: "", exitState: "", transitionDrive: "" };
          update([...data.scenes, blank]);
        }}>为第{episode}集添加一场</button>
      </details>;
    })}
    {error && <p role="alert" className="builder-error">{error}</p>}
    <div className="builder-save"><button className="primary-button" disabled={disabled || (existing?.artifact.status === "stale" && !checked)}>保存本批分场草稿</button><button type="button" className="secondary-button" disabled={disabled || dirty || !existing || existing.artifact.status === "stale"} onClick={() => void request(true)}>锁定已保存的本批分场</button></div>
    <p>锁定只表示写作输入确定，不表示剧本质量通过。当前锁定版本：{state.structure.scenesLocked ? `v${state.structure.scenesLocked.artifact.version}` : "无"}。</p>
  </form>;
}

const batchLabels: Record<BuilderBatch["status"], string> = { drafting: "初稿待写齐", review_ready: "本批写齐，待合审", revision_ready: "按统一问题表修订", recheck_ready: "本轮已改齐，待整批复检", upstream_required: "结构／分场待修", closed: "本批已处理完，仍需看剩余问题" };
function BatchWorkspace({ projectId, state, onSaved }: Props) {
  const [preview, setPreview] = useState<unknown>(null), [history, setHistory] = useState<BuilderVersion<BuilderBatch> | null>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const historyRequest = useRef<AbortController | null>(null);
  useEffect(() => () => historyRequest.current?.abort(), []);
  const start = state.structure.currentBatchStart;
  const batch = history ?? state.currentBatch;
  const currentRuns = state.execution.recentRuns.filter(run => Number(run.expectedSchema.batchStart) === start);
  const activeRun = currentRuns.find(run => ["queued", "running", "validating"].includes(run.status));
  const disabled = state.archived || state.folderStatus !== "available" || busy;
  useEffect(() => {
    if (!activeRun) return;
    const timer = window.setInterval(onSaved, 3_000);
    return () => window.clearInterval(timer);
  }, [activeRun?.id, activeRun?.status, onSaved]);
  const request = async (action: string) => {
    setBusy(true); setError("");
    try { await builderApi(`${projectId}/builder/batches/${start}/${action}`, { method: "POST" }); onSaved(); }
    catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  };
  return <section id="builder-batch" className="writing-card">
    <h2>五集正文与合审</h2>
    <p>先写齐五集，再按同一版本审查；每集累计最多三次实际修改。到上限保留正文与问题，交人工统一审核，不假标通过。末批不足五集按实际集数。</p>
    <p className="builder-notice">准备批次仍不调用模型。只有“执行下一步”会现场检索 Skill 并启动当前质量门；自动模式也只沿已锁定的当前五集推进，遇到上游问题、普通429、网络或格式错误会停下。</p>
    {start && !state.currentBatch && <button type="button" className="secondary-button" disabled={disabled || state.structure.scenesLocked?.artifact.status !== "approved"} onClick={() => void request("prepare")}>准备第{state.structure.currentBatchEpisodes[0]}—{state.structure.currentBatchEpisodes.at(-1)}集批次</button>}
    {state.currentBatch && (state.currentBatch.artifact.status === "stale" || state.currentBatch.data.status === "upstream_required") && <button type="button" className="secondary-button" disabled={disabled} onClick={() => void request("recheck-upstream")}>上游已核对，重新整批审查（不直接重写）</button>}
    {state.currentBatch && <div className="builder-save">
      <button type="button" className="primary-button" disabled={disabled || !!activeRun || !state.execution.confirmed || state.currentBatch.artifact.status === "stale" || ["upstream_required", "closed"].includes(state.currentBatch.data.status)} onClick={() => void request("execute-next")}>执行下一步：{state.currentBatch.data.status === "drafting" ? `第${state.currentBatch.data.episodeNumbers.find(n => !state.currentBatch!.data.episodes.some(item => item.episode === n)) ?? "?"}集初稿` : state.currentBatch.data.status === "revision_ready" ? `第${state.currentBatch.data.round?.targetEpisodes.find(n => !state.currentBatch!.data.round?.completedEpisodes.includes(n)) ?? "?"}集定点修订` : "五集统一合审"}</button>
      {!state.execution.confirmed && <span>请先保存并确认本项目模型路由。</span>}
      {activeRun && <span>当前任务：{activeRun.status} · {String(activeRun.expectedSchema.provider)} {String(activeRun.expectedSchema.model)}</span>}
    </div>}
    <label>查看批次（只读）<select value={history?.data.batchStart ?? ""} onChange={async event => {
      historyRequest.current?.abort();
      const controller = new AbortController(); historyRequest.current = controller;
      setError(""); setPreview(null); if (!event.target.value) { setHistory(null); return; }
      try { const value = await builderApi<BuilderVersion<BuilderBatch> | null>(`${projectId}/builder/batches/${event.target.value}`, { signal: controller.signal }); if (controller.signal.aborted) return; setHistory(value); if (!value) setError("该批尚未开始，没有正文或通过状态。"); }
      catch (reason) { if (!controller.signal.aborted) setError(String(reason)); }
    }}><option value="">当前批次</option>{Array.from({ length: Math.ceil((state.requirementsConfirmed?.data.episodeCount ?? 0) / 5) }, (_, i) => i * 5 + 1).map(n => <option value={n} key={n}>第{n}—{Math.min(n + 4, state.requirementsConfirmed!.data.episodeCount!)}集</option>)}</select></label>
    {batch && <>
      <h3>第{batch.data.episodeNumbers[0]}—{batch.data.episodeNumbers.at(-1)}集：{batchLabels[batch.data.status]}</h3>
      {batch.artifact.status === "stale" && <p className="builder-notice">上游已变化；下列正文只供核对，不沿用审核结果。</p>}
      {batch.data.episodes.map(item => <details key={item.episode} className="builder-craft-group"><summary>第{item.episode}集 · 已修改{item.revisionCount}/3次 · {item.state === "manual_review" ? "待人工审核" : item.state === "reviewed" ? "本轮审查未列问题" : "工作稿"}</summary><pre className="builder-json">{item.text}</pre></details>)}
      <h4>剩余问题 {batch.data.remainingIssues.length} 条</h4>
      {batch.data.remainingIssues.map(item => <blockquote key={item.id}><strong>第{item.episode}集 · {item.id} · {item.dimension}</strong><p>证据：{item.quote}</p><p>{item.reason}</p><p>处理：{item.suggestion}</p></blockquote>)}
      <details className="builder-craft-group"><summary>本批连续性变化与出处</summary>{batch.data.reviews.at(-1)?.report.continuity.updates.map((item, i) => <blockquote key={`${item.id}:${i}`}><strong>第{item.episode}集 · {item.kind} · {item.id}</strong><p>{item.value}</p><p>正文依据：{item.quote}</p><p>{item.state === "uncertain" ? "待核对" : item.state === "resolved" ? "本稿已兑现" : "本稿已发生"}；有剩余问题的集不会晋升为确定设定。</p></blockquote>)}</details>
      <details className="builder-craft-group"><summary>本批复检后可复用写法</summary>
        {(batch.data.reviews.at(-1)?.report.learning?.promotions ?? []).map(item => <blockquote key={item.id}><strong>{item.category} · {item.id} · 第{item.fromEpisode}集起</strong><p>{item.rule}</p><p>适用：{item.scope}</p><p>正文正例：{item.positiveQuote}</p><p>反例边界：{item.negativeExample}</p><p>来源：{item.sourceType} · {item.sourceIds.join("、")}</p></blockquote>)}
        {!(batch.data.reviews.at(-1)?.report.learning?.promotions.length) && <p>{batch.data.reviews.at(-1)?.report.learning?.noPromotionsReason || "本批尚无经复检证明可复用的新规则。"}</p>}
        <p>这是后续批次的工作规则，不会自动改写原著引句、用户裁决、声文分析或台词圣经。</p>
      </details>
      <details className="builder-craft-group"><summary>审查与修改证据</summary><pre className="builder-json">{JSON.stringify({ reviews: batch.data.reviews, revisions: batch.data.episodes.map(item => ({ episode: item.episode, revisions: item.revisions })) }, null, 2)}</pre></details>
      {!!currentRuns.length && <details className="builder-craft-group"><summary>实际模型运行与失败回执</summary><pre className="builder-json">{JSON.stringify(currentRuns.map(run => ({ id: run.id, status: run.status, stage: run.stage, route: run.expectedSchema, progress: run.progressMessage, error: run.errorMessage, outputArtifactId: run.outputArtifactId, createdAt: run.createdAt, updatedAt: run.updatedAt })), null, 2)}</pre></details>}
    </>}
    {start && state.structure.scenesLocked && <div className="builder-tabs">{state.structure.currentBatchEpisodes.map(episode => <button type="button" key={episode} disabled={busy || state.folderStatus !== "available"} onClick={async () => {
      setBusy(true); setError(""); try { setPreview(await builderApi(`${projectId}/builder/batches/${start}/input?stage=episode&episode=${episode}`)); } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
    }}>预览第{episode}集真实写作输入</button>)}</div>}
    {error && <p role="alert" className="builder-error">{error}</p>}{preview != null && <pre className="builder-json">{JSON.stringify(preview, null, 2)}</pre>}
  </section>;
}
