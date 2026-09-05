import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pageSource = readFileSync(
  new URL("../app/page.tsx", import.meta.url),
  "utf8",
);
const serverSource = readFileSync(
  new URL("../server/app.ts", import.meta.url),
  "utf8",
);

test("all three visual-reference modes live below the episode asset library", () => {
  assert.equal((pageSource.match(/detectEnsembleBlocking\(\)/g) ?? []).length, 1);
  assert.equal((pageSource.match(/chooseManualStoryboard\("eight_panel"\)/g) ?? []).length, 1);
  assert.equal((pageSource.match(/chooseManualStoryboard\("line_art"\)/g) ?? []).length, 1);
  assert.match(pageSource, /选择生成方式/);
  assert.match(pageSource, /八宫格分镜图/);
  assert.match(pageSource, /群像站位保持/);
  assert.match(pageSource, /线稿故事板/);
  assert.ok(
    pageSource.indexOf('aria-label="八宫格、角色站位图与线稿故事板"') >
      pageSource.indexOf("本集资产参考框"),
  );
});

test("storyboard reference kinds are not restricted by shot duration", () => {
  assert.doesNotMatch(serverSource, /30 秒 shot 不使用八宫格交付位/);
  assert.doesNotMatch(serverSource, /15 秒 shot 只使用八宫格交付位/);
  assert.doesNotMatch(serverSource, /15秒 shot 只支持原八宫格/);
  assert.doesNotMatch(serverSource, /30秒 shot 请制作场景角色站位图或线稿故事板/);
});

test("ensemble cards expose only the two deliverables and start Codex work visibly", () => {
  assert.match(pageSource, /一键生成本集全部群像参考图/);
  assert.match(pageSource, /Codex 后台最多并行两场/);
  assert.match(pageSource, /待生成参考图/);
  assert.match(pageSource, /站位规划已就绪/);
  assert.doesNotMatch(pageSource, /unit\.blueprintPath/);
  assert.doesNotMatch(pageSource, /重建关联拆镜的俯视蓝图/);
  assert.doesNotMatch(pageSource, /待生成蓝图|蓝图已就绪/);
});

test("storyboard version selector labels and prioritizes the newest version", () => {
  assert.match(pageSource, /EP\$\{String\(number\)\.padStart\(3, "0"\)\}/);
  assert.match(pageSource, /scope\.version \+ 1/);
  assert.match(pageSource, /right\.version \+ 1/);
});

test("episode character cards expose an icon-only horizontal wardrobe picker", () => {
  assert.match(pageSource, /className=\{`asset-wardrobe-button/);
  assert.match(pageSource, /<UserRound size=\{13\} \/>/);
  assert.match(pageSource, /aria-label=\{`为\$\{slot\.entityName\}手动选择服装卡`\}/);
  assert.match(pageSource, /className="modal wardrobe-picker-modal"/);
  assert.match(pageSource, /className="wardrobe-card-rail"/);
  assert.match(pageSource, /wardrobe-variant/);
  assert.doesNotMatch(pageSource, /asset-wardrobe-button[^>]*>\s*手动选择/);
});
