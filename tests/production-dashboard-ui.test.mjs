import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const pageSource = readFileSync(
  new URL("../app/page.tsx", import.meta.url),
  "utf8",
);

test("script builder is below the knowledge library and isolated from the asset production surface", () => {
  const knowledge = pageSource.indexOf("<strong>剧本资料库</strong>");
  const builder = pageSource.indexOf("<strong>构建剧本</strong>");
  const tasks = pageSource.indexOf("<strong>任务中心</strong>");
  assert.ok(knowledge < builder && builder < tasks);
  assert.match(pageSource, /activeSurface === "builder" \? \(/);
  const component = readFileSync(new URL("../app/components/script-builder-workbench.tsx", import.meta.url), "utf8");
  assert.match(component, /<BuilderProject key=\{project.id\}/);
  assert.match(component, /controller.abort\(\)/);
  assert.match(component, /view\?\.selected\?\.number === chapter/);
  assert.match(component, /const requirementsComplete =/);
  assert.match(component, /!requirementsComplete/);
  assert.doesNotMatch(component, /runs\/start|setInterval|asset-workflows|\/approve/);
  const craft = readFileSync(new URL("../app/components/builder-craft-workspace.tsx", import.meta.url), "utf8");
  assert.match(craft, /state\.requirementsConfirmed \?\? state\.requirementsDraft/);
  assert.match(craft, /先分析原著，再决定改编方向/);
  assert.match(craft, /原著分析与三种方向/);
  assert.match(craft, /state\.requirementsConfirmed && <InputPreview/);
});

test("storyboard header presents compact product metadata instead of rule prose", () => {
  assert.match(pageSource, /className="storyboard-meta-row"/);
  assert.match(pageSource, /3 种参考模式/);
  assert.doesNotMatch(pageSource, /输出规则：/);
  assert.doesNotMatch(pageSource, /参考图优先级：/);
  assert.doesNotMatch(pageSource, /原文件与旧版本均已保留/);
});

test("attention metric counts only latest paused failures and jumps to their list", () => {
  assert.match(pageSource, /const currentProjectDeliveryTasks = useMemo/);
  assert.match(pageSource, /latestScopeByEpisode/);
  assert.match(pageSource, /task\.jimengAccountId/);
  assert.match(pageSource, /task\.xiaoyunqueAccountId/);
  assert.match(pageSource, /task\.status !== "failed" \|\| task\.retryCount < 3/);
  assert.match(pageSource, /const pausedFailureCount = failureEpisodeAlerts\.reduce/);
  assert.match(pageSource, /getElementById\("failure-task-list"\)\?\.scrollIntoView/);
  assert.match(pageSource, /id="failure-task-list"/);
  assert.doesNotMatch(
    pageSource,
    /const attention = projectTasks\.filter/,
  );
});

test("builder visible-UI acceptance preflight keeps two fixtures clean and refuses an existing identity", () => {
  const root = mkdtempSync(join(tmpdir(), "dramaflow-builder-ui-"));
  const fixtures = ["a", "b"].map((name, index) => {
    const folder = join(root, name); mkdirSync(folder);
    const sourcePath = join(folder, "原著.txt"); const source = `第一章 样本${index + 1}\n人物${index + 1}进入房间。`;
    writeFileSync(sourcePath, source);
    return { fixtureName: name, projectName: `项目${index + 1}`, rootPath: folder, realPath: folder, sourcePath,
      sourceSha256: createHash("sha256").update(source).digest("hex"), sourceMarker: `人物${index + 1}`, foreignMarker: `人物${index ? 1 : 2}`,
      expectedRequirements: {}, identityExists: false, registered: false };
  });
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: "dramaflow-ui-acceptance-fixtures/v1", productionInput: false, projects: fixtures }));
  const run = () => spawnSync(process.execPath, ["--experimental-sqlite", "scripts/verify-builder-ui-acceptance.mjs", "--mode", "preflight", "--manifest", manifestPath], {
    cwd: new URL("..", import.meta.url), encoding: "utf8", env: { ...process.env, DRAMAFLOW_DATABASE: join(root, "test.sqlite") },
  });
  const clean = run(); assert.equal(clean.status, 0, clean.stderr); assert.equal(JSON.parse(clean.stdout).visibleUiEvidenceRequired, true);
  writeFileSync(join(fixtures[0].rootPath, ".dramaflow-project.json"), JSON.stringify({ schemaVersion: 1, projectId: "fixture" }));
  const contaminated = run(); assert.notEqual(contaminated.status, 0); assert.match(contaminated.stderr, /已有项目身份清单/);
});

test("builder visible-UI preflight accepts an explicitly authorized real test script without granting generation", () => {
  const root = mkdtempSync(join(tmpdir(), "dramaflow-builder-real-test-"));
  const sourcePath = join(root, "原著.txt");
  const source = "书名：真实测试作品\n第1章 开始\n阮咩咩推门进屋。";
  writeFileSync(sourcePath, source);
  const manifestPath = join(root, "manifest.json");
  const manifest = {
    schemaVersion: "dramaflow-ui-acceptance-user-project/v1",
    purpose: "user_selected_workflow_test",
    productionInput: true,
    userAuthorizedAsTest: true,
    generationAuthorized: false,
    projects: [{
      projectName: "真实测试作品",
      rootPath: root,
      realPath: root,
      sourcePath,
      sourceSha256: createHash("sha256").update(source).digest("hex"),
      sourceMarker: "阮咩咩",
      expectedRequirementState: "pending",
    }],
  };
  const run = () => spawnSync(process.execPath, ["--experimental-sqlite", "scripts/verify-builder-ui-acceptance.mjs", "--mode", "preflight", "--manifest", manifestPath], {
    cwd: new URL("..", import.meta.url), encoding: "utf8", env: { ...process.env, DRAMAFLOW_DATABASE: join(root, "test.sqlite") },
  });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const clean = run(); assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).results[0].status, "clean_unregistered");
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, generationAuthorized: true }));
  const unsafe = run(); assert.notEqual(unsafe.status, 0); assert.match(unsafe.stderr, /必须单独记录用户的生成授权/);
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, generationAuthorized: true,
    userAuthorizedGenerationAsTest: true, authorizationSource: "用户明确要求把本作品作为工作流测试剧本" }));
  const authorized = run(); assert.equal(authorized.status, 0, authorized.stderr);
});
