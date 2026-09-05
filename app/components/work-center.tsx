"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, BarChart3, CalendarRange, CircleDot, Columns3, LoaderCircle,
  MessageSquare, Plus, RefreshCw, Send, Sparkles, Workflow, X,
} from "lucide-react";
import type {
  Project, WorkCenterCard, WorkCenterSnapshot, WorkItem, WorkItemPriority, WorkItemStatus,
} from "../../shared/types";
import { requestHeaders } from "../../shared/http";

const API = "http://127.0.0.1:4317";
const statusOrder: WorkItemStatus[] = ["backlog", "todo", "in_progress", "in_review", "blocked", "done"];
const statusName: Record<WorkItemStatus, string> = {
  backlog: "收件箱", todo: "待办", in_progress: "进行中", in_review: "待验收",
  blocked: "受阻", done: "已完成", canceled: "已取消",
};
const priorityName: Record<WorkItemPriority, string> = { low: "低", medium: "中", high: "高", urgent: "紧急" };
const sourceName: Record<WorkCenterCard["sourceKind"], string> = {
  work_item: "协作", production_task: "生产镜像", incident: "故障", approval: "审批",
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, headers: requestHeaders(init) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `请求失败（${response.status}）`);
  return payload as T;
}

type View = "dashboard" | "board" | "list" | "gantt" | "workflow";

interface TaskboardConfig {
  enabled: boolean;
  mode: string;
  origin: string;
  projectId: string | null;
  protocolVersion: number;
  nonce: string;
}

const taskboardModeLabel: Record<string, string> = {
  readonly: "只读投影",
  collaboration: "Dashi 协作",
  feishu: "飞书入站",
  qa: "生产视图",
};

export function WorkCenter({
  projects,
  selectedProjectId,
  onToast,
}: {
  projects: Project[];
  selectedProjectId: string | null;
  onToast: (tone: "success" | "error", text: string) => void;
}) {
  const [config, setConfig] = useState<TaskboardConfig | null>(null);
  const [useLegacy, setUseLegacy] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const onToastRef = useRef(onToast);

  useEffect(() => {
    onToastRef.current = onToast;
  }, [onToast]);

  const notify = useCallback((tone: "success" | "error", text: string) => {
    onToastRef.current(tone, text);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const suffix = selectedProjectId ? `?projectId=${encodeURIComponent(selectedProjectId)}` : "";
    void request<TaskboardConfig>(`/api/taskboard/config${suffix}`, {
      signal: controller.signal,
    }).then((nextConfig) => {
      setFrameReady(false);
      setConfig(nextConfig);
    }).catch((error) => {
      if ((error as Error).name !== "AbortError") {
        onToastRef.current("error", "Dashi 服务配置不可用，已回退旧任务中心");
        setUseLegacy(true);
      }
    });
    return () => controller.abort();
  }, [selectedProjectId]);

  const frameUrl = useMemo(() => {
    if (!config?.enabled || !selectedProjectId || config.projectId !== selectedProjectId) return "";
    const url = new URL(config.origin);
    url.searchParams.set("host", "dramaflow");
    url.searchParams.set("project", selectedProjectId);
    url.searchParams.set("lang", "zh-CN");
    url.searchParams.set("parentOrigin", window.location.origin);
    url.searchParams.set("protocolVersion", String(config.protocolVersion));
    url.searchParams.set("nonce", config.nonce);
    return url.href;
  }, [config, selectedProjectId]);

  const visibleFrameReady = frameReady && config?.projectId === selectedProjectId;

  const postChallenge = useCallback(() => {
    if (!config || !frameRef.current?.contentWindow) return;
    frameRef.current.contentWindow.postMessage({
      type: "taskboard:frame-challenge",
      protocolVersion: config.protocolVersion,
      nonce: config.nonce,
      payload: { challenge: config.nonce },
    }, config.origin);
  }, [config]);

  useEffect(() => {
    if (!config || !frameUrl) return;
    function onMessage(event: MessageEvent) {
      if (
        event.origin !== config!.origin
        || event.source !== frameRef.current?.contentWindow
        || !event.data
        || typeof event.data !== "object"
        || event.data.protocolVersion !== config!.protocolVersion
        || event.data.nonce !== config!.nonce
      ) return;
      if (event.data.type === "taskboard:frame-awaiting-challenge") {
        postChallenge();
        return;
      }
      if (event.data.challenge !== config!.nonce) return;
      if (event.data.type === "taskboard:ready") {
        setFrameReady(true);
        frameRef.current?.contentWindow?.postMessage({
          type: "taskboard:host-context",
          protocolVersion: config!.protocolVersion,
          nonce: config!.nonce,
          payload: {
            language: "zh-CN",
            theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
            projectId: selectedProjectId ?? undefined,
            projects: projects.map((project) => ({
              id: project.id,
              name: project.name,
              projectKind: "local",
              workspacePath: project.rootPath,
            })),
          },
        }, config!.origin);
        return;
      }
      if (event.data.type === "taskboard:open-external" && typeof event.data.payload?.url === "string") {
        window.open(event.data.payload.url, "_blank", "noopener,noreferrer");
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [config, frameUrl, postChallenge, projects, selectedProjectId]);

  if (useLegacy || config?.enabled === false || !selectedProjectId) {
    return <LegacyWorkCenter projects={projects} onToast={notify} />;
  }

  return <div className="taskboard-embed-shell">
    <div className="taskboard-embed-toolbar">
      <span>Dashi 生产协作中心 · {taskboardModeLabel[config?.mode ?? "readonly"] ?? "分阶段启用"}</span>
      <button type="button" onClick={() => setUseLegacy(true)}>使用旧任务中心</button>
    </div>
    {!visibleFrameReady && <div className="taskboard-embed-loading"><LoaderCircle className="spin" /> 正在连接 Dashi Taskboard…</div>}
    {frameUrl && <iframe
      ref={frameRef}
      title="Dashi 生产协作中心"
      src={frameUrl}
      onLoad={postChallenge}
      allow="clipboard-read; clipboard-write"
    />}
  </div>;
}

function LegacyWorkCenter({ projects, onToast }: { projects: Project[]; onToast: (tone: "success" | "error", text: string) => void }) {
  const [snapshot, setSnapshot] = useState<WorkCenterSnapshot | null>(null);
  const [view, setView] = useState<View>("dashboard");
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");

  const reload = useCallback(async () => {
    try {
      setLoading(true);
      setSnapshot(await request<WorkCenterSnapshot>("/api/work-center/snapshot"));
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "任务中心加载失败");
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => void reload(), 0);
    return () => window.clearTimeout(initialLoad);
  }, [reload]);

  const cards = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return (snapshot?.cards ?? []).filter((card) => {
      if (projectFilter !== "all" && card.projectId !== projectFilter) return false;
      return !query || `${card.identifier} ${card.projectName} ${card.title} ${card.description} ${card.labels.join(" ")}`.toLowerCase().includes(query);
    });
  }, [filter, projectFilter, snapshot]);
  const selected = snapshot?.items.find((item) => item.id === selectedId) ?? null;

  async function move(card: WorkCenterCard, status: WorkItemStatus) {
    if (!card.editable || card.status === status) return;
    try {
      await request(`/api/work-items/${card.id}/move`, {
        method: "POST", body: JSON.stringify({ expectedVersion: card.version, status }),
      });
      await reload();
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "移动失败");
      await reload();
    }
  }

  async function update(item: WorkItem, changes: Record<string, unknown>) {
    try {
      await request(`/api/work-items/${item.id}`, {
        method: "PATCH", body: JSON.stringify({ expectedVersion: item.version, ...changes }),
      });
      await reload();
    } catch (error) {
      onToast("error", error instanceof Error ? error.message : "更新失败");
      await reload();
    }
  }

  return (
    <div className="work-center">
      <section className="work-center-hero">
        <div>
          <span><CircleDot size={14} /> 任务总控</span>
          <h2>跨项目任务总览</h2>
          <p>协作、生产、故障与审批。</p>
        </div>
        <div className="work-center-hero-actions">
          <button className="secondary-button" onClick={() => void reload()} disabled={loading}><RefreshCw size={15} className={loading ? "spin" : ""} /> 刷新</button>
          <button className="primary-button" onClick={() => setShowCreate(true)}><Plus size={16} /> 新建任务</button>
        </div>
      </section>

      <section className="work-center-toolbar">
        <nav aria-label="任务中心视图">
          {([
            ["dashboard", BarChart3, "仪表盘"], ["board", Columns3, "看板"], ["list", CircleDot, "列表"],
            ["gantt", CalendarRange, "甘特图"], ["workflow", Workflow, "工作流"],
          ] as const).map(([key, Icon, label]) => (
            <button key={key} className={view === key ? "active" : ""} onClick={() => setView(key)}><Icon size={14} /> {label}</button>
          ))}
        </nav>
        <div className="work-center-filters">
          <select aria-label="筛选项目" value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)}>
            <option value="all">全部项目</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
          <input aria-label="搜索任务" placeholder="搜索任务…" value={filter} onChange={(event) => setFilter(event.target.value)} />
        </div>
      </section>

      {loading && !snapshot ? <div className="work-center-loading"><LoaderCircle className="spin" /> 正在读取任务中心…</div> : snapshot && <>
        {view === "dashboard" && <Dashboard cards={cards} onSelect={setSelectedId} />}
        {view === "board" && <Board cards={cards} onMove={move} onSelect={setSelectedId} />}
        {view === "list" && <ListView cards={cards} onSelect={setSelectedId} />}
        {view === "gantt" && <Gantt cards={cards} onSelect={setSelectedId} />}
        {view === "workflow" && <WorkflowView cards={cards} />}
      </>}

      {showCreate && <CreateTask projects={projects} defaultProjectId={projectFilter === "all" ? projects[0]?.id : projectFilter} onClose={() => setShowCreate(false)} onCreated={async () => {
        setShowCreate(false); onToast("success", "协作任务已创建"); await reload();
      }} onError={(text) => onToast("error", text)} />}
      {selected && <TaskDrawer item={selected} comments={snapshot?.comments.filter((comment) => comment.workItemId === selected.id) ?? []}
        onClose={() => setSelectedId(null)} onUpdate={update} onReload={reload} onError={(text) => onToast("error", text)} />}
    </div>
  );
}

function Card({ card, onSelect }: { card: WorkCenterCard; onSelect: (id: string) => void }) {
  return <article className={`work-card priority-${card.priority} ${card.editable ? "" : "readonly"}`}
    draggable={card.editable} onDragStart={(event) => event.dataTransfer.setData("text/work-item", card.id)}
    onClick={() => card.editable && onSelect(card.id)}>
    <header><span>{card.identifier}</span><em>{sourceName[card.sourceKind]}</em></header>
    <h4>{card.title}</h4>
    <small className="work-card-project">{card.projectName}</small>
    {card.description && <p>{card.description}</p>}
    <div className="work-card-labels">{card.labels.slice(0, 3).map((label) => <b key={label}>{label}</b>)}</div>
    <footer>
      <span>{card.assigneeName || "未指派"}</span>
      <span>{card.autoExecute && <Sparkles size={12} />} {card.commentCount > 0 && <><MessageSquare size={11} /> {card.commentCount}</>}</span>
    </footer>
  </article>;
}

function Board({ cards, onMove, onSelect }: { cards: WorkCenterCard[]; onMove: (card: WorkCenterCard, status: WorkItemStatus) => void; onSelect: (id: string) => void }) {
  return <section className="work-board">{statusOrder.map((status) => {
    const columnCards = cards.filter((card) => card.status === status);
    return <div className={`work-column status-${status}`} key={status}
      onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
        const id = event.dataTransfer.getData("text/work-item"); const card = cards.find((candidate) => candidate.id === id);
        if (card) void onMove(card, status);
      }}>
      <header><strong>{statusName[status]}</strong><span>{columnCards.length}</span></header>
      <div>{columnCards.map((card) => <Card key={card.id} card={card} onSelect={onSelect} />)}</div>
    </div>;
  })}</section>;
}

function Dashboard({ cards, onSelect }: { cards: WorkCenterCard[]; onSelect: (id: string) => void }) {
  const metrics = [
    ["全部", cards.length], ["进行中", cards.filter((card) => card.status === "in_progress").length], ["受阻", cards.filter((card) => card.status === "blocked").length],
    ["待验收", cards.filter((card) => card.status === "in_review").length], ["Codex 队列", cards.filter((card) => card.autoExecute && card.status === "todo").length], ["生产映射", cards.filter((card) => card.sourceKind !== "work_item").length],
  ];
  return <div className="work-dashboard">
    <section>{metrics.map(([label, value]) => <article key={String(label)}><small>{label}</small><strong>{value}</strong></article>)}</section>
    <div className="work-dashboard-panels">
      <article><h3><AlertTriangle size={15} /> 当前阻塞</h3>{cards.filter((card) => card.status === "blocked").slice(0, 8).map((card) => <Card key={card.id} card={card} onSelect={onSelect} />)}</article>
      <article><h3><Sparkles size={15} /> 自动化队列</h3>{cards.filter((card) => card.autoExecute && card.status === "todo").slice(0, 8).map((card) => <Card key={card.id} card={card} onSelect={onSelect} />)}</article>
    </div>
  </div>;
}

function ListView({ cards, onSelect }: { cards: WorkCenterCard[]; onSelect: (id: string) => void }) {
  return <div className="work-list"><table><thead><tr><th>编号</th><th>任务</th><th>来源</th><th>状态</th><th>优先级</th><th>负责人</th><th>同步</th></tr></thead>
    <tbody>{cards.map((card) => <tr key={card.id} onClick={() => card.editable && onSelect(card.id)}><td>{card.identifier}</td><td><strong>{card.title}</strong></td><td>{sourceName[card.sourceKind]}</td><td>{statusName[card.status]}</td><td>{priorityName[card.priority]}</td><td>{card.assigneeName || "—"}</td><td>{card.syncState}</td></tr>)}</tbody></table></div>;
}

function Gantt({ cards, onSelect }: { cards: WorkCenterCard[]; onSelect: (id: string) => void }) {
  const dated = cards.filter((card) => card.startDate || card.dueDate);
  const today = new Date(); const origin = new Date(today); origin.setDate(today.getDate() - 7);
  return <div className="work-gantt"><header><span>任务</span><div>{Array.from({ length: 6 }, (_, i) => { const day = new Date(origin); day.setDate(origin.getDate() + i * 7); return <b key={i}>{`${day.getMonth() + 1}/${day.getDate()}`}</b>; })}</div></header>
    {dated.length ? dated.map((card) => {
      const start = new Date(card.startDate ?? card.dueDate!); const end = new Date(card.dueDate ?? card.startDate!);
      const left = Math.max(0, Math.min(100, ((start.getTime() - origin.getTime()) / 86400000 / 42) * 100));
      const width = Math.max(3, Math.min(100 - left, (((end.getTime() - start.getTime()) / 86400000 + 1) / 42) * 100));
      return <article key={card.id} onClick={() => card.editable && onSelect(card.id)}><span>{card.identifier} · {card.title}</span><div><i className={`status-${card.status}`} style={{ left: `${left}%`, width: `${width}%` }} /></div></article>;
    }) : <p>给任务设置开始或截止日期后，会在这里形成项目时间线。</p>}
  </div>;
}

function WorkflowView({ cards }: { cards: WorkCenterCard[] }) {
  return <div className="work-workflow"><div className="workflow-track">{statusOrder.map((status, index) => <div key={status} className={`workflow-node status-${status}`}>
    <span>{statusName[status]}</span><strong>{cards.filter((card) => card.status === status).length}</strong>{index < statusOrder.length - 1 && <i>→</i>}
  </div>)}</div><p>主流程固定为“收件箱 → 待办 → 进行中 → 待验收 → 完成”；阻塞任务进入隔离列，解除后返回原流程。</p></div>;
}

function CreateTask({ projects, defaultProjectId, onClose, onCreated, onError }: { projects: Project[]; defaultProjectId?: string; onClose: () => void; onCreated: () => void; onError: (text: string) => void }) {
  const [projectId, setProjectId] = useState(defaultProjectId ?? projects[0]?.id ?? ""); const [title, setTitle] = useState(""); const [description, setDescription] = useState(""); const [priority, setPriority] = useState<WorkItemPriority>("medium"); const [autoExecute, setAutoExecute] = useState(false); const [busy, setBusy] = useState(false);
  return <div className="work-modal-backdrop"><form className="work-modal" onSubmit={async (event) => {
    event.preventDefault(); setBusy(true); try { await request("/api/work-items", { method: "POST", body: JSON.stringify({ projectId, title, description, priority, status: "backlog", autoExecute }) }); onCreated(); } catch (error) { onError(error instanceof Error ? error.message : "创建失败"); } finally { setBusy(false); }
  }}><header><div><small>NEW WORK ITEM</small><h3>新建协作任务</h3></div><button type="button" onClick={onClose}><X size={18} /></button></header>
    <label>项目<select required value={projectId} onChange={(event) => setProjectId(event.target.value)}>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
    <label>标题<input required autoFocus maxLength={300} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    <label>说明<textarea rows={5} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
    <div className="work-form-row"><label>优先级<select value={priority} onChange={(event) => setPriority(event.target.value as WorkItemPriority)}>{Object.entries(priorityName).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="work-check"><input type="checkbox" checked={autoExecute} onChange={(event) => setAutoExecute(event.target.checked)} /><span><Sparkles size={14} /> 允许 Codex 自动执行</span></label></div>
    <footer><button type="button" className="secondary-button" onClick={onClose}>取消</button><button className="primary-button" disabled={busy || !title.trim() || !projectId}>{busy ? <LoaderCircle className="spin" size={14} /> : <Plus size={14} />} 创建</button></footer>
  </form></div>;
}

function TaskDrawer({ item, comments, onClose, onUpdate, onReload, onError }: { item: WorkItem; comments: WorkCenterSnapshot["comments"]; onClose: () => void; onUpdate: (item: WorkItem, changes: Record<string, unknown>) => void; onReload: () => Promise<void>; onError: (text: string) => void }) {
  const [comment, setComment] = useState("");
  return <aside className="work-drawer"><header><div><small>{item.identifier}</small><h3>{item.title}</h3></div><button onClick={onClose}><X size={18} /></button></header>
    <div className="work-drawer-body"><label>状态<select value={item.status} onChange={(event) => void onUpdate(item, { status: event.target.value })}>{Object.entries(statusName).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>优先级<select value={item.priority} onChange={(event) => void onUpdate(item, { priority: event.target.value })}>{Object.entries(priorityName).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <div className="work-dates"><label>开始<input type="date" value={item.startDate ?? ""} onChange={(event) => void onUpdate(item, { startDate: event.target.value || null })} /></label><label>截止<input type="date" value={item.dueDate ?? ""} onChange={(event) => void onUpdate(item, { dueDate: event.target.value || null })} /></label></div>
      <label className="work-check"><input type="checkbox" checked={item.autoExecute} onChange={(event) => void onUpdate(item, { autoExecute: event.target.checked })} /><span><Sparkles size={14} /> 允许 Codex 自动执行</span></label>
      <section className="work-description"><h4>任务说明</h4><p>{item.description || "暂无说明"}</p></section>
      <section className="work-comments"><h4><MessageSquare size={14} /> 评论</h4>{comments.map((entry) => <article key={entry.id}><strong>{entry.authorName}</strong><small>{new Date(entry.createdAt).toLocaleString("zh-CN")}</small><p>{entry.body}</p></article>)}</section>
    </div>
    <form className="work-comment-form" onSubmit={async (event) => { event.preventDefault(); if (!comment.trim()) return; try { await request(`/api/work-items/${item.id}/comments`, { method: "POST", body: JSON.stringify({ body: comment }) }); setComment(""); await onReload(); } catch (error) { onError(error instanceof Error ? error.message : "评论失败"); } }}><textarea rows={2} placeholder="补充进展、证据或验收意见…" value={comment} onChange={(event) => setComment(event.target.value)} /><button className="primary-button"><Send size={14} /></button></form>
  </aside>;
}
