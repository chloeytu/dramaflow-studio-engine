"use client";

import { useState, type ReactNode } from "react";
import { CheckCircle2, Globe2, KeyRound, ShieldAlert } from "lucide-react";
import type { ScriptBuilderState } from "../../shared/script-builder";
import { createOverseasBibleTemplate, type OverseasBible } from "../../shared/builder-overseas";
import { builderApi } from "./builder-client";

type Props = { projectId: string; state: ScriptBuilderState; onSaved: () => void };
type Section = "market" | "dialogue" | "action" | "gates";

const statusName = { pending: "待检查", issues: "有问题", checked: "已检查", waived: "明确豁免" } as const;
const gateChoices = Object.entries(statusName) as Array<[keyof typeof statusName, string]>;

function TextArea({ label, value, disabled, onChange, rows = 3 }: {
  label: string; value: string; disabled: boolean; onChange: (value: string) => void; rows?: number;
}) {
  return <label>{label}<textarea rows={rows} value={value} disabled={disabled} onChange={event => onChange(event.target.value)} /></label>;
}

export function BuilderOverseasWorkspace({ projectId, state, onSaved }: Props) {
  const requirements = state.requirementsConfirmed ?? state.requirementsDraft;
  const enabled = requirements?.data.projectKind === "overseas";
  if (!enabled) return <section id="builder-overseas" className="builder-notice">
    海外剧剧本板块未启用。在“改编约定”把剧本轨道改为“海外短剧”，即可登记目标市场、语言模式、台词圣经、动作圣经和付费质量门；不会继承其他项目的角色或例句。
  </section>;
  return <OverseasEditor key={`${state.requirementsConfirmed?.artifact.id ?? "draft"}:${state.overseas.document?.artifact.id ?? "new"}`}
    projectId={projectId} state={state} onSaved={onSaved} />;
}

function OverseasEditor({ projectId, state, onSaved }: Props) {
  const confirmed = state.requirementsConfirmed;
  const existing = state.overseas.document;
  const [section, setSection] = useState<Section>("market");
  const [data, setData] = useState<OverseasBible | null>(() => confirmed
    ? structuredClone(existing?.data ?? createOverseasBibleTemplate(confirmed.artifact.id)) : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = busy || state.archived || state.folderStatus !== "available" || !confirmed || !data;
  const skill = state.overseas.skillStatus;
  const stale = existing?.artifact.status === "stale";
  const req = confirmed?.data ?? state.requirementsDraft?.data;

  const save = async () => {
    if (!data) return;
    setBusy(true); setError("");
    try {
      await builderApi(`${projectId}/builder/overseas`, { method: "PUT", body: JSON.stringify({ data, expectedId: existing?.artifact.id ?? null }) });
      onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  return <section id="builder-overseas" className="writing-card builder-overseas">
    <div className="overseas-hero">
      <div><p className="eyebrow">海外剧剧本 · 项目级开发档案</p><h2>市场机制、双圣经与质量门</h2>
        <p>公开技能给流程，两份手册给方法；这里保存的只能是本项目自己的市场判断、人物声音和制作规则。</p></div>
      <div className="overseas-statuses">
        <span className={skill.installed ? "ok" : "warn"}>{skill.installed ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}技能 {skill.installed ? `v${skill.publicVersion}` : "未安装"}</span>
        <span className={skill.protectedRetrievalAvailable ? "ok" : "warn"}><KeyRound size={14} />机制库 {skill.protectedRetrievalAvailable ? "可用" : "未激活"}</span>
        <span><Globe2 size={14} />{req?.targetTerritory || "目标市场待确认"}</span>
      </div>
    </div>
    {!skill.protectedRetrievalAvailable && <p className="builder-notice">{skill.message} 当前可以配置并保存板块；正式诊断、改编或写作前仍须完成在线鉴权和任务检索，界面不会把公开手册冒充云端机制结果。</p>}
    {!confirmed && <p className="builder-notice">先保存并确认海外项目的市场、平台、语言模式、评级、制作载体和权利状态，再建立项目版双圣经。</p>}
    <nav className="builder-tabs" aria-label="海外剧剧本板块">
      {([ ["market", "市场与付费机制"], ["dialogue", "海外台词圣经"], ["action", "动作与场景圣经"], ["gates", "质量门与来源"] ] as const)
        .map(([key, label]) => <button type="button" key={key} aria-pressed={section === key} onClick={() => setSection(key)}>{label}</button>)}
    </nav>
    {data && section === "market" && <MarketSection data={data} disabled={locked} setData={setData} />}
    {data && section === "dialogue" && <DialogueSection data={data} disabled={locked} setData={setData} />}
    {data && section === "action" && <ActionSection data={data} disabled={locked} setData={setData} />}
    {data && section === "gates" && <GateSection data={data} disabled={locked} setData={setData} />}
    {error && <p role="alert" className="builder-error">{error}</p>}
    <div className="builder-save"><span>{existing ? `海外开发档案 v${existing.artifact.version}${stale ? " · 上游已变化，需重新核对" : " · 工作资料"}` : "尚未建立本项目海外开发档案"}</span>
      <button type="button" className="primary-button" disabled={locked} onClick={() => void save()}>保存海外剧开发档案新版本</button></div>
  </section>;
}

function MarketSection({ data, disabled, setData }: { data: OverseasBible; disabled: boolean; setData: (value: OverseasBible) => void }) {
  const setPositioning = (key: keyof OverseasBible["positioning"], value: string) => setData({ ...data, positioning: { ...data.positioning, [key]: value } });
  return <div className="overseas-section">
    <div className="overseas-lead"><strong>先锁戏剧承诺，再替换文化载体</strong><p>不能只改人名和城市。每个关键节拍都要记录制度、关系距离、公开/私下表达与改变后的后果。</p></div>
    <div className="builder-card-fields">
      <TextArea label="跨文化仍成立的情绪承诺" value={data.positioning.universalPromise} disabled={disabled} onChange={value => setPositioning("universalPromise", value)} />
      <TextArea label="主类型标签" value={data.positioning.primaryTrope} disabled={disabled} onChange={value => setPositioning("primaryTrope", value)} />
      <TextArea label="辅助冲突（建议一至两个）" value={data.positioning.secondaryTropes} disabled={disabled} onChange={value => setPositioning("secondaryTropes", value)} />
      <TextArea label="人物关系发动机" value={data.positioning.relationshipEngine} disabled={disabled} onChange={value => setPositioning("relationshipEngine", value)} />
      <TextArea label="反方主动压力" value={data.positioning.antagonistPressure} disabled={disabled} onChange={value => setPositioning("antagonistPressure", value)} />
      <TextArea label="目标市场必须成立的文化前提" value={data.positioning.culturalPremises} disabled={disabled} onChange={value => setPositioning("culturalPremises", value)} />
      <TextArea label="原创边界" value={data.positioning.originalityBoundary} disabled={disabled} onChange={value => setPositioning("originalityBoundary", value)} />
      <TextArea label="付费卡点伦理与兑现" value={data.positioning.paywallEthics} disabled={disabled} onChange={value => setPositioning("paywallEthics", value)} />
    </div>
    <h3>黄金三集</h3><div className="overseas-episode-grid">{data.goldenThree.map((item, index) => <fieldset key={item.episode}><legend>EP{item.episode}</legend>
      {([ ["openingContradiction", "第一屏可行动矛盾"], ["activeChoice", "主角主动选择"], ["earnedPayoff", "本集真实兑现"], ["changedState", "结尾前改变的状态"], ["endQuestion", "更精确的下一问"] ] as const).map(([key, label]) =>
        <TextArea key={key} label={label} value={item[key]} disabled={disabled} rows={2} onChange={value => setData({ ...data, goldenThree: data.goldenThree.map((row, i) => i === index ? { ...row, [key]: value } : row) as OverseasBible["goldenThree"] })} />)}
    </fieldset>)}</div>
    <EditableList title="逐场本地化矩阵" count={data.localizationBeats.length} disabled={disabled} onAdd={() => setData({ ...data, localizationBeats: [...data.localizationBeats, { id: crypto.randomUUID(), sourceFunction: "", targetBehavior: "", institutionRule: "", relationshipDistance: "", expressionBoundary: "", changedConsequence: "", status: "provisional" }] })}>
      {data.localizationBeats.map((item, index) => <fieldset key={item.id}><legend>本地化节拍 {index + 1}</legend><div className="builder-card-fields">
        {([ ["sourceFunction", "原节拍戏剧功能"], ["targetBehavior", "目标市场行为"], ["institutionRule", "制度／规则"], ["relationshipDistance", "关系距离"], ["expressionBoundary", "公开／私下表达边界"], ["changedConsequence", "改变后的后果"] ] as const).map(([key, label]) => <TextArea key={key} label={label} value={item[key]} disabled={disabled} rows={2} onChange={value => setData({ ...data, localizationBeats: data.localizationBeats.map((row, i) => i === index ? { ...row, [key]: value } : row) })} />)}
        <label>核对状态<select value={item.status} disabled={disabled} onChange={event => setData({ ...data, localizationBeats: data.localizationBeats.map((row, i) => i === index ? { ...row, status: event.target.value as typeof item.status } : row) })}><option value="provisional">暂定</option><option value="researched">已查目标市场</option><option value="native_reviewed">母语／文化复核</option></select></label>
      </div><button type="button" className="secondary-button" disabled={disabled} onClick={() => setData({ ...data, localizationBeats: data.localizationBeats.filter((_, i) => i !== index) })}>移除此节拍</button></fieldset>)}
    </EditableList>
    <EditableList title="付费兑现梯子" count={data.paywallLadder.length} disabled={disabled} onAdd={() => setData({ ...data, paywallLadder: [...data.paywallLadder, { id: crypto.randomUUID(), episode: 1, payoff: "", changedState: "", nextDesireOrDanger: "", causedByCharacterAction: "" }] })}>
      {data.paywallLadder.map((item, index) => <fieldset key={item.id}><legend>卡点 {index + 1}</legend><div className="builder-card-fields"><label>集数<input type="number" min={1} value={item.episode} disabled={disabled} onChange={event => setData({ ...data, paywallLadder: data.paywallLadder.map((row, i) => i === index ? { ...row, episode: Number(event.target.value) } : row) })} /></label>
        {([ ["payoff", "先交付什么"], ["changedState", "状态怎样改变"], ["nextDesireOrDanger", "新的欲望或危险"], ["causedByCharacterAction", "由谁的什么行动造成"] ] as const).map(([key, label]) => <TextArea key={key} label={label} value={item[key]} disabled={disabled} rows={2} onChange={value => setData({ ...data, paywallLadder: data.paywallLadder.map((row, i) => i === index ? { ...row, [key]: value } : row) })} />)}
      </div><button type="button" className="secondary-button" disabled={disabled} onClick={() => setData({ ...data, paywallLadder: data.paywallLadder.filter((_, i) => i !== index) })}>移除此卡点</button></fieldset>)}
    </EditableList>
  </div>;
}

function DialogueSection({ data, disabled, setData }: { data: OverseasBible; disabled: boolean; setData: (value: OverseasBible) => void }) {
  const update = (key: "languageAuthority" | "translationPolicy" | "overallVoice", value: string) => setData({ ...data, dialogueBible: { ...data.dialogueBible, [key]: value } });
  return <div className="overseas-section"><div className="overseas-lead"><strong>锁声音，不锁字句</strong><p>固定的是字段与复核方法。角色名、例句、笑点、俚语、缩略和脏话尺度必须来自当前项目；没有正文样本就标暂定。</p></div>
    <div className="builder-card-fields"><TextArea label="目标语言正声" value={data.dialogueBible.languageAuthority} disabled={disabled} onChange={value => update("languageAuthority", value)} /><TextArea label="翻译／重写原则" value={data.dialogueBible.translationPolicy} disabled={disabled} onChange={value => update("translationPolicy", value)} /><TextArea label="全剧口吻" value={data.dialogueBible.overallVoice} disabled={disabled} onChange={value => update("overallVoice", value)} /></div>
    <h3>全局语义检查</h3>{data.dialogueBible.globalRules.map((item, index) => <fieldset key={item.id}><legend>{item.name}</legend><div className="builder-card-fields"><TextArea label="检查句" value={item.test} disabled={disabled} onChange={value => setData({ ...data, dialogueBible: { ...data.dialogueBible, globalRules: data.dialogueBible.globalRules.map((row, i) => i === index ? { ...row, test: value } : row) } })} /><TextArea label="项目边界" value={item.projectBoundary} disabled={disabled} onChange={value => setData({ ...data, dialogueBible: { ...data.dialogueBible, globalRules: data.dialogueBible.globalRules.map((row, i) => i === index ? { ...row, projectBoundary: value } : row) } })} /></div></fieldset>)}
    <EditableList title="本项目人物海外声纹" count={data.dialogueBible.characterVoices.length} disabled={disabled} onAdd={() => setData({ ...data, dialogueBible: { ...data.dialogueBible, characterVoices: [...data.dialogueBible.characterVoices, { id: crypto.randomUUID(), characterId: "", targetLanguageRegister: "", contractionsAndCadence: "", confrontationStyle: "", euphemismAndTaboo: "", codeSwitching: "", bilingualNote: "", readAloudEvidence: "", confidence: "provisional" }] } })}>
      {data.dialogueBible.characterVoices.map((item, index) => <fieldset key={item.id}><legend>{item.characterId || `人物声纹 ${index + 1}`}</legend><div className="builder-card-fields">
        {([ ["characterId", "人物ID／规范名"], ["targetLanguageRegister", "目标语言语域"], ["contractionsAndCadence", "缩略、句长与停连"], ["confrontationStyle", "对抗与接话方式"], ["euphemismAndTaboo", "委婉、禁语与评级边界"], ["codeSwitching", "语码切换"], ["bilingualNote", "双语开发说明"], ["readAloudEvidence", "口读证据／待检位置"] ] as const).map(([key, label]) => <TextArea key={key} label={label} value={item[key]} disabled={disabled} rows={2} onChange={value => setData({ ...data, dialogueBible: { ...data.dialogueBible, characterVoices: data.dialogueBible.characterVoices.map((row, i) => i === index ? { ...row, [key]: value } : row) } })} />)}
        <label>证据状态<select value={item.confidence} disabled={disabled} onChange={event => setData({ ...data, dialogueBible: { ...data.dialogueBible, characterVoices: data.dialogueBible.characterVoices.map((row, i) => i === index ? { ...row, confidence: event.target.value as typeof item.confidence } : row) } })}><option value="provisional">暂定／样本不足</option><option value="source_supported">本角色样本支持</option><option value="performance_checked">已口读／表演验证</option></select></label>
      </div><button type="button" className="secondary-button" disabled={disabled} onClick={() => setData({ ...data, dialogueBible: { ...data.dialogueBible, characterVoices: data.dialogueBible.characterVoices.filter((_, i) => i !== index) } })}>移除此人物声纹</button></fieldset>)}
    </EditableList>
  </div>;
}

function ActionSection({ data, disabled, setData }: { data: OverseasBible; disabled: boolean; setData: (value: OverseasBible) => void }) {
  const update = (key: "executableCriterion" | "verticalFramePolicy" | "onScreenTextPolicy" | "contentBoundary" | "productionNotePolicy", value: string) => setData({ ...data, actionBible: { ...data.actionBible, [key]: value } });
  return <div className="overseas-section"><div className="overseas-lead"><strong>动作圣经管镜头可执行性</strong><p>AI 仿真人采用最严的“单拍可生成”判据；真人和动画可按调度放宽。标点、尺度与镜头数量由本项目验证，不继承手册示例。</p></div>
    <div className="builder-card-fields"><label>制作载体<select value={data.actionBible.productionMode} disabled={disabled} onChange={event => setData({ ...data, actionBible: { ...data.actionBible, productionMode: event.target.value as OverseasBible["actionBible"]["productionMode"] } })}><option value="ai_photoreal">AI 仿真人</option><option value="live_action">真人拍摄</option><option value="comic_animation">漫剧／动画</option></select></label>
      <TextArea label="总执行判据" value={data.actionBible.executableCriterion} disabled={disabled} onChange={value => update("executableCriterion", value)} /><TextArea label="竖屏构图与主体焦点" value={data.actionBible.verticalFramePolicy} disabled={disabled} onChange={value => update("verticalFramePolicy", value)} /><TextArea label="画面内文字" value={data.actionBible.onScreenTextPolicy} disabled={disabled} onChange={value => update("onScreenTextPolicy", value)} /><TextArea label="尺度／敏感内容边界" value={data.actionBible.contentBoundary} disabled={disabled} onChange={value => update("contentBoundary", value)} /><TextArea label="每集制作备注制度" value={data.actionBible.productionNotePolicy} disabled={disabled} onChange={value => update("productionNotePolicy", value)} /></div>
    <h3>六条可执行基线</h3>{data.actionBible.rules.map((item, index) => <fieldset key={item.id}><legend>{index + 1}. {item.name}</legend><div className="builder-card-fields"><TextArea label="项目规则" value={item.rule} disabled={disabled} onChange={value => setData({ ...data, actionBible: { ...data.actionBible, rules: data.actionBible.rules.map((row, i) => i === index ? { ...row, rule: value } : row) } })} /><TextArea label="判据" value={item.test} disabled={disabled} onChange={value => setData({ ...data, actionBible: { ...data.actionBible, rules: data.actionBible.rules.map((row, i) => i === index ? { ...row, test: value } : row) } })} /><TextArea label="例外怎样登记" value={item.exceptionPolicy} disabled={disabled} onChange={value => setData({ ...data, actionBible: { ...data.actionBible, rules: data.actionBible.rules.map((row, i) => i === index ? { ...row, exceptionPolicy: value } : row) } })} /></div></fieldset>)}
  </div>;
}

function GateSection({ data, disabled, setData }: { data: OverseasBible; disabled: boolean; setData: (value: OverseasBible) => void }) {
  return <div className="overseas-section"><div className="overseas-lead"><strong>方法来源与项目结论分开</strong><p>来源摘要证明使用了哪一版公开方法，不证明项目内容已经通过母语、文化、法律或商业验证。</p></div>
    <div className="overseas-source-ledger">{data.sources.map(item => <article key={item.sourceId}><strong>{item.title}</strong><span>{item.version}</span><code>{item.checksum.slice(0, 12)}…</code><p>{item.use}</p></article>)}</div>
    <h3>正式写作前质量门</h3>{data.reviewGates.map((item, index) => <fieldset key={item.id}><legend>{item.name}</legend><div className="builder-card-fields"><label>状态<select value={item.status} disabled={disabled} onChange={event => setData({ ...data, reviewGates: data.reviewGates.map((row, i) => i === index ? { ...row, status: event.target.value as typeof item.status } : row) })}>{gateChoices.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><TextArea label="实际证据／处理说明" value={item.evidence} disabled={disabled} onChange={value => setData({ ...data, reviewGates: data.reviewGates.map((row, i) => i === index ? { ...row, evidence: value } : row) })} /></div></fieldset>)}
    <TextArea label="本项目补充说明" value={data.notes} disabled={disabled} onChange={value => setData({ ...data, notes: value })} />
  </div>;
}

function EditableList({ title, count, disabled, onAdd, children }: { title: string; count: number; disabled: boolean; onAdd: () => void; children: ReactNode }) {
  return <details className="builder-craft-group" open><summary>{title} · {count} 条</summary>{children}<button type="button" className="secondary-button" disabled={disabled} onClick={onAdd}>添加{title}</button></details>;
}
