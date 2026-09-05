import assert from "node:assert/strict";
import test from "node:test";
import { parseLarkCliJsonOutput } from "../scripts/lib/lark-cli-output.mjs";

test("parses a pretty JSON response after an upload progress line", () => {
  const parsed = parseLarkCliJsonOutput(`Uploading: package.zip (416 B) -> Drive folder
{
  "ok": true,
  "data": {
    "file_name": "package.zip",
    "file_token": "file_test_token"
  }
}`);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.file_token, "file_test_token");
});

test("still accepts pure JSON and line-oriented JSON", () => {
  assert.deepEqual(parseLarkCliJsonOutput('{"ok":true}'), { ok: true });
  assert.deepEqual(parseLarkCliJsonOutput('notice\n{"ok":true}'), { ok: true });
});
