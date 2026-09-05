import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DramaDatabase } from "../build-local/server/database.js";
import { WritingService } from "../build-local/server/writing/service.js";
import { WritingAutomationCoordinator } from "../build-local/server/writing/automation.js";
import { writingModelRoute, agentPolicyCatalog } from "../build-local/server/agent-policy.js";
import { buildCodexExecArgs } from "../build-local/server/codex-runtime.js";
import { WRITING_STAGES } from "../build-local/shared/types.js";

function backgroundFixture(t, executableBody = "cat >/dev/null\nsleep 0.2\necho finished-fixture-worker\nexit 7\n") {
  const root = mkdtempSync(join(tmpdir(), "dramaflow-background-"));
  const database = new DramaDatabase(join(root, "test.sqlite"));
  const automation = new WritingAutomationCoordinator(database);
  const executable = join(root, "fake-codex.sh");
  writeFileSync(executable, `#!/bin/sh\n${executableBody}`, { mode: 0o755 });
  const previous = process.env.DRAMAFLOW_CODEX_EXECUTABLE;
  process.env.DRAMAFLOW_CODEX_EXECUTABLE = executable;
  t.after(async () => {
    await automation.stopAll();
    database.close();
    if (previous === undefined) delete process.env.DRAMAFLOW_CODEX_EXECUTABLE;
    else process.env.DRAMAFLOW_CODEX_EXECUTABLE = previous;
  });
  let sequence = 0;
  const createRun = (project = database.createProject(`project-${sequence}`, join(root, `project-${sequence}`))) => {
    const directory = join(project.rootPath, `run-${++sequence}`);
    mkdirSync(directory, { recursive: true });
    const manifestPath = join(directory, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ expectedOutputs: [], parameters: { codexModelRoute: writingModelRoute("source_index") } }));
    return database.createWritingRun({
      projectId: project.id, contractRevision: "script-builder-v1", stage: "source_index", scopeKey: `scope-${sequence}`,
      manifestPath, expectedOutputPath: join(directory, "output.json"), expectedSchema: {},
      manifestId: `manifest-${sequence}`, callbackTokenHash: "fixture", idempotencyKey: `key-${sequence}`,
      codexDeepLink: `codex://new?prompt=${encodeURIComponent("only fixture work")}`,
    });
  };
  return { database, automation, createRun };
}

test("writing and shot policies keep production quality and expose fast tier only for evaluation", () => {
  const catalog = agentPolicyCatalog();
  assert.deepEqual(Object.keys(catalog.writing), [...WRITING_STAGES]);
  assert.equal(catalog.tiers.find((tier) => tier.model === "gpt-5.6-luna").activation, "evaluation_only");
  assert.equal(writingModelRoute("single_episode_write").model, "gpt-5.6-sol");
  assert.equal(writingModelRoute("shot_breakdown").reasoningEffort, "high");
  assert.equal(writingModelRoute("source_index").model, "gpt-5.6-terra");
  assert.throws(() => writingModelRoute("missing-stage"), /未知写作阶段/);
  const args = buildCodexExecArgs("/tmp/a project", { model: "gpt-5.6-terra", reasoningEffort: "medium" });
  assert.equal(args[args.indexOf("--sandbox") + 1], "workspace-write");
  assert.ok(!args.some((arg) => arg.includes("bypass") || arg === "--ignore-rules"));
  assert.throws(() => buildCodexExecArgs("/tmp", { reasoningEffort: 'high"\nother=true' }), /无效/);
});

test("background queue requires explicit launch intent and never restarts a running manifest", async (t) => {
  const { database, automation, createRun } = backgroundFixture(t);
  const run = createRun();
  assert.deepEqual(automation.recoverQueuedRuns(), []);
  assert.equal(database.getWritingRun(run.id).status, "queued");
  database.updateWritingRun(run.id, { status: "running" });
  assert.equal(automation.launch(run.id), false);
  assert.equal(automation.jobs.size, 0);
});

test("background writing queue bounds global and project concurrency and drains waiting work", async (t) => {
  const { database, automation, createRun } = backgroundFixture(t);
  const first = createRun();
  const second = createRun(database.getProject(first.projectId));
  const third = createRun();
  const fourth = createRun();
  assert.equal(automation.launch(first.id), true);
  assert.equal(automation.launch(second.id), false);
  assert.equal(automation.launch(third.id), true);
  assert.equal(automation.launch(fourth.id), false);
  assert.equal(database.getWritingRun(second.id).status, "queued");
  const runs = [first, second, third, fourth];
  const deadline = Date.now() + 5_000;
  while (runs.some((run) => database.getWritingRun(run.id).status !== "failed") && Date.now() < deadline) {
    const active = runs.filter((run) => database.getWritingRun(run.id).status === "running");
    assert.ok(active.length <= 2);
    assert.equal(new Set(active.map((run) => run.projectId)).size, active.length);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(runs.every((run) => database.getWritingRun(run.id).status === "failed"));
  assert.equal(automation.jobs.size, 0);
  assert.equal(database.db.prepare("SELECT COUNT(*) n FROM writing_background_queue").get().n, 0);
});

test("background shutdown waits for child cleanup before the database can close", async (t) => {
  const { database, automation, createRun } = backgroundFixture(t, "cat >/dev/null\necho worker-ready\nsleep 30\n");
  const run = createRun();
  assert.equal(automation.launch(run.id), true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await automation.stopAll();
  assert.equal(automation.jobs.size, 0);
  assert.equal(database.getWritingRun(run.id).status, "failed");
  assert.match(database.getWritingRun(run.id).errorMessage, /核心服务停止/);
  assert.equal(automation.launch(createRun().id), false);
});

test("a missing background executable is a recorded failure, not an unhandled process error", async (t) => {
  const { database, automation, createRun } = backgroundFixture(t);
  process.env.DRAMAFLOW_CODEX_EXECUTABLE = "/nonexistent/dramaflow-codex";
  const run = createRun();
  automation.launch(run.id);
  const deadline = Date.now() + 3_000;
  while (automation.jobs.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(automation.jobs.size, 0);
  assert.equal(database.getWritingRun(run.id).status, "failed");
  assert.match(database.getWritingRun(run.id).errorMessage, /无法启动本机 Codex/);
});

test("retired project generators cannot enter the reusable workflow", () => {
  const root = mkdtempSync(join(tmpdir(), "retired-writing-"));
  const database = new DramaDatabase(join(root, "index.sqlite"));
  const project = database.createProject("synthetic", root);
  database.saveAdaptationConfig(project.id, { seasonEpisodeCount: 3, sourceChapterStart: 1, sourceChapterEnd: 3, targetEpisodeSec: 60, minNewEpisodeSec: 50, maxNewEpisodeSec: 70, genreMode: "测试", theme: "测试", format: "测试" });
  const service = new WritingService(database);
  assert.throws(() => service.startRun(project.id, { stage: "source_scope_scan" }), /退役/);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  database.close();
});

test('archive removes writing recovery intent and terminates an active worker without writing into archive', async t => {
  const { database, automation, createRun } = backgroundFixture(t, 'cat >/dev/null\nsleep 10\n');
  const run = createRun();
  assert.equal(automation.launch(run.id), true);
  database.archiveProject(run.projectId);
  await automation.stopProject(run.projectId);
  assert.equal(database.getWritingRun(run.id).status, 'failed');
  assert.deepEqual(automation.recoverQueuedRuns(), []);
  assert.equal(automation.jobs.size, 0);
  assert.equal(database.db.prepare('SELECT count(*) AS count FROM writing_background_queue').get().count, 0);
});
