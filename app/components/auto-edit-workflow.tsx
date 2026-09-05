"use client";

import { Check, Clock3, ExternalLink, Film, FolderOpen, History, LoaderCircle, RefreshCw, Scissors, Subtitles, UploadCloud, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EditBoard, EditBoardShotSlot, EditBoardVideoVersion, Platform, PlatformAccount } from "../../shared/types";
import { requestHeaders } from "../../shared/http";

const API = "http://127.0.0.1:4317";

interface AutoEditWorkflowProps {
  projectId: string;
  projectName: string;
  availableEpisodeNumbers: number[];
  videoOutputRoot: string;
  draftRoot: string;
  onProjectSettingsSaved: () => void;
  onToast: (tone: "ok" | "error", text: string) => void;
}

interface LegacyPlan {
  id: string;
  generatedAt: string;
  request?: { episodeNumbers?: number[]; draft?: { name?: string } };
  blockingIssues?: string[];
}

interface RoughCutBatch {
  id: string;
  batchStart: number;
  draftName: string;
  draftPath: string | null;
  status: string;
  createdAt: string;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, headers: requestHeaders(init) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `请求失败：${response.status}`);
  return payload as T;
}

function statusLabel(status: string) {
  return ({
    draft: "待准备", ready: "已排队", submitting: "提交中", generating: "生成中",
    downloading: "下载中", awaiting_review: "待审批", approved: "已批准",
    failed: "失败", blocked: "已阻断", needs_reconcile: "待对账",
    rewriting: "Codex 改写中", validating: "拆镜校验中", queued: "已进入平台队列",
    candidate_ready: "候选版待审批", rejected: "已拒绝", installed: "已安装",
    preview_ready: "预检完成", building: "正在安装", waiting: "等待中",
  } as Record<string, string>)[status] ?? status;
}

function VersionCard({ version, emptyLabel }: { version: EditBoardVideoVersion | null; emptyLabel: string }) {
  if (!version) return <div className="edit-board-version empty"><Film size={22} /><span>{emptyLabel}</span></div>;
  return (
    <article className={`edit-board-version status-${version.status}`}>
      <header><strong>{version.title}</strong><span>{statusLabel(version.status)}</span></header>
      {version.videoUrl ? <video controls preload="metadata" src={`${API}${version.videoUrl}`} /> : (
        <div className="edit-board-video-empty"><Film size={24} /><span>{version.offline ? "归档文件离线" : "视频尚未下载"}</span></div>
      )}
      <dl>
        <div><dt>平台</dt><dd>{version.platform === "jimeng" ? "即梦" : version.platform === "xiaoyunque" ? "小云雀" : "待分配"} · {version.accountKey}</dd></div>
        <div><dt>时长</dt><dd>{version.durationSec == null ? "—" : `${version.durationSec.toFixed(1)}s`}</dd></div>
        <div><dt>归档</dt><dd>{version.archived ? "已登记" : "待下载"}</dd></div>
        <div><dt>校验和</dt><dd title={version.checksum ?? ""}>{version.checksum?.slice(0, 12) || "—"}</dd></div>
      </dl>
      {version.remoteUrl && <a href={version.remoteUrl} target="_blank" rel="noreferrer">平台任务 <ExternalLink size={11} /></a>}
      <details><summary>查看提示词</summary><pre>{version.prompt}</pre></details>
    </article>
  );
}

function ShotSlot({ slot, accounts, instruction, setInstruction, submitRevision, approve, reject, busy }: {
  slot: EditBoardShotSlot;
  accounts: EditBoard["accounts"];
  instruction: string;
  setInstruction: (value: string) => void;
  submitRevision: (slot: EditBoardShotSlot, platform: Platform, accountKey: string) => Promise<void>;
  approve: (id: string) => Promise<void>;
  reject: (id: string) => Promise<void>;
  busy: string | null;
}) {
  const inheritedPlatform = slot.current?.platform === "xiaoyunque" ? "xiaoyunque" : "jimeng";
  const availableAccounts = accounts.filter((account) => account.enabled);
  const defaultAccount = availableAccounts.find((account) => account.platform === inheritedPlatform && account.accountKey === slot.current?.accountKey)
    ?? availableAccounts.find((account) => account.platform === inheritedPlatform) ?? availableAccounts[0];
  const [accountId, setAccountId] = useState(defaultAccount?.id ?? "");
  const selectedAccount = availableAccounts.find((account) => account.id === accountId) ?? defaultAccount;
  const activeRevision = slot.revision && !["approved", "rejected", "failed"].includes(slot.revision.status);
  const canApprove = slot.revision?.status === "candidate_ready" && Boolean(slot.candidate?.archived);
  return (
    <section className="edit-board-shot">
      <header className="edit-board-shot-head">
        <div><span>SHOT {String(slot.shotNumber).padStart(2, "0")}</span><strong>{slot.title || `第 ${slot.shotNumber} 段`}</strong></div>
        <small>固定槽位 · 整集顺序不变</small>
      </header>
      <div className="edit-board-comparison">
        <div><b>当前采用版</b><VersionCard version={slot.current} emptyLabel="暂无已批准归档版本" /></div>
        <div><b>候选版</b><VersionCard version={slot.candidate} emptyLabel={activeRevision ? statusLabel(slot.revision!.status) : "尚未发起修订"} /></div>
      </div>
      {slot.current && slot.candidate && <details className="edit-board-prompt-compare"><summary>提示词左右对比</summary><div><pre>{slot.current.prompt}</pre><pre>{slot.candidate.prompt}</pre></div></details>}
      {slot.revision?.instruction && <p className="edit-board-last-request"><b>本次修改要求：</b>{slot.revision.instruction}</p>}
      {slot.revision?.errorMessage && <p className="edit-board-error">{slot.revision.errorMessage}</p>}
      {canApprove ? (
        <div className="edit-board-approval">
          <span>v{slot.candidate?.version} 已下载，批准后才会进入剪映。</span>
          <button disabled={busy === slot.shotId} onClick={() => void approve(slot.revision!.id)}><Check size={14} />批准采用</button>
          <button className="danger" disabled={busy === slot.shotId} onClick={() => void reject(slot.revision!.id)}><X size={14} />拒绝</button>
        </div>
      ) : (
        <div className="edit-board-revision-box">
          <textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder="例：把孩子抱紧小狐狸的动作做得更具体，保留原台词和前后 Shot 连续性。" disabled={Boolean(activeRevision)} />
          <select value={selectedAccount?.id ?? ""} onChange={(event) => setAccountId(event.target.value)} disabled={Boolean(activeRevision)}>
            {availableAccounts.map((account) => <option key={account.id} value={account.id}>{account.displayName} · {account.backend.toUpperCase()}</option>)}
          </select>
          <button disabled={Boolean(activeRevision) || instruction.trim().length < 2 || !selectedAccount || busy === slot.shotId} onClick={() => selectedAccount && void submitRevision(slot, selectedAccount.platform, selectedAccount.accountKey)}>
            {activeRevision || busy === slot.shotId ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
            {activeRevision ? statusLabel(slot.revision!.status) : "改写并重新生成该 Shot"}
          </button>
        </div>
      )}
    </section>
  );
}

function AccountRow({ account, save }: {
  account: PlatformAccount;
  save: (id: string, values: Record<string, unknown>) => Promise<void>;
}) {
  const [name, setName] = useState(account.displayName);
  const [enabled, setEnabled] = useState(account.enabled);
  const [backend, setBackend] = useState(account.backend);
  const [points, setPoints] = useState(account.points == null ? "" : String(account.points));
  const [membershipExpiresOn, setMembershipExpiresOn] = useState(account.membershipExpiresOn ?? "");
  const [monthlyPointsResetDay, setMonthlyPointsResetDay] = useState(account.monthlyPointsResetDay == null ? "" : String(account.monthlyPointsResetDay));
  const [monthlyPointsResetTime, setMonthlyPointsResetTime] = useState(account.monthlyPointsResetTime ?? "");
  useEffect(() => {
    setName(account.displayName);
    setEnabled(account.enabled);
    setBackend(account.backend);
    setPoints(account.points == null ? "" : String(account.points));
    setMembershipExpiresOn(account.membershipExpiresOn ?? "");
    setMonthlyPointsResetDay(account.monthlyPointsResetDay == null ? "" : String(account.monthlyPointsResetDay));
    setMonthlyPointsResetTime(account.monthlyPointsResetTime ?? "");
  }, [account]);
  const parsedPoints = points.trim() ? Number(points) : null;
  const parsedResetDay = monthlyPointsResetDay.trim() ? Number(monthlyPointsResetDay) : null;
  const pointsValid = parsedPoints == null || (Number.isFinite(parsedPoints) && parsedPoints >= 0);
  const resetValid = (parsedResetDay == null && !monthlyPointsResetTime) ||
    (Number.isInteger(parsedResetDay) && parsedResetDay! >= 1 && parsedResetDay! <= 31 && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(monthlyPointsResetTime));
  return <div className="edit-board-account-row">
    <div className="platform-account-identity"><strong>{account.platform === "jimeng" ? "即梦" : "小云雀"}</strong><small>{account.accountKey}</small></div>
    <label>账号名称<input type="text" value={name} onChange={(event) => setName(event.target.value)} /></label>
    <label>剩余积分<input type="number" min="0" step="any" value={points} placeholder="未记录" onChange={(event) => setPoints(event.target.value)} /></label>
    <label>会员到期日期<input type="date" value={membershipExpiresOn} onChange={(event) => setMembershipExpiresOn(event.target.value)} /></label>
    <label>每月重置日<input type="number" min="1" max="31" step="1" value={monthlyPointsResetDay} placeholder="1–31" onChange={(event) => setMonthlyPointsResetDay(event.target.value)} /></label>
    <label>重置时间<input type="time" step="60" value={monthlyPointsResetTime} onChange={(event) => setMonthlyPointsResetTime(event.target.value)} /></label>
    <label>执行后端<select value={backend} disabled={account.platform === "jimeng" || (account.platform === "xiaoyunque" && account.accountKey === "account2")} onChange={(event) => setBackend(event.target.value as "cli" | "canvas")}>
      <option value="cli">CLI</option><option value="canvas">固定画布</option>
    </select></label>
    <label className="platform-account-enabled"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />启用</label>
    <button disabled={!pointsValid || !resetValid || !name.trim()} onClick={() => void save(account.id, {
      displayName: name,
      enabled,
      backend,
      points: parsedPoints,
      membershipExpiresOn: membershipExpiresOn || null,
      monthlyPointsResetDay: parsedResetDay,
      monthlyPointsResetTime: monthlyPointsResetTime || null,
      canvasMode: account.platform === "jimeng" ? "none" : backend === "canvas" ? "fixed" : account.accountKey === "account1" ? "mirror" : "none",
    })}>保存</button>
    <small className="platform-account-meta">{account.expectedOAuthIdentity ? `OAuth ${account.expectedOAuthIdentity}` : "OAuth 身份尚未绑定"}{account.pointsUpdatedAt ? ` · 账号台账更新于 ${new Date(account.pointsUpdatedAt).toLocaleString("zh-CN", { hour12: false })}` : " · 账号台账尚未记录"}</small>
  </div>;
}

export function PlatformAccountSettings({ projectId, onToast }: {
  projectId: string | null;
  onToast: (tone: "ok" | "error", text: string) => void;
}) {
  const [accounts, setAccounts] = useState<PlatformAccount[]>([]);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    if (!projectId) { setAccounts([]); return; }
    setLoading(true);
    try { setAccounts(await api<PlatformAccount[]>(`/api/projects/${projectId}/platform-accounts`)); }
    catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setLoading(false); }
  }, [onToast, projectId]);
  useEffect(() => { void load(); }, [load]);
  const save = async (accountId: string, values: Record<string, unknown>) => {
    if (!projectId) return;
    try {
      const updated = await api<PlatformAccount>(`/api/projects/${projectId}/platform-accounts/${accountId}`, {
        method: "PATCH", body: JSON.stringify(values),
      });
      setAccounts((current) => current.map((account) => account.id === updated.id ? updated : account));
      onToast("ok", `${updated.displayName}的账号与积分记录已保存`);
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
  };
  return <section className="setting-section vertical platform-account-settings">
    <div className="setting-copy"><strong>当前项目平台账号</strong><small>统一管理 4 个即梦、2 个小云雀账号的名称、剩余积分、会员到期日和每月积分重置时刻。均为人工台账，不自动查询或切号。</small></div>
    {!projectId ? <p className="platform-account-empty">请先选择一个项目。</p> : loading ? <p className="platform-account-empty"><LoaderCircle className="spin" size={14} />正在读取账号…</p> : <div className="platform-account-settings-list">{accounts.map((account) => <AccountRow key={account.id} account={account} save={save} />)}</div>}
  </section>;
}

export function AutoEditWorkflow({ projectId, projectName, availableEpisodeNumbers, videoOutputRoot, draftRoot, onProjectSettingsSaved, onToast }: AutoEditWorkflowProps) {
  const [tab, setTab] = useState<"board" | "jianying" | "history">("board");
  const [board, setBoard] = useState<EditBoard | null>(null);
  const [episodeNumber, setEpisodeNumber] = useState<number | null>(availableEpisodeNumbers[0] ?? null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [instructions, setInstructions] = useState<Record<string, string>>({});
  const [legacyPlans, setLegacyPlans] = useState<LegacyPlan[]>([]);
  const [roughCuts, setRoughCuts] = useState<RoughCutBatch[]>([]);
  const [latestDraft, setLatestDraft] = useState<RoughCutBatch | null>(null);
  const [videoRoot, setVideoRoot] = useState(videoOutputRoot);
  const [draftPath, setDraftPath] = useState(draftRoot);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => setVideoRoot(videoOutputRoot), [videoOutputRoot]);
  useEffect(() => setDraftPath(draftRoot), [draftRoot]);

  const chooseDirectory = async (target: "video" | "draft") => {
    try {
      const result = await api<{ path: string | null }>("/api/system/choose-directory", { method: "POST" });
      if (result.path) target === "video" ? setVideoRoot(result.path) : setDraftPath(result.path);
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
  };

  const saveEditingDirectories = async () => {
    setBusy("editing-directories");
    try {
      await Promise.all([
        api(`/api/projects/${projectId}/storage`, { method: "PATCH", body: JSON.stringify({ videoOutputRoot: videoRoot.trim() }) }),
        api(`/api/projects/${projectId}/rough-cut-settings`, { method: "PATCH", body: JSON.stringify({ draftRoot: draftPath.trim() }) }),
      ]);
      onProjectSettingsSaved();
      onToast("ok", "视频归档与剪映草稿目录已保存");
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const next = await api<EditBoard>(`/api/projects/${projectId}/edit-board`);
      setBoard(next);
      setEpisodeNumber((current) => current && next.episodes.some((episode) => episode.episodeNumber === current) ? current : next.episodes[0]?.episodeNumber ?? null);
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { if (!quiet) setLoading(false); }
  }, [projectId, onToast]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const source = new EventSource(`${API}/api/events`);
    source.addEventListener("update", () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(() => void refresh(true), 350);
    });
    return () => { source.close(); if (refreshTimer.current) clearTimeout(refreshTimer.current); };
  }, [refresh]);

  useEffect(() => {
    if (tab !== "history") return;
    void Promise.all([
      api<{ plans: LegacyPlan[] }>(`/api/projects/${projectId}/auto-edit-plans`),
      api<{ batches: RoughCutBatch[] }>(`/api/projects/${projectId}/rough-cuts`),
    ]).then(([plans, batches]) => { setLegacyPlans(plans.plans); setRoughCuts(batches.batches); })
      .catch((error) => onToast("error", error instanceof Error ? error.message : String(error)));
  }, [tab, projectId, onToast]);

  const episode = useMemo(() => board?.episodes.find((item) => item.episodeNumber === episodeNumber) ?? null, [board, episodeNumber]);

  const submitRevision = async (slot: EditBoardShotSlot, platform: Platform, accountKey: string) => {
    setBusy(slot.shotId);
    try {
      await api(`/api/projects/${projectId}/shots/${slot.shotId}/revisions`, { method: "POST", body: JSON.stringify({ instruction: instructions[slot.shotId] ?? "", platform, accountKey, idempotencyKey: crypto.randomUUID() }) });
      setInstructions((current) => ({ ...current, [slot.shotId]: "" }));
      onToast("ok", `Shot ${slot.shotNumber} 已启动 Codex 拆镜修订`);
      await refresh(true);
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };

  const decideRevision = async (slot: EditBoardShotSlot, revisionId: string, decision: "approve" | "reject") => {
    setBusy(slot.shotId);
    try {
      await api(`/api/shot-video-revisions/${revisionId}/${decision}`, { method: "POST" });
      onToast("ok", decision === "approve" ? `Shot ${slot.shotNumber} 已切换到候选版` : `Shot ${slot.shotNumber} 已拒绝，仍使用原版`);
      await refresh(true);
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };

  const createDraft = async () => {
    if (!episodeNumber) return;
    setBusy("jianying");
    try {
      const batch = await api<RoughCutBatch>(`/api/projects/${projectId}/episodes/${episodeNumber}/jianying-drafts`, { method: "POST" });
      setLatestDraft(batch);
      onToast("ok", `EP${String(episodeNumber).padStart(3, "0")} 剪映草稿已创建`);
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };

  const createCaptionWorkOrder = async () => {
    if (!episodeNumber || !latestDraft) return;
    setBusy("caption");
    try {
      await api(`/api/projects/${projectId}/caption-jobs`, { method: "POST", body: JSON.stringify({ episodeNumber, roughCutBatchId: latestDraft.id }) });
      onToast("ok", "已创建“剪映原生语音识别 + Codex”字幕工单");
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };

  const syncCanvas = async () => {
    if (!episodeNumber) return;
    setBusy("canvas");
    try {
      await api(`/api/projects/${projectId}/episodes/${episodeNumber}/xiaoyunque-canvas/sync`, { method: "POST" });
      onToast("ok", "小云雀账号1画布镜像已对账同步");
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };

  const saveAccount = async (accountId: string, values: Record<string, unknown>) => {
    setBusy(`account-${accountId}`);
    try {
      await api(`/api/projects/${projectId}/platform-accounts/${accountId}`, { method: "PATCH", body: JSON.stringify(values) });
      await refresh(true);
      onToast("ok", "平台账号设置已更新");
    } catch (error) { onToast("error", error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };

  return (
    <section className="auto-edit-workflow edit-board-shell">
      <section className="editing-project-directories" aria-label="当前项目剪辑目录">
        <div><strong>当前项目剪辑目录</strong><small>下载归档与剪映草稿都在本项目剪辑模块内管理。</small></div>
        <label>视频下载归档目录<span><input value={videoRoot} onChange={(event) => setVideoRoot(event.target.value)} placeholder="/Volumes/Six/项目/原始素材" /><button type="button" onClick={() => void chooseDirectory("video")}><FolderOpen size={14} />选择</button></span></label>
        <label>剪映草稿目录<span><input value={draftPath} onChange={(event) => setDraftPath(event.target.value)} placeholder="自动探测剪映草稿目录" /><button type="button" onClick={() => void chooseDirectory("draft")}><FolderOpen size={14} />选择</button></span></label>
        <button type="button" className="editing-directory-save" disabled={busy === "editing-directories"} onClick={() => void saveEditingDirectories()}>{busy === "editing-directories" ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}保存目录</button>
      </section>
      <header className="edit-board-hero">
        <div><span>自动剪辑 · 轻量工作台</span><h2>{projectName} 视频素材板</h2><p>故事板、平台生成、下载归档、版本审批和剪映草稿分开验收。</p></div>
        <button onClick={() => void refresh()} disabled={loading}><RefreshCw className={loading ? "spin" : ""} size={15} />刷新素材</button>
      </header>
      <nav className="edit-board-tabs">
        <button className={tab === "board" ? "active" : ""} onClick={() => setTab("board")}><Film size={15} />视频素材预览</button>
        <button className={tab === "jianying" ? "active" : ""} onClick={() => setTab("jianying")}><Scissors size={15} />剪映草稿</button>
        <button className={tab === "history" ? "active" : ""} onClick={() => setTab("history")}><History size={15} />历史记录·只读</button>
      </nav>
      <details className="edit-board-accounts">
        <summary>{board?.accounts.filter((account) => account.enabled).length ?? 0} 个平台账号 · 重命名 / 启停 / 后端绑定</summary>
        <div>{board?.accounts.map((account) => <AccountRow key={account.id} account={account} save={saveAccount} />)}</div>
      </details>
      {(tab === "board" || tab === "jianying") && <div className="edit-board-toolbar">
        <label>集数<select value={episodeNumber ?? ""} onChange={(event) => setEpisodeNumber(Number(event.target.value))}>{(board?.episodes ?? []).map((item) => <option key={item.episodeNumber} value={item.episodeNumber}>第 {item.episodeNumber} 集 · {item.slots.length} Shot</option>)}</select></label>
        <span>{board?.pendingAssociationCount ? `${board.pendingAssociationCount} 个模糊素材待关联` : "未知文件不会自动猜测绑定"}</span>
      </div>}
      {tab === "board" && <div className="edit-board-list">
        {loading && !board ? <div className="edit-board-empty"><LoaderCircle className="spin" />正在读取正式 Shot 槽位…</div> : episode?.slots.map((slot) => <ShotSlot key={slot.shotId} slot={slot} accounts={board?.accounts ?? []} instruction={instructions[slot.shotId] ?? ""} setInstruction={(value) => setInstructions((current) => ({ ...current, [slot.shotId]: value }))} submitRevision={submitRevision} approve={(id) => decideRevision(slot, id, "approve")} reject={(id) => decideRevision(slot, id, "reject")} busy={busy} />)}
        {!loading && !episode?.slots.length && <div className="edit-board-empty"><Film />本集还没有正式故事板 Shot。</div>}
      </div>}
      {tab === "jianying" && <div className="jianying-light-panel">
        <section><span>01</span><div><h3>当前采用版检查</h3><p>只读取每个 Shot 已批准归档的当前版；候选 v2 不会提前进入草稿。</p></div><b>{episode?.slots.filter((slot) => slot.current?.status === "approved" && slot.current.archived).length ?? 0}/{episode?.slots.length ?? 0}</b></section>
        <section><span>02</span><div><h3>新建剪映草稿</h3><p>0→EOF · 1x · 不裁切 · 不重排 · 保留原音。剪映必须关闭，原子安装，不改旧草稿数据库。</p><small>{draftRoot || "草稿目录使用项目默认设置"}</small></div><button disabled={busy === "jianying" || !episode?.slots.length} onClick={() => void createDraft()}>{busy === "jianying" ? <LoaderCircle className="spin" size={14} /> : <Scissors size={14} />}创建草稿</button></section>
        <section><span>03</span><div><h3>剪映原生字幕工单</h3><p>仅创建“剪映原生语音识别 + Codex 操作”工单。音乐、音效、配音不在片场引擎自动生成。</p></div><button disabled={!latestDraft || busy === "caption"} onClick={() => void createCaptionWorkOrder()}><Subtitles size={14} />创建字幕工单</button></section>
        <section><span>04</span><div><h3>小云雀账号1画布镜像</h3><p>CLI 生成与下载后回填；v2 放在 v1 旁边。这不是“画布原生生成”。</p></div><button disabled={busy === "canvas"} onClick={() => void syncCanvas()}><UploadCloud size={14} />人工对账同步</button></section>
        {latestDraft && <p className="jianying-latest"><Check size={14} />{latestDraft.draftName} · {statusLabel(latestDraft.status)}</p>}
      </div>}
      {tab === "history" && <div className="edit-board-history">
        <p><Clock3 size={14} />旧自动剪辑计划与验收回执仅供查看，不再提供重新运行入口。</p>
        <h3>旧自动剪辑计划</h3><div>{legacyPlans.map((plan) => <article key={plan.id}><strong>{plan.request?.draft?.name || plan.id}</strong><span>{plan.request?.episodeNumbers?.map((number) => `EP${number}`).join("、") || "—"}</span><small>{new Date(plan.generatedAt).toLocaleString()}</small><em>{plan.blockingIssues?.length ? `${plan.blockingIssues.length} 个历史阻断项` : "历史回执"}</em></article>)}</div>
        <h3>剪映草稿记录</h3><div>{roughCuts.map((batch) => <article key={batch.id}><strong>{batch.draftName}</strong><span>EP{String(batch.batchStart).padStart(3, "0")}</span><small>{batch.createdAt ? new Date(batch.createdAt).toLocaleString() : "—"}</small><em>{statusLabel(batch.status)}</em></article>)}</div>
      </div>}
    </section>
  );
}
