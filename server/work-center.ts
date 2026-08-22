import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  WorkCenterCard,
  WorkCenterSnapshot,
  WorkItem,
  WorkItemComment,
  WorkItemPriority,
  WorkItemStatus,
} from "../shared/types.js";

type Row = Record<string, unknown>;

const productionStatus: Record<string, WorkItemStatus> = {
  draft: "backlog",
  ready: "todo",
  submitting: "in_progress",
  generating: "in_progress",
  downloading: "in_progress",
  awaiting_review: "in_review",
  approved: "done",
  retry_wait: "blocked",
  failed: "blocked",
  blocked: "blocked",
  needs_reconcile: "blocked",
};

function jsonList(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function itemFromRow(row: Row): WorkItem {
  return {
    id: String(row.id),
    identifier: String(row.identifier),
    projectId: String(row.project_id),
    kind: row.kind as WorkItem["kind"],
    title: String(row.title),
    description: String(row.description ?? ""),
    status: row.status as WorkItemStatus,
    priority: row.priority as WorkItemPriority,
    assigneeType: (row.assignee_type as WorkItem["assigneeType"]) ?? null,
    assigneeId: row.assignee_id == null ? null : String(row.assignee_id),
    assigneeName: row.assignee_name == null ? null : String(row.assignee_name),
    labels: jsonList(row.labels_json),
    startDate: row.start_date == null ? null : String(row.start_date),
    dueDate: row.due_date == null ? null : String(row.due_date),
    autoExecute: Boolean(row.auto_execute),
    version: Number(row.version),
    archivedAt: row.archived_at == null ? null : String(row.archived_at),
    larkRecordId: row.lark_record_id == null ? null : String(row.lark_record_id),
    syncState: row.sync_state as WorkItem["syncState"],
    codexThreadId: row.codex_thread_id == null ? null : String(row.codex_thread_id),
    codexWorktree: row.codex_worktree == null ? null : String(row.codex_worktree),
    commentCount: Number(row.comment_count ?? 0),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function commentFromRow(row: Row): WorkItemComment {
  return {
    id: String(row.id),
    workItemId: String(row.work_item_id),
    authorType: row.author_type as WorkItemComment["authorType"],
    authorId: row.author_id == null ? null : String(row.author_id),
    authorName: String(row.author_name),
    body: String(row.body),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export class WorkCenter {
  constructor(readonly db: DatabaseSync) {
    this.ensureSchema();
  }

  ensureSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_items (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        identifier TEXT UNIQUE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'human',
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'backlog',
        priority TEXT NOT NULL DEFAULT 'medium',
        assignee_type TEXT,
        assignee_id TEXT,
        assignee_name TEXT,
        labels_json TEXT NOT NULL DEFAULT '[]',
        start_date TEXT,
        due_date TEXT,
        auto_execute INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        archived_at TEXT,
        lark_record_id TEXT,
        sync_state TEXT NOT NULL DEFAULT 'pending',
        codex_thread_id TEXT,
        codex_worktree TEXT,
        created_by TEXT NOT NULL DEFAULT 'local-user',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS work_items_project_status_idx
        ON work_items(project_id, archived_at, status, updated_at);
      CREATE INDEX IF NOT EXISTS work_items_automation_idx
        ON work_items(auto_execute, status, archived_at, updated_at);

      CREATE TABLE IF NOT EXISTS work_item_comments (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        author_type TEXT NOT NULL,
        author_id TEXT,
        author_name TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS work_item_comments_item_idx
        ON work_item_comments(work_item_id, created_at);

      CREATE TABLE IF NOT EXISTS work_item_relations (
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        related_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        relation_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(work_item_id, related_item_id, relation_type),
        CHECK(work_item_id <> related_item_id)
      );

      CREATE TABLE IF NOT EXISTS work_item_activities (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        action TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS work_item_attachments (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        local_path TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
  }

  private recordActivity(workItemId: string, action: string, details: unknown, actorName = "本机用户", actorType = "user") {
    this.db.prepare(`INSERT INTO work_item_activities
      (id, work_item_id, actor_type, actor_name, action, details_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), workItemId, actorType, actorName, action, JSON.stringify(details ?? {}), new Date().toISOString());
  }

  list(projectId?: string, archived = false) {
    const projectFilter = projectId ? "w.project_id = ? AND" : "";
    const params = projectId ? [projectId] : [];
    return (this.db.prepare(`SELECT w.*,
      (SELECT COUNT(*) FROM work_item_comments c WHERE c.work_item_id = w.id) AS comment_count
      FROM work_items w WHERE ${projectFilter} ${archived ? "w.archived_at IS NOT NULL" : "w.archived_at IS NULL"}
      ORDER BY w.updated_at DESC`).all(...params) as Row[]).map(itemFromRow);
  }

  get(id: string) {
    const row = this.db.prepare(`SELECT w.*,
      (SELECT COUNT(*) FROM work_item_comments c WHERE c.work_item_id = w.id) AS comment_count
      FROM work_items w WHERE w.id = ? OR w.identifier = ?`).get(id, id) as Row | undefined;
    return row ? itemFromRow(row) : null;
  }

  create(input: {
    projectId: string; title: string; description?: string; status?: WorkItemStatus;
    priority?: WorkItemPriority; kind?: "human" | "codex"; assigneeType?: WorkItem["assigneeType"];
    assigneeId?: string | null; assigneeName?: string | null; labels?: string[];
    startDate?: string | null; dueDate?: string | null; autoExecute?: boolean; createdBy?: string;
  }) {
    const id = randomUUID();
    const at = new Date().toISOString();
    const result = this.db.prepare(`INSERT INTO work_items
      (id, project_id, kind, title, description, status, priority, assignee_type, assignee_id,
       assignee_name, labels_json, start_date, due_date, auto_execute, sync_state, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(id, input.projectId, input.kind ?? "human", input.title, input.description ?? "",
        input.status ?? "backlog", input.priority ?? "medium", input.assigneeType ?? null,
        input.assigneeId ?? null, input.assigneeName ?? null, JSON.stringify(input.labels ?? []),
        input.startDate ?? null, input.dueDate ?? null, input.autoExecute ? 1 : 0,
        input.createdBy ?? "local-user", at, at);
    const identifier = `WORK-${String(result.lastInsertRowid).padStart(4, "0")}`;
    this.db.prepare("UPDATE work_items SET identifier = ? WHERE id = ?").run(identifier, id);
    this.recordActivity(id, "created", { title: input.title }, input.createdBy ?? "本机用户");
    return this.get(id)!;
  }

  update(id: string, expectedVersion: number, changes: Partial<Pick<WorkItem,
    "title" | "description" | "status" | "priority" | "kind" | "assigneeType" | "assigneeId" |
    "assigneeName" | "labels" | "startDate" | "dueDate" | "autoExecute" | "codexThreadId" | "codexWorktree"
  >>, actorName = "本机用户") {
    const current = this.get(id);
    if (!current) return { kind: "missing" as const, item: null };
    if (current.version !== expectedVersion) return { kind: "conflict" as const, item: current };
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const mapping: Record<string, string> = {
      title: "title", description: "description", status: "status", priority: "priority", kind: "kind",
      assigneeType: "assignee_type", assigneeId: "assignee_id", assigneeName: "assignee_name",
      labels: "labels_json", startDate: "start_date", dueDate: "due_date", autoExecute: "auto_execute",
      codexThreadId: "codex_thread_id", codexWorktree: "codex_worktree",
    };
    for (const [key, value] of Object.entries(changes)) {
      if (!(key in mapping) || value === undefined) continue;
      columns.push(`${mapping[key]} = ?`);
      values.push(key === "labels" ? JSON.stringify(value) : key === "autoExecute" ? (value ? 1 : 0) : value as SQLInputValue);
    }
    if (!columns.length) return { kind: "updated" as const, item: current };
    columns.push("version = version + 1", "sync_state = 'pending'", "updated_at = ?");
    values.push(new Date().toISOString(), current.id, expectedVersion);
    const result = this.db.prepare(`UPDATE work_items SET ${columns.join(", ")} WHERE id = ? AND version = ?`).run(...values);
    if (result.changes !== 1) return { kind: "conflict" as const, item: this.get(id) };
    this.recordActivity(current.id, "updated", changes, actorName);
    return { kind: "updated" as const, item: this.get(current.id)! };
  }

  archive(id: string, expectedVersion: number) {
    const current = this.get(id);
    if (!current) return { kind: "missing" as const, item: null };
    if (current.version !== expectedVersion) return { kind: "conflict" as const, item: current };
    const at = new Date().toISOString();
    this.db.prepare("UPDATE work_items SET archived_at = ?, version = version + 1, sync_state = 'pending', updated_at = ? WHERE id = ?")
      .run(at, at, current.id);
    this.recordActivity(current.id, "archived", {});
    return { kind: "updated" as const, item: this.get(current.id)! };
  }

  comments(workItemId: string) {
    return (this.db.prepare("SELECT * FROM work_item_comments WHERE work_item_id = ? ORDER BY created_at ASC")
      .all(workItemId) as Row[]).map(commentFromRow);
  }

  addComment(workItemId: string, input: { body: string; authorType?: WorkItemComment["authorType"]; authorId?: string | null; authorName?: string }) {
    const item = this.get(workItemId);
    if (!item) return null;
    const id = randomUUID();
    const at = new Date().toISOString();
    this.db.prepare(`INSERT INTO work_item_comments
      (id, work_item_id, author_type, author_id, author_name, body, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, item.id, input.authorType ?? "user", input.authorId ?? null, input.authorName ?? "本机用户", input.body, at, at);
    this.db.prepare("UPDATE work_items SET version = version + 1, sync_state = 'pending', updated_at = ? WHERE id = ?").run(at, item.id);
    this.recordActivity(item.id, "commented", { commentId: id }, input.authorName ?? "本机用户", input.authorType ?? "user");
    return this.comments(item.id).at(-1)!;
  }

  claimEligible(projectId?: string, actorName = "Codex") {
    const whereProject = projectId ? "AND project_id = ?" : "";
    const params = projectId ? [projectId] : [];
    const row = this.db.prepare(`SELECT id FROM work_items
      WHERE archived_at IS NULL AND auto_execute = 1 AND status = 'todo' ${whereProject}
      AND NOT EXISTS (
        SELECT 1 FROM work_item_relations r JOIN work_items blocker ON blocker.id = r.related_item_id
        WHERE r.work_item_id = work_items.id AND r.relation_type = 'blocked_by' AND blocker.status <> 'done'
      ) ORDER BY priority = 'urgent' DESC, priority = 'high' DESC, updated_at ASC LIMIT 1`).get(...params) as { id: string } | undefined;
    if (!row) return null;
    const item = this.get(row.id)!;
    return this.update(item.id, item.version, {
      status: "in_progress", kind: "codex", assigneeType: "codex", assigneeName: actorName,
    }, actorName).item;
  }

  markSync(id: string, input: { larkRecordId?: string | null; syncState: WorkItem["syncState"]; expectedVersion?: number }) {
    const item = this.get(id);
    if (!item) return null;
    if (input.expectedVersion != null && input.expectedVersion !== item.version) return item;
    this.db.prepare("UPDATE work_items SET lark_record_id = COALESCE(?, lark_record_id), sync_state = ? WHERE id = ?")
      .run(input.larkRecordId ?? null, input.syncState, item.id);
    return this.get(item.id);
  }

  snapshot(projectId?: string): WorkCenterSnapshot {
    const items = this.list(projectId);
    const comments = items.flatMap((item) => this.comments(item.id));
    const projects = new Map((this.db.prepare("SELECT id, name FROM projects ORDER BY name").all() as Row[])
      .map((project) => [String(project.id), String(project.name)]));
    const cards: WorkCenterCard[] = items.map((item) => ({
      id: item.id, identifier: item.identifier, projectId: item.projectId, projectName: projects.get(item.projectId) ?? "未知项目", sourceKind: "work_item",
      sourceId: item.id, editable: true, title: item.title, description: item.description,
      status: item.status, sourceStatus: item.status, priority: item.priority, assigneeName: item.assigneeName,
      labels: item.labels, startDate: item.startDate, dueDate: item.dueDate, autoExecute: item.autoExecute,
      version: item.version, syncState: item.syncState, commentCount: item.commentCount, updatedAt: item.updatedAt,
    }));
    const production = this.db.prepare(`SELECT t.*, e.number AS episode_number, p.name AS project_name FROM tasks t
      JOIN episodes e ON e.id = t.episode_id JOIN projects p ON p.id = t.project_id
      ${projectId ? "WHERE t.project_id = ?" : ""} ORDER BY p.name, e.number, t.shot_number`).all(...(projectId ? [projectId] : [])) as Row[];
    for (const row of production) cards.push({
      id: `production:${row.id}`, identifier: `EP${String(row.episode_number).padStart(2, "0")}-S${String(row.shot_number).padStart(2, "0")}`,
      projectId: String(row.project_id), projectName: String(row.project_name), sourceKind: "production_task", sourceId: String(row.id), editable: false,
      title: `EP${String(row.episode_number).padStart(2, "0")} · Shot ${String(row.shot_number).padStart(2, "0")}`,
      description: String(row.error_message ?? row.prompt ?? ""), status: productionStatus[String(row.status)] ?? "backlog",
      sourceStatus: String(row.status), priority: row.error_message ? "high" : "medium", assigneeName: row.assigned_platform == null ? null : String(row.assigned_platform),
      labels: ["生产镜像", String(row.platform)], startDate: null, dueDate: null, autoExecute: false,
      version: Number(row.version), syncState: "readonly", commentCount: 0, updatedAt: String(row.updated_at),
    });
    const incidents = this.db.prepare(`SELECT i.*, p.name AS project_name FROM incidents i LEFT JOIN projects p ON p.id = i.project_id
      WHERE ${projectId ? "i.project_id = ? AND" : ""} i.status NOT IN ('resolved','ignored') ORDER BY i.last_seen_at DESC`)
      .all(...(projectId ? [projectId] : [])) as Row[];
    for (const row of incidents) cards.push({
      id: `incident:${row.id}`, identifier: `INC-${String(row.id).slice(0, 8)}`, projectId: String(row.project_id ?? ""), projectName: String(row.project_name ?? "系统"),
      sourceKind: "incident", sourceId: String(row.id), editable: false, title: String(row.normalized_message),
      description: `${String(row.stage)} · ${String(row.error_code)}`, status: "blocked", sourceStatus: String(row.status),
      priority: row.quarantined ? "urgent" : "high", assigneeName: null, labels: ["故障", String(row.category)],
      startDate: String(row.first_seen_at).slice(0, 10), dueDate: null, autoExecute: false, version: 1,
      syncState: "readonly", commentCount: 0, updatedAt: String(row.last_seen_at),
    });
    const approvals = this.db.prepare(`SELECT a.*, c.project_id, p.name AS project_name FROM approval_decisions a
      LEFT JOIN control_commands c ON c.id = a.command_id LEFT JOIN projects p ON p.id = c.project_id
      WHERE ${projectId ? "c.project_id = ? AND" : ""} a.status = 'pending' ORDER BY a.created_at DESC`)
      .all(...(projectId ? [projectId] : [])) as Row[];
    for (const row of approvals) cards.push({
      id: `approval:${row.id}`, identifier: `APR-${String(row.id).slice(0, 8)}`, projectId: String(row.project_id ?? ""), projectName: String(row.project_name ?? "系统"),
      sourceKind: "approval", sourceId: String(row.id), editable: false, title: `待审批：${String(row.action)}`,
      description: String(row.reason ?? ""), status: "in_review", sourceStatus: "pending", priority: "high",
      assigneeName: String(row.requested_by), labels: ["审批"], startDate: null, dueDate: String(row.expires_at).slice(0, 10),
      autoExecute: false, version: 1, syncState: "readonly", commentCount: 0, updatedAt: String(row.created_at),
    });
    return {
      items, cards, comments,
      metrics: {
        total: cards.length,
        active: cards.filter((card) => card.status === "in_progress").length,
        blocked: cards.filter((card) => card.status === "blocked").length,
        awaitingReview: cards.filter((card) => card.status === "in_review").length,
        autoExecutable: items.filter((item) => item.autoExecute && item.status === "todo").length,
        productionLinks: cards.filter((card) => card.sourceKind !== "work_item").length,
      },
    };
  }
}
