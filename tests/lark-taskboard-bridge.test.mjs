import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";

const execFileAsync = promisify(execFile);
const bridgePath = new URL("../scripts/dramaflow-lark-bridge.mjs", import.meta.url);
const bridgeFile = fileURLToPath(bridgePath);
const bridgeSource = await readFile(bridgePath, "utf8");

async function rejectedBridge(env) {
  try {
    await execFileAsync(process.execPath, [bridgeFile, "sync"], {
      env: { ...process.env, ...env },
      timeout: 10_000,
    });
    assert.fail("bridge sync should have been rejected");
  } catch (error) {
    return `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
  }
}

test("all Lark writes require the explicit enterprise profile", async () => {
  const output = await rejectedBridge({
    DRAMAFLOW_LARK_PROFILE: "",
    DRAMAFLOW_LARK_CONFIG_PATH: path.join(os.tmpdir(), "dramaflow-missing-enterprise.json"),
  });
  assert.match(output, /显式设置 DRAMAFLOW_LARK_PROFILE=dramaflow-enterprise/);
});

test("enterprise writes stop before network access when the Base fingerprint is absent", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "dramaflow-lark-fingerprint-"));
  const configPath = path.join(directory, "enterprise.json");
  await writeFile(configPath, JSON.stringify({
    baseToken: "test-base-token",
    tables: { projects: "test-projects-table" },
    provisionState: {
      status: "complete",
      schemaVersion: 6,
      baseToken: "test-base-token",
      larkProfile: "dramaflow-enterprise",
    },
  }));
  try {
    const output = await rejectedBridge({
      DRAMAFLOW_LARK_PROFILE: "dramaflow-enterprise",
      DRAMAFLOW_LARK_CONFIG_PATH: configPath,
    });
    assert.match(output, /Base 指纹缺失或不匹配/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("collaboration sync reads Dashi and keeps inbound production controls out of the whitelist", () => {
  assert.match(bridgeSource, /DRAMAFLOW_TASKBOARD_API_BASE/);
  assert.match(bridgeSource, /taskboard\(`\/api\/tasks\?projectId=/);
  assert.match(bridgeSource, /taskboard\(`\/api\/tasks\/\$\{encodeURIComponent\(item\.id\)\}\/comments/);
  assert.match(bridgeSource, /const COLLAB_INBOUND_FIELDS = new Set/);
  assert.match(bridgeSource, /const COLLAB_FORBIDDEN_INBOUND_FIELDS = new Set/);
  assert.match(bridgeSource, /"生产状态", "资产状态", "自动执行", "付费生成", "删除", "删除指令"/);
  assert.match(bridgeSource, /允许Codex自动执行/);
});

test("archived-project episode history does not abort current-project mirroring", async () => {
  const start = bridgeSource.indexOf("async function syncProjectsAndEpisodes(");
  const end = bridgeSource.indexOf("\nfunction projectAssetType(", start);
  assert.ok(start >= 0 && end > start);
  const writes = [];
  const sync = runInNewContext(`(${bridgeSource.slice(start, end).trim()})`, {
    projectMetadata: async () => ({ code: "TEST", scriptedEpisodes: new Set([1]), materialSummary: null }),
    assetStatusCounts: () => ({ total: 0, ready: 0, generating: 0, failed: 0, pending: 0, onDisk: 0 }),
    upsertRows: async (_config, table, rows) => writes.push({ table, rows }),
    linkedRecord: (_config, _table, id) => [{ id: `record:${id}` }],
    join: path.join,
    existsSync: () => true,
  });
  const history = { id: "old-episode", projectId: "archived-project", number: 1 };
  const dashboard = {
    projects: [{ id: "current", name: "Current project", rootPath: "/test/current", visualStyle: "custom" }],
    episodes: [history, { id: "current-episode", projectId: "current", number: 1, title: "One" }],
    tasks: [],
  };
  const context = await sync({}, dashboard);
  const episodes = writes.find((write) => write.table === "episodes").rows;
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].key, "current-episode");
  assert.equal(episodes[0].fields.本地目录, "/test/current/EP001");
  assert.equal(context.episodeById.has(history.id), false);
  assert.equal(context.episodeByProjectNumber.get("current:1").id, "current-episode");
  assert.equal(dashboard.episodes[0], history);
  assert.equal(dashboard.episodes.length, 2);
});

function collaborationHarness({ localVersion = 1, localText = "原剧本", phoneText = "手机修改\n第二行", baseline = true, failLedger = false } = {}) {
  const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const state = {
    item: { id: "script-1", projectId: "project", identifier: "EP001", title: "第一集", description: localText,
      version: localVersion, status: "in_review", priority: "medium", labels: [], updatedAt: "2026-08-29" },
    comments: [{ id: "comment-1", body: "旧评论", version: 1, authorType: "user", authorName: "作者" }],
    commentRecords: [], writes: [], patches: [], saved: [], events: [],
  };
  const config = { tables: { collabTasks: "tasks", collabChanges: "changes", collabComments: "comments" },
    recordMaps: {}, digests: { collabTasks: {}, collabComments: {} } };
  const context = { projectById: new Map([["project", { id: "project", name: "项目" }]]), metadataByProject: new Map() };
  const start = bridgeSource.indexOf("const COLLAB_STATUSES =");
  const end = bridgeSource.indexOf("\nconst CONTROL_ACTION_ALIASES", start);
  assert.ok(start > 0 && end > start);
  const plainStart = bridgeSource.indexOf("function plain(");
  const plainEnd = bridgeSource.indexOf("\nfunction tokenFromCreatedBase", plainStart);
  const api = runInNewContext(`${bridgeSource.slice(plainStart, plainEnd)}\n${bridgeSource.slice(start, end)}\n({pollCollaborationEdits, syncCollaboration, collaborationFields})`, {
    digest: hash, j: (value) => JSON.stringify(value ?? null), linkedRecord: () => null,
    recordFields: (record) => record.fields, taskboard: async (url, init = {}) => {
      if (url === "/api/projects") return { projects: [{ id: "project", name: "项目", source: "local" }] };
      if (url.startsWith("/api/tasks?")) return { tasks: [clone(state.item)] };
      if (url === "/api/tasks/script-1/comments") return { comments: clone(state.comments) };
      if (url === "/api/tasks/script-1" && init.method === "PATCH") {
        const body = JSON.parse(init.body); assert.equal(body.version, state.item.version);
        state.patches.push(body); Object.assign(state.item, body, { version: state.item.version + 1 });
        return { task: clone(state.item) };
      }
      if (url === "/api/comments/comment-1" && init.method === "PATCH") {
        const body = JSON.parse(init.body); assert.equal(body.version, state.comments[0].version);
        Object.assign(state.comments[0], body, { version: state.comments[0].version + 1 });
        return { comment: clone(state.comments[0]) };
      }
      assert.fail(`unexpected Taskboard request ${url}`);
    },
    allBaseRecords: (_config, table) => table === "tasks" ? [clone(state.record)] : clone(state.commentRecords),
    saveConfig: async (value) => { state.events.push("saved"); state.saved.push(clone(value)); },
    upsertRows: async (_config, table, rows) => {
      state.events.push(table); state.writes.push({ table, rows: clone(rows) });
      if (table === "collabChanges" && failLedger) throw new Error("simulated remote ledger outage");
      if (table === "collabTasks") for (const row of rows) {
        state.record.fields = clone(row.fields); config.digests.collabTasks[row.key] = hash(row.fields);
      }
    },
  });
  const original = clone(api.collaborationFields({ ...state.item, description: "原剧本", version: 1 }, config, context));
  state.record = { record_id: "remote-1", fields: { ...original, 说明: phoneText } };
  if (baseline) config.digests.collabTasks["script-1"] = hash(original);
  return { api, config, state, context, clone, hash };
}

test("conflicting phone and local scripts are retained and excluded from outbound overwrites", async () => {
  const h = collaborationHarness({ localVersion: 2, localText: "本地新稿" });
  await h.api.pollCollaborationEdits(h.config);
  assert.equal(h.state.patches.length, 0);
  const active = h.config.activeCollaborationConflicts["script-1"];
  const snapshot = h.config.collaborationConflictSnapshots[active.snapshotId];
  assert.equal(snapshot.local.说明, "本地新稿");
  assert.equal(snapshot.remote.说明, "手机修改\n第二行");
  assert.ok(h.state.events.indexOf("saved") < h.state.events.indexOf("collabChanges"));
  await h.api.syncCollaboration(h.config, {}, h.context);
  assert.equal(h.state.writes.find((write) => write.table === "collabTasks").rows.length, 0);
  assert.equal(h.state.record.fields.说明, "手机修改\n第二行");
  assert.equal(h.state.item.description, "本地新稿");
});

test("changing only a conflict's remote version cannot silently select the phone text", async () => {
  const h = collaborationHarness({ localVersion: 2, localText: "本地新稿" });
  await h.api.pollCollaborationEdits(h.config);
  h.state.record.fields.版本 = "2";
  await h.api.pollCollaborationEdits(h.config);
  assert.equal(h.state.item.description, "本地新稿");
  assert.equal(h.state.patches.length, 0);
  assert.equal(Object.keys(h.config.collaborationConflictSnapshots).length, 2);
});

test("an explicitly reconciled local copy clears the hold without deleting conflict snapshots", async () => {
  const h = collaborationHarness({ localVersion: 2, localText: "本地新稿" });
  await h.api.pollCollaborationEdits(h.config);
  h.state.item.description = "手机修改\n第二行"; h.state.item.version = 3;
  await h.api.syncCollaboration(h.config, {}, h.context);
  assert.equal(h.config.activeCollaborationConflicts["script-1"], undefined);
  assert.equal(Object.keys(h.config.collaborationConflictSnapshots).length, 1);
  assert.equal(h.state.record.fields.说明, "手机修改\n第二行");
  assert.equal(h.state.record.fields.版本, "3");
});

test("phone-only changes are applied once then echoed from the fresh local snapshot", async () => {
  const h = collaborationHarness();
  await h.api.syncCollaboration(h.config, {}, h.context);
  assert.equal(h.state.patches.length, 1);
  assert.equal(h.state.item.description, "手机修改\n第二行");
  assert.equal(h.state.record.fields.说明, "手机修改\n第二行");
  assert.equal(h.state.record.fields.版本, "2");
});

test("local-only edits still publish when the phone record matches the previous outbound digest", async () => {
  const h = collaborationHarness({ localVersion: 2, localText: "本地新稿", phoneText: "原剧本" });
  await h.api.syncCollaboration(h.config, {}, h.context);
  assert.equal(h.state.patches.length, 0);
  assert.equal(h.state.record.fields.说明, "本地新稿");
  assert.equal(h.state.record.fields.版本, "2");
});

test("missing outbound history preserves a differing phone draft instead of guessing a winner", async () => {
  const h = collaborationHarness({ baseline: false });
  await h.api.syncCollaboration(h.config, {}, h.context);
  assert.equal(h.config.activeCollaborationConflicts["script-1"].reason, "缺少同步基线");
  assert.equal(h.state.patches.length, 0);
  assert.equal(h.state.record.fields.说明, "手机修改\n第二行");
});

test("remote ledger failure occurs only after complete local conflict preservation", async () => {
  const h = collaborationHarness({ localVersion: 2, localText: "本地新稿", failLedger: true });
  await assert.rejects(h.api.pollCollaborationEdits(h.config), /simulated remote ledger outage/);
  assert.equal(h.state.saved.length, 1);
  const restored = h.state.saved[0];
  const snapshot = restored.collaborationConflictSnapshots[restored.activeCollaborationConflicts["script-1"].snapshotId];
  assert.equal(snapshot.remote.说明, "手机修改\n第二行");
  assert.equal(snapshot.local.说明, "本地新稿");
});

test("phone changes after an earlier polling pass are consumed immediately before the collaboration write", async () => {
  const h = collaborationHarness({ phoneText: "原剧本" });
  await h.api.pollCollaborationEdits(h.config);
  h.state.record.fields.说明 = "较晚手机修改";
  await h.api.syncCollaboration(h.config, {}, h.context);
  assert.equal(h.state.item.description, "较晚手机修改");
  assert.equal(h.state.record.fields.说明, "较晚手机修改");
});

test("newly imported phone comments are not overwritten by the pre-import snapshot", async () => {
  const h = collaborationHarness({ phoneText: "原剧本" });
  h.config.digests.collabComments["comment-1"] = "previous-comment-digest";
  h.state.commentRecords = [{ record_id: "remote-comment", fields: { 评论ID: "comment-1", 协作任务ID: "script-1", 评论: "手机新评论" } }];
  await h.api.syncCollaboration(h.config, {}, h.context);
  const write = h.state.writes.find((item) => item.table === "collabComments");
  assert.equal(h.state.comments[0].body, "手机新评论");
  assert.equal(write.rows[0].fields.评论, "手机新评论");
});
