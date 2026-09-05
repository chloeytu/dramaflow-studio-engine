"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, FolderOpen, ImagePlus, Link, LoaderCircle, MessageSquareText, RefreshCw, Search, Send, Sparkles, Users, X } from "lucide-react";
import type { Project, ProjectAssetDefinition, ProjectAssetVariant, ProjectAssetGenerationAttempt, ProjectAssetLibraryImportPreview, ProjectAssetOccurrence, ProjectCharacterDisplayRole } from "../../shared/types";
import { requestHeaders } from "../../shared/http";

const API = "http://127.0.0.1:4317";
interface CharacterLibrarySnapshot {
  definitions: ProjectAssetDefinition[];
  variants: ProjectAssetVariant[];
  occurrences: ProjectAssetOccurrence[];
  attempts: ProjectAssetGenerationAttempt[];
  summary: { characterCount: number; identityCount: number; stateCount: number; wardrobeCount: number; readyCount: number; missingFileCount: number };
}
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, headers: requestHeaders(init) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? "角色库操作失败");
  return value as T;
}
const typeName = (variant: ProjectAssetVariant) => variant.variantType === "identity" ? "身份卡" : variant.variantType === "look" ? "剧情换装" : "状态卡";
const imageUrl = (variant: ProjectAssetVariant) => `${API}/api/project-asset-variants/${variant.id}/file?v=${variant.checksum ?? variant.updatedAt}`;
const roleOrder: Record<ProjectCharacterDisplayRole, number> = { lead: 0, antagonist: 1, supporting: 2 };
const roleName: Record<ProjectCharacterDisplayRole, string> = { lead: "主角", antagonist: "反派", supporting: "配角" };
const cardOrder: Record<ProjectAssetVariant["variantType"], number> = { identity: 0, look: 1, state: 2, age_phase: 3, base: 4, view: 4, lighting: 4 };

export function CharacterAssetLibraryPanel({ project }: { project: Project }) {
  const [snapshot, setSnapshot] = useState<CharacterLibrarySnapshot | null>(null);
  const [query, setQuery] = useState("");
  const [phase, setPhase] = useState("all");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<ProjectAssetLibraryImportPreview | null>(null);
  const [message, setMessage] = useState("");
  const [remake, setRemake] = useState<{ definition: ProjectAssetDefinition; variant: ProjectAssetVariant } | null>(null);
  const [remakeAction, setRemakeAction] = useState<"revise" | "new_look">("revise");
  const [remakeInstruction, setRemakeInstruction] = useState("");
  const [remakeLookLabel, setRemakeLookLabel] = useState("");
  const [remakeReply, setRemakeReply] = useState("");
  const [remakeError, setRemakeError] = useState("");
  const reload = useCallback(async () => {
    try { setSnapshot(await request<CharacterLibrarySnapshot>(`/api/projects/${project.id}/character-assets`)); setError(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "角色库读取失败"); }
  }, [project.id]);
  useEffect(() => { void reload(); const interval = window.setInterval(() => void reload(), 10000); return () => window.clearInterval(interval); }, [reload]);
  const groups = useMemo(() => (snapshot?.definitions ?? []).map((definition) => ({
    definition, variants: (snapshot?.variants ?? []).filter((variant) => variant.assetId === definition.id),
  })).filter(({ definition, variants }) => (!query || `${definition.canonicalName} ${definition.aliases.join(" ")}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())) && (phase === "all" || variants.some((variant) => variant.label === phase))).sort((left, right) => {
    const leftRole = left.definition.displayRole ?? (left.definition.tier === "hero" ? "lead" : "supporting");
    const rightRole = right.definition.displayRole ?? (right.definition.tier === "hero" ? "lead" : "supporting");
    return roleOrder[leftRole] - roleOrder[rightRole] || left.definition.canonicalName.localeCompare(right.definition.canonicalName, "zh-CN");
  }), [snapshot, query, phase]);
  const phases = [...new Set((snapshot?.variants ?? []).filter((variant) => variant.variantType !== "identity").map((variant) => variant.label))].sort();
  const act = async (operation: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await operation(); } catch (cause) { setError(cause instanceof Error ? cause.message : "角色库操作失败"); }
    finally { setBusy(false); }
  };
  const openRemake = (definition: ProjectAssetDefinition, variant: ProjectAssetVariant) => {
    setRemake({ definition, variant });
    setRemakeAction(variant.variantType === "identity" ? "new_look" : "revise");
    setRemakeInstruction("");
    setRemakeLookLabel("");
    setRemakeReply("");
    setRemakeError("");
    setError("");
  };
  const submitRemake = async () => {
    if (!remake) return;
    setBusy(true); setError(""); setRemakeError(""); setRemakeReply("");
    try {
      const result = await request<{ variant: ProjectAssetVariant; action: "revise" | "new_look"; count: number }>(`/api/project-asset-variants/${remake.variant.id}/codex-remake`, {
        method: "POST",
        body: JSON.stringify({ action: remakeAction, instruction: remakeInstruction, lookLabel: remakeAction === "new_look" ? remakeLookLabel : undefined }),
      });
      const reply = result.action === "new_look"
        ? `已基于身份母版新建“${result.variant.label}”，并交给 Codex 制作。生成完成后会自动出现在这个角色的右侧。`
        : `已保留旧版本，并把“${result.variant.label}”按你的意见交给 Codex 重新制作。`;
      setRemake({ ...remake, variant: result.variant });
      setRemakeAction("revise");
      setRemakeInstruction("");
      setRemakeLookLabel("");
      setRemakeReply(reply);
      setMessage(reply);
      await reload();
    } catch (cause) {
      setRemakeError(cause instanceof Error ? cause.message : "Codex 角色卡重新制作失败");
    } finally { setBusy(false); }
  };
  const importBody = () => JSON.stringify({ sourceRoot: `${project.rootPath}/资料库/人物库`, categories: ["character", "wardrobe"] });
  return <><section id="character-asset-library" className="character-library-panel" aria-label="角色库">
    <header className="character-library-head">
      <div><p className="eyebrow">人物身份 · 剧情换装 · 状态变化</p><h3><Users size={23} />角色库</h3><small>全剧具名人物统一管理；默认关联本地终稿，重新制作时保留历史版本。</small></div>
      <div className="character-library-metrics"><span><b>{snapshot?.summary.characterCount ?? 0}</b> 位人物</span><span><b>{(snapshot?.summary.identityCount ?? 0) + (snapshot?.summary.stateCount ?? 0)}</b> 身份 / 状态卡</span><span><b>{snapshot?.summary.wardrobeCount ?? 0}</b> 换装卡</span><span><b>{snapshot?.summary.readyCount ?? 0}</b> 图已就绪</span></div>
    </header>
    <div className="character-library-toolbar">
      <label><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索角色名或别名" aria-label="搜索角色名或别名" /></label>
      <select aria-label="剧情阶段" value={phase} onChange={(event) => setPhase(event.target.value)}><option value="all">全部剧情阶段</option>{phases.map((label) => <option key={label} value={label}>{label}</option>)}</select>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => void reload()}><RefreshCw size={14} />刷新角色库</button>
      <button type="button" className="primary-button" disabled={busy} onClick={() => void act(async () => setPreview(await request<ProjectAssetLibraryImportPreview>(`/api/projects/${project.id}/asset-library/import-preview`, { method: "POST", body: importBody() })))}>{busy ? <LoaderCircle className="spin" size={14} /> : <Link size={14} />}关联本项目已有角色卡</button>
    </div>
    <p className="character-library-path">人物事实源：{project.rootPath}/资料库/人物库</p>
    {error && <div className="writing-blocker" role="alert"><AlertTriangle size={16} />{error}</div>}
    {message && <p className="character-library-notice" role="status"><Check size={16} />{message}</p>}
    {preview && <div className="character-library-import-preview"><div><strong>关联预览：{preview.summary.character} 张身份/状态卡，{preview.summary.wardrobe} 张换装卡</strong><p>按正式姓名和剧情阶段登记；历史图片不设为当前，原文件不移动、不覆盖。</p></div><button type="button" className="primary-button" disabled={busy || !preview.files.length} onClick={() => void act(async () => {
      const result = await request<{ applied: unknown[] }>(`/api/projects/${project.id}/asset-library/import-apply`, { method: "POST", body: importBody() });
      setMessage(`已关联 ${result.applied.length} 张角色卡；重复导入不会重复建人物或图片版本。`); setPreview(null); await reload();
    })}><Check size={14} />确认关联</button><button type="button" className="secondary-button" onClick={() => setPreview(null)}><X size={14} />取消</button></div>}
    {!snapshot ? <div className="character-library-empty"><LoaderCircle className="spin" size={22} />正在读取角色库…</div> : !groups.length ? <div className="character-library-empty"><ImagePlus size={25} /><strong>{query || phase !== "all" ? "没有符合筛选的角色" : "还没有关联角色卡"}</strong><p>点击上方“关联本项目已有角色卡”，可直接登记人物库中的终稿。</p></div> : <div className="character-library-grid">
      {groups.map(({ definition, variants }) => {
        const identity = variants.find((variant) => variant.variantType === "identity") ?? variants[0];
        const scoped = phase === "all" ? variants : variants.filter((variant) => variant.label === phase);
        const shown = [...new Map([identity, ...scoped].filter(Boolean).map((variant) => [variant.id, variant])).values()].sort((a, b) => cardOrder[a.variantType] - cardOrder[b.variantType] || a.label.localeCompare(b.label, "zh-CN"));
        const cover = identity ?? shown[0];
        const rail = shown.filter((variant) => variant.id !== cover?.id);
        const displayRole = definition.displayRole ?? (definition.tier === "hero" ? "lead" : "supporting");
        const hasAdditionalCards = variants.some((variant) => variant.id !== cover?.id);
        return <article className={`character-library-card ${hasAdditionalCards ? "is-expanded" : "is-compact"}`} key={definition.id} data-character-name={definition.canonicalName}>
          <header><h4>{definition.canonicalName}<em>{roleName[displayRole]}</em></h4><span>{variants.filter((variant) => variant.imagePath && variant.status === "ready").length} / {variants.length} 图可用</span></header>
          <div className="character-library-cover">{cover?.imagePath ? <a href={imageUrl(cover)} target="_blank" rel="noreferrer" title={`查看${definition.canonicalName}完整角色卡`}><img src={imageUrl(cover)} alt={`${definition.canonicalName} ${cover.label}`} /></a> : <div><ImagePlus size={24} />等待角色卡</div>}</div>
          <div className="character-library-card-copy"><strong>{cover ? `${typeName(cover)} · ${cover.label}` : "身份待建立"}</strong><small>已关联本地图片；{cover?.review?.decision === "pass" ? "已审核" : "不等同于自动质检通过"}</small>{cover && <div className="character-library-card-actions"><button type="button" className="character-library-icon-button" title="在访达中显示" aria-label={`在访达中显示${definition.canonicalName}${cover.label}`} disabled={busy || !cover.imagePath} onClick={() => void act(async () => { await request(`/api/project-asset-variants/${cover.id}/reveal`, { method: "POST" }); })}><FolderOpen size={14} /></button><button type="button" className="character-library-icon-button is-remake" title="与 Codex 对话重新制作" aria-label={`重新制作${definition.canonicalName}${cover.label}`} disabled={busy} onClick={() => openRemake(definition, cover)}><Sparkles size={14} /></button></div>}</div>
          {hasAdditionalCards && <details className="character-library-variants" open>
            <summary>母版右侧 · 变装与状态（{rail.length}）</summary>
            <div>{rail.map((variant) => <div className="character-library-variant" key={variant.id}>
              {variant.imagePath && <a href={imageUrl(variant)} target="_blank" rel="noreferrer"><img loading="lazy" src={imageUrl(variant)} alt={`${definition.canonicalName} ${variant.label}完整卡`} /></a>}
              <header><strong>{variant.label}</strong><span>{typeName(variant)}{variant.status === "stale" ? " · 已失效" : ""}</span></header>
              <small className="character-library-episodes">{(() => { const episodes = [...new Set(snapshot.occurrences.filter((occurrence) => occurrence.variantId === variant.id).map((occurrence) => occurrence.episodeNumber))].sort((a, b) => a - b); return episodes.length ? `对应 EP${episodes.map((episode) => String(episode).padStart(2, "0")).join("、EP")}` : "全剧通用"; })()}</small>
              <small>{snapshot.attempts.filter((attempt) => attempt.variantId === variant.id).length} 个历史版本 · {variant.checksum?.slice(0, 12) ?? "无哈希"}</small>
              <div className="character-library-card-actions"><button type="button" className="character-library-icon-button" title="在访达中显示" aria-label={`在访达中显示${definition.canonicalName}${variant.label}`} disabled={busy || !variant.imagePath} onClick={() => void act(async () => { await request(`/api/project-asset-variants/${variant.id}/reveal`, { method: "POST" }); })}><FolderOpen size={14} /></button><button type="button" className="character-library-icon-button is-remake" title="与 Codex 对话重新制作" aria-label={`重新制作${definition.canonicalName}${variant.label}`} disabled={busy} onClick={() => openRemake(definition, variant)}><Sparkles size={14} /></button></div>
            </div>)}{!rail.length && <small>当前没有额外变装或状态卡</small>}</div>
          </details>}
        </article>;
      })}
    </div>}
  </section>{remake && <div className="modal-backdrop character-remake-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setRemake(null); }}><form className="modal character-remake-modal" role="dialog" aria-modal="true" aria-labelledby="character-remake-title" onSubmit={(event) => { event.preventDefault(); void submitRemake(); }}>
    <header className="modal-head"><div><p className="eyebrow">CODEX 角色卡对话</p><h3 id="character-remake-title">{remake.definition.canonicalName} · {remake.variant.label}</h3><p>身份母版会自动锁定。你只需要说清楚想改什么，或剧情里需要什么新服装。</p></div><button type="button" aria-label="关闭" disabled={busy} onClick={() => setRemake(null)}><X size={18} /></button></header>
    <div className="character-remake-chat"><div className="character-remake-assistant"><MessageSquareText size={16} /><p>我可以修改当前角色卡，也可以基于身份母版新增一套剧情服装。新增服装会作为独立卡片保留，不覆盖身份母版。</p></div>{remakeReply && <div className="character-remake-assistant is-success"><Check size={16} /><p>{remakeReply}</p></div>}</div>
    {remakeError && <div className="writing-blocker" role="alert"><AlertTriangle size={16} />{remakeError}</div>}
    <div className="character-remake-mode" role="group" aria-label="重新制作方式"><button type="button" className={remakeAction === "revise" ? "active" : ""} onClick={() => setRemakeAction("revise")}>修改当前卡</button><button type="button" className={remakeAction === "new_look" ? "active" : ""} onClick={() => setRemakeAction("new_look")}>新增剧情服装</button></div>
    {remakeAction === "new_look" && <label>新服装名称<input value={remakeLookLabel} maxLength={80} required placeholder="例如：进城卖药、雪夜逃亡、宴席正装" onChange={(event) => setRemakeLookLabel(event.target.value)} /></label>}
    <label>{remakeAction === "new_look" ? "告诉 Codex 这套服装出现在哪段剧情、需要什么效果" : "告诉 Codex 当前角色卡需要怎么改"}<textarea value={remakeInstruction} rows={5} maxLength={4000} required placeholder={remakeAction === "new_look" ? "例如：EP12去县城卖药，方便走动的农家冬装，朴素但干净，和冰雪初遇那套明显不同。" : "例如：保留人物和衣服款式，只把袖口改窄、鞋子改成旧布鞋，所有视图保持一致。"} onChange={(event) => setRemakeInstruction(event.target.value)} /></label>
    <footer className="character-remake-actions"><button type="button" className="secondary-button" disabled={busy} onClick={() => setRemake(null)}>取消</button><button type="submit" className="primary-button" disabled={busy || !remakeInstruction.trim() || (remakeAction === "new_look" && !remakeLookLabel.trim())}>{busy ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />}{remakeAction === "new_look" ? "交给 Codex 新增服装" : "交给 Codex 重新制作"}</button></footer>
  </form></div>}</>;
}
