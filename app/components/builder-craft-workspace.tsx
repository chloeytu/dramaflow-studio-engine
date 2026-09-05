"use client";

import { useEffect, useState } from "react";
import type { ScriptBuilderState, BuilderVersion } from "../../shared/script-builder";
import type { CraftSection } from "../../shared/builder-craft";
import type { WritingArtifact } from "../../shared/types";
import { builderApi } from "./builder-client";
import { BuilderDevelopmentAction } from "./builder-development-action";

export type Entry = Record<string, string | number | string[] | undefined>;
type FormDocument = Record<string, Entry[] | Entry | string | string[]>;
export type Field = { key: string; label: string; kind?: "memo" | "number" | "refs"; min?: number; choices?: Array<[string, string]> };
type Group = { key: string; label: string; fields: Field[]; note?: string };
const f = (key: string, label: string, kind?: Field["kind"]): Field => ({ key, label, kind });
const select = (key: string, label: string, choices: Field["choices"]): Field => ({ key, label, choices });
const scope = [f("fromEpisode", "生效集数（无则全局）", "number"), f("toEpisode", "结束集数（可空）", "number")];
const long = (key: string, label: string) => f(key, label, "memo");
const ref = (key: string, label: string, choices: Field["choices"]) => ({ key, label, kind: "refs" as const, choices });

function groupsFor(section: CraftSection, state: ScriptBuilderState, document: FormDocument): Group[] {
  const labels = (items: Array<Record<string, unknown>>, key: string): Array<[string, string]> => items.map(item => [String(item.id), String(item[key] || item.id)]);
  const analysis = section === "analysis" ? document : state.craft.analysis?.data;
  const facts = section === "facts" ? document : state.craft.facts?.data;
  const anchors = labels((analysis?.anchors ?? []) as Array<Record<string, unknown>>, "text");
  const events = labels((analysis?.events ?? []) as Array<Record<string, unknown>>, "title");
  const characters = labels((facts?.characters ?? []) as Array<Record<string, unknown>>, "name");
  const samples = labels((document.samples ?? []) as Array<Record<string, unknown>>, "text");
  const styleReferences = (state.requirementsConfirmed?.data.referenceSelections ?? [])
    .filter(item => item.purpose === "style_reference")
    .map(item => [item.documentId, state.references.find(reference => reference.document.id === item.documentId)?.document.name ?? item.documentId] as [string, string]);
  const evidence = [select("basis", "依据层", [["source_fact", "原著事实"], ["adaptation_design", "改编设计"], ["provisional", "暂定／证据不足"]]), ref("anchorIds", "已核验出处（可多选）", anchors), long("reason", "依据说明／改编理由")];
  const who = select("characterId", "对应人物", characters);
  const sampleRefs = ref("sampleIds", "参照样本", samples);
  if (section === "analysis") return [
    { key: "chapterKinds", label: "章节正文类型", note: "逐章核对；概述和未确定章节不能作为逐字声纹证据。", fields: [f("chapter", "章节序号", "number"), select("kind", "内容类型", [["full_prose", "完整正文"], ["outline_like", "概述型"], ["undetermined", "尚未核对"]]), long("note", "判断依据")] },
    { key: "anchors", label: "原文出处锚点", note: "上方原著阅读器显示章节及行号。引用须逐字对应，不将概括放进原句。", fields: [f("chapter", "章节序号", "number"), f("fromLine", "起始行", "number"), f("toLine", "结束行", "number"), long("text", "逐字原文"), long("context", "前后动作与关系情境")] },
    { key: "assets", label: "欲望、伤害、关系债与情绪资产", fields: [select("kind", "资产类型", [["desire", "主角欲望"], ["wound", "核心伤害"], ["relationship_debt", "关系债"], ["secret_evidence", "秘密证据"], ["emotion_payoff", "情绪／爽点"], ["slow_thread", "慢支线"]]), long("summary", "实际内容"), ...evidence] },
    { key: "events", label: "事件因果与可压缩边界", fields: [f("title", "事件名称"), ref("prerequisiteIds", "前置事件", events), long("trigger", "触发"), f("actors", "行动者"), long("action", "实际行动"), long("result", "不可逆结果"), long("knowledgeChange", "知识变化"), long("evidenceChange", "证据变化"), long("relationshipChange", "关系变化"), long("compressionBoundary", "可以压缩什么／必须保留什么"), ...evidence] },
    { key: "threads", label: "支线取舍", fields: [f("name", "支线名称"), select("decision", "取舍", [["keep", "保留"], ["remove", "删减"], ["merge", "合并"], ["advance", "提前"]]), ref("eventIds", "涉及事件", events), long("reason", "理由"), long("benefit", "收益"), long("cost", "损失／代价"), long("downstreamImpact", "后续影响")] },
    { key: "alternatives", label: "未定方向时的三种方案", note: "方向尚未确认时必须是三种不同驱动力，并分别写清收益和代价；方向确认后清空，不重复发散。", fields: [f("name", "方向名"), long("driver", "驱动力"), long("benefit", "收益"), long("cost", "代价")] },
  ];
  if (section === "facts") return [
    { key: "characters", label: "人物事实与行为逻辑", fields: [f("name", "姓名"), select("role", "角色级别", [["main", "主要人物"], ["supporting", "配角"]]), long("identity", "身份与生活经验"), f("ageStage", "年龄／阶段"), long("desire", "欲望"), long("wound", "核心伤害"), long("choicePattern", "选择习惯"), long("boundary", "底线"), long("growthTrigger", "成长触发"), ...evidence] },
    { key: "relationships", label: "关系与关系债", fields: [ref("characterIds", "关系人物", characters), long("position", "关系位置"), long("debt", "关系债"), long("changeTrigger", "变化触发"), ...scope, ...evidence] },
    { key: "rules", label: "本作品实际需要的世界规则", note: "没有的系统、能力或契约不用填，不从其他作品继承。", fields: [f("name", "规则名称"), long("trigger", "触发条件"), long("effect", "可发生什么"), long("limits", "边界／不能做什么"), long("cost", "代价"), long("exceptions", "例外"), long("authority", "执行或核验责任人"), long("evidenceLevel", "证据级别"), ref("knownBy", "知情人物", characters), ...scope, ...evidence] },
    { key: "knowledge", label: "人物分阶段知识", fields: [who, long("known", "已经知道什么"), long("unknown", "尚不知道什么"), ...scope, ...evidence] },
    { key: "decisions", label: "本项目用户裁决", note: "记录真实纠正及来源；不会晋升成所有作品的规则，不填写任何密钥。", fields: [long("text", "用户裁决"), long("scope", "适用范围"), f("sourceNote", "来源／日期"), select("status", "状态", [["active", "生效"], ["superseded", "已被替代"]]), ref("replaces", "替代哪些裁决", labels((document.decisions ?? []) as Array<Record<string, unknown>>, "text")), ...scope] },
  ];
  return [
    { key: "samples", label: "分层台词样本", note: "原著基线不可改写或删除；新句只能是新拟测试句，不因多轮审稿变成原著。", fields: [select("kind", "来源层", [["source_quote", "原著逐字句"], ["user_edit", "用户手改句"], ["test_line", "新拟测试句"], ["approved_script_example", "已审正文例句"]]), select("speakerId", "说话人", characters), f("listener", "对谁说"), long("text", "原句"), long("context", "前一拍动作与关系情境"), long("purpose", "此刻想让对方做什么"), long("method", "可学习的方法"), long("nonTransferable", "不能照搬的情境／字句"), select("anchorId", "原著出处", anchors), f("sourceNote", "手改或样本来源说明"), f("scriptArtifactId", "已审正文版本ID（仅正文例句）")] },
    { key: "voices", label: "人物声音卡与配角声音标本", fields: [who, long("positioning", "声音定位"), long("speakingDesire", "说话欲望"), long("sentenceRhythm", "句长与节奏"), f("speedVolume", "语速／音量"), long("subtext", "潜台词方式"), long("actionResponse", "动作回应"), f("addressHabits", "称呼与回避习惯"), long("taboos", "禁忌及依据"), long("confusionBoundary", "易混警戒线：偏离表现与正确意图"), long("writerNote", "给写手的功能注"), sampleRefs, select("confidence", "证据状态", [["provisional", "暂定／样本不足"], ["source_supported", "有本角色原著样本"], ["script_tested", "已有审过的正文样本"]])] },
    { key: "voiceAnalyses", label: "声文分析：说话机制", note: "从本角色自己的原句提炼可执行机制，不只写冷酷、温柔、幽默等气质标签。", fields: [who, sampleRefs,
      long("lexicalRegister", "词汇域与生活经验：常用什么／不用什么"), long("sentenceCadence", "句式与停连：怎样起句、转向、收口"),
      long("speechTactics", "说话战术：施压、试探、遮掩、安抚或拒绝"), long("informationPolicy", "信息控制：先说什么、藏什么、何时亮证据"),
      long("emotionalLeakage", "情绪怎样从用词、停顿或动作漏出来"), long("listenerShift", "面对亲疏、权力不同对象时怎样变"),
      long("pressureShift", "受压、失败或失控时怎样变形但仍像本人"), long("nonverbalAnswer", "何时用动作、沉默或转身回答"),
      long("baselineTone", "基准语气：平常怎样让人感到这个角色"), long("toneRange", "语气可变范围：亲近、冲突、脆弱、危险时怎样不同"),
      long("toneTriggers", "语气转变触发：什么动作、称呼、证据或关系变化会让语气改变"),
      long("stressDelivery", "压力下的表演声纹：语速、音量、音高、重音、停顿、呼吸和句尾"),
      long("performanceCue", "最小可表演提示：演员／配音真正需要抓住什么"), long("toneMisreadRisk", "最容易演错的语气及纠正方向"),
      long("antiPattern", "最容易写成的套话／同质腔及改法"), long("writerInstruction", "写前一句可执行提醒"),
      select("confidence", "证据状态", [["provisional", "暂定／样本不足"], ["source_supported", "原著样本支持"], ["script_tested", "已审正文验证"]])] },
    { key: "referenceTransforms", label: "参考角色机制迁移", note: "只迁移说话机制。必须同时写目标角色依据、关键差异和禁止照搬项；参考人物、经历、名句与情节不进入本项目。", fields: [
      select("referenceDocumentId", "已选风格参考", styleReferences), select("targetCharacterId", "目标人物", characters), long("transferableMechanism", "可以迁移的抽象说话机制"),
      long("targetEvidence", "为何适合本角色：本项目事实／原句依据"), long("decisiveDifferences", "目标角色与参考角色的关键差异"),
      long("forbiddenTransfer", "禁止照搬的人设、经历、词句和情境"), long("testMethod", "如何用本项目场景验证，不通过怎样退回"),
      select("status", "核对状态", [["provisional", "暂定待核"], ["reviewed", "已核边界"]])] },
    { key: "voiceProbes", label: "声文压力测试场", note: "用同一角色在不同对象和压力下的目标—策略—反应测试声音，测试句不自动进入正文。", fields: [who,
      f("listener", "对手／听者"), long("situation", "具体场面与上一拍"), long("goal", "此刻必须让对方做什么"), long("pressure", "阻力、代价或时间压力"),
      long("expectedTactic", "预计采用的说话战术"), long("mustPreserve", "变声时仍须保留什么"), long("mustAvoid", "必须避开的套话或越界信息"),
      long("passCriteria", "通过标准：对方应怎样回应、局势怎样变化"), sampleRefs, ...scope] },
    { key: "variants", label: "对象与场景变体", fields: [who, f("audience", "面对的对象"), f("sceneType", "场景类型"), long("purpose", "说话目的"), long("rhythmChange", "节奏用词怎样变化"), long("actionResponse", "动作与接话"), sampleRefs, ...scope] },
    { key: "relationships", label: "关系接话卡", fields: [ref("characterIds", "关系人物", characters), long("initiative", "谁先开口／追问／躲答"), long("exchangePattern", "关心、试探或争执的表达"), long("actionDialogueResponse", "前动作—话—回应—新行动"), long("change", "后续变化"), sampleRefs, ...scope] },
    { key: "warnings", label: "具体反例与改法", fields: [ref("characterIds", "涉及人物", characters), long("wrong", "偏离表现／旧句"), long("reason", "此处为何不合适"), long("intent", "需要保留的意图"), long("remedy", "修法与适用边界"), sampleRefs] },
    { key: "recurring", label: "固定句与回环（无则不填）", fields: [select("sampleId", "采用样本", samples), long("authority", "明确锁定依据"), long("trigger", "再次出现的触发"), long("meaningChange", "意义变化"), select("status", "状态", [["planned", "计划"], ["planted", "已铺设"], ["paid_off", "已回收"]]), ...scope] },
    { key: "growth", label: "声音成长", fields: [who, long("trigger", "引发变化的事件"), long("changes", "可以改变什么"), long("preserves", "保留什么"), select("status", "状态", [["planned", "未来计划"], ["established", "已有事实依据"]]), ref("anchorIds", "事件出处", anchors), ...scope] },
    { key: "reviews", label: "实际复核记录", note: "没有实际读演就留待检查；这里的录入不自动批准正文。", fields: [select("method", "检查方式", [["name_blind", "遮名辨声"], ["response", "关系接话"], ["context", "情境知识"], ["rhetoric", "重复与修辞"], ["pressure_probe", "压力测试"], ["tone_performance", "语气与表演轨迹"], ["reference_boundary", "参考迁移边界"], ["read_aloud", "口读"]]), long("evidence", "实际检查证据／位置"), long("finding", "发现与处理"), select("status", "记录状态", [["pending", "待检查"], ["issues", "发现问题"], ["checked", "已检查，有证据"]]), ...scope] },
  ];
}

export function FieldInput({ field, value, onChange, disabled }: { field: Field; value: Entry[string]; onChange: (value: Entry[string]) => void; disabled: boolean }) {
  return <label>{field.label}{field.choices ? <select multiple={field.kind === "refs"} value={field.kind === "refs" ? (value as string[] ?? []) : String(value ?? "")} disabled={disabled}
    onChange={event => onChange(field.kind === "refs" ? Array.from(event.target.selectedOptions).map(item => item.value) : event.target.value || undefined)}>
    {field.kind !== "refs" && <option value="">待选择／不适用</option>}{field.choices.map(([key, name]) => <option key={key} value={key}>{name.slice(0, 80)}</option>)}
  </select> : field.kind === "memo" ? <textarea rows={3} value={String(value ?? "")} disabled={disabled} onChange={event => onChange(event.target.value)} /> :
    <input type={field.kind === "number" ? "number" : "text"} min={field.kind === "number" ? field.min ?? 1 : undefined} value={String(value ?? "")} disabled={disabled} onChange={event => onChange(field.kind === "number" ? (event.target.value ? Number(event.target.value) : undefined) : event.target.value)} />}</label>;
}

export function BuilderCraftWorkspace({ projectId, state, onSaved }: { projectId: string; state: ScriptBuilderState; onSaved: () => void }) {
  const [section, setSection] = useState<CraftSection>("analysis");
  const intake = state.requirementsConfirmed ?? state.requirementsDraft;
  const analysisReady = !!intake?.data.sourceDocumentId && !!intake.data.sourceChapterStart && !!intake.data.sourceChapterEnd;
  const analysisAligned = !!state.requirementsConfirmed && state.craft.analysis?.data.requirementsId === state.requirementsConfirmed.artifact.id
    && !["stale", "legacy"].includes(state.craft.analysis.artifact.status);
  if (!analysisReady) return <section id="builder-craft" className="builder-notice">先在改编约定中选择本项目原著版本和明确取材范围并保存草稿，即可分析原著并比较三种方向；不需要先填写集数、时长或替用户选方向。</section>;
  const tabs = state.requirementsConfirmed
    ? ([ ["analysis", "原著分析与出处"], ["facts", "人物、规则与裁决"], ["dialogue", "声文分析与台词圣经"] ] as const)
    : ([ ["analysis", "原著分析与三种方向"] ] as const);
  return <section id="builder-craft" className="writing-card builder-craft">
    <h2>{state.requirementsConfirmed ? "从原著到人物与声音" : "先分析原著，再决定改编方向"}</h2>
    <p>{state.requirementsConfirmed
      ? "先用本角色证据做声文分析，再建立对象变体、关系接话与压力测试。参考角色只迁移机制，并强制记录差异和禁止照搬项；此处保存的是工作资料，不是剧本质量认证。"
      : "只使用已选原著和章节范围提取欲望、伤害、关系债、秘密证据、爽点资产与事件因果，并给出三种驱动力不同的方向。此阶段不创建人物圣经、结构或正文。"}</p>
    <nav className="builder-tabs" aria-label="原著与声音工作区">{tabs.map(([key, label]) => <button type="button" key={key} aria-pressed={section === key} onClick={() => setSection(key)}>{label}</button>)}</nav>
    <BuilderDevelopmentAction projectId={projectId} state={state}
      kind={section === "analysis" ? "analysis_draft" : section === "facts" ? "facts_draft" : "dialogue_draft"}
      label={section === "analysis" ? "生成／更新原著分析工作稿" : section === "facts" ? "生成／更新人物与规则工作稿" : "生成／更新声文分析与台词圣经"}
      ready={section === "analysis" ? analysisReady : analysisAligned && (section === "facts" || !!state.craft.facts)} onSaved={onSaved} />
    <CraftEditor key={`${section}:${state.craft[section]?.artifact.id}`} projectId={projectId} section={section} state={state} analysisAligned={analysisAligned} onSaved={onSaved} />
    {state.requirementsConfirmed && <InputPreview projectId={projectId} state={state} />}
  </section>;
}

function CraftEditor({ projectId, section, state, analysisAligned, onSaved }: { projectId: string; section: CraftSection; state: ScriptBuilderState; analysisAligned: boolean; onSaved: () => void }) {
  const existing = state.craft[section];
  const [data, setData] = useState<FormDocument>(() => structuredClone(existing?.data ?? (section === "dialogue"
    ? { overall: { daily: "", conflict: "", intimacy: "", subtext: "", comedy: "", languageBoundary: "" } } : {})) as FormDocument);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [history, setHistory] = useState<WritingArtifact[]>([]);
  const [historical, setHistorical] = useState<BuilderVersion | null>(null);
  const ready = section === "analysis" || (analysisAligned && (section === "facts" || state.craft.facts));
  const locked = busy || state.archived || state.folderStatus !== "available" || !ready;
  const groups = groupsFor(section, state, data);
  const stale = existing?.artifact.status === "stale";
  useEffect(() => {
    const controller = new AbortController();
    builderApi<WritingArtifact[]>(`${projectId}/builder/craft/${section}/history`, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setHistory(value); }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, [projectId, section]);
  const update = (group: string, index: number, key: string, value: Entry[string]) => setData(previous => ({ ...previous,
    [group]: (previous[group] as Entry[] ?? []).map((item, i) => i === index ? { ...item, [key]: key === "scriptArtifactId" && !value ? undefined : value } : item) }));
  return <form onSubmit={async event => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const requirementsId = state.requirementsConfirmed?.artifact.id ?? state.requirementsDraft?.artifact.id;
      if (!requirementsId) throw new Error("请先保存本项目原著版本与取材范围");
      const value = { ...data, requirementsId,
        ...(section !== "analysis" ? { analysisId: state.craft.analysis!.artifact.id } : {}),
        ...(section === "dialogue" ? { factsId: state.craft.facts!.artifact.id } : {}) };
      await builderApi(`${projectId}/builder/craft/${section}`, { method: "PUT", body: JSON.stringify({ data: value, expectedId: existing?.artifact.id ?? null }) }); onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }}>
    {!ready && <p className="builder-notice">先保存原著分析，再保存人物事实，最后建立人物声音。没有样本可以标暂定。</p>}
    {stale && <label className="builder-notice">上游已变化；旧内容保留，不沿用通过状态。<span><input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} /> 我已对照当前上游核对这些内容</span></label>}
    {section === "dialogue" && <>
      <h3>整部剧怎样说话</h3><div className="builder-card-fields">{[long("daily", "日常接话"), long("conflict", "冲突施压"), long("intimacy", "亲近与脆弱"), long("subtext", "信息与潜台词"), long("comedy", "幽默与严肃"), long("languageBoundary", "语言／修辞／术语边界")].map(field => <FieldInput key={field.key} field={field} disabled={locked} value={(data.overall as Entry)?.[field.key]} onChange={value => setData(previous => ({ ...previous, overall: { ...(previous.overall as Entry ?? {}), [field.key]: value } }))} />)}</div>
      <FieldInput field={ref("toneSampleIds", "定调样本（最多十句，不够不凑）", (data.samples as Entry[] ?? []).map(item => [String(item.id), String(item.text)]))} disabled={locked} value={data.toneSampleIds as string[]} onChange={value => setData(previous => ({ ...previous, toneSampleIds: value as string[] }))} />
    </>}
    {groups.map(group => <details className="builder-craft-group" key={group.key} open={undefined}>
      <summary>{group.label} · {(data[group.key] as Entry[] ?? []).length} 条</summary>
      {group.note && <p>{group.note}</p>}
      {(data[group.key] as Entry[] ?? []).map((entry, index) => <fieldset key={String(entry.id ?? index)} className="builder-craft-entry">
        <legend>{String(entry.name || entry.title || entry.text || `条目 ${index + 1}`).slice(0, 55)}</legend>
        <small>标识：{String(entry.id ?? entry.chapter ?? "新章节")}</small>
        <div className="builder-card-fields">{group.fields.map(field => <FieldInput key={field.key} field={field} disabled={locked} value={entry[field.key]} onChange={value => update(group.key, index, field.key, value)} />)}</div>
        <button type="button" className="secondary-button" disabled={locked || (group.key === "samples" && entry.kind === "source_quote" && !!state.craft.dialogue?.data.samples.find(item => item.id === entry.id))} onClick={() => setData(previous => ({ ...previous, [group.key]: (previous[group.key] as Entry[]).filter((_, i) => i !== index) }))}>移除此条</button>
      </fieldset>)}
      <button type="button" className="secondary-button" disabled={locked} onClick={() => {
        const blank: Entry = group.key === "chapterKinds" ? {} : { id: crypto.randomUUID() };
        group.fields.forEach(field => { if (field.kind === "refs") blank[field.key] = []; else if (!field.choices && field.kind !== "number" && field.key !== "scriptArtifactId") blank[field.key] = ""; });
        setData(previous => ({ ...previous, [group.key]: [...(previous[group.key] as Entry[] ?? []), blank] }));
      }}>添加{group.label.split("（")[0]}</button>
    </details>)}
    {error && <p role="alert" className="builder-error">{error}</p>}
    <div className="builder-save"><span>{existing ? `当前 v${existing.artifact.version} · ${stale ? "需复核" : "工作资料，未自动审定"}` : "尚未建立本项目版本"}</span><button className="primary-button" disabled={locked || (stale && !reviewed)}>核验出处并保存新版本</button></div>
    <details className="builder-craft-group"><summary>版本历史与来源</summary>
      <p>只读查看，不将历史版本自动恢复为当前版本。</p>
      <select aria-label="资料历史版本" defaultValue="" onChange={async event => { try { setHistorical(await builderApi<BuilderVersion>(`${projectId}/builder/versions/${event.target.value}`)); } catch (reason) { setError(String(reason)); } }}><option value="" disabled>选择版本</option>{history.map(item => <option value={item.id} key={item.id}>v{item.version} · {item.status} · {item.updatedAt}</option>)}</select>
      {historical && <pre className="builder-json">{JSON.stringify(historical, null, 2)}</pre>}
    </details>
  </form>;
}

function InputPreview({ projectId, state }: { projectId: string; state: ScriptBuilderState }) {
  const [preview, setPreview] = useState<unknown>(null);
  const [error, setError] = useState("");
  return <details className="builder-craft-group"><summary>核对正文实际写作资料包</summary>
    <form className="builder-card-fields" onSubmit={async event => {
      event.preventDefault(); const form = new FormData(event.currentTarget); setError(""); setPreview(null);
      try { const query = new URLSearchParams({ episode: String(form.get("episode")), characters: form.getAll("characters").join(","), rules: form.getAll("rules").join(",") }); setPreview(await builderApi(`${projectId}/builder/input-preview?${query}`)); }
      catch (reason) { setError(String(reason)); }
    }}><label>集数<input name="episode" type="number" min={1} max={state.requirementsConfirmed?.data.episodeCount} required /></label>
      <label>实际人物<select name="characters" multiple required>{state.craft.facts?.data.characters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>需要的规则<select name="rules" multiple>{state.craft.facts?.data.rules.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <button className="secondary-button" disabled={!state.craft.dialogue || state.folderStatus !== "available"}>核对输入内容与哈希</button>
    </form>
    {error && <p role="alert" className="builder-error">{error}</p>}{preview != null && <pre className="builder-json">{JSON.stringify(preview, null, 2)}</pre>}
  </details>;
}
