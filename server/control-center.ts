import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { now } from "./config.js";
import { DramaDatabase } from "./database.js";
import type {
  ApprovalDecision,
  AssetReplica,
  ControlCommand,
  ControlCommandAction,
  ControlCommandStatus,
  ControlRisk,
  HostAccountBinding,
  HostAgent,
  Incident,
  IncidentCategory,
  Platform,
  PlatformAccountId,
  ProgressEvent,
  ProgressEventKind,
  RepairPlaybook,
  TransferPackage,
} from "../shared/types.js";

type Row = Record<string, unknown>;

const TERMINAL_COMMAND_STATUSES: ControlCommandStatus[] = [
  "completed",
  "failed",
  "cancelled",
];

const APPROVAL_ACTIONS = new Set<ControlCommandAction>([
  "submit_generation",
  "resume_batches",
  "retry_task",
  "takeover_leader",
]);

const SENSITIVE_PATH_PATTERN =
  /(^|[/\\])(?:\.env(?:\.|$)|browser-profile|cookies?|credentials?|keychain|login-state|oauth|tokens?)([/\\]|$)/i;

function json<T>(value: unknown, fallback: T): T {
  try {
    return JSON.parse(String(value ?? "")) as T;
  } catch {
    return fallback;
  }
}

function bool(value: unknown) {
  return Number(value ?? 0) === 1;
}

function normalizeFailureMessage(message: string) {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<uuid>")
    .replace(/\bom_[a-z0-9]+\b/gi, "<message_id>")
    .replace(/\b(?:thread|run|request)[_-]?id[=:：\s]+[\w-]+/gi, "id=<id>")
    .replace(/(?:\/(?:Volumes|Users|private|tmp)\/[^\s"'，。；]+)/g, "<local_path>")
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?\b/g, "<time>")
    .replace(/\d+(?:\.\d+)?\s*(?:ms|秒|分钟|次|MB|GB)/gi, "<number>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 800);
}

function projectControlAliases(project: { name: string; root_path: string }) {
  const aliases = new Set([project.name]);
  try {
    const readme = readFileSync(join(project.root_path, "README.md"), "utf8");
    const chineseName = readme.match(/中文项目名[^\n《]*《([^》]+)》/)?.[1]?.trim();
    const shortName = readme.match(/精品短名[^\n*]*\*\*([^*]+)\*\*/)?.[1]?.trim();
    const code = readme.match(/项目代号[^\n`]*`([^`]+)`/)?.[1]?.trim();
    if (chineseName) aliases.add(chineseName);
    if (shortName) aliases.add(shortName);
    if (code) aliases.add(code);
  } catch {
    // The project database remains usable when a replicated host has not yet
    // received the optional README metadata file.
  }
  return [...aliases];
}

export function classifyIncident(errorCode: string, message: string): IncidentCategory {
  const combined = `${errorCode} ${message}`.toLowerCase();
  if (/unknown_submission|待对账|无法确认.*等待框/.test(combined)) return "unknown_submission";
  if (/login|captcha|验证码|风控|登录/.test(combined)) return "auth_or_risk_control";
  if (/site_changed|页面|选择器|locator|dom|工具栏|创作类型/.test(combined)) return "platform_ui_change";
  if (/quota|余额|积分|并发|限额|resource/.test(combined)) return "resource_limit";
  if (/download|archive|归档|同步|checksum|校验和/.test(combined)) return "archive_or_sync";
  if (/quality_rejected|人工验收|成片|动作|连续性/.test(combined)) return "output_quality";
  if (/音频|audio|语音|声音/.test(combined)) return "audio_compliance";
  if (/图片|image|参考图|构图|人物漂移|identity/.test(combined)) return "image_semantic_quality";
  if (/违禁|敏感词|prompt|提示词|rejected|parameter|审核/.test(combined)) return "prompt_compliance";
  if (/upload|素材|文件不存在|not found|decode|格式/.test(combined)) return "input_asset";
  return "network";
}

export interface CreateControlCommandInput {
  id?: string;
  idempotencyKey: string;
  source?: ControlCommand["source"];
  sourceMessageId?: string | null;
  requestedBy: string;
  action: ControlCommandAction;
  risk?: ControlRisk;
  projectId?: string | null;
  episodeNumbers?: number[];
  taskIds?: string[];
  platform?: Platform | null;
  accountId?: PlatformAccountId | null;
  requestedHostId?: string | null;
  payload?: Record<string, unknown>;
  pendingConfirmation?: boolean;
  requiresApproval?: boolean;
}

export class ControlCenter {
  constructor(readonly database: DramaDatabase) {
    this.ensureSchema();
  }

  ensureSchema() {
    this.database.db.exec(`
      CREATE TABLE IF NOT EXISTS control_commands (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        source_message_id TEXT,
        requested_by TEXT NOT NULL,
        action TEXT NOT NULL,
        risk TEXT NOT NULL,
        status TEXT NOT NULL,
        project_id TEXT,
        episode_numbers_json TEXT NOT NULL DEFAULT '[]',
        task_ids_json TEXT NOT NULL DEFAULT '[]',
        platform TEXT,
        account_id TEXT,
        requested_host_id TEXT,
        assigned_host_id TEXT,
        leader_epoch INTEGER NOT NULL DEFAULT 0,
        requires_approval INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_control_commands_status
        ON control_commands(status, assigned_host_id, created_at);

      CREATE TABLE IF NOT EXISTS host_agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'online',
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        active_load INTEGER NOT NULL DEFAULT 0,
        leader_epoch INTEGER NOT NULL DEFAULT 0,
        last_heartbeat_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS host_account_bindings (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL REFERENCES host_agents(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL,
        label TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(platform, account_id)
      );
      CREATE TABLE IF NOT EXISTS control_leases (
        name TEXT PRIMARY KEY,
        holder_host_id TEXT,
        epoch INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS progress_events (
        id TEXT PRIMARY KEY,
        subject_type TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        current_value INTEGER NOT NULL DEFAULT 0,
        total_value INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL,
        host_id TEXT,
        notify_lark INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_progress_subject
        ON progress_events(subject_type, subject_id, created_at);

      CREATE TABLE IF NOT EXISTS incidents (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        project_id TEXT,
        task_id TEXT,
        platform TEXT,
        stage TEXT NOT NULL,
        error_code TEXT NOT NULL,
        normalized_message TEXT NOT NULL,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'open',
        quarantined INTEGER NOT NULL DEFAULT 0,
        evidence_json TEXT NOT NULL DEFAULT '{}',
        diagnosis_json TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repair_playbooks (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL,
        conditions_json TEXT NOT NULL DEFAULT '{}',
        action_json TEXT NOT NULL DEFAULT '{}',
        verification_json TEXT NOT NULL DEFAULT '{}',
        automatic INTEGER NOT NULL DEFAULT 0,
        max_automatic_runs INTEGER NOT NULL DEFAULT 1,
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        valid_until TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_playbooks_fingerprint
        ON repair_playbooks(fingerprint, updated_at);

      CREATE TABLE IF NOT EXISTS incident_diagnosis_jobs (
        incident_id TEXT PRIMARY KEY REFERENCES incidents(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'queued',
        claimed_by TEXT,
        lease_expires_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS incident_source_events (
        idempotency_key TEXT PRIMARY KEY,
        incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_decisions (
        id TEXT PRIMARY KEY,
        command_id TEXT REFERENCES control_commands(id) ON DELETE CASCADE,
        incident_id TEXT REFERENCES incidents(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        requested_by TEXT NOT NULL,
        decided_by TEXT,
        reason TEXT NOT NULL DEFAULT '',
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS asset_replicas (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        checksum TEXT NOT NULL,
        host_id TEXT NOT NULL,
        local_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'available',
        verified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(asset_id, version, host_id)
      );
      CREATE INDEX IF NOT EXISTS idx_asset_replicas_checksum
        ON asset_replicas(checksum, host_id, state);

      CREATE TABLE IF NOT EXISTS transfer_packages (
        id TEXT PRIMARY KEY,
        command_id TEXT REFERENCES control_commands(id) ON DELETE SET NULL,
        source_host_id TEXT NOT NULL,
        target_host_id TEXT NOT NULL,
        status TEXT NOT NULL,
        local_path TEXT NOT NULL,
        drive_file_token TEXT,
        manifest_json TEXT NOT NULL,
        checksum TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        verified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lark_outbox (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.database.db.prepare(
      `INSERT OR IGNORE INTO control_leases(name, holder_host_id, epoch, expires_at, updated_at)
       VALUES ('dramaflow-control', NULL, 0, NULL, ?)`,
    ).run(now());
  }

  private mapCommand(row: Row): ControlCommand {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      source: row.source as ControlCommand["source"],
      sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
      requestedBy: String(row.requested_by),
      action: row.action as ControlCommandAction,
      risk: row.risk as ControlRisk,
      status: row.status as ControlCommandStatus,
      projectId: row.project_id ? String(row.project_id) : null,
      episodeNumbers: json<number[]>(row.episode_numbers_json, []),
      taskIds: json<string[]>(row.task_ids_json, []),
      platform: row.platform ? row.platform as Platform : null,
      accountId: row.account_id ? row.account_id as PlatformAccountId : null,
      requestedHostId: row.requested_host_id ? String(row.requested_host_id) : null,
      assignedHostId: row.assigned_host_id ? String(row.assigned_host_id) : null,
      leaderEpoch: Number(row.leader_epoch ?? 0),
      requiresApproval: bool(row.requires_approval),
      payload: json<Record<string, unknown>>(row.payload_json, {}),
      result: row.result_json ? json<Record<string, unknown>>(row.result_json, {}) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createCommand(input: CreateControlCommandInput) {
    const existing = this.database.db.prepare(
      "SELECT * FROM control_commands WHERE idempotency_key = ?",
    ).get(input.idempotencyKey) as Row | undefined;
    if (existing) return { command: this.mapCommand(existing), created: false };

    const id = input.id ?? randomUUID();
    const timestamp = now();
    const risk = input.risk ?? (APPROVAL_ACTIONS.has(input.action) ? "paid" : "low");
    const requiresApproval = input.requiresApproval ??
      (APPROVAL_ACTIONS.has(input.action) || ["high", "paid", "destructive"].includes(risk));
    const status: ControlCommandStatus = input.pendingConfirmation
      ? "pending_confirmation"
      : requiresApproval
        ? "awaiting_approval"
        : "queued";
    this.database.db.prepare(
      `INSERT INTO control_commands(
        id, idempotency_key, source, source_message_id, requested_by, action, risk,
        status, project_id, episode_numbers_json, task_ids_json, platform, account_id,
        requested_host_id, requires_approval, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.idempotencyKey,
      input.source ?? "local_api",
      input.sourceMessageId ?? null,
      input.requestedBy,
      input.action,
      risk,
      status,
      input.projectId ?? null,
      JSON.stringify(input.episodeNumbers ?? []),
      JSON.stringify(input.taskIds ?? []),
      input.platform ?? null,
      input.accountId ?? null,
      input.requestedHostId ?? null,
      requiresApproval ? 1 : 0,
      JSON.stringify(input.payload ?? {}),
      timestamp,
      timestamp,
    );
    this.addProgress({
      subjectType: "command",
      subjectId: id,
      kind: requiresApproval ? "approval_required" : "accepted",
      message: requiresApproval ? "命令已接收，等待人工审批" : "命令已接收",
    });
    const command = this.getCommand(id)!;
    if (requiresApproval && !input.pendingConfirmation) {
      this.requestApproval({
        commandId: id,
        action: input.action,
        requestedBy: input.requestedBy,
        reason: `高风险命令：${input.action}`,
      });
    }
    return { command, created: true };
  }

  getCommand(id: string) {
    const row = this.database.db.prepare("SELECT * FROM control_commands WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapCommand(row) : null;
  }

  listCommands(status?: ControlCommandStatus, assignedHostId?: string) {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (status) {
      clauses.push("status = ?");
      values.push(status);
    }
    if (assignedHostId) {
      clauses.push("assigned_host_id = ?");
      values.push(assignedHostId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return (this.database.db.prepare(
      `SELECT * FROM control_commands ${where} ORDER BY created_at DESC LIMIT 500`,
    ).all(...values) as Row[]).map((row) => this.mapCommand(row));
  }

  updateCommand(id: string, values: Partial<{
    status: ControlCommandStatus;
    assignedHostId: string | null;
    leaderEpoch: number;
    result: Record<string, unknown> | null;
    errorMessage: string | null;
  }>) {
    const mapping: Record<string, string> = {
      status: "status",
      assignedHostId: "assigned_host_id",
      leaderEpoch: "leader_epoch",
      result: "result_json",
      errorMessage: "error_message",
    };
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key]} = ?`);
      params.push(key === "result" && value != null ? JSON.stringify(value) : value as SQLInputValue);
    }
    if (!fields.length) return this.getCommand(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.database.db.prepare(`UPDATE control_commands SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    return this.getCommand(id);
  }

  cancelCommand(id: string, requestedBy: string) {
    const command = this.getCommand(id);
    if (!command) throw new Error("控制命令不存在");
    if (TERMINAL_COMMAND_STATUSES.includes(command.status)) return command;
    if (command.status === "running") throw new Error("运行中的命令必须先停止底层任务，不能只取消控制记录");
    const updated = this.updateCommand(id, {
      status: "cancelled",
      result: { cancelledBy: requestedBy, cancelledAt: now() },
    })!;
    this.addProgress({ subjectType: "command", subjectId: id, kind: "completed", message: "命令已取消" });
    return updated;
  }

  parseNaturalLanguage(input: {
    text: string;
    messageId: string;
    requestedBy: string;
  }) {
    const text = input.text.trim();
    let action: ControlCommandAction = "submit_generation";
    let risk: ControlRisk = "paid";
    if (/暂停/.test(text)) {
      action = "pause_batches";
      risk = "low";
    } else if (/恢复|继续/.test(text)) {
      action = "resume_batches";
      risk = "paid";
    } else if (/接管/.test(text)) {
      action = "takeover_leader";
      risk = "high";
    } else if (/重试|重新生成/.test(text)) {
      action = "retry_task";
      risk = "paid";
    } else if (/同步.*素材|素材.*同步/.test(text)) {
      action = "sync_assets";
      risk = "medium";
    }

    const platform: Platform | null = /小云雀/.test(text)
      ? "xiaoyunque"
      : /即梦/.test(text)
        ? "jimeng"
        : null;
    const accountId: PlatformAccountId | null = /账号\s*2|二号账号/.test(text)
      ? "account2"
      : /账号\s*1|一号账号/.test(text)
        ? "account1"
        : null;
    const requestedHostId = /公司/.test(text) ? "office" : /家里|家中/.test(text) ? "home" : null;
    const range = /第?\s*(\d+)\s*(?:[-–—~到至])\s*(\d+)\s*集/.exec(text);
    const single = /第\s*(\d+)\s*集/.exec(text);
    const episodeNumbers: number[] = [];
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (end >= start && end - start <= 100) {
        for (let episode = start; episode <= end; episode += 1) episodeNumbers.push(episode);
      }
    } else if (single) episodeNumbers.push(Number(single[1]));

    const projects = this.database.db.prepare(
      "SELECT id, name, root_path FROM projects WHERE archived_at IS NULL ORDER BY LENGTH(name) DESC",
    ).all() as Array<{ id: string; name: string; root_path: string }>;
    const projectsWithAliases = projects.map((project) => ({
      ...project,
      aliases: projectControlAliases(project),
    }));
    const directMatches = projectsWithAliases.flatMap((project) => {
      const matchedAlias = project.aliases
        .filter((alias) => text.toLowerCase().includes(alias.toLowerCase()))
        .sort((left, right) => right.length - left.length)[0];
      return matchedAlias ? [{ id: project.id, name: project.name, matchedAlias }] : [];
    });
    const uniqueDirectMatches = [...new Map(directMatches.map((item) => [item.id, item])).values()];
    const overseasProjects = projectsWithAliases.filter((project) =>
      project.aliases.some((alias) => alias === "LLFLBD") || /^[\x00-\x7F]+$/.test(project.name),
    );
    const matches = uniqueDirectMatches.length === 0 && /海外剧|海外短剧/i.test(text) && overseasProjects.length === 1
      ? [{ id: overseasProjects[0].id, name: overseasProjects[0].name, matchedAlias: "海外剧" }]
      : uniqueDirectMatches;
    const projectId = matches.length === 1 ? matches[0].id : null;
    const pendingConfirmation = (action === "submit_generation" &&
      (!projectId || !episodeNumbers.length || !platform)) || matches.length > 1;
    return this.createCommand({
      idempotencyKey: `lark:${input.messageId}`,
      source: "lark_message",
      sourceMessageId: input.messageId,
      requestedBy: input.requestedBy,
      action,
      risk,
      projectId,
      episodeNumbers,
      platform,
      accountId,
      requestedHostId,
      pendingConfirmation,
      payload: { rawText: text, projectMatches: matches },
    });
  }

  registerHost(input: {
    id: string;
    name: string;
    role?: HostAgent["role"];
    capabilities?: HostAgent["capabilities"];
    activeLoad?: number;
  }) {
    const timestamp = now();
    const capabilities = input.capabilities ?? { platforms: [], cliBackends: [], maxConcurrency: {} };
    this.database.db.prepare(
      `INSERT INTO host_agents(
        id, name, role, status, capabilities_json, active_load, last_heartbeat_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'online', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, role = excluded.role, status = 'online',
        capabilities_json = excluded.capabilities_json, active_load = excluded.active_load,
        last_heartbeat_at = excluded.last_heartbeat_at, updated_at = excluded.updated_at`,
    ).run(
      input.id,
      input.name,
      input.role ?? "worker",
      JSON.stringify(capabilities),
      input.activeLoad ?? 0,
      timestamp,
      timestamp,
      timestamp,
    );
    return this.getHost(input.id)!;
  }

  heartbeatHost(id: string, values: Partial<{
    activeLoad: number;
    capabilities: HostAgent["capabilities"];
    status: HostAgent["status"];
  }> = {}) {
    const host = this.getHost(id);
    if (!host) throw new Error("主机尚未注册");
    this.database.db.prepare(
      `UPDATE host_agents SET active_load = ?, capabilities_json = ?, status = ?,
       last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
    ).run(
      values.activeLoad ?? host.activeLoad,
      JSON.stringify(values.capabilities ?? host.capabilities),
      values.status ?? "online",
      now(),
      now(),
      id,
    );
    const updated = this.getHost(id)!;
    const latest = this.listProgress("agent", id, 1)[0];
    if (!latest || Date.now() - Date.parse(latest.createdAt) >= 60_000) {
      this.addProgress({
        subjectType: "agent",
        subjectId: id,
        kind: "heartbeat",
        hostId: id,
        message: `主机在线，当前负载 ${updated.activeLoad}`,
        metadata: { status: updated.status, capabilities: updated.capabilities },
      });
    }
    return updated;
  }

  private mapHost(row: Row): HostAgent {
    const heartbeat = String(row.last_heartbeat_at);
    const age = Date.now() - Date.parse(heartbeat);
    const persisted = String(row.status) as HostAgent["status"];
    const status: HostAgent["status"] = persisted === "blocked"
      ? "blocked"
      : age > 5 * 60_000
        ? "offline"
        : age > 90_000
          ? "stale"
          : "online";
    return {
      id: String(row.id),
      name: String(row.name),
      role: row.role as HostAgent["role"],
      status,
      capabilities: json<HostAgent["capabilities"]>(row.capabilities_json, {
        platforms: [], cliBackends: [], maxConcurrency: {},
      }),
      activeLoad: Number(row.active_load ?? 0),
      leaderEpoch: Number(row.leader_epoch ?? 0),
      lastHeartbeatAt: heartbeat,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getHost(id: string) {
    const row = this.database.db.prepare("SELECT * FROM host_agents WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapHost(row) : null;
  }

  listHosts() {
    return (this.database.db.prepare("SELECT * FROM host_agents ORDER BY role, name").all() as Row[])
      .map((row) => this.mapHost(row));
  }

  bindAccount(input: {
    hostId: string;
    platform: Platform;
    accountId: PlatformAccountId;
    label?: string;
    enabled?: boolean;
  }) {
    if (!this.getHost(input.hostId)) throw new Error("主机尚未注册");
    const timestamp = now();
    const existing = this.database.db.prepare(
      "SELECT id, created_at FROM host_account_bindings WHERE platform = ? AND account_id = ?",
    ).get(input.platform, input.accountId) as { id: string; created_at: string } | undefined;
    const id = existing?.id ?? randomUUID();
    this.database.db.prepare(
      `INSERT INTO host_account_bindings(
        id, host_id, platform, account_id, label, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, account_id) DO UPDATE SET
        host_id = excluded.host_id, label = excluded.label, enabled = excluded.enabled,
        updated_at = excluded.updated_at`,
    ).run(
      id, input.hostId, input.platform, input.accountId,
      input.label ?? `${input.platform}:${input.accountId}`,
      input.enabled === false ? 0 : 1,
      existing?.created_at ?? timestamp,
      timestamp,
    );
    return this.listAccountBindings().find((item) => item.platform === input.platform && item.accountId === input.accountId)!;
  }

  listAccountBindings() {
    return (this.database.db.prepare("SELECT * FROM host_account_bindings ORDER BY platform, account_id").all() as Row[])
      .map((row): HostAccountBinding => ({
        id: String(row.id),
        hostId: String(row.host_id),
        platform: row.platform as Platform,
        accountId: row.account_id as PlatformAccountId,
        label: String(row.label),
        enabled: bool(row.enabled),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      }));
  }

  currentLeader() {
    const row = this.database.db.prepare(
      "SELECT * FROM control_leases WHERE name = 'dramaflow-control'",
    ).get() as Row;
    const expiresAt = row.expires_at ? String(row.expires_at) : null;
    return {
      hostId: row.holder_host_id ? String(row.holder_host_id) : null,
      epoch: Number(row.epoch ?? 0),
      expiresAt,
      active: Boolean(row.holder_host_id) && Boolean(expiresAt) && Date.parse(expiresAt!) > Date.now(),
    };
  }

  acquireLeader(hostId: string, ttlSeconds = 90) {
    if (!this.getHost(hostId)) throw new Error("主机尚未注册");
    this.database.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.currentLeader();
      if (current.active && current.hostId !== hostId) {
        this.database.db.exec("ROLLBACK");
        return { acquired: false, ...current };
      }
      const epoch = current.hostId === hostId ? current.epoch : current.epoch + 1;
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      this.database.db.prepare(
        `UPDATE control_leases SET holder_host_id = ?, epoch = ?, expires_at = ?, updated_at = ?
         WHERE name = 'dramaflow-control'`,
      ).run(hostId, epoch, expiresAt, now());
      this.database.db.prepare("UPDATE host_agents SET leader_epoch = ?, updated_at = ? WHERE id = ?")
        .run(epoch, now(), hostId);
      this.database.db.exec("COMMIT");
      return { acquired: true, hostId, epoch, expiresAt, active: true };
    } catch (error) {
      this.database.db.exec("ROLLBACK");
      throw error;
    }
  }

  takeoverLeader(input: { hostId: string; expectedEpoch: number; approvedBy: string; ttlSeconds?: number }) {
    if (!this.getHost(input.hostId)) throw new Error("主机尚未注册");
    this.database.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.currentLeader();
      if (current.epoch !== input.expectedEpoch) throw new Error("领导租约已变化，请刷新后重新确认接管");
      const epoch = current.epoch + 1;
      const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 90) * 1000).toISOString();
      this.database.db.prepare(
        `UPDATE control_leases SET holder_host_id = ?, epoch = ?, expires_at = ?, updated_at = ?
         WHERE name = 'dramaflow-control'`,
      ).run(input.hostId, epoch, expiresAt, now());
      this.database.db.prepare("UPDATE host_agents SET leader_epoch = ?, updated_at = ? WHERE id = ?")
        .run(epoch, now(), input.hostId);
      this.database.db.exec("COMMIT");
      this.enqueueOutbox("leader.takeover", `leader:${epoch}`, {
        hostId: input.hostId, epoch, approvedBy: input.approvedBy, expiresAt,
      });
      return { acquired: true, hostId: input.hostId, epoch, expiresAt, active: true };
    } catch (error) {
      this.database.db.exec("ROLLBACK");
      throw error;
    }
  }

  observeLeaderEpoch(epoch: number) {
    const current = this.currentLeader();
    if (epoch <= current.epoch) return current;
    if (current.active) throw new Error("本地主机仍持有活跃Leader租约，不能静默接受更高世代");
    this.database.db.prepare(
      `UPDATE control_leases SET holder_host_id = NULL, epoch = ?, expires_at = NULL, updated_at = ?
       WHERE name = 'dramaflow-control'`,
    ).run(epoch, now());
    this.database.setSetting("observedLeaderEpoch", epoch);
    return this.currentLeader();
  }

  completeTakeoverCommand(commandId: string, input: {
    hostId: string;
    leaderEpoch: number;
    approvalId: string;
  }) {
    const command = this.getCommand(commandId);
    if (!command || command.action !== "takeover_leader" || command.status !== "queued") {
      throw new Error("接管命令不存在、尚未审批或已经处理");
    }
    const approval = this.getApproval(input.approvalId);
    if (!approval || approval.commandId !== commandId || approval.status !== "approved") {
      throw new Error("接管命令缺少对应的有效审批");
    }
    const leader = this.assertLeader(input.hostId, input.leaderEpoch);
    const updated = this.updateCommand(commandId, {
      status: "completed",
      assignedHostId: input.hostId,
      leaderEpoch: input.leaderEpoch,
      result: { takeover: true, approvalId: input.approvalId, leader },
    })!;
    this.addProgress({
      subjectType: "command", subjectId: commandId, kind: "completed", hostId: input.hostId,
      message: `人工接管完成，Leader世代 ${input.leaderEpoch}`,
    });
    return updated;
  }

  takeoverFromAssignedCommand(input: {
    commandId: string;
    hostId: string;
    approvedBy: string;
    approvalId: string;
  }) {
    const command = this.getCommand(input.commandId);
    if (!command || command.action !== "takeover_leader" || command.status !== "assigned" ||
        command.assignedHostId !== input.hostId) {
      throw new Error("远程接管命令不存在或没有分配给当前主机");
    }
    if (command.payload.remoteApprovalApproved !== true ||
        command.payload.remoteApprovalId !== input.approvalId) {
      throw new Error("远程接管命令缺少来自控制中枢的审批证据");
    }
    this.observeLeaderEpoch(command.leaderEpoch);
    const leader = this.takeoverLeader({
      hostId: input.hostId,
      expectedEpoch: command.leaderEpoch,
      approvedBy: input.approvedBy,
    });
    const updated = this.updateCommand(command.id, {
      status: "completed",
      assignedHostId: input.hostId,
      leaderEpoch: leader.epoch,
      result: { takeover: true, approvalId: input.approvalId, leader, remoteApproval: true },
    })!;
    this.addProgress({
      subjectType: "command", subjectId: command.id, kind: "completed", hostId: input.hostId,
      message: `备机完成已审批接管，Leader世代 ${leader.epoch}`,
    });
    return { command: updated, leader };
  }

  assertLeader(hostId: string, epoch: number) {
    const leader = this.currentLeader();
    if (!leader.active || leader.hostId !== hostId || leader.epoch !== epoch) {
      throw new Error("当前主机不是有效Leader，已拒绝派单以避免双主");
    }
    return leader;
  }

  routeCommand(commandId: string, leaderHostId: string, leaderEpoch: number) {
    this.assertLeader(leaderHostId, leaderEpoch);
    const command = this.getCommand(commandId);
    if (!command) throw new Error("控制命令不存在");
    if (command.status !== "queued") throw new Error("只有已审批的排队命令可以分配");
    const bindings = this.listAccountBindings().filter((binding) => binding.enabled);
    const accountHost = command.platform && command.accountId
      ? bindings.find((binding) => binding.platform === command.platform && binding.accountId === command.accountId)?.hostId
      : null;
    if (command.platform && command.accountId && !accountHost) {
      throw new Error("所选平台账号尚未绑定任何主机，禁止猜测登录态后派单");
    }
    if (accountHost && command.requestedHostId && accountHost !== command.requestedHostId) {
      throw new Error("指定主机不拥有所选平台账号，已拒绝跨主机冒用登录态");
    }
    const requiredAssetIds = Array.isArray(command.payload.requiredAssetIds)
      ? command.payload.requiredAssetIds.map(String)
      : [];
    const candidates = this.listHosts()
      .filter((host) => host.status === "online")
      .filter((host) => !command.platform || host.capabilities.platforms.includes(command.platform))
      .filter((host) => !command.requestedHostId || host.id === command.requestedHostId)
      .filter((host) => !accountHost || host.id === accountHost)
      .map((host) => {
        const availableAssets = requiredAssetIds.length
          ? Number((this.database.db.prepare(
              `SELECT COUNT(DISTINCT asset_id) AS count FROM asset_replicas
               WHERE host_id = ? AND state = 'available' AND asset_id IN (${requiredAssetIds.map(() => "?").join(",")})`,
            ).get(host.id, ...requiredAssetIds) as { count: number }).count)
          : 0;
        return { host, availableAssets };
      })
      .sort((left, right) =>
        right.availableAssets - left.availableAssets || left.host.activeLoad - right.host.activeLoad,
      );
    if (!candidates.length) throw new Error("没有满足账号、平台和在线状态要求的主机");
    const assigned = candidates[0].host;
    const updated = this.updateCommand(command.id, {
      status: "assigned",
      assignedHostId: assigned.id,
      leaderEpoch,
    })!;
    this.addProgress({
      subjectType: "command",
      subjectId: command.id,
      kind: "assigned",
      hostId: assigned.id,
      message: `已分配到 ${assigned.name}`,
      metadata: { availableAssets: candidates[0].availableAssets, requiredAssetCount: requiredAssetIds.length },
    });
    return updated;
  }

  importAssignedCommand(input: CreateControlCommandInput & {
    assignedHostId: string;
    leaderEpoch: number;
  }) {
    if (input.leaderEpoch <= 0) throw new Error("远程分配缺少有效Leader世代");
    const observedEpoch = this.database.setting<number>("observedLeaderEpoch", 0);
    if (input.leaderEpoch < observedEpoch) throw new Error("远程分配来自过期Leader世代");
    if (input.leaderEpoch > observedEpoch) this.database.setSetting("observedLeaderEpoch", input.leaderEpoch);
    const created = this.createCommand({
      ...input,
      requiresApproval: false,
      pendingConfirmation: false,
    });
    const command = this.getCommand(created.command.id)!;
    if (TERMINAL_COMMAND_STATUSES.includes(command.status) || command.status === "running") {
      return { command, created: created.created };
    }
    const assigned = this.updateCommand(command.id, {
      status: "assigned",
      assignedHostId: input.assignedHostId,
      leaderEpoch: input.leaderEpoch,
    })!;
    return { command: assigned, created: created.created };
  }

  claimCommand(commandId: string, hostId: string) {
    const command = this.getCommand(commandId);
    if (!command) throw new Error("控制命令不存在");
    if (command.assignedHostId !== hostId) throw new Error("命令未分配给当前主机");
    const leader = this.currentLeader();
    if (leader.active) {
      if (leader.epoch !== command.leaderEpoch) throw new Error("命令来自过期Leader世代");
    } else {
      const observedEpoch = this.database.setting<number>("observedLeaderEpoch", 0);
      if (command.leaderEpoch < observedEpoch) throw new Error("命令来自过期Leader世代");
      if (command.leaderEpoch > observedEpoch) this.database.setSetting("observedLeaderEpoch", command.leaderEpoch);
    }
    if (command.status === "running") return command;
    if (command.status !== "assigned") throw new Error("命令当前不可领取");
    const updated = this.updateCommand(commandId, { status: "running" })!;
    this.addProgress({ subjectType: "command", subjectId: commandId, kind: "started", hostId, message: "执行主机已开工" });
    return updated;
  }

  completeCommand(commandId: string, hostId: string, result: Record<string, unknown>) {
    const command = this.getCommand(commandId);
    if (!command || command.assignedHostId !== hostId) throw new Error("命令不存在或不属于当前主机");
    const updated = this.updateCommand(commandId, { status: "completed", result, errorMessage: null })!;
    this.addProgress({ subjectType: "command", subjectId: commandId, kind: "completed", hostId, message: "命令执行完成", metadata: result });
    return updated;
  }

  reconcileRemoteCommand(input: {
    commandId: string;
    assignedHostId: string;
    leaderEpoch: number;
    status: "completed" | "failed" | "blocked";
    result?: Record<string, unknown> | null;
    errorMessage?: string | null;
  }) {
    const command = this.getCommand(input.commandId);
    if (!command) throw new Error("控制命令不存在");
    if (command.assignedHostId !== input.assignedHostId || command.leaderEpoch !== input.leaderEpoch) {
      throw new Error("远程结果与原始主机分配或Leader世代不匹配");
    }
    if (TERMINAL_COMMAND_STATUSES.includes(command.status)) return command;
    if (!new Set(["assigned", "running", "blocked"]).has(command.status)) {
      throw new Error("命令当前状态不允许接收Worker结果");
    }
    const updated = this.updateCommand(command.id, {
      status: input.status,
      result: input.result ?? null,
      errorMessage: input.errorMessage ?? null,
    })!;
    this.addProgress({
      subjectType: "command",
      subjectId: command.id,
      kind: input.status === "completed" ? "completed" : input.status === "blocked" ? "blocked" : "failed",
      hostId: input.assignedHostId,
      message: input.status === "completed"
        ? "Worker结果已通过飞书账本回收到控制中枢"
        : input.errorMessage || `Worker回写状态：${input.status}`,
      metadata: { leaderEpoch: input.leaderEpoch, remoteResult: true },
    });
    return updated;
  }

  failCommand(commandId: string, hostId: string, errorMessage: string) {
    const command = this.getCommand(commandId);
    if (!command || command.assignedHostId !== hostId) throw new Error("命令不存在或不属于当前主机");
    const updated = this.updateCommand(commandId, { status: "failed", errorMessage })!;
    this.addProgress({ subjectType: "command", subjectId: commandId, kind: "failed", hostId, message: errorMessage });
    return updated;
  }

  addProgress(input: {
    subjectType: ProgressEvent["subjectType"];
    subjectId: string;
    kind: ProgressEventKind;
    current?: number;
    total?: number;
    message: string;
    hostId?: string | null;
    notifyLark?: boolean;
    metadata?: Record<string, unknown>;
  }) {
    const id = randomUUID();
    const notify = input.notifyLark ?? input.kind !== "heartbeat";
    this.database.db.prepare(
      `INSERT INTO progress_events(
        id, subject_type, subject_id, kind, current_value, total_value, message,
        host_id, notify_lark, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.subjectType, input.subjectId, input.kind,
      input.current ?? 0, input.total ?? 0, input.message,
      input.hostId ?? null, notify ? 1 : 0,
      JSON.stringify(input.metadata ?? {}), now(),
    );
    if (notify) this.enqueueOutbox("progress", `progress:${id}`, { progressEventId: id });
    return this.listProgress(input.subjectType, input.subjectId, 1)[0];
  }

  listProgress(subjectType?: ProgressEvent["subjectType"], subjectId?: string, limit = 200) {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (subjectType) { clauses.push("subject_type = ?"); values.push(subjectType); }
    if (subjectId) { clauses.push("subject_id = ?"); values.push(subjectId); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return (this.database.db.prepare(
      `SELECT * FROM progress_events ${where} ORDER BY created_at DESC LIMIT ?`,
    ).all(...values, Math.min(Math.max(limit, 1), 1000)) as Row[]).map((row): ProgressEvent => ({
      id: String(row.id),
      subjectType: row.subject_type as ProgressEvent["subjectType"],
      subjectId: String(row.subject_id),
      kind: row.kind as ProgressEventKind,
      current: Number(row.current_value ?? 0),
      total: Number(row.total_value ?? 0),
      message: String(row.message),
      hostId: row.host_id ? String(row.host_id) : null,
      notifyLark: bool(row.notify_lark),
      metadata: json<Record<string, unknown>>(row.metadata_json, {}),
      createdAt: String(row.created_at),
    }));
  }

  recordIncident(input: {
    idempotencyKey?: string;
    projectId?: string | null;
    taskId?: string | null;
    platform?: Platform | null;
    stage: string;
    errorCode: string;
    message: string;
    category?: IncidentCategory;
    evidence?: Record<string, unknown>;
    notifyLark?: boolean;
  }) {
    if (input.idempotencyKey) {
      const prior = this.database.db.prepare(
        "SELECT incident_id FROM incident_source_events WHERE idempotency_key = ?",
      ).get(input.idempotencyKey) as { incident_id: string } | undefined;
      if (prior) return this.getIncident(String(prior.incident_id))!;
    }
    const normalizedMessage = normalizeFailureMessage(input.message);
    const category = input.category ?? classifyIncident(input.errorCode, normalizedMessage);
    const fingerprint = createHash("sha256").update(JSON.stringify({
      projectId: input.projectId ?? null,
      platform: input.platform ?? null,
      stage: input.stage,
      errorCode: input.errorCode,
      normalizedMessage,
    })).digest("hex");
    const existing = this.database.db.prepare("SELECT * FROM incidents WHERE fingerprint = ?").get(fingerprint) as Row | undefined;
    const timestamp = now();
    const existingEvidence = existing
      ? json<Record<string, unknown>>(existing.evidence_json, {})
      : {};
    const incomingAssetIds = [
      ...(Array.isArray(existingEvidence.assetIds) ? existingEvidence.assetIds.map(String) : []),
      ...(Array.isArray(input.evidence?.assetIds) ? input.evidence.assetIds.map(String) : []),
      ...(input.evidence?.assetId ? [String(input.evidence.assetId)] : []),
    ];
    const mergedEvidence = {
      ...existingEvidence,
      ...(input.evidence ?? {}),
      ...(incomingAssetIds.length ? { assetIds: [...new Set(incomingAssetIds)] } : {}),
      latestMessage: input.message,
    };
    if (existing) {
      const occurrenceCount = Number(existing.occurrence_count) + 1;
      const quarantined = occurrenceCount >= 2;
      this.database.db.prepare(
        `UPDATE incidents SET task_id = ?, occurrence_count = ?, status = ?, quarantined = ?,
         evidence_json = ?, last_seen_at = ? WHERE fingerprint = ?`,
      ).run(
        input.taskId ?? (existing.task_id ? String(existing.task_id) : null),
        occurrenceCount,
        quarantined ? "diagnosing" : String(existing.status),
        quarantined ? 1 : Number(existing.quarantined ?? 0),
        JSON.stringify(mergedEvidence),
        timestamp,
        fingerprint,
      );
    } else {
      this.database.db.prepare(
        `INSERT INTO incidents(
          id, fingerprint, category, project_id, task_id, platform, stage, error_code,
          normalized_message, occurrence_count, status, quarantined, evidence_json,
          first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', 0, ?, ?, ?)`,
      ).run(
        randomUUID(), fingerprint, category, input.projectId ?? null, input.taskId ?? null,
        input.platform ?? null, input.stage, input.errorCode, normalizedMessage,
        JSON.stringify(mergedEvidence),
        timestamp, timestamp,
      );
    }
    const incident = this.getIncidentByFingerprint(fingerprint)!;
    if (input.idempotencyKey) {
      this.database.db.prepare(
        "INSERT OR IGNORE INTO incident_source_events(idempotency_key, incident_id, created_at) VALUES (?, ?, ?)",
      ).run(input.idempotencyKey, incident.id, timestamp);
    }
    if (incident.quarantined) {
      this.database.db.prepare(
        `INSERT OR IGNORE INTO incident_diagnosis_jobs(
          incident_id, status, created_at, updated_at
        ) VALUES (?, 'queued', ?, ?)`,
      ).run(incident.id, timestamp, timestamp);
      this.addProgress({
        subjectType: "task",
        subjectId: input.taskId ?? incident.id,
        kind: "blocked",
        message: `同类故障已重复 ${incident.occurrenceCount} 次，已停止盲目重试并进入Codex诊断`,
        notifyLark: input.notifyLark,
        metadata: { incidentId: incident.id, fingerprint },
      });
    }
    return incident;
  }

  listDiagnosisJobs(status?: "queued" | "running" | "completed" | "failed") {
    const timestamp = now();
    this.database.db.prepare(
      `UPDATE incident_diagnosis_jobs SET status = 'queued', claimed_by = NULL,
       lease_expires_at = NULL, updated_at = ?
       WHERE status = 'running' AND lease_expires_at <= ?`,
    ).run(timestamp, timestamp);
    const rows = status
      ? this.database.db.prepare(
          `SELECT j.*, i.fingerprint, i.category, i.project_id, i.task_id, i.platform,
           i.stage, i.error_code, i.normalized_message, i.occurrence_count,
           i.evidence_json, i.diagnosis_json
           FROM incident_diagnosis_jobs j JOIN incidents i ON i.id = j.incident_id
           WHERE j.status = ? ORDER BY j.created_at`,
        ).all(status)
      : this.database.db.prepare(
          `SELECT j.*, i.fingerprint, i.category, i.project_id, i.task_id, i.platform,
           i.stage, i.error_code, i.normalized_message, i.occurrence_count,
           i.evidence_json, i.diagnosis_json
           FROM incident_diagnosis_jobs j JOIN incidents i ON i.id = j.incident_id
           ORDER BY j.created_at`,
        ).all();
    return (rows as Row[]).map((row) => ({
      incidentId: String(row.incident_id), status: String(row.status),
      claimedBy: row.claimed_by ? String(row.claimed_by) : null,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
      attemptCount: Number(row.attempt_count), lastError: row.last_error ? String(row.last_error) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      incident: {
        id: String(row.incident_id), fingerprint: String(row.fingerprint), category: String(row.category),
        projectId: row.project_id ? String(row.project_id) : null,
        taskId: row.task_id ? String(row.task_id) : null,
        platform: row.platform ? String(row.platform) : null,
        stage: String(row.stage), errorCode: String(row.error_code),
        normalizedMessage: String(row.normalized_message), occurrenceCount: Number(row.occurrence_count),
        evidence: json<Record<string, unknown>>(row.evidence_json, {}),
        diagnosis: row.diagnosis_json ? json<Record<string, unknown>>(row.diagnosis_json, {}) : null,
      },
    }));
  }

  claimDiagnosisJob(incidentId: string, claimedBy: string, leaseSeconds = 300) {
    const expires = new Date(Date.now() + leaseSeconds * 1000).toISOString();
    const result = this.database.db.prepare(
      `UPDATE incident_diagnosis_jobs SET status = 'running', claimed_by = ?,
       lease_expires_at = ?, attempt_count = attempt_count + 1, updated_at = ?
       WHERE incident_id = ? AND status = 'queued'`,
    ).run(claimedBy, expires, now(), incidentId);
    if (Number(result.changes) !== 1) throw new Error("Codex诊断任务已被其他执行器领取");
    this.addProgress({
      subjectType: "agent", subjectId: claimedBy, kind: "started",
      message: `Codex开始诊断故障 ${incidentId}`, metadata: { incidentId },
    });
    return this.listDiagnosisJobs("running").find((job) => job.incidentId === incidentId)!;
  }

  completeDiagnosisJob(incidentId: string, claimedBy: string, diagnosis: Record<string, unknown>) {
    const job = this.listDiagnosisJobs("running").find((item) => item.incidentId === incidentId);
    if (!job || job.claimedBy !== claimedBy) throw new Error("Codex诊断任务不属于当前执行器或租约已失效");
    const saved = this.saveDiagnosis(incidentId, diagnosis);
    this.database.db.prepare(
      `UPDATE incident_diagnosis_jobs SET status = 'completed', lease_expires_at = NULL,
       last_error = NULL, updated_at = ? WHERE incident_id = ?`,
    ).run(now(), incidentId);
    this.addProgress({
      subjectType: "agent", subjectId: claimedBy,
      kind: diagnosis.requiresApproval === false ? "stage_completed" : "approval_required",
      message: diagnosis.requiresApproval === false
        ? `Codex诊断完成：${String(diagnosis.summary ?? incidentId)}`
        : `Codex已生成修复候选，等待人工审批：${String(diagnosis.summary ?? incidentId)}`,
      metadata: { incidentId },
    });
    return saved;
  }

  failDiagnosisJob(incidentId: string, claimedBy: string, message: string) {
    const job = this.listDiagnosisJobs("running").find((item) => item.incidentId === incidentId);
    if (!job || job.claimedBy !== claimedBy) throw new Error("Codex诊断任务不属于当前执行器或租约已失效");
    const retry = job.attemptCount < 2;
    this.database.db.prepare(
      `UPDATE incident_diagnosis_jobs SET status = ?, claimed_by = NULL,
       lease_expires_at = NULL, last_error = ?, updated_at = ? WHERE incident_id = ?`,
    ).run(retry ? "queued" : "failed", message.slice(0, 2000), now(), incidentId);
    this.addProgress({
      subjectType: "agent", subjectId: claimedBy, kind: retry ? "blocked" : "failed",
      message: `Codex诊断${retry ? "将安全重试一次" : "失败，需要人工处理"}：${message}`,
      metadata: { incidentId, attemptCount: job.attemptCount },
    });
  }

  private mapIncident(row: Row): Incident {
    return {
      id: String(row.id),
      fingerprint: String(row.fingerprint),
      category: row.category as IncidentCategory,
      projectId: row.project_id ? String(row.project_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      platform: row.platform ? row.platform as Platform : null,
      stage: String(row.stage),
      errorCode: String(row.error_code),
      normalizedMessage: String(row.normalized_message),
      occurrenceCount: Number(row.occurrence_count),
      status: row.status as Incident["status"],
      quarantined: bool(row.quarantined),
      evidence: json<Record<string, unknown>>(row.evidence_json, {}),
      diagnosis: row.diagnosis_json ? json<Record<string, unknown>>(row.diagnosis_json, {}) : null,
      firstSeenAt: String(row.first_seen_at),
      lastSeenAt: String(row.last_seen_at),
    };
  }

  getIncident(id: string) {
    const row = this.database.db.prepare("SELECT * FROM incidents WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapIncident(row) : null;
  }

  getIncidentByFingerprint(fingerprint: string) {
    const row = this.database.db.prepare("SELECT * FROM incidents WHERE fingerprint = ?").get(fingerprint) as Row | undefined;
    return row ? this.mapIncident(row) : null;
  }

  listIncidents(status?: Incident["status"]) {
    const rows = status
      ? this.database.db.prepare("SELECT * FROM incidents WHERE status = ? ORDER BY last_seen_at DESC").all(status)
      : this.database.db.prepare("SELECT * FROM incidents ORDER BY last_seen_at DESC").all();
    return (rows as Row[]).map((row) => this.mapIncident(row));
  }

  saveDiagnosis(incidentId: string, diagnosis: Record<string, unknown>) {
    const incident = this.getIncident(incidentId);
    if (!incident) throw new Error("故障不存在");
    const requiresApproval = diagnosis.requiresApproval !== false;
    this.database.db.prepare(
      "UPDATE incidents SET diagnosis_json = ?, status = ?, last_seen_at = ? WHERE id = ?",
    ).run(JSON.stringify(diagnosis), requiresApproval ? "awaiting_approval" : "diagnosing", now(), incidentId);
    return this.getIncident(incidentId)!;
  }

  upsertPlaybook(input: Omit<RepairPlaybook, "id" | "successCount" | "failureCount" | "createdAt" | "updatedAt"> & { id?: string }) {
    const timestamp = now();
    const existing = input.id
      ? this.database.db.prepare("SELECT * FROM repair_playbooks WHERE id = ?").get(input.id) as Row | undefined
      : undefined;
    const id = input.id ?? randomUUID();
    this.database.db.prepare(
      `INSERT INTO repair_playbooks(
        id, fingerprint, title, conditions_json, action_json, verification_json,
        automatic, max_automatic_runs, success_count, failure_count, valid_until,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        fingerprint = excluded.fingerprint, title = excluded.title,
        conditions_json = excluded.conditions_json, action_json = excluded.action_json,
        verification_json = excluded.verification_json, automatic = excluded.automatic,
        max_automatic_runs = excluded.max_automatic_runs, valid_until = excluded.valid_until,
        updated_at = excluded.updated_at`,
    ).run(
      id, input.fingerprint, input.title, JSON.stringify(input.conditions),
      JSON.stringify(input.action), JSON.stringify(input.verification),
      input.automatic ? 1 : 0, input.maxAutomaticRuns, input.validUntil,
      existing?.created_at ? String(existing.created_at) : timestamp, timestamp,
    );
    return this.listPlaybooks(input.fingerprint).find((item) => item.id === id)!;
  }

  listPlaybooks(fingerprint?: string) {
    const rows = fingerprint
      ? this.database.db.prepare("SELECT * FROM repair_playbooks WHERE fingerprint = ? ORDER BY updated_at DESC").all(fingerprint)
      : this.database.db.prepare("SELECT * FROM repair_playbooks ORDER BY updated_at DESC").all();
    return (rows as Row[]).map((row): RepairPlaybook => ({
      id: String(row.id), fingerprint: String(row.fingerprint), title: String(row.title),
      conditions: json(row.conditions_json, {}), action: json(row.action_json, {}),
      verification: json(row.verification_json, {}), automatic: bool(row.automatic),
      maxAutomaticRuns: Number(row.max_automatic_runs), successCount: Number(row.success_count),
      failureCount: Number(row.failure_count), validUntil: row.valid_until ? String(row.valid_until) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }));
  }

  requestApproval(input: {
    commandId?: string | null;
    incidentId?: string | null;
    action: string;
    requestedBy: string;
    reason: string;
    ttlMinutes?: number;
  }) {
    const existing = input.commandId
      ? this.database.db.prepare(
          "SELECT * FROM approval_decisions WHERE command_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
        ).get(input.commandId) as Row | undefined
      : undefined;
    if (existing) return this.mapApproval(existing);
    const id = randomUUID();
    const createdAt = now();
    const expiresAt = new Date(Date.now() + (input.ttlMinutes ?? 24 * 60) * 60_000).toISOString();
    this.database.db.prepare(
      `INSERT INTO approval_decisions(
        id, command_id, incident_id, action, status, requested_by, reason, expires_at, created_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    ).run(
      id, input.commandId ?? null, input.incidentId ?? null, input.action,
      input.requestedBy, input.reason, expiresAt, createdAt,
    );
    return this.getApproval(id)!;
  }

  private mapApproval(row: Row): ApprovalDecision {
    const effectiveStatus = row.status === "pending" && Date.parse(String(row.expires_at)) <= Date.now()
      ? "expired"
      : row.status as ApprovalDecision["status"];
    return {
      id: String(row.id), commandId: row.command_id ? String(row.command_id) : null,
      incidentId: row.incident_id ? String(row.incident_id) : null,
      action: String(row.action), status: effectiveStatus, requestedBy: String(row.requested_by),
      decidedBy: row.decided_by ? String(row.decided_by) : null, reason: String(row.reason ?? ""),
      expiresAt: String(row.expires_at), decidedAt: row.decided_at ? String(row.decided_at) : null,
      createdAt: String(row.created_at),
    };
  }

  getApproval(id: string) {
    const row = this.database.db.prepare("SELECT * FROM approval_decisions WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapApproval(row) : null;
  }

  listApprovals(status?: ApprovalDecision["status"]) {
    const rows = status && status !== "expired"
      ? this.database.db.prepare("SELECT * FROM approval_decisions WHERE status = ? ORDER BY created_at DESC").all(status)
      : this.database.db.prepare("SELECT * FROM approval_decisions ORDER BY created_at DESC").all();
    return (rows as Row[]).map((row) => this.mapApproval(row)).filter((item) => !status || item.status === status);
  }

  decideApproval(id: string, input: { approved: boolean; decidedBy: string; reason?: string }) {
    const approval = this.getApproval(id);
    if (!approval) throw new Error("审批不存在");
    if (approval.status !== "pending") throw new Error("审批已处理或已过期");
    const status = input.approved ? "approved" : "rejected";
    this.database.db.prepare(
      `UPDATE approval_decisions SET status = ?, decided_by = ?, reason = ?, decided_at = ? WHERE id = ?`,
    ).run(status, input.decidedBy, input.reason ?? approval.reason, now(), id);
    if (approval.commandId) {
      this.updateCommand(approval.commandId, {
        status: input.approved ? "queued" : "cancelled",
        result: { approvalId: id, approved: input.approved, decidedBy: input.decidedBy },
      });
      this.addProgress({
        subjectType: "command", subjectId: approval.commandId,
        kind: input.approved ? "accepted" : "completed",
        message: input.approved ? "高风险命令已获批准" : "高风险命令已被拒绝",
      });
    }
    return this.getApproval(id)!;
  }

  registerAssetReplica(input: {
    assetId?: string;
    version?: number;
    checksum: string;
    hostId: string;
    localPath: string;
    kind: string;
    state?: AssetReplica["state"];
    verifiedAt?: string | null;
  }) {
    if (SENSITIVE_PATH_PATTERN.test(input.localPath)) throw new Error("禁止把凭据或登录态登记为生产资产");
    const timestamp = now();
    const assetId = input.assetId ?? `sha256:${input.checksum}`;
    const version = input.version ?? 1;
    const existing = this.database.db.prepare(
      "SELECT id, created_at FROM asset_replicas WHERE asset_id = ? AND version = ? AND host_id = ?",
    ).get(assetId, version, input.hostId) as { id: string; created_at: string } | undefined;
    const id = existing?.id ?? randomUUID();
    this.database.db.prepare(
      `INSERT INTO asset_replicas(
        id, asset_id, version, checksum, host_id, local_path, kind, state,
        verified_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(asset_id, version, host_id) DO UPDATE SET
        checksum = excluded.checksum, local_path = excluded.local_path, kind = excluded.kind,
        state = excluded.state, verified_at = excluded.verified_at, updated_at = excluded.updated_at`,
    ).run(
      id, assetId, version, input.checksum, input.hostId, input.localPath, input.kind,
      input.state ?? "available", input.verifiedAt ?? timestamp,
      existing?.created_at ?? timestamp, timestamp,
    );
    return this.listAssetReplicas({ assetId, hostId: input.hostId }).find((item) => item.version === version)!;
  }

  listAssetReplicas(filters: { assetId?: string; hostId?: string; state?: AssetReplica["state"] } = {}) {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (filters.assetId) { clauses.push("asset_id = ?"); values.push(filters.assetId); }
    if (filters.hostId) { clauses.push("host_id = ?"); values.push(filters.hostId); }
    if (filters.state) { clauses.push("state = ?"); values.push(filters.state); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return (this.database.db.prepare(
      `SELECT * FROM asset_replicas ${where} ORDER BY asset_id, version DESC, host_id`,
    ).all(...values) as Row[]).map((row): AssetReplica => ({
      id: String(row.id), assetId: String(row.asset_id), version: Number(row.version),
      checksum: String(row.checksum), hostId: String(row.host_id), localPath: String(row.local_path),
      kind: String(row.kind), state: row.state as AssetReplica["state"],
      verifiedAt: row.verified_at ? String(row.verified_at) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }));
  }

  createTransferRecord(input: Omit<TransferPackage, "id" | "driveFileToken" | "verifiedAt" | "createdAt" | "updatedAt" | "status"> & { id?: string }) {
    const id = input.id ?? randomUUID();
    const timestamp = now();
    this.database.db.prepare(
      `INSERT INTO transfer_packages(
        id, command_id, source_host_id, target_host_id, status, local_path,
        drive_file_token, manifest_json, checksum, expires_at, verified_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'prepared', ?, NULL, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      id, input.commandId, input.sourceHostId, input.targetHostId, input.localPath,
      JSON.stringify(input.manifest), input.checksum, input.expiresAt, timestamp, timestamp,
    );
    return this.getTransfer(id)!;
  }

  updateTransfer(id: string, values: Partial<{
    status: TransferPackage["status"];
    driveFileToken: string | null;
    verifiedAt: string | null;
  }>) {
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    const mapping = { status: "status", driveFileToken: "drive_file_token", verifiedAt: "verified_at" };
    for (const [key, value] of Object.entries(values)) { fields.push(`${mapping[key as keyof typeof mapping]} = ?`); params.push(value); }
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.database.db.prepare(`UPDATE transfer_packages SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    return this.getTransfer(id);
  }

  private mapTransfer(row: Row): TransferPackage {
    return {
      id: String(row.id), commandId: row.command_id ? String(row.command_id) : null,
      sourceHostId: String(row.source_host_id), targetHostId: String(row.target_host_id),
      status: row.status as TransferPackage["status"], localPath: String(row.local_path),
      driveFileToken: row.drive_file_token ? String(row.drive_file_token) : null,
      manifest: json<Record<string, unknown>>(row.manifest_json, {}), checksum: String(row.checksum),
      expiresAt: String(row.expires_at), verifiedAt: row.verified_at ? String(row.verified_at) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  getTransfer(id: string) {
    const row = this.database.db.prepare("SELECT * FROM transfer_packages WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapTransfer(row) : null;
  }

  listTransfers() {
    return (this.database.db.prepare("SELECT * FROM transfer_packages ORDER BY created_at DESC").all() as Row[])
      .map((row) => this.mapTransfer(row));
  }

  enqueueOutbox(eventType: string, idempotencyKey: string, payload: Record<string, unknown>) {
    const timestamp = now();
    this.database.db.prepare(
      `INSERT OR IGNORE INTO lark_outbox(
        id, event_type, idempotency_key, payload_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(randomUUID(), eventType, idempotencyKey, JSON.stringify(payload), timestamp, timestamp);
  }

  listOutbox(limit = 200) {
    return this.database.db.prepare(
      `SELECT * FROM lark_outbox WHERE status = 'pending'
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at LIMIT ?`,
    ).all(now(), Math.min(Math.max(limit, 1), 500)) as Row[];
  }

  ackOutbox(id: string) {
    this.database.db.prepare("UPDATE lark_outbox SET status = 'sent', updated_at = ? WHERE id = ?").run(now(), id);
  }

  failOutbox(id: string, message: string) {
    const row = this.database.db.prepare("SELECT attempt_count FROM lark_outbox WHERE id = ?").get(id) as { attempt_count: number } | undefined;
    const attempts = Number(row?.attempt_count ?? 0) + 1;
    const next = new Date(Date.now() + Math.min(15 * 60_000, 15_000 * 2 ** Math.min(attempts, 6))).toISOString();
    this.database.db.prepare(
      "UPDATE lark_outbox SET attempt_count = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
    ).run(attempts, next, message.slice(0, 1000), now(), id);
  }

  snapshot() {
    return {
      leader: this.currentLeader(),
      hosts: this.listHosts(),
      accountBindings: this.listAccountBindings(),
      commands: this.listCommands(),
      progress: this.listProgress(undefined, undefined, 500),
      incidents: this.listIncidents(),
      diagnosisJobs: this.listDiagnosisJobs(),
      playbooks: this.listPlaybooks(),
      approvals: this.listApprovals(),
      assetReplicas: this.listAssetReplicas(),
      transfers: this.listTransfers(),
    };
  }
}

export { SENSITIVE_PATH_PATTERN, normalizeFailureMessage };
