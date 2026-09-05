import test from "node:test";
import assert from "node:assert/strict";
import { isSupersededWritingRun } from "../build-local/shared/writing-status.js";

test("superseded producer runs do not count as current stage failures", () => {
  assert.equal(isSupersededWritingRun({
    status: "failed",
    errorMessage: "输出产物已被新版替代或封存",
  }), true);
});

test("real failures remain visible as current stage failures", () => {
  assert.equal(isSupersededWritingRun({
    status: "failed",
    errorMessage: "Agent 输出缺少必填字段",
  }), false);
  assert.equal(isSupersededWritingRun({
    status: "running",
    errorMessage: "输出产物已被新版替代或封存",
  }), false);
});
