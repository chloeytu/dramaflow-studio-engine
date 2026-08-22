#!/usr/bin/env node

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import {
  buildJimengAudit,
  formatJimengAuditMarkdown,
} from "./lib/jimeng-stale-audit.mjs";

const { values } = parseArgs({
  options: {
    database: { type: "string" },
    json: { type: "boolean", default: false },
    now: { type: "string" },
    "stale-hours": { type: "string", default: "6" },
  },
});

const databasePath = resolve(
  values.database ??
  process.env.DRAMAFLOW_DATABASE ??
  join(homedir(), "Library", "Application Support", "DramaFlow", "dramaflow.sqlite"),
);
if (!existsSync(databasePath)) throw new Error(`DramaFlow 数据库不存在：${databasePath}`);
const staleHours = Number(values["stale-hours"]);
if (!Number.isFinite(staleHours) || staleHours <= 0) throw new Error("--stale-hours 必须是正数");
const nowMs = values.now ? Date.parse(values.now) : Date.now();
if (!Number.isFinite(nowMs)) throw new Error("--now 必须是合法 ISO 时间");

const database = new DatabaseSync(databasePath, { readOnly: true });
try {
  const rows = database.prepare(`
    SELECT
      t.id,
      t.project_id,
      p.name AS project_name,
      e.number AS episode_number,
      t.shot_number,
      t.status,
      t.remote_id,
      t.remote_url,
      t.output_path,
      t.error_code,
      t.error_message,
      t.updated_at,
      (
        SELECT sa.status FROM submission_audits sa
        WHERE sa.task_id = t.id
        ORDER BY sa.created_at DESC LIMIT 1
      ) AS latest_audit_status,
      (
        SELECT sa.created_at FROM submission_audits sa
        WHERE sa.task_id = t.id
        ORDER BY sa.created_at DESC LIMIT 1
      ) AS latest_audit_at
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
    JOIN episodes e ON e.id = t.episode_id
    WHERE t.assigned_platform = 'jimeng'
      AND t.status IN ('needs_reconcile', 'generating')
    ORDER BY e.number, t.shot_number, t.version
  `).all();
  const batchStatement = database.prepare(`
    SELECT b.id, b.status
    FROM batch_tasks bt
    JOIN batches b ON b.id = bt.batch_id
    WHERE bt.task_id = ?
    ORDER BY b.created_at DESC
  `);
  const tasks = rows.map((row) => ({
    id: String(row.id),
    projectId: String(row.project_id),
    projectName: String(row.project_name),
    episodeNumber: Number(row.episode_number),
    shotNumber: Number(row.shot_number),
    status: String(row.status),
    remoteId: row.remote_id ? String(row.remote_id) : null,
    remoteUrl: row.remote_url ? String(row.remote_url) : null,
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    updatedAt: String(row.updated_at),
    outputExists: Boolean(row.output_path && existsSync(String(row.output_path))),
    latestAuditStatus: row.latest_audit_status ? String(row.latest_audit_status) : null,
    latestAuditAt: row.latest_audit_at ? String(row.latest_audit_at) : null,
    batchLinks: batchStatement.all(String(row.id)).map((batch) => ({
      id: String(batch.id),
      status: String(batch.status),
    })),
  }));
  const platformRow = database.prepare(`
    SELECT status, max_concurrency, active_count, last_checked_at, message
    FROM platform_sessions WHERE platform = 'jimeng'
  `).get();
  const runningBatchCount = Number(database.prepare(
    "SELECT COUNT(*) AS count FROM batches WHERE status = 'running'",
  ).get()?.count ?? 0);
  const report = buildJimengAudit({
    tasks,
    nowMs,
    staleHours,
    runningBatchCount,
    platformSession: platformRow ? {
      status: String(platformRow.status),
      maxConcurrency: Number(platformRow.max_concurrency),
      activeCount: Number(platformRow.active_count),
      lastCheckedAt: platformRow.last_checked_at ? String(platformRow.last_checked_at) : null,
      message: platformRow.message ? String(platformRow.message) : null,
    } : null,
  });
  process.stdout.write(values.json
    ? `${JSON.stringify(report, null, 2)}\n`
    : formatJimengAuditMarkdown(report));
} finally {
  database.close();
}
