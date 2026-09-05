import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../app/components/work-center.tsx", import.meta.url), "utf8");

test("Dashi iframe configuration is not reloaded when a parent recreates its toast callback", () => {
  assert.match(source, /const onToastRef = useRef\(onToast\)/);
  assert.match(source, /const notify = useCallback[\s\S]*?onToastRef\.current\(tone, text\);[\s\S]*?\}, \[\]\);/);
  assert.match(source, /onToastRef\.current\("error", "Dashi 服务配置不可用，已回退旧任务中心"\)/);
  assert.match(source, /<LegacyWorkCenter projects=\{projects\} onToast=\{notify\} \/>/);
  assert.match(source, /return \(\) => controller\.abort\(\);\s*\}, \[selectedProjectId\]\);/);
  assert.doesNotMatch(source, /\}, \[onToast, selectedProjectId\]\);/);
});
