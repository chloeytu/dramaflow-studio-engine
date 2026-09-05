import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pageSource = readFileSync(
  new URL("../app/page.tsx", import.meta.url),
  "utf8",
);

test("one active GRS shot does not disable every per-shot line-art action", () => {
  const actionBlock = /<div className="storyboard-delivery-actions">([\s\S]*?)<label>/.exec(
    pageSource,
  )?.[1];

  assert.ok(actionBlock, "per-shot storyboard delivery action must exist");
  assert.match(actionBlock, /\|\| isGenerating \|\|/);
  assert.doesNotMatch(
    actionBlock,
    /Boolean\(storyboardProgress\.activeShot\)/,
    "a global active shot must not lock unrelated shot queue buttons",
  );
  assert.match(actionBlock, /GRS 排队中/);
  assert.match(actionBlock, /GRS 生成中/);
});
