import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import sharp from "sharp";

const { DramaDatabase } = await import("../build-local/server/database.js");
const { buildApp } = await import("../build-local/server/app.js");
const { Scheduler } = await import("../build-local/server/scheduler.js");
const { MockPlatformAdapter } = await import("../build-local/server/platforms/mock-adapter.js");
const { ProjectAssetWorkflowService, previewProjectAssetLibraryImport, applyProjectAssetLibraryImport } = await import("../build-local/server/project-asset-workflow.js");
const { WritingService } = await import("../build-local/server/writing/service.js");

const sha256File = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");

test("manual project-library upload works without a storyboard slot and selects the normalized version", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-library-upload-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  const adapter = new MockPlatformAdapter("jimeng", () => 10, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const assetGenerator = {
    preflight() {}, preflightProjectAssets(_projectId, slotIds) { return slotIds; },
    enqueue() { return 0; }, enqueueProjectAssets() { return 0; }, recoverInterrupted() { return 0; }, close() {},
  };
  const app = await buildApp({ database, scheduler, adapter: () => adapter, assetGenerator });
  t.after(async () => { await app.close(); database.close(); });
  const project = database.createProject("人物库上传测试", root, "ming", "明代真人");
  const original = join(root, "苏清禾_无疤_旧版.png");
  await sharp({ create: { width: 1672, height: 941, channels: 3, background: "#d8c8b5" } }).png().toFile(original);
  const registration = database.registerCharacterLibraryCard(project.id, {
    canonicalName: "苏清禾", variantType: "state", label: "无疤",
    imagePath: original, checksum: await sha256File(original), promptPath: null,
  });
  assert.equal(registration.variant.sourceSlotId, null);

  const upload = await sharp({ create: { width: 1671, height: 941, channels: 3, background: "#b9d1cf" } }).jpeg().toBuffer();
  const boundary = `dramaflow-library-image-${Date.now()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="苏清禾_无疤.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    upload,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const response = await app.inject({
    method: "POST",
    url: `/api/project-asset-variants/${registration.variant.id}/image?selectCurrent=true`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload,
  });
  assert.equal(response.statusCode, 201, response.body);
  const result = response.json();
  assert.equal(result.width, 1672);
  assert.equal(result.height, 941);
  const current = database.getProjectAssetVariant(registration.variant.id);
  assert.equal(current.status, "ready");
  assert.equal(current.review.decision, "pass");
  assert.notEqual(current.imagePath, original);
  assert.equal((await sharp(current.imagePath).metadata()).format, "png");
  const attempts = database.listProjectAssetGenerationAttempts(project.id, registration.variant.id);
  assert.equal(attempts[0].isCurrent, true);
  assert.equal(attempts[0].status, "passed");
});

test("Codex character remake creates a real wardrobe variant and preserves the identity master", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-character-remake-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("角色重制测试", root, "ming", "明代真人");
  const identityPath = join(root, "芽芽_身份.png");
  const lookPath = join(root, "芽芽_旧冬装.png");
  await sharp({ create: { width: 640, height: 360, channels: 3, background: "#f1d8d4" } }).png().toFile(identityPath);
  await sharp({ create: { width: 640, height: 360, channels: 3, background: "#8ba0a4" } }).png().toFile(lookPath);
  database.registerCharacterLibraryCard(project.id, {
    canonicalName: "芽芽", variantType: "identity", label: "身份母版",
    imagePath: identityPath, checksum: await sha256File(identityPath), promptPath: null,
  });
  database.registerCharacterLibraryCard(project.id, {
    canonicalName: "芽芽", variantType: "look", label: "冰雪初遇",
    imagePath: lookPath, checksum: await sha256File(lookPath), promptPath: null,
  });
  const before = database.listProjectAssetVariants(project.id);
  const identity = before.find((item) => item.variantType === "identity");
  const oldLook = before.find((item) => item.variantType === "look");
  const created = database.prepareCharacterAssetCodexRemake(oldLook.id, "new_look", "EP12进城卖药，方便走动的冬装，款式必须和旧冬装不同", "进城卖药");
  assert.equal(created.created, true);
  assert.equal(created.variant.variantType, "look");
  assert.equal(created.variant.label, "进城卖药");
  assert.equal(created.variant.referencePath, identity.imagePath);
  assert.equal(created.slot.state, "needs_generation");
  assert.match(created.variant.generationPrompt, /禁止仅换颜色或复用现有衣服/);
  const revised = database.prepareCharacterAssetCodexRemake(oldLook.id, "revise", "保留衣服款式，把鞋子改成旧布鞋");
  assert.equal(revised.created, false);
  assert.equal(revised.variant.id, oldLook.id);
  assert.equal(revised.variant.status, "stale");
  assert.equal(revised.slot.assetProfile.remakeCurrentImagePath, lookPath);
  assert.equal(database.getProjectAssetVariant(identity.id).imagePath, identityPath);

  const queued = [];
  const adapter = new MockPlatformAdapter("jimeng", () => 10, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const assetGenerator = {
    preflight() {},
    preflightProjectAssets(_projectId, slotIds) { return slotIds; },
    enqueue() { return 0; },
    enqueueProjectAssets(projectId, slotIds, provider) { queued.push({ projectId, slotIds, provider }); return slotIds.length; },
    recoverInterrupted() { return 0; }, close() {},
  };
  const app = await buildApp({ database, scheduler, adapter: () => adapter, assetGenerator });
  t.after(async () => app.close());
  const response = await app.inject({
    method: "POST",
    url: `/api/project-asset-variants/${created.variant.id}/codex-remake`,
    payload: { action: "revise", instruction: "腰带改窄，其他全部保持" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().count, 1);
  assert.equal(queued[0].provider, "codex");
  assert.deepEqual(queued[0].slotIds, [created.slot.id]);
});

async function waitForPlan(database, runId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = database.getProjectAssetWorkflowRun(runId);
    if (run?.status !== "analyzing") return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("workflow analysis timed out in test");
}

test("asset workflow source slots accept uploaded files before analysis", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-source-upload-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  const adapter = new MockPlatformAdapter("jimeng", () => 10, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const assetGenerator = {
    preflight() {}, preflightProjectAssets(_projectId, slotIds) { return slotIds; },
    enqueue() { return 0; }, enqueueProjectAssets() { return 0; }, recoverInterrupted() { return 0; }, close() {},
  };
  const app = await buildApp({ database, scheduler, adapter: () => adapter, assetGenerator });
  t.after(async () => { await app.close(); database.close(); });
  const project = database.createProject("上传测试", root, "ming", "明代真人");
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const boundary = `dramaflow-source-${Date.now()}`;
  const payload = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="EP001.md"\r\nContent-Type: text/markdown\r\n\r\n# 第1集\n人物：芽芽\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="EP002.txt"\r\nContent-Type: text/plain\r\n\r\n第2集\n人物：苏晚\r\n` +
    `--${boundary}--\r\n`,
  );
  const response = await app.inject({
    method: "POST",
    url: `/api/projects/${project.id}/asset-workflows/source-files?kind=script`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload,
  });
  assert.equal(response.statusCode, 201);
  const result = response.json();
  assert.equal(result.fileCount, 2);
  assert.ok(existsSync(result.path));
  assert.ok(result.filenames.includes("EP001.md"));
  assert.ok(result.filenames.includes("EP002.txt"));
});

test("dual-source workflow persists evidence, biographies, wardrobe phases and blocking conflicts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-asset-workflow-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("山野测试", root, "ming", "真人女频，明代农家，自然植物染色，干净利落");
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const novelPath = join(root, "原著.md");
  const scriptPath = join(root, "EP001.md");
  await writeFile(novelPath, `# 第一章 雪地初遇

### 1-1 雪地
人物：芽芽（3岁）、苏晚
芽芽三岁，圆脸大眼。苏晚把她从雪地抱回家。`, "utf8");
  await writeFile(scriptPath, `# 第1集
### 1-1 外景·雪地·日
人物：芽芽（4岁）、苏晚
△苏晚抱起芽芽。\n苏晚：先回家。`, "utf8");

  const writing = new WritingService(database);
  const service = new ProjectAssetWorkflowService(database, writing, { enableCodex: false });
  const started = service.start(project.id, { novelPath, scriptPath });
  const run = await waitForPlan(database, started.id);
  assert.equal(run.status, "awaiting_plan_confirmation");
  assert.ok(run.plan.biographies.some((item) => item.canonicalName === "芽芽"));
  assert.ok(run.plan.biographies.some((item) => item.canonicalName === "苏晚"));
  assert.ok(run.plan.extractionPreview.items.find((item) => item.canonicalName === "芽芽").variants.some((item) => item.variantType === "identity" && item.selected));
  assert.ok(run.plan.evidence.some((item) => item.sourceKind === "novel"));
  assert.ok(run.plan.evidence.some((item) => item.sourceKind === "script"));
  assert.ok(run.plan.sourceConflicts.some((item) => item.field === "age" && item.blocking));
  assert.match(run.plan.visualContract.negativeConstraints.join(" "), /美式年鉴/);
  assert.equal(database.listCharacterAssetBiographies(project.id, run.id).length, run.plan.biographies.length);
  assert.equal(database.listProjectVisualContractVersions(project.id)[0].workflowRunId, run.id);
  assert.throws(() => service.confirmPlan(project.id, run.id), /来源冲突/);

  const resolvedPlan = {
    ...run.plan,
    sourceConflicts: run.plan.sourceConflicts.map((item) => ({ ...item, resolution: "正式剧本决定已演年龄，原著作为底盘证据保留" })),
  };
  service.updatePlan(project.id, run.id, resolvedPlan);
  const confirmed = service.confirmPlan(project.id, run.id);
  assert.equal(confirmed.identityVariantIds.length, 2);
  const selectedAnchors = resolvedPlan.extractionPreview.items.flatMap((item) =>
    item.variants.filter((variant) => resolvedPlan.selectedSceneAnchorVariantKeys.includes(variant.key)).map((variant) => variant.sceneProfile),
  ).filter(Boolean);
  assert.ok(selectedAnchors.length >= 2 && selectedAnchors.length <= 6);
  const rolesByFamily = new Map();
  for (const anchor of selectedAnchors) rolesByFamily.set(anchor.sceneFamilyId, new Set([...(rolesByFamily.get(anchor.sceneFamilyId) ?? []), anchor.viewRole]));
  for (const roles of rolesByFamily.values()) assert.deepEqual([...roles].sort(), ["front", "reverse"]);

  const definitions = database.listProjectAssetDefinitions(project.id);
  const variants = database.listProjectAssetVariants(project.id);
  const yayaDefinition = definitions.find((item) => item.canonicalName === "芽芽");
  const yayaIdentity = variants.find((item) => item.assetId === yayaDefinition.id && item.variantType === "identity");
  const yayaLook = variants.find((item) => item.assetId === yayaDefinition.id && item.variantType === "look");
  const faceV1 = join(root, "芽芽身份_v1.png");
  const faceV2 = join(root, "芽芽身份_v2.png");
  await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "#f2cfda" } }).png().toFile(faceV1);
  await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "#edb8c9" } }).png().toFile(faceV2);
  database.setProjectAssetReference(yayaIdentity.id, faceV1);
  database.setProjectAssetReference(yayaIdentity.id, faceV2);
  assert.equal(database.getProjectAssetVariant(yayaLook.id).status, "stale");
});

test("asset library import registers in-place files and versions copied files without overwriting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-library-import-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("资料库测试", root, "ming", "明代真人");
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const source = join(root, "旧资产");
  await mkdir(join(source, "人物库", "换装库", "药膳兴家"), { recursive: true });
  await mkdir(join(source, "动物库"), { recursive: true });
  await sharp({ create: { width: 1672, height: 941, channels: 3, background: "#d9b0b4" } }).png().toFile(join(source, "人物库", "芽芽.png"));
  await sharp({ create: { width: 1672, height: 941, channels: 3, background: "#98aa75" } }).png().toFile(join(source, "人物库", "换装库", "药膳兴家", "苏晚_药膳兴家.png"));
  await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#72543b" } }).png().toFile(join(source, "动物库", "球球.png"));
  const preview = previewProjectAssetLibraryImport(database, project.id, source);
  assert.deepEqual(preview.summary, { character: 1, wardrobe: 1, animal: 1, scene: 0, prop: 0, record: 0 });
  const first = applyProjectAssetLibraryImport(database, preview);
  assert.equal(first.applied.length, 3);
  assert.ok(existsSync(first.manifestPath));
  assert.match(await readFile(first.indexPath, "utf8"), /芽芽/);
  const inPlacePreview = previewProjectAssetLibraryImport(database, project.id, join(root, "资料库"));
  assert.ok(inPlacePreview.files.every((item) => item.action === "register_in_place"));

  const secondPreview = previewProjectAssetLibraryImport(database, project.id, source);
  assert.ok(secondPreview.files.every((item) => item.action === "skip_duplicate"));
  const second = applyProjectAssetLibraryImport(database, secondPreview);
  assert.ok(second.manifestPath.includes("_v002"));
  assert.ok(second.applied.every((item) => existsSync(item.destinationPath)));
});

test("character library creates missing people, preserves scar states and imports idempotently from 人物库", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-character-register-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("人物原位测试", root, "ming", "真人明代");
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const library = join(root, "资料库", "人物库");
  const paths = ["苏清禾_有疤.png", "苏清禾_无疤.png", "芽芽.png", "换装库/药膳兴家/芽芽_药膳兴家.png", "换装库/记录/历史图片/芽芽.png"];
  for (const [index, path] of paths.entries()) {
    const full = join(library, path);
    await mkdir(join(full, ".."), { recursive: true });
    await sharp({ create: { width: 1672, height: 941, channels: 3, background: `rgb(${30 + index * 30},120,140)` } }).png().toFile(full);
  }
  const preview = previewProjectAssetLibraryImport(database, project.id, library);
  assert.equal(preview.summary.character, 3);
  assert.equal(preview.summary.wardrobe, 1);
  assert.equal(preview.summary.record, 1);
  const first = applyProjectAssetLibraryImport(database, preview);
  assert.equal(first.applied.length, 4);
  const defs = database.listProjectAssetDefinitions(project.id);
  assert.equal(defs.length, 2);
  const scarId = defs.find((item) => item.canonicalName === "苏清禾").id;
  const scarCards = database.listProjectAssetVariants(project.id).filter((item) => item.assetId === scarId);
  assert.equal(scarCards.length, 2);
  assert.ok(scarCards.find((item) => item.variantType === "identity").imagePath.endsWith("_有疤.png"));
  assert.ok(scarCards.find((item) => item.variantType === "state").imagePath.endsWith("_无疤.png"));
  const before = database.listProjectAssetVariants(project.id).map((item) => [item.id, item.checksum, item.imagePath]);
  applyProjectAssetLibraryImport(database, previewProjectAssetLibraryImport(database, project.id, library));
  assert.deepEqual(database.listProjectAssetVariants(project.id).map((item) => [item.id, item.checksum, item.imagePath]), before);
  assert.equal(database.listProjectAssetGenerationAttempts(project.id).length, 4);
  assert.ok(database.listProjectAssetGenerationAttempts(project.id).every((item) => item.isCurrent && item.review === null));
  assert.ok(database.listProjectAssetVariants(project.id).every((item) => item.imagePath.startsWith(library) && !item.imagePath.includes("历史图片")));
  assert.equal(database.listStoryboardAssetSlots(project.id).length, 0, "library import must not fabricate episodes or shots");
  const changed = { ...preview, files: preview.files.map((file) => ({ ...file, checksum: "invalid" })) };
  assert.throws(() => applyProjectAssetLibraryImport(database, changed), /来源文件已变化/);
});
