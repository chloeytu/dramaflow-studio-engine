import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pageSource = readFileSync(
  new URL("../app/page.tsx", import.meta.url),
  "utf8",
);

test("storyboard reset replaces the current library entry without exposing routine versions", () => {
  assert.match(pageSource, />\s*替换当前拆镜\s*</);
  assert.match(pageSource, /storyboardVersionOptions\.map/);
  assert.match(pageSource, /重置即原位替换/);
  assert.match(pageSource, /不再生成 v2、v3/);
  assert.doesNotMatch(pageSource, />\s*导入新版本\s*</);
  assert.doesNotMatch(pageSource, /storyboard-remake-intake/);
  assert.doesNotMatch(pageSource, /单集返工接入/);
  assert.doesNotMatch(pageSource, /storyboard-remakes\/preview/);
});
