import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { createControlEnvelope } from "../scripts/lib/control-envelope.mjs";

const controlSigningSecret = "dramaflow-control-center-test-signing-secret-minimum-32-bytes";
const controlBaseToken = "test-enterprise-control-base";
process.env.DRAMAFLOW_CONTROL_SIGNING_SECRET = controlSigningSecret;

const { DramaDatabase } = await import("../build-local/server/database.js");
const {
  ControlCenter,
  classifyIncident,
  normalizeFailureMessage,
} = await import("../build-local/server/control-center.js");
const {
  createAssetTransferPackage,
  inspectAssetTransferPackage,
  installAssetTransferPackage,
} = await import("../build-local/server/asset-transfer.js");
const { Scheduler } = await import("../build-local/server/scheduler.js");
const { ContentSafetyPreflight } = await import("../build-local/server/content-safety-preflight.js");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-control-"));
  const database = new DramaDatabase(join(root, "control.sqlite"));
  database.setSetting("larkBaseToken", controlBaseToken);
  const control = new ControlCenter(database);
  return { root, database, control };
}

const capabilities = (platforms = ["jimeng", "xiaoyunque"]) => ({
  platforms,
  cliBackends: platforms,
  maxConcurrency: { jimeng: 24, xiaoyunque: 10 },
});

test("control commands are idempotent and only the current leader epoch can route", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  control.registerHost({ id: "home", name: "家中", role: "home", capabilities: capabilities() });
  control.registerHost({ id: "office", name: "公司", role: "office", capabilities: capabilities() });
  const leader = control.acquireLeader("home", 90);
  assert.equal(leader.acquired, true);
  const first = control.createCommand({
    idempotencyKey: "lark:om_duplicate_message",
    requestedBy: "owner",
    action: "pause_batches",
  });
  const duplicate = control.createCommand({
    idempotencyKey: "lark:om_duplicate_message",
    requestedBy: "owner",
    action: "pause_batches",
  });
  assert.equal(first.created, true);
  assert.equal(duplicate.created, false);
  assert.equal(first.command.id, duplicate.command.id);
  const routed = control.routeCommand(first.command.id, "home", leader.epoch);
  assert.equal(routed.assignedHostId, "home");

  const takeoverApproval = control.requestApproval({
    action: "takeover_leader",
    requestedBy: "owner",
    reason: "家中主机离线",
  });
  control.decideApproval(takeoverApproval.id, { approved: true, decidedBy: "owner" });
  const takeover = control.takeoverLeader({ hostId: "office", expectedEpoch: leader.epoch, approvedBy: "owner" });
  assert.equal(takeover.epoch, leader.epoch + 1);

  const next = control.createCommand({
    idempotencyKey: "local:after-takeover",
    requestedBy: "owner",
    action: "pause_batches",
  }).command;
  assert.throws(() => control.routeCommand(next.id, "home", leader.epoch), /不是有效Leader/);
});

test("account affinity wins over load balancing and paid commands require approval", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  control.registerHost({ id: "home", name: "家中", role: "home", capabilities: capabilities(), activeLoad: 0 });
  control.registerHost({ id: "office", name: "公司", role: "office", capabilities: capabilities(), activeLoad: 9 });
  control.bindAccount({ hostId: "office", platform: "xiaoyunque", accountId: "account1", label: "公司小云雀" });
  const leader = control.acquireLeader("home", 90);
  const command = control.createCommand({
    idempotencyKey: "lark:paid-generation",
    requestedBy: "owner",
    action: "submit_generation",
    platform: "xiaoyunque",
    accountId: "account1",
    episodeNumbers: [21, 22],
  }).command;
  assert.equal(command.status, "awaiting_approval");
  const approval = control.listApprovals("pending").find((item) => item.commandId === command.id);
  assert.ok(approval);
  control.decideApproval(approval.id, { approved: true, decidedBy: "owner" });
  const routed = control.routeCommand(command.id, "home", leader.epoch);
  assert.equal(routed.assignedHostId, "office");
});

test("callers cannot downgrade mandatory approval locally or through a signed remote assignment", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  const local = control.createCommand({
    idempotencyKey: "local:approval-cannot-be-downgraded",
    requestedBy: "owner",
    action: "submit_generation",
    risk: "paid",
    requiresApproval: false,
  }).command;
  assert.equal(local.requiresApproval, true);
  assert.equal(local.status, "awaiting_approval");

  control.registerHost({ id: "office", name: "公司", role: "office", capabilities: capabilities() });
  control.observeLeaderEpoch(3);
  const remote = {
    id: "82e0ec3a-aa61-481f-9b5c-b8907f6987ef",
    idempotencyKey: "lark-base:approval-downgrade",
    requestedBy: "owner",
    action: "submit_generation",
    risk: "paid",
    assignedHostId: "office",
    leaderEpoch: 3,
    requiresApproval: false,
    approvalEvidence: null,
    payload: {},
  };
  const assignmentEnvelope = createControlEnvelope({
    kind: "assignment",
    body: {
      baseToken: controlBaseToken,
      commandId: remote.id,
      requestedBy: remote.requestedBy,
      action: remote.action,
      risk: remote.risk,
      projectId: null,
      episodeNumbers: [],
      taskIds: [],
      platform: null,
      accountId: null,
      requestedHostId: null,
      assignedHostId: remote.assignedHostId,
      leaderEpoch: remote.leaderEpoch,
      requiresApproval: false,
      payload: {},
      approvalEvidence: null,
    },
    secret: controlSigningSecret,
    ttlMs: 5 * 60_000,
  });
  assert.throws(
    () => control.importAssignedCommand({ ...remote, assignmentEnvelope }),
    /绕过片场引擎的强制审批策略/,
  );
});

test("leader imports only signed remote host heartbeats and preserves the signed heartbeat time", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  control.registerHost({ id: "home", name: "家中", role: "home", capabilities: capabilities() });
  const leader = control.acquireLeader("home", 90);
  const body = {
    baseToken: controlBaseToken,
    hostId: "office",
    name: "公司",
    role: "office",
    status: "online",
    capabilities: capabilities(["xiaoyunque"]),
    activeLoad: 2,
    leaderEpoch: leader.epoch,
    heartbeatAt: new Date().toISOString(),
  };
  const heartbeatEnvelope = createControlEnvelope({
    kind: "host_heartbeat",
    body,
    secret: controlSigningSecret,
    issuedAt: body.heartbeatAt,
    ttlMs: 2 * 60_000,
  });
  assert.throws(() => control.importRemoteHostHeartbeat({
    ...body,
    heartbeatEnvelope: { ...heartbeatEnvelope, signature: "0".repeat(64) },
  }), /签名无效/);
  const imported = control.importRemoteHostHeartbeat({ ...body, heartbeatEnvelope });
  assert.equal(imported.id, "office");
  assert.equal(imported.activeLoad, 2);
  assert.equal(imported.lastHeartbeatAt, body.heartbeatAt);
  assert.deepEqual(imported.capabilities.platforms, ["xiaoyunque"]);
});

test("leader safely reconciles a remote worker result through the shared command ledger", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  control.registerHost({ id: "home", name: "家中", role: "home", capabilities: capabilities() });
  control.registerHost({ id: "office", name: "公司", role: "office", capabilities: capabilities() });
  control.bindAccount({ hostId: "office", platform: "xiaoyunque", accountId: "account1" });
  const leader = control.acquireLeader("home", 90);
  const command = control.createCommand({
    idempotencyKey: "remote:result",
    requestedBy: "owner",
    action: "submit_generation",
    platform: "xiaoyunque",
    accountId: "account1",
  }).command;
  const approval = control.listApprovals("pending").find((item) => item.commandId === command.id);
  control.decideApproval(approval.id, { approved: true, decidedBy: "owner" });
  const assigned = control.routeCommand(command.id, "home", leader.epoch);
  const approvalEvidence = assigned.result;
  const assignmentBody = {
    baseToken: controlBaseToken,
    commandId: assigned.id,
    requestedBy: assigned.requestedBy,
    action: assigned.action,
    risk: assigned.risk,
    projectId: assigned.projectId,
    episodeNumbers: assigned.episodeNumbers,
    taskIds: assigned.taskIds,
    platform: assigned.platform,
    accountId: assigned.accountId,
    requestedHostId: assigned.requestedHostId,
    assignedHostId: assigned.assignedHostId,
    leaderEpoch: assigned.leaderEpoch,
    requiresApproval: assigned.requiresApproval,
    payload: assigned.payload,
    approvalEvidence,
  };
  const assignmentEnvelope = createControlEnvelope({
    kind: "assignment", body: assignmentBody, secret: controlSigningSecret, ttlMs: 5 * 60_000,
  });
  const result = { output: "worker-result" };
  const resultBody = {
    baseToken: controlBaseToken,
    assignmentBodySha256: assignmentEnvelope.bodySha256,
    commandId: assigned.id,
    assignedHostId: "office",
    leaderEpoch: leader.epoch,
    status: "completed",
    result,
    errorMessage: null,
  };
  const resultEnvelope = createControlEnvelope({
    kind: "result", body: resultBody, secret: controlSigningSecret, ttlMs: 60_000,
  });
  const completed = control.reconcileRemoteCommand({
    commandId: assigned.id,
    assignedHostId: "office",
    leaderEpoch: leader.epoch,
    status: "completed",
    result,
    approvalEvidence,
    assignmentEnvelope,
    resultEnvelope,
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.result.output, "worker-result");
  assert.throws(() => control.reconcileRemoteCommand({
    commandId: assigned.id,
    assignedHostId: "office",
    leaderEpoch: leader.epoch + 1,
    status: "completed",
    approvalEvidence,
    assignmentEnvelope,
    resultEnvelope,
  }), /Leader世代不匹配/);
});

test("an assigned backup host can take over only with propagated approval evidence", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  control.registerHost({ id: "office", name: "公司", role: "office", capabilities: capabilities() });
  control.observeLeaderEpoch(4);
  const approvalEvidence = {
    approvalId: "33af559e-eeb0-4147-8569-17a1816ff938",
    approved: true,
    decidedBy: "owner",
  };
  const remoteAssignment = {
    id: "ec60ebd3-6c27-4a34-a2a0-9fca45f73079",
    idempotencyKey: "lark-base:remote-takeover",
    requestedBy: "owner",
    action: "takeover_leader",
    risk: "high",
    assignedHostId: "office",
    leaderEpoch: 4,
    requiresApproval: true,
    approvalEvidence,
    payload: {},
  };
  const assignmentEnvelope = createControlEnvelope({
    kind: "assignment",
    body: {
      baseToken: controlBaseToken,
      commandId: remoteAssignment.id,
      requestedBy: remoteAssignment.requestedBy,
      action: remoteAssignment.action,
      risk: remoteAssignment.risk,
      projectId: null,
      episodeNumbers: [],
      taskIds: [],
      platform: null,
      accountId: null,
      requestedHostId: null,
      assignedHostId: remoteAssignment.assignedHostId,
      leaderEpoch: remoteAssignment.leaderEpoch,
      requiresApproval: remoteAssignment.requiresApproval,
      payload: remoteAssignment.payload,
      approvalEvidence,
    },
    secret: controlSigningSecret,
    ttlMs: 5 * 60_000,
  });
  assert.throws(() => control.importAssignedCommand({
    ...remoteAssignment,
    assignmentEnvelope: { ...assignmentEnvelope, signature: "0".repeat(64) },
  }), /签名无效/);
  const imported = control.importAssignedCommand({ ...remoteAssignment, assignmentEnvelope });
  assert.equal(imported.command.status, "assigned");
  const result = control.takeoverFromAssignedCommand({
    commandId: imported.command.id,
    hostId: "office",
    approvedBy: "owner",
    approvalId: "33af559e-eeb0-4147-8569-17a1816ff938",
  });
  assert.equal(result.leader.epoch, 5);
  assert.equal(result.command.status, "completed");
  const replay = {
    ...remoteAssignment,
    id: "2241ee6a-d26c-443f-8b27-f52ca878bed4",
    idempotencyKey: "lark-base:remote-takeover-replayed-approval",
    leaderEpoch: result.leader.epoch,
  };
  const replayEnvelope = createControlEnvelope({
    kind: "assignment",
    body: {
      baseToken: controlBaseToken,
      commandId: replay.id,
      requestedBy: replay.requestedBy,
      action: replay.action,
      risk: replay.risk,
      projectId: null,
      episodeNumbers: [],
      taskIds: [],
      platform: null,
      accountId: null,
      requestedHostId: null,
      assignedHostId: replay.assignedHostId,
      leaderEpoch: replay.leaderEpoch,
      requiresApproval: replay.requiresApproval,
      payload: replay.payload,
      approvalEvidence,
    },
    secret: controlSigningSecret,
    ttlMs: 5 * 60_000,
  });
  const replayed = control.importAssignedCommand({ ...replay, assignmentEnvelope: replayEnvelope });
  assert.throws(() => control.takeoverFromAssignedCommand({
    commandId: replayed.command.id,
    hostId: "office",
    approvedBy: "owner",
    approvalId: approvalEvidence.approvalId,
  }), /已经被消费/);
  assert.throws(() => control.takeoverFromAssignedCommand({
    commandId: imported.command.id,
    hostId: "office",
    approvedBy: "owner",
    approvalId: "00000000-0000-4000-8000-000000000000",
  }), /不存在或没有分配/);
});

test("a repeated failure fingerprint is quarantined before a third blind attempt", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  const first = control.recordIncident({
    projectId: "project",
    taskId: "task-a",
    platform: "jimeng",
    stage: "generating",
    errorCode: "REJECTED",
    message: "提示词包含违禁词，15 秒后失败 /Volumes/Six/a.png",
  });
  const second = control.recordIncident({
    projectId: "project",
    taskId: "task-a",
    platform: "jimeng",
    stage: "generating",
    errorCode: "REJECTED",
    message: "提示词包含违禁词，30 秒后失败 /Volumes/Six/b.png",
  });
  assert.equal(first.occurrenceCount, 1);
  assert.equal(second.occurrenceCount, 2);
  assert.equal(second.quarantined, true);
  assert.equal(second.status, "diagnosing");
  const job = control.listDiagnosisJobs("queued")[0];
  assert.equal(job.incidentId, second.id);
  control.claimDiagnosisJob(second.id, "codex:test", 300);
  control.completeDiagnosisJob(second.id, "codex:test", {
    summary: "提示词规则命中，需要人工批准修复候选",
    requiresApproval: true,
  });
  assert.equal(control.listDiagnosisJobs("completed").length, 1);
  assert.equal(control.getIncident(second.id).status, "awaiting_approval");
  assert.equal(classifyIncident("REJECTED", "音频包含违禁语音"), "audio_compliance");
  assert.equal(normalizeFailureMessage("等待 15 秒 /Volumes/Six/x.png"), normalizeFailureMessage("等待 30 秒 /Volumes/Six/y.png"));
});

test("asset transfer packages verify every checksum and never overwrite different files", async (t) => {
  const { root, database, control } = await fixture();
  t.after(() => database.close());
  const source = join(root, "source");
  const target = join(root, "target");
  await mkdir(source, { recursive: true });
  const assetPath = join(source, "角色母版.png");
  const bytes = Buffer.from("valid-image-fixture");
  await writeFile(assetPath, bytes);
  const checksum = createHash("sha256").update(bytes).digest("hex");
  control.registerAssetReplica({
    assetId: "character:hero",
    checksum,
    hostId: "home",
    localPath: assetPath,
    kind: "character",
  });
  const transfer = createAssetTransferPackage(control, {
    sourceHostId: "home",
    targetHostId: "office",
    assetIds: ["character:hero"],
  });
  const inspection = inspectAssetTransferPackage(control, transfer.id);
  assert.equal(inspection.manifest.items.length, 1);
  const installed = installAssetTransferPackage(control, {
    transferId: transfer.id,
    targetHostId: "office",
    targetRoot: target,
  });
  assert.equal(installed.installed.length, 1);
  assert.deepEqual(await readFile(installed.installed[0].path), bytes);
  assert.equal(control.listAssetReplicas({ assetId: "character:hero", hostId: "office" })[0].checksum, checksum);
  await writeFile(installed.installed[0].path, "different");
  assert.throws(
    () => installAssetTransferPackage(control, {
      transferId: transfer.id,
      targetHostId: "office",
      targetRoot: target,
    }),
    /禁止覆盖/,
  );
});

test("natural-language Lark commands resolve project, episode range, platform and host", async (t) => {
  const { root, database, control } = await fixture();
  t.after(() => database.close());
  const project = database.createProject("项目A", join(root, "project-a"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const result = control.parseNaturalLanguage({
    text: "把项目A第21-25集发到公司电脑的小云雀账号1",
    messageId: "om_natural_command",
    requestedBy: "owner",
  });
  assert.equal(result.command.projectId, project.id);
  assert.deepEqual(result.command.episodeNumbers, [21, 22, 23, 24, 25]);
  assert.equal(result.command.platform, "xiaoyunque");
  assert.equal(result.command.accountId, "account1");
  assert.equal(result.command.requestedHostId, "office");
  assert.equal(result.command.status, "awaiting_approval");

  const overseasRoot = join(root, "overseas-project");
  await mkdir(overseasRoot, { recursive: true });
  await writeFile(join(overseasRoot, "README.md"), [
    "# My Long-Lost First Love Is My Body Double",
    "中文项目名：**《失踪十年的初恋成了我的替身》**",
    "精品短名：**Her Body Double**",
    "项目代号：`LLFLBD`",
  ].join("\n"));
  const overseas = database.createProject("My Long-Lost First Love Is My Body Double", overseasRoot);
  ensureFixtureDirectory(overseas.rootPath, { recursive: true });
  const aliasResult = control.parseNaturalLanguage({
    text: "暂停LLFLBD所有即梦任务",
    messageId: "om_project_alias_command",
    requestedBy: "owner",
  });
  assert.equal(aliasResult.command.projectId, overseas.id);
  assert.equal(aliasResult.command.action, "pause_batches");

  const genericResult = control.parseNaturalLanguage({
    text: "暂停海外剧所有任务",
    messageId: "om_overseas_alias_command",
    requestedBy: "owner",
  });
  assert.equal(genericResult.command.projectId, overseas.id);

  const assetResult = control.parseNaturalLanguage({
    text: "生成海外剧项目资产图",
    messageId: "om_overseas_project_assets",
    requestedBy: "owner",
  });
  assert.equal(assetResult.command.projectId, overseas.id);
  assert.equal(assetResult.command.action, "generate_project_assets");
  assert.equal(assetResult.command.status, "awaiting_approval");
  assert.equal(assetResult.command.requiresApproval, true);
  assert.equal(assetResult.command.payload.projectMatches[0].matchedAlias, "海外剧");
});

test("asset incident source events are idempotent and retain affected assets", async (t) => {
  const { root, database, control } = await fixture();
  t.after(() => database.close());
  const project = database.createProject("资产故障", join(root, "assets"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const first = control.recordIncident({
    idempotencyKey: "asset-slot:slot-a:2026-08-22T00:00:00Z",
    projectId: project.id,
    stage: "project_asset_generation",
    errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT",
    message: "Codex 图像生成超过 15 分钟，已停止",
    evidence: { assetId: "dramaflow:asset-a" },
  });
  const duplicate = control.recordIncident({
    idempotencyKey: "asset-slot:slot-a:2026-08-22T00:00:00Z",
    projectId: project.id,
    stage: "project_asset_generation",
    errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT",
    message: "Codex 图像生成超过 15 分钟，已停止",
    evidence: { assetId: "dramaflow:asset-a" },
  });
  assert.equal(duplicate.id, first.id);
  assert.equal(duplicate.occurrenceCount, 1);
  const second = control.recordIncident({
    idempotencyKey: "asset-slot:slot-b:2026-08-22T00:00:01Z",
    projectId: project.id,
    stage: "project_asset_generation",
    errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT",
    message: "Codex 图像生成超过 15 分钟，已停止",
    evidence: { assetId: "dramaflow:asset-b" },
  });
  assert.equal(second.occurrenceCount, 2);
  assert.equal(second.quarantined, true);
  assert.deepEqual(second.evidence.assetIds.sort(), ["dramaflow:asset-a", "dramaflow:asset-b"]);

  control.claimDiagnosisJob(second.id, "codex:test", 300);
  control.completeDiagnosisJob(second.id, "codex:test", {
    summary: "修复候选",
    repairCandidates: [{ title: "检查网络", action: "切换稳定网络后复检" }],
    requiresApproval: true,
  });
  const approval = control.listApprovals("pending").find((item) => item.incidentId === second.id);
  assert.ok(approval);
  const decision = control.decideApproval(approval.id, { approved: true, decidedBy: "owner" });
  assert.equal(decision.status, "approved");
  const approvedIncident = control.getIncident(second.id);
  assert.equal(approvedIncident.status, "diagnosing");
  assert.equal(approvedIncident.quarantined, true);
  assert.equal(approvedIncident.diagnosis.summary, "修复候选");
  assert.equal(
    control.listCommands().some((command) =>
      command.action === "retry_project_assets" && command.payload.incidentId === second.id),
    false,
  );
  assert.equal(control.listProgress("project_asset", approvedIncident.assetId, 1)[0].kind, "awaiting_review");
  const verification = control.createIncidentRepairVerification(second.id, {
    approvalId: approval.id,
    verifiedBy: "owner",
    method: "network_preflight",
    evidence: { checks: ["网络连通性通过", "Codex CLI参数冒烟测试通过"] },
  });
  assert.equal(verification.incidentId, second.id);
  assert.equal(verification.consumedByCommandId, null);
  assert.equal(control.getIncident(second.id).quarantined, true);
  assert.equal(control.validateIncidentRepairVerification(second.id, verification.id).id, verification.id);
  control.resolveIncident(second.id, { resolvedBy: "owner", reason: "测试复检通过" });
  assert.throws(
    () => control.retryDiagnosisJob(second.id, "owner"),
    /仍处于隔离|重新打开/,
  );
  assert.equal(control.getIncident(second.id).status, "resolved");
  const recurrence = control.recordIncident({
    idempotencyKey: "asset-slot:slot-c:2026-08-22T00:00:02Z",
    projectId: project.id,
    stage: "project_asset_generation",
    errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT",
    message: "Codex 图像生成超过 15 分钟，已停止",
    evidence: { assetId: "dramaflow:asset-a" },
  });
  assert.equal(recurrence.status, "diagnosing");
  assert.throws(
    () => control.validateIncidentRepairVerification(second.id, verification.id),
    /失效|当前故障轮次/,
  );
});

test("cancelled paid commands cannot be revived by stale approval cards", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  const command = control.createCommand({
    idempotencyKey: "approval:cancelled-command",
    requestedBy: "owner",
    action: "generate_project_assets",
    projectId: "project",
  }).command;
  const approval = control.listApprovals("pending").find((item) => item.commandId === command.id);
  assert.ok(approval);
  control.cancelCommand(command.id, "owner");
  assert.equal(control.getCommand(command.id).status, "cancelled");
  assert.equal(control.getApproval(approval.id).status, "rejected");
  assert.throws(
    () => control.decideApproval(approval.id, { approved: true, decidedBy: "owner" }),
    /已处理|不再等待/,
  );
  assert.equal(control.getCommand(command.id).status, "cancelled");
});

test("a failed diagnosis stays failed on later occurrences", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  const input = (key) => ({
    idempotencyKey: key,
    projectId: "project",
    assetId: "dramaflow:asset",
    stage: "project_asset_generation",
    errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT",
    message: "Codex 图像生成超过 15 分钟，已停止",
  });
  control.recordIncident(input("attempt:1"));
  const quarantined = control.recordIncident(input("attempt:2"));
  control.claimDiagnosisJob(quarantined.id, "codex:test", 300);
  control.failDiagnosisJob(quarantined.id, "codex:test", "诊断网络失败");
  control.claimDiagnosisJob(quarantined.id, "codex:test", 300);
  control.failDiagnosisJob(quarantined.id, "codex:test", "诊断仍失败");
  assert.equal(control.getIncident(quarantined.id).status, "diagnosis_failed");
  const third = control.recordIncident(input("attempt:3"));
  assert.equal(third.occurrenceCount, 3);
  assert.equal(third.status, "diagnosis_failed");
  assert.equal(control.listDiagnosisJobs("failed")[0].incidentId, quarantined.id);
});

test("diagnosis retries archive stale executor failures and rejected repairs can be re-diagnosed", async (t) => {
  const { database, control } = await fixture();
  t.after(() => database.close());
  const input = (key) => ({
    idempotencyKey: key,
    projectId: "project",
    assetId: "dramaflow:asset-retry",
    stage: "project_asset_generation",
    errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT",
    message: "Codex 图像生成超过 15 分钟，已停止",
  });
  control.recordIncident(input("retry-diagnosis:1"));
  const incident = control.recordIncident(input("retry-diagnosis:2"));
  control.claimDiagnosisJob(incident.id, "codex:test", 300);
  control.failDiagnosisJob(incident.id, "codex:test", "旧CLI参数失败");
  control.claimDiagnosisJob(incident.id, "codex:test", 300);
  control.failDiagnosisJob(incident.id, "codex:test", "旧CLI参数仍失败");
  assert.ok(control.getIncident(incident.id).evidence.diagnosisFailure);

  control.retryDiagnosisJob(incident.id, "owner");
  const queued = control.listDiagnosisJobs("queued").find((item) => item.incidentId === incident.id);
  assert.equal(queued.incident.evidence.diagnosisFailure, undefined);
  assert.equal(queued.incident.evidence.diagnosisFailureHistory, undefined);
  assert.equal(control.getIncident(incident.id).evidence.diagnosisFailureHistory.length, 1);
  control.claimDiagnosisJob(incident.id, "codex:test", 300);
  control.completeDiagnosisJob(incident.id, "codex:test", {
    summary: "只读检查可以自动完成",
    repairCandidates: [{ title: "核对迟到产物", action: "只读核对" }],
    requiresApproval: false,
  });
  assert.equal(control.getIncident(incident.id).status, "awaiting_approval");
  assert.equal(control.getIncident(incident.id).diagnosis.requiresApproval, true);
  const approval = control.listApprovals("pending").find((item) => item.incidentId === incident.id);
  assert.ok(approval);

  control.decideApproval(approval.id, {
    approved: false,
    decidedBy: "owner",
    reason: "证据不足，请重新诊断",
  });
  assert.equal(control.getIncident(incident.id).status, "diagnosis_failed");
  const requeued = control.retryDiagnosisJob(incident.id, "owner");
  assert.equal(requeued.status, "queued");
  assert.equal(control.getIncident(incident.id).status, "diagnosing");
  assert.equal(control.getIncident(incident.id).diagnosis, null);
});

test("scheduler stops a second identical safe download failure and links it to an incident", async (t) => {
  const { root, database, control } = await fixture();
  t.after(() => database.close());
  const project = database.createProject("重复故障", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  await mkdir(project.rootPath, { recursive: true });
  const primary = join(project.rootPath, "primary.png");
  await writeFile(primary, "fixture");
  const task = database.createTask({
    projectId: project.id,
    episodeNumber: 1,
    shotNumber: 1,
    prompt: "测试提示词",
    platform: "jimeng",
    primaryReference: primary,
  });
  const batch = database.createBatch(project.id, "重复失败", [task.id]);
  database.setBatchStatus(batch.id, "running");
  let submissions = 0;
  const adapter = {
    platform: "jimeng",
    async openLogin() {},
    async inspectCapacity() { return { platform: "jimeng", status: "ready", maxConcurrency: 1, activeCount: 0, lastCheckedAt: new Date().toISOString(), message: null }; },
    async auditSubmission() { return { passed: true, checks: [], promptHash: "hash", screenshotPath: null }; },
    async submit() { submissions++; return { remoteId: "remote-once", remoteUrl: "https://example.invalid/task" }; },
    async poll() { return { state: "ready" }; },
    async download() { throw new Error("下载连接在 15 秒后中断"); },
    async captureFailure() {},
  };
  const scheduler = new Scheduler(database, () => adapter, control);
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(database.getTask(task.id).status, "retry_wait");
  database.updateTask(task.id, { nextRetryAt: new Date(0).toISOString() });
  await scheduler.tick();
  await scheduler.tick();
  const failed = database.getTask(task.id);
  assert.equal(failed.status, "blocked");
  assert.equal(failed.remoteId, "remote-once");
  assert.equal(submissions, 1);
  assert.match(failed.errorMessage, /停止盲目重试/);
  const incidents = control.listIncidents();
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].occurrenceCount, 2);
  assert.equal(incidents[0].quarantined, true);
});

test("content preflight scans configured terms, image identity and audio transcript", async (t) => {
  const { root, database } = await fixture();
  t.after(() => database.close());
  database.setSetting("contentSafetyRestrictedTerms", ["测试禁词"]);
  const preflight = new ContentSafetyPreflight(database);
  assert.equal(preflight.scanText("正常提示词").status, "passed");
  assert.equal(preflight.scanText("这里有测试禁词").status, "blocked");

  const imagePath = join(root, "one.png");
  await writeFile(imagePath, Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ));
  const image = preflight.scanImage(imagePath);
  assert.equal(image.status, "passed");
  assert.equal(image.metadata.width, 1);
  assert.match(image.checksum, /^[a-f0-9]{64}$/);

  const audioPath = join(root, "silence.wav");
  const wav = Buffer.alloc(44 + 16_000 * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVE", 8);
  wav.write("fmt ", 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  await writeFile(audioPath, wav);
  const audio = await preflight.scanAudio(audioPath, "这里有测试禁词");
  assert.equal(audio.status, "blocked");
  assert.equal(audio.findings.some((item) => item.code === "RESTRICTED_TERM"), true);
});
