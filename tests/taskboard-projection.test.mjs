import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const { buildTaskboardProjection } = await import("../build-local/server/taskboard-projection.js");

function createProjectionDatabase() {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, root_path TEXT, updated_at TEXT, archived_at TEXT);
    CREATE TABLE episodes (id TEXT PRIMARY KEY, project_id TEXT, number INTEGER, title TEXT);
    CREATE TABLE storyboard_scopes (
      id TEXT PRIMARY KEY, project_id TEXT, episode_id TEXT, kind TEXT, code TEXT, updated_at TEXT
    );
    CREATE TABLE storyboard_shots (
      id TEXT PRIMARY KEY, project_id TEXT, episode_id TEXT, scope_id TEXT, shot_number INTEGER,
      title TEXT, source_text TEXT, status TEXT, generation_error TEXT, generation_progress INTEGER,
      output_path TEXT, updated_at TEXT
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, project_id TEXT, episode_id TEXT, scope_id TEXT, shot_number INTEGER,
      version INTEGER, status TEXT, error_message TEXT, assigned_platform TEXT, platform TEXT,
      remote_id TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE project_asset_definitions (
      id TEXT PRIMARY KEY, project_id TEXT, kind TEXT, canonical_name TEXT
    );
    CREATE TABLE project_asset_variants (
      id TEXT PRIMARY KEY, project_id TEXT, asset_id TEXT, status TEXT, label TEXT,
      variant_code TEXT, variant_type TEXT, image_path TEXT, checksum TEXT, updated_at TEXT
    );
    CREATE TABLE project_asset_occurrences (variant_id TEXT, episode_number INTEGER);
    CREATE TABLE incidents (
      id TEXT PRIMARY KEY, project_id TEXT, fingerprint TEXT, category TEXT, task_id TEXT,
      stage TEXT, error_code TEXT, normalized_message TEXT, occurrence_count INTEGER,
      status TEXT, first_seen_at TEXT, last_seen_at TEXT
    );
    CREATE TABLE approval_decisions (
      id TEXT PRIMARY KEY, incident_id TEXT, action TEXT, reason TEXT, status TEXT,
      expires_at TEXT, created_at TEXT
    );
    CREATE TABLE integration_qa_runs (
      id TEXT PRIMARY KEY, project_id TEXT, episode_id TEXT, scope_id TEXT, provider TEXT,
      status TEXT, formal_script_checksum TEXT, fixture_json TEXT, production_before_json TEXT,
      production_after_json TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE integration_qa_events (
      id TEXT PRIMARY KEY, run_id TEXT, sequence INTEGER, event_type TEXT, status TEXT,
      payload_json TEXT, created_at TEXT
    );
  `);
  return database;
}

test("episode progress counts each completed shot once even when a scope has multiple generation tasks", () => {
  const database = createProjectionDatabase();
  const timestamp = "2026-08-27T12:00:00.000Z";
  database.prepare("INSERT INTO projects VALUES (?, ?, ?, ?, NULL)")
    .run("project-1", "项目", "/tmp/project", timestamp);
  database.prepare("INSERT INTO episodes VALUES (?, ?, ?, ?)")
    .run("episode-1", "project-1", 1, "完成集");
  database.prepare("INSERT INTO storyboard_scopes VALUES (?, ?, ?, ?, ?, ?)")
    .run("scope-1", "project-1", "episode-1", "formal", "formal-v1", timestamp);

  for (let shotNumber = 1; shotNumber <= 2; shotNumber += 1) {
    database.prepare("INSERT INTO storyboard_shots VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 100, NULL, ?)")
      .run(`shot-${shotNumber}`, "project-1", "episode-1", "scope-1", shotNumber, `Shot ${shotNumber}`, "", "generated", timestamp);
  }
  for (let taskNumber = 1; taskNumber <= 3; taskNumber += 1) {
    database.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)")
      .run(`task-${taskNumber}`, "project-1", "episode-1", "scope-1", taskNumber, 1, "approved", "mock", timestamp, timestamp);
  }

  const projection = buildTaskboardProjection(database, "project-1");
  const episode = projection.items.find((item) => item.externalId === "episode:001");
  assert.equal(episode.status, "done");
  assert.match(episode.description, /2 个 Shot · 3 个生成任务/);
  database.close();
});

test("preparation and running assets are not human blockers, while reference and review decisions remain visible", () => {
  const database = createProjectionDatabase();
  database.prepare("INSERT INTO projects VALUES ('p', '项目', '/tmp/p', '2026-08-28', NULL)").run();
  database.prepare("INSERT INTO episodes VALUES ('e', 'p', 1, '准备中')").run();
  database.prepare("INSERT INTO project_asset_definitions VALUES ('d', 'p', 'prop', '道具')").run();
  for (const status of ["needs_generation", "generating", "validation_failed", "needs_reference", "needs_review"]) {
    database.prepare("INSERT INTO project_asset_variants VALUES (?, 'p', 'd', ?, '', '', '', '', '', '2026-08-28')").run(status, status);
  }
  const projection = buildTaskboardProjection(database, "p");
  assert.equal(projection.items.find((item) => item.entityType === "project_stage").status, "in_progress");
  assert.equal(projection.items.find((item) => item.entityType === "episode").status, "backlog");
  assert.ok(!projection.items.some((item) => item.externalId === "asset_variant:needs_generation"));
  assert.equal(projection.items.find((item) => item.externalId === "asset_variant:generating").status, "in_progress");
  assert.deepEqual(projection.items.filter((item) => item.labels.includes("待你确认")).map((item) => item.entityId).sort(), ["needs_reference", "needs_review"]);
  database.close();
});

test("incidents merge by cause, expired approvals stop prompting, recovered and ignored records do not return as decisions", () => {
  const database = createProjectionDatabase();
  database.exec("ALTER TABLE incidents ADD COLUMN evidence_json TEXT");
  database.prepare("INSERT INTO projects VALUES ('p', '项目', '/tmp/p', '2026-08-28', NULL)").run();
  database.prepare("INSERT INTO project_asset_definitions VALUES ('d', 'p', 'prop', '安全带')").run();
  database.prepare("INSERT INTO project_asset_variants VALUES ('ready', 'p', 'd', 'ready', '', '', '', '', '', '2026-08-28T10:00:00Z')").run();
  const insert = database.prepare(`INSERT INTO incidents
    (id, project_id, fingerprint, category, stage, error_code, normalized_message, occurrence_count, status, first_seen_at, last_seen_at, evidence_json)
    VALUES (?, 'p', ?, 'network', 'project_asset_generation', 'ASSET_GENERATION_NETWORK_TIMEOUT', '网络超时', 2, ?, '2026-08-27T10:00:00Z', '2026-08-27T10:00:00Z', ?)`);
  insert.run("one", "fp1", "awaiting_approval", "{}");
  insert.run("two", "fp2", "open", "{}");
  insert.run("history", "fp3", "awaiting_approval", '{"assetId":"dramaflow:ready"}');
  insert.run("ignored", "fp4", "ignored", "{}");
  database.prepare("INSERT INTO approval_decisions VALUES ('expired', 'one', 'retry', '重生成', 'pending', '2000-01-01T00:00:00Z', '1999-01-01T00:00:00Z')").run();
  let projection = buildTaskboardProjection(database, "p");
  const incidents = projection.items.filter((item) => item.entityType === "incident");
  assert.equal(incidents.length, 2);
  assert.equal(incidents.filter((item) => item.labels.includes("历史诊断")).length, 1);
  assert.equal(incidents.filter((item) => item.labels.includes("待你确认")).length, 0);
  assert.match(incidents.find((item) => item.labels.includes("系统处理")).description, /已合并 2 条同类记录/);
  assert.ok(!JSON.stringify(projection.items).includes('"entityId":"ignored"'));
  database.prepare("UPDATE incidents SET error_code='REFERENCE_CONTENT_MISMATCH' WHERE id='one'").run();
  projection = buildTaskboardProjection(database, "p");
  assert.equal(projection.items.filter((item) => item.labels.includes("待你确认")).length, 0, "a reference-binding error alone is a technical check, not a human decision");
  database.prepare("INSERT INTO approval_decisions VALUES ('valid', 'one', 'retry', '明确的费用授权', 'pending', '2999-01-01T00:00:00Z', '2026-08-28T00:00:00Z')").run();
  projection = buildTaskboardProjection(database, "p");
  const decision = projection.items.find((item) => item.labels.includes("待你确认"));
  assert.ok(decision);
  assert.match(decision.description, /明确的费用授权/);
  assert.equal(database.prepare("SELECT status FROM incidents WHERE id='history'").get().status, "awaiting_approval");
  database.close();
});
