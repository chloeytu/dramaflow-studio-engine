import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { strToU8, zipSync } from "fflate";

const { DramaDatabase } = await import("../build-local/server/database.js");
const { WritingService, approvedUploadedScriptContainsEntity, approvedUploadedScriptContainsScene, auditChapterDensity, explicitRevisionEpisodeTargets, humanApprovalBlockingScriptErrors, normalizeEpisodeRuntimeForWriting } = await import("../build-local/server/writing/service.js");
const { estimateShotCapacity, SHOT_CAPACITY_ALGORITHM } = await import("../build-local/server/writing/shot-capacity.js");

test("30-second capacity overlaps light performance with dialogue instead of serialising it", () => {
  const dialogue = `第1集\n1-1 屋内 日/内\n人物：甲、乙\n甲：${"我已经把整件事情查清楚了，你现在只需要告诉我真相。".repeat(5)}\n乙：${"你想知道真相，就先看完桌上的证据。".repeat(5)}`;
  const withLightPerformance = `${dialogue}\n△ 甲皱眉，低头看向桌上的纸，伸手拿起证据。\n△ 乙抿唇，握紧杯子，点头。`;
  const base = estimateShotCapacity(dialogue);
  const performed = estimateShotCapacity(withLightPerformance);
  assert.equal(performed.algorithm, SHOT_CAPACITY_ALGORITHM);
  assert.ok(performed.parallelActionGrossSeconds > 0);
  assert.equal(performed.uncoveredParallelActionSeconds, 0);
  assert.equal(performed.estimatedSeconds, base.estimatedSeconds);
  assert.equal(performed.baselineShotCount, base.baselineShotCount);
});

test("30-second capacity counts action contact, spatial transition and readable result independently", () => {
  const estimate = estimateShotCapacity(`第1集\n1-1 院子 日/外\n△ 甲狂奔到门口，撞开木门。\n△ 乙扑向甲，甲格挡后将乙摔倒。\n△ 甲打开木盒，露出里面的密信。`);
  assert.equal(estimate.dialogueSeconds, 0);
  assert.ok(estimate.standaloneActionLines >= 3);
  assert.ok(estimate.standaloneActionSeconds > 4);
  assert.ok(estimate.resultReadSeconds > 1);
});
const { WritingAutomationCoordinator, shotBreakdownFileProgress } = await import("../build-local/server/writing/automation.js");
const { writingModelRoute, WRITING_RUNTIME_POLICY } = await import("../build-local/server/agent-policy.js");
const { analyzeShortDramaScript, collectScripts, episodeNumberForArtifactTextFile, episodeNumberFromName, estimateScriptDuration, parseNovelChapters } = await import("../build-local/server/writing/parser.js");

test("approved artifact text files keep authoritative episode order for Chinese imported filenames", () => {
  const episodes = [1, 2, 3, 4, 5];
  assert.equal(episodeNumberForArtifactTextFile({ path: "/project/c098c694efd50cfb-第001集_雪窝里还有气.txt" }, 0, episodes), 1);
  assert.equal(episodeNumberForArtifactTextFile({ path: "/project/hash-第005集.txt" }, 4, episodes), 5);
  assert.equal(episodeNumberForArtifactTextFile({ path: "/project/hash-第005集.txt" }, 0, episodes), 5);
  assert.equal(episodeNumberForArtifactTextFile({ path: "/project/EP012.txt", episodeNumber: 12 }, 0, [99]), 12);
});

test("direct-import scene validation accepts only source-proven composed subdivisions", () => {
  const script = `第5集

5-1 午 内 苏家老宅堂屋

△王氏站在院门口，当着亲族拉住苏晚。`;
  assert.equal(approvedUploadedScriptContainsScene("苏家老宅院门口", script), true);
  assert.equal(approvedUploadedScriptContainsScene("苏家老宅后花园", script), false);
  assert.equal(approvedUploadedScriptContainsScene("陌生宅院门口", script), false);
});
const { analyzeAnimatedContentSafety } = await import("../build-local/server/writing/content-safety.js");
const { analyzeDialogueNaturalness } = await import("../build-local/server/writing/dialogue-naturalness.js");
const { buildHumanReview, extractedSourceChapterRange } = await import("../build-local/server/writing/human-review.js");
const { validateWritingOutput } = await import("../build-local/server/writing/schemas.js");
const { parseDevelopmentAssetPlan } = await import("../build-local/server/development-assets.js");
const { validateExecutionScriptAlignment } = await import("../build-local/server/execution-script-alignment.js");
const { readScriptBuilder, readBuilderSource } = await import("../build-local/server/writing/builder.js");

const digest = (value) => createHash("sha256").update(value).digest("hex");

test("30-second breakdown envelope allows script-adaptive shot counts", () => {
  const episode = (number, shotCount, targetSeconds = 90) => ({
    episode: number,
    targetSeconds,
    shotCount,
    cleanTextPath: `/tmp/EP${String(number).padStart(3, "0")}.txt`,
  });
  const envelope = (shotCount, targetSeconds = 90) => ({
    schemaVersion: "1.0",
    artifactId: "shot-density-test",
    artifactType: "shot-breakdown",
    version: 1,
    projectId: "00000000-0000-4000-8000-000000000001",
    generatedAt: new Date().toISOString(),
    sourceManifestSha256: "a".repeat(64),
    markdownSha256: "b".repeat(64),
    status: "awaiting_human",
    data: {
      batchStart: 36,
      batchEnd: 40,
      breakdownMode: "30s",
      secondsPerShot: 30,
      episodes: [36, 37, 38, 39, 40].map((number) => episode(number, shotCount, targetSeconds)),
    },
  });
  assert.doesNotThrow(() => validateWritingOutput("shot_breakdown", envelope(1, 30)));
  assert.doesNotThrow(() => validateWritingOutput("shot_breakdown", envelope(3)));
  assert.doesNotThrow(() => validateWritingOutput("shot_breakdown", envelope(4, 120)));
  assert.doesNotThrow(() => validateWritingOutput("shot_breakdown", envelope(4)));
  assert.doesNotThrow(() => validateWritingOutput("shot_breakdown", envelope(13, 390)));
});

test("shot breakdown envelope accepts one to five uploaded episodes", () => {
  const envelope = (episodes) => ({
    schemaVersion: "1.0",
    artifactId: "variable-upload-breakdown",
    artifactType: "shot-breakdown",
    version: 1,
    projectId: "00000000-0000-4000-8000-000000000001",
    generatedAt: new Date().toISOString(),
    sourceManifestSha256: "a".repeat(64),
    markdownSha256: "b".repeat(64),
    status: "awaiting_human",
    data: {
      batchStart: episodes[0],
      batchEnd: episodes.at(-1),
      breakdownMode: "30s",
      secondsPerShot: 30,
      episodes: episodes.map((episode) => ({
        episode,
        targetSeconds: 90,
        shotCount: 3,
        cleanTextPath: `/tmp/EP${String(episode).padStart(3, "0")}.txt`,
      })),
    },
  });
  assert.doesNotThrow(() => validateWritingOutput("shot_breakdown", envelope([7])));
  assert.doesNotThrow(() => validateWritingOutput("shot_breakdown", envelope([11, 12])));
  assert.throws(() => validateWritingOutput("shot_breakdown", envelope([1, 3])), /拆镜批次必须连续/);
});

async function fixture({ configured = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-writing-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  await mkdir(join(root, "project"));
  const project = database.createProject("writing", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  if (configured) {
    database.saveAdaptationConfig(project.id, { seasonEpisodeCount: 100, sourceChapterStart: 1, sourceChapterEnd: 220, targetEpisodeSec: 90, minNewEpisodeSec: 50, maxNewEpisodeSec: 105, format: "测试格式", genreMode: "测试类型", theme: "测试主题" });
    for (let episode = 1; episode <= 100; episode++) database.upsertEpisodeWritingState(project.id, episode, { status: "queued" });
  }
  const service = new WritingService(database);
  return { root, database, project, service };
}

test("builder source handles full-width indentation and explicit volume restarts without hiding duplicate chapters", () => {
  const text = "　　## 第一章 雪窝\n孩子抱住松鼠。\n　　## 第二章 收养\n妈妈接过孩子。\n　　## 第一卷：古墓线索\n　　### 第一章 青砖\n青砖留下印记。\n　　## 第二卷：古墓开启\n　　### 第二章 石门\n石门打开。";
  const chapters = parseNovelChapters("doc", digest(text), text);
  assert.deepEqual(chapters.map(item => item.chapterNumber), [1, 2, 3, 4]);
  assert.match(chapters[2].title, /第一卷.*第一章|第一卷.*第1章/);
  assert.equal(chapters[1].beats.some(item => item.sourceText.includes("第一卷")), false);
  assert.equal(chapters[2].checksum, digest("青砖留下印记。"));
  assert.throws(() => parseNovelChapters("d", "s", "第一章 A\n正文\n第一章 B\n正文"), /重复章节/);
  assert.throws(() => parseNovelChapters("d", "s", "第一卷 开始\n第一章 A\n第一章 B"), /重复章节/);
  assert.deepEqual(parseNovelChapters("d", "s", "第一章 A\n正文\n第三章 C\n正文").map(item => item.chapterNumber), [1, 3]);
  const dividerExport = "书名：测试\n----------------------------------------\n第1章 A\n正文A\n----------------------------------------\n第2 缺少章字\n正文B\n----------------------------------------\n第3章 C\n正文C";
  const repaired = parseNovelChapters("d", digest(dividerExport), dividerExport);
  assert.deepEqual(repaired.map(item => item.chapterNumber), [1, 2, 3]);
  assert.equal(repaired[1].title, "缺少章字");
  assert.equal(repaired[1].checksum, digest("正文B"));
  assert.deepEqual(parseNovelChapters("d", "s", "第一章 A\n正文\n第2 这只是正文行\n继续正文").map(item => item.chapterNumber), [1]);
});

test("builder import validates before registration and idempotently preserves annotated beats", async t => {
  const { root, database, project, service } = await fixture(); t.after(() => database.close());
  const path = join(root, "novel.txt");
  await writeFile(path, "没有章节的资料手册");
  assert.throws(() => service.importNovel(project.id, path), /没有识别/);
  assert.equal(database.listSourceDocuments(project.id).length, 0);
  await writeFile(path, "　　## 第一章 获救\n雪地里，一个孩子抬起手。\n　　## 第一卷 新生活\n　　### 第一章 收养\n妈妈把孩子抱紧。");
  const first = service.importNovel(project.id, path);
  const chapters = database.listSourceChapters(first.document.id);
  chapters[0].beats[0].conflict = "成人要不要收养孩子";
  database.replaceSourceChapters(first.document.id, chapters);
  const second = service.importNovel(project.id, path);
  assert.equal(first.document.id, second.document.id);
  assert.equal(database.listSourceDocuments(project.id).length, 1);
  assert.equal(database.listSourceChapters(first.document.id)[0].beats[0].conflict, "成人要不要收养孩子");
  assert.equal(readScriptBuilder(database, project.id).sources[0].snapshotStatus, "verified");
  assert.equal(database.listWritingRuns(project.id).length, 0);

  const dividerPath = join(root, "divider-novel.txt");
  const dividerSource = "书名：测试\n----------------------------------------\n第1章 A\n正文A\n----------------------------------------\n第2 缺少章字\n正文B\n----------------------------------------\n第3章 C\n正文C";
  await writeFile(dividerPath, dividerSource);
  const indexed = service.importNovel(project.id, dividerPath);
  const incomplete = database.listSourceChapters(indexed.document.id);
  incomplete[0].beats[0].conflict = "保留的人工标注";
  database.replaceSourceChapters(indexed.document.id, [incomplete[0], incomplete[2]]);
  const reindexed = service.importNovel(project.id, dividerPath);
  assert.equal(reindexed.reindexed, true);
  assert.deepEqual(database.listSourceChapters(indexed.document.id).map(item => item.chapterNumber), [1, 2, 3]);
  assert.equal(database.listSourceChapters(indexed.document.id)[0].beats[0].conflict, "保留的人工标注");
});

test("builder original preview uses verified bytes, project isolation and original line evidence", async t => {
  const { root, database, project, service } = await fixture(); t.after(() => database.close());
  const path = join(root, "novel.txt");
  const source = "书名：示例\n\n　　## 第一章 获救\n孩子伸手。\n\n　　## 第二章 收养\n妈妈抱起她。";
  await writeFile(path, source);
  const { document } = service.importNovel(project.id, path);
  const view = readBuilderSource(database, project.id, document.id, 2);
  assert.equal(view.selected.startLine, 6);
  assert.equal(view.selected.endLine, 7);
  assert.match(view.selected.text, /妈妈抱起她/);
  const other = database.createProject("other", join(root, "other"));
  ensureFixtureDirectory(other.rootPath, { recursive: true });
  assert.throws(() => readBuilderSource(database, other.id, document.id, 2), /本项目/);
  assert.throws(() => readBuilderSource(database, project.id, document.id, 9), /章节不存在/);
  await writeFile(path, `${source}\n外部修改`);
  assert.equal(readScriptBuilder(database, project.id).sources[0].originalStatus, "changed");
  assert.doesNotMatch(readBuilderSource(database, project.id, document.id, 2).selected.text, /外部修改/);
  await writeFile(document.snapshotPath, "被改坏的快照");
  assert.equal(readScriptBuilder(database, project.id).sources[0].snapshotStatus, "changed");
  assert.throws(() => readBuilderSource(database, project.id, document.id, 1), /摘要不符/);
});

test("builder has no implicit configuration or writes on inspection", async t => {
  const { database, project } = await fixture({ configured: false }); t.after(() => database.close());
  assert.throws(() => database.saveAdaptationConfig(project.id), /尚未确认/);
  const before = database.db.prepare("SELECT total_changes() AS count").get().count;
  const state = readScriptBuilder(database, project.id);
  assert.equal(state.config, null);
  assert.equal(state.requirementsDraft, null);
  assert.equal(state.requirementsConfirmed, null);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  assert.equal(database.db.prepare("SELECT total_changes() AS count").get().count, before);
});

test("builder HTTP reads enforce source ownership and the old settings route is read-only", async t => {
  const { root, database, project } = await fixture();
  const { buildApp } = await import("../build-local/server/app.js");
  const { Scheduler } = await import("../build-local/server/scheduler.js");
  const { MockPlatformAdapter } = await import("../build-local/server/platforms/mock-adapter.js");
  const adapter = new MockPlatformAdapter("jimeng", () => 1, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const app = await buildApp({ database, scheduler, adapter: () => adapter });
  t.after(async () => { scheduler.stop(); await app.close(); database.close(); });
  const prefix = `/api/writing/projects/${project.id}`;
  const path = join(root, "source.txt"); await writeFile(path, "第一章 雪窝\n孩子抱住松鼠。");
  const imported = await app.inject({ method: "POST", url: `${prefix}/source/import-path`, payload: { path } });
  assert.equal(imported.statusCode, 200);
  const documentId = imported.json().document.id;
  const state = await app.inject({ method: "GET", url: `${prefix}/builder` });
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().sources[0].chapterCount, 1);
  const source = await app.inject({ method: "GET", url: `${prefix}/builder/sources/${documentId}?chapter=1` });
  assert.match(source.json().selected.text, /孩子抱住松鼠/);
  const other = database.createProject("另一个项目", join(root, "other"));
  ensureFixtureDirectory(other.rootPath, { recursive: true });
  const forbidden = await app.inject({ method: "GET", url: `/api/writing/projects/${other.id}/builder/sources/${documentId}` });
  assert.equal(forbidden.statusCode, 404);
  const stale = await app.inject({ method: "PATCH", url: `${prefix}/config`, payload: { theme: "不能覆盖", expectedUpdatedAt: "2000-01-01T00:00:00.000Z" } });
  assert.equal(stale.statusCode, 410);
  assert.match(stale.json().error, /旧项目配置入口已退役/);
  assert.equal(database.listWritingRuns(project.id).length, 0);
});

test("three-episode development draft creates project assets before the five-episode writing gate", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const source = `# 中文开发稿

## 第1集《重逢》
### 1-1 外景·屋顶片场·夜
人物：Chloey、Mika、导演、工作人员
△Mika穿着Chloey的戏服，戴着头盔和护目镜，从安全绳旁跳向落地垫。

### 1-2 外景·Blackthorne校园·十年前·日
人物：少年Chloey、少年Mika、校警、学生、乐队
△学生们穿着同一所学校的制服起哄，乐队站在看台前。

## 第2集《合约》
### 2-1 内景·医疗帐篷·夜
人物：Chloey、Mika、医生
△医生合上药箱，Mika右肩撞伤。

### 2-2 内景·后勤走廊·连续
人物：Chloey、Mika、两名Vale保镖
△两名Vale保镖一前一后合拢。

## 第3集《事故》
### 3-1 外景·屋顶片场·日
人物：Chloey、Mika、Jordan、导演、工作人员
△Mika的安全绳拉紧，她跌上气垫，戏服着火并烧伤。
`;
  const parsed = parseDevelopmentAssetPlan(source);
  assert.equal(parsed.summary.episodeCount, 3);
  assert.equal(parsed.summary.requiredReferenceCount, 4);
  const individualKeys = new Set(parsed.definitions.filter((item) => item.kind === "character_individual").map((item) => item.key));
  const individualVariants = parsed.variants.filter((item) => individualKeys.has(item.assetKey));
  assert.equal(individualVariants.every((item) => /横向16:9/.test(item.generationPrompt)), true);
  assert.equal(individualVariants.every((item) => /固定角色资产图版式·9列×2行/.test(item.generationPrompt)), true);
  assert.equal(individualVariants.every((item) => /正面全身和左侧全身的面部必须用纯白/.test(item.generationPrompt)), true);
  assert.equal(individualVariants.every((item) => /背面全身不加脸部遮挡/.test(item.generationPrompt)), true);
  assert.equal(individualVariants.every((item) => !/6种表情|4种全身动作/.test(item.generationPrompt)), true);
  assert.equal(individualVariants.every((item) => !/整图总体比例必须为竖向9[:：]16|只保留竖向9:16/.test(item.generationPrompt)), true);
  assert.match(parsed.variants.find((item) => item.key === "character:Chloey:A18-L001").generationPrompt, /精纺羊毛|牛津纺/);
  assert.match(parsed.variants.find((item) => item.key === "character:Mika:A28-L001").generationPrompt, /Cordura|功能/);
  const doctor = parsed.definitions.find((item) => item.canonicalName === "片场医生");
  assert.equal(doctor.kind, "character_individual");
  const guards = parsed.definitions.find((item) => item.canonicalName === "Vale保镖们");
  assert.equal(guards.kind, "character_ensemble");
  assert.equal(guards.groupProfile.memberCount, 2);
  assert.equal(guards.groupProfile.garmentVariance, "slight");
  const students = parsed.definitions.find((item) => item.canonicalName === "学生们");
  assert.deepEqual(students.groupProfile.sharedPalette, ["藏蓝", "象牙白", "酒红"]);
  assert.equal(students.groupProfile.distinctFaces, true);
  assert.equal(parsed.definitions.some((item) => item.canonicalName === "校警"), true);
  assert.equal(parsed.definitions.some((item) => item.canonicalName === "学校乐队"), true);
  assert.equal(parsed.definitions.some((item) => item.kind === "crowd"), false);

  const path = join(root, "EP01-03_development_draft.md");
  await writeFile(path, source, "utf8");
  const applied = service.importDevelopmentAssets(project.id, path);
  assert.equal(applied.preview.summary.episodeCount, 3);
  assert.equal(applied.plan.status, "blocked");
  assert.equal(database.listProjectAssetPlans(project.id).length, 1);
  assert.equal(database.listProjectAssetOccurrences(project.id).some((item) => item.episodeNumber === 3), true);
  const core = database.listProjectAssetVariants(project.id).filter((variant) => {
    const definition = database.listProjectAssetDefinitions(project.id).find((item) => item.id === variant.assetId);
    return ["Chloey", "Mika"].includes(definition?.canonicalName) && /^(?:A18|A28)-L001$/.test(variant.variantCode);
  });
  assert.equal(core.length, 4);
  assert.equal(core.every((variant) => variant.status === "needs_reference"), true);
  const slots = database.listStoryboardAssetSlots(project.id);
  assert.equal(slots.length, applied.preview.summary.variantCount);
  assert.equal(slots.every((slot) => slot.projectAssetVariantId), true);
  assert.equal(slots.some((slot) => slot.assetClass === "cohesive_ensemble"), true);
  assert.equal(slots.some((slot) => slot.entityName.startsWith("校警 ·")), true);
  assert.equal(slots.some((slot) => slot.entityName.startsWith("学校乐队 ·")), true);
  service.importDevelopmentAssets(project.id, path);
  const reappliedSlots = database.listStoryboardAssetSlots(project.id);
  assert.equal(reappliedSlots.length, applied.preview.summary.variantCount);
  assert.equal(reappliedSlots.some((slot) => slot.entityName.startsWith("Blackthorne校警")), false);
  assert.equal(database.listWritingArtifacts(project.id, "episode_batch").length, 0);

  const chloeyAdult = core.find((variant) => {
    const definition = database.listProjectAssetDefinitions(project.id).find((item) => item.id === variant.assetId);
    return definition?.canonicalName === "Chloey" && variant.variantCode === "A28-L001";
  });
  const identityPath = join(root, "chloey-adult-reference.png");
  await writeFile(identityPath, "identity-reference", "utf8");
  database.setProjectAssetReference(chloeyAdult.id, identityPath);
  assert.equal(database.getProjectAssetVariant(chloeyAdult.id).imagePath, identityPath);
  assert.equal(database.getProjectAssetVariant(chloeyAdult.id).status, "ready");
  const uploadedIdentitySlot = database.listStoryboardAssetSlots(project.id)
    .find((slot) => slot.projectAssetVariantId === chloeyAdult.id);
  assert.equal(uploadedIdentitySlot.imagePath, identityPath);
  assert.equal(uploadedIdentitySlot.state, "uploaded");
  const board = database.createCharacterCostumeBoard(chloeyAdult.id, "EP001 · 1-1", "work");
  const boardSlot = database.getStoryboardAssetSlot(board.sourceSlotId);
  assert.equal(boardSlot.assetClass, "costume_board");
  assert.match(boardSlot.assetProfile.generationPrompt, /严格排列5套方案/);
  assert.match(boardSlot.assetProfile.generationPrompt, /不要发饰，不要耳环/);
  const boardPath = join(root, "chloey-five-costumes.png");
  await writeFile(boardPath, "five-costume-board", "utf8");
  database.updateStoryboardAssetSlot(boardSlot.id, { state: "generated", imagePath: boardPath });
  assert.equal(database.getCharacterCostumeBoard(board.id).status, "ready");
  const selected = database.selectCharacterCostumeOption(board.id, 3);
  assert.equal(selected.reused, false);
  assert.equal(selected.variant.variantCode, "A28-L002");
  assert.match(selected.variant.generationPrompt, /图片2中从左数第3套/);
  assert.match(selected.variant.generationPrompt, /不要发饰，不要耳环/);
  assert.equal(selected.slot.assetProfile.selectedCostumeBoardId, board.id);
  assert.equal(selected.slot.assetProfile.selectedCostumeOption, 3);
  assert.equal(database.getProjectAssetVariant(chloeyAdult.id).id, chloeyAdult.id);
  const repeated = database.selectCharacterCostumeOption(board.id, 3);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.variant.id, selected.variant.id);
});

test("English execution script may replace dialogue bodies but cannot change Chinese production structure", () => {
  const development = `## 第1集《重逢》
### 1-1 外景·屋顶片场·夜
人物：Chloey、Mika
△Chloey冲到Mika身边。
CHLOEY（失声急喊）：停！把火关了！
MIKA（轻声说）：好久不见，Chloey。`;
  const execution = development
    .replace("停！把火关了！", "Cut! Kill the fire!")
    .replace("好久不见，Chloey。", "Long time no see, Chloey.");
  const passed = validateExecutionScriptAlignment(development, execution);
  assert.equal(passed.passed, true);
  assert.equal(passed.dialogueLanguage, "en-US");
  assert.deepEqual(passed.dialogueLines.map((item) => item.key), [
    "EP001:1-1:CHLOEY:001",
    "EP001:1-1:MIKA:001",
  ]);
  const changedAction = execution.replace("△Chloey冲到Mika身边。", "△Mika先离开屋顶。 ");
  const failed = validateExecutionScriptAlignment(development, changedAction);
  assert.equal(failed.passed, false);
  assert.equal(failed.errors.some((item) => item.code === "structure_or_action_changed"), true);
});

test("uploaded scripts become approved five-episode batches ready for 15/30-second breakdown", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  database.saveAdaptationConfig(project.id, {
    contractRevision: "dramaflow-season-v4",
    priorSeasonPolicy: "none",
    selectedSourceEnd: null,
  });
  const scriptDir = join(root, "uploaded-scripts");
  await (await import("node:fs/promises")).mkdir(scriptDir);
  await writeFile(
    join(scriptDir, "完整剧本.md"),
    Array.from({ length: 5 }, (_, index) => {
      const episode = index + 1;
      return `第${episode}集\n1-1 客厅 日/内\n人物：甲、乙\n甲：这是第${episode}集。\n乙：继续。`;
    }).join("\n\n"),
    "utf8",
  );
  const imported = service.importScripts(project.id, scriptDir);
  assert.deepEqual(imported.recognizedEpisodes, [1, 2, 3, 4, 5]);
  assert.equal(imported.completeBatches.length, 1);
  assert.deepEqual(imported.incompleteBatches, []);
  const batch = imported.artifacts[0];
  assert.equal(batch.scopeKey, "EP001-005");
  assert.equal(batch.status, "approved");
  assert.equal(batch.metadata.directScriptImport, true);
  assert.deepEqual(batch.metadata.episodeNumbers, [1, 2, 3, 4, 5]);
  for (let episode = 1; episode <= 5; episode += 1) {
    assert.equal(database.getEpisodeWritingState(project.id, episode)?.approvedArtifactId, batch.id);
  }
  const historicalPath = join(root, "historical-event-graph.json");
  const historicalText = JSON.stringify({ data: { historical: true } });
  await writeFile(historicalPath, historicalText, "utf8");
  const historical = database.createWritingArtifact({
    projectId: project.id,
    kind: "event_graph",
    scopeKey: "historical-only",
    path: historicalPath,
    checksum: digest(historicalText),
    contractRevision: "toonflow-hybrid-v3",
    metadata: { historical: true },
  });
  const historicalBefore = database.getWritingArtifact(historical.id);
  const run = service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
  });
  assert.deepEqual(
    service.summary(project.id).runs.find((item) => item.id === run.id)?.inputArtifactIds,
    [batch.id],
    "the workbench summary must expose run lineage so a later script import does not retry this manifest",
  );
  const manifest = JSON.parse(await readFile(run.manifestPath, "utf8"));
  assert.equal(manifest.contractRevision, "direct-script-shot-breakdown-v1");
  assert.equal(manifest.config.sourceAuthority, "uploaded-episode-script-text-only");
  assert.equal(manifest.config.preserveScriptVerbatim, true);
  assert.deepEqual([...new Set(manifest.inputFiles.map((item) => item.kind))], ["episode_batch-script-text"]);
  assert.equal(manifest.parameters.completeEpisodeCoverageRequired, true);
  assert.equal(manifest.parameters.breakdownMode, "30s");
  assert.deepEqual(manifest.parameters.episodeTargets.map((item) => item.episode), [1, 2, 3, 4, 5]);
  assert.deepEqual(manifest.expectedOutputs[0].textPaths.map((path) => path.match(/EP\d{3}\.txt$/)?.[0]), [
    "EP001.txt", "EP002.txt", "EP003.txt", "EP004.txt", "EP005.txt",
  ]);
  const prompt = new URL(run.codexDeepLink).searchParams.get("prompt");
  assert.match(prompt, /不是网文改编、续写、审稿或新季规划任务/);
  assert.match(prompt, /完整正文/);
  assert.doesNotMatch(prompt, /独立新季硬合同/);
  assert.doesNotMatch(prompt, /必须使用技能 sixreel/);
  assert.doesNotMatch(prompt, /张煜|沈酥月|小肥|阿花|阿珍|荒岛2|EP01[–-](?:60|100)/);
  assert.deepEqual(database.getWritingArtifact(historical.id), historicalBefore);

  const interruptedDraft = "场景1-1 shot 01 客厅 日/内\n【剧本】\n甲：这是第1集。";
  await writeFile(manifest.expectedOutputs[0].textPaths[0], interruptedDraft, "utf8");
  database.updateWritingRun(run.id, {
    status: "failed",
    errorMessage: "核心服务重启后后台进程已失联",
    progressMessage: "后台进程已失联，任务已自动结案，可重新生成",
  });
  const resumedRetry = service.retryRun(project.id, run.id);
  const resumedManifest = JSON.parse(await readFile(resumedRetry.manifestPath, "utf8"));
  assert.equal(await readFile(resumedManifest.expectedOutputs[0].textPaths[0], "utf8"), interruptedDraft);
  assert.equal((await readdir(join(resumedManifest.outputDir))).length, 1, "only retained per-episode drafts should be copied into the fresh retry");

  const priorBreakdownText = JSON.stringify({ data: { breakdownMode: "30s" } });
  const priorBreakdownPath = join(root, "prior-breakdown.json");
  await writeFile(priorBreakdownPath, priorBreakdownText, "utf8");
  const priorBreakdownFiles = [];
  for (let episode = 1; episode <= 5; episode += 1) {
    const path = join(project.rootPath, `prior-EP${String(episode).padStart(3, "0")}.txt`);
    const text = `场景${episode}-1 shot 01 客厅 日/内\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 中景，固定拍摄。`;
    await writeFile(path, text, "utf8");
    priorBreakdownFiles.push({ path, sha256: digest(text) });
  }
  const priorBreakdown = database.createWritingArtifact({
    projectId: project.id,
    kind: "shot_breakdown",
    scopeKey: batch.scopeKey,
    path: priorBreakdownPath,
    checksum: digest(priorBreakdownText),
    metadata: {
      breakdownMode: "30s",
      episodeNumbers: [1, 2, 3, 4, 5],
      shotCounts: { 1: 3, 2: 3, 3: 4, 4: 3, 5: 3 },
      textFiles: priorBreakdownFiles,
    },
    inputArtifactIds: [batch.id],
  });
  const shotCountTargets = [
    { episode: 1, shotCount: 2 },
    { episode: 2, shotCount: 2 },
    { episode: 3, shotCount: 3 },
    { episode: 4, shotCount: 2 },
    { episode: 5, shotCount: 2 },
  ];
  const remakeRun = service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
    sourceBreakdownArtifactId: priorBreakdown.id,
    shotCountTargets,
    remakeEpisodeNumbers: [3],
    remakeInstruction: "打斗连续，不要拆碎",
  });
  const remakeManifest = JSON.parse(await readFile(remakeRun.manifestPath, "utf8"));
  assert.equal(remakeManifest.parameters.sourceBreakdownArtifactId, priorBreakdown.id);
  assert.deepEqual(remakeManifest.parameters.shotCountTargets, shotCountTargets);
  assert.deepEqual(remakeManifest.parameters.remakeEpisodeNumbers, [3]);
  assert.equal(remakeManifest.inputFiles.filter((item) => item.kind === "source-shot-breakdown-text").length, 5);
  assert.equal(remakeRun.expectedSchema.sourceBreakdownArtifactId, priorBreakdown.id);
  assert.deepEqual(remakeRun.expectedSchema.shotCountTargets, shotCountTargets);
  const remakePrompt = new URL(remakeRun.codexDeepLink).searchParams.get("prompt");
  assert.match(remakePrompt, /本次逐集目标条数是硬合同/);
  assert.match(remakePrompt, /只重做 EP003/);
  assert.match(remakePrompt, /其余集不是本次修改对象/);
  assert.match(remakePrompt, /EP001=2条/);
  assert.match(remakePrompt, /打斗连续，不要拆碎/);
  assert.match(remakePrompt, /禁止删剧情、删台词、删关键动作/);

  const feedbackRun = service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
    sourceBreakdownArtifactId: priorBreakdown.id,
    remakeEpisodeNumbers: [1],
    remakeInstruction: "第一集只需要3段shot就够了",
  });
  const feedbackManifest = JSON.parse(await readFile(feedbackRun.manifestPath, "utf8"));
  assert.deepEqual(feedbackManifest.parameters.remakeEpisodeNumbers, [1]);
  assert.deepEqual(feedbackManifest.parameters.shotCountTargets, []);
  const feedbackPrompt = new URL(feedbackRun.codexDeepLink).searchParams.get("prompt");
  assert.match(feedbackPrompt, /只重做 EP001/);
  assert.match(feedbackPrompt, /第一集只需要3段shot就够了/);
  assert.doesNotMatch(feedbackPrompt, /本次逐集目标条数是硬合同/);

  const singleTargetRun = service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
    sourceBreakdownArtifactId: priorBreakdown.id,
    shotCountTargets: [{ episode: 3, shotCount: 3 }],
    remakeEpisodeNumbers: [3],
    remakeInstruction: "只调整第三集",
  });
  const singleTargetManifest = JSON.parse(await readFile(singleTargetRun.manifestPath, "utf8"));
  assert.deepEqual(singleTargetManifest.parameters.shotCountTargets, [{ episode: 3, shotCount: 3 }]);

  assert.throws(() => service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
    sourceBreakdownArtifactId: priorBreakdown.id,
    shotCountTargets: shotCountTargets.slice(0, 4),
  }), /逐集完整覆盖/);

});

test("a single uploaded episode is immediately ready for breakdown", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const scriptPath = join(root, "EP007.txt");
  await writeFile(scriptPath, "第7集\n7-1 客厅 日/内\n人物：甲、乙\n甲：现在开始。\n乙：好。", "utf8");

  const imported = service.importScripts(project.id, scriptPath, { extractProjectAssets: false });
  assert.deepEqual(imported.recognizedEpisodes, [7]);
  assert.deepEqual(imported.incompleteBatches, []);
  assert.deepEqual(imported.completeBatches.map((batch) => batch.scopeKey), ["EP007"]);
  const batch = imported.artifacts[0];
  assert.deepEqual(batch.metadata.episodeNumbers, [7]);
  assert.equal(database.getEpisodeWritingState(project.id, 7)?.approvedArtifactId, batch.id);

  const run = service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: "EP007",
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
  });
  const manifest = JSON.parse(await readFile(run.manifestPath, "utf8"));
  assert.equal(manifest.config.batchSize, 1);
  assert.deepEqual(manifest.parameters.episodeTargets.map((item) => item.episode), [7]);
  assert.deepEqual(manifest.expectedOutputs[0].textPaths.map((path) => path.match(/EP\d{3}\.txt$/)?.[0]), ["EP007.txt"]);

  const nextScriptPath = join(root, "EP008.txt");
  await writeFile(nextScriptPath, "第8集\n8-1 客厅 日/内\n人物：甲\n甲：接着处理。", "utf8");
  const nextImport = service.importScripts(project.id, nextScriptPath, { extractProjectAssets: false });
  assert.deepEqual(nextImport.completeBatches.map((item) => item.scopeKey), ["EP008"]);
  assert.equal(database.getEpisodeWritingState(project.id, 7)?.approvedArtifactId, batch.id);
  assert.equal(database.getEpisodeWritingState(project.id, 8)?.approvedArtifactId, nextImport.artifacts[0].id);
});

test("a whole script folder is recognized and split only at five-episode worker limits", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const scriptDir = join(root, "whole-season-folder");
  await mkdir(scriptDir);
  for (let episode = 1; episode <= 12; episode += 1) {
    await writeFile(
      join(scriptDir, `EP${String(episode).padStart(3, "0")}.txt`),
      `第${episode}集\n${episode}-1 客厅 日/内\n人物：甲\n甲：这是第${episode}集。`,
      "utf8",
    );
  }

  const imported = service.importScripts(project.id, scriptDir, { extractProjectAssets: false });
  assert.deepEqual(imported.recognizedEpisodes, Array.from({ length: 12 }, (_, index) => index + 1));
  assert.deepEqual(imported.completeBatches.map((batch) => batch.scopeKey), [
    "EP001-005", "EP006-010", "EP011-012",
  ]);
  assert.deepEqual(imported.incompleteBatches, []);
  assert.deepEqual(imported.artifacts.at(-1).metadata.episodeNumbers, [11, 12]);
});

test("single-episode feedback does not submit untouched episode shot counts", async () => {
  const pageSource = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  const start = pageSource.indexOf("const submitEpisodeBreakdownFeedback = async () =>");
  const end = pageSource.indexOf("const visibleBreakdowns =", start);
  assert.ok(start >= 0 && end > start);
  const handler = pageSource.slice(start, end);
  assert.match(handler, /remakeEpisodeNumbers: \[episodeEditor\.episodeNumber\]/);
  assert.doesNotMatch(handler, /shotCountTargets/);
});

test("targeted remake callback carries exact untouched episodes without revalidating them", async () => {
  const serviceSource = await readFile(new URL("../server/writing/service.ts", import.meta.url), "utf8");
  const start = serviceSource.indexOf("if (remakeEpisodeNumbers.size && !remakeEpisodeNumbers.has(episode)) {");
  const end = serviceSource.indexOf("const parsedShots = parseStoryboardDocument(", start);
  assert.ok(start >= 0 && end > start);
  const untouchedBranch = serviceSource.slice(start, end);
  assert.match(untouchedBranch, /必须与旧拆镜逐字一致/);
  assert.match(untouchedBranch, /continue;/);
  const importLoop = serviceSource.indexOf("const files = (values.textFiles ?? []).slice().sort");
  const importCall = serviceSource.indexOf("this.database.importStoryboardDocument", importLoop);
  const importBranch = serviceSource.slice(importLoop, importCall);
  assert.match(importBranch, /remakeEpisodeNumbers\.size && !remakeEpisodeNumbers\.has\(episode\)/);
  assert.match(importBranch, /continue;/);
  assert.match(serviceSource, /latestBreakdownForRebase/);
  assert.match(serviceSource, /effectiveTextFiles/);
  assert.match(serviceSource, /effectiveShotCounts/);
  assert.match(serviceSource, /rebasedFromBreakdownArtifactId/);
  assert.match(serviceSource, /scopeIdsByEpisode/);
});

test("only disjoint targeted episode remakes may share one project execution slot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-targeted-concurrency-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = async (name, remakeEpisodeNumbers) => {
    const path = join(root, `${name}.json`);
    await writeFile(path, JSON.stringify({ parameters: { remakeEpisodeNumbers } }), "utf8");
    return { stage: "shot_breakdown", manifestPath: path };
  };
  const { disjointTargetedRemakes } = await import("../build-local/server/writing/automation.js");
  const ep1 = await manifest("ep1", [1]);
  const ep2 = await manifest("ep2", [2]);
  const ep1Again = await manifest("ep1-again", [1]);
  const wholeBatch = await manifest("whole", []);
  assert.equal(disjointTargetedRemakes(ep1, [ep2]), true);
  assert.equal(disjointTargetedRemakes(ep1, [ep1Again]), false);
  assert.equal(disjointTargetedRemakes(ep1, [wholeBatch]), false);
});

test("shot breakdown uses one immutable project batch, supports a short final batch and stays idempotent", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const episodes = [99, 100];
  const textFiles = [];
  for (const episode of episodes) {
    const path = join(project.rootPath, `EP${String(episode).padStart(3, "0")}.txt`);
    const text = `第${episode}集\n${episode}-1 客厅 日/内\n人物：甲、乙\n甲：继续。\n乙：好。`;
    await writeFile(path, text, "utf8");
    textFiles.push({ path, sha256: digest(text) });
    database.upsertEpisodeWritingState(project.id, episode, { targetDurationSec: 90, status: "approved" });
  }
  const artifactPath = join(project.rootPath, "final-batch.json");
  const artifactText = JSON.stringify({ data: { batchStart: 99, batchEnd: 100 } });
  await writeFile(artifactPath, artifactText, "utf8");
  const candidate = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP099-100",
    path: artifactPath,
    checksum: digest(artifactText),
    metadata: { episodeNumbers: episodes, textFiles },
  });
  const batch = database.promoteWritingArtifact(candidate.id);

  const values = {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
  };
  const first = service.startRun(project.id, values);
  const repeated = service.startRun(project.id, values);
  assert.equal(repeated.id, first.id, "相同不可变输入必须复用同一拆镜任务");
  const manifest = JSON.parse(await readFile(first.manifestPath, "utf8"));
  assert.equal(manifest.config.batchSize, 2);
  assert.deepEqual(manifest.inputFiles.map((item) => item.episodeNumber), episodes);
  assert.deepEqual(manifest.parameters.episodeTargets.map((item) => item.episode), episodes);
  assert.deepEqual(manifest.expectedOutputs[0].textPaths.map((path) => path.match(/EP\d{3}\.txt$/)?.[0]), [
    "EP099.txt", "EP100.txt",
  ]);
  assert.deepEqual([...new Set(manifest.inputFiles.map((item) => item.kind))], ["episode_batch-script-text"]);
  assert.doesNotMatch(JSON.stringify(manifest), /source-novel|compiled-writing-context|user-script-template-standard|canonicalEntities/);
  const prompt = new URL(first.codexDeepLink).searchParams.get("prompt");
  assert.match(prompt, /连续覆盖2集/);
  assert.doesNotMatch(prompt, /五份用户成稿|连续覆盖五集/);

  const explicit = service.startRun(project.id, { ...values, idempotencyKey: "final-batch-explicit" });
  const explicitRepeated = service.startRun(project.id, { ...values, idempotencyKey: "final-batch-explicit" });
  assert.equal(explicitRepeated.id, explicit.id);
  assert.throws(() => service.startRun(project.id, {
    ...values,
    inputArtifactIds: [batch.id, batch.id],
  }), /且只能明确绑定一份/);

  const otherRoot = join(root, "other-project");
  await mkdir(otherRoot);
  const other = database.createProject("other", otherRoot);
  database.saveAdaptationConfig(other.id, {
    seasonEpisodeCount: 2,
    sourceChapterStart: 1,
    sourceChapterEnd: 1,
    targetEpisodeSec: 90,
    minNewEpisodeSec: 75,
    maxNewEpisodeSec: 105,
    format: "测试",
    genreMode: "测试",
    theme: "测试",
  });
  assert.throws(() => service.startRun(other.id, values), /输入产物不存在/);

  await writeFile(textFiles[0].path, "被外部修改", "utf8");
  assert.throws(() => service.startRun(project.id, {
    ...values,
    idempotencyKey: "must-check-files-before-idempotency",
  }), /摘要不匹配/);
});

test("uploaded script base scene authorizes parser-derived interior and exterior views", () => {
  const source = "### 4-2 夜 内外 四季山营地\n△ 两人走到营地外围。";
  assert.equal(approvedUploadedScriptContainsScene("四季山营地·内部", source), true);
  assert.equal(approvedUploadedScriptContainsScene("四季山营地·外部", source), true);
  assert.equal(approvedUploadedScriptContainsScene("未上传的新地点·外部", source), false);
  assert.equal(approvedUploadedScriptContainsEntity("雄猞猁", "人物：雄猞猁、张煜"), true);
  assert.equal(approvedUploadedScriptContainsEntity("雄性猞猁", "人物：雄猞猁、张煜"), false);
});

test("an explicitly requested legacy compact policy still gates 30-second shot counts", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  database.saveAdaptationConfig(project.id, {
    contractRevision: "dramaflow-season-v4",
    priorSeasonPolicy: "none",
    selectedSourceEnd: null,
  });
  database.saveStoryboardAutomationSettings(project.id, {
    breakdownMode: "30s",
    shotCountPolicy: "fixed-3-4-dialogue-gated-fifth",
  });
  const scriptDir = join(root, "compact-island-scripts");
  await (await import("node:fs/promises")).mkdir(scriptDir);
  await writeFile(
    join(scriptDir, "完整剧本.md"),
    Array.from({ length: 5 }, (_, index) => `第${index + 1}集\n1-1 海滩 日/外\n人物：甲、乙\n甲：继续赶路。\n乙：好。`).join("\n\n"),
    "utf8",
  );
  const batch = service.importScripts(project.id, scriptDir).artifacts[0];
  for (let episode = 1; episode <= 5; episode += 1) {
    database.upsertEpisodeWritingState(project.id, episode, { targetDurationSec: 181 });
  }
  const run = service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
    shotCountPolicy: "fixed-3-4-dialogue-gated-fifth",
  });
  const manifest = JSON.parse(await readFile(run.manifestPath, "utf8"));
  assert.equal(manifest.parameters.shotCountPolicy, "fixed-3-4-dialogue-gated-fifth");
  assert.deepEqual(manifest.parameters.preferredShotsPerEpisode, [3, 4]);
  assert.equal(manifest.parameters.maximumShotsPerEpisode, 5);
  assert.equal(manifest.parameters.ignoreLegacyTargetDurationFloor, true);
  const prompt = new URL(run.codexDeepLink).searchParams.get("prompt");
  assert.match(prompt, /每集必须优先收敛为3–4条30秒 shot/);
  assert.match(prompt, /前4条合计120秒内确实读不完/);
  assert.match(prompt, /episodeTargets 的旧估算时长都不得触发第5条/);
  assert.match(prompt, /不得输出6条或以上/);

  const priorPath = join(root, "compact-prior.json");
  const priorText = JSON.stringify({ data: { breakdownMode: "30s" } });
  await writeFile(priorPath, priorText, "utf8");
  const prior = database.createWritingArtifact({
    projectId: project.id,
    kind: "shot_breakdown",
    scopeKey: batch.scopeKey,
    path: priorPath,
    checksum: digest(priorText),
    metadata: { breakdownMode: "30s", episodeNumbers: [1, 2, 3, 4, 5] },
    inputArtifactIds: [batch.id],
  });
  const fourEach = [1, 2, 3, 4, 5].map((episode) => ({ episode, shotCount: 4 }));
  assert.doesNotThrow(() => service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
    shotCountPolicy: "fixed-3-4-dialogue-gated-fifth",
    sourceBreakdownArtifactId: prior.id,
    shotCountTargets: fourEach,
  }));
  assert.throws(() => service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
    shotCountPolicy: "fixed-3-4-dialogue-gated-fifth",
    sourceBreakdownArtifactId: prior.id,
    shotCountTargets: fourEach.map((item) => ({ ...item, shotCount: 6 })),
  }), /每集只能设置3–5条/);
});

test("background recovery deterministically builds shot-breakdown JSON for the actual uploaded episodes", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const runDir = join(root, "recovery-run");
  await (await import("node:fs/promises")).mkdir(runDir, { recursive: true });
  const textPaths = [];
  for (let episode = 1; episode <= 5; episode += 1) {
    const path = join(runDir, `EP${String(episode).padStart(3, "0")}.txt`);
    await writeFile(path, `场景${episode}-1 shot 01 客厅 日/内\n【剧本】\n甲：测试。`, "utf8");
    textPaths.push(path);
  }
  const jsonPath = join(runDir, "output.json");
  const markdownPath = join(runDir, "output.md");
  const manifestPath = join(runDir, "manifest.json");
  await writeFile(jsonPath, JSON.stringify({ outputs: [] }), "utf8");
  await writeFile(markdownPath, "# 拆镜\n", "utf8");
  await writeFile(manifestPath, JSON.stringify({
    parameters: {
      artifactVersion: 3,
      breakdownMode: "30s",
      secondsPerShot: 30,
      episodeTargets: [1, 2, 3, 4, 5].map((episode) => ({ episode, targetSeconds: 90 })),
    },
  }), "utf8");
  const automation = new WritingAutomationCoordinator(database);
  automation.normalizeOutputEnvelope(
    { contractRevision: "direct-script-shot-breakdown-v1", projectId: project.id, stage: "shot_breakdown", manifestPath },
    { kind: "shot-breakdown", jsonPath, markdownPath, textPaths },
  );
  const normalized = JSON.parse(await readFile(jsonPath, "utf8"));
  assert.equal(normalized.artifactType, "shot-breakdown");
  assert.equal(normalized.data.batchStart, 1);
  assert.equal(normalized.data.batchEnd, 5);
  assert.deepEqual(normalized.data.episodes.map((item) => item.shotCount), [1, 1, 1, 1, 1]);
  assert.deepEqual(normalized.data.episodes.map((item) => item.cleanTextPath), textPaths);

  const singleJsonPath = join(runDir, "single-output.json");
  const singleManifestPath = join(runDir, "single-manifest.json");
  await writeFile(singleJsonPath, JSON.stringify({ outputs: [] }), "utf8");
  await writeFile(singleManifestPath, JSON.stringify({
    parameters: {
      artifactVersion: 1,
      breakdownMode: "30s",
      secondsPerShot: 30,
      episodeTargets: [{ episode: 1, targetSeconds: 90 }],
    },
  }), "utf8");
  automation.normalizeOutputEnvelope(
    { contractRevision: "direct-script-shot-breakdown-v1", projectId: project.id, stage: "shot_breakdown", manifestPath: singleManifestPath },
    { kind: "shot-breakdown", jsonPath: singleJsonPath, markdownPath, textPaths: [textPaths[0]] },
  );
  const normalizedSingle = JSON.parse(await readFile(singleJsonPath, "utf8"));
  assert.equal(normalizedSingle.data.batchStart, 1);
  assert.equal(normalizedSingle.data.batchEnd, 1);
  assert.deepEqual(normalizedSingle.data.episodes.map((item) => item.episode), [1]);

  assert.throws(() => automation.normalizeOutputEnvelope(
    { contractRevision: "direct-script-shot-breakdown-v1", projectId: project.id, stage: "shot_breakdown", manifestPath },
    { kind: "shot-breakdown", jsonPath, markdownPath, textPaths: [...textPaths.slice(0, 4), textPaths[3]] },
  ), /与本次输入一致/);
});

test("shot-breakdown runtime reports real episode progress and bounds the strong-model route", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-shot-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const textPaths = [1, 2, 3, 4, 5].map((episode) => join(root, `EP${String(episode).padStart(3, "0")}.txt`));
  const manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({ expectedOutputs: [{ textPaths }] }), "utf8");
  assert.deepEqual(shotBreakdownFileProgress(manifestPath), { completed: 0, total: 5 });
  await writeFile(textPaths[0], "场景1-1 shot 01 客厅 日/内\n【剧本】\n甲：测试。", "utf8");
  await writeFile(textPaths[1], "尚未形成拆镜", "utf8");
  assert.deepEqual(shotBreakdownFileProgress(manifestPath), { completed: 1, total: 5 });

  const route = writingModelRoute("shot_breakdown");
  assert.equal(route.model, "gpt-5.6-sol");
  assert.equal(route.reasoningEffort, "high");
  assert.equal(WRITING_RUNTIME_POLICY.maxShotBreakdownRuntimeMs, 20 * 60 * 1000);
  const promptSource = await readFile(new URL("../server/writing/shot-breakdown-run.ts", import.meta.url), "utf8");
  assert.match(promptSource, /禁止创建 Python、JavaScript、Shell 或其他通用批量生成脚本/);
  assert.match(promptSource, /二次仍有错误就停止/);
  const automationSource = await readFile(new URL("../server/writing/automation.ts", import.meta.url), "utf8");
  const workerSource = await readFile(new URL("../scripts/shot-breakdown-worker.mjs", import.meta.url), "utf8");
  assert.match(automationSource, /shot-breakdown-worker\.mjs/);
  assert.match(automationSource, /"--concurrency", "5"/);
  assert.doesNotMatch(automationSource, /clearTimeout\(terminationTimer\);\s*signalWorker\("SIGKILL"\)/);
  assert.match(workerSource, /Math\.min\(5/);
  assert.match(workerSource, /--source-script/);
  assert.match(workerSource, /--validate-existing/);
  assert.match(workerSource, /Seedance skill output ready/);
  assert.match(workerSource, /non-blocking/);
  assert.match(workerSource, /没有可读取的本集 shot 标题/);
  assert.match(workerSource, /sourceManifestSha256/);
  assert.match(workerSource, /markdownSha256/);
  const serviceSource = await readFile(new URL("../server/writing/service.ts", import.meta.url), "utf8");
  assert.match(serviceSource, /shot 文件与登记条数不一致/);
  const pageSource = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(serviceSource, /estimatedShotCount/);
  assert.match(pageSource, /预计 \$\{run\.estimatedShotCount\} 条 shot/);
});

test("restart recovery ends an orphaned shot-breakdown instead of leaving the batch running forever", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const runDir = join(root, "orphaned-shot-run");
  await mkdir(runDir, { recursive: true });
  const manifestPath = join(runDir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({ expectedOutputs: [{ textPaths: [] }] }), "utf8");
  const run = database.createWritingRun({
    projectId: project.id,
    stage: "shot_breakdown",
    scopeKey: "EP006-010",
    manifestPath,
    expectedOutputPath: join(runDir, "output.json"),
    expectedSchema: {},
    contractRevision: "direct-script-shot-breakdown-v1",
    manifestId: "orphaned-shot-manifest",
    callbackTokenHash: digest("orphaned-shot-token"),
    codexDeepLink: "codex://new?path=%2Ftmp&prompt=test",
    idempotencyKey: "orphaned-shot-run",
  });
  database.updateWritingRun(run.id, {
    status: "running",
    progressCurrent: 4,
    progressTotal: 5,
    progressMessage: "已写出 4/5 集，正在逐集校验",
    heartbeatAt: new Date().toISOString(),
  });
  const automation = new WritingAutomationCoordinator(database);
  database.db.prepare("INSERT INTO writing_background_queue(run_id, requested_at) VALUES (?, ?)")
    .run(run.id, new Date().toISOString());

  assert.deepEqual(automation.recoverInterruptedRuns(), [run.id]);
  const recovered = database.getWritingRun(run.id);
  assert.equal(recovered.status, "failed");
  assert.match(recovered.progressMessage, /自动结案/);
  assert.match(recovered.errorMessage, /未找到原后台执行进程/);
  assert.equal(database.db.prepare("SELECT COUNT(*) AS count FROM writing_background_queue WHERE run_id = ?").get(run.id).count, 0);
});

test("restart recovery keeps a live leased worker under its shot-breakdown deadline", async (t) => {
  const { root, database, project } = await fixture();
  const runDir = join(root, "leased-shot-run");
  await mkdir(runDir, { recursive: true });
  const manifestPath = join(runDir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({ expectedOutputs: [{ textPaths: [] }] }), "utf8");
  const run = database.createWritingRun({
    projectId: project.id,
    stage: "shot_breakdown",
    scopeKey: "EP011-015",
    manifestPath,
    expectedOutputPath: join(runDir, "output.json"),
    expectedSchema: {},
    contractRevision: "direct-script-shot-breakdown-v1",
    manifestId: "leased-shot-manifest",
    callbackTokenHash: digest("leased-shot-token"),
    codexDeepLink: "codex://new?path=%2Ftmp&prompt=test",
    idempotencyKey: "leased-shot-run",
  });
  database.updateWritingRun(run.id, { status: "running", heartbeatAt: new Date().toISOString() });
  await writeFile(join(runDir, "runtime-lease.json"), JSON.stringify({
    schema: "dramaflow-writing-runtime-lease/v1",
    runId: run.id,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }), "utf8");

  const automation = new WritingAutomationCoordinator(database);
  t.after(async () => { await automation.stopAll(); database.close(); });
  assert.deepEqual(automation.recoverInterruptedRuns(), []);
  assert.equal(database.getWritingRun(run.id).status, "running");
});

test("markdown five-episode bundles split Chinese-number headings instead of using only the filename start", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  database.saveAdaptationConfig(project.id, {
    contractRevision: "dramaflow-season-v4",
    priorSeasonPolicy: "none",
    selectedSourceEnd: null,
  });
  const scriptDir = join(root, "uploaded-chinese-heading-scripts");
  await (await import("node:fs/promises")).mkdir(scriptDir);
  await writeFile(
    join(scriptDir, "1-5集 v3版.md"),
    [
      "# 项目第二季第1—5集正式剧本",
      "## 第一集《开场》\n1-1 客厅 日/内\n人物：甲\n甲：第一集。",
      "## 第二集《选择》\n2-1 客厅 日/内\n人物：甲\n甲：第二集。",
      "## 第三集《行动》\n3-1 客厅 日/内\n人物：甲\n甲：第三集。",
      "## 第四集《反转》\n4-1 客厅 日/内\n人物：甲\n甲：第四集。",
      "## 第五集《悬念》\n5-1 客厅 日/内\n人物：甲\n甲：第五集。",
    ].join("\n\n"),
    "utf8",
  );

  const imported = service.importScripts(project.id, scriptDir);
  assert.deepEqual(imported.recognizedEpisodes, [1, 2, 3, 4, 5]);
  assert.deepEqual(imported.completeBatches.map((batch) => batch.scopeKey), ["EP001-005"]);
  assert.deepEqual(imported.incompleteBatches, []);
});

test("Chinese-numbered imported filenames start a shot breakdown without requiring an EP filename", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  database.saveAdaptationConfig(project.id, {
    contractRevision: "dramaflow-season-v4",
    priorSeasonPolicy: "none",
    selectedSourceEnd: null,
  });
  const scriptDir = join(root, "chinese-numbered-scripts");
  await (await import("node:fs/promises")).mkdir(scriptDir);
  for (let episode = 1; episode <= 5; episode += 1) {
    await writeFile(
      join(scriptDir, `第${String(episode).padStart(3, "0")}集_标题.txt`),
      `第${episode}集\n${episode}-1 客厅 日/内\n人物：甲\n甲：这是第${episode}集。`,
      "utf8",
    );
  }

  const imported = service.importScripts(project.id, scriptDir);
  const batch = imported.artifacts[0];
  assert.deepEqual(batch.metadata.textFiles.map((file) => file.episodeNumber), [1, 2, 3, 4, 5]);
  const run = service.startRun(project.id, {
    stage: "shot_breakdown",
    scopeKey: batch.scopeKey,
    inputArtifactIds: [batch.id],
    breakdownMode: "30s",
  });
  const manifest = JSON.parse(await readFile(run.manifestPath, "utf8"));
  assert.deepEqual(manifest.inputFiles.map((file) => file.episodeNumber), [1, 2, 3, 4, 5]);
  assert.ok(manifest.inputFiles.every((file) => /-第\d{3}集_标题\.txt$/.test(file.path)));
});

test("script folder import keeps only the highest explicit version per episode", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  database.saveAdaptationConfig(project.id, {
    contractRevision: "dramaflow-season-v4",
    priorSeasonPolicy: "none",
    selectedSourceEnd: null,
  });
  const scriptDir = join(root, "versioned-scripts");
  await (await import("node:fs/promises")).mkdir(scriptDir);
  await writeFile(join(scriptDir, "EP001_v2.txt"), "第1集\nV2 最新正文", "utf8");
  await writeFile(join(scriptDir, "EP001_v1.txt"), "第1集\nV1 旧正文", "utf8");
  for (let episode = 2; episode <= 5; episode += 1) {
    await writeFile(
      join(scriptDir, `EP${String(episode).padStart(3, "0")}.txt`),
      `第${episode}集\n正式正文`,
      "utf8",
    );
  }

  const imported = service.importScripts(project.id, scriptDir);
  assert.equal(imported.count, 5);
  assert.deepEqual(imported.recognizedEpisodes, [1, 2, 3, 4, 5]);
  assert.deepEqual(
    imported.skippedVersions.map((item) => item.name),
    ["EP001_v1.txt"],
  );
  assert.equal(
    imported.documents.find((document) => document.metadata.episodeNumber === 1)?.name,
    "EP001_v2.txt",
  );
  assert.equal(imported.completeBatches.length, 1);
});

test("human review displays extracted source chapter range without workflow scope metadata", () => {
  assert.equal(extractedSourceChapterRange({
    scopeKey: "season-1",
    episodeStart: 61,
    unitBriefs: [
      { sourceEventIds: ["SE-C0128-001", "SE-C0199-002"] },
      { sourceChapterStart: 200, sourceChapterEnd: 267 },
    ],
  }), "第128–267章");
  assert.equal(extractedSourceChapterRange({ scopeKey: "season-1", episodeStart: 61 }), "未标注章节范围");
});

test("season skeleton displays a source chapter basis for every medium arc", () => {
  const artifact = {
    kind: "season_plan", scopeKey: "season-1", version: 1, status: "awaiting_human",
    path: "/tmp/season-plan.json", checksum: "0".repeat(64), metadata: {},
  };
  const review = buildHumanReview(artifact, {
    data: {
      oneSentenceStoryCore: "共同建家",
      seasonCoreConflict: "守住共同选择的家",
      protagonists: [], relationshipDestinies: [], sourceMacroEventDisposition: [],
      mediumArcs: [
        { title: "已标注段", episodeStart: 1, episodeEnd: 10, sourceChapterStart: 3, sourceChapterEnd: 18, sourceEventIds: ["SE-C0003-001", "SE-C0018-001"], story: "故事", externalTurn: "外部", internalTurn: "内部" },
        { title: "旧版可回溯段", episodeStart: 36, episodeEnd: 40, story: "故事", externalTurn: "外部", internalTurn: "内部" },
        { title: "旧版缺失段", episodeStart: 21, episodeEnd: 30, story: "故事", externalTurn: "外部", internalTurn: "内部" },
      ],
      unitBriefs: [{ unitId: "U01", episodeStart: 36, episodeEnd: 40, sourceEventIds: ["SE-C0128-001", "SE-C0143-001"] }],
    },
  }, [], []);
  assert.match(review, /已标注段[\s\S]*原文依据：\*\* 第3–18章/);
  assert.match(review, /旧版可回溯段[\s\S]*原文依据：\*\* 第128–143章（旧版产物，由已批准校准\/相交五集单元回溯）/);
  assert.match(review, /旧版缺失段[\s\S]*原文依据：\*\* 旧版产物未标注，需补录本段原文章节/);
});

test("legacy season arcs recover their chapter basis from the approved calibration ledger", () => {
  const artifact = {
    kind: "season_plan", scopeKey: "season-1", version: 1, status: "approved",
    path: "/tmp/season-plan.json", checksum: "0".repeat(64), metadata: {},
  };
  const review = buildHumanReview(artifact, {
    data: {
      oneSentenceStoryCore: "共同建家", seasonCoreConflict: "守住家",
      protagonists: [], relationshipDestinies: [], sourceMacroEventDisposition: [],
      mediumArcs: [{ title: "冻结历史段", episodeStart: 1, episodeEnd: 10, story: "故事", externalTurn: "外部", internalTurn: "内部" }],
      unitBriefs: [{}],
    },
  }, [], [], {
    calibration: { data: { episodeLedger: [
      { episode: 1, sourceEventIds: ["SE-C0001-001", "SE-C0002-001"] },
      { episode: 4, sourceEventIds: ["SE-C0020-015"] },
    ] } },
  });
  assert.match(review, /冻结历史段[\s\S]*原文依据：\*\* 第1–20章（旧版产物，由已批准校准\/相交五集单元回溯）/);
});

test("season architecture contract requires chapter evidence on every medium arc", async () => {
  const schemaSource = await readFile(new URL("../server/writing/schemas.ts", import.meta.url), "utf8");
  const serviceSource = await readFile(new URL("../server/writing/service.ts", import.meta.url), "utf8");
  assert.match(schemaSource, /mediumArcs: z\.array\([\s\S]*sourceChapterStart: z\.number\(\)[\s\S]*sourceChapterEnd: z\.number\(\)[\s\S]*sourceEventIds:/);
  assert.match(serviceSource, /旧项目专属生成入口已退役，请使用通用构建剧本工作区/);
});

test("retired V3/V4 analysis contracts stay outside generic builder entrypoints", async () => {
  const legacySource = await readFile(
    new URL("../server/writing/legacy-writing-contracts.ts", import.meta.url),
    "utf8",
  );
  const serviceSource = await readFile(new URL("../server/writing/service.ts", import.meta.url), "utf8");
  assert.match(legacySource, /Pure compatibility helpers for the retired V3\/V4 writing pipeline/);
  assert.match(serviceSource, /from "\.\/legacy-writing-contracts\.js"/);
  assert.doesNotMatch(serviceSource, /wilderness-ep041-045|compileTaskContext|compileHybridPlanningContext/);

  const writingDirectory = new URL("../server/writing/", import.meta.url);
  const builderFiles = (await readdir(writingDirectory))
    .filter((name) => /^builder(?:-[\w-]+)?\.ts$/.test(name));
  const genericSources = await Promise.all([
    ...builderFiles.map(async (name) => readFile(new URL(name, writingDirectory), "utf8")),
    readFile(new URL("shot-breakdown-run.ts", writingDirectory), "utf8"),
    readFile(new URL("../server/app.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
  ]);
  const activeSource = genericSources.join("\n");
  assert.doesNotMatch(activeSource, /legacy-writing-contracts/);
  assert.doesNotMatch(activeSource, /张煜|沈酥月|小肥|阿花|阿珍|荒岛2|EP01[–-](?:60|100)/);
  const retiredToolNames = [
    "render-season-plan-v2-markdown.mjs",
    "build-handoff-caption-drafts.mjs",
    "upgrade-source-index-fidelity.mjs",
    "normalize-source-scope-v4.mjs",
    "check-source-index-data-v22.ts",
    "render-episode-outlines-v2-markdown.mjs",
    "repair-overseas-taskboard-validation.mjs",
  ];
  const activeScriptNames = await readdir(new URL("../scripts/", import.meta.url));
  for (const name of retiredToolNames) assert.equal(activeScriptNames.includes(name), false, `${name} must stay outside the engine runtime`);
});

test("parses all 959 novel chapters while marking only 1-220 in season", () => {
  const text =
    "\uFEFF" +
    Array.from(
      { length: 959 },
      (_, index) => `第${index + 1}章 标题${index + 1}\r\n剧情${index + 1}。\r\n\r\n冲突${index + 1}！`,
    ).join("\r\n");
  const chapters = parseNovelChapters("doc", digest(text), text, 1, 220);
  assert.equal(chapters.length, 959);
  assert.equal(chapters.filter((item) => item.inSeasonRange).length, 220);
  assert.equal(chapters[0].chapterNumber, 1);
  assert.equal(chapters.at(-1).chapterNumber, 959);
  assert.equal(chapters[0].beats[0].sourceBeatId, "SB-C0001-001");
  assert.throws(
    () =>
      parseNovelChapters(
        "doc",
        "hash",
        "第1章 A\n正文\n第1章 B\n正文",
      ),
    /重复章节/,
  );
  const missing = parseNovelChapters(
    "doc",
    "hash",
    "第1章 A\n正文\n第3章 C\n正文",
  );
  assert.deepEqual(missing.map((item) => item.chapterNumber), [1, 3]);
  assert.equal(episodeNumberFromName(" EP33：山羊与毒蛛.txt"), 33);
  assert.equal(episodeNumberFromName("无标题剧本.txt"), null);
});

test("compiled writing episode runtime follows current state and rescales scene seconds", () => {
  const episode = normalizeEpisodeRuntimeForWriting({
    episode: 41,
    targetSeconds: 67,
    scenes: [{ scene: 1, seconds: 28 }, { scene: 2, seconds: 39 }],
    resourceDelta: { measurableChange: "产生可见结果；场景总计67秒。" },
  }, 90);
  assert.equal(episode.targetSeconds, 90);
  assert.equal(episode.runtimeBudgetSource, "episode_writing_state");
  assert.equal(episode.scenes.reduce((sum, scene) => sum + scene.seconds, 0), 90);
  assert.deepEqual(episode.scenes.map((scene) => scene.seconds), [38, 52]);
  assert.match(episode.resourceDelta.measurableChange, /场景总计90秒/);
  assert.doesNotMatch(episode.resourceDelta.measurableChange, /场景总计67秒/);
});

test("adaptive chapter density keeps the wilderness baseline flexible but blocks five-chapter episodes", async (t) => {
  const audit = auditChapterDensity({
    episodes: [
      { episode: 61, sourceChapterStart: 141, sourceChapterEnd: 141 },
      { episode: 62, sourceChapterStart: 142, sourceChapterEnd: 143 },
      { episode: 63, sourceChapterStart: 144, sourceChapterEnd: 147 },
      { episode: 64, sourceChapterStart: 148, sourceChapterEnd: 152 },
    ],
  }, 4, 60);
  assert.deepEqual(audit.items.map((item) => item.chapterCount), [1, 2, 4, 5]);
  assert.deepEqual(audit.violations.map((item) => item.episode), [64]);

  const { database, project, service } = await fixture();
  t.after(() => database.close());
  const config = service.saveConfig(project.id, {
    frozenThroughEpisode: 60,
    sourceFidelityMode: "close",
    targetChaptersPerEpisode: 2,
    maxChaptersPerEpisode: 4,
  });
  assert.equal(config.sourceFidelityMode, "close");
  assert.equal(config.targetChaptersPerEpisode, 2);
  assert.equal(config.maxChaptersPerEpisode, 4);
});

test("revision target parsing ignores seam references and protected later episodes", () => {
  assert.deepEqual(
    explicitRevisionEpisodeTargets(
      "EP081 81-3→82-1：在EP082开场兑现；禁止改写EP082-085正文。",
      [81, 82, 83, 84, 85],
    ),
    [81],
  );
  assert.deepEqual(
    explicitRevisionEpisodeTargets("- 退修集：EP095 95-3→96-1：补足可见因果。", [91, 92, 93, 94, 95]),
    [95],
  );
  assert.deepEqual(explicitRevisionEpisodeTargets("请优化这一批。", [81, 82, 83, 84, 85]), []);
});

test("stale but checksum-verified episode vocabulary remains eligible for entity registration", async () => {
  const source = await readFile(new URL("../server/writing/service.ts", import.meta.url), "utf8");
  assert.match(source, /item\.status === "stale" && this\.hasValidCodexVerificationProof\(item\)/);
  assert.match(source, /artifact\.status === "awaiting_human" && this\.hasValidCodexVerificationProof\(artifact\)/);
});


test("ZIP script import uses the EP filename, tolerates leading spaces and preserves decimal supplements", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-script-zip-"));
  const zipPath = join(root, "scripts.zip");
  await writeFile(
    zipPath,
    zipSync({
      "31-40/ EP33：山羊.txt": strToU8("33-1 海边 日/外\n人物：张煜\n张煜：走。"),
      "补充剧情/10.5.docx": zipSync({
        "word/document.xml": strToU8(
          "<w:document><w:body><w:p><w:r><w:t>补充动作</w:t></w:r></w:p></w:body></w:document>",
        ),
      }),
      "小说原文.txt": strToU8("第1章 原文\n内容"),
    }),
  );
  const scripts = collectScripts(zipPath);
  assert.equal(scripts.find((item) => item.name.includes("EP33")).episodeNumber, 33);
  const supplement = scripts.find((item) => item.name === "10.5.docx");
  assert.equal(supplement.episodeNumber, null);
  assert.equal(supplement.episodeLabel, "10.5");
  assert.match(supplement.text, /补充动作/);
});

test("declared script duration overrides verbose action-description estimates", () => {
  const verbose = `# 目标时长：1.5分钟 ≈ 225字台词\n张煜：走。\n${"△复杂动作说明。".repeat(500)}`;
  assert.equal(estimateScriptDuration(verbose), 90);
  assert.equal(estimateScriptDuration("# 目标时长：90秒\n沈酥月：走。"), 90);
  assert.equal(estimateScriptDuration("# 目标时长：1分30秒\n沈酥月：走。"), 90);
});

test("episode title and audiovisual direction do not count as spoken runtime", () => {
  const body = `41-1 营地 日/外\n人物：张煜、沈酥月\n△张煜放下砖。\n张煜（催促）：快看这块砖。\n沈酥月（按住他）：先别动。`;
  const decorated = `第四十一集《砖》\n\n视听基调：暖黄泥土；侧光；敲砖声。\n\n${body}`;
  assert.equal(estimateScriptDuration(decorated, { ignoreDeclared: true }), estimateScriptDuration(body, { ignoreDeclared: true }));
  const dialogue = analyzeDialogueNaturalness(decorated);
  assert.equal(dialogue.dialogueLines, 2);
  assert.ok(!dialogue.issues.some((issue) => issue.speaker === "视听基调"));
});

test("labeled action directions are timed as actions rather than dialogue", () => {
  const labeled = "△特写：盐罐倒扣在石板上，只落出薄薄一层粗盐。";
  const unlabeled = "△盐罐倒扣在石板上，只落出薄薄一层粗盐。";
  assert.equal(
    estimateScriptDuration(labeled, { ignoreDeclared: true }),
    estimateScriptDuration(unlabeled, { ignoreDeclared: true }),
  );
  assert.ok(estimateScriptDuration(labeled, { ignoreDeclared: true }) <= 4);
});

test("natural Chinese dayparts remain valid scene headings", () => {
  const script = `69-1 温热沙坑 日/外\n人物：张煜\n张煜：先接水。\n69-2 海边旧洞 傍晚/内\n人物：沈酥月\n沈酥月：火别停。`;
  const analyzed = analyzeShortDramaScript(script, 30);
  assert.equal(analyzed.sceneCount, 2);
});

test("generated scripts reject scene headings that merge unrelated locations", () => {
  const script = `69-3 南越国木楼/海边沙滩 日/内外
人物：金发中年男人、老者、张煜、沈酥月
△ 南越国木楼里，老者放下平板。
△ 海边，张煜按住宝箱。`;
  const analyzed = analyzeShortDramaScript(script, 30);
  assert.ok(
    analyzed.errors.some((item) => item.includes("多个场景")),
  );
});

test("generated scripts reject a single scene number that merges interior and exterior", () => {
  const script = `69-3 南越国木楼 日/内外
人物：阮奇峰、阮高
△ 阮高把平板推到桌前。`;
  const analyzed = analyzeShortDramaScript(script, 30);
  assert.ok(
    analyzed.errors.some((item) => item.includes("单一内/外景状态")),
  );
});

test("weather dayparts do not look like merged physical locations", () => {
  const script = `89-1 石头山战场 暴雨夜/外
人物：张煜、沈酥月
△ 暴雨砸在石板上。
张煜：守住这里。
  沈酥月：我在。`;
  const analyzed = analyzeShortDramaScript(script, 30);
  assert.ok(!analyzed.errors.some((item) => item.includes("多个场景")));
});

test("human approval cannot waive a cross-location scene heading", () => {
  assert.deepEqual(humanApprovalBlockingScriptErrors([
    "场景标题把不同物理地点写在同一场：69-3 南越国木楼/海边沙滩 日/内外。远隔地点必须拆开",
    "可读剧本的场景标题不应展示分秒时间轴；节拍只保留在内部结构数据中",
  ]), [
    "场景标题把不同物理地点写在同一场：69-3 南越国木楼/海边沙滩 日/内外。远隔地点必须拆开",
    "可读剧本的场景标题不应展示分秒时间轴；节拍只保留在内部结构数据中",
  ]);
});

test("generated-script analysis reads actual dialogue and obeys each episode target", () => {
  const underfilled = `# EP036：竹林\n# 目标时长：90秒\n\n36-1 主角营地 晨/外【0–30秒】\n人物：张煜、沈酥月\n△张煜扣紧盐罐。\n△沈酥月挡住去路。\n张煜：走。\n沈酥月：去哪？\n36-2 西南竹林 日/外【30–65秒】\n人物：张煜、沈酥月\n△两人钻进竹林。\n△竹叶突然晃动。\n张煜：有人。\n沈酥月：我看见了。\n36-3 竹林深处 日/外【65–90秒】\n人物：张煜、沈酥月\n△张煜抬起砍刀。\n△人影退入暗处。\n张煜：出来。\n沈酥月：他跑了。`;
  const failed = analyzeShortDramaScript(underfilled);
  assert.ok(failed.warnings.some((item) => item.includes("中文对白")));
  assert.ok(failed.errors.some((item) => item.includes("不应展示分秒时间轴")));
  assert.ok(failed.warnings.some((item) => item.includes("语气/动作提示覆盖率")));
  assert.equal(failed.declaredTargetSeconds, 90);
  assert.ok(failed.warnings.some((item) => item.includes("自然有效台词回合")));
  assert.ok(failed.warnings.some((item) => item.includes("有效台词汉字")));

  const lineA = "盐罐给我那人刚才动过这片竹林";
  const lineB = "你盯住溪沟我去逼他交出东西来";
  const dialogue = Array.from({ length: 20 }, (_, index) => `${index % 2 ? "沈酥月（压低声音）" : "张煜（沉声安排）"}：${index % 2 ? lineB : lineA}`).join("\n");
  const qualified = `# EP036：竹林\n\n36-1 主角营地 晨/外\n人物：张煜、沈酥月\n△张煜扣紧盐罐。\n△沈酥月挡住去路。\n${dialogue}\n36-2 西南竹林 日/外\n人物：张煜、沈酥月\n△两人钻进竹林。\n△竹叶突然晃动。\n36-3 竹林深处 日/外\n人物：张煜、沈酥月\n△张煜抬起砍刀。\n△人影退入暗处。`;
  const passed = analyzeShortDramaScript(qualified);
  assert.deepEqual(passed.errors, []);
  assert.equal(passed.dialogueCharacters, 280);
  assert.equal(passed.effectiveDialogueLines, 20);
  assert.equal(passed.minimumDialogueLines, 15);
  assert.equal(passed.performanceCueCoverage, 1);
  assert.deepEqual(passed.timedRanges, []);

  const dynamicTarget = analyzeShortDramaScript(qualified, 67);
  assert.deepEqual(dynamicTarget.errors, []);
  const mismatchedDeclaration = analyzeShortDramaScript(
    qualified.replace("# EP036：竹林", "# EP036：竹林\n# 目标时长：90秒"),
    67,
  );
  assert.ok(mismatchedDeclaration.warnings.some((item) => item.includes("与本集预算 67 秒不一致")));
});

test("minimum dialogue volume excludes OS, narration and system broadcasts", () => {
  const filler = Array.from({ length: 20 }, (_, index) =>
    `${index % 2 ? "节目系统（播报）" : "张煜（OS）"}：这句不能算作场内人物的有效攻防台词`,
  ).join("\n");
  const analyzed = analyzeShortDramaScript(`# EP036：假容量\n# 目标时长：90秒\n36-1 营地 日/外\n人物：张煜\n${filler}`);
  assert.equal(analyzed.dialogueLines, 20);
  assert.equal(analyzed.effectiveDialogueLines, 0);
  assert.equal(analyzed.effectiveDialogueCharacters, 0);
  assert.ok(analyzed.warnings.some((item) => item.includes("建议至少 15 个自然有效台词回合")));
});

test("animated short-drama safety allows fighting and one drop but blocks excessive blood and gore", () => {
  assert.deepEqual(analyzeAnimatedContentSafety("△两人交手，张煜被震退两步，刀落在地。"), []);
  assert.deepEqual(analyzeAnimatedContentSafety("△伤口边缘只渗出一滴血液。"), []);
  assert.deepEqual(analyzeAnimatedContentSafety("△麻布重新扎紧，边缘不再渗血。"), []);
  for (const unsafe of [
    "△血水顺着手臂流淌，在地上汇成一滩。",
    "△他吐出大量鲜血，倒在门边。",
    "△长刀劈开头骨。",
  ]) {
    const issues = analyzeAnimatedContentSafety(unsafe);
    assert.ok(issues.length > 0, unsafe);
  }
  const analyzed = analyzeShortDramaScript("△血水飞溅。", 67);
  assert.ok(analyzed.errors.some((item) => item.includes("漫剧血液与伤害画面门未通过")));
});

test("dialogue style and length heuristics stay advisory and preserve natural complete lines", () => {
  const failed = analyzeDialogueNaturalness(`张煜（沉声）：肉、火、水，今晚一个都不能丢。\n沈酥月（冷静）：臣服不等于信任，听懂了吗？`);
  assert.equal(failed.issues.length, 2);
  assert.deepEqual(failed.errors, []);
  assert.ok(failed.warnings.some((item) => item.includes("原著人物台词DNA")));

  const passed = analyzeDialogueNaturalness(`张煜（喘气）：先看火！肉我来搬。\n沈酥月（夺刀）：都跪了，还逞什么能？\n节目广播（播报）：比赛安全规则不得违反。`);
  assert.deepEqual(passed.errors, []);
  assert.equal(passed.score, 100);

  const thirtyFive = analyzeDialogueNaturalness(`张煜：${"我".repeat(35)}`);
  assert.deepEqual(thirtyFive.errors, []);
  const thirtySix = analyzeDialogueNaturalness(`张煜：${"我".repeat(36)}`);
  assert.deepEqual(thirtySix.errors, []);
  assert.ok(thirtySix.warnings.some((item) => item.includes("不自动阻断")));
  assert.equal(thirtySix.issues.at(-1).rule, "over_duration_line");
  const fortySix = analyzeDialogueNaturalness(`张煜：${"我".repeat(46)}`);
  assert.ok(fortySix.issues.at(-1).message.includes("45个汉字"));
});

test("event-graph human review never substitutes a hard-coded 20-event template", () => {
  const artifact = {
    kind: "event_graph", scopeKey: "season-1", version: 1, status: "awaiting_human",
    path: "/tmp/event-graph.json", checksum: "0".repeat(64), metadata: {},
  };
  const review = buildHumanReview(artifact, {
    data: {
      semanticRevision: "2.2", seasonScope: { start: 1, end: 220 },
      sourceSpans: [], events: [], edges: [], threads: [],
      macroEventCatalog: [], macroEventSelection: [],
    },
  }, [], []);
  assert.match(review, /旧代码模板已停用/);
  assert.doesNotMatch(review, /房贷绝境把张煜送进荒岛大赛/);
  assert.doesNotMatch(review, /湾鳄老巢中的枪与黄金揭开岛屿旧秘密/);
});

test("event-graph human review does not promote protagonist-unrelated atomic events", () => {
  const artifact = {
    kind: "event_graph", scopeKey: "season-1", version: 1, status: "awaiting_human",
    path: "/tmp/event-graph.json", checksum: "0".repeat(64), metadata: {},
  };
  const review = buildHumanReview(artifact, {
    data: {
      semanticRevision: "2.2", seasonScope: { start: 1, end: 220 }, parsedChapterCount: 959,
      sourceSpans: [], edges: [], causalLinks: [], seedInventory: [], animalFunctionTransfers: [],
      events: [{
        id: "SE-C0001-001", chapterStart: 1, chapterEnd: 1, protagonistRelevance: "unrelated",
        participants: ["路人甲"], action: "路人甲在另一座岛独自做饭，与双主角没有互动。", threadIds: ["THR-MAINLINE"],
      }],
      threads: [{ id: "THR-MAINLINE", name: "主线", premise: "双主角建家。", eventIds: ["SE-C0001-001"] }],
      macroEventCatalog: [{
        id: "ME-1", title: "双主角搭起第一间屋", chapterStart: 1, chapterEnd: 5,
        sourceEventIds: [], completeEvent: { setup: "暴雨将至", choice: "两人先搭屋", outcome: "屋顶挡住雨", aftermath: "共同生活开始" },
      }],
      macroEventSelection: [{ macroEventId: "ME-1", rank: 1, selectionReason: "主线推进", proposedEpisodeCount: 100 }],
    },
  }, [], []);
  assert.match(review, /双主角搭起第一间屋/);
  assert.doesNotMatch(review, /路人甲在另一座岛独自做饭/);
});

test("actual runtimes override script estimates and exact remaining budget is distributed", async (t) => {
  const { database, project, service } = await fixture();
  t.after(() => database.close());
  service.saveConfig(project.id, {
    seasonEpisodeCount: 4,
    frozenThroughEpisode: 2,
    seasonTotalSec: 240,
    targetEpisodeSec: 60,
    minNewEpisodeSec: 50,
    maxNewEpisodeSec: 70,
  });
  database.upsertEpisodeWritingState(project.id, 1, {
    estimatedDurationSec: 100,
    actualRuntimeSec: 60,
    runtimeSource: "video",
  });
  database.upsertEpisodeWritingState(project.id, 2, {
    estimatedDurationSec: 60,
  });
  service.saveConfig(project.id, {});
  service.applyBudget(project.id); // Explicit budget application, never a save side effect.
  const summary = service.summary(project.id);
  assert.equal(summary.budget.knownRuntimeSec, 120);
  assert.equal(summary.budget.remainingSec, 120);
  assert.equal(summary.budget.averageRemainingSec, 60);
  assert.equal(summary.budget.blocked, false);
  assert.deepEqual(
    summary.episodes.filter(item => item.episodeNumber >= 3 && item.episodeNumber <= 4).map((item) => item.targetDurationSec),
    [60, 60],
  );
});

test("an exact new-episode target overrides legacy season-cap back-calculation", async (t) => {
  const { database, project, service } = await fixture();
  t.after(() => database.close());
  service.saveConfig(project.id, {
    seasonEpisodeCount: 4,
    frozenThroughEpisode: 2,
    seasonTotalSec: 240,
    minNewEpisodeSec: 90,
    maxNewEpisodeSec: 90,
  });
  database.upsertEpisodeWritingState(project.id, 1, {
    estimatedDurationSec: 140,
  });
  database.upsertEpisodeWritingState(project.id, 2, {
    estimatedDurationSec: 160,
  });
  service.saveConfig(project.id, {});
  service.applyBudget(project.id); // Explicit budget application, never a save side effect.
  const summary = service.summary(project.id);
  assert.equal(summary.budget.knownRuntimeSec, 300);
  assert.equal(summary.budget.remainingSec, 180);
  assert.equal(summary.budget.seasonTotalSec, 480);
  assert.equal(summary.budget.averageRemainingSec, 90);
  assert.equal(summary.budget.blocked, false);
  assert.deepEqual(
    summary.episodes.filter(item => item.episodeNumber >= 3 && item.episodeNumber <= 4).map((item) => item.targetDurationSec),
    [90, 90],
  );
});


test("new upstream versions make transitive artifacts stale", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "artifact.json");
  await writeFile(path, "{}", "utf8");
  const source1 = database.createWritingArtifact({
    projectId: project.id,
    kind: "source_index",
    scopeKey: "season-1",
    path,
    checksum: digest("one"),
  });
  database.updateWritingArtifactStatus(source1.id, "approved");
  const calibration = database.createWritingArtifact({
    projectId: project.id,
    kind: "calibration",
    scopeKey: "season-1",
    path,
    checksum: digest("calibration"),
    inputArtifactIds: [source1.id],
  });
  database.updateWritingArtifactStatus(calibration.id, "approved");
  const candidate = database.createWritingArtifact({
    projectId: project.id,
    kind: "source_index",
    scopeKey: "season-1",
    path,
    checksum: digest("two"),
  });
  assert.equal(database.getWritingArtifact(source1.id).status, "approved");
  assert.equal(database.getWritingArtifact(calibration.id).status, "approved");
  database.promoteWritingArtifact(candidate.id);
  assert.equal(database.getWritingArtifact(source1.id).status, "stale");
  assert.equal(database.getWritingArtifact(calibration.id).status, "stale");
});

test("approved episode batches remain immutable facts when an upstream strategy is replaced", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "approved-boundary.json");
  await writeFile(path, "{}", "utf8");
  const strategy = database.createWritingArtifact({
    projectId: project.id,
    kind: "adaptation_strategy",
    scopeKey: "season-1",
    path,
    checksum: digest("strategy-v1"),
  });
  database.updateWritingArtifactStatus(strategy.id, "approved");
  const batch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP056-060",
    path,
    checksum: digest("approved-batch"),
    metadata: { episodeNumbers: [56, 57, 58, 59, 60] },
    inputArtifactIds: [strategy.id],
  });
  database.updateWritingArtifactStatus(batch.id, "approved");
  const replacement = database.createWritingArtifact({
    projectId: project.id,
    kind: "adaptation_strategy",
    scopeKey: "season-1",
    path,
    checksum: digest("strategy-v2"),
  });

  database.promoteWritingArtifact(replacement.id);

  assert.equal(database.getWritingArtifact(strategy.id).status, "stale");
  assert.equal(database.getWritingArtifact(batch.id).status, "approved");
});

test("pending episode batches remain visible when upstream artifacts are replaced", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "pending-editorial-boundary.json");
  await writeFile(path, "{}", "utf8");
  const strategy = database.createWritingArtifact({
    projectId: project.id,
    kind: "adaptation_strategy",
    scopeKey: "season-1",
    path,
    checksum: digest("strategy-v1"),
  });
  database.updateWritingArtifactStatus(strategy.id, "approved");
  const scenePlan = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_scene_plan",
    scopeKey: "EP066",
    path,
    checksum: digest("scene-plan-v1"),
    inputArtifactIds: [strategy.id],
  });
  const pendingBatch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP066-070",
    path,
    checksum: digest("pending-batch"),
    contractRevision: "toonflow-hybrid-v3",
    metadata: { episodeNumbers: [66, 67, 68, 69, 70] },
    inputArtifactIds: [scenePlan.id],
  });
  const review = database.createWritingArtifact({
    projectId: project.id,
    kind: "review_story",
    scopeKey: "EP066-070",
    path,
    checksum: digest("pending-review"),
    inputArtifactIds: [pendingBatch.id],
  });

  const replacement = database.createWritingArtifact({
    projectId: project.id,
    kind: "adaptation_strategy",
    scopeKey: "season-1",
    path,
    checksum: digest("strategy-v2"),
  });
  database.promoteWritingArtifact(replacement.id);

  assert.equal(database.getWritingArtifact(strategy.id).status, "stale");
  assert.equal(database.getWritingArtifact(scenePlan.id).status, "stale");
  assert.equal(database.getWritingArtifact(pendingBatch.id).status, "awaiting_human");
  assert.equal(database.getWritingArtifact(review.id).status, "awaiting_human");
});

test("a refreshed continuity ledger cannot hide a later pending script batch", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "continuity-editorial-boundary.json");
  await writeFile(path, "{}", "utf8");
  const continuity = database.createWritingArtifact({
    projectId: project.id,
    kind: "continuity_ledger",
    scopeKey: "EP061-065",
    path,
    checksum: digest("continuity-v1"),
  });
  database.updateWritingArtifactStatus(continuity.id, "approved");
  const pendingBatch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP066-070",
    path,
    checksum: digest("pending-after-continuity"),
    contractRevision: "toonflow-hybrid-v3",
    metadata: { episodeNumbers: [66, 67, 68, 69, 70] },
    inputArtifactIds: [continuity.id],
  });

  database.createWritingArtifact({
    projectId: project.id,
    kind: "continuity_ledger",
    scopeKey: "EP061-065",
    path,
    checksum: digest("continuity-v2"),
  });

  assert.equal(database.getWritingArtifact(continuity.id).status, "approved");
  assert.equal(database.getWritingArtifact(pendingBatch.id).status, "awaiting_human");
});

test("unit replacement cannot walk through an approved script boundary and stale an adjacent rebuilt unit", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "historical-unit-boundary.json");
  await writeFile(path, "{}", "utf8");
  const oldU07 = database.createWritingArtifact({
    projectId: project.id,
    kind: "unit_outline",
    scopeKey: "U07",
    path,
    checksum: digest("old-u07"),
  });
  database.updateWritingArtifactStatus(oldU07.id, "approved");
  const historicalReview = database.createWritingArtifact({
    projectId: project.id,
    kind: "review_story",
    scopeKey: "EP056-060",
    path,
    checksum: digest("historical-review"),
    inputArtifactIds: [oldU07.id],
  });
  database.updateWritingArtifactStatus(historicalReview.id, "approved");
  const approvedBoundary = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP056-060",
    path,
    checksum: digest("approved-boundary"),
    metadata: { episodeNumbers: [56, 57, 58, 59, 60] },
    inputArtifactIds: [historicalReview.id],
  });
  database.updateWritingArtifactStatus(approvedBoundary.id, "approved");
  const rebuiltU06 = database.createWritingArtifact({
    projectId: project.id,
    kind: "unit_outline",
    scopeKey: "U06",
    path,
    checksum: digest("rebuilt-u06"),
    inputArtifactIds: [approvedBoundary.id],
  });
  database.updateWritingArtifactStatus(rebuiltU06.id, "approved");
  const replacementU07 = database.createWritingArtifact({
    projectId: project.id,
    kind: "unit_outline",
    scopeKey: "U07",
    path,
    checksum: digest("replacement-u07"),
    inputArtifactIds: [rebuiltU06.id],
  });

  database.promoteWritingArtifact(replacementU07.id);

  assert.equal(database.getWritingArtifact(oldU07.id).status, "stale");
  assert.equal(database.getWritingArtifact(approvedBoundary.id).status, "approved");
  assert.equal(database.getWritingArtifact(rebuiltU06.id).status, "approved");
  assert.equal(database.getWritingArtifact(replacementU07.id).status, "approved");
});

test("queued writing runs fail when an immutable input is retired", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const artifactPath = join(root, "source.json");
  await writeFile(artifactPath, "{}", "utf8");
  const source = database.createWritingArtifact({
    projectId: project.id,
    kind: "source_index",
    scopeKey: "season-1",
    path: artifactPath,
    checksum: digest("source"),
  });
  const manifestPath = join(root, "queued-manifest.json");
  await writeFile(manifestPath, JSON.stringify({ parameters: { inputArtifactIds: [source.id] } }), "utf8");
  const run = database.createWritingRun({
    projectId: project.id,
    stage: "script_calibration",
    scopeKey: "season-1",
    manifestPath,
    expectedOutputPath: join(root, "output.json"),
    expectedSchema: {},
    manifestId: "manifest-retired-input",
    callbackTokenHash: digest("token"),
    codexDeepLink: null,
    idempotencyKey: "retired-input-run",
  });
  database.updateWritingArtifactStatus(source.id, "stale");

  service.failRunsWithRetiredInputs(project.id);

  const failed = database.getWritingRun(run.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.errorMessage, /上游产物已被新版取代/);
  assert.throws(() => service.callback(run.id, {}, "token"), /旧创作任务回填入口已退役/);
  assert.throws(() => service.updateRunProgress(run.id, { current: 1, total: 4 }, "token"), /旧创作任务进度入口已退役/);
});

test("writing summary is read-only and does not retire creative artifacts or mutate episode state", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const path = join(root, "invalid-season-plan.json");
  await writeFile(path, "{}", "utf8");
  const invalid = database.createWritingArtifact({
    projectId: project.id,
    kind: "season_plan",
    scopeKey: "season-1",
    path,
    checksum: digest("{}"),
  });
  database.upsertEpisodeWritingState(project.id, 36, { status: "awaiting_human" });
  database.upsertEpisodeWritingState(project.id, 41, { status: "queued" });

  service.summary(project.id);

  assert.equal(database.getWritingArtifact(invalid.id).status, "awaiting_human");
  assert.equal(database.getEpisodeWritingState(project.id, 36).status, "awaiting_human");
  assert.equal(database.getEpisodeWritingState(project.id, 41).status, "queued");
});

test("legacy cutover preserves the bridge timing, requeues future episodes and is safe to repeat", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "artifact.json");
  await writeFile(path, "{}", "utf8");
  const oldPlan = database.createWritingArtifact({
    projectId: project.id,
    kind: "season_plan",
    scopeKey: "season-1",
    path,
    checksum: digest("old plan"),
  });
  const bridge = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP036-040",
    path,
    checksum: digest("bridge"),
    metadata: { episodeNumbers: [36, 37, 38, 39, 40] },
  });
  database.upsertEpisodeWritingState(project.id, 36, {
    batchStart: 36,
    status: "awaiting_human",
    estimatedDurationSec: 66,
  });
  database.upsertEpisodeWritingState(project.id, 41, {
    batchStart: 41,
    status: "queued",
    estimatedDurationSec: 67,
  });

  const cutover = () => database.retireWritingLineage({
    projectId: project.id,
    preserveArtifactIds: [bridge.id],
    bridgeArtifactId: bridge.id,
    boundaryEpisode: 40,
    reason: "test cutover",
  });
  cutover();

  assert.equal(database.getWritingArtifact(oldPlan.id).status, "legacy");
  assert.equal(database.getWritingArtifact(bridge.id).status, "awaiting_human");
  assert.equal(database.getEpisodeWritingState(project.id, 36).estimatedDurationSec, 66);
  assert.equal(database.getEpisodeWritingState(project.id, 41).estimatedDurationSec, null);
  assert.equal(database.getEpisodeWritingState(project.id, 41).status, "queued");

  database.upsertEpisodeWritingState(project.id, 36, {
    status: "approved",
    approvedArtifactId: bridge.id,
  });
  cutover();
  const approvedBridgeEpisode = database.getEpisodeWritingState(project.id, 36);
  assert.equal(approvedBridgeEpisode.status, "approved");
  assert.equal(approvedBridgeEpisode.estimatedDurationSec, 66);
  assert.equal(approvedBridgeEpisode.approvedArtifactId, bridge.id);
  assert.equal(database.getWritingArtifact(oldPlan.id).status, "legacy");
});

test("a new upstream contract fails older pending runs in the same stage and scope", async (t) => {
  const { database, project } = await fixture();
  t.after(() => database.close());
  const makeRun = (id, key) => database.createWritingRun({
    id,
    projectId: project.id,
    stage: "source_index",
    scopeKey: "season-1",
    manifestPath: `/tmp/${id}-manifest.json`,
    expectedOutputPath: `/tmp/${id}-output.json`,
    expectedSchema: {},
    manifestId: `${id}-manifest`,
    callbackTokenHash: digest(`${id}-token`),
    codexDeepLink: null,
    idempotencyKey: key,
  });
  const oldRun = makeRun("old-run", "old-contract");
  const currentRun = makeRun("current-run", "cast-conflict-contract");
  database.updateWritingRun(oldRun.id, { status: "awaiting_human" });

  const changed = database.failSupersededWritingRuns({
    projectId: project.id,
    stage: "source_index",
    scopeKey: "season-1",
    currentIdempotencyKey: "cast-conflict-contract",
    reason: "合同升级",
  });

  assert.equal(changed, 1);
  assert.equal(database.getWritingRun(oldRun.id).status, "failed");
  assert.equal(database.getWritingRun(oldRun.id).errorMessage, "合同升级");
  assert.equal(database.getWritingRun(currentRun.id).status, "queued");
});

test("a replacement artifact may reference the version it revises without staling itself", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "batch.json");
  await writeFile(path, "{}", "utf8");
  const oldBatch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP036-040",
    path,
    checksum: digest("old batch"),
  });
  database.updateWritingArtifactStatus(oldBatch.id, "changes_requested");
  const revision = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP036-040",
    path,
    checksum: digest("revised batch"),
    inputArtifactIds: [oldBatch.id],
  });
  assert.equal(database.getWritingArtifact(oldBatch.id).status, "stale");
  assert.equal(database.getWritingArtifact(revision.id).status, "awaiting_human");
});

test("a replacement review retires only the old report, not the revised script that cites it", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "review-lineage.json");
  await writeFile(path, "{}", "utf8");
  const oldReview = database.createWritingArtifact({
    projectId: project.id,
    kind: "review_production",
    scopeKey: "EP036-040",
    path,
    checksum: digest("old production review"),
  });
  const revisedBatch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP036-040",
    path,
    checksum: digest("batch revised from old review"),
    inputArtifactIds: [oldReview.id],
  });
  const currentReview = database.createWritingArtifact({
    projectId: project.id,
    kind: "review_production",
    scopeKey: "EP036-040",
    path,
    checksum: digest("current production review"),
    inputArtifactIds: [revisedBatch.id],
  });

  assert.equal(database.getWritingArtifact(oldReview.id).status, "stale");
  assert.equal(database.getWritingArtifact(revisedBatch.id).status, "awaiting_human");
  assert.equal(database.getWritingArtifact(currentReview.id).status, "awaiting_human");
});

test("a replacement cross-unit review never retires the revised unit it supervised", async (t) => {
  const { root, database, project } = await fixture();
  t.after(() => database.close());
  const path = join(root, "cross-unit-review-lineage.json");
  await writeFile(path, "{}", "utf8");
  const oldReview = database.createWritingArtifact({
    projectId: project.id,
    kind: "cross_unit_review",
    scopeKey: "U04",
    path,
    checksum: digest("old cross-unit review"),
  });
  const revisedUnit = database.createWritingArtifact({
    projectId: project.id,
    kind: "unit_outline",
    scopeKey: "U04",
    path,
    checksum: digest("unit revised from cross-unit evidence"),
    inputArtifactIds: [oldReview.id],
  });
  const currentReview = database.createWritingArtifact({
    projectId: project.id,
    kind: "cross_unit_review",
    scopeKey: "U04",
    path,
    checksum: digest("current cross-unit review"),
    inputArtifactIds: [revisedUnit.id],
  });

  database.promoteWritingArtifact(currentReview.id);

  assert.equal(database.getWritingArtifact(oldReview.id).status, "stale");
  assert.equal(database.getWritingArtifact(revisedUnit.id).status, "awaiting_human");
  assert.equal(database.getWritingArtifact(currentReview.id).status, "approved");
});

test("architecture review blocks downstream approval until every evidence audit passes", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const dimensions = [
    "story-core", "source-evidence", "ep01-60-continuity", "conflict-causality",
    "character-arcs", "cast-and-antagonists", "emotion-and-expectation",
    "macro-event-allocation", "unit-handoffs", "ending-payoff",
    "production-and-compliance", "completeness-and-contract",
  ];
  const makeEnvelope = (verdict) => {
    const failed = verdict !== "pass";
    return {
      schemaVersion: "1.0",
      artifactId: `architecture-review-${verdict}`,
      artifactType: "architecture-review",
      version: 1,
      projectId: project.id,
      generatedAt: new Date().toISOString(),
      sourceManifestSha256: digest("manifest"),
      markdownSha256: digest("markdown"),
      status: "awaiting_human",
      data: {
        contractRevision: "toonflow-hybrid-v3",
        reviewerIndependence: "independent-red-team-no-authoring",
        reviewedArtifacts: {
          adaptationStrategyArtifactId: "strategy-v1",
          storyKernelArtifactId: "kernel-v1",
          conflictArchitectureArtifactId: "conflict-v1",
          seasonPlanArtifactId: "season-v1",
        },
        verdict,
        executiveConclusion: "本次审稿重新读取了原著证据、批准历史与三层结构产物，并逐项检查是否可以安全进入后续改编策略。审稿不接受作者自述代替证据，同时检查人物选择、冲突结果、情绪预期、单元交接与季终回扣，确保任何结构缺口都在扩大成四十集剧本之前暴露并退回正确的根因层级。",
        standardAudits: dimensions.map((dimension, index) => ({
          auditId: `AR-${String(index + 1).padStart(2, "0")}`,
          dimension,
          requirement: "必须以具体证据证明当前结构完整、精彩、连续且能安全驱动下游。",
          evidence: [{ source: "standard", ref: `STD-${index + 1}`, finding: "已读取对应产物与上游证据并完成反方核验。" }],
          verdict: failed && index === 0 ? "major" : "pass",
          issueId: failed && index === 0 ? "ISS-ARCH-001" : null,
        })),
        issues: failed ? [{
          issueId: "ISS-ARCH-001",
          severity: "major",
          rootLayer: "season-plan",
          standard: "整季骨架必须由人物冲突和不可逆选择驱动，不能只是任务清单。",
          evidenceRefs: ["season-plan.fullSeasonStorySkeleton", "STD-story-core"],
          problem: "当前骨架的核心段落只有连续求生任务，没有清楚的人的反向欲望与选择代价。",
          downstreamRisk: "若继续进入改编策略，五集单元会把平淡任务链固化并扩散到全部剧本。",
          minimumRevision: "回到整季骨架层重建人物对抗、选择、代价和冲突结果接力，再重新发起独立审稿。",
          preserve: ["已经有原著证据支持的生存技术结果"],
        }] : [],
        sourceCoverageAudit: {
          macroEventIdsChecked: ["ME-001"],
          missingOrDistorted: [],
          protagonistPresenceGaps: [],
          actorOwnershipViolations: [],
          unapprovedRewriteOrOmissionIds: [],
          conclusion: "已逐项核对宏事件的原著来源、完整因果、短剧分配位置和删除反事实，最终结论以可定位的原著证据为准。",
        },
        historicalContinuityAudit: {
          approvedEpisodeRange: "EP01-60",
          obligationsChecked: ["EP60出口状态"],
          conflicts: [],
          conclusion: "已检查全部批准历史、人物关系与资源状态，并核对反派隐线、开放承诺和其他未偿还剧情义务。",
        },
        downstreamGate: {
          unitOutliningAllowed: !failed,
          requiredRevisionLayers: failed ? ["season-plan"] : [],
          reason: failed ? "存在未关闭的重大结构问题，继续生成会把缺陷扩散到全部下游产物。" : "十二维证据审计全部通过且没有任何开放问题，可以安全进入改编策略阶段。",
        },
      },
    };
  };

  const blockedEnvelope = makeEnvelope("revise");
  validateWritingOutput("architecture_review", blockedEnvelope);
  const blockedPath = join(root, "architecture-review-blocked.json");
  await writeFile(blockedPath, JSON.stringify(blockedEnvelope), "utf8");
  const blocked = database.createWritingArtifact({
    projectId: project.id,
    kind: "review_architecture",
    scopeKey: "season-1",
    path: blockedPath,
    checksum: digest(await readFile(blockedPath)),
    contractRevision: "toonflow-hybrid-v3",
  });
  assert.throws(() => service.approve(project.id, blocked.id), /骨架专项审稿未通过/);

  const passEnvelope = makeEnvelope("pass");
  validateWritingOutput("architecture_review", passEnvelope);
  const passPath = join(root, "architecture-review-pass.json");
  await writeFile(passPath, JSON.stringify(passEnvelope), "utf8");
  const passed = database.createWritingArtifact({
    projectId: project.id,
    kind: "review_architecture",
    scopeKey: "season-1",
    path: passPath,
    checksum: digest(await readFile(passPath)),
    contractRevision: "toonflow-hybrid-v3",
  });
  service.approve(project.id, passed.id);
  assert.equal(database.getWritingArtifact(passed.id).status, "approved");
});

test("requesting planning changes stales descendants and cancels active downstream runs", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const createArtifact = async (kind, name, inputArtifactIds = []) => {
    const path = join(root, `${name}.json`);
    await writeFile(path, JSON.stringify({ data: { name } }), "utf8");
    return database.createWritingArtifact({
      projectId: project.id,
      kind,
      scopeKey: "season-1",
      path,
      checksum: digest(await readFile(path)),
      contractRevision: "toonflow-hybrid-v3",
      inputArtifactIds,
    });
  };
  const kernel = await createArtifact("story_kernel", "kernel");
  const conflict = await createArtifact("conflict_architecture", "conflict", [kernel.id]);
  const season = await createArtifact("season_plan", "season", [kernel.id, conflict.id]);
  const manifestPath = join(root, "strategy-manifest.json");
  await writeFile(manifestPath, JSON.stringify({
    parameters: { inputArtifactIds: [kernel.id, conflict.id, season.id] },
  }), "utf8");
  const run = database.createWritingRun({
    projectId: project.id,
    stage: "adaptation_strategy",
    scopeKey: "season-1",
    manifestPath,
    expectedOutputPath: join(root, "strategy.json"),
    expectedSchema: {},
    contractRevision: "toonflow-hybrid-v3",
    manifestId: "manifest-strategy",
    callbackTokenHash: digest("token"),
    codexDeepLink: null,
    idempotencyKey: "strategy-active",
  });
  database.updateWritingRun(run.id, { status: "running" });

  const updated = service.requestChanges(project.id, kernel.id, "故事核的季终改变需要重新锁定");

  assert.equal(updated.status, "changes_requested");
  assert.equal(database.getWritingArtifact(conflict.id).status, "stale");
  assert.equal(database.getWritingArtifact(season.id).status, "stale");
  assert.equal(database.getWritingRun(run.id).status, "failed");
  assert.match(database.getWritingRun(run.id).errorMessage, /上游产物已退修/);
  assert.deepEqual(new Set(updated.invalidation.invalidatedArtifactIds), new Set([conflict.id, season.id]));
  assert.deepEqual(updated.invalidation.failedRunIds, [run.id]);
});

test("retired adaptation dependency maps cannot drive the generic production entry", async () => {
  const serviceSource = await readFile(new URL("../server/writing/service.ts", import.meta.url), "utf8");
  const shotSource = await readFile(new URL("../server/writing/shot-breakdown-run.ts", import.meta.url), "utf8");
  assert.doesNotMatch(serviceSource, /const STAGE_REQUIREMENTS/);
  assert.match(serviceSource, /return startShotBreakdownRun\(this\.database, projectId, values\)/);
  assert.doesNotMatch(shotSource, /adaptation_strategy|story_kernel|unit_outline/);
});

test("episode summary prefers the current script batch over stale outline card details", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  const outlinePath = join(root, "outline.json");
  await writeFile(outlinePath, JSON.stringify({ data: { creativeContractVersion: 3, adaptationReasoningVersion: 2, episodes: [{
    episode: 36,
    title: "旧主食线",
    sourceBeatIds: ["SB-C0096-001"],
    adaptationActions: [],
    corePromise: "寻找淀粉",
    endHook: "旧钩子",
    scenes: [{ order: 1 }],
  }] } }), "utf8");
  database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_outline",
    scopeKey: "season-1",
    path: outlinePath,
    checksum: digest(await readFile(outlinePath)),
  });
  database.upsertEpisodeWritingState(project.id, 36, {
    batchStart: 36,
    status: "awaiting_human",
    targetDurationSec: 90,
  });
  const scriptPath = join(root, "EP036.txt");
  await writeFile(scriptPath, "# EP036：竹林\n# 目标时长：90秒\n\n36-1 西南竹林 日/外【0–90秒】\n人物：张煜、沈酥月\n张煜：明早，让它自己动。\n【切黑】\n", "utf8");
  const batchPath = join(root, "batch.json");
  await writeFile(batchPath, JSON.stringify({ data: { creativeContractVersion: 3, adaptationReasoningVersion: 2, scripts: [{
    episode: 36,
    sourceBeatIds: ["SB-C0096-045", "SB-C0096-046"],
    scenes: [{ order: 1, seconds: 90, purpose: "竹林取材" }],
  }] } }), "utf8");
  const historicalBatch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP036-040",
    path: batchPath,
    checksum: digest(await readFile(batchPath)),
    contractRevision: "toonflow-hybrid-v2",
    metadata: { textFiles: [{ path: scriptPath }], qualityRubricRevision: "dramatic-chain-v3" },
  });
  database.promoteWritingArtifact(historicalBatch.id);
  const episode = service.summary(project.id).episodes.find((item) => item.episodeNumber === 36);
  assert.equal(episode.title, "竹林");
  assert.deepEqual(episode.sourceBeatIds, ["SB-C0096-045", "SB-C0096-046"]);
  assert.match(episode.hook, /明早，让它自己动/);
  assert.equal(episode.scenes[0].purpose, "竹林取材");
});

test("legacy historical approval remains readable while later batches remain continuously writable", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  service.saveConfig(project.id, {
    seasonEpisodeCount: 12,
    frozenThroughEpisode: 2,
    batchSize: 5,
  });
  const path = join(root, "batch.json");
  const creativeBatch = JSON.stringify({ data: { creativeContractVersion: 3, adaptationReasoningVersion: 2 } });
  await writeFile(path, creativeBatch, "utf8");
  const batch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "ep3-7",
    path,
    checksum: digest(creativeBatch),
    metadata: { episodeNumbers: [3, 4, 5, 6, 7] },
  });
  assert.throws(() => service.approve(project.id, batch.id), /专项审稿/);
  for (const role of ["story", "continuity", "production"]) {
    database.addWritingReview({
      projectId: project.id,
      artifactId: batch.id,
      role,
      verdict: "pass",
      issues: [],
      note: null,
    });
  }
  service.approve(project.id, batch.id);
  assert.equal(database.getEpisodeWritingState(project.id, 8).status, "queued");
  const lockedPreview = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "ep8-12",
    path,
    checksum: digest(creativeBatch),
    metadata: { episodeNumbers: [8, 9, 10, 11, 12], previewOnly: true },
  });
  for (const role of ["story", "continuity", "production"]) {
    database.addWritingReview({ projectId: project.id, artifactId: lockedPreview.id, role, verdict: "pass", issues: [], note: null });
  }
  assert.throws(() => service.approve(project.id, lockedPreview.id), /预览支线|上一批尚未批准/);
  const continuity = database.createWritingArtifact({
    projectId: project.id,
    kind: "continuity_ledger",
    scopeKey: "ep3-7",
    path,
    checksum: digest(creativeBatch),
    inputArtifactIds: [batch.id],
  });
  service.approve(project.id, continuity.id);
  assert.equal(database.getEpisodeWritingState(project.id, 8).status, "queued");
  assert.equal(database.getEpisodeWritingState(project.id, 12).status, "queued");
});

test("human-edited five-episode scripts approve directly and preserve exact text", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  service.saveConfig(project.id, {
    seasonEpisodeCount: 100,
    frozenThroughEpisode: 35,
    batchSize: 5,
  });
  database.saveStoryboardAutomationSettings(project.id, {
    breakdownMode: "30s",
    shotCountPolicy: "fixed-2-dialogue-gated-third",
  });
  const upstreamPath = join(root, "unapproved-upstream.json");
  await writeFile(upstreamPath, "{}", "utf8");
  const upstream = database.createWritingArtifact({
    projectId: project.id,
    kind: "canon",
    scopeKey: "season-1",
    path: upstreamPath,
    checksum: digest("{}"),
  });
  const batchValue = {
    artifactId: "batch-for-human-approval",
    version: 1,
    generatedAt: new Date().toISOString(),
    status: "awaiting_human",
    data: {
      creativeContractVersion: 3,
      adaptationReasoningVersion: 2,
      scripts: [36, 37, 38, 39, 40].map((episode) => ({ episode })),
    },
  };
  const batchText = JSON.stringify(batchValue, null, 2);
  const batchPath = join(root, "human-batch.json");
  await writeFile(batchPath, batchText, "utf8");
  const batch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP036-040",
    path: batchPath,
    checksum: digest(batchText),
    metadata: { episodeNumbers: [36, 37, 38, 39, 40] },
    inputArtifactIds: [upstream.id],
  });
  const scripts = [36, 37, 38, 39, 40].map((episode) => ({
    episode,
    text: `  第${episode}集人工修改稿\n张煜：就按我改的演。\n`,
  }));

  const approved = service.approveManuallyEditedEpisodeBatch(project.id, batch.id, scripts, "人工定稿", "30s");

  assert.equal(approved.status, "approved");
  assert.equal(approved.metadata.humanApprovalDirect, true);
  assert.equal(database.getWritingArtifact(batch.id).status, "stale");
  assert.deepEqual(
    database.listWritingArtifacts(project.id, "episode_batch", "EP036-040")
      .filter((artifact) => artifact.status === "approved")
      .map((artifact) => artifact.id),
    [approved.id],
    "同一批次人工修改并批准后，旧稿必须被覆盖为失效状态",
  );
  assert.notEqual(database.getWritingArtifact(upstream.id).status, "approved");
  const files = approved.metadata.textFiles;
  assert.equal(files.length, 5);
  for (const script of scripts) {
    const file = files.find((item) => item.path.endsWith(`EP${String(script.episode).padStart(3, "0")}.txt`));
    assert.equal(await readFile(file.path, "utf8"), script.text);
  }
  const shotRun = approved.downstreamRuns.find((run) => run.stage === "shot_breakdown");
  assert.equal(shotRun.expectedSchema.breakdownMode, "30s");
  assert.equal(shotRun.expectedSchema.secondsPerShot, 30);
  const shotManifest = JSON.parse(await readFile(shotRun.manifestPath, "utf8"));
  assert.equal(shotManifest.parameters.skillName, "seedance25-30s-shot-breakdown");
  assert.equal(shotManifest.contractRevision, "direct-script-shot-breakdown-v1");
  assert.equal(shotManifest.config.sourceAuthority, "current-approved-episode-script-text-only");
  assert.equal(shotManifest.parameters.contextPolicy, "current-approved-script-only");
  assert.deepEqual([...new Set(shotManifest.inputFiles.map((item) => item.kind))], ["episode_batch-script-text"]);
  assert.doesNotMatch(JSON.stringify(shotManifest), /张煜|沈酥月|小肥|阿花|阿珍|荒岛2|EP01[–-](?:60|100)/);
  assert.equal(shotManifest.parameters.shotCountPolicy, "adaptive");
  assert.equal(shotManifest.parameters.shotCountDecision, "adaptive-dialogue-action-overlap-capacity");
  assert.equal(shotManifest.parameters.shotCapacityAlgorithm, SHOT_CAPACITY_ALGORITHM);
  assert.equal(shotManifest.parameters.adaptiveCapacityEstimates.length, 5);
  assert.ok(shotManifest.parameters.adaptiveCapacityEstimates.every((item) => item.baselineShotCount === 1));
  assert.equal(shotManifest.parameters.breakdownMode, "30s");
  const shotPrompt = new URL(shotRun.codexDeepLink).searchParams.get("prompt");
  assert.match(shotPrompt, /该技能是30秒拆镜内容规则的唯一真源/);
  assert.match(shotPrompt, /dialogue-action-overlap-v2 自适应装箱/);
  assert.match(shotPrompt, /不得把 episodeTargets 的目标成片时长当成条数下限/);
  assert.match(shotPrompt, /从末条向前和从首条向后各做一次相邻合并测试/);
  assert.doesNotMatch(shotPrompt, /每集优先用2–3个独立30秒shot完成/);
  assert.doesNotMatch(shotPrompt, /镜头贴着潮线/);
  assert.doesNotMatch(shotPrompt, /以本段较晚规则覆盖/);
  assert.doesNotMatch(shotPrompt, /张煜|沈酥月|小肥|阿花|阿珍|荒岛2|EP01[–-](?:60|100)/);

  const savedScripts = scripts.map(({ episode }) => ({
    episode,
    text: `第${episode}集人工保存稿\n张煜：这是我保存后确认的版本。\n沈酥月：批准当前稿。`,
  }));
  database.updateWritingArtifactStatus(upstream.id, "approved");
  const saved = service.manualReviseEpisodeBatch(
    project.id,
    approved.id,
    savedScripts,
    "先保存人工改稿",
    { startReviews: false },
  );
  const approvedSaved = service.approveManuallyEditedEpisodeBatch(
    project.id,
    saved.artifact.id,
    savedScripts.map((script, index) => ({
      ...script,
      baseSha256: saved.artifact.metadata.textFiles[index].sha256,
    })),
    "批准已保存的人工改稿",
    "30s",
  );
  assert.equal(approvedSaved.id, saved.artifact.id, "批准已保存正文时不应制造一个内容相同的新版本");
  assert.equal(approvedSaved.status, "approved");
  assert.equal(approvedSaved.metadata.humanApprovalDirect, true);
  assert.equal(database.getWritingArtifact(approved.id).status, "stale");

  assert.throws(
    () => service.manualReviseEpisodeBatch(
      project.id,
      approvedSaved.id,
      savedScripts.map((script, index) => ({
        ...script,
        text: `${script.text}\n△这是下一次修改。`,
        baseSha256: index === 0 ? "0".repeat(64) : approvedSaved.metadata.textFiles[index].sha256,
      })),
      "错误页面版本不得覆盖",
      { startReviews: false },
    ),
    /来自另一个剧本版本/,
  );
});

test("V3 manual revisions preserve the V3 contract and can save severe duration edits for review", async (t) => {
  const { root, database, project, service } = await fixture();
  t.after(() => database.close());
  service.saveConfig(project.id, { seasonEpisodeCount: 100, frozenThroughEpisode: 60, batchSize: 5 });
  assert.throws(() => service.saveConfig(project.id, { batchSize: 4 }), /固定为每批 5 集/);
  const episode60Sha256 = "d".repeat(64);
  let previousEpisodeSha256 = episode60Sha256;
  const sourceTextFiles = [];
  const sourceScripts = [];
  for (let episode = 61; episode <= 65; episode += 1) {
    const path = join(root, `source-EP${String(episode).padStart(3, "0")}.txt`);
    const text = `第${episode}集\n${episode}-1 营地 日/外\n人物：张煜、沈酥月\n△张煜抬手。\n张煜：走。`;
    await writeFile(path, text, "utf8");
    const cleanTextSha256 = digest(text);
    sourceTextFiles.push({ path, sha256: cleanTextSha256 });
    sourceScripts.push({ contractRevision: "toonflow-hybrid-v3", episode, targetSeconds: 90, estimatedSeconds: 90,
      cleanTextPath: path, cleanTextSha256, sourceChapterStart: 100, sourceChapterEnd: 100,
      sourceEventIds: ["SE-C0100-001"], previousEpisodeSha256, unitOutlineSha256: "c".repeat(64), scenePlanSha256: "e".repeat(64), adaptationDecisionIds: [],
      protagonistsPresent: ["张煜", "沈酥月"], protagonistActionReactionChain: "张煜抬手示意出发，沈酥月观察后跟上，行动方向因此确定。", protagonistPlotEffect: "两人开始执行方案并进入下一处风险。",
      dialogueSourceAudit: [{ speaker: "张煜", scriptLine: "走。", mode: "exact", sourceChapter: 100, sourceSpanId: "SS-C0100-001", sourceLine: "走。", changeReason: null }] });
    previousEpisodeSha256 = cleanTextSha256;
  }
  const batchValue = {
    schemaVersion: "1.0", artifactId: "v3-human-source", artifactType: "script-batch", version: 1,
    projectId: project.id, generatedAt: new Date().toISOString(), sourceManifestSha256: "a".repeat(64), markdownSha256: "b".repeat(64), status: "awaiting_human",
    data: { contractRevision: "toonflow-hybrid-v3", batchStart: 61, batchEnd: 65, unitId: "U06", unitOutlineArtifactId: "00000000-0000-4000-8000-000000000000", assembly: "deterministic-from-five-immutable-episode-scripts", scripts: sourceScripts },
  };
  const batchText = JSON.stringify(batchValue, null, 2);
  const batchPath = join(root, "v3-human-source.json");
  await writeFile(batchPath, batchText, "utf8");
  const source = database.createWritingArtifact({
    projectId: project.id, kind: "episode_batch", scopeKey: "EP061-065", path: batchPath,
    checksum: digest(batchText), contractRevision: "toonflow-hybrid-v3", metadata: { episodeNumbers: [61, 62, 63, 64, 65], textFiles: sourceTextFiles, qualityRubricRevision: "conflict-emotion-market-v4" },
  });
  const scripts = [61, 62, 63, 64, 65].map((episode) => ({ episode, text: `第${episode}集\n${episode}-1 营地 日/外\n人物：张煜、沈酥月\n△张煜把新绳扣紧，又回头确认沈酥月跟上。\n张煜：别急，这次按我们刚商量好的办法来。` }));
  const revised = service.manualReviseEpisodeBatch(project.id, source.id, scripts, "人工改稿", { startReviews: false });
  assert.equal(revised.artifact.contractRevision, "toonflow-hybrid-v3");
  assert.equal(revised.artifact.status, "awaiting_human");
  assert.throws(() => service.manualReviseEpisodeBatch(project.id, revised.artifact.id, scripts, "人工改稿并启动审稿"));
  const defaultRevision = database.listWritingArtifacts(project.id, "episode_batch", "EP061-065")
    .find((item) => item.metadata.manuallyRevisedFrom === revised.artifact.id);
  assert.ok(defaultRevision);
  assert.equal(defaultRevision.status, "awaiting_human");
  const revisedEnvelope = JSON.parse(await readFile(defaultRevision.path, "utf8"));
  assert.equal(revisedEnvelope.data.scripts[0].previousEpisodeSha256, episode60Sha256);
  for (let index = 0; index < 5; index += 1) {
    assert.equal(revisedEnvelope.data.scripts[index].cleanTextSha256, defaultRevision.metadata.textFiles[index].sha256);
    assert.notEqual(revisedEnvelope.data.scripts[index].cleanTextSha256, sourceScripts[index].cleanTextSha256);
    if (index > 0) assert.equal(revisedEnvelope.data.scripts[index].previousEpisodeSha256, revisedEnvelope.data.scripts[index - 1].cleanTextSha256);
  }

  const nextSourceTextFiles = [];
  const nextSourceScripts = [];
  let nextPreviousEpisodeSha256 = sourceScripts[4].cleanTextSha256;
  for (let episode = 66; episode <= 70; episode += 1) {
    const path = join(root, `source-EP${String(episode).padStart(3, "0")}.txt`);
    const text = `第${episode}集\n${episode}-1 营地 日/外\n人物：张煜、沈酥月\n△张煜抬手。\n张煜：走。`;
    await writeFile(path, text, "utf8");
    const cleanTextSha256 = digest(text);
    nextSourceTextFiles.push({ path, sha256: cleanTextSha256 });
    nextSourceScripts.push({
      ...sourceScripts[episode - 66], episode, cleanTextPath: path, cleanTextSha256,
      previousEpisodeSha256: nextPreviousEpisodeSha256,
    });
    nextPreviousEpisodeSha256 = cleanTextSha256;
  }
  const nextBatchValue = {
    ...batchValue,
    artifactId: "v3-human-source-next",
    data: { ...batchValue.data, batchStart: 66, batchEnd: 70, unitId: "U07", scripts: nextSourceScripts },
  };
  const nextBatchText = JSON.stringify(nextBatchValue, null, 2);
  const nextBatchPath = join(root, "v3-human-source-next.json");
  await writeFile(nextBatchPath, nextBatchText, "utf8");
  const nextSource = database.createWritingArtifact({
    projectId: project.id, kind: "episode_batch", scopeKey: "EP066-070", path: nextBatchPath,
    checksum: digest(nextBatchText), contractRevision: "toonflow-hybrid-v3",
    metadata: { episodeNumbers: [66, 67, 68, 69, 70], textFiles: nextSourceTextFiles, qualityRubricRevision: "conflict-emotion-market-v4" },
  });
  const nextRevision = service.manualReviseEpisodeBatch(project.id, nextSource.id,
    [66, 67, 68, 69, 70].map((episode) => ({
      episode,
      text: `第${episode}集\n${episode}-1 营地 日/外\n人物：张煜、沈酥月\n△张煜扣紧背篓，沈酥月跟上。\n张煜：出发。`,
    })),
    "相邻批次人工改稿",
    { startReviews: false },
  );
  const nextEnvelope = JSON.parse(await readFile(nextRevision.artifact.path, "utf8"));
  const latestPreviousSha256 = defaultRevision.metadata.textFiles.find((file) => file.path.endsWith("EP065.txt")).sha256;
  assert.equal(nextEnvelope.data.scripts[0].previousEpisodeSha256, latestPreviousSha256);
});

const { bindProjectFolder, relocateProjectFolder, assertProjectWritable, projectFolderStatus, ENGINE_ROOT } = await import('../build-local/server/project-folders.js');
const { saveRequirementsDraft, confirmRequirements } = await import('../build-local/server/writing/builder-requirements.js');
const { exportApprovedWritingArtifacts } = await import('../build-local/server/writing/legacy-writing-archive.js');
const { registerBuilderReference, readSelectedReferenceContext } = await import('../build-local/server/writing/builder-references.js');
const { readBuilderVersion, saveBuilderVersion } = await import('../build-local/server/writing/builder-store.js');

async function boundFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'builder-isolation-'));
  const database = new DramaDatabase(join(root, 'index.sqlite'));
  t.after(() => database.close());
  const folder = join(root, 'Project A'); await mkdir(folder);
  const { project } = bindProjectFolder(database, { name: 'A', rootPath: folder });
  return { root, database, project, service: new WritingService(database) };
}

function completeRequirements(sourceDocumentId, overrides = {}) {
  return { sourceDocumentId, sourceChapterStart: 1, sourceChapterEnd: 2, episodeCount: 7, episodeSeconds: 120, minSeconds: 110, maxSeconds: 130,
    audience: '家庭观众', genre: '悬疑', tone: '克制', format: '竖屏', fidelity: 'balanced', direction: '一次选择付出代价后改变关系', ...overrides };
}

test('builder directory binding is canonical, idempotent and rejects nested/code/offline folders', async t => {
  const { root, database, project } = await boundFixture(t);
  const again = bindProjectFolder(database, { name: 'new label is not a rename', rootPath: project.rootPath });
  assert.equal(again.created, false); assert.equal(again.project.id, project.id);
  const alias = join(root, 'alias'); await symlink(project.rootPath, alias);
  assert.equal(bindProjectFolder(database, { name: 'alias', rootPath: alias }).project.id, project.id);
  await mkdir(join(project.rootPath, 'nested'));
  assert.throws(() => bindProjectFolder(database, { name: 'nested', rootPath: join(alias, 'nested') }), /重叠/);
  assert.throws(() => bindProjectFolder(database, { name: 'parent', rootPath: root }), /重叠/);
  assert.throws(() => bindProjectFolder(database, { name: 'code', rootPath: ENGINE_ROOT }), /代码目录/);
  assert.throws(() => bindProjectFolder(database, { name: 'offline', rootPath: join(root, 'missing') }), /重新定位/);
  assert.equal(database.listProjects().length, 1);
});

test('builder relocation requires identity and verified bytes; missing sources are not repaired by name', async t => {
  const { root, database, project, service } = await boundFixture(t);
  const sourcePath = join(project.rootPath, 'source.txt');
  await writeFile(sourcePath, '第一章 开门\n阿禾交出钥匙。\n第二章 追问\n阿禾追向街口。');
  const { document } = service.importNovel(project.id, sourcePath);
  const moved = join(root, 'moved'); await rename(project.rootPath, moved);
  assert.equal(projectFolderStatus(project), 'needs_relocation');
  assert.throws(() => assertProjectWritable(database, project.id), /重新定位/);
  const empty = join(root, 'empty'); await mkdir(empty);
  assert.throws(() => relocateProjectFolder(database, project.id, empty), /身份清单/);
  const result = relocateProjectFolder(database, project.id, moved);
  assert.equal(result.missing.length, 0);
  const view = readBuilderSource(database, project.id, document.id, 1);
  assert.match(view.selected.text, /阿禾/);
  assert.equal(digest(await readFile(database.getSourceDocument(document.id).snapshotPath)), document.checksum);
});

test('builder drafts and confirmation are isolated and never schedule/reset/delete episodes', async t => {
  const { root, database, project, service } = await boundFixture(t);
  const otherRoot = join(root, 'Project B'); await mkdir(otherRoot);
  const other = bindProjectFolder(database, { name: 'B', rootPath: otherRoot }).project;
  const aPath = join(project.rootPath, 'a.txt'), bPath = join(otherRoot, 'b.txt');
  await writeFile(aPath, '第一章 A\n阿禾交钥匙。\n第二章 B\n阿禾追问。');
  await writeFile(bPath, '第一章 X\n宇航员岑青接住天线。\n第二章 Y\n岑青修好天线。');
  const a = service.importNovel(project.id, aPath).document, b = service.importNovel(other.id, bPath).document;
  const draft = saveRequirementsDraft(database, project.id, { genre: '悬疑' }, null);
  assert.equal(database.getAdaptationConfig(project.id), null);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  assert.throws(() => confirmRequirements(database, project.id, draft.artifact.id), /待补充/);
  assert.throws(() => saveRequirementsDraft(database, other.id, { sourceDocumentId: a.id }, null), /本项目/);
  const aDraft = saveRequirementsDraft(database, project.id, completeRequirements(a.id), draft.artifact.id);
  const bDraft = saveRequirementsDraft(database, other.id, completeRequirements(b.id, { episodeCount: 3, episodeSeconds: 50, minSeconds: 40, maxSeconds: 60, genre: '科幻喜剧', tone: '明快' }), null);
  const confirmed = confirmRequirements(database, project.id, aDraft.artifact.id);
  confirmRequirements(database, other.id, bDraft.artifact.id);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  assert.equal(database.getAdaptationConfig(other.id).seasonEpisodeCount, 3);
  database.upsertEpisodeWritingState(project.id, 7, { status: 'changes_requested', targetDurationSec: 123 });
  const before = database.getEpisodeWritingState(project.id, 7);
  database.saveAdaptationConfig(project.id, { seasonEpisodeCount: 2, theme: '改变要求' });
  assert.deepEqual(database.getEpisodeWritingState(project.id, 7), before);
  assert.equal(confirmRequirements(database, project.id, aDraft.artifact.id).artifact.id, confirmed.artifact.id);
  assert.throws(() => saveRequirementsDraft(database, project.id, {}, draft.artifact.id), /版本已更新/);
  assert.throws(() => saveBuilderVersion(database, other.id, 'voices', {}, { expectedId: null, inputIds: [confirmed.artifact.id] }), /其他项目/);
  assert.throws(() => saveRequirementsDraft(database, project.id, { direction: 'api key: sk-this-is-a-test-key-only-not-real' }, aDraft.artifact.id), /密钥/);
});

test('builder archived projects cannot write, import, run or bind again; history stays readable', async t => {
  const { database, project, service } = await boundFixture(t);
  const draft = saveRequirementsDraft(database, project.id, { genre: '轻喜' }, null);
  const before = await readFile(draft.artifact.path);
  database.archiveProject(project.id);
  assert.throws(() => saveRequirementsDraft(database, project.id, {}, draft.artifact.id), /归档/);
  assert.throws(() => service.importNovel(project.id, '/missing.txt'), /归档/);
  assert.throws(() => service.startRun(project.id, { stage: 'source_index' }), /归档/);
  assert.throws(() => bindProjectFolder(database, { name: 'copy', rootPath: project.rootPath }), /归档/);
  assert.equal(readScriptBuilder(database, project.id).archived, true);
  assert.deepEqual(await readFile(draft.artifact.path), before);
  assert.equal(readBuilderVersion(database, project.id, 'requirements:draft').data.genre, '轻喜');
});

test('builder HTTP binding, draft confirmation and archive writes have explicit lifecycle guards', async t => {
  const { root, database, project, service } = await boundFixture(t);
  const { buildApp } = await import('../build-local/server/app.js');
  const { Scheduler } = await import('../build-local/server/scheduler.js');
  const { MockPlatformAdapter } = await import('../build-local/server/platforms/mock-adapter.js');
  const adapter = new MockPlatformAdapter('jimeng', () => 1, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const app = await buildApp({ database, scheduler, adapter: () => adapter });
  t.after(async () => { scheduler.stop(); await app.close(); });
  const prefix = `/api/writing/projects/${project.id}/builder`;
  const duplicate = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'same', rootPath: project.rootPath } });
  assert.equal(duplicate.statusCode, 200); assert.equal(duplicate.json().id, project.id);
  const offline = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'missing', rootPath: join(root, 'missing') } });
  assert.equal(offline.statusCode, 409);
  const path = join(project.rootPath, 'source.txt'); await writeFile(path, '第一章 开门\n阿禾交钥匙。\n第二章 追问\n阿禾追问。');
  const source = service.importNovel(project.id, path).document;
  const referencePath = join(project.rootPath, 'format-reference.md'); await writeFile(referencePath, '# 格式参考\n场头必须写清地点。');
  const referenceResponse = await app.inject({ method: 'POST', url: `${prefix}/references/import`, payload: { path: referencePath } });
  assert.equal(referenceResponse.statusCode, 200, referenceResponse.body);
  assert.equal((await app.inject({ method: 'GET', url: prefix })).json().references.length, 1);
  const draft = await app.inject({ method: 'PUT', url: `${prefix}/requirements`, payload: { data: completeRequirements(source.id), expectedId: null } });
  assert.equal(draft.statusCode, 200);
  assert.equal(database.getAdaptationConfig(project.id), null);
  const confirmed = await app.inject({ method: 'POST', url: `${prefix}/requirements/confirm`, payload: { draftId: draft.json().artifact.id } });
  assert.equal(confirmed.statusCode, 200);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/projects/${project.id}` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: `${prefix}/requirements`, payload: { data: {}, expectedId: draft.json().artifact.id } })).statusCode, 409);
  const catalog = await app.inject({ method: 'GET', url: '/api/projects?archived=true' });
  assert.ok(catalog.json().find(item => item.id === project.id).archivedAt);
  assert.equal((await app.inject({ method: 'GET', url: prefix })).statusCode, 200);
});

test('retired legacy creative mutation routes are read-only and cannot partially change history', async t => {
  const { root, database, project } = await boundFixture(t);
  const { buildApp } = await import('../build-local/server/app.js');
  const { Scheduler } = await import('../build-local/server/scheduler.js');
  const { MockPlatformAdapter } = await import('../build-local/server/platforms/mock-adapter.js');
  const adapter = new MockPlatformAdapter('jimeng', () => 1, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const app = await buildApp({ database, scheduler, adapter: () => adapter });
  t.after(async () => { scheduler.stop(); await app.close(); });
  const legacyPath = join(root, 'legacy-event-graph.json');
  const legacyText = JSON.stringify({ artifactType: 'event-graph', data: { historical: true } });
  await writeFile(legacyPath, legacyText);
  const artifact = database.createWritingArtifact({
    projectId: project.id,
    kind: 'event_graph',
    scopeKey: 'season-1',
    path: legacyPath,
    checksum: digest(legacyText),
    metadata: { historical: true },
    inputArtifactIds: [],
  });
  const before = database.getWritingArtifact(artifact.id);
  const legacyRun = database.createWritingRun({
    projectId: project.id,
    stage: 'five_episode_write',
    scopeKey: 'historical-only',
    manifestPath: join(root, 'historical-manifest.json'),
    expectedOutputPath: join(root, 'historical-output.json'),
    expectedSchema: {},
    manifestId: 'historical-manifest',
    callbackTokenHash: digest('historical-token'),
    codexDeepLink: null,
    idempotencyKey: 'historical-run',
  });
  const runBefore = database.getWritingRun(legacyRun.id);
  const legacyService = new WritingService(database);
  assert.throws(
    () => legacyService.callback(legacyRun.id, {}, 'historical-token'),
    /旧创作任务回填入口已退役/,
  );
  assert.throws(
    () => legacyService.updateRunProgress(legacyRun.id, { current: 1, total: 1 }, 'historical-token'),
    /旧创作任务进度入口已退役/,
  );
  const routes = [
    `/api/writing/projects/${project.id}/artifacts/${artifact.id}/approve`,
    `/api/writing/projects/${project.id}/artifacts/${artifact.id}/codex-verify`,
    `/api/writing/projects/${project.id}/artifacts/${artifact.id}/manual-revision`,
    `/api/writing/projects/${project.id}/artifacts/${artifact.id}/manual-structured-revision`,
    `/api/writing/projects/${project.id}/artifacts/${artifact.id}/request-changes`,
    `/api/writing/projects/${project.id}/legacy-cutover`,
    `/api/writing/projects/${project.id}/canon-overrides`,
  ];
  for (const url of routes) {
    const response = await app.inject({ method: 'POST', url, payload: {} });
    assert.equal(response.statusCode, 410, `${url}: ${response.body}`);
  }
  const retiredProjectRoutes = [
    { method: 'PATCH', url: `/api/writing/projects/${project.id}/config`, payload: { seasonEpisodeCount: 100, batchSize: 5 } },
    { method: 'POST', url: `/api/writing/projects/${project.id}/delivery-package/import-path`, payload: { path: '/tmp/legacy-package' } },
    { method: 'POST', url: `/api/writing/projects/${project.id}/source-scope/${artifact.id}/select`, payload: { candidateId: 'balanced' } },
  ];
  for (const request of retiredProjectRoutes) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 410, `${request.url}: ${response.body}`);
  }
  const retiredRunRoutes = [
    { method: 'POST', url: `/api/writing/runs/${legacyRun.id}/callback`, payload: {} },
    { method: 'POST', url: `/api/writing/runs/${legacyRun.id}/episodes/1/callback`, payload: {} },
    { method: 'PATCH', url: `/api/writing/runs/${legacyRun.id}/progress`, payload: {} },
  ];
  for (const request of retiredRunRoutes) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 410, `${request.url}: ${response.body}`);
  }
  const readable = await app.inject({ method: 'GET', url: `/api/writing/projects/${project.id}/artifacts/${artifact.id}/content` });
  assert.equal(readable.statusCode, 200, readable.body);
  assert.equal(readable.json().artifact.id, artifact.id);
  assert.deepEqual(database.getWritingArtifact(artifact.id), before);
  assert.deepEqual(database.getWritingRun(legacyRun.id), runBefore);
  assert.equal(database.getAdaptationConfig(project.id), null);
  assert.equal(database.listWritingRuns(project.id).length, 1);
});

test('builder writing folders reject symbolic-link escape and archive exports leave project bytes untouched', async t => {
  const { root, database, project } = await boundFixture(t);
  const outside = join(root, 'outside'); await mkdir(outside);
  await symlink(outside, join(project.rootPath, '.dramaflow'));
  assert.throws(() => saveRequirementsDraft(database, project.id, { genre: 'x' }, null), /符号链接/);
  const otherRoot = join(root, 'export project'); await mkdir(otherRoot);
  const other = bindProjectFolder(database, { name: 'export', rootPath: otherRoot }).project;
  const draft = saveRequirementsDraft(database, other.id, { tone: '克制' }, null);
  database.updateWritingArtifactStatus(draft.artifact.id, 'approved');
  database.archiveProject(other.id);
  const rows = database.listWritingArtifacts(other.id);
  const exported = exportApprovedWritingArtifacts(database, other.id, [draft.artifact.id]);
  assert.equal(exported.artifact, null);
  assert.equal(digest(await readFile(draft.artifact.path)), draft.artifact.checksum);
  assert.deepEqual(database.listWritingArtifacts(other.id), rows);
  assert.ok(!exported.exportPath.startsWith(otherRoot));
});

const { saveCraftDocument, readCraftDocuments, buildCraftInput } = await import('../build-local/server/writing/builder-craft.js');
const { analysisSchema, factsSchema, dialogueSchema } = await import('../build-local/shared/builder-craft.js');

test('builder references are project-local, explicitly selected, purpose-filtered and snapshot-bound', async t => {
  const { root, database, project, service } = await boundFixture(t);
  const novelPath = join(project.rootPath, 'novel.txt');
  await writeFile(novelPath, '第一章 门口\n阿禾推开门。\n第二章 台阶\n青岑走上台阶。');
  const source = service.importNovel(project.id, novelPath).document;
  const processPath = join(project.rootPath, 'process.md'), stylePath = join(project.rootPath, 'style.txt'), unusedPath = join(project.rootPath, 'unused.txt');
  await writeFile(processPath, '# 流程参考\n先核对因果，再写分场。');
  await writeFile(stylePath, '台词参考：先做动作，再说眼前事。');
  await writeFile(unusedPath, '未选择的资料不应进入任何输入。');
  const processReference = registerBuilderReference(database, project.id, processPath).document;
  const styleReference = registerBuilderReference(database, project.id, stylePath).document;
  registerBuilderReference(database, project.id, unusedPath);
  const otherRoot = join(root, 'Other Project'); await mkdir(otherRoot);
  const other = bindProjectFolder(database, { name: 'Other', rootPath: otherRoot }).project;
  const otherPath = join(otherRoot, 'other.md'); await writeFile(otherPath, '另一项目资料');
  const otherReference = registerBuilderReference(database, other.id, otherPath).document;
  assert.throws(() => saveRequirementsDraft(database, project.id, { ...completeRequirements(source.id),
    referenceSelections: [{ documentId: otherReference.id, purpose: 'process_reference' }] }, null), /不是本项目/);

  const data = { ...completeRequirements(source.id), referenceSelections: [
    { documentId: processReference.id, purpose: 'process_reference', note: '只学习流程闭环' },
    { documentId: styleReference.id, purpose: 'style_reference', note: '只学习动作接话' },
  ] };
  const draft = saveRequirementsDraft(database, project.id, data, null);
  const confirmed = confirmRequirements(database, project.id, draft.artifact.id);
  const state = readScriptBuilder(database, project.id);
  assert.deepEqual(state.sources.map(item => item.document.id), [source.id]);
  assert.equal(state.references.length, 3);
  assert.equal(confirmed.artifact.metadata.referenceDocuments.length, 2);
  const analysisInput = developmentInput(database, project.id, 'analysis_draft');
  assert.deepEqual(analysisInput.references.items.map(item => item.documentId), [processReference.id]);
  assert.match(analysisInput.references.items[0].text, /先核对因果/);
  assert.doesNotMatch(JSON.stringify(analysisInput), /未选择的资料/);
  const styleContext = readSelectedReferenceContext(database, project.id, confirmed.data, ['style_reference']);
  assert.deepEqual(styleContext.items.map(item => item.documentId), [styleReference.id]);
  assert.match(styleContext.items[0].text, /先做动作/);
  await writeFile(processPath, '# 原文件后来变化\n不得静默替换快照。');
  assert.match(readSelectedReferenceContext(database, project.id, confirmed.data, ['process_reference']).items[0].text, /先核对因果/);
});

const emptyText = names => Object.fromEntries(names.split(' ').map(key => [key, '']));
async function craftFixture(t) {
  const context = await boundFixture(t);
  const { database, project, service } = context;
  const path = join(project.rootPath, 'novel.txt');
  await writeFile(path, '第一章 门口\n阿禾攥住钥匙。\n阿禾：门没锁，你先进。\n第二章 台阶\n青岑扶住栏杆。\n青岑：先把手松开。');
  const source = service.importNovel(project.id, path).document;
  const draft = saveRequirementsDraft(database, project.id, completeRequirements(source.id), null);
  const req = confirmRequirements(database, project.id, draft.artifact.id);
  const analysis = saveCraftDocument(database, project.id, 'analysis', analysisSchema.parse({ requirementsId: req.artifact.id,
    chapterKinds: [{ chapter: 1, kind: 'full_prose', note: '有完整动作与对白' }, { chapter: 2, kind: 'outline_like', note: '用于概述边界的构造样本' }],
    anchors: [{ id: 'location_door', chapter: 1, fromLine: 1, toLine: 1, text: '第一章 门口', context: '原著首次完整地点称谓' },
      { id: 'quote_a', chapter: 1, fromLine: 3, toLine: 3, text: '阿禾：门没锁，你先进。', context: '攥着钥匙让对方进门' },
      { id: 'quote_b', chapter: 2, fromLine: 6, toLine: 6, text: '青岑：先把手松开。', context: '台阶前扶住栏杆' }],
    assets: [{ id: 'desire_a', kind: 'desire', summary: '让对方先进门', basis: 'source_fact', anchorIds: ['quote_a'], reason: '对应行动对白' }],
    events: [{ id: 'door', title: '进门', ...emptyText('trigger actors action knowledgeChange evidenceChange relationshipChange compressionBoundary'),
      prerequisiteIds: [], result: '允许同行者进门', basis: 'source_fact', anchorIds: ['quote_a'], reason: '' }],
  }), null);
  const baseCharacter = { ...emptyText('identity ageStage desire wound choicePattern boundary growthTrigger reason'), role: 'main', basis: 'source_fact' };
  const facts = saveCraftDocument(database, project.id, 'facts', factsSchema.parse({ requirementsId: req.artifact.id, analysisId: analysis.artifact.id,
    characters: [{ ...baseCharacter, id: 'a', name: '阿禾', anchorIds: ['quote_a'] }, { ...baseCharacter, id: 'b', name: '青岑', anchorIds: ['quote_b'] }],
    knowledge: [{ id: 'now', characterId: 'a', known: '门没有锁', unknown: '楼上有没有人', basis: 'source_fact', reason: '', anchorIds: ['quote_a'], fromEpisode: 1, toEpisode: 5 },
      { id: 'future', characterId: 'a', known: '后期才知道的秘密', unknown: '', basis: 'adaptation_design', reason: '待后续事件兑现', anchorIds: [], fromEpisode: 6 }],
  }), null);
  const dialogue = saveCraftDocument(database, project.id, 'dialogue', dialogueSchema.parse({ requirementsId: req.artifact.id, analysisId: analysis.artifact.id, factsId: facts.artifact.id,
    overall: { ...emptyText('daily conflict intimacy subtext comedy languageBoundary'), daily: '先接动作，再作回应' },
    samples: [{ id: 'line_a', kind: 'source_quote', speakerId: 'a', listener: '同行者', text: '门没锁，你先进。', context: '攥钥匙', purpose: '让对方先进', method: '说眼前的事', nonTransferable: '不复制进门情境', anchorId: 'quote_a', sourceNote: '' }],
    toneSampleIds: ['line_a'],
    voices: [{ id: 'voice_a', characterId: 'a', positioning: '把担心藏进行动安排', ...emptyText('speakingDesire sentenceRhythm speedVolume subtext actionResponse addressHabits taboos confusionBoundary writerNote'), sampleIds: ['line_a'], confidence: 'source_supported' }],
    voiceAnalyses: [{ id: 'voice_analysis_a', characterId: 'a', sampleIds: ['line_a'], lexicalRegister: '只说眼前能确认的事', sentenceCadence: '先结论，后安排',
      speechTactics: '用行动安排代替直接关心', informationPolicy: '不解释动机，只给当前必要信息', emotionalLeakage: '攥钥匙的动作泄露犹豫',
      listenerShift: '对同行者用商量式安排', pressureShift: '受压时句子更短，但仍先处理具体危险', nonverbalAnswer: '不愿承认担心时先递出钥匙',
      baselineTone: '平静克制，像在安排步骤而不是表达担心', toneRange: '对熟人可放软句尾；遇险时降低音量并缩短停顿',
      toneTriggers: '听见异响或看到对方冒险时，从商量转为短促制止', stressDelivery: '重音落在具体风险词，吸气后停半拍，句尾下落',
      performanceCue: '先看门缝再开口，声音不高但不留商量余地', toneMisreadRisk: '不能演成冷漠命令；底下仍是保护',
      antiPattern: '不能写成全知分析师或连续命令', writerInstruction: '先想她要对方安全地做什么', confidence: 'source_supported' }],
    voiceProbes: [{ id: 'voice_probe_a', characterId: 'a', listener: '同行者', situation: '门外听见楼上异响', goal: '让同行者暂时不要进门', pressure: '对方正在伸手推门',
      expectedTactic: '不解释害怕，先扣住钥匙并指出眼前异常', mustPreserve: '具体说事并把关心藏进行动安排', mustAvoid: '突然长篇分析或抒情告白',
      passCriteria: '对方停下推门并追问异响来源', sampleIds: ['line_a'], fromEpisode: 1, toEpisode: 5 }],
    variants: [{ id: 'late', characterId: 'a', audience: '新对手', sceneType: '终局', purpose: '终局才有的直白', rhythmChange: '变慢', actionResponse: '看着对方', sampleIds: [], fromEpisode: 6 }],
    growth: [{ id: 'grown', characterId: 'a', trigger: '后期事件', changes: '敢讲害怕', preserves: '具体说事', status: 'planned', anchorIds: [], fromEpisode: 6 }],
  }), null);
  return { ...context, source, req, analysis, facts, dialogue };
}

test('builder confirmation rolls back config and artifact together if commit fails', async t => {
  const { database, project, service } = await boundFixture(t);
  const path = join(project.rootPath, 'novel.txt'); await writeFile(path, '第一章 门\n人推门。\n第二章 路\n人上路。');
  const source = service.importNovel(project.id, path).document;
  const draft = saveRequirementsDraft(database, project.id, completeRequirements(source.id), null);
  const folder = join(project.rootPath, '.dramaflow', 'writing', 'artifacts');
  const files = await readdir(folder);
  const realSave = database.saveAdaptationConfig.bind(database);
  database.saveAdaptationConfig = (...args) => { realSave(...args); throw new Error('simulated disk/index commit failure'); };
  assert.throws(() => confirmRequirements(database, project.id, draft.artifact.id), /simulated/);
  assert.equal(database.getAdaptationConfig(project.id), null);
  assert.equal(readBuilderVersion(database, project.id, 'requirements:confirmed'), null);
  assert.deepEqual(await readdir(folder), files);
  database.saveAdaptationConfig = realSave;
  const confirmed = confirmRequirements(database, project.id, draft.artifact.id);
  assert.equal(confirmed.artifact.status, 'approved');
  assert.equal(database.getAdaptationConfig(project.id).seasonEpisodeCount, 7);
  const nextDraft = saveRequirementsDraft(database, project.id, { ...draft.data, tone: '新的候选基调' }, draft.artifact.id);
  assert.notEqual(nextDraft.artifact.id, draft.artifact.id);
  assert.equal(database.getWritingArtifact(confirmed.artifact.id).status, 'approved', 'editing a draft does not retire confirmed requirements');
});

test('builder craft verifies original lines, outline-like boundaries and immutable source voice layers', async t => {
  const { database, project, analysis, dialogue } = await craftFixture(t);
  const badLine = structuredClone(analysis.data); badLine.anchors[0].fromLine = 2; badLine.anchors[0].toLine = 2;
  assert.throws(() => saveCraftDocument(database, project.id, 'analysis', badLine, analysis.artifact.id), /逐字不符/);
  const badQuote = structuredClone(dialogue.data); badQuote.samples[0].text = '先进门，我来看看。';
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', badQuote, dialogue.artifact.id), /逐字/);
  const outline = structuredClone(dialogue.data); outline.samples.push({ ...outline.samples[0], id: 'line_b', speakerId: 'b', anchorId: 'quote_b', text: '先把手松开。' });
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', outline, dialogue.artifact.id), /概述/);
  const unselectedReference = structuredClone(dialogue.data); unselectedReference.referenceTransforms.push({ id: 'ref-transfer', referenceDocumentId: randomUUID(),
    targetCharacterId: 'a', transferableMechanism: '先观察后给结论', targetEvidence: '阿禾原句先处理眼前事实', decisiveDifferences: '阿禾不是调查员，也没有参考人物经历',
    forbiddenTransfer: '不复制人设、经历、名句和情节', testMethod: '在本项目门外压力场测试对方是否停手', status: 'provisional' });
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', unselectedReference, dialogue.artifact.id), /风格参考/);
  const deleteSource = structuredClone(dialogue.data); deleteSource.samples = [];
  deleteSource.toneSampleIds = []; deleteSource.voices[0].sampleIds = []; deleteSource.voices[0].confidence = 'provisional';
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', deleteSource, dialogue.artifact.id), /不可覆盖或删除/);
  const testLine = structuredClone(dialogue.data); testLine.samples.push({ ...testLine.samples[0], id: 'candidate', kind: 'test_line', anchorId: undefined, text: '钥匙先放我这儿。' });
  const withTest = saveCraftDocument(database, project.id, 'dialogue', testLine, dialogue.artifact.id);
  const promoted = structuredClone(withTest.data); promoted.samples[1] = { ...promoted.samples[0], id: 'candidate' };
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', promoted, withTest.artifact.id), /来源层不可改写/);
  const pretendApproved = structuredClone(withTest.data); pretendApproved.samples[1].kind = 'approved_script_example'; pretendApproved.samples[1].scriptArtifactId = analysis.artifact.id;
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', pretendApproved, withTest.artifact.id), /实际通过/);
});

test('builder craft input includes real cards and source text while excluding future knowledge and other projects', async t => {
  const { root, database, project, service, source, req, analysis, facts, dialogue } = await craftFixture(t);
  const input = buildCraftInput(database, project.id, 2, ['a'], []);
  assert.equal(input.requirements.episodeSeconds, 120);
  assert.equal(input.dialogue.voices[0].positioning, '把担心藏进行动安排');
  assert.equal(input.dialogue.voiceAnalyses[0].informationPolicy, '不解释动机，只给当前必要信息');
  assert.match(input.dialogue.voiceAnalyses[0].stressDelivery, /重音/);
  assert.equal(input.dialogue.voiceProbes[0].expectedTactic, '不解释害怕，先扣住钥匙并指出眼前异常');
  assert.equal(input.dialogue.samples[0].text, '门没锁，你先进。');
  assert.match(input.source.excerpts[0].text, /门没锁/);
  assert.equal(input.knowledge[0].known, '门没有锁');
  assert.equal(input.dialogue.variants.length, 0);
  assert.equal(input.dialogue.growth.length, 0);
  assert.ok(!JSON.stringify(input).includes('后期才知道的秘密'));
  assert.equal(input.inputChecksum, buildCraftInput(database, project.id, 2, ['a'], []).inputChecksum);
  assert.throws(() => buildCraftInput(database, project.id, 8, ['a'], []), /体量/);
  assert.throws(() => buildCraftInput(database, project.id, 2, ['b'], []), /缺少声音卡/);
  const noVoiceAnalysis = structuredClone(dialogue.data); noVoiceAnalysis.voiceAnalyses = [];
  const noAnalysisVersion = saveCraftDocument(database, project.id, 'dialogue', noVoiceAnalysis, dialogue.artifact.id);
  assert.throws(() => buildCraftInput(database, project.id, 2, ['a'], []), /缺少声文分析/);
  const noProbe = structuredClone(noAnalysisVersion.data); noProbe.voiceAnalyses = dialogue.data.voiceAnalyses; noProbe.voiceProbes = [];
  const noProbeVersion = saveCraftDocument(database, project.id, 'dialogue', noProbe, noAnalysisVersion.artifact.id);
  assert.throws(() => buildCraftInput(database, project.id, 2, ['a'], []), /缺少声文压力测试/);
  const restored = structuredClone(noProbeVersion.data); restored.voiceProbes = dialogue.data.voiceProbes;
  saveCraftDocument(database, project.id, 'dialogue', restored, noProbeVersion.artifact.id);
  const otherRoot = join(root, 'Different Book'); await mkdir(otherRoot);
  const other = bindProjectFolder(database, { name: '科幻喜剧', rootPath: otherRoot }).project;
  const path = join(otherRoot, 'source.txt'); await writeFile(path, '第一章 飞船\n小岑在外星种了棵树。\n第二章 回信\n机械人比了个笑脸。');
  const otherSource = service.importNovel(other.id, path).document;
  const otherDraft = saveRequirementsDraft(database, other.id, completeRequirements(otherSource.id, { episodeCount: 3, episodeSeconds: 50, minSeconds: 45, maxSeconds: 55, tone: '欢快' }), null);
  const otherReq = confirmRequirements(database, other.id, otherDraft.artifact.id);
  assert.throws(() => saveCraftDocument(database, other.id, 'analysis', analysis.data, null), /上游资料/);
  assert.throws(() => saveCraftDocument(database, other.id, 'analysis', { ...analysis.data, requirementsId: otherReq.artifact.id }, null), /行号|逐字/);
  assert.throws(() => saveCraftDocument(database, other.id, 'facts', { ...facts.data, requirementsId: otherReq.artifact.id }, null), /上游资料/);
  assert.equal(readCraftDocuments(database, other.id).dialogue, null);
  assert.equal(database.getSourceDocument(source.id).projectId, project.id);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
});

test('builder fact changes invalidate affected dependents; voice edits do not retire season structure', async t => {
  const { database, project, facts, dialogue } = await craftFixture(t);
  const structure = saveBuilderVersion(database, project.id, 'structure:test', {}, { expectedId: null, inputIds: [facts.artifact.id] });
  database.updateWritingArtifactStatus(structure.artifact.id, 'approved');
  const episodeA = saveBuilderVersion(database, project.id, 'episode:test-a', {}, { expectedId: null, inputIds: [facts.artifact.id], metadata: { builderDependencies: { [facts.artifact.id]: ['characters:a'] }, episodeNumbers: [1] } });
  database.updateWritingArtifactStatus(episodeA.artifact.id, 'approved');
  const episodeB = saveBuilderVersion(database, project.id, 'episode:test-b', {}, { expectedId: null, inputIds: [facts.artifact.id], metadata: { builderDependencies: { [facts.artifact.id]: ['characters:b'] }, episodeNumbers: [2] } });
  database.updateWritingArtifactStatus(episodeB.artifact.id, 'approved');
  const improvedVoice = structuredClone(dialogue.data); improvedVoice.voices[0].writerNote = '先想他要对方做什么';
  saveCraftDocument(database, project.id, 'dialogue', improvedVoice, dialogue.artifact.id);
  assert.equal(database.getWritingArtifact(structure.artifact.id).status, 'approved');
  const changed = structuredClone(facts.data); changed.characters[0].ageStage = '成年初期';
  const factsV2 = saveCraftDocument(database, project.id, 'facts', changed, facts.artifact.id);
  assert.equal(database.getWritingArtifact(episodeA.artifact.id).status, 'stale');
  assert.equal(database.getWritingArtifact(episodeB.artifact.id).status, 'approved');
  assert.equal(database.getWritingArtifact(structure.artifact.id).status, 'stale');
  assert.throws(() => buildCraftInput(database, project.id, 2, ['a'], []), /上游资料/);
  const changedAgain = structuredClone(factsV2.data); changedAgain.characters[1].ageStage = '另一人物现在也有变化';
  saveCraftDocument(database, project.id, 'facts', changedAgain, factsV2.artifact.id);
  assert.equal(database.getWritingArtifact(episodeB.artifact.id).status, 'stale', 'v1 consumers are invalidated by relevant v3 changes even after skipping an unrelated v2 change');
});

test('builder craft rejects causal cycles, dangling references and archived writes', async t => {
  const { database, project, analysis, facts, dialogue } = await craftFixture(t);
  const cyclic = structuredClone(analysis.data); cyclic.events[0].prerequisiteIds = ['door'];
  assert.throws(() => saveCraftDocument(database, project.id, 'analysis', cyclic, analysis.artifact.id), /循环/);
  const dangling = structuredClone(facts.data); dangling.knowledge[0].characterId = 'not-in-this-book';
  assert.throws(() => saveCraftDocument(database, project.id, 'facts', dangling, facts.artifact.id), /不存在/);
  const missingSupport = structuredClone(dialogue.data); missingSupport.voices[0].sampleIds = [];
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', missingSupport, dialogue.artifact.id), /只能暂定/);
  database.archiveProject(project.id);
  assert.equal(readScriptBuilder(database, project.id).craft.dialogue.artifact.checksum, dialogue.artifact.checksum);
  assert.throws(() => saveCraftDocument(database, project.id, 'dialogue', dialogue.data, dialogue.artifact.id), /已归档/);
});

test('builder craft HTTP edit, history and input preview retain project ownership and do not generate', async t => {
  const { root, database, project, analysis, facts, dialogue } = await craftFixture(t);
  const { buildApp } = await import('../build-local/server/app.js');
  const { Scheduler } = await import('../build-local/server/scheduler.js');
  const { MockPlatformAdapter } = await import('../build-local/server/platforms/mock-adapter.js');
  const adapter = new MockPlatformAdapter('jimeng', () => 1, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const app = await buildApp({ database, scheduler, adapter: () => adapter });
  t.after(async () => { scheduler.stop(); await app.close(); });
  const prefix = `/api/writing/projects/${project.id}/builder`;
  const before = database.listWritingRuns(project.id);
  const input = await app.inject({ method: 'GET', url: `${prefix}/input-preview?episode=2&characters=a` });
  assert.equal(input.statusCode, 200);
  assert.equal(input.json().dialogue.samples[0].text, '门没锁，你先进。');
  const edited = structuredClone(dialogue.data); edited.overall.daily = '从刚发生的动作接话，留反应';
  const save = await app.inject({ method: 'PUT', url: `${prefix}/craft/dialogue`, payload: { data: edited, expectedId: dialogue.artifact.id } });
  assert.equal(save.statusCode, 200);
  const again = await app.inject({ method: 'PUT', url: `${prefix}/craft/dialogue`, payload: { data: edited, expectedId: dialogue.artifact.id } });
  assert.equal(again.statusCode, 409);
  const history = await app.inject({ method: 'GET', url: `${prefix}/craft/dialogue/history` });
  assert.equal(history.json().length, 2);
  const old = await app.inject({ method: 'GET', url: `${prefix}/versions/${dialogue.artifact.id}` });
  assert.equal(old.json().data.overall.daily, '先接动作，再作回应');
  const otherRoot = join(root, 'other'); await mkdir(otherRoot);
  const other = bindProjectFolder(database, { name: 'other', rootPath: otherRoot }).project;
  const wrong = await app.inject({ method: 'GET', url: `/api/writing/projects/${other.id}/builder/versions/${dialogue.artifact.id}` });
  assert.equal(wrong.statusCode, 409);
  const sourceView = readBuilderSource(database, project.id, database.getSourceDocument(analysis.artifact.metadata.sourceDocumentId).id, 1);
  assert.deepEqual(sourceView.selected.lines.find(item => item.number === 3), { number: 3, text: '阿禾：门没锁，你先进。' });
  assert.deepEqual(database.listWritingRuns(project.id), before);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  database.archiveProject(project.id);
  assert.equal((await app.inject({ method: 'PUT', url: `${prefix}/craft/dialogue`, payload: { data: edited, expectedId: save.json().artifact.id } })).statusCode, 409);
});

test('builder archived relocation leaves content untouched and refuses escaped relocation receipts', async t => {
  const { root, database, project } = await boundFixture(t);
  const data = saveRequirementsDraft(database, project.id, { tone: '安静' }, null);
  database.archiveProject(project.id);
  const moved = join(root, 'archived-moved'); await rename(project.rootPath, moved);
  const receipt = relocateProjectFolder(database, project.id, moved);
  assert.equal(receipt.project.archivedAt, database.getProject(project.id).archivedAt);
  assert.ok(!receipt.receiptPath.startsWith(moved));
  assert.equal(readBuilderVersion(database, project.id, 'requirements:draft').artifact.checksum, data.artifact.checksum);
  assert.equal((await readdir(join(moved, '.dramaflow'))).includes('relocations'), false);
  const activePath = join(root, 'active'); await mkdir(activePath);
  const active = bindProjectFolder(database, { name: 'active', rootPath: activePath }).project;
  const outside = join(root, 'outside'); await mkdir(outside);
  await symlink(outside, join(activePath, '.dramaflow'));
  assert.throws(() => relocateProjectFolder(database, active.id, activePath), /项目外/);
  assert.deepEqual(await readdir(outside), []);
});

const { saveStructureDraft, confirmStructure, saveSceneDraft, lockScenes, readStructureWorkspace, buildEpisodeWritingInput, batchEpisodes } = await import('../build-local/server/writing/builder-structure.js');
const { saveLocationRegistryDraft, confirmLocationRegistry, resolveRegisteredLocation } = await import('../build-local/server/writing/builder-locations.js');
const { initializeBatch, draftInput, acceptInitialDraft, reviewInput, acceptBatchReview, revisionInput, acceptRevision, lifetimeRevisionCounts, readBatch, resumeBatchAfterUpstream } = await import('../build-local/server/writing/builder-batch.js');
const { reviewDimensions } = await import('../build-local/shared/builder-batch.js');
const { readContinuityContext, readLearningContext } = await import('../build-local/server/writing/builder-continuity.js');
const { saveExecutionDraft, confirmExecutionSettings } = await import('../build-local/server/writing/builder-execution-settings.js');
const { builderExecutionStages } = await import('../build-local/shared/builder-execution.js');
const { prepareBuilderExecution, prepareDevelopmentExecution, prepareSeasonReviewExecution, readBuilderManifest,
  acceptBuilderRunOutput } = await import('../build-local/server/writing/builder-execution.js');
const { acceptDevelopmentDraft, developmentInput } = await import('../build-local/server/writing/builder-development.js');
const { deliveryReadiness, seasonReviewInput, acceptSeasonReview, readDeliveryWorkspace, createDeliveryPackage,
  approveDeliveryPackage } = await import('../build-local/server/writing/builder-delivery.js');
const { seasonReviewDimensions } = await import('../build-local/shared/builder-delivery.js');

async function structureFixture(t) {
  const context = await craftFixture(t);
  const { database, project, req, analysis, facts } = context;
  const data = { requirementsId: req.artifact.id, analysisId: analysis.artifact.id, factsId: facts.artifact.id,
    premise: '彼此试探后决定共同进门', emotionalArc: '戒备到合作', ending: '两人一起走上台阶', eventDecisions: [],
    episodes: Array.from({ length: 7 }, (_, i) => ({ episode: i + 1, title: `进门选择${i + 1}`, sourceEventIds: ['door'], characterIds: ['a'], ruleIds: [],
      goal: '让同行者进门', obstacle: '同行者不肯', strategy: '先交出钥匙', result: '同行者拿到钥匙', relationshipChange: '从提防到接纳',
      payoff: '门真正打开', hook: '谁在台阶上', causalLink: i ? '承接前一集交接' : '直接打开本次矛盾', adaptationReason: '仅为程序测试的构造集卡', targetSeconds: 120 })) };
  const draft = saveStructureDraft(database, project.id, data, null);
  const structure = confirmStructure(database, project.id, draft.artifact.id);
  const locationDraft = saveLocationRegistryDraft(database, project.id, { requirementsId: req.artifact.id, analysisId: analysis.artifact.id,
    locations: [{ id: 'location_doorway', canonicalName: '门口', parentLocationId: null, subspaceName: '', aliases: ['门边'], origin: 'source',
      evidence: [{ anchorId: 'location_door', sourceName: '门口' }], allowedInteriorExterior: ['exterior'], allowedTimes: ['清晨'],
      allowedSeasons: [], allowedWeather: [], allowedStates: [], status: 'confirmed',
      decision: { basis: 'source_first_complete_name', note: '构造测试按原著章名登记', version: 1 } }] }, null);
  const locationRegistry = confirmLocationRegistry(database, project.id, locationDraft.artifact.id);
  const scenes = prepareSceneFixture(database, project.id, structure, 1);
  return { ...context, structureDraft: draft, structure, locationRegistry, scenes };
}

test('project location registry keeps parent regions, aliases and selective rename propagation exact', async t => {
  const { root, database, project, locationRegistry } = await structureFixture(t);
  const currentDraft = readBuilderVersion(database, project.id, 'locations:draft');
  const expanded = structuredClone(locationRegistry.data);
  expanded.locations.push(
    { id: 'location_stockade', canonicalName: '黑风寨', parentLocationId: null, subspaceName: '', aliases: ['山寨', '寨子'], origin: 'adaptation', evidence: [],
      allowedInteriorExterior: ['exterior'], allowedTimes: ['日', '夜'], allowedSeasons: [], allowedWeather: [], allowedStates: [], status: 'confirmed',
      decision: { basis: 'adaptation_design', note: '构造测试的母场景', version: 1 } },
    { id: 'location_stockade_hall', canonicalName: '黑风寨·大厅', parentLocationId: 'location_stockade', subspaceName: '大厅', aliases: [], origin: 'adaptation', evidence: [],
      allowedInteriorExterior: ['interior'], allowedTimes: ['日', '夜'], allowedSeasons: [], allowedWeather: [], allowedStates: [], status: 'confirmed',
      decision: { basis: 'adaptation_design', note: '构造测试的大厅子区域', version: 1 } },
    { id: 'location_stockade_yard', canonicalName: '黑风寨·后院', parentLocationId: 'location_stockade', subspaceName: '后院', aliases: [], origin: 'adaptation', evidence: [],
      allowedInteriorExterior: ['exterior'], allowedTimes: ['日', '夜'], allowedSeasons: [], allowedWeather: [], allowedStates: [], status: 'confirmed',
      decision: { basis: 'adaptation_design', note: '构造测试的后院子区域', version: 1 } },
  );
  const expandedDraft = saveLocationRegistryDraft(database, project.id, expanded, currentDraft.artifact.id);
  const expandedRegistry = confirmLocationRegistry(database, project.id, expandedDraft.artifact.id);
  assert.equal(resolveRegisteredLocation(expandedRegistry.data, '山寨').location.id, 'location_stockade');
  assert.equal(resolveRegisteredLocation(expandedRegistry.data, '寨子').location.id, 'location_stockade');
  assert.notEqual(resolveRegisteredLocation(expandedRegistry.data, '黑风寨·大厅').location.id,
    resolveRegisteredLocation(expandedRegistry.data, '黑风寨·后院').location.id);
  assert.equal(database.getWritingArtifact(readBuilderVersion(database, project.id, 'scenes:1:locked').artifact.id).status, 'approved',
    'adding unrelated locations must not revoke an existing locked batch');
  assert.equal(buildEpisodeWritingInput(database, project.id, 1, 1).sceneCards[0].location, '门口');

  const renamed = structuredClone(expandedRegistry.data);
  const doorway = renamed.locations.find(item => item.id === 'location_doorway');
  doorway.canonicalName = '门廊'; doorway.aliases = ['门边', '门口'];
  doorway.decision = { basis: 'user_override', note: '用户明确将规范名称改为门廊', version: 2 };
  const renamedDraft = saveLocationRegistryDraft(database, project.id, renamed, expandedDraft.artifact.id);
  const renamedRegistry = confirmLocationRegistry(database, project.id, renamedDraft.artifact.id);
  assert.equal(resolveRegisteredLocation(renamedRegistry.data, '门口').location.canonicalName, '门廊');
  assert.equal(readBuilderVersion(database, project.id, 'scenes:1:draft').data.scenes[0].location, '门廊');
  assert.equal(readBuilderVersion(database, project.id, 'scenes:1:draft').data.locationRegistryId, renamedRegistry.artifact.id);
  assert.equal(database.getWritingArtifact(readBuilderVersion(database, project.id, 'scenes:1:locked').artifact.id).status, 'stale');

  const otherPath = join(root, 'other-location-project'); await mkdir(otherPath);
  const other = bindProjectFolder(database, { name: 'other-locations', rootPath: otherPath }).project;
  assert.throws(() => saveLocationRegistryDraft(database, other.id, expandedRegistry.data, null), /上游资料|本项目/);
});

test('location registry blocks ambiguous aliases and malformed child names before confirmation', async t => {
  const { database, project, req, analysis } = await craftFixture(t);
  const location = (id, canonicalName, aliases = []) => ({ id, canonicalName, parentLocationId: null, subspaceName: '', aliases,
    origin: 'adaptation', evidence: [], allowedInteriorExterior: ['exterior'], allowedTimes: [], allowedSeasons: [], allowedWeather: [], allowedStates: [],
    status: 'confirmed', decision: { basis: 'adaptation_design', note: '构造歧义校验', version: 1 } });
  const ambiguous = saveLocationRegistryDraft(database, project.id, { requirementsId: req.artifact.id, analysisId: analysis.artifact.id,
    locations: [location('stockade_a', '黑风寨', ['寨子']), location('stockade_b', '白风寨', ['寨子'])] }, null);
  assert.throws(() => confirmLocationRegistry(database, project.id, ambiguous.artifact.id), /同时指向多个场景/);
  const malformedData = { requirementsId: req.artifact.id, analysisId: analysis.artifact.id,
    locations: [location('stockade', '黑风寨'), { ...location('stockade_hall', '大厅'), parentLocationId: 'stockade', subspaceName: '大厅',
      allowedInteriorExterior: ['interior'] }] };
  assert.throws(() => saveLocationRegistryDraft(database, project.id, malformedData, ambiguous.artifact.id), /黑风寨·大厅/);
});

function configureBuilderExecution(database, projectId, mode = 'manual_steps') {
  const routes = builderExecutionStages.flatMap(stage => stage === 'prose' ? [
    { stage, priority: 1, provider: 'sensenova', model: 'glm-5.2', reasoningEffort: 'max' },
    { stage, priority: 2, provider: 'sensenova', model: 'deepseek-v4-flash', reasoningEffort: 'provider_default_maximum_available' },
  ] : [{ stage, priority: 1, provider: 'sensenova', model: 'glm-5.2', reasoningEffort: 'max' }]);
  const data = { mode, routes, skillRetrieval: 'required_per_creative_stage', fallbackPolicy: 'quota_exhausted_only', maxRevisionsPerEpisode: 3 };
  const draft = saveExecutionDraft(database, projectId, data, null);
  return confirmExecutionSettings(database, projectId, draft.artifact.id);
}

async function fakeSkillRetriever(stage, directory) {
  const receipt = { schema: 'builder-skill-intake/v1', stage, status: 'calls_succeeded_no_qualified_mechanisms', adopted: [],
    searches: [{ query: 'abstract-test-query-a', resultCount: 0, adopted: [] }, { query: 'abstract-test-query-b', resultCount: 0, adopted: [] }],
    rawProtectedResponseSaved: false };
  const path = join(directory, 'skill-intake.json');
  await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`);
  return { receipt, path, checksum: digest(JSON.stringify(receipt)) };
}

test('source-first analysis offers three directions before complete requirements and keeps later stages gated', async t => {
  const { database, project, service } = await boundFixture(t);
  const sourcePath = join(project.rootPath, 'source-first.txt');
  await writeFile(sourcePath, '第一章 破门\n阿禾抢回被扣的钥匙。\n第二章 交还\n阿禾把钥匙递给等在门外的青岑。');
  const source = service.importNovel(project.id, sourcePath).document;
  const partial = saveRequirementsDraft(database, project.id, {
    sourceDocumentId: source.id, sourceChapterStart: 1, sourceChapterEnd: 2,
  }, null);
  const input = developmentInput(database, project.id, 'analysis_draft');
  assert.equal(input.requirementsVersion.id, partial.artifact.id);
  assert.equal(input.analysisMode, 'direct');
  assert.match(input.instructions, /三种驱动力不同/);
  assert.equal(database.getAdaptationConfig(project.id), null);
  assert.throws(() => developmentInput(database, project.id, 'facts_draft'), /requirements:confirmed|确认本项目需求/);

  const base = { requirementsId: partial.artifact.id,
    chapterKinds: [1, 2].map(chapter => ({ chapter, kind: 'full_prose', note: '构造原文均为完整正文' })),
    anchors: [], assets: [], events: [], threads: [], alternatives: [] };
  assert.throws(() => saveCraftDocument(database, project.id, 'analysis', base, null), /必须提供三种/);
  const alternatives = [
    { id: 'choice-action', name: '行动反击', driver: '每次夺回一项被扣利益', benefit: '推进直接', cost: '关系铺垫较少' },
    { id: 'choice-relation', name: '关系结盟', driver: '用钥匙交接改变互信', benefit: '人物黏性强', cost: '外部冲突需另加压' },
    { id: 'choice-secret', name: '证据追查', driver: '沿钥匙来源揭开责任链', benefit: '悬念持续', cost: '必须严控知情顺序' },
  ];
  const intakeAnalysis = saveCraftDocument(database, project.id, 'analysis', { ...base, alternatives }, null);
  assert.equal(intakeAnalysis.data.requirementsId, partial.artifact.id);
  assert.equal(readCraftDocuments(database, project.id).facts, null);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);

  const completedDraft = saveRequirementsDraft(database, project.id, completeRequirements(source.id, {
    direction: '以关系结盟为主驱动力，并保留钥匙责任链',
  }), partial.artifact.id);
  const confirmed = confirmRequirements(database, project.id, completedDraft.artifact.id);
  const calibration = developmentInput(database, project.id, 'analysis_draft');
  assert.equal(calibration.requirementsVersion.id, confirmed.artifact.id);
  assert.equal(calibration.currentSavedDraft.id, intakeAnalysis.artifact.id);
  assert.match(calibration.instructions, /alternatives必须留空/);
  assert.throws(() => saveCraftDocument(database, project.id, 'analysis', {
    ...base, requirementsId: confirmed.artifact.id, alternatives,
  }, intakeAnalysis.artifact.id), /不应继续保留三套/);
  const aligned = saveCraftDocument(database, project.id, 'analysis', {
    ...base, requirementsId: confirmed.artifact.id, alternatives: [],
  }, intakeAnalysis.artifact.id);
  assert.equal(aligned.data.requirementsId, confirmed.artifact.id);
  assert.equal(database.listWritingRuns(project.id).length, 0);
});

async function waitFor(predicate, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for background builder run');
}

function sceneFixture(episode, order = 1) {
  return { id: `scene_${episode}_${order}`, episode, order, locationId: 'location_doorway', location: '门口', interiorExterior: 'exterior', time: '清晨', characterIds: ['a'],
    positions: '阿禾站在门边', entryDrive: '门阻挡去路', goal: '开门', obstacle: '钥匙难转', originalStrategy: '直接转动', strategyChange: '先推后转',
    stateBeats: ['钥匙插进锁孔', '门向里推开'], knowledgeFlow: '知道锁并未坏', evidenceFlow: '无新增证据', propFlow: '钥匙仍在手里',
    relationshipBefore: '互相提防', relationshipAfter: '肯让路', dialogueIntent: '邀请同行者进门', minimumPayoff: '推开门', exitState: '已让出入口',
    transitionDrive: '转向台阶', actionSeconds: 5, actionType: 'ordinary', actionBeats: [] };
}

function prepareSceneFixture(database, projectId, structure, start) {
  const previous = readBuilderVersion(database, projectId, `scenes:${start}:draft`);
  const registry = readBuilderVersion(database, projectId, 'locations:confirmed');
  const draft = saveSceneDraft(database, projectId, { structureId: structure.artifact.id, locationRegistryId: registry.artifact.id, batchStart: start,
    scenes: batchEpisodes(start, structure.data.episodes.length).map(n => sceneFixture(n)) }, previous?.artifact.id ?? null);
  return lockScenes(database, projectId, start, draft.artifact.id);
}

// A clearly labelled local provider double. No network call or creative-quality claim.
async function builderReceipt(database, projectId, stage, input, value, provider = 'fixture-a') {
  const root = database.getProject(projectId).rootPath;
  const id = randomUUID();
  const output = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  const expectedOutputPath = join(root, `test-result-${id}.txt`);
  await writeFile(expectedOutputPath, output);
  const run = database.createWritingRun({ projectId, stage, scopeKey: 'builder-test', manifestPath: join(root, 'not-a-real-model-manifest'),
    expectedOutputPath, expectedSchema: { inputChecksum: input.inputChecksum, provider, model: 'synthetic-test', reasoningEffort: 'test' },
    contractRevision: 'script-builder-v1', manifestId: id, callbackTokenHash: digest('test-callback'), codexDeepLink: null, idempotencyKey: id });
  database.updateWritingRun(run.id, { status: 'running' });
  return { runId: run.id, provider, requestedModel: 'synthetic-test', responseModel: 'synthetic-test', reasoningEffort: 'test',
    inputChecksum: input.inputChecksum, outputChecksum: digest(output), completedAt: new Date().toISOString(), transport: 'test_double' };
}

async function finishPreparedBuilderRun(database, run, value) {
  const manifest = readBuilderManifest(run);
  database.updateWritingRun(run.id, { status: 'running' });
  await writeFile(manifest.outputPath, `${JSON.stringify(value, null, 2)}\n`);
  await writeFile(manifest.transportReceiptPath, JSON.stringify({ schema: 'dramaflow-text-transport/v1', status: 'completed',
    provider: manifest.route.provider, requested_model: manifest.route.model, response_model: manifest.route.model,
    reasoning_effort: manifest.route.reasoningEffort, transport: manifest.route.provider === 'codex_cli' ? 'codex' : 'sse_stream',
    failure_category: null, completed_at: Date.now() / 1000 }));
  return acceptBuilderRunOutput(database, run.id);
}

async function fillBuilderDrafts(database, projectId, start) {
  while (readBatch(database, projectId, start).data.status === 'drafting') {
    const input = draftInput(database, projectId, start);
    const text = `第${input.episode}集\n${input.episode}-1 外 门口 清晨\n阿禾推开门，把钥匙握在掌心。\n阿禾：门没锁，你先进。`;
    acceptInitialDraft(database, projectId, start, text, await builderReceipt(database, projectId, 'single_episode_write', input, text), true);
  }
}

function fixtureReview(input, targets = [], rollbackLayer = 'dialogue') {
  const quote = '门没锁，你先进。';
  return { inputChecksum: input.inputChecksum,
    continuity: { updates: [], noChangesReason: '构造样本仅验证批次状态，没有新增连续性事实' },
    learning: { promotions: [], noPromotionsReason: '构造样本没有经过修订复检，不晋升写法' },
    checks: input.batch.episodeNumbers.flatMap(episode => reviewDimensions.map(dimension => ({ episode, dimension, quote,
      evidence: '仅验证批次状态流，不代表真实审稿质量', verdict: targets.includes(episode) && dimension === 'voice' ? 'issue' : 'pass' }))),
    issues: targets.map(episode => ({ id: `issue_${episode}`, episode, sceneId: `scene_${episode}_1`, dimension: 'voice', severity: 'major', quote,
      reason: '构造问题，用于验证同轮修订', suggestion: '只调整本句动作回应', rollbackLayer, affectedEpisodes: [episode] })) };
}

async function reviewBuilderBatch(database, projectId, start, targets = [], layer = 'dialogue') {
  const input = reviewInput(database, projectId, start);
  const report = fixtureReview(input, targets, layer);
  return acceptBatchReview(database, projectId, start, report, await builderReceipt(database, projectId, 'adaptation_review', input, report), true);
}

async function completedSeriesFixture(t, mode = 'manual_steps') {
  const context = await structureFixture(t);
  const { database, project, structure } = context;
  configureBuilderExecution(database, project.id, mode);
  initializeBatch(database, project.id, 1);
  await fillBuilderDrafts(database, project.id, 1);
  await reviewBuilderBatch(database, project.id, 1);
  prepareSceneFixture(database, project.id, structure, 6);
  initializeBatch(database, project.id, 6);
  await fillBuilderDrafts(database, project.id, 6);
  await reviewBuilderBatch(database, project.id, 6);
  return context;
}

function fixtureSeasonReview(input, issueDimensions = []) {
  const quote = '门没锁，你先进。';
  const issueSet = new Set(issueDimensions);
  return {
    inputChecksum: input.inputChecksum,
    summary: '构造全剧累计复核，只验证项目隔离、证据、版本与交付状态。',
    checks: seasonReviewDimensions.map(dimension => ({ dimension, verdict: issueSet.has(dimension) ? 'issue' : 'pass',
      episodeNumbers: [1], quote, evidence: `构造证据覆盖 ${dimension}，不代表真实剧本质量。` })),
    issues: issueDimensions.map((dimension, index) => ({ id: `season_${index + 1}`, dimension, severity: 'major', episodeNumbers: [1], quote,
      reason: '构造问题用于验证剩余问题会进入交付台账。', suggestion: '返回对应创作层人工处理。', rollbackLayer: 'human_decision' })),
  };
}

test('builder structure confirmation and current scenes remain generic and do not create production tasks', async t => {
  const { database, project, structureDraft, structure, scenes } = await structureFixture(t);
  assert.equal(structure.data.episodes.length, 7);
  assert.equal(structure.data.episodes[0].targetSeconds, 120);
  assert.equal(confirmStructure(database, project.id, structureDraft.artifact.id).artifact.id, structure.artifact.id);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  assert.throws(() => prepareSceneFixture(database, project.id, structure, 6), /当前五集/);
  const input = buildEpisodeWritingInput(database, project.id, 1, 1);
  assert.equal(input.dialogue.samples[0].text, '门没锁，你先进。');
  assert.match(input.sourcePassages[0].text, /阿禾攥住钥匙/);
  assert.equal(input.sceneCards.length, 1, 'no fixed three-scene assumption');
  assert.equal(input.scenesVersion.id, scenes.artifact.id);
  const incomplete = { ...structure.data, episodes: structure.data.episodes.slice(0, 6) };
  const draft = saveStructureDraft(database, project.id, incomplete, structureDraft.artifact.id);
  assert.throws(() => confirmStructure(database, project.id, draft.artifact.id), /全部集数/);
  assert.equal(database.getWritingArtifact(structure.artifact.id).status, 'approved', 'unconfirmed draft does not revoke accepted structure');
  const many = { structureId: structure.artifact.id, locationRegistryId: readBuilderVersion(database, project.id, 'locations:confirmed').artifact.id, batchStart: 1,
    scenes: [1, 2, 3, 4, 5].flatMap(n => Array.from({ length: n === 1 ? 6 : 1 }, (_, i) => sceneFixture(n, i + 1))) };
  const old = readBuilderVersion(database, project.id, 'scenes:1:draft');
  const manyDraft = saveSceneDraft(database, project.id, many, old.artifact.id);
  assert.equal(lockScenes(database, project.id, 1, manyDraft.artifact.id).data.scenes.filter(s => s.episode === 1).length, 6);
  const complex = structuredClone(many); complex.scenes[0].actionType = 'chase';
  const complexDraft = saveSceneDraft(database, project.id, complex, manyDraft.artifact.id);
  assert.throws(() => lockScenes(database, project.id, 1, complexDraft.artifact.id), /拍表/);
  complex.scenes[0].location = '门口→楼上';
  assert.throws(() => saveSceneDraft(database, project.id, complex, complexDraft.artifact.id), /单一地点|规范名称/);
});

test('builder reviews five complete drafts together and retains three revisions across provider switches and database reopen', async t => {
  const { root, database, project, structure } = await structureFixture(t);
  initializeBatch(database, project.id, 1);
  assert.throws(() => reviewInput(database, project.id, 1), /先写齐/);
  const input = draftInput(database, project.id, 1);
  const receipt = await builderReceipt(database, project.id, 'single_episode_write', input, '测试正文');
  assert.throws(() => acceptInitialDraft(database, project.id, 1, '测试正文', receipt), /测试替身/);
  await fillBuilderDrafts(database, project.id, 1);
  for (let round = 1; round <= 3; round++) {
    await reviewBuilderBatch(database, project.id, 1, [1, 2]);
    const shared = readBatch(database, project.id, 1).data.round.inputEpisodes;
    for (const episode of [1, 2]) {
      const next = revisionInput(database, project.id, 1);
      assert.equal(next.episode, episode);
      assert.equal(next.revisionOrdinal, round);
      assert.deepEqual(next.batchSnapshot, shared, 'all revisions in a round consume the same five original versions');
      assert.throws(() => reviewInput(database, project.id, 1), /全部待改集/);
      const text = next.batchSnapshot.find(item => item.episode === episode).text + `\n阿禾第${round}次收回手。`;
      acceptRevision(database, project.id, 1, text, await builderReceipt(database, project.id, 'revision', next, text, `fixture-${round}`), true);
    }
    assert.equal(readBatch(database, project.id, 1).data.status, 'recheck_ready');
    assert.throws(() => revisionInput(database, project.id, 1), /共同修订轮/);
    const reopened = new DramaDatabase(join(root, 'index.sqlite'));
    try { assert.equal(lifetimeRevisionCounts(reopened, project.id, 1)[1], round); }
    finally { reopened.close(); }
  }
  const lastInput = reviewInput(database, project.id, 1); const lastReport = fixtureReview(lastInput, [1, 2]);
  lastReport.continuity = { noChangesReason: '', updates: [{ id: 'key', kind: 'prop', characterIds: ['a'], value: '钥匙在阿禾手中',
    episode: 1, sceneId: 'scene_1_1', quote: '把钥匙握在掌心', state: 'established', followsFrom: [] }] };
  const final = acceptBatchReview(database, project.id, 1, lastReport, await builderReceipt(database, project.id, 'adaptation_review', lastInput, lastReport), true);
  assert.equal(final.data.status, 'closed');
  assert.equal(final.data.episodes[0].state, 'manual_review');
  assert.equal(final.data.episodes[2].state, 'reviewed');
  assert.equal(final.artifact.metadata.userApproval, false);
  assert.equal(final.data.remainingIssues.length, 2);
  assert.equal(readStructureWorkspace(database, project.id).currentBatchStart, 6);
  prepareSceneFixture(database, project.id, structure, 6);
  assert.deepEqual(initializeBatch(database, project.id, 6).data.episodeNumbers, [6, 7]);
  const next = draftInput(database, project.id, 6);
  assert.equal(next.previousEpisode.episode, 5);
  assert.equal(next.continuityRisks.length, 2);
  assert.equal(next.continuity.uncertainEntries[0].authority, 'uncertain_working_reference');
  assert.deepEqual(next.continuity.uncertainEntries[0].riskIssueIds, ['issue_1']);
  await fillBuilderDrafts(database, project.id, 6);
  await reviewBuilderBatch(database, project.id, 6);
  assert.equal(readStructureWorkspace(database, project.id).currentBatchStart, null);
  assert.equal(lifetimeRevisionCounts(database, project.id, 1)[1], 3);
});

test('builder rejects unsupported issues and mismatched receipts without consuming revisions', async t => {
  const { database, project } = await structureFixture(t);
  initializeBatch(database, project.id, 1); await fillBuilderDrafts(database, project.id, 1);
  const input = reviewInput(database, project.id, 1);
  assert.equal(input.episodeInputs.length, 5);
  assert.ok(input.episodeInputs.every(item => item.sourcePassages.length && item.dialogue.samples.length));
  const invented = fixtureReview(input, [1]); invented.issues[0].quote = '正文里从来没有的话';
  assert.throws(() => acceptBatchReview(database, project.id, 1, invented, { ...input }), /Invalid/);
  const badReceipt = await builderReceipt(database, project.id, 'adaptation_review', input, invented);
  assert.throws(() => acceptBatchReview(database, project.id, 1, invented, badReceipt, true), /原句证据/);
  assert.throws(() => acceptBatchReview(database, project.id, 1, invented, { ...badReceipt, responseModel: 'unrequested-fallback' }, true), /静默回退/);
  await reviewBuilderBatch(database, project.id, 1, [1]);
  const revision = revisionInput(database, project.id, 1);
  const original = revision.batchSnapshot[0].text;
  const unchanged = await builderReceipt(database, project.id, 'revision', revision, original);
  assert.throws(() => acceptRevision(database, project.id, 1, original, unchanged, true), /没有实际修改/);
  assert.equal(database.getWritingRun(unchanged.runId).status, 'failed');
  assert.equal(lifetimeRevisionCounts(database, project.id, 1)[1], 0);
  const wrong = await builderReceipt(database, project.id, 'revision', { inputChecksum: digest('other input') }, original + '不同正文');
  assert.throws(() => acceptRevision(database, project.id, 1, original + '不同正文', wrong, true), /回执输入/);
});

test('builder upstream changes re-review evidence instead of rewriting every draft or resetting history', async t => {
  const { database, project, dialogue, structure } = await structureFixture(t);
  initializeBatch(database, project.id, 1);
  let input = draftInput(database, project.id, 1);
  const text = '第1集\n1-1 外 门口 清晨\n阿禾：门没锁，你先进。';
  acceptInitialDraft(database, project.id, 1, text, await builderReceipt(database, project.id, 'single_episode_write', input, text), true);
  const voice = structuredClone(dialogue.data); voice.voices[0].sentenceRhythm = '在动作发生后用完整短句回应';
  saveCraftDocument(database, project.id, 'dialogue', voice, dialogue.artifact.id);
  assert.equal(readBatch(database, project.id, 1).artifact.status, 'stale');
  assert.equal(database.getWritingArtifact(structure.artifact.id).status, 'approved');
  assert.throws(() => draftInput(database, project.id, 1), /上游已变更/);
  const resumed = resumeBatchAfterUpstream(database, project.id, 1);
  assert.equal(resumed.data.status, 'drafting');
  assert.equal(resumed.data.episodes[0].text, text);
  await fillBuilderDrafts(database, project.id, 1);
  await reviewBuilderBatch(database, project.id, 1, [1], 'scenes');
  assert.throws(() => revisionInput(database, project.id, 1), /退回上游/);
  assert.throws(() => resumeBatchAfterUpstream(database, project.id, 1), /新分场/);
  prepareSceneFixture(database, project.id, structure, 1);
  assert.throws(() => resumeBatchAfterUpstream(database, project.id, 1), /没有实际修复/);
  const previousSceneDraft = readBuilderVersion(database, project.id, 'scenes:1:draft');
  const changedScene = structuredClone(previousSceneDraft.data); changedScene.scenes[0].strategyChange = '先放手听门内回应，再把钥匙交出';
  const repairedScene = saveSceneDraft(database, project.id, changedScene, previousSceneDraft.artifact.id);
  lockScenes(database, project.id, 1, repairedScene.artifact.id);
  const repaired = resumeBatchAfterUpstream(database, project.id, 1);
  assert.equal(repaired.data.status, 'review_ready');
  assert.equal(repaired.data.round, null);
  assert.equal(lifetimeRevisionCounts(database, project.id, 1)[1], 0);
  await reviewBuilderBatch(database, project.id, 1, [1]);
  input = revisionInput(database, project.id, 1);
  assert.deepEqual(readBatch(database, project.id, 1).data.round.targetEpisodes, [1]);
  assert.equal(input.currentEpisodeIssueIds[0], 'issue_1');
});

test('builder structure and scenes HTTP routes reject cross-project, stale edits and archived writes without model work', async t => {
  const { root, database, project, structureDraft, structure, scenes } = await structureFixture(t);
  const { buildApp } = await import('../build-local/server/app.js');
  const { Scheduler } = await import('../build-local/server/scheduler.js');
  const { MockPlatformAdapter } = await import('../build-local/server/platforms/mock-adapter.js');
  const adapter = new MockPlatformAdapter('jimeng', () => 1, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  const app = await buildApp({ database, scheduler, adapter: () => adapter });
  t.after(async () => { scheduler.stop(); await app.close(); });
  const prefix = `/api/writing/projects/${project.id}/builder`;
  const overview = (await app.inject({ method: 'GET', url: prefix })).json();
  assert.equal(overview.structure.confirmed.artifact.id, structure.artifact.id);
  assert.equal(overview.currentBatch, null);
  const input = await app.inject({ method: 'GET', url: `${prefix}/batches/1/input?stage=episode&episode=2` });
  assert.equal(input.statusCode, 200);
  assert.match(input.json().sourcePassages[0].text, /攥住钥匙/);
  const wrongVersion = await app.inject({ method: 'PUT', url: `${prefix}/structure`, payload: { data: structureDraft.data, expectedId: null } });
  assert.equal(wrongVersion.statusCode, 409);
  const otherRoot = join(root, 'isolated new work'); await mkdir(otherRoot);
  const other = bindProjectFolder(database, { name: '另一部作品', rootPath: otherRoot }).project;
  assert.equal((await app.inject({ method: 'POST', url: `/api/writing/projects/${other.id}/builder/structure/confirm`, payload: { draftId: structureDraft.artifact.id } })).statusCode, 409);
  const otherView = (await app.inject({ method: 'GET', url: `/api/writing/projects/${other.id}/builder` })).json();
  assert.equal(otherView.structure.confirmed, null);
  assert.equal(otherView.structure.currentBatchStart, null);
  const prepare = await app.inject({ method: 'POST', url: `${prefix}/batches/1/prepare` });
  assert.equal(prepare.statusCode, 200);
  assert.deepEqual(prepare.json().data.episodeNumbers, [1, 2, 3, 4, 5]);
  assert.equal((await app.inject({ method: 'GET', url: `${prefix}/batches/1/input?stage=review` })).statusCode, 409);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  database.archiveProject(project.id);
  assert.equal((await app.inject({ method: 'GET', url: `${prefix}/batches/1` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `${prefix}/batches/1/prepare` })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: `${prefix}/scenes/1/lock`, payload: { draftId: scenes.artifact.metadata.draftId } })).statusCode, 409);
});

test('builder continuity carries evidenced earlier state and open obligations into later batches', async t => {
  const { database, project, structure } = await structureFixture(t);
  initializeBatch(database, project.id, 1); await fillBuilderDrafts(database, project.id, 1);
  const input = reviewInput(database, project.id, 1);
  const report = fixtureReview(input);
  const basis = { characterIds: ['a'], quote: '把钥匙握在掌心', episode: 1, sceneId: 'scene_1_1', followsFrom: [], state: 'established' };
  report.continuity = { noChangesReason: '', updates: [
    { ...basis, id: 'key', kind: 'prop', value: '钥匙仍在阿禾手中' },
    { ...basis, id: 'invitation', kind: 'hook', quote: '门没锁，你先进。', value: '邀请是否被接受尚未兑现', followupEpisode: 6 },
  ] };
  const fabricated = structuredClone(report); fabricated.continuity.updates[0].quote = '原文没有的事实';
  assert.throws(() => acceptBatchReview(database, project.id, 1, fabricated, {}), /Invalid/);
  const badReceipt = await builderReceipt(database, project.id, 'adaptation_review', input, fabricated);
  assert.throws(() => acceptBatchReview(database, project.id, 1, fabricated, badReceipt, true), /连续性状态没有实际/);
  acceptBatchReview(database, project.id, 1, report, await builderReceipt(database, project.id, 'adaptation_review', input, report), true);
  prepareSceneFixture(database, project.id, structure, 6); initializeBatch(database, project.id, 6);
  const next = draftInput(database, project.id, 6);
  assert.equal(next.continuity.entries.find(item => item.id === 'key').value, '钥匙仍在阿禾手中');
  assert.equal(next.continuity.openPromisesAndHooks[0].id, 'invitation');
  assert.equal(next.continuity.entries[0].authority, 'reviewed_working_reference');
  assert.ok(next.inputDependencies[readBatch(database, project.id, 1).artifact.id].includes('continuity'));
  await fillBuilderDrafts(database, project.id, 6);
  const laterInput = reviewInput(database, project.id, 6); const later = fixtureReview(laterInput);
  later.continuity = { noChangesReason: '', updates: [{ ...basis, id: 'invitation', kind: 'hook', quote: '门没锁，你先进。', episode: 6, sceneId: 'scene_6_1', state: 'resolved', value: '本构造例已核对邀请兑现' }] };
  acceptBatchReview(database, project.id, 6, later, await builderReceipt(database, project.id, 'adaptation_review', laterInput, later), true);
  const all = readContinuityContext(database, project.id, 8);
  assert.equal(all.openPromisesAndHooks.length, 0);
  assert.equal(all.entries.find(item => item.id === 'key').originBatch, 1);
  assert.equal(all.entries.find(item => item.id === 'invitation').originBatch, 6);
});

test('builder promotes only evidenced five-episode learning after recheck and keeps it separate from the dialogue bible', async t => {
  const { database, project, structure } = await structureFixture(t);
  initializeBatch(database, project.id, 1); await fillBuilderDrafts(database, project.id, 1);
  await reviewBuilderBatch(database, project.id, 1, [1]);
  const revision = revisionInput(database, project.id, 1);
  const revisedText = `${revision.batchSnapshot[0].text}\n阿禾先让出门口，再把钥匙收回掌心。`;
  acceptRevision(database, project.id, 1, revisedText,
    await builderReceipt(database, project.id, 'revision', revision, revisedText), true);
  const recheck = reviewInput(database, project.id, 1);
  const report = fixtureReview(recheck);
  report.learning = { noPromotionsReason: '', promotions: [{
    id: 'voice_action_before_line', category: 'voice', rule: '重要开口先用关系动作改变站位，再落台词。',
    scope: '阿禾在关系试探场中的开口', characterIds: ['a'], episode: 1, sceneId: 'scene_1_1',
    fromEpisode: 6, toEpisode: 7, sourceType: 'resolved_issue', sourceIds: ['issue_1'],
    positiveQuote: '阿禾先让出门口，再把钥匙收回掌心。', negativeExample: '门没锁，你先进。',
    evidence: '第一轮声音问题经定点修订后，本轮voice检查无剩余问题。',
  }] };
  const borrowedMechanism = structuredClone(report); borrowedMechanism.learning.promotions[0].sourceType = 'skill_mechanism';
  borrowedMechanism.learning.promotions[0].sourceIds = ['mechanism_not_retrieved_here'];
  const mechanismReceipt = await builderReceipt(database, project.id, 'adaptation_review', recheck, borrowedMechanism);
  assert.throws(() => acceptBatchReview(database, project.id, 1, borrowedMechanism, mechanismReceipt, true), /不在本批真实现场摄取卡/);
  const fabricated = structuredClone(report); fabricated.learning.promotions[0].positiveQuote = '正文中不存在的正例';
  const fabricatedReceipt = await builderReceipt(database, project.id, 'adaptation_review', recheck, fabricated);
  assert.throws(() => acceptBatchReview(database, project.id, 1, fabricated, fabricatedReceipt, true), /正例没有当前正文/);
  const closed = acceptBatchReview(database, project.id, 1, report,
    await builderReceipt(database, project.id, 'adaptation_review', recheck, report), true);
  assert.equal(closed.data.status, 'closed');
  const learning = readLearningContext(database, project.id, 6);
  assert.equal(learning.active[0].id, 'voice_action_before_line');
  assert.equal(learning.active[0].authority, 'verified_batch_learning');
  assert.equal(learning.active[0].sourceType, 'resolved_issue');
  assert.equal(readBuilderVersion(database, project.id, 'dialogue:bible').data.samples.some(item => item.text.includes('让出门口')), false,
    'batch learning does not rewrite the immutable source/dialogue layers');
  prepareSceneFixture(database, project.id, structure, 6); initializeBatch(database, project.id, 6);
  const next = draftInput(database, project.id, 6);
  assert.equal(next.learning.active[0].rule, '重要开口先用关系动作改变站位，再落台词。');
  assert.ok(next.inputDependencies[closed.artifact.id].includes('learning'));
});

test('builder execution routes are explicit, credential-free and have quota-only fallback without starting work', async t => {
  const { database, project } = await craftFixture(t);
  const base = { mode: 'automatic_batches', skillRetrieval: 'required_per_creative_stage', fallbackPolicy: 'quota_exhausted_only', maxRevisionsPerEpisode: 3 };
  const incomplete = saveExecutionDraft(database, project.id, { ...base, routes: [] }, null);
  assert.throws(() => confirmExecutionSettings(database, project.id, incomplete.artifact.id), /缺少路由/);
  const routes = builderExecutionStages.flatMap(stage => stage === 'prose' ? [
    { stage, priority: 1, provider: 'sensenova', model: 'glm-5.2', reasoningEffort: 'max' },
    { stage, priority: 2, provider: 'sensenova', model: 'deepseek-v4-flash', reasoningEffort: 'provider_default_maximum_available' },
    { stage, priority: 3, provider: 'codex_cli', model: 'gpt-5.6-sol', reasoningEffort: 'max' },
  ] : [{ stage, priority: 1, provider: 'sensenova', model: 'glm-5.2', reasoningEffort: 'max' }]);
  const configured = saveExecutionDraft(database, project.id, { ...base, routes }, incomplete.artifact.id);
  const confirmed = confirmExecutionSettings(database, project.id, configured.artifact.id);
  assert.equal(confirmed.data.routes.filter(item => item.stage === 'prose').length, 3);
  assert.equal(confirmed.artifact.metadata.credentialsStored, false);
  assert.equal(confirmed.artifact.metadata.startsProduction, false);
  assert.equal(database.listWritingRuns(project.id).length, 0);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  assert.throws(() => saveExecutionDraft(database, project.id, { ...base, routes: routes.map(item => ({ ...item, model: item.provider === 'sensenova' ? 'not-in-account' : item.model })) }, configured.artifact.id), /SenseNova/);
  assert.throws(() => saveExecutionDraft(database, project.id, { ...base, routes: [
    { stage: 'analysis', priority: 1, provider: 'longai_glm', model: 'glm-5.2', reasoningEffort: 'max' },
  ] }, configured.artifact.id), /Invalid option|expected one of/);
  assert.throws(() => saveExecutionDraft(database, project.id, { ...base, routes, apiKey: 'sk-never-save-this-value' }, configured.artifact.id), /unrecognized|Unrecognized/i);
  const retired = saveBuilderVersion(database, project.id, 'execution:draft', { ...base, routes: [
    { stage: 'analysis', priority: 1, provider: 'longai_glm', model: 'glm-5.2', reasoningEffort: 'max' },
  ] }, { expectedId: configured.artifact.id });
  const projected = readScriptBuilder(database, project.id);
  assert.equal(projected.execution.requiresResave, true);
  assert.deepEqual(projected.execution.draft.data.routes, []);
  assert.throws(() => confirmExecutionSettings(database, project.id, retired.artifact.id), /已退役|不再支持/);
  database.archiveProject(project.id);
  assert.throws(() => saveExecutionDraft(database, project.id, confirmed.data, retired.artifact.id), /已归档/);
});

test('development stages use saved project evidence, strict schemas and model-draft provenance without skipping human gates', async t => {
  const analysisCase = await craftFixture(t);
  configureBuilderExecution(analysisCase.database, analysisCase.project.id);
  const analysisInput = developmentInput(analysisCase.database, analysisCase.project.id, 'analysis_draft');
  assert.match(analysisInput.source.chapters[0].numberedText, /L3\t阿禾：门没锁，你先进。/);
  const analysisRun = await prepareDevelopmentExecution(analysisCase.database, analysisCase.project.id, 'analysis_draft', { retrieveMechanisms: fakeSkillRetriever });
  const analysisManifest = readBuilderManifest(analysisRun);
  assert.equal(analysisManifest.executionStage, 'analysis');
  assert.equal(analysisManifest.action.kind, 'analysis_draft');
  assert.match(await readFile(analysisManifest.promptPath, 'utf8'), /逐章区分完整正文与概述/);
  const nextAnalysis = await finishPreparedBuilderRun(analysisCase.database, analysisRun, analysisCase.analysis.data);
  assert.equal(nextAnalysis.artifact.metadata.editor, 'model_draft');
  assert.equal(nextAnalysis.artifact.metadata.generationReceipt.runId, analysisRun.id);
  assert.equal(analysisCase.database.getWritingRun(analysisRun.id).status, 'awaiting_human');
  assert.equal(readCraftDocuments(analysisCase.database, analysisCase.project.id).facts.artifact.status, 'stale');

  const factsCase = await craftFixture(t);
  configureBuilderExecution(factsCase.database, factsCase.project.id);
  const factsRun = await prepareDevelopmentExecution(factsCase.database, factsCase.project.id, 'facts_draft', { retrieveMechanisms: fakeSkillRetriever });
  assert.equal(readBuilderManifest(factsRun).executionStage, 'facts_dialogue');
  const nextFacts = await finishPreparedBuilderRun(factsCase.database, factsRun, factsCase.facts.data);
  assert.equal(nextFacts.artifact.metadata.editor, 'model_draft');
  assert.equal(readCraftDocuments(factsCase.database, factsCase.project.id).dialogue.artifact.status, 'awaiting_human',
    'byte-equivalent character facts do not withdraw an unchanged dialogue projection');

  const dialogueCase = await craftFixture(t);
  configureBuilderExecution(dialogueCase.database, dialogueCase.project.id);
  const dialogueRun = await prepareDevelopmentExecution(dialogueCase.database, dialogueCase.project.id, 'dialogue_draft', { retrieveMechanisms: fakeSkillRetriever });
  const dialoguePrompt = await readFile(readBuilderManifest(dialogueRun).promptPath, 'utf8');
  assert.match(dialoguePrompt, /用户手改句.*有效已审正文.*原著逐字句.*新拟测试句/);
  assert.match(dialoguePrompt, /没有实际口读就只登记pending/);
  const nextDialogue = await finishPreparedBuilderRun(dialogueCase.database, dialogueRun, dialogueCase.dialogue.data);
  assert.equal(nextDialogue.artifact.metadata.editor, 'model_draft');
  assert.equal(nextDialogue.data.samples[0].kind, 'source_quote');

  const structureCase = await structureFixture(t);
  configureBuilderExecution(structureCase.database, structureCase.project.id);
  const structureRun = await prepareDevelopmentExecution(structureCase.database, structureCase.project.id, 'structure_draft', { retrieveMechanisms: fakeSkillRetriever });
  assert.equal(readBuilderManifest(structureRun).executionStage, 'structure');
  const nextStructure = await finishPreparedBuilderRun(structureCase.database, structureRun, structureCase.structure.data);
  assert.equal(nextStructure.artifact.metadata.editor, 'model_draft');
  assert.equal(structureCase.database.getWritingArtifact(structureCase.structure.artifact.id).status, 'approved', 'a generated draft does not silently replace the user-confirmed structure');

  const scenesCase = await structureFixture(t);
  configureBuilderExecution(scenesCase.database, scenesCase.project.id);
  const scenesRun = await prepareDevelopmentExecution(scenesCase.database, scenesCase.project.id, 'scenes_draft', { batchStart: 1, retrieveMechanisms: fakeSkillRetriever });
  const scenesManifest = readBuilderManifest(scenesRun);
  assert.equal(scenesManifest.executionStage, 'scenes');
  assert.equal(scenesManifest.batchStart, 1);
  const nextScenes = await finishPreparedBuilderRun(scenesCase.database, scenesRun, scenesCase.scenes.data);
  assert.equal(nextScenes.artifact.metadata.editor, 'model_draft');
  assert.equal(readBuilderVersion(scenesCase.database, scenesCase.project.id, 'scenes:1:locked').artifact.status, 'approved', 'an unconfirmed scene draft cannot silently replace the existing lock');
});

test('development HTTP execution uses the existing queue and automatic batch mode does not skip from analysis into facts', async t => {
  const { root, database, project, analysis } = await craftFixture(t);
  configureBuilderExecution(database, project.id, 'automatic_batches');
  const adapter = join(root, 'development-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args();prompt=pathlib.Path(a.prompt_file).read_text(encoding='utf8');data=json.loads(prompt.split('输入：\n')[-1]);content=json.dumps(data['currentSavedDraft']['data'],ensure_ascii=False)
pathlib.Path(a.output).write_text(content+'\n',encoding='utf8');r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':a.model,'reasoning_effort':'max','transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'completed','failure_category':None};pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const retrievals = [];
  const retriever = async (stage, directory) => { retrievals.push(stage); return fakeSkillRetriever(stage, directory); };
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: retriever });
  const { buildApp } = await import('../build-local/server/app.js');
  const { Scheduler } = await import('../build-local/server/scheduler.js');
  const { MockPlatformAdapter } = await import('../build-local/server/platforms/mock-adapter.js');
  const platform = new MockPlatformAdapter('jimeng', () => 1, 60_000);
  const scheduler = new Scheduler(database, () => platform);
  const app = await buildApp({ database, scheduler, adapter: () => platform, writingAutomationCoordinator: coordinator,
    builderMechanismRetriever: retriever });
  t.after(async () => { scheduler.stop(); await app.close(); });
  const response = await app.inject({ method: 'POST', url: `/api/writing/projects/${project.id}/builder/development/analysis_draft/execute`, payload: {} });
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(response.json().run.expectedSchema.actionKind, 'analysis_draft');
  await waitFor(() => readCraftDocuments(database, project.id).analysis.artifact.version > analysis.artifact.version);
  assert.deepEqual(retrievals, ['analysis']);
  const runs = database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1');
  assert.equal(runs.length, 1, 'automatic mode may continue within a five-episode batch, not skip a human development gate');
  assert.equal(runs[0].status, 'awaiting_human');
  assert.equal(database.db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='writing_background_queue'").get().count, 1);
});

test('development execution safely unwraps one JSON fence and revalidates a completed failed receipt without another model call', async t => {
  const { root, database, project, analysis } = await craftFixture(t);
  configureBuilderExecution(database, project.id);
  const prepared=await prepareDevelopmentExecution(database,project.id,'analysis_draft',{retrieveMechanisms:fakeSkillRetriever});
  const manifest=readBuilderManifest(prepared);const prompt=await readFile(manifest.promptPath,'utf8');const input=JSON.parse(prompt.split('输入：\n').at(-1));
  await writeFile(manifest.outputPath,`\`\`\`json\n${JSON.stringify(input.currentSavedDraft.data)}\n\`\`\`\n`);
  await writeFile(manifest.transportReceiptPath,JSON.stringify({schema:'dramaflow-text-transport/v1',provider:'sensenova',requested_model:'glm-5.2',response_model:'glm-5.2',reasoning_effort:'max',transport:'sse_stream',started_at:Date.now()/1000,completed_at:Date.now()/1000,status:'completed',failure_category:null}));
  database.updateWritingRun(prepared.id,{status:'failed',errorMessage:'旧版严格解析拒绝了单一JSON围栏',progressMessage:'生成完成，但本机回填校验失败'});
  const calls=join(root,'unexpected-provider-call');const adapter=join(root,'must-not-run.py');
  await writeFile(adapter,`import pathlib\npathlib.Path(${JSON.stringify(calls)}).write_text('called')\nraise SystemExit(1)\n`);
  const coordinator=new WritingAutomationCoordinator(database,{textProviderAdapter:adapter,retrieveMechanisms:fakeSkillRetriever});t.after(async()=>coordinator.stopAll());
  const result=await coordinator.prepareAndLaunchDevelopment(project.id,'analysis_draft',undefined,fakeSkillRetriever);
  assert.equal(result.run.id,prepared.id,database.getWritingRun(prepared.id).errorMessage);assert.equal(result.launched,false);assert.equal(result.run.status,'awaiting_human');
  assert.equal(result.run.errorMessage,null,'a successfully revalidated run clears its stale failure text');
  assert.equal(readCraftDocuments(database,project.id).analysis.artifact.version,analysis.artifact.version+1);
  await assert.rejects(readFile(calls),/ENOENT/,'local revalidation must not invoke the provider again');
  const {parseBuilderStructuredOutput}=await import('../build-local/server/writing/builder-batch.js');
  assert.deepEqual(parseBuilderStructuredOutput('```json\n{"events":[{"ev-03","title":"补齐键名"}]}\n```'),{events:[{id:'ev-03',title:'补齐键名'}]});
  assert.throws(()=>parseBuilderStructuredOutput('before\n```json\n{}\n```'),/不是有效JSON|无法安全解包|单一JSON对象/);
  assert.throws(()=>parseBuilderStructuredOutput('```javascript\n{}\n```'),/无法安全解包/);
});

test('development quota fallback preserves the same evidence input and does not turn ordinary errors into model switching', async t => {
  const { root, database, project, analysis } = await craftFixture(t);
  const routes = builderExecutionStages.flatMap(stage => stage === 'analysis' ? [
    { stage, priority: 1, provider: 'sensenova', model: 'glm-5.2', reasoningEffort: 'max' },
    { stage, priority: 2, provider: 'sensenova', model: 'deepseek-v4-flash', reasoningEffort: 'provider_default_maximum_available' },
  ] : [{ stage, priority: 1, provider: 'sensenova', model: 'glm-5.2', reasoningEffort: 'max' }]);
  const settings = saveExecutionDraft(database, project.id, { mode: 'manual_steps', routes,
    skillRetrieval: 'required_per_creative_stage', fallbackPolicy: 'quota_exhausted_only', maxRevisionsPerEpisode: 3 }, null);
  confirmExecutionSettings(database, project.id, settings.artifact.id);
  const adapter = join(root, 'development-quota-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,sys,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args();r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':None,'reasoning_effort':'max' if a.model=='glm-5.2' else 'provider_default_maximum_available','transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'failed','failure_category':None}
if a.model=='glm-5.2': r['failure_category']='quota_exhausted_remote';pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8');sys.exit(40)
prompt=pathlib.Path(a.prompt_file).read_text(encoding='utf8');data=json.loads(prompt.split('输入：\n')[-1]);pathlib.Path(a.output).write_text(json.dumps(data['currentSavedDraft']['data'],ensure_ascii=False)+'\n',encoding='utf8');r.update({'response_model':a.model,'status':'completed'});pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const retrievals = [];
  const retriever = async (stage, directory) => { retrievals.push(stage); return fakeSkillRetriever(stage, directory); };
  const first = await prepareDevelopmentExecution(database, project.id, 'analysis_draft', { retrieveMechanisms: retriever });
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: retriever });
  t.after(async () => coordinator.stopAll()); coordinator.launch(first.id);
  await waitFor(() => readCraftDocuments(database, project.id).analysis.artifact.version > analysis.artifact.version);
  const runs = database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1').reverse();
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map(run => readBuilderManifest(run).action.kind), ['analysis_draft', 'analysis_draft']);
  assert.equal(new Set(runs.map(run => readBuilderManifest(run).attemptId)).size, 1);
  assert.equal(new Set(runs.map(run => readBuilderManifest(run).inputChecksum)).size, 1);
  assert.deepEqual(retrievals, ['analysis']);
  assert.equal(runs.at(-1).expectedSchema.model, 'deepseek-v4-flash');
});

test('development analysis carries a long selected source past the former five-episode limit without truncating its tail', async t => {
  const { database, project, service } = await boundFixture(t);
  const sourcePath = join(project.rootPath, 'long-source.txt');
  const sourceText = `第一章 长卷一\n${'甲'.repeat(70_000)}\n第二章 长卷二\n${'乙'.repeat(70_000)}SOURCE_TAIL_MARKER`;
  await writeFile(sourcePath, sourceText);
  const source = service.importNovel(project.id, sourcePath).document;
  const draft = saveRequirementsDraft(database, project.id, completeRequirements(source.id), null);
  confirmRequirements(database, project.id, draft.artifact.id);
  configureBuilderExecution(database, project.id);
  const run = await prepareDevelopmentExecution(database, project.id, 'analysis_draft', { retrieveMechanisms: fakeSkillRetriever });
  const prompt = await readFile(readBuilderManifest(run).promptPath, 'utf8');
  assert.ok(Buffer.byteLength(prompt) > 180_000, 'long-form analysis is no longer constrained by the old batch-sized cap');
  assert.match(prompt, /SOURCE_TAIL_MARKER/);
  assert.equal(database.listWritingRuns(project.id).length, 1);
  assert.equal(readCraftDocuments(database, project.id).analysis, null);
});

test('development analysis automatically validates every long-source volume, merges once, and stops at the human gate', async t => {
  const { root, database, project, service } = await boundFixture(t);
  const sourcePath = join(project.rootPath, 'multi-volume-source.txt');
  const chapterNames = ['第一章', '第二章', '第三章', '第四章', '第五章', '第六章'];
  const sourceText = chapterNames.map((name, index) => `${name} 长卷${index + 1}\n卷${index + 1}开端。${String.fromCharCode(0x7532 + index).repeat(35_000)}${index === 5 ? 'SOURCE_FINAL_TAIL' : ''}`).join('\n');
  await writeFile(sourcePath, sourceText);
  const source = service.importNovel(project.id, sourcePath).document;
  assert.equal(database.listSourceChapters(source.id).length, 6);
  const draft = saveRequirementsDraft(database, project.id, completeRequirements(source.id, { sourceChapterEnd: 6 }), null);
  const requirementsVersion = confirmRequirements(database, project.id, draft.artifact.id);
  configureBuilderExecution(database, project.id, 'automatic_batches');
  const initialInput = developmentInput(database, project.id, 'analysis_draft');
  assert.equal(initialInput.analysisMode, 'volume');
  assert.equal(initialInput.volume.index, 1);
  assert.ok(initialInput.volume.count > 1);

  const adapter = join(root, 'long-source-volume-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args()
prompt=pathlib.Path(a.prompt_file).read_text(encoding='utf8');data=json.loads(prompt.split('输入：\n')[-1]);mode=data['analysisMode']
if mode=='volume': chapters=[item['chapter'] for item in data['source']['chapters']]
elif mode=='merge': chapters=[item['chapter'] for item in data['sourceIndex']['chapters']]
else: chapters=[item['chapter'] for item in data['source']['chapters']]
result={'requirementsId':data['requirementsVersion']['id'],'chapterKinds':[{'chapter':n,'kind':'undetermined','note':'构造分卷校验样本'} for n in chapters],'anchors':[],'assets':[],'events':[],'threads':[],'alternatives':[]}
pathlib.Path(a.output).write_text(json.dumps(result,ensure_ascii=False)+'\n',encoding='utf8')
r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':a.model,'reasoning_effort':'max','transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'completed','failure_category':None};pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const retrievals = [];
  const retriever = async (stage, directory) => { retrievals.push(stage); return fakeSkillRetriever(stage, directory); };
  const first = await prepareDevelopmentExecution(database, project.id, 'analysis_draft', { retrieveMechanisms: retriever });
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: retriever });
  t.after(async () => coordinator.stopAll());
  assert.equal(coordinator.launch(first.id), true);
  const finalAnalysis = await waitFor(() => readCraftDocuments(database, project.id).analysis, 15_000);

  assert.deepEqual(finalAnalysis.data.chapterKinds.map(item => item.chapter), [1, 2, 3, 4, 5, 6]);
  assert.equal(finalAnalysis.artifact.metadata.editor, 'model_draft');
  assert.equal(finalAnalysis.artifact.metadata.sourceChecksum, source.checksum);
  assert.equal(finalAnalysis.data.requirementsId, requirementsVersion.artifact.id);
  const runs = database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1').reverse();
  const manifests = runs.map(readBuilderManifest);
  const runInputs = await Promise.all(manifests.map(async manifest =>
    JSON.parse((await readFile(manifest.promptPath, 'utf8')).split('输入：\n').at(-1))));
  const volumeInputs = runInputs.filter(input => input.analysisMode === 'volume');
  assert.equal(volumeInputs.length, initialInput.volume.count);
  assert.ok(volumeInputs.every(input => Buffer.byteLength(JSON.stringify(input.source.chapters)) <= 120_000),
    'each model-facing source volume stays below the response-safe source budget');
  assert.deepEqual(volumeInputs.flatMap(input => input.source.chapters.map(chapter => chapter.chapter)), [1, 2, 3, 4, 5, 6],
    'volume splitting neither drops nor duplicates a chapter');
  assert.equal(manifests.length, initialInput.volume.count + 1, 'all volumes are followed by exactly one merge');
  assert.ok(manifests.every(manifest => manifest.action.kind === 'analysis_draft'));
  assert.ok(runs.every(run => run.status === 'awaiting_human'));
  assert.deepEqual(retrievals, ['analysis'], 'one live skill intake is reused within the same analysis stage');
  const volumeArtifactIds = runs.filter((_, index) => runInputs[index].analysisMode === 'volume').map(run => run.outputArtifactId);
  const finalInputIds = database.writingArtifactInputIds(finalAnalysis.artifact.id);
  assert.ok(volumeArtifactIds.every(id => id && finalInputIds.includes(id)));
  assert.ok(volumeArtifactIds.every(id => Object.hasOwn(finalAnalysis.artifact.metadata.builderDependencies, id)));
  assert.equal(readCraftDocuments(database, project.id).facts, null);
  assert.equal(readCraftDocuments(database, project.id).dialogue, null);
  assert.equal(readBuilderVersion(database, project.id, 'season:structure'), null);
  assert.equal(database.listEpisodeWritingStates(project.id).length, 0);
  assert.equal(database.db.prepare('SELECT COUNT(*) AS count FROM writing_background_queue').get().count, 0);
  assert.match(runInputs.find(input => input.analysisMode === 'volume' && input.volume.index === input.volume.count)
    .source.chapters.at(-1).numberedText, /SOURCE_FINAL_TAIL/, 'the final source tail reaches an actual model input');
});

test('development analysis rejects missing chapters, reuses source-neutral volumes for direction changes, and refreshes changed context', async t => {
  const { database, project, service } = await boundFixture(t);
  const sourcePath = join(project.rootPath, 'volume-validation-source.txt');
  const sourceText = ['第一章', '第二章', '第三章', '第四章', '第五章', '第六章']
    .map((name, index) => `${name} 第${index + 1}卷\n${'甲乙丙丁戊己'[index].repeat(35_000)}`).join('\n');
  await writeFile(sourcePath, sourceText);
  const source = service.importNovel(project.id, sourcePath).document;
  const draft = saveRequirementsDraft(database, project.id, completeRequirements(source.id, { sourceChapterEnd: 6 }), null);
  const firstRequirements = confirmRequirements(database, project.id, draft.artifact.id);
  configureBuilderExecution(database, project.id);
  const input = developmentInput(database, project.id, 'analysis_draft');
  assert.equal(input.analysisMode, 'volume');
  assert.ok(input.source.chapters.length >= 1);
  const missing = { requirementsId: firstRequirements.artifact.id,
    chapterKinds: input.source.chapters.slice(1).map(item => ({ chapter: item.chapter, kind: 'undetermined', note: '故意漏掉首章' })),
    anchors: [], assets: [], events: [], threads: [], alternatives: [] };
  const receipt = await builderReceipt(database, project.id, 'adaptation_strategy', input, missing);
  assert.throws(() => acceptDevelopmentDraft(database, project.id, 'analysis_draft', undefined, missing, receipt, true), /不能静默漏章/);
  assert.equal(readBuilderVersion(database, project.id, input.volume.scope), null);

  const valid = { ...missing, chapterKinds: input.source.chapters.map(item => ({ chapter: item.chapter, kind: 'undetermined', note: '本卷已登记' })) };
  const validReceipt = await builderReceipt(database, project.id, 'adaptation_strategy', input, valid);
  const savedVolume = acceptDevelopmentDraft(database, project.id, 'analysis_draft', undefined, valid, validReceipt, true);
  assert.equal(savedVolume.data.requirementsId, firstRequirements.artifact.id);
  let mergeInput = developmentInput(database, project.id, 'analysis_draft');
  while (mergeInput.analysisMode === 'volume') {
    const volume = { requirementsId: firstRequirements.artifact.id,
      chapterKinds: mergeInput.source.chapters.map(item => ({ chapter: item.chapter, kind: 'undetermined', note: '本卷已登记' })),
      anchors: [], assets: [], events: [], threads: [], alternatives: [] };
    const volumeReceipt = await builderReceipt(database, project.id, 'adaptation_strategy', mergeInput, volume);
    acceptDevelopmentDraft(database, project.id, 'analysis_draft', undefined, volume, volumeReceipt, true);
    mergeInput = developmentInput(database, project.id, 'analysis_draft');
  }
  assert.equal(mergeInput.analysisMode, 'merge');
  const incompleteMerge = { requirementsId: firstRequirements.artifact.id,
    chapterKinds: mergeInput.sourceIndex.chapters.slice(0, -1).map(item => ({ chapter: item.chapter, kind: 'undetermined', note: '合并时故意漏掉末章' })),
    anchors: [], assets: [], events: [], threads: [], alternatives: [] };
  const mergeReceipt = await builderReceipt(database, project.id, 'adaptation_strategy', mergeInput, incompleteMerge);
  assert.throws(() => acceptDevelopmentDraft(database, project.id, 'analysis_draft', undefined, incompleteMerge, mergeReceipt, true), /不能静默漏章/);
  assert.equal(readCraftDocuments(database, project.id).analysis, null);

  const nextDraft = saveRequirementsDraft(database, project.id, { ...draft.data, direction: '同一原著改为关系驱动方向' }, draft.artifact.id);
  const nextRequirements = confirmRequirements(database, project.id, nextDraft.artifact.id);
  const directionMerge = developmentInput(database, project.id, 'analysis_draft');
  assert.equal(directionMerge.analysisMode, 'merge', 'source-neutral volumes are reused when only the selected direction changes');
  assert.equal(directionMerge.requirementsVersion.id, nextRequirements.artifact.id);
  assert.ok(directionMerge.volumeVersions.some(item => item.artifactId === savedVolume.artifact.id));

  const referencePath = join(project.rootPath, 'new-analysis-process.md');
  await writeFile(referencePath, '分析时明确区分行动因果和关系因果。');
  const reference = registerBuilderReference(database, project.id, referencePath).document;
  const referenceDraft = saveRequirementsDraft(database, project.id, { ...nextDraft.data,
    referenceSelections: [{ documentId: reference.id, purpose: 'process_reference' }],
  }, nextDraft.artifact.id);
  const referenceRequirements = confirmRequirements(database, project.id, referenceDraft.artifact.id);
  const restarted = developmentInput(database, project.id, 'analysis_draft');
  assert.equal(restarted.analysisMode, 'volume');
  assert.equal(restarted.volume.index, 1, 'changed analysis reference context must rebuild source volumes');
  assert.equal(restarted.requirementsVersion.id, referenceRequirements.artifact.id);
  assert.equal(restarted.expectedDraftId, savedVolume.artifact.id, 'the same volume scope is replaced through optimistic locking');
});

test('model analysis canonicalizes traceable flattened anchors but human edits remain strict', async t => {
  const { database, project, service } = await boundFixture(t);
  const sourcePath = join(project.rootPath, 'anchor-canonicalization-source.txt');
  await writeFile(sourcePath, '第一章 门口\n阿禾推开门。\n她停了一下。\n阿禾：门没锁，你先进。\n第二章 清晨\n天亮了。');
  const source = service.importNovel(project.id, sourcePath).document;
  const draft = saveRequirementsDraft(database, project.id, completeRequirements(source.id, { sourceChapterEnd: 2 }), null);
  const req = confirmRequirements(database, project.id, draft.artifact.id);
  configureBuilderExecution(database, project.id);
  const input = developmentInput(database, project.id, 'analysis_draft');
  assert.equal(input.analysisMode, 'direct');
  const output = { requirementsId: req.artifact.id,
    chapterKinds: [{ chapter: 1, kind: 'full_prose', note: '完整动作与对白' },
      { chapter: 2, kind: 'full_prose', note: '清晨场景' }],
    anchors: [{ id: 'door_trace', chapter: 2, fromLine: 2, toLine: 4,
      text: '阿禾推开门。……阿禾：门没锁，你先进。', context: '开门后让对方先进' }],
    assets: [{ id: 'desire', kind: 'desire', summary: '让对方先进门', basis: 'source_fact', anchorIds: ['door_trace'], reason: '动作与对白对应' }],
    events: [], threads: [], alternatives: [] };
  const receipt = await builderReceipt(database, project.id, 'adaptation_strategy', input, output);
  const saved = acceptDevelopmentDraft(database, project.id, 'analysis_draft', undefined, output, receipt, true);
  assert.equal(saved.data.anchors[0].chapter, 1);
  assert.equal(saved.data.anchors[0].text, '阿禾推开门。\n她停了一下。\n阿禾：门没锁，你先进。');
  assert.deepEqual(saved.artifact.metadata.modelNormalization.sourceAnchors[0], {
    id: 'door_trace', method: 'unique_ordered_fragments', originalChapter: 2, originalFromLine: 2, originalToLine: 4,
    canonicalChapter: 1, canonicalFromLine: 2, canonicalToLine: 4,
    originalTextChecksum: digest(output.anchors[0].text),
    canonicalTextChecksum: digest('阿禾推开门。\n她停了一下。\n阿禾：门没锁，你先进。'),
  });
  const humanCompression = structuredClone(saved.data);
  humanCompression.anchors[0].text = output.anchors[0].text;
  assert.throws(() => saveCraftDocument(database, project.id, 'analysis', humanCompression, saved.artifact.id), /逐字不符/);
});

test('model anchor normalization repairs only ordered literal omissions and one safe single-line particle typo', async t => {
  const { database, project, service } = await boundFixture(t);
  const sourcePath = join(project.rootPath, 'anchor-safe-repair-source.txt');
  await writeFile(sourcePath, '第一章 夜路\n有一队山匪夜袭驿站，就是冲着住在驿站里的人来的。\n甲开口，藏不住事，看到什么说什么。\n中间的人拦了一句。\n乙回答，我已经知道了。');
  const source = service.importNovel(project.id, sourcePath).document;
  const draft = saveRequirementsDraft(database, project.id, completeRequirements(source.id, { sourceChapterEnd: 1 }), null);
  const req = confirmRequirements(database, project.id, draft.artifact.id);
  configureBuilderExecution(database, project.id);
  const input = developmentInput(database, project.id, 'analysis_draft');
  const output = { requirementsId: req.artifact.id, chapterKinds: [{ chapter: 1, kind: 'full_prose', note: '完整正文' }],
    anchors: [
      { id: 'particle', chapter: 1, fromLine: 2, toLine: 2, text: '有一队山匪夜袭驿站，就是冲着住在驿站里的人来了。', context: '单个安全助词误写' },
      { id: 'omission', chapter: 1, fromLine: 3, toLine: 5, text: '甲开口，看到什么说什么。\n乙回答，我已经知道了。', context: '保留前后逐字片段' },
    ], assets: [], events: [], threads: [], alternatives: [] };
  const receipt = await builderReceipt(database, project.id, 'adaptation_strategy', input, output);
  const saved = acceptDevelopmentDraft(database, project.id, 'analysis_draft', undefined, output, receipt, true);
  assert.equal(saved.data.anchors[0].text, '有一队山匪夜袭驿站，就是冲着住在驿站里的人来的。');
  assert.equal(saved.artifact.metadata.modelNormalization.sourceAnchors[0].method, 'declared_single_line_safe_particle');
  assert.equal(saved.data.anchors[1].text, '甲开口，藏不住事，看到什么说什么。\n中间的人拦了一句。\n乙回答，我已经知道了。');
  assert.equal(saved.artifact.metadata.modelNormalization.sourceAnchors[1].method, 'declared_ordered_fragments');
  const unsafe = structuredClone(output); unsafe.anchors[0].text = '有一队山匪没有夜袭驿站，就是冲着住在驿站里的人来的。';
  const unsafeReceipt = await builderReceipt(database, project.id, 'adaptation_strategy', developmentInput(database, project.id, 'analysis_draft'), unsafe);
  assert.throws(() => acceptDevelopmentDraft(database, project.id, 'analysis_draft', undefined, unsafe, unsafeReceipt, true), /逐字不符/);
});

test('builder execution manifest carries actual source and voice input, remains idempotent while active, and rejects silent fallback', async t => {
  const { database, project } = await structureFixture(t);
  configureBuilderExecution(database, project.id);
  initializeBatch(database, project.id, 1);
  const run = await prepareBuilderExecution(database, project.id, 1, { retrieveMechanisms: fakeSkillRetriever });
  const manifest = readBuilderManifest(run);
  const prompt = await readFile(manifest.promptPath, 'utf8');
  assert.match(prompt, /阿禾攥住钥匙/);
  assert.match(prompt, /门没锁，你先进/);
  assert.equal(manifest.route.provider, 'sensenova');
  assert.equal(manifest.route.reasoningEffort, 'max');
  assert.equal(run.expectedSchema.batchStart, 1);
  assert.equal(run.expectedSchema.settingsId, manifest.settingsId);
  assert.equal((await prepareBuilderExecution(database, project.id, 1, { retrieveMechanisms: fakeSkillRetriever })).id, run.id,
    'double click while queued must reuse the active immutable request');
  database.updateWritingRun(run.id, { status: 'running' });
  await writeFile(manifest.outputPath, '第1集\n阿禾推开门。\n阿禾：门没锁，你先进。\n');
  await writeFile(manifest.transportReceiptPath, JSON.stringify({ schema: 'dramaflow-text-transport/v1', status: 'completed', provider: 'sensenova', requested_model: 'glm-5.2',
    response_model: 'different-model', reasoning_effort: 'max', transport: 'sse_stream', failure_category: null, completed_at: Date.now() / 1000 }));
  const { acceptBuilderRunOutput } = await import('../build-local/server/writing/builder-execution.js');
  assert.throws(() => acceptBuilderRunOutput(database, run.id), /静默回退/);
  assert.equal(readBatch(database, project.id, 1).data.episodes.length, 0);
});

test('builder background queue falls back only after explicit quota evidence and accepts the next route in the same attempt', async t => {
  const { root, database, project } = await structureFixture(t);
  configureBuilderExecution(database, project.id);
  initializeBatch(database, project.id, 1);
  const adapter = join(root, 'quota-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,sys,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args()
r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':None,'reasoning_effort':'max' if a.model=='glm-5.2' else 'provider_default_maximum_available','transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'failed','failure_category':None}
if a.model=='glm-5.2':
 r['failure_category']='quota_exhausted_remote';pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8');sys.exit(40)
pathlib.Path(a.output).write_text('第1集\n1-1 外 门口 清晨\n阿禾推开门。\n阿禾：门没锁，你先进。\n',encoding='utf8');r.update({'response_model':a.model,'status':'completed'});pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const first = await prepareBuilderExecution(database, project.id, 1, { retrieveMechanisms: fakeSkillRetriever });
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: fakeSkillRetriever });
  t.after(async () => coordinator.stopAll());
  assert.equal(coordinator.launch(first.id), true);
  await waitFor(() => readBatch(database, project.id, 1).data.episodes.length === 1);
  const runs = database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1');
  assert.equal(runs.length, 2);
  const manifests = runs.map(readBuilderManifest);
  assert.equal(new Set(manifests.map(item => item.attemptId)).size, 1);
  assert.deepEqual(manifests.map(item => item.routeIndex).sort(), [0, 1]);
  assert.equal(database.getWritingRun(first.id).status, 'failed');
  assert.match(database.getWritingRun(first.id).errorMessage, /额度用尽/);
  const accepted = runs.find(run => run.id !== first.id);
  assert.equal(database.getWritingRun(accepted.id).status, 'awaiting_human');
  assert.equal(readBatch(database, project.id, 1).data.episodes[0].receipt.responseModel, 'deepseek-v4-flash');
});

test('builder background queue stops on ordinary rate limiting and does not switch models', async t => {
  const { root, database, project } = await structureFixture(t);
  configureBuilderExecution(database, project.id);
  initializeBatch(database, project.id, 1);
  const adapter = join(root, 'rate-limit-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,sys,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args()
r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':None,'reasoning_effort':'max','transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'failed','failure_category':'rate_limited'}
pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8');sys.exit(42)
`);
  const first = await prepareBuilderExecution(database, project.id, 1, { retrieveMechanisms: fakeSkillRetriever });
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: fakeSkillRetriever });
  t.after(async () => coordinator.stopAll());
  coordinator.launch(first.id);
  await waitFor(() => database.getWritingRun(first.id).status === 'failed');
  assert.equal(database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1').length, 1);
  assert.equal(readBatch(database, project.id, 1).data.episodes.length, 0);
  assert.match(database.getWritingRun(first.id).errorMessage, /rate_limited/);
  const retry = await prepareBuilderExecution(database, project.id, 1, { retrieveMechanisms: fakeSkillRetriever });
  assert.notEqual(retry.id, first.id, 'an explicit retry after failure creates a new immutable attempt');
  assert.notEqual(readBuilderManifest(retry).attemptId, readBuilderManifest(first).attemptId);
});

test('builder execute-next HTTP route uses the existing coordinator and exposes real run state without starting a second queue', async t => {
  const { root, database, project } = await structureFixture(t);
  configureBuilderExecution(database, project.id);
  initializeBatch(database, project.id, 1);
  const adapterPath = join(root, 'success-provider.py');
  await writeFile(adapterPath, String.raw`import argparse,json,pathlib,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args()
pathlib.Path(a.output).write_text('第1集\n1-1 外 门口 清晨\n阿禾推开门。\n阿禾：门没锁，你先进。\n',encoding='utf8')
r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':a.model,'reasoning_effort':'max','transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'completed','failure_category':None}
pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapterPath, retrieveMechanisms: fakeSkillRetriever });
  const { buildApp } = await import('../build-local/server/app.js');
  const { Scheduler } = await import('../build-local/server/scheduler.js');
  const { MockPlatformAdapter } = await import('../build-local/server/platforms/mock-adapter.js');
  const platform = new MockPlatformAdapter('jimeng', () => 1, 60_000);
  const scheduler = new Scheduler(database, () => platform);
  const app = await buildApp({ database, scheduler, adapter: () => platform, writingAutomationCoordinator: coordinator,
    builderMechanismRetriever: fakeSkillRetriever });
  t.after(async () => { scheduler.stop(); await app.close(); });
  const prefix = `/api/writing/projects/${project.id}/builder`;
  const [started, duplicate] = await Promise.all([
    app.inject({ method: 'POST', url: `${prefix}/batches/1/execute-next`, payload: {} }),
    app.inject({ method: 'POST', url: `${prefix}/batches/1/execute-next`, payload: {} }),
  ]);
  assert.equal(started.statusCode, 201, started.body);
  assert.equal(duplicate.statusCode, 201, duplicate.body);
  assert.equal(started.json().run.id, duplicate.json().run.id);
  assert.equal(started.json().launched, true);
  await waitFor(() => readBatch(database, project.id, 1).data.episodes.length === 1);
  const state = await app.inject({ method: 'GET', url: prefix });
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().execution.recentRuns.length, 1);
  assert.equal(state.json().execution.recentRuns[0].status, 'awaiting_human');
  assert.equal(state.json().currentBatch.data.episodes[0].episode, 1);
  assert.equal(database.db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='writing_background_queue'").get().count, 1);
});

test('automatic batch mode writes all five drafts before one joint review and then stops at the next unlocked gate', async t => {
  const { root, database, project } = await structureFixture(t);
  configureBuilderExecution(database, project.id, 'automatic_batches');
  initializeBatch(database, project.id, 1);
  const adapter = join(root, 'automatic-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,re,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args();prompt=pathlib.Path(a.prompt_file).read_text(encoding='utf8')
if a.output.endswith('review.json'):
 checksums=re.findall(r'"inputChecksum":"([a-f0-9]{64})"',prompt);episodes=json.loads(re.search(r'"episodeNumbers":(\[[0-9,]+\])',prompt).group(1));checks=[]
 for episode in episodes:
  for dimension in ['causality','voice','performance','continuity','pacing','timing']:checks.append({'episode':episode,'dimension':dimension,'evidence':'构造自动流程复检','quote':'门没锁，你先进。','verdict':'pass'})
 content=json.dumps({'inputChecksum':checksums[-1],'continuity':{'updates':[],'noChangesReason':'构造流程没有新增连续性事实'},'learning':{'promotions':[],'noPromotionsReason':'构造流程没有可晋升写法'},'checks':checks,'issues':[]},ensure_ascii=False)
else:
 episode=re.search(r'"episode":([0-9]+)',prompt).group(1);content=f'本集正文\n{episode}-1 外 门口 清晨\n阿禾推开门。\n阿禾：门没锁，你先进。'
pathlib.Path(a.output).write_text(content+'\n',encoding='utf8');effort='provider_default_maximum_available' if a.model=='deepseek-v4-flash' else 'max';r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':a.model,'reasoning_effort':effort,'transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'completed','failure_category':None};pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const retrievals = [];
  const retriever = async (stage, directory) => { retrievals.push(stage); return fakeSkillRetriever(stage, directory); };
  const first = await prepareBuilderExecution(database, project.id, 1, { retrieveMechanisms: retriever });
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: retriever });
  t.after(async () => coordinator.stopAll());
  coordinator.launch(first.id);
  await waitFor(() => readBatch(database, project.id, 1).data.status === 'closed', 12_000);
  const runs = database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1').reverse();
  assert.equal(runs.length, 6);
  assert.deepEqual(runs.map(run => readBuilderManifest(run).action.kind), ['draft', 'draft', 'draft', 'draft', 'draft', 'review']);
  assert.equal(readBatch(database, project.id, 1).data.episodes.length, 5);
  assert.equal(readBatch(database, project.id, 1).data.reviews.length, 1);
  assert.equal(readBatch(database, project.id, 1).data.episodes.every(item => item.revisionCount === 0), true);
  assert.deepEqual(retrievals, ['prose', 'review'], 'one live retrieval per actual batch stage, not once per episode or fallback route');
  assert.equal(database.listWritingRuns(project.id).filter(run => ['queued', 'running', 'validating'].includes(run.status)).length, 0);
  assert.match(database.listWritingRuns(project.id)[0].progressMessage, /自动续跑停在当前质量门/);
});

test('automatic batch mode revises every targeted episode before a new joint recheck', async t => {
  const { root, database, project } = await structureFixture(t);
  configureBuilderExecution(database, project.id, 'automatic_batches'); initializeBatch(database, project.id, 1);
  const adapter = join(root, 'automatic-revision-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,re,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args();prompt=pathlib.Path(a.prompt_file).read_text(encoding='utf8')
if a.output.endswith('review.json'):
 checksum=re.findall(r'"inputChecksum":"([a-f0-9]{64})"',prompt)[-1];episodes=json.loads(re.search(r'"episodeNumbers":(\[[0-9,]+\])',prompt).group(1));first='"reviews":[]' in prompt;checks=[]
 for episode in episodes:
  for dimension in ['causality','voice','performance','continuity','pacing','timing']:checks.append({'episode':episode,'dimension':dimension,'evidence':'构造合审','quote':'门没锁，你先进。','verdict':'issue' if first and episode==1 and dimension=='voice' else 'pass'})
 issues=[{'id':'voice_ep1','episode':1,'sceneId':'scene_1_1','dimension':'voice','severity':'major','quote':'门没锁，你先进。','reason':'构造待修声音问题','suggestion':'补动作回应','rollbackLayer':'dialogue','affectedEpisodes':[1]}] if first else []
 content=json.dumps({'inputChecksum':checksum,'continuity':{'updates':[],'noChangesReason':'构造流程没有新增连续性事实'},'learning':{'promotions':[],'noPromotionsReason':'构造流程没有可晋升写法'},'checks':checks,'issues':issues},ensure_ascii=False)
elif '只按问题ID修订当前一集' in prompt:
 episode=re.search(r'"episode":([0-9]+)',prompt).group(1);content=f'本集正文\n{episode}-1 外 门口 清晨\n阿禾先让出门口，再把钥匙收回掌心。\n阿禾：门没锁，你先进。'
else:
 episode=re.search(r'"episode":([0-9]+)',prompt).group(1);content=f'本集正文\n{episode}-1 外 门口 清晨\n阿禾推开门。\n阿禾：门没锁，你先进。'
pathlib.Path(a.output).write_text(content+'\n',encoding='utf8');effort='provider_default_maximum_available' if a.model=='deepseek-v4-flash' else 'max';r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':a.model,'reasoning_effort':effort,'transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'completed','failure_category':None};pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const retrievals = []; const retriever = async (stage, directory) => { retrievals.push(stage); return fakeSkillRetriever(stage, directory); };
  const first = await prepareBuilderExecution(database, project.id, 1, { retrieveMechanisms: retriever });
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: retriever });
  t.after(async () => coordinator.stopAll()); coordinator.launch(first.id);
  await waitFor(() => readBatch(database, project.id, 1).data.status === 'closed', 12_000);
  const batch = readBatch(database, project.id, 1).data;
  assert.equal(batch.reviews.length, 2);
  assert.equal(batch.episodes.find(item => item.episode === 1).revisionCount, 1);
  assert.equal(batch.episodes.filter(item => item.episode !== 1).every(item => item.revisionCount === 0), true);
  const actions = database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1').reverse().map(run => readBuilderManifest(run).action.kind);
  assert.deepEqual(actions, ['draft', 'draft', 'draft', 'draft', 'draft', 'review', 'revision', 'review']);
  assert.deepEqual(retrievals, ['prose', 'review', 'revision', 'review']);
});

test('full-series review and delivery package are evidence-bound, hash-verified, approval-separated and archive-safe', async t => {
  const { database, project } = await completedSeriesFixture(t);
  const readiness = deliveryReadiness(database, project.id);
  assert.equal(readiness.readyForSeasonReview, true);
  assert.deepEqual(readiness.expectedBatchStarts, [1, 6]);
  assert.deepEqual(readiness.reasons, []);

  const input = seasonReviewInput(database, project.id);
  assert.equal(input.episodes.length, 7);
  assert.equal(input.episodes[0].episode, 1);
  assert.equal(input.episodes.at(-1).episode, 7);
  const fabricated = fixtureSeasonReview(input);
  fabricated.checks[0].quote = '剧本中并不存在的伪证据';
  const fabricatedReceipt = await builderReceipt(database, project.id, 'adaptation_review', input, fabricated);
  assert.throws(() => acceptSeasonReview(database, project.id, fabricated, fabricatedReceipt, true), /证据不属于/);

  const report = fixtureSeasonReview(input, ['emotional_payoff']);
  const accepted = acceptSeasonReview(database, project.id, report,
    await builderReceipt(database, project.id, 'adaptation_review', input, report), true);
  assert.equal(accepted.data.report.issues.length, 1);
  assert.equal(readDeliveryWorkspace(database, project.id).seasonReview.artifact.id, accepted.artifact.id);

  const first = createDeliveryPackage(database, project.id);
  assert.equal(first.data.episodeCount, 7);
  assert.equal(first.data.unresolvedIssueCount, 1);
  assert.equal(first.data.files.length, 4);
  assert.equal(readDeliveryWorkspace(database, project.id).packageIntegrity, 'verified');
  assert.equal(createDeliveryPackage(database, project.id).artifact.id, first.artifact.id, 'verified current package is idempotent');
  for (const file of first.data.files) {
    assert.ok(file.path.startsWith(project.rootPath));
    assert.equal(digest(await readFile(file.path)), file.checksum);
  }
  const scripts = await readFile(first.data.files.find(item => item.kind === 'scripts_markdown').path, 'utf8');
  assert.match(scripts, /# 第1集/);
  assert.match(scripts, /# 第7集/);
  const ledger = JSON.parse(await readFile(first.data.files.find(item => item.kind === 'revision_ledger').path, 'utf8'));
  assert.equal(ledger.seasonReview.report.issues[0].id, 'season_1');

  const damaged = first.data.files.find(item => item.kind === 'scripts_markdown');
  await writeFile(damaged.path, `${scripts}\n外部改动\n`);
  assert.equal(readDeliveryWorkspace(database, project.id).packageIntegrity, 'missing_or_changed');
  assert.throws(() => approveDeliveryPackage(database, project.id, first.artifact.id), /哈希变化/);
  const regenerated = createDeliveryPackage(database, project.id);
  assert.notEqual(regenerated.artifact.id, first.artifact.id);
  assert.equal(readDeliveryWorkspace(database, project.id).packageIntegrity, 'verified');
  const approved = approveDeliveryPackage(database, project.id, regenerated.artifact.id);
  assert.equal(approved.artifact.status, 'approved');
  assert.equal(approved.artifact.metadata.userApproval, true);
  assert.equal(approved.artifact.metadata.published, false);

  database.archiveProject(project.id);
  const archived = readDeliveryWorkspace(database, project.id);
  assert.equal(archived.package.artifact.id, regenerated.artifact.id);
  assert.equal(archived.packageIntegrity, 'verified');
  assert.throws(() => createDeliveryPackage(database, project.id), /已归档/);
  assert.throws(() => approveDeliveryPackage(database, project.id, regenerated.artifact.id), /已归档/);
  assert.throws(() => acceptSeasonReview(database, project.id, report,
    { runId: randomUUID(), provider: 'fixture', requestedModel: 'test', responseModel: 'test', reasoningEffort: 'test',
      inputChecksum: input.inputChecksum, outputChecksum: digest(JSON.stringify(report)), completedAt: new Date().toISOString(), transport: 'test_double' }, true), /已归档/);
});

test('season-review HTTP execution uses the existing queue and exposes package generation without publishing', async t => {
  const { root, database, project } = await completedSeriesFixture(t);
  const adapter = join(root, 'season-review-provider.py');
  await writeFile(adapter, String.raw`import argparse,json,pathlib,re,time
p=argparse.ArgumentParser();p.add_argument('--provider');p.add_argument('--model');p.add_argument('--prompt-file');p.add_argument('--output');p.add_argument('--receipt');a=p.parse_args();prompt=pathlib.Path(a.prompt_file).read_text(encoding='utf8')
checksum=re.findall(r'"inputChecksum":"([a-f0-9]{64})"',prompt)[-1];dimensions=['mainline_closure','character_growth','voice_evolution','emotional_payoff','continuity_closure','repetition','source_coverage','runtime_consistency']
content=json.dumps({'inputChecksum':checksum,'summary':'构造全剧复核','checks':[{'dimension':d,'verdict':'pass','episodeNumbers':[1],'quote':'门没锁，你先进。','evidence':'构造接口证据 '+d} for d in dimensions],'issues':[]},ensure_ascii=False)
pathlib.Path(a.output).write_text(content+'\n',encoding='utf8');r={'schema':'dramaflow-text-transport/v1','provider':a.provider,'requested_model':a.model,'response_model':a.model,'reasoning_effort':'max','transport':'sse_stream','started_at':time.time(),'completed_at':time.time(),'status':'completed','failure_category':None};pathlib.Path(a.receipt).write_text(json.dumps(r),encoding='utf8')
`);
  const retrievals = [];
  const retriever = async (stage, directory) => { retrievals.push(stage); return fakeSkillRetriever(stage, directory); };
  const coordinator = new WritingAutomationCoordinator(database, { textProviderAdapter: adapter, retrieveMechanisms: retriever });
  const { buildApp } = await import('../build-local/server/app.js');
  const { Scheduler } = await import('../build-local/server/scheduler.js');
  const { MockPlatformAdapter } = await import('../build-local/server/platforms/mock-adapter.js');
  const platform = new MockPlatformAdapter('jimeng', () => 1, 60_000);
  const scheduler = new Scheduler(database, () => platform);
  const app = await buildApp({ database, scheduler, adapter: () => platform, writingAutomationCoordinator: coordinator,
    builderMechanismRetriever: retriever });
  t.after(async () => { scheduler.stop(); await app.close(); });
  const prefix = `/api/writing/projects/${project.id}/builder`;
  const started = await app.inject({ method: 'POST', url: `${prefix}/delivery/review`, payload: {} });
  assert.equal(started.statusCode, 201, started.body);
  assert.equal(started.json().run.expectedSchema.actionKind, 'season_review');
  assert.equal(started.json().run.stage, 'adaptation_review');
  await waitFor(() => readDeliveryWorkspace(database, project.id).seasonReview);
  assert.deepEqual(retrievals, ['review']);
  const state = await app.inject({ method: 'GET', url: prefix });
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().delivery.seasonReview.data.report.checks.length, 8);
  assert.equal(state.json().delivery.package, null);
  const packaged = await app.inject({ method: 'POST', url: `${prefix}/delivery/package`, payload: {} });
  assert.equal(packaged.statusCode, 200, packaged.body);
  assert.equal(packaged.json().data.files.length, 4);
  const approved = await app.inject({ method: 'POST', url: `${prefix}/delivery/package/approve`, payload: { packageId: packaged.json().artifact.id } });
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(approved.json().artifact.status, 'approved');
  assert.equal(approved.json().artifact.metadata.published, false);
  assert.equal(database.db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='writing_background_queue'").get().count, 1);
  assert.equal(database.listWritingRuns(project.id).filter(run => run.contractRevision === 'script-builder-v1'
    && ['queued','running','validating'].includes(run.status)).length, 0);
});
