import assert from "node:assert/strict";
import test from "node:test";

import {
  buildJimengAudit,
  classifyJimengTask,
  formatJimengAuditMarkdown,
} from "../scripts/lib/jimeng-stale-audit.mjs";

const nowMs = Date.parse("2026-08-09T00:00:00.000Z");
const base = {
  id: "task-1", projectId: "project-1", projectName: "测试短剧",
  episodeNumber: 41, shotNumber: 2, status: "needs_reconcile",
  updatedAt: "2026-08-08T00:00:00.000Z", remoteId: null, remoteUrl: null,
  outputExists: false, errorCode: null, errorMessage: "提交后状态未知",
  batchLinks: [], latestAuditStatus: "passed", latestAuditAt: "2026-08-08T00:00:00.000Z",
};

test("Jimeng audit never recommends an automatic action for uncertain submissions", () => {
  const insufficient = classifyJimengTask(base, { nowMs, staleHours: 6 });
  assert.equal(insufficient.category, "evidence_insufficient");
  assert.equal(insufficient.risk, "P0");
  assert.equal(insufficient.automaticAction, "none");

  const remote = classifyJimengTask({ ...base, remoteId: "remote-1" }, { nowMs, staleHours: 6 });
  assert.equal(remote.category, "remote_confirmation_required");
  assert.match(remote.recommendedHumanAction, /禁止重新提交/);

  const completion = classifyJimengTask({ ...base, outputExists: true }, { nowMs, staleHours: 6 });
  assert.equal(completion.category, "human_completion_candidate");

  const failure = classifyJimengTask({
    ...base, errorCode: "REMOTE_FAILED_CONFIRMED",
  }, { nowMs, staleHours: 6 });
  assert.equal(failure.category, "human_failure_candidate");
});

test("Jimeng audit includes stale generating tasks but ignores fresh ones", () => {
  const report = buildJimengAudit({
    nowMs,
    staleHours: 6,
    runningBatchCount: 0,
    tasks: [
      { ...base, id: "stale", status: "generating", remoteId: "remote-2" },
      { ...base, id: "fresh", status: "generating", updatedAt: "2026-08-08T22:00:00.000Z" },
    ],
  });
  assert.equal(report.readOnly, true);
  assert.equal(report.summary.itemCount, 1);
  assert.equal(report.summary.automaticActionCount, 0);
  assert.equal(report.items[0].taskId, "stale");
  const markdown = formatJimengAuditMarkdown(report);
  assert.match(markdown, /没有修改数据库/);
  assert.match(markdown, /EP041 SH002/);
});
