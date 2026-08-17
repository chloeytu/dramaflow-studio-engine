"use client";

import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  CircleDot,
  Copy,
  Database,
  ExternalLink,
  FileText,
  FileSpreadsheet,
  Film,
  FolderOpen,
  Gauge,
  ImagePlus,
  Layers3,
  Lightbulb,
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
  Scissors,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Batch,
  DashboardData,
  GenerationTask,
  JimengAccountId,
  Platform,
  PlatformAccountId,
  Project,
  ProjectAssetDefinition,
  ProjectAssetPlan,
  ProjectAssetVariant,
  ProjectVisualStyle,
  RoughCutBatchStatus,
  CaptionJobStatus,
  SubtitleEraseJobStatus,
  StoryboardAssetKind,
  StoryboardAssetSlot,
  StoryboardAutomationSettings,
  StoryboardReferenceKind,
  StoryboardShot,
  StoryboardShotStatus,
  XiaoyunqueAccountId,
} from "../shared/types";
import { requestHeaders } from "../shared/http";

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
  { value: "sci_fi", label: "科幻" },
  { value: "post_apocalyptic", label: "末世" },
  { value: "custom", label: "自定义/混合世界" },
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
  ready: "图片已就绪",
  validation_failed: "校验失败",
};

const storyboardKindName: Record<StoryboardAssetKind, string> = {
  character: "人物",
  animal: "动物",
  scene: "场景",
  prop: "道具",
};

const manualStoryboardOptions = [
  {
    kind: "character_staging",
    label: "角色站位图",
    shortLabel: "站位图",
    description: "单幅广角，锁定人物左右、前后、轴线与持物",
    placeholderCount: 1,
  },
  {
    kind: "white_model",
    label: "白膜故事板",
    shortLabel: "白膜",
    description: "八格灰白预演，验证空间、尺度、遮挡与接触",
    placeholderCount: 8,
  },
  {
    kind: "line_art",
    label: "线稿故事板",
    shortLabel: "线稿",
    description: "九格铅笔分镜，强调节拍、表演、镜头与中文标注",
    placeholderCount: 9,
  },
] as const satisfies ReadonlyArray<{
  kind: Exclude<StoryboardReferenceKind, "eight_panel">;
  label: string;
  shortLabel: string;
  description: string;
  placeholderCount: number;
}>;

function shotVisualReferenceLabel(
  shot: Pick<StoryboardShot, "breakdownMode" | "referenceKind">,
) {
  if (shot.referenceKind === "white_model") return "白膜故事板";
  if (shot.referenceKind === "line_art") return "线稿故事板";
  return shot.breakdownMode === "30s" ? "角色站位图" : "八宫格";
}

function shotVisualReferencePlaceholderCount(
  shot: Pick<StoryboardShot, "breakdownMode" | "referenceKind">,
) {
  if (shot.referenceKind === "line_art") return 9;
  if (shot.referenceKind === "white_model") return 8;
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

const roughCutStatusMeta: Record<RoughCutBatchStatus, string> = {
  waiting: "等待素材",
  analyzing: "分析中",
  building: "生成中",
  preview_ready: "待测试确认",
  installed: "已安装",
  paused_external_edit: "人工改动已暂停",
  locked: "已锁定人工版",
  failed: "生成失败",
};

const subtitleEraseStatusMeta: Record<SubtitleEraseJobStatus, string> = {
  pending_detection: "待检测", detecting: "检测字幕中", no_subtitles: "无字幕",
  awaiting_confirmation: "待确认积分", needs_review: "需人工判断",
  waiting_login: "等待登录", uploading: "上传中", processing: "擦除中",
  downloading: "下载中", needs_reconcile: "需核对网站", completed: "已擦除", failed: "失败",
};

const captionStatusMeta: Record<CaptionJobStatus, string> = {
  queued: "等待 Codex", recognizing: "剪映识别中", auditing: "按剧本校对中",
  needs_manual: "需要处理", ready: "校对完成", applied: "已写入草稿",
  verified: "播放复检通过", failed: "执行失败",
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);
  try {
    response = await fetch(`${API}${path}`, {
      ...init,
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
  createdAt?: string;
};

type WritingSummary = {
  sourceDocuments?: Array<Record<string, unknown>>;
  artifacts?: WritingArtifactView[];
  runs?: WritingRunView[];
};

type BreakdownRemakeDraft = {
  sourceArtifact: WritingArtifactView;
  breakdownArtifactId: string;
  scopeKey: string;
  episodeNumbers: number[];
  originalCounts: Record<number, number>;
  targetCounts: Record<number, number>;
  note: string;
};

function recordText(record: Record<string, unknown> | undefined, ...keys: string[]) {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function ReviewInlineText({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((part, index) =>
    part.startsWith("**") && part.endsWith("**")
      ? <strong key={index}>{part.slice(2, -2)}</strong>
      : <span key={index}>{part}</span>,
  )}</>;
}

function HumanReviewDocument({ text, compactHeader = false }: { text: string; compactHeader?: boolean }) {
  const sourceLines = text.split(/\r?\n/);
  const hiddenTitleIndex = compactHeader ? sourceLines.findIndex((line) => line.trim().startsWith("# ")) : -1;
  return <div className="human-review-document">{sourceLines.map((raw, index) => {
    const line = raw.trim();
    if (compactHeader && (index === hiddenTitleIndex || /^- 抽取原文：/.test(line))) return null;
    if (!line) return <div className="human-review-space" key={index} />;
    if (line.startsWith("### ")) return <h5 key={index}><ReviewInlineText text={line.slice(4)} /></h5>;
    if (line.startsWith("## ")) return <h4 key={index}><ReviewInlineText text={line.slice(3)} /></h4>;
    if (line.startsWith("# ")) return <h3 key={index}><ReviewInlineText text={line.slice(2)} /></h3>;
    if (line.startsWith("- ")) return <p className="human-review-bullet" key={index}><ReviewInlineText text={line.slice(2)} /></p>;
    if (line.startsWith("> ")) return <p className="human-review-quote" key={index}><ReviewInlineText text={line.slice(2)} /></p>;
    const card = line.match(/^【([^】]+)】(.*)$/);
    if (card) return <p className="human-review-card-line" key={index}><strong>{card[1]}</strong><span><ReviewInlineText text={card[2]} /></span></p>;
    return <p key={index}><ReviewInlineText text={line} /></p>;
  })}</div>;
}

type InspirationFormat = "ultrashort" | "short" | "feature" | "series";
type InspirationStageKey = "concept" | "synopsis" | "characters" | "world" | "structure" | "scenes" | "screenplay" | "doctor";
type DirectorStageKey = "tone" | "rhythm" | "revision" | "storyboard" | "delivery";
type InspirationPhase = "screenwriting" | "directing";
type InspirationProduction = {
  aspectRatio: "9:16" | "16:9" | "1:1";
  visualMedium: "2D漫剧" | "3D动画" | "写实影像" | "定格拼贴";
  clipDurationSeconds: 5 | 10 | 15;
  productionLevel: "lean" | "standard" | "premium";
  dialogueMode: "dialogue" | "voiceover" | "minimal";
};
type InspirationSessionView = {
  id: string;
  projectId: string;
  idea: string;
  format: InspirationFormat;
  genre: string;
  tone: string;
  audience: string;
  durationMinutes: number | null;
  episodeCount: number | null;
  production: InspirationProduction;
  phase: InspirationPhase;
  currentStageIndex: number;
  directorStageIndex: number | null;
  status: "running" | "awaiting_review" | "complete" | "failed";
  outputs: Array<{
    stage: InspirationStageKey;
    title: string;
    logline: string;
    content: string;
    selfCheck: string[];
    nextQuestion: string;
    createdAt: string;
  }>;
  directorOutputs: Array<{
    stage: DirectorStageKey;
    title: string;
    summary: string;
    content: string;
    selfCheck: string[];
    nextQuestion: string;
    shots: Array<{ shotNumber: string; durationSeconds: number }>;
    createdAt: string;
  }>;
  delivery: null | {
    workbookFilename: string;
    packageFilename: string;
    previewFilename: string;
    createdAt: string;
  };
  standaloneProject: boolean;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
};

const inspirationStages: Array<{ key: InspirationStageKey; label: string }> = [
  { key: "concept", label: "破题" },
  { key: "synopsis", label: "梗概" },
  { key: "characters", label: "人物" },
  { key: "world", label: "世界" },
  { key: "structure", label: "结构" },
  { key: "scenes", label: "场景" },
  { key: "screenplay", label: "剧本" },
  { key: "doctor", label: "定稿" },
];

const directorStages: Array<{ key: DirectorStageKey; label: string }> = [
  { key: "tone", label: "定调" },
  { key: "rhythm", label: "节奏" },
  { key: "revision", label: "微调" },
  { key: "storyboard", label: "分镜" },
  { key: "delivery", label: "交付" },
];

const inspirationFormatMeta: Record<InspirationFormat, { label: string; copy: string; duration: number | null }> = {
  ultrashort: { label: "概念超短片", copy: "1–3 分钟 · 强概念与视听翻转", duration: 2 },
  short: { label: "叙事短片", copy: "5–10 分钟 · 完整起承转合", duration: 8 },
  feature: { label: "电影长片", copy: "约 90 分钟 · 完整人物弧光", duration: 90 },
  series: { label: "多集漫剧", copy: "季度规划 · 首集完整成稿", duration: null },
};

function InspirationWorkbench({
  project,
  onProjectCreated,
  onOpenProduction,
  onToast,
}: {
  project: Project;
  onProjectCreated: (project: Project) => void;
  onOpenProduction: () => void;
  onToast: (tone: "ok" | "error", text: string) => void;
}) {
  const [sessions, setSessions] = useState<InspirationSessionView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [viewedPhase, setViewedPhase] = useState<InspirationPhase>("screenwriting");
  const [viewedStage, setViewedStage] = useState(0);
  const [note, setNote] = useState("");
  const migratingSessions = useRef(new Set<string>());
  const [draft, setDraft] = useState({
    idea: "",
    format: "ultrashort" as InspirationFormat,
    genre: "",
    tone: "",
    audience: "",
    episodeCount: 12,
    production: {
      aspectRatio: "9:16",
      visualMedium: "2D漫剧",
      clipDurationSeconds: 5,
      productionLevel: "standard",
      dialogueMode: "dialogue",
    } as InspirationProduction,
  });

  const refresh = useCallback(async () => {
    try {
      const next = await api<InspirationSessionView[]>(`/api/inspiration/projects/${project.id}/sessions`);
      setSessions(next);
      setSelectedId((current) => current ?? next[0]?.id ?? null);
      if (!selectedId && next[0]) {
        setViewedPhase(next[0].phase);
        setViewedStage(next[0].phase === "directing" ? next[0].directorStageIndex ?? 0 : next[0].currentStageIndex);
      }
      if (!next.length) setShowCreate(true);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "灵感创作加载失败");
    }
  }, [project.id, onToast, selectedId]);

  const hasRunningSession = sessions.some((session) => session.status === "running");
  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => {
      if (hasRunningSession) void refresh();
    }, 2500);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [refresh, hasRunningSession]);

  useEffect(() => {
    const legacy = sessions.find((session) => !session.standaloneProject && session.status !== "running");
    if (!legacy || migratingSessions.current.has(legacy.id)) return;
    migratingSessions.current.add(legacy.id);
    void api<{ project: Project; session: InspirationSessionView }>(`/api/inspiration/projects/${project.id}/sessions/${legacy.id}/detach`, { method: "POST" })
      .then(({ project: detachedProject }) => {
        onToast("ok", "这颗灵感已移入独立项目空间");
        onProjectCreated(detachedProject);
      })
      .catch((error) => {
        migratingSessions.current.delete(legacy.id);
        onToast("error", error instanceof Error ? error.message : "灵感项目迁移失败");
      });
  }, [sessions, project.id, onProjectCreated, onToast]);

  const current = sessions.find((session) => session.id === selectedId) ?? null;

  const run = async (path: string, body: Record<string, unknown>, success: string) => {
    setBusy(true);
    try {
      const next = await api<InspirationSessionView>(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setSelectedId(next.id);
      setViewedPhase(next.phase);
      setViewedStage(next.phase === "directing" ? next.directorStageIndex ?? 0 : next.currentStageIndex);
      setShowCreate(false);
      setNote("");
      await refresh();
      onToast("ok", success);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const start = async (event: FormEvent) => {
    event.preventDefault();
    if (draft.idea.trim().length < 2) {
      onToast("error", "先写下一句话或一个故事想法");
      return;
    }
    const meta = inspirationFormatMeta[draft.format];
    setBusy(true);
    try {
      const created = await api<{ project: Project; session: InspirationSessionView }>("/api/inspiration/projects", {
        method: "POST",
        body: JSON.stringify({
          sourceProjectId: project.id,
          idea: draft.idea,
          format: draft.format,
          genre: draft.genre,
          tone: draft.tone,
          audience: draft.audience,
          durationMinutes: meta.duration,
          episodeCount: draft.format === "series" ? draft.episodeCount : null,
          production: draft.production,
        }),
      });
      onProjectCreated(created.project);
      onToast("ok", `已创建独立项目「${created.project.name}」，正在生成第一步`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "灵感项目创建失败");
    } finally {
      setBusy(false);
    }
  };

  const isDirector = current ? current.format === "ultrashort" || current.format === "short" : false;
  const activeIndex = current?.phase === "directing" ? current.directorStageIndex ?? 0 : current?.currentStageIndex ?? 0;
  const activeStages = viewedPhase === "directing" ? directorStages : inspirationStages;
  const output = viewedPhase === "directing"
    ? current?.directorOutputs.find((item) => item.stage === directorStages[viewedStage]?.key)
    : current?.outputs.find((item) => item.stage === inspirationStages[viewedStage]?.key);
  const currentOutput = current?.phase === "directing"
    ? current.directorOutputs.find((item) => item.stage === directorStages[current.directorStageIndex ?? 0]?.key)
    : current?.outputs.find((item) => item.stage === inspirationStages[current.currentStageIndex]?.key);
  const atScreenwritingFinal = current?.phase === "screenwriting" && current.currentStageIndex === inspirationStages.length - 1;
  const atDirectorStoryboard = current?.phase === "directing" && current.directorStageIndex === 3;
  const nextActionLabel = atScreenwritingFinal && isDirector ? "进入导演阶段" : atScreenwritingFinal ? "确认定稿" : atDirectorStoryboard ? "生成交付表格" : "通过，下一步";

  return (
    <div className="inspiration-workbench">
      <section className="inspiration-hero">
        <div>
          <span className="writing-kicker"><Lightbulb size={14} /> 灵感漫剧 · IDEA TO SCREENPLAY</span>
          <h2>一句话，长成一部能生成、能剪辑的短片</h2>
          <p>每颗灵感都会创建一个独立项目空间。概念超短片与叙事短片完成八步编剧后，再进入完整五步导演交付。</p>
        </div>
        <button className="inspiration-new" type="button" onClick={() => setShowCreate(true)}>
          <Plus size={16} /> 新建独立项目
        </button>
      </section>

      <div className="inspiration-layout">
        <aside className="inspiration-history">
          <div className="inspiration-history-head"><span>创作记录</span><b>{sessions.length}</b></div>
          {sessions.map((session) => (
            <button key={session.id} type="button" className={session.id === selectedId && !showCreate ? "active" : ""} onClick={() => { setSelectedId(session.id); setViewedPhase(session.phase); setViewedStage(session.phase === "directing" ? session.directorStageIndex ?? 0 : session.currentStageIndex); setShowCreate(false); }}>
              <span className={`inspiration-history-icon status-${session.status}`}><FileText size={14} /></span>
              <span><strong>{session.outputs[0]?.title || session.idea}</strong><small>{inspirationFormatMeta[session.format].label} · {session.phase === "directing" ? directorStages[session.directorStageIndex ?? 0]?.label : inspirationStages[session.currentStageIndex]?.label}</small></span>
            </button>
          ))}
          {!sessions.length && <p>你的第一颗故事种子，会保存在这里。</p>}
          <footer>方法论改编自 @山音「山音超级编剧大师」与「山音超级导演大师」</footer>
        </aside>

        <section className="inspiration-main">
          {showCreate || !current ? (
            <form className="inspiration-form" onSubmit={start}>
              <div className="section-title"><div><p className="eyebrow">从故事种子开始</p><h3>你脑海里闪过了什么？</h3></div></div>
              <label className="inspiration-idea-label">
                <textarea autoFocus value={draft.idea} onChange={(event) => setDraft({ ...draft, idea: event.target.value })} placeholder="例如：一个失去声音的女孩，发现自己画出的拟声词会在现实中发生……" rows={5} />
                <small>{draft.idea.length} / 5000</small>
              </label>
              <div className="inspiration-format-grid">
                {(Object.entries(inspirationFormatMeta) as Array<[InspirationFormat, (typeof inspirationFormatMeta)[InspirationFormat]]>).map(([key, meta]) => (
                  <button key={key} type="button" className={draft.format === key ? "active" : ""} onClick={() => setDraft({ ...draft, format: key })}>
                    <span>{key === "ultrashort" ? "01" : key === "short" ? "02" : key === "feature" ? "03" : "04"}</span>
                    <strong>{meta.label}</strong><small>{meta.copy}</small>
                  </button>
                ))}
              </div>
              <div className="inspiration-options">
                <label>类型（可选）<input value={draft.genre} onChange={(event) => setDraft({ ...draft, genre: event.target.value })} placeholder="悬疑 / 奇幻 / 爱情" /></label>
                <label>气质（可选）<input value={draft.tone} onChange={(event) => setDraft({ ...draft, tone: event.target.value })} placeholder="温暖、荒诞、冷峻…" /></label>
                <label>目标观众（可选）<input value={draft.audience} onChange={(event) => setDraft({ ...draft, audience: event.target.value })} placeholder="年轻女性 / 亲子…" /></label>
                {draft.format === "series" && <label>计划集数<input type="number" min={2} max={500} value={draft.episodeCount} onChange={(event) => setDraft({ ...draft, episodeCount: Number(event.target.value) })} /></label>}
              </div>
              {(draft.format === "ultrashort" || draft.format === "short") && <div className="inspiration-director-config">
                <div><span className="writing-kicker"><Film size={13} /> AI 短片导演配置</span><small>这些约束会从编剧阶段开始生效，避免定稿后才发现无法稳定生成。</small></div>
                <div className="inspiration-options">
                  <label>画幅比例<select value={draft.production.aspectRatio} onChange={(event) => setDraft({ ...draft, production: { ...draft.production, aspectRatio: event.target.value as InspirationProduction["aspectRatio"] } })}><option>9:16</option><option>16:9</option><option>1:1</option></select></label>
                  <label>影像媒介<select value={draft.production.visualMedium} onChange={(event) => setDraft({ ...draft, production: { ...draft.production, visualMedium: event.target.value as InspirationProduction["visualMedium"] } })}><option>2D漫剧</option><option>3D动画</option><option>写实影像</option><option>定格拼贴</option></select></label>
                  <label>单切片上限<select value={draft.production.clipDurationSeconds} onChange={(event) => setDraft({ ...draft, production: { ...draft.production, clipDurationSeconds: Number(event.target.value) as 5 | 10 | 15 } })}><option value={5}>5 秒</option><option value={10}>10 秒</option><option value={15}>15 秒</option></select></label>
                  <label>制作级别<select value={draft.production.productionLevel} onChange={(event) => setDraft({ ...draft, production: { ...draft.production, productionLevel: event.target.value as InspirationProduction["productionLevel"] } })}><option value="lean">精简</option><option value="standard">标准</option><option value="premium">精品</option></select></label>
                  <label>声音模式<select value={draft.production.dialogueMode} onChange={(event) => setDraft({ ...draft, production: { ...draft.production, dialogueMode: event.target.value as InspirationProduction["dialogueMode"] } })}><option value="dialogue">对话为主</option><option value="voiceover">画外音为主</option><option value="minimal">少台词</option></select></label>
                </div>
              </div>}
              <div className="inspiration-start-row">
                <div><ShieldCheck size={15} /><span><strong>逐步创作</strong><small>{draft.format === "ultrashort" || draft.format === "short" ? "8 步编剧 + 5 步导演，逐步确认" : "生成后先给你看，确认方向再进入下一步"}</small></span></div>
                <button className="primary-button" type="submit" disabled={busy || draft.idea.trim().length < 2}>
                  {busy ? <LoaderCircle className="spin" size={16} /> : <Sparkles size={16} />} 开始创作
                </button>
              </div>
            </form>
          ) : (
            <div className="inspiration-session">
              {isDirector && <div className="inspiration-phase-switch">
                <button type="button" className={viewedPhase === "screenwriting" ? "active" : ""} onClick={() => { setViewedPhase("screenwriting"); setViewedStage(current.currentStageIndex); }}><PenLine size={14} /> 编剧 <b>{current.outputs.length}/8</b></button>
                <ArrowRight size={13} />
                <button type="button" disabled={current.phase === "screenwriting" && !current.directorOutputs.length} className={viewedPhase === "directing" ? "active" : ""} onClick={() => { setViewedPhase("directing"); setViewedStage(current.directorStageIndex ?? 0); }}><Film size={14} /> 导演 <b>{current.directorOutputs.length}/5</b></button>
                <span>{current.production.aspectRatio} · {current.production.visualMedium} · {current.production.clipDurationSeconds}秒切片</span>
              </div>}
              <nav className={`inspiration-stage-nav ${viewedPhase === "directing" ? "director" : ""}`} aria-label="灵感漫剧创作阶段">
                {activeStages.map((stage, index) => {
                  const completed = viewedPhase === "directing"
                    ? current.directorOutputs.some((item) => item.stage === stage.key)
                    : current.outputs.some((item) => item.stage === stage.key);
                  const phaseIsActive = current.phase === viewedPhase;
                  const available = completed || (phaseIsActive && index === activeIndex);
                  return <button key={stage.key} type="button" disabled={!available} className={viewedStage === index ? "active" : ""} onClick={() => setViewedStage(index)}><span>{String(index + 1).padStart(2, "0")}</span><strong>{stage.label}</strong><i className={completed ? "done" : current.status === "running" && phaseIsActive && index === activeIndex ? "working" : ""}>{completed ? <Check size={9} /> : null}</i></button>;
                })}
              </nav>

              {current.status === "running" && current.phase === viewedPhase && viewedStage === activeIndex ? (
                <div className="inspiration-generating"><div className="brand-orbit"><Sparkles size={20} /></div><h3>{atDirectorStoryboard ? "正在生成九列分镜表" : `正在${current.phase === "directing" ? "导演" : "写"}「${activeStages[activeIndex].label}」`}</h3><p>{current.phase === "directing" ? "正在继承已确认的剧本与导演决策，并同时检查 AI 切片连续性。" : "本机 Codex 正在按已确认的上游内容继续创作。"}</p></div>
              ) : current.status === "failed" && current.phase === viewedPhase && viewedStage === activeIndex ? (
                <div className="inspiration-failed"><AlertTriangle size={22} /><div><strong>这一轮没有生成成功</strong><p>{current.errorMessage}</p></div><button className="secondary-button" disabled={busy} onClick={() => void run(`/api/inspiration/projects/${project.id}/sessions/${current.id}/revise`, { note: note || "保持已确认方向，重新生成当前阶段" }, "已经重新开始生成") }><RefreshCw size={14} /> 重新生成</button></div>
              ) : output ? (
                <article className="inspiration-output">
                  <header><div><p className="eyebrow">{viewedPhase === "directing" ? "导演" : "编剧"} · {activeStages[viewedStage].label} · 第 {viewedStage + 1} 步</p><h2>{output.title}</h2><blockquote>{"logline" in output ? output.logline : output.summary}</blockquote></div><a className="secondary-button" href={`${API}/api/inspiration/projects/${project.id}/sessions/${current.id}/export`}><FileText size={14} /> 导出定稿</a></header>
                  <HumanReviewDocument text={output.content} />
                  {"shots" in output && output.shots.length > 0 && <div className="inspiration-shot-summary"><Layers3 size={15} /><strong>{output.shots.length} 个镜头</strong><span>总时长 {output.shots.reduce((sum, shot) => sum + shot.durationSeconds, 0).toFixed(1)} 秒 · 批准后生成 XLSX 与 AI 生成包</span></div>}
                  <details className="inspiration-self-check"><summary><ShieldCheck size={13} /> 本轮自检已通过 {output.selfCheck.length} 项</summary>{output.selfCheck.map((item, index) => <p key={index}><Check size={11} /> {item}</p>)}</details>
                </article>
              ) : null}

              {current.phase === viewedPhase && viewedStage === activeIndex && current.status === "awaiting_review" && currentOutput && (
                <div className="inspiration-review-bar">
                  <div><strong>{current.phase === "directing" ? "导演决策对吗？" : "方向对吗？"}</strong><span>{currentOutput.nextQuestion}</span></div>
                  <textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="有修改意见就写在这里；没问题可以直接进入下一步。" rows={2} />
                  <div>
                    <button className="secondary-button" disabled={busy || !note.trim()} onClick={() => void run(`/api/inspiration/projects/${project.id}/sessions/${current.id}/revise`, { note }, "已按你的意见重新生成当前步骤") }><RefreshCw size={14} /> 按意见修改</button>
                    <button className="primary-button" disabled={busy} onClick={() => void run(`/api/inspiration/projects/${project.id}/sessions/${current.id}/advance`, { note }, atScreenwritingFinal && isDirector ? "编剧定稿已锁定，进入导演定调" : atScreenwritingFinal ? "创作已完成" : atDirectorStoryboard ? "导演交付包已生成" : "已进入下一步")}>{atScreenwritingFinal || atDirectorStoryboard ? <Check size={14} /> : <ArrowRight size={14} />}{nextActionLabel}</button>
                  </div>
                </div>
              )}

              {current.status === "complete" && <div className="inspiration-complete"><Check size={18} /><div><strong>{current.delivery ? "这部 AI 短片已完成导演交付" : "这颗灵感已经长成剧本"}</strong><small>{current.delivery ? `完整 8 步编剧 + 5 步导演，${current.directorOutputs.find((item) => item.stage === "storyboard")?.shots.length ?? 0} 个镜头已交付` : "完整八步创作全案与定稿已保存到项目目录 / 灵感漫剧"}</small></div><div className="inspiration-delivery-actions"><a className="secondary-button" href={`${API}/api/inspiration/projects/${project.id}/sessions/${current.id}/export`}><FileText size={14} /> 定稿</a>{current.delivery && <><a className="primary-button" href={`${API}/api/inspiration/projects/${project.id}/sessions/${current.id}/director/workbook`}><FileSpreadsheet size={14} /> 导演分镜</a><a className="secondary-button" href={`${API}/api/inspiration/projects/${project.id}/sessions/${current.id}/director/package`}><Database size={14} /> AI 生成包</a><button className="secondary-button" type="button" onClick={onOpenProduction}><MonitorPlay size={14} /> 进入生产</button></>}</div></div>}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function ScriptPipelineWorkbench({
  project,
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
  const [mode, setMode] = useState<"15s" | "30s">(storyboardAutomationSettings.breakdownMode ?? "15s");
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedEpisode, setSelectedEpisode] = useState<number | null>(null);
  const [remakeDraft, setRemakeDraft] = useState<BreakdownRemakeDraft | null>(null);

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

  const artifacts = summary?.artifacts ?? [];
  const runs = summary?.runs ?? [];
  const importedBatches = artifacts
    .filter((artifact) => artifact.kind === "episode_batch" && artifact.status === "approved" && artifact.metadata?.directScriptImport === true)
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
  const completeEpisodes = new Set(importedBatches.flatMap((artifact) =>
    ((artifact.metadata?.episodeNumbers as number[] | undefined) ?? []).map(Number),
  ));
  const pendingEpisodes = importedEpisodes.filter((episode) => !completeEpisodes.has(episode));
  const latestRunFor = (artifact: WritingArtifactView) => runs
    .filter((run) => run.stage === "shot_breakdown" && run.scopeKey === artifact.scopeKey && recordText(run.expectedSchema, "breakdownMode") === mode)
    .sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""))[0];
  const breakdownFor = (artifact: WritingArtifactView) => artifacts
    .filter((candidate) =>
      candidate.kind === "shot_breakdown" && candidate.scopeKey === artifact.scopeKey &&
      recordText(candidate.metadata, "breakdownMode") === mode && !["legacy", "stale"].includes(candidate.status ?? ""),
    )
    .sort((left, right) => (right.version ?? 0) - (left.version ?? 0))[0];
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
      }>(`/api/writing/projects/${project.id}/scripts/import-path`, {
        method: "POST",
        body: JSON.stringify({ path: scriptPath.trim() }),
      });
      await refresh();
      const pending = result.incompleteBatches.length
        ? `；${result.incompleteBatches.map((item) => `${item.scopeKey} 缺 EP${item.missingEpisodes.map((episode) => String(episode).padStart(3, "0")).join("、EP")}`).join("；")}`
        : "";
      const skipped = result.skippedVersions.length
        ? `；已自动忽略 ${result.skippedVersions.length} 个旧版本`
        : "";
      onToast("ok", `已识别 ${result.count} 集，生成 ${result.completeBatches.length} 个正式批次${skipped}${pending}`);
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "剧本导入失败");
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
    const originalCounts = Object.fromEntries(episodeNumbers.map((episode) => {
      const visibleCount = storyboardShots.filter((shot) => shot.episodeNumber === episode).length;
      const storedCount = Number(metadataCounts[String(episode)] ?? 0);
      return [episode, Number.isInteger(storedCount) && storedCount > 0
        ? storedCount
        : visibleCount || (mode === "15s" ? 6 : 1)];
    }));
    setRemakeDraft({
      sourceArtifact: artifact,
      breakdownArtifactId: output.id,
      scopeKey: artifact.scopeKey ?? "当前批次",
      episodeNumbers,
      originalCounts,
      targetCounts: { ...originalCounts },
      note: "",
    });
  };

  const applyRemakeCountPreset = (delta: -1 | 0 | 1) => {
    setRemakeDraft((current) => current ? {
      ...current,
      targetCounts: Object.fromEntries(current.episodeNumbers.map((episode) => [
        episode,
        mode === "15s"
          ? 6
          : Math.max(1, current.originalCounts[episode] + delta),
      ])),
    } : null);
  };

  const updateRemakeCount = (episode: number, count: number) => {
    setRemakeDraft((current) => current ? {
      ...current,
      targetCounts: {
        ...current.targetCounts,
        [episode]: mode === "15s" ? 6 : Math.max(1, Math.round(count) || 1),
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
          autoExecute: true,
          idempotencyKey: `storyboard-remake:${remakeDraft.breakdownArtifactId}:${crypto.randomUUID()}`,
          sourceBreakdownArtifactId: remakeDraft.breakdownArtifactId,
          shotCountTargets: mode === "30s"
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

  const availableEpisodes = [...new Set(storyboardShots.map((shot) => shot.episodeNumber))].sort((left, right) => left - right);
  const activeEpisode = selectedEpisode && availableEpisodes.includes(selectedEpisode) ? selectedEpisode : availableEpisodes[0] ?? null;
  const episodeShots = storyboardShots.filter((shot) => shot.episodeNumber === activeEpisode).sort((left, right) => left.shotNumber - right.shotNumber);

  return (
    <div className="writing-workbench script-pipeline-workbench">
      <section className="writing-hero script-pipeline-hero">
        <div className="writing-hero-copy">
          <span className="writing-kicker"><Upload size={14} /> 剧本转分镜</span>
          <h2>上传成稿，直接进入故事板与视频</h2>
          <p>系统只做集数识别、连续五集归档和格式适配，不再生成、续写或审改剧情。</p>
        </div>
        <div className="writing-hero-stat"><strong>{recognizedEpisodes.length}</strong><span>{usesOverseasWorkflow ? "已识别集数" : "已识别剧本"}</span></div>
      </section>

      <section className="script-pipeline-steps" aria-label="剧本转分镜流程">
        <span><b>1</b> 上传剧本</span><ArrowRight size={15} />
        <span><b>2</b> 按集归档</span><ArrowRight size={15} />
        <span><b>3</b> 选择 15 / 30 秒</span><ArrowRight size={15} />
        <span><b>4</b> 自动关联故事板与视频</span>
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
          <div><p className="eyebrow">中文开发稿 · 资产回填结果</p><h3>项目资产库</h3></div>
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
            {(["character_individual", "character_ensemble", "scene", "prop"] as const).map((kind) => {
              const items = projectAssetDefinitions.filter((item) => item.kind === kind);
              if (!items.length) return null;
              const label = kind === "character_individual" ? "单人人设" : kind === "character_ensemble" ? "同工种群像" : kind === "scene" ? "场景" : "道具";
              return <div key={kind}><strong>{label} · {items.length}</strong><p>{items.map((item) => item.canonicalName).join("、")}</p></div>;
            })}
          </div>
          <div className="asset-library-footer">
            <small>{projectAssetPlan.summary.blockedCount > 0 ? `已有定义，但 ${projectAssetPlan.summary.blockedCount} 个图片变体仍待参考图或生成；不会用空图冒充已完成资产。` : "所有图片变体均已就绪。"}</small>
            <button type="button" className="primary-button" onClick={onOpenAssetLibrary}><ImagePlus size={14} /> 打开完整资产库</button>
          </div>
        </> : <div className="storyboard-prompt-empty"><Database size={26} /><strong>资产计划尚未回填</strong><p>先识别上方中文开发稿，系统会建立单人人设、职业群像、场景和道具。</p></div>}
      </section>}

      <section className="writing-card script-import-card">
        <div className="section-title">
          <div><p className="eyebrow">{usesOverseasWorkflow ? "英文执行稿 · 尚未提供" : "只接收你的正式成稿"}</p><h3>{usesOverseasWorkflow ? "上传英文执行稿目录或 ZIP" : "上传剧本目录或 ZIP"}</h3></div>
          <span className="status-badge status-success">TXT · MD · DOCX</span>
        </div>
        <label>
          本机剧本路径
          <div className="path-input script-path-input">
            <input value={scriptPath} onChange={(event) => setScriptPath(event.target.value)} placeholder={usesOverseasWorkflow ? "选择 scripts_en 目录、英文执行稿文件或 ZIP" : "例如：/项目/剧本 或 /项目/剧本.zip"} />
            <button
              type="button"
              disabled={busy === "choose-script-directory"}
              onClick={() => void chooseScriptDirectory()}
            >
              {busy === "choose-script-directory" ? <LoaderCircle className="spin" size={15} /> : <FolderOpen size={15} />}
              {busy === "choose-script-directory" ? "选择中…" : "选择文件夹"}
            </button>
          </div>
        </label>
        <div className="script-import-actions">
          <button type="button" className="primary-button" disabled={!scriptPath.trim() || busy === "import"} onClick={() => void importScripts()}>
            {busy === "import" ? <LoaderCircle className="spin" size={15} /> : <FolderOpen size={15} />} 识别并按集归档
          </button>
          <small>可一集一个文件，也可在同一文件中用“第1集 / EP001”分段；同集存在 V1、V2 等版本时只导入最高版本，没有版本号时按文件更新时间选择；每连续 5 集自动组成一个可转分镜批次。</small>
        </div>
        {pendingEpisodes.length > 0 && <div className="writing-notice"><AlertTriangle size={16} /><div><strong>有未满 5 集的批次</strong><p>已保存 EP{pendingEpisodes.map((episode) => String(episode).padStart(3, "0")).join("、EP")}；补齐同组剧本后再次导入即可。</p></div></div>}
      </section>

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
            return <article key={artifact.id}>
              <div><span>正式剧本</span><strong>{artifact.scopeKey}</strong></div>
              <p>{output ? `${mode === "15s" ? "15 秒" : "30 秒"}提示词已关联故事板` : run?.status === "failed" ? friendlyBreakdownError(run.errorMessage) : working ? run?.progressMessage ?? "正在生成并校验" : "等待生成分镜提示词"}</p>
              {output ? <div className="breakdown-batch-actions">
                <button type="button" className="secondary-button" disabled={working || busy === `breakdown-${artifact.id}`} onClick={() => onOpenStoryboards(((artifact.metadata?.episodeNumbers as number[] | undefined) ?? [])[0])}>
                  <Film size={14} /> 查看故事板
                </button>
                <button type="button" className="primary-button remake-breakdown-button" disabled={working || busy === `breakdown-${artifact.id}`} onClick={() => openBreakdownRemake(artifact, output)}>
                  {busy === `breakdown-${artifact.id}` || working ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />} 重制拆镜
                </button>
              </div> : <button type="button" className="primary-button" disabled={working || busy === `breakdown-${artifact.id}`} onClick={() => void startBreakdown(artifact)}>
                {busy === `breakdown-${artifact.id}` || working ? <LoaderCircle className="spin" size={14} /> : <Sparkles size={14} />}
                {run?.status === "failed" ? "重新生成" : `生成 ${mode === "15s" ? "15 秒" : "30 秒"}分镜`}
              </button>}
            </article>;
          })}
          {!importedBatches.length && <div className="storyboard-prompt-empty"><FileText size={26} /><strong>{usesOverseasWorkflow && developmentDocument ? "中文开发稿已回填，英文执行稿尚未导入" : "还没有完整剧本批次"}</strong><p>{usesOverseasWorkflow && developmentDocument ? "当前不会提前拆镜；英文台词本地化并通过与中文开发稿的一致性校验后，才进入自动分镜。" : "上传连续五集剧本后，这里会自动出现可生成的批次。"}</p></div>}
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
      {remakeDraft && <div className="modal-backdrop" role="presentation" onMouseDown={() => busy ? undefined : setRemakeDraft(null)}>
        <section className="modal breakdown-remake-modal" role="dialog" aria-modal="true" aria-labelledby="breakdown-remake-title" onMouseDown={(event) => event.stopPropagation()}>
          <div className="modal-head">
            <div><p className="eyebrow">{remakeDraft.scopeKey}</p><h3 id="breakdown-remake-title">重制拆镜</h3><p>重新调整 shot 数量和节奏，不改动正式剧本正文。</p></div>
            <button type="button" className="icon-button" aria-label="关闭" disabled={Boolean(busy)} onClick={() => setRemakeDraft(null)}><X size={16} /></button>
          </div>
          {mode === "30s" ? <>
            <div className="remake-preset-grid" role="group" aria-label="快速调整shot数量">
              <button type="button" onClick={() => applyRemakeCountPreset(-1)}><Minus size={15} /><strong>整体更少</strong><small>每集减少 1 条</small></button>
              <button type="button" onClick={() => applyRemakeCountPreset(0)}><RefreshCw size={15} /><strong>保持数量</strong><small>只重做节奏与内容</small></button>
              <button type="button" onClick={() => applyRemakeCountPreset(1)}><Plus size={15} /><strong>整体更多</strong><small>每集增加 1 条</small></button>
            </div>
            <div className="remake-count-list">
              <div className="remake-count-head"><span>集数</span><span>当前</span><span>目标 shot 数</span></div>
              {remakeDraft.episodeNumbers.map((episode) => <div className="remake-count-row" key={episode}>
                <strong>EP{String(episode).padStart(3, "0")}</strong>
                <span>{remakeDraft.originalCounts[episode]} 条</span>
                <div className="remake-count-stepper">
                  <button type="button" aria-label={`减少EP${episode}的shot数量`} onClick={() => updateRemakeCount(episode, remakeDraft.targetCounts[episode] - 1)}><Minus size={13} /></button>
                  <input aria-label={`EP${episode}目标shot数量`} type="number" min={1} value={remakeDraft.targetCounts[episode]} onChange={(event) => updateRemakeCount(episode, Number(event.target.value))} />
                  <button type="button" aria-label={`增加EP${episode}的shot数量`} onClick={() => updateRemakeCount(episode, remakeDraft.targetCounts[episode] + 1)}><Plus size={13} /></button>
                </div>
              </div>)}
            </div>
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
  const [activeSurface, setActiveSurface] = useState<"inspiration" | "writing" | "production" | "editing">("inspiration");
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [wardrobePreviewState, setWardrobePreviewState] = useState<{
    projectId: string;
    preview: WardrobePlanPreview;
  } | null>(null);
  const [developmentScriptPath, setDevelopmentScriptPath] = useState("");
  const [developmentAssetPreview, setDevelopmentAssetPreview] = useState<DevelopmentAssetPreview | null>(null);
  const [costumeSceneContexts, setCostumeSceneContexts] = useState<Record<string, string>>({});
  const [showProject, setShowProject] = useState(false);
  const [showTask, setShowTask] = useState(false);
  const [showStoryboardImport, setShowStoryboardImport] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [projectMenuId, setProjectMenuId] = useState<string | null>(null);
  const [storyboardEpisode, setStoryboardEpisode] = useState(1);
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
  const [projectDraft, setProjectDraft] = useState<{ name: string; rootPath: string; visualStyle: ProjectVisualStyle; visualStyleNotes: string }>({ name: "", rootPath: "", visualStyle: "modern", visualStyleNotes: "" });
  const importRef = useRef<HTMLInputElement>(null);
  const videoOutputRootRef = useRef<HTMLInputElement>(null);
  const storyboardPromptRootRef = useRef<HTMLInputElement>(null);
  const roughCutDraftRootRef = useRef<HTMLInputElement>(null);
  const jimengCanvasRef = useRef<HTMLInputElement>(null);
  const jimengCanvasRef2 = useRef<HTMLInputElement>(null);
  const xiaoyunqueCanvasRef = useRef<HTMLInputElement>(null);
  const xiaoyunqueCanvasRef2 = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api<DashboardData>("/api/dashboard");
      setData(next);
      setSelectedProjectId((current) => current ?? next.projects[0]?.id ?? null);
    } catch (error) {
      setToast({
        tone: "error",
        text: error instanceof Error ? error.message : "本地核心服务未启动",
      });
    }
  }, []);

  const openCreatedProject = useCallback((project: Project) => {
    setData((current) => current ? {
      ...current,
      projects: [...current.projects.filter((item) => item.id !== project.id), project],
    } : current);
    setSelectedProjectId(project.id);
    setActiveSurface("inspiration");
  }, []);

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
    const episodes = data?.storyboardShots
      .filter((shot) => shot.projectId === selectedProjectId)
      .map((shot) => shot.episodeNumber)
      .sort((a, b) => a - b) ?? [];
    const syncEpisode = window.setTimeout(
      () =>
        setStoryboardEpisode((current) =>
          episodes.includes(current) ? current : episodes[0] ?? 1,
        ),
      0,
    );
    return () => window.clearTimeout(syncEpisode);
  }, [selectedProjectId, data?.storyboardShots]);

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
    xiaoyunqueAccountId === "auto"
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
  const projectTasks = useMemo(
    () => data?.tasks.filter((task) => task.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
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
    () => data?.storyboardShots.filter((shot) => shot.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const projectStoryboardSlots = useMemo(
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
    () => data?.projectAssetDefinitions.filter((item) => item.projectId === selectedProjectId) ?? [],
    [data, selectedProjectId],
  );
  const projectAssetVariants = useMemo(
    () => data?.projectAssetVariants.filter((item) => item.projectId === selectedProjectId) ?? [],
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
  const projectRoughCuts = useMemo(
    () =>
      (data?.roughCuts.filter((batch) => batch.projectId === selectedProjectId) ?? [])
        .sort((left, right) => left.batchStart - right.batchStart),
    [data, selectedProjectId],
  );
  const projectSubtitleEraseSettings = data?.subtitleEraseSettings
    .find((settings) => settings.projectId === selectedProjectId) ?? null;
  const projectSubtitleEraseJobs = useMemo(
    () => (data?.subtitleEraseJobs.filter((job) => job.projectId === selectedProjectId) ?? [])
      .sort((left, right) => left.episodeNumber - right.episodeNumber || left.shotNumber - right.shotNumber),
    [data, selectedProjectId],
  );
  const projectCaptionSettings = data?.captionSettings
    .find((settings) => settings.projectId === selectedProjectId) ?? null;
  const projectCaptionJobs = useMemo(
    () => (data?.captionJobs.filter((job) => job.projectId === selectedProjectId) ?? [])
      .sort((left, right) => right.episodeNumber - left.episodeNumber || right.createdAt.localeCompare(left.createdAt)),
    [data, selectedProjectId],
  );
  const storyboardEpisodeNumbers = useMemo(
    () =>
      [...new Set([
        ...projectStoryboardShots.map((shot) => shot.episodeNumber),
        ...projectAssetOccurrences.map((item) => item.episodeNumber),
      ])].sort(
        (a, b) => a - b,
      ),
    [projectStoryboardShots, projectAssetOccurrences],
  );
  const visibleStoryboardShots = useMemo(
    () => projectStoryboardShots.filter(
      (shot) => shot.episodeNumber === storyboardEpisode,
    ),
    [projectStoryboardShots, storyboardEpisode],
  );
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
  const episodeVisualReferenceLabel = episodeUsesCharacterStaging
    ? "手选视觉参考"
    : "八宫格";
  const generatedStoryboardShots = visibleStoryboardShots.filter(
    (shot) => shot.status === "generated" && Boolean(shot.outputPath),
  );
  const latestVideoTaskByShot = useMemo(() => {
    const latest = new Map<string, GenerationTask>();
    for (const task of projectTasks) {
      latest.set(
        `${task.episodeNumber}:${task.shotNumber}:${task.platform}:${
          task.platform === "jimeng"
            ? task.jimengAccountId
            : task.xiaoyunqueAccountId
        }`,
        task,
      );
    }
    return latest;
  }, [projectTasks]);
  const visibleStoryboardSlots = projectStoryboardSlots.filter(
    (slot) => slot.episodeNumber === storyboardEpisode && slot.state !== "ignored",
  );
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
  const generatingCyberAssetSlots = generatingStoryboardSlots.filter(
    (slot) => slot.generationProvider === "cyber",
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
    const finished = generated + failed + skipped;
    return {
      total,
      generated,
      failed,
      skipped,
      queued,
      activeShot,
      finished,
      percent: total ? Math.round((finished / total) * 100) : 0,
      isRunning: Boolean(activeShot),
    };
  }, [visibleStoryboardShots]);
  const failureEpisodeAlerts = useMemo(() => {
    const latestFailureByShot = new Map<string, GenerationTask>();
    for (const task of projectTasks) {
      if (task.status !== "failed" || task.retryCount < 3) continue;
      const key = `${task.episodeNumber}:${task.shotNumber}`;
      const current = latestFailureByShot.get(key);
      if (!current || task.version > current.version) {
        latestFailureByShot.set(key, task);
      }
    }
    const grouped = new Map<number, GenerationTask[]>();
    for (const task of latestFailureByShot.values()) {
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
  }, [projectTasks]);
  const activeBatch =
    data?.batches.find(
      (batch) => batch.projectId === selectedProjectId && ["running", "paused"].includes(batch.status),
    ) ?? null;
  const completed = projectTasks.filter((task) =>
    ["awaiting_review", "approved"].includes(task.status),
  ).length;
  const active = projectTasks.filter((task) =>
    ["submitting", "generating", "downloading"].includes(task.status),
  ).length;
  const attention = projectTasks.filter((task) =>
    ["failed", "blocked", "needs_reconcile"].includes(task.status),
  ).length;

  const runAction = async (key: string, action: () => Promise<unknown>, success: string) => {
    setBusy(key);
    try {
      await action();
      await refresh();
      setToast({ tone: "ok", text: success });
    } catch (error) {
      setToast({ tone: "error", text: error instanceof Error ? error.message : "操作失败" });
    } finally {
      setBusy(null);
    }
  };

  const updateRoughCutSettings = (values: {
    enabled?: boolean;
    draftRoot?: string;
    analysisModel?: string;
  }, success: string) => {
    if (!selectedProject) return;
    void runAction(
      "rough-cut-settings",
      () => api(`/api/projects/${selectedProject.id}/rough-cut-settings`, {
        method: "PATCH",
        body: JSON.stringify(values),
      }),
      success,
    );
  };

  const rebuildRoughCut = (batchId: string, preview = false) =>
    runAction(
      `rough-cut-${batchId}`,
      () => api(`/api/rough-cuts/${batchId}/rebuild`, {
        method: "POST",
        body: JSON.stringify({ preview }),
      }),
      preview ? "测试草稿已生成，请在剪映中打开验证" : "粗剪草稿已重建",
    );

  const updateSubtitleEraseSettings = (values: {
    enabled?: boolean; autoSubmitConfirmed?: boolean; confirmPointSpend?: boolean; detectionModel?: string;
  }, success: string) => {
    if (!selectedProject) return;
    void runAction("subtitle-erase-settings", () => api(
      `/api/projects/${selectedProject.id}/subtitle-erase-settings`, {
        method: "PATCH", body: JSON.stringify(values),
      }), success);
  };

  const resolveSubtitleJob = (jobId: string, hasSubtitles: boolean) => void runAction(
    `subtitle-erase-${jobId}`,
    () => api(`/api/subtitle-erase/${jobId}/resolve`, {
      method: "POST", body: JSON.stringify({ hasSubtitles }),
    }),
    hasSubtitles ? "已标记有字幕，将按设置进入擦除" : "已标记无字幕，可使用原片粗剪",
  );

  const updateCaptionSettings = (values: { enabled?: boolean; scriptRoot?: string }, success: string) => {
    if (!selectedProject) return;
    void runAction("caption-settings", () => api(
      `/api/projects/${selectedProject.id}/caption-settings`, {
        method: "PATCH", body: JSON.stringify(values),
      }), success);
  };

  const queueCaptionJob = (batchId: string, episodeNumber: number) => {
    if (!selectedProject) return;
    void runAction(`caption-${batchId}-${episodeNumber}`, async () => {
      const result = await api<{ codexDeepLink: string }>(
        `/api/projects/${selectedProject.id}/caption-jobs`, {
          method: "POST", body: JSON.stringify({ roughCutBatchId: batchId, episodeNumber }),
        });
      if (result.codexDeepLink) window.location.href = result.codexDeepLink;
      return result;
    }, `已生成第${episodeNumber}集字幕工单并打开 Codex`);
  };

  const resolveRoughCutEdit = (
    batchId: string,
    action: "lock" | "preserve_and_regenerate" | "discard_and_regenerate",
  ) => {
    if (action === "discard_and_regenerate" &&
      !window.confirm("确定放弃这份草稿的人工改动？原稿会被移到片场引擎备份目录。")) return;
    void runAction(
      `rough-cut-conflict-${batchId}`,
      () => api(`/api/rough-cuts/${batchId}/resolve-edit`, {
        method: "POST",
        body: JSON.stringify({ action, confirmDiscard: action === "discard_and_regenerate" }),
      }),
      action === "lock" ? "已锁定人工草稿" : "冲突已处理，自动草稿已重建",
    );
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
        setProjectDraft({ name: "", rootPath: "", visualStyle: "modern", visualStyleNotes: "" });
      },
      "项目已创建",
    );
  };

  const removeProject = async (project: Project) => {
    setProjectMenuId(null);
    const confirmed = window.confirm(`确定从片场引擎中删除项目“${project.name}”？\n\n项目文件会保留在本机：\n${project.rootPath}`);
    if (!confirmed) return;
    await runAction(
      `delete-project-${project.id}`,
      async () => {
        await api(`/api/projects/${project.id}`, { method: "DELETE" });
        if (selectedProjectId === project.id) {
          setSelectedProjectId(data.projects.find((item) => item.id !== project.id)?.id ?? null);
        }
      },
      `已删除项目“${project.name}”，本机文件已保留`,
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
    await runAction(
      "storyboard-import",
      async () => {
        for (const item of storyboardFiles) {
          const body = new FormData();
          body.append("file", item.file);
          await api(
            `/api/storyboards/import?projectId=${selectedProjectId}&episodeNumber=${item.episodeNumber}`,
            { method: "POST", body },
          );
        }
        setStoryboardEpisode(storyboardFiles[0].episodeNumber);
        setStoryboardFiles([]);
        setShowStoryboardImport(false);
      },
      `已导入 ${storyboardFiles.length} 个分镜提示词文件，并按 shot 拆分任务`,
    );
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
      () => api(`/api/projects/${selectedProjectId}/development-assets/generate`, {
        method: "POST",
        body: JSON.stringify({ provider: "auto", variantIds }),
      }),
      single ? "该资产已单独进入生成队列" : "可生成的项目资产已进入队列；缺少主角身份参考的变体不会误生成",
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
    if (!variant.sourceSlotId) {
      setToast({ tone: "error", text: "该资产尚未建立生产槽，请重新应用中文开发稿资产计划" });
      return;
    }
    const body = new FormData();
    body.append("file", file);
    await runAction(
      `project-asset-upload-${variant.id}`,
      () => api(`/api/storyboard-assets/${variant.sourceSlotId}/image`, { method: "POST", body }),
      "该资产成品图已单独上传并回填到资产库",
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
          "cyber_ready",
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
    const provider = shot.generationProvider ?? "codex";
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
    referenceKind: Exclude<StoryboardReferenceKind, "eight_panel">,
    shotIds?: string[],
  ) => {
    if (!selectedProjectId) return;
    const labels: Record<Exclude<StoryboardReferenceKind, "eight_panel">, string> = {
      character_staging: "角色站位图",
      white_model: "白膜故事板",
      line_art: "线稿故事板",
    };
    setBusy(`storyboard-choice-${referenceKind}`);
    try {
      const result = await api<{ status: string; message: string; threadUrl?: string }>(
        "/api/storyboards/prepare",
        {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            shotIds,
            referenceKind,
            provider: "codex",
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

  const generateStoryboardsWithCyber = async (shotIds?: string[]) => {
    if (!selectedProjectId) return;
    await runAction(
      "storyboard-cyber",
      () =>
        api("/api/storyboards/prepare", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber: storyboardEpisode,
            shotIds,
            provider: "cyber",
          }),
        }),
      `已启动 Cyber · gpt-image-2-2k ${episodeVisualReferenceLabel}生成${
        shotIds?.length ? `（${shotIds.length} 张）` : ""
      }`,
    );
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
            platform,
            jimengAccountId: accountId,
            xiaoyunqueAccountId: accountId,
            shotIds,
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
    provider: "auto" | "grsai" | "cyber" = "auto",
  ) => {
    if (!selectedProjectId) return;
    const count = slotIds?.length ?? generatableStoryboardSlots.length;
    const isGrsai = provider === "grsai";
    const isCyber = provider === "cyber";
    await runAction(
      slotIds?.length
        ? `${isGrsai ? "grsai" : isCyber ? "cyber" : "codex"}-asset-${slotIds[0]}`
        : `${isGrsai ? "grsai" : isCyber ? "cyber" : "codex"}-assets`,
      async () => {
        const selectedSlots = slotIds?.length
          ? projectStoryboardSlots.filter((slot) => slotIds.includes(slot.id))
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
                slotIds: storyboardSlots.map((slot) => slot.id),
                provider,
              }),
            });
          }
          return { count: preproduction.length + storyboardSlots.length };
        }
        return api("/api/storyboards/generate-assets", {
          method: "POST",
          body: JSON.stringify({ projectId: selectedProjectId, episodeNumber: storyboardEpisode, slotIds, provider }),
        });
      },
      isGrsai
        ? `已交给 GRS AI · gpt-image-2 生成 ${count} 张资产图，完成后会自动回填`
        : isCyber
          ? `已交给 Cyber · gpt-image-2-2k 生成 ${count} 张资产图，完成后会自动回填`
        : `已交给本机 Codex 排队生成 ${count} 张资产图；网络失败会自动切换 GRS AI`,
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
            slotIds: slots.map((slot) => slot.id),
            provider,
          }),
        }),
      slots.length === 1
        ? `已保留旧图，并重新生成“${slots[0].entityName}”`
        : `已保留旧图，并重新生成本集 ${slots.length} 张场景正反面`,
    );
  };

  const openStoryboardEpisode = async (episodeNumber: number) => {
    setStoryboardEpisode(episodeNumber);
    if (!selectedProjectId) return;
    try {
      const result = await api<{ count: number }>(
        "/api/storyboards/inherit-assets",
        {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProjectId,
            episodeNumber,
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
          className={`inspiration-sidebar-entry ${activeSurface === "inspiration" ? "active" : ""}`}
          onClick={() => setActiveSurface("inspiration")}
        >
          <span><Lightbulb size={18} /></span>
          <span><strong>灵感漫剧</strong><small>一句话创建独立项目</small></span>
          <ArrowRight size={14} />
        </button>

        <button className="new-project" onClick={() => setShowProject(true)}>
          <Plus size={17} /> 新建项目
        </button>

        <nav className="project-nav" aria-label="项目">
          <p className="nav-label">项目空间</p>
          {data.projects.map((project) => {
            const count = data.tasks.filter((task) => task.projectId === project.id).length;
            return (
              <div key={project.id} className={`project-item-wrap ${activeSurface !== "inspiration" && project.id === selectedProjectId ? "active" : ""}`}>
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
                    <small>{count} 个镜头任务</small>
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
                  <button type="button" className="danger" disabled={busy === `delete-project-${project.id}`} onClick={() => void removeProject(project)}><Trash2 size={14} /> 删除项目</button>
                  <small>只从列表移除，保留本机文件</small>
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
        {activeSurface !== "inspiration" && <nav className="surface-switcher" aria-label="项目工作区">
          <button
            type="button"
            className={activeSurface === "writing" ? "active" : ""}
            onClick={() => setActiveSurface("writing")}
          >
            <Upload size={15} /> 剧本转分镜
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
        {activeSurface !== "inspiration" && <header className="topbar">
          <div>
            <p className="eyebrow">
              {activeSurface === "inspiration"
                ? "从一句话到剧本"
                : activeSurface === "writing"
                  ? "从成稿到分镜"
                : activeSurface === "production"
                  ? "视频素材调度台"
                  : "剪映自动剪辑台"}
            </p>
            <h1>{selectedProject?.name ?? "欢迎来到片场引擎"}</h1>
            {selectedProject && activeSurface === "inspiration" && (
              <div className="project-output-path">
                <Lightbulb size={13} />
                <span>短片流程：8 步编剧 → 导演定调 → 节奏 → 剧本微调 → 分镜 → 九列表 + AI 生成包</span>
              </div>
            )}
            {selectedProject && activeSurface === "writing" && (
              <div className="project-output-path">
                <Upload size={13} />
                <span>剧本流程：上传成稿 → 按集数归档 → 选择 15 / 30 秒拆镜 → 自动关联故事板与视频</span>
              </div>
            )}
            {selectedProject && activeSurface === "production" && (
              <div className="project-output-path">
                <FolderOpen size={13} />
                <span title={selectedProject.videoOutputRoot}>
                  视频归档：
                  {selectedProject.videoOutputRoot || "尚未设置"}
                  {" / <集数> / <集数>-shot XX.mp4"}
                </span>
                <button type="button" onClick={() => setShowSettings(true)}>
                  修改
                </button>
              </div>
            )}
            {selectedProject && activeSurface === "editing" && (
              <div className="project-output-path">
                <Scissors size={13} />
                <span title={projectRoughCutSettings?.draftRoot || undefined}>
                  剪映草稿：{projectRoughCutSettings?.draftRoot || "自动探测本机剪映草稿目录"}
                </span>
                <button type="button" onClick={() => setShowSettings(true)}>
                  修改
                </button>
              </div>
            )}
          </div>
          {activeSurface === "production" && <div className="top-actions">
            <button
              className="secondary-button"
              disabled={!selectedProjectId}
              onClick={() => setShowStoryboardImport(true)}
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

        {selectedProject ? (
          activeSurface === "inspiration" ? (
            <InspirationWorkbench
              key={selectedProject.id}
              project={selectedProject}
              onProjectCreated={openCreatedProject}
              onOpenProduction={() => setActiveSurface("production")}
              onToast={(tone, text) => setToast({ tone, text })}
            />
          ) : activeSurface === "writing" ? (
            <ScriptPipelineWorkbench
              key={selectedProject.id}
              project={selectedProject}
              usesOverseasWorkflow={selectedProjectUsesOverseasWorkflow}
              storyboardAutomationSettings={projectStoryboardAutomationSettings}
              storyboardShots={projectStoryboardShots}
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
                setActiveSurface("production");
                window.setTimeout(
                  () => document.getElementById("project-asset-library")?.scrollIntoView({ behavior: "smooth", block: "start" }),
                  0,
                );
              }}
              onToast={(tone, text) => setToast({ tone, text })}
            />
          ) : <>
            {activeSurface === "production" && <>
            <section className="overview-grid">
              <article className="metric-card">
                <span className="metric-icon violet"><MonitorPlay size={19} /></span>
                <div><small>全部镜头</small><strong>{projectTasks.length}</strong></div>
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
                <em>{projectTasks.length ? Math.round((completed / projectTasks.length) * 100) : 0}% 完成</em>
              </article>
              <article className="metric-card">
                <span className="metric-icon amber"><AlertTriangle size={19} /></span>
                <div><small>需要处理</small><strong>{attention}</strong></div>
                <em>不会重复扣费</em>
              </article>
            </section>
            </>}

            {activeSurface === "editing" && <>
            <section className="rough-cut-panel">
              <div className="rough-cut-head">
                <div>
                  <p className="eyebrow">自动智能粗剪</p>
                  <h2>每 10 集一份剪映草稿</h2>
                  <small>
                    按集数 → Shot 排序，只保守去除明显坏头坏尾，素材仍从原目录读取。
                  </small>
                </div>
                <div className="rough-cut-master">
                  <span>{projectRoughCutSettings?.enabled ? "自动刷新已开启" : "默认关闭"}</span>
                  <button
                    type="button"
                    aria-label={projectRoughCutSettings?.enabled ? "停用自动粗剪" : "启用自动粗剪"}
                    className={projectRoughCutSettings?.enabled ? "toggle on" : "toggle"}
                    disabled={busy === "rough-cut-settings"}
                    onClick={() => updateRoughCutSettings(
                      { enabled: !projectRoughCutSettings?.enabled },
                      projectRoughCutSettings?.enabled ? "自动粗剪已停用" : "已启用；首次仅生成分析预览",
                    )}
                  ><span /></button>
                </div>
              </div>

              <div className="subtitle-erase-strip">
                <div className="subtitle-erase-summary">
                  <ShieldCheck size={19} />
                  <div>
                    <strong>SoundView 智能擦除 · 剪映前置</strong>
                    <small>只上传明确检测到硬字幕的视频；成片以“原名-智能擦除.mp4”回存原文件夹，原片永不覆盖。</small>
                  </div>
                </div>
                <div className="subtitle-erase-controls">
                  <button className="secondary-button" disabled={busy === "soundview-login"} onClick={() => void runAction(
                    "soundview-login", () => api("/api/subtitle-erase/open-login", { method: "POST" }),
                    "已打开片场引擎专用 SoundView 登录窗口",
                  )}><LogIn size={14} />登录 SoundView</button>
                  <label>
                    <span>{projectSubtitleEraseSettings?.enabled ? "字幕检测已启用" : "字幕检测已停用"}</span>
                    <button type="button" className={projectSubtitleEraseSettings?.enabled ? "toggle on" : "toggle"}
                      disabled={busy === "subtitle-erase-settings"}
                      onClick={() => updateSubtitleEraseSettings({ enabled: !projectSubtitleEraseSettings?.enabled },
                        projectSubtitleEraseSettings?.enabled ? "已停用字幕检测" : "已启用字幕检测")}
                    ><span /></button>
                  </label>
                  <label>
                    <span>{projectSubtitleEraseSettings?.autoSubmitConfirmed ? "自动付积分已确认" : "自动上传未确认"}</span>
                    <button type="button" className={projectSubtitleEraseSettings?.autoSubmitConfirmed ? "toggle on" : "toggle"}
                      disabled={busy === "subtitle-erase-settings"}
                      onClick={() => {
                        const enable = !projectSubtitleEraseSettings?.autoSubmitConfirmed;
                        if (enable && !window.confirm("确认允许片场引擎把检测到硬字幕的视频上传 SoundView？服务目前约 50 积分/分钟，处理结果会下载回原文件夹且不覆盖原片。")) return;
                        updateSubtitleEraseSettings({ autoSubmitConfirmed: enable, confirmPointSpend: enable },
                          enable ? "已确认自动字幕擦除积分消费" : "已停止自动上传与积分消费");
                      }}
                    ><span /></button>
                  </label>
                </div>
                {projectSubtitleEraseJobs.length > 0 && (
                  <details className="subtitle-erase-jobs">
                    <summary>查看 {projectSubtitleEraseJobs.length} 条字幕检测 / 擦除记录</summary>
                    <div>
                      {projectSubtitleEraseJobs.map((job) => {
                        const jobBusy = busy === `subtitle-erase-${job.id}`;
                        return <article key={job.id}>
                          <div>
                            <strong>{formatEpisode(job.episodeNumber)} · {formatShot(job.shotNumber)}</strong>
                            <span className={`subtitle-job-status subtitle-job-${job.status}`}>{subtitleEraseStatusMeta[job.status]}</span>
                            <small title={job.processedPath ?? job.sourcePath}>
                              {job.status === "completed" ? `轨道使用：${job.processedPath}` : job.detectionReasons.join("；") || job.errorMessage || job.sourcePath}
                            </small>
                          </div>
                          {job.status === "needs_review" && <div className="subtitle-job-actions">
                            <button disabled={jobBusy} onClick={() => resolveSubtitleJob(job.id, true)}>有字幕，擦除</button>
                            <button disabled={jobBusy} onClick={() => resolveSubtitleJob(job.id, false)}>无字幕，用原片</button>
                          </div>}
                          {(["failed", "waiting_login", "needs_reconcile"].includes(job.status)) && <button className="secondary-button" disabled={jobBusy}
                            onClick={() => {
                              const reconcile = job.status === "needs_reconcile";
                              if (reconcile && !window.confirm("请先在 SoundView“我的作品”确认这条视频没有正在处理或已完成的任务。确认网站没有同一任务，再重新提交，避免重复扣积分。")) return;
                              void runAction(`subtitle-erase-${job.id}`,
                                () => api(`/api/subtitle-erase/${job.id}/retry`, {
                                  method: "POST", body: JSON.stringify({ confirmNoExistingTask: reconcile }),
                                }), "已重新排队");
                            }}
                          ><RefreshCw size={13} />重试</button>}
                        </article>;
                      })}
                    </div>
                  </details>
                )}
              </div>

              {!projectRoughCuts.length ? (
                <div className="rough-cut-empty">
                  <Film size={22} />
                  <div>
                    <strong>{projectRoughCutSettings?.enabled ? "正在检查已下载集数…" : "尚未启用自动粗剪"}</strong>
                    <small>启用后会先生成分析清单，不会直接覆盖任何剪映草稿。</small>
                  </div>
                </div>
              ) : (
                <div className="rough-cut-grid">
                  {projectRoughCuts.map((batch) => {
                    const isBusy = busy === `rough-cut-${batch.id}` || busy === `rough-cut-conflict-${batch.id}`;
                    const cutSaved = Math.max(0, batch.sourceDurationSec - batch.cutDurationSec);
                    return (
                      <article className={`rough-cut-card rough-cut-${batch.status}`} key={batch.id}>
                        <div className="rough-cut-card-head">
                          <div>
                            <strong>EP{String(batch.batchStart).padStart(3, "0")}–{String(batch.batchEnd).padStart(3, "0")}</strong>
                            <small>{batch.draftName}</small>
                          </div>
                          <span className="rough-cut-status">{roughCutStatusMeta[batch.status]}</span>
                        </div>
                        <div className="rough-cut-stats">
                          <span><b>{batch.completedEpisodes.length}</b>/10 集已就绪</span>
                          <span>{formatDuration(batch.sourceDurationSec)} → {formatDuration(batch.cutDurationSec)}</span>
                          <span>去除 {formatDuration(cutSaved)}</span>
                          <span>{batch.manualReviewCount} 条待人工检查</span>
                          <span>AI 请求 {batch.visionRequestCount} · 缓存 {batch.visionCacheHitCount}</span>
                          <span>{batch.visionInputTokens + batch.visionOutputTokens} tokens · 失败 {batch.visionFailureCount}</span>
                        </div>
                        {batch.missingEpisodes.length > 0 && (
                          <div className="rough-cut-missing">
                            {batch.missingEpisodes.map((episode) => (
                              <span key={episode.episodeNumber}>
                                {formatEpisode(episode.episodeNumber)}：{episode.reason}
                              </span>
                            ))}
                          </div>
                        )}
                        {batch.items?.length ? (
                          <details className="rough-cut-items">
                            <summary>查看 {batch.items.length} 个镜头的选版与裁切</summary>
                            <div>
                              {batch.items.map((item) => (
                                <p key={item.id} title={`${item.sourcePath}\n${item.reasons.join("；")}`}>
                                  <strong>{formatEpisode(item.episodeNumber)} · {formatShot(item.shotNumber)}</strong>
                                  <span>{formatDuration(item.sourceDurationSec)} → {item.keepStartSec.toFixed(2)}s–{item.keepEndSec.toFixed(2)}s</span>
                                  <em>
                                    {item.subtitleErased ? "已擦字幕" : item.manualReview ? "需检查" : `${Math.round(item.confidence * 100)}%`}
                                    {item.axisCorrections.length ? ` · 越轴镜像 ${item.axisCorrections.length} 段` : ""}
                                  </em>
                                </p>
                              ))}
                            </div>
                          </details>
                        ) : null}
                        {batch.errorMessage && <p className="rough-cut-error"><AlertTriangle size={14} />{batch.errorMessage}</p>}
                        {batch.draftPath && <p className="rough-cut-path" title={batch.draftPath}><FolderOpen size={13} />{batch.draftPath}</p>}
                        <div className="rough-cut-actions">
                          {batch.status === "preview_ready" && !projectRoughCutSettings?.installConfirmed && !batch.draftPath && (
                            <button className="primary-button" disabled={isBusy} onClick={() => void rebuildRoughCut(batch.id, true)}>
                              {isBusy ? <LoaderCircle className="spin" size={15} /> : <Play size={15} />}生成单次测试草稿
                            </button>
                          )}
                          {batch.status === "preview_ready" && !projectRoughCutSettings?.installConfirmed && batch.draftPath && (
                            <button className="primary-button" disabled={isBusy} onClick={() => void runAction(
                              `rough-cut-${batch.id}`,
                              () => api(`/api/rough-cuts/${batch.id}/confirm-install`, { method: "POST" }),
                              "测试已确认，后续完成集会自动刷新",
                            )}><Check size={15} />已在剪映打开，启用后续自动安装</button>
                          )}
                          {projectRoughCutSettings?.installConfirmed && !["paused_external_edit", "locked"].includes(batch.status) && (
                            <button className="secondary-button" disabled={isBusy} onClick={() => void rebuildRoughCut(batch.id)}>
                              <RefreshCw size={15} />手工重建
                            </button>
                          )}
                          {batch.status === "paused_external_edit" && <>
                            <button className="secondary-button" disabled={isBusy} onClick={() => resolveRoughCutEdit(batch.id, "lock")}>锁定当前草稿</button>
                            <button className="secondary-button" disabled={isBusy} onClick={() => resolveRoughCutEdit(batch.id, "preserve_and_regenerate")}>保留人工版并新建</button>
                            <button className="danger-button" disabled={isBusy} onClick={() => resolveRoughCutEdit(batch.id, "discard_and_regenerate")}>放弃改动后重建</button>
                          </>}
                          {projectCaptionSettings?.enabled && batch.draftPath && batch.completedEpisodes.map((episodeNumber) => (
                            <button className="secondary-button" key={`caption-${episodeNumber}`}
                              disabled={busy === `caption-${batch.id}-${episodeNumber}`}
                              onClick={() => queueCaptionJob(batch.id, episodeNumber)}>
                              <FileText size={14} />{formatEpisode(episodeNumber)} 字幕
                            </button>
                          ))}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="caption-panel">
              <div className="rough-cut-head">
                <div>
                  <p className="eyebrow">剪映智能字幕 · Codex 校对</p>
                  <h2>识别字幕后按剧本执行十六条验收规则</h2>
                  <small>不使用 OpenAI API Key；Codex 直接操作剪映，保留默认位置和字体，竖屏十二号、横屏六号。</small>
                </div>
                <div className="rough-cut-master">
                  <span>{projectCaptionSettings?.enabled ? "字幕工单已启用" : "默认关闭"}</span>
                  <button type="button" className={projectCaptionSettings?.enabled ? "toggle on" : "toggle"}
                    disabled={busy === "caption-settings"}
                    onClick={() => updateCaptionSettings({ enabled: !projectCaptionSettings?.enabled },
                      projectCaptionSettings?.enabled ? "已停用自动字幕工单" : "已启用 Codex 字幕工单")}
                  ><span /></button>
                </div>
              </div>
              <div className="caption-rules-summary">
                <ShieldCheck size={18} />
                <span>无标点 · 无阿拉伯数字 · 无空格 · 单行 · 声头声尾对齐 · 无缺失/重叠 · 他她它正确 · 敏感词替代</span>
              </div>
              {projectCaptionJobs.length ? <div className="caption-job-grid">
                {projectCaptionJobs.map((job) => <article key={job.id}>
                  <div>
                    <strong>{formatEpisode(job.episodeNumber)} · {captionStatusMeta[job.status]}</strong>
                    <small title={job.scriptPath}>剧本：{job.scriptPath}</small>
                    <small title={job.draftPath}>草稿：{job.draftName || job.draftPath}</small>
                  </div>
                  <span>{job.recognitionCueCount} 条字幕 · {job.issueCount} 个问题</span>
                  {job.errorMessage && <p><AlertTriangle size={13} />{job.errorMessage}</p>}
                  {job.issues.slice(0, 4).map((issue, index) => <p key={`${issue.code}-${index}`}>
                    {issue.cueIndex === null ? "全局" : `第${issue.cueIndex + 1}条`}：{issue.message}
                  </p>)}
                  {job.codexDeepLink && !["verified", "applied"].includes(job.status) &&
                    <button className="secondary-button" onClick={() => { window.location.href = job.codexDeepLink; }}>
                      <ExternalLink size={14} />在 Codex 中继续
                    </button>}
                </article>)}
              </div> : <div className="rough-cut-empty">
                <FileText size={22} /><div><strong>尚无字幕工单</strong><small>粗剪集完成后，可从对应草稿卡片创建。</small></div>
              </div>}
            </section>
            </>}

            {activeSurface === "production" && <>
            <section className="storyboard-panel" id="storyboard-workbench">
              <div className="storyboard-head">
                <div>
                  <p className="eyebrow">导演视觉参考</p>
                  <h2>一段 shot · 一张{episodeVisualReferenceLabel}</h2>
                  <small>
                    {episodeUsesCharacterStaging
                      ? "Seedance 2.5 · 资产完成后手选无字角色站位图、白膜故事板或全中文线稿故事板"
                      : "Seedance 2.0 · 横向 9:8 母版，4×2 排列，内部为 8 个 9:16 竖屏小格"}
                  </small>
                </div>
                <div className="storyboard-actions">
                  <label className="select-field">
                    <select
                      value={storyboardEpisode}
                      onChange={(event) =>
                        void openStoryboardEpisode(
                          Number(event.target.value),
                        )
                      }
                    >
                      {(storyboardEpisodeNumbers.length
                        ? storyboardEpisodeNumbers
                        : [storyboardEpisode]
                      ).map((episodeNumber) => (
                        <option value={episodeNumber} key={episodeNumber}>
                          {formatEpisode(episodeNumber)}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={14} />
                  </label>
                  <button
                    className="secondary-button"
                    onClick={() => setShowStoryboardImport(true)}
                  >
                    <FileSpreadsheet size={16} /> 导入/更新本集
                  </button>
                  {!episodeUsesCharacterStaging && <button
                    className="primary-button"
                    disabled={
                      !visibleStoryboardShots.length ||
                      !storyboardLineageReady ||
                      busy === "storyboard-prepare" ||
                      Boolean(storyboardProgress.activeShot)
                    }
                    onClick={() => void prepareStoryboards()}
                  >
                    {storyboardProgress.activeShot ? (
                      <LoaderCircle className="spin" size={16} />
                    ) : (
                      <Sparkles size={16} />
                    )}
                    {busy === "storyboard-prepare"
                      ? "正在启动…"
                      : storyboardProgress.activeShot
                        ? `生成中 ${storyboardProgress.finished}/${storyboardProgress.total}`
                      : storyboardProgress.queued
                        ? "重新打开 Codex 任务"
                      : `生成${episodeVisualReferenceLabel}`}
                  </button>}
                  {!episodeUsesCharacterStaging && <button
                    className="secondary-button grsai-button"
                    disabled={
                      !visibleStoryboardShots.length ||
                      !storyboardLineageReady ||
                      busy === "storyboard-grsai" ||
                      Boolean(storyboardProgress.activeShot)
                    }
                    onClick={() => void generateStoryboardsWithGrsai()}
                  >
                    {busy === "storyboard-grsai" ? (
                      <LoaderCircle className="spin" size={16} />
                    ) : (
                      <Sparkles size={16} />
                    )}
                    {busy === "storyboard-grsai"
                      ? "GRS 正在启动…"
                      : `GRS AI 生成${episodeVisualReferenceLabel}`}
                  </button>}
                  {!episodeUsesCharacterStaging && <button
                    className="secondary-button cyber-button"
                    disabled={
                      !visibleStoryboardShots.length ||
                      !storyboardLineageReady ||
                      busy === "storyboard-cyber" ||
                      Boolean(storyboardProgress.activeShot)
                    }
                    onClick={() => void generateStoryboardsWithCyber()}
                  >
                    {busy === "storyboard-cyber" ? (
                      <LoaderCircle className="spin" size={16} />
                    ) : (
                      <Sparkles size={16} />
                    )}
                    {busy === "storyboard-cyber"
                      ? "Cyber 正在启动…"
                      : `Cyber 2K 生成${episodeVisualReferenceLabel}`}
                  </button>}
                  {storyboardProgress.failed > 0 && (
                    <>
                      <button
                        className="secondary-button"
                        disabled={busy === "storyboard-prepare"}
                        onClick={() =>
                          void prepareStoryboards(
                            visibleStoryboardShots
                              .filter((shot) => shot.status === "failed")
                              .map((shot) => shot.id),
                          )
                        }
                      >
                        <RefreshCw size={16} />
                        Codex 重试（{storyboardProgress.failed}）
                      </button>
                      <button
                        className="secondary-button grsai-button"
                        disabled={busy === "storyboard-grsai"}
                        onClick={() =>
                          void generateStoryboardsWithGrsai(
                            visibleStoryboardShots
                              .filter((shot) => shot.status === "failed")
                              .map((shot) => shot.id),
                          )
                        }
                      >
                        <Sparkles size={16} />
                        GRS 备用（{storyboardProgress.failed}）
                      </button>
                      <button
                        className="secondary-button cyber-button"
                        disabled={busy === "storyboard-cyber"}
                        onClick={() =>
                          void generateStoryboardsWithCyber(
                            visibleStoryboardShots
                              .filter((shot) => shot.status === "failed")
                              .map((shot) => shot.id),
                          )
                        }
                      >
                        <Sparkles size={16} />
                        Cyber 备用（{storyboardProgress.failed}）
                      </button>
                    </>
                  )}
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

              {selectedProjectUsesOverseasWorkflow && <section id="project-asset-library" className="development-asset-panel" aria-label="中文开发稿资产预生产">
                <div className="development-asset-head">
                  <div>
                    <p className="eyebrow">海外剧本 · 资产先行</p>
                    <strong>中文开发稿项目级资产库</strong>
                    <small>无需先有 Storyboard：先做人设、职业群像、场景与道具；英文执行稿到齐后再拆镜。</small>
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
                      {(["character_individual", "character_ensemble", "scene", "prop"] as const).map((kind) => {
                        const items = projectAssetDefinitions.filter((item) => item.kind === kind);
                        if (!items.length) return null;
                        const label = kind === "character_individual" ? "单人人设" : kind === "character_ensemble" ? "同工种群像" : kind === "scene" ? "场景" : "道具";
                        return <div key={kind}><strong>{label} · {items.length}</strong><p>{items.map((item) => item.canonicalName).join("、")}</p></div>;
                      })}
                    </div>
                  </>
                )}
                {projectAssetPlan && (
                  <div className="project-asset-production-groups">
                    {(["character_individual", "character_ensemble", "crowd", "scene", "prop"] as const).map((kind) => {
                      const definitions = projectAssetDefinitions.filter((item) => item.kind === kind);
                      const variants = projectAssetVariants.filter((variant) => definitions.some((item) => item.id === variant.assetId));
                      if (!variants.length) return null;
                      const kindLabel = kind === "character_individual" ? "单人人设" : kind === "character_ensemble" ? "同工种群像" : kind === "crowd" ? "群众" : kind === "scene" ? "场景" : "道具";
                      return <details key={kind} open className="project-asset-production-section">
                        <summary><span>{kindLabel}</span><small>{variants.length} 个可生产槽</small></summary>
                        <div className="project-asset-slot-grid">
                          {variants.map((variant) => {
                            const definition = definitions.find((item) => item.id === variant.assetId)!;
                            const occurrences = projectAssetOccurrences.filter((item) => item.variantId === variant.id);
                            const episodes = [...new Set(occurrences.map((item) => item.episodeNumber))].sort((left, right) => left - right);
                            const requiresIdentityReference = ["Chloey", "Mika"].includes(definition.canonicalName) && /^(?:A18|A28)-L001$/.test(variant.variantCode);
                            const generationBusy = busy === `development-asset-generate-${variant.id}`;
                            const uploadBusy = busy === `project-asset-upload-${variant.id}`;
                            const referenceBusy = busy === `project-asset-reference-${variant.id}`;
                            const generationBlocked = requiresIdentityReference && !variant.referencePath;
                            return <article key={variant.id} className={`project-asset-slot status-${variant.status}`}>
                              <div className="project-asset-slot-preview">
                                {variant.status === "ready" && variant.sourceSlotId
                                  ? <img src={`${API}/api/storyboard-assets/${variant.sourceSlotId}/file?v=${variant.checksum ?? variant.updatedAt}`} alt={`${definition.canonicalName} ${variant.label}`} />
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
                                {requiresIdentityReference && <label className={`asset-slot-reference ${variant.referencePath ? "reference-ready" : "reference-needed"}`}>
                                  {referenceBusy ? <LoaderCircle className="spin" size={13} /> : <ShieldCheck size={13} />}
                                  {variant.referencePath ? "更换身份参考" : "上传身份参考"}
                                  <input type="file" accept="image/*" disabled={referenceBusy} onChange={(event) => {
                                    const file = event.target.files?.[0];
                                    if (file) void uploadProjectAssetReference(variant.id, file);
                                    event.target.value = "";
                                  }} />
                                </label>}
                                <div className="project-asset-slot-actions">
                                  <label className={`secondary-button ${uploadBusy || !variant.sourceSlotId ? "disabled" : ""}`}>
                                    {uploadBusy ? <LoaderCircle className="spin" size={13} /> : <Upload size={13} />} 单独上传
                                    <input type="file" accept="image/*" disabled={uploadBusy || !variant.sourceSlotId} onChange={(event) => {
                                      const file = event.target.files?.[0];
                                      if (file) void uploadProjectAssetVariantImage(variant, file);
                                      event.target.value = "";
                                    }} />
                                  </label>
                                  <button type="button" className="primary-button" title={generationBlocked ? "先上传该年龄阶段身份参考图" : undefined} disabled={generationBusy || variant.status === "generating" || generationBlocked || !variant.sourceSlotId} onClick={() => void generateDevelopmentAssets([variant.id])}>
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
                  {storyboardLineageBlocked || storyboardLineageMixed ? (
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
                  ) : (
                    <div className="storyboard-rule storyboard-lineage-banner">
                      <strong>来源：</strong>{" "}
                      {visibleStoryboardLineage?.lineageStatus === "verified"
                        ? `批准剧本 v${visibleStoryboardLineage.sourceArtifactVersion} · ${visibleStoryboardLineage.sourceScriptSha256?.slice(0, 12)} → 拆镜 v${visibleStoryboardLineage.breakdownArtifactVersion} · ${visibleStoryboardLineage.breakdownArtifactChecksum?.slice(0, 12)}`
                        : "手动导入模式（当前项目没有批准剧本，来源不由写作工作流校验）"}
                    </div>
                  )}
                  <div className="storyboard-rule">
                    <strong>输出规则：</strong>
                    {episodeUsesCharacterStaging
                      ? " 每段 30 秒 shot 生成一张 16:9 单幅广角人物站位图；所有出场角色完整入画，头顶只标准确姓名，不生成八宫格。"
                      : " 每段 15 秒 shot 生成一张 9:8 的 4×2 八宫格；完整写实彩色铅笔绘画，可见笔触、叠色与纸张纹理。"}
                    <strong> 参考图优先级：</strong>
                    Codex 单次最多 5 张，超出时优先人物和场景并省略道具；
                    GRS AI 与 Cyber 2K 不套用本地 5 张上限，会提交当前 shot
                    的全部有效参考图。
                    <strong> 同场景连场：</strong>
                    {episodeUsesCharacterStaging
                      ? " 按 shot 顺序保持场景几何、人物方向、持物、服装状态、轴线与光线一致；当前 shot 的【人物位置】决定本张站位。"
                      : " 按 shot 顺序生成，上一张第 8 格锁定下一张第 1 格的人物站位、动作接点、道具归属、场景轴线与光线。"}
                  </div>
                  <div className="video-delivery-bar">
                    <div>
                      <strong>{episodeVisualReferenceLabel}完成后生成视频</strong>
                      <small>
                        整集发送会为每个 Shot 自动绑定{episodeVisualReferenceLabel}、人物、场景和道具；
                        每条审核通过后才会提交。
                      </small>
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
                            : storyboardProgress.finished ===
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
                          {storyboardProgress.activeShot.generationProvider ===
                          "grsai"
                            ? `GRS AI 生成 ${storyboardProgress.activeShot.generationProgress}%`
                            : storyboardProgress.activeShot
                                  .generationProvider === "cyber"
                              ? `Cyber 2K 生成 ${storyboardProgress.activeShot.generationProgress}%`
                            : storyboardStatusMeta[
                                storyboardProgress.activeShot.status
                              ]}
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
                      <button
                        type="button"
                        className="asset-fill-cyber-button"
                        disabled={
                          !generatableStoryboardSlots.length ||
                          busy === "cyber-assets"
                        }
                        onClick={() =>
                          void generateMissingAssets(undefined, "cyber")
                        }
                      >
                        {busy === "cyber-assets" ||
                        generatingCyberAssetSlots.length ? (
                          <LoaderCircle className="spin" size={13} />
                        ) : (
                          <Sparkles size={13} />
                        )}
                        {generatableStoryboardSlots.length
                          ? `一键 Cyber 2K（${generatableStoryboardSlots.length}）`
                          : generatingCyberAssetSlots.length
                            ? `Cyber 生成中（${generatingCyberAssetSlots.length}）`
                            : "Cyber 已补齐"}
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
                                  ? slot.generationProvider === "grsai"
                                    ? `GRS AI 生成中 ${slot.generationProgress}%`
                                    : slot.generationProvider === "cyber"
                                      ? "Cyber 2K 生成中"
                                    : "Codex 生成中"
                                  : slot.state === "generation_failed"
                                    ? slot.generationError?.startsWith(
                                        "Cyber 网络连接失败：",
                                      )
                                      ? "Cyber 回传状态不确定"
                                      : "上次生成失败"
                                    : "保留空框"}
                              </span>
                              <small>
                                {slot.state === "generating"
                                  ? "完成后自动回填"
                                  : slot.generationError?.startsWith(
                                      "Cyber 网络连接失败：",
                                    )
                                    ? "先核对使用日志，避免重复扣费"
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
                                : "正面机位 · 反面另设一张资产"}
                            </small>
                          )}
                          <small>
                            {slot.state === "inherited" &&
                            slot.inheritedFromEpisode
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
                                  busy === `cyber-asset-${slot.id}` ||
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
                                  busy === `cyber-asset-${slot.id}` ||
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
                              <button
                                type="button"
                                className="cyber-mini-generate"
                                disabled={
                                  busy === `codex-asset-${slot.id}` ||
                                  busy === `grsai-asset-${slot.id}` ||
                                  busy === `cyber-asset-${slot.id}` ||
                                  reverseSceneNeedsFront(slot)
                                }
                                onClick={() =>
                                  void generateMissingAssets(
                                    [slot.id],
                                    "cyber",
                                  )
                                }
                              >
                                Cyber 2K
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
                  {episodeUsesCharacterStaging && (
                    <section className="manual-storyboard-chooser" aria-label="手动选择视觉参考类型">
                      <div>
                        <p className="eyebrow">资产完成后手动选择</p>
                        <h3>角色站位图 · 白膜故事板 · 线稿故事板</h3>
                        <small>三种视觉参考已退出自动化。先补齐本集资产，再由你选择本次要生成的类型；三种成果分别保存，不会互相覆盖。</small>
                      </div>
                      <div className="manual-storyboard-options">
                        {manualStoryboardOptions.map(({ kind, label, description }) => (
                          <button
                            key={kind}
                            type="button"
                            className={`manual-storyboard-option option-${kind}`}
                            disabled={!storyboardAssetsReady || !storyboardLineageReady || Boolean(storyboardProgress.activeShot) || busy === `storyboard-choice-${kind}`}
                            onClick={() => void chooseManualStoryboard(kind)}
                          >
                            {busy === `storyboard-choice-${kind}` ? <LoaderCircle className="spin" size={17} /> : <Sparkles size={17} />}
                            <span><strong>{label}</strong><small>{description}</small></span>
                          </button>
                        ))}
                      </div>
                      {!storyboardAssetsReady && <p className="manual-storyboard-blocker"><AlertTriangle size={14} /> 资产尚未全部完成，三种故事板暂不可生成。</p>}
                    </section>
                  )}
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
                                        className={`${option.kind === "line_art" ? "mini-line-art-grid" : option.kind === "white_model" ? "mini-white-model-grid" : "mini-staging-map"} ${isGenerating ? "is-generating" : ""}`}
                                        aria-hidden="true"
                                      >
                                        {Array.from({ length: option.placeholderCount }, (_, index) => <span key={index} />)}
                                      </div>
                                    )}
                                    <div className="storyboard-delivery-actions">
                                      <button
                                        type="button"
                                        disabled={!storyboardAssetsReady || !storyboardLineageReady || Boolean(storyboardProgress.activeShot) || busy === `storyboard-choice-${option.kind}`}
                                        onClick={() => void chooseManualStoryboard(option.kind, [shot.id])}
                                      >
                                        {busy === `storyboard-choice-${option.kind}` ? <LoaderCircle className="spin" size={13} /> : <Sparkles size={13} />}
                                        {outputPath ? "重新生成" : `生成${option.shortLabel}`}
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
                            className={`${shot.referenceKind === "line_art" ? "mini-line-art-grid" : shot.referenceKind === "white_model" ? "mini-white-model-grid" : shot.breakdownMode === "30s" ? "mini-staging-map" : "mini-eight-grid"} ${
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
                          {["grsai", "cyber"].includes(
                            shot.generationProvider ?? "",
                          ) &&
                            ["queued", "generating", "validating"].includes(
                              shot.status,
                            ) && (
                              <small className="shot-generation-provider">
                                {shot.generationProvider === "cyber"
                                  ? shot.generationLogPath ?? "Cyber · gpt-image-2-2k"
                                  : "GRS AI · gpt-image-2"}{" "}
                                ·{" "}
                                {shot.generationProgress}%
                              </small>
                            )}
                        </div>
                        <div className="shot-board-controls">
                          <span className={`shot-state shot-${shot.status}`}>
                            {["grsai", "cyber"].includes(
                              shot.generationProvider ?? "",
                            ) &&
                            ["queued", "generating", "validating"].includes(
                              shot.status,
                            )
                              ? shot.status === "queued"
                                ? `${shot.generationProvider === "cyber" ? "Cyber" : "GRS"} 排队中`
                                : `${shot.generationProvider === "cyber" ? "Cyber" : "GRS"} ${shot.generationProgress}%`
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
                            {shot.status === "generated" && (
                              <>
                                {(["jimeng", "xiaoyunque"] as const).map(
                                  (platform) => {
                                    const task =
                                      latestVideoTaskByShot.get(
                                        `${shot.episodeNumber}:${shot.shotNumber}:${platform}:${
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
                                <button
                                  type="button"
                                  className="cyber-mini-button"
                                  disabled={busy === "storyboard-cyber"}
                                  onClick={() =>
                                    void generateStoryboardsWithCyber([shot.id])
                                  }
                                >
                                  Cyber备用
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
                                  shot.generationProvider === "cyber"
                                    ? " Cyber"
                                    : shot.generationProvider === "grsai"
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
                    导入 TXT 或 MD 后，系统会按每段 shot 提取人物、场景、道具，
                    15秒建立八宫格任务；30秒只建立资产任务，资产完成后手动选择站位图、白膜或线稿。
                  </p>
                  <button
                    className="secondary-button"
                    onClick={() => setShowStoryboardImport(true)}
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

            <section className="queue-panel">
              <div className="queue-header">
                <div>
                  <p className="eyebrow">生成异常</p>
                  <h2>失败集数提醒</h2>
                  <small>同一 Shot 连续生成失败 3 次后才会在这里提示</small>
                </div>
                <span className="failure-alert-summary">
                  {failureEpisodeAlerts.length} 集 · {failureEpisodeAlerts.reduce(
                    (total, episode) => total + episode.tasks.length,
                    0,
                  )} 个 Shot
                </span>
              </div>

              <div className="failure-episode-list">
                {failureEpisodeAlerts.map((episode) => (
                  <article className="failure-episode-card" key={episode.episodeNumber}>
                    <div className="failure-episode-heading">
                      <span><AlertTriangle size={17} /></span>
                      <div>
                        <strong>{formatEpisode(episode.episodeNumber)}</strong>
                        <small>{episode.tasks.length} 个 Shot 连续生成失败 3 次</small>
                      </div>
                    </div>
                    <div className="failure-shot-list">
                      {episode.tasks.map((task) => (
                        <div className="failure-shot-row" key={task.id}>
                          <div className="failure-shot-copy">
                            <strong>{formatShot(task.shotNumber)}</strong>
                            <span>{task.prompt.split("\n")[0]}</span>
                            <small>
                              {platformName(task.assignedPlatform ?? task.platform)} ·
                              连续失败 {task.retryCount} 次 · v{String(task.version).padStart(2, "0")}
                            </small>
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
                    <strong>暂无连续失败 3 次的镜头</strong>
                    <p>首次或第二次失败仍由系统自动处理，不会在这里打扰你。</p>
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
                  setStoryboardFiles(
                    files.map((file, index) => {
                      const match =
                        /(?:EP\s*0*(\d+)|第\s*0*(\d+)\s*集)/i.exec(
                          file.name,
                        );
                      const inferred = Number(match?.[1] ?? match?.[2]);
                      return {
                        file,
                        episodeNumber:
                          Number.isInteger(inferred) && inferred > 0
                            ? inferred
                            : storyboardEpisode + index,
                      };
                    }),
                  );
                }}
              />
              <span>
                <FileSpreadsheet size={22} />
              </span>
              <strong>
                {storyboardFiles.length
                  ? `已选择 ${storyboardFiles.length} 个文件，点击可重新选择`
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
                <strong>固定输出规则</strong>
                15 秒 shot 使用横向 9:8 的 4×2 八宫格；Seedance 2.5 30 秒 shot 在资产完成后手动选择角色站位图、白膜故事板或线稿故事板。
              </span>
            </div>
            <button
              className="primary-button full"
              disabled={
                busy === "storyboard-import" || !storyboardFiles.length
              }
            >
              {busy === "storyboard-import"
                ? `正在上传 ${storyboardFiles.length} 个文件…`
                : storyboardFiles.length
                  ? `上传 ${storyboardFiles.length} 个文件并提取资产`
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
            <label>项目名称<input required value={projectDraft.name} onChange={(event) => setProjectDraft({ ...projectDraft, name: event.target.value })} placeholder="例如：荒岛求生" /></label>
            <label>
              项目根目录
              <div className="path-input">
                <input required value={projectDraft.rootPath} onChange={(event) => setProjectDraft({ ...projectDraft, rootPath: event.target.value })} placeholder="/Volumes/Six/我的短剧" />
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
              <span><strong>自动建立目录</strong>EP001/videos · assets · storyboards · logs · failures</span>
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
              <label>小云雀账号<select name="xiaoyunqueAccountId" defaultValue={resolvedXiaoyunqueAccountId}><option value="account1">{xiaoyunqueAccountName("account1", data.settings)}</option><option value="account2">{xiaoyunqueAccountName("account2", data.settings)}</option></select></label>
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
        <div className="drawer-backdrop" onMouseDown={() => setShowSettings(false)}>
          <aside className="settings-drawer" onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <div><p className="eyebrow">本机配置</p><h2>系统设置</h2></div>
              <button className="icon-button" onClick={() => setShowSettings(false)}><X size={17} /></button>
            </div>
            <section className="setting-section">
              <div className="setting-copy"><strong>模拟模式</strong><small>模拟任务不访问网站或消耗额度；登录按钮仍会打开真实网站。</small></div>
              <button
                type="button"
                aria-label={
                  data.settings.simulationMode
                    ? "关闭模拟模式"
                    : "开启模拟模式"
                }
                className={data.settings.simulationMode ? "toggle on" : "toggle"}
                disabled={busy === "settings"}
                onClick={() =>
                  void runAction(
                    "settings",
                    () =>
                      api("/api/settings", {
                        method: "PATCH",
                        body: JSON.stringify({ simulationMode: !data.settings.simulationMode }),
                      }),
                    data.settings.simulationMode ? "已切换到真实网站模式" : "已切换到模拟模式",
                  )
                }
              ><span /></button>
            </section>
            <section className="setting-section vertical">
              <div className="setting-copy">
                <strong>当前项目资产生图风格</strong>
                <small>统一约束人物服装、场景建筑和道具工艺；不会再根据剧情关键词自行改判时代。</small>
              </div>
              <label>视觉世界
                <select key={`${selectedProject?.id ?? "none"}-${selectedProject?.visualStyle ?? "modern"}`} id="project-visual-style" disabled={!selectedProject} defaultValue={selectedProject?.visualStyle ?? "modern"}>
                  {VISUAL_STYLE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label>项目补充说明
                <textarea key={`${selectedProject?.id ?? "none"}-style-notes`} id="project-visual-style-notes" disabled={!selectedProject} rows={4} defaultValue={selectedProject?.visualStyleNotes ?? ""} placeholder="写明具体年份/朝代阶段、地域、阶层、技术上限、材料或禁止元素。" />
              </label>
              <button type="button" className="secondary-button full" disabled={!selectedProject || busy === "project-visual-style"} onClick={() => {
                if (!selectedProject) return;
                const visualStyle = (document.getElementById("project-visual-style") as HTMLSelectElement | null)?.value as ProjectVisualStyle;
                const visualStyleNotes = (document.getElementById("project-visual-style-notes") as HTMLTextAreaElement | null)?.value.trim() ?? "";
                void runAction("project-visual-style", () => api(`/api/projects/${selectedProject.id}/visual-style`, { method: "PATCH", body: JSON.stringify({ visualStyle, visualStyleNotes }) }), "项目资产生图风格已保存");
              }}>保存资产生图风格</button>
            </section>
            <section className="setting-section vertical">
              <div className="setting-copy">
                <strong>当前项目视频下载目录</strong>
                <small>
                  自动按数字集数建文件夹；同一 shot 的重复视频依次追加 .1、.2，绝不覆盖。
                </small>
              </div>
              <label>
                视频原始素材根目录
                <div className="path-input">
                  <input
                    key={`${selectedProject?.id ?? "none"}-${selectedProject?.videoOutputRoot ?? ""}`}
                    ref={videoOutputRootRef}
                    disabled={!selectedProject}
                    defaultValue={selectedProject?.videoOutputRoot ?? ""}
                    placeholder="/Volumes/Six/荒野求生/原始素材"
                  />
                  <button
                    type="button"
                    disabled={!selectedProject}
                    onClick={() =>
                      void api<{ path: string | null }>(
                        "/api/system/choose-directory",
                        { method: "POST" },
                      ).then((result) => {
                        if (result.path && videoOutputRootRef.current) {
                          videoOutputRootRef.current.value = result.path;
                        }
                      })
                    }
                  >
                    <FolderOpen size={16} /> 选择
                  </button>
                </div>
              </label>
              <div className="folder-preview">
                <FolderOpen size={17} />
                <span>
                  <strong>命名示例</strong>
                  27/27-shot 01.mp4 · 27/27-shot 01.1.mp4
                </span>
              </div>
              <button
                type="button"
                className="secondary-button full"
                disabled={!selectedProject || busy === "video-storage"}
                onClick={() => {
                  if (!selectedProject) return;
                  void runAction(
                    "video-storage",
                    () =>
                      api(`/api/projects/${selectedProject.id}/storage`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          videoOutputRoot:
                            videoOutputRootRef.current?.value.trim() ?? "",
                        }),
                      }),
                    "视频下载目录已保存",
                  );
                }}
              >
                保存视频下载目录
              </button>
            </section>
            <section className="setting-section vertical">
              <div className="setting-copy">
                <strong>审核通过后自动生成分镜</strong>
                <small>
                  自动运行拆镜技能，按 1-10、11-20 归档提示词；复用已有资产并补齐缺图。角色站位图、白膜故事板和线稿故事板均不自动生成，资产齐全后由你手动选择。
                </small>
              </div>
              <div className="rough-cut-master">
                <span>{projectStoryboardAutomationSettings?.enabled ? "自动流水线已启用" : "默认关闭"}</span>
                <button
                  type="button"
                  aria-label={projectStoryboardAutomationSettings?.enabled ? "停用自动分镜" : "启用自动分镜"}
                  className={projectStoryboardAutomationSettings?.enabled ? "toggle on" : "toggle"}
                  disabled={!selectedProject || busy === "storyboard-automation-toggle"}
                  onClick={() => {
                    if (!selectedProject) return;
                    void runAction(
                      "storyboard-automation-toggle",
                      () => api(`/api/projects/${selectedProject.id}/storyboard-automation-settings`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          enabled: !projectStoryboardAutomationSettings?.enabled,
                        }),
                      }),
                      projectStoryboardAutomationSettings?.enabled
                        ? "自动分镜流水线已停用"
                        : "自动分镜流水线已启用并开始检查可续跑任务",
                    );
                  }}
                ><span /></button>
              </div>
              <label>
                分镜提示词根目录
                <div className="path-input">
                  <input
                    key={`${selectedProject?.id ?? "none"}-${projectStoryboardAutomationSettings?.promptOutputRoot ?? ""}`}
                    ref={storyboardPromptRootRef}
                    disabled={!selectedProject}
                    defaultValue={projectStoryboardAutomationSettings?.promptOutputRoot ?? ""}
                    placeholder="/Volumes/Six/荒野求生/分镜提示词"
                  />
                  <button
                    type="button"
                    disabled={!selectedProject}
                    onClick={() => void api<{ path: string | null }>(
                      "/api/system/choose-directory",
                      { method: "POST" },
                    ).then((result) => {
                      if (result.path && storyboardPromptRootRef.current) {
                        storyboardPromptRootRef.current.value = result.path;
                      }
                    })}
                  >
                    <FolderOpen size={16} /> 选择
                  </button>
                </div>
              </label>
              <div className="folder-preview">
                <FolderOpen size={17} />
                <span>
                  <strong>固定十集分组</strong>
                  1-10/EP001-拆镜提示词.txt · 11-20/EP011-拆镜提示词.txt
                </span>
              </div>
              <button
                type="button"
                className="secondary-button full"
                disabled={!selectedProject || busy === "storyboard-automation-save"}
                onClick={() => {
                  if (!selectedProject) return;
                  void runAction(
                    "storyboard-automation-save",
                    () => api(`/api/projects/${selectedProject.id}/storyboard-automation-settings`, {
                      method: "PATCH",
                      body: JSON.stringify({
                        promptOutputRoot: storyboardPromptRootRef.current?.value.trim() ?? "",
                        groupSize: 10,
                      }),
                    }),
                    "分镜归档目录已保存",
                  );
                }}
              >
                保存分镜自动化设置
              </button>
              <button
                type="button"
                className="secondary-button full"
                disabled={!selectedProject || !projectStoryboardAutomationSettings?.enabled || busy === "storyboard-automation-resume"}
                onClick={() => {
                  if (!selectedProject) return;
                  void runAction(
                    "storyboard-automation-resume",
                    () => api(`/api/projects/${selectedProject.id}/storyboard-automation/run`, {
                      method: "POST",
                      body: JSON.stringify({}),
                    }),
                    "已检查并续跑未完成的资产与视觉参考图任务",
                  );
                }}
              >
                <RefreshCw size={15} /> 检查并续跑
              </button>
            </section>
            <section className="setting-section vertical">
              <div className="setting-copy">
                <strong>自动粗剪与剪映草稿</strong>
                <small>
                  每 10 集一份草稿；首次必须先在剪映中打开测试草稿并手工确认。
                </small>
              </div>
              <label>
                剪映草稿根目录
                <div className="path-input">
                  <input
                    key={`${selectedProject?.id ?? "none"}-${projectRoughCutSettings?.draftRoot ?? ""}`}
                    ref={roughCutDraftRootRef}
                    disabled={!selectedProject}
                    defaultValue={projectRoughCutSettings?.draftRoot ?? ""}
                    placeholder="~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft"
                  />
                  <button
                    type="button"
                    disabled={!selectedProject}
                    onClick={() => void api<{ path: string | null }>(
                      "/api/system/choose-directory",
                      { method: "POST" },
                    ).then((result) => {
                      if (result.path && roughCutDraftRootRef.current) roughCutDraftRootRef.current.value = result.path;
                    })}
                  ><FolderOpen size={16} />选择</button>
                </div>
              </label>
              <label>
                视觉分析模型
                <input
                  name="roughCutAnalysisModel"
                  defaultValue={projectRoughCutSettings?.analysisModel ?? "gpt-5.6-terra"}
                  placeholder="gpt-5.6-terra"
                />
              </label>
              <button
                type="button"
                className="secondary-button full"
                disabled={!selectedProject || busy === "rough-cut-settings"}
                onClick={(event) => {
                  const section = event.currentTarget.closest("section");
                  const model = section?.querySelector<HTMLInputElement>('input[name="roughCutAnalysisModel"]')?.value.trim();
                  updateRoughCutSettings({
                    draftRoot: roughCutDraftRootRef.current?.value.trim() ?? "",
                    ...(model ? { analysisModel: model } : {}),
                  }, "自动粗剪设置已保存");
                }}
              >保存自动粗剪设置</button>
              <div className="safety-note">
                <ShieldCheck size={17} />
                <p><strong>安全规则</strong>检测到剪映打开或草稿有人工改动时会立即暂停，绝不覆盖。</p>
              </div>
            </section>
            <section className="setting-section vertical">
              <div className="setting-copy">
                <strong>即梦项目资产库复用</strong>
                <small>
                  按实体名称、用途和图片指纹登记；同图直接调用，图片替换后才建立新版本。
                </small>
              </div>
              <div className="folder-preview">
                <Layers3 size={17} />
                <span>
                  <strong>{projectPlatformAssets.length} 个已登记资产</strong>
                  已复用{" "}
                  {
                    projectPlatformAssets.filter(
                      (asset) => asset.status === "reused",
                    ).length
                  }{" "}
                  · 本次新上传{" "}
                  {
                    projectPlatformAssets.filter(
                      (asset) => asset.status === "uploaded",
                    ).length
                  }{" "}
                  · 等待确认{" "}
                  {
                    projectPlatformAssets.filter(
                      (asset) => asset.status === "pending",
                    ).length
                  }
                </span>
              </div>
              <small>
                音频人物使用角色名；不占音频位的人物使用“角色名_图片”，避免误选带音频主体。
              </small>
              <label>
                即梦执行后端
                <select
                  value={data.settings.jimengBackend}
                  disabled={busy === "settings"}
                  onChange={(event) => void runAction(
                    "settings",
                    () => api("/api/settings", {
                      method: "PATCH",
                      body: JSON.stringify({ jimengBackend: event.target.value }),
                    }),
                    event.target.value === "cli" ? "已切换到即梦官方 CLI" : "已切换到即梦固定画布",
                  )}
                >
                  <option value="canvas">固定画布（原流程）</option>
                  <option value="cli">官方 CLI（当前 OAuth 账号）</option>
                </select>
                <small>CLI 任务保存 submit_id 并自动查询、下载、校验与归档；account2 请继续使用固定画布。</small>
              </label>
            </section>
            {data.platforms.map((platform) => {
              const isJimeng = platform.platform === "jimeng";
              return (
                <section className="setting-section vertical" key={platform.platform}>
                  <div className="setting-title"><PlatformMark platform={platform.platform} /><strong>{platformName(platform.platform)}</strong><small>当前发送：{isJimeng ? jimengAccountName(jimengAccountId, data.settings) : xiaoyunqueAccountName(resolvedXiaoyunqueAccountId, data.settings)}{!isJimeng && xiaoyunqueAccountId === "auto" ? "（自动）" : ""}</small></div>
                  <label>最大并发槽位<input type="number" min="1" max="50" defaultValue={platform.maxConcurrency} onBlur={(event) => void runAction(`cap-${platform.platform}`, () => api(`/api/platforms/${platform.platform}`, { method: "PATCH", body: JSON.stringify({ maxConcurrency: Number(event.target.value) }) }), "并发设置已保存")} /></label>
                  {isJimeng ? (
                    <>
                      <div className="xiaoyunque-account-switch" role="group" aria-label="当前即梦发送账号">
                        {(["account1", "account2"] as const).map((accountId) => <button key={accountId} type="button" disabled={accountId === "account2" && !jimengAccount2Enabled} className={jimengAccountId === accountId ? "is-active" : ""} onClick={() => setJimengAccountId(accountId)}>{jimengAccountName(accountId, data.settings)}{accountId === "account2" && !jimengAccount2Enabled ? " · 8月9日13:00启用" : ""}</button>)}
                      </div>
                      {([
                        { id: "account1" as const, field: "jimengCanvasUrl", url: selectedProject?.jimengCanvasUrl ?? "", ref: jimengCanvasRef },
                        { id: "account2" as const, field: "jimengCanvasUrl2", url: selectedProject?.jimengCanvasUrl2 ?? "", ref: jimengCanvasRef2 },
                      ]).map((account) => (
                        <div className={`xiaoyunque-account-card ${jimengAccountId === account.id ? "is-active" : ""}`} key={account.id}>
                          <div><strong>{jimengAccountName(account.id, data.settings)}</strong><small>{account.id === "account2" && !jimengAccount2Enabled ? "已登录 · 北京时间8月9日13:00自动启用" : "独立 Chrome 登录态 · 独立项目画布"}</small></div>
                          <label>当前项目固定画布<input key={`${selectedProject?.id ?? "none"}-${account.id}-${account.url}`} ref={account.ref} type="url" disabled={!selectedProject} defaultValue={account.url} placeholder="https://jimeng.jianying.com/..." /></label>
                          <div className="xiaoyunque-account-actions">
                            <button type="button" className="secondary-button" disabled={!selectedProject || busy === `jimeng-canvas-${account.id}`} onClick={() => { if (!selectedProject) return; void runAction(`jimeng-canvas-${account.id}`, () => api(`/api/projects/${selectedProject.id}/canvases`, { method: "PATCH", body: JSON.stringify({ [account.field]: account.ref.current?.value.trim() ?? "" }) }), `${jimengAccountName(account.id, data.settings)}项目画布已保存`); }}>保存画布</button>
                            <button type="button" className="secondary-button" onClick={() => void runAction(`login-jimeng-${account.id}`, () => api(`/api/platforms/jimeng/login?${new URLSearchParams({ ...(selectedProjectId ? { projectId: selectedProjectId } : {}), jimengAccountId: account.id }).toString()}`, { method: "POST" }), `已打开${jimengAccountName(account.id, data.settings)}独立登录页`)}><LogIn size={15} /> 登录/切换</button>
                          </div>
                        </div>
                      ))}
                      <div className="workflow-note"><strong>固定 Agent 流程</strong><span>视频 · 9:16 · Seedance 2.0 非 VIP · 15 秒 · 720P · 自动关闭</span><code>{data.settings.jimengPromptPrefix}</code><small>每条提示词都以此句开头；确认画布出现新的视频等待框后才会发送下一条。</small></div>
                    </>
                  ) : (
                    <>
                      <div className="xiaoyunque-account-switch" role="group" aria-label="当前小云雀发送账号">
                        <button type="button" className={xiaoyunqueAccountId === "auto" ? "is-active" : ""} onClick={() => setXiaoyunqueAccountId("auto")}>自动优先</button>
                        {(["account1", "account2"] as const).map((accountId) => <button key={accountId} type="button" className={xiaoyunqueAccountId === accountId ? "is-active" : ""} onClick={() => setXiaoyunqueAccountId(accountId)}>{xiaoyunqueAccountName(accountId, data.settings)}</button>)}
                      </div>
                      {([
                        { id: "account1" as const, label: xiaoyunqueAccountName("account1", data.settings), field: "xiaoyunqueCanvasUrl", url: selectedProject?.xiaoyunqueCanvasUrl ?? "", ref: xiaoyunqueCanvasRef },
                        { id: "account2" as const, label: xiaoyunqueAccountName("account2", data.settings), field: "xiaoyunqueCanvasUrl2", url: selectedProject?.xiaoyunqueCanvasUrl2 ?? "", ref: xiaoyunqueCanvasRef2 },
                      ]).map((account) => (
                        <div className={`xiaoyunque-account-card ${xiaoyunqueAccountId === account.id ? "is-active" : ""}`} key={account.id}>
                          <div><strong>{account.label}</strong><small>独立 Chrome 登录态 · 独立项目画布</small></div>
                          <label>每月积分重置日<input type="number" min="1" max="31" defaultValue={(account.id === "account1" ? data.settings.xiaoyunqueAccount1ResetDay : data.settings.xiaoyunqueAccount2ResetDay) ?? ""} placeholder="1–31" onBlur={(event) => { const raw = event.target.value.trim(); void runAction(`reset-day-${account.id}`, () => api("/api/settings", { method: "PATCH", body: JSON.stringify({ [account.id === "account1" ? "xiaoyunqueAccount1ResetDay" : "xiaoyunqueAccount2ResetDay"]: raw ? Number(raw) : null }) }), `${account.label}积分重置日已保存`); }} /></label>
                          <label>重置小时（北京时间）<input type="number" min="0" max="23" defaultValue={account.id === "account1" ? data.settings.xiaoyunqueAccount1ResetHour : data.settings.xiaoyunqueAccount2ResetHour} onBlur={(event) => { void runAction(`reset-hour-${account.id}`, () => api("/api/settings", { method: "PATCH", body: JSON.stringify({ [account.id === "account1" ? "xiaoyunqueAccount1ResetHour" : "xiaoyunqueAccount2ResetHour"]: Number(event.target.value) }) }), `${account.label}积分重置小时已保存`); }} /></label>
                          <label>当前项目固定画布<input key={`${selectedProject?.id ?? "none"}-${account.id}-${account.url}`} ref={account.ref} type="url" disabled={!selectedProject} defaultValue={account.url} placeholder="https://xyq.jianying.com/project?..." /></label>
                          <div className="xiaoyunque-account-actions">
                            <button type="button" className="secondary-button" disabled={!selectedProject || busy === `xiaoyunque-canvas-${account.id}`} onClick={() => { if (!selectedProject) return; void runAction(`xiaoyunque-canvas-${account.id}`, () => api(`/api/projects/${selectedProject.id}/canvases`, { method: "PATCH", body: JSON.stringify({ [account.field]: account.ref.current?.value.trim() ?? "" }) }), `${account.label}项目画布已保存`); }}>保存画布</button>
                            <button type="button" className="secondary-button" onClick={() => void runAction(`login-xiaoyunque-${account.id}`, () => api(`/api/platforms/xiaoyunque/login?${new URLSearchParams({ ...(selectedProjectId ? { projectId: selectedProjectId } : {}), xiaoyunqueAccountId: account.id }).toString()}`, { method: "POST" }), `已打开小云雀${account.label}独立登录页`)}><LogIn size={15} /> 登录/切换</button>
                          </div>
                        </div>
                      ))}
                      <div className="workflow-note"><strong>双账号固定画布 · Seedance 2.0 非 VIP</strong><small>自动模式按下一次积分重置时间选择：苏打每月10日15:00，SixReel每月28日19:00（北京时间）；也可临时手动指定。两个账号使用独立登录态和各自固定画布。</small></div>
                    </>
                  )}
                </section>
              );
            })}
            <div className="safety-note"><AlertTriangle size={17} /><p><strong>安全边界</strong>系统不会绕过验证码、风控或平台并发限制；遇到安全验证时会暂停对应平台。</p></div>
          </aside>
        </div>
      )}

      {toast && <div className={`toast toast-${toast.tone}`}>{toast.tone === "ok" ? <Check size={16} /> : <AlertTriangle size={16} />}{toast.text}</div>}
    </main>
  );
}
