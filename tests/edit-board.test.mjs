import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { DramaDatabase } = await import("../build-local/server/database.js");
const { buildEditBoard, resolveTaskVideo } = await import("../build-local/server/edit-board.js");
const { buildApp } = await import("../build-local/server/app.js");
const { VideoArchiveIngestCoordinator, parseStrictArchivedVideoName } = await import("../build-local/server/video-archive-ingest.js");

function checksum(value) {
  return createHash("sha256").update(value).digest("hex");
}

function insertShot(database, projectId, episodeNumber, shotNumber, scopeKind = "formal") {
  const episode = database.ensureEpisode(projectId, episodeNumber);
  const scope = scopeKind === "formal"
    ? database.ensureFormalStoryboardScope(projectId, episodeNumber)
    : database.createRemakeStoryboardScope({
      projectId, episodeNumber, sourceScriptPath: "/source.txt", sourceScriptSha256: "source",
      breakdownPath: "/breakdown.txt", breakdownSha256: "breakdown", breakdownMode: "30s",
      shotCount: 1, preview: {}, status: "ready",
    });
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  database.db.prepare(
    `INSERT INTO storyboard_shots(
      id, scope_id, project_id, episode_id, shot_number, title, source_text,
      status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'generated', ?, ?)`,
  ).run(id, scope.id, projectId, episode.id, shotNumber, `Shot ${shotNumber}`, `第${episodeNumber}集第${shotNumber}段原剧本`, timestamp, timestamp);
  return database.getStoryboardShot(id);
}

function archivedTask(database, values) {
  const path = join(values.root, values.filename ?? `task-${randomUUID()}.mp4`);
  const content = Buffer.from(values.content ?? `video-${values.episodeNumber}-${values.shotNumber}-${randomUUID()}`);
  writeFileSync(path, content);
  const task = database.createTask({
    projectId: values.projectId,
    episodeNumber: values.episodeNumber,
    scopeId: values.scopeId,
    shotNumber: values.shotNumber,
    prompt: values.prompt ?? `prompt ${values.shotNumber}`,
    platform: values.platform ?? "jimeng",
    jimengAccountId: values.accountKey ?? "account1",
    xiaoyunqueAccountId: values.accountKey ?? "account1",
    params: { duration: 30, aspectRatio: "9:16" },
  });
  database.updateTask(task.id, {
    status: values.status ?? "approved",
    assignedPlatform: values.platform ?? "jimeng",
    outputPath: path,
    remoteUrl: `https://example.invalid/tasks/${task.id}`,
  });
  database.addArtifact(task.id, path, content.length, checksum(content));
  return database.getTask(task.id);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dramaflow-edit-board-"));
  const archive = join(root, "video-archive");
  mkdirSync(archive);
  const database = new DramaDatabase(join(root, "core.sqlite"));
  const project = database.createProject("素材板测试", root);
  database.updateProjectStorage(project.id, archive);
  const shots = [
    insertShot(database, project.id, 2, 1),
    insertShot(database, project.id, 1, 3),
    insertShot(database, project.id, 1, 1),
    insertShot(database, project.id, 1, 2),
  ];
  insertShot(database, project.id, 1, 99, "remake");
  const by = (episode, shot) => shots.find((item) => item.episodeNumber === episode && item.shotNumber === shot);
  return { root, archive, database, project, by };
}

test("素材板按正式集数和 Shot 固定排序，默认账号与初始采用版符合合同", async (t) => {
  const { root, database, project, by } = fixture();
  t.after(() => database.close());
  const shot1 = by(1, 1);
  const v1 = archivedTask(database, { root, projectId: project.id, episodeNumber: 1, scopeId: shot1.scopeId, shotNumber: 1, prompt: "v1" });
  const v2 = archivedTask(database, { root, projectId: project.id, episodeNumber: 1, scopeId: shot1.scopeId, shotNumber: 1, prompt: "v2" });
  for (const [episodeNumber, shotNumber] of [[1, 2], [1, 3], [2, 1]]) {
    const shot = by(episodeNumber, shotNumber);
    archivedTask(database, { root, projectId: project.id, episodeNumber, scopeId: shot.scopeId, shotNumber });
  }
  database.addArtifact(v2.id, v2.outputPath, 999, database.listArtifactsForTask(v2.id)[0].checksum);
  assert.equal(database.listArtifactsForTask(v2.id).length, 1, "同一任务同一校验和不得重复登记");

  const board = await buildEditBoard(database, project.id);
  assert.deepEqual(board.episodes.map((item) => item.episodeNumber), [1, 2]);
  assert.deepEqual(board.episodes[0].slots.map((item) => item.shotNumber), [1, 2, 3]);
  assert.equal(board.episodes[0].slots.some((item) => item.shotNumber === 99), false, "返工 scope 不得混入正式素材板");
  assert.equal(board.episodes[0].slots[0].current.taskId, v2.id, "迁移应选择最新已批准且已归档版本");
  assert.equal(board.episodes[0].slots[0].current.title, "第1集-shot1-v2");
  assert.equal(board.episodes[0].slots[0].versions.some((item) => item.taskId === v1.id), true);
  assert.equal(JSON.stringify(board).includes(root), false, "素材板 API 不得暴露本地绝对路径");
  assert.deepEqual(board.accounts.map((item) => `${item.platform}:${item.accountKey}:${item.backend}:${item.canvasMode}`), [
    "jimeng:account1:cli:none", "jimeng:account2:cli:none", "jimeng:account3:cli:none", "jimeng:account4:cli:none",
    "xiaoyunque:account1:cli:mirror", "xiaoyunque:account2:canvas:fixed",
  ]);
  const account2 = board.accounts.find((item) => item.platform === "xiaoyunque" && item.accountKey === "account2");
  assert.throws(() => database.updatePlatformAccount(project.id, account2.id, { backend: "cli", canvasMode: "none" }), /固定画布/);
  const jimengAccount1 = board.accounts.find((item) => item.platform === "jimeng" && item.accountKey === "account1");
  const accountWithPoints = database.updatePlatformAccount(project.id, jimengAccount1.id, {
    points: 1888.5,
    membershipExpiresOn: "2027-09-15",
    monthlyPointsResetDay: 15,
    monthlyPointsResetTime: "13:45",
  });
  assert.equal(accountWithPoints.points, 1888.5);
  assert.equal(accountWithPoints.membershipExpiresOn, "2027-09-15");
  assert.equal(accountWithPoints.monthlyPointsResetDay, 15);
  assert.equal(accountWithPoints.monthlyPointsResetTime, "13:45");
  assert.match(accountWithPoints.pointsUpdatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.throws(() => database.updatePlatformAccount(project.id, jimengAccount1.id, { points: -1 }), /非负数/);
  assert.throws(() => database.updatePlatformAccount(project.id, jimengAccount1.id, { membershipExpiresOn: "2026-02-30" }), /有效/);
  assert.throws(() => database.updatePlatformAccount(project.id, jimengAccount1.id, { monthlyPointsResetDay: 32, monthlyPointsResetTime: "13:45" }), /1–31/);
  assert.throws(() => database.updatePlatformAccount(project.id, jimengAccount1.id, { monthlyPointsResetDay: 15, monthlyPointsResetTime: "24:00" }), /HH:mm/);
});

test("系统账号管理 API 保存积分、会员到期日和精确到分钟的每月重置时刻", async (t) => {
  const { database, project } = fixture();
  const noop = { start() {}, stop() {}, enqueue() {}, async syncEpisode() { return null; } };
  const scheduler = { start() {}, stop() {} };
  const app = await buildApp({
    database, scheduler, adapter: () => ({}),
    shotRevisionCoordinator: noop,
    xiaoyunqueCanvasMirrorCoordinator: noop,
    videoArchiveIngestCoordinator: noop,
  });
  t.after(async () => { await app.close(); database.close(); });

  const listed = await app.inject({ method: "GET", url: `/api/projects/${project.id}/platform-accounts` });
  assert.equal(listed.statusCode, 200);
  const accounts = listed.json();
  assert.equal(accounts.length, 6);
  const account = accounts.find((item) => item.platform === "jimeng" && item.accountKey === "account1");
  const updated = await app.inject({
    method: "PATCH",
    url: `/api/projects/${project.id}/platform-accounts/${account.id}`,
    payload: {
      displayName: "即梦主账号",
      points: 952.25,
      membershipExpiresOn: "2027-12-31",
      monthlyPointsResetDay: 9,
      monthlyPointsResetTime: "08:36",
    },
  });
  assert.equal(updated.statusCode, 200);
  assert.deepEqual({
    displayName: updated.json().displayName,
    points: updated.json().points,
    membershipExpiresOn: updated.json().membershipExpiresOn,
    monthlyPointsResetDay: updated.json().monthlyPointsResetDay,
    monthlyPointsResetTime: updated.json().monthlyPointsResetTime,
  }, {
    displayName: "即梦主账号",
    points: 952.25,
    membershipExpiresOn: "2027-12-31",
    monthlyPointsResetDay: 9,
    monthlyPointsResetTime: "08:36",
  });

  const incompleteReset = await app.inject({
    method: "PATCH",
    url: `/api/projects/${project.id}/platform-accounts/${account.id}`,
    payload: { monthlyPointsResetTime: null },
  });
  assert.equal(incompleteReset.statusCode, 409);
  assert.match(incompleteReset.json().error, /同时填写或同时留空/);
});

test("Shot 候选只有下载后可审批，批准原子切换，拒绝保留当前版且幂等", async (t) => {
  const { root, database, project, by } = fixture();
  t.after(() => database.close());
  const shot1 = by(1, 1);
  const shot2 = by(1, 2);
  const base1 = archivedTask(database, { root, projectId: project.id, episodeNumber: 1, scopeId: shot1.scopeId, shotNumber: 1 });
  const base2 = archivedTask(database, { root, projectId: project.id, episodeNumber: 1, scopeId: shot2.scopeId, shotNumber: 2 });
  database.listShotVideoSelections(project.id);

  const key = "revision-idempotency-key-0001";
  const revision = database.createShotVideoRevision({
    projectId: project.id, shot: shot1, baseTaskId: base1.id, instruction: "动作更具体",
    idempotencyKey: key, requestedPlatform: "jimeng", requestedAccountKey: "account1",
  });
  assert.equal(database.createShotVideoRevision({
    projectId: project.id, shot: shot1, baseTaskId: base1.id, instruction: "重复点击",
    idempotencyKey: key, requestedPlatform: "jimeng", requestedAccountKey: "account1",
  }).id, revision.id);
  assert.equal(database.listShotVideoRevisions(project.id).length, 1);
  assert.throws(() => database.approveShotVideoRevision(revision.id), /尚未就绪/);

  const candidate = archivedTask(database, {
    root, projectId: project.id, episodeNumber: 1, scopeId: shot1.scopeId, shotNumber: 1,
    status: "awaiting_review", prompt: "v2 candidate",
  });
  database.updateShotVideoRevision(revision.id, { candidateTaskId: candidate.id, status: "candidate_ready" });
  database.approveShotVideoRevision(revision.id);
  assert.equal(database.listShotVideoSelections(project.id).find((item) => item.shotNumber === 1).taskId, candidate.id);
  assert.equal(database.getTask(candidate.id).status, "approved");
  assert.throws(() => database.approveShotVideoRevision(revision.id), /只有已下载待审批/);

  const rejected = database.createShotVideoRevision({
    projectId: project.id, shot: shot2, baseTaskId: base2.id, instruction: "换一个表演",
    idempotencyKey: "revision-idempotency-key-0002", requestedPlatform: "xiaoyunque", requestedAccountKey: "account1",
  });
  const rejectedCandidate = archivedTask(database, {
    root, projectId: project.id, episodeNumber: 1, scopeId: shot2.scopeId, shotNumber: 2,
    status: "awaiting_review", platform: "xiaoyunque", prompt: "candidate to reject",
  });
  database.updateShotVideoRevision(rejected.id, { candidateTaskId: rejectedCandidate.id, status: "candidate_ready" });
  database.rejectShotVideoRevision(rejected.id);
  assert.equal(database.listShotVideoSelections(project.id).find((item) => item.shotNumber === 2).taskId, base2.id);
  assert.equal(database.getTask(rejectedCandidate.id).status, "failed");
  assert.equal(database.listTasks("WHERE t.project_id = ? AND t.shot_number = 2", [project.id]).length, 2, "拒绝不得盲目复制提示词生成 v3");
});

test("严格归档扫描只精确回填，未知和重复素材进入待关联", async (t) => {
  const { archive, database, project } = fixture();
  t.after(() => database.close());
  const shot4 = insertShot(database, project.id, 1, 4);
  const shot5 = insertShot(database, project.id, 1, 5);
  const task4 = database.createTask({ projectId: project.id, episodeNumber: 1, scopeId: shot4.scopeId, shotNumber: 4, prompt: "four", platform: "jimeng" });
  database.createTask({ projectId: project.id, episodeNumber: 1, scopeId: shot5.scopeId, shotNumber: 5, prompt: "five", platform: "jimeng" });
  const content = Buffer.from("same-archived-content");
  const exact = join(archive, "第1集-shot4-v1.mp4");
  const duplicate = join(archive, "第1集-shot5-v1.mp4");
  const unknown = join(archive, "不知道是谁.mp4");
  writeFileSync(exact, content); writeFileSync(duplicate, content); writeFileSync(unknown, Buffer.from("unknown"));
  assert.deepEqual(parseStrictArchivedVideoName(exact), { episodeNumber: 1, shotNumber: 4, version: 1 });
  assert.equal(parseStrictArchivedVideoName(unknown), null);

  const coordinator = new VideoArchiveIngestCoordinator(database);
  assert.equal((await coordinator.ingestPath(project.id, archive, exact)).status, "registered");
  assert.equal((await coordinator.ingestPath(project.id, archive, exact)).status, "already_registered");
  assert.equal(database.listArtifactsForTask(task4.id).length, 1);
  assert.equal((await coordinator.ingestPath(project.id, archive, unknown)).reason, "STRICT_FILENAME_REQUIRED");
  assert.equal((await coordinator.ingestPath(project.id, archive, duplicate)).reason, "DUPLICATE_CHECKSUM");
  assert.equal(database.pendingVideoAssociationCount(project.id), 2);
});

test("视频接口支持 Range、ETag，并阻断离线、篡改和越权路径", async (t) => {
  const { root, database, project, by } = fixture();
  const shot = by(1, 1);
  const task = archivedTask(database, { root, projectId: project.id, episodeNumber: 1, scopeId: shot.scopeId, shotNumber: 1, content: "0123456789abcdef" });
  t.after(() => database.close());
  const noop = { start() {}, stop() {}, enqueue() {}, async syncEpisode() { return null; } };
  const scheduler = { start() {}, stop() {} };
  const app = await buildApp({
    database, scheduler, adapter: () => ({}),
    shotRevisionCoordinator: noop,
    xiaoyunqueCanvasMirrorCoordinator: noop,
    videoArchiveIngestCoordinator: noop,
  });
  t.after(() => app.close());
  const partial = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/video`, headers: { range: "bytes=2-5" } });
  assert.equal(partial.statusCode, 206);
  assert.equal(partial.headers["content-range"], "bytes 2-5/16");
  assert.equal(partial.rawPayload.toString(), "2345");
  assert.equal(partial.headers["accept-ranges"], "bytes");
  const cached = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/video`, headers: { "if-none-match": partial.headers.etag } });
  assert.equal(cached.statusCode, 304);
  const invalid = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/video`, headers: { range: "bytes=999-1000" } });
  assert.equal(invalid.statusCode, 416);

  writeFileSync(task.outputPath, Buffer.from("changed"));
  assert.throws(() => resolveTaskVideo(database, task.id), /归档回执不一致/);
  const outside = join(tmpdir(), `outside-${randomUUID()}.mp4`);
  writeFileSync(outside, Buffer.from("outside"));
  const outsideTask = database.createTask({ projectId: project.id, episodeNumber: 1, scopeId: shot.scopeId, shotNumber: 1, prompt: "outside", platform: "jimeng" });
  database.updateTask(outsideTask.id, { status: "approved", outputPath: outside, assignedPlatform: "jimeng" });
  database.addArtifact(outsideTask.id, outside, 7, checksum("outside"));
  assert.throws(() => resolveTaskVideo(database, outsideTask.id), /越出项目授权目录/);
});
