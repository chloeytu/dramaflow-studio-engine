#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DramaDatabase } from "../build-local/server/database.js";
import { readScriptBuilder } from "../build-local/server/writing/builder.js";

const values = Object.fromEntries(process.argv.slice(2).map((value, index, all) => value.startsWith("--")
  ? [value.slice(2), all[index + 1] && !all[index + 1].startsWith("--") ? all[index + 1] : "true"] : ["", ""]));
const mode = values.mode ?? "preflight";
if (!new Set(["preflight", "postflight"]).has(mode) || !values.manifest) {
  throw new Error("用法：node scripts/verify-builder-ui-acceptance.mjs --mode preflight|postflight --manifest <fixture-manifest.json>");
}

const manifestPath = resolve(values.manifest);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const fixtureManifest = manifest.schemaVersion === "dramaflow-ui-acceptance-fixtures/v1";
const userProjectManifest = manifest.schemaVersion === "dramaflow-ui-acceptance-user-project/v1";
assert.ok(fixtureManifest || userProjectManifest, "不支持的界面验收清单版本");
if (fixtureManifest) {
  assert.equal(manifest.productionInput, false, "构造验收样本必须明确标注为非生产输入");
  assert.ok(Array.isArray(manifest.projects) && manifest.projects.length >= 2, "至少需要两个不同参数的隔离样本");
} else {
  assert.equal(manifest.productionInput, true, "用户指定的真实测试剧本必须如实标注为真实输入");
  assert.equal(manifest.userAuthorizedAsTest, true, "真实测试剧本缺少用户明确测试授权");
  if (manifest.generationAuthorized === true) {
    assert.equal(manifest.userAuthorizedGenerationAsTest, true, "真实模型测试必须单独记录用户的生成授权");
    assert.ok(typeof manifest.authorizationSource === "string" && manifest.authorizationSource.trim(), "真实模型测试必须记录可核对的授权来源");
  } else assert.equal(manifest.generationAuthorized, false, "未明确授权时必须关闭模型生成");
  assert.ok(Array.isArray(manifest.projects) && manifest.projects.length >= 1, "真实测试清单至少需要一个项目");
}

const database = new DramaDatabase();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sameRoot = (left, right) => {
  try { return realpathSync(left) === realpathSync(right); }
  catch { return resolve(left) === resolve(right); }
};
const results = [];
try {
  for (const fixture of manifest.projects) {
    const rootPath = realpathSync(fixture.rootPath);
    const sourcePath = realpathSync(fixture.sourcePath);
    assert.equal(rootPath, realpathSync(fixture.realPath));
    assert.equal(digest(readFileSync(sourcePath)), fixture.sourceSha256, `${fixture.projectName}原著哈希变化`);
    const matches = database.listProjects(true).filter((project) => sameRoot(project.rootPath, rootPath));
    const identityPath = resolve(rootPath, ".dramaflow-project.json");
    if (mode === "preflight") {
      assert.equal(matches.length, 0, `${fixture.projectName}样本已登记，不能冒充全新界面验收`);
      assert.equal(existsSync(identityPath), false, `${fixture.projectName}已有项目身份清单`);
      results.push({ projectName: fixture.projectName, status: "clean_unregistered", sourceSha256: fixture.sourceSha256 });
      continue;
    }

    assert.equal(matches.length, 1, `${fixture.projectName}未通过界面唯一关联`);
    const project = matches[0];
    assert.equal(project.name, fixture.projectName);
    assert.equal(existsSync(identityPath), true, `${fixture.projectName}缺少项目身份清单`);
    const identity = JSON.parse(readFileSync(identityPath, "utf8"));
    assert.equal(identity.projectId, project.id, `${fixture.projectName}身份清单与数据库不一致`);
    const state = readScriptBuilder(database, project.id);
    assert.equal(state.sources.length, 1, `${fixture.projectName}应只登记自己的唯一原著`);
    assert.equal(state.sources[0].document.checksum, fixture.sourceSha256);
    assert.equal(state.sources[0].snapshotStatus, "verified");
    const sourceText = readFileSync(state.sources[0].document.snapshotPath, "utf8");
    assert.match(sourceText, new RegExp(fixture.sourceMarker));
    if (fixture.foreignMarker) assert.doesNotMatch(sourceText, new RegExp(fixture.foreignMarker), `${fixture.projectName}混入另一测试项目人物`);
    if (fixture.expectedRequirementState === "pending") {
      assert.equal(state.requirementsConfirmed, null, `${fixture.projectName}尚未授权设置或确认项目需求`);
      if (fixture.expectedRequirementDraft) {
        assert.ok(state.requirementsDraft, `${fixture.projectName}缺少已保存的原著分析范围草稿`);
        for (const [key, expected] of Object.entries(fixture.expectedRequirementDraft)) {
          assert.deepEqual(state.requirementsDraft.data[key], expected, `${fixture.projectName}需求草稿字段${key}不符`);
        }
      }
      for (const key of fixture.expectedUnsetRequirementFields ?? []) {
        assert.ok(state.requirementsDraft?.data[key] == null || state.requirementsDraft.data[key] === "",
          `${fixture.projectName}不应提前设置需求字段${key}`);
      }
    } else {
      assert.ok(state.requirementsConfirmed, `${fixture.projectName}需求尚未确认`);
      assert.equal(state.requirementsConfirmed.data.sourceDocumentId, state.sources[0].document.id);
      for (const [key, expected] of Object.entries(fixture.expectedRequirements ?? {})) {
        assert.deepEqual(state.requirementsConfirmed.data[key], expected, `${fixture.projectName}需求字段${key}不符`);
      }
    }
    if (fixture.expectedExecutionModels) {
      assert.ok(state.execution.confirmed, `${fixture.projectName}缺少已明确确认的执行设置`);
      assert.deepEqual([...new Set(state.execution.confirmed.data.routes.map((route) => route.model))], fixture.expectedExecutionModels,
        `${fixture.projectName}执行模型不符`);
      assert.equal(state.execution.confirmed.artifact.metadata.startsProduction, false,
        `${fixture.projectName}确认执行设置不能启动生产`);
    }
    if (userProjectManifest && manifest.generationAuthorized === false) {
      assert.equal(state.craft.analysis, null, `${fixture.projectName}未授权模型生成，不应出现原著分析稿`);
      assert.equal(state.craft.facts, null, `${fixture.projectName}未授权模型生成，不应出现人物规则稿`);
      assert.equal(state.craft.dialogue, null, `${fixture.projectName}未授权模型生成，不应出现台词圣经稿`);
      assert.equal(state.structure.draft, null, `${fixture.projectName}未授权模型生成，不应出现整季结构稿`);
      assert.equal(state.currentBatch, null, `${fixture.projectName}未授权模型生成，不应出现正文批次`);
    }
    assert.equal(database.listWritingRuns(project.id).length, 0, `${fixture.projectName}界面立项不应启动模型任务`);
    assert.equal(database.listEpisodeWritingStates(project.id).length, 0, `${fixture.projectName}确认需求不应预建整季状态`);
    results.push({ projectName: fixture.projectName, projectId: project.id, status: project.archivedAt ? "verified_archived" : "verified_active",
      sourceSha256: fixture.sourceSha256, requirementsStatus: state.requirementsConfirmed ? "confirmed" : "pending",
      confirmedRequirementsVersion: state.requirementsConfirmed?.artifact.version ?? null });
  }
  assert.equal(new Set(results.map((item) => item.projectId).filter(Boolean)).size, mode === "postflight" ? results.length : 0,
    "验收项目不能重复指向同一项目");
  process.stdout.write(`${JSON.stringify({ ok: true, mode, visibleUiEvidenceRequired: true, results }, null, 2)}\n`);
} finally {
  database.close();
}
