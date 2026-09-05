"use client";

import { useEffect, useState } from "react";
import { ArrowRight, BookOpen, LoaderCircle, RefreshCw } from "lucide-react";
import type { Project } from "../../shared/types";
import type { BuilderReferenceSelection, ScriptBuilderState, ScriptBuilderSourceView } from "../../shared/script-builder";
import { builderApi as api } from "./builder-client";
import { BuilderCraftWorkspace } from "./builder-craft-workspace";
import { BuilderStructureWorkspace } from "./builder-structure-workspace";
import { BuilderExecutionSettings } from "./builder-execution-settings";
import { BuilderDeliveryWorkspace } from "./builder-delivery-workspace";
import { BuilderLocationRegistry } from "./builder-location-registry";
import { BuilderOverseasWorkspace } from "./builder-overseas-workspace";
import "./script-builder.css";


export function ScriptBuilderWorkbench({ projects, selectedProjectId, onSelectProject }: {
  projects: Project[];
  selectedProjectId: string | null;
  onSelectProject: (id: string) => void;
}) {
  const [catalog, setCatalog] = useState(projects);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [binding, setBinding] = useState(false);
  const [bindingError, setBindingError] = useState("");
  const refreshProjects = async () => {
    try { const response = await fetch("http://127.0.0.1:4317/api/projects?archived=true"); if (response.ok) setCatalog(await response.json()); }
    catch { setBindingError("项目目录列表暂不可读，请检查本机服务"); }
  };
  useEffect(() => { void refreshProjects(); }, [projects]);
  const project = catalog.find(item => item.id === selectedProjectId);
  const visibleProjects = catalog.filter(item => includeArchived || !item.archivedAt);
  return <div className="script-builder">
    <header className="builder-header">
      <div><span className="writing-kicker"><BookOpen size={16} /> 本土／海外双轨 · 逐步构建</span><h1>构建剧本</h1><p>先认清原著、目标市场和项目约定，再建立人物、因果与连续性。每一步只解决一个实际问题。</p></div>
      <label>当前项目<select aria-label="构建剧本项目" value={project?.id ?? ""} onChange={event => onSelectProject(event.target.value)}><option value="" disabled>选择项目</option>{visibleProjects.map(item => <option key={item.id} value={item.id}>{item.name}{item.archivedAt ? "（已归档）" : ""}</option>)}</select></label>
    </header>
    <div className="builder-project-tools"><label><input type="checkbox" checked={includeArchived} onChange={event => setIncludeArchived(event.target.checked)} /> 查看归档项目</label><button type="button" className="secondary-button" onClick={() => setBinding(value => !value)}>关联独立项目文件夹</button></div>
    {binding && <form className="writing-card builder-settings" onSubmit={async event => {
      event.preventDefault(); const form = new FormData(event.currentTarget); setBindingError("");
      try {
        const response = await fetch("http://127.0.0.1:4317/api/projects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: form.get("name"), rootPath: form.get("rootPath"), visualStyle: "custom" }) });
        const data = await response.json(); if (!response.ok) throw new Error(data.error);
        await refreshProjects(); onSelectProject(data.id); setBinding(false);
      } catch (reason) { setBindingError(reason instanceof Error ? reason.message : "关联失败"); }
    }}><label>项目名称<input name="name" required /></label><label>用户已创建的独立文件夹<input name="rootPath" required placeholder="选择自己的作品文件夹；不会复制到代码目录" /></label>
      <button type="button" className="secondary-button" onClick={async event => {
        const form = event.currentTarget.form;
        try { const response = await fetch("http://127.0.0.1:4317/api/system/choose-directory", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); const data = await response.json(); if (!response.ok) throw new Error(data.error); if (form && data.path) (form.elements.namedItem("rootPath") as HTMLInputElement).value = data.path; }
        catch (reason) { setBindingError(String(reason)); }
      }}>选择文件夹</button><button className="primary-button">关联项目</button>{bindingError && <p role="alert" className="builder-error builder-wide">{bindingError}</p>}
    </form>}
    <ol className="builder-steps" aria-label="构建剧本步骤">
      {[["项目立项与原著分析", "来源与方向", "builder-intake"], ["海外机制与双圣经", "海外项目按需启用", "builder-overseas"], ["人物、规则、声文与台词", "证据与压力测试", "builder-craft"], ["整体结构、分集与分场", "因果与节奏", "builder-structure"], ["五集正文、全剧复核与归档", "完稿不等于通过", "builder-delivery"]].map(([name, status, anchor], index) => <li key={name}><b>{index + 1}</b><a href={`#${anchor}`}><strong>{name}</strong><small>{status}</small></a></li>)}
    </ol>
    {project ? <BuilderProject key={project.id} project={project} /> : <p className="writing-notice">请选择要改编的项目。不同项目不会共用原著、人物或台词卡。</p>}
  </div>;
}

function BuilderProject({ project }: { project: Project }) {
  const [state, setState] = useState<ScriptBuilderState | null>(null);
  const [revision, setRevision] = useState(0);
  const [sourcePath, setSourcePath] = useState("");
  const [referencePath, setReferencePath] = useState("");
  const [documentId, setDocumentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api<ScriptBuilderState>(`${project.id}/builder`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) {
        // Keep the web shell readable during a rolling local update when an
        // older core process has not begun returning the new registry field.
        setState({ ...value,
          locations: value.locations ?? { draft: null, confirmed: null, usage: [] },
          overseas: value.overseas ?? { document: null, skillStatus: { installed: false, skillId: "overseas-writing-skill",
            publicVersion: null, authorization: "unknown", protectedRetrievalAvailable: false,
            message: "本机服务尚未返回海外剧模块状态，请重启本地服务后重试。" } },
        }); setError("");
      } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [project.id, revision]);

  const selected = state?.sources.find(item => item.document.id === documentId)
    ?? (state?.sources.length === 1 ? state.sources[0] : null);
  return <>
    {error && <p role="alert" className="builder-error">{error}</p>}
    <p id="builder-intake" className="builder-path">项目文件夹：{project.rootPath}</p>
    {state?.archived && <p className="builder-notice">已归档：只读查看与导出，不再写入、生成、重试或恢复任务。</p>}
    {state && state.folderStatus !== "available" && <form className="writing-card builder-import" onSubmit={async event => {
      event.preventDefault(); const form = new FormData(event.currentTarget);
      try { const response = await fetch(`http://127.0.0.1:4317/api/projects/${project.id}/relocate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rootPath: form.get("root") }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error); setRevision(value => value + 1); setNotice(`目录重新定位完成；${data.missing.length} 个未核验路径仍标缺失。`); }
      catch (reason) { setError(String(reason)); }
    }}><label>项目目录不可用，需要重新定位<input name="root" required placeholder="包含本项目身份清单的原文件夹新位置" /></label><button className="secondary-button">核验身份并重新定位</button></form>}
    {notice && <p role="status" className="builder-notice">{notice}</p>}
    <section className="writing-card">
      <div className="section-title"><div><p className="eyebrow">01 · 依据什么改编</p><h2>原著来源</h2></div><button type="button" className="secondary-button" disabled={busy} onClick={() => setRevision(value => value + 1)}><RefreshCw size={14} />重新核验</button></div>
      <p>只建立本地原文快照与章节索引，不调用模型、不开始写稿。流程手册和历史候选稿不能替代原著事实。</p>
      <form className="builder-import" onSubmit={async event => {
        event.preventDefault(); setBusy(true); setError(""); setNotice("");
        try {
          const result = await api<{ document: { id: string }; totalChapters: number }>(`${project.id}/source/import-path`, { method: "POST", body: JSON.stringify({ path: sourcePath.trim() }) });
          setDocumentId(result.document.id); setRevision(value => value + 1);
          setNotice(`已登记 ${result.totalChapters} 章；只完成来源索引，尚未完成剧情分析。`);
        } catch (reason) { setError(reason instanceof Error ? reason.message : "导入失败"); }
        finally { setBusy(false); }
      }}><label>原著文件绝对路径<input required value={sourcePath} onChange={event => setSourcePath(event.target.value)} placeholder="本地 TXT、MD 或 DOCX 文件" /></label><button className="primary-button" disabled={busy || !sourcePath.trim() || !!state?.archived || state?.folderStatus !== "available"}>{busy ? <LoaderCircle className="spin" size={15} /> : <BookOpen size={15} />}登记原著</button></form>
      {!state && !error && <p role="status">正在读取本项目来源…</p>}
      {state?.sources.length === 0 && <p className="builder-notice">还没有登记原著。已有剧本导入记录不会自动变成原著。</p>}
      {!!state?.sources.length && <>
        <label>查看原著版本<select aria-label="查看原著版本" value={selected?.document.id ?? ""} onChange={event => setDocumentId(event.target.value)}><option value="" disabled>有多个版本，请明确选择</option>{state.sources.map(item => <option key={item.document.id} value={item.document.id}>{item.document.name} · {item.document.checksum.slice(0, 10)} · {item.chapterCount}章</option>)}</select></label>
        <small>这是原文查看选择；不会静默更换已有写作任务的输入版本。</small>
      </>}
      {selected && <div className="builder-source">
        <strong>{selected.snapshotStatus === "verified" ? "快照哈希已核验" : "原著快照不可用，需检查"}</strong>
        <span className="builder-path">{selected.document.originalPath}</span>
        <code>SHA-256 {selected.document.checksum}</code>
        {selected.originalStatus !== "same" && <p className="builder-notice">{selected.originalStatus === "changed" ? "原文件已变化；下面显示的仍是已登记快照，不会自动替换。" : "原文件当前不可读；已登记快照独立保留。"}</p>}
        {selected.snapshotStatus === "verified" && <SourceReader key={`${selected.document.id}:${revision}`} projectId={project.id} documentId={selected.document.id} />}
      </div>}
      <form className="builder-import" onSubmit={async event => {
        event.preventDefault(); setBusy(true); setError(""); setNotice("");
        try {
          const result = await api<{ document: { name: string } }>(`${project.id}/builder/references/import`, { method: "POST", body: JSON.stringify({ path: referencePath.trim() }) });
          setReferencePath(""); setRevision(value => value + 1);
          setNotice(`已登记参考资料“${result.document.name}”；只有在改编约定中明确勾选用途后才会进入对应模型步骤。`);
        } catch (reason) { setError(reason instanceof Error ? reason.message : "参考资料登记失败"); }
        finally { setBusy(false); }
      }}><label>可选流程手册／格式模板／台词参考<input required value={referencePath} onChange={event => setReferencePath(event.target.value)} placeholder="本地 TXT、MD 或 DOCX；登记后仍不默认采用" /></label><button className="secondary-button" disabled={busy || !referencePath.trim() || !!state?.archived || state?.folderStatus !== "available"}>登记为可选参考</button></form>
      {!!state?.references.length && <small>已登记 {state.references.length} 份可选参考。未在下方明确勾选的资料不会进入任何模型输入。</small>}
    </section>
    {state && <section className="writing-card">
      <div className="section-title"><div><p className="eyebrow">02 · 本项目的边界</p><h2>改编约定</h2></div></div>
      <p>草稿可以只填一部分。确认后才形成执行配置；保存与确认均不创建正文任务，不批准旧稿，也不重置修订次数。</p>
      <BuilderSettings key={state.requirementsDraft?.artifact.id ?? "new"} projectId={project.id} state={state} onSaved={() => { setRevision(value => value + 1); setNotice("项目需求版本已保存；没有启动模型或改写正文。"); }} />
      <p className="builder-notice">历史导入批次 {state.legacyBatchCount} 份，仅作历史材料；不代表本轮改编已完稿。飞书、资产生成和分镜不在此步骤启动。</p>
    </section>}
    {state && <BuilderOverseasWorkspace key={`${state.requirementsConfirmed?.artifact.id ?? "draft"}:${state.overseas.document?.artifact.id ?? "new"}`} projectId={project.id} state={state} onSaved={() => { setRevision(value => value + 1); setNotice("海外剧开发档案已保存为项目内新版本；没有启动模型写作。"); }} />}
    {state && <BuilderCraftWorkspace key={state.requirementsConfirmed?.artifact.id} projectId={project.id} state={state} onSaved={() => setRevision(value => value + 1)} />}
    {state && <BuilderLocationRegistry key={`${state.locations.draft?.artifact.id ?? "new"}:${state.craft.analysis?.artifact.id ?? "none"}`} projectId={project.id} state={state} onSaved={() => setRevision(value => value + 1)} />}
    {state && <BuilderExecutionSettings key={state.execution.draft?.artifact.id ?? "new-execution"} projectId={project.id} state={state} onSaved={() => setRevision(value => value + 1)} />}
    {state && <BuilderStructureWorkspace projectId={project.id} state={state} onSaved={() => setRevision(value => value + 1)} />}
    {state && <BuilderDeliveryWorkspace projectId={project.id} state={state} onSaved={() => setRevision(value => value + 1)} />}
  </>;
}

function BuilderSettings({ projectId, state, onSaved }: { projectId: string; state: ScriptBuilderState; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const draft = state.requirementsDraft;
  const values = draft?.data ?? {};
  const [projectKind, setProjectKind] = useState<"standard" | "overseas">(values.projectKind ?? "standard");
  const [referenceSelections, setReferenceSelections] = useState<BuilderReferenceSelection[]>(values.referenceSelections ?? []);
  const locked = busy || state.archived || state.folderStatus !== "available";
  const baseRequirementsComplete = (["sourceDocumentId", "sourceChapterStart", "sourceChapterEnd", "episodeCount", "episodeSeconds",
    "minSeconds", "maxSeconds", "audience", "genre", "tone", "format", "fidelity", "direction"] as const)
    .every(key => !!values[key]);
  const overseasRequirementsComplete = values.projectKind !== "overseas" || (["targetTerritory", "platformModel", "languageMode",
    "contentRating", "productionFootprint", "rightsStatus"] as const).every(key => !!values[key]);
  const requirementsComplete = baseRequirementsComplete && overseasRequirementsComplete;
  return <form className="builder-settings" onChange={() => setDirty(true)} onSubmit={async event => {
    event.preventDefault(); const fields = new FormData(event.currentTarget); setBusy(true); setError("");
    const data: Record<string, unknown> = {};
    for (const [key, value] of fields.entries()) if (String(value).trim()) data[key] = ["episodeCount", "episodeSeconds", "minSeconds", "maxSeconds", "sourceChapterStart", "sourceChapterEnd"].includes(key) ? Number(value) : String(value).trim();
    data.referenceSelections = referenceSelections;
    try { await api(`${projectId}/builder/requirements`, { method: "PUT", body: JSON.stringify({ data, expectedId: draft?.artifact.id ?? null }) }); onSaved(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "保存失败"); }
    finally { setBusy(false); }
  }}>
    <fieldset className="builder-wide builder-track-picker"><legend>剧本轨道</legend>
      <label>项目类型<select name="projectKind" value={projectKind} disabled={locked} onChange={event => { setDirty(true); setProjectKind(event.target.value as "standard" | "overseas"); }}><option value="standard">本土／通用剧本</option><option value="overseas">海外短剧</option></select></label>
      <p>{projectKind === "overseas" ? "启用目标市场准入、付费机制、本地化矩阵、海外台词圣经、动作与场景圣经，以及云端机制库门禁。" : "保留原有构建流程，不强制海外市场字段。"}</p>
    </fieldset>
    {projectKind === "overseas" && <fieldset className="builder-wide builder-overseas-intake"><legend>海外项目准入信息</legend><div className="builder-card-fields">
      <label>目标国家／地区<input name="targetTerritory" defaultValue={values.targetTerritory ?? ""} placeholder="例如：美国／英语北美；不要只写海外" disabled={locked} /></label>
      <label>平台与商业模式<input name="platformModel" defaultValue={values.platformModel ?? ""} placeholder="例如：竖屏应用内付费／广告解锁" disabled={locked} /></label>
      <label>语言工作模式<select name="languageMode" defaultValue={values.languageMode ?? ""} disabled={locked}><option value="">待选择</option><option value="english_only">目标语言直接创作</option><option value="bilingual">双语并行开发</option><option value="chinese_room">中文开发稿，目标语言待本地化</option><option value="mainland_to_overseas">大陆项目转海外版</option></select></label>
      <label>内容评级与平台红线<input name="contentRating" defaultValue={values.contentRating ?? ""} placeholder="例如：TV-14／平台自定义尺度" disabled={locked} /></label>
      <label>制作载体<input name="productionFootprint" defaultValue={values.productionFootprint ?? ""} placeholder="AI 仿真人／真人／漫剧动画" disabled={locked} /></label>
      <label>改编权利状态<select name="rightsStatus" defaultValue={values.rightsStatus ?? ""} disabled={locked}><option value="">待选择</option><option value="owned">自有原创</option><option value="licensed">已取得授权</option><option value="permission_granted">已获明确许可</option><option value="public_domain">公版素材</option><option value="user_provided_unverified">用户提供，待核验</option><option value="unknown">未知／尚未核验</option></select></label>
    </div><small>这些字段只登记本项目事实；不会从其他海外剧继承人物、台词、笑点或敏感尺度。</small></fieldset>}
    <label className="builder-wide">本轮改编原著版本<select name="sourceDocumentId" defaultValue={values.sourceDocumentId ?? ""} disabled={locked}><option value="">待选择，不自动继承查看版本</option>{state.sources.map(item => <option key={item.document.id} value={item.document.id} disabled={item.snapshotStatus !== "verified"}>{item.document.name} · {item.document.checksum.slice(0, 10)}</option>)}</select></label>
    {!!state.references.length && <fieldset className="builder-wide"><legend>本项目显式参考资料</legend>
      <small>逐份选择用途；流程参考不提供剧情事实，格式模板不提供人物设定，台词参考不冒充原著声纹。</small>
      {state.references.map(item => {
        const selected = referenceSelections.find(value => value.documentId === item.document.id);
        return <div className="builder-reference-row" key={item.document.id}>
          <label><input type="checkbox" checked={!!selected} disabled={locked || item.snapshotStatus !== "verified"} onChange={event => {
            setDirty(true); setReferenceSelections(current => event.target.checked
              ? [...current, { documentId: item.document.id, purpose: "process_reference", note: "" }]
              : current.filter(value => value.documentId !== item.document.id));
          }} />{item.document.name} · {item.document.checksum.slice(0, 10)}</label>
          <select aria-label={`${item.document.name}用途`} value={selected?.purpose ?? "process_reference"} disabled={locked || !selected} onChange={event => {
            setDirty(true); setReferenceSelections(current => current.map(value => value.documentId === item.document.id
              ? { ...value, purpose: event.target.value as BuilderReferenceSelection["purpose"] } : value));
          }}><option value="process_reference">流程参考</option><option value="format_template">格式模板</option><option value="style_reference">台词／表达参考</option></select>
          <input aria-label={`${item.document.name}使用说明`} value={selected?.note ?? ""} disabled={locked || !selected} placeholder="可选：具体学习什么" onChange={event => {
            setDirty(true); setReferenceSelections(current => current.map(value => value.documentId === item.document.id ? { ...value, note: event.target.value } : value));
          }} />
        </div>;
      })}
    </fieldset>}
    {([ ["sourceChapterStart", "取材开始章"], ["sourceChapterEnd", "取材结束章"], ["episodeCount", "总集数"], ["episodeSeconds", "单集目标秒数"], ["minSeconds", "单集最短秒数"], ["maxSeconds", "单集最长秒数"] ] as const).map(([key, label]) => <label key={key}>{label}<input name={key} type="number" min="1" max={key === "episodeCount" ? 500 : undefined} defaultValue={values[key] ?? ""} placeholder="待设置" disabled={locked} /></label>)}
    {([ ["audience", "受众"], ["genre", "类型"], ["tone", "情绪基调"], ["format", "表达形式／画幅"] ] as const).map(([key, label]) => <label key={key}>{label}<input name={key} defaultValue={values[key] ?? ""} placeholder="待设置" disabled={locked} /></label>)}
    <label>改编忠实度<select name="fidelity" defaultValue={values.fidelity ?? ""} disabled={locked}><option value="">待选择</option><option value="close">贴近原著</option><option value="balanced">保留核心，允许结构调整</option><option value="free">自由改编，变更仍需留痕</option></select></label>
    <label className="builder-wide">改编方向<textarea name="direction" rows={3} defaultValue={values.direction ?? ""} disabled={locked} placeholder="说明主要驱动力与表达方向。已明确的方向不重复发散。" /></label>
    <label className="builder-wide">范围补充／本项目特别要求<textarea name="scopeNotes" rows={2} defaultValue={values.scopeNotes ?? ""} disabled={locked} /></label>
    <div className="builder-wide builder-save"><span>{state.requirementsConfirmed ? `已确认需求 v${state.requirementsConfirmed.artifact.version}；当前草稿 v${draft?.artifact.version ?? 0}` : "需求未确认。空项仍为待设置，不借用旧项目参数。"}</span><button className="secondary-button" disabled={locked}>保存需求草稿</button>
      <button type="button" className="primary-button" disabled={locked || dirty || !draft || !requirementsComplete || state.requirementsConfirmed?.artifact.metadata.draftId === draft?.artifact.id} onClick={async () => {
        if (!draft) return; setBusy(true); setError("");
        try { await api(`${projectId}/builder/requirements/confirm`, { method: "POST", body: JSON.stringify({ draftId: draft.artifact.id }) }); onSaved(); }
        catch (reason) { setError(reason instanceof Error ? reason.message : "确认失败"); }
        finally { setBusy(false); }
      }}>确认已保存的需求与方向</button>
    </div>
    {state.config && !draft && <p className="builder-wide builder-notice">检测到历史执行配置。它不会自动填入新需求或批准本轮重建；请按当前作品明确填写。</p>}
    {dirty && <p className="builder-wide builder-notice">有未保存的修改，请先保存草稿再确认。</p>}
    {error && <p role="alert" className="builder-error builder-wide">{error}</p>}
  </form>;
}

function SourceReader({ projectId, documentId }: { projectId: string; documentId: string }) {
  const [chapter, setChapter] = useState<number | null>(null);
  const [view, setView] = useState<ScriptBuilderSourceView | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api<ScriptBuilderSourceView>(`${projectId}/builder/sources/${documentId}${chapter == null ? "" : `?chapter=${chapter}`}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setView(value); setError(""); } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [projectId, documentId, chapter]);
  return <div className="builder-reader">
    <label>章节核对<select aria-label="章节核对" value={chapter ?? ""} onChange={event => { setChapter(Number(event.target.value)); setError(""); }}><option value="" disabled>选择一章查看原文与行号</option>{view?.chapters.map(item => <option key={item.number} value={item.number}>{item.number}. {item.title}</option>)}</select></label>
    <small>章节序号连续排列；分卷重启的原章号保留在标题中。行号以规范换行后的原文为准。</small>
    {error && <p role="alert" className="builder-error">{error}</p>}
    {chapter != null && !error && view?.selected?.number !== chapter && <p role="status">正在读取所选章节…</p>}
    {!error && view?.selected?.number === chapter && view.selected && <><strong>原文 L{view.selected.startLine}–L{view.selected.endLine} · {view.selected.title}</strong><pre>{view.selected.lines?.map(line => `L${line.number}  ${line.text}`).join("\n") ?? view.selected.text}</pre></>}
  </div>;
}
