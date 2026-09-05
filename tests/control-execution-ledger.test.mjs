import assert from "node:assert/strict";
import test from "node:test";

import { verifyExecutedAssignmentEntry } from "../scripts/lib/control-execution-ledger.mjs";
import { createControlEnvelope } from "../scripts/lib/control-envelope.mjs";

const secret = "dramaflow-test-control-signing-secret-32-bytes-minimum";
const commandId = "2c3f52b0-b679-4727-a085-4431964c21c0";
const assignmentBodySha256 = "a".repeat(64);
const baseToken = "enterprise-base-token";
const hostId = "office";

function ledgerEntry(overrides = {}) {
  const { resultBody: resultBodyOverrides = {}, ...entryOverrides } = overrides;
  const resultBody = {
    baseToken,
    assignmentBodySha256,
    commandId,
    assignedHostId: hostId,
    leaderEpoch: 8,
    status: "completed",
    result: { outputPath: "/safe/output.mp4" },
    errorMessage: null,
    ...resultBodyOverrides,
  };
  const resultEnvelope = createControlEnvelope({
    kind: "result",
    body: resultBody,
    secret,
    issuedAt: "2020-01-01T00:00:00.000Z",
    ttlMs: 60_000,
  });
  return {
    commandId,
    assignmentBodySha256,
    resultBody,
    resultEnvelope,
    recordedAt: "2020-01-01T00:00:00.000Z",
    ...entryOverrides,
  };
}

test("a signed local terminal ledger survives result-envelope expiry", () => {
  const entry = ledgerEntry();
  assert.equal(verifyExecutedAssignmentEntry({
    entry,
    commandId,
    baseToken,
    hostId,
    secret,
  }).ok, true);
});

test("the terminal ledger rejects command, assignment, host, and result tampering", () => {
  const entry = ledgerEntry();
  for (const candidate of [
    { ...entry, commandId: "another-command" },
    { ...entry, assignmentBodySha256: "b".repeat(64) },
    { ...entry, resultBody: { ...entry.resultBody, assignedHostId: "home" } },
    { ...entry, resultBody: { ...entry.resultBody, result: { outputPath: "/forged/output.mp4" } } },
  ]) {
    assert.equal(verifyExecutedAssignmentEntry({
      entry: candidate,
      commandId,
      baseToken,
      hostId,
      secret,
    }).ok, false);
  }
});

test("failed and blocked receipts are terminal and cannot be downgraded for replay", () => {
  for (const status of ["failed", "blocked"]) {
    const entry = ledgerEntry({ resultBody: { status, errorMessage: `${status}-reason`, result: null } });
    assert.equal(verifyExecutedAssignmentEntry({
      entry,
      commandId,
      baseToken,
      hostId,
      secret,
    }).ok, true);
  }
});
