import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";

const { DramaDatabase } = await import("../build-local/server/database.js");
const { Scheduler } = await import("../build-local/server/scheduler.js");
const { MockPlatformAdapter } = await import("../build-local/server/platforms/mock-adapter.js");
const { buildApp } = await import("../build-local/server/app.js");
const { applySceneLibraryImport, previewSceneLibraryImport } = await import("../build-local/server/scene-library.js");
const { parseStoryboardDocument } = await import("../build-local/server/storyboards.js");

const checksum = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");

test("scene library UI is a project-wide module with filters, review history and version actions", async () => {
  const source = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(source, /assetLibraryTab === "scenes" && <SceneAssetLibraryPanel project=\{selectedProject\}/);
  assert.match(source, /<ImagePlus size=\{15\} \/> 资产库/);
  assert.match(source, /资产事实源：\{selectedProject\.rootPath\}\/资料库/);
  assert.match(source, /\$\{sceneCount\} 场景 \/ \$\{sceneImageCount\} 图/);
  assert.match(source, /全项目一级资产模块/);
  assert.match(source, /全部内外景/);
  assert.match(source, /全部时段/);
  assert.match(source, /批量生成/);
  assert.match(source, /打开文件夹/);
  assert.match(source, /提示词、质检与历史版本/);
  assert.match(source, /切换版本/);
  assert.ok(source.indexOf('assetLibraryTab === "characters" && <CharacterAssetLibraryPanel') < source.indexOf('assetLibraryTab === "scenes" && <SceneAssetLibraryPanel'));
  const characters = await readFile(new URL("../app/components/character-asset-library.tsx", import.meta.url), "utf8");
  assert.match(characters, /aria-label="角色库"/);
  assert.match(characters, /关联本项目已有角色卡/);
  assert.match(characters, /母版右侧 · 变装与状态/);
  assert.match(characters, /roleOrder/);
  assert.match(characters, /displayRole/);
});

test("scene library previews and idempotently imports in-place PNG variants with legacy authority", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-scene-library-"));
  const library = join(root, "资料库", "场景库");
  const prompts = join(root, "prompts");
  await mkdir(library, { recursive: true });
  await mkdir(prompts, { recursive: true });
  const frontPath = join(library, "场景12_炕间_正面.png");
  const reversePath = join(library, "场景12_炕间_反面.png");
  await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#927554" } }).png().toFile(frontPath);
  await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#765b43" } }).png().toFile(reversePath);
  const promptPath = join(prompts, "S12.txt");
  await writeFile(promptPath, "明朝真人电影炕间。硬装：土炕、木梁架、木窗、夯土地面。只做空场。", "utf8");
  const manifestPath = join(root, "manifest.json");
  const metadata = "- 出现集数：第1、6、7集（旧提示词）\n- 建筑风格：明代民居内室";
  await writeFile(manifestPath, JSON.stringify({
    project: "测试场景项目",
    active_style_policy: { style: "明朝自然材质" },
    final_review: { checked_at: "2026-08-30T00:00:00.000Z", result: "pass" },
    assets: [
      { id: "S12_正面视角", scene_id: 12, scene_name: "苏家旧屋·内堂炕间", view: "正面视角", source_metadata: metadata, current_prompt_path: promptPath, library_path: frontPath, width: 1600, height: 900, sha256: await checksum(frontPath) },
      { id: "S12_180度反面视角", scene_id: 12, scene_name: "苏家旧屋·内堂炕间", view: "180度反面视角", source_metadata: metadata, current_prompt_path: promptPath, library_path: reversePath, width: 1600, height: 900, sha256: await checksum(reversePath) },
    ],
  }, null, 2), "utf8");

  const database = new DramaDatabase(join(root, "database.sqlite"));
  const adapter = new MockPlatformAdapter("jimeng", () => 10, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const assetGenerator = {
    preflight() {}, preflightProjectAssets(_projectId, slotIds) { return slotIds; },
    enqueue() { return 0; }, enqueueProjectAssets() { return 0; }, recoverInterrupted() { return 0; }, close() {},
  };
  const app = await buildApp({ database, scheduler, adapter: () => adapter, assetGenerator });
  t.after(async () => { scheduler.stop(); await app.close(); database.close(); });
  const project = database.createProject("测试场景项目", root, "ming", "明朝自然材质");
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const preview = await previewSceneLibraryImport(project, manifestPath);
  assert.deepEqual(preview.summary, {
    definitionCount: 1, variantCount: 2, validFileCount: 2,
    invalidFileCount: 0, duplicateChecksumCount: 0, expectedImageCount: 2,
  });
  assert.deepEqual(preview.errors, []);
  assert.deepEqual(preview.payload.occurrences.map((item) => item.episodeNumber).sort((a, b) => a - b), [1, 1, 6, 6, 7, 7]);
  assert.ok(preview.payload.occurrences.every((item) => item.sourceAuthority === "legacy_scene_prompt"));

  const first = applySceneLibraryImport(database, project, preview);
  assert.equal(first.insertedDefinitions, 1);
  assert.equal(first.insertedVariants, 2);
  assert.equal(first.insertedAttempts, 2);
  assert.equal(database.listProjectAssetVariants(project.id).filter((item) => item.status === "ready").length, 2);
  assert.ok(database.listProjectAssetVariants(project.id).every((item) => item.imagePath?.startsWith(library)));
  assert.equal(database.getSceneAssetContract(project.id).status, "approved");
  assert.equal(database.getSceneAssetContract(project.id).anchorVariantIds.length, 2);

  const canonicalPath = join(library, "scene-library.json");
  const canonical = JSON.parse(await readFile(canonicalPath, "utf8"));
  canonical.definitions[0].aliases.push("苏家旧屋内堂");
  await writeFile(canonicalPath, JSON.stringify(canonical, null, 2), "utf8");
  const aliasSync = applySceneLibraryImport(database, project, await previewSceneLibraryImport(project, manifestPath));
  assert.equal(aliasSync.insertedDefinitions, 0);
  assert.ok(database.listProjectAssetDefinitions(project.id)[0].aliases.includes("苏家旧屋内堂"));
  assert.equal(database.listProjectAssetDefinitions(project.id)[0].sceneProfile.locationId, "scene:苏家旧屋内堂炕间");

  const parsed = parseStoryboardDocument(`场景1-1 shot 01 苏家旧屋内堂 夜/内
【场景描述】苏家旧屋内堂，油灯暖光，镜头朝向土炕正面。
00:00-00:03 镜头沿表演通路缓慢推进。`);
  database.importStoryboardDocument(project.id, 1, parsed);
  const sceneSlot = database.listStoryboardAssetSlots(project.id, 1).find((item) => item.kind === "scene");
  const currentFront = database.listProjectAssetVariants(project.id).find((item) => item.sceneProfile?.viewRole === "front");
  const currentReverse = database.listProjectAssetVariants(project.id).find((item) => item.sceneProfile?.viewRole === "reverse");
  assert.equal(sceneSlot.boundProjectAssetVariantId, currentFront.id);
  assert.equal(sceneSlot.imagePath, currentFront.imagePath);
  assert.equal(sceneSlot.state, "inherited");
  const reverseSlot = database.listStoryboardAssetSlots(project.id, 1).find((item) => item.kind === "scene" && item.entityName.endsWith("·反面"));
  assert.equal(reverseSlot.boundProjectAssetVariantId, currentReverse.id);
  assert.equal(reverseSlot.imagePath, currentReverse.imagePath);
  assert.equal(reverseSlot.state, "inherited");

  const remakeSourceChecksum = await checksum(frontPath);
  const remakeBreakdownChecksum = await checksum(promptPath);
  const remake = database.createRemakeStoryboardScope({
    projectId: project.id,
    episodeNumber: 1,
    sourceScriptPath: frontPath,
    sourceScriptSha256: remakeSourceChecksum,
    breakdownPath: promptPath,
    breakdownSha256: remakeBreakdownChecksum,
    breakdownMode: "30s",
    shotCount: 1,
    preview: {},
  });
  database.importStoryboardDocument(project.id, 1, parsed, {
    status: "verified",
    sourceScriptPath: frontPath,
    sourceScriptSha256: remakeSourceChecksum,
    breakdownArtifactChecksum: remakeBreakdownChecksum,
  }, remake.id);
  const remakeScenes = database.listStoryboardAssetSlots(project.id, 1, remake.id).filter((item) => item.kind === "scene");
  assert.equal(remakeScenes.find((item) => !item.entityName.endsWith("·反面")).boundProjectAssetVariantId, currentFront.id);
  assert.equal(remakeScenes.find((item) => item.entityName.endsWith("·反面")).boundProjectAssetVariantId, currentReverse.id);
  assert.ok(remakeScenes.every((item) => item.state === "inherited" && item.imagePath));

  const crossed = parseStoryboardDocument(`场景2-1 shot 01 苏家旧屋·内堂炕间 日/内外
【场景描述】苏家旧屋·内堂炕间有门帘通向屋外。
【剧本】芽芽从屋内走出屋外。`);
  database.importStoryboardDocument(project.id, 2, crossed);
  const crossedScenes = database.listStoryboardAssetSlots(project.id, 2).filter((item) => item.kind === "scene");
  const crossedInterior = crossedScenes.find((item) => item.entityName === "苏家旧屋·内堂炕间·内部");
  const crossedExterior = crossedScenes.find((item) => item.entityName === "苏家旧屋·内堂炕间·外部");
  assert.equal(crossedInterior.boundProjectAssetVariantId, currentFront.id);
  assert.equal(crossedInterior.imagePath, currentFront.imagePath);
  assert.equal(crossedExterior.boundProjectAssetVariantId, null);
  assert.equal(crossedExterior.imagePath, null);

  const missing = parseStoryboardDocument(`场景3-1 shot 01 苏家老宅院门口 日/外
【场景描述】苏家老宅院门口尚未制作场景母版。`);
  assert.doesNotThrow(() => database.importStoryboardDocument(project.id, 3, missing));
  const missingScenes = database.listStoryboardAssetSlots(project.id, 3).filter((item) => item.kind === "scene");
  assert.ok(missingScenes.every((item) => item.boundProjectAssetVariantId === null && item.imagePath === null));

  const getResponse = await app.inject({ method: "GET", url: `/api/projects/${project.id}/scene-assets` });
  assert.equal(getResponse.statusCode, 200);
  assert.equal(getResponse.json().summary.currentReadyCount, 2);
  const previewResponse = await app.inject({ method: "POST", url: `/api/projects/${project.id}/scene-assets/import-preview`, payload: { manifestPath } });
  assert.equal(previewResponse.statusCode, 200);
  assert.equal(previewResponse.json().summary.variantCount, 2);
  const lockedProvider = await app.inject({ method: "POST", url: `/api/projects/${project.id}/scene-assets/generate`, payload: { provider: "grsai" } });
  assert.equal(lockedProvider.statusCode, 409);
  assert.match(lockedProvider.json().error, /供应商已锁定/);
  const codexBatch = await app.inject({ method: "POST", url: `/api/projects/${project.id}/scene-assets/generate`, payload: { provider: "codex", dryRun: true } });
  assert.equal(codexBatch.statusCode, 200);
  assert.equal(codexBatch.json().concurrency, 2);
  const unknownAttempt = await app.inject({ method: "POST", url: `/api/project-asset-variants/${currentFront.id}/select-attempt`, payload: { attemptId: "00000000-0000-4000-8000-000000000000" } });
  assert.equal(unknownAttempt.statusCode, 409);

  const second = applySceneLibraryImport(database, project, await previewSceneLibraryImport(project, manifestPath));
  assert.equal(second.insertedDefinitions, 0);
  assert.equal(second.insertedVariants, 0);
  assert.equal(second.insertedAttempts, 0);
  assert.equal(database.listProjectAssetDefinitions(project.id).length, 1);
  assert.equal(database.listProjectAssetVariants(project.id).length, 2);
  assert.equal(database.listProjectAssetGenerationAttempts(project.id).length, 2);
});
