import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { DramaDatabase } = await import("../build-local/server/database.js");
const { ControlCenter } = await import("../build-local/server/control-center.js");
const { WorkCenter } = await import("../build-local/server/work-center.js");

test("work center keeps collaboration tasks separate and enforces optimistic versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-work-center-"));
  const database = new DramaDatabase(join(root, "work-center.sqlite"));
  new ControlCenter(database);
  const center = new WorkCenter(database.db);
  const project = database.createProject("协作测试", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });

  const created = center.create({
    projectId: project.id,
    title: "验证飞书双向同步",
    status: "todo",
    priority: "high",
    autoExecute: true,
  });
  assert.match(created.identifier, /^WORK-\d{4}$/);
  assert.equal(created.version, 1);
  assert.equal(database.listTasks().length, 0, "collaboration work must not create production tasks");

  const changed = center.update(created.id, 1, { description: "先校验版本再写回" });
  assert.equal(changed.kind, "updated");
  assert.equal(changed.item.version, 2);
  const stale = center.update(created.id, 1, { title: "过期写入" });
  assert.equal(stale.kind, "conflict");
  assert.equal(stale.item.title, created.title);

  const claimed = center.claimEligible(project.id);
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.assigneeType, "codex");
  assert.equal(claimed.autoExecute, true);

  const comment = center.addComment(created.id, { body: "已开始执行", authorType: "codex", authorName: "Codex" });
  assert.equal(comment.body, "已开始执行");
  assert.equal(center.get(created.id).commentCount, 1);

  const snapshot = center.snapshot(project.id);
  assert.equal(snapshot.items.length, 1);
  assert.equal(snapshot.cards[0].sourceKind, "work_item");
  assert.equal(snapshot.cards[0].projectName, "协作测试");
  assert.equal(snapshot.metrics.active, 1);

  const otherProject = database.createProject("第二项目", join(root, "second"));
  ensureFixtureDirectory(otherProject.rootPath, { recursive: true });
  center.create({ projectId: otherProject.id, title: "跨项目汇总", status: "backlog" });
  const globalSnapshot = center.snapshot();
  assert.equal(globalSnapshot.items.length, 2);
  assert.deepEqual(new Set(globalSnapshot.cards.map((card) => card.projectName)), new Set(["协作测试", "第二项目"]));
  database.close();
});
