"use client";

import {
  AlertTriangle,
  Archive,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  CircleDot,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileText,
  FileSpreadsheet,
  Film,
  FolderOpen,
  Gauge,
  ImagePlus,
  Layers3,
  Library,
  LoaderCircle,
  LogIn,
  MonitorPlay,
  MoreHorizontal,
  Minus,
  Pause,
  PenLine,
  Play,
  Plus,
  RefreshCw,
  Search,
  Scissors,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Upload,
  UserRound,
  Users,
  X,
  XCircle,
} from "lucide-react";
import { type DragEvent, FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Batch,
  DashboardData,
  EpisodeWritingState,
  GenerationTask,
  JimengAccountId,
  NovelDownloadFormat,
  NovelDownloadJob,
  NovelLibraryItem,
  NovelPreview,
  NovelProvider,
  NovelProviderId,
  NovelSearchResult,
  SeriesAnalysisCapabilities,
  SeriesAnalysisJob,
  Platform,
  PlatformAccountId,
  Project,
  ProjectAssetDefinition,
  ProjectAssetExtractionCategory,
  ProjectAssetExtractionDraftItem,
  ProjectAssetExtractionRun,
  ProjectAssetGenerationAttempt,
  ProjectAssetWorkflowPlan,
  ProjectAssetWorkflowRun,
  ProjectAssetOccurrence,
  ProjectAssetPlan,
  ProjectAssetVariant,
  ProjectCharacterDisplayRole,
  ProjectVisualStyle,
  StoryboardAssetKind,
  StoryboardAssetSlot,
  StoryboardAutomationSettings,
  StoryboardReferenceKind,
  StoryboardScope,
  StoryboardShot,
  StoryboardShotStatus,
  XiaoyunqueAccountId,
} from "../shared/types";
import { requestHeaders } from "../shared/http";
import { coalesceAsync } from "../shared/async-control";
import { formatSeriesToolMessage } from "../shared/series-tool-display";
import { compareSceneDefinitionsByNarrativeOrder } from "../shared/project-asset-order";
import { WorkCenter } from "./components/work-center";
import { AutoEditWorkflow, PlatformAccountSettings } from "./components/auto-edit-workflow";
import { ScriptKnowledgeWorkbench } from "./components/script-knowledge-workbench";
import { ScriptBuilderWorkbench } from "./components/script-builder-workbench";
import { CharacterAssetLibraryPanel } from "./components/character-asset-library";

const API = "http://127.0.0.1:4317";

interface WardrobePlanPreview {
  readOnly: true;
  characterCount: number;
  proposedLookCount: number;
  proposedAssignmentCount: number;
  changedBindingCount: number;
  preservedLockedCount: number;
  newLookRequirements: Array<{ characterName: string; label: string }>;
  assetAudit: {
    existingImageSlotCount: number;
    includedUniqueChecksumCount: number;
    missingFileCount: number;
  };
}

interface DevelopmentAssetPreview {
  sourcePath: string;
  planningVersion: string;
  warnings: string[];
  summary: {
    episodeCount: number;
    assetCount: number;
    variantCount: number;
    individualCount: number;
    ensembleCount: number;
    crowdCount: number;
    sceneCount: number;
    propCount: number;
    requiredReferenceCount: number;
  };
}

const VISUAL_STYLE_OPTIONS: Array<{ value: ProjectVisualStyle; label: string }> = [
  { value: "modern", label: "现代现实" },
  { value: "tang", label: "唐朝" },
  { value: "song", label: "宋朝" },
  { value: "ming", label: "明朝" },
  { value: "sci_fi", label: "科幻" },
  { value: "post_apocalyptic", label: "末世" },
  { value: "custom", label: "自定义（未填写时待设置）" },
];

const storyboardStatusMeta: Record<StoryboardShotStatus, string> = {
  needs_assets: "等待资产图",
  ready: "资产已齐",
  prompt_ready: "提示词已准备",
  queued: "等待生成",
  generating: "故事板生成中",
  validating: "正在校验",
  generated: "故事板已生成",
  skipped: "已跳过（不阻塞）",
  failed: "生成失败",
};

const projectAssetStatusName: Record<ProjectAssetVariant["status"], string> = {
  planned: "已规划",
  needs_reference: "需身份参考",
  needs_generation: "待生成",
  generating: "生成中",
  reviewing: "审核中",
  ready: "图片已就绪",
  stale: "已失效",
  validation_failed: "校验失败",
  needs_review: "待审核",
  archived: "已归档",
};

function projectAssetPhase(variant: ProjectAssetVariant) {
  const codePhase = /^A(\d{1,3})-/.exec(variant.variantCode)?.[1];
  if (codePhase) return `${codePhase}岁`;
  const phase = variant.label.split("·", 1)[0]?.trim();
  return phase && phase !== "身份母版" ? phase : "默认年龄阶段";
}

function matchingIdentityVariant(
  look: ProjectAssetVariant,
  identities: ProjectAssetVariant[],
) {
  const phase = projectAssetPhase(look);
  return identities.find((identity) => projectAssetPhase(identity) === phase) ?? identities[0] ?? null;
}

const ANONYMOUS_PRODUCTION_ROLE_NAME = /^(?:导演|副导演|执行导演|制片|制片人|场记|摄影师|摄影指导|灯光师|录音师|化妆师|造型师|爆破师|特技协调(?:员)?|director|assistant director|producer|script supervisor|cinematographer|gaffer|sound mixer|makeup artist|stylist|stunt coordinator)$/i;

function projectAssetDefinitionIsPrincipal(
  definition: ProjectAssetDefinition,
  occurrences: ProjectAssetOccurrence[],
) {
  if (definition.kind !== "character_individual" || definition.tier !== "hero") return false;
  if (!ANONYMOUS_PRODUCTION_ROLE_NAME.test(definition.canonicalName.trim())) return true;
  const sceneCount = new Set(occurrences
    .filter((occurrence) => occurrence.assetId === definition.id)
    .map((occurrence) => `${occurrence.episodeNumber}:${occurrence.sceneKey}`)).size;
  return sceneCount >= 8;
}

function PrincipalCharacterAssetStudio({
  definitions,
  variants,
  occurrences,
  busy,
  onGenerate,
  onUploadReference,
  onUploadImage,
  onReveal,
  onOpenWardrobeFolder,
}: {
  definitions: ProjectAssetDefinition[];
  variants: ProjectAssetVariant[];
  occurrences: ProjectAssetOccurrence[];
  busy: string | null;
  onGenerate: (variantIds: string[]) => Promise<void>;
  onUploadReference: (variantId: string, file: File) => Promise<void>;
  onUploadImage: (variant: ProjectAssetVariant, file: File) => Promise<void>;
  onReveal: (variant: ProjectAssetVariant, canonicalName: string) => Promise<void>;
  onOpenWardrobeFolder: (canonicalName: string) => Promise<void>;
}) {
  const principals = definitions
    .filter((definition) => projectAssetDefinitionIsPrincipal(definition, occurrences))
    .sort((left, right) => left.canonicalName.localeCompare(right.canonicalName));
  if (!principals.length) return null;
  const variantEpisodes = (variantId: string) => [...new Set(occurrences
    .filter((occurrence) => occurrence.variantId === variantId)
    .map((occurrence) => occurrence.episodeNumber))]
    .sort((left, right) => left - right);
  const imageUrl = (variant: ProjectAssetVariant) => variant.variantType === "identity" && variant.referencePath
    ? `${API}/api/project-asset-variants/${variant.id}/reference-file?v=${variant.referenceChecksum ?? variant.updatedAt}`
    : variant.imagePath
      ? `${API}/api/project-asset-variants/${variant.id}/file?v=${variant.checksum ?? variant.updatedAt}`
      : null;

  return <section className="principal-character-studio" aria-label="主角头像与多套服装">
    <div className="principal-studio-heading">
      <div><p className="eyebrow">人物身份锁定</p><h3>身份角色卡 · 剧情换装系谱</h3><small>身份卡锁定脸、年龄、肤色、体型与气质；下方每套换装锁定当前剧情阶段的完整服装、发型、妆容、鞋履和配饰。</small></div>
      <span><ShieldCheck size={13} /> 无头像不生成服装</span>
    </div>
    <div className="principal-character-list">
      {principals.map((definition) => {
        const characterVariants = variants.filter((variant) => variant.assetId === definition.id);
        const identities = characterVariants.filter((variant) => variant.variantType === "identity");
        const looks = characterVariants.filter((variant) => variant.variantType === "look");
        const readyLooks = looks.filter((look) => Boolean(look.imagePath) && look.status !== "validation_failed").length;
        const pendingLookIds = looks.filter((look) => {
          const identity = matchingIdentityVariant(look, identities);
          const identityReady = Boolean(identity?.imagePath || identity?.referencePath);
          return identityReady && (!look.imagePath || look.status === "validation_failed") && look.status !== "generating" && Boolean(look.sourceSlotId);
        }).map((look) => look.id);
        const bulkGenerationBusy = busy === "development-assets-generate";
        return <article key={definition.id} className="principal-character-card">
          <header className="principal-character-head">
            <div><span className="principal-monogram">{definition.canonicalName.slice(0, 1).toLocaleUpperCase()}</span><div><h4>{definition.canonicalName}</h4><p>{definition.description}</p></div></div>
            <span>{identities.filter((identity) => identity.imagePath || identity.referencePath).length}/{identities.length} 头像 · {readyLooks}/{looks.length} 服装就绪</span>
          </header>
          <div className="yearbook-identity-row">
            {identities.map((identity) => {
              const source = imageUrl(identity);
              const generationBusy = busy === `development-asset-generate-${identity.id}`;
              const referenceBusy = busy === `project-asset-reference-${identity.id}`;
              return <div key={identity.id} id={`project-asset-${identity.id}`} className={`yearbook-identity-card ${source ? "is-ready" : "is-empty"}`}>
                <div className="yearbook-photo">
                  {source ? <img className={identity.referencePath ? "" : identity.imagePath ? "identity-sheet-crop" : ""} src={source} alt={`${definition.canonicalName}${identity.label}身份母版`} /> : <div><span>{definition.canonicalName.slice(0, 1).toLocaleUpperCase()}</span><small>IDENTITY<br />MASTER</small></div>}
                  {identity.imagePath && <button type="button" className="asset-folder-button" title="在 Finder 中显示" disabled={busy === `reveal-project-asset-${identity.id}`} onClick={() => void onReveal(identity, definition.canonicalName)}><FolderOpen size={13} /></button>}
                </div>
                <div className="yearbook-caption"><strong>{definition.canonicalName}</strong><span>{identity.label}</span><small>{source ? "头像母版已锁定" : "等待生成或上传"}</small></div>
                <div className="yearbook-actions">
                  <label className={`secondary-button ${referenceBusy ? "disabled" : ""}`}>
                    {referenceBusy ? <LoaderCircle className="spin" size={12} /> : <Upload size={12} />} {identity.referencePath ? "更换头像" : "上传头像"}
                    <input type="file" accept="image/*" disabled={referenceBusy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void onUploadReference(identity.id, file); event.target.value = ""; }} />
                  </label>
                  <button type="button" className="primary-button" disabled={generationBusy || identity.status === "generating" || !identity.sourceSlotId} onClick={() => void onGenerate([identity.id])}>
                    {generationBusy || identity.status === "generating" ? <LoaderCircle className="spin" size={12} /> : <Sparkles size={12} />} {identity.imagePath ? "重生头像" : "生成头像"}
                  </button>
                </div>
              </div>;
            })}
            {!identities.length && <div className="identity-missing-notice"><AlertTriangle size={18} /><strong>未抽取到身份母版</strong><small>请重新执行全文资产抽取后再生成服装。</small></div>}
          </div>
          <div className="principal-look-heading">
            <div><strong>场景服装</strong><small>每套图都使用上方对应年龄阶段的头像母版</small></div>
            <button type="button" className="primary-button principal-look-generate-all" disabled={!pendingLookIds.length || Boolean(busy)} onClick={() => void onGenerate(pendingLookIds)}>
              {bulkGenerationBusy ? <LoaderCircle className="spin" size={12} /> : <Sparkles size={12} />}
              {pendingLookIds.length ? `一键生成待补服装（${pendingLookIds.length}）` : "服装已补齐"}
            </button>
            <button type="button" className="secondary-button principal-look-folder-button" disabled={busy === `reveal-wardrobe-folder-${definition.id}`} onClick={() => void onOpenWardrobeFolder(definition.canonicalName)}>
              {busy === `reveal-wardrobe-folder-${definition.id}` ? <LoaderCircle className="spin" size={12} /> : <FolderOpen size={12} />}
              打开服装文件夹
            </button>
          </div>
          <div className="principal-look-grid">
            {looks.map((look) => {
              const identity = matchingIdentityVariant(look, identities);
              const identityReady = Boolean(identity?.imagePath || identity?.referencePath);
              const needsRegeneration = look.status === "validation_failed";
              const source = needsRegeneration ? null : imageUrl(look);
              const episodes = variantEpisodes(look.id);
              const generationBusy = busy === `development-asset-generate-${look.id}`;
              const uploadBusy = busy === `project-asset-upload-${look.id}`;
              return <div key={look.id} id={`project-asset-${look.id}`} className={`principal-look-card ${identityReady ? "identity-bound" : "identity-blocked"} ${needsRegeneration ? "format-invalid" : ""}`}>
                <div className="principal-look-preview">{source ? <img src={source} alt={`${definition.canonicalName}${look.label}`} /> : <div>{needsRegeneration ? <AlertTriangle size={22} /> : <ImagePlus size={22} />}<span>{needsRegeneration ? "旧版格式不合格，请重生成" : "等待服装图"}</span></div>}</div>
                <div className="principal-look-copy">
                  <div className="identity-binding-badge">{identityReady ? <><ShieldCheck size={11} /> 已绑定 {identity?.label}</> : <><AlertTriangle size={11} /> 缺少对应头像</>}</div>
                  <strong>{look.label}</strong><p>{look.description}</p><small>{episodes.length ? `场次：EP${episodes.map((episode) => String(episode).padStart(2, "0")).join("、EP")}` : "尚未绑定集数"}</small>
                  <div className="principal-look-actions">
                    <label className={`secondary-button ${uploadBusy ? "disabled" : ""}`}><Upload size={12} /> 上传<input type="file" accept="image/*" disabled={uploadBusy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void onUploadImage(look, file); event.target.value = ""; }} /></label>
                    <button type="button" className="primary-button" title={identityReady ? undefined : "请先生成或上传上方头像母版"} disabled={!identityReady || generationBusy || bulkGenerationBusy || look.status === "generating" || !look.sourceSlotId} onClick={() => void onGenerate([look.id])}>{generationBusy || look.status === "generating" ? <LoaderCircle className="spin" size={12} /> : <Sparkles size={12} />} {look.imagePath ? "重生成" : "生成"}</button>
                  </div>
                </div>
              </div>;
            })}
          </div>
        </article>;
      })}
    </div>
  </section>;
}

interface SceneLibrarySnapshot {
  contract: { status: string; provider: string; anchorVariantIds: string[] } | null;
  summary: { definitionCount: number; variantCount: number; currentReadyCount: number; missingFileCount: number; staleCount: number; needsReviewCount: number };
  definitions: ProjectAssetDefinition[];
  variants: ProjectAssetVariant[];
  occurrences: ProjectAssetOccurrence[];
  attempts: ProjectAssetGenerationAttempt[];
}

function SceneAssetLibraryPanel({ project }: { project: Project }) {
  const [snapshot, setSnapshot] = useState<SceneLibrarySnapshot | null>(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [scope, setScope] = useState("all");
  const [light, setLight] = useState("all");
  const [episode, setEpisode] = useState("");
  const reload = useCallback(async () => {
    try {
      setError("");
      setSnapshot(await api<SceneLibrarySnapshot>(`/api/projects/${project.id}/scene-assets`));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "场景库读取失败");
    }
  }, [project.id]);
  useEffect(() => {
    const timeout = window.setTimeout(() => void reload(), 0);
    return () => window.clearTimeout(timeout);
  }, [reload]);

  const families = useMemo(() => {
    if (!snapshot) return [];
    const targetEpisode = Number(episode);
    return snapshot.definitions.map((definition) => {
      const variants = snapshot.variants.filter((variant) => variant.assetId === definition.id);
      const occurrences = snapshot.occurrences.filter((item) => item.assetId === definition.id);
      return { definition, variants, occurrences };
    }).filter(({ definition, variants, occurrences }) => {
      if (query && !`${definition.canonicalName} ${definition.aliases.join(" ")}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())) return false;
      if (status !== "all" && !variants.some((variant) => variant.status === status)) return false;
      if (scope !== "all" && !variants.some((variant) => variant.sceneProfile?.interiorExterior === scope)) return false;
      if (light !== "all" && !variants.some((variant) => variant.sceneProfile?.lightPeriod === light)) return false;
      if (episode && Number.isFinite(targetEpisode) && !occurrences.some((item) => item.episodeNumber === targetEpisode)) return false;
      return true;
    }).sort((left, right) => compareSceneDefinitionsByNarrativeOrder(left.definition, right.definition, snapshot.occurrences));
  }, [snapshot, query, status, scope, light, episode]);

  const act = async (id: string, action: () => Promise<unknown>) => {
    setBusyId(id);
    setError("");
    try { await action(); await reload(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "操作失败"); }
    finally { setBusyId(null); }
  };
  const visibleRegenerationIds = families.flatMap((family) => family.variants)
    .filter((variant) => ["needs_generation", "validation_failed", "stale"].includes(variant.status))
    .map((variant) => variant.id);

  return <section id="scene-asset-library" className="scene-library-panel" aria-label="场景库">
    <div className="scene-library-head">
      <div><p className="eyebrow">全项目一级资产模块</p><h3>场景库</h3><small>场景按剧情首次出现顺序排列；每个场景内按时段和正反视角管理。</small></div>
      <div className="scene-library-metrics">
        <span>{snapshot?.summary.definitionCount ?? 0} 场景</span>
        <span>{snapshot?.summary.currentReadyCount ?? 0}/{snapshot?.summary.variantCount ?? 0} 当前变体</span>
        <span>{snapshot?.contract?.status === "approved" ? "风格锚点已确认" : "等待风格锚点"}</span>
      </div>
    </div>
    <div className="scene-library-toolbar">
      <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索地点或别名" />
      <select value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">全部状态</option><option value="ready">已就绪</option><option value="reviewing">审核中</option><option value="needs_review">待审核</option><option value="stale">已失效</option><option value="needs_generation">待生成</option></select>
      <select value={scope} onChange={(event) => setScope(event.target.value)}><option value="all">全部内外景</option><option value="interior">内景</option><option value="exterior">外景</option></select>
      <select value={light} onChange={(event) => setLight(event.target.value)}><option value="all">全部时段</option><option value="base">基础</option><option value="day">日景</option><option value="night">夜景</option><option value="dawn">清晨</option><option value="dusk">黄昏</option></select>
      <input className="scene-episode-filter" value={episode} onChange={(event) => setEpisode(event.target.value.replace(/\D/g, ""))} placeholder="集数" />
      <button type="button" className="secondary-button" disabled={Boolean(busyId)} onClick={() => void reload()}><RefreshCw size={13} />刷新</button>
      <button type="button" className="primary-button" disabled={!visibleRegenerationIds.length || Boolean(busyId)} onClick={() => void act("batch-generate", () => api(`/api/projects/${project.id}/scene-assets/generate`, { method: "POST", body: JSON.stringify({ variantIds: visibleRegenerationIds, provider: "codex" }) }))}>{busyId === "batch-generate" ? <LoaderCircle className="spin" size={13} /> : <Sparkles size={13} />}批量生成（{visibleRegenerationIds.length}）</button>
    </div>
    {error && <div className="writing-blocker"><AlertTriangle size={15} /><span>{error}</span></div>}
    {!snapshot ? <div className="scene-library-empty"><LoaderCircle className="spin" size={18} />读取场景库…</div> : !families.length ? <div className="scene-library-empty"><ImagePlus size={20} />当前筛选没有场景；可先从正式剧本抽取或原位导入现成场景库。</div> : <div className="scene-family-list">
      {families.map(({ definition, variants, occurrences }) => {
        const episodes = [...new Set(occurrences.filter((item) => item.sourceAuthority === "approved_script").map((item) => item.episodeNumber))].sort((a, b) => a - b);
        const legacyEpisodes = [...new Set(occurrences.filter((item) => item.sourceAuthority === "legacy_scene_prompt").map((item) => item.episodeNumber))].sort((a, b) => a - b);
        return <details key={definition.id} className="scene-family-card" open={families.length <= 4}>
          <summary><div><strong>{definition.canonicalName}</strong><small>{definition.sceneProfile?.interiorExterior === "interior" ? "内景" : "外景"} · {variants.length}个变体{definition.sceneProfile?.locationId ? ` · 场景ID ${definition.sceneProfile.locationId}` : " · 旧项目名称映射"}</small></div><div><span>{episodes.length ? `正式：EP${episodes.join("、")}` : legacyEpisodes.length ? `旧提示词：EP${legacyEpisodes.join("、")}` : "尚未绑定正式集场"}</span><span>{variants.filter((item) => item.status === "ready").length}/{variants.length} 就绪</span></div></summary>
          <div className="scene-variant-grid">
            {variants.map((variant) => {
              const attempts = snapshot.attempts.filter((item) => item.variantId === variant.id);
              return <article key={variant.id} className={`scene-variant-card status-${variant.status}`}>
                <div className="scene-variant-image">{variant.imagePath ? <img src={`${API}/api/project-asset-variants/${variant.id}/file?v=${variant.checksum ?? variant.updatedAt}`} alt={`${definition.canonicalName}${variant.label}`} /> : <div><ImagePlus size={22} />等待场景图</div>}</div>
                <div className="scene-variant-copy"><header><strong>{variant.label}</strong><span>{projectAssetStatusName[variant.status]}</span></header><small>{variant.variantCode} · {variant.sceneProfile?.anchors.slice(0, 3).join(" / ")}</small><p>{variant.description}</p>
                  <div className="scene-variant-actions">
                    <button type="button" className="secondary-button" disabled={!variant.imagePath || busyId === `reveal-${variant.id}`} onClick={() => void act(`reveal-${variant.id}`, () => api(`/api/project-asset-variants/${variant.id}/reveal`, { method: "POST" }))}><FolderOpen size={12} />打开文件夹</button>
                    <label className={`secondary-button ${busyId === `upload-${variant.id}` ? "disabled" : ""}`}><Upload size={12} />上传现成图<input type="file" accept="image/png" disabled={busyId === `upload-${variant.id}`} onChange={(event) => { const file = event.target.files?.[0]; if (file) { const form = new FormData(); form.append("file", file); void act(`upload-${variant.id}`, () => api(`/api/project-asset-variants/${variant.id}/image`, { method: "POST", body: form })); } event.target.value = ""; }} /></label>
                    <button type="button" className="secondary-button" disabled={!variant.imagePath || variant.review?.decision === "pass" || busyId === `review-${variant.id}`} onClick={() => void act(`review-${variant.id}`, () => api(`/api/project-asset-variants/${variant.id}/review`, { method: "POST", body: JSON.stringify({ decision: "pass", reviewer: "user", notes: "用户在片场工作台确认当前场景变体" }) }))}><ShieldCheck size={12} />审核通过</button>
                    <button type="button" className="primary-button" disabled={!variant.sourceSlotId || variant.status === "generating" || busyId === `generate-${variant.id}`} onClick={() => void act(`generate-${variant.id}`, () => api(`/api/projects/${project.id}/scene-assets/generate`, { method: "POST", body: JSON.stringify({ variantIds: [variant.id], provider: "codex" }) }))}><Sparkles size={12} />单张返工</button>
                  </div>
                  <details className="scene-variant-details"><summary>提示词、质检与历史版本</summary><pre>{variant.generationPrompt}</pre><p>质检：{variant.review?.decision ?? "未审核"} {variant.review?.notes ?? ""}</p>{attempts.map((attempt) => <div key={attempt.id} className="scene-attempt-row"><span>v{String(attempt.attemptNumber).padStart(3, "0")} · {attempt.provider} · {attempt.status}{attempt.isCurrent ? " · 当前" : ""}</span>{!attempt.isCurrent && !attempt.review && <button type="button" className="secondary-button" onClick={() => void act(`review-attempt-${attempt.id}`, () => api(`/api/project-asset-attempts/${attempt.id}/review`, { method: "POST", body: JSON.stringify({ decision: "pass", notes: "用户审核上传版本并设为当前", selectIfPassed: true }) }))}>审核并设为当前</button>}{!attempt.isCurrent && attempt.review?.decision === "pass" && <button type="button" className="secondary-button" onClick={() => void act(`select-${attempt.id}`, () => api(`/api/project-asset-variants/${variant.id}/select-attempt`, { method: "POST", body: JSON.stringify({ attemptId: attempt.id }) }))}>切换版本</button>}</div>)}</details>
                </div>
              </article>;
            })}
          </div>
        </details>;
      })}
    </div>}
  </section>;
}

type AssetCatalogFilter = "all" | "people" | "wardrobe" | "animal" | "scene" | "prop";
const characterDisplayRoleOrder: Record<ProjectCharacterDisplayRole, number> = { lead: 0, antagonist: 1, supporting: 2 };
const characterDisplayRoleLabel: Record<ProjectCharacterDisplayRole, string> = { lead: "主角", antagonist: "反派", supporting: "配角" };
const variantDisplayOrder: Record<ProjectAssetVariant["variantType"], number> = { identity: 0, look: 1, state: 2, age_phase: 3, base: 4, view: 4, lighting: 4 };
const assetKindDisplayOrder: Record<ProjectAssetDefinition["kind"], number> = { character_individual: 0, character_ensemble: 1, crowd: 2, animal: 3, scene: 4, prop: 5 };

function ProjectAssetCatalogPanel({
  project,
  definitions,
  variants,
  occurrences,
  busy,
  onGenerate,
  onUploadReference,
  onUploadImage,
  onReveal,
}: {
  project: Project;
  definitions: ProjectAssetDefinition[];
  variants: ProjectAssetVariant[];
  occurrences: ProjectAssetOccurrence[];
  busy: string | null;
  onGenerate: (variantIds?: string[]) => Promise<void>;
  onUploadReference: (variantId: string, file: File) => Promise<void>;
  onUploadImage: (variant: ProjectAssetVariant, file: File) => Promise<void>;
  onReveal: (variant: ProjectAssetVariant, canonicalName: string) => Promise<void>;
}) {
  const [filter, setFilter] = useState<AssetCatalogFilter>("all");
  const [query, setQuery] = useState("");
  const definitionsById = useMemo(
    () => new Map(definitions.map((definition) => [definition.id, definition])),
    [definitions],
  );
  const matchesFilter = (definition: ProjectAssetDefinition, variant: ProjectAssetVariant) => {
    if (filter === "all") return true;
    if (filter === "people") return ["character_individual", "character_ensemble", "crowd"].includes(definition.kind);
    if (filter === "wardrobe") return definition.kind === "character_individual" && ["identity", "look"].includes(variant.variantType);
    return definition.kind === filter;
  };
  const matchingVariants = variants.filter((variant) => {
    const definition = definitionsById.get(variant.assetId);
    if (!definition || !matchesFilter(definition, variant)) return false;
    return !query || `${definition.canonicalName} ${definition.aliases.join(" ")} ${variant.label}`.toLocaleLowerCase().includes(query.toLocaleLowerCase());
  });
  const visibleDefinitions = definitions
    .filter((definition) => matchingVariants.some((variant) => variant.assetId === definition.id))
    .sort((left, right) => {
      const kindDifference = assetKindDisplayOrder[left.kind] - assetKindDisplayOrder[right.kind];
      if (kindDifference) return kindDifference;
      if (left.kind === "character_individual" && right.kind === "character_individual") {
        const leftRole = left.displayRole ?? (left.tier === "hero" ? "lead" : "supporting");
        const rightRole = right.displayRole ?? (right.tier === "hero" ? "lead" : "supporting");
        return characterDisplayRoleOrder[leftRole] - characterDisplayRoleOrder[rightRole] || left.canonicalName.localeCompare(right.canonicalName, "zh-CN");
      }
      if (left.kind === "scene" && right.kind === "scene") {
        return compareSceneDefinitionsByNarrativeOrder(left, right, occurrences);
      }
      return left.canonicalName.localeCompare(right.canonicalName, "zh-CN");
    });
  const pendingIds = matchingVariants
    .filter((variant) => ["needs_generation", "validation_failed", "stale"].includes(variant.status) && Boolean(variant.sourceSlotId))
    .map((variant) => variant.id);
  const kindCounts = {
    people: definitions.filter((item) => ["character_individual", "character_ensemble", "crowd"].includes(item.kind)).length,
    wardrobe: variants.filter((item) => item.variantType === "look").length,
    animal: definitions.filter((item) => item.kind === "animal").length,
    scene: definitions.filter((item) => item.kind === "scene").length,
    prop: definitions.filter((item) => item.kind === "prop").length,
  };
  const filters: Array<{ id: AssetCatalogFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: variants.length },
    { id: "people", label: "人物", count: kindCounts.people },
    { id: "wardrobe", label: "服装", count: kindCounts.wardrobe },
    { id: "animal", label: "动物", count: kindCounts.animal },
    { id: "scene", label: "场景", count: kindCounts.scene },
    { id: "prop", label: "道具", count: kindCounts.prop },
  ];

  const renderVariantCard = (variant: ProjectAssetVariant, definition: ProjectAssetDefinition) => {
    const identity = variant.variantType === "look"
      ? matchingIdentityVariant(variant, variants.filter((item) => item.assetId === variant.assetId && item.variantType === "identity"))
      : null;
    const generationBlocked = variant.variantType === "look" && !identity?.referencePath && !identity?.imagePath;
    const image = variant.variantType === "identity" && variant.referencePath
      ? `${API}/api/project-asset-variants/${variant.id}/reference-file?v=${variant.referenceChecksum ?? variant.updatedAt}`
      : variant.imagePath
        ? `${API}/api/project-asset-variants/${variant.id}/file?v=${variant.checksum ?? variant.updatedAt}`
        : null;
    const episodes = [...new Set(occurrences.filter((item) => item.variantId === variant.id).map((item) => item.episodeNumber))].sort((a, b) => a - b);
    const generationBusy = busy === `development-asset-generate-${variant.id}`;
    const uploadBusy = busy === `project-asset-upload-${variant.id}`;
    const referenceBusy = busy === `project-asset-reference-${variant.id}`;
    return <article className={`asset-catalog-card status-${variant.status}`} key={variant.id}>
      <div className="asset-catalog-preview">
        {image ? <img loading="lazy" src={image} alt={`${definition.canonicalName} ${variant.label}`} /> : <div><ImagePlus size={20} /><span>等待资产图</span></div>}
        <span>{projectAssetStatusName[variant.status]}</span>
      </div>
      <div className="asset-catalog-copy"><strong>{variant.variantType === "identity" ? "身份母版" : variant.label}</strong><small>{variant.variantCode}</small><p>{episodes.length ? `对应：EP${episodes.map((item) => String(item).padStart(2, "0")).join("、EP")}` : "全剧通用"}</p></div>
      <div className="asset-catalog-actions">
        {variant.variantType === "identity" && <label className={`secondary-button ${referenceBusy ? "disabled" : ""}`}><ShieldCheck size={12} />{variant.referencePath ? "换头像" : "传头像"}<input type="file" accept="image/*" disabled={referenceBusy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void onUploadReference(variant.id, file); event.target.value = ""; }} /></label>}
        <label className={`secondary-button ${uploadBusy ? "disabled" : ""}`}><Upload size={12} />上传<input type="file" accept="image/*" disabled={uploadBusy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void onUploadImage(variant, file); event.target.value = ""; }} /></label>
        <button type="button" className="primary-button" title={generationBlocked ? "先生成或上传对应身份头像" : undefined} disabled={generationBusy || variant.status === "generating" || generationBlocked || !variant.sourceSlotId} onClick={() => void onGenerate([variant.id])}>{generationBusy || variant.status === "generating" ? <LoaderCircle className="spin" size={12} /> : <Sparkles size={12} />}{variant.imagePath ? "重生成" : "生成"}</button>
        <button type="button" className="secondary-button" disabled={!variant.imagePath || busy === `reveal-project-asset-${variant.id}`} onClick={() => void onReveal(variant, definition.canonicalName)}><FolderOpen size={12} />文件</button>
      </div>
    </article>;
  };
  const typeLabel = (definition: ProjectAssetDefinition) => definition.kind === "character_individual" ? "角色" : definition.kind === "character_ensemble" ? "群像" : definition.kind === "crowd" ? "群众" : definition.kind === "animal" ? "动物" : definition.kind === "scene" ? "场景" : "道具";
  const scenePeriodOrder = { base: 0, dawn: 1, day: 2, dusk: 3, night: 4 } as const;
  const sceneViewOrder = { front: 0, reverse: 1 } as const;

  return <section id="project-asset-catalog" className="project-asset-catalog" aria-label="全部项目资产">
    <header className="asset-catalog-head">
      <div><p className="eyebrow">项目资产成品</p><h3>全部资产</h3><small>场景按剧情首次出现顺序排列；来源文档、提示词和证据默认收起。</small></div>
      <div className="asset-catalog-metrics"><span>{definitions.length} 项</span><span>{variants.filter((item) => item.status === "ready").length}/{variants.length} 图就绪</span><button type="button" className="primary-button" disabled={!pendingIds.length || Boolean(busy)} onClick={() => void onGenerate(pendingIds)}>{busy === "development-assets-generate" ? <LoaderCircle className="spin" size={13} /> : <Sparkles size={13} />}补齐待生成（{pendingIds.length}）</button></div>
    </header>
    <div className="asset-catalog-toolbar">
      <label><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索资产名" aria-label="搜索资产名" /></label>
      <nav aria-label="资产类型筛选">{filters.map((item) => <button type="button" key={item.id} className={filter === item.id ? "active" : ""} onClick={() => setFilter(item.id)}>{item.label}<b>{item.count}</b></button>)}</nav>
    </div>
    {!visibleDefinitions.length ? <div className="asset-catalog-empty"><ImagePlus size={22} /><strong>{definitions.length ? "当前筛选没有资产" : "还没有项目资产"}</strong><p>{definitions.length ? "换一个类型或搜索词。" : "先到“生成与清单”导入剧本或拆镜提示词。"}</p></div> : <div className="asset-family-shelves">
      {visibleDefinitions.map((definition) => {
        const definitionVariants = matchingVariants.filter((variant) => variant.assetId === definition.id);
        if (definition.kind === "scene") {
          const orderedSceneVariants = [...definitionVariants].sort((left, right) => {
            const leftPeriod = left.sceneProfile?.lightPeriod ?? "base";
            const rightPeriod = right.sceneProfile?.lightPeriod ?? "base";
            const leftView = left.sceneProfile?.viewRole ?? "front";
            const rightView = right.sceneProfile?.viewRole ?? "front";
            return scenePeriodOrder[leftPeriod] - scenePeriodOrder[rightPeriod] || sceneViewOrder[leftView] - sceneViewOrder[rightView] || left.label.localeCompare(right.label, "zh-CN");
          });
          return <article className="asset-family-shelf scene-family-shelf" key={definition.id}>
            <header><span>{typeLabel(definition)}</span><strong>{definition.canonicalName}</strong><small>{orderedSceneVariants.length} 张 · 正反与时段同一行</small></header>
            <div className="asset-family-rail scene-family-rail">{orderedSceneVariants.map((variant) => renderVariantCard(variant, definition))}</div>
          </article>;
        }
        const orderedVariants = [...definitionVariants].sort((left, right) => variantDisplayOrder[left.variantType] - variantDisplayOrder[right.variantType] || left.label.localeCompare(right.label, "zh-CN"));
        const role = definition.displayRole ?? (definition.tier === "hero" ? "lead" : "supporting");
        return <article className="asset-family-shelf" key={definition.id}>
          <header><span>{definition.kind === "character_individual" ? characterDisplayRoleLabel[role] : typeLabel(definition)}</span><strong>{definition.canonicalName}</strong><small>{orderedVariants.filter((item) => item.status === "ready").length}/{orderedVariants.length} 图就绪</small></header>
          <div className="asset-family-rail">{orderedVariants.map((variant) => renderVariantCard(variant, definition))}</div>
        </article>;
      })}
    </div>}
    <footer><FolderOpen size={12} /><span title={project.rootPath}>事实源保存在项目资料库，页面只管理索引与当前版本。</span></footer>
  </section>;
}

const storyboardKindName: Record<StoryboardAssetKind, string> = {
  character: "人物",
  animal: "动物",
  scene: "场景",
  prop: "道具",
};

const manualStoryboardOptions = [
  {
    kind: "eight_panel",
    label: "八宫格分镜图",
    shortLabel: "八宫格",
    description: "每段 Shot 一张 4×2 八宫格，锁定动作节拍与镜头连续性",
    placeholderCount: 8,
  },
  {
    kind: "line_art",
    label: "线稿故事板",
    shortLabel: "线稿",
    description: "每段 Shot 一张九格铅笔导演板，强调节拍、表演、镜头与中文标注",
    placeholderCount: 9,
  },
] as const satisfies ReadonlyArray<{
  kind: "eight_panel" | "line_art";
  label: string;
  shortLabel: string;
  description: string;
  placeholderCount: number;
}>;

function shotVisualReferenceLabel(
  shot: Pick<StoryboardShot, "breakdownMode" | "referenceKind">,
) {
  if (shot.referenceKind === "line_art") return "线稿故事板";
  if (shot.referenceKind === "eight_panel") return "八宫格分镜图";
  if (shot.referenceKind === "character_staging") return "角色站位图";
  return shot.breakdownMode === "30s" ? "角色站位图" : "八宫格分镜图";
}

function shotVisualReferencePlaceholderCount(
  shot: Pick<StoryboardShot, "breakdownMode" | "referenceKind">,
) {
  if (shot.referenceKind === "line_art") return 9;
  if (shot.referenceKind === "eight_panel") return 8;
  if (shot.referenceKind === "character_staging") return 1;
  if (shot.breakdownMode === "30s") return 1;
  return 8;
}

function storyboardDeliveryQuery(
  kind: StoryboardReferenceKind,
  frameIndex?: number,
) {
  const query = new URLSearchParams({ kind });
  if (frameIndex != null) query.set("frame", String(frameIndex));
  return `?${query.toString()}`;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);
  try {
    response = await fetch(`${API}${path}`, {
      ...init,
      // Writing and generation status is polled from the local core. Browser
      // cache reuse can otherwise keep a completed callback looking like the
      // older failed/empty state after a core restart or manual recovery.
      cache: init?.cache ?? "no-store",
      headers: requestHeaders(init),
      signal: controller.signal,
    });
  } catch {
    throw new Error(
      "本地核心服务未连接。请双击“启动片场引擎.command”后再试。",
    );
  } finally {
    clearTimeout(timeout);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error ?? `请求失败（${response.status}）`);
  }
  return payload as T;
}

function platformName(platform: GenerationTask["platform"] | Platform) {
  if (platform === "jimeng") return "即梦";
  if (platform === "xiaoyunque") return "小云雀";
  return "自动分配";
}

function formatEpisode(number: number) {
  return `EP${String(number).padStart(3, "0")}`;
}

function formatShot(number: number) {
  return `SH${String(number).padStart(3, "0")}`;
}

function formatDuration(seconds: number) {
  const safe = Math.max(0, Math.round(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

function xiaoyunqueAccountName(
  accountId: XiaoyunqueAccountId,
  settings?: DashboardData["settings"],
) {
  const name =
    accountId === "account2"
      ? settings?.xiaoyunqueAccount2Name
      : settings?.xiaoyunqueAccount1Name;
  return `小云雀 · ${name || (accountId === "account2" ? "账号2" : "账号1")}`;
}

function jimengAccountName(
  accountId: JimengAccountId,
  settings?: DashboardData["settings"],
) {
  return `即梦 · ${
    accountId === "account2"
      ? settings?.jimengAccount2Name || "苏打"
      : "账号1"
  }`;
}

type XiaoyunqueAccountSelection = XiaoyunqueAccountId | "auto";

function nextMonthlyReset(
  day: number | null,
  hour: number,
  from = new Date(),
) {
  if (!day) return Number.POSITIVE_INFINITY;
  const candidate = new Date(
    from.getFullYear(),
    from.getMonth(),
    Math.min(day, new Date(from.getFullYear(), from.getMonth() + 1, 0).getDate()),
    hour,
  );
  if (candidate.getTime() <= from.getTime()) {
    const nextMonth = new Date(from.getFullYear(), from.getMonth() + 1, 1);
    return new Date(
      nextMonth.getFullYear(),
      nextMonth.getMonth(),
      Math.min(
        day,
        new Date(nextMonth.getFullYear(), nextMonth.getMonth() + 1, 0).getDate(),
      ),
      hour,
    ).getTime();
  }
  return candidate.getTime();
}

function preferredXiaoyunqueAccount(settings?: DashboardData["settings"]) {
  const account1 = nextMonthlyReset(
    settings?.xiaoyunqueAccount1ResetDay ?? null,
    settings?.xiaoyunqueAccount1ResetHour ?? 0,
  );
  const account2 = nextMonthlyReset(
    settings?.xiaoyunqueAccount2ResetDay ?? null,
    settings?.xiaoyunqueAccount2ResetHour ?? 0,
  );
  return account2 < account1 ? "account2" : "account1";
}

function videoSendMeta(
  platform: Platform,
  task?: GenerationTask,
  storyboard?: StoryboardShot,
): { label: string; disabled: boolean } {
  const name = platform === "jimeng" ? "即梦" : "小云雀";
  if (
    task &&
    storyboard?.generationFinishedAt &&
    Date.parse(task.createdAt) < Date.parse(storyboard.generationFinishedAt)
  ) {
    return { label: `发${name}`, disabled: false };
  }
  if (!task) return { label: `发${name}`, disabled: false };
  if (["submitting", "generating", "downloading"].includes(task.status)) {
    return { label: `${name}生成中`, disabled: true };
  }
  if (["awaiting_review", "approved"].includes(task.status)) {
    return { label: `${name}已发送`, disabled: true };
  }
  if (task.status === "needs_reconcile") {
    return { label: `${name}需对账`, disabled: true };
  }
  if (["failed", "blocked"].includes(task.status)) {
    return { label: `重发${name}`, disabled: false };
  }
  return { label: `发${name}`, disabled: false };
}

function PlatformMark({ platform }: { platform: GenerationTask["platform"] | Platform }) {
  return (
    <span className={`platform-mark platform-${platform}`}>
      {platform === "jimeng" ? "即" : platform === "xiaoyunque" ? "雀" : "A"}
    </span>
  );
}

type WritingStatus = "queued" | "running" | "validating" | "approved" | "failed" | "legacy" | "stale" | string;

type WritingArtifactView = {
  id: string;
  version?: number;
  kind?: string;
  scopeKey?: string;
  status?: WritingStatus;
  metadata?: Record<string, unknown>;
};

type WritingRunView = {
  id: string;
  stage?: "shot_breakdown" | string;
  scopeKey?: string;
  status?: WritingStatus;
  errorMessage?: string;
  progressMessage?: string | null;
  expectedSchema?: Record<string, unknown>;
  inputArtifactIds?: string[];
  estimatedShotCount?: number | null;
  createdAt?: string;
};

type WritingSummary = {
  sourceDocuments?: Array<Record<string, unknown>>;
  artifacts?: WritingArtifactView[];
  runs?: WritingRunView[];
  episodes?: EpisodeWritingState[];
};

type BreakdownRemakeDraft = {
  sourceArtifact: WritingArtifactView;
  breakdownArtifactId: string;
  scopeKey: string;
  episodeNumbers: number[];
  originalCounts: Record<number, number>;
  minimumCounts: Record<number, number>;
  maximumCounts: Record<number, number>;
  targetCounts: Record<number, number>;
  countMode: "adaptive" | "exact";
  note: string;
};

type BreakdownEpisodeEditor = {
  sourceArtifact: WritingArtifactView;
  breakdownArtifact: WritingArtifactView;
  episodeNumber: number;
  text: string;
  savedText: string;
  feedback: string;
  activeShotNumber: number | null;
};

type BreakdownShotAnchor = {
  shotNumber: number;
  start: number;
  end: number;
  heading: string;
};

function breakdownShotAnchors(text: string): BreakdownShotAnchor[] {
  const anchors: BreakdownShotAnchor[] = [];
  const seen = new Set<number>();
  const headingPattern = /^(?:场景[^\r\n]*?\s+)?shot\s*0*(\d{1,3})\b[^\r\n]*$/gim;
  for (const match of text.matchAll(headingPattern)) {
    const shotNumber = Number(match[1]);
    const start = match.index ?? 0;
    if (!Number.isInteger(shotNumber) || seen.has(shotNumber)) continue;
    seen.add(shotNumber);
    anchors.push({ shotNumber, start, end: start + match[0].length, heading: match[0].trim() });
  }
  return anchors.sort((left, right) => left.start - right.start);
}

function recordText(record: Record<string, unknown> | undefined, ...keys: string[]) {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

type SeriesDownloadJob = {
  id: string;
  input: string;
  outputDir: string;
  threads: number;
  status: "running" | "completed" | "failed" | "cancelled";
  progressCurrent: number;
  progressTotal: number;
  successCount: number;
  failedCount: number;
  series: Array<{ title: string; episodeCount: number }>;
  log: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

function SeriesDownloaderPane({
  onToast,
  onOpenKnowledge,
}: {
  onToast: (tone: "ok" | "error", text: string) => void;
  onOpenKnowledge: () => void;
}) {
  const [jobs, setJobs] = useState<SeriesDownloadJob[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [outputDir, setOutputDir] = useState("");
  const [threads, setThreads] = useState(3);
  const [confirmed, setConfirmed] = useState(false);
  const [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const result = await api<{
        available: boolean;
        defaultOutputDir: string;
        jobs: SeriesDownloadJob[];
      }>("/api/series-downloads");
      setAvailable(result.available);
      setOutputDir((current) => current || result.defaultOutputDir);
      setJobs(result.jobs);
      setSelectedId((current) => current ?? result.jobs[0]?.id ?? null);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "下载任务读取失败");
    }
  }, [onToast]);

  const hasRunningJob = jobs.some((job) => job.status === "running");
  useEffect(() => {
    const initialRefresh = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => void refresh(), hasRunningJob ? 1500 : 5000);
    return () => {
      window.clearTimeout(initialRefresh);
      window.clearInterval(interval);
    };
  }, [hasRunningJob, refresh]);

  const selected = jobs.find((job) => job.id === selectedId) ?? jobs[0] ?? null;
  const chooseOutputDir = async () => {
    setBusy("directory");
    try {
      const result = await api<{ path: string | null }>("/api/system/choose-directory", { method: "POST" });
      if (result.path) setOutputDir(result.path);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "目录选择失败");
    } finally {
      setBusy(null);
    }
  };

  const start = async (event: FormEvent) => {
    event.preventDefault();
    if (!confirmed) {
      onToast("error", "请先阅读并确认免责声明");
      return;
    }
    setBusy("start");
    try {
      const job = await api<SeriesDownloadJob>("/api/series-downloads", {
        method: "POST",
        body: JSON.stringify({ input, outputDir, threads, confirmed: true }),
      });
      setJobs((current) => [job, ...current]);
      setSelectedId(job.id);
      onToast("ok", "已开始解析分享链接");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "下载启动失败");
    } finally {
      setBusy(null);
    }
  };

  const cancel = async (job: SeriesDownloadJob) => {
    setBusy(`cancel-${job.id}`);
    try {
      const next = await api<SeriesDownloadJob>(`/api/series-downloads/${job.id}/cancel`, { method: "POST" });
      setJobs((current) => current.map((item) => item.id === next.id ? next : item));
      onToast("ok", "下载已中止，已完成的剧集会保留");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "中止失败");
    } finally {
      setBusy(null);
    }
  };

  const statusLabel = (job: SeriesDownloadJob) => job.status === "running"
    ? "下载中"
    : job.status === "completed"
      ? "已完成"
      : job.status === "cancelled"
        ? "已中止"
        : "失败";

  return <div className="download-workbench">
    <section className="download-hero">
      <div>
        <span className="writing-kicker"><Download size={14} /> 漫剧下载 · SERIES DOWNLOADER</span>
        <h2>粘贴分享链接，一次保存全部剧集</h2>
        <p>支持短链接、电脑端长链接与多链接批量处理；已存在的集数会自动跳过，中断后可继续补齐。</p>
      </div>
      <div className="download-hero-stat"><strong>{jobs.filter((job) => job.status === "completed").length}</strong><span>已完成任务</span></div>
    </section>

    <div className="download-layout">
      <aside className="download-history">
        <div className="download-history-head"><span>下载记录</span><b>{jobs.length}</b></div>
        {jobs.map((job) => <button key={job.id} type="button" className={job.id === selected?.id ? "active" : ""} onClick={() => setSelectedId(job.id)}>
          <span className={`download-history-icon status-${job.status}`}>{job.status === "running" ? <LoaderCircle className="spin" size={14} /> : job.status === "completed" ? <Check size={14} /> : <XCircle size={14} />}</span>
          <span><strong>{job.series.map((item) => item.title).join("、") || "正在解析剧名"}</strong><small>{statusLabel(job)} · {new Date(job.createdAt).toLocaleString("zh-CN", { hour12: false })}</small></span>
        </button>)}
        {!jobs.length && <p>还没有下载记录。提交后的解析和下载进度会显示在这里。</p>}
      </aside>

      <div className="download-main">
        <form className="download-form" onSubmit={start}>
          <div className="section-title"><div><p className="eyebrow">新建下载</p><h3>分享链接</h3></div><span className={`status-badge ${available ? "status-success" : "status-error"}`}>{available ? "下载组件已就绪" : "下载组件缺失"}</span></div>
          <label className="download-link-label">
            <textarea value={input} onChange={(event) => setInput(event.target.value)} rows={5} maxLength={20000} placeholder={"粘贴分享链接或包含链接的整段文字\n多部剧可每行一个链接"} />
            <small>{input.length} / 20000</small>
          </label>
          <div className="download-options">
            <label>保存目录<div className="path-input"><input value={outputDir} onChange={(event) => setOutputDir(event.target.value)} /><button type="button" disabled={busy === "directory"} onClick={() => void chooseOutputDir()}>{busy === "directory" ? <LoaderCircle className="spin" size={14} /> : <FolderOpen size={14} />} 选择</button></div></label>
            <label>并发线程<input type="number" min={1} max={20} value={threads} onChange={(event) => setThreads(Math.max(1, Math.min(20, Number(event.target.value) || 1)))} /></label>
          </div>
          <label className="download-disclaimer">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span><strong>我已阅读并确认免责声明</strong><small>本功能仅供学习研究使用，请勿用于任何非法用途。非法使用造成的一切后果由使用者承担。</small></span>
          </label>
          <div className="download-submit-row">
            <small>文件将保存为：保存目录 / 剧名 / 第N集.mp4</small>
            <button className="primary-button" type="submit" disabled={!available || !input.trim() || !outputDir.trim() || !confirmed || busy === "start"}>{busy === "start" ? <LoaderCircle className="spin" size={15} /> : <Download size={15} />} 开始下载</button>
          </div>
        </form>

        {selected && <section className="download-progress-card">
          <header><div><p className="eyebrow">任务进度</p><h3>{selected.series.map((item) => item.title).join("、") || "正在解析分享页"}</h3></div><span className={`status-badge status-${selected.status === "completed" ? "success" : selected.status === "running" ? "warning" : "error"}`}>{statusLabel(selected)}</span></header>
          <div className="download-metrics"><span><strong>{selected.progressCurrent}/{selected.progressTotal || "?"}</strong><small>已处理</small></span><span><strong>{selected.successCount || (selected.status === "completed" ? selected.progressCurrent : 0)}</strong><small>成功</small></span><span><strong>{selected.failedCount}</strong><small>失败</small></span><span><strong>{selected.threads}</strong><small>并发线程</small></span></div>
          <div className="download-progress-track"><i style={{ width: `${selected.progressTotal ? Math.min(100, selected.progressCurrent / selected.progressTotal * 100) : 4}%` }} /></div>
          <div className="download-destination"><FolderOpen size={14} /><span title={selected.outputDir}>{selected.outputDir}</span>{selected.status === "completed" && <button type="button" className="secondary-button" onClick={onOpenKnowledge}><Layers3 size={14} /> 配成案例</button>}{selected.status === "running" && <button type="button" className="secondary-button" disabled={busy === `cancel-${selected.id}`} onClick={() => void cancel(selected)}><XCircle size={14} /> 中止</button>}</div>
          {selected.error && <div className="download-error"><AlertTriangle size={15} /> {formatSeriesToolMessage(selected.error)}</div>}
          <details className="download-log" open={selected.status !== "completed"}><summary>运行日志</summary><pre>{formatSeriesToolMessage(selected.log) || "等待下载进程输出…"}</pre></details>
        </section>}
      </div>
    </div>
  </div>;
}

const analysisStatusLabel: Record<SeriesAnalysisJob["status"], string> = {
  queued:"排队中", extracting:"提取证据", transcribing:"语音转写", analyzing:"技能拆解", validating:"格式校验",
  completed:"已完成", partial:"部分完成", failed:"失败", cancelled:"已取消", interrupted:"已中断",
};

type LeleUiSettings={baseUrl:string;model:string;prompt:string;retryCount:number;configured:boolean;promptProfile?:"original"|"custom";customPrompt?:string;originalPrompt?:string};

function SeriesAnalysisPane({ onToast }: { onToast: (tone:"ok"|"error", text:string)=>void }) {
  const [caps,setCaps]=useState<(SeriesAnalysisCapabilities & {defaultOutputDir:string})|null>(null);
  const [jobs,setJobs]=useState<SeriesAnalysisJob[]>([]); const [selectedId,setSelectedId]=useState<string|null>(null);
  const [mode,setMode]=useState<"quick"|"evidence">("quick");
  const [sourceDir,setSourceDir]=useState(""); const [outputDirs,setOutputDirs]=useState({quick:"",evidence:""}); const [title,setTitle]=useState("");
  const outputDir=outputDirs[mode] || (mode==="quick" ? sourceDir : caps?.defaultOutputDir ?? "");
  const setOutputDir=(value:string)=>setOutputDirs(previous=>({...previous,[mode]:value}));
  const [start,setStart]=useState(1); const [end,setEnd]=useState(1); const [confirmed,setConfirmed]=useState(false); const [busy,setBusy]=useState<string|null>(null);
  const refresh=useCallback(async()=>{try{
    const[c,j]=await Promise.all([api<SeriesAnalysisCapabilities & {defaultOutputDir:string}>("/api/series-analysis/capabilities"),api<{jobs:SeriesAnalysisJob[]}>("/api/series-analysis")]);
    setCaps(c);setJobs(j.jobs);setSelectedId(v=>v??j.jobs[0]?.id??null);
  }catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"解析任务读取失败");}},[onToast]);
  const terminal=(status:SeriesAnalysisJob["status"])=>["completed","partial","failed","cancelled","interrupted"].includes(status);
  const running=jobs.some(j=>!terminal(j.status));
  useEffect(()=>{const initialRefresh=window.setTimeout(()=>void refresh(),0);const id=window.setInterval(()=>void refresh(),running?1500:5000);return()=>{window.clearTimeout(initialRefresh);window.clearInterval(id);};},[refresh,running]);
  const choose=async(kind:"source"|"output")=>{setBusy(kind);try{
    const r=await api<{path:string|null}>("/api/system/choose-directory",{method:"POST"});
    if(r.path){if(kind==="source"){
      setSourceDir(r.path);const inspect=await api<{title:string;episodeStart:number|null;episodeEnd:number|null}>("/api/series-analysis/inspect",{method:"POST",body:JSON.stringify({sourceDir:r.path})});
      setTitle(inspect.title);setStart(inspect.episodeStart??1);setEnd(inspect.episodeEnd??1);
    }else setOutputDir(r.path);}
  }catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"目录读取失败");}finally{setBusy(null);}};
  const modeName=(engine:SeriesAnalysisJob["engine"])=>engine==="evidence"?"资料库证据解析":engine==="quick"?"快速提取剧本":"历史全模态解析";
  const register=(job:SeriesAnalysisJob)=>{setJobs(v=>[job,...v]);setSelectedId(job.id);};
  const create=async(e:FormEvent)=>{e.preventDefault();if(!confirmed)return onToast("error","请确认你有权分析这些本机视频");setBusy("start");try{
    const job=await api<SeriesAnalysisJob>("/api/series-analysis",{method:"POST",body:JSON.stringify({engine:mode,analysisDepth:"deep",sourceDir,outputDir,title,episodeStart:start,episodeEnd:end,rightsConfirmed:true})});
    register(job);onToast("ok",`已加入${modeName(mode)}队列`);
  }catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"解析任务创建失败");}finally{setBusy(null);}};
  const action=async(job:SeriesAnalysisJob,kind:"cancel"|"retry")=>{setBusy(`${kind}-${job.id}`);try{
    const next=await api<SeriesAnalysisJob>(`/api/series-analysis/${job.id}/${kind}`,{method:"POST"});
    if(kind==="retry")register(next);else setJobs(v=>v.map(x=>x.id===next.id?next:x));
    onToast("ok",kind==="retry"?"已创建重试任务，优先复用有效结果":"任务已取消");
  }catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"任务操作失败");}finally{setBusy(null);}};
  const verify=async(job:SeriesAnalysisJob)=>{setBusy(`verify-${job.id}`);try{
    const next=await api<SeriesAnalysisJob>("/api/series-analysis",{method:"POST",body:JSON.stringify({
      engine:"evidence",candidateJobId:job.id,sourceDir:job.sourceDir,outputDir:`${job.outputDir}/.analysis/证据解析`,
      title:job.title,episodeStart:job.episodeStart,episodeEnd:job.episodeEnd,analysisDepth:"deep",rightsConfirmed:true,
    })});
    register(next);onToast("ok","已启动Codex证据解析，不追加百炼请求");
  }catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"证据解析创建失败");}finally{setBusy(null);}};
  const open=async(path:string,reveal=false)=>{try{await api(`/api/series-analysis/${reveal?"reveal":"open"}`,{method:"POST",body:JSON.stringify({path})});}catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"结果文件打开失败");}};
  const selected=jobs.find(j=>j.id===selectedId)??jobs[0]??null;
  const supported=caps?.analysisModesVersion==="two-tier-v1";
  const quickReady=!!caps&&supported&&caps.ffmpeg&&caps.ffprobe&&caps.lele.configured;
  const evidenceReady=!!caps&&supported&&caps.ffmpeg&&caps.ffprobe&&caps.externalTranscriptRequired&&caps.codex&&caps.skills.breakdown&&caps.skills.screenplay;
  const ready=mode==="quick"?quickReady:evidenceReady;
  const selectedQuick=selected?.engine!=="evidence";
  const combined=selected?.outputFiles.find(path=>path.endsWith(selectedQuick?"合并剧本.txt":"完整还原剧本.md"))??(selectedQuick?selected?.outputFiles.find(path=>path.endsWith("部分提取剧本.txt")):undefined);
  const readiness=!caps?"正在读取解析组件":!supported?"两档解析需要更新并重启本机核心":ready?`${modeName(mode)}已就绪`:mode==="quick"?"请配置百炼API与FFmpeg":"请检查Codex、外部SRT字幕、FFmpeg及证据技能";
  return <div className="download-workbench analysis-workbench">
    <section className="download-hero analysis-hero"><div><span className="writing-kicker"><FileText size={14}/> 剧本解析 · MULTIMODAL VIDEO TO SCRIPT</span><h2>提取正文，或继续核验证据</h2><p>只有视频提取调用阿里云百炼指定模型。资料库证据解析使用 Codex 与本机工具；不会把快速稿自动当成已校验资料。</p></div><div className="download-hero-stat"><strong>{jobs.filter(j=>j.status==="completed").length}</strong><span>已完成任务</span></div></section>
    <div className="analysis-mode-options" role="radiogroup" aria-label="解析档位">
      <button type="button" role="radio" aria-checked={mode==="quick"} className={mode==="quick"?"active":""} onClick={()=>setMode("quick")}><FileText size={20}/><span><strong>快速提取剧本</strong><small>百炼 · qwen3.5-omni-flash · {caps?.lele.promptProfile==="original"?"原版完整提示词":caps?.lele.promptProfile==="custom"?"自定义提示词":"等待核心版本确认"}</small><p>最长300秒 / 6MB · 两路并发；原样保存模型正文，不改对白、不删字幕，不追加身份审计或格式化请求。</p></span></button>
      <button type="button" role="radio" aria-checked={mode==="evidence"} className={mode==="evidence"?"active":""} onClick={()=>setMode("evidence")}><ShieldCheck size={20}/><span><strong>资料库证据解析</strong><small>Codex · 外部SRT · FFmpeg</small><p>同名SRT、抽帧、时间码与逐行出处校验；缺少字幕时明确阻断，不隐式调用本地语音模型。</p></span></button>
    </div>
    <section className="analysis-capabilities"><ShieldCheck size={17}/><span><strong>{readiness}</strong><small>{mode==="quick"?"正文提取完成 ≠ 证据通过；模型API仅在系统设置中管理":"可直接分析本机视频，也可从下方提取记录继续；候选稿不是事实依据"}</small></span></section>
    <div className="download-layout"><aside className="download-history"><div className="download-history-head"><span>解析记录</span><b>{jobs.length}</b></div>
      {jobs.map(job=><button key={job.id} type="button" className={job.id===selected?.id?"active":""} onClick={()=>setSelectedId(job.id)}><span className={`download-history-icon status-${job.status}`}>{!terminal(job.status)?<LoaderCircle className="spin" size={14}/>:job.status==="completed"?<Check size={14}/>:<FileText size={14}/>}</span><span><strong>{job.title}</strong><small>{modeName(job.engine)} · {analysisStatusLabel[job.status]} · {job.progressCurrent}/{job.progressTotal}</small></span></button>)}
      {!jobs.length&&<p>选择已下载视频目录，提取与证据解析分别保留记录。</p>}</aside>
      <div className="download-main"><form className="download-form analysis-form" onSubmit={create}><div className="section-title"><div><p className="eyebrow">新建 · {modeName(mode)}</p><h3>视频与集数范围</h3></div><span className={`status-badge ${ready?"status-success":"status-warning"}`}>{ready?"可开始":!caps?"读取中":"待就绪"}</span></div>
        <div className="analysis-fields"><label>漫剧视频目录<div className="path-input"><input value={sourceDir} onChange={e=>setSourceDir(e.target.value)} placeholder="包含 第1集.mp4、第2集.mp4…"/><button type="button" onClick={()=>void choose("source")}><FolderOpen size={14}/>选择</button></div></label><label>输出目录<div className="path-input"><input value={outputDir} onChange={e=>setOutputDir(e.target.value)}/><button type="button" onClick={()=>void choose("output")}><FolderOpen size={14}/>选择</button></div>{mode==="quick"&&<button type="button" className="secondary-button" disabled={!sourceDir} onClick={()=>setOutputDir("")}>与视频同目录（默认）</button>}</label><label>剧名<input value={title} onChange={e=>setTitle(e.target.value)}/></label><div className="analysis-range"><label>起始集<input type="number" min={1} value={start} onChange={e=>setStart(Number(e.target.value)||1)}/></label><label>结束集<input type="number" min={start} value={end} onChange={e=>setEnd(Number(e.target.value)||start)}/></label></div></div>
        <label className="download-disclaimer"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/><span><strong>我确认拥有分析这些视频的合法权利</strong><small>只处理可合法访问的本机内容；不复制为其他项目的剧情或台词。</small></span></label>
        <div className="download-submit-row"><small>{mode==="quick"?"默认与视频同名同目录；完整提示词、模型原文和用量回执保存在隐藏目录 .analysis。已有TXT只复用，不会自动重提或升级为新版。":"按集保存拆解、还原剧本和逐行来源；失败保留复核原因，不追加百炼调用。合并稿可能只含已完成集。"}</small><button className="primary-button" type="submit" disabled={!ready||!sourceDir||!outputDir||!title||!confirmed||!!busy}>{busy==="start"?<LoaderCircle className="spin" size={15}/>:mode==="quick"?<FileText size={15}/>:<ShieldCheck size={15}/>} {mode==="quick"?"开始快速提取剧本":"开始资料库证据解析"}</button></div>
      </form>
      {selected&&<section className="download-progress-card"><header><div><p className="eyebrow">任务进度 · {modeName(selected.engine)}</p><h3>{selected.title} · 第{selected.episodeStart}—{selected.episodeEnd}集</h3></div><span className="status-badge status-warning">{analysisStatusLabel[selected.status]}</span></header>
        <div className="download-metrics"><span><strong>{selected.progressCurrent}/{selected.progressTotal}</strong><small>已处理</small></span><span><strong>{selected.episodes.filter(e=>e.status==="completed").length}</strong><small>{selectedQuick?"提取完成 · 未核证":"证据通过"}</small></span><span><strong>{selected.episodes.filter(e=>e.status==="failed").length}</strong><small>失败待重试</small></span><span><strong>{selectedQuick?"百炼":"Codex"}</strong><small>{selectedQuick?"视频提取":"证据分析"}</small></span></div>
        <div className="download-progress-track"><i style={{width:`${selected.progressTotal?selected.progressCurrent/selected.progressTotal*100:2}%`}}/></div>
        <div className="download-destination"><FolderOpen size={14}/><span>{selected.outputDir}</span>{combined&&<button type="button" className="secondary-button" onClick={()=>void open(combined)}><FileText size={14}/>合并稿</button>}
          {!terminal(selected.status)&&<button type="button" className="secondary-button" disabled={!!busy} onClick={()=>void action(selected,"cancel")}><XCircle size={14}/>取消</button>}
          {["partial","failed","cancelled","interrupted"].includes(selected.status)&&<button type="button" className="secondary-button" disabled={!!busy||!supported} onClick={()=>void action(selected,"retry")}><RefreshCw size={14}/>重试未完成项</button>}
          {selectedQuick&&terminal(selected.status)&&selected.episodes.some(ep=>ep.screenplayPath)&&<button type="button" className="secondary-button" disabled={!!busy||!evidenceReady} onClick={()=>void verify(selected)}><ShieldCheck size={14}/>用此稿做证据解析（Codex）</button>}
        </div>
        {selected.error&&<div className="download-error"><AlertTriangle size={15}/>{formatSeriesToolMessage(selected.error)}</div>}
        {selectedQuick&&selected.episodes.some(ep=>ep.screenplayPath&&(!ep.extractionProfile||ep.extractionProfile==="legacy"))&&<div className="download-error"><AlertTriangle size={15}/>包含历史快速稿：这些文件尚未按当前原版流程重提。升级组件不会改变旧稿；如需对照重提，请选少量集数并指定新目录，提交会产生百炼费用。</div>}
        <div className="analysis-episodes">{selected.episodes.map(ep=><article key={ep.episode}><span>EP{String(ep.episode).padStart(3,"0")}</span><b>{analysisStatusLabel[ep.status]}</b>{ep.screenplayPath&&<><button type="button" onClick={()=>void open(ep.screenplayPath!)}><ExternalLink size={12}/>打开剧本</button><button type="button" onClick={()=>void open(ep.screenplayPath!,true)}><FolderOpen size={12}/>访达</button></>}{ep.provenancePath&&<button type="button" onClick={()=>void open(ep.provenancePath!)}><FileText size={12}/>{selectedQuick?"提取记录":"执行依据"}</button>}{ep.error&&<small title={formatSeriesToolMessage(ep.error)}>{formatSeriesToolMessage(ep.error)}</small>}</article>)}</div>
        <details className="download-log" open={selected.status!=="completed"}><summary>{selectedQuick?"提取日志":"Codex证据日志"}</summary><pre>{formatSeriesToolMessage(selected.log)||"等待队列调度…"}</pre></details>
      </section>}
      </div>
    </div>
  </div>;
}

function SeriesDownloadWorkbench({ onToast, onOpenKnowledge }: { onToast:(tone:"ok"|"error",text:string)=>void; onOpenKnowledge:()=>void }) {
  const [tab,setTab]=useState<"download"|"analysis">("download");
  return <div className="series-workbench"><div className="series-subtabs" role="tablist" aria-label="漫剧工具"><button type="button" className={tab==="download"?"active":""} onClick={()=>setTab("download")}><Download size={14}/>漫剧下载</button><button type="button" className={tab==="analysis"?"active":""} onClick={()=>setTab("analysis")}><FileText size={14}/>剧本解析</button></div>{tab==="download"?<SeriesDownloaderPane onToast={onToast} onOpenKnowledge={onOpenKnowledge}/>:<SeriesAnalysisPane onToast={onToast}/>}</div>;
}

type NovelCapabilities = {
  install: { status: "idle" | "installing" | "ready" | "error"; message: string | null };
  versions: { tomato: string; generic: string };
  licenses: Array<{ component: string; license: string; source: string }>;
  providers: NovelProvider[];
  defaultOutputDir: string;
};

const novelStatusLabel: Record<NovelDownloadJob["status"], string> = {
  queued: "排队中",
  running: "下载中",
  completed: "已完成",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

function NovelDownloadWorkbench({ onToast, onOpenKnowledge }: { onToast: (tone: "ok" | "error", text: string) => void; onOpenKnowledge:()=>void }) {
  const [capabilities, setCapabilities] = useState<NovelCapabilities | null>(null);
  const [provider, setProvider] = useState<NovelProviderId>("fanqie");
  const [input, setInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<NovelSearchResult[]>([]);
  const [preview, setPreview] = useState<NovelPreview | null>(null);
  const [outputDir, setOutputDir] = useState("");
  const [formats, setFormats] = useState<NovelDownloadFormat[]>(["txt"]);
  const [customRange, setCustomRange] = useState(false);
  const [rangeStart, setRangeStart] = useState(1);
  const [rangeEnd, setRangeEnd] = useState(1);
  const [confirmed, setConfirmed] = useState(false);
  const [jobs, setJobs] = useState<NovelDownloadJob[]>([]);
  const [library, setLibrary] = useState<NovelLibraryItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [providerHealth, setProviderHealth] = useState<Partial<Record<NovelProviderId, "ok" | "error">>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextCapabilities, nextJobs, nextLibrary] = await Promise.all([
        api<NovelCapabilities>("/api/novel-downloads/capabilities"),
        api<{ jobs: NovelDownloadJob[] }>("/api/novel-downloads"),
        api<{ items: NovelLibraryItem[] }>("/api/novel-library"),
      ]);
      setCapabilities(nextCapabilities);
      setOutputDir((current) => current || nextCapabilities.defaultOutputDir);
      setJobs(nextJobs.jobs);
      setLibrary(nextLibrary.items);
      setSelectedId((current) => current ?? nextJobs.jobs[0]?.id ?? null);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "小说下载状态读取失败");
    }
  }, [onToast]);

  const hasActiveJob = jobs.some((job) => job.status === "queued" || job.status === "running");
  useEffect(() => {
    const initialRefresh = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => void refresh(), hasActiveJob ? 1500 : 6000);
    return () => {
      window.clearTimeout(initialRefresh);
      window.clearInterval(interval);
    };
  }, [hasActiveJob, refresh]);

  const selectedProvider = capabilities?.providers.find((item) => item.id === provider) ?? null;
  const selectedJob = jobs.find((job) => job.id === selectedId) ?? jobs[0] ?? null;
  const coverSrc = (value: string | null) => value?.startsWith("/") ? `${API}${value}` : value ?? undefined;

  const install = async () => {
    setBusy("install");
    try {
      await api("/api/novel-downloads/install", { method: "POST" });
      await refresh();
      onToast("ok", "小说下载组件安装完成");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "组件安装失败");
    } finally { setBusy(null); }
  };

  const chooseOutputDir = async () => {
    setBusy("directory");
    try {
      const result = await api<{ path: string | null }>("/api/system/choose-directory", { method: "POST" });
      if (result.path) setOutputDir(result.path);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "目录选择失败");
    } finally { setBusy(null); }
  };

  const searchBooks = async () => {
    setBusy("search");
    try {
      const result = await api<{ items: NovelSearchResult[] }>("/api/novel-downloads/search", {
        method: "POST", body: JSON.stringify({ provider, query: searchQuery }),
      });
      setSearchResults(result.items);
      if (!result.items.length) onToast("error", "没有找到匹配书籍");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "站内搜索失败");
    } finally { setBusy(null); }
  };

  const loadPreview = async (sourceInput = input) => {
    setBusy("preview");
    try {
      const result = await api<NovelPreview>("/api/novel-downloads/preview", {
        method: "POST", body: JSON.stringify({ provider, input: sourceInput }),
      });
      setInput(sourceInput);
      setPreview(result);
      setRangeStart(1);
      setRangeEnd(Math.max(1, result.chapterCount));
    } catch (error) {
      setPreview(null);
      onToast("error", error instanceof Error ? error.message : "书籍预览失败");
    } finally { setBusy(null); }
  };

  const healthCheck = async () => {
    setBusy("health");
    try {
      const result = await api<{ title: string; chapterTitle: string | null }>("/api/novel-downloads/health-check", {
        method: "POST", body: JSON.stringify({ provider, input }),
      });
      setProviderHealth((current) => ({ ...current, [provider]: "ok" }));
      onToast("ok", `平台检查通过：${result.title} · ${result.chapterTitle ?? "首个公开章节"}`);
    } catch (error) {
      setProviderHealth((current) => ({ ...current, [provider]: "error" }));
      onToast("error", error instanceof Error ? error.message : "平台健康检查失败");
    } finally { setBusy(null); }
  };

  const toggleFormat = (format: NovelDownloadFormat) => {
    setFormats((current) => current.includes(format)
      ? current.length === 1 ? current : current.filter((item) => item !== format)
      : [...current, format]);
  };

  const startDownload = async () => {
    if (!preview || !confirmed) return;
    setBusy("start");
    try {
      const job = await api<NovelDownloadJob>("/api/novel-downloads", {
        method: "POST",
        body: JSON.stringify({
          provider,
          input,
          outputDir,
          formats,
          rangeStart: customRange ? rangeStart : null,
          rangeEnd: customRange ? rangeEnd : null,
          confirmed: true,
        }),
      });
      setJobs((current) => [job, ...current]);
      setSelectedId(job.id);
      onToast("ok", "小说任务已加入下载队列");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "小说下载创建失败");
    } finally { setBusy(null); }
  };

  const jobAction = async (job: NovelDownloadJob, action: "cancel" | "retry") => {
    setBusy(`${action}-${job.id}`);
    try {
      const next = await api<NovelDownloadJob>(`/api/novel-downloads/${job.id}/${action}`, { method: "POST" });
      if (action === "retry") {
        setJobs((current) => [next, ...current]);
        setSelectedId(next.id);
      } else setJobs((current) => current.map((item) => item.id === next.id ? next : item));
      onToast("ok", action === "retry" ? "已创建重试任务" : "任务已取消");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "任务操作失败");
    } finally { setBusy(null); }
  };

  const openLibraryFile = async (path: string, reveal = false) => {
    try {
      await api(`/api/novel-library/${reveal ? "reveal" : "open"}`, { method: "POST", body: JSON.stringify({ path }) });
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "文件打开失败");
    }
  };

  return <div className="download-workbench novel-workbench">
    <section className="download-hero novel-download-hero">
      <div>
        <span className="writing-kicker"><BookOpen size={14} /> 小说下载 · NOVEL DOWNLOADER</span>
        <h2>公开免费章节，下载到你指定的本机目录</h2>
        <p>支持番茄、起点、17K、飞卢、QQ 阅读、刺猬猫与 SF 轻小说。不会保存账号、Cookie，也不会解析 VIP、付费墙或加密章节。</p>
      </div>
      <div className="download-hero-stat"><strong>{library.length}</strong><span>本机书库</span></div>
    </section>

    <section className="novel-component-bar">
      <div><ShieldCheck size={17} /><span><strong>固定版本、独立环境</strong><small>番茄 v{capabilities?.versions.tomato ?? "2.4.13"} · NovelDownloader {capabilities?.versions.generic ?? "3.1.1"} · MIT</small></span></div>
      <button type="button" className="secondary-button" disabled={busy === "install" || capabilities?.install.status === "installing"} onClick={() => void install()}>
        {busy === "install" ? <LoaderCircle className="spin" size={14} /> : <Download size={14} />}
        {capabilities?.providers.every((item) => item.status === "available") ? "重新校验组件" : "安装小说下载组件"}
      </button>
    </section>

    <div className="novel-provider-grid">
      {capabilities?.providers.map((item) => <button key={item.id} type="button" className={provider === item.id ? "active" : ""} onClick={() => { setProvider(item.id); setPreview(null); setSearchResults([]); }}>
        <span><BookOpen size={15} /></span><strong>{item.name}</strong><small className={`provider-state state-${providerHealth[item.id] === "error" ? "error" : item.status}`}>{providerHealth[item.id] === "error" ? "平台异常" : item.status === "available" ? "可用" : item.status === "installing" ? "安装中" : item.status === "error" ? "平台异常" : "组件缺失"}</small>
      </button>)}
    </div>

    <div className="novel-download-layout">
      <aside className="download-history novel-job-list">
        <div className="download-history-head"><span>任务队列</span><b>{jobs.length}</b></div>
        {jobs.map((job) => <button key={job.id} type="button" className={selectedJob?.id === job.id ? "active" : ""} onClick={() => setSelectedId(job.id)}>
          <span className={`download-history-icon status-${job.status}`}>{job.status === "running" || job.status === "queued" ? <LoaderCircle className="spin" size={14} /> : job.status === "completed" ? <Check size={14} /> : <AlertTriangle size={14} />}</span>
          <span><strong>{job.title || job.sourceBookId}</strong><small>{novelStatusLabel[job.status]} · {job.progressCurrent}/{job.progressTotal || "?"}</small></span>
        </button>)}
        {!jobs.length && <p>还没有小说任务。全局一次运行一个任务，其余会自动排队。</p>}
      </aside>

      <div className="download-main">
        <section className="download-form novel-form">
          <div className="section-title"><div><p className="eyebrow">新建小说下载</p><h3>{selectedProvider?.name ?? "选择平台"}</h3></div><span className={`status-badge ${selectedProvider?.status === "available" ? "status-success" : "status-error"}`}>{selectedProvider?.message ?? "正在读取组件状态"}</span></div>
          {selectedProvider?.supportsSearch && <div className="novel-search-row">
            <input value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder={`在${selectedProvider.name}搜索书名或作者`} />
            <button type="button" className="secondary-button" disabled={!searchQuery.trim() || busy === "search" || selectedProvider.status !== "available"} onClick={() => void searchBooks()}>{busy === "search" ? <LoaderCircle className="spin" size={14} /> : <Search size={14} />} 搜索</button>
          </div>}
          {!!searchResults.length && <div className="novel-search-results">{searchResults.map((item) => <button key={`${item.provider}-${item.bookId}`} type="button" onClick={() => void loadPreview(item.sourceUrl)}><strong>{item.title}</strong><span>{item.author || "作者未知"} · ID {item.bookId}</span></button>)}</div>}
          <label className="novel-source-input">书籍链接或 ID<div><input value={input} onChange={(event) => { setInput(event.target.value); setPreview(null); }} placeholder="粘贴书籍详情页链接；输入纯数字 ID 时以当前平台识别" /><span className="novel-source-actions"><button type="button" className="secondary-button" disabled={!input.trim() || busy === "health" || selectedProvider?.status !== "available"} onClick={() => void healthCheck()}>{busy === "health" ? <LoaderCircle className="spin" size={14} /> : <ShieldCheck size={14} />} 平台检查</button><button type="button" className="secondary-button" disabled={!input.trim() || busy === "preview" || selectedProvider?.status !== "available"} onClick={() => void loadPreview()}>{busy === "preview" ? <LoaderCircle className="spin" size={14} /> : <BookOpen size={14} />} 读取书籍</button></span></div></label>

          {preview && <article className="novel-preview-card">
            {preview.coverUrl ? <img src={coverSrc(preview.coverUrl)} alt={`${preview.title}封面`} /> : <div className="novel-cover-placeholder"><BookOpen size={24} /></div>}
            <div><p>{selectedProvider?.name} · {preview.serialStatus ?? "状态未知"}</p><h3>{preview.title}</h3><strong>{preview.author || "作者未知"}</strong><span>{preview.summary || "暂无简介"}</span><small>目录 {preview.chapterCount} 章 · 标记公开免费 {preview.freeChapterCount ?? preview.chapterCount} 章（{preview.freeRangeStart ?? 1}–{preview.freeRangeEnd ?? preview.chapterCount}）<br />{preview.firstChapterTitle ?? "首章未知"} → {preview.lastChapterTitle ?? "末章未知"}</small></div>
          </article>}

          {preview && <div className="novel-download-options">
            <label>保存目录<div className="path-input"><input value={outputDir} onChange={(event) => setOutputDir(event.target.value)} /><button type="button" disabled={busy === "directory"} onClick={() => void chooseOutputDir()}>{busy === "directory" ? <LoaderCircle className="spin" size={14} /> : <FolderOpen size={14} />} 选择</button></div></label>
            <fieldset><legend>输出格式</legend><label><input type="checkbox" checked={formats.includes("txt")} onChange={() => toggleFormat("txt")} /> TXT</label><label><input type="checkbox" checked={formats.includes("epub")} onChange={() => toggleFormat("epub")} /> EPUB</label></fieldset>
            <fieldset><legend>章节范围</legend><label><input type="radio" checked={!customRange} onChange={() => setCustomRange(false)} /> 全部公开免费章节</label><label><input type="radio" checked={customRange} onChange={() => setCustomRange(true)} /> 指定范围</label>{customRange && <span className="novel-range"><input type="number" min={1} max={preview.chapterCount} value={rangeStart} onChange={(event) => setRangeStart(Number(event.target.value))} />—<input type="number" min={rangeStart} max={preview.chapterCount} value={rangeEnd} onChange={(event) => setRangeEnd(Number(event.target.value))} /></span>}</fieldset>
          </div>}

          {preview && <label className="download-disclaimer"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /><span><strong>仅下载我有权访问的公开免费章节</strong><small>遇到 VIP、空正文、验证码或页面变化时会停止或跳过，并在任务中列出缺章；不会写入伪正文。</small></span></label>}
          {preview && <div className="download-submit-row"><small>任务会先写入临时目录，完成校验后再移动到所选目录。</small><button type="button" className="primary-button" disabled={!confirmed || !outputDir.trim() || busy === "start" || rangeEnd < rangeStart} onClick={() => void startDownload()}>{busy === "start" ? <LoaderCircle className="spin" size={14} /> : <Download size={14} />} 加入下载队列</button></div>}
        </section>

        {selectedJob && <section className="download-progress-card">
          <header><div><p className="eyebrow">任务进度</p><h3>{selectedJob.title || selectedJob.sourceBookId}</h3></div><span className={`status-badge status-${selectedJob.status === "completed" ? "success" : selectedJob.status === "running" || selectedJob.status === "queued" ? "warning" : "error"}`}>{novelStatusLabel[selectedJob.status]}</span></header>
          <div className="download-metrics"><span><strong>{selectedJob.progressCurrent}/{selectedJob.progressTotal || "?"}</strong><small>已处理</small></span><span><strong>{selectedJob.downloadedChapters}</strong><small>有效章节</small></span><span><strong>{selectedJob.missingChapters.length}</strong><small>缺章</small></span><span><strong>{selectedJob.formats.join(" + ").toUpperCase()}</strong><small>格式</small></span></div>
          <div className="download-progress-track"><i style={{ width: `${selectedJob.progressTotal ? Math.min(100, selectedJob.progressCurrent / selectedJob.progressTotal * 100) : selectedJob.status === "queued" ? 1 : 4}%` }} /></div>
          <div className="download-destination"><FolderOpen size={14} /><span title={selectedJob.outputDir}>{selectedJob.outputDir}</span>{(selectedJob.status === "running" || selectedJob.status === "queued") && <button type="button" className="secondary-button" onClick={() => void jobAction(selectedJob, "cancel")}><XCircle size={14} /> 取消</button>}{["failed", "partial", "cancelled", "interrupted"].includes(selectedJob.status) && <button type="button" className="secondary-button" onClick={() => void jobAction(selectedJob, "retry")}><RefreshCw size={14} /> 重试</button>}</div>
          {selectedJob.error && <div className="download-error"><AlertTriangle size={15} /> {selectedJob.error}</div>}
          {!!selectedJob.missingChapters.length && <div className="novel-missing">缺失章节：{selectedJob.missingChapters.join("、")}</div>}
          <details className="download-log" open={selectedJob.status !== "completed"}><summary>进度日志</summary><pre>{selectedJob.log || "等待队列调度…"}</pre></details>
        </section>}

        <section className="novel-library-card">
          <header><div><p className="eyebrow">本机书库</p><h3>已完成小说</h3></div><span><Library size={15} /> {library.length} 本</span></header>
          <div className="novel-library-list">{library.map((item) => <article key={item.id}>
            {item.coverUrl ? <img src={coverSrc(item.coverUrl)} alt="" /> : <div className="novel-library-icon"><BookOpen size={18} /></div>}
            <div><strong>{item.title}</strong><small>{item.author || "作者未知"} · {item.chapterCount} 章 · {item.formats.join("/").toUpperCase()}</small><span title={item.outputFiles[0]}>{item.outputFiles[0]}</span></div>
            <div className="novel-library-actions"><button type="button" onClick={onOpenKnowledge}><Layers3 size={13} /> 配成案例</button><button type="button" onClick={() => void openLibraryFile(item.outputFiles[0])}><ExternalLink size={13} /> 打开文件</button><button type="button" onClick={() => void openLibraryFile(item.outputFiles[0], true)}><FolderOpen size={13} /> 在访达中显示</button></div>
          </article>)}</div>
          {!library.length && <p className="novel-library-empty">完成并校验后的小说会出现在这里。</p>}
        </section>
      </div>
    </div>
  </div>;
}

function DownloadCenter({ onToast, onOpenKnowledge }: { onToast: (tone: "ok" | "error", text: string) => void; onOpenKnowledge:()=>void }) {
  const [tab, setTab] = useState<"series" | "novel">("novel");
  return <div className="download-center">
    <div className="download-center-tabs" role="tablist" aria-label="下载类型">
      <button type="button" role="tab" aria-selected={tab === "series"} className={tab === "series" ? "active" : ""} onClick={() => setTab("series")}><Film size={15} /> 漫剧下载</button>
      <button type="button" role="tab" aria-selected={tab === "novel"} className={tab === "novel" ? "active" : ""} onClick={() => setTab("novel")}><BookOpen size={15} /> 小说下载</button>
    </div>
    {tab === "series" ? <SeriesDownloadWorkbench onToast={onToast} onOpenKnowledge={onOpenKnowledge} /> : <NovelDownloadWorkbench onToast={onToast} onOpenKnowledge={onOpenKnowledge} />}
  </div>;
}

function LeleAnalysisSettings({ onToast }: { onToast: (tone:"ok"|"error",text:string)=>void }) {
  const [settings,setSettings]=useState<LeleUiSettings|null>(null); const [capabilities,setCapabilities]=useState<SeriesAnalysisCapabilities|null>(null); const [apiKey,setApiKey]=useState(""); const [busy,setBusy]=useState<string|null>(null);
  const load=useCallback(async()=>{const[c,s]=await Promise.all([api<SeriesAnalysisCapabilities>("/api/series-analysis/capabilities"),api<LeleUiSettings>("/api/series-analysis/lele-settings")]);setCapabilities(c);setSettings(s);},[]);
  useEffect(()=>{const initial=window.setTimeout(()=>void load().catch(()=>undefined),0);return()=>window.clearTimeout(initial);},[load]);
  const install=async()=>{setBusy("install");try{await api("/api/series-analysis/lele-install",{method:"POST",body:"{}"});await load();onToast("ok","视频解析组件已安装并校验");}catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"视频解析组件安装失败");}finally{setBusy(null);}};
  const save=async()=>{if(!settings)return;setBusy("save");try{const next=await api<LeleUiSettings>("/api/series-analysis/lele-settings",{method:"POST",body:JSON.stringify({...settings,apiKey:apiKey||undefined})});setSettings(next);setApiKey("");await load();onToast("ok","全模态配置已保存，API Key 已写入 Mac 钥匙串");}catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"全模态配置保存失败");}finally{setBusy(null);}};
  const test=async()=>{setBusy("test");try{const result=await api<{message:string}>("/api/series-analysis/lele-test",{method:"POST"});onToast("ok",result.message);}catch(error){onToast("error",error instanceof Error?formatSeriesToolMessage(error.message):"全模态连接失败");}finally{setBusy(null);}};
  return <section className="setting-section vertical lele-component-settings">
    <div className="setting-copy"><strong>百炼视频提取模型</strong><small>仅视频提取固定使用 qwen3.5-omni-flash；资料库证据解析走 Codex，不使用此 API。API Key 只保存在 Mac 钥匙串。</small></div>
    <div className="lele-settings-status"><span className={`status-badge ${capabilities?.lele.installed?"status-success":"status-warning"}`}>{capabilities?.lele.installed?"视频组件已安装":"视频组件未安装"}</span><span className={`status-badge ${settings?.configured?"status-success":"status-warning"}`}>{settings?.configured?"模型 API 已配置":"模型 API 未配置"}</span></div>
    {settings&&<><label>OpenAI 兼容 API 基础地址<input value={settings.baseUrl} readOnly/></label><label>全模态模型名<input value={settings.model} readOnly/></label><label>通义千问 API Key<input type="password" value={apiKey} onChange={event=>setApiKey(event.target.value)} placeholder={settings.configured?"已存入 Mac 钥匙串；留空不更改":"输入通义千问 API Key"}/></label><label>失败重试<select value={settings.retryCount} onChange={event=>setSettings({...settings,retryCount:Number(event.target.value)})}>{Array.from({length:21},(_,value)=><option key={value} value={value}>{value} 次</option>)}</select><small>首次请求之外的重试数；限流/服务端故障按原版规则最多额外补试3次，可能产生费用。</small></label>
      <label>提取提示词版本<select value={settings.promptProfile??"original"} onChange={event=>{const promptProfile=event.target.value as "original"|"custom";setSettings({...settings,promptProfile,prompt:promptProfile==="original"?settings.originalPrompt??settings.prompt:settings.customPrompt??settings.prompt});}}><option value="original">原版完整提示词（默认）</option><option value="custom">自定义精度规则（非原版）</option></select></label>
      <small>{settings.promptProfile==="custom"?"仅使用你在下方填写的提示词，不暗加规则。原版全文单独保留；修改需保存才生效。":"完整保留原版场景示例、VO/OS约定和时间轴要求；不混入资料库证据规则。旧自定义提示词仍保留，可切换查看。"}</small>
      <details><summary>查看实际提取提示词 · {settings.promptProfile==="custom"?"可编辑":"原版只读"}</summary><textarea readOnly={settings.promptProfile!=="custom"} value={settings.prompt} onChange={event=>setSettings({...settings,prompt:event.target.value,customPrompt:event.target.value})}/><small>提交时按原版注入视频文件名；只有分段视频追加原版时间范围说明，无其他隐藏提示词。</small></details></>}
    <small className="lele-attribution">macOS 原生解析组件 {capabilities?.lele.nativeBridgeVersion??"未加载"} · {capabilities?.analysisModesVersion==="two-tier-v1"?"视频提取走百炼 · 证据核查走Codex":"两档策略等待核心更新"}</small>
    <div className="lele-settings-actions"><button type="button" className="secondary-button" disabled={busy==="install"} onClick={()=>void install()}>{busy==="install"?<LoaderCircle className="spin" size={14}/>:<Download size={14}/>} {capabilities?.lele.installed?"重新安装":"安装组件"}</button><button type="button" className="secondary-button" disabled={!settings?.configured||busy==="test"} onClick={()=>void test()}>测试连接</button><button type="button" className="primary-button" disabled={!settings||busy==="save"} onClick={()=>void save()}><Settings2 size={14}/>保存配置</button></div>
  </section>;
}

function ProjectVisualStyleBar({ project, onSaved, onToast }: {
  project: Project;
  onSaved: () => void;
  onToast: (tone: "ok" | "error", text: string) => void;
}) {
  const [visualStyle, setVisualStyle] = useState<ProjectVisualStyle>(project.visualStyle);
  const [notes, setNotes] = useState(project.visualStyleNotes);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setVisualStyle(project.visualStyle); setNotes(project.visualStyleNotes); }, [project.id, project.visualStyle, project.visualStyleNotes]);
  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/projects/${project.id}/visual-style`, { method: "PATCH", body: JSON.stringify({ visualStyle, visualStyleNotes: notes.trim() }) });
      onSaved();
      onToast("ok", "项目资产图风格已保存");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "项目资产图风格保存失败"); }
    finally { setSaving(false); }
  };
  return <section className="project-visual-style-bar" aria-label="项目资产图风格">
    <div><strong>项目资产图风格</strong><small>只影响当前项目的人物、场景与道具资产。</small></div>
    <label>视觉世界<select value={visualStyle} onChange={(event) => setVisualStyle(event.target.value as ProjectVisualStyle)}>{VISUAL_STYLE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
    <label className="project-style-notes">补充说明<input value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="年份/朝代、地域、阶层、材料与禁止元素" /></label>
    <button type="button" disabled={saving} onClick={() => void save()}>{saving ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}保存</button>
  </section>;
}

function NovelDownloadSettings({ onToast }: { onToast: (tone: "ok" | "error", text: string) => void }) {
  const [capabilities, setCapabilities] = useState<NovelCapabilities | null>(null);
  const [installing, setInstalling] = useState(false);
  const load = () => api<NovelCapabilities>("/api/novel-downloads/capabilities").then(setCapabilities);
  useEffect(() => { void load().catch(() => undefined); }, []);
  return <section className="setting-section vertical novel-component-settings">
    <div className="setting-copy"><strong>小说下载组件</strong><small>依赖安装在本机独立目录，只处理公开免费章节；不保存账号、Cookie，不调用 Node 解密或 OCR。</small></div>
    <div className="novel-settings-grid">
      <span><strong>Tomato-Novel-Downloader</strong><small>v{capabilities?.versions.tomato ?? "2.4.13"} · SHA-256 校验 · MIT</small></span>
      <span><strong>NovelDownloader</strong><small>{capabilities?.versions.generic ?? "3.1.1"} · Python 3.13 隔离环境 · MIT</small></span>
      <span><strong>平台状态</strong><small>{capabilities ? `${capabilities.providers.filter((item) => item.status === "available").length} / ${capabilities.providers.length} 可用` : "正在读取"}</small></span>
    </div>
    <div className="novel-license-links">{capabilities?.licenses.map((item) => <a key={item.component} href={item.source} target="_blank" rel="noreferrer"><ExternalLink size={12} /> {item.component} · {item.license}</a>)}</div>
    <button type="button" className="secondary-button full" disabled={installing} onClick={() => {
      setInstalling(true);
      void api("/api/novel-downloads/install", { method: "POST" }).then(load).then(() => onToast("ok", "小说下载组件已安装并校验")).catch((error) => onToast("error", error instanceof Error ? error.message : "组件安装失败")).finally(() => setInstalling(false));
    }}>{installing ? <LoaderCircle className="spin" size={14} /> : <Download size={14} />} {capabilities?.providers.every((item) => item.status === "available") ? "重新安装并校验" : "安装小说下载组件"}</button>
  </section>;
}

function ScriptPipelineWorkbench({
  project,
  view = "writing",
  usesOverseasWorkflow,
  storyboardAutomationSettings,
  storyboardShots,
  projectAssetPlan,
  projectAssetDefinitions,
  projectAssetVariants,
  onOpenStoryboards,
  onOpenAssetLibrary,
  onToast,
}: {
  project: Project;
  view?: "writing" | "assets";
  usesOverseasWorkflow: boolean;
  storyboardAutomationSettings: StoryboardAutomationSettings;
  storyboardShots: StoryboardShot[];
  projectAssetPlan: ProjectAssetPlan | null;
  projectAssetDefinitions: ProjectAssetDefinition[];
  projectAssetVariants: ProjectAssetVariant[];
  onOpenStoryboards: (episodeNumber?: number) => void;
  onOpenAssetLibrary: () => void;
  onToast: (tone: "ok" | "error", text: string) => void;
}) {
  const [summary, setSummary] = useState<WritingSummary | null>(null);
  const [developmentPath, setDevelopmentPath] = useState(`${project.rootPath.replace(/\/$/, "")}/scripts_zh/EP01-03_development_draft.md`);
  const [scriptPath, setScriptPath] = useState(
    usesOverseasWorkflow ? "" : `${project.rootPath.replace(/\/$/, "")}/剧本`,
  );
  const [novelPath, setNovelPath] = useState("");
  const [mode, setMode] = useState<"15s" | "30s">(storyboardAutomationSettings.breakdownMode ?? "15s");
  const [promptOutputRoot, setPromptOutputRoot] = useState(storyboardAutomationSettings.promptOutputRoot ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedEpisode, setSelectedEpisode] = useState<number | null>(null);
  const [remakeDraft, setRemakeDraft] = useState<BreakdownRemakeDraft | null>(null);
  const [expandedBreakdownBatchId, setExpandedBreakdownBatchId] = useState<string | null>(null);
  const [episodeEditor, setEpisodeEditor] = useState<BreakdownEpisodeEditor | null>(null);
  const [extractProjectAssets, setExtractProjectAssets] = useState(true);
  const [assetCategories, setAssetCategories] = useState<ProjectAssetExtractionCategory[]>([
    "character", "wardrobe", "animal", "scene", "prop",
  ]);
  const [assetExtractionRun, setAssetExtractionRun] = useState<ProjectAssetExtractionRun | null>(null);
  const [assetMergeSelection, setAssetMergeSelection] = useState<string[]>([]);
  const [assetWorkflowRun, setAssetWorkflowRun] = useState<ProjectAssetWorkflowRun | null>(null);
  const [assetWorkflowTab, setAssetWorkflowTab] = useState<"biographies" | "wardrobe" | "animals" | "scenes" | "props" | "conflicts">("biographies");
  const [assetSourceDragTarget, setAssetSourceDragTarget] = useState<"novel" | "script" | null>(null);
  const novelSourceInputRef = useRef<HTMLInputElement>(null);
  const scriptSourceInputRef = useRef<HTMLInputElement>(null);
  const compactScriptInputRef = useRef<HTMLInputElement>(null);
  const episodeBreakdownTextRef = useRef<HTMLTextAreaElement>(null);
  const episodeShotAnchors = useMemo(
    () => breakdownShotAnchors(episodeEditor?.text ?? ""),
    [episodeEditor?.text],
  );

  useEffect(() => setPromptOutputRoot(storyboardAutomationSettings.promptOutputRoot ?? ""), [storyboardAutomationSettings.promptOutputRoot]);

  const choosePromptOutputRoot = async () => {
    setBusy("choose-prompt-output-root");
    try {
      const result = await api<{ path: string | null }>("/api/system/choose-directory", { method: "POST" });
      if (result.path) setPromptOutputRoot(result.path);
    } catch (error) { onToast("error", error instanceof Error ? error.message : "分镜提示词目录选择失败"); }
    finally { setBusy(null); }
  };

  const savePromptOutputRoot = async () => {
    setBusy("save-prompt-output-root");
    try {
      await api(`/api/projects/${project.id}/storyboard-automation-settings`, {
        method: "PATCH", body: JSON.stringify({ promptOutputRoot: promptOutputRoot.trim(), groupSize: 10 }),
      });
      onToast("ok", "分镜提示词存放目录已保存");
    } catch (error) { onToast("error", error instanceof Error ? error.message : "分镜提示词目录保存失败"); }
    finally { setBusy(null); }
  };

  const refresh = useCallback(async () => {
    try {
      setSummary(await api<WritingSummary>(`/api/writing/projects/${project.id}/summary`));
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "剧本批次读取失败");
    }
  }, [onToast, project.id]);

  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => void refresh(), 5000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [refresh]);

  const refreshAssetExtraction = useCallback(async (runId?: string | null) => {
    try {
      const run = runId
        ? await api<ProjectAssetExtractionRun>(`/api/projects/${project.id}/asset-extractions/${runId}`)
        : (await api<ProjectAssetExtractionRun[]>(`/api/projects/${project.id}/asset-extractions`))[0] ?? null;
      setAssetExtractionRun(run);
      return run;
    } catch {
      setAssetExtractionRun(null);
      return null;
    }
  }, [project.id]);

  useEffect(() => {
    const initial = window.setTimeout(() => void refreshAssetExtraction(), 0);
    const interval = window.setInterval(() => {
      if (!assetExtractionRun || ["queued", "extracting"].includes(assetExtractionRun.status)) {
        void refreshAssetExtraction(assetExtractionRun?.id);
      }
    }, 1500);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [assetExtractionRun?.id, assetExtractionRun?.status, refreshAssetExtraction]);

  const refreshAssetWorkflow = useCallback(async (runId?: string | null) => {
    try {
      const run = runId
        ? await api<ProjectAssetWorkflowRun>(`/api/projects/${project.id}/asset-workflows/${runId}`)
        : (await api<ProjectAssetWorkflowRun[]>(`/api/projects/${project.id}/asset-workflows`))[0] ?? null;
      setAssetWorkflowRun(run);
      return run;
    } catch {
      setAssetWorkflowRun(null);
      return null;
    }
  }, [project.id]);

  useEffect(() => {
    const initial = window.setTimeout(() => void refreshAssetWorkflow(), 0);
    const interval = window.setInterval(() => {
      if (assetWorkflowRun && !["completed", "failed"].includes(assetWorkflowRun.status)) void refreshAssetWorkflow(assetWorkflowRun.id);
    }, 1800);
    return () => { window.clearTimeout(initial); window.clearInterval(interval); };
  }, [assetWorkflowRun?.id, assetWorkflowRun?.status, refreshAssetWorkflow]);

  const artifacts = summary?.artifacts ?? [];
  const runs = summary?.runs ?? [];
  const currentImportedBatchIds = new Set((summary?.episodes ?? [])
    .map((episode) => episode.approvedArtifactId)
    .filter((artifactId): artifactId is string => Boolean(artifactId)));
  const importedBatches = artifacts
    .filter((artifact) => artifact.kind === "episode_batch" && artifact.status === "approved" && artifact.metadata?.directScriptImport === true)
    .filter((artifact) => currentImportedBatchIds.has(artifact.id))
    .sort((left, right) => (right.version ?? 0) - (left.version ?? 0))
    .filter((artifact, index, all) => all.findIndex((candidate) => candidate.scopeKey === artifact.scopeKey) === index)
    .sort((left, right) => (left.scopeKey ?? "").localeCompare(right.scopeKey ?? ""));
  const importedEpisodes = [...new Set((summary?.sourceDocuments ?? [])
    .map((document) => document.metadata && typeof document.metadata === "object" &&
      (document.metadata as Record<string, unknown>).directScriptImport === true
      ? Number((document.metadata as Record<string, unknown>).episodeNumber)
      : 0)
    .filter((episode) => Number.isInteger(episode) && episode > 0))]
    .sort((left, right) => left - right);
  const developmentDocument = (summary?.sourceDocuments ?? []).find((document) => document.kind === "development_script");
  const novelDocument = (summary?.sourceDocuments ?? []).find((document) => document.kind === "novel");
  const developmentMetadata = developmentDocument?.metadata && typeof developmentDocument.metadata === "object"
    ? developmentDocument.metadata as Record<string, unknown>
    : {};
  const developmentEpisodes = Array.isArray(developmentMetadata.episodeNumbers)
    ? developmentMetadata.episodeNumbers.map(Number).filter((episode) => Number.isInteger(episode) && episode > 0)
    : [];
  const recognizedEpisodes = usesOverseasWorkflow
    ? [...new Set([...developmentEpisodes, ...importedEpisodes])].sort((left, right) => left - right)
    : importedEpisodes;
  const assetCounts = {
    individuals: projectAssetDefinitions.filter((item) => item.kind === "character_individual").length,
    ensembles: projectAssetDefinitions.filter((item) => item.kind === "character_ensemble").length,
    crowds: projectAssetDefinitions.filter((item) => item.kind === "crowd").length,
    scenes: projectAssetDefinitions.filter((item) => item.kind === "scene").length,
    props: projectAssetDefinitions.filter((item) => item.kind === "prop").length,
    needsReference: projectAssetVariants.filter((item) => item.status === "needs_reference").length,
  };

  useEffect(() => {
    if (!usesOverseasWorkflow) return;
    const originalPath = typeof developmentDocument?.originalPath === "string" ? developmentDocument.originalPath : "";
    if (!originalPath) return;
    const syncPath = window.setTimeout(() => setDevelopmentPath(originalPath), 0);
    return () => window.clearTimeout(syncPath);
  }, [developmentDocument?.originalPath, usesOverseasWorkflow]);
  useEffect(() => {
    const originalPath = typeof novelDocument?.originalPath === "string" ? novelDocument.originalPath : "";
    if (!originalPath || novelPath.trim()) return;
    const syncPath = window.setTimeout(() => setNovelPath(originalPath), 0);
    return () => window.clearTimeout(syncPath);
  }, [novelDocument?.originalPath, novelPath]);
  const completeEpisodes = new Set(importedBatches.flatMap((artifact) =>
    ((artifact.metadata?.episodeNumbers as number[] | undefined) ?? []).map(Number),
  ));
  const pendingEpisodes = importedEpisodes.filter((episode) => !completeEpisodes.has(episode));
  const latestRunFor = (artifact: WritingArtifactView) => runs
    .filter((run) =>
      run.stage === "shot_breakdown" &&
      run.scopeKey === artifact.scopeKey &&
      recordText(run.expectedSchema, "breakdownMode") === mode &&
      run.inputArtifactIds?.includes(artifact.id),
    )
    .sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""))[0];
  const breakdownFor = (artifact: WritingArtifactView) => artifacts
    .filter((candidate) =>
      candidate.kind === "shot_breakdown" && candidate.scopeKey === artifact.scopeKey &&
      recordText(candidate.metadata, "breakdownMode") === mode && !["legacy", "stale"].includes(candidate.status ?? ""),
    )
    .sort((left, right) => (right.version ?? 0) - (left.version ?? 0))[0];
  const breakdownEpisodeNumbers = (artifact: WritingArtifactView) =>
    ((artifact.metadata?.episodeNumbers as number[] | undefined) ?? [])
      .map(Number)
      .filter((episode) => Number.isInteger(episode) && episode > 0)
      .sort((left, right) => left - right);
  const shotsForBreakdownEpisode = (output: WritingArtifactView, episodeNumber: number) => {
    const scopeIds = output.metadata?.scopeIdsByEpisode && typeof output.metadata.scopeIdsByEpisode === "object"
      ? output.metadata.scopeIdsByEpisode as Record<string, unknown>
      : {};
    const declaredScopeId = typeof scopeIds[String(episodeNumber)] === "string"
      ? String(scopeIds[String(episodeNumber)])
      : "";
    const candidates = storyboardShots.filter((shot) =>
      shot.episodeNumber === episodeNumber && shot.breakdownMode === mode,
    );
    const linked = candidates.filter((shot) =>
      shot.breakdownArtifactId === output.id || (declaredScopeId && shot.scopeId === declaredScopeId),
    );
    if (linked.length) return linked.sort((left, right) => left.shotNumber - right.shotNumber);
    const latestScopeCode = candidates.map((shot) => shot.scopeCode).sort().at(-1);
    return candidates.filter((shot) => shot.scopeCode === latestScopeCode)
      .sort((left, right) => left.shotNumber - right.shotNumber);
  };
  const friendlyBreakdownError = (message?: string | null) => {
    if (!message) return "生成失败，可重试";
    if (message.includes("expected number") || message.includes("expected array") || message.trim().startsWith("[")) {
      return "旧任务的结果格式不完整，请点击重新生成";
    }
    if (message.includes("旧合同产物") || message.includes("第二季 V4")) {
      return "旧拆镜任务已失效，请点击重新生成";
    }
    return message;
  };

  const importScripts = async () => {
    if (!scriptPath.trim()) return;
    setBusy("import");
    try {
      const result = await api<{
        count: number;
        completeBatches: Array<{ scopeKey: string }>;
        incompleteBatches: Array<{ scopeKey: string; missingEpisodes: number[] }>;
        skippedVersions: Array<{ episodeNumber: number; name: string }>;
        assetExtractionRunId: string | null;
      }>(`/api/writing/projects/${project.id}/scripts/import-path`, {
        method: "POST",
        body: JSON.stringify({
          path: scriptPath.trim(),
          assetExtraction: {
            enabled: extractProjectAssets,
            categories: assetCategories,
          },
        }),
      });
      if (result.assetExtractionRunId) await refreshAssetExtraction(result.assetExtractionRunId);
      await refresh();
      const skipped = result.skippedVersions.length
        ? `；已自动忽略 ${result.skippedVersions.length} 个旧版本`
        : "";
      onToast("ok", `已识别 ${result.count} 集，生成 ${result.completeBatches.length} 个可拆镜批次${skipped}`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "剧本导入失败");
    } finally {
      setBusy(null);
    }
  };

  const startAssetWorkflow = async () => {
    if (!novelPath.trim() && !scriptPath.trim()) return;
    setBusy("asset-workflow-start");
    try {
      const run = await api<ProjectAssetWorkflowRun>(`/api/projects/${project.id}/asset-workflows`, {
        method: "POST",
        body: JSON.stringify({
          ...(novelPath.trim() ? { novelPath: novelPath.trim() } : {}),
          ...(scriptPath.trim() ? { scriptPath: scriptPath.trim() } : {}),
        }),
      });
      setAssetWorkflowRun(run);
      await refresh();
      onToast("ok", "已建立不可变来源快照，正在分析整剧人物与视觉资产");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "整剧资产工作流启动失败");
    } finally {
      setBusy(null);
    }
  };

  const updateAssetWorkflowPlan = (updater: (plan: ProjectAssetWorkflowPlan) => ProjectAssetWorkflowPlan) => {
    setAssetWorkflowRun((current) => current?.plan ? { ...current, plan: updater(current.plan) } : current);
  };

  const saveAssetWorkflowPlan = async () => {
    if (!assetWorkflowRun?.plan) return;
    setBusy("asset-workflow-save");
    try {
      const run = await api<ProjectAssetWorkflowRun>(`/api/projects/${project.id}/asset-workflows/${assetWorkflowRun.id}/plan`, {
        method: "PATCH", body: JSON.stringify({ plan: assetWorkflowRun.plan }),
      });
      setAssetWorkflowRun(run);
      onToast("ok", "人物小传、换装阶段和视觉合同已保存");
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "资产方案保存失败");
    } finally { setBusy(null); }
  };

  const confirmAssetWorkflowPlan = async () => {
    if (!assetWorkflowRun?.plan) return;
    setBusy("asset-workflow-confirm-plan");
    try {
      await api(`/api/projects/${project.id}/asset-workflows/${assetWorkflowRun.id}/plan`, {
        method: "PATCH", body: JSON.stringify({ plan: assetWorkflowRun.plan }),
      });
      const result = await api<{ run: ProjectAssetWorkflowRun; identityQueued: number; sceneAnchorsQueued: number }>(
        `/api/projects/${project.id}/asset-workflows/${assetWorkflowRun.id}/confirm-plan`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setAssetWorkflowRun(result.run);
      onToast("ok", `已确认方案：人物身份卡 ${result.identityQueued} 张、场景锚点 ${result.sceneAnchorsQueued} 张开始生成`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "资料与方案确认失败");
    } finally { setBusy(null); }
  };

  const confirmAssetWorkflowGate = async () => {
    if (!assetWorkflowRun?.plan) return;
    setBusy("asset-workflow-confirm-gate");
    try {
      const library = await api<{ definitions: ProjectAssetDefinition[]; variants: ProjectAssetVariant[] }>(`/api/projects/${project.id}/development-assets`);
      const names = new Set(assetWorkflowRun.plan.biographies.map((item) => item.canonicalName));
      const ids = new Set(library.definitions.filter((item) => item.kind === "character_individual" && names.has(item.canonicalName)).map((item) => item.id));
      const identityVariantIds = library.variants.filter((item) => ids.has(item.assetId) && item.variantType === "identity").map((item) => item.id);
      const result = await api<{ run: ProjectAssetWorkflowRun; queued: number }>(
        `/api/projects/${project.id}/asset-workflows/${assetWorkflowRun.id}/confirm-gate-assets`,
        { method: "POST", body: JSON.stringify({ approved: true, identityVariantIds }) },
      );
      setAssetWorkflowRun(result.run);
      onToast("ok", `身份与场景风格已锁定，已提交 ${result.queued} 张资料库资产`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "第二次门禁确认失败");
    } finally { setBusy(null); }
  };

  const retryAssetWorkflow = async () => {
    if (!assetWorkflowRun) return;
    setBusy("asset-workflow-retry");
    try {
      const result = await api<{ queued?: number; status?: ProjectAssetWorkflowRun["status"] }>(`/api/projects/${project.id}/asset-workflows/${assetWorkflowRun.id}/retry`, {
        method: "POST", body: JSON.stringify({}),
      });
      onToast("ok", result.status === "analyzing" ? "已重新开始全文分析" : `已提交 ${result.queued ?? 0} 张允许自动返工的资产`);
      await refreshAssetWorkflow(assetWorkflowRun.id);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "资产返工失败");
    } finally { setBusy(null); }
  };

  const updateExtractionPreview = (
    updater: (items: ProjectAssetExtractionDraftItem[]) => ProjectAssetExtractionDraftItem[],
  ) => {
    setAssetExtractionRun((current) => current?.preview ? {
      ...current,
      preview: { ...current.preview, items: updater(current.preview.items) },
    } : current);
  };

  const mergeExtractionItems = () => {
    if (!assetExtractionRun?.preview || assetMergeSelection.length < 2) return;
    const selected = assetExtractionRun.preview.items.filter((item) => assetMergeSelection.includes(item.key));
    if (new Set(selected.map((item) => item.kind)).size !== 1) {
      onToast("error", "只能合并同一类型的资产");
      return;
    }
    const [target, ...sources] = selected;
    const sourceKeys = new Set(sources.map((item) => item.key));
    const variantKeyMap = new Map<string, string>();
    const variants = [...target.variants];
    for (const source of sources) {
      for (const variant of source.variants) {
        const equivalent = variants.find((candidate) =>
          candidate.variantType === variant.variantType && candidate.label === variant.label);
        if (equivalent) variantKeyMap.set(variant.key, equivalent.key);
        else {
          const nextKey = `${target.key}:${variant.variantCode}-${variant.key.slice(-6)}`;
          variantKeyMap.set(variant.key, nextKey);
          variants.push({ ...variant, key: nextKey });
        }
      }
    }
    const occurrences = [
      ...target.occurrences,
      ...sources.flatMap((source) => source.occurrences.map((occurrence) => ({
        ...occurrence,
        variantKey: variantKeyMap.get(occurrence.variantKey) ?? occurrence.variantKey,
      }))),
    ];
    const merged: ProjectAssetExtractionDraftItem = {
      ...target,
      aliases: [...new Set([...target.aliases, ...sources.flatMap((item) => [item.canonicalName, ...item.aliases])])],
      evidence: [...new Set([...target.evidence, ...sources.flatMap((item) => item.evidence)])],
      variants,
      occurrences,
    };
    updateExtractionPreview((items) => items
      .filter((item) => !sourceKeys.has(item.key))
      .map((item) => item.key === target.key ? merged : item));
    setAssetMergeSelection([]);
  };

  const splitExtractionOccurrence = (
    item: ProjectAssetExtractionDraftItem,
    occurrenceIndex: number,
  ) => {
    const name = window.prompt("拆分后的资产标准名称", `${item.canonicalName}·新资产`)?.trim();
    if (!name) return;
    const occurrence = item.occurrences[occurrenceIndex];
    const variant = item.variants.find((candidate) => candidate.key === occurrence.variantKey);
    if (!variant) return;
    const suffix = crypto.randomUUID().slice(0, 8);
    const key = `${item.kind}:${name.replace(/\s+/g, "").toLocaleLowerCase()}:${suffix}`;
    const variantKey = `${key}:${variant.variantCode}`;
    const split: ProjectAssetExtractionDraftItem = {
      ...item,
      key,
      canonicalName: name,
      aliases: [name],
      evidence: [occurrence.evidence],
      variants: [{ ...variant, key: variantKey }],
      occurrences: [{ ...occurrence, variantKey }],
    };
    updateExtractionPreview((items) => [
      ...items.map((candidate) => candidate.key === item.key
        ? { ...candidate, occurrences: candidate.occurrences.filter((_, index) => index !== occurrenceIndex) }
        : candidate),
      split,
    ]);
  };

  const confirmAssetExtraction = async () => {
    if (!assetExtractionRun?.preview) return;
    setBusy("asset-extraction-confirm");
    try {
      await api(`/api/projects/${project.id}/asset-extractions/${assetExtractionRun.id}`, {
        method: "PATCH",
        body: JSON.stringify({ preview: assetExtractionRun.preview }),
      });
      const result = await api<{ run: ProjectAssetExtractionRun }>(
        `/api/projects/${project.id}/asset-extractions/${assetExtractionRun.id}/confirm`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setAssetExtractionRun(result.run);
      onToast("ok", `整剧资产清单已应用，共 ${assetExtractionRun.preview.summary.selectedVariantCount} 张待生产资产`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "资产清单应用失败");
    } finally {
      setBusy(null);
    }
  };

  const generateAppliedProjectAssets = async () => {
    setBusy("asset-extraction-generate");
    try {
      const result = await api<{ count: number }>(`/api/projects/${project.id}/development-assets/generate`, {
        method: "POST", body: JSON.stringify({ provider: "auto" }),
      });
      onToast("ok", `已按依赖顺序提交 ${result.count} 张项目资产`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "项目资产提交失败");
    } finally {
      setBusy(null);
    }
  };

  const importDevelopmentScript = async () => {
    if (!developmentPath.trim()) return;
    setBusy("development-import");
    try {
      const result = await api<{ preview: DevelopmentAssetPreview }>(`/api/projects/${project.id}/development-assets/apply`, {
        method: "POST",
        body: JSON.stringify({ path: developmentPath.trim() }),
      });
      await refresh();
      onToast("ok", `已回填 ${result.preview.summary.episodeCount} 集中文开发稿和 ${result.preview.summary.assetCount} 项项目资产`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "中文开发稿回填失败");
    } finally {
      setBusy(null);
    }
  };

  const chooseScriptDirectory = async () => {
    setBusy("choose-script-directory");
    try {
      const result = await api<{ path: string | null }>(
        "/api/system/choose-directory",
        { method: "POST" },
      );
      if (result.path) setScriptPath(result.path);
    } catch (error) {
      onToast(
        "error",
        error instanceof Error ? error.message : "剧本文件夹选择失败",
      );
    } finally {
      setBusy(null);
    }
  };

  const uploadAssetWorkflowSources = async (kind: "novel" | "script", files: File[]) => {
    if (!files.length) return;
    const allowed = kind === "novel" ? /\.(?:txt|md|docx)$/i : /\.(?:txt|md|docx|zip)$/i;
    const accepted = files.filter((file) => allowed.test(file.name));
    if (!accepted.length || (kind === "novel" && accepted.length !== 1)) {
      onToast("error", kind === "novel" ? "原著槽请选择一个 TXT、MD 或 DOCX 文件" : "剧本槽请选择 TXT、MD、DOCX 或 ZIP 文件");
      return;
    }
    const busyKey = `asset-source-upload-${kind}`;
    setBusy(busyKey);
    try {
      const form = new FormData();
      for (const file of accepted) form.append("files", file, file.name);
      const result = await api<{ path: string; fileCount: number; filenames: string[] }>(
        `/api/projects/${project.id}/asset-workflows/source-files?kind=${kind}`,
        { method: "POST", body: form },
      );
      if (kind === "novel") setNovelPath(result.path);
      else setScriptPath(result.path);
      onToast("ok", `${kind === "novel" ? "原著" : "正式剧本"}已接收 ${result.fileCount} 个文件`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "来源文件上传失败");
    } finally {
      setBusy(null);
    }
  };

  const dropAssetWorkflowSources = (kind: "novel" | "script", event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setAssetSourceDragTarget(null);
    void uploadAssetWorkflowSources(kind, Array.from(event.dataTransfer.files));
  };

  const startBreakdown = async (artifact: WritingArtifactView) => {
    setBusy(`breakdown-${artifact.id}`);
    try {
      const previous = latestRunFor(artifact);
      if (previous?.status === "failed") {
        await api(`/api/writing/projects/${project.id}/runs/${previous.id}/retry`, { method: "POST" });
      } else {
        await api(`/api/writing/projects/${project.id}/runs/start`, {
          method: "POST",
          body: JSON.stringify({
            stage: "shot_breakdown",
            scopeKey: artifact.scopeKey,
            inputArtifactIds: [artifact.id],
            breakdownMode: mode,
            shotCountPolicy: mode === "30s" ? "adaptive" : undefined,
            autoExecute: true,
          }),
        });
      }
      await refresh();
      onToast("ok", `${artifact.scopeKey} 已开始生成 ${mode === "15s" ? "15 秒" : "30 秒"}分镜提示词`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "拆镜任务启动失败");
    } finally {
      setBusy(null);
    }
  };

  const openBreakdownRemake = (
    artifact: WritingArtifactView,
    output: WritingArtifactView,
  ) => {
    const episodeNumbers = ((artifact.metadata?.episodeNumbers as number[] | undefined) ?? [])
      .map(Number)
      .filter((episode) => Number.isInteger(episode) && episode > 0)
      .sort((left, right) => left - right);
    const metadataCounts = output.metadata?.shotCounts && typeof output.metadata.shotCounts === "object"
      ? output.metadata.shotCounts as Record<string, unknown>
      : {};
    const capacityByEpisode = new Map(
      (Array.isArray(output.metadata?.adaptiveCapacityEstimates)
        ? output.metadata.adaptiveCapacityEstimates
        : [])
        .map((item) => item && typeof item === "object" ? item as Record<string, unknown> : null)
        .filter((item): item is Record<string, unknown> => Boolean(item))
        .map((item) => [Number(item.episode), item]),
    );
    const minimumCounts = Object.fromEntries(episodeNumbers.map((episode) => [
      episode,
      mode === "15s"
        ? 6
        : Math.max(1, Number(capacityByEpisode.get(episode)?.dialogueFloorShots ?? 1)),
    ]));
    const maximumCounts = Object.fromEntries(episodeNumbers.map((episode) => [
      episode,
      mode === "30s" ? Number.POSITIVE_INFINITY : 6,
    ]));
    const originalCounts = Object.fromEntries(episodeNumbers.map((episode) => {
      const visibleCount = storyboardShots.filter((shot) => shot.episodeNumber === episode).length;
      const storedCount = Number(metadataCounts[String(episode)] ?? 0);
      return [episode, Number.isInteger(storedCount) && storedCount > 0
        ? storedCount
        : visibleCount || minimumCounts[episode]];
    }));
    setRemakeDraft({
      sourceArtifact: artifact,
      breakdownArtifactId: output.id,
      scopeKey: artifact.scopeKey ?? "当前批次",
      episodeNumbers,
      originalCounts,
      minimumCounts,
      maximumCounts,
      targetCounts: Object.fromEntries(episodeNumbers.map((episode) => [
        episode,
        mode === "30s"
          ? Math.max(minimumCounts[episode], Number(capacityByEpisode.get(episode)?.baselineShotCount ?? originalCounts[episode]))
          : 6,
      ])),
      countMode: mode === "30s" ? "adaptive" : "exact",
      note: "",
    });
  };

  const applyRemakeCountPreset = (preset: "adaptive" | -1 | 1) => {
    setRemakeDraft((current) => current ? {
      ...current,
      countMode: preset === "adaptive" ? "adaptive" : "exact",
      targetCounts: Object.fromEntries(current.episodeNumbers.map((episode) => [
        episode,
        mode === "15s"
          ? 6
          : preset === "adaptive"
            ? current.originalCounts[episode]
            : Math.max(current.minimumCounts[episode], current.originalCounts[episode] + preset),
      ])),
    } : null);
  };

  const updateRemakeCount = (episode: number, count: number) => {
    setRemakeDraft((current) => current ? {
      ...current,
      countMode: "exact",
      targetCounts: {
        ...current.targetCounts,
        [episode]: mode === "15s"
          ? 6
          : Math.min(
              current.maximumCounts[episode],
              Math.max(current.minimumCounts[episode], Math.round(count) || current.minimumCounts[episode]),
            ),
      },
    } : null);
  };

  const submitBreakdownRemake = async () => {
    if (!remakeDraft) return;
    const busyKey = `breakdown-${remakeDraft.sourceArtifact.id}`;
    setBusy(busyKey);
    try {
      await api(`/api/writing/projects/${project.id}/runs/start`, {
        method: "POST",
        body: JSON.stringify({
          stage: "shot_breakdown",
          scopeKey: remakeDraft.scopeKey,
          inputArtifactIds: [remakeDraft.sourceArtifact.id],
          breakdownMode: mode,
          shotCountPolicy: mode === "30s" ? "adaptive" : undefined,
          autoExecute: true,
          idempotencyKey: `storyboard-remake:${remakeDraft.breakdownArtifactId}:${crypto.randomUUID()}`,
          sourceBreakdownArtifactId: remakeDraft.breakdownArtifactId,
          shotCountTargets: mode === "30s" && remakeDraft.countMode === "exact"
            ? remakeDraft.episodeNumbers.map((episode) => ({
                episode,
                shotCount: remakeDraft.targetCounts[episode],
              }))
            : undefined,
          remakeInstruction: remakeDraft.note.trim() || undefined,
        }),
      });
      setRemakeDraft(null);
      await refresh();
      onToast("ok", `${remakeDraft.scopeKey} 已开始重制拆镜`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "重制拆镜启动失败");
    } finally {
      setBusy(null);
    }
  };

  const openEpisodeBreakdown = (
    sourceArtifact: WritingArtifactView,
    breakdownArtifact: WritingArtifactView,
    episodeNumber: number,
  ) => {
    const text = shotsForBreakdownEpisode(breakdownArtifact, episodeNumber)
      .map((shot) => shot.sourceText.trim())
      .join("\n\n");
    if (!text) {
      onToast("error", `EP${String(episodeNumber).padStart(3, "0")} 暂无可编辑的拆镜正文`);
      return;
    }
    setEpisodeEditor({
      sourceArtifact,
      breakdownArtifact,
      episodeNumber,
      text,
      savedText: text,
      feedback: "",
      activeShotNumber: breakdownShotAnchors(text)[0]?.shotNumber ?? null,
    });
  };

  const jumpToEpisodeShot = (anchor: BreakdownShotAnchor) => {
    const textarea = episodeBreakdownTextRef.current;
    if (!textarea || !episodeEditor) return;
    setEpisodeEditor((current) => current ? { ...current, activeShotNumber: anchor.shotNumber } : null);
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(anchor.start, anchor.end);
    const beforeLines = episodeEditor.text.slice(0, anchor.start).split(/\r?\n/).length - 1;
    const totalLines = Math.max(1, episodeEditor.text.split(/\r?\n/).length - 1);
    const scrollableHeight = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
    textarea.scrollTop = Math.max(0, scrollableHeight * (beforeLines / totalLines) - 18);
  };

  const saveEpisodeBreakdown = async () => {
    if (!episodeEditor) return;
    const busyKey = `save-breakdown-episode-${episodeEditor.episodeNumber}`;
    setBusy(busyKey);
    try {
      const result = await api<{ artifact: WritingArtifactView }>(
        `/api/writing/projects/${project.id}/shot-breakdowns/${episodeEditor.breakdownArtifact.id}/episodes/${episodeEditor.episodeNumber}`,
        { method: "PUT", body: JSON.stringify({ text: episodeEditor.text }) },
      );
      setEpisodeEditor((current) => current ? {
        ...current,
        breakdownArtifact: result.artifact,
        savedText: current.text,
      } : null);
      await refresh();
      onToast("ok", `EP${String(episodeEditor.episodeNumber).padStart(3, "0")} 拆镜修改已保存`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "拆镜修改保存失败");
    } finally {
      setBusy(null);
    }
  };

  const submitEpisodeBreakdownFeedback = async () => {
    if (!episodeEditor?.feedback.trim()) {
      onToast("error", "请先填写希望 Codex 如何改进这一集");
      return;
    }
    const busyKey = `improve-breakdown-episode-${episodeEditor.episodeNumber}`;
    setBusy(busyKey);
    try {
      await api(`/api/writing/projects/${project.id}/runs/start`, {
        method: "POST",
        body: JSON.stringify({
          stage: "shot_breakdown",
          scopeKey: episodeEditor.sourceArtifact.scopeKey,
          inputArtifactIds: [episodeEditor.sourceArtifact.id],
          breakdownMode: mode,
          autoExecute: true,
          idempotencyKey: `episode-breakdown-remake:${episodeEditor.breakdownArtifact.id}:${episodeEditor.episodeNumber}:${crypto.randomUUID()}`,
          sourceBreakdownArtifactId: episodeEditor.breakdownArtifact.id,
          remakeEpisodeNumbers: [episodeEditor.episodeNumber],
          remakeInstruction: episodeEditor.feedback.trim(),
        }),
      });
      setEpisodeEditor(null);
      await refresh();
      onToast("ok", `EP${String(episodeEditor.episodeNumber).padStart(3, "0")} 已交给 Codex 按意见重新拆镜`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "Codex 改进任务启动失败");
    } finally {
      setBusy(null);
    }
  };

  const visibleBreakdowns = importedBatches.map((artifact) => ({ source: artifact, output: breakdownFor(artifact) }))
    .filter((item): item is { source: WritingArtifactView; output: WritingArtifactView } => Boolean(item.output));
  const availableEpisodes = [...new Set(visibleBreakdowns.flatMap((item) => breakdownEpisodeNumbers(item.output)))].sort((left, right) => left - right);
  const activeEpisode = selectedEpisode && availableEpisodes.includes(selectedEpisode) ? selectedEpisode : availableEpisodes[0] ?? null;
  const activeBreakdown = activeEpisode == null ? null : visibleBreakdowns.find((item) => breakdownEpisodeNumbers(item.output).includes(activeEpisode)) ?? null;
  const episodeShots = activeEpisode != null && activeBreakdown ? shotsForBreakdownEpisode(activeBreakdown.output, activeEpisode) : [];

  return (
    <div className={`writing-workbench script-pipeline-workbench pipeline-${view}`}>
      {view === "writing" && <section className="prompt-output-root-bar" aria-label="分镜提示词存放目录">
        <div><strong>分镜提示词存放目录</strong><small>拆镜完成后按十集分组写入当前项目目录。</small></div>
        <span><input value={promptOutputRoot} onChange={(event) => setPromptOutputRoot(event.target.value)} placeholder="/Volumes/Six/项目/分镜提示词" /><button type="button" disabled={busy === "choose-prompt-output-root"} onClick={() => void choosePromptOutputRoot()}><FolderOpen size={14} />选择</button></span>
        <button type="button" className="primary-button" disabled={busy === "save-prompt-output-root"} onClick={() => void savePromptOutputRoot()}>{busy === "save-prompt-output-root" ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}保存目录</button>
      </section>}
      <section className="script-pipeline-steps" aria-label="整剧资产与分镜流程">
        <span><b>1</b> 导入剧本或拆镜提示词</span><ArrowRight size={15} />
        <span><b>2</b> 选择 15 / 30 秒分镜</span><ArrowRight size={15} />
        <span><b>3</b> 进入故事板与视频</span>
      </section>

      {usesOverseasWorkflow && <section className="writing-card overseas-development-card" aria-label="中文开发稿回填状态">
        <div className="section-title">
          <div><p className="eyebrow">海外剧本 · 中文开发稿</p><h3>{developmentDocument ? "EP01–03 已识别并回填" : "回填中文开发稿"}</h3></div>
          <span className={`status-badge ${developmentDocument ? "status-success" : "status-warning"}`}>
            {developmentDocument ? `${developmentEpisodes.length} 集已锁定` : "等待识别"}
          </span>
        </div>
        <label>
          中文开发稿绝对路径
          <div className="path-input script-path-input">
            <input value={developmentPath} onChange={(event) => setDevelopmentPath(event.target.value)} aria-label="中文开发稿绝对路径" />
            <button type="button" disabled={!developmentPath.trim() || busy === "development-import"} onClick={() => void importDevelopmentScript()}>
              {busy === "development-import" ? <LoaderCircle className="spin" size={15} /> : <Database size={15} />}
              {developmentDocument ? "重新识别并回填" : "识别并回填"}
            </button>
          </div>
        </label>
        {developmentDocument && <div className="writing-notice development-source-confirmed"><Check size={16} /><div><strong>数据库已保存原始路径与不可变快照</strong><p>已识别 EP{developmentEpisodes.map((episode) => String(episode).padStart(2, "0")).join("、EP")}；英文执行稿只允许本地化台词，其他内容必须与本开发稿对齐。</p></div></div>}
      </section>}

      {usesOverseasWorkflow && <section className="writing-card project-asset-library-summary" aria-label="项目资产库">
        <div className="section-title">
          <div><p className="eyebrow">全文抽取 · 资产回填结果</p><h3>全剧项目资产库</h3></div>
          <span className={`status-badge ${projectAssetPlan ? "status-success" : "status-warning"}`}>
            {projectAssetPlan ? `${projectAssetPlan.summary.assetCount} 项 / ${projectAssetPlan.summary.variantCount} 变体` : "尚未建立"}
          </span>
        </div>
        {projectAssetPlan ? <>
          <div className="development-asset-summary">
            <span>{assetCounts.individuals} 个单人人设</span>
            <span>{assetCounts.ensembles} 组同工种群像</span>
            <span>{assetCounts.crowds} 组群众</span>
            <span>{assetCounts.scenes} 个场景</span>
            <span>{assetCounts.props} 个道具</span>
            <span>图片就绪 {projectAssetPlan.summary.readyCount}/{projectAssetPlan.summary.variantCount}</span>
            {assetCounts.needsReference > 0 && <span>{assetCounts.needsReference} 个变体需身份参考</span>}
          </div>
          <div className="project-asset-name-groups">
            {(["character_individual", "character_ensemble", "crowd", "scene", "prop"] as const).map((kind) => {
              const items = projectAssetDefinitions.filter((item) => item.kind === kind);
              const label = kind === "character_individual" ? "全剧具名人物" : kind === "character_ensemble" ? "工种/身份群像" : kind === "crowd" ? "普通群众" : kind === "scene" ? "全剧场景" : "全剧道具";
              return <div key={kind}><strong>{label} · {items.length}</strong><p>{items.length ? items.map((item) => item.canonicalName).join("、") : "本轮全文未提取到此类资产"}</p></div>;
            })}
          </div>
          <div className="asset-library-footer">
            <small>{projectAssetPlan.summary.blockedCount > 0 ? `已有定义，但 ${projectAssetPlan.summary.blockedCount} 个图片变体仍待参考图或生成；不会用空图冒充已完成资产。` : "所有图片变体均已就绪。"}</small>
            <button type="button" className="primary-button" onClick={onOpenAssetLibrary}><ImagePlus size={14} /> 打开完整资产库</button>
          </div>
        </> : <div className="storyboard-prompt-empty"><Database size={26} /><strong>资产计划尚未回填</strong><p>先识别上方中文开发稿，系统会建立单人人设、职业群像、场景和道具。</p></div>}
      </section>}

      <section className="writing-card pipeline-asset-handoff" aria-label="导入剧本或拆镜提示词并生成资产">
        <div className="pipeline-asset-handoff-copy">
          <span className="pipeline-asset-handoff-icon"><Library size={19} /></span>
          <div><p className="eyebrow">剧本 / 拆镜提示词 → 资产库</p><h3>导入后自动生成资产清单</h3><small>可一次上传1集、多集，或直接选择整个剧本文件夹；识别到的每集都会立即进入拆镜流程。</small></div>
        </div>
        <div className="pipeline-asset-handoff-controls">
          <button type="button" className="secondary-button" disabled={busy === "asset-source-upload-script"} onClick={() => compactScriptInputRef.current?.click()}>{busy === "asset-source-upload-script" ? <LoaderCircle className="spin" size={14} /> : <Upload size={14} />}选择剧本或拆镜提示词</button>
          <button type="button" className="secondary-button" disabled={busy === "choose-script-directory"} onClick={() => void chooseScriptDirectory()}>{busy === "choose-script-directory" ? <LoaderCircle className="spin" size={14} /> : <FolderOpen size={14} />}选择文件夹</button>
          <input ref={compactScriptInputRef} className="asset-source-file-input" type="file" accept=".txt,.md,.docx,.zip" multiple onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void uploadAssetWorkflowSources("script", files); }} />
          <button type="button" className="primary-button" disabled={!scriptPath.trim() || busy === "import"} onClick={() => void importScripts()}>{busy === "import" ? <LoaderCircle className="spin" size={14} /> : <Sparkles size={14} />}导入并提取资产</button>
          <button type="button" className="asset-library-link" onClick={onOpenAssetLibrary}>打开资产库 <ArrowRight size={13} /></button>
        </div>
        <div className="pipeline-asset-handoff-status">
          <span className={scriptPath ? "has-source" : ""}>{scriptPath || "尚未选择文件"}</span>
          <small>{assetExtractionRun ? assetExtractionRun.status === "awaiting_confirmation" ? "资产清单已生成，去资产库确认" : assetExtractionRun.status === "applied" ? "资产清单已进入资产库" : assetExtractionRun.status === "failed" ? "提取失败，可在资产库重试" : `正在提取 ${assetExtractionRun.progressCurrent}/${assetExtractionRun.progressTotal} 集` : "导入后会后台提取，不在本页展开文档内容。"}</small>
        </div>
      </section>

      <section className="writing-card script-import-card asset-workflow-import-card">
        <div className="section-title">
          <div><p className="eyebrow">双来源导入 · 可只传一种</p><h3>原著/网文 + 正式剧本</h3></div>
          <span className="status-badge status-success">不可变快照 · SHA-256</span>
        </div>
        <div className="asset-source-slots">
          <div
            className={`asset-source-slot asset-source-dropzone ${assetSourceDragTarget === "novel" ? "is-dragging" : ""}`}
            onDragEnter={(event) => { event.preventDefault(); setAssetSourceDragTarget("novel"); }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={() => setAssetSourceDragTarget(null)}
            onDrop={(event) => dropAssetWorkflowSources("novel", event)}
          >
            <span><BookOpen size={16} /><strong>原著 / 网文</strong><small>补充外貌、性格、关系与成长底盘</small></span>
            <button type="button" className="asset-source-drop-button" disabled={busy === "asset-source-upload-novel"} onClick={() => novelSourceInputRef.current?.click()}>
              {busy === "asset-source-upload-novel" ? <LoaderCircle className="spin" size={20} /> : <Upload size={20} />}
              <strong>选择原著文件</strong><small>或把一个 TXT、MD、DOCX 文件拖到这里</small>
            </button>
            <input ref={novelSourceInputRef} className="asset-source-file-input" type="file" accept=".txt,.md,.docx" onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void uploadAssetWorkflowSources("novel", files); }} />
            <p className={`asset-source-selected ${novelPath ? "has-source" : ""}`}>{novelPath || "尚未选择原著文件"}</p>
            <details className="asset-source-path-details"><summary>使用本机绝对路径</summary><input value={novelPath} onChange={(event) => setNovelPath(event.target.value)} placeholder="TXT、MD 或 DOCX 单文件绝对路径" /></details>
          </div>
          <div
            className={`asset-source-slot asset-source-dropzone ${assetSourceDragTarget === "script" ? "is-dragging" : ""}`}
            onDragEnter={(event) => { event.preventDefault(); setAssetSourceDragTarget("script"); }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={() => setAssetSourceDragTarget(null)}
            onDrop={(event) => dropAssetWorkflowSources("script", event)}
          >
            <span><FileText size={16} /><strong>正式剧本</strong><small>决定实际出场、集场、服装阶段与已演状态</small></span>
            <button type="button" className="asset-source-drop-button" disabled={busy === "asset-source-upload-script"} onClick={() => scriptSourceInputRef.current?.click()}>
              {busy === "asset-source-upload-script" ? <LoaderCircle className="spin" size={20} /> : <Upload size={20} />}
              <strong>选择剧本文件</strong><small>单集、多集均可；支持 TXT、MD、DOCX、ZIP</small>
            </button>
            <input ref={scriptSourceInputRef} className="asset-source-file-input" type="file" accept=".txt,.md,.docx,.zip" multiple onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void uploadAssetWorkflowSources("script", files); }} />
            <div className="asset-source-folder-row">
              <p className={`asset-source-selected ${scriptPath ? "has-source" : ""}`}>{scriptPath || "尚未选择正式剧本"}</p>
              <button type="button" className="secondary-button" disabled={busy === "choose-script-directory"} onClick={() => void chooseScriptDirectory()}>
                {busy === "choose-script-directory" ? <LoaderCircle className="spin" size={15} /> : <FolderOpen size={15} />}选择文件夹
              </button>
            </div>
            <details className="asset-source-path-details"><summary>使用本机绝对路径</summary><input value={scriptPath} onChange={(event) => setScriptPath(event.target.value)} placeholder="TXT、MD、DOCX、目录或 ZIP" /></details>
          </div>
        </div>
        <div className="script-import-actions">
          <button type="button" className="primary-button" disabled={(!scriptPath.trim() && !novelPath.trim()) || busy === "asset-workflow-start"} onClick={() => void startAssetWorkflow()}>
            {busy === "asset-workflow-start" ? <LoaderCircle className="spin" size={15} /> : <Sparkles size={15} />} 分析整剧资料与资产
          </button>
          <small>小说按章节、剧本按集增量缓存；双来源冲突会并列显示，身份、年龄段、疤痕/伤残、时代或同名异人未解决时不能进入生图。</small>
        </div>
        {pendingEpisodes.length > 0 && <div className="writing-notice"><AlertTriangle size={16} /><div><strong>有旧版未成组的导入记录</strong><p>EP{pendingEpisodes.map((episode) => String(episode).padStart(3, "0")).join("、EP")} 来自旧版“满5集才可拆镜”规则；重新导入这些单集或它们所在文件夹即可立即拆镜。</p></div></div>}
      </section>

      {assetWorkflowRun && <section className="writing-card asset-workflow-card" aria-label="整剧资产工作流">
        <div className="section-title">
          <div><p className="eyebrow">工作流 {assetWorkflowRun.id.slice(0, 8)}</p><h3>{({
            analyzing: "正在分析全文与证据",
            awaiting_plan_confirmation: "第一次确认：资料与方案",
            generating_gate_assets: "正在生成身份卡与场景锚点",
            awaiting_gate_confirmation: "第二次确认：脸与场景风格",
            generating_library: "正在批量生产资料库",
            completed: "整剧资料库已完成",
            needs_attention: "部分资产需要人工处理",
            failed: "整剧资产工作流失败",
          } as Record<ProjectAssetWorkflowRun["status"], string>)[assetWorkflowRun.status]}</h3></div>
          <span className={`status-badge ${assetWorkflowRun.status === "completed" ? "status-success" : assetWorkflowRun.status === "failed" || assetWorkflowRun.status === "needs_attention" ? "status-error" : "status-warning"}`}>{assetWorkflowRun.status}</span>
        </div>
        {assetWorkflowRun.status === "analyzing" && <div className="asset-extraction-progress">
          <div><span style={{ width: `${Math.round(assetWorkflowRun.progress.analysisCurrent / Math.max(1, assetWorkflowRun.progress.analysisTotal) * 100)}%` }} /></div>
          <small>先建立章节/集数证据索引，再由 Codex 后台运行时补全结构化人物小传。</small>
        </div>}
        {assetWorkflowRun.errorMessage && <div className="writing-blocker"><AlertTriangle size={16} /><div><strong>当前步骤未完成</strong><p>{assetWorkflowRun.errorMessage}</p></div>{assetWorkflowRun.status === "failed" && <button type="button" className="secondary-button" disabled={busy === "asset-workflow-retry"} onClick={() => void retryAssetWorkflow()}><RefreshCw size={14} />重新分析</button>}</div>}
        {assetWorkflowRun.plan && <>
          <div className="asset-workflow-summary">
            <span><Users size={14} />{assetWorkflowRun.plan.biographies.length} 位具名人物</span>
            <span><Layers3 size={14} />{assetWorkflowRun.plan.wardrobePhases.length} 个换装阶段</span>
            <span>{assetWorkflowRun.plan.extractionPreview.summary.animalCount} 个动物</span>
            <span>{assetWorkflowRun.plan.extractionPreview.summary.sceneCount} 个场景</span>
            <span>{assetWorkflowRun.plan.extractionPreview.summary.propCount} 个道具</span>
            <span className={assetWorkflowRun.plan.sourceConflicts.some((item) => item.blocking && !item.resolution) ? "has-conflict" : ""}>{assetWorkflowRun.plan.sourceConflicts.length} 项来源冲突</span>
          </div>
          {assetWorkflowRun.status === "awaiting_plan_confirmation" && <>
            <div className="visual-contract-editor">
              <div><strong>项目视觉合同 v{assetWorkflowRun.plan.visualContract.version}</strong><small>所有人物、动物、场景和道具提示词均由此合同与剧情证据编译。</small></div>
              <label>时代<input value={assetWorkflowRun.plan.visualContract.era} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, visualContract: { ...plan.visualContract, era: event.target.value } }))} /></label>
              <label>地域<input value={assetWorkflowRun.plan.visualContract.region} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, visualContract: { ...plan.visualContract, region: event.target.value } }))} /></label>
              <label className="wide">用户补充<textarea rows={2} value={assetWorkflowRun.plan.visualContract.userNotes} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, visualContract: { ...plan.visualContract, userNotes: event.target.value } }))} /></label>
            </div>
            <div className="asset-workflow-tabs" role="tablist">
              {(["biographies", "wardrobe", "animals", "scenes", "props", "conflicts"] as const).map((tab) => <button type="button" role="tab" aria-selected={assetWorkflowTab === tab} className={assetWorkflowTab === tab ? "active" : ""} key={tab} onClick={() => setAssetWorkflowTab(tab)}>{({ biographies: "人物小传", wardrobe: "换装阶段", animals: "动物", scenes: "场景", props: "道具", conflicts: "来源冲突" } as const)[tab]}</button>)}
            </div>
            <div className="asset-workflow-plan-editor">
              {assetWorkflowTab === "biographies" && assetWorkflowRun.plan.biographies.map((biography) => <article key={biography.id} className={biography.status === "conflict" ? "has-conflict" : ""}>
                <header><input value={biography.canonicalName} onChange={(event) => { const previous = biography.canonicalName; const next = event.target.value; updateAssetWorkflowPlan((plan) => ({ ...plan, biographies: plan.biographies.map((item) => item.id === biography.id ? { ...item, canonicalName: next } : item), extractionPreview: { ...plan.extractionPreview, items: plan.extractionPreview.items.map((item) => item.kind === "character_individual" && item.canonicalName === previous ? { ...item, canonicalName: next } : item) } })); }} /><span>{biography.tier === "hero" ? "主要" : "配角"} · {Math.round(biography.confidence * 100)}%</span></header>
                <div className="biography-fields"><label>年龄<input value={biography.age.label} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, biographies: plan.biographies.map((item) => item.id === biography.id ? { ...item, age: { ...item.age, label: event.target.value, provisional: true } } : item) }))} /></label><label>性别<select value={biography.gender} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, biographies: plan.biographies.map((item) => item.id === biography.id ? { ...item, gender: event.target.value as typeof item.gender } : item) }))}><option value="female">女</option><option value="male">男</option><option value="unknown">待确认</option><option value="nonbinary">其他</option></select></label><label>人物层级<select value={biography.tier} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, biographies: plan.biographies.map((item) => item.id === biography.id ? { ...item, tier: event.target.value as typeof item.tier } : item), extractionPreview: { ...plan.extractionPreview, items: plan.extractionPreview.items.map((item) => item.kind === "character_individual" && item.canonicalName === biography.canonicalName ? { ...item, tier: event.target.value as typeof item.tier } : item) } }))}><option value="hero">主要</option><option value="supporting">配角</option><option value="background">背景</option></select></label></div>
                <label>别名（顿号分隔）<input value={biography.aliases.join("、")} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, biographies: plan.biographies.map((item) => item.id === biography.id ? { ...item, aliases: event.target.value.split(/[、,，]/).map((value) => value.trim()).filter(Boolean) } : item) }))} /></label>
                <label>剧情定位<textarea rows={2} value={biography.storyRole} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, biographies: plan.biographies.map((item) => item.id === biography.id ? { ...item, storyRole: event.target.value } : item) }))} /></label>
                <label>身份生图不可变项<textarea rows={2} value={biography.immutableGenerationTraits.join("、")} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, biographies: plan.biographies.map((item) => item.id === biography.id ? { ...item, immutableGenerationTraits: event.target.value.split(/[、,，]/).map((value) => value.trim()).filter(Boolean) } : item) }))} /></label>
                <small>{biography.evidenceIds.length} 条证据 · 首次 {biography.firstAppearance.episodeNumber ? `EP${biography.firstAppearance.episodeNumber}` : biography.firstAppearance.chapterNumber ? `第${biography.firstAppearance.chapterNumber}章` : "待确认"}</small>
              </article>)}
              {assetWorkflowTab === "wardrobe" && assetWorkflowRun.plan.wardrobePhases.map((phase) => {
                const character = assetWorkflowRun.plan!.biographies.find((item) => item.stableCharacterId === phase.characterId);
                return <article key={phase.id}><header><strong>{character?.canonicalName ?? "未知角色"}</strong><input value={phase.label} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, wardrobePhases: plan.wardrobePhases.map((item) => item.id === phase.id ? { ...item, label: event.target.value } : item) }))} /></header><label>触发点<textarea rows={2} value={phase.trigger} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, wardrobePhases: plan.wardrobePhases.map((item) => item.id === phase.id ? { ...item, trigger: event.target.value } : item) }))} /></label><div className="biography-fields"><label>配色<input value={phase.palette.join("、")} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, wardrobePhases: plan.wardrobePhases.map((item) => item.id === phase.id ? { ...item, palette: event.target.value.split(/[、,，]/).map((value) => value.trim()).filter(Boolean) } : item) }))} /></label><label>天然/项目面料<input value={phase.materials.join("、")} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, wardrobePhases: plan.wardrobePhases.map((item) => item.id === phase.id ? { ...item, materials: event.target.value.split(/[、,，]/).map((value) => value.trim()).filter(Boolean) } : item) }))} /></label><label>拼色比例<input value={phase.colorBlockingRatio} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, wardrobePhases: plan.wardrobePhases.map((item) => item.id === phase.id ? { ...item, colorBlockingRatio: event.target.value } : item) }))} /></label><label>磨损尺度<select value={phase.wearScale} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, wardrobePhases: plan.wardrobePhases.map((item) => item.id === phase.id ? { ...item, wearScale: event.target.value as typeof item.wearScale } : item) }))}><option value="pristine">崭新</option><option value="clean">干净完整</option><option value="light_wear">轻微磨损</option><option value="moderate_wear">中等磨损</option></select></label></div><div className="wardrobe-phase-meta"><span>{phase.resourceLevel}</span><span>{phase.episodeRange.start ? `EP${phase.episodeRange.start}–${phase.episodeRange.end}` : "章级暂定"}</span></div></article>;
              })}
              {(["animals", "scenes", "props"] as const).includes(assetWorkflowTab as "animals" | "scenes" | "props") && (() => {
                const kind = assetWorkflowTab === "animals" ? "animal" : assetWorkflowTab === "scenes" ? "scene" : "prop";
                return assetWorkflowRun.plan!.extractionPreview.items.filter((item) => item.kind === kind).map((item) => {
                  const anchorFront = item.kind === "scene" ? item.variants.find((variant) => variant.selected && variant.sceneProfile?.viewRole === "front" && variant.sceneProfile.parentVariantKey === null) : null;
                  const anchorKeys = anchorFront?.sceneProfile ? item.variants.filter((variant) => variant.selected && variant.sceneProfile?.lightPeriod === anchorFront.sceneProfile!.lightPeriod && ["front", "reverse"].includes(variant.sceneProfile.viewRole)).map((variant) => variant.key) : [];
                  const anchorSelected = anchorKeys.length > 0 && anchorKeys.every((key) => assetWorkflowRun.plan!.selectedSceneAnchorVariantKeys.includes(key));
                  return <article key={item.key}><header className="asset-catalog-header"><label className="asset-plan-select"><input type="checkbox" checked={item.selected} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, selectedAssetKeys: event.target.checked ? [...new Set([...plan.selectedAssetKeys, item.key])] : plan.selectedAssetKeys.filter((key) => key !== item.key), extractionPreview: { ...plan.extractionPreview, items: plan.extractionPreview.items.map((candidate) => candidate.key === item.key ? { ...candidate, selected: event.target.checked } : candidate) } }))} />生图</label><input value={item.canonicalName} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, extractionPreview: { ...plan.extractionPreview, items: plan.extractionPreview.items.map((candidate) => candidate.key === item.key ? { ...candidate, canonicalName: event.target.value } : candidate) } }))} /><span>{item.variants.filter((variant) => variant.selected).length} 张</span></header><label>别名<input value={item.aliases.join("、")} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, extractionPreview: { ...plan.extractionPreview, items: plan.extractionPreview.items.map((candidate) => candidate.key === item.key ? { ...candidate, aliases: event.target.value.split(/[、,，]/).map((value) => value.trim()).filter(Boolean) } : candidate) } }))} /></label>{item.kind === "scene" && anchorKeys.length > 0 && <label className="asset-plan-select"><input type="checkbox" checked={anchorSelected} onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, selectedSceneAnchorVariantKeys: event.target.checked ? [...new Set([...plan.selectedSceneAnchorVariantKeys, ...anchorKeys])].slice(0, 6) : plan.selectedSceneAnchorVariantKeys.filter((key) => !anchorKeys.includes(key)) }))} />作为正反面风格锚点</label>}<p>{item.description}</p><small>{item.evidence[0] || "等待证据"}</small></article>;
                });
              })()}
              {assetWorkflowTab === "conflicts" && (assetWorkflowRun.plan.sourceConflicts.length ? assetWorkflowRun.plan.sourceConflicts.map((conflict) => <article key={conflict.id} className={conflict.blocking && !conflict.resolution ? "has-conflict" : ""}><header><strong>{conflict.field}</strong><span>{conflict.blocking ? "阻断" : "提示"}</span></header><p>{conflict.description}</p><label>处理结论<input value={conflict.resolution ?? ""} placeholder="填写采用哪条证据及原因" onChange={(event) => updateAssetWorkflowPlan((plan) => ({ ...plan, sourceConflicts: plan.sourceConflicts.map((item) => item.id === conflict.id ? { ...item, resolution: event.target.value || null } : item) }))} /></label></article>) : <div className="storyboard-prompt-empty"><Check size={24} /><strong>没有来源冲突</strong><p>正式剧本与原著证据可以按权威规则合并。</p></div>)}
            </div>
            <div className="asset-library-footer"><small>第一次确认后，会并行启动人物身份卡串行队列和场景锚点双并发队列。</small><button type="button" className="secondary-button" disabled={busy === "asset-workflow-save"} onClick={() => void saveAssetWorkflowPlan()}>{busy === "asset-workflow-save" ? <LoaderCircle className="spin" size={14} /> : <Database size={14} />}保存工作稿</button><button type="button" className="primary-button" disabled={busy === "asset-workflow-confirm-plan" || assetWorkflowRun.plan.sourceConflicts.some((item) => item.blocking && !item.resolution)} onClick={() => void confirmAssetWorkflowPlan()}>{busy === "asset-workflow-confirm-plan" ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}确认资料与方案</button></div>
          </>}
          {["generating_gate_assets", "awaiting_gate_confirmation"].includes(assetWorkflowRun.status) && <div className="asset-gate-panel">
            <div><strong>身份角色卡</strong><span>{assetWorkflowRun.progress.identityReady}/{assetWorkflowRun.progress.identityTotal}</span><small>所有正式命名人物，固定 1672×941 角色资产板</small></div>
            <div><strong>代表场景锚点</strong><span>{assetWorkflowRun.progress.sceneAnchorReady}/{assetWorkflowRun.progress.sceneAnchorTotal}</span><small>正反面与现有场景合同一致</small></div>
            <div className="asset-library-footer"><button type="button" className="secondary-button" onClick={onOpenAssetLibrary}><ImagePlus size={14} />逐项查看 / 替换脸 / 审核场景</button>{assetWorkflowRun.status === "awaiting_gate_confirmation" && <button type="button" className="primary-button" disabled={busy === "asset-workflow-confirm-gate"} onClick={() => void confirmAssetWorkflowGate()}>{busy === "asset-workflow-confirm-gate" ? <LoaderCircle className="spin" size={14} /> : <ShieldCheck size={14} />}确认全部身份与场景风格</button>}</div>
          </div>}
          {["generating_library", "completed", "needs_attention"].includes(assetWorkflowRun.status) && <div className="asset-library-generation-panel"><div className="asset-extraction-progress"><div><span style={{ width: `${Math.round(assetWorkflowRun.progress.libraryReady / Math.max(1, assetWorkflowRun.progress.libraryTotal) * 100)}%` }} /></div><small>资料库 {assetWorkflowRun.progress.libraryReady}/{assetWorkflowRun.progress.libraryTotal} 张就绪；单项失败不会拖垮整批。</small></div><div className="asset-library-footer"><button type="button" className="secondary-button" onClick={onOpenAssetLibrary}><Library size={14} />打开资料库</button>{assetWorkflowRun.status === "needs_attention" && <button type="button" className="primary-button" disabled={busy === "asset-workflow-retry"} onClick={() => void retryAssetWorkflow()}><RefreshCw size={14} />执行一次定点返工</button>}</div></div>}
        </>}
      </section>}

      {!assetWorkflowRun && assetExtractionRun && <section className="writing-card whole-series-asset-extraction" aria-label="整剧资产抽取">
        <div className="section-title">
          <div>
            <p className="eyebrow">整剧级资产预生产</p>
            <h3>{assetExtractionRun.status === "queued" ? "等待抽取" : assetExtractionRun.status === "extracting" ? "正在抽取全部剧本" : assetExtractionRun.status === "awaiting_confirmation" ? "资产清单待确认" : assetExtractionRun.status === "applied" ? "资产清单已应用" : "资产抽取失败"}</h3>
          </div>
          <span className={`status-badge ${assetExtractionRun.status === "failed" ? "status-error" : assetExtractionRun.status === "applied" ? "status-success" : "status-warning"}`}>
            {assetExtractionRun.progressCurrent}/{assetExtractionRun.progressTotal} 集
          </span>
        </div>
        {["queued", "extracting"].includes(assetExtractionRun.status) && <div className="asset-extraction-progress">
          <div><span style={{ width: `${Math.round(assetExtractionRun.progressCurrent / Math.max(1, assetExtractionRun.progressTotal) * 100)}%` }} /></div>
          <small>按单集校验和增量抽取；未改动集直接读取缓存。</small>
        </div>}
        {assetExtractionRun.status === "failed" && <div className="writing-blocker">
          <AlertTriangle size={16} /><div><strong>抽取未完成</strong><p>{assetExtractionRun.errorMessage}</p></div>
          <button type="button" className="secondary-button" onClick={async () => {
            await api(`/api/projects/${project.id}/asset-extractions/${assetExtractionRun.id}/retry`, { method: "POST", body: JSON.stringify({}) });
            await refreshAssetExtraction(assetExtractionRun.id);
          }}><RefreshCw size={14} />重试</button>
        </div>}
        {assetExtractionRun.preview && <>
          <div className="development-asset-summary whole-series-summary">
            <span>{assetExtractionRun.preview.summary.episodeCount} 集</span>
            <span>{assetExtractionRun.preview.summary.characterCount} 个角色/群像</span>
            <span>{assetExtractionRun.preview.summary.wardrobeCount} 套服装</span>
            <span>{assetExtractionRun.preview.summary.animalCount} 个动物</span>
            <span>{assetExtractionRun.preview.summary.sceneCount} 个场景</span>
            <span>{assetExtractionRun.preview.summary.propCount} 个道具</span>
            <strong>预计 {assetExtractionRun.preview.items.filter((item) => item.selected).flatMap((item) => item.variants).filter((variant) => variant.selected).length} 张图</strong>
          </div>
          {assetExtractionRun.status === "awaiting_confirmation" && <div className="asset-extraction-editor-actions">
            <button type="button" className="secondary-button" disabled={assetMergeSelection.length < 2} onClick={mergeExtractionItems}><Layers3 size={14} />合并所选（{assetMergeSelection.length}）</button>
            <button type="button" className="primary-button" disabled={busy === "asset-extraction-confirm"} onClick={() => void confirmAssetExtraction()}>
              {busy === "asset-extraction-confirm" ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}确认并应用资产计划
            </button>
          </div>}
          <div className="asset-extraction-groups">
            {(["character_individual", "character_ensemble", "crowd", "animal", "scene", "prop"] as const).map((kind) => {
              const items = assetExtractionRun.preview!.items.filter((item) => item.kind === kind);
              if (!items.length) return null;
              const label = kind === "character_individual" ? "角色与服装" : kind === "character_ensemble" ? "职业群像" : kind === "crowd" ? "群众" : kind === "animal" ? "动物" : kind === "scene" ? "场景" : "道具";
              return <details key={kind} open={kind === "character_individual"} className="asset-extraction-kind">
                <summary><strong>{label}</strong><small>{items.length} 项 / {items.flatMap((item) => item.variants).length} 张</small></summary>
                <div className="asset-extraction-item-list">
                  {items.map((item) => <article key={item.key} className={!item.selected ? "disabled" : ""}>
                    <header>
                      <label className="asset-item-check"><input type="checkbox" checked={item.selected} disabled={assetExtractionRun.status !== "awaiting_confirmation"} onChange={(event) => updateExtractionPreview((all) => all.map((candidate) => candidate.key === item.key ? { ...candidate, selected: event.target.checked } : candidate))} /></label>
                      {assetExtractionRun.status === "awaiting_confirmation" ? <input className="asset-name-input" value={item.canonicalName} onChange={(event) => updateExtractionPreview((all) => all.map((candidate) => candidate.key === item.key ? { ...candidate, canonicalName: event.target.value } : candidate))} /> : <strong>{item.canonicalName}</strong>}
                      {assetExtractionRun.status === "awaiting_confirmation" && <label className="asset-merge-check"><input type="checkbox" checked={assetMergeSelection.includes(item.key)} onChange={(event) => setAssetMergeSelection((current) => event.target.checked ? [...current, item.key] : current.filter((key) => key !== item.key))} />合并</label>}
                      <small>EP{[...new Set(item.occurrences.map((occurrence) => occurrence.episodeNumber))].sort((a, b) => a - b).map((episode) => String(episode).padStart(2, "0")).join("、EP")}</small>
                    </header>
                    {assetExtractionRun.status === "awaiting_confirmation" ? <textarea rows={2} value={item.description} onChange={(event) => updateExtractionPreview((all) => all.map((candidate) => candidate.key === item.key ? { ...candidate, description: event.target.value } : candidate))} /> : <p>{item.description}</p>}
                    <div className="asset-extraction-variants">
                      {item.variants.map((variant) => <label key={variant.key}>
                        <input type="checkbox" checked={variant.selected} disabled={assetExtractionRun.status !== "awaiting_confirmation" || !item.selected} onChange={(event) => updateExtractionPreview((all) => all.map((candidate) => candidate.key === item.key ? { ...candidate, variants: candidate.variants.map((entry) => entry.key === variant.key ? { ...entry, selected: event.target.checked } : entry) } : candidate))} />
                        <span>{variant.variantType === "identity" ? "身份" : variant.variantType === "look" ? "服装" : variant.variantType === "state" ? "状态" : "变体"}</span>
                        {assetExtractionRun.status === "awaiting_confirmation" ? <input value={variant.label} onChange={(event) => updateExtractionPreview((all) => all.map((candidate) => candidate.key === item.key ? { ...candidate, variants: candidate.variants.map((entry) => entry.key === variant.key ? { ...entry, label: event.target.value } : entry) } : candidate))} /> : <strong>{variant.label}</strong>}
                      </label>)}
                    </div>
                    {assetExtractionRun.status === "awaiting_confirmation" && item.occurrences.length > 1 && <details className="asset-occurrence-editor"><summary>按场次拆分</summary>{item.occurrences.map((occurrence, index) => <button type="button" key={`${occurrence.variantKey}-${occurrence.episodeNumber}-${occurrence.sceneKey}`} onClick={() => splitExtractionOccurrence(item, index)}>EP{String(occurrence.episodeNumber).padStart(2, "0")} · {occurrence.sceneKey} 拆为新资产</button>)}</details>}
                  </article>)}
                </div>
              </details>;
            })}
          </div>
          {assetExtractionRun.status === "applied" && <div className="asset-library-footer">
            <small>项目母资产已锁定；后续单集会优先复用，文字微调不会自动清图。</small>
            <button type="button" className="primary-button" disabled={busy === "asset-extraction-generate"} onClick={() => void generateAppliedProjectAssets()}>{busy === "asset-extraction-generate" ? <LoaderCircle className="spin" size={14} /> : <Sparkles size={14} />}一键生成选中资产</button>
            <button type="button" className="secondary-button" onClick={onOpenAssetLibrary}><ImagePlus size={14} />打开完整资产库</button>
          </div>}
        </>}
      </section>}

      <section className="writing-card shot-breakdown-module">
        <div className="shot-breakdown-head">
          <div><p className="eyebrow">独立拆镜板块</p><h3>选择输出节奏</h3><p>选项只影响新启动的批次，不改动剧本正文。</p></div>
          <div className="shot-breakdown-mode" role="radiogroup" aria-label="拆镜模式">
            <button type="button" className={mode === "15s" ? "active" : ""} onClick={() => setMode("15s")}><strong>15 秒</strong><small>每集固定 6 条 shot</small></button>
            <button type="button" className={mode === "30s" ? "active" : ""} onClick={() => setMode("30s")}><strong>30 秒</strong><small>按台词与动作自适应</small></button>
          </div>
        </div>
        <div className="shot-breakdown-batches">
          {importedBatches.map((artifact) => {
            const run = latestRunFor(artifact);
            const output = breakdownFor(artifact);
            const working = ["queued", "running", "validating"].includes(run?.status ?? "");
            const expanded = expandedBreakdownBatchId === artifact.id;
            const episodeCount = ((artifact.metadata?.episodeNumbers as number[] | undefined) ?? []).length;
            return <article key={artifact.id} className={expanded ? "is-expanded" : ""}>
              <div className="breakdown-batch-row">
                <button type="button" className="breakdown-batch-toggle" aria-expanded={expanded} disabled={!output} onClick={() => output && setExpandedBreakdownBatchId(expanded ? null : artifact.id)}>
                  <div className="breakdown-batch-title"><ChevronDown size={15} /><span>正式剧本</span><strong>{artifact.scopeKey}</strong></div>
                  <p>{output ? `${mode === "15s" ? "15 秒" : "30 秒"}提示词已关联故事板 · 点击${expanded ? "收起" : "展开"}${episodeCount}集` : run?.status === "failed" ? friendlyBreakdownError(run.errorMessage) : working ? `${run?.progressMessage ?? "正在生成并校验"}${run?.estimatedShotCount ? ` · 预计 ${run.estimatedShotCount} 条 shot` : ""}` : "等待生成分镜提示词"}</p>
                </button>
                {output ? <div className="breakdown-batch-actions">
                <button type="button" className="secondary-button" disabled={working || busy === `breakdown-${artifact.id}`} onClick={() => onOpenStoryboards(((artifact.metadata?.episodeNumbers as number[] | undefined) ?? [])[0])}>
                  <Film size={14} /> 查看故事板
                </button>
                <button type="button" className="primary-button remake-breakdown-button" disabled={working || busy === `breakdown-${artifact.id}`} onClick={() => openBreakdownRemake(artifact, output)}>
                  {busy === `breakdown-${artifact.id}` || working ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />} 重制拆镜
                </button>
              </div> : <button type="button" className="primary-button" disabled={working || busy === `breakdown-${artifact.id}`} onClick={(event) => { event.stopPropagation(); void startBreakdown(artifact); }}>
                {busy === `breakdown-${artifact.id}` || working ? <LoaderCircle className="spin" size={14} /> : <Sparkles size={14} />}
                {run?.status === "failed" ? "重新生成" : `生成 ${mode === "15s" ? "15 秒" : "30 秒"}分镜`}
              </button>}
              </div>
              {output && expanded && <div className="breakdown-episode-card-row">
                {breakdownEpisodeNumbers(output).map((episodeNumber) => {
                  const shots = shotsForBreakdownEpisode(output, episodeNumber);
                  return <button type="button" key={episodeNumber} onClick={() => openEpisodeBreakdown(artifact, output, episodeNumber)}>
                    <span>EP{String(episodeNumber).padStart(3, "0")}</span>
                    <strong>{shots.length} 条 {mode === "30s" ? "30 秒" : "15 秒"} shot</strong>
                    <small>{shots[0]?.title || "点击查看与修改拆镜"}</small>
                    <PenLine size={14} />
                  </button>;
                })}
              </div>}
            </article>;
          })}
          {!importedBatches.length && <div className="storyboard-prompt-empty"><FileText size={26} /><strong>{usesOverseasWorkflow && developmentDocument ? "中文开发稿已回填，英文执行稿尚未导入" : "还没有已识别的正式剧本"}</strong><p>{usesOverseasWorkflow && developmentDocument ? "当前不会提前拆镜；英文台词本地化并通过与中文开发稿的一致性校验后，才进入自动分镜。" : "上传1集、多集或选择整个文件夹后，这里会立即出现可生成的拆镜批次。"}</p></div>}
        </div>
      </section>

      <section className="writing-card storyboard-prompt-module">
        <div className="section-title">
          <div><p className="eyebrow">已自动关联</p><h3>分镜提示词</h3></div>
          {availableEpisodes.length > 0 && <button type="button" className="secondary-button" onClick={() => onOpenStoryboards(activeEpisode ?? undefined)}><Film size={14} /> 打开故事板与视频</button>}
        </div>
        {activeEpisode ? <>
          <div className="storyboard-prompt-toolbar">
            <label htmlFor="script-pipeline-episode">选择集数</label>
            <select id="script-pipeline-episode" value={activeEpisode} onChange={(event) => setSelectedEpisode(Number(event.target.value))}>
              {availableEpisodes.map((episode) => <option key={episode} value={episode}>EP{String(episode).padStart(3, "0")}</option>)}
            </select>
            <span>{episodeShots.length} 条 shot</span>
          </div>
          <div className="script-prompt-list">
            {episodeShots.map((shot) => <article key={shot.id}>
              <header><strong>SHOT {String(shot.shotNumber).padStart(2, "0")} · {shot.title || "未命名分镜"}</strong><button type="button" className="secondary-button" onClick={() => void navigator.clipboard.writeText(shot.sourceText).then(() => onToast("ok", "提示词已复制"))}><Copy size={13} /> 复制</button></header>
              <pre>{shot.sourceText}</pre>
            </article>)}
          </div>
        </> : <div className="storyboard-prompt-empty"><Layers3 size={28} /><strong>尚未生成分镜提示词</strong><p>选择上方批次生成后，提示词会自动进入故事板并继续关联视频。</p></div>}
      </section>
      {episodeEditor && <div className="modal-backdrop" role="presentation" onMouseDown={() => busy ? undefined : setEpisodeEditor(null)}>
        <section className="modal breakdown-episode-editor-modal" role="dialog" aria-modal="true" aria-labelledby="breakdown-episode-editor-title" onMouseDown={(event) => event.stopPropagation()}>
          <div className="modal-head">
            <div><p className="eyebrow">{episodeEditor.sourceArtifact.scopeKey}</p><h3 id="breakdown-episode-editor-title">EP{String(episodeEditor.episodeNumber).padStart(3, "0")} 拆镜提示词</h3><p>可直接查看或修改本集完整拆镜；关闭不会保存未提交的修改。</p></div>
            <button type="button" className="icon-button" aria-label="关闭" disabled={Boolean(busy)} onClick={() => setEpisodeEditor(null)}><X size={17} /></button>
          </div>
          {episodeShotAnchors.length > 0 && <nav className="breakdown-shot-jump" aria-label="快速选择 Shot">
            <span>快速定位</span>
            <div>
              {episodeShotAnchors.map((anchor) => <button
                type="button"
                key={`${anchor.shotNumber}-${anchor.start}`}
                className={episodeEditor.activeShotNumber === anchor.shotNumber ? "active" : ""}
                aria-pressed={episodeEditor.activeShotNumber === anchor.shotNumber}
                title={anchor.heading}
                onClick={() => jumpToEpisodeShot(anchor)}
              >SHOT {String(anchor.shotNumber).padStart(2, "0")}</button>)}
            </div>
          </nav>}
          <label className="breakdown-episode-text-label">本集拆镜正文
            <textarea id="breakdown-episode-text" ref={episodeBreakdownTextRef} value={episodeEditor.text} onChange={(event) => setEpisodeEditor((current) => current ? { ...current, text: event.target.value } : null)} spellCheck={false} />
          </label>
          <section className="breakdown-codex-feedback">
            <div><Sparkles size={16} /><div><strong>让 Codex 按意见改进本集</strong><small>提交后会调用 Seedance 2.5 30秒拆镜技能；其余四集保持原文不变。</small></div></div>
            <textarea value={episodeEditor.feedback} onChange={(event) => setEpisodeEditor((current) => current ? { ...current, feedback: event.target.value } : null)} placeholder="例如：不要把尚未到场的人放进画面；保留原对白，把第3条的动物动作改得更符合剧情。" />
            <button type="button" className="secondary-button" disabled={Boolean(busy) || !episodeEditor.feedback.trim()} onClick={() => void submitEpisodeBreakdownFeedback()}>
              {busy === `improve-breakdown-episode-${episodeEditor.episodeNumber}` ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />} 提交改进意见
            </button>
          </section>
          <footer className="breakdown-episode-editor-actions">
            <small>{episodeEditor.text === episodeEditor.savedText ? "当前没有未保存修改" : "有未保存修改"}</small>
            <button type="button" className="primary-button" disabled={Boolean(busy) || episodeEditor.text === episodeEditor.savedText} onClick={() => void saveEpisodeBreakdown()}>
              {busy === `save-breakdown-episode-${episodeEditor.episodeNumber}` ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />} 保存修改
            </button>
          </footer>
        </section>
      </div>}
      {remakeDraft && <div className="modal-backdrop" role="presentation" onMouseDown={() => busy ? undefined : setRemakeDraft(null)}>
        <section className="modal breakdown-remake-modal" role="dialog" aria-modal="true" aria-labelledby="breakdown-remake-title" onMouseDown={(event) => event.stopPropagation()}>
          <div className="modal-head">
            <div><p className="eyebrow">{remakeDraft.scopeKey}</p><h3 id="breakdown-remake-title">重制拆镜</h3><p>重新调整 shot 数量和节奏，不改动正式剧本正文。</p></div>
            <button type="button" className="icon-button" aria-label="关闭" disabled={Boolean(busy)} onClick={() => setRemakeDraft(null)}><X size={16} /></button>
          </div>
          {mode === "30s" ? <>
            <div className="remake-preset-grid" role="group" aria-label="快速调整shot数量">
              <button type="button" className={remakeDraft.countMode === "adaptive" ? "active" : ""} onClick={() => applyRemakeCountPreset("adaptive")}><RefreshCw size={15} /><strong>自动重算</strong><small>按逐句口播与不可并行动作</small></button>
              <button type="button" onClick={() => applyRemakeCountPreset(-1)}><Minus size={15} /><strong>整体更少</strong><small>切换为人工指定，每集少 1 条</small></button>
              <button type="button" onClick={() => applyRemakeCountPreset(1)}><Plus size={15} /><strong>整体更多</strong><small>切换为人工指定，每集多 1 条</small></button>
            </div>
            <div className="remake-count-list">
              <div className="remake-count-head"><span>集数</span><span>当前</span><span>{remakeDraft.countMode === "adaptive" ? "自动重算" : "目标 shot 数"}</span></div>
              {remakeDraft.episodeNumbers.map((episode) => <div className="remake-count-row" key={episode}>
                <strong>EP{String(episode).padStart(3, "0")}</strong>
                <span>{remakeDraft.originalCounts[episode]} 条</span>
                <div className="remake-count-stepper" title={remakeDraft.countMode === "adaptive" ? "修改数字会切换为人工指定条数" : undefined}>
                  <button
                    type="button"
                    aria-label={`减少EP${episode}的shot数量`}
                    disabled={remakeDraft.targetCounts[episode] <= remakeDraft.minimumCounts[episode]}
                    onClick={() => updateRemakeCount(episode, remakeDraft.targetCounts[episode] - 1)}
                  ><Minus size={13} /></button>
                  <input aria-label={`EP${episode}目标shot数量`} type="number" min={remakeDraft.minimumCounts[episode]} max={Number.isFinite(remakeDraft.maximumCounts[episode]) ? remakeDraft.maximumCounts[episode] : undefined} value={remakeDraft.targetCounts[episode]} onChange={(event) => updateRemakeCount(episode, Number(event.target.value))} />
                  <button
                    type="button"
                    aria-label={`增加EP${episode}的shot数量`}
                    disabled={remakeDraft.targetCounts[episode] >= remakeDraft.maximumCounts[episode]}
                    onClick={() => updateRemakeCount(episode, remakeDraft.targetCounts[episode] + 1)}
                  ><Plus size={13} /></button>
                </div>
              </div>)}
            </div>
            <div className="writing-notice"><Gauge size={16} /><div><strong>{remakeDraft.countMode === "adaptive" ? "将按真实表演容量重新决定条数" : "已切换为人工指定条数"}</strong><p>{remakeDraft.countMode === "adaptive" ? "系统逐句计算角色真实口播，把走位、持物、表情和听者反应覆盖在对白中；只有追逐、攻防接触、关键揭示、结果读取与不可压缩的空间移动单独计时。项目目标时长不再强迫增加 shot。" : "人工数量仍会经过逐字台词下限和过载校验；如需系统重新判断，点“自动重算”。"}</p></div></div>
          </> : <div className="writing-notice"><CircleDot size={16} /><div><strong>15秒模式保持每集6条shot</strong><p>本次会按同一数量重新拆镜；如需自由调整条数，请切换到30秒模式。</p></div></div>}
          <label className="remake-note-label">补充调整要求（可选）
            <textarea rows={3} maxLength={1000} value={remakeDraft.note} onChange={(event) => setRemakeDraft({ ...remakeDraft, note: event.target.value })} placeholder="例如：前半段更紧凑；打斗不要拆碎；第3集的情绪反应保留长一些。" />
          </label>
          <div className="remake-impact-note"><AlertTriangle size={16} /><p>新结果校验通过后会替换当前批次的分镜提示词；数量减少时，多余 shot 及其故事板、视频关联会从当前批次移除。正式剧本不会改变。</p></div>
          <div className="remake-modal-actions">
            <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => setRemakeDraft(null)}>取消</button>
            <button type="button" className="primary-button" disabled={Boolean(busy) || remakeDraft.episodeNumbers.length === 0} onClick={() => void submitBreakdownRemake()}>
              {busy ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />} 确认重制
            </button>
          </div>
        </section>
      </div>}
    </div>
  );
}

export default function Home() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [activeSurface, setActiveSurface] = useState<"knowledge" | "builder" | "tasks" | "writing" | "assets" | "production" | "editing">("tasks");
  const [assetLibraryTab, setAssetLibraryTab] = useState<"catalog" | "generate" | "characters" | "scenes">("catalog");
  const showLegacyProductionAssetPanel: boolean = false;
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const showLocalToast = useCallback((tone: "ok" | "error", text: string) => setToast({ tone, text }), []);
  const [wardrobePreviewState, setWardrobePreviewState] = useState<{
    projectId: string;
    preview: WardrobePlanPreview;
  } | null>(null);
  const [developmentScriptPath, setDevelopmentScriptPath] = useState("");
  const [developmentAssetPreview, setDevelopmentAssetPreview] = useState<DevelopmentAssetPreview | null>(null);
  const [costumeSceneContexts, setCostumeSceneContexts] = useState<Record<string, string>>({});
  const [wardrobePickerSlotId, setWardrobePickerSlotId] = useState<string | null>(null);
  const [showProject, setShowProject] = useState(false);
  const [showTask, setShowTask] = useState(false);
  const [showStoryboardImport, setShowStoryboardImport] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"models" | "accounts">("models");
  const taskCenterLinkApplied = useRef(false);
  const taskCenterTarget = useRef<string | null>(null);
  const [projectMenuId, setProjectMenuId] = useState<string | null>(null);
  const [storyboardEpisode, setStoryboardEpisode] = useState(1);
  const [storyboardScopeId, setStoryboardScopeId] = useState<string | null>(null);
  const [clockMs, setClockMs] = useState<number | null>(null);
  const [jimengAccountId, setJimengAccountId] = useState<JimengAccountId>(
    () =>
      typeof window !== "undefined" &&
      window.localStorage.getItem("dramaflow.jimengAccountSelection.v1") ===
        "account2"
        ? "account2"
        : "account1",
  );
  const [xiaoyunqueAccountId, setXiaoyunqueAccountId] =
    useState<XiaoyunqueAccountSelection>(() =>
      typeof window !== "undefined" &&
      ["account1", "account2"].includes(
        window.localStorage.getItem(
          "dramaflow.xiaoyunqueAccountSelection.v2",
        ) ?? "",
      )
        ? (window.localStorage.getItem(
            "dramaflow.xiaoyunqueAccountSelection.v2",
          ) as XiaoyunqueAccountId)
        : "auto",
    );
  const [storyboardFiles, setStoryboardFiles] = useState<
    Array<{ file: File; episodeNumber: number }>
  >([]);
  const [storyboardImportStatus, setStoryboardImportStatus] = useState<{
    tone: "working" | "ok" | "error";
    text: string;
  } | null>(null);
  const [projectDraft, setProjectDraft] = useState<{ name: string; rootPath: string; visualStyle: ProjectVisualStyle; visualStyleNotes: string }>({ name: "", rootPath: "", visualStyle: "custom", visualStyleNotes: "" });
  const importRef = useRef<HTMLInputElement>(null);

  const loadDashboard = useCallback(async () => {
    try {
      const next = await api<DashboardData>("/api/dashboard");
      // During local hot reload the web process can update before the Core
      // service restarts.  Keep the dashboard renderable when an older Core
      // response does not yet contain newly-added collections.
      const normalized: DashboardData = {
        ...next,
        ensembleBlockingUnits: Array.isArray(next.ensembleBlockingUnits)
          ? next.ensembleBlockingUnits
          : [],
        storyboardScopes: Array.isArray(next.storyboardScopes)
          ? next.storyboardScopes
          : [],
      };
      setData(normalized);
      setSelectedProjectId((current) => current ?? next.projects[0]?.id ?? null);
      if (!taskCenterLinkApplied.current) {
        taskCenterLinkApplied.current = true;
        const query = new URLSearchParams(window.location.search);
        const projectId = query.get("projectId");
        const entityType = query.get("entityType");
        if (query.get("surface") === "builder") {
          if (next.projects.some(project => project.id === projectId)) setSelectedProjectId(projectId);
          setActiveSurface("builder");
        } else if (next.projects.some((project) => project.id === projectId)
          && ["project", "asset_variant", "episode", "storyboard_shot", "generation_task", "platform"].includes(entityType ?? "")) {
          setSelectedProjectId(projectId);
          setActiveSurface("production");
          if (entityType === "platform") setShowSettings(true);
          const entityId = query.get("entityId");
          const episode = next.episodes.find((item) => item.projectId === projectId && item.id === entityId);
          const shot = entityType === "storyboard_shot" ? next.storyboardShots.find((item) => item.projectId === projectId && item.id === entityId) : null;
          const task = entityType === "generation_task" ? next.tasks.find((item) => item.projectId === projectId && item.id === entityId) : null;
          const episodeNumber = episode?.number ?? shot?.episodeNumber ?? task?.episodeNumber;
          if (episodeNumber) setStoryboardEpisode(episodeNumber);
          if (shot?.scopeId || task?.scopeId) setStoryboardScopeId(shot?.scopeId ?? task?.scopeId ?? null);
          taskCenterTarget.current = entityType === "asset_variant" ? `project-asset-${entityId}`
            : entityType === "generation_task" ? "failure-task-list"
              : episode || shot ? "storyboard-workbench" : "project-asset-library";
        }
      }
    } catch (error) {
      setToast({
        tone: "error",
        text: error instanceof Error ? error.message : "本地核心服务未启动",
      });
    }
  }, []);
  // coalesceAsync stores this callback; it never invokes it during render.
  // eslint-disable-next-line react-hooks/refs
  const refresh = useMemo(() => coalesceAsync(loadDashboard), [loadDashboard]);

  useEffect(() => {
    if (!taskCenterTarget.current || activeSurface !== "production") return;
    const element = document.getElementById(taskCenterTarget.current) ?? document.getElementById("storyboard-workbench");
    if (!element) return;
    let parent = element.parentElement;
    while (parent) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
      parent = parent.parentElement;
    }
    element.scrollIntoView({ block: "center" });
    taskCenterTarget.current = null;
  }, [activeSurface, data, selectedProjectId]);

  useEffect(() => {
    window.localStorage.setItem(
      "dramaflow.jimengAccountSelection.v1",
      jimengAccountId,
    );
  }, [jimengAccountId]);

  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    const stream = new EventSource(`${API}/api/events`);
    stream.addEventListener("update", () => void refresh());
    stream.onopen = () => void refresh();
    stream.onerror = () => {
      // EventSource reconnects automatically; keep it alive across core reloads.
    };
    return () => {
      window.clearTimeout(initial);
      stream.close();
    };
  }, [refresh]);

  useEffect(() => {
    window.localStorage.setItem(
      "dramaflow.xiaoyunqueAccountSelection.v2",
      xiaoyunqueAccountId,
    );
  }, [xiaoyunqueAccountId]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!projectMenuId) return;
    const closeMenu = () => setProjectMenuId(null);
    document.addEventListener("click", closeMenu);
    return () => document.removeEventListener("click", closeMenu);
  }, [projectMenuId]);

  useEffect(() => {
    const shots = data?.storyboardShots.filter(
      (shot) => shot.projectId === selectedProjectId,
    ) ?? [];
    const availableScopeIds = new Set(shots.map((shot) => shot.scopeId));
    const scopes = (data?.storyboardScopes ?? [])
      .filter((scope) =>
        scope.projectId === selectedProjectId &&
        scope.status !== "archived" &&
        availableScopeIds.has(scope.id)
      )
      .sort((left, right) =>
        left.episodeNumber - right.episodeNumber ||
        (right.kind === "formal" ? 1 : right.version + 1) -
          (left.kind === "formal" ? 1 : left.version + 1)
      );
    const syncEpisode = window.setTimeout(() => {
      setStoryboardScopeId((current) => {
        const selected = scopes.find((scope) => scope.id === current) ?? scopes[0] ?? null;
        if (selected) setStoryboardEpisode(selected.episodeNumber);
        return selected?.id ?? null;
      });
    }, 0);
    return () => window.clearTimeout(syncEpisode);
  }, [selectedProjectId, data?.storyboardShots, data?.storyboardScopes]);

  const selectedProject = data?.projects.find((project) => project.id === selectedProjectId) ?? null;
  const selectedProjectUsesOverseasWorkflow = Boolean(
    selectedProjectId && data?.projectAssetPlans.some((plan) => plan.projectId === selectedProjectId),
  );
  const selectedProjectRootPath = selectedProject?.rootPath ?? "";
  useEffect(() => {
    const syncProject = window.setTimeout(() => {
      setDevelopmentScriptPath(selectedProjectRootPath && selectedProjectUsesOverseasWorkflow
        ? `${selectedProjectRootPath.replace(/\/$/, "")}/scripts_zh/EP01-03_development_draft.md`
        : "");
      setDevelopmentAssetPreview(null);
    }, 0);
    return () => window.clearTimeout(syncProject);
  }, [selectedProjectRootPath, selectedProjectUsesOverseasWorkflow]);
  const resolvedXiaoyunqueAccountId: XiaoyunqueAccountId =
    data?.settings.xiaoyunqueBackend === "cli"
      ? "account1"
      : xiaoyunqueAccountId === "auto"
      ? preferredXiaoyunqueAccount(data?.settings)
      : xiaoyunqueAccountId;
  const jimengAccount2EnabledAt = data?.settings.jimengAccount2EnabledAt;
  const jimengAccount2Enabled =
    !jimengAccount2EnabledAt ||
    (clockMs !== null && clockMs >= Date.parse(jimengAccount2EnabledAt));

  useEffect(() => {
    const enabledAt = jimengAccount2EnabledAt
      ? Date.parse(jimengAccount2EnabledAt)
      : Number.NaN;
    const updateClock = () => setClockMs(Date.now());
    const initial = window.setTimeout(updateClock, 0);
    const enable = Number.isFinite(enabledAt) && enabledAt > Date.now()
      ? window.setTimeout(updateClock, Math.min(enabledAt - Date.now(), 2_147_483_647))
      : null;
    return () => {
      window.clearTimeout(initial);
      if (enable !== null) window.clearTimeout(enable);
    };
  }, [jimengAccount2EnabledAt]);

  useEffect(() => {
    if (jimengAccount2Enabled || jimengAccountId !== "account2") return;
    const fallback = window.setTimeout(() => setJimengAccountId("account1"), 0);
    return () => window.clearTimeout(fallback);
  }, [jimengAccount2Enabled, jimengAccountId]);
  const allProjectTasks = useMemo(
    () => data?.tasks.filter((task) => task.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const projectTasks = useMemo(
    () => allProjectTasks.filter((task) => task.scopeKind !== "remake"),
    [allProjectTasks],
  );
  const projectStoryboardScopes = useMemo(
    () => (data?.storyboardScopes ?? []).filter((scope) => scope.projectId === selectedProjectId),
    [data, selectedProjectId],
  );
  const currentProjectDeliveryTasks = useMemo(() => {
    const latestScopeByEpisode = new Map<number, StoryboardScope>();
    for (const scope of projectStoryboardScopes) {
      if (scope.status === "archived") continue;
      const current = latestScopeByEpisode.get(scope.episodeNumber);
      const displayVersion = scope.kind === "formal" ? 1 : scope.version + 1;
      const currentDisplayVersion = current
        ? current.kind === "formal" ? 1 : current.version + 1
        : 0;
      if (!current || displayVersion > currentDisplayVersion) {
        latestScopeByEpisode.set(scope.episodeNumber, scope);
      }
    }
    const currentScopeIds = new Set(
      [...latestScopeByEpisode.values()].map((scope) => scope.id),
    );
    const latestTaskByRoute = new Map<string, GenerationTask>();
    for (const task of allProjectTasks) {
      if (task.scopeId && !currentScopeIds.has(task.scopeId)) continue;
      const platform = task.assignedPlatform ?? task.platform;
      const accountId = platform === "jimeng"
        ? task.jimengAccountId
        : platform === "xiaoyunque"
          ? task.xiaoyunqueAccountId
          : "auto";
      const key = `${task.scopeId ?? "formal"}:${task.episodeNumber}:${task.shotNumber}:${platform}:${accountId}`;
      const current = latestTaskByRoute.get(key);
      if (!current || task.version > current.version || (
        task.version === current.version && task.updatedAt > current.updatedAt
      )) {
        latestTaskByRoute.set(key, task);
      }
    }
    return [...latestTaskByRoute.values()];
  }, [allProjectTasks, projectStoryboardScopes]);
  const projectPlatformAssets = useMemo(
    () =>
      data?.platformAssets.filter(
        (asset) =>
          asset.projectId === selectedProjectId &&
          asset.platform === "jimeng",
      ) ?? [],
    [data, selectedProjectId],
  );
  const projectEpisodes = useMemo(
    () => data?.episodes.filter((episode) => episode.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const projectStoryboardShots = useMemo(
    () => data?.storyboardShots.filter((shot) => shot.projectId === selectedProjectId && shot.scopeKind !== "remake") ?? [],
    [data, selectedProjectId],
  );
  const projectStoryboardSlots = useMemo(
    () => data?.storyboardAssetSlots.filter((slot) => slot.projectId === selectedProjectId && slot.scopeKind !== "remake") ?? [],
    [data, selectedProjectId],
  );
  const allProjectStoryboardShots = useMemo(
    () => data?.storyboardShots.filter((shot) => shot.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const allProjectStoryboardSlots = useMemo(
    () => data?.storyboardAssetSlots.filter((slot) => slot.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const projectCharacterIdentities = useMemo(
    () => data?.characterIdentities.filter(
      (identity) => identity.projectId === selectedProjectId,
    ) ?? [],
    [data, selectedProjectId],
  );
  const projectCharacterLooks = useMemo(
    () => data?.characterLooks.filter(
      (look) => look.projectId === selectedProjectId,
    ) ?? [],
    [data, selectedProjectId],
  );
  const projectWardrobeAssignments = useMemo(
    () => data?.shotCharacterLookAssignments.filter(
      (assignment) => assignment.projectId === selectedProjectId,
    ) ?? [],
    [data, selectedProjectId],
  );
  const projectWardrobePlan = data?.wardrobePlans.find(
    (plan) => plan.projectId === selectedProjectId,
  ) ?? null;
  const projectAssetPlan = data?.projectAssetPlans.find(
    (plan) => plan.projectId === selectedProjectId,
  ) ?? null;
  const projectAssetDefinitions = useMemo(
    () => data?.projectAssetDefinitions.filter(
      (item) => item.projectId === selectedProjectId && item.status !== "archived",
    ) ?? [],
    [data, selectedProjectId],
  );
  const projectAssetVariants = useMemo(
    () => data?.projectAssetVariants.filter(
      (item) => item.projectId === selectedProjectId && item.status !== "archived",
    ) ?? [],
    [data, selectedProjectId],
  );
  const projectAssetOccurrences = useMemo(
    () => data?.projectAssetOccurrences.filter((item) => item.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const projectCostumeBoards = useMemo(
    () => data?.characterCostumeBoards.filter((item) => item.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const wardrobePreview =
    wardrobePreviewState?.projectId === selectedProjectId
      ? wardrobePreviewState.preview
      : null;
  useEffect(() => {
    let active = true;
    if (!selectedProjectId) return () => { active = false; };
    void api<{ preview: WardrobePlanPreview }>(
      `/api/projects/${selectedProjectId}/wardrobe-plan`,
    ).then((result) => {
      if (active) {
        setWardrobePreviewState({
          projectId: selectedProjectId,
          preview: result.preview,
        });
      }
    }).catch(() => {
      if (active) setWardrobePreviewState(null);
    });
    return () => { active = false; };
  }, [selectedProjectId, projectWardrobePlan?.updatedAt, projectStoryboardSlots.length]);
  const projectStoryboardAutomationSettings =
    data?.storyboardAutomationSettings.find(
      (settings) => settings.projectId === selectedProjectId,
    ) ?? null;
  const projectRoughCutSettings =
    data?.roughCutSettings.find((settings) => settings.projectId === selectedProjectId) ?? null;
  const storyboardVersionOptions = useMemo(() => {
    const scopeIdsWithShots = new Set(allProjectStoryboardShots.map((shot) => shot.scopeId));
    return projectStoryboardScopes
      .filter((scope) => scope.status !== "archived" && scopeIdsWithShots.has(scope.id))
      .sort((left, right) =>
        left.episodeNumber - right.episodeNumber ||
        (right.kind === "formal" ? 1 : right.version + 1) -
          (left.kind === "formal" ? 1 : left.version + 1)
      );
  }, [allProjectStoryboardShots, projectStoryboardScopes]);
  const selectedStoryboardScope = storyboardVersionOptions.find(
    (scope) => scope.id === storyboardScopeId,
  ) ?? null;
  const storyboardVersionLabel = (scope: StoryboardScope) =>
    scope.preview.importMode === "new-branch"
      ? `${formatEpisode(scope.episodeNumber)} · 补镜版 v${scope.kind === "formal" ? 1 : scope.version + 1}`
      : `${formatEpisode(scope.episodeNumber)} v${scope.kind === "formal" ? 1 : scope.version + 1}`;
  const visibleStoryboardShots = useMemo(
    () => allProjectStoryboardShots.filter((shot) =>
      storyboardScopeId
        ? shot.scopeId === storyboardScopeId
        : shot.episodeNumber === storyboardEpisode && shot.scopeKind !== "remake"
    ),
    [allProjectStoryboardShots, storyboardEpisode, storyboardScopeId],
  );
  const visibleEnsembleBlockingUnits = useMemo(() => {
    const shotIds = new Set(visibleStoryboardShots.map((shot) => shot.id));
    return (data?.ensembleBlockingUnits ?? []).filter((unit) => shotIds.has(unit.shotId));
  }, [data?.ensembleBlockingUnits, visibleStoryboardShots]);
  const visibleStoryboardLineage = visibleStoryboardShots[0] ?? null;
  const storyboardLineageBlocked = visibleStoryboardShots.some(
    (shot) => shot.lineageStatus === "stale",
  );
  const storyboardLineageMixed = visibleStoryboardShots.some(
    (shot) =>
      shot.sourceArtifactId !== visibleStoryboardLineage?.sourceArtifactId ||
      shot.sourceArtifactChecksum !== visibleStoryboardLineage?.sourceArtifactChecksum ||
      shot.breakdownArtifactId !== visibleStoryboardLineage?.breakdownArtifactId,
  );
  const storyboardLineageReady = !storyboardLineageBlocked && !storyboardLineageMixed;
  const episodeUsesCharacterStaging =
    visibleStoryboardShots.length > 0 &&
    visibleStoryboardShots.every((shot) => shot.breakdownMode === "30s");
  const episodeVisualReferenceLabel = "视觉参考图";
  const generatedStoryboardShots = visibleStoryboardShots.filter(
    (shot) =>
      shot.status === "generated" &&
      Boolean(shot.outputPath),
  );
  const latestVideoTaskByShot = useMemo(() => {
    const latest = new Map<string, GenerationTask>();
    for (const task of allProjectTasks) {
      latest.set(
        `${task.scopeId}:${task.episodeNumber}:${task.shotNumber}:${task.platform}:${
          task.platform === "jimeng"
            ? task.jimengAccountId
            : task.xiaoyunqueAccountId
        }`,
        task,
      );
    }
    return latest;
  }, [allProjectTasks]);
  const visibleStoryboardShotSlotIds = useMemo(
    () => new Set(visibleStoryboardShots.flatMap((shot) => shot.assetSlotIds)),
    [visibleStoryboardShots],
  );
  const visibleStoryboardSlots = allProjectStoryboardSlots.filter(
    (slot) =>
      (storyboardScopeId
        ? slot.scopeId === storyboardScopeId
        : slot.episodeNumber === storyboardEpisode && slot.scopeKind !== "remake") &&
      slot.state !== "ignored" &&
      (
        slot.kind !== "character" ||
        visibleStoryboardShotSlotIds.has(slot.id) ||
        Boolean(slot.projectAssetVariantId) ||
        Boolean(slot.costumeBoardId)
      ),
  );
  const projectAssetDefinitionForStoryboardSlot = (slot: StoryboardAssetSlot) => {
    if (slot.kind !== "character") return null;
    const currentVariantId = slot.boundProjectAssetVariantId ?? slot.projectAssetVariantId;
    const currentVariant = currentVariantId
      ? projectAssetVariants.find((variant) => variant.id === currentVariantId)
      : null;
    if (currentVariant) {
      return projectAssetDefinitions.find((definition) => definition.id === currentVariant.assetId) ?? null;
    }
    const normalizedName = slot.entityName.normalize("NFKC").trim();
    const matches = projectAssetDefinitions.filter((definition) =>
      definition.kind === "character_individual" &&
      [definition.canonicalName, ...definition.aliases]
        .some((name) => name.normalize("NFKC").trim() === normalizedName),
    );
    return matches.length === 1 ? matches[0] : null;
  };
  const wardrobePickerSlot = wardrobePickerSlotId
    ? allProjectStoryboardSlots.find((slot) => slot.id === wardrobePickerSlotId) ?? null
    : null;
  const wardrobePickerCurrentVariantId = wardrobePickerSlot
    ? wardrobePickerSlot.boundProjectAssetVariantId ?? wardrobePickerSlot.projectAssetVariantId
    : null;
  const wardrobePickerDefinition = wardrobePickerSlot
    ? projectAssetDefinitionForStoryboardSlot(wardrobePickerSlot)
    : null;
  const wardrobePickerVariants = wardrobePickerDefinition
    ? projectAssetVariants
        .filter((variant) =>
          variant.assetId === wardrobePickerDefinition.id &&
          variant.variantType === "look" &&
          variant.status === "ready" &&
          Boolean(variant.imagePath),
        )
        .sort((left, right) => left.label.localeCompare(right.label, "zh-CN"))
    : [];
  const episodeSceneGroups = useMemo(() => {
    const groups = new Map<string, {
      key: string;
      name: string;
      shotIds: string[];
      shotNumbers: number[];
      characterNames: string[];
      representativeShot: StoryboardShot;
    }>();
    const slotsById = new Map(allProjectStoryboardSlots.map((slot) => [slot.id, slot]));
    for (const shot of [...visibleStoryboardShots].sort((left, right) => left.shotNumber - right.shotNumber)) {
      const shotSlots = shot.assetSlotIds
        .map((id) => slotsById.get(id))
        .filter((slot): slot is StoryboardAssetSlot => Boolean(slot));
      const sceneNames = [...new Set(
        shotSlots.filter((slot) => slot.kind === "scene").map((slot) => slot.entityName),
      )];
      const fallbackScene = shot.title
        .replace(/^.*?shot\s*0*\d+\s*/i, "")
        .replace(/\s+(?:凌晨|清晨|晨|上午|中午|正午|下午|傍晚|黄昏|夜|日)\s*\/.*$/u, "")
        .trim() || "当前场景";
      for (const name of sceneNames.length ? sceneNames : [fallbackScene]) {
        const key = name
          .normalize("NFKC")
          .replace(/·(?:反面|背面|后视).*$/u, "")
          .replace(/[\s_\-/·]+/g, "")
          .toLocaleLowerCase();
        const current = groups.get(key);
        const characterNames = shotSlots
          .filter((slot) => slot.kind === "character" || slot.kind === "animal")
          .map((slot) => slot.entityName);
        if (current) {
          current.shotIds = [...new Set([...current.shotIds, shot.id])];
          current.shotNumbers = [...new Set([...current.shotNumbers, shot.shotNumber])];
          current.characterNames = [...new Set([...current.characterNames, ...characterNames])];
        } else {
          groups.set(key, {
            key,
            name,
            shotIds: [shot.id],
            shotNumbers: [shot.shotNumber],
            characterNames: [...new Set(characterNames)],
            representativeShot: shot,
          });
        }
      }
    }
    return [...groups.values()];
  }, [allProjectStoryboardSlots, visibleStoryboardShots]);
  const isReverseSceneSlot = (slot: StoryboardAssetSlot) =>
    slot.kind === "scene" &&
    /(?:·|[\s_\-/])?(?:反面|背面|后视)$/i.test(slot.entityName);
  const frontSceneSlotFor = (slot: StoryboardAssetSlot) => {
    if (!isReverseSceneSlot(slot)) return null;
    const frontName = slot.entityName.replace(
      /(?:·|[\s_\-/])?(?:反面|背面|后视)$/i,
      "",
    );
    return visibleStoryboardSlots.find(
      (candidate) =>
        candidate.kind === "scene" && candidate.entityName === frontName,
    ) ?? null;
  };
  const reverseSceneNeedsFront = (slot: StoryboardAssetSlot) => {
    const front = frontSceneSlotFor(slot);
    return isReverseSceneSlot(slot) && !(
      front?.imagePath &&
      ["uploaded", "inherited", "generated"].includes(front.state)
    );
  };
  const ignoredStoryboardSlots = projectStoryboardSlots.filter(
    (slot) => slot.episodeNumber === storyboardEpisode && slot.state === "ignored",
  );
  const storyboardAssetsReady = visibleStoryboardSlots.every(
    (slot) => Boolean(slot.imagePath) && ["uploaded", "generated", "inherited"].includes(slot.state),
  );
  const generatableStoryboardSlots = visibleStoryboardSlots.filter((slot) => {
    if (!["needs_generation", "generation_failed"].includes(slot.state)) {
      return false;
    }
    if (!reverseSceneNeedsFront(slot)) return true;
    const front = frontSceneSlotFor(slot);
    return Boolean(
      front && ["needs_generation", "generation_failed"].includes(front.state),
    );
  });
  const generatingStoryboardSlots = visibleStoryboardSlots.filter(
    (slot) => slot.state === "generating",
  );
  const generatingGrsaiAssetSlots = generatingStoryboardSlots.filter(
    (slot) => slot.generationProvider === "grsai",
  );
  const regeneratableSceneSlots = visibleStoryboardSlots.filter(
    (slot) => slot.kind === "scene" && slot.state !== "generating",
  );
  const storyboardProgress = useMemo(() => {
    const total = visibleStoryboardShots.length;
    const generated = visibleStoryboardShots.filter(
      (shot) => shot.status === "generated",
    ).length;
    const failed = visibleStoryboardShots.filter(
      (shot) => shot.status === "failed",
    ).length;
    const skipped = visibleStoryboardShots.filter(
      (shot) => shot.status === "skipped",
    ).length;
    const queued = visibleStoryboardShots.filter(
      (shot) => shot.status === "queued",
    ).length;
    const activeShot = visibleStoryboardShots.find((shot) =>
      ["generating", "validating"].includes(shot.status),
    );
    const completed = generated + skipped;
    const finished = completed + failed;
    return {
      total,
      generated,
      failed,
      skipped,
      queued,
      activeShot,
      completed,
      finished,
      percent: total ? Math.round((completed / total) * 100) : 0,
      isRunning: Boolean(activeShot),
    };
  }, [visibleStoryboardShots]);
  const failureEpisodeAlerts = useMemo(() => {
    const grouped = new Map<number, GenerationTask[]>();
    for (const task of currentProjectDeliveryTasks) {
      if (task.status !== "failed" || task.retryCount < 3) continue;
      const tasks = grouped.get(task.episodeNumber) ?? [];
      tasks.push(task);
      grouped.set(task.episodeNumber, tasks);
    }
    return [...grouped.entries()]
      .sort(([left], [right]) => left - right)
      .map(([episodeNumber, tasks]) => ({
        episodeNumber,
        tasks: tasks.sort((left, right) => left.shotNumber - right.shotNumber),
      }));
  }, [currentProjectDeliveryTasks]);
  const activeBatch =
    data?.batches.find(
      (batch) => batch.projectId === selectedProjectId && !batch.name.includes("返工-") && ["running", "paused"].includes(batch.status),
    ) ?? null;
  const completed = currentProjectDeliveryTasks.filter((task) =>
    ["awaiting_review", "approved"].includes(task.status),
  ).length;
  const active = currentProjectDeliveryTasks.filter((task) =>
    ["submitting", "generating", "downloading"].includes(task.status),
  ).length;
  const pausedFailureCount = failureEpisodeAlerts.reduce(
    (total, episode) => total + episode.tasks.length,
    0,
  );

  const runAction = async (
    key: string,
    action: () => Promise<unknown>,
    success: string | ((result: unknown) => string),
  ) => {
    setBusy(key);
    try {
      const result = await action();
      await refresh();
      setToast({ tone: "ok", text: typeof success === "function" ? success(result) : success });
    } catch (error) {
      setToast({ tone: "error", text: error instanceof Error ? error.message : "操作失败" });
    } finally {
      setBusy(null);
    }
  };

  const chooseRoot = async () => {
    const result = await api<{ path: string | null }>("/api/system/choose-directory", { method: "POST" });
    if (result.path) setProjectDraft((draft) => ({ ...draft, rootPath: result.path! }));
  };

  const createProject = async (event: FormEvent) => {
    event.preventDefault();
    await runAction(
      "project",
      async () => {
        const project = await api<Project>("/api/projects", {
          method: "POST",
          body: JSON.stringify(projectDraft),
        });
        setSelectedProjectId(project.id);
        setShowProject(false);
        setProjectDraft({ name: "", rootPath: "", visualStyle: "custom", visualStyleNotes: "" });
      },
      "项目已创建",
    );
  };

  const archiveProject = async (project: Project) => {
    setProjectMenuId(null);
    const confirmed = window.confirm(`确定归档项目“${project.name}”？\n\n项目将停止执行并从活动列表移除，项目文件会保留在本机：\n${project.rootPath}`);
    if (!confirmed) return;
    await runAction(
      `archive-project-${project.id}`,
      async () => {
        await api(`/api/projects/${project.id}`, { method: "DELETE" });
        if (selectedProjectId === project.id) {
          setSelectedProjectId(data?.projects.find((item) => item.id !== project.id)?.id ?? null);
        }
      },
      `已归档项目“${project.name}”，本机文件已保留`,
    );
  };

  const createTask = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedProjectId) return;
    const form = new FormData(event.currentTarget);
    await runAction(
      "task",
      async () => {
        const task = await api<GenerationTask>("/api/tasks", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: Number(form.get("episode")),
            shotNumber: Number(form.get("shot")),
            prompt: form.get("prompt"),
            platform: form.get("platform"),
            jimengAccountId: form.get("jimengAccountId"),
            xiaoyunqueAccountId: form.get("xiaoyunqueAccountId"),
            params: {
              aspectRatio: form.get("aspectRatio"),
              duration: Number(form.get("duration")),
              resolution: form.get("resolution"),
            },
          }),
        });
        const file = form.get("reference");
        if (file instanceof File && file.size > 0) {
          const upload = new FormData();
          upload.append("file", file);
          await api(`/api/tasks/${task.id}/assets?kind=primary`, {
            method: "POST",
            body: upload,
          });
        }
        setShowTask(false);
      },
      "镜头任务已加入队列",
    );
  };

  const importManifest = async (file: File) => {
    if (!selectedProjectId) return;
    const body = new FormData();
    body.append("file", file);
    await runAction(
      "import",
      () =>
        api(`/api/import?projectId=${selectedProjectId}`, {
          method: "POST",
          body,
        }),
      "任务清单导入完成",
    );
  };

  const importStoryboard = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedProjectId || !storyboardFiles.length) return;
    const pendingFiles = storyboardFiles;
    setBusy("storyboard-import");
    setStoryboardImportStatus({
      tone: "working",
      text: `正在上传、校验并提取 ${pendingFiles.length} 个文件的资产…`,
    });
    try {
      const body = new FormData();
      body.append(
        "episodeNumbers",
        JSON.stringify(pendingFiles.map((item) => item.episodeNumber)),
      );
      for (const item of pendingFiles) body.append("files", item.file, item.file.name);
      const result = await api<{
        total: number;
        importedCount: number;
        failedCount: number;
        results: Array<{
          index: number;
          filename: string;
          episodeNumber: number;
          ok: boolean;
          scopeId?: string;
          replacedCurrent?: boolean;
          displayVersion?: number;
          shotCount?: number;
          error?: string;
        }>;
      }>(`/api/storyboards/import-batch?projectId=${selectedProjectId}`, {
        method: "POST",
        body,
      });
      await refresh();
      const firstImported = result.results.find((item) => item.ok);
      if (firstImported) {
        setStoryboardEpisode(firstImported.episodeNumber);
        if (firstImported.scopeId) setStoryboardScopeId(firstImported.scopeId);
      }
      if (!result.failedCount) {
        const shotCount = result.results.reduce((sum, item) => sum + (item.shotCount ?? 0), 0);
        const episodes = result.results
          .filter((item) => item.ok)
          .map((item) => formatEpisode(item.episodeNumber))
          .join("、");
        const message = `已替换 ${episodes} 当前拆镜，共拆分 ${shotCount} 个 shot 并重新同步资料库`;
        setStoryboardFiles([]);
        setStoryboardImportStatus({ tone: "ok", text: message });
        setToast({ tone: "ok", text: message });
        setShowStoryboardImport(false);
      } else {
        const failedIndexes = new Set(
          result.results.filter((item) => !item.ok).map((item) => item.index),
        );
        setStoryboardFiles(pendingFiles.filter((_, index) => failedIndexes.has(index)));
        const errors = result.results
          .filter((item) => !item.ok)
          .map((item) => `EP${item.episodeNumber}：${item.error ?? "导入失败"}`);
        const message = result.importedCount
          ? `已成功 ${result.importedCount} 个，失败 ${result.failedCount} 个。${errors.join("；")}`
          : errors.join("；");
        setStoryboardImportStatus({ tone: "error", text: message });
        setToast({ tone: "error", text: message });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "分镜文件导入失败";
      setStoryboardImportStatus({ tone: "error", text: message });
      setToast({ tone: "error", text: message });
    } finally {
      setBusy(null);
    }
  };

  const uploadStoryboardAsset = async (
    slot: StoryboardAssetSlot,
    file: File,
  ) => {
    const body = new FormData();
    body.append("file", file);
    await runAction(
      `asset-${slot.id}`,
      () =>
        api(`/api/storyboard-assets/${slot.id}/image`, {
          method: "POST",
          body,
        }),
      `${storyboardKindName[slot.kind]}“${slot.entityName}”参考图已保存`,
    );
  };

  const selectStoryboardWardrobeVariant = async (variant: ProjectAssetVariant) => {
    if (!wardrobePickerSlot) return;
    const slot = wardrobePickerSlot;
    await runAction(
      `wardrobe-variant-${slot.id}-${variant.id}`,
      async () => {
        const result = await api<StoryboardAssetSlot>(
          `/api/storyboard-assets/${slot.id}/wardrobe-variant`,
          { method: "PATCH", body: JSON.stringify({ variantId: variant.id }) },
        );
        setWardrobePickerSlotId(null);
        return result;
      },
      `本集“${slot.entityName}”已更换为“${variant.label}”服装卡`,
    );
  };

  const previewDevelopmentAssets = async () => {
    if (!selectedProjectId || !developmentScriptPath.trim()) return;
    await runAction(
      "development-assets-preview",
      async () => {
        const result = await api<DevelopmentAssetPreview>(
          `/api/projects/${selectedProjectId}/development-assets/preview`,
          { method: "POST", body: JSON.stringify({ path: developmentScriptPath.trim() }) },
        );
        setDevelopmentAssetPreview(result);
        return result;
      },
      "中文开发稿资产预览已生成；确认无误后应用到项目资产库",
    );
  };

  const applyDevelopmentAssets = async () => {
    if (!selectedProjectId || !developmentScriptPath.trim()) return;
    await runAction(
      "development-assets-apply",
      () => api(`/api/projects/${selectedProjectId}/development-assets/apply`, {
        method: "POST",
        body: JSON.stringify({ path: developmentScriptPath.trim() }),
      }),
      "EP01–03项目级资产计划已应用；缺少身份参考的主角资产保持阻断",
    );
    setDevelopmentAssetPreview(null);
  };

  const generateDevelopmentAssets = async (variantIds?: string[]) => {
    if (!selectedProjectId) return;
    const single = variantIds?.length === 1;
    await runAction(
      single ? `development-asset-generate-${variantIds[0]}` : "development-assets-generate",
      async () => {
        const result = await api<{
          count: number;
          promptRefresh: { refreshedCount: number; unchangedCount: number };
          blocked: Array<{ variantId: string; variantCode: string; reason: string }>;
          explicitRetry?: boolean;
        }>(`/api/projects/${selectedProjectId}/development-assets/generate`, {
          method: "POST",
          body: JSON.stringify({ provider: "auto", variantIds, rewritePrompts: true }),
        });
        if (result.blocked.length && !result.count) {
          throw new Error(result.blocked.map((item) => item.reason).join("；"));
        }
        return result;
      },
      (result) => {
        const response = result as { count?: number };
        if (single && (response.count ?? 0) > 1) {
          return `身份母版尚未完成，已按依赖顺序自动提交 ${response.count} 张人物资产`;
        }
        if ((response.count ?? 0) === 0) {
          return "没有新的资产进入队列；正在生成的资产会继续完成，请勿重复提交";
        }
        return single
          ? "已按当前横向资产板合同重写提示词，并提交该资产重新生成"
          : `已按当前横向资产板合同重写提示词并提交 ${response.count} 张；缺少身份参考的变体不会误生成`;
      },
    );
  };

  const uploadProjectAssetReference = async (variantId: string, file: File) => {
    const body = new FormData();
    body.append("file", file);
    await runAction(
      `project-asset-reference-${variantId}`,
      () => api(`/api/project-asset-variants/${variantId}/reference`, { method: "POST", body }),
      "人物年龄阶段身份参考图已登记并锁定校验和",
    );
  };

  const uploadProjectAssetVariantImage = async (variant: ProjectAssetVariant, file: File) => {
    const body = new FormData();
    body.append("file", file);
    await runAction(
      `project-asset-upload-${variant.id}`,
      () => api(`/api/project-asset-variants/${variant.id}/image?selectCurrent=true`, { method: "POST", body }),
      "该资产成品图已上传、设为当前版本并回填到资产库",
    );
  };

  const createCostumeBoard = async (slot: StoryboardAssetSlot) => {
    if (!slot.projectAssetVariantId) return;
    const occurrences = projectAssetOccurrences.filter((item) => item.variantId === slot.projectAssetVariantId);
    const defaultContext = occurrences[0]
      ? `${formatEpisode(occurrences[0].episodeNumber)} · ${occurrences[0].sceneKey}`
      : `${formatEpisode(slot.episodeNumber)} · 剧情场景`;
    const sceneContext = costumeSceneContexts[slot.projectAssetVariantId] || defaultContext;
    const occasion = /片场|爆破|医疗|后勤|工作/.test(sceneContext)
      ? "work"
      : /球场|运动|户外|西墙/.test(sceneContext)
        ? "outdoor"
        : "daily";
    await runAction(
      `costume-board-${slot.projectAssetVariantId}`,
      () => api(`/api/project-asset-variants/${slot.projectAssetVariantId}/costume-board`, {
        method: "POST",
        body: JSON.stringify({ sceneContext, occasion, provider: "auto" }),
      }),
      `已按“${sceneContext}”生成5套服装选择任务`,
    );
  };

  const selectCostumeOption = async (boardId: string, option: number) => {
    await runAction(
      `costume-select-${boardId}-${option}`,
      () => api(`/api/character-costume-boards/${boardId}/select`, {
        method: "POST",
        body: JSON.stringify({ option, provider: "auto" }),
      }),
      `已选择第${option}套；系统正在以身份图＋服装板生成新的完整角色图`,
    );
  };

  const rebuildWardrobePlan = async () => {
    if (!selectedProjectId) return;
    await runAction(
      "wardrobe-plan-rebuild",
      () =>
        api(`/api/projects/${selectedProjectId}/wardrobe-plan/rebuild`, {
          method: "POST",
        }),
      "全季角色造型规划已重建",
    );
  };

  const setShotCharacterLook = async (
    shotId: string,
    characterId: string,
    characterLookId: string,
  ) => {
    await runAction(
      `wardrobe-${shotId}-${characterId}`,
      () =>
        api(`/api/storyboard-shots/${shotId}/wardrobe/${characterId}`, {
          method: "PATCH",
          body: JSON.stringify({ characterLookId, locked: true }),
        }),
      "该 Shot 的角色造型已覆盖并锁定",
    );
  };

  const deleteStoryboardAsset = async (slot: StoryboardAssetSlot) => {
    await runAction(
      `asset-${slot.id}`,
      () =>
        api(`/api/storyboard-assets/${slot.id}`, {
          method: "DELETE",
        }),
      `已删除“${slot.entityName}”图片框；故事板不会再调用它`,
    );
  };

  const revealStoryboardAsset = async (slot: StoryboardAssetSlot) => {
    await runAction(
      `reveal-asset-${slot.id}`,
      () =>
        api(`/api/storyboard-assets/${slot.id}/reveal`, {
          method: "POST",
        }),
      `已在 Finder 中显示“${slot.entityName}”`,
    );
  };

  const revealProjectAssetVariant = async (
    variant: ProjectAssetVariant,
    characterName: string,
  ) => {
    if (!variant.sourceSlotId) {
      setToast({ tone: "error", text: "该项目资产还没有可打开的本地图片路径" });
      return;
    }
    await runAction(
      `reveal-project-asset-${variant.id}`,
      () =>
        api(`/api/storyboard-assets/${variant.sourceSlotId}/reveal`, {
          method: "POST",
        }),
      `已在 Finder 中显示“${characterName} · ${variant.label}”`,
    );
  };

  const revealWardrobeFolder = async (characterName: string) => {
    if (!selectedProjectId) return;
    const definition = projectAssetDefinitions.find((item) => item.canonicalName === characterName);
    await runAction(
      `reveal-wardrobe-folder-${definition?.id ?? characterName}`,
      () => api(`/api/projects/${selectedProjectId}/wardrobe-assets/reveal`, {
        method: "POST",
        body: JSON.stringify({ characterName }),
      }),
      `已打开“${characterName}”的场景服装文件夹`,
    );
  };

  const revealStoryboardShot = async (
    shot: StoryboardShot,
    frameIndex?: number,
    referenceKind?: StoryboardReferenceKind,
  ) => {
    const query = referenceKind
      ? storyboardDeliveryQuery(referenceKind, frameIndex)
      : frameIndex == null
        ? ""
        : `?frame=${frameIndex}`;
    const label = referenceKind
      ? manualStoryboardOptions.find((option) => option.kind === referenceKind)?.label
        ?? shotVisualReferenceLabel(shot)
      : shotVisualReferenceLabel(shot);
    await runAction(
      `reveal-storyboard-${shot.id}-${referenceKind ?? frameIndex ?? "main"}`,
      () =>
        api(`/api/storyboard-shots/${shot.id}/reveal${query}`, {
          method: "POST",
        }),
      `已在 Finder 中显示 ${formatEpisode(shot.episodeNumber)} · ${formatShot(shot.shotNumber)} ${label}`,
    );
  };

  const restoreStoryboardAsset = async (slot: StoryboardAssetSlot) => {
    await runAction(
      `asset-${slot.id}`,
      () =>
        api(`/api/storyboard-assets/${slot.id}/restore`, {
          method: "POST",
        }),
      `已恢复“${slot.entityName}”图片框`,
    );
  };

  const prepareStoryboards = async (
    shotIds?: string[],
    referenceKind?: StoryboardReferenceKind,
  ) => {
    if (!selectedProjectId) return;
    setBusy("storyboard-prepare");
    try {
      const result = await api<{
        status: string;
        message: string;
        count?: number;
        threadUrl?: string;
      }>("/api/storyboards/prepare", {
        method: "POST",
        body: JSON.stringify({
          projectId: selectedProjectId,
          episodeNumber: storyboardEpisode,
          scopeId: storyboardScopeId ?? undefined,
          shotIds,
          referenceKind,
        }),
      });
      await refresh();
      setToast({
        tone: [
          "prompt_ready",
          "codex_ready",
          "grsai_ready",
          "generating",
          "already_complete",
        ].includes(result.status)
          ? "ok"
          : "error",
        text: result.message,
      });
      if (result.threadUrl) {
        window.location.href = result.threadUrl;
      }
    } catch (error) {
      setToast({
        tone: "error",
        text: error instanceof Error ? error.message : "故事板准备失败",
      });
    } finally {
      setBusy(null);
    }
  };

  const uploadStoryboard = async (
    shot: StoryboardShot,
    file: File,
    referenceKind?: StoryboardReferenceKind,
  ) => {
    const body = new FormData();
    body.append("file", file);
    const label = referenceKind
      ? manualStoryboardOptions.find((option) => option.kind === referenceKind)?.label
        ?? shotVisualReferenceLabel(shot)
      : shotVisualReferenceLabel(shot);
    await runAction(
      `storyboard-shot-${shot.id}-${referenceKind ?? "current"}`,
      () =>
        api(`/api/storyboard-shots/${shot.id}/upload${referenceKind ? storyboardDeliveryQuery(referenceKind) : ""}`, {
          method: "POST",
          body,
        }),
      `${formatShot(shot.shotNumber)} ${label}已归档`,
    );
  };

  const skipStoryboard = async (shot: StoryboardShot) => {
    await runAction(
      `storyboard-shot-${shot.id}`,
      () =>
        api(`/api/storyboard-shots/${shot.id}/skip`, {
          method: "POST",
        }),
      `${formatShot(shot.shotNumber)} 已跳过，不再阻塞本集`,
    );
  };

  const regenerateStoryboard = async (shot: StoryboardShot) => {
    if (!selectedProjectId) return;
    const provider = shot.referenceKind === "line_art"
      ? "grsai"
      : shot.generationProvider ?? "codex";
    const key = `storyboard-regenerate-${shot.id}`;
    setBusy(key);
    try {
      await api(`/api/storyboard-shots/${shot.id}/regenerate`, {
        method: "POST",
      });
      const result = await api<{
        status: string;
        message: string;
        threadUrl?: string;
      }>("/api/storyboards/prepare", {
        method: "POST",
        body: JSON.stringify({
          projectId: selectedProjectId,
          episodeNumber: shot.episodeNumber,
          scopeId: shot.scopeId,
          shotIds: [shot.id],
          provider,
        }),
      });
      await refresh();
      setToast({ tone: "ok", text: result.message });
      if (result.threadUrl) window.location.assign(result.threadUrl);
    } catch (error) {
      await refresh();
      setToast({
        tone: "error",
        text: error instanceof Error ? error.message : "重新生成失败",
      });
    } finally {
      setBusy(null);
    }
  };

  const releaseStalledStoryboards = async () => {
    if (!selectedProjectId) return;
    await runAction(
      "storyboard-release-stalled",
      () =>
        api("/api/storyboards/release-stalled", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            scopeId: storyboardScopeId ?? undefined,
          }),
        }),
      "卡住的故事板任务已释放，可以重试、上传或跳过",
    );
  };

  const skipFailedStoryboards = async () => {
    if (!selectedProjectId) return;
    await runAction(
      "storyboard-skip-failed",
      () =>
        api("/api/storyboards/skip-failed", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            scopeId: storyboardScopeId ?? undefined,
          }),
        }),
      "失败项已跳过，不再阻塞本集",
    );
  };

  const generateStoryboardsWithGrsai = async (shotIds?: string[]) => {
    if (!selectedProjectId) return;
    await runAction(
      "storyboard-grsai",
      () =>
        api("/api/storyboards/prepare", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            scopeId: storyboardScopeId ?? undefined,
            shotIds,
            provider: "grsai",
          }),
        }),
      `已启动 GRS AI · gpt-image-2 备用生成${
        shotIds?.length ? `（${shotIds.length} 张）` : ""
      }`,
    );
  };

  const chooseManualStoryboard = async (
    referenceKind: "eight_panel" | "line_art",
    shotIds?: string[],
  ) => {
    if (!selectedProjectId) return;
    const labels = {
      eight_panel: "八宫格分镜图",
      line_art: "线稿故事板",
    } as const;
    const provider = "grsai";
    setBusy(`storyboard-choice-${referenceKind}`);
    try {
      const result = await api<{ status: string; message: string; threadUrl?: string }>(
        "/api/storyboards/prepare",
        {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            scopeId: storyboardScopeId ?? undefined,
            shotIds,
            referenceKind,
            provider,
          }),
        },
      );
      await refresh();
      setToast({ tone: "ok", text: result.message || `${labels[referenceKind]}已启动` });
      if (result.threadUrl) window.location.assign(result.threadUrl);
    } catch (error) {
      await refresh();
      setToast({ tone: "error", text: error instanceof Error ? error.message : `${labels[referenceKind]}启动失败` });
    } finally {
      setBusy(null);
    }
  };

  const detectEnsembleBlocking = async () => {
    if (!selectedProjectId) return;
    setBusy("ensemble-detect");
    try {
      const result = await api<{ units: DashboardData["ensembleBlockingUnits"] }>("/api/ensemble-blocking/detect", {
        method: "POST",
        body: JSON.stringify({ projectId: selectedProjectId, episodeNumber: storyboardEpisode, scopeId: storyboardScopeId ?? undefined }),
      });
      await refresh();
      setToast({ tone: "ok", text: result.units.length ? `已识别 ${result.units.length} 个同场景三人以上群像站位单元` : "本集没有需要自动触发的同场景三人群像" });
    } catch (error) { setToast({ tone: "error", text: error instanceof Error ? error.message : "群像站位检测失败" }); }
    finally { setBusy(null); }
  };

  const prepareEnsembleBlueprint = async (id: string) => {
    setBusy(`ensemble-prepare-${id}`);
    try {
      await api(`/api/ensemble-blocking/${id}/prepare`, { method: "POST", body: "{}" });
      await refresh();
      setToast({ tone: "ok", text: "已根据拆镜与线稿重建俯视蓝图和群像空间清单" });
    } catch (error) { setToast({ tone: "error", text: error instanceof Error ? error.message : "群像站位操作失败" }); }
    finally { setBusy(null); }
  };

  const runEnsembleOneClick = async (id: string) => {
    setBusy(`ensemble-run-${id}`);
    try {
      const result = await api<{ message: string }>(`/api/ensemble-blocking/${id}/run`, { method: "POST", body: "{}" });
      await refresh();
      setToast({ tone: "ok", text: result.message });
    } catch (error) { setToast({ tone: "error", text: error instanceof Error ? error.message : "群像参考图一键生成启动失败" }); }
    finally { setBusy(null); }
  };

  const runEpisodeEnsembleOneClick = async () => {
    if (!selectedProjectId) return;
    setBusy("ensemble-run-episode");
    try {
      const result = await api<{ message: string }>("/api/ensemble-blocking/run-episode", { method: "POST", body: JSON.stringify({ projectId: selectedProjectId, episodeNumber: storyboardEpisode, scopeId: storyboardScopeId ?? undefined }) });
      await refresh(); setToast({ tone: "ok", text: result.message });
    } catch (error) { setToast({ tone: "error", text: error instanceof Error ? error.message : "本集群像参考图启动失败" }); }
    finally { setBusy(null); }
  };

  const resumeEnsembleRun = async (id: string) => {
    setBusy(`ensemble-resume-${id}`);
    try { await api(`/api/ensemble-blocking/${id}/resume`, { method: "POST", body: "{}" }); await refresh(); setToast({ tone: "ok", text: "已恢复群像参考图自动化" }); }
    catch (error) { setToast({ tone: "error", text: error instanceof Error ? error.message : "恢复失败" }); }
    finally { setBusy(null); }
  };

  const sendStoryboardsToVideo = async (
    platform: Platform,
    shotIds?: string[],
    accountSelection: PlatformAccountId | "auto" =
      platform === "jimeng" ? jimengAccountId : xiaoyunqueAccountId,
  ) => {
    if (!selectedProjectId) return;
    const accountId: PlatformAccountId =
      platform === "xiaoyunque" && accountSelection === "auto"
        ? preferredXiaoyunqueAccount(data?.settings)
        : (accountSelection as PlatformAccountId);
    const target =
      platform === "jimeng"
        ? jimengAccountName(accountId, data?.settings)
        : xiaoyunqueAccountName(accountId, data?.settings);
    const selectedShotSet = new Set(shotIds ?? visibleStoryboardShots.map((shot) => shot.id));
    const hasEnsemblePackage = (data?.ensembleBlockingUnits ?? []).some((unit) => selectedShotSet.has(unit.shotId));
    if (hasEnsemblePackage && !window.confirm("请确认已核对人物资产、场景资产、音频、两张角色群像站位参考图和最终拆镜提示词。\n\n确认群像包并发送？")) return;
    const key = `send-video-${platform}-${
      `${accountId}-`
    }${shotIds?.[0] ?? "episode"}`;
    await runAction(
      key,
      () =>
        api("/api/storyboards/send-to-video", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            scopeId: storyboardScopeId ?? undefined,
            platform,
            jimengAccountId: accountId,
            xiaoyunqueAccountId: accountId,
            shotIds,
            confirmEnsembleBlocking: hasEnsemblePackage,
          }),
        }),
      shotIds?.length
        ? `${formatShot(
            visibleStoryboardShots.find((shot) => shot.id === shotIds[0])
              ?.shotNumber ?? 0,
          )} 已送入${target}，发送前审核通过后才会点击生成`
        : `${formatEpisode(storyboardEpisode)} 已整集送入${target}，系统会按并发自动补位`,
    );
  };

  const generateMissingAssets = async (
    slotIds?: string[],
    provider: "auto" | "grsai" = "auto",
  ) => {
    if (!selectedProjectId) return;
    const count = slotIds?.length ?? generatableStoryboardSlots.length;
    const isGrsai = provider === "grsai";
    const fallbackMessage = isGrsai
      ? `已交给 GRS AI · gpt-image-2 生成 ${count} 张资产图，完成后会自动回填`
      : `已交给本机 Codex 排队生成 ${count} 张资产图；如需使用 GRS AI，请选择“GRS生成”`;
    await runAction(
      slotIds?.length
        ? `${isGrsai ? "grsai" : "codex"}-asset-${slotIds[0]}`
        : `${isGrsai ? "grsai" : "codex"}-assets`,
      async () => {
        const selectedSlots = slotIds?.length
          ? allProjectStoryboardSlots.filter((slot) => slotIds.includes(slot.id))
          : generatableStoryboardSlots;
        const preproduction = selectedSlots.filter((slot) => slot.projectAssetVariantId || slot.costumeBoardId);
        if (preproduction.length) {
          const variantIds = preproduction.flatMap((slot) => slot.projectAssetVariantId ? [slot.projectAssetVariantId] : []);
          if (variantIds.length) {
            await api(`/api/projects/${selectedProjectId}/development-assets/generate`, {
              method: "POST",
              body: JSON.stringify({ variantIds, provider }),
            });
          }
          for (const slot of preproduction.filter((item) => item.costumeBoardId)) {
            const board = projectCostumeBoards.find((item) => item.id === slot.costumeBoardId);
            if (!board) continue;
            await api(`/api/project-asset-variants/${board.sourceVariantId}/costume-board`, {
              method: "POST",
              body: JSON.stringify({ sceneContext: board.sceneContext, occasion: board.occasion, provider }),
            });
          }
          const storyboardSlots = selectedSlots.filter((slot) => !slot.projectAssetVariantId && !slot.costumeBoardId);
          if (storyboardSlots.length) {
            await api("/api/storyboards/generate-assets", {
              method: "POST",
              body: JSON.stringify({
                projectId: selectedProjectId,
                episodeNumber: storyboardEpisode,
                scopeId: storyboardScopeId ?? undefined,
                slotIds: storyboardSlots.map((slot) => slot.id),
                provider,
              }),
            });
          }
          return { count: preproduction.length + storyboardSlots.length };
        }
        return api("/api/storyboards/generate-assets", {
          method: "POST",
          body: JSON.stringify({ projectId: selectedProjectId, episodeNumber: storyboardEpisode, scopeId: storyboardScopeId ?? undefined, slotIds, provider }),
        });
      },
      (result) =>
        result && typeof result === "object" && "message" in result && typeof result.message === "string"
          ? result.message
          : fallbackMessage,
    );
  };

  const regenerateStoryboardAssets = async (
    slots: StoryboardAssetSlot[],
  ) => {
    if (!selectedProjectId || !slots.length) return;
    const provider =
      slots.length === 1 && slots[0].generationProvider
        ? slots[0].generationProvider
        : "grsai";
    const key =
      slots.length === 1
        ? `asset-regenerate-${slots[0].id}`
        : "scene-assets-regenerate";
    await runAction(
      key,
      () =>
        api("/api/storyboards/regenerate-assets", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            scopeId: storyboardScopeId ?? undefined,
            slotIds: slots.map((slot) => slot.id),
            provider,
          }),
        }),
      slots.length === 1
        ? `已保留旧图，并重新生成“${slots[0].entityName}”`
        : `已保留旧图，并重新生成本集 ${slots.length} 张场景正反面`,
    );
  };

  const openStoryboardVersion = async (scopeId: string) => {
    const scope = projectStoryboardScopes.find((item) => item.id === scopeId);
    if (!scope) return;
    setStoryboardScopeId(scope.id);
    setStoryboardEpisode(scope.episodeNumber);
    if (!selectedProjectId) return;
    try {
      const result = await api<{ count: number }>(
        "/api/storyboards/inherit-assets",
        {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: scope.episodeNumber,
            scopeId: scope.id,
          }),
        },
      );
      if (result.count) await refresh();
    } catch (error) {
      setToast({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "跨集资产自动关联失败",
      });
    }
  };

  const startBatch = async () => {
    if (!selectedProjectId) return;
    await runAction(
      "batch",
      async () => {
        const batch = await api<Batch>("/api/batches", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            name: `${selectedProject?.name ?? "项目"} · ${new Date().toLocaleDateString("zh-CN")} 批次`,
          }),
        });
        await api(`/api/batches/${batch.id}/start`, { method: "POST" });
      },
      "批次已经开始，系统会持续补满空闲槽位",
    );
  };

  const toggleBatch = async () => {
    if (!activeBatch) return;
    const action = activeBatch.status === "running" ? "pause" : "resume";
    await runAction(
      "batch",
      () => api(`/api/batches/${activeBatch.id}/${action}`, { method: "POST" }),
      action === "pause" ? "批次已暂停" : "批次已恢复",
    );
  };

  if (!data) {
    return (
      <main className="loading-screen">
        <div className="brand-orbit"><Film size={24} /></div>
        <p>正在连接本地片场…</p>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark"><Film size={20} /></div>
          <div>
            <strong>片场引擎</strong>
            <span>DRAMA FLOW</span>
          </div>
        </div>

        <button
          type="button"
          className={`download-sidebar-entry knowledge-sidebar-entry ${activeSurface === "knowledge" ? "active" : ""}`}
          onClick={() => setActiveSurface("knowledge")}
        >
          <span><Database size={18} /></span>
          <span><strong>剧本资料库</strong><small>素材 → 案例 → 机制</small></span>
          <ArrowRight size={14} />
        </button>

        <button
          type="button"
          className={`download-sidebar-entry ${activeSurface === "builder" ? "active" : ""}`}
          onClick={() => setActiveSurface("builder")}
        >
          <span><BookOpen size={18} /></span>
          <span><strong>构建剧本</strong><small>原著 → 人物 → 五集写改</small></span>
          <ArrowRight size={14} />
        </button>

        <button
          type="button"
          className={`download-sidebar-entry task-center-sidebar-entry ${activeSurface === "tasks" ? "active" : ""}`}
          onClick={() => setActiveSurface("tasks")}
        >
          <span><CircleDot size={18} /></span>
          <span><strong>任务中心</strong><small>总控 · 飞书 · Codex</small></span>
          <ArrowRight size={14} />
        </button>

        <button className="new-project" onClick={() => setShowProject(true)}>
          <Plus size={17} /> 新建项目
        </button>

        <nav className="project-nav" aria-label="项目">
          <p className="nav-label">项目空间</p>
          {data.projects.map((project) => {
            const count = data.tasks.filter((task) => task.projectId === project.id && task.scopeKind !== "remake").length;
            const sceneDefinitionIds = new Set(data.projectAssetDefinitions
              .filter((definition) => definition.projectId === project.id && definition.kind === "scene" && definition.status !== "archived")
              .map((definition) => definition.id));
            const sceneCount = sceneDefinitionIds.size;
            const sceneImageCount = data.projectAssetVariants.filter((variant) =>
              sceneDefinitionIds.has(variant.assetId) && variant.status === "ready" && Boolean(variant.imagePath),
            ).length;
            return (
              <div key={project.id} className={`project-item-wrap ${!["knowledge", "builder", "tasks"].includes(activeSurface) && project.id === selectedProjectId ? "active" : ""}`}>
                <button
                  className="project-item"
                  onClick={() => {
                    setSelectedProjectId(project.id);
                    setActiveSurface("writing");
                    setProjectMenuId(null);
                  }}
                >
                  <span className="project-icon"><Layers3 size={16} /></span>
                  <span className="project-copy">
                    <strong>{project.name}</strong>
                    <small>{count} 个镜头任务{sceneCount ? ` · ${sceneCount} 场景 / ${sceneImageCount} 图` : ""}</small>
                  </span>
                </button>
                <button
                  type="button"
                  className="project-more"
                  aria-label={`打开${project.name}项目菜单`}
                  aria-expanded={projectMenuId === project.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    setProjectMenuId((current) => current === project.id ? null : project.id);
                  }}
                ><MoreHorizontal size={16} /></button>
                {projectMenuId === project.id && <div className="project-menu" onClick={(event) => event.stopPropagation()}>
                  <button type="button" className="danger" disabled={busy === `archive-project-${project.id}`} onClick={() => void archiveProject(project)}><Archive size={14} /> 归档项目</button>
                  <small>停止项目执行并从活动列表移除，保留本机文件</small>
                </div>}
              </div>
            );
          })}
          {!data.projects.length && (
            <div className="sidebar-empty">新建项目后，集数与镜头会出现在这里。</div>
          )}
        </nav>

        <div className="sidebar-bottom">
          <button className="side-action" onClick={() => setShowSettings(true)}>
            <Settings2 size={17} /> 系统设置
          </button>
          <div className="local-pill"><span /> 核心本机运行 · 外部分析按设置调用</div>
        </div>
      </aside>

      <section className="workspace">
        {!["knowledge", "builder"].includes(activeSurface) && <nav className="surface-switcher" aria-label="项目工作区">
          <button
            type="button"
            className={activeSurface === "tasks" ? "active" : ""}
            onClick={() => setActiveSurface("tasks")}
          >
            <CircleDot size={15} /> 任务中心
          </button>
          <button
            type="button"
            className={activeSurface === "writing" ? "active" : ""}
            onClick={() => setActiveSurface("writing")}
          >
            <Upload size={15} /> 剧本转分镜
          </button>
          <button
            type="button"
            className={activeSurface === "assets" ? "active" : ""}
            onClick={() => { setAssetLibraryTab("catalog"); setActiveSurface("assets"); }}
          >
            <ImagePlus size={15} /> 资产库
          </button>
          <button
            type="button"
            className={activeSurface === "production" ? "active" : ""}
            onClick={() => setActiveSurface("production")}
          >
            <Film size={15} /> 故事板与视频
          </button>
          <button
            type="button"
            className={activeSurface === "editing" ? "active" : ""}
            onClick={() => setActiveSurface("editing")}
          >
            <Scissors size={15} /> 自动剪辑
          </button>
        </nav>}
        {!["knowledge", "builder"].includes(activeSurface) && <header className="topbar">
          <div>
            <p className="eyebrow">
              {activeSurface === "writing"
                  ? "从成稿到分镜"
                : activeSurface === "tasks"
                  ? "全局总控"
                : activeSurface === "assets"
                  ? "全剧资产管理"
                : activeSurface === "production"
                  ? "视频素材调度台"
                  : "剪映自动剪辑台"}
            </p>
            <h1>{activeSurface === "tasks" ? "任务中心" : selectedProject?.name ?? "片场引擎"}</h1>
            {selectedProject && activeSurface === "writing" && (
              <div className="project-output-path">
                <Upload size={13} />
                <span>剧本流程：上传成稿 → 按集数归档 → 选择 15 / 30 秒拆镜 → 自动关联故事板与视频</span>
              </div>
            )}
            {selectedProject && activeSurface === "tasks" && (
              <div className="project-output-path">
                <CircleDot size={13} />
                <span>跨项目总控</span>
              </div>
            )}
            {selectedProject && activeSurface === "assets" && (
              <div className="project-output-path">
                <FolderOpen size={13} />
                <span title={`${selectedProject.rootPath}/资料库`}>
                  资产事实源：{selectedProject.rootPath}/资料库
                </span>
              </div>
            )}
          </div>
          {activeSurface === "production" && <div className="top-actions">
            <button
              className="secondary-button"
              disabled={!selectedProjectId}
              onClick={() => {
                setStoryboardImportStatus(null);
                setShowStoryboardImport(true);
              }}
            >
              <Layers3 size={17} /> 导入分镜提示词
            </button>
            <button
              className="secondary-button"
              disabled={!selectedProjectId || busy === "import"}
              onClick={() => importRef.current?.click()}
            >
              <FileSpreadsheet size={17} /> 导入清单
            </button>
            <input
              ref={importRef}
              className="hidden"
              type="file"
              accept=".csv,.xlsx,.json"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void importManifest(file);
                event.target.value = "";
              }}
            />
            <button
              className="primary-button"
              disabled={!selectedProjectId}
              onClick={() => setShowTask(true)}
            >
              <Plus size={17} /> 添加镜头
            </button>
          </div>}
        </header>}
        {selectedProject && !["tasks", "knowledge", "builder"].includes(activeSurface) && <ProjectVisualStyleBar
          key={`${selectedProject.id}-visual-style`}
          project={selectedProject}
          onSaved={() => void loadDashboard()}
          onToast={(tone, text) => setToast({ tone, text })}
        />}

        {activeSurface === "knowledge" ? (
          <ScriptKnowledgeWorkbench
            projects={data.projects}
            selectedProjectId={selectedProjectId}
            onToast={showLocalToast}
            renderSources={(openPairing) => <DownloadCenter onToast={showLocalToast} onOpenKnowledge={openPairing} />}
          />
        ) : activeSurface === "builder" ? (
          <ScriptBuilderWorkbench projects={data.projects} selectedProjectId={selectedProjectId} onSelectProject={setSelectedProjectId} />
        ) : activeSurface === "tasks" ? (
          <WorkCenter
            projects={data.projects}
            selectedProjectId={selectedProjectId}
            onToast={(tone, text) => setToast({ tone: tone === "success" ? "ok" : "error", text })}
          />
        ) : selectedProject ? (
          activeSurface === "writing" ? (
            projectStoryboardAutomationSettings ?
            <ScriptPipelineWorkbench
              key={selectedProject.id}
              project={selectedProject}
              usesOverseasWorkflow={selectedProjectUsesOverseasWorkflow}
              storyboardAutomationSettings={projectStoryboardAutomationSettings}
              storyboardShots={allProjectStoryboardShots}
              projectAssetPlan={projectAssetPlan}
              projectAssetDefinitions={projectAssetDefinitions}
              projectAssetVariants={projectAssetVariants}
              onOpenStoryboards={(episodeNumber) => {
                if (episodeNumber != null) setStoryboardEpisode(episodeNumber);
                setActiveSurface("production");
                window.setTimeout(
                  () => document.getElementById("storyboard-workbench")?.scrollIntoView({ behavior: "smooth", block: "start" }),
                  0,
                );
              }}
              onOpenAssetLibrary={() => {
                setAssetLibraryTab("generate");
                setActiveSurface("assets");
                window.setTimeout(
                  () => document.getElementById("asset-library-shell")?.scrollIntoView({ behavior: "smooth", block: "start" }),
                  0,
                );
              }}
              onToast={(tone, text) => setToast({ tone, text })}
            />
            : <p role="status">正在等待项目写作配置，请确认本地核心服务已更新。</p>
          ) : <>
            {activeSurface === "assets" && <div id="asset-library-shell" className="asset-library-shell">
              <nav className="asset-library-tabs" aria-label="资产库分区">
                <button type="button" className={assetLibraryTab === "catalog" ? "active" : ""} onClick={() => setAssetLibraryTab("catalog")}><Library size={14} /><span>全部资产</span><b>{projectAssetVariants.length}</b></button>
                <button type="button" className={assetLibraryTab === "generate" ? "active" : ""} onClick={() => setAssetLibraryTab("generate")}><Sparkles size={14} /><span>生成与清单</span></button>
                <button type="button" className={assetLibraryTab === "characters" ? "active" : ""} onClick={() => setAssetLibraryTab("characters")}><Users size={14} /><span>角色版本</span></button>
                <button type="button" className={assetLibraryTab === "scenes" ? "active" : ""} onClick={() => setAssetLibraryTab("scenes")}><ImagePlus size={14} /><span>场景版本</span></button>
              </nav>
              {assetLibraryTab === "catalog" && <ProjectAssetCatalogPanel
                project={selectedProject}
                definitions={projectAssetDefinitions}
                variants={projectAssetVariants}
                occurrences={projectAssetOccurrences}
                busy={busy}
                onGenerate={generateDevelopmentAssets}
                onUploadReference={uploadProjectAssetReference}
                onUploadImage={uploadProjectAssetVariantImage}
                onReveal={revealProjectAssetVariant}
              />}
              {assetLibraryTab === "generate" && (projectStoryboardAutomationSettings ? <ScriptPipelineWorkbench
                key={`${selectedProject.id}-asset-workspace`}
                view="assets"
                project={selectedProject}
                usesOverseasWorkflow={selectedProjectUsesOverseasWorkflow}
                storyboardAutomationSettings={projectStoryboardAutomationSettings}
                storyboardShots={projectStoryboardShots}
                projectAssetPlan={projectAssetPlan}
                projectAssetDefinitions={projectAssetDefinitions}
                projectAssetVariants={projectAssetVariants}
                onOpenStoryboards={(episodeNumber) => { if (episodeNumber != null) setStoryboardEpisode(episodeNumber); setActiveSurface("production"); }}
                onOpenAssetLibrary={() => setAssetLibraryTab("catalog")}
                onToast={(tone, text) => setToast({ tone, text })}
              /> : <p role="status">正在等待项目写作配置，请确认本地核心服务已更新。</p>)}
              {assetLibraryTab === "characters" && <CharacterAssetLibraryPanel key={selectedProject.id} project={selectedProject} />}
              {assetLibraryTab === "scenes" && <SceneAssetLibraryPanel project={selectedProject} />}
            </div>}

            {activeSurface === "production" && <>
            <section className="overview-grid">
              <article className="metric-card">
                <span className="metric-icon violet"><MonitorPlay size={19} /></span>
                <div><small>生成任务</small><strong>{currentProjectDeliveryTasks.length}</strong></div>
                <em>{projectEpisodes.length} 集</em>
              </article>
              <article className="metric-card">
                <span className="metric-icon cyan"><Sparkles size={19} /></span>
                <div><small>正在生成</small><strong>{active}</strong></div>
                <em>双平台合计</em>
              </article>
              <article className="metric-card">
                <span className="metric-icon green"><Check size={19} /></span>
                <div><small>已下载</small><strong>{completed}</strong></div>
                <em>{currentProjectDeliveryTasks.length ? Math.round((completed / currentProjectDeliveryTasks.length) * 100) : 0}% 完成</em>
              </article>
              <button
                type="button"
                className="metric-card metric-card-action"
                aria-label={`查看 ${pausedFailureCount} 个连续失败三次以上的暂停任务`}
                onClick={() => document.getElementById("failure-task-list")?.scrollIntoView({ behavior: "smooth", block: "start" })}
              >
                <span className="metric-icon amber"><AlertTriangle size={19} /></span>
                <div><small>需要处理</small><strong>{pausedFailureCount}</strong></div>
                <em>失败 ≥3 次</em>
              </button>
            </section>
            </>}

            {activeSurface === "editing" && <>
            {selectedProject && <AutoEditWorkflow
              key={selectedProject.id}
              projectId={selectedProject.id}
              projectName={selectedProject.name}
              availableEpisodeNumbers={[...new Set(currentProjectDeliveryTasks
                .filter((task) => Boolean(task.outputPath))
                .map((task) => task.episodeNumber))].sort((left, right) => left - right)}
              videoOutputRoot={selectedProject.videoOutputRoot}
              draftRoot={projectRoughCutSettings?.draftRoot ?? ""}
              onProjectSettingsSaved={() => void loadDashboard()}
              onToast={(tone, text) => setToast({ tone, text })}
            />}
            </>}

            {activeSurface === "production" && <>
            <section className="storyboard-panel" id="storyboard-workbench">
              <div className="storyboard-head">
                <div>
                  <p className="eyebrow">导演视觉参考</p>
                  <h2>分镜视觉参考</h2>
                  <div className="storyboard-meta-row" aria-label="当前版本与输出规格">
                    <span>{episodeUsesCharacterStaging ? "Seedance 2.5" : "Seedance 2.0"}</span>
                    <span>{visibleStoryboardShots.length} Shot</span>
                    <span>3 种参考模式</span>
                    <span
                      className="source-status"
                      title={selectedStoryboardScope?.kind === "remake" &&
                        (selectedStoryboardScope.preview as { directStoryboardImport?: boolean }).directStoryboardImport
                          ? `${storyboardVersionLabel(selectedStoryboardScope)} · 已替换当前拆镜`
                          : visibleStoryboardLineage?.lineageStatus === "verified"
                            ? `批准剧本 v${visibleStoryboardLineage.sourceArtifactVersion} → 拆镜 v${visibleStoryboardLineage.breakdownArtifactVersion}`
                            : "手动导入"}
                    >
                      {selectedStoryboardScope?.kind === "remake" &&
                      (selectedStoryboardScope.preview as { directStoryboardImport?: boolean }).directStoryboardImport
                        ? "当前拆镜"
                        : visibleStoryboardLineage?.lineageStatus === "verified"
                          ? "来源已锁定"
                          : "手动导入"}
                    </span>
                  </div>
                </div>
                <div className="storyboard-actions">
                  <label className="select-field">
                    <select
                      value={storyboardScopeId ?? ""}
                      onChange={(event) =>
                        void openStoryboardVersion(event.target.value)
                      }
                    >
                      {storyboardVersionOptions.map((scope) => (
                        <option value={scope.id} key={scope.id}>
                          {storyboardVersionLabel(scope)}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={14} />
                  </label>
                  <button
                    className="secondary-button"
                    onClick={() => {
                      setStoryboardImportStatus(null);
                      setShowStoryboardImport(true);
                    }}
                  >
                    <FileSpreadsheet size={16} /> 替换当前拆镜
                  </button>
                  {(storyboardProgress.queued > 0 ||
                    storyboardProgress.activeShot) && (
                    <button
                      className="secondary-button danger-button"
                      disabled={busy === "storyboard-release-stalled"}
                      onClick={() => void releaseStalledStoryboards()}
                    >
                      <XCircle size={16} />
                      释放卡住任务
                    </button>
                  )}
                </div>
              </div>

              {showLegacyProductionAssetPanel && selectedProjectUsesOverseasWorkflow && <section id="project-asset-library" className="development-asset-panel" aria-label="中文开发稿资产预生产">
                <div className="development-asset-head">
                  <div>
                    <p className="eyebrow">全文抽取 · 资产库第一页</p>
                    <strong>全剧项目资产库</strong>
                    <small>第一屏先确认全剧人物、场景、道具、工种群像的数量与名称；然后生产主角头像母版和多套场景服装。</small>
                  </div>
                  <span className={projectAssetPlan?.status === "asset_library_ready" ? "asset-ready" : "asset-blocked"}>
                    {projectAssetPlan?.status === "asset_library_ready" ? "资产库就绪" : projectAssetPlan ? "已有定义 · 图片待生成" : "尚未建立计划"}
                  </span>
                </div>
                <div className="development-asset-controls">
                  <input
                    value={developmentScriptPath}
                    onChange={(event) => setDevelopmentScriptPath(event.target.value)}
                    placeholder="中文开发稿绝对路径"
                    aria-label="中文开发稿绝对路径"
                  />
                  <button type="button" className="secondary-button" disabled={!developmentScriptPath.trim() || busy === "development-assets-preview"} onClick={() => void previewDevelopmentAssets()}>
                    {busy === "development-assets-preview" ? <LoaderCircle className="spin" size={14} /> : <FileText size={14} />}
                    只读预览
                  </button>
                  <button type="button" className="primary-button" disabled={!developmentAssetPreview || busy === "development-assets-apply"} onClick={() => void applyDevelopmentAssets()}>
                    {busy === "development-assets-apply" ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}
                    确认并应用
                  </button>
                  <button type="button" className="secondary-button" disabled={!projectAssetPlan || busy === "development-assets-generate"} onClick={() => void generateDevelopmentAssets()}>
                    {busy === "development-assets-generate" ? <LoaderCircle className="spin" size={14} /> : <Sparkles size={14} />}
                    生成可用资产
                  </button>
                </div>
                {developmentAssetPreview && (
                  <div className="development-asset-summary">
                    <span>{developmentAssetPreview.summary.episodeCount} 集</span>
                    <span>{developmentAssetPreview.summary.individualCount} 个单人</span>
                    <span>{developmentAssetPreview.summary.ensembleCount} 组职业群像</span>
                    <span>{developmentAssetPreview.summary.crowdCount} 组群众</span>
                    <span>{developmentAssetPreview.summary.sceneCount} 个场景</span>
                    <span>{developmentAssetPreview.summary.propCount} 个道具</span>
                    <small>共 {developmentAssetPreview.summary.assetCount} 个定义、{developmentAssetPreview.summary.variantCount} 个变体；需 {developmentAssetPreview.summary.requiredReferenceCount} 张核心年龄参考图。</small>
                  </div>
                )}
                {projectAssetPlan && (
                  <>
                    <div className="development-asset-summary">
                      <span>{projectAssetPlan.summary.episodeCount} 集已回填</span>
                      <span>{projectAssetPlan.summary.assetCount} 项资产</span>
                      <span>{projectAssetPlan.summary.variantCount} 个变体</span>
                      <span>图片就绪 {projectAssetPlan.summary.readyCount}/{projectAssetPlan.summary.variantCount}</span>
                      <span>{projectAssetDefinitions.filter((item) => item.kind === "character_ensemble").length} 组同工种群像</span>
                    </div>
                    <div className="project-asset-name-groups">
                      {(["character_individual", "character_ensemble", "crowd", "scene", "prop"] as const).map((kind) => {
                        const items = projectAssetDefinitions.filter((item) => item.kind === kind);
                        const label = kind === "character_individual" ? "全剧具名人物" : kind === "character_ensemble" ? "工种/身份群像" : kind === "crowd" ? "普通群众" : kind === "scene" ? "全剧场景" : "全剧道具";
                        return <div key={kind}><strong>{label} · {items.length}</strong><p>{items.length ? items.map((item) => item.canonicalName).join("、") : "本轮全文未提取到此类资产"}</p></div>;
                      })}
                    </div>
                  </>
                )}
                {projectAssetPlan && <PrincipalCharacterAssetStudio
                  definitions={projectAssetDefinitions}
                  variants={projectAssetVariants}
                  occurrences={projectAssetOccurrences}
                  busy={busy}
                  onGenerate={generateDevelopmentAssets}
                  onUploadReference={uploadProjectAssetReference}
                  onUploadImage={uploadProjectAssetVariantImage}
                  onReveal={revealProjectAssetVariant}
                  onOpenWardrobeFolder={revealWardrobeFolder}
                />}
                {projectAssetPlan && (
                  <div className="project-asset-production-groups">
                    {(["character_individual", "character_ensemble", "crowd", "scene", "prop"] as const).map((kind) => {
                      const definitions = projectAssetDefinitions.filter((item) => item.kind === kind &&
                        !(kind === "character_individual" && projectAssetDefinitionIsPrincipal(item, projectAssetOccurrences)));
                      const variants = projectAssetVariants.filter((variant) => definitions.some((item) => item.id === variant.assetId));
                      if (!variants.length) return null;
                      const kindLabel = kind === "character_individual" ? "其他具名人物" : kind === "character_ensemble" ? "工种/身份群像" : kind === "crowd" ? "普通群众" : kind === "scene" ? "场景" : "道具";
                      return <details key={kind} open={kind === "character_individual"} className="project-asset-production-section">
                        <summary><span>{kindLabel}</span><small>{variants.length} 个可生产槽</small></summary>
                        <div className="project-asset-slot-grid">
                          {variants.map((variant) => {
                            const definition = definitions.find((item) => item.id === variant.assetId)!;
                            const occurrences = projectAssetOccurrences.filter((item) => item.variantId === variant.id);
                            const episodes = [...new Set(occurrences.map((item) => item.episodeNumber))].sort((left, right) => left - right);
                            const identityVariants = projectAssetVariants.filter((candidate) => candidate.assetId === variant.assetId && candidate.variantType === "identity");
                            const identity = variant.variantType === "look" ? matchingIdentityVariant(variant, identityVariants) : null;
                            const requiresIdentityReference = variant.variantType === "identity";
                            const generationBusy = busy === `development-asset-generate-${variant.id}`;
                            const uploadBusy = busy === `project-asset-upload-${variant.id}`;
                            const referenceBusy = busy === `project-asset-reference-${variant.id}`;
                            const generationBlocked = variant.variantType === "look" && !identity?.referencePath && !identity?.imagePath;
                            return <article key={variant.id} id={`project-asset-${variant.id}`} className={`project-asset-slot status-${variant.status}`}>
                              <div className="project-asset-slot-preview">
                                {variant.status === "ready" && variant.sourceSlotId
                                  ? <>
                                    <img src={`${API}/api/storyboard-assets/${variant.sourceSlotId}/file?v=${variant.checksum ?? variant.updatedAt}`} alt={`${definition.canonicalName} ${variant.label}`} />
                                    <button
                                      type="button"
                                      className="asset-folder-button"
                                      title={`在 Finder 中显示“${definition.canonicalName} · ${variant.label}”`}
                                      aria-label={`打开${definition.canonicalName}${variant.label}所在文件夹`}
                                      disabled={busy === `reveal-project-asset-${variant.id}`}
                                      onClick={() => void revealProjectAssetVariant(variant, definition.canonicalName)}
                                    >
                                      <FolderOpen size={14} />
                                    </button>
                                  </>
                                  : <div><ImagePlus size={23} /><span>等待资产图</span></div>}
                              </div>
                              <div className="project-asset-slot-body">
                                <header>
                                  <div><strong>{definition.canonicalName}</strong><small>{variant.variantCode} · {variant.label}</small></div>
                                  <span>{projectAssetStatusName[variant.status]}</span>
                                </header>
                                <p>{variant.description}</p>
                                {definition.groupProfile && <small className="project-asset-profile">{definition.groupProfile.memberCount} 人 · {definition.groupProfile.sharedPalette.join(" / ")} · 同色系微差异、不同脸型发型体型</small>}
                                <small className="project-asset-occurrence">{episodes.length ? `使用：EP${episodes.map((episode) => String(episode).padStart(2, "0")).join("、EP")}` : "尚未绑定集数"}</small>
                                {requiresIdentityReference && <label className={`asset-slot-reference ${variant.referencePath || variant.imagePath ? "reference-ready" : "reference-needed"}`}>
                                  {referenceBusy ? <LoaderCircle className="spin" size={13} /> : <ShieldCheck size={13} />}
                                  {variant.referencePath ? "更换头像参考" : "上传头像参考"}
                                  <input type="file" accept="image/*" disabled={referenceBusy} onChange={(event) => {
                                    const file = event.target.files?.[0];
                                    if (file) void uploadProjectAssetReference(variant.id, file);
                                    event.target.value = "";
                                  }} />
                                </label>}
                                <div className="project-asset-slot-actions">
                                  <label className={`secondary-button ${uploadBusy ? "disabled" : ""}`}>
                                    {uploadBusy ? <LoaderCircle className="spin" size={13} /> : <Upload size={13} />} 单独上传
                                    <input type="file" accept="image/*" disabled={uploadBusy} onChange={(event) => {
                                      const file = event.target.files?.[0];
                                      if (file) void uploadProjectAssetVariantImage(variant, file);
                                      event.target.value = "";
                                    }} />
                                  </label>
                                  <button type="button" className="primary-button" title={generationBlocked ? "先生成或上传该年龄阶段的头像母版" : undefined} disabled={generationBusy || variant.status === "generating" || generationBlocked || !variant.sourceSlotId} onClick={() => void generateDevelopmentAssets([variant.id])}>
                                    {generationBusy || variant.status === "generating" ? <LoaderCircle className="spin" size={13} /> : <Sparkles size={13} />}
                                    {variant.status === "ready" || variant.status === "validation_failed" ? "单独重生成" : "单独生成"}
                                  </button>
                                </div>
                              </div>
                            </article>;
                          })}
                        </div>
                      </details>;
                    })}
                  </div>
                )}
              </section>}

              {visibleStoryboardShots.length ? (
                <>
                  {(storyboardLineageBlocked || storyboardLineageMixed) && (
                    <div className="writing-blocker storyboard-lineage-banner">
                      <AlertTriangle size={17} />
                      <div>
                        <strong>已阻止旧版本继续生成</strong>
                        <p>
                          {storyboardLineageMixed
                            ? "本集 shot 混用了不同剧本或拆镜版本，请从当前批准版重新生成。"
                            : visibleStoryboardLineage?.lineageError ??
                              "批准剧本已更新，旧拆镜、提示词和资产提取已冻结。"}
                        </p>
                      </div>
                    </div>
                  )}
                  <div className="video-delivery-bar">
                    <div>
                      <strong>生成视频</strong>
                      <small>已完成 {generatedStoryboardShots.length}/{visibleStoryboardShots.length} Shot</small>
                    </div>
                    <div className="video-delivery-actions">
                      <label className="xiaoyunque-account-picker">
                        <span>即梦账号</span>
                        <select
                          value={jimengAccountId}
                          onChange={(event) =>
                            setJimengAccountId(
                              event.target.value as JimengAccountId,
                            )
                          }
                        >
                          <option value="account1">账号1</option>
                          <option value="account2" disabled={!jimengAccount2Enabled}>
                            苏打{jimengAccount2Enabled ? "" : " · 8月9日13:00启用"}
                          </option>
                        </select>
                      </label>
                      <button
                        type="button"
                        className="send-jimeng-button"
                        disabled={
                          !generatedStoryboardShots.length ||
                          busy === `send-video-jimeng-${jimengAccountId}-episode`
                        }
                        onClick={() => void sendStoryboardsToVideo("jimeng")}
                      >
                        {busy === `send-video-jimeng-${jimengAccountId}-episode` ? (
                          <LoaderCircle className="spin" size={15} />
                        ) : (
                          <Send size={15} />
                        )}
                        整集发{jimengAccountName(jimengAccountId, data.settings)}（{generatedStoryboardShots.length}）
                      </button>
                      <label className="xiaoyunque-account-picker">
                        <span>发送账号</span>
                        <select
                          value={xiaoyunqueAccountId}
                          onChange={(event) =>
                            setXiaoyunqueAccountId(
                              event.target.value as XiaoyunqueAccountSelection,
                            )
                          }
                        >
                          <option value="auto">
                            自动 · 优先
                            {xiaoyunqueAccountName(
                              resolvedXiaoyunqueAccountId,
                              data.settings,
                            )}
                          </option>
                          <option value="account1">
                            {xiaoyunqueAccountName("account1", data.settings)}
                          </option>
                          <option value="account2">
                            {xiaoyunqueAccountName("account2", data.settings)}
                          </option>
                        </select>
                      </label>
                      <button
                        type="button"
                        className="send-xiaoyunque-button"
                        disabled={
                          !generatedStoryboardShots.length ||
                          busy ===
                            `send-video-xiaoyunque-${resolvedXiaoyunqueAccountId}-episode`
                        }
                        onClick={() =>
                          void sendStoryboardsToVideo("xiaoyunque")
                        }
                      >
                        {busy ===
                        `send-video-xiaoyunque-${resolvedXiaoyunqueAccountId}-episode` ? (
                          <LoaderCircle className="spin" size={15} />
                        ) : (
                          <Send size={15} />
                        )}
                        整集发{xiaoyunqueAccountName(resolvedXiaoyunqueAccountId, data.settings)}
                        （{generatedStoryboardShots.length}）
                      </button>
                    </div>
                  </div>
                  <section
                    className={`storyboard-progress ${
                      storyboardProgress.isRunning ? "is-running" : ""
                    }`}
                  >
                    <div className="storyboard-progress-head">
                      <div>
                        <span>
                          {storyboardProgress.isRunning
                            ? `${episodeVisualReferenceLabel}正在生成`
                            : storyboardProgress.failed > 0
                              ? `${storyboardProgress.failed} 个生成失败`
                            : storyboardProgress.completed ===
                                storyboardProgress.total
                              ? "本集生成已结束"
                              : `${episodeVisualReferenceLabel}生成进度`}
                        </span>
                        <strong>
                          {storyboardProgress.percent}%
                          <small>
                            {storyboardProgress.finished}/
                            {storyboardProgress.total} 已处理
                          </small>
                        </strong>
                      </div>
                      {storyboardProgress.activeShot ? (
                        <p>
                          <LoaderCircle className="spin" size={15} />
                          当前：
                          {formatShot(
                            storyboardProgress.activeShot.shotNumber,
                          )}
                          ·{" "}
                          {storyboardProgress.activeShot.generationProvider === "grsai"
                            ? `GRS AI 生成 ${storyboardProgress.activeShot.generationProgress}%`
                            : storyboardStatusMeta[storyboardProgress.activeShot.status]}
                        </p>
                      ) : (
                        <p>
                          <CircleDot size={15} />
                          {storyboardProgress.queued
                            ? `待发送 ${storyboardProgress.queued} 张；不会阻塞其他任务`
                            : "当前没有运行中的故事板任务；失败项不会卡住队列"}
                        </p>
                      )}
                    </div>
                    <div className="storyboard-progress-track">
                      <span
                        style={{
                          width: `${storyboardProgress.percent}%`,
                        }}
                      />
                    </div>
                    <div className="storyboard-progress-stats">
                      <span>
                        <i className="progress-dot working" />
                        生成中 {storyboardProgress.activeShot ? 1 : 0}
                      </span>
                      <span>
                        <i className="progress-dot queued" />
                        排队 {storyboardProgress.queued}
                      </span>
                      <span>
                        <i className="progress-dot success" />
                        成功 {storyboardProgress.generated}
                      </span>
                      <span>
                        <i className="progress-dot failed" />
                        失败 {storyboardProgress.failed}
                      </span>
                      <span>
                        <i className="progress-dot skipped" />
                        跳过 {storyboardProgress.skipped}
                      </span>
                      {storyboardProgress.failed > 0 && (
                        <button
                          type="button"
                          className="progress-skip-button"
                          disabled={busy === "storyboard-skip-failed"}
                          onClick={() => void skipFailedStoryboards()}
                        >
                          跳过全部失败项
                        </button>
                      )}
                    </div>
                  </section>
                  <section className="wardrobe-plan-panel" aria-label="全季角色造型规划">
                    <div>
                      <p className="eyebrow">全季服装连续性</p>
                      <strong>
                        {projectWardrobePlan?.status === "ready"
                          ? "造型计划已生效"
                          : "造型计划等待重建"}
                      </strong>
                      <small>
                        {projectCharacterIdentities.length} 个角色 · {projectCharacterLooks.length} 套完整造型 · {projectWardrobeAssignments.length} 个 Shot 绑定
                      </small>
                      {wardrobePreview && (
                        <small>
                          只读差异：将新增 {wardrobePreview.newLookRequirements.length} 套、更新 {wardrobePreview.changedBindingCount} 个绑定；
                          现有图片 {wardrobePreview.assetAudit.existingImageSlotCount} 张，缺失文件 {wardrobePreview.assetAudit.missingFileCount} 张
                        </small>
                      )}
                    </div>
                    <div className="wardrobe-plan-stats">
                      <span>
                        待生成 {projectCharacterLooks.filter((look) => look.status !== "ready").length}
                      </span>
                      <span>
                        已锁定 {projectWardrobeAssignments.filter((assignment) => assignment.locked).length}
                      </span>
                      <button
                        type="button"
                        disabled={
                          busy === "wardrobe-plan-rebuild" ||
                          Boolean(wardrobePreview?.assetAudit.missingFileCount)
                        }
                        title={wardrobePreview?.assetAudit.missingFileCount
                          ? "只读资产核验发现本地文件缺失，修复前不会应用规划"
                          : "应用上方只读差异并启用自动发送门禁"}
                        onClick={() => void rebuildWardrobePlan()}
                      >
                        {busy === "wardrobe-plan-rebuild" ? (
                          <LoaderCircle className="spin" size={13} />
                        ) : (
                          <RefreshCw size={13} />
                        )}
                        {projectWardrobePlan ? "重建全季造型规划" : "确认并应用造型规划"}
                      </button>
                    </div>
                  </section>
                  <div className="asset-section-head">
                    <div>
                      <strong>本集资产参考框</strong>
                      <small>
                        空框保留＝先生成资产；上传＝直接调用；删除＝不再参与故事板
                      </small>
                    </div>
                    <div className="asset-section-summary">
                      <span>
                        {
                          visibleStoryboardSlots.filter(
                            (slot) =>
                              [
                                "needs_generation",
                                "generating",
                                "generation_failed",
                              ].includes(slot.state),
                          ).length
                        }{" "}
                        个待补图
                      </span>
                      <button
                        type="button"
                        className="asset-fill-codex-button"
                        disabled={
                          !regeneratableSceneSlots.length ||
                          busy === "scene-assets-regenerate"
                        }
                        onClick={() =>
                          void regenerateStoryboardAssets(
                            regeneratableSceneSlots,
                          )
                        }
                      >
                        {busy === "scene-assets-regenerate" ? (
                          <LoaderCircle className="spin" size={13} />
                        ) : (
                          <RefreshCw size={13} />
                        )}
                        重做本集场景（{regeneratableSceneSlots.length}）
                      </button>
                      <button
                        type="button"
                        className="asset-fill-grsai-button"
                        disabled={
                          !generatableStoryboardSlots.length ||
                          busy === "grsai-assets"
                        }
                        onClick={() =>
                          void generateMissingAssets(undefined, "grsai")
                        }
                      >
                        {busy === "grsai-assets" ||
                        generatingGrsaiAssetSlots.length ? (
                          <LoaderCircle className="spin" size={13} />
                        ) : (
                          <Sparkles size={13} />
                        )}
                        {generatableStoryboardSlots.length
                          ? `一键 GRS 补齐（${generatableStoryboardSlots.length}）`
                          : generatingGrsaiAssetSlots.length
                            ? `GRS 生成中（${generatingGrsaiAssetSlots.length}）`
                            : "本集已补齐"}
                      </button>
                    </div>
                  </div>
                  <div className="asset-slot-grid">
                    {visibleStoryboardSlots.map((slot) => (
                      <article
                        className={`asset-slot asset-${slot.state}`}
                        key={slot.id}
                      >
                        <div className="asset-preview">
                          {slot.imagePath ? (
                            <img
                              src={`${API}/api/storyboard-assets/${slot.id}/file?v=${encodeURIComponent(
                                slot.updatedAt,
                              )}`}
                              alt={`${slot.entityName}参考图`}
                            />
                          ) : (
                            <>
                              {slot.state === "generating" ? (
                                <LoaderCircle className="spin" size={22} />
                              ) : slot.state === "generation_failed" ? (
                                <AlertTriangle size={22} />
                              ) : (
                                <ImagePlus size={22} />
                              )}
                              <span>
                                {slot.state === "generating"
                                  ? slot.inheritedFromEpisode
                                    ? `等待 ${formatEpisode(slot.inheritedFromEpisode)} 成图`
                                    : slot.generationProvider === "grsai"
                                    ? `GRS AI 生成中 ${slot.generationProgress}%`
                                    : "Codex 生成中"
                                  : slot.state === "generation_failed"
                                    ? "上次生成失败"
                                    : "保留空框"}
                              </span>
                              <small>
                                {slot.state === "generating"
                                  ? slot.inheritedFromEpisode
                                    ? "前序集完成后自动回填，不会重复提交"
                                    : "完成后自动回填"
                                  : slot.kind === "prop"
                                  ? "将生成 16:9 灰底三视图"
                                  : slot.kind === "scene"
                                    ? "将生成 16:9 无人物空镜"
                                    : slot.kind === "animal"
                                      ? "将生成真实物种动物资产"
                                      : "将先生成人物资产"}
                              </small>
                            </>
                          )}
                          {slot.imagePath && (
                            <button
                              type="button"
                              className="asset-folder-button"
                              title={`在 Finder 中显示“${slot.entityName}”`}
                              aria-label={`打开${slot.entityName}所在文件夹`}
                              disabled={busy === `reveal-asset-${slot.id}`}
                              onClick={() =>
                                void revealStoryboardAsset(slot)
                              }
                            >
                              <FolderOpen size={14} />
                            </button>
                          )}
                          {slot.kind === "character" && (() => {
                            const currentVariantId = slot.boundProjectAssetVariantId ?? slot.projectAssetVariantId;
                            const definition = projectAssetDefinitionForStoryboardSlot(slot);
                            const hasOtherWardrobeCards = Boolean(definition) && projectAssetVariants.some((variant) =>
                              variant.assetId === definition!.id &&
                              variant.variantType === "look" &&
                              variant.status === "ready" &&
                              Boolean(variant.imagePath) &&
                              variant.id !== currentVariantId,
                            );
                            return hasOtherWardrobeCards ? <button
                              type="button"
                              className={`asset-wardrobe-button ${slot.imagePath ? "beside-folder" : ""}`}
                              title={`从资产库选择“${slot.entityName}”的其他服装卡`}
                              aria-label={`为${slot.entityName}手动选择服装卡`}
                              onClick={() => setWardrobePickerSlotId(slot.id)}
                            >
                              <UserRound size={13} />
                            </button> : null;
                          })()}
                        </div>
                        <div className="asset-copy">
                          <span>{storyboardKindName[slot.kind]}</span>
                          <strong>{slot.entityName}</strong>
                          {slot.assetClass === "cohesive_ensemble" && (
                            <small className="wardrobe-look-badge">同工种群像 · 同色系服装 · 成员脸型/发型/体型各异</small>
                          )}
                          {slot.assetClass === "crowd" && (
                            <small className="wardrobe-look-badge">普通群众 · 服装允许异质化</small>
                          )}
                          {slot.kind === "character" && slot.lookCode && (
                            <small className="wardrobe-look-badge">
                              {slot.lookCode} · {slot.lookLabel ?? "完整造型"} · {slot.lookOccasion ?? "daily"}
                            </small>
                          )}
                          {slot.kind === "scene" && (
                            <small>
                              {isReverseSceneSlot(slot)
                                ? reverseSceneNeedsFront(slot)
                                  ? "反面机位 · 请先完成同名正面场景图"
                                  : "反面机位 · 强制使用正面图作唯一参考"
                                : "正面机位 · 完成后自动接续生成反面"}
                            </small>
                          )}
                          <small>
                            {slot.inheritedFromEpisode && slot.state === "generating"
                              ? `已预占 ${formatEpisode(slot.inheritedFromEpisode)} 的生成任务 · 可手动上传覆盖`
                              : slot.state === "inherited" && slot.inheritedFromEpisode
                                ? `自动沿用 ${formatEpisode(slot.inheritedFromEpisode)} · 可重新上传`
                              : slot.imagePath
                              ? slot.imagePath.split(/[\\/]/).at(-1)
                              : "尚未提供参考图"}
                          </small>
                          {slot.generationError && (
                            <small
                              className="asset-generation-error"
                              title={slot.generationError}
                            >
                              {slot.generationError}
                            </small>
                          )}
                        </div>
                        {slot.assetClass === "individual" && slot.projectAssetVariantId && (() => {
                          const occurrences = projectAssetOccurrences.filter((item) => item.variantId === slot.projectAssetVariantId);
                          const boards = projectCostumeBoards.filter((item) => item.sourceVariantId === slot.projectAssetVariantId);
                          const defaultContext = occurrences[0]
                            ? `${formatEpisode(occurrences[0].episodeNumber)} · ${occurrences[0].sceneKey}`
                            : `${formatEpisode(slot.episodeNumber)} · 剧情场景`;
                          const selectedContext = costumeSceneContexts[slot.projectAssetVariantId] || defaultContext;
                          return <div className="costume-picker">
                            <div className="costume-picker-head">
                              <span>剧情服装五选一</span>
                              <select value={selectedContext} onChange={(event) => setCostumeSceneContexts((current) => ({ ...current, [slot.projectAssetVariantId!]: event.target.value }))}>
                                {(occurrences.length ? occurrences : [{ episodeNumber: slot.episodeNumber, sceneKey: "剧情场景" }]).map((item) => {
                                  const value = `${formatEpisode(item.episodeNumber)} · ${item.sceneKey}`;
                                  return <option value={value} key={value}>{value}</option>;
                                })}
                              </select>
                              <button type="button" disabled={busy === `costume-board-${slot.projectAssetVariantId}`} onClick={() => void createCostumeBoard(slot)}>
                                {busy === `costume-board-${slot.projectAssetVariantId}` ? <LoaderCircle className="spin" size={12} /> : <Layers3 size={12} />}
                                生成5套
                              </button>
                            </div>
                            {boards.map((board) => <div className="costume-board" key={board.id}>
                              {board.imagePath ? <img src={`${API}/api/character-costume-boards/${board.id}/file?v=${encodeURIComponent(board.updatedAt)}`} alt={`${board.sceneContext}五套服装`} /> : <div className="costume-board-placeholder">
                                {board.status === "generating" ? <LoaderCircle className="spin" size={18} /> : <ImagePlus size={18} />}
                                <small>{board.status === "generating" ? "5套服装生成中" : "服装板等待生成"}</small>
                              </div>}
                              <small>{board.sceneContext}</small>
                              <div className="costume-number-buttons" aria-label="选择服装序号">
                                {[1, 2, 3, 4, 5].map((option) => <button
                                  type="button"
                                  key={option}
                                  className={board.selectedOption === option ? "selected" : ""}
                                  disabled={board.status !== "ready" || busy === `costume-select-${board.id}-${option}`}
                                  onClick={() => void selectCostumeOption(board.id, option)}
                                  title={`选择从左数第${option}套并自动生成新角色图`}
                                >{busy === `costume-select-${board.id}-${option}` ? <LoaderCircle className="spin" size={11} /> : option}</button>)}
                              </div>
                              {board.selectedVariantId && <small>已生成新造型：第{board.selectedOption}套；旧角色图保留</small>}
                            </div>)}
                          </div>;
                        })()}
                        <div
                          className={`asset-actions ${
                            [
                              "needs_generation",
                              "generation_failed",
                            ].includes(slot.state)
                              ? "has-generate"
                              : ""
                          }`}
                        >
                          <label>
                            <input
                              type="file"
                              accept="image/*"
                              disabled={busy === `asset-${slot.id}`}
                              onChange={(event) => {
                                const file = event.target.files?.[0];
                                if (file) {
                                  void uploadStoryboardAsset(slot, file);
                                }
                                event.target.value = "";
                              }}
                            />
                            {slot.state === "inherited"
                              ? "重新上传"
                              : slot.imagePath
                                ? "替换"
                                : "上传"}
                          </label>
                          {slot.imagePath && slot.state !== "generating" && (
                            <button
                              type="button"
                              className="grsai-mini-generate"
                              disabled={
                                busy === `asset-regenerate-${slot.id}` ||
                                reverseSceneNeedsFront(slot)
                              }
                              onClick={() =>
                                void regenerateStoryboardAssets([slot])
                              }
                            >
                              {busy === `asset-regenerate-${slot.id}` ? (
                                <LoaderCircle className="spin" size={12} />
                              ) : (
                                <RefreshCw size={12} />
                              )}
                              重新生成
                            </button>
                          )}
                          {[
                            "needs_generation",
                            "generation_failed",
                          ].includes(slot.state) && (
                            <>
                              <button
                                type="button"
                                className="codex-mini-generate"
                                disabled={
                                  busy === `codex-asset-${slot.id}` ||
                                  busy === `grsai-asset-${slot.id}` ||
                                  reverseSceneNeedsFront(slot)
                                }
                                onClick={() =>
                                  void generateMissingAssets([slot.id])
                                }
                              >
                                Codex生成
                              </button>
                              <button
                                type="button"
                                className="grsai-mini-generate"
                                disabled={
                                  busy === `codex-asset-${slot.id}` ||
                                  busy === `grsai-asset-${slot.id}` ||
                                  reverseSceneNeedsFront(slot)
                                }
                                onClick={() =>
                                  void generateMissingAssets(
                                    [slot.id],
                                    "grsai",
                                  )
                                }
                              >
                                GRS生成
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="asset-delete-button"
                            disabled={busy === `asset-${slot.id}`}
                            onClick={() => void deleteStoryboardAsset(slot)}
                          >
                            删除框
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                  {ignoredStoryboardSlots.length > 0 && (
                    <div className="ignored-assets">
                      <span>已删除的图片框：</span>
                      {ignoredStoryboardSlots.map((slot) => (
                        <button
                          key={slot.id}
                          onClick={() => void restoreStoryboardAsset(slot)}
                        >
                          恢复 {storyboardKindName[slot.kind]} · {slot.entityName}
                        </button>
                      ))}
                    </div>
                  )}
                  <section className="manual-storyboard-chooser episode-storyboard-workflow" aria-label="八宫格、角色站位图与线稿故事板">
                      <div>
                        <p className="eyebrow">视觉参考</p>
                        <h3>选择生成方式</h3>
                      </div>
                      <div className="episode-storyboard-actions">
                        <button
                          type="button"
                          className="manual-storyboard-option option-eight_panel"
                          disabled={!storyboardAssetsReady || !storyboardLineageReady || Boolean(storyboardProgress.activeShot) || busy === "storyboard-choice-eight_panel"}
                          onClick={() => void chooseManualStoryboard("eight_panel")}
                        >
                          {busy === "storyboard-choice-eight_panel" ? <LoaderCircle className="spin" size={17} /> : <Layers3 size={17} />}
                          <span><strong>八宫格分镜图</strong><small>{visibleStoryboardShots.length} Shot · 每段一张 4×2</small></span>
                        </button>
                        <button
                          type="button"
                          className="manual-storyboard-option option-character_staging"
                          disabled={!storyboardAssetsReady || !storyboardLineageReady || Boolean(storyboardProgress.activeShot) || busy === "ensemble-detect"}
                          onClick={() => void detectEnsembleBlocking()}
                        >
                          {busy === "ensemble-detect" ? <LoaderCircle className="spin" size={17} /> : <Users size={17} />}
                          <span><strong>群像站位保持</strong><small>同一 Shot 的同一物理场景·3人起自动触发</small></span>
                        </button>
                        <button
                          type="button"
                          className="manual-storyboard-option option-line_art"
                          disabled={!storyboardAssetsReady || !storyboardLineageReady || Boolean(storyboardProgress.activeShot) || busy === "storyboard-choice-line_art"}
                          onClick={() => void chooseManualStoryboard("line_art")}
                        >
                          {busy === "storyboard-choice-line_art" ? <LoaderCircle className="spin" size={17} /> : <PenLine size={17} />}
                          <span><strong>线稿故事板</strong><small>{visibleStoryboardShots.length} Shot · 每段一张九格</small></span>
                        </button>
                      </div>
                      {visibleEnsembleBlockingUnits.length > 0 && <div className="ensemble-blocking-grid" aria-label="群像站位保持场景卡">
                        <div className="ensemble-episode-action"><button type="button" className="primary-button" disabled={busy !== null} onClick={() => void runEpisodeEnsembleOneClick()}>{busy === "ensemble-run-episode" ? <LoaderCircle className="spin" size={15} /> : <Users size={15} />}一键生成本集全部群像参考图</button><small>Codex 后台最多并行两场，不占用浏览器；完成后自动回流标注俯视图和无字群像剧照。</small></div>
                        {visibleEnsembleBlockingUnits.map((unit) => <article className={`ensemble-blocking-card status-${unit.status}`} key={unit.id}>
                          <div className="ensemble-blocking-head"><div><strong>{formatShot(unit.shotNumber)} · {unit.sceneName}</strong><small>{unit.triggerCastCount} 个人物/动物同场·{unit.timeRange || "当前场景"}</small></div><span>{({ required: "待生成参考图", blueprint_ready: "站位规划已就绪", generating: "Codex 自动生成中", exported: "双图已回流", analyzed: "自动分析中", approved: "已批准", stale: "上游已变更" } as const)[unit.status]}</span></div>
                          <p>{unit.characterNames.map((name) => `${unit.characterCodes[name] ?? "C?"} ${name}`).join("、")}</p>
                          {unit.manifest && <div className="ensemble-blocking-source">
                            <small><strong>站位拆镜依据：</strong>{unit.manifest.sourceTimeRange ?? "shot首帧"} · {(unit.manifest.sourceSections ?? []).map((item) => `【${item.module}】`).join("+") || "旧版清单"}</small>
                            {(unit.manifest.warnings ?? []).map((warning) => <p className="ensemble-error" key={warning}>{warning}</p>)}
                            <details><summary>查看拆镜关联证据</summary>{(unit.manifest.sourceSections ?? []).map((item, index) => <p key={`${item.module}-${item.timeRange ?? index}`}><strong>{item.timeRange ? `${item.timeRange} ` : ""}【{item.module}】</strong>{item.excerpt}</p>)}</details>
                          </div>}
                          <div className="ensemble-blocking-previews">
                            {unit.packages.flatMap((item) => item.artifacts.filter((artifact) => artifact.role === "annotated_topdown" || artifact.role === "cinematic_still").map((artifact) => <a key={`${item.id}-${artifact.role}`} href={`${API}/api/ensemble-blocking/${unit.id}/file?kind=${artifact.role === "annotated_topdown" ? "annotated" : "cinematic"}&packageId=${item.id}`} target="_blank" rel="noreferrer"><img src={`${API}/api/ensemble-blocking/${unit.id}/file?kind=${artifact.role === "annotated_topdown" ? "annotated" : "cinematic"}&packageId=${item.id}`} alt={`${unit.sceneName}${artifact.role === "annotated_topdown" ? "俯视标注图" : "无字电影群像全景"}`} /></a>))}
                          </div>
                          {unit.automationRun && <div className="ensemble-run-state"><strong>{unit.automationRun.stage}</strong><span>{unit.automationRun.progress}%</span>{unit.automationRun.error && <p className="ensemble-error">{unit.automationRun.error}</p>}</div>}
                          {unit.analysis && <details><summary>空间关系报告</summary><p>{unit.analysis.globalStructure}</p>{unit.analysis.validationErrors.map((error) => <p className="ensemble-error" key={error}>{error}</p>)}</details>}
                          <div className="ensemble-blocking-actions">
                            <button type="button" disabled={busy !== null || unit.automationRun?.status === "running" || unit.automationRun?.status === "queued"} onClick={() => void runEnsembleOneClick(unit.id)}>一键生成场景图标记站位</button>
                            {unit.automationRun && (unit.automationRun.status === "needs_login" || unit.automationRun.status === "failed") && <button type="button" disabled={busy !== null} onClick={() => void resumeEnsembleRun(unit.id)}>从保留阶段恢复</button>}
                          </div>
                        </article>)}
                      </div>}
                      {visibleStoryboardShots.some(
                        (shot) =>
                          shot.referenceKind === "character_staging" ||
                          shot.referenceDeliveries.some(
                            (delivery) => delivery.kind === "character_staging",
                          ),
                      ) && <div className="episode-scene-plan" aria-label="本集角色站位图场景清单">
                        {episodeSceneGroups.map((scene, index) => {
                          const delivery = scene.representativeShot.referenceDeliveries.find(
                            (item) => item.kind === "character_staging",
                          );
                          const frames = delivery?.stagingFrames?.length
                            ? delivery.stagingFrames
                            : scene.representativeShot.referenceKind === "character_staging"
                              ? scene.representativeShot.stagingFrames
                              : [];
                          const frame = frames.find((item) => item.sceneName.includes(scene.name) || scene.name.includes(item.sceneName))
                            ?? frames[0];
                          return <article key={scene.key}>
                            <span>{String(index + 1).padStart(2, "0")}</span>
                            <div>
                              <strong>{scene.name}</strong>
                              <small>覆盖 SH{scene.shotNumbers.map((number) => String(number).padStart(2, "0")).join(" / SH")} · {scene.characterNames.length} 个角色/动物</small>
                            </div>
                            {frame?.outputPath ? <button
                              type="button"
                              className="storyboard-result-preview"
                              title={`${scene.name} · 在 Finder 中显示图片`}
                              onClick={() => void revealStoryboardShot(scene.representativeShot, frame.sceneIndex, "character_staging")}
                            >
                              <img src={`${API}/api/storyboard-shots/${scene.representativeShot.id}/file${storyboardDeliveryQuery("character_staging", frame.sceneIndex)}`} alt={`${scene.name}角色站位图`} />
                              <span className="storyboard-folder-indicator"><FolderOpen size={13} /></span>
                            </button> : <em>待制作 · 1 张</em>}
                          </article>;
                        })}
                      </div>}
                      {!storyboardAssetsReady && <p className="manual-storyboard-blocker"><AlertTriangle size={14} /> 资产未齐，视觉参考暂不可生成。</p>}
                    </section>
                  <div className="shot-board-list">
                    {visibleStoryboardShots.map((shot) => (
                      <article className={`shot-board-item ${shot.breakdownMode === "30s" ? "has-delivery-stack" : ""}`} key={shot.id}>
                        {shot.breakdownMode === "30s" ? (
                          <div className="storyboard-delivery-stack" aria-label={`${formatShot(shot.shotNumber)}独立故事板交付`}>
                            {manualStoryboardOptions.map((option) => {
                              const delivery = shot.referenceDeliveries.find(
                                (item) => item.kind === option.kind,
                              );
                              const isActive = shot.referenceKind === option.kind;
                              const deliveryStatus = isActive
                                ? shot.status
                                : delivery?.status;
                              const outputPath = delivery?.outputPath
                                ?? (isActive ? shot.outputPath : null);
                              const stagingFrames = (
                                delivery?.stagingFrames?.length
                                  ? delivery.stagingFrames
                                  : isActive
                                    ? shot.stagingFrames
                                    : []
                              ).filter((frame) => Boolean(frame.outputPath));
                              const previews = stagingFrames.length
                                ? stagingFrames
                                : outputPath
                                  ? [{
                                      sceneIndex: undefined,
                                      sceneName: option.label,
                                      outputPath,
                                    }]
                                  : [];
                              const isGenerating = isActive && [
                                "queued",
                                "generating",
                                "validating",
                              ].includes(shot.status);
                              return (
                                <section
                                  key={option.kind}
                                  className={`storyboard-delivery-module delivery-${option.kind} ${isActive ? "is-active" : ""}`}
                                >
                                  <div className="storyboard-delivery-head">
                                    <div>
                                      <strong>{option.label}</strong>
                                      <small>{option.description}</small>
                                    </div>
                                    <span className={`shot-state shot-${deliveryStatus ?? "ready"}`}>
                                      {deliveryStatus
                                        ? storyboardStatusMeta[deliveryStatus]
                                        : "未生成"}
                                    </span>
                                  </div>
                                  <div className="storyboard-delivery-body">
                                    {previews.length ? (
                                      <div className="storyboard-result-group">
                                        {previews.map((frame) => (
                                          <button
                                            key={`${shot.id}-${option.kind}-${frame.sceneIndex ?? "main"}`}
                                            type="button"
                                            className="storyboard-result-preview"
                                            title={`${frame.sceneName} · 在 Finder 中显示图片`}
                                            aria-label={`打开${formatEpisode(shot.episodeNumber)} ${formatShot(shot.shotNumber)} ${frame.sceneName}图片所在文件夹`}
                                            disabled={busy === `reveal-storyboard-${shot.id}-${option.kind}`}
                                            onClick={() => void revealStoryboardShot(shot, frame.sceneIndex, option.kind)}
                                          >
                                            <img
                                              src={`${API}/api/storyboard-shots/${shot.id}/file${storyboardDeliveryQuery(option.kind, frame.sceneIndex)}`}
                                              alt={`${formatShot(shot.shotNumber)} ${frame.sceneName}`}
                                            />
                                            <span className="storyboard-folder-indicator"><FolderOpen size={13} /></span>
                                          </button>
                                        ))}
                                      </div>
                                    ) : (
                                      <div
                                        className={`mini-line-art-grid ${isGenerating ? "is-generating" : ""}`}
                                        aria-hidden="true"
                                      >
                                        {Array.from({ length: option.placeholderCount }, (_, index) => <span key={index} />)}
                                      </div>
                                    )}
                                    <div className="storyboard-delivery-actions">
                                      <button
                                        type="button"
                                        disabled={!storyboardAssetsReady || !storyboardLineageReady || isGenerating || busy === `storyboard-choice-${option.kind}`}
                                        onClick={() => void chooseManualStoryboard(option.kind, [shot.id])}
                                      >
                                        {busy === `storyboard-choice-${option.kind}` || isGenerating ? <LoaderCircle className="spin" size={13} /> : <Sparkles size={13} />}
                                        {isGenerating
                                          ? shot.status === "queued" ? "GRS 排队中" : "GRS 生成中"
                                          : outputPath
                                            ? option.kind === "line_art" ? "GRS 重新生成" : "重新生成"
                                            : option.kind === "line_art" ? "GRS 生成线稿" : `生成${option.shortLabel}`}
                                      </button>
                                      <label>
                                        上传{option.shortLabel}
                                        <input
                                          type="file"
                                          accept="image/png,image/jpeg,image/webp"
                                          disabled={busy === `storyboard-shot-${shot.id}-${option.kind}`}
                                          onChange={(event) => {
                                            const file = event.target.files?.[0];
                                            if (file) void uploadStoryboard(shot, file, option.kind);
                                            event.currentTarget.value = "";
                                          }}
                                        />
                                      </label>
                                    </div>
                                  </div>
                                </section>
                              );
                            })}
                          </div>
                        ) : shot.outputPath ? (
                          <div className="storyboard-result-group">
                            {(shot.stagingFrames.length
                              ? shot.stagingFrames.filter((frame) => Boolean(frame.outputPath))
                              : [{ sceneIndex: undefined, sceneName: shotVisualReferenceLabel(shot), outputPath: shot.outputPath }]
                            ).map((frame) => (
                              <button
                                key={`${shot.id}-${frame.sceneIndex ?? "main"}`}
                                type="button"
                                className="storyboard-result-preview"
                                title={`${frame.sceneName} · 在 Finder 中显示图片`}
                                aria-label={`打开${formatEpisode(shot.episodeNumber)} ${formatShot(shot.shotNumber)} ${frame.sceneName}图片所在文件夹`}
                                disabled={busy === `reveal-storyboard-${shot.id}`}
                                onClick={() => void revealStoryboardShot(shot, frame.sceneIndex)}
                              >
                                <img
                                  src={`${API}/api/storyboard-shots/${shot.id}/file${frame.sceneIndex == null ? "" : `?frame=${frame.sceneIndex}`}`}
                                  alt={`${formatShot(shot.shotNumber)} ${frame.sceneName}`}
                                />
                                <span className="storyboard-folder-indicator">
                                  <FolderOpen size={13} />
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div
                            className={`${shot.referenceKind === "line_art" ? "mini-line-art-grid" : "mini-eight-grid"} ${
                              ["generating", "validating"].includes(
                                shot.status,
                              )
                                ? "is-generating"
                                : ""
                            }`}
                            aria-hidden="true"
                          >
                            {Array.from({ length: shotVisualReferencePlaceholderCount(shot) }, (_, index) => (
                              <span key={index} />
                            ))}
                          </div>
                        )}
                        <div className="shot-board-copy">
                          <span>
                            {formatEpisode(shot.episodeNumber)} ·{" "}
                            {formatShot(shot.shotNumber)}
                          </span>
                          <strong>{shot.title}</strong>
                          <small>
                            调用 {shot.assetSlotIds.length} 个资产框 · 独立生成 {shot.stagingFrames.length || 1}
                            张{shotVisualReferenceLabel(shot)}
                          </small>
                          <div className="shot-wardrobe-bindings">
                            {projectWardrobeAssignments
                              .filter((assignment) => assignment.shotId === shot.id)
                              .map((assignment) => (
                                <label key={`${shot.id}-${assignment.characterId}`}>
                                  <span>
                                    {assignment.characterName}
                                    {assignment.locked ? " · 已锁定" : ""}
                                  </span>
                                  <select
                                    value={assignment.characterLookId}
                                    disabled={
                                      busy === `wardrobe-${shot.id}-${assignment.characterId}`
                                    }
                                    title={assignment.reason}
                                    onChange={(event) =>
                                      void setShotCharacterLook(
                                        shot.id,
                                        assignment.characterId,
                                        event.target.value,
                                      )
                                    }
                                  >
                                    {projectCharacterLooks
                                      .filter(
                                        (look) =>
                                          look.characterId === assignment.characterId,
                                      )
                                      .map((look) => (
                                        <option key={look.id} value={look.id}>
                                          {look.lookCode} · {look.label}
                                          {look.status === "ready" ? "" : " · 待生成"}
                                        </option>
                                      ))}
                                  </select>
                                </label>
                              ))}
                          </div>
                          {shot.generationError && (
                            <small
                              className="shot-generation-error"
                              title={shot.generationError}
                            >
                              {shot.generationError}
                            </small>
                          )}
                          {shot.generationProvider === "grsai" &&
                            ["queued", "generating", "validating"].includes(
                              shot.status,
                            ) && (
                              <small className="shot-generation-provider">
                                GRS AI · gpt-image-2{" "}
                                ·{" "}
                                {shot.generationProgress}%
                              </small>
                            )}
                        </div>
                        <div className="shot-board-controls">
                          <span className={`shot-state shot-${shot.status}`}>
                            {shot.generationProvider === "grsai" &&
                            ["queued", "generating", "validating"].includes(
                              shot.status,
                            )
                              ? shot.status === "queued"
                                ? "GRS 排队中"
                                : `GRS ${shot.generationProgress}%`
                              : storyboardStatusMeta[shot.status]}
                          </span>
                          <div className="shot-board-actions">
                            {shot.breakdownMode !== "30s" && (
                              <label>
                                上传{shotVisualReferenceLabel(shot)}
                                <input
                                  type="file"
                                  accept="image/png,image/jpeg,image/webp"
                                  disabled={busy === `storyboard-shot-${shot.id}-current`}
                                  onChange={(event) => {
                                    const file = event.target.files?.[0];
                                    if (file) void uploadStoryboard(shot, file);
                                    event.currentTarget.value = "";
                                  }}
                                />
                              </label>
                            )}
                            {shot.status === "generated" && (shot.breakdownMode !== "30s" || shot.referenceKind === "line_art") && (
                              <>
                                {(["jimeng", "xiaoyunque"] as const).map(
                                  (platform) => {
                                    const task =
                                      latestVideoTaskByShot.get(
                                        `${shot.scopeId}:${shot.episodeNumber}:${shot.shotNumber}:${platform}:${
                                          platform === "jimeng"
                                            ? jimengAccountId
                                            : resolvedXiaoyunqueAccountId
                                        }`,
                                      );
                                    const meta = videoSendMeta(
                                      platform,
                                      task,
                                      shot,
                                    );
                                    const label =
                                      platform === "xiaoyunque"
                                        ? meta.label.replace(
                                            "小云雀",
                                            xiaoyunqueAccountName(
                                              resolvedXiaoyunqueAccountId,
                                              data.settings,
                                            ),
                                          )
                                        : meta.label.replace(
                                            "即梦",
                                            jimengAccountName(jimengAccountId, data.settings),
                                          );
                                    const actionKey = `send-video-${platform}-${
                                      platform === "jimeng"
                                        ? `${jimengAccountId}-`
                                        : `${resolvedXiaoyunqueAccountId}-`
                                    }${shot.id}`;
                                    return (
                                      <button
                                        type="button"
                                        className={`shot-send-button shot-send-${platform}`}
                                        key={platform}
                                        disabled={
                                          meta.disabled ||
                                          busy === actionKey
                                        }
                                        onClick={() =>
                                          void sendStoryboardsToVideo(
                                            platform,
                                            [shot.id],
                                            platform === "jimeng"
                                              ? jimengAccountId
                                              : xiaoyunqueAccountId,
                                          )
                                        }
                                      >
                                        {busy === actionKey
                                          ? "发送中…"
                                          : label}
                                      </button>
                                    );
                                  },
                                )}
                              </>
                            )}
                            {shot.status === "failed" && (
                              <>
                                <button
                                  type="button"
                                  disabled={busy === "storyboard-prepare"}
                                  onClick={() =>
                                    void prepareStoryboards([shot.id])
                                  }
                                >
                                  Codex重试
                                </button>
                                <button
                                  type="button"
                                  className="grsai-mini-button"
                                  disabled={busy === "storyboard-grsai"}
                                  onClick={() =>
                                    void generateStoryboardsWithGrsai([shot.id])
                                  }
                                >
                                  GRS备用
                                </button>
                              </>
                            )}
                            {[
                              "ready",
                              "prompt_ready",
                              "generated",
                              "skipped",
                            ].includes(shot.status) && (
                              <button
                                type="button"
                                className="storyboard-regenerate-button"
                                title={`使用${
                                  shot.generationProvider === "grsai"
                                    ? " GRS AI"
                                    : " Codex"
                                } 重新制作${shotVisualReferenceLabel(shot)}；完成后可重新发送到即梦或小云雀`}
                                disabled={
                                  busy === `storyboard-regenerate-${shot.id}`
                                }
                                onClick={() =>
                                  void regenerateStoryboard(shot)
                                }
                              >
                                <RefreshCw size={11} />
                                {busy === `storyboard-regenerate-${shot.id}`
                                  ? "重生成中…"
                                  : "重新生成"}
                              </button>
                            )}
                            {!["generated", "skipped"].includes(shot.status) && (
                              <button
                                type="button"
                                disabled={
                                  busy === `storyboard-shot-${shot.id}`
                                }
                                onClick={() => void skipStoryboard(shot)}
                              >
                                跳过
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                </>
              ) : (
                <div className="storyboard-empty">
                  <Layers3 size={24} />
                  <strong>还没有导入分镜提示词</strong>
                  <p>
                    导入后先提取本集资产，再自由选择八宫格、角色站位或线稿。
                  </p>
                  <button
                    className="secondary-button"
                    onClick={() => {
                      setStoryboardImportStatus(null);
                      setShowStoryboardImport(true);
                    }}
                  >
                    导入分镜提示词
                  </button>
                </div>
              )}

            </section>

            <section className="control-row">
              <div className="batch-card">
                <div className="batch-heading">
                  <span className={activeBatch?.status === "running" ? "pulse-dot" : "idle-dot"} />
                  <div>
                    <strong>{activeBatch ? activeBatch.name : "当前没有运行中的批次"}</strong>
                    <small>
                      {activeBatch
                        ? `${activeBatch.finished}/${activeBatch.total} 已完成 · ${activeBatch.active} 正在运行`
                        : "准备好主参考图的任务会进入下一批次"}
                    </small>
                  </div>
                </div>
                <div className="batch-actions">
                  {activeBatch ? (
                    <button className="batch-toggle" onClick={() => void toggleBatch()}>
                      {activeBatch.status === "running" ? <Pause size={16} /> : <Play size={16} />}
                      {activeBatch.status === "running" ? "暂停批次" : "恢复批次"}
                    </button>
                  ) : (
                    <button
                      className="batch-toggle"
                      disabled={!projectTasks.some((task) => task.status === "ready") || busy === "batch"}
                      onClick={() => void startBatch()}
                    >
                      <Play size={16} /> 开始新批次
                    </button>
                  )}
                </div>
              </div>

              <div className="platform-stack">
                {data.platforms.map((platform) => (
                  <article className="platform-card" key={platform.platform}>
                    <PlatformMark platform={platform.platform} />
                    <div className="platform-copy">
                      <strong>{platformName(platform.platform)}</strong>
                      <small>{platform.message ?? `${platform.activeCount}/${platform.maxConcurrency} 槽位占用`}</small>
                    </div>
                    <span className={`connection connection-${platform.status}`}>
                      {platform.status === "ready" ? "可用" : platform.status === "busy" ? "已满" : "需检查"}
                    </span>
                    {["offline", "needs_login", "blocked"].includes(platform.status) && (
                      <button
                        className="icon-button"
                        title={`登录${platformName(platform.platform)}`}
                        onClick={() =>
                          void runAction(
                            `login-${platform.platform}`,
                            () => api(`/api/platforms/${platform.platform}/login`, { method: "POST" }),
                            `已打开${platformName(platform.platform)}登录页`,
                          )
                        }
                      >
                        <LogIn size={15} />
                      </button>
                    )}
                  </article>
                ))}
              </div>
            </section>

            <section className="queue-panel" id="failure-task-list">
              <div className="queue-header">
                <div>
                  <p className="eyebrow">生成异常</p>
                  <h2>暂停任务</h2>
                  <small>连续失败 ≥3 次</small>
                </div>
                <span className="failure-alert-summary">
                  {failureEpisodeAlerts.length} 集 · {failureEpisodeAlerts.reduce(
                    (total, episode) => total + episode.tasks.length,
                    0,
                  )} 个任务
                </span>
              </div>

              <div className="failure-episode-list">
                {failureEpisodeAlerts.map((episode) => (
                  <article className="failure-episode-card" key={episode.episodeNumber}>
                    <div className="failure-episode-heading">
                      <span><AlertTriangle size={17} /></span>
                      <div>
                        <strong>{formatEpisode(episode.episodeNumber)}</strong>
                        <small>{episode.tasks.length} 个暂停任务</small>
                      </div>
                    </div>
                    <div className="failure-shot-list">
                      {episode.tasks.map((task) => (
                        <div className="failure-shot-row" key={task.id}>
                          <div className="failure-shot-copy">
                            <strong>{formatShot(task.shotNumber)}</strong>
                            <span>{task.prompt.split("\n")[0]}</span>
                            <small>{(() => {
                              const platform = task.assignedPlatform ?? task.platform;
                              const account = platform === "jimeng"
                                ? jimengAccountName(task.jimengAccountId, data.settings)
                                : platform === "xiaoyunque"
                                  ? xiaoyunqueAccountName(task.xiaoyunqueAccountId, data.settings)
                                  : "自动分配";
                              return `${platformName(platform)} · ${account} · 失败 ${task.retryCount} 次 · v${String(task.version).padStart(2, "0")}`;
                            })()}</small>
                            {task.errorMessage && <p>{task.errorMessage}</p>}
                          </div>
                          <div className="failure-shot-actions">
                            <button
                              type="button"
                              disabled={busy === `retry-${task.id}`}
                              onClick={() =>
                                void runAction(
                                  `retry-${task.id}`,
                                  () => api(`/api/tasks/${task.id}/retry`, { method: "POST" }),
                                  `${formatEpisode(task.episodeNumber)} ${formatShot(task.shotNumber)} 已重新加入队列`,
                                )
                              }
                            >
                              <RefreshCw size={13} /> 重试
                            </button>
                            <button
                              type="button"
                              className="failure-resolve-button"
                              disabled={busy === `resolve-${task.id}`}
                              onClick={() =>
                                void runAction(
                                  `resolve-${task.id}`,
                                  () => api(`/api/tasks/${task.id}/approve`, { method: "POST" }),
                                  `${formatEpisode(task.episodeNumber)} ${formatShot(task.shotNumber)} 已清除提醒`,
                                )
                              }
                            >
                              <Check size={13} /> 清除提醒
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </article>
                ))}
                {!failureEpisodeAlerts.length && (
                  <div className="failure-alert-empty">
                    <span><Check size={22} /></span>
                    <strong>没有暂停任务</strong>
                  </div>
                )}
              </div>
            </section>
            </>}
          </>
        ) : (
          <section className="welcome-empty">
            <span><Sparkles size={28} /></span>
            <p className="eyebrow">从一部剧开始</p>
            <h2>把重复的生成与整理工作交给系统</h2>
            <p>创建项目并选择本地文件夹，任务、素材、下载视频和失败记录都会按集自动归档。</p>
            <div className="welcome-actions">
              <button className="primary-button" onClick={() => setShowProject(true)}>
                <Plus size={17} /> 创建正式项目
              </button>
              <button
                className="secondary-button"
                onClick={() =>
                  void runAction(
                    "demo",
                    () => api("/api/demo/seed", { method: "POST" }),
                    "已创建 2 集 × 5 镜头的模拟验收项目",
                  )
                }
              >
                <Gauge size={17} /> 载入模拟项目
              </button>
            </div>
          </section>
        )}
      </section>

      {wardrobePickerSlot && wardrobePickerDefinition && (
        <div
          className="modal-backdrop wardrobe-picker-backdrop"
          role="presentation"
          onMouseDown={() => busy ? undefined : setWardrobePickerSlotId(null)}
        >
          <section
            className="modal wardrobe-picker-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="wardrobe-picker-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="modal-head">
              <div>
                <p className="eyebrow">资产库·服装卡</p>
                <h2 id="wardrobe-picker-title">{wardrobePickerDefinition.canonicalName}·手动更换</h2>
                <p>左右滑动查看其他服装；点击卡片后，仅替换当前本集参考框。</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭服装卡选择"
                disabled={Boolean(busy)}
                onClick={() => setWardrobePickerSlotId(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="wardrobe-card-rail" role="list" aria-label={`${wardrobePickerDefinition.canonicalName}服装卡`}>
              {wardrobePickerVariants.map((variant) => {
                const selected = variant.id === wardrobePickerCurrentVariantId;
                const variantEpisodes = [...new Set(projectAssetOccurrences
                  .filter((occurrence) => occurrence.variantId === variant.id)
                  .map((occurrence) => occurrence.episodeNumber))]
                  .sort((left, right) => left - right);
                return <button
                  type="button"
                  role="listitem"
                  key={variant.id}
                  className={`wardrobe-choice-card ${selected ? "is-selected" : ""}`}
                  aria-pressed={selected}
                  disabled={Boolean(busy) || selected}
                  onClick={() => void selectStoryboardWardrobeVariant(variant)}
                >
                  <span className="wardrobe-choice-image">
                    <img
                      src={`${API}/api/project-asset-variants/${variant.id}/file?v=${encodeURIComponent(variant.checksum ?? variant.updatedAt)}`}
                      alt={`${wardrobePickerDefinition.canonicalName}·${variant.label}`}
                    />
                    {selected && <i><Check size={12} /></i>}
                  </span>
                  <strong>{variant.label}</strong>
                  <small>{variantEpisodes.length ? variantEpisodes.map(formatEpisode).join("·") : "项目服装卡"}</small>
                </button>;
              })}
            </div>
            {!wardrobePickerVariants.length && (
              <div className="wardrobe-picker-empty">
                <UserRound size={22} />
                <span>资产库里还没有已就绪的其他服装卡</span>
              </div>
            )}
            <footer className="wardrobe-picker-foot">
              <small>不会覆盖资产库原图，故事板与视频发送将读取新选中的卡片。</small>
            </footer>
          </section>
        </div>
      )}

      {showStoryboardImport && selectedProject && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={() => setShowStoryboardImport(false)}
        >
          <form
            className="modal modal-wide storyboard-import-modal"
            onSubmit={importStoryboard}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="modal-head">
              <div>
                <p className="eyebrow">分镜提示词导入</p>
                <h2>建立视觉参考图任务</h2>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setShowStoryboardImport(false)}
              >
                <X size={17} />
              </button>
            </div>
            <label className="upload-zone">
              <input
                type="file"
                accept=".txt,.md,.markdown,text/plain,text/markdown"
                multiple
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  setStoryboardFiles((current) => {
                    const existingKeys = new Set(
                      current.map((item) =>
                        `${item.file.name}:${item.file.size}:${item.file.lastModified}`,
                      ),
                    );
                    const additions = files.filter(
                      (file) => !existingKeys.has(
                        `${file.name}:${file.size}:${file.lastModified}`,
                      ),
                    );
                    const usedEpisodes = new Set(current.map((item) => item.episodeNumber));
                    let nextEpisode = storyboardEpisode;
                    const mapped = additions.map((file) => {
                      const match =
                        /(?:EP\s*0*(\d+)|第\s*0*(\d+)\s*集)/i.exec(
                          file.name,
                        );
                      const inferred = Number(match?.[1] ?? match?.[2]);
                      while (usedEpisodes.has(nextEpisode)) nextEpisode += 1;
                      const episodeNumber = Number.isInteger(inferred) && inferred > 0
                        ? inferred
                        : nextEpisode++;
                      usedEpisodes.add(episodeNumber);
                      return {
                        file,
                        episodeNumber,
                      };
                    });
                    return [...current, ...mapped];
                  });
                  setStoryboardImportStatus(null);
                  event.currentTarget.value = "";
                }}
              />
              <span>
                <FileSpreadsheet size={22} />
              </span>
              <strong>
                {storyboardFiles.length
                  ? `已选择 ${storyboardFiles.length} 个文件，点击可继续添加`
                  : "选择一个或多个分镜提示词文件"}
              </strong>
              <small>支持多选 TXT、MD；选择后可分别指定集数</small>
            </label>
            {storyboardFiles.length > 0 && (
              <div className="storyboard-file-list">
                {storyboardFiles.map((item, index) => (
                  <div
                    className="storyboard-file-row"
                    key={`${item.file.name}-${item.file.lastModified}-${index}`}
                  >
                    <FileSpreadsheet size={16} />
                    <div>
                      <strong title={item.file.name}>{item.file.name}</strong>
                      <small>
                        {(item.file.size / 1024).toFixed(1)} KB
                      </small>
                    </div>
                    <label>
                      <span>集数</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={item.episodeNumber}
                        onFocus={(event) => event.currentTarget.select()}
                        onChange={(event) => {
                          const digits = event.target.value.replace(/\D/g, "");
                          const episodeNumber = Math.max(
                            1,
                            Number(digits) || 1,
                          );
                          setStoryboardFiles((current) =>
                            current.map((entry, entryIndex) =>
                              entryIndex === index
                                ? { ...entry, episodeNumber }
                                : entry,
                            ),
                          );
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="icon-button"
                      title="移除此文件"
                      onClick={() =>
                        setStoryboardFiles((current) =>
                          current.filter(
                            (_, entryIndex) => entryIndex !== index,
                          ),
                        )
                      }
                    >
                      <X size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="folder-preview">
              <Layers3 size={17} />
              <span>
                <strong>重置即原位替换</strong>
                你填写的集数就是目标集数；上传后会替换该集当前拆镜并重新同步资料库，不再生成 v2、v3。只有明确补镜或加剧情时才另建版本。
              </span>
            </div>
            {storyboardImportStatus && (
              <div
                className={`storyboard-import-status storyboard-import-status-${storyboardImportStatus.tone}`}
                role="status"
                aria-live="polite"
              >
                {storyboardImportStatus.tone === "working"
                  ? <LoaderCircle className="spin" size={16} />
                  : storyboardImportStatus.tone === "ok"
                    ? <Check size={16} />
                    : <AlertTriangle size={16} />}
                <span>{storyboardImportStatus.text}</span>
              </div>
            )}
            <button
              className="primary-button full"
              disabled={
                busy === "storyboard-import" || !storyboardFiles.length
              }
            >
              {busy === "storyboard-import"
                ? `正在上传并校验 ${storyboardFiles.length} 个文件…`
                : storyboardFiles.length
                  ? `上传 ${storyboardFiles.length} 个文件并替换当前拆镜`
                  : "请先选择文件"}
            </button>
          </form>
        </div>
      )}

      {showProject && (
        <div className="modal-backdrop" role="presentation" onMouseDown={() => setShowProject(false)}>
          <form className="modal" onSubmit={createProject} onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <div><p className="eyebrow">新建工作空间</p><h2>创建短剧项目</h2></div>
              <button type="button" className="icon-button" onClick={() => setShowProject(false)}><X size={17} /></button>
            </div>
            <label>项目名称<input required value={projectDraft.name} onChange={(event) => setProjectDraft({ ...projectDraft, name: event.target.value })} placeholder="填写这个作品的名称" /></label>
            <label>
              项目根目录
              <div className="path-input">
                <input required value={projectDraft.rootPath} onChange={(event) => setProjectDraft({ ...projectDraft, rootPath: event.target.value })} placeholder="选择这个作品自己的独立文件夹" />
                <button type="button" onClick={() => void chooseRoot()}><FolderOpen size={16} /> 选择</button>
              </div>
            </label>
            <label>资产生图风格
              <select value={projectDraft.visualStyle} onChange={(event) => setProjectDraft({ ...projectDraft, visualStyle: event.target.value as ProjectVisualStyle })}>
                {VISUAL_STYLE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label>风格补充说明（可选）
              <textarea rows={3} value={projectDraft.visualStyleNotes} onChange={(event) => setProjectDraft({ ...projectDraft, visualStyleNotes: event.target.value })} placeholder="例如：2026年中国沿海；写实短剧；普通人现代户外装，不做赛博化。唐/宋项目可写具体阶段、地域和身份制度。" />
            </label>
            <div className="folder-preview">
              <FolderOpen size={17} />
              <span><strong>关联独立文件夹</strong>只登记项目身份，不复制内容、不创建分集任务</span>
            </div>
            <button className="primary-button full" disabled={busy === "project"}>{busy === "project" ? "创建中…" : "创建项目"}</button>
          </form>
        </div>
      )}

      {showTask && selectedProject && (
        <div className="modal-backdrop" role="presentation" onMouseDown={() => setShowTask(false)}>
          <form className="modal modal-wide" onSubmit={createTask} onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <div><p className="eyebrow">添加生成任务</p><h2>新建镜头</h2></div>
              <button type="button" className="icon-button" onClick={() => setShowTask(false)}><X size={17} /></button>
            </div>
            <div className="form-grid">
              <label>集数<input name="episode" type="number" min="1" defaultValue={projectEpisodes.at(-1)?.number ?? 1} required /></label>
              <label>镜头号<input name="shot" type="number" min="1" defaultValue={projectTasks.length + 1} required /></label>
              <label>目标平台<select name="platform" defaultValue="auto"><option value="auto">自动分配</option><option value="jimeng">即梦</option><option value="xiaoyunque">小云雀</option></select></label>
              <label>即梦账号<select name="jimengAccountId" defaultValue={jimengAccountId}><option value="account1">即梦 · 账号1</option><option value="account2" disabled={!jimengAccount2Enabled}>即梦 · 苏打{jimengAccount2Enabled ? "" : "（8月9日13:00启用）"}</option></select></label>
              <label>小云雀账号<select name="xiaoyunqueAccountId" defaultValue={resolvedXiaoyunqueAccountId}><option value="account1">{xiaoyunqueAccountName("account1", data.settings)}</option><option value="account2" disabled={data.settings.xiaoyunqueBackend === "cli"}>{xiaoyunqueAccountName("account2", data.settings)}</option></select></label>
            </div>
            <label>视频提示词<textarea name="prompt" rows={5} required placeholder="描述人物动作、镜头运动、光线、环境音与连续性…" /></label>
            <label className="upload-zone">
              <input name="reference" type="file" accept="image/*" required />
              <span><ImagePlus size={22} /></span>
              <strong>选择主参考图</strong>
              <small>支持 PNG、JPG、WEBP；附加角色与场景图可在创建后继续添加</small>
            </label>
            <div className="form-grid">
              <label>画面比例<select name="aspectRatio" defaultValue="9:16"><option>9:16</option><option>16:9</option><option>1:1</option></select></label>
              <label>时长<select name="duration" defaultValue="15"><option value="15">15 秒</option><option value="10">10 秒</option><option value="5">5 秒</option></select></label>
              <label>分辨率<select name="resolution" defaultValue="720p"><option>720p</option><option>1080p</option></select></label>
            </div>
            <button className="primary-button full" disabled={busy === "task"}>{busy === "task" ? "正在保存…" : "加入镜头队列"}</button>
          </form>
        </div>
      )}

      {showSettings && (
        <div className="settings-modal-backdrop" onMouseDown={() => setShowSettings(false)}>
          <section className="settings-modal-dialog" onMouseDown={(event) => event.stopPropagation()}>
            <header className="settings-modal-head">
              <div><p className="eyebrow">本机配置</p><h2>系统设置</h2><small>全局只管理模型与账号；项目参数回到各自项目模块。</small></div>
              <button className="icon-button" onClick={() => setShowSettings(false)}><X size={17} /></button>
            </header>
            <nav className="settings-modal-sidebar" aria-label="系统设置分区">
              <button type="button" className={settingsTab === "models" ? "active" : ""} onClick={() => setSettingsTab("models")}><Sparkles size={16} /><span><strong>模型添加</strong><small>API 与模型组件</small></span></button>
              <button type="button" className={settingsTab === "accounts" ? "active" : ""} onClick={() => setSettingsTab("accounts")}><Users size={16} /><span><strong>账号管理</strong><small>积分与会员周期</small></span></button>
            </nav>
            <div className="settings-modal-content">
              {settingsTab === "models" && <><div className="settings-content-title"><h3>模型添加</h3><p>只配置已经接入的模型服务；保存配置不会启动任务。</p></div><LeleAnalysisSettings onToast={(tone, text) => setToast({ tone, text })} /></>}
              {settingsTab === "accounts" && <><div className="settings-content-title"><h3>账号管理</h3><p>{selectedProject ? `${selectedProject.name} · 4 个即梦账号 / 2 个小云雀账号` : "请先选择项目"}</p></div><PlatformAccountSettings projectId={selectedProject?.id ?? null} onToast={(tone, text) => setToast({ tone, text })} /></>}
            </div>
          </section>
        </div>
      )}


      {toast && <div className={`toast toast-${toast.tone}`}>{toast.tone === "ok" ? <Check size={16} /> : <AlertTriangle size={16} />}{toast.text}</div>}
    </main>
  );
}
