import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalJson,
  createControlEnvelope,
  verifyControlEnvelope,
} from "../scripts/lib/control-envelope.mjs";
import {
  canonicalControlJson,
  verifyControlEnvelope as verifyCoreControlEnvelope,
} from "../build-local/server/control-envelope.js";

const secret = "dramaflow-test-control-signing-secret-32-bytes-minimum";
process.env.DRAMAFLOW_CONTROL_SIGNING_SECRET = secret;

test("control envelopes use deterministic canonical JSON and reject field tampering", () => {
  const issuedAt = "2026-08-22T12:00:00.000Z";
  const body = {
    commandId: "2b626240-b7b8-4423-8b4f-cf905507e904",
    assignedHostId: "office",
    leaderEpoch: 7,
    payload: { provider: "codex", variantIds: ["asset-b", "asset-a"] },
  };
  assert.equal(
    canonicalJson({ z: 1, "字段": 3, nested: { b: 2, A: 4, a: 1 }, a: 2 }),
    canonicalJson({ a: 2, nested: { a: 1, A: 4, b: 2 }, "字段": 3, z: 1 }),
  );
  assert.equal(
    canonicalControlJson({ z: 1, "字段": 3, nested: { b: 2, A: 4, a: 1 }, a: 2 }),
    canonicalJson({ z: 1, "字段": 3, nested: { b: 2, A: 4, a: 1 }, a: 2 }),
  );
  const envelope = createControlEnvelope({
    kind: "assignment",
    body,
    secret,
    issuedAt,
    ttlMs: 60_000,
  });
  assert.equal(verifyControlEnvelope({
    kind: "assignment",
    body,
    envelope,
    secret,
    now: Date.parse(issuedAt) + 30_000,
  }).ok, true);
  assert.equal(verifyCoreControlEnvelope({
    kind: "assignment",
    body,
    envelope,
    now: Date.parse(issuedAt) + 30_000,
  }).bodySha256, envelope.bodySha256);
  assert.equal(verifyControlEnvelope({
    kind: "assignment",
    body: { ...body, assignedHostId: "home" },
    envelope,
    secret,
    now: Date.parse(issuedAt) + 30_000,
  }).ok, false);
});

test("control envelopes enforce kind-specific TTL and future-clock bounds", () => {
  const issuedAt = "2026-08-22T12:00:00.000Z";
  assert.throws(() => createControlEnvelope({
    kind: "assignment",
    body: { commandId: "ttl-too-long" },
    secret,
    issuedAt,
    ttlMs: 5 * 60_000 + 1,
  }), /有效期超出/);

  const futureEnvelope = createControlEnvelope({
    kind: "assignment",
    body: { commandId: "future-clock" },
    secret,
    issuedAt: new Date(Date.parse(issuedAt) + 120_001).toISOString(),
    ttlMs: 30_000,
  });
  assert.match(verifyControlEnvelope({
    kind: "assignment",
    body: { commandId: "future-clock" },
    envelope: futureEnvelope,
    secret,
    now: Date.parse(issuedAt),
  }).error, /超前/);

  const maximumResultEnvelope = createControlEnvelope({
    kind: "result",
    body: { commandId: "seven-day-result" },
    secret,
    issuedAt,
  });
  assert.equal(
    Date.parse(maximumResultEnvelope.expiresAt) - Date.parse(maximumResultEnvelope.issuedAt),
    7 * 24 * 60 * 60_000,
  );
});

test("signed host heartbeats bind routing capabilities and expire within two minutes", () => {
  const issuedAt = "2026-08-22T12:00:00.000Z";
  const body = {
    baseToken: "enterprise-base-token",
    hostId: "office",
    name: "Office Mac · office",
    role: "office",
    status: "online",
    capabilities: {
      platforms: ["xiaoyunque"],
      cliBackends: ["xiaoyunque"],
      maxConcurrency: { xiaoyunque: 10 },
    },
    activeLoad: 2,
    leaderEpoch: 8,
    heartbeatAt: issuedAt,
  };
  const envelope = createControlEnvelope({
    kind: "host_heartbeat",
    body,
    secret,
    issuedAt,
    ttlMs: 120_000,
  });
  assert.equal(verifyControlEnvelope({
    kind: "host_heartbeat",
    body,
    envelope,
    secret,
    now: Date.parse(issuedAt) + 60_000,
  }).ok, true);
  for (const tampered of [
    { ...body, hostId: "home" },
    { ...body, activeLoad: 0 },
    { ...body, capabilities: { ...body.capabilities, platforms: ["jimeng"] } },
    { ...body, heartbeatAt: new Date(Date.parse(issuedAt) + 1_000).toISOString() },
  ]) {
    assert.equal(verifyControlEnvelope({
      kind: "host_heartbeat",
      body: tampered,
      envelope,
      secret,
      now: Date.parse(issuedAt) + 60_000,
    }).ok, false);
  }
  assert.throws(() => createControlEnvelope({
    kind: "host_heartbeat",
    body,
    secret,
    issuedAt,
    ttlMs: 120_001,
  }), /有效期超出/);
});

test("control envelopes reject expiry, wrong keys, and replay into another Base", () => {
  const issuedAt = "2026-08-22T12:00:00.000Z";
  const body = {
    baseIdentity: "enterprise-base-a",
    commandId: "ddfcb218-6a8f-4bb4-bf80-05c597cff1d1",
    leaderEpoch: 3,
  };
  const envelope = createControlEnvelope({
    kind: "assignment",
    body,
    secret,
    issuedAt,
    ttlMs: 60_000,
  });
  assert.match(verifyControlEnvelope({
    kind: "assignment",
    body,
    envelope,
    secret,
    now: Date.parse(issuedAt) + 60_001,
  }).error, /过期/);
  assert.equal(verifyControlEnvelope({
    kind: "assignment",
    body,
    envelope,
    secret,
    now: Date.parse(issuedAt) + 60_001,
    allowExpired: true,
  }).ok, true);
  assert.equal(verifyControlEnvelope({
    kind: "assignment",
    body,
    envelope,
    secret: `${secret}-different`,
    now: Date.parse(issuedAt) + 30_000,
  }).ok, false);
  assert.equal(verifyControlEnvelope({
    kind: "assignment",
    body: { ...body, baseIdentity: "enterprise-base-b" },
    envelope,
    secret,
    now: Date.parse(issuedAt) + 30_000,
  }).ok, false);
});

test("worker result envelopes bind the immutable assignment digest", () => {
  const issuedAt = "2026-08-22T12:00:00.000Z";
  const assignmentBody = {
    commandId: "2f14a69f-e095-4806-be62-718059a9eb6f",
    assignedHostId: "office",
    leaderEpoch: 4,
    approvalEvidence: { approvalId: "approval-1", approved: true },
  };
  const assignmentEnvelope = createControlEnvelope({
    kind: "assignment",
    body: assignmentBody,
    secret,
    issuedAt,
    ttlMs: 60_000,
  });
  const resultBody = {
    commandId: assignmentBody.commandId,
    assignedHostId: "office",
    leaderEpoch: 4,
    assignmentBodySha256: assignmentEnvelope.bodySha256,
    status: "completed",
    result: { outputPath: "/safe/output.mp4" },
    errorMessage: null,
  };
  const resultEnvelope = createControlEnvelope({
    kind: "result",
    body: resultBody,
    secret,
    issuedAt,
    ttlMs: 60_000,
  });
  assert.equal(verifyControlEnvelope({
    kind: "result",
    body: resultBody,
    envelope: resultEnvelope,
    secret,
    now: Date.parse(issuedAt) + 30_000,
  }).ok, true);
  assert.equal(verifyControlEnvelope({
    kind: "result",
    body: { ...resultBody, result: { outputPath: "/forged/output.mp4" } },
    envelope: resultEnvelope,
    secret,
    now: Date.parse(issuedAt) + 30_000,
  }).ok, false);
  assert.equal(verifyControlEnvelope({
    kind: "assignment",
    body: {
      ...assignmentBody,
      approvalEvidence: { approvalId: "approval-1", approved: false },
    },
    envelope: assignmentEnvelope,
    secret,
    now: Date.parse(issuedAt) + 30_000,
  }).ok, false);
});
