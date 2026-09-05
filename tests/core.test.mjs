import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const createTestMp4 = (path, color = "blue", durationSec = 0.25) => execFileSync("ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", `color=c=${color}:s=160x284:r=24:d=${durationSec}`,
  "-f", "lavfi", "-i", `sine=frequency=440:duration=${durationSec}`,
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
]);
import { strToU8, zipSync } from "fflate";

const {
  DramaDatabase,
} = await import("../build-local/server/database.js");
const { Scheduler } = await import("../build-local/server/scheduler.js");
const { ControlCenter } = await import("../build-local/server/control-center.js");
const {
  MockPlatformAdapter,
} = await import("../build-local/server/platforms/mock-adapter.js");
const { buildApp } = await import("../build-local/server/app.js");
const { importManifest } = await import("../build-local/server/importers.js");
const { requestHeaders } = await import("../build-local/shared/http.js");
const { moveFileAcrossFilesystems, outputPathFor } = await import("../build-local/server/files.js");
const {
  CAPCUT_MATE_COMMIT,
  buildRoughCutStagingExpectation,
  chooseLatestValidDownloaded,
  buildRoughCutEditSegments,
  episodeCompleteness,
  localTrimCandidate,
  normalizeTrimDecision,
  probePinnedCapCutMateVideoDurations,
  probeVideo,
  RoughCutCoordinator,
  roughCutDraftName,
  roughCutRange,
} = await import("../build-local/server/rough-cuts.js");
const { nextSubtitleErasePath } = await import(
  "../build-local/server/subtitle-erasure.js"
);
const { importManualEpisodeSources } = await import(
  "../build-local/server/manual-handoff.js"
);
const { CAPTION_RULES, CAPTION_RULES_VERSION, alignCaptionSplitToWords, captionReportCueSchema,
  findMissingCaptionLines, validateCaptionCues, resolveEpisodeScript } = await import(
  "../build-local/server/caption-workflows.js"
);
const { assertJianyingEditorClosed, findRunningJianyingProcesses } = await import(
  "../build-local/server/jianying-process-gate.js"
);
const { ROUGH_CUT_EXECUTION_POLICY_VERSION, authorizeRoughCutDispatch, buildRoughCutExecutionPolicy,
  selectRoughCutExecutionRoute } = await import(
  "../build-local/server/rough-cut-routing.js"
);
const { JIMENG_PROMPT_PREFIX, JIMENG_SEEDANCE25_FIXED_REFERENCE } = await import(
  "../build-local/shared/types.js"
);
const {
  buildJimengPrompt,
  buildJimengTaskPrompt,
  buildJimengPromptDocument,
  JimengCanvasAdapter,
  insertStoryboardReferenceLabel,
  jimengAssetLibraryBaseName,
  jimengVersionedAssetName,
  jimengGenerationProfile,
  selectJimengAudioCharacters,
} = await import("../build-local/server/platforms/jimeng-canvas-adapter.js");
const {
  buildXiaoyunqueReferencePlan,
  XIAOYUNQUE_DURATION_SECONDS,
  XIAOYUNQUE_STANDARD_COST,
  XIAOYUNQUE_STANDARD_MODEL,
} = await import("../build-local/server/platforms/web-adapter.js");
const { buildModerationSafeAssetPrompt, codexExecArgs, CodexAssetGenerator, expandProjectAssetVariantDependencies, findRecoverableAssetOutput, matchingProjectAssetIdentity, parseCharacterLookValidation } = await import(
  "../build-local/server/codex-asset-generator.js"
);
const { buildEpisodeStagingSceneGroups, buildLocalEditedStagingDraft, buildModerationSafeStoryboardPrompt, buildStagingScenePlans, downloadHttpImageInRanges, finalizeEditedStagingPrompt, imageDownloadCurlArgs, selectGrsaiStoryboardReferences } = await import(
  "../build-local/server/grsai-storyboard-generator.js"
);
const { auditTaskPackage } = await import(
  "../build-local/server/submission-audit.js"
);
const {
  buildAssetGenerationPrompt,
  buildStoryboardContinuityContext,
  buildStoryboardPrompt,
  assetNamesEquivalent,
  assetNamesLikelySame,
  detectStoryboardBreakdownMode,
  isBackgroundOnlyStoryboardCharacter,
  orderStoryboardReferencesForShot,
  parseStoryboardDocument,
  storyboardEntityIsAnimal,
  storyboardEntityIsNonVisualVoice,
  storyboardAnimalNamingLinks,
  buildCharacterStagingGenerationPrompt,
  compositeSceneTitle,
  SHOT_BREAKDOWN_FIXED_HEADER,
  validateShotBreakdownDialogueFidelity,
  validateShotBreakdownDocument,
  sceneContinuityReferences,
  selectStoryboardReferences,
  storyboardReferenceKind,
  storyboardReferenceSpec,
  writeAssetGenerationQueue,
  writeStoryboardGenerationQueue,
  writeStoryboardPrompt,
} = await import("../build-local/server/storyboards.js");

test("shot title parser treats 夕/外 as time and space instead of a composite location", () => {
  assert.equal(compositeSceneTitle("场景8-2 shot 02 后山山道 夕/外"), false);
  assert.equal(compositeSceneTitle("场景8-2 shot 02 后山山道/苏家院门 日/外"), true);
});
const { nextArchivePath } = await import(
  "../build-local/server/storyboard-automation.js"
);
const { buildWardrobeContinuityPlan, shotContainsWardrobeTransition } = await import(
  "../build-local/server/wardrobe.js"
);

test("temporary uploads are installed without relying on a cross-device rename", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-file-move-"));
  const source = join(root, "temporary", "avatar.jpeg");
  const destination = join(root, "external-project", "assets", "avatar.jpeg");
  try {
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, "avatar-bytes");
    moveFileAcrossFilesystems(source, destination);
    assert.equal(await readFile(destination, "utf8"), "avatar-bytes");
    await assert.rejects(stat(source), { code: "ENOENT" });
    assert.deepEqual(
      (await readdir(dirname(destination))).filter((name) => name.endsWith(".partial")),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("publishing an upload cannot overwrite a destination created after its existence check", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-publish-race-"));
  const source = join(root, "source.png");
  const destination = join(root, "winner.png");
  try {
    await writeFile(source, "new-source");
    await writeFile(destination, "other-writer");
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import fs from 'node:fs';
      import assert from 'node:assert/strict';
      import { syncBuiltinESMExports } from 'node:module';
      const [modulePath, source, destination] = process.argv.slice(1);
      const exists = fs.existsSync;
      // Reproduce the TOCTOU race deterministically in an isolated process.
      fs.existsSync = path => path === destination ? false : exists(path);
      syncBuiltinESMExports();
      const { moveFileAcrossFilesystems } = await import(modulePath);
      assert.throws(() => moveFileAcrossFilesystems(source, destination), { code: 'EEXIST' });
    `, new URL("../build-local/server/files.js", import.meta.url).href, source, destination]);
    assert.equal(await readFile(source, "utf8"), "new-source");
    assert.equal(await readFile(destination, "utf8"), "other-writer");
    assert.deepEqual((await readdir(root)).sort(), ["source.png", "winner.png"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("wardrobe planner keeps one look until the script explicitly changes clothes", () => {
  const plan = buildWardrobeContinuityPlan({
    shots: [
      { id: "s1", episodeNumber: 1, shotNumber: 1, title: "家中 日/内", sourceText: "张煜在客厅吃早餐。", characters: ["张煜"] },
      { id: "s2", episodeNumber: 1, shotNumber: 2, title: "家中 日/内", sourceText: "接上，张煜走进厨房。", characters: ["张煜"] },
      { id: "s3", episodeNumber: 2, shotNumber: 1, title: "办公室 日/内", sourceText: "次日，张煜到公司汇报。", characters: ["张煜"] },
      { id: "s4", episodeNumber: 3, shotNumber: 1, title: "餐厅 夜/内", sourceText: "几天后，张煜赴约会。", characters: ["张煜"] },
      { id: "s5", episodeNumber: 3, shotNumber: 2, title: "餐厅 夜/内", sourceText: "张煜转身换上正式礼服。", characters: ["张煜"] },
    ],
    looks: [
      { id: "home", characterName: "张煜", lookCode: "L001", label: "居家01", occasion: "home" },
      { id: "work", characterName: "张煜", lookCode: "L002", label: "职场01", occasion: "work" },
      { id: "date", characterName: "张煜", lookCode: "L003", label: "约会01", occasion: "date" },
    ],
  });
  assert.equal(plan.assignments[0].lookId, "home");
  assert.equal(plan.assignments[1].lookId, "home");
  assert.equal(plan.assignments[2].lookId, "home");
  assert.equal(plan.assignments[3].lookId, "home");
  assert.equal(plan.assignments[4].lookId, null);
  assert.ok(plan.assignments[4].requirementKey);
  assert.notEqual(plan.assignments[0].narrativeDay, plan.assignments[2].narrativeDay);
  assert.equal(shotContainsWardrobeTransition("张煜当场换上礼服后继续说话。"), true);
});

test("character look machine validation accepts only a complete structured verdict", () => {
  assert.deepEqual(
    parseCharacterLookValidation(
      '验收结果\n{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}',
    ),
    {
      pass: true,
      identityMatch: true,
      wardrobeCoherent: true,
      singleIdentity: true,
      fullBodyComplete: true,
      reasons: [],
    },
  );
  assert.throws(
    () => parseCharacterLookValidation("没有结构化结果"),
    /没有返回有效的结构化结果/,
  );
});

test("direct character-look generation queues the matching identity phase first", () => {
  const shape = (id, variantType, label, status = "needs_generation") => ({
    id,
    projectId: "project",
    assetId: "character",
    variantCode: id,
    variantType,
    label,
    description: "",
    generationPrompt: "",
    imagePath: null,
    checksum: null,
    referencePath: null,
    referenceChecksum: null,
    sourceSlotId: `${id}-slot`,
    status,
    createdAt: "",
    updatedAt: "",
  });
  const adultIdentity = shape("adult-identity", "identity", "默认年龄阶段·身份母版");
  const youngIdentity = shape("young-identity", "identity", "少年·身份母版");
  const adultLook = shape("adult-look", "look", "默认年龄阶段·基础连续造型");
  const youngLook = shape("young-look", "look", "少年·基础连续造型");
  const archivedLook = shape("archived-look", "look", "默认年龄阶段·旧造型", "archived");
  const variants = [adultIdentity, youngIdentity, adultLook, youngLook, archivedLook];

  assert.equal(matchingProjectAssetIdentity(youngLook, variants)?.id, "young-identity");
  assert.deepEqual(
    expandProjectAssetVariantDependencies([youngLook], variants).map((item) => item.id),
    ["young-identity", "young-look"],
  );
  assert.deepEqual(
    expandProjectAssetVariantDependencies([adultIdentity, adultLook], variants).map((item) => item.id),
    ["adult-identity", "adult-look"],
  );
  assert.deepEqual(expandProjectAssetVariantDependencies([archivedLook], variants), []);
});

test("project wardrobe plan creates distinct shot look bindings and fails closed before assets exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "wardrobe-plan-"));
  const database = new DramaDatabase(join(root, "wardrobe.sqlite"));
  const project = database.createProject("多造型", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const shots = parseStoryboardDocument(`场景1 shot 01 公寓客厅 日/内
【场景描述】公寓客厅。
【出场人物】张煜
【出场道具】无
【人物位置】张煜在沙发旁。

场景2 shot 02 公司会议室 日/内
【场景描述】公司会议室。
【出场人物】张煜
【出场道具】无
【人物位置】张煜站在会议桌前。
【剧本】张煜进门后明确换上公司制服。`);
  const imported = database.importStoryboardDocument(project.id, 1, shots);
  const preview = database.previewWardrobePlan(project.id);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.proposedAssignmentCount, 2);
  assert.equal(preview.assetAudit.missingFileCount, 0);
  const assignments = database.listShotCharacterLookAssignments(project.id);
  assert.equal(assignments.length, 2);
  assert.notEqual(assignments[0].characterLookId, assignments[1].characterLookId);
  assert.equal(database.wardrobePreflightForShot(imported[0].id).passed, false);
  const workAssignment = assignments.find((item) => item.occasion === "work");
  const homeAssignment = assignments.find((item) => item.occasion === "home");
  assert.ok(workAssignment);
  assert.ok(homeAssignment);
  const workSlot = database.storyboardSlotsForShot(workAssignment.shotId)
    .find((slot) => slot.characterLookId === workAssignment.characterLookId);
  const fakeImage = join(root, "work.png");
  await writeFile(fakeImage, "complete-character-look");
  database.updateStoryboardAssetSlot(workSlot.id, {
    state: "generated",
    imagePath: fakeImage,
  });
  const updatedWorkLook = database.getCharacterLook(workAssignment.characterLookId);
  assert.equal(updatedWorkLook.status, "ready");
  assert.equal(updatedWorkLook.imagePath, fakeImage);
  database.setShotCharacterLookAssignment(
    workAssignment.shotId,
    workAssignment.characterId,
    homeAssignment.characterLookId,
    true,
  );
  database.rebuildWardrobePlan(project.id);
  const rebuiltLocked = database.listShotCharacterLookAssignments(project.id)
    .find((item) => item.shotId === workAssignment.shotId);
  assert.equal(rebuiltLocked.locked, true);
  assert.equal(rebuiltLocked.characterLookId, homeAssignment.characterLookId);
  assert.equal(
    rebuiltLocked.plannerVersion,
    database.listWardrobePlans(project.id)[0].plannerVersion,
  );
  database.close();
});

test("wardrobe rebuild removes stale assignments for characters no longer in a shot", async () => {
  const root = await mkdtemp(join(tmpdir(), "wardrobe-stale-assignment-"));
  const database = new DramaDatabase(join(root, "wardrobe.sqlite"));
  const project = database.createProject("清理旧角色", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const initial = database.importStoryboardDocument(
    project.id,
    1,
    parseStoryboardDocument(`场景1 shot 01 山谷 日/外
【场景描述】山谷。
【出场人物】张煜、偷猎者
【出场道具】无
【人物位置】张煜与偷猎者相对站立。`),
  );
  assert.equal(
    database.listShotCharacterLookAssignments(project.id)
      .filter((item) => item.shotId === initial[0].id).length,
    2,
  );

  const revised = database.importStoryboardDocument(
    project.id,
    1,
    parseStoryboardDocument(`场景1 shot 01 山谷 日/外
【场景描述】山谷。
【出场人物】张煜
【出场道具】无
【人物位置】张煜独自站立。`),
  );
  const assignments = database.listShotCharacterLookAssignments(project.id)
    .filter((item) => item.shotId === revised[0].id);
  assert.deepEqual(assignments.map((item) => item.characterName), ["张煜"]);
  assert.equal(
    database.wardrobePreflightForShot(revised[0].id).errors
      .includes("出场人物与造型绑定清单数量不一致"),
    false,
  );
  database.close();
});

test("GRS moderation retry strips graphic story context from sensitive assets", () => {
  const propPrompt = buildModerationSafeAssetPrompt({
    kind: "prop",
    entityName: "鹿肉",
  });
  assert.match(propPrompt, /已经清洁、规整/);
  assert.match(propPrompt, /禁止人物动作、动物、血液/);
  assert.doesNotMatch(propPrompt, /五头鹿横在操作台前/);

  const scenePrompt = buildModerationSafeAssetPrompt({
    kind: "scene",
    entityName: "营地·分肉台",
  });
  assert.match(scenePrompt, /工作台保持清空/);
  assert.doesNotMatch(scenePrompt, /五头鹿|扑向最鲜/);

  const costumePrompt = buildModerationSafeAssetPrompt({
    kind: "character",
    entityName: "Chloey服装五选一",
    assetClass: "costume_board",
  });
  assert.match(costumePrompt, /严格从左到右排列5套/);
  assert.match(costumePrompt, /不要发饰，不要耳环/);

  const individualPrompt = buildModerationSafeAssetPrompt({
    kind: "character",
    entityName: "Chloey",
    assetClass: "individual",
    projectAssetVariantId: "variant",
  });
  assert.match(individualPrompt, /横向16:9生产级完整角色资产设计板/);
  assert.match(individualPrompt, /固定角色资产图版式·9列×2行/);
  assert.match(individualPrompt, /正面全身和左侧全身的面部必须用纯白/);
  assert.match(individualPrompt, /背面全身不加脸部遮挡/);
  assert.doesNotMatch(individualPrompt, /6种明显不同表情|4种身份相关全身动作/);
  assert.doesNotMatch(individualPrompt, /竖向9:16标准人物参考图/);

  const ensemblePrompt = buildModerationSafeAssetPrompt({
    kind: "character",
    entityName: "Vale保镖们",
    assetClass: "cohesive_ensemble",
    assetProfile: { groupProfile: { memberCount: 2, sharedPalette: ["黑色", "炭灰"] } },
  });
  assert.match(ensemblePrompt, /严格出现2名/);
  assert.match(ensemblePrompt, /脸型、五官、发型、身高和胖瘦不同/);
});

test("GRS storyboard moderation retry preserves structure while masking sensitive props", () => {
  const prompt = buildModerationSafeStoryboardPrompt(
    "八宫格：五头鹿与鹿肉在操作台，人物扑向鹿肉，随后拿起刀。",
  );
  assert.match(prompt, /八宫格/);
  assert.match(prompt, /密封食材包/);
  assert.match(prompt, /烹饪工具/);
  assert.match(prompt, /内容审核降敏硬锁/);
  assert.doesNotMatch(prompt, /五头鹿|扑向鹿肉|拿起刀/);
});

test("counted human groups are never classified as animal assets", () => {
  assert.equal(
    storyboardEntityIsAnimal(
      "三名黑衣人",
      "三名黑衣人沿湿地前进，附近动物留下爪印。",
    ),
    false,
  );
  assert.equal(storyboardEntityIsAnimal("三头麋鹿"), true);
});

test("animal evidence cannot leak from dialogue or a mixed cast into human assets", () => {
  const monitorShot = `【出场人物】\n罗导、萧宁\n【剧本】\n罗导：驯养动物再次主动伤人，节目组有权麻醉。\n萧宁：这是把刀架到小肥脖子上。`;
  assert.equal(storyboardEntityIsAnimal("罗导", monitorShot), false);
  assert.equal(storyboardEntityIsAnimal("萧宁", monitorShot), false);

  const mixedShot = `【出场人物】\n张煜、沈酥月、小肥、阿花、阿珍、狼群\n【人物位置】\n张煜在左侧；沈酥月在右侧；小肥保持原稿所述动物姿态；狼王一爪拍倒熏架。`;
  assert.equal(storyboardEntityIsAnimal("张煜", mixedShot), false);
  assert.equal(storyboardEntityIsAnimal("沈酥月", mixedShot), false);
  assert.equal(storyboardEntityIsAnimal("小肥", mixedShot), true);
  assert.equal(storyboardEntityIsAnimal("狼群", mixedShot), true);

  const humanEffortShot = `【出场人物】\n张煜、吴峰\n【剧本】\n吴峰咬牙撑住兽皮：左边开口了！`;
  assert.equal(storyboardEntityIsAnimal("吴峰", humanEffortShot), false);

  const ep18LeadShot = `【出场人物】\n张煜、沈酥月、灰熊\n【剧本】\n张煜闻到药香：酥月，别往上！\n△ 灰熊舍弃鱼干，猛冲高坡。张煜拔刀从侧面扑出。\n△ 熊掌迎面拍下。`;
  assert.equal(storyboardEntityIsAnimal("张煜", ep18LeadShot), false);
  assert.equal(storyboardEntityIsAnimal("沈酥月", ep18LeadShot), false);
  assert.equal(storyboardEntityIsAnimal("灰熊", ep18LeadShot), true);
});

test("a species nickname stays an animal without leaking to nearby humans", () => {
  const source = `【出场人物】\n沈酥月、雄猞猁、张煜、阿强\n【剧本】\n沈酥月：先暂叫阿强；伤好后不扑鹿、不钻兔窝，名字才算留下。\n阿强立刻炸毛，利爪从门缝中探出。`;
  assert.equal(storyboardEntityIsAnimal("阿强", source), true);
  assert.equal(storyboardEntityIsAnimal("沈酥月", source), false);
  assert.equal(storyboardEntityIsAnimal("张煜", source), false);
});

test("animal nicknames are recognized from scoped paw and pack-animal actions", () => {
  assert.equal(
    storyboardEntityIsAnimal(
      "阿强",
      "【出场人物】张煜、沈酥月、阿强\n【剧本】阿强咬掉前爪夹板，正站在兔笼前。",
    ),
    true,
  );
  assert.equal(
    storyboardEntityIsAnimal(
      "大麟",
      "【出场人物】张煜、沈酥月、大麟\n【剧本】大麟驮背篓抵达兔山，四蹄站稳后才继续前行。",
    ),
    true,
  );
});

test("a later animal name automatically inherits its generic predecessor asset", async (t) => {
  const namingSource = `场景8-2 shot 04 营地草坡 日/外
【出场人物】张煜、沈酥月、头鹿、麋鹿群、仙人掌
【剧本】张煜：那就叫大麟吧，跟仙人掌也算一辈的。
△ 大麟驮回营地，并等沈酥月卸完才动。`;
  assert.equal(storyboardAnimalNamingLinks("头鹿", "大麟", namingSource), true);
  assert.equal(storyboardAnimalNamingLinks("麋鹿群", "大麟", namingSource), false);
  assert.equal(storyboardAnimalNamingLinks("仙人掌", "大麟", namingSource), false);

  const root = await mkdtemp(join(tmpdir(), "dramaflow-animal-rename-"));
  const database = new DramaDatabase(join(root, "animal-rename.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("动物命名继承", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(project.id, 8, parseStoryboardDocument(namingSource));
  const headDeer = database.listStoryboardAssetSlots(project.id, 8)
    .find((slot) => slot.kind === "animal" && slot.entityName === "头鹿");
  assert.ok(headDeer);
  const imagePath = join(root, "head-deer.png");
  await writeFile(imagePath, Buffer.from("same-animal-image"));
  database.updateStoryboardAssetSlot(headDeer.id, {
    state: "generated",
    imagePath,
  });

  database.importStoryboardDocument(
    project.id,
    9,
    parseStoryboardDocument(`场景9-1 shot 01 兔山 日/外
【出场人物】张煜、大麟
【剧本】大麟驮着空篓走上山坡，四蹄站稳。`),
  );
  const dalin = database.listStoryboardAssetSlots(project.id, 9)
    .find((slot) => slot.kind === "animal" && slot.entityName === "大麟");
  assert.equal(dalin?.state, "inherited");
  assert.equal(dalin?.inheritedFromSlotId, headDeer.id);
  assert.ok(dalin?.imagePath);
});

test("storyboard aliases lock to the first script name while explicit scene regions stay distinct", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-canonical-assets-"));
  const database = new DramaDatabase(join(root, "canonical-assets.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("跨集正名锁定", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });

  database.importStoryboardDocument(project.id, 1, parseStoryboardDocument(`场景1-1 shot 01 海边营地 日/外
【出场人物】张煜
【出场道具】反曲弓
【场景描述】海边营地靠近潮线。
【剧本】张煜放下反曲弓。`));
  database.importStoryboardDocument(project.id, 2, parseStoryboardDocument(`场景2-1 shot 01 海边营地 @S001_参考图 日/外
【出场人物】张煜 @张煜
【出场道具】反曲弓 @P001_参考图
【场景描述】海边营地 @S001_参考图靠近潮线。
【剧本】张煜继续携带反曲弓。`));
  database.importStoryboardDocument(project.id, 3, parseStoryboardDocument(`场景3-1 shot 01 石屋 日/内
【出场人物】张煜
【出场道具】水瓶
【场景描述】石屋内有一张木桌。
【剧本】张煜放下水瓶。`));
  database.importStoryboardDocument(project.id, 4, parseStoryboardDocument(`场景4-1 shot 01 石屋内部 日/内
【出场人物】张煜
【出场道具】空水瓶
【场景描述】石屋内部仍有同一张木桌。
【剧本】张煜拿起空水瓶。`));

  const episodeTwo = database.listStoryboardAssetSlots(project.id, 2)
    .filter((slot) => !slot.entityName.endsWith("·反面"));
  assert.equal(episodeTwo.some((slot) => slot.entityName.includes("@")), false);
  assert.ok(episodeTwo.some((slot) => slot.kind === "character" && slot.entityName === "张煜"));
  assert.ok(episodeTwo.some((slot) => slot.kind === "scene" && slot.entityName === "海边营地"));
  assert.ok(episodeTwo.some((slot) => slot.kind === "prop" && slot.entityName === "反曲弓"));
  const episodeFour = database.listStoryboardAssetSlots(project.id, 4)
    .filter((slot) => !slot.entityName.endsWith("·反面"));
  assert.ok(episodeFour.some((slot) => slot.kind === "scene" && slot.entityName === "石屋内部"));
  assert.ok(episodeFour.some((slot) => slot.kind === "prop" && slot.entityName === "水瓶"));
  assert.equal(episodeFour.some((slot) => slot.entityName === "石屋" || slot.entityName === "空水瓶"), false);
});

test("semantic asset matching keeps routes and multi-location headings separate", () => {
  assert.equal(assetNamesLikelySame("scene", "Vale家族餐厅", "Vale庄园餐厅"), true);
  assert.equal(assetNamesLikelySame("scene", "五号动作棚安全实验室", "安全实验室档案终端前"), true);
  assert.equal(assetNamesLikelySame("scene", "溪边营地·外部", "山窝至溪边营地"), false);
  assert.equal(assetNamesLikelySame("scene", "联邦法院", "Vale Studios新安全中心"), false);
  assert.equal(assetNamesLikelySame("prop", "水瓶", "空水瓶"), true);
  assert.equal(assetNamesLikelySame("prop", "刀", "破损手机"), false);
});

test("an animal nickname is classified consistently across every shot in an episode", () => {
  const shots = parseStoryboardDocument(`场景7-1 shot 01 石墙边 夜/外
【出场人物】沈酥月、雄猞猁、阿强
【出场道具】夹板
【剧本】沈酥月：先暂叫阿强。阿强立刻炸毛。

场景7-2 shot 02 石墙边 夜/外
【出场人物】沈酥月、阿强
【出场道具】无
【剧本】沈酥月看向阿强。`);
  assert.deepEqual(shots[0].characters, ["沈酥月"]);
  assert.deepEqual(shots[0].animals, ["雄猞猁", "阿强"]);
  assert.deepEqual(shots[1].characters, ["沈酥月"]);
  assert.deepEqual(shots[1].animals, ["阿强"]);
});

test("storyboard import rejects one entity being stored as both person and animal", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-cast-kind-"));
  const database = new DramaDatabase(join(root, "cast-kind.sqlite"));
  const project = database.createProject("分类硬门", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  assert.throws(
    () => database.importStoryboardDocument(project.id, 2, [
      {
        shotNumber: 1,
        title: "场景2-1 shot 01 营地 日/外",
        sourceText: "【出场人物】罗导",
        characters: ["罗导"],
        animals: [],
        scenes: ["营地"],
        props: [],
      },
      {
        shotNumber: 2,
        title: "场景2-1 shot 02 营地 日/外",
        sourceText: "【出场人物】罗导",
        characters: [],
        animals: ["罗导"],
        scenes: ["营地"],
        props: [],
      },
    ]),
    /资产分类冲突/,
  );
  database.close();
});

test("storyboard import carries a stable person-or-animal identity into later episodes", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-cast-continuity-"));
  const database = new DramaDatabase(join(root, "cast-continuity.sqlite"));
  const project = database.createProject("分类连续性", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(project.id, 7, parseStoryboardDocument(`场景7-1 shot 01 石墙边 夜/外
【出场人物】沈酥月、雄猞猁、阿强
【出场道具】无
【剧本】沈酥月：先暂叫阿强。阿强立刻炸毛。`));
  database.importStoryboardDocument(project.id, 8, [{
    shotNumber: 1,
    title: "场景8-1 shot 01 石墙边 日/外",
    sourceText: "【出场人物】沈酥月、阿强",
    characters: ["沈酥月", "阿强"],
    animals: [],
    scenes: ["石墙边"],
    props: [],
  }]);
  const slots = database.listStoryboardAssetSlots(project.id, 8);
  assert.equal(slots.some((slot) => slot.entityName === "阿强" && slot.kind === "animal"), true);
  assert.equal(slots.some((slot) => slot.entityName === "阿强" && slot.kind === "character"), false);
  database.close();
});

test("fresh scoped animal evidence repairs a stale historical person kind", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-cast-repair-"));
  const database = new DramaDatabase(join(root, "cast-repair.sqlite"));
  const project = database.createProject("分类纠错", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(project.id, 8, [{
    shotNumber: 1,
    title: "场景8-1 shot 01 营地 日/外",
    sourceText: "【出场人物】阿强",
    characters: ["阿强"],
    animals: [],
    scenes: ["营地"],
    props: [],
  }]);
  database.importStoryboardDocument(
    project.id,
    13,
    parseStoryboardDocument(`场景13-2 shot 01 新房 夜/内
【出场人物】沈酥月、阿强
【出场道具】夹板、兔笼
【剧本】阿强咬掉前爪夹板，正站在兔笼前。`),
  );
  const slots = database.listStoryboardAssetSlots(project.id, 13);
  assert.equal(slots.some((slot) => slot.entityName === "阿强" && slot.kind === "animal"), true);
  assert.equal(slots.some((slot) => slot.entityName === "阿强" && slot.kind === "character"), false);
  database.close();
});

test("formal and single-episode remake scopes keep the same shot number fully isolated", async () => {
  const root = await mkdtemp(join(tmpdir(), "storyboard-remake-scope-"));
  const database = new DramaDatabase(join(root, "remake.sqlite"));
  const project = database.createProject("单集返工", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const formalParsed = parseStoryboardDocument(`场景1 shot 01 海岛木屋 日/内
【场景描述】海岛木屋，木墙和朝海窗户。
【出场人物】林深
【出场道具】旧地图
【人物位置】林深站在窗边。`);
  const [formalShot] = database.importStoryboardDocument(project.id, 57, formalParsed);
  const formalBefore = database.listStoryboardShots(project.id, 57);
  const formalMap = database.listStoryboardAssetSlots(project.id, 57).find((slot) => slot.entityName === "旧地图");
  const formalMapPath = join(root, "formal-map.png");
  await writeFile(formalMapPath, "map-v1");
  database.updateStoryboardAssetSlot(formalMap.id, { state: "generated", imagePath: formalMapPath });
  await writeFile(formalMapPath, "map-changed-outside-dramaflow");

  const scriptPath = join(root, "EP057-remake-script.txt");
  const breakdownPath = join(root, "EP057-remake-breakdown.txt");
  const scriptBytes = Buffer.from("第57集\n林深把新罗盘放到桌上。", "utf8");
  const breakdownBytes = Buffer.from("返工分镜快照", "utf8");
  await writeFile(scriptPath, scriptBytes);
  await writeFile(breakdownPath, breakdownBytes);
  const scope = database.createRemakeStoryboardScope({
    projectId: project.id,
    episodeNumber: 57,
    sourceScriptPath: scriptPath,
    sourceScriptSha256: digest(scriptBytes),
    breakdownPath,
    breakdownSha256: digest(breakdownBytes),
    breakdownMode: "30s",
    shotCount: 1,
    preview: {},
  });
  const remakeParsed = parseStoryboardDocument(`场景1 shot 01 海岛木屋 日/内
【场景描述】海岛木屋，木墙、朝海窗户和新增的罗盘台。
【出场人物】林深
【出场道具】旧地图、新罗盘
【人物位置】林深站在罗盘台前。`);
  const [remakeShot] = database.importStoryboardDocument(project.id, 57, remakeParsed, {
    status: "verified",
    sourceArtifactChecksum: digest(scriptBytes),
    sourceScriptPath: scriptPath,
    sourceScriptSha256: digest(scriptBytes),
    breakdownArtifactChecksum: digest(breakdownBytes),
  }, scope.id);

  assert.notEqual(formalShot.id, remakeShot.id);
  assert.equal(database.listStoryboardShots(project.id, 57).length, 1);
  assert.equal(database.listStoryboardShots(project.id, 57, scope.id).length, 1);
  assert.equal(database.listStoryboardShots(project.id, 57)[0].sourceText, formalBefore[0].sourceText);
  assert.equal(database.listStoryboardShots(project.id, 57, scope.id)[0].scopeCode, "R001");
  assert.equal(database.listStoryboardAssetSlots(project.id, 57, scope.id).find((slot) => slot.entityName === "旧地图").state, "needs_generation");
  assert.equal(database.storyboardLineageCheck(project.id, 57, scope.id).valid, true);

  const formalTask = database.createTask({ projectId: project.id, episodeNumber: 57, shotNumber: 1, prompt: "正式", platform: "jimeng" });
  const remakeTask = database.createTask({ projectId: project.id, episodeNumber: 57, scopeId: scope.id, shotNumber: 1, prompt: "返工", platform: "jimeng" });
  assert.equal(formalTask.version, 1);
  assert.equal(remakeTask.version, 1);
  assert.equal(remakeTask.scopeCode, "R001");
  assert.match(outputPathFor(project, remakeTask, "jimeng"), /返工-R001|remakes\/R001/);

  database.deleteStoryboardEpisode(project.id, 57);
  assert.equal(database.listStoryboardShots(project.id, 57).length, 0);
  assert.equal(database.listStoryboardShots(project.id, 57, scope.id).length, 1);
  database.close();
});

test("a newer remake inherits same-episode assets and stable animal identity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "storyboard-remake-sync-"));
  const database = new DramaDatabase(join(root, "remake-sync.sqlite"));
  t.after(async () => {
    database.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = database.createProject("返工资产同步", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });

  const makeScope = async (revision) => {
    const sourceScriptPath = join(root, `source-${revision}.txt`);
    const breakdownPath = join(root, `breakdown-${revision}.txt`);
    const source = Buffer.from(`source-${revision}`);
    const breakdown = Buffer.from(`breakdown-${revision}`);
    await writeFile(sourceScriptPath, source);
    await writeFile(breakdownPath, breakdown);
    return database.createRemakeStoryboardScope({
      projectId: project.id,
      episodeNumber: 1,
      sourceScriptPath,
      sourceScriptSha256: digest(source),
      breakdownPath,
      breakdownSha256: digest(breakdown),
      breakdownMode: "30s",
      shotCount: 1,
      preview: {},
    });
  };
  const baseShot = {
    shotNumber: 1,
    title: "场景1-1 shot 01 后山雪窝 日/外",
    sourceText: "【出场人物】苏晚、苏远、球球\n【出场道具】棉被",
    characters: ["苏晚", "苏远"],
    animals: ["球球"],
    scenes: ["后山雪窝"],
    props: ["棉被"],
  };

  const r1 = await makeScope(1);
  const lineageFor = (scope) => ({
    status: "verified",
    sourceArtifactChecksum: scope.sourceScriptSha256,
    sourceScriptPath: scope.sourceScriptPath,
    sourceScriptSha256: scope.sourceScriptSha256,
    breakdownArtifactChecksum: scope.breakdownSha256,
  });
  database.importStoryboardDocument(project.id, 1, [baseShot], lineageFor(r1), r1.id);
  const r1Prop = database.listStoryboardAssetSlots(project.id, 1, r1.id)
    .find((slot) => slot.kind === "prop" && slot.entityName === "棉被");
  const propImage = join(root, "quilt.png");
  await writeFile(propImage, "quilt-v1");
  database.updateStoryboardAssetSlot(r1Prop.id, { state: "generated", imagePath: propImage });

  const r2 = await makeScope(2);
  database.importStoryboardDocument(project.id, 1, [{
    ...baseShot,
    // The newer text parser may have lost the animal bucket. Same-episode
    // version lineage must still keep 球球 out of the person asset row.
    characters: ["苏晚", "苏远", "球球"],
    animals: [],
  }], lineageFor(r2), r2.id);
  const r2Slots = database.listStoryboardAssetSlots(project.id, 1, r2.id);
  const r2Prop = r2Slots.find((slot) => slot.kind === "prop" && slot.entityName === "棉被");
  assert.equal(r2Slots.some((slot) => slot.kind === "animal" && slot.entityName === "球球"), true);
  assert.equal(r2Slots.some((slot) => slot.kind === "character" && slot.entityName === "球球"), false);
  assert.equal(r2Prop.state, "inherited");
  assert.equal(r2Prop.inheritedFromSlotId, r1Prop.id);
  assert.match(r2Prop.imagePath, /EP001\/remakes\/R002\/assets\/props/);
  assert.equal(await readFile(r2Prop.imagePath, "utf8"), "quilt-v1");
});

test("uploaded 30-second remake completes scoped assets, staging, line-art, and Jimeng library binding", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "storyboard-remake-e2e-"));
  const database = new DramaDatabase(join(root, "remake-e2e.sqlite"));
  const project = database.createProject("我在荒岛定居不回去了", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.updateProjectCanvases(project.id, {
    jimengCanvasUrl: "https://jimeng.jianying.com/ai-tool/canvas/remake-e2e",
  });

  const fakePng = async (path, width = 1600, height = 900, size = 64 * 1024) => {
    const buffer = Buffer.alloc(size);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, buffer);
    return path;
  };

  const [formalShot] = database.importStoryboardDocument(
    project.id,
    57,
    parseStoryboardDocument(`场景57-1 shot 01 海岛木屋 日/内
【场景描述】海岛木屋内有木墙、桌面与朝海窗户。
【出场人物】张煜
【出场道具】旧地图
【人物位置】张煜站在桌面左侧，旧地图放在桌上。
故事分镜参考图：
【剧本】张煜按住旧地图。
【30秒分秒运镜及切镜视频提示词】
00:00-00:30 【构图】中景；【镜头状态】固定镜头；【人物动作】张煜按住旧地图；对白：无；【光影】日光；音效：海浪声。`),
  );
  const formalAssetPaths = new Map();
  for (const slot of database.listStoryboardAssetSlots(project.id, 57)) {
    const path = await fakePng(
      join(root, `formal-${slot.id}.png`),
      slot.kind === "character" ? 900 : 1600,
      slot.kind === "character" ? 1600 : 900,
      24 * 1024,
    );
    database.updateStoryboardAssetSlot(slot.id, { state: "generated", imagePath: path });
    formalAssetPaths.set(`${slot.kind}:${slot.entityName}`, path);
  }
  const formalBoardPath = await fakePng(join(project.rootPath, "EP057", "storyboards", "formal-staging.png"));
  database.updateStoryboardShot(formalShot.id, {
    status: "generated",
    referenceKind: "character_staging",
    outputPath: formalBoardPath,
  });
  const formalSnapshot = {
    sourceText: database.getStoryboardShot(formalShot.id).sourceText,
    slots: database.listStoryboardAssetSlots(project.id, 57).map((slot) => ({
      id: slot.id,
      imagePath: slot.imagePath,
      imageChecksum: slot.imageChecksum,
      state: slot.state,
    })),
    looks: database.listCharacterLooks(project.id).map((look) => ({
      id: look.id,
      imagePath: look.imagePath,
      checksum: look.checksum,
    })),
  };

  const queuedCodexBoards = [];
  const queuedGrsaiBoards = [];
  const assetGenerator = new CodexAssetGenerator(database);
  // Exercise the production queue/prompt builder without dispatching a paid
  // image request.  The provider completion callback is emulated below.
  assetGenerator.drain = async () => {};
  const storyboardGenerator = {
    async enqueue(projectId, episodeNumber, shotIds) {
      queuedCodexBoards.push({ projectId, episodeNumber, shotIds: [...(shotIds ?? [])] });
      for (const id of shotIds ?? []) {
        database.updateStoryboardShot(id, {
          status: "queued",
          generationProvider: "codex",
        });
      }
      return {
        count: shotIds?.length ?? 0,
        threadId: null,
        threadUrl: "codex://remake-test",
        workerPromptPath: database.getStoryboardShot(shotIds[0]).promptPath,
      };
    },
    close() {},
  };
  const grsaiStoryboardGenerator = {
    isConfigured() { return true; },
    enqueue(projectId, episodeNumber, shotIds) {
      queuedGrsaiBoards.push({ projectId, episodeNumber, shotIds: [...(shotIds ?? [])] });
      for (const id of shotIds ?? []) {
        database.updateStoryboardShot(id, {
          status: "queued",
          generationProvider: "grsai",
        });
      }
      return shotIds?.length ?? 0;
    },
  };
  const adapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 24, 60_000)],
    ["xiaoyunque", new MockPlatformAdapter("xiaoyunque", () => 10, 60_000)],
  ]);
  const scheduler = new Scheduler(database, (platform) => adapters.get(platform));
  const app = await buildApp({
    database,
    scheduler,
    adapter: (platform) => adapters.get(platform),
    assetGenerator,
    storyboardGenerator,
    grsaiStoryboardGenerator,
  });
  t.after(async () => {
    scheduler.stop();
    await app.close();
    database.close();
  });

  const fixedVisualTone = "电影级品质，photorealistic，极具张力。画面中无文字、无字幕。细节丰富，清晰的脸部肌肤纹理和细微绒毛，8k，角色表情自然流畅，会有轻微肢体小动作牵引角色面部表情，强调角色情绪表达的丝滑感；角色动作有重力感和惯性，动作节奏张弛有度，快动作干脆利落，慢动作细腻舒缓；环境有微风、轻雾、空气颗粒与光影流动，电影级稳定器拍摄质感，强烈逆光与边缘轮廓光从角色身后勾勒发丝与肩膀，柔和补光照亮面部，侧逆光照亮半边脸另半边沉入阴影，极浅景深，大光圈背景虚化为柔和散乱的光斑，主体与背景边缘锐利分离，高光边缘带柔美溢出光晕，空气中弥漫轻微散射光尘，暖金高光冷青暗部，胶片颗粒感。保持真人电影质感。";
  const intervals = Array.from({ length: 10 }, (_, index) => [
    `00:${String(index * 3).padStart(2, "0")}`,
    `00:${String((index + 1) * 3).padStart(2, "0")}`,
  ]);
  const actions = [
    "张煜眉间收紧，看向旧地图，将右手从桌沿抬到胸前，掌心朝向门口示意停步",
    "张煜视线压向旧地图，左肩略向前沉，握住地图边缘的指节收紧",
    "张煜抬眼越过桌面看向朝海窗户，嘴角收住，身体重心压在左脚",
    "张煜侧耳辨认屋外海浪声，眉尾下压，右手停在胸腹之间",
    "张煜看回桌面，眼睑略收，空着的手掌朝下停在新罗盘上方",
    "张煜转眼检查新罗盘刻度，肩线放低，手指沿罗盘边缘重新扣紧",
    "张煜视线回到木屋门口，眉心保持收紧，身体停在桌面左侧",
    "张煜低头比对旧地图折痕，眼角向朝海窗户收紧，右手把罗盘稳在桌面右侧",
    "张煜抬眼看向木屋门口，嘴唇压紧，左肩朝门框方向转过小半步",
    "张煜盯住罗盘轻晃的指针，下颌收紧，双脚在木地板上重新站稳",
  ];
  const rows = intervals.map(([start, end], index) => {
    const scale = index ? "近景" : "中景";
    return `${start}-${end} ${scale}，固定拍摄。【构图】前景：旧地图与新罗盘位于桌面；主体（位置）：张煜位于画面中央；背景：海岛木屋木墙与朝海窗户位于张煜身后；【镜头状态】${index ? "85mm镜头，近景，固定拍摄。" : "35mm镜头，中景，固定拍摄。"}；【人物动作】${actions[index]}；对白：${index % 2 === 0 ? "张煜：“慢一点。”" : "无。"}；【光影】环境光：主色调青灰，5600K天空漫射柔光从木屋窗户覆盖桌面，墙角阴影柔和，气氛特效：空气颗粒；主光：5600K日光经柔化后从窗户前上方照向张煜的左侧面颊、额头与上半身；辅光：5600K桌面反射柔光从画面前下方回填张煜的右侧面颊、下颌与颈部；轮廓光：5600K日光柔和逆侧光从窗户后上方照向张煜的后脑发丝、肩线与手臂外缘，形成轮廓光与发丝光；顶光：无独立顶光，由5600K天空上方漫射形成微弱垂直照度；音效：海浪声。`;
  }).join("\n");
  const denseRemakeActions = `△ 张煜沿桌边逐段检查旧地图折痕，把压角石块依次移开，再对照朝海窗户外的山脊方向。
△ 他把新罗盘从右腰侧移到桌面中央，等指针停止摆动后沿地图边缘比对两条旧路线。
△ 屋外海浪声突然加重，张煜停手侧耳，绕过桌角查看木门缝隙与窗外是否有人影经过。
△ 他重新压平受潮地图，把罗盘贴近标记点，逐一排除会穿过陡坡和断崖的错误方向。
△ 张煜在地图背面发现旧炭笔记号，俯身比对罗盘刻度，又回头确认木门仍然关紧。
△ 门外再次传来木板轻响，他立刻压低身体，握住罗盘，移到能同时看清门口和窗户的位置。
△ 罗盘指针终于停稳，他顺着指向重新折好地图，把压角石块移回原位，同时继续盯住门缝。`;
  const revisedScript = `第57集\n海岛木屋里，张煜把旧地图压在桌上，又拿出新罗盘。\n${denseRemakeActions}\n张煜：慢一点。`;
  const revisedBreakdown = `${SHOT_BREAKDOWN_FIXED_HEADER}
场景57-1 shot 01 海岛木屋 日/内
【场景描述】海岛木屋内有木墙、桌面与朝海窗户。
【出场人物】
张煜
【出场道具】
旧地图、新罗盘
【人物位置】
画面前景：旧地图与新罗盘放在桌面。
画面中景：张煜站在桌面左侧，看向木屋门口。
画面后景：木墙与朝海窗户。
故事分镜参考图：
【画面视觉基调】
${fixedVisualTone}
【当前段情绪主色】
谨慎、戒备、专注
【剧本】
${denseRemakeActions}
张煜：慢一点。
【30秒分秒运镜及切镜视频提示词】
${rows}`;
  const boundary = `----dramaflow-remake-${Date.now()}`;
  const multipart = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="script"; filename="EP057-remake-script.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${revisedScript}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="breakdown"; filename="EP057-remake-breakdown.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${revisedBreakdown}\r\n` +
    `--${boundary}--\r\n`,
    "utf8",
  );
  const previewResponse = await app.inject({
    method: "POST",
    url: `/api/projects/${project.id}/storyboard-remakes/preview?episodeNumber=57`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: multipart,
  });
  assert.equal(previewResponse.statusCode, 200, previewResponse.body);
  const preview = previewResponse.json();
  assert.equal(preview.scope.code, "R001");
  assert.equal(preview.preview.breakdownMode, "30s");
  assert.equal(preview.preview.shotCount, 1);
  assert.equal(preview.preview.assetAudit.missing.some((item) => item.name === "新罗盘"), true);

  const confirmResponse = await app.inject({
    method: "POST",
    url: `/api/storyboard-remakes/${preview.scope.id}/confirm`,
  });
  assert.equal(confirmResponse.statusCode, 200, confirmResponse.body);
  const confirmed = confirmResponse.json();
  const remakeShot = confirmed.shots[0];
  const remakeSlots = confirmed.slots;
  assert.ok(remakeSlots.every((slot) => slot.scopeId === preview.scope.id));
  assert.equal(database.getStoryboardShot(formalShot.id).sourceText, formalSnapshot.sourceText);
  assert.deepEqual(
    database.listStoryboardAssetSlots(project.id, 57).map((slot) => ({
      id: slot.id, imagePath: slot.imagePath, imageChecksum: slot.imageChecksum, state: slot.state,
    })),
    formalSnapshot.slots,
  );
  assert.deepEqual(
    database.listCharacterLooks(project.id).map((look) => ({ id: look.id, imagePath: look.imagePath, checksum: look.checksum })),
    formalSnapshot.looks,
  );
  assert.match(remakeSlots[0].imagePath ?? join(project.rootPath, "EP057", "remakes", "R001"), /EP057\/remakes\/R001/);

  const expectedPendingAssetIds = database
    .listStoryboardAssetSlots(project.id, 57, preview.scope.id)
    .filter((slot) => ["needs_generation", "generation_failed"].includes(slot.state))
    .map((slot) => slot.id);
  const generateAssetsResponse = await app.inject({
    method: "POST",
    url: "/api/storyboards/generate-assets",
    payload: { projectId: project.id, episodeNumber: 57, scopeId: preview.scope.id, provider: "auto" },
  });
  assert.equal(generateAssetsResponse.statusCode, 200, generateAssetsResponse.body);
  assert.equal(generateAssetsResponse.json().count, expectedPendingAssetIds.length);
  assert.ok(expectedPendingAssetIds.length >= 1);
  assert.ok(expectedPendingAssetIds.every((id) => database.getStoryboardAssetSlot(id).scopeId === preview.scope.id));
  for (const id of expectedPendingAssetIds) {
    const slot = database.getStoryboardAssetSlot(id);
    assert.equal(slot.state, "generating");
    assert.match(slot.generationPromptPath, /EP057\/remakes\/R001\/assets\/_prompts/);
    assert.match(await readFile(slot.generationPromptPath, "utf8"), new RegExp(slot.entityName));
    const output = await fakePng(
      join(project.rootPath, "EP057", "remakes", "R001", "assets", `${slot.kind}s`, `${slot.entityName}_generated_v01.png`),
      slot.kind === "character" ? 900 : 1600,
      slot.kind === "character" ? 1600 : 900,
      24 * 1024,
    );
    database.updateStoryboardAssetSlot(id, { state: "generated", imagePath: output, generationProgress: 100 });
  }
  assert.equal(database.listStoryboardAssetSlots(project.id, 57, preview.scope.id).every((slot) => slot.imagePath), true);

  const stagingResponse = await app.inject({
    method: "POST",
    url: "/api/storyboards/prepare",
    payload: {
      projectId: project.id,
      episodeNumber: 57,
      scopeId: preview.scope.id,
      shotIds: [remakeShot.id],
      referenceKind: "character_staging",
      provider: "codex",
    },
  });
  assert.equal(stagingResponse.statusCode, 200, stagingResponse.body);
  assert.equal(stagingResponse.json().status, "codex_ready");
  assert.deepEqual(queuedCodexBoards[0].shotIds, [remakeShot.id]);
  const stagingPromptPath = database.getStoryboardShot(remakeShot.id).promptPath;
  assert.match(stagingPromptPath, /EP057\/remakes\/R001\/storyboards\/prompts/);
  assert.match(await readFile(stagingPromptPath, "utf8"), /角色站位图|横向 16:9 单幅图/);
  const stagingOutput = await fakePng(join(project.rootPath, "EP057", "remakes", "R001", "storyboards", "staging-generated.png"));
  const stagingCallback = await app.inject({
    method: "PATCH",
    url: `/api/storyboard-shots/${remakeShot.id}/generation`,
    payload: { status: "generated", outputPath: stagingOutput },
  });
  assert.equal(stagingCallback.statusCode, 200, stagingCallback.body);

  const eightPanelResponse = await app.inject({
    method: "POST",
    url: "/api/storyboards/prepare",
    payload: {
      projectId: project.id,
      episodeNumber: 57,
      scopeId: preview.scope.id,
      shotIds: [remakeShot.id],
      referenceKind: "eight_panel",
      provider: "grsai",
    },
  });
  assert.equal(eightPanelResponse.statusCode, 200, eightPanelResponse.body);
  assert.equal(eightPanelResponse.json().status, "grsai_ready");
  assert.deepEqual(queuedGrsaiBoards[0].shotIds, [remakeShot.id]);
  assert.match(
    await readFile(database.getStoryboardShot(remakeShot.id).promptPath, "utf8"),
    /4列×2行|八宫格/,
  );

  const lineArtResponse = await app.inject({
    method: "POST",
    url: "/api/storyboards/prepare",
    payload: {
      projectId: project.id,
      episodeNumber: 57,
      scopeId: preview.scope.id,
      shotIds: [remakeShot.id],
      referenceKind: "line_art",
      provider: "grsai",
    },
  });
  assert.equal(lineArtResponse.statusCode, 200, lineArtResponse.body);
  assert.equal(lineArtResponse.json().status, "grsai_ready");
  assert.deepEqual(queuedGrsaiBoards[1].shotIds, [remakeShot.id]);
  const lineArtPromptPath = database.getStoryboardShot(remakeShot.id).promptPath;
  assert.match(lineArtPromptPath, /EP057\/remakes\/R001\/storyboards\/prompts/);
  assert.match(await readFile(lineArtPromptPath, "utf8"), /线稿故事板|3×3|黑白铅笔/);
  const lineArtOutput = await fakePng(join(project.rootPath, "EP057", "remakes", "R001", "storyboards", "line-art-generated.png"));
  const lineArtCallback = await app.inject({
    method: "PATCH",
    url: `/api/storyboard-shots/${remakeShot.id}/generation`,
    payload: { status: "generated", outputPath: lineArtOutput },
  });
  assert.equal(lineArtCallback.statusCode, 200, lineArtCallback.body);
  const deliveredShot = database.getStoryboardShot(remakeShot.id);
  assert.equal(deliveredShot.outputPath, lineArtOutput);
  assert.equal(deliveredShot.referenceDeliveries.some((delivery) => delivery.kind === "character_staging" && delivery.outputPath === stagingOutput), true);

  const formalSend = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: { projectId: project.id, episodeNumber: 57, platform: "jimeng", shotIds: [formalShot.id] },
  });
  assert.equal(formalSend.statusCode, 201, formalSend.body);
  const remakeSend = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 57,
      scopeId: preview.scope.id,
      platform: "jimeng",
      shotIds: [remakeShot.id],
    },
  });
  assert.equal(remakeSend.statusCode, 201, remakeSend.body);
  const formalTask = formalSend.json().tasks[0];
  const remakeTask = remakeSend.json().tasks[0];
  assert.equal(remakeTask.scopeCode, "R001");
  assert.equal(remakeTask.assets[0].path, lineArtOutput);
  assert.match(remakeTask.params.wardrobeBindings[0].imagePath, /EP057\/remakes\/R001\/assets/);
  assert.deepEqual(database.listCharacterLooks(project.id).map((look) => ({ id: look.id, imagePath: look.imagePath, checksum: look.checksum })), formalSnapshot.looks);

  const jimengAdapter = new JimengCanvasAdapter({}, () => 1, () => "", database);
  const formalDocument = jimengAdapter.promptDocumentForTask(database.getTask(formalTask.id));
  const remakeDocument = jimengAdapter.promptDocumentForTask(database.getTask(remakeTask.id));
  const reusableFormal = formalDocument.mentions.filter((mention) => !mention.remoteOnly);
  const reusableRemake = remakeDocument.mentions.filter((mention) => !mention.remoteOnly);
  jimengAdapter.prepareAssetLibraryNames(project.id, reusableFormal, "account1");
  jimengAdapter.prepareAssetLibraryNames(project.id, reusableRemake, "account1");
  const sharedSceneName = formalTask.assets.find((asset) => asset.kind === "scene")?.entityName;
  assert.ok(sharedSceneName);
  for (const entityName of ["张煜", sharedSceneName, "旧地图"]) {
    const formalMention = reusableFormal.find((mention) => mention.entityName === entityName);
    const remakeMention = reusableRemake.find((mention) => mention.entityName === entityName);
    assert.ok(formalMention, `formal mention missing: ${entityName}`);
    assert.ok(remakeMention, `remake mention missing: ${entityName}`);
    assert.equal(remakeMention.assetName, formalMention.assetName);
    assert.equal(remakeMention.checksum, formalMention.checksum);
  }
  assert.equal(reusableRemake.some((mention) => mention.entityName === "新罗盘"), true);
  const registered = database.listPlatformAssets(project.id, "jimeng", "account1");
  assert.equal(registered.filter((item) => item.entityName === "张煜").length, 1);
  assert.equal(registered.filter((item) => item.entityName === "旧地图").length, 1);
  assert.equal(registered.filter((item) => item.entityName === "新罗盘").length, 1);
});

test("GRS downloader ignores one-byte HEAD placeholders", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-grs-download-"));
  const output = join(root, "asset.png");
  const payload = Buffer.alloc(64 * 1024, 7);
  const { createServer } = await import("node:http");
  const server = createServer((request, response) => {
    if (request.method === "HEAD") {
      response.writeHead(200, { "content-length": "1" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-length": String(payload.length) });
    response.end(payload);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.equal(typeof address, "object");
  await downloadHttpImageInRanges(`http://127.0.0.1:${address.port}/asset.png`, output);
  assert.equal((await stat(output)).size, payload.length);
});

test("persists project storyboard automation settings in the dashboard", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-storyboard-automation-"));
  const database = new DramaDatabase(join(root, "automation.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("荒野求生", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const defaults = database.getStoryboardAutomationSettings(project.id);
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.groupSize, 10);
  assert.equal(defaults.breakdownMode, "15s");
  assert.equal(defaults.shotCountPolicy, "adaptive");
  assert.equal(defaults.assetProvider, "grsai");
  const saved = database.saveStoryboardAutomationSettings(project.id, {
    enabled: true,
    promptOutputRoot: join(root, "荒野求生", "分镜提示词"),
    groupSize: 10,
    breakdownMode: "30s",
    shotCountPolicy: "fixed-2-dialogue-gated-third",
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.breakdownMode, "30s");
  assert.equal(saved.shotCountPolicy, "fixed-2-dialogue-gated-third");
  assert.match(saved.promptOutputRoot, /分镜提示词$/);
  const compact = database.saveStoryboardAutomationSettings(project.id, {
    shotCountPolicy: "fixed-3-4-dialogue-gated-fifth",
  });
  assert.equal(compact.shotCountPolicy, "fixed-3-4-dialogue-gated-fifth");
  assert.deepEqual(
    database.dashboard().storyboardAutomationSettings,
    [compact],
  );
});

test("approving an episode batch enables and launches background storyboard automation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-approval-automation-"));
  const database = new DramaDatabase(join(root, "automation.sqlite"));
  const project = database.createProject("批准自动接力", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  // This legacy-season fixture starts at EP36. New projects no longer claim
  // an implicit 35-episode frozen history.
  database.saveAdaptationConfig(project.id, { frozenThroughEpisode: 35, seasonEpisodeCount: 40, sourceChapterStart: 1, sourceChapterEnd: 40, targetEpisodeSec: 90, minNewEpisodeSec: 75, maxNewEpisodeSec: 105, format: "测试", genreMode: "测试", theme: "测试" });
  const sourceText = JSON.stringify({
    artifactId: "approval-automation-batch",
    version: 1,
    generatedAt: new Date().toISOString(),
    status: "awaiting_human",
    data: {
      creativeContractVersion: 3,
      adaptationReasoningVersion: 2,
      scripts: [36, 37, 38, 39, 40].map((episode) => ({ episode })),
    },
  });
  const sourcePath = join(root, "batch.json");
  await writeFile(sourcePath, sourceText, "utf8");
  const artifact = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP036-040",
    path: sourcePath,
    checksum: digest(sourceText),
    metadata: { episodeNumbers: [36, 37, 38, 39, 40] },
  });
  const launched = [];
  const coordinator = {
    async launchQueuedBreakdownRuns(projectId, runIds) {
      launched.push({ projectId, runIds });
      return runIds;
    },
  };
  const adapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 1, 1)],
    ["xiaoyunque", new MockPlatformAdapter("xiaoyunque", () => 1, 1)],
  ]);
  const scheduler = new Scheduler(database, (platform) => adapters.get(platform));
  const app = await buildApp({
    database,
    scheduler,
    adapter: (platform) => adapters.get(platform),
    storyboardAutomationCoordinator: coordinator,
  });
  t.after(async () => {
    scheduler.stop();
    await app.close();
    database.close();
  });

  const response = await app.inject({
    method: "POST",
    url: `/api/writing/projects/${project.id}/artifacts/${artifact.id}/approve`,
    payload: {
      breakdownMode: "30s",
      scripts: [36, 37, 38, 39, 40].map((episode) => ({
        episode,
        text: `第${episode}集\n张煜：批准后直接后台拆镜。`,
      })),
    },
  });

  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.equal(body.status, "approved");
  assert.equal(body.downstreamAutomation.enabled, true);
  assert.equal(body.downstreamAutomation.launched, true);
  assert.equal(body.downstreamAutomation.error, null);
  assert.equal(launched.length, 1);
  assert.equal(launched[0].projectId, project.id);
  assert.equal(launched[0].runIds.length, 1);
  const settings = database.getStoryboardAutomationSettings(project.id);
  assert.equal(settings.enabled, true);
  assert.equal(settings.breakdownMode, "30s");
  assert.equal(settings.promptOutputRoot, join(project.rootPath, "分镜提示词"));
});

test("rough-cut execution routing keeps routine work token-free and bounds escalation", () => {
  const inventory = selectRoughCutExecutionRoute("source_inventory");
  assert.equal(inventory.executor, "deterministic");
  assert.equal(inventory.model, null);
  assert.equal(inventory.maxInputTokens, 0);

  const localAlignment = selectRoughCutExecutionRoute("caption_alignment", {
    hasWordTimestamps: true, confidence: 0.94, ambiguous: false,
  });
  assert.equal(localAlignment.executor, "deterministic");
  assert.equal(localAlignment.maxOutputTokens, 0);

  const ambiguousAlignment = selectRoughCutExecutionRoute("caption_alignment", {
    hasWordTimestamps: true, confidence: 0.72, ambiguous: true,
  });
  assert.equal(ambiguousAlignment.model, "gpt-5.6-terra");
  assert.equal(ambiguousAlignment.reasoningEffort, "medium");
  assert.equal(ambiguousAlignment.automaticAction, "preserve_and_flag");
  assert.equal(ambiguousAlignment.escalation, null);

  const axis = selectRoughCutExecutionRoute("axis_continuity");
  assert.equal(axis.model, "gpt-5.6-sol");
  assert.equal(axis.reasoningEffort, "medium");
  assert.equal(axis.escalation?.reasoningEffort, "high");
  assert.match(axis.evidencePolicy.join(" "), /成对关键帧/);

  const lockedTimeline = selectRoughCutExecutionRoute("manual_timeline_repair");
  assert.equal(lockedTimeline.executor, "deterministic");
  assert.equal(lockedTimeline.automaticAction, "preserve_and_flag");
});

test("rough-cut execution policy has hard per-episode token gates and disables extreme reasoning", () => {
  const policy = buildRoughCutExecutionPolicy();
  assert.equal(policy.version, ROUGH_CUT_EXECUTION_POLICY_VERSION);
  assert.equal(policy.apiKeyRequired, false);
  assert.equal(policy.localFirst, true);
  assert.equal(policy.budgetPerEpisode.maxCodexCalls, 4);
  assert.equal(policy.budgetPerEpisode.maxInputTokens, 12_000);
  assert.equal(policy.budgetPerEpisode.maxOutputTokens, 3_500);
  assert.deepEqual(policy.disabledReasoningEfforts, ["xhigh", "max", "ultra"]);
  assert.ok(policy.routes.filter((route) => route.executor !== "codex")
    .every((route) => route.maxInputTokens === 0 && route.maxOutputTokens === 0));

  const usage = { codexCalls: 4, inputTokens: 8_000, outputTokens: 2_000, highReasoningCalls: 0 };
  const blocked = authorizeRoughCutDispatch(
    policy, usage, selectRoughCutExecutionRoute("axis_continuity"),
  );
  assert.deepEqual(blocked, { allowed: false, reason: "CODEX_CALL_BUDGET" });
  const local = authorizeRoughCutDispatch(
    policy, usage, selectRoughCutExecutionRoute("acceptance_validation"),
  );
  assert.equal(local.allowed, true);
});

test("Jianying process gate fails closed when editor state cannot be proven", async () => {
  assert.deepEqual(findRunningJianyingProcesses([
    "/Applications/JianyingPro.app/Contents/MacOS/JianyingPro",
    "/Applications/CapCut.app/Contents/MacOS/CapCut",
    "/usr/bin/node",
    "/tmp/CapCut-helper-name-is-not-an-app",
  ].join("\n")), [
    "/Applications/JianyingPro.app/Contents/MacOS/JianyingPro",
    "/Applications/CapCut.app/Contents/MacOS/CapCut",
  ]);
  const closed = await assertJianyingEditorClosed(async () => "/usr/bin/node\n/bin/zsh\n");
  assert.equal(closed.schemaVersion, "dramaflow-jianying-process-gate/v1");
  assert.equal(closed.editorRunning, false);
  assert.deepEqual(closed.matchedProcesses, []);
  await assert.rejects(() => assertJianyingEditorClosed(async () =>
    "/Applications/JianyingPro.app/Contents/MacOS/JianyingPro\n"), /正在运行.*关闭后才能写入草稿/u);
  await assert.rejects(() => assertJianyingEditorClosed(async () => {
    throw new Error("operation not permitted");
  }), /无法确认剪映或 CapCut 是否正在运行，已拒绝写入草稿/u);
});

test("selects the newest valid downloaded version per shot regardless of event order", async () => {
  const task = (shotNumber, version, updatedAt) => ({
    id: `shot-${shotNumber}-v${version}`,
    episodeNumber: 32,
    shotNumber,
    version,
    updatedAt,
    outputPath: `/tmp/shot-${shotNumber}-v${version}.mp4`,
  });
  const tasks = [
    task(1, 2, "2026-01-02T00:00:00Z"),
    task(2, 1, "2026-01-01T00:00:00Z"),
    task(1, 3, "2026-01-03T00:00:00Z"),
    task(1, 1, "2026-01-01T00:00:00Z"),
  ];
  const validIds = new Set(["shot-1-v2", "shot-1-v1", "shot-2-v1"]);
  const selected = await chooseLatestValidDownloaded(
    tasks,
    async (candidate) => validIds.has(candidate.id),
  );
  assert.equal(selected.get("32:1").id, "shot-1-v2");
  assert.equal(selected.get("32:2").id, "shot-2-v1");
});

test("requires continuous shots from one through the declared maximum", () => {
  assert.deepEqual(
    episodeCompleteness([1, 3], new Set([1, 3])),
    { complete: false, missing: [2], reason: "缺少 Shot 02" },
  );
  assert.deepEqual(
    episodeCompleteness([1, 2, 3], new Set([1, 2, 3])),
    { complete: true, missing: [], reason: "已完成" },
  );
});

test("persists rough-cut settings, items, cache, and dashboard summaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-rough-cut-db-"));
  const database = new DramaDatabase(join(root, "rough-cut.sqlite"));
  const project = database.createProject("粗剪测试", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const settings = database.updateRoughCutSettings(project.id, {
    enabled: true,
    draftRoot: join(root, "drafts"),
    analysisModel: "vision-test",
  });
  assert.equal(settings.enabled, true);
  assert.equal(settings.groupSize, 1);
  assert.equal(settings.refreshMode, "per_episode");
  assert.equal(settings.trimMode, "concat_full_clips");
  const batch = database.ensureRoughCutBatch({
    projectId: project.id,
    batchStart: 31,
    batchEnd: 40,
    draftName: roughCutDraftName(project.name, 31, 40),
  });
  const sourceTask = database.createTask({
    projectId: project.id,
    episodeNumber: 32,
    shotNumber: 1,
    prompt: "镜头测试",
  });
  database.replaceRoughCutItems(batch.id, [{
    taskId: sourceTask.id,
    episodeNumber: 32,
    shotNumber: 1,
    sourcePath: "/video.mp4",
    checksum: "abc",
    sourceDurationSec: 15,
    keepStartSec: 0.5,
    keepEndSec: 14.5,
    confidence: 0.91,
    reasons: ["黑头"],
    manualReview: false,
    axisReviewStatus: "not_reviewed",
    axisCorrections: [],
    editSegments: [{
      sourceStartSec: 0.5,
      sourceEndSec: 14.5,
      mirrorHorizontal: false,
      reasons: [],
    }],
    analyzerKey: "cache-key",
    timelineStartSec: 0,
    timelineEndSec: 14,
  }]);
  database.putRoughCutAnalysis("cache-key", { keepStartSec: 0.5 });
  assert.equal(database.getRoughCutAnalysis("cache-key").keepStartSec, 0.5);
  const dashboard = database.dashboard();
  assert.equal(dashboard.roughCutSettings[0].analysisModel, "vision-test");
  assert.equal(dashboard.roughCuts[0].items.length, 1);
  assert.equal(dashboard.roughCuts[0].items[0].episodeNumber, 32);
  assert.equal(dashboard.roughCuts[0].items[0].originalSourcePath, "/video.mp4");
  database.putRoughCutAxisOverride({
    taskId: sourceTask.id,
    sourceChecksum: "abc",
    corrections: [{
      sourceStartSec: 2.9,
      sourceEndSec: 14.5,
      mirrorHorizontal: true,
      reason: "越轴",
      confidence: 1,
      reviewedBy: "codex_desktop",
      verifiedAt: "2026-08-03T12:49:22.000Z",
    }],
    reviewNote: "逐帧确认",
  });
  assert.equal(database.getRoughCutAxisOverride(sourceTask.id, "abc").corrections.length, 1);
  database.close();
});

test("subtitle erase output stays beside the original and never overwrites", () => {
  const occupied = new Set([
    "/videos/35-shot 01-智能擦除.mp4",
    "/videos/35-shot 01-智能擦除.1.mp4",
  ]);
  assert.equal(
    nextSubtitleErasePath("/videos/35-shot 01.mp4", (path) => occupied.has(path)),
    "/videos/35-shot 01-智能擦除.2.mp4",
  );
  assert.equal(
    nextSubtitleErasePath("/videos/clip.mov", () => false),
    "/videos/clip-智能擦除.mp4",
  );
});

test("persists subtitle detection and manual resolution state by source checksum", () => {
  const root = join(tmpdir(), `dramaflow-subtitle-db-${Date.now()}`);
  const database = new DramaDatabase(join(root, "subtitle.sqlite"));
  const project = database.createProject("字幕测试", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const task = database.createTask({ projectId: project.id, episodeNumber: 35, shotNumber: 1, prompt: "测试" });
  const settings = database.getSubtitleEraseSettings(project.id);
  assert.equal(settings.enabled, true);
  assert.equal(settings.autoSubmitConfirmed, false);
  const job = database.ensureSubtitleEraseJob({
    projectId: project.id, taskId: task.id, episodeNumber: 35, shotNumber: 1,
    sourcePath: "/videos/35-shot 01.mp4", sourceChecksum: "raw-sha",
    sourceDurationSec: 15, detectionKey: "detect-key",
  });
  database.updateSubtitleEraseJob(job.id, {
    status: "no_subtitles", detectedHasSubtitles: false, detectionConfidence: 1,
    detectionReasons: ["人工确认没有字幕"],
  });
  const duplicate = database.ensureSubtitleEraseJob({
    projectId: project.id, taskId: task.id, episodeNumber: 35, shotNumber: 1,
    sourcePath: "/other-name.mp4", sourceChecksum: "raw-sha",
    sourceDurationSec: 15, detectionKey: "detect-key",
  });
  assert.equal(duplicate.id, job.id);
  assert.equal(database.dashboard().subtitleEraseJobs[0].status, "no_subtitles");
  database.close();
});

test("caption validator enforces single-line clean text, timing, style, and overlap rules", () => {
  const issues = validateCaptionCues([
    { index: 0, text: "我爱 祖国。2", startSec: 0, endSec: 1.2, fontSize: 11,
      lineCount: 2, positionChanged: true, shadowEnabled: false, speaker: "张煜" },
    { index: 1, text: "你好", startSec: 1.1, endSec: 2, fontSize: 12,
      lineCount: 1, positionChanged: false, shadowEnabled: true, speaker: "张煜" },
  ], "portrait");
  const codes = new Set(issues.map((issue) => issue.code));
  for (const code of ["PUNCTUATION", "ARABIC_DIGIT", "WHITESPACE", "MULTILINE",
    "FONT_SIZE", "POSITION_CHANGED", "SHADOW_DISABLED", "OVERLAP"]) assert.ok(codes.has(code));
});

test("caption report schema preserves timing evidence required by the acceptance gate", () => {
  const cue = captionReportCueSchema.parse({
    index: 0, text: "现在就走", startSec: 1, endSec: 2,
    fontSize: 12, lineCount: 1, positionChanged: false, shadowEnabled: true,
    safeAreaContained: true, recognitionCueId: "r1", recognitionStartSec: 1,
    recognitionEndSec: 2, speechStartSec: 1, speechEndSec: 2, alignmentVerified: true,
  });
  assert.equal(cue.safeAreaContained, true);
  assert.equal(cue.recognitionCueId, "r1");
  assert.equal(cue.speechEndSec, 2);
  assert.equal(cue.alignmentVerified, true);
  assert.equal(validateCaptionCues([cue], "portrait").length, 0);
});

test("caption rules require splitting wrapped captions without deleting dialogue or video", () => {
  assert.equal(CAPTION_RULES_VERSION, "dramaflow-caption-zh-v6");
  const singleLineRule = CAPTION_RULES.find((rule) => rule.includes("字幕只能单行"));
  assert.match(singleLineRule, /字幕\/操作安全区/);
  assert.match(singleLineRule, /最多十一字/);
  assert.match(singleLineRule, /原字幕总时长/);
  assert.match(singleLineRule, /完整保留所有台词/);
  assert.match(singleLineRule, /不得删字/);
  assert.match(singleLineRule, /剪掉剧情/);
  assert.match(singleLineRule, /不得.*拉宽字幕框/);
  const alignmentRule = CAPTION_RULES.find((rule) => rule.includes("声头声尾对齐"));
  assert.match(alignmentRule, /原识别字幕的时间范围/);
  assert.match(alignmentRule, /严禁.*顺延/);
  assert.match(alignmentRule, /剪映提供的词级时间戳/);
  assert.match(alignmentRule, /时间证据不足必须标记人工复核/);
});

test("caption splits use one frame-quantized word boundary without gaps or overlap", () => {
  const result = alignCaptionSplitToWords({
    leftText: "控河鱼塘月产",
    rightText: "一百五十斤鲜鱼",
    recognitionStartSec: 5.53,
    recognitionEndSec: 9.41,
    fps: 30,
    words: [
      { text: "控河鱼塘月产", startSec: 5.53, endSec: 6.86, confidence: 0.97 },
      { text: "一百五十斤鲜鱼", startSec: 6.87, endSec: 8.32, confidence: 0.98 },
    ],
  });
  assert.equal(result.status, "aligned");
  assert.equal(result.boundarySec, 6.866666666666666);
  assert.equal(result.left.endSec, result.right.startSec);
  assert.equal(result.left.startSec, 5.53);
  assert.equal(result.right.endSec, 9.41);
});

test("caption splits never guess when words are reversed, ambiguous, or low-confidence", () => {
  const base = {
    leftText: "这样大家都知道",
    rightText: "自己的目标是谁了",
    recognitionStartSec: 42.43,
    recognitionEndSec: 44.83,
  };
  const reversed = alignCaptionSplitToWords({ ...base, words: [
    { text: base.rightText, startSec: 42.43, endSec: 43.4, confidence: 0.99 },
    { text: base.leftText, startSec: 43.4, endSec: 44.2, confidence: 0.99 },
  ] });
  assert.equal(reversed.status, "needs_manual");
  const lowConfidence = alignCaptionSplitToWords({ ...base, words: [
    { text: base.leftText, startSec: 42.43, endSec: 43.36, confidence: 0.72 },
    { text: base.rightText, startSec: 43.36, endSec: 44.3, confidence: 0.99 },
  ] });
  assert.equal(lowConfidence.status, "needs_manual");
  assert.equal(lowConfidence.reason, "LOW_WORD_CONFIDENCE");
});

test("caption validator rejects a split whose right cue is shortened before the original voice end", () => {
  const shared = {
    fontSize: 12, lineCount: 1, positionChanged: false, shadowEnabled: true,
    safeAreaContained: true, recognitionCueId: "recognition-shortened",
    recognitionStartSec: 0.4, recognitionEndSec: 2.9, alignmentVerified: true,
  };
  const issues = validateCaptionCues([
    { ...shared, index: 0, text: "米丽国肉食储备", startSec: 0.4, endSec: 1.73,
      speechStartSec: 0.4, speechEndSec: 1.73 },
    { ...shared, index: 1, text: "五百斤排第一", startSec: 1.73, endSec: 1.9,
      speechStartSec: 1.73, speechEndSec: 1.9 },
  ], "portrait");
  assert.ok(issues.some((issue) => issue.code === "SPLIT_RANGE_NOT_COVERED"));
});

test("caption coverage finds an omitted script line even when adjacent lines exist", () => {
  const missing = findMissingCaptionLines([
    "旁白：张煜和沈大小姐",
    "旁白：硬件制造第一",
    "旁白：可是温饱问题都没解决",
  ], [
    { index: 0, text: "张煜和沈大小姐", startSec: 0, endSec: 1 },
    { index: 1, text: "可是温饱问题都没解决", startSec: 2, endSec: 3 },
  ]);
  assert.deepEqual(missing, ["旁白：硬件制造第一"]);
});

test("caption validator rejects split cues shifted past recognition or speech boundaries", () => {
  const base = {
    text: "前半句",
    fontSize: 12,
    lineCount: 1,
    positionChanged: false,
    shadowEnabled: true,
    safeAreaContained: true,
    recognitionCueId: "recognition-1",
    recognitionStartSec: 1,
    recognitionEndSec: 3,
    alignmentVerified: true,
  };
  const issues = validateCaptionCues([
    { ...base, index: 0, startSec: 1, endSec: 2, speechStartSec: 1, speechEndSec: 1.8 },
    { ...base, index: 1, text: "后半句", startSec: 2.5, endSec: 3.4,
      speechStartSec: 2, speechEndSec: 3 },
  ], "portrait");
  const codes = new Set(issues.map((issue) => issue.code));
  assert.ok(codes.has("SPEECH_END_MISMATCH"));
  assert.ok(codes.has("SPEECH_START_MISMATCH"));
  assert.ok(codes.has("OUTSIDE_RECOGNITION_RANGE"));
  assert.ok(codes.has("SPLIT_TIMING_GAP"));
});

test("caption validator rejects portrait captions longer than the safe-area limit", () => {
  const issues = validateCaptionCues([{
    index: 0,
    text: "一二三四五六七八九十十一十二",
    startSec: 0,
    endSec: 2,
    fontSize: 12,
    lineCount: 1,
    positionChanged: false,
    shadowEnabled: true,
    safeAreaContained: false,
  }], "portrait");
  const codes = new Set(issues.map((issue) => issue.code));
  assert.ok(codes.has("SAFE_AREA_LENGTH"));
  assert.ok(codes.has("SAFE_AREA_OVERFLOW"));
});

test("persists Codex caption settings and jobs without an API model dependency", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-caption-db-"));
  const scripts = join(root, "剧本", "31-40");
  await mkdir(scripts, { recursive: true });
  const scriptPath = join(scripts, "EP31：结算.txt");
  await writeFile(scriptPath, "张煜：走", "utf8");
  const database = new DramaDatabase(join(root, "caption.sqlite"));
  const project = database.createProject("字幕测试", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const settings = database.updateCaptionSettings(project.id, { enabled: true, scriptRoot: join(root, "剧本") });
  assert.equal(settings.executionMode, "codex_desktop");
  assert.equal(settings.portraitFontSize, 12);
  assert.equal(resolveEpisodeScript(project, settings, 31), scriptPath);
  const job = database.createCaptionJob({ projectId: project.id, roughCutBatchId: null,
    episodeNumber: 31, draftName: "32-40", draftPath: "/drafts/32-40", scriptPath,
    orientation: "portrait" });
  database.updateCaptionJob(job.id, { status: "needs_manual", recognitionCueCount: 3,
    issueCount: 1, issues: [{ code: "TYPO", severity: "error", cueIndex: 1, message: "错别字" }] });
  const dashboard = database.dashboard();
  assert.equal(dashboard.captionSettings[0].enabled, true);
  assert.equal(dashboard.captionJobs[0].issues[0].code, "TYPO");
  database.close();
});

test("imports a manually ordered handoff episode through canonical non-overwriting hardlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-manual-handoff-"));
  const videoRoot = join(root, "videos");
  const episodeRoot = join(videoRoot, "31");
  await mkdir(episodeRoot, { recursive: true });
  const sourceA = join(episodeRoot, "31.mp4");
  const sourceB = join(episodeRoot, "视频 - 去字幕.mp4");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  for (const [path, color] of [[sourceA, "red"], [sourceB, "blue"]]) {
    await promisify(execFile)("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `color=c=${color}:s=180x320:r=30:d=1`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", path]);
  }
  const database = new DramaDatabase(join(root, "manual.sqlite"));
  const project = database.createProject("人工交接", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.updateProjectStorage(project.id, videoRoot);
  const result = await importManualEpisodeSources(database, {
    projectId: project.id, episodeNumber: 31,
    sources: [{ path: sourceA }, { path: sourceB, note: "人工字幕擦除版" }],
  });
  assert.equal(result.imported.length, 2);
  assert.equal(result.imported[0].outputPath, join(episodeRoot, "31-shot 01.mp4"));
  assert.equal(result.imported[1].outputPath, join(episodeRoot, "31-shot 02.mp4"));
  assert.equal((await stat(sourceA)).ino, (await stat(result.imported[0].outputPath)).ino);
  assert.equal(database.listTasks("WHERE e.number = ?", [31]).length, 2);
  const erasedJob = database.listSubtitleEraseJobs(project.id)
    .find((job) => job.taskId === result.imported[1].id);
  assert.equal(erasedJob?.status, "completed");
  assert.equal(erasedJob?.processedPath, result.imported[1].outputPath);
  database.close();
});

test("validates six skill-formatted breakdown shots and keeps each fixed header with its shot", () => {
  const block = (shot) => `${SHOT_BREAKDOWN_FIXED_HEADER}
场景36-1 shot ${String(shot).padStart(2, "0")} 竹林 日/外
【场景描述】竹林位于溪流下游，地面覆盖竹叶，坡口狭窄，午后自然光穿过竹冠，林下有蛇类危险源。
【出场人物】
张煜、沈酥月
【出场道具】
铁锹
【人物位置】
张煜在左侧，沈酥月在右侧。
故事分镜参考图：
【画面视觉基调】
真人电影质感，禁止卡通和动漫。
【光影】
日光从画面右上方照入。
【当前段情绪主色】
谨慎。
【剧本】
张煜：慢一点。
【15秒分秒运镜及切镜视频提示词】
00:00-00:03 【构图】中景；【镜头状态】固定镜头；【人物动作】张煜抬手；对白：“慢一点”；【光影】日光；音效：竹叶声。
00:03-00:07 【构图】近景；【镜头状态】固定镜头；【人物动作】沈酥月停步；对白：无；【光影】日光；音效：脚步声。
00:07-00:11 【构图】全景；【镜头状态】横向移镜；【人物动作】两人环顾；对白：无；【光影】日光；音效：风声。
00:11-00:15 【构图】特写；【镜头状态】轨道推近；【人物动作】铁锹停住；对白：无；【光影】日光；音效：金属声。`;
  const text = Array.from({ length: 6 }, (_, index) => block(index + 1)).join("\n\n");
  const shots = validateShotBreakdownDocument(text, 36, 6);
  assert.equal(shots.length, 6);
  assert.ok(shots.every((shot) => shot.sourceText.startsWith(SHOT_BREAKDOWN_FIXED_HEADER)));
  assert.equal(shots[0].sourceText.split(SHOT_BREAKDOWN_FIXED_HEADER).length - 1, 1);
});

test("validates Seedance 2.5 thirty-second breakdown timing and ordered interval fields", () => {
  const fixedVisualTone = "电影级品质，photorealistic，极具张力。画面中无文字、无字幕。细节丰富，清晰的脸部肌肤纹理和细微绒毛，8k，角色表情自然流畅，会有轻微肢体小动作牵引角色面部表情，强调角色情绪表达的丝滑感；角色动作有重力感和惯性，动作节奏张弛有度，快动作干脆利落，慢动作细腻舒缓；环境有微风、轻雾、空气颗粒与光影流动，电影级稳定器拍摄质感，强烈逆光与边缘轮廓光从角色身后勾勒发丝与肩膀，柔和补光照亮面部，侧逆光照亮半边脸另半边沉入阴影，极浅景深，大光圈背景虚化为柔和散乱的光斑，主体与背景边缘锐利分离，高光边缘带柔美溢出光晕，空气中弥漫轻微散射光尘，暖金高光冷青暗部，胶片颗粒感。保持真人电影质感。";
  const rows = Array.from({ length: 10 }, (_, index) => {
    const start = `00:${String(index * 3).padStart(2, "0")}`;
    const end = `00:${String((index + 1) * 3).padStart(2, "0")}`;
    const actions = [
      "张煜眉间收紧，看向溪流，将画面左侧那只右手从腰侧抬到胸前，掌心朝向沈酥月示意她停步",
      "张煜视线压向湿竹叶，左肩略向前沉，握住铁锹的指节收紧后停在腰侧",
      "张煜抬眼越过溪面看向下游出口，嘴角收住，身体重心压在画面左侧脚掌",
      "张煜侧耳辨认竹林深处的响动，眉尾下压，握锹的手停在胸腹之间",
      "张煜看回沈酥月，眼睑略收，空着的手掌朝下停在两人之间",
      "张煜转眼检查溪边石块，肩线放低，持锹手指沿木柄重新扣紧",
      "张煜视线回到竹林出口，眉心保持收紧，身体停在沈酥月前方半步的位置",
      "张煜低头确认溪边脚印，眼角向竹林出口收紧，右手把铁锹稳在身体右侧",
      "张煜抬眼看向沈酥月，嘴唇压紧，左肩朝下游方向转过小半步",
      "张煜盯住竹林深处晃动的叶片，下颌收紧，双脚在湿地上重新站稳",
    ];
    const scale = index ? "近景" : "中景";
    return `${start}-${end} ${scale}，固定拍摄。【构图】前景：；主体（位置）：张煜位于画面中央；背景：场景西侧溪流与竹干位于张煜身后；【镜头状态】${index ? "85mm镜头，近景，固定拍摄。" : "35mm镜头，中景，固定拍摄。"}；【人物动作】${actions[index]}；对白：${index % 2 === 0 ? "张煜：“慢一点。”" : "无。"}；【光影】环境光：主色调青灰，5600K天空漫射柔光从场景东侧上方覆盖林地，竹叶下阴影柔和，气氛特效：空气颗粒；主光：5600K日光经柔化后从场景东侧前上方照向张煜的左侧面颊、额头与上半身；辅光：5600K地面反射柔光从场景西侧前下方回填张煜的右侧面颊、下颌与颈部；轮廓光：5600K日光柔和逆侧光从场景东侧后上方照向张煜的后脑发丝、肩线与手臂外缘，形成轮廓光与发丝光；顶光：无独立顶光，由5600K天空上方漫射形成微弱垂直照度；音效：竹叶声。`;
  }).join("\n");
  const text = `${SHOT_BREAKDOWN_FIXED_HEADER}
场景36-1 shot 01 石屋 清晨/内
【场景描述】竹林位于溪流下游，地面覆盖竹叶，坡口狭窄，午后自然光穿过竹冠，林下保留清晰出口与溪流方向。
【出场人物】
张煜
【出场道具】
铁锹
【人物位置】
画面前景：湿竹叶。
画面中景：张煜站在溪边左侧，看向溪流，拿着铁锹。
画面后景：溪流与竹林出口。
故事分镜参考图：
【画面视觉基调】
${fixedVisualTone}
【当前段情绪主色】
谨慎、戒备、专注
【剧本】
张煜：慢一点。
△ 张煜沿溪岸快步检查湿泥里的新脚印，蹲下拨开两层竹叶，再抬头确认下游出口没有人影。
△ 他把铁锹从右腰侧移到胸前，沿水声方向走过三块湿石，每一步都先踩实再转移重心。
△ 一阵竹叶摩擦声从林地深处传来，张煜停步侧耳，绕过倒伏竹干查看被压弯的草茎。
△ 他示意沈酥月留在坡口，自己贴着溪岸前进，把沿途石块和可退回的路线逐一记住。
△ 张煜在岔路处发现半枚新鲜鞋印，俯身比对泥水方向，又回头确认沈酥月仍守住出口。
△ 溪流下游再次传来踩水声，他立刻压低身体，握紧铁锹，沿竹影移动到能看清来路的位置。
【30秒分秒运镜及切镜视频提示词】
${rows}`;
  const shots = validateShotBreakdownDocument(text, 36, 1, 30);
  assert.equal(shots.length, 1);
  assert.deepEqual(shots[0].scenes, ["石屋"]);
  const sparsePaddedShot = text.replace(/\n△ [\s\S]*?(?=\n【30秒分秒运镜及切镜视频提示词】)/, "");
  assert.throws(
    () => validateShotBreakdownDocument(sparsePaddedShot, 36, 1, 30),
    /禁止用空镜、凝视、慢推、重复反应或可并行动作假撑满/,
  );
  const oneLongInterval = text.replace(rows, rows.split("\n")[0].replace("00:00-00:03", "00:00-00:30"));
  assert.throws(
    () => validateShotBreakdownDocument(oneLongInterval, 36, 1, 30),
    /连续时间码|严格每3秒切镜/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace(/对白：张煜：“慢一点。”/g, "对白：无。"), 36, 1, 30),
    /禁止任何连续无台词时段超过10秒/,
  );
  assert.doesNotThrow(() => validateShotBreakdownDialogueFidelity("张煜：慢一点。", text, 36));
  assert.doesNotThrow(() => validateShotBreakdownDialogueFidelity(
    "人物：张煜\n画外声：传话婶子\n张煜：慢一点。",
    text,
    36,
  ));
  const splitDialogueRows = rows.split("\n").map((row, index) => row.replace(
    /对白：[^;；]*[;；]/,
    index === 0
      ? "对白：张煜：“先停一下。”；"
      : index === 1
        ? "对白：张煜：“然后再走。”；"
        : "对白：无；",
  )).join("\n");
  const splitDialogueText = text
    .replace("张煜：慢一点。", "张煜：先停一下。然后再走。")
    .replace(rows, splitDialogueRows);
  assert.doesNotThrow(() => validateShotBreakdownDialogueFidelity(
    "张煜：先停一下。然后再走。",
    splitDialogueText,
    36,
  ));
  assert.throws(
    () => validateShotBreakdownDialogueFidelity(
      "张煜：先停一下。然后再走。",
      splitDialogueText.replace(
        "对白：张煜：“然后再走。”",
        "对白：张煜：“继续走。”",
      ),
      36,
    ),
    /30秒时间轴对白.*绝对禁止删、漏、合并、改写或调序原台词/,
  );
  assert.throws(
    () => validateShotBreakdownDialogueFidelity("张煜：慢一点。\n沈酥月：马上走。", text, 36),
    /第2句台词.*绝对禁止删、漏、合并、改写或调序原台词/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace(fixedVisualTone, `${fixedVisualTone}禁止卡通和动漫。`), 36, 1, 30),
    /画面视觉基调.*逐字使用固定正文/,
  );
  const multiSceneText = text
    .replace(
      "【场景描述】竹林位于溪流下游，地面覆盖竹叶，坡口狭窄，午后自然光穿过竹冠，林下保留清晰出口与溪流方向。",
      "【场景描述】场景名称：石屋\n石屋内铺着石板地面，木门朝东，灶台与墙面固定在北侧。\n\n场景名称：竹林溪边\n竹林溪边覆盖湿竹叶，溪流沿坡脚穿过，林间出口朝向下游。",
    )
    .replace("00:15-00:18 近景，固定拍摄。【构图】", "00:15-00:18 场景切竹林溪边，近景，固定拍摄。【构图】");
  const multiSceneShots = validateShotBreakdownDocument(multiSceneText, 36, 1, 30);
  assert.deepEqual(multiSceneShots[0].scenes, ["石屋", "竹林溪边"]);
  assert.throws(
    () => validateShotBreakdownDocument(
      multiSceneText.replace("场景切竹林溪边，", ""),
      36,
      1,
      30,
    ),
    /换场区间必须点名目标场景/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(
      text.replace("00:15-00:18 近景，固定拍摄。【构图】", "00:15-00:18 场景切竹林溪边，近景，固定拍摄。【构图】"),
      36,
      1,
      30,
    ),
    /场景描述.*逐场分段/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("00:27-00:30", "00:28-00:30"), 36, 1, 30),
    /首尾连续|严格每3秒切镜/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("【当前段情绪主色】", "【光影】\n场级光位。\n【当前段情绪主色】"), 36, 1, 30),
    /删除【剧本】前的独立【光影】模块/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace(/；顶光：[^；]+；音效：/, "；音效："), 36, 1, 30),
    /环境光、主光、辅光、轮廓光、顶光/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("前景：；", "前景：无实物遮挡，开放前层让出人物动作；"), 36, 1, 30),
    /禁止解释型套话/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜站在溪边左侧，看向溪流，拿着铁锹。", "张煜站位明确，持物手与移动方向清晰。"), 36, 1, 30),
    /禁止不可视觉生成的总结语/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜位于画面中央", "张煜位于画面中央，占画面40%"), 36, 1, 30),
    /不得写占画比例或百分比/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜位于画面中央", "张煜位于画面中央，身体朝画面前方，视线看向当前动作目标"), 36, 1, 30),
    /视线目标必须点名具体人物、道具或画外方向/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("背景：场景西侧溪流与竹干位于张煜身后；", "背景：场景西侧溪流与竹干位于张煜身后；构图方式：三分法；第一视觉重心：张煜；"), 36, 1, 30),
    /禁止输出构图方式或第一视觉重心/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("【镜头状态】35mm镜头，中景，固定拍摄。", "【镜头状态】基态：轨道稳定器；视点与机位：观众侧关系视点；焦段与景深：40mm中等景深；运动：固定；停止画格：动作落点；焦点：张煜；"), 36, 1, 30),
    /禁止六项摄影分析模板与用途废话/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜眉间收紧，看向溪流，将画面左侧那只右手从腰侧抬到胸前，掌心朝向沈酥月示意她停步", "张煜目光坚定地抬手示意"), 36, 1, 30),
    /禁止抽象表情标签/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜眉间收紧，看向溪流，将画面左侧那只右手从腰侧抬到胸前，掌心朝向沈酥月示意她停步", "张煜把铁锹从画面左侧递向画面中央的沈酥月"), 36, 1, 30),
    /缺少与当前剧情刺激相连的表情/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜眉间收紧，看向溪流，将画面左侧那只右手从腰侧抬到胸前，掌心朝向沈酥月示意她停步", "张煜稳定呼吸与肩线，逐字对应台词，句末闭口"), 36, 1, 30),
    /禁止通用表演套话/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜眉间收紧，看向溪流，将画面左侧那只右手从腰侧抬到胸前，掌心朝向沈酥月示意她停步", "张煜先把目光落向当前刺激，眉间与下颌随判断收紧；沈酥月在同框中先出现可见反应，再完成原文规定的直接动作"), 36, 1, 30),
    /禁止通用表演套话/,
  );
  const sharedTemplate = "把视线转回溪流旁的铁锹，右手指节逐渐收紧后停在木柄中段";
  const variablePrefixTemplate = text
    .replace("张煜眉间收紧，看向溪流，将画面左侧那只右手从腰侧抬到胸前，掌心朝向沈酥月示意她停步", `张煜先听见水声，${sharedTemplate}`)
    .replace("张煜视线压向湿竹叶，左肩略向前沉，握住铁锹的指节收紧后停在腰侧", `张煜先看见竹叶晃动，${sharedTemplate}`)
    .replace("张煜抬眼越过溪面看向下游出口，嘴角收住，身体重心压在画面左侧脚掌", `张煜先察觉下游人影，${sharedTemplate}`);
  assert.throws(
    () => validateShotBreakdownDocument(variablePrefixTemplate, 36, 1, 30),
    /跨区间重复同一长片段/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("张煜眉间收紧，看向溪流，将画面左侧那只右手从腰侧抬到胸前，掌心朝向沈酥月示意她停步", "铁箭贯入目标腹侧，鲜血落在地面"), 36, 1, 30),
    /平台安全版动作提示含血液、身体穿刺/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("35mm镜头，中景，固定拍摄。", "中景，固定拍摄。"), 36, 1, 30),
    /具体毫米焦段/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("35mm镜头，中景，固定拍摄。", "35mm镜头，中景，轻微左移拍摄，沿潮线跟随人物。"), 36, 1, 30),
    /只写简短运镜/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace(rows, rows.replaceAll("发丝", "头部边缘").replaceAll("形成轮廓光与头部边缘光", "形成轮廓光")), 36, 1, 30),
    /轮廓光必须同时写明发丝光/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("主色调青灰，", ""), 36, 1, 30),
    /环境光必须写局部主色调或色值/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("竹叶下阴影柔和，", ""), 36, 1, 30),
    /环境光必须写阴影状态/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("气氛特效：空气颗粒", "空气颗粒"), 36, 1, 30),
    /环境光必须写可见的气氛特效关键词/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("将画面左侧那只右手从腰侧抬到胸前", "抬起右手"), 36, 1, 30),
    /同时写画面坐标与人物自身坐标|人物、道具或特效位移必须写明确起点与终点/,
  );
  assert.throws(
    () => validateShotBreakdownDocument(text.replace("照向张煜的左侧面颊、额头与上半身", "照向人物"), 36, 1, 30),
    /主光：必须点名目标角色/,
  );
  const copiedReverseBackground = text
    .replace("00:00-00:03 中景，固定拍摄。【构图】前景：；", "00:00-00:03 中景，固定拍摄。【构图】前景：张煜肩背虚化，镜头从张煜身后拍向沈酥月；")
    .replace("【镜头状态】35mm镜头，中景，固定拍摄。", "【镜头状态】35mm镜头，中景，过肩正打，固定拍摄。西侧背景不变。")
    .replace("00:03-00:06 近景，固定拍摄。【构图】前景：；", "00:03-00:06 近景，固定拍摄。【构图】前景：沈酥月肩背虚化，镜头从沈酥月身后拍向张煜；")
    .replace("【镜头状态】85mm镜头，近景，固定拍摄。", "【镜头状态】85mm镜头，近景，过肩反打，固定拍摄。西侧背景不变。");
  assert.throws(
    () => validateShotBreakdownDocument(copiedReverseBackground, 36, 1, 30),
    /正反打不能复制完全相同的背景/,
  );
});

test("storyboard prompt archiving reuses byte-identical files and versions only changed content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dramaflow-prompt-archive-"));
  const first = join(directory, "EP046-Seedance2.5-30秒拆镜提示词.txt");
  const second = join(directory, "EP046-Seedance2.5-30秒拆镜提示词-v02.txt");
  await writeFile(first, "same prompt", "utf8");
  assert.equal(nextArchivePath(directory, 46, 1, "30s", Buffer.from("same prompt")), first);
  assert.equal(nextArchivePath(directory, 46, 1, "30s", Buffer.from("changed prompt")), second);
  await writeFile(second, "changed prompt", "utf8");
  assert.equal(nextArchivePath(directory, 46, 2, "30s", Buffer.from("changed prompt")), second);
});

test("binds EP27 action roles to the correct images before background observers", () => {
  const shot = {
    id: "ep27-sh003",
    title: "场景27-2 shot 03 营地后方·悬崖边 夜/外",
    sourceText: `场景27-2 shot 03 营地后方·悬崖边 夜/外

【出场人物】
张煜、沈酥月、阿北、红毛国甲、樱花国乙

【出场道具】
燧石匕首、砍刀

【人物位置】
张煜在左侧，右手持砍刀；阿北从沈酥月身后勒住她，右手持燧石匕首；红毛国甲与樱花国乙藏在后景树丛观察。

△张煜追到崖边。阿北挟持沈酥月。
△红毛国甲和樱花国乙躲在树丛里，暂时未出现，只观察情况。

00:00.0-00:15.0 【人物位置】阿北位于右侧挟持沈酥月，张煜在左侧对峙；红毛国甲与樱花国乙仅藏在后景观察；【运镜】阿北收紧手臂，沈酥月抓住其前臂，张煜停步。`,
  };
  const reference = (kind, entityName) => ({
    id: `${kind}-${entityName}`,
    kind,
    entityName,
    imagePath: `/${entityName}.png`,
  });
  const ordered = orderStoryboardReferencesForShot(shot, [
    reference("character", "张煜"),
    reference("character", "樱花国乙"),
    reference("character", "沈酥月"),
    reference("character", "红毛国甲"),
    reference("character", "阿北"),
    reference("scene", "营地后方·悬崖边"),
    reference("prop", "燧石匕首"),
    reference("prop", "砍刀"),
  ]);
  assert.deepEqual(
    ordered.map((item) => item.entityName),
    [
      "张煜",
      "沈酥月",
      "阿北",
      "营地后方·悬崖边",
      "红毛国甲",
      "樱花国乙",
      "燧石匕首",
      "砍刀",
    ],
  );
  assert.equal(isBackgroundOnlyStoryboardCharacter(shot, "阿北"), false);
  assert.equal(
    isBackgroundOnlyStoryboardCharacter(shot, "红毛国甲"),
    true,
  );
  const prompt = buildStoryboardPrompt(shot, ordered);
  assert.match(prompt, /Image 3=人物：阿北/);
  assert.match(prompt, /Image 5=人物：红毛国甲/);
  assert.match(prompt, /Image 7=道具：燧石匕首/);
  assert.match(prompt, /Image 8=道具：砍刀/);
  assert.match(prompt, /^格1｜.*｜竖屏.*｜主语：.*｜关键画格：.*｜环境：/m);
  assert.doesNotMatch(prompt, /当前 shot 固定世界坐标账本/);
  assert.doesNotMatch(prompt, /原 15 秒 shot 全文/);
  assert.match(prompt, /no duplicated prop/);
  assert.equal((prompt.match(/^格\d+｜/gm) ?? []).length, 8);
  assert.ok(prompt.length < 8_000);
});

test("recovers a completed asset image after the local service restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-reconcile-"));
  const directory = join(root, "EP027", "assets", "scenes");
  await mkdir(directory, { recursive: true });
  const output = join(
    directory,
    "营地后方·悬崖边_generated_v01.png",
  );
  const png = Buffer.alloc(12 * 1024);
  Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]).copy(png, 0);
  png.writeUInt32BE(1664, 16);
  png.writeUInt32BE(936, 20);
  await writeFile(output, png);
  const recovered = findRecoverableAssetOutput(
    { rootPath: root },
    {
      episodeNumber: 27,
      kind: "scene",
      entityName: "营地后方·悬崖边",
    },
  );
  assert.equal(recovered, output);
});

test("locks panel 8 to panel 1 continuity across adjacent shots in the same scene", () => {
  const shots = [
    {
      id: "shot-1",
      shotNumber: 1,
      title: "场景1 shot 01 营地入口 夜/外",
      sourceText: "00:12-00:15 阿北右手举起火把，停在入口左侧。\n阿北：别动！",
      outputPath: "/storyboards/SH001.png",
    },
    {
      id: "shot-2",
      shotNumber: 2,
      title: "场景1 shot 02 营地入口 夜/外",
      sourceText: "00:00-00:03 阿北保持举火把，向右看。\n阿北：听我说完。",
      outputPath: null,
    },
    {
      id: "shot-3",
      shotNumber: 3,
      title: "场景1 shot 03 营地入口 夜/外",
      sourceText: "00:00-00:03 阿北放下火把。",
      outputPath: null,
    },
  ];
  const scenes = new Map(
    shots.map((shot) => [shot.id, ["营地入口"]]),
  );
  const continuity = buildStoryboardContinuityContext(
    shots[1],
    shots,
    scenes,
    new Map([["shot-1", "/storyboards/SH001.png"]]),
  );
  const reference = (kind, entityName, imagePath) => ({
    kind,
    entityName,
    imagePath,
  });
  const selection = selectStoryboardReferences(
    [
      reference("character", "阿北", "/阿北.png"),
      reference("character", "陈凯", "/陈凯.png"),
      reference("scene", "营地入口", "/营地入口.png"),
      reference("prop", "火把", "/火把.png"),
      reference("prop", "绳索", "/绳索.png"),
    ],
    5,
    1,
  );
  assert.equal(selection.references.length, 4);
  assert.equal(selection.omittedPropReferences.length, 1);
  assert.equal(selection.reservedSlotsGranted, 1);
  const prompt = buildStoryboardPrompt(
    shots[1],
    selection.references,
    selection.omittedPropReferences,
    continuity,
  );
  assert.match(prompt, /Image 5=上一 Shot 八宫格（SH001\.png），只读取第8格末态/);
  assert.match(prompt, /前接：格1继承 Image 5 第8格的站位、朝向、持物、服装状态与光线/);
  assert.match(prompt, /必须换景别、机位或主体，不复制上一格构图/);
  assert.match(prompt, /后接：格8停在当前 Shot 动作完成后的可接续末态/);
  assert.match(prompt, /不得提前执行下一 Shot 的“阿北放下火把”/);
  assert.doesNotMatch(prompt, /上一段原文/);
  assert.doesNotMatch(prompt, /下一段原文/);
  assert.doesNotMatch(prompt, /别动/);
  assert.ok(prompt.length < 8_000);
});

test("carries picked-up props and mutable character or scene state until the scene ends", () => {
  const shots = [
    {
      id: "carry-1",
      shotNumber: 1,
      title: "场景1 shot 01 营地入口 夜/外",
      sourceText:
        "00:06-00:10 阿北右手拿起火把。\n00:10-00:15 陈凯手臂受伤，衣服破损。",
      outputPath: "/storyboards/SH001.png",
    },
    {
      id: "carry-2",
      shotNumber: 2,
      title: "场景1 shot 02 营地入口 夜/外",
      sourceText: "00:00-00:15 两人沿围栏对话，没有放下任何东西。",
      outputPath: "/storyboards/SH002.png",
    },
    {
      id: "carry-3",
      shotNumber: 3,
      title: "场景1 shot 03 营地入口 夜/外",
      sourceText: "00:00-00:05 陈凯看向林间。",
      outputPath: null,
    },
  ];
  const continuity = buildStoryboardContinuityContext(
    shots[2],
    shots,
    new Map(shots.map((shot) => [shot.id, ["营地入口"]])),
    new Map([
      ["carry-1", "/storyboards/SH001.png"],
      ["carry-2", "/storyboards/SH002.png"],
    ]),
  );
  assert.deepEqual(
    continuity.sceneHistoryShots.map((shot) => shot.shotNumber),
    [1, 2],
  );
  assert.match(continuity.stateCueLines.join("\n"), /阿北右手拿起火把/);
  assert.match(continuity.stateCueLines.join("\n"), /陈凯手臂受伤，衣服破损/);
  const prompt = buildStoryboardPrompt(
    shots[2],
    [
      { kind: "character", entityName: "阿北", imagePath: "/阿北.png" },
      { kind: "character", entityName: "陈凯", imagePath: "/陈凯.png" },
      { kind: "scene", entityName: "营地入口", imagePath: "/营地入口.png" },
    ],
    [],
    continuity,
  );
  assert.match(prompt, /Image 4=上一 Shot 八宫格（SH002\.png），只读取第8格末态/);
  assert.match(prompt, /持续状态（以最近变化为准）：/);
  assert.match(prompt, /阿北右手拿起火把/);
  assert.match(prompt, /陈凯手臂受伤，衣服破损/);
  assert.doesNotMatch(prompt, /连续场景累计状态账本/);
  assert.doesNotMatch(prompt, /人物资产图只锁身份和基础服装/);
  assert.ok(prompt.length < 8_000);
});

test("keeps different areas of one camp visually linked without borrowing another camp", () => {
  const sceneSlot = (id, entityName, state, imagePath) => ({
    id,
    projectId: "project",
    episodeId: "episode",
    episodeNumber: 26,
    entityName,
    kind: "scene",
    state,
    imagePath,
    generationPromptPath: null,
    generationError: null,
    inheritedFromSlotId: null,
    inheritedFromEpisode: null,
    createdAt: "",
    updatedAt: "",
  });
  const target = sceneSlot(
    "target",
    "营地后方·悬崖边",
    "needs_generation",
    null,
  );
  const references = sceneContinuityReferences(target, [
    target,
    sceneSlot("entrance", "营地入口", "inherited", "/营地入口.png"),
    sceneSlot(
      "forest",
      "营地外围·林间",
      "generated",
      "/营地外围林间.png",
    ),
    sceneSlot(
      "other-camp",
      "海岛另一侧·陈凯临时营地",
      "uploaded",
      "/另一处营地.png",
    ),
  ]);
  assert.deepEqual(
    references.map((item) => item.entityName),
    ["营地入口", "营地外围·林间"],
  );

  const coastTarget = {
    ...sceneSlot("coast-target", "海边生产点", "needs_generation", null),
    episodeNumber: 48,
  };
  const coastReferences = sceneContinuityReferences(coastTarget, [
    coastTarget,
    {
      ...sceneSlot(
        "cave",
        "海滩半开放山洞",
        "generated",
        "/海滩山洞.png",
      ),
      episodeNumber: 47,
    },
    {
      ...sceneSlot(
        "future",
        "海边潮沟",
        "generated",
        "/未来潮沟.png",
      ),
      episodeNumber: 49,
    },
  ]);
  assert.deepEqual(
    coastReferences.map((item) => item.entityName),
    ["海滩半开放山洞"],
  );
});

test("front scene regeneration does not inherit its stale same-episode reverse view", () => {
  const scene = (id, entityName, imagePath) => ({
    id,
    projectId: "project",
    episodeId: "episode-62",
    episodeNumber: 62,
    entityName,
    kind: "scene",
    state: imagePath ? "generated" : "needs_generation",
    imagePath,
    generationPromptPath: null,
    generationError: null,
    inheritedFromSlotId: null,
    inheritedFromEpisode: null,
    createdAt: "",
    updatedAt: "",
  });
  const front = scene("front", "湾鳄海岸坡口", null);
  const reverse = scene("reverse", "湾鳄海岸坡口·反面", "/stale-reverse.png");
  const previous = {
    ...scene("previous", "湾鳄海岸与雨林高地", "/previous-layout.png"),
    episodeNumber: 61,
  };
  const references = sceneContinuityReferences(front, [front, reverse, previous]);
  assert.doesNotMatch(references.map((item) => item.imagePath).join("\n"), /stale-reverse/);
});

test("asset drain records a version-exhaustion incident instead of stranding the queue", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-asset-version-exhausted-"));
  const database = new DramaDatabase(join(root, "asset.sqlite"));
  const control = new ControlCenter(database);
  t.after(() => database.close());
  const project = database.createProject("版本耗尽", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(project.id, 1, parseStoryboardDocument(`场景1 shot 01 TestRoom 日/内
【出场人物】无
【出场道具】TestProp
【场景描述】TestProp rests on a table.`));
  const slot = database.listStoryboardAssetSlots(project.id, 1)
    .find((item) => item.kind === "prop" && item.entityName === "TestProp");
  assert.ok(slot);

  const generator = new CodexAssetGenerator(database, control);
  const realDrain = generator.drain.bind(generator);
  generator.drain = async () => {};
  assert.equal(generator.enqueue(project.id, 1, [slot.id], "codex"), 1);

  const queued = database.getStoryboardAssetSlot(slot.id);
  const assetRoot = dirname(dirname(queued.generationPromptPath));
  const outputDirectory = join(assetRoot, "props");
  await mkdir(outputDirectory, { recursive: true });
  for (let version = 1; version <= 999; version += 1) {
    await writeFile(
      join(outputDirectory, `TestProp_generated_v${String(version).padStart(2, "0")}.png`),
      "occupied",
    );
  }

  generator.drain = realDrain;
  await assert.doesNotReject(() => generator.drain());
  const failed = database.getStoryboardAssetSlot(slot.id);
  assert.equal(failed.state, "generation_failed");
  assert.match(failed.generationError, /生成版本号已用完/);
  assert.equal(generator.queue.length, 0);
  assert.equal(generator.running, false);
  const incident = control.listIncidents().find((item) => item.evidence.slotId === slot.id);
  assert.ok(incident);
  assert.equal(incident.stage, "project_asset_generation");
  assert.equal(incident.errorCode, "ASSET_LOCAL_VERSION_LIMIT");
  assert.equal(incident.category, "resource_limit");
  assert.deepEqual(
    control.listProgress("project_asset", `project-asset-slot:${slot.id}`, 10).map((item) => item.kind),
    ["failed", "started", "accepted"],
  );
});

test("an asset-scoped network quarantine leaves unrelated queued assets running", () => {
  const slot = (id, variantId) => ({
    id,
    projectId: "project",
    episodeId: null,
    episodeNumber: null,
    entityName: id,
    kind: "character",
    state: "generating",
    imagePath: null,
    generationPromptPath: null,
    generationError: null,
    generationProgress: 10,
    generationProvider: "codex",
    providerTaskId: null,
    projectAssetVariantId: variantId,
    boundProjectAssetVariantId: null,
    inheritedFromSlotId: null,
    inheritedFromEpisode: null,
    createdAt: "",
    updatedAt: "2026-08-26T00:00:00.000Z",
  });
  const failed = slot("failed", "variant-a");
  const sameAsset = slot("same-asset", "variant-a");
  const unrelated = slot("unrelated", "variant-b");
  const slots = new Map([failed, sameAsset, unrelated].map((item) => [item.id, item]));
  const database = {
    listStoryboardAssetSlots: () => [],
    getStoryboardAssetSlot: (id) => slots.get(id) ?? null,
    releaseStoryboardAssetReservations: () => [],
    updateStoryboardAssetSlot: (id, updates) => {
      const updated = { ...slots.get(id), ...updates };
      slots.set(id, updated);
      return updated;
    },
    setting: (_key, fallback) => fallback,
  };
  const progress = [];
  const control = {
    recordIncident: () => ({
      id: "incident",
      projectId: "project",
      assetId: "dramaflow:variant-a",
      errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT",
      category: "environment",
      evidence: { assetIds: ["dramaflow:variant-a"] },
      fingerprint: "1234567890abcdef",
      occurrenceCount: 3,
      quarantined: true,
      status: "awaiting_approval",
      lastSeenAt: "2026-08-26T00:00:00.000Z",
    }),
    addProgress: (entry) => progress.push(entry),
  };
  const generator = new CodexAssetGenerator(database, control);
  generator.queue.push(
    { slot: sameAsset, project: {}, provider: "codex" },
    { slot: unrelated, project: {}, provider: "codex" },
  );

  generator.recordAssetFailure(failed, "network timeout");

  assert.deepEqual(generator.queue.map((job) => job.slot.id), ["unrelated"]);
  assert.equal(slots.get("same-asset").state, "needs_generation");
  assert.equal(slots.get("unrelated").state, "generating");
  assert.equal(progress[0].metadata.quarantineScope, "asset");
  assert.match(progress[0].message, /仅相关资产已隔离/);
});

test("reverse scene uses only its ready same-episode front as the mandatory reference", () => {
  const scene = (id, entityName, episodeNumber, state, imagePath) => ({
    id,
    projectId: "project",
    episodeId: `episode-${episodeNumber}`,
    episodeNumber,
    entityName,
    kind: "scene",
    state,
    imagePath,
    generationPromptPath: null,
    generationError: null,
    inheritedFromSlotId: null,
    inheritedFromEpisode: null,
    createdAt: "",
    updatedAt: "",
  });
  const reverse = scene(
    "reverse",
    "营地·石屋外·反面",
    52,
    "needs_generation",
    null,
  );
  const exactFront = scene(
    "front",
    "营地·石屋外",
    52,
    "generated",
    "/exact-front.png",
  );
  const otherEpisodeFront = scene(
    "old-front",
    "营地·石屋外",
    51,
    "generated",
    "/old-front.png",
  );
  const relatedArea = scene(
    "related",
    "营地入口",
    52,
    "uploaded",
    "/related-area.png",
  );

  assert.deepEqual(
    sceneContinuityReferences(reverse, [
      reverse,
      relatedArea,
      otherEpisodeFront,
      exactFront,
    ]).map((item) => item.imagePath),
    ["/exact-front.png"],
  );
  assert.deepEqual(
    sceneContinuityReferences(reverse, [
      reverse,
      { ...exactFront, state: "needs_generation", imagePath: null },
    ]),
    [],
  );

  const prompt = buildAssetGenerationPrompt(reverse, [], [
    reverse,
    exactFront,
  ]);
  assert.match(prompt, /Image 1 必须且只能是本集同名正面场景图/);
  assert.match(prompt, /固定全部建筑/);
  assert.match(prompt, /成人眼高的水平正视视角/);
  assert.match(prompt, /水平转向约 180°/);
  assert.match(prompt, /无人物空镜/);
});

test("asset generator rejects an individual reverse scene before its front is ready", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-reverse-guard-"));
  const database = new DramaDatabase(join(root, "reverse-guard.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("反面依赖", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(
    project.id,
    63,
    parseStoryboardDocument(`场景63-1 shot 01 营地·石屋外 日/外
【场景描述】石屋与水车在同一片营地。`),
  );
  const reverse = database
    .listStoryboardAssetSlots(project.id, 63)
    .find((slot) => slot.entityName === "营地·石屋外·反面");
  assert.ok(reverse);

  const generator = new CodexAssetGenerator(database);
  assert.throws(
    () => generator.enqueue(project.id, 63, [reverse.id], "codex"),
    /必须先完成本集同名正面场景图/,
  );
  assert.equal(database.getStoryboardAssetSlot(reverse.id).state, "needs_generation");
});

test("generating one front scene automatically queues its reverse view after it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-reverse-auto-"));
  const database = new DramaDatabase(join(root, "reverse-auto.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("正反面自动生成", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(
    project.id,
    64,
    parseStoryboardDocument(`场景64-1 shot 01 溪边营地 日/外
【场景描述】石屋、水车和溪流组成同一个连续空间。`),
  );
  const slots = database.listStoryboardAssetSlots(project.id, 64);
  const front = slots.find((slot) => slot.entityName === "溪边营地");
  const reverse = slots.find((slot) => slot.entityName === "溪边营地·反面");
  assert.ok(front);
  assert.ok(reverse);

  const generator = new CodexAssetGenerator(database);
  // Verify queue construction without dispatching a paid image request.
  generator.drain = async () => {};
  const count = generator.enqueue(project.id, 64, [front.id], "codex");

  assert.equal(count, 2);
  assert.deepEqual(
    generator.queue.map((job) => job.slot.id),
    [front.id, reverse.id],
  );
  assert.equal(database.getStoryboardAssetSlot(front.id).state, "generating");
  assert.equal(database.getStoryboardAssetSlot(reverse.id).state, "generating");
});

test("splits one location into interior and exterior assets before adding reverse views", async (t) => {
  const rangedDaypartShot = parseStoryboardDocument(`场景55-1 shot 01 海边潮沟 下午至傍晚/外
【场景描述】潮水逐渐漫过礁石，天色由午后转为傍晚。`);
  assert.deepEqual(rangedDaypartShot[0].scenes, ["海边潮沟"]);

  const mixedShot = parseStoryboardDocument(`场景48-1 shot 01 海滩山洞 日/外
【场景描述】洞内阴凉区经洞口连接洞外海滩。`);
  assert.deepEqual(mixedShot[0].scenes, ["海滩山洞"]);

  const performedTransition = parseStoryboardDocument(`场景48-1 shot 01 海滩山洞 日/内外
【场景描述】洞内阴凉区经洞口连接洞外海滩。
【剧本】主角从洞内走出洞外。`);
  assert.deepEqual(performedTransition[0].scenes, [
    "海滩山洞·外部",
    "海滩山洞·内部",
  ]);

  const parsed = parseStoryboardDocument(`场景48-1 shot 01 海滩山洞 日/外
【场景描述】洞口朝向海滩。

场景48-2 shot 02 海滩山洞 日/内
【场景描述】洞内通道连接洞口。`);
  assert.deepEqual(parsed[0].scenes, ["海滩山洞·外部"]);
  assert.deepEqual(parsed[1].scenes, ["海滩山洞·内部"]);

  const root = await mkdtemp(join(tmpdir(), "dramaflow-scene-views-"));
  const database = new DramaDatabase(join(root, "scene-views.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("山洞内外景", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(project.id, 48, parsed);
  const sceneNames = database
    .listStoryboardAssetSlots(project.id, 48)
    .filter((slot) => slot.kind === "scene")
    .map((slot) => slot.entityName);
  assert.deepEqual(sceneNames, [
    "海滩山洞·内部",
    "海滩山洞·内部·反面",
    "海滩山洞·外部",
    "海滩山洞·外部·反面",
  ]);
  const exteriorFront = database
    .listStoryboardAssetSlots(project.id, 48)
    .find((slot) => slot.entityName === "海滩山洞·外部");
  database.updateStoryboardAssetSlot(exteriorFront.id, {
    state: "generated",
    imagePath: "/cave-exterior-front.png",
  });
  database.propagateStoryboardAssetToLaterEpisodes(exteriorFront.id);
  const exteriorReverse = database
    .listStoryboardAssetSlots(project.id, 48)
    .find((slot) => slot.entityName === "海滩山洞·外部·反面");
  assert.equal(exteriorReverse.state, "needs_generation");
  assert.equal(exteriorReverse.imagePath, null);

  database.importStoryboardDocument(project.id, 49, [parsed[0]]);
  const nextViews = database
    .listStoryboardAssetSlots(project.id, 49)
    .filter((slot) => slot.kind === "scene");
  assert.equal(
    nextViews.find((slot) => slot.entityName === "海滩山洞·外部").state,
    "inherited",
  );
  assert.equal(
    nextViews.find((slot) => slot.entityName === "海滩山洞·外部·反面").state,
    "needs_generation",
  );
});

test("does not spread one transitioned location's exterior cues to an interior hospital scene", () => {
  const parsed = parseStoryboardDocument(`场景66-2 shot 02 城市病房 凌晨/内
【场景描述】
场景名称：城市病房
凌晨病房保持低照度，床侧回放屏幕围出狭窄观看区。

场景名称：营地·石屋外
救援机灯掠过石坡与石屋，食物留在屋内。

场景名称：监控台
冷色大屏是室内主要光源。

【剧本】
△ 李英贤在城市病房查看平板。
·镜头切至场景“营地·石屋外”，两人回屋后又走到屋外。
·视线切至场景“监控台”。`);

  assert.deepEqual(parsed[0].scenes, [
    "城市病房",
    "营地·石屋外",
    "监控台",
  ]);
  assert.equal(parsed[0].scenes.includes("城市病房·外部"), false);
});

test("project visual style explicitly hard-locks character assets instead of inferring from story keywords", () => {
  const slot = {
    id: "modern-character",
    kind: "character",
    entityName: "李英贤",
  };
  const shot = {
    id: "modern-shot",
    episodeNumber: 66,
    shotNumber: 2,
    title: "场景66-2 shot 02 城市病房 凌晨/内",
    assetSlotIds: [slot.id],
    sourceText: `场景66-2 shot 02 城市病房 凌晨/内
【出场人物】李英贤
【出场道具】平板
【场景描述】城市病房内的屏幕和监控设备保持低照度。
【剧本】△李英贤在平板上查看节目直播回放。`,
  };
  const prompt = buildAssetGenerationPrompt(slot, [shot], [slot], {
    visualStyle: "modern",
    visualStyleNotes: "2026年中国沿海写实短剧",
  });
  assert.match(prompt, /【项目视觉风格硬锁】/);
  assert.match(prompt, /选择：现代现实/);
  assert.match(prompt, /现代成衣、职业装或功能服/);
  assert.match(prompt, /项目补充说明（优先执行）：2026年中国沿海写实短剧/);
  assert.match(prompt, /禁止根据剧情关键词改判成另一时代或类型/);

  const retryPrompt = buildModerationSafeAssetPrompt(slot, prompt);
  assert.match(retryPrompt, /选择：现代现实/);
  assert.match(retryPrompt, /2026年中国沿海写实短剧/);
  assert.match(retryPrompt, /wrong era, wrong project style/);
});

test("Tang and sci-fi project profiles constrain character scene and prop prompts consistently", () => {
  const baseSlot = { id: "style-slot", entityName: "测试资产" };
  const tangCharacter = buildAssetGenerationPrompt({ ...baseSlot, kind: "character" }, [], [], { visualStyle: "tang", visualStyleNotes: "盛唐长安，平民日常" });
  const tangScene = buildAssetGenerationPrompt({ ...baseSlot, kind: "scene" }, [], [], { visualStyle: "tang", visualStyleNotes: "盛唐长安，平民日常" });
  const sciFiProp = buildAssetGenerationPrompt({ ...baseSlot, kind: "prop" }, [], [], { visualStyle: "sci_fi", visualStyleNotes: "近地轨道维修站" });
  assert.match(tangCharacter, /襦、裙、袍、裤/);
  assert.match(tangCharacter, /盛唐长安，平民日常/);
  assert.match(tangScene, /唐代木构、柱网、屋面/);
  assert.match(sciFiProp, /供能、散热、重量、握持、维护/);
  assert.match(sciFiProp, /近地轨道维修站/);
});

test("animals are extracted into their own asset kind and never receive a human character prompt", () => {
  const [shot] = parseStoryboardDocument(`场景70-1 shot 01 林地 日/外
【出场人物】张煜、阿花、湾鳄首领
【出场道具】无
【场景描述】林地边缘。
【剧本】△张煜看向小雪豹阿花与湾鳄首领。`);
  assert.deepEqual(shot.characters, ["张煜"]);
  assert.deepEqual(shot.animals, ["阿花", "湾鳄首领"]);
  const slot = { id: "animal-slot", kind: "animal", entityName: "阿花" };
  const prompt = buildAssetGenerationPrompt(slot, [{ ...shot, id: "animal-shot", episodeNumber: 70, assetSlotIds: [slot.id] }], [slot], { visualStyle: "modern", visualStyleNotes: "" });
  assert.match(prompt, /为动物“阿花”/);
  assert.match(prompt, /阿花是小雪豹/);
  assert.match(prompt, /禁止真人脸、人类躯干、直立人形/);
  assert.doesNotMatch(prompt, /人物资产设定板/);
});

test("voice-over annotations reuse a real character asset but synthetic audio speakers create no asset", async (t) => {
  const [shot] = parseStoryboardDocument(`场景6-1 shot 01 四季山营地 夜/外
【出场人物】沈酥月（画外音）、节目组广播（画外音）、系统播报（V.O.）
【出场道具】无人机
【场景描述】营地上空的无人机亮起指示灯。
【人物位置】沈酥月在帐篷左侧；节目组广播在画面右侧并张嘴播报。
【剧本】节目组广播：安保正在抵达。`);
  assert.deepEqual(shot.characters, ["沈酥月"]);
  assert.equal(storyboardEntityIsNonVisualVoice("节目组广播"), true);
  assert.equal(storyboardEntityIsNonVisualVoice("系统播报"), true);
  assert.equal(storyboardEntityIsNonVisualVoice("广播员"), false);
  const prompt = buildCharacterStagingGenerationPrompt(shot, []);
  assert.match(prompt, /仅声音实体：节目组广播、系统播报/);
  assert.match(prompt, /实际出场角色必须同时完整入画并可辨认：沈酥月/);
  assert.doesNotMatch(prompt, /节目组广播在画面右侧/);

  const root = await mkdtemp(join(tmpdir(), "dramaflow-audio-only-speaker-"));
  const database = new DramaDatabase(join(root, "audio-only.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("仅声音实体", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.importStoryboardDocument(project.id, 6, [shot]);
  const characterSlots = database.listStoryboardAssetSlots(project.id, 6)
    .filter((slot) => slot.kind === "character");
  assert.ok(characterSlots.some((slot) => slot.entityName.startsWith("沈酥月")));
  assert.equal(
    characterSlots.some((slot) =>
      [slot.entityName, slot.canonicalEntityName].some((name) =>
        name === "节目组广播" || name === "系统播报")),
    false,
  );
});

test("rejects a shot title that merges unrelated physical locations with a slash", () => {
  const text = `${SHOT_BREAKDOWN_FIXED_HEADER}
场景63-3 shot 01 欧国古堡书房/海边沙滩 夜/内外`;
  assert.throws(
    () => validateShotBreakdownDocument(text, 63, 1),
    /不能用斜杠合并不同物理地点/,
  );
});

test("reuses prop aliases but derives evolving scenes from the previous layout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-asset-lineage-"));
  const database = new DramaDatabase(join(root, "asset-lineage.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("资产谱系", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });

  database.importStoryboardDocument(
    project.id,
    1,
    parseStoryboardDocument(`场景1-1 shot 01 海边生产点 日/外
【场景描述】海边生产点以泥槽和警戒线为固定结构。
【出场道具】水瓶`),
  );
  const episode1 = database.listStoryboardAssetSlots(project.id, 1);
  const firstScene = episode1.find(
    (slot) => slot.kind === "scene" && slot.entityName === "海边生产点",
  );
  const firstProp = episode1.find(
    (slot) => slot.kind === "prop" && slot.entityName === "水瓶",
  );
  database.updateStoryboardAssetSlot(firstScene.id, {
    state: "generated",
    imagePath: "/scene-v1.png",
  });
  database.updateStoryboardAssetSlot(firstProp.id, {
    state: "generated",
    imagePath: "/water-bottle.png",
  });

  database.importStoryboardDocument(
    project.id,
    2,
    parseStoryboardDocument(`场景2-1 shot 01 海边生产点 日/外
【场景描述】海边生产点保留泥槽和警戒线，新增木架与蒸馏锅。
【出场道具】空水瓶`),
  );
  const episode2 = database.listStoryboardAssetSlots(project.id, 2);
  const evolvedScene = episode2.find(
    (slot) => slot.kind === "scene" && slot.entityName === "海边生产点",
  );
  const aliasedProp = episode2.find(
    (slot) => slot.kind === "prop" && slot.entityName === "水瓶",
  );
  assert.equal(evolvedScene.state, "needs_generation");
  assert.equal(evolvedScene.imagePath, null);
  assert.equal(aliasedProp.state, "inherited");
  assert.equal(aliasedProp.imagePath, "/water-bottle.png");

  const sceneReferenceNames = sceneContinuityReferences(
    evolvedScene,
    database.listStoryboardAssetSlots(project.id),
  ).map((slot) => slot.entityName);
  assert.equal(sceneReferenceNames[0], "海边生产点");

  database.updateStoryboardAssetSlot(evolvedScene.id, {
    state: "generated",
    imagePath: "/scene-v2.png",
  });
  database.importStoryboardDocument(
    project.id,
    3,
    parseStoryboardDocument(`场景3-1 shot 01 海边生产点 日/外
【场景描述】海边生产点保留泥槽、警戒线、木架与蒸馏锅。
【出场道具】水瓶`),
  );
  const inheritedScene = database
    .listStoryboardAssetSlots(project.id, 3)
    .find((slot) => slot.kind === "scene" && slot.entityName === "海边生产点");
  assert.equal(inheritedScene.state, "inherited");
  assert.equal(inheritedScene.imagePath, "/scene-v2.png");
});

test("reserves a generating asset across later episodes and preserves a manual override", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-pending-asset-inheritance-"));
  const database = new DramaDatabase(join(root, "pending-asset-inheritance.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("荒岛第二季资产预占", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const shot = (episode) => parseStoryboardDocument(`场景${episode}-1 shot 01 四季山营地 日/外
【场景描述】四季山营地保持相同石屋、围栏和地面结构。
【出场道具】盐碗`);

  database.importStoryboardDocument(project.id, 6, shot(6));
  const source = database.listStoryboardAssetSlots(project.id, 6).find(
    (slot) => slot.kind === "prop" && slot.entityName === "盐碗",
  );
  database.updateStoryboardAssetSlot(source.id, {
    state: "generating",
    generationProvider: "grsai",
    generationProgress: 17,
  });

  database.importStoryboardDocument(project.id, 7, shot(7));
  database.importStoryboardDocument(project.id, 8, shot(8));
  const episode7 = database.listStoryboardAssetSlots(project.id, 7).find(
    (slot) => slot.kind === "prop" && slot.entityName === "盐碗",
  );
  const episode8 = database.listStoryboardAssetSlots(project.id, 8).find(
    (slot) => slot.kind === "prop" && slot.entityName === "盐碗",
  );
  assert.equal(episode7.state, "generating");
  assert.equal(episode7.imagePath, null);
  assert.equal(episode7.inheritedFromSlotId, source.id);
  assert.equal(episode7.inheritedFromEpisode, 6);
  assert.match(episode7.generationError, /等待 EP006/);
  assert.equal(episode8.state, "generating");
  assert.equal(episode8.inheritedFromSlotId, source.id);

  const manualImage = join(root, "episode-7-salt-bowl.png");
  await writeFile(manualImage, "manual-override");
  database.updateStoryboardAssetSlot(episode7.id, {
    state: "uploaded",
    imagePath: manualImage,
    generationError: null,
    generationProvider: null,
    generationProgress: 0,
    inheritedFromSlotId: null,
  });
  const sourceImage = join(root, "episode-6-salt-bowl.png");
  await writeFile(sourceImage, "generated-source");
  database.updateStoryboardAssetSlot(source.id, {
    state: "generated",
    imagePath: sourceImage,
    generationError: null,
    generationProgress: 100,
  });
  database.propagateStoryboardAssetToLaterEpisodes(source.id);

  const preservedEpisode7 = database.getStoryboardAssetSlot(episode7.id);
  const inheritedEpisode8 = database.getStoryboardAssetSlot(episode8.id);
  assert.equal(preservedEpisode7.state, "uploaded");
  assert.equal(preservedEpisode7.imagePath, manualImage);
  assert.equal(inheritedEpisode8.state, "inherited");
  assert.equal(inheritedEpisode8.inheritedFromEpisode, 7);
  assert.equal(await readFile(inheritedEpisode8.imagePath, "utf8"), "manual-override");
});

test("scene inheritance ignores other locations in a multi-scene shot and materializes a local episode copy", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-scene-scope-"));
  const database = new DramaDatabase(join(root, "scene-scope.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("场景证据隔离", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const sourceImage = join(root, "camp.png");
  await writeFile(sourceImage, "scene-image");

  database.importStoryboardDocument(
    project.id,
    1,
    parseStoryboardDocument(`场景1-1 shot 01 溪边营地 日/外
【场景描述】
场景名称：溪边营地
溪边营地沿石屋、灶边与营地出口展开。
场景名称：监控台
监控台有操作台和直播大屏。`),
  );
  const sourceSlot = database.listStoryboardAssetSlots(project.id, 1).find(
    (slot) => slot.kind === "scene" && slot.entityName === "溪边营地",
  );
  database.updateStoryboardAssetSlot(sourceSlot.id, {
    state: "generated",
    imagePath: sourceImage,
  });

  database.importStoryboardDocument(
    project.id,
    2,
    parseStoryboardDocument(`场景2-1 shot 01 溪边营地 日/外
【场景描述】
场景名称：溪边营地
溪边营地沿石屋、灶边与营地出口展开。
场景名称：石头山生产点
石头山生产点新增水车、砖窑、炼铁炉和绞盘。`),
  );
  const inherited = database.listStoryboardAssetSlots(project.id, 2).find(
    (slot) => slot.kind === "scene" && slot.entityName === "溪边营地",
  );
  assert.equal(inherited.state, "inherited");
  assert.notEqual(inherited.imagePath, sourceImage);
  assert.match(inherited.imagePath, /EP002\/assets\/scenes\/溪边营地_reference\.png$/);
  await stat(inherited.imagePath);

  await writeFile(sourceImage, "updated-scene-image");
  database.propagateStoryboardAssetToLaterEpisodes(sourceSlot.id);
  assert.equal(await readFile(inherited.imagePath, "utf8"), "updated-scene-image");
});

test("scene aliases normalize stale reference suffixes, repeated sides, and safe word-order variants", () => {
  assert.equal(
    assetNamesEquivalent("scene", "密林·兽道 @S005_雨林_参考图", "密林·兽道"),
    true,
  );
  assert.equal(
    assetNamesEquivalent("scene", "石屋·内部·内部", "石屋·内部"),
    true,
  );
  assert.equal(
    assetNamesEquivalent("scene", "营地溪边", "溪边营地"),
    true,
  );
  assert.equal(
    assetNamesEquivalent("scene", "石屋·内部", "石屋·外部"),
    false,
  );
});

test("fills both platform slots, downloads, and keeps versions isolated", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-test-"));
  const database = new DramaDatabase(join(root, "test.sqlite"));
  database.setSetting("simulationMode", true);
  const project = database.createProject("两集验收", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  for (let episode = 1; episode <= 2; episode += 1) {
    for (let shot = 1; shot <= 5; shot += 1) {
      const asset = join(root, `E${episode}S${shot}.png`);
      await writeFile(asset, "reference");
      database.createTask({
        projectId: project.id,
        episodeNumber: episode,
        shotNumber: shot,
        prompt: `episode ${episode} shot ${shot}`,
        platform: shot % 2 ? "jimeng" : "xiaoyunque",
        primaryReference: asset,
      });
    }
  }
  const adapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 1, 1)],
    ["xiaoyunque", new MockPlatformAdapter("xiaoyunque", () => 1, 1)],
  ]);
  const scheduler = new Scheduler(database, (platform) => adapters.get(platform));
  const app = await buildApp({
    database,
    scheduler,
    adapter: (platform) => adapters.get(platform),
  });
  t.after(async () => {
    scheduler.stop();
    await app.close();
    database.close();
  });

  const batch = database.createBatch(project.id, "验收批次");
  database.setBatchStatus(batch.id, "running");
  for (let index = 0; index < 16; index += 1) {
    await scheduler.tick();
    await new Promise((resolve) => setTimeout(resolve, 4));
  }

  const tasks = database.listTasks("WHERE t.project_id = ?", [project.id]);
  assert.equal(tasks.length, 10);
  assert.equal(
    tasks.filter((task) => task.status === "awaiting_review").length,
    10,
  );
  assert.equal(new Set(tasks.map((task) => task.outputPath)).size, 10);
  assert.equal(database.getBatch(batch.id).status, "completed");

  const rejected = database.createNextVersion(tasks[0].id);
  assert.equal(rejected.version, 2);
  assert.equal(rejected.status, "ready");
});

test("a terminal generation failure pauses its batch instead of reporting completion", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-failed-batch-"));
  const database = new DramaDatabase(join(root, "test.sqlite"));
  database.setSetting("simulationMode", true);
  const project = database.createProject("失败批次", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const reference = join(root, "reference.png");
  await writeFile(reference, "reference");
  const task = database.createTask({
    projectId: project.id,
    episodeNumber: 1,
    shotNumber: 1,
    prompt: "upload timeout",
    platform: "jimeng",
    primaryReference: reference,
  });
  database.updateTask(task.id, {
    status: "failed",
    assignedPlatform: "jimeng",
    errorCode: "NETWORK",
    errorMessage: "upload phase, no file upload",
  });
  const batch = database.createBatch(project.id, "失败批次", [task.id]);
  database.setBatchStatus(batch.id, "running");
  const adapter = new MockPlatformAdapter("jimeng", () => 1, 1);
  const scheduler = new Scheduler(database, () => adapter);
  t.after(() => {
    scheduler.stop();
    database.close();
  });

  await scheduler.tick();
  assert.equal(database.getBatch(batch.id).status, "paused");
});

test("archives videos by numeric episode and increments duplicate shot names", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-archive-"));
  const outputRoot = join(root, "原始素材");
  const project = {
    id: "archive-project",
    name: "我定居荒岛不回去了",
    rootPath: join(root, "project"),
    videoOutputRoot: outputRoot,
    jimengCanvasUrl: "",
    xiaoyunqueCanvasUrl: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const task = {
    episodeNumber: 27,
    shotNumber: 1,
    version: 1,
  };
  const first = outputPathFor(project, task, "jimeng");
  assert.equal(first, join(outputRoot, "27", "27-shot 01.mp4"));
  await writeFile(first, "first");
  const second = outputPathFor(project, task, "xiaoyunque");
  assert.equal(second, join(outputRoot, "27", "27-shot 01.1.mp4"));
  await writeFile(second, "second");
  assert.equal(
    outputPathFor(project, task, "jimeng"),
    join(outputRoot, "27", "27-shot 01.2.mp4"),
  );
});

test("local API exposes dashboard and blocks malformed tasks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-api-"));
  const database = new DramaDatabase(join(root, "api.sqlite"));
  const adapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 1, 1)],
    ["xiaoyunque", new MockPlatformAdapter("xiaoyunque", () => 1, 1)],
  ]);
  let realLoginOpened = 0;
  let openedProjectId = null;
  let openedXiaoyunqueAccountId = null;
  let assetGenerationRequest = null;
  let assetPreflightError = null;
  let assetEnqueueCalls = 0;
  const loginAdapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 1, 1)],
    ["xiaoyunque", new MockPlatformAdapter("xiaoyunque", () => 1, 1)],
  ]);
  loginAdapters.get("jimeng").openLogin = async (projectId) => {
    realLoginOpened += 1;
    openedProjectId = projectId;
  };
  loginAdapters.get("xiaoyunque").openLogin = async (
    projectId,
    accountId,
  ) => {
    openedProjectId = projectId;
    openedXiaoyunqueAccountId = accountId;
  };
  const scheduler = new Scheduler(database, (platform) => adapters.get(platform));
  const app = await buildApp({
    database,
    scheduler,
    adapter: (platform) => adapters.get(platform),
    loginAdapter: (platform) => loginAdapters.get(platform),
    assetGenerator: {
      preflight() {
        if (assetPreflightError) throw assetPreflightError;
      },
      preflightProjectAssets() {
        if (assetPreflightError) throw assetPreflightError;
      },
      enqueue(projectId, episodeNumber, slotIds) {
        assetEnqueueCalls += 1;
        assetGenerationRequest = { projectId, episodeNumber, slotIds };
        return 2;
      },
      enqueueProjectAssets(projectId, slotIds) {
        assetGenerationRequest = { projectId, episodeNumber: null, slotIds };
        return slotIds?.length ?? 0;
      },
    },
  });
  t.after(async () => {
    scheduler.stop();
    await app.close();
    database.close();
  });

  const health = await app.inject({ method: "GET", url: "/health" });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().service, "DramaFlow Core");

  const invalid = await app.inject({
    method: "POST",
    url: "/api/tasks",
    payload: { prompt: "" },
  });
  assert.equal(invalid.statusCode, 400);

  const preflight = await app.inject({
    method: "OPTIONS",
    url: "/api/settings",
    headers: {
      origin: "http://localhost:3000",
      "access-control-request-method": "PATCH",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.statusCode, 204);
  assert.match(
    preflight.headers["access-control-allow-methods"],
    /PATCH/,
  );

  const settings = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: {
      simulationMode: true,
      jimengCanvasUrl:
        "https://jimeng.jianying.com/ai-tool/canvas/example",
    },
  });
  assert.equal(settings.statusCode, 200);
  assert.equal(settings.json().simulationMode, true);
  assert.match(settings.json().jimengCanvasUrl, /jimeng\.jianying\.com/);

  const canvasProject = database.createProject(
    "固定画布项目",
    join(root, "canvas-project"),
  );
  ensureFixtureDirectory(canvasProject.rootPath, { recursive: true });
  const rejectedEmptyProjectAssetSelection = await app.inject({
    method: "POST",
    url: `/api/projects/${canvasProject.id}/development-assets/generate`,
    payload: { variantIds: [] },
  });
  assert.equal(rejectedEmptyProjectAssetSelection.statusCode, 400);
  const canvases = await app.inject({
    method: "PATCH",
    url: `/api/projects/${canvasProject.id}/canvases`,
    payload: {
      jimengCanvasUrl:
        "https://jimeng.jianying.com/ai-tool/canvas/project-a",
      xiaoyunqueCanvasUrl:
        "https://xyq.jianying.com/canvas/project-a",
      xiaoyunqueCanvasUrl2:
        "https://xyq.jianying.com/canvas/project-b",
    },
  });
  assert.equal(canvases.statusCode, 200);
  assert.match(canvases.json().jimengCanvasUrl, /project-a/);
  assert.match(canvases.json().xiaoyunqueCanvasUrl, /project-a/);
  assert.match(canvases.json().xiaoyunqueCanvasUrl2, /project-b/);


  const login = await app.inject({
    method: "POST",
    url: `/api/platforms/jimeng/login?projectId=${canvasProject.id}`,
  });
  assert.equal(login.statusCode, 200);
  assert.equal(realLoginOpened, 1);
  assert.equal(openedProjectId, canvasProject.id);

  const secondAccountLogin = await app.inject({
    method: "POST",
    url: `/api/platforms/xiaoyunque/login?projectId=${canvasProject.id}&xiaoyunqueAccountId=account2`,
  });
  assert.equal(secondAccountLogin.statusCode, 200);
  assert.equal(openedProjectId, canvasProject.id);
  assert.equal(openedXiaoyunqueAccountId, "account2");

  const approvedBatchPath = join(root, "approved-ep027-028.json");
  const approvedBatchText = JSON.stringify({ data: { scripts: [{ episode: 27 }, { episode: 28 }] } });
  const approvedEpisode27Path = join(root, "EP027.txt");
  const approvedEpisode28Path = join(root, "EP028.txt");
  const approvedEpisode27Text = "第27集\n张煜：慢一点。";
  const approvedEpisode28Text = "第28集\n沈酥月：我们走。";
  await writeFile(approvedBatchPath, approvedBatchText, "utf8");
  await writeFile(approvedEpisode27Path, approvedEpisode27Text, "utf8");
  await writeFile(approvedEpisode28Path, approvedEpisode28Text, "utf8");
  const approvedBatch = database.createWritingArtifact({
    projectId: canvasProject.id,
    kind: "episode_batch",
    scopeKey: "EP027-028",
    path: approvedBatchPath,
    checksum: digest(approvedBatchText),
    metadata: {
      episodeNumbers: [27, 28],
      textFiles: [
        { path: approvedEpisode27Path, sha256: digest(approvedEpisode27Text) },
        { path: approvedEpisode28Path, sha256: digest(approvedEpisode28Text) },
      ],
    },
  });
  database.upsertEpisodeWritingState(canvasProject.id, 27, {
    status: "approved",
    approvedArtifactId: approvedBatch.id,
  });
  database.upsertEpisodeWritingState(canvasProject.id, 28, {
    status: "approved",
    approvedArtifactId: approvedBatch.id,
  });
  database.promoteWritingArtifact(approvedBatch.id);
  const storyboard27 = `场景57-1 shot 01 码头 日/外
【场景描述】海边码头。
【出场人物】张煜
【出场道具】旧地图
【剧本】张煜：慢一点。`;
  const storyboard28 = `场景58-1 shot 01 码头 日/外
【场景描述】海边码头。
【出场人物】沈酥月
【出场道具】绳索
【剧本】沈酥月：我们走。`;
  const storyboardBoundary = `----dramaflow-storyboard-batch-${Date.now()}`;
  const storyboardMultipart = Buffer.from(
    `--${storyboardBoundary}\r\nContent-Disposition: form-data; name="episodeNumbers"\r\n\r\n[27,28]\r\n` +
    `--${storyboardBoundary}\r\nContent-Disposition: form-data; name="files"; filename="EP027-拆镜提示词.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${storyboard27}\r\n` +
    `--${storyboardBoundary}\r\nContent-Disposition: form-data; name="files"; filename="EP028-拆镜提示词.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${storyboard28}\r\n` +
    `--${storyboardBoundary}--\r\n`,
    "utf8",
  );
  const verifiedBatchImport = await app.inject({
    method: "POST",
    url: `/api/storyboards/import-batch?projectId=${canvasProject.id}`,
    headers: { "content-type": `multipart/form-data; boundary=${storyboardBoundary}` },
    payload: storyboardMultipart,
  });
  assert.equal(verifiedBatchImport.statusCode, 200, verifiedBatchImport.body);
  assert.equal(verifiedBatchImport.json().importedCount, 2);
  assert.equal(verifiedBatchImport.json().failedCount, 0);
  assert.match(verifiedBatchImport.json().visibleBreakdownArtifactId, /^[0-9a-f-]{36}$/);
  const visibleBreakdown = database.getWritingArtifact(verifiedBatchImport.json().visibleBreakdownArtifactId);
  assert.equal(visibleBreakdown.kind, "shot_breakdown");
  assert.deepEqual(visibleBreakdown.metadata.episodeNumbers, [27, 28]);
  const importedVersions = verifiedBatchImport.json().results;
  assert.deepEqual(importedVersions.map((item) => item.replacedCurrent), [true, true]);
  assert.deepEqual(importedVersions.map((item) => item.displayVersion), [null, null]);
  assert.equal(database.storyboardLineageCheck(canvasProject.id, 27, importedVersions[0].scopeId).valid, true);
  assert.equal(database.storyboardLineageCheck(canvasProject.id, 28, importedVersions[1].scopeId).valid, true);
  assert.equal(database.listStoryboardShots(canvasProject.id, 27).length, 1);
  assert.match(
    database.listStoryboardShots(canvasProject.id, 27, importedVersions[0].scopeId)[0].title,
    /^场景27-1 shot 01/,
  );
  assert.equal(database.listStoryboardAssetSlots(canvasProject.id, 27, importedVersions[0].scopeId).some((slot) => slot.entityName === "张煜"), true);
  assert.equal(database.listStoryboardAssetSlots(canvasProject.id, 28, importedVersions[1].scopeId).some((slot) => slot.entityName === "绳索"), true);

  const reimportBoundary = `----dramaflow-storyboard-reimport-${Date.now()}`;
  const reimport = await app.inject({
    method: "POST",
    url: `/api/storyboards/import-batch?projectId=${canvasProject.id}`,
    headers: { "content-type": `multipart/form-data; boundary=${reimportBoundary}` },
    payload: Buffer.from(
      `--${reimportBoundary}\r\nContent-Disposition: form-data; name="episodeNumbers"\r\n\r\n[27]\r\n` +
      `--${reimportBoundary}\r\nContent-Disposition: form-data; name="files"; filename="EP057-新版.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${storyboard27}\r\n` +
      `--${reimportBoundary}--\r\n`,
      "utf8",
    ),
  });
  assert.equal(reimport.statusCode, 200, reimport.body);
  assert.equal(reimport.json().results[0].displayVersion, null);
  assert.equal(reimport.json().results[0].scopeId, importedVersions[0].scopeId);
  assert.equal(database.listStoryboardShots(canvasProject.id, 27, importedVersions[0].scopeId).length, 1);
  assert.equal(database.listStoryboardScopes(canvasProject.id, 27).filter((scope) => scope.status !== "archived").length, 1);

  database.importStoryboardDocument(
    canvasProject.id,
    26,
    parseStoryboardDocument(`场景1 shot 01 测试房间
【出场人物】测试角色
【出场道具】测试道具
【场景描述】室内空间。
00:00-00:03 角色拿起道具。`),
  );
  const episode26SlotIds = database.listStoryboardAssetSlots(canvasProject.id, 26)
    .filter((slot) => slot.state === "needs_generation" && slot.kind !== "scene")
    .slice(0, 2)
    .map((slot) => slot.id);
  assert.equal(episode26SlotIds.length, 2);
  const generateAssets = await app.inject({
    method: "POST",
    url: "/api/storyboards/generate-assets",
    payload: {
      projectId: canvasProject.id,
      episodeNumber: 26,
      slotIds: episode26SlotIds,
    },
  });
  assert.equal(generateAssets.statusCode, 200);
  assert.equal(generateAssets.json().count, 2);
  assert.equal(assetGenerationRequest.episodeNumber, 26);
  assert.equal(assetGenerationRequest.slotIds.length, 2);

  const recoveryShots = database.importStoryboardDocument(
    canvasProject.id,
    25,
    parseStoryboardDocument(`场景1 shot 01 室内
【出场人物】无
【出场道具】无
【场景描述】空房间。
00:00-00:03 镜头推进。`),
  );
  const regeneratingAsset = database
    .listStoryboardAssetSlots(canvasProject.id, 25)
    .find((slot) => slot.kind === "scene" && slot.entityName === "室内");
  const regeneratingReverseAsset = database
    .listStoryboardAssetSlots(canvasProject.id, 25)
    .find((slot) => slot.kind === "scene" && slot.entityName === "室内·反面");
  const previousAssetPath = join(root, "previous-scene.png");
  database.updateStoryboardAssetSlot(regeneratingAsset.id, {
    state: "generated",
    imagePath: previousAssetPath,
    generationProvider: "codex",
    generationProgress: 100,
  });
  const regenerateAsset = await app.inject({
    method: "POST",
    url: "/api/storyboards/regenerate-assets",
    payload: {
      projectId: canvasProject.id,
      episodeNumber: 25,
      slotIds: [regeneratingAsset.id],
      provider: "codex",
    },
  });
  assert.equal(regenerateAsset.statusCode, 200);
  assert.deepEqual(assetGenerationRequest.slotIds, [
    regeneratingAsset.id,
    regeneratingReverseAsset.id,
  ]);
  const resetAsset = database.getStoryboardAssetSlot(regeneratingAsset.id);
  assert.equal(resetAsset.state, "needs_generation");
  assert.equal(resetAsset.imagePath, previousAssetPath);
  assert.equal(
    database.getStoryboardAssetSlot(regeneratingReverseAsset.id).state,
    "needs_generation",
  );

  database.updateStoryboardAssetSlot(regeneratingAsset.id, {
    state: "generated",
    generationError: "保留的旧错误",
    generationProvider: "codex",
    providerTaskId: "provider-task-before-preflight",
    generationProgress: 100,
  });
  database.updateStoryboardAssetSlot(regeneratingReverseAsset.id, {
    state: "generation_failed",
    generationError: "反面旧错误",
    generationProvider: "grsai",
    providerTaskId: "reverse-provider-task-before-preflight",
    generationProgress: 37,
  });
  const beforeRejectedRegeneration = [regeneratingAsset.id, regeneratingReverseAsset.id]
    .map((id) => structuredClone(database.getStoryboardAssetSlot(id)));
  const enqueueCallsBeforeRejectedRegeneration = assetEnqueueCalls;
  assetPreflightError = new Error("隔离资产禁止提交");
  const rejectedRegeneration = await app.inject({
    method: "POST",
    url: "/api/storyboards/regenerate-assets",
    payload: {
      projectId: canvasProject.id,
      episodeNumber: 25,
      slotIds: [regeneratingAsset.id],
      provider: "codex",
    },
  });
  assetPreflightError = null;
  assert.equal(rejectedRegeneration.statusCode, 409);
  assert.match(rejectedRegeneration.json().error, /隔离|禁止提交/);
  assert.equal(assetEnqueueCalls, enqueueCallsBeforeRejectedRegeneration);
  assert.deepEqual(
    [regeneratingAsset.id, regeneratingReverseAsset.id].map((id) => database.getStoryboardAssetSlot(id)),
    beforeRejectedRegeneration,
  );

  const rejectedEmptySelection = await app.inject({
    method: "POST",
    url: "/api/storyboards/generate-assets",
    payload: { projectId: canvasProject.id, episodeNumber: 25, slotIds: [] },
  });
  assert.equal(rejectedEmptySelection.statusCode, 400);
  database.updateStoryboardShot(recoveryShots[0].id, {
    status: "queued",
  });
  const released = await app.inject({
    method: "POST",
    url: "/api/storyboards/release-stalled",
    payload: {
      projectId: canvasProject.id,
      episodeNumber: 25,
    },
  });
  assert.equal(released.statusCode, 200);
  assert.equal(released.json().count, 1);
  assert.equal(
    database.getStoryboardShot(recoveryShots[0].id).status,
    "failed",
  );
  const skipped = await app.inject({
    method: "POST",
    url: `/api/storyboard-shots/${recoveryShots[0].id}/skip`,
  });
  assert.equal(skipped.statusCode, 200);
  assert.equal(skipped.json().status, "skipped");

  const dashboard = database.dashboard();
  assert.equal(
    dashboard.platforms.find((item) => item.platform === "jimeng")
      .maxConcurrency,
    24,
  );
  assert.equal(
    dashboard.platforms.find((item) => item.platform === "xiaoyunque")
      .maxConcurrency,
    10,
  );
});

test("imports a first-sheet XLSX task manifest without unsafe spreadsheet dependencies", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-xlsx-"));
  const path = join(root, "tasks.xlsx");
  const cells = [
    ["episode", "shot", "prompt", "platform", "primary_reference"],
    ["2", "7", "雨夜巷口，人物快速回头，镜头缓慢推进", "jimeng", "EP002/storyboards/SH007.png"],
  ];
  const rows = cells
    .map(
      (row, rowIndex) =>
        `<row r="${rowIndex + 1}">${row
          .map((value, columnIndex) => {
            const column = String.fromCharCode(65 + columnIndex);
            return `<c r="${column}${rowIndex + 1}" t="inlineStr"><is><t>${value}</t></is></c>`;
          })
          .join("")}</row>`,
    )
    .join("");
  const sheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>${rows}</sheetData></worksheet>`;
  await writeFile(
    path,
    Buffer.from(
      zipSync({
        "xl/worksheets/sheet1.xml": strToU8(sheet),
      }),
    ),
  );
  const project = {
    id: "4ea36da9-89b2-4c39-809f-0fe08cae1417",
    name: "导入测试",
    rootPath: root,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const imported = await importManifest(path, project);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].episodeNumber, 2);
  assert.equal(imported[0].shotNumber, 7);
  assert.equal(imported[0].platform, "jimeng");
  assert.equal(
    imported[0].primaryReference,
    join(root, "EP002/storyboards/SH007.png"),
  );
});

test("does not mark bodyless POST requests as JSON", () => {
  assert.equal(
    Object.hasOwn(requestHeaders({ method: "POST" }), "Content-Type"),
    false,
  );
  assert.equal(
    requestHeaders({ method: "POST", body: JSON.stringify({ ok: true }) })[
      "Content-Type"
    ],
    "application/json",
  );
  assert.equal(
    Object.hasOwn(
      requestHeaders({ method: "POST", body: new FormData() }),
      "Content-Type",
    ),
    false,
  );
});

test("Jimeng Agent prompts always start with the fixed non-VIP sentence", () => {
  const prompt = buildJimengPrompt("雨夜里人物快速回头。");
  assert.equal(prompt.split("\n")[0], JIMENG_PROMPT_PREFIX);
  assert.equal(
    buildJimengPrompt(prompt).split(JIMENG_PROMPT_PREFIX).length,
    2,
  );
});

test("Jimeng Seedance 2.5 uses direct prompts and the dedicated 30-second profile", () => {
  const task = {
    params: {
      workflow: "video_2_5_30s",
      model: "seedance2.5",
      duration: 30,
      resolution: "480p",
    },
  };
  assert.equal(jimengGenerationProfile(task), "video_2_5_30s");
  assert.equal(
    buildJimengTaskPrompt(" 30秒提示词正文 ", "video_2_5_30s"),
    "30秒提示词正文",
  );
  assert.equal(
    buildJimengTaskPrompt(
      "【人物位置】张煜在左。\n故事分镜参考图：",
      "video_2_5_30s",
    ),
    "【人物位置】张煜在左。\n角色站位参考图：",
  );
  assert.doesNotMatch(
    buildJimengTaskPrompt("30秒提示词正文", "video_2_5_30s"),
    new RegExp(JIMENG_PROMPT_PREFIX),
  );
});

test("Jimeng Seedance 2.5 keeps more than nine references and adds the fixed black video", async () => {
  const root = await mkdtemp(join(tmpdir(), "jimeng-seedance25-"));
  const assets = [];
  const propNames = [];
  for (let index = 1; index <= 12; index += 1) {
    const entityName = `道具${index}`;
    const path = join(root, `prop-${index}.png`);
    await writeFile(path, "image");
    propNames.push(entityName);
    assets.push({
      id: `prop-${index}`,
      taskId: "task",
      kind: "prop",
      entityName,
      path,
      sortOrder: index,
    });
  }
  const source = `【场景描述】营地。\n【出场人物】无\n【出场道具】${propNames.join("、")}\n【人物位置】道具排列在桌面。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 展示全部道具。`;
  const document = buildJimengPromptDocument(
    source,
    assets,
    ["道具1", "道具2"],
    [],
    "30-1",
    {
      profile: "video_2_5_30s",
      fixedReferenceAssetName: JIMENG_SEEDANCE25_FIXED_REFERENCE,
    },
  );
  assert.equal(document.text.startsWith(JIMENG_PROMPT_PREFIX), false);
  assert.equal(document.omittedReferences.length, 0);
  assert.equal(document.mentions.length, 13);
  assert.equal(
    document.mentions.at(-1).assetName,
    JIMENG_SEEDANCE25_FIXED_REFERENCE,
  );
  assert.equal(document.mentions.at(-1).remoteOnly, true);
  assert.match(document.text, /固定视频参考：\[\[JIMENG_ASSET:jimeng-seedance25-fixed-reference\]\]/);
});

test("Xiaoyunque uses standard Seedance 2.0 at 15 seconds and 120 points", () => {
  assert.equal(XIAOYUNQUE_STANDARD_MODEL, "Seedance 2.0");
  assert.equal(XIAOYUNQUE_DURATION_SECONDS, 15);
  assert.equal(XIAOYUNQUE_STANDARD_COST, 120);
  assert.doesNotMatch(XIAOYUNQUE_STANDARD_MODEL, /VIP|Mini|Fast/i);
});

test("Xiaoyunque keeps image and voice references separate", () => {
  const prompt = [
    "【场景描述】河谷·碎石滩",
    "【出场人物】张煜、沈酥月、猞猁",
    "【出场道具】砍刀",
    "【人物位置】张煜与沈酥月在前景",
    "故事分镜参考图：",
    "【15秒分秒运镜及切镜视频提示词】",
    "张煜：先回去。",
    "沈酥月：好。",
  ].join("\n");
  const assets = [
    ["primary", "EP035_SH006_故事分镜参考图", "/tmp/storyboard.png"],
    ["character", "张煜", "/tmp/zhangyu.png"],
    ["character", "沈酥月", "/tmp/shensuyue.png"],
    ["character", "猞猁", "/tmp/lynx.png"],
    ["scene", "河谷·碎石滩", "/tmp/riverbed.png"],
    ["prop", "砍刀", "/tmp/machete.png"],
  ].map(([kind, entityName, path], sortOrder) => ({
    taskId: "task",
    kind,
    entityName,
    path,
    sortOrder,
  }));
  const plan = buildXiaoyunqueReferencePlan({ prompt, assets });
  assert.deepEqual(
    plan.images.map((item) => [item.entityName, item.section]),
    [
      ["EP035_SH006_故事分镜参考图", "storyboard"],
      ["张煜", "cast"],
      ["沈酥月", "cast"],
      ["猞猁", "cast"],
      ["河谷·碎石滩", "scene"],
      ["砍刀", "props"],
    ],
  );
  assert.deepEqual(
    plan.audio.map((item) => item.assetLibraryLabel),
    ["张煜声音", "沈酥月声音"],
  );
  assert.ok(plan.audio.every((item) => item.type === "audio"));
  assert.ok(plan.images.every((item) => item.type === "image"));
  assert.equal(plan.images[0].anchorLabel, "故事分镜参考图：");

  const stagingPlan = buildXiaoyunqueReferencePlan({
    prompt: prompt.replace("故事分镜参考图：", "角色站位参考图："),
    assets: assets.map((asset) =>
      asset.kind === "primary"
        ? { ...asset, entityName: "EP035_SH006_角色站位参考图" }
        : asset,
    ),
  });
  assert.equal(stagingPlan.images[0].anchorLabel, "角色站位参考图：");
});

test("Jimeng library names separate audio subjects from ordinary character images", () => {
  assert.equal(
    jimengAssetLibraryBaseName("张煜", "character", "audio_subject"),
    "张煜",
  );
  assert.equal(
    jimengAssetLibraryBaseName("张煜", "character", "image"),
    "张煜_图片",
  );
  assert.equal(
    jimengAssetLibraryBaseName("营地后方·悬崖边", "scene", "image"),
    "营地后方·悬崖边",
  );
  assert.equal(
    jimengVersionedAssetName("营地后方·悬崖边", 2),
    "营地后方·悬崖边_v02",
  );
  assert.ok(
    [...jimengVersionedAssetName(
      "一个特别特别特别特别特别长的场景名称",
      12,
    )].length <= 20,
  );
});

test("platform asset registry reuses the same image fingerprint", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-assets-"));
  const database = new DramaDatabase(join(root, "registry.sqlite"));
  const project = database.createProject("资产复用", root);
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const values = {
    projectId: project.id,
    platform: "jimeng",
    kind: "scene",
    entityName: "营地入口",
    referenceMode: "image",
    checksum: "sha256-a",
    localPath: "/tmp/营地入口.png",
    remoteName: "营地入口",
    status: "uploaded",
  };
  const first = database.savePlatformAsset(values);
  const reused = database.savePlatformAsset({
    ...values,
    status: "reused",
  });
  assert.equal(first.id, reused.id);
  assert.equal(reused.status, "reused");
  assert.equal(database.listPlatformAssets(project.id, "jimeng").length, 1);
  database.savePlatformAsset({
    ...values,
    checksum: "sha256-b",
    remoteName: "营地入口_v02",
    status: "uploaded",
  });
  assert.equal(database.listPlatformAssets(project.id, "jimeng").length, 2);
  database.close();
});

test("Jimeng keeps the canonical role semantic while naming each look uniquely", async () => {
  const root = await mkdtemp(join(tmpdir(), "jimeng-character-look-"));
  const path = join(root, "look.png");
  await writeFile(path, "image");
  const document = buildJimengPromptDocument(`【场景描述】办公室。
【出场人物】张煜
【出场道具】无
【人物位置】张煜位于画面中央。`, [{
    id: "look-asset",
    taskId: "task",
    kind: "character",
    entityName: "张煜",
    characterId: "character-id",
    characterLookId: "look-id",
    assetName: "张煜_L003_职场",
    path,
    sortOrder: 0,
  }]);
  assert.equal(document.mentions[0].entityName, "张煜");
  assert.equal(document.mentions[0].assetName, "张煜_L003_职场");
  assert.equal(document.mentions[0].characterLookId, "look-id");
  assert.match(document.text, /张煜 \[\[JIMENG_ASSET:look-asset\]\]/);
});

test("places the storyboard reference label directly below character positions", () => {
  const source = `【人物位置】
张煜位于左侧，阿北与沈酥月位于右侧。

【画面视觉基调】
冷月夜景。`;
  const inserted = insertStoryboardReferenceLabel(source);
  assert.match(
    inserted,
    /张煜位于左侧，阿北与沈酥月位于右侧。\n故事分镜参考图：\n【画面视觉基调】/,
  );
  assert.equal(
    (insertStoryboardReferenceLabel(inserted).match(/故事分镜参考图：/g) ??
      []).length,
    1,
  );
  assert.match(
    buildJimengPrompt(source),
    /人物位置】[\s\S]*故事分镜参考图：[\s\S]*【画面视觉基调】/,
  );
});

test("Jimeng prompt document binds assets at semantic positions instead of composition summaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "jimeng-mentions-"));
  const asset = async (id, kind, entityName) => {
    const path = join(root, `${id}.png`);
    await writeFile(path, "image");
    return { id, taskId: "task", kind, entityName, path, sortOrder: 0 };
  };
  const assets = [
    await asset("board", "primary", "EP027_SH003_故事分镜参考图"),
    await asset("zhang", "character", "张煜"),
    await asset("abei", "character", "阿北"),
    await asset("scene", "scene", "营地后方·悬崖边"),
    await asset("knife", "prop", "燧石匕首"),
  ];
  const source = `场景27-2 shot 03 营地后方·悬崖边 @营地入口 夜/外

【场景描述】
营地后方·悬崖边的碎石坡。

【出场人物】
张煜 @张煜2、阿北 @阿北参考图

【出场道具】
燧石匕首 @P027_燧石匕首

【人物位置】
张煜位于左侧，阿北位于右侧。

【15秒分秒运镜及切镜视频提示词】
00:00-00:03 【构图】@张煜与@阿北，中景。`;
  const document = buildJimengPromptDocument(source, assets);
  assert.equal(document.text.startsWith(JIMENG_PROMPT_PREFIX), true);
  assert.equal(/[\r\n]/.test(document.text), false);
  assert.ok(
    document.text.indexOf("【场景描述】") <
      document.text.indexOf("【出场人物】"),
    "must preserve the source prompt's scene-before-cast section order",
  );
  assert.equal(document.text.includes("@张煜"), false);
  assert.match(
    document.text,
    /【场景描述】\s*营地后方·悬崖边 \[\[JIMENG_ASSET:scene\]\]的碎石坡/,
  );
  assert.doesNotMatch(
    document.text,
    /场景27-2 shot 03 营地后方·悬崖边 \[\[JIMENG_ASSET:scene\]\]/,
  );
  assert.match(
    document.text,
    /【人物位置】[\s\S]*故事分镜参考图：/,
  );
  assert.doesNotMatch(document.text, /\[\[JIMENG_ASSET:board\]\]/);
  assert.equal(document.storyboard.entityName, "EP027_SH003_故事分镜参考图");
  assert.match(
    document.text,
    /【出场人物】\s*张煜 \[\[JIMENG_ASSET:zhang\]\]、阿北 \[\[JIMENG_ASSET:abei\]\]/,
  );
  assert.match(
    document.text,
    /【出场道具】\s*燧石匕首 \[\[JIMENG_ASSET:knife\]\]/,
  );
  assert.deepEqual(
    document.mentions.map((mention) => mention.assetName),
    [
      "营地后方·悬崖边",
      "张煜",
      "阿北",
      "燧石匕首",
    ],
  );
  assert.deepEqual(
    document.mentions.map((mention) => mention.referenceMode),
    ["image", "audio_subject", "audio_subject", "image"],
  );
});

test("Jimeng places a scene reference in the scene section when the exact name only appears in the shot title", async () => {
  const root = await mkdtemp(join(tmpdir(), "jimeng-scene-title-"));
  const asset = async (id, kind, entityName) => {
    const path = join(root, `${id}.png`);
    await writeFile(path, "image");
    return { id, taskId: "task", kind, entityName, path, sortOrder: 0 };
  };
  const assets = [
    await asset("board", "primary", "EP032_SH002_故事分镜参考图"),
    await asset("zhang", "character", "张煜"),
    await asset("scene", "scene", "密林深处·老枫树下"),
  ];
  const source = `场景32-2 shot 02 密林深处·老枫树下 日/外

【场景描述】
正午密林更深处，一棵粗大老枫树占据中央。

【出场人物】
张煜

【出场道具】
无

【人物位置】
张煜站在树干左侧。

【15秒分秒运镜及切镜视频提示词】
00:00-00:15 张煜检查树液。`;
  const document = buildJimengPromptDocument(source, assets);
  assert.match(
    document.text,
    /【场景描述】\s*密林深处·老枫树下 \[\[JIMENG_ASSET:scene\]\]。\s*正午密林更深处/,
  );
  assert.doesNotMatch(
    document.text,
    /场景32-2 shot 02 密林深处·老枫树下 \[\[JIMENG_ASSET:scene\]\]/,
  );
});

test("Jimeng binds base and reverse scene views from the shot title without nesting their mentions", async () => {
  const root = await mkdtemp(join(tmpdir(), "jimeng-scene-views-"));
  const asset = async (id, kind, entityName) => {
    const path = join(root, `${id}.png`);
    await writeFile(path, "image");
    return { id, taskId: "task", kind, entityName, path, sortOrder: 0 };
  };
  const assets = [
    await asset("front", "scene", "湾鳄海岸与雨林高地"),
    await asset("reverse", "scene", "湾鳄海岸与雨林高地·反面"),
  ];
  const source = `场景61-1 shot 01 湾鳄海岸与雨林高地 黄昏/外

【场景描述】
黄昏海岸连接雨林高地，湿沙、潮线与坡口形成横向奔跑和包围路线。

【出场人物】
无

【出场道具】
无

【人物位置】
无。`;
  const document = buildJimengPromptDocument(source, assets);
  assert.match(
    document.text,
    /【场景描述】\s*湾鳄海岸与雨林高地 \[\[JIMENG_ASSET:front\]\]。\s*湾鳄海岸与雨林高地·反面 \[\[JIMENG_ASSET:reverse\]\]。/,
  );
  assert.doesNotMatch(
    document.text,
    /\[\[JIMENG_ASSET:front\]\]·反面/,
  );
});

test("Jimeng keeps overlapping prop names bound to their complete list entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "jimeng-overlapping-props-"));
  const asset = async (id, entityName) => {
    const path = join(root, `${id}.png`);
    await writeFile(path, "image");
    return {
      id,
      taskId: "task",
      kind: "prop",
      entityName,
      path,
      sortOrder: 0,
    };
  };
  const assets = [
    await asset("broth", "温鹿肉汤"),
    await asset("meat", "鹿肉"),
  ];
  const source = `【场景描述】
火塘边。
【出场人物】
无
【出场道具】
温鹿肉汤、鹿肉
【人物位置】
道具位于桌边。`;

  const document = buildJimengPromptDocument(source, assets);
  assert.match(
    document.text,
    /【出场道具】\s*温鹿肉汤 \[\[JIMENG_ASSET:broth\]\]、鹿肉 \[\[JIMENG_ASSET:meat\]\]/,
  );
});

test("Jimeng limits audio subjects to three speaking roles and keeps all other characters as image references", async () => {
  const root = await mkdtemp(join(tmpdir(), "jimeng-audio-limit-"));
  const asset = async (id, kind, entityName, filename = `${id}.png`) => {
    const path = join(root, filename);
    await writeFile(path, "image");
    return { id, taskId: "task", kind, entityName, path, sortOrder: 0 };
  };
  const assets = [
    await asset("board", "primary", "EP030_SH001_故事分镜参考图"),
    await asset("crowd", "character", "群演", "群演_reference.png"),
    await asset("support2", "character", "次要配角", "次要配角_reference.png"),
    await asset("hero", "character", "男主", "男主_reference.png"),
    await asset("lead", "character", "女主", "女主_reference.png"),
    await asset("support1", "character", "重要配角", "重要配角_reference.png"),
  ];
  const source = `场景30-1 shot 01 营地 夜/外

【出场人物】
男主、女主、重要配角、次要配角、群演

【出场道具】
无

【人物位置】
五人分处营地。

【剧本】
男主：停下！
女主：听我说。
重要配角：后退。
次要配角：来不及了。

【15秒分秒运镜及切镜视频提示词】
00:00-00:03 对白：男主：“停下！”`;
  assert.deepEqual(
    selectJimengAudioCharacters(
      source,
      assets
        .filter((item) => item.kind === "character")
        .map((item) => item.entityName),
    ),
    ["男主", "女主", "重要配角"],
  );

  const document = buildJimengPromptDocument(source, assets);
  assert.deepEqual(
    document.mentions
      .filter((mention) => mention.referenceMode === "audio_subject")
      .map((mention) => mention.entityName),
    ["男主", "女主", "重要配角"],
  );
  assert.deepEqual(
    document.mentions
      .filter(
        (mention) =>
          mention.kind === "character" && mention.referenceMode === "image",
      )
      .map((mention) => [mention.entityName, mention.assetName]),
    [
      ["次要配角", "次要配角"],
      ["群演", "群演"],
    ],
  );
  for (const name of [
    "男主",
    "女主",
    "重要配角",
    "次要配角",
    "群演",
  ]) {
    assert.match(
      document.text,
      new RegExp(`${name} \\[\\[JIMENG_ASSET:`),
    );
  }
});

test("submission audit allows text-only props and missing storyboards but rejects an invalid supplied storyboard", async () => {
  const root = await mkdtemp(join(tmpdir(), "submission-audit-"));
  const png = async (name, width, height, size = 60 * 1024) => {
    const path = join(root, name);
    const buffer = Buffer.alloc(size);
    Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).copy(buffer, 0);
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    await writeFile(path, buffer);
    return path;
  };
  const task = {
    id: "audit-task",
    projectId: "project",
    episodeId: "episode",
    episodeNumber: 27,
    shotNumber: 3,
    prompt: `场景27-2 shot 03 营地后方·悬崖边 夜/外
【场景描述】碎石坡与断崖构成危险空间，夜风推动树叶。
【出场人物】张煜、沈酥月
【出场道具】砍刀
【人物位置】张煜位于左侧，沈酥月位于右侧。
【画面视觉基调】真人电影质感，竖屏写实动作短剧。
【光影】冷月侧逆光，保持方向、色温和阴影连续。
【当前段情绪主色】紧张
【剧本】张煜追到崖边，沈酥月回头。
【15秒分秒运镜及切镜视频提示词】
00:00-00:03 中景交代二人站位。
00:03-00:06 镜头切至张煜近景。
00:06-00:09 沈酥月回头。
00:09-00:12 砍刀保持低垂。
00:12-00:15 双人中景停住。`,
    mode: "image_to_video",
    platform: "jimeng",
    assignedPlatform: "jimeng",
    status: "ready",
    params: {},
    version: 1,
    retryCount: 0,
    maxRetries: 2,
    nextRetryAt: null,
    errorCode: null,
    errorMessage: null,
    remoteId: null,
    remoteUrl: null,
    outputPath: null,
    createdAt: "",
    updatedAt: "",
    assets: [
      {
        id: "board",
        taskId: "audit-task",
        kind: "primary",
        entityName: "EP027_SH003_故事分镜参考图",
        path: await png("board.png", 1440, 1280),
        sortOrder: 0,
      },
      {
        id: "scene",
        taskId: "audit-task",
        kind: "scene",
        entityName: "营地后方·悬崖边",
        path: await png("scene.png", 1600, 900, 20 * 1024),
        sortOrder: 1,
      },
      {
        id: "zhang",
        taskId: "audit-task",
        kind: "character",
        entityName: "张煜",
        path: await png("zhang.png", 900, 1600, 20 * 1024),
        sortOrder: 2,
      },
      {
        id: "shen",
        taskId: "audit-task",
        kind: "character",
        entityName: "沈酥月",
        path: await png("shen.png", 900, 1600, 20 * 1024),
        sortOrder: 3,
      },
      {
        id: "knife",
        taskId: "audit-task",
        kind: "prop",
        entityName: "砍刀",
        path: await png("knife.png", 1600, 900, 20 * 1024),
        sortOrder: 4,
      },
    ],
  };
  const passed = auditTaskPackage(task);
  assert.equal(passed.passed, true);

  const animalAudit = auditTaskPackage({
    ...task,
    prompt: task.prompt.replace("【出场人物】张煜、沈酥月", "【出场人物】张煜、沈酥月、小肥"),
    assets: [
      ...task.assets,
      {
        id: "xiaofei",
        taskId: "audit-task",
        kind: "animal",
        entityName: "小肥",
        path: await png("xiaofei.png", 900, 1600, 20 * 1024),
        sortOrder: 5,
      },
    ],
  });
  assert.equal(animalAudit.passed, true);
  assert.equal(animalAudit.checks.find((item) => item.id === "characters").passed, true);

  const reverseScene = auditTaskPackage({
    ...task,
    assets: task.assets.map((asset) =>
      asset.kind === "scene"
        ? { ...asset, entityName: "营地后方·悬崖边·反面" }
        : asset,
    ),
  });
  assert.equal(reverseScene.passed, true);

  const nestedSceneVariant = auditTaskPackage({
    ...task,
    assets: task.assets.map((asset) =>
      asset.kind === "scene"
        ? { ...asset, entityName: "营地后方·悬崖边·内部·反面" }
        : asset,
    ),
  });
  assert.equal(nestedSceneVariant.passed, true);

  const missingProp = auditTaskPackage({
    ...task,
    assets: task.assets.filter((asset) => asset.kind !== "prop"),
  });
  assert.equal(missingProp.passed, true);
  assert.match(
    missingProp.checks.find((item) => item.id === "props").message,
    /砍刀/,
  );
  const noBoard = auditTaskPackage({
    ...task,
    assets: task.assets.filter((asset) => asset.kind !== "primary"),
  });
  assert.equal(noBoard.passed, true);

  const stagingMapPath = await png("staging-map.png", 1600, 900);
  const stagingAudit = auditTaskPackage({
    ...task,
    prompt: task.prompt
      .replace(
        "【15秒分秒运镜及切镜视频提示词】",
        "角色站位参考图：\n【30秒分秒运镜及切镜视频提示词】",
      )
      .replace("00:12-00:15", "00:12-00:30"),
    params: { workflow: "video_2_5_30s", duration: 30 },
    assets: task.assets.map((asset) =>
      asset.kind === "primary"
        ? {
            ...asset,
            entityName: "EP027_SH003_角色站位参考图",
            path: stagingMapPath,
          }
        : asset,
    ),
  });
  assert.equal(stagingAudit.passed, true);
  assert.match(
    stagingAudit.checks.find((item) => item.id === "storyboard").label,
    /16:9/,
  );

  const badBoardPath = await png("bad-board.png", 1000, 1000);
  const badBoard = auditTaskPackage({
    ...task,
    assets: task.assets.map((asset) =>
      asset.kind === "primary"
        ? { ...asset, path: badBoardPath }
        : asset,
    ),
  });
  assert.equal(badBoard.passed, false);
  assert.equal(
    badBoard.checks.find((item) => item.id === "storyboard").passed,
    false,
  );
});

test("a failed submission audit blocks the task and pauses the batch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "submission-interlock-"));
  const database = new DramaDatabase(join(root, "audit.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("安全联锁", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const primary = join(root, "board.png");
  await writeFile(primary, "reference");
  const task = database.createTask({
    projectId: project.id,
    episodeNumber: 1,
    shotNumber: 1,
    prompt: "完整提示词",
    platform: "jimeng",
    primaryReference: primary,
  });
  const adapter = new MockPlatformAdapter("jimeng", () => 1, 1);
  adapter.auditSubmission = async () => ({
    passed: false,
    checks: [
      {
        id: "storyboard",
        label: "八宫格",
        passed: false,
        message: "八宫格未插入",
      },
    ],
    promptHash: "",
    screenshotPath: null,
  });
  const scheduler = new Scheduler(database, () => adapter);
  const batch = database.createBatch(project.id, "必须暂停", [task.id]);
  database.setBatchStatus(batch.id, "running");

  await scheduler.tick();

  assert.equal(database.getBatch(batch.id).status, "paused");
  assert.equal(database.getTask(task.id).status, "blocked");
  assert.equal(
    database.db.prepare("SELECT COUNT(*) count FROM attempts").get().count,
    0,
  );
  assert.equal(database.listSubmissionAudits().length, 1);
  assert.equal(database.listSubmissionAudits()[0].passed, false);
});

async function schedulerAuditFixture(t, count = 2) {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-scheduler-audit-"));
  const database = new DramaDatabase(join(root, "test.sqlite"));
  const project = database.createProject("调度竞态", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const tasks = Array.from({ length: count }, (_, index) => database.createTask({
    projectId: project.id, episodeNumber: 1, shotNumber: index + 1,
    prompt: "测试提示词", platform: "jimeng", primaryReference: join(root, "reference.png"),
  }));
  const batch = database.createBatch(project.id, "测试批次", tasks.map((task) => task.id));
  database.setBatchStatus(batch.id, "running");
  const adapter = new MockPlatformAdapter("jimeng", () => count, 60_000);
  const scheduler = new Scheduler(database, () => adapter);
  t.after(() => { scheduler.stop(); database.close(); });
  return { database, tasks, batch, adapter, scheduler };
}

test("scheduler rechecks pause, stop and edits after asynchronous capacity and audit work", async (t) => {
  for (const phase of ["capacity", "audit", "submit", "stop", "edit"]) {
    await t.test(phase, async (t) => {
      const { database, tasks, batch, adapter, scheduler } = await schedulerAuditFixture(t);
      let submitted = 0;
      const submit = adapter.submit.bind(adapter);
      adapter.submit = async (task) => {
        submitted++;
        if (phase === "submit") database.setBatchStatus(batch.id, "paused");
        return submit(task);
      };
      if (phase === "capacity") {
        const inspect = adapter.inspectCapacity.bind(adapter);
        adapter.inspectCapacity = async (...args) => {
          database.setBatchStatus(batch.id, "paused");
          return inspect(...args);
        };
      } else {
        const audit = adapter.auditSubmission.bind(adapter);
        adapter.auditSubmission = async (task) => {
          if (phase === "audit") database.setBatchStatus(batch.id, "paused");
          if (phase === "stop") scheduler.stop();
          if (phase === "edit") database.updateTask(task.id, { prompt: "审核过程中修改了提示词" });
          return audit(task);
        };
      }
      await scheduler.tick();
      assert.equal(submitted, phase === "submit" ? 1 : 0);
      assert.equal(database.getTask(tasks[1].id).status, "ready");
    });
  }
});

test("scheduler sends asset preparation failures through the audit gate", async (t) => {
  const { database, tasks, batch, scheduler } = await schedulerAuditFixture(t);
  database.syncTaskAssetsFromStoryboardShot = () => { throw new Error("角色造型审核失败"); };
  await scheduler.tick();
  assert.equal(database.getTask(tasks[0].id).status, "blocked");
  assert.match(database.getTask(tasks[0].id).errorMessage, /角色造型审核失败/);
  assert.equal(database.getBatch(batch.id).status, "paused");
});

test("unknown submit outcomes and remote failures never automatically regenerate or resubmit", async (t) => {
  for (const phase of ["submit", "poll"]) await t.test(phase, async (t) => {
    const { database, tasks: [task], adapter, scheduler } = await schedulerAuditFixture(t, 1);
    let submissions = 0;
    let regenerations = 0;
    adapter.submit = async () => { submissions++; throw new Error("connection reset after remote acceptance"); };
    adapter.retryGeneration = async () => { regenerations++; return true; };
    if (phase === "poll") {
      database.updateTask(task.id, { status: "generating", assignedPlatform: "jimeng", remoteId: "remote-1" });
      adapter.poll = async () => ({ state: "failed", errorCode: "NETWORK", retryable: true });
    }
    await scheduler.tick();
    await scheduler.tick();
    const current = database.getTask(task.id);
    assert.equal(current.status, phase === "submit" ? "needs_reconcile" : "failed");
    assert.equal(current.nextRetryAt, null);
    assert.equal(submissions, phase === "submit" ? 1 : 0);
    assert.equal(regenerations, 0);
  });
});

test("one polling transport error preserves remote identity and does not starve other tasks", async (t) => {
  const { database, tasks, adapter, scheduler } = await schedulerAuditFixture(t);
  for (const task of tasks) database.updateTask(task.id, {
    status: "generating", assignedPlatform: "jimeng", remoteId: `remote-${task.id}`,
  });
  adapter.poll = async (task) => {
    if (task.id === tasks[0].id) throw new Error("temporary read failure");
    return { state: "blocked", errorCode: "UNKNOWN_SUBMISSION" };
  };
  await assert.doesNotReject(scheduler.tick());
  assert.equal(database.getTask(tasks[0].id).status, "generating");
  assert.equal(database.getTask(tasks[0].id).retryCount, 0);
  assert.equal(database.getTask(tasks[1].id).status, "needs_reconcile");
});

test("a platform capacity error does not starve another platform in the same batch", async (t) => {
  const { database, tasks, adapter } = await schedulerAuditFixture(t);
  database.updateTask(tasks[1].id, { platform: "xiaoyunque" });
  adapter.inspectCapacity = async () => { throw new Error("Jimeng temporarily offline"); };
  const other = new MockPlatformAdapter("xiaoyunque", () => 1, 60_000);
  const scheduler = new Scheduler(database, (platform) => platform === "jimeng" ? adapter : other);
  await scheduler.tick();
  assert.equal(database.getTask(tasks[0].id).status, "ready");
  assert.equal(database.getTask(tasks[1].id).status, "generating");
});

test("an obsolete download cannot replace newer task state and its temporary file is removed", async (t) => {
  const { database, tasks: [task], adapter, scheduler } = await schedulerAuditFixture(t, 1);
  database.updateTask(task.id, { status: "generating", assignedPlatform: "jimeng", remoteId: "old-remote" });
  adapter.poll = async () => ({ state: "ready" });
  const download = adapter.download.bind(adapter);
  let temporary;
  adapter.download = async (task, path) => {
    temporary = path;
    await download(task, path);
    database.updateTask(task.id, { status: "ready", remoteId: "replacement-remote" });
  };
  await scheduler.tick();
  assert.equal(database.getTask(task.id).remoteId, "replacement-remote");
  assert.equal(database.getTask(task.id).status, "ready");
  assert.equal(database.getTask(task.id).outputPath, null);
  await assert.rejects(stat(temporary), { code: "ENOENT" });
});

test("stopping the scheduler drains active polling before shutdown completes", async (t) => {
  const { database, tasks: [task], adapter, scheduler } = await schedulerAuditFixture(t, 1);
  database.updateTask(task.id, { status: "generating", assignedPlatform: "jimeng", remoteId: "remote" });
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  adapter.poll = async () => { enter(); await gate; return { state: "generating" }; };
  const tick = scheduler.tick();
  await entered;
  let stopped = false;
  const stop = scheduler.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  release();
  await Promise.all([tick, stop]);
  assert.equal(stopped, true);
});

test("task submission claim is atomic across schedulers and requires running batch membership", async (t) => {
  const { database, tasks: [task], batch } = await schedulerAuditFixture(t, 1);
  assert.equal(database.claimTaskForSubmission(task, "missing-batch", "jimeng"), null);
  assert.ok(database.claimTaskForSubmission(task, batch.id, "jimeng"));
  assert.equal(database.claimTaskForSubmission(task, batch.id, "jimeng"), null);
  assert.equal(database.db.prepare("SELECT COUNT(*) count FROM attempts").get().count, 1);
});

test("task list hydrates assets in bounded pages without per-task queries", async (t) => {
  const { database, tasks: [first] } = await schedulerAuditFixture(t, 1);
  database.db.exec("BEGIN");
  for (let i = 2; i <= 501; i++) database.createTask({
    projectId: first.projectId, episodeNumber: 1, shotNumber: i,
    prompt: "资产批量查询", platform: "jimeng", primaryReference: `/tmp/reference-${i}.png`,
  });
  database.db.exec("COMMIT");
  const prepare = database.db.prepare.bind(database.db);
  let queryCount = 0;
  database.db.prepare = (...args) => { queryCount++; return prepare(...args); };
  let tasks;
  try { tasks = database.listTasks(); } finally { database.db.prepare = prepare; }
  assert.equal(queryCount, 3);
  assert.equal(tasks.length, 501);
  assert.deepEqual(tasks[0], database.getTask(first.id));
  assert.equal(tasks.at(-1).assets[0].path, "/tmp/reference-501.png");
  assert.deepEqual(database.listTasks("WHERE t.id = ?", ["missing"]), []);
});

test("dashboard refresh coalesces event bursts and recovers after a rejected request", async () => {
  const { coalesceAsync } = await import("../build-local/shared/async-control.js");
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const refresh = coalesceAsync(async () => { if (++calls === 1) await gate; });
  const first = refresh();
  await Promise.resolve();
  const pending = Array.from({ length: 50 }, () => refresh());
  assert.equal(calls, 1);
  release();
  await Promise.all([first, ...pending]);
  assert.equal(calls, 2);
  let attempts = 0;
  const retryable = coalesceAsync(async () => { if (++attempts === 1) throw new Error("read failed"); });
  await assert.rejects(retryable(), /read failed/);
  await retryable();
  assert.equal(attempts, 2);
});

test("background recovery waits for listening and allows only an explicit safe-mode writing override", async (t) => {
  const { writingAutomationFor } = await import("../build-local/server/writing/automation.js");
  for (const [safe, override, expected] of [[true, false, 0], [true, true, 1], [false, false, 1]]) await t.test(`${safe}:${override}`, async (t) => {
    const { database, adapter, scheduler } = await schedulerAuditFixture(t, 1);
    const automation = writingAutomationFor(database);
    const recover = t.mock.method(automation, "recoverQueuedRuns", () => []);
    const interrupted = t.mock.method(automation, "recoverInterruptedRuns", () => []);
    const previous = process.env.DRAMAFLOW_MIGRATION_SAFE_MODE;
    const previousOverride = process.env.DRAMAFLOW_RECOVER_REQUESTED_WRITING;
    process.env.DRAMAFLOW_MIGRATION_SAFE_MODE = safe ? "1" : "0";
    process.env.DRAMAFLOW_RECOVER_REQUESTED_WRITING = override ? "1" : "0";
    const app = await buildApp({ database, scheduler, adapter: () => adapter });
    try {
      await app.ready();
      assert.equal(recover.mock.callCount(), 0);
      assert.equal(interrupted.mock.callCount(), 0);
      const policy = (await app.inject({ method: "GET", url: "/api/agent-policy" })).json();
      assert.equal(policy.runtime.maxConcurrentJobs, 2);
      await app.listen({ host: "127.0.0.1", port: 0 });
      assert.equal(recover.mock.callCount(), expected);
    } finally {
      await app.close();
      if (previous === undefined) delete process.env.DRAMAFLOW_MIGRATION_SAFE_MODE;
      else process.env.DRAMAFLOW_MIGRATION_SAFE_MODE = previous;
      if (previousOverride === undefined) delete process.env.DRAMAFLOW_RECOVER_REQUESTED_WRITING;
      else process.env.DRAMAFLOW_RECOVER_REQUESTED_WRITING = previousOverride;
    }
  });
});

test("does not infer a manual Jimeng submission from a failed audit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "manual-jimeng-reconcile-"));
  const database = new DramaDatabase(join(root, "reconcile.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("人工发送接回", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const primary = join(root, "board.png");
  await writeFile(primary, "reference");
  const task = database.createTask({
    projectId: project.id,
    episodeNumber: 32,
    shotNumber: 1,
    prompt: "场景32-1 shot 01 密林溪边 日/外",
    platform: "jimeng",
    primaryReference: primary,
  });
  database.updateTask(task.id, {
    status: "blocked",
    assignedPlatform: "jimeng",
    errorCode: "SUBMISSION_AUDIT_FAILED",
    errorMessage: "发送前审核未通过",
  });
  const batch = database.createBatch(project.id, "EP032", [task.id]);
  database.setBatchStatus(batch.id, "paused");
  const adapter = new MockPlatformAdapter("jimeng", () => 24, 60_000);
  let reconcileCalls = 0;
  adapter.reconcile = async () => ({
    remoteId: `unexpected-${++reconcileCalls}`,
    remoteUrl: "https://jimeng.example/canvas",
  });
  adapter.poll = async () => ({ state: "generating" });
  const scheduler = new Scheduler(database, () => adapter);

  await scheduler.tick();

  assert.equal(reconcileCalls, 0);
  assert.equal(database.getTask(task.id).status, "blocked");
  assert.equal(database.getTask(task.id).remoteId, null);
  assert.equal(database.getBatch(batch.id).status, "paused");
  assert.equal(
    database.db.prepare("SELECT COUNT(*) count FROM attempts").get().count,
    0,
  );
});

test("a paused batch keeps polling active work without guessing reconciliation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "paused-active-poll-"));
  const database = new DramaDatabase(join(root, "paused.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("暂停仍收件", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const primary = join(root, "board.png");
  await writeFile(primary, "reference");
  const task = database.createTask({
    projectId: project.id,
    episodeNumber: 32,
    shotNumber: 1,
    prompt: "场景32-1 shot 01 密林溪边 日/外",
    platform: "jimeng",
    primaryReference: primary,
  });
  database.updateTask(task.id, {
    status: "generating",
    assignedPlatform: "jimeng",
    remoteId: "existing-remote-task",
  });
  const batch = database.createBatch(project.id, "EP032", [task.id]);
  database.setBatchStatus(batch.id, "paused");
  const adapter = new MockPlatformAdapter("jimeng", () => 24, 60_000);
  let reconcileCalls = 0;
  adapter.reconcile = async () => {
    reconcileCalls += 1;
    return {
      remoteId: "guessed-remote-task",
      remoteUrl: "https://jimeng.example/canvas",
    };
  };
  adapter.poll = async () => ({
    state: "blocked",
    errorCode: "UNKNOWN_SUBMISSION",
    message: "无法可靠定位原等待框",
  });
  const scheduler = new Scheduler(database, () => adapter);

  await scheduler.tick();

  assert.equal(reconcileCalls, 0);
  assert.equal(database.getTask(task.id).status, "needs_reconcile");
  assert.equal(database.getTask(task.id).remoteId, "existing-remote-task");
  assert.equal(database.getBatch(batch.id).status, "paused");
});

test("a stale submitting task reaches reconciliation instead of suppressing polling forever", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "stale-submitting-reconcile-"));
  const database = new DramaDatabase(join(root, "stale.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("热重启提交对账", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const primary = join(root, "board.png");
  await writeFile(primary, "reference");
  const task = database.createTask({
    projectId: project.id,
    episodeNumber: 1,
    shotNumber: 1,
    prompt: "场景1 shot 01 营地 日/外",
    platform: "xiaoyunque",
    primaryReference: primary,
  });
  database.updateTask(task.id, {
    status: "submitting",
    assignedPlatform: "xiaoyunque",
  });
  database.db.prepare(
    "UPDATE tasks SET updated_at = ? WHERE id = ?",
  ).run(new Date(Date.now() - 121_000).toISOString(), task.id);
  const batch = database.createBatch(project.id, "EP001", [task.id]);
  database.setBatchStatus(batch.id, "running");
  const adapter = new MockPlatformAdapter("xiaoyunque", () => 10, 60_000);
  const scheduler = new Scheduler(database, () => adapter);

  await scheduler.tick();

  const updated = database.getTask(task.id);
  assert.equal(updated.status, "needs_reconcile");
  assert.equal(updated.errorCode, "UNKNOWN_SUBMISSION");
  assert.match(updated.errorMessage, /阻止自动重复提交/);
});

test("Codex image jobs only use options supported by codex exec", () => {
  const args = codexExecArgs("/tmp/drama-project", [
    "/tmp/reference.png",
  ]);
  assert.deepEqual(args.slice(0, 2), ["exec", "--ephemeral"]);
  assert.equal(args.includes("--ask-for-approval"), false);
  assert.deepEqual(args.slice(-3), ["-i", "/tmp/reference.png", "-"]);
});

test("image downloads fail fast when a CDN connection stalls", () => {
  const args = imageDownloadCurlArgs(
    "https://cdn.example.com/storyboard.png",
    "/tmp/storyboard.png",
  );
  assert.deepEqual(
    args.slice(args.indexOf("--speed-limit"), args.indexOf("--max-time") + 2),
    ["--speed-limit", "8192", "--speed-time", "30", "--max-time", "300"],
  );
  assert.equal(args[args.indexOf("--retry") + 1], "2");
});

test("asset slots persist GRS task ids so failed downloads can resume", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-grs-resume-"));
  const database = new DramaDatabase(join(root, "resume.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("GRS续传", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const [shot] = database.importStoryboardDocument(
    project.id,
    33,
    parseStoryboardDocument(`场景33-1 shot 01 营地 日/外
【出场道具】陶锅
【场景描述】营地操作台。`),
  );
  const slot = database
    .storyboardSlotsForShot(shot.id)
    .find((item) => item.entityName === "陶锅");
  database.updateStoryboardAssetSlot(slot.id, {
    state: "generation_failed",
    generationProvider: "grsai",
    providerTaskId: "grs-task-123",
    generationProgress: 100,
    generationError: "下载网络失败",
  });
  const saved = database.getStoryboardAssetSlot(slot.id);
  assert.equal(saved.providerTaskId, "grs-task-123");
  assert.equal(saved.generationProgress, 100);
});

test("reimporting an episode removes deleted shots and resets changed in-flight content", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-storyboard-sync-"));
  const database = new DramaDatabase(join(root, "sync.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("分镜同步", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const original = parseStoryboardDocument(`场景35-1 shot 01 密林 日/外
【出场人物】张煜
【场景描述】张煜穿过密林。

场景35-2 shot 02 河谷 日/外
【出场人物】张煜
【出场道具】旧背包
【场景描述】张煜走到河谷。`);
  const imported = database.importStoryboardDocument(project.id, 35, original);
  const removedShotId = imported[1].id;
  assert.equal(database.listStoryboardShots(project.id, 35).length, 2);
  database.updateStoryboardShot(imported[0].id, {
    status: "generating",
    promptPath: join(root, "active.prompt.md"),
  });

  const revised = parseStoryboardDocument(`场景35-1 shot 01 密林 日/外
【出场人物】张煜
【场景描述】张煜改从另一条路穿过密林。`);
  database.importStoryboardDocument(project.id, 35, revised);

  const remaining = database.listStoryboardShots(project.id, 35);
  assert.deepEqual(remaining.map((shot) => shot.shotNumber), [1]);
  assert.match(remaining[0].sourceText, /另一条路/);
  assert.equal(remaining[0].status, "needs_assets");
  assert.equal(remaining[0].promptPath, null);
  assert.equal(database.getStoryboardShot(removedShotId), null);
  assert.equal(
    database
      .listStoryboardAssetSlots(project.id, 35)
      .some((slot) => slot.entityName === "旧背包"),
    false,
  );
});

test("turns every shot into one color-pencil 8-panel job and blocks kept empty asset slots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-storyboard-"));
  const database = new DramaDatabase(join(root, "storyboard.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("彩铅分镜", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const source = `场景21-1 shot 01 婆罗国营地 夜/外
【出场人物】阿宁、队长
【出场道具】火把
【场景描述】潮湿营地，火光摇曳。
00:00-00:03 阿宁回头。

场景21-2 shot 02 婆罗国营地入口 夜/外
【出场人物】阿宁
【出场道具】无
【场景描述】营地入口连接内部篝火区。
00:00-00:03 阿宁跑入营地入口。`;
  const parsed = parseStoryboardDocument(source);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed.map((shot) => shot.shotNumber), [1, 2]);
  assert.deepEqual(parsed[0].characters, ["阿宁", "队长"]);
  assert.deepEqual(parsed[0].props, ["火把"]);

  const shots = database.importStoryboardDocument(project.id, 1, parsed);
  assert.equal(shots.length, 2);
  assert.equal(shots[0].status, "needs_assets");
  const slots = database.listStoryboardAssetSlots(project.id, 1);
  const queuePath = writeAssetGenerationQueue(project, 1, slots, shots);
  const assetQueue = JSON.parse(
    await import("node:fs/promises").then(({ readFile }) =>
      readFile(queuePath, "utf8"),
    ),
  );
  assert.equal(assetQueue.status, "needs_generation");
  const propJob = assetQueue.pending.find(
    (item) => item.kind === "prop" && item.entityName === "火把",
  );
  assert.match(propJob.instruction, /横向 16:9/);
  assert.match(propJob.instruction, /纯灰色摄影棚背景/);
  assert.match(propJob.instruction, /正视图、侧视图、背视图/);
  const sceneJob = assetQueue.pending.find(
    (item) => item.kind === "scene" && item.entityName === "婆罗国营地",
  );
  const reverseSceneJob = assetQueue.pending.find(
    (item) =>
      item.kind === "scene" && item.entityName === "婆罗国营地·反面",
  );
  assert.ok(reverseSceneJob);
  assert.match(reverseSceneJob.instruction, /反面机位/);
  assert.match(reverseSceneJob.instruction, /不是第二个地点/);
  assert.equal(reverseSceneJob.referencePolicy, "exact_episode_front_only");
  assert.equal(reverseSceneJob.blockedUntilFrontReady, true);
  assert.equal(
    reverseSceneJob.requiredFrontSlotId,
    sceneJob.slotId,
  );
  assert.match(sceneJob.instruction, /无人物环境资产参考图/);
  assert.match(sceneJob.instruction, /同一母场景的关联区域：婆罗国营地入口/);
  assert.match(sceneJob.instruction, /共享建筑\/地形结构逻辑/);
  assert.match(sceneJob.instruction, /同一空间中可连续到达的相邻区域/);
  assert.match(sceneJob.instruction, /至少保留 3 个可交叉定位的空间锚点/);
  assert.match(sceneJob.instruction, /场景设定与原文剧情依据/);
  assert.match(sceneJob.instruction, /原文场景动作依据/);

  for (const slot of slots) {
    database.updateStoryboardAssetSlot(
      slot.id,
      slot.entityName === "火把"
        ? { state: "ignored", imagePath: null }
        : {
            state: "uploaded",
            imagePath: join(root, `${slot.kind}-${slot.entityName}.png`),
          },
    );
  }
  assert.equal(database.getStoryboardShot(shots[0].id).status, "ready");

  database.importStoryboardDocument(project.id, 2, parsed);
  const episode2Slots = database.listStoryboardAssetSlots(project.id, 2);
  const inheritedCharacter = episode2Slots.find(
    (slot) => slot.kind === "character" && slot.entityName === "阿宁",
  );
  assert.equal(inheritedCharacter.state, "inherited");
  assert.equal(inheritedCharacter.inheritedFromEpisode, 1);
  assert.match(inheritedCharacter.imagePath, /character-阿宁\.png/);
  assert.equal(
    episode2Slots.find(
      (slot) => slot.kind === "prop" && slot.entityName === "火把",
    ).state,
    "needs_generation",
  );

  database.importStoryboardDocument(project.id, 3, parsed);
  const episode3Character = database
    .listStoryboardAssetSlots(project.id, 3)
    .find(
      (slot) => slot.kind === "character" && slot.entityName === "阿宁",
    );
  assert.equal(episode3Character.inheritedFromEpisode, 1);
  database.updateStoryboardAssetSlot(inheritedCharacter.id, {
    state: "uploaded",
    imagePath: join(root, "EP002-character-阿宁.png"),
    inheritedFromSlotId: null,
  });
  database.propagateStoryboardAssetToLaterEpisodes(inheritedCharacter.id);
  const relinkedEpisode3Character = database.getStoryboardAssetSlot(
    episode3Character.id,
  );
  assert.equal(relinkedEpisode3Character.state, "inherited");
  assert.equal(relinkedEpisode3Character.inheritedFromEpisode, 2);
  assert.match(
    relinkedEpisode3Character.imagePath,
    /EP002-character-阿宁\.png/,
  );

  const references = database
    .storyboardSlotsForShot(shots[0].id)
    .filter((slot) => slot.state !== "ignored");
  const prompt = buildStoryboardPrompt(
    database.getStoryboardShot(shots[0].id),
    references,
  );
  assert.match(prompt, /先做导演拆镜取舍/);
  assert.match(prompt, /横向9:8/);
  assert.match(prompt, /严格4列×2行/);
  assert.match(prompt, /完整写实彩色铅笔画/);
  assert.match(prompt, /每格是一个不可由相邻格替代的竖屏关键画格/);
  assert.match(prompt, /no photorealistic image/);
  assert.doesNotMatch(prompt, /原 15 秒 shot 全文/);
  assert.equal((prompt.match(/^格\d+｜/gm) ?? []).length, 8);
  assert.ok(prompt.length < 8_000);

  const promptPath = writeStoryboardPrompt(
    project,
    database.getStoryboardShot(shots[0].id),
    references,
  );
  database.updateStoryboardShot(shots[0].id, {
    status: "prompt_ready",
    promptPath,
  });
  const jobPath = writeStoryboardGenerationQueue(project, 1, [
    {
      shot: database.getStoryboardShot(shots[0].id),
      promptPath,
      references,
    },
  ]);
  const job = JSON.parse(
    await import("node:fs/promises").then(({ readFile }) =>
      readFile(jobPath, "utf8"),
    ),
  );
  assert.equal(job.jobs.length, 1);
  assert.match(job.rule, /一段 shot 对应一张/);
  assert.match(job.style, /15秒八宫格使用完整写实彩色铅笔画风/);
  assert.match(job.style, /30秒角色站位图使用真人实拍电影剧照风格/);
});

test("storyboard lineage freezes stale prompts and binds generation to the current approved script", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-storyboard-lineage-"));
  const database = new DramaDatabase(join(root, "lineage.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("血缘校验", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const parsed = parseStoryboardDocument(`场景1-1 shot 01 海边 日/外
【出场人物】张煜
【出场道具】无
【场景描述】张煜站在海边。
00:00-00:03 张煜抬头。`);

  database.importStoryboardDocument(project.id, 1, parsed);
  assert.equal(database.storyboardLineageCheck(project.id, 1).valid, true);
  const preApprovalAsset = database.listStoryboardAssetSlots(project.id, 1)[0];
  database.updateStoryboardAssetSlot(preApprovalAsset.id, {
    state: "generated",
    imagePath: join(root, "old-script-asset.png"),
    generationProvider: "codex",
    generationProgress: 100,
  });

  const scriptDirectory = join(root, "EP001-005", "approved");
  await mkdir(scriptDirectory, { recursive: true });
  const scriptPath = join(scriptDirectory, "creator-approved-final.txt");
  const scriptText = "第1集\n张煜：开始。\n";
  await writeFile(scriptPath, scriptText, "utf8");
  const otherScriptPath = join(scriptDirectory, "another-creator-approved-final.txt");
  const otherScriptText = "第2集\n张煜：继续。\n";
  await writeFile(otherScriptPath, otherScriptText, "utf8");
  const batchPath = join(root, "batch-v1.json");
  const batchText = JSON.stringify({ data: { scripts: [{ episode: 1 }] } });
  await writeFile(batchPath, batchText, "utf8");
  const batch = database.createWritingArtifact({
    projectId: project.id,
    kind: "episode_batch",
    scopeKey: "EP001-005",
    path: batchPath,
    checksum: digest(batchText),
    metadata: {
      episodeNumbers: [1, 2],
      textFiles: [
        { path: otherScriptPath, sha256: digest(otherScriptText) },
        { path: scriptPath, sha256: digest(scriptText) },
      ],
    },
  });
  database.upsertEpisodeWritingState(project.id, 1, {
    status: "approved",
    approvedArtifactId: batch.id,
  });
  database.upsertEpisodeWritingState(project.id, 1, {
    status: "awaiting_human",
    approvedArtifactId: null,
  });
  assert.equal(database.getEpisodeWritingState(project.id, 1).approvedArtifactId, null);
  database.upsertEpisodeWritingState(project.id, 1, {
    status: "approved",
    approvedArtifactId: batch.id,
  });
  database.promoteWritingArtifact(batch.id);
  assert.equal(database.getStoryboardShot(database.listStoryboardShots(project.id, 1)[0].id).lineageStatus, "stale");
  const invalidatedAsset = database.getStoryboardAssetSlot(preApprovalAsset.id);
  assert.equal(invalidatedAsset.state, "needs_generation");
  assert.equal(invalidatedAsset.imagePath, null);
  assert.equal(invalidatedAsset.generationProvider, null);
  assert.equal(database.storyboardLineageCheck(project.id, 1).valid, false);

  const breakdownPath = join(root, "breakdown-v1.json");
  const breakdownText = JSON.stringify({ data: { episodes: [{ episode: 1 }] } });
  await writeFile(breakdownPath, breakdownText, "utf8");
  const breakdown = database.createWritingArtifact({
    projectId: project.id,
    kind: "shot_breakdown",
    scopeKey: "EP001-005",
    path: breakdownPath,
    checksum: digest(breakdownText),
    metadata: { episodeNumbers: [1] },
    inputArtifactIds: [batch.id],
  });
  database.importStoryboardDocument(project.id, 1, parsed, {
    status: "verified",
    sourceArtifactId: batch.id,
    sourceArtifactVersion: batch.version,
    sourceArtifactChecksum: batch.checksum,
    sourceScriptPath: scriptPath,
    sourceScriptSha256: digest(scriptText),
    breakdownArtifactId: breakdown.id,
    breakdownArtifactVersion: breakdown.version,
    breakdownArtifactChecksum: breakdown.checksum,
  });
  const verified = database.storyboardLineageCheck(project.id, 1);
  assert.equal(verified.valid, true);
  assert.equal(verified.sourceArtifactId, batch.id);
  const currentAsset = database.listStoryboardAssetSlots(project.id, 1)[0];
  database.updateStoryboardAssetSlot(currentAsset.id, {
    state: "generated",
    imagePath: join(root, "current-but-regenerated-script-asset.png"),
    generationProvider: "codex",
    generationProgress: 100,
  });
  database.updateStoryboardShot(database.listStoryboardShots(project.id, 1)[0].id, {
    status: "generated",
    outputPath: join(root, "current-but-stale-shot.png"),
  });
  database.invalidateStoryboardEpisodes(project.id, [1], batch.id);
  assert.equal(database.getStoryboardAssetSlot(currentAsset.id).state, "needs_generation");
  const resetCurrentShot = database.listStoryboardShots(project.id, 1)[0];
  assert.equal(resetCurrentShot.status, "needs_assets");
  assert.equal(resetCurrentShot.outputPath, null);

  await writeFile(scriptPath, `${scriptText}外部篡改`, "utf8");
  assert.match(
    database.storyboardLineageCheck(project.id, 1).error,
    /单集 TXT 被外部修改/,
  );
  assert.throws(
    () => database.updateStoryboardShot(
      database.listStoryboardShots(project.id, 1)[0].id,
      { outputPath: join(root, "stale.png") },
    ),
    /单集 TXT 被外部修改/,
  );
});

test("storyboard generation ignores deleted frames and obsolete unlinked asset slots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-storyboard-asset-preflight-"));
  const database = new DramaDatabase(join(root, "storyboard.sqlite"));
  const project = database.createProject("资产删除语义", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const [shot] = database.importStoryboardDocument(
    project.id,
    2,
    parseStoryboardDocument(`场景2-1 shot 01 营地 日/外
【出场人物】张煜
【场景描述】张煜站在营地中央。
【30秒分秒运镜及切镜视频提示词】
00:00-00:30 张煜环顾营地。`),
  );
  const slots = database.listStoryboardAssetSlots(project.id, 2);
  const linkedSlotIds = new Set(shot.assetSlotIds);
  const obsoleteSlot = slots.find((slot) => !linkedSlotIds.has(slot.id));
  const characterSlot = slots.find(
    (slot) => linkedSlotIds.has(slot.id) && slot.kind === "character",
  );
  const sceneSlots = slots.filter(
    (slot) => linkedSlotIds.has(slot.id) && slot.kind === "scene",
  );
  assert.ok(obsoleteSlot);
  assert.equal(obsoleteSlot.state, "needs_generation");
  assert.ok(characterSlot?.characterLookId);
  assert.equal(sceneSlots.length, 2);

  const queuedAssetSlotIds = [];
  const adapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 1, 1)],
    ["xiaoyunque", new MockPlatformAdapter("xiaoyunque", () => 1, 1)],
  ]);
  const scheduler = new Scheduler(database, (platform) => adapters.get(platform));
  const app = await buildApp({
    database,
    scheduler,
    adapter: (platform) => adapters.get(platform),
    assetGenerator: {
      preflight() {},
      preflightProjectAssets() {},
      enqueue(_projectId, _episodeNumber, slotIds) {
        queuedAssetSlotIds.push(...(slotIds ?? []));
        return slotIds?.length ?? 0;
      },
      enqueueProjectAssets(_projectId, slotIds) {
        queuedAssetSlotIds.push(...(slotIds ?? []));
        return slotIds?.length ?? 0;
      },
    },
  });
  t.after(async () => {
    scheduler.stop();
    await app.close();
    database.close();
  });

  const deleted = await app.inject({
    method: "DELETE",
    url: `/api/storyboard-assets/${characterSlot.id}`,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().state, "ignored");

  const frontScenePath = join(root, "front-scene.png");
  await writeFile(frontScenePath, "front scene");
  database.updateStoryboardAssetSlot(sceneSlots[0].id, {
    state: "uploaded",
    imagePath: frontScenePath,
  });
  const generated = await app.inject({
    method: "POST",
    url: "/api/storyboards/generate-assets",
    payload: {
      projectId: project.id,
      episodeNumber: 2,
      provider: "codex",
    },
  });
  assert.equal(generated.statusCode, 200, generated.body);
  assert.deepEqual(queuedAssetSlotIds, [sceneSlots[1].id]);

  const reverseScenePath = join(root, "reverse-scene.png");
  await writeFile(reverseScenePath, "reverse scene");
  database.updateStoryboardAssetSlot(sceneSlots[1].id, {
    state: "uploaded",
    imagePath: reverseScenePath,
  });
  const prepared = await app.inject({
    method: "POST",
    url: "/api/storyboards/prepare",
    payload: {
      projectId: project.id,
      episodeNumber: 2,
      provider: "codex",
    },
  });
  assert.equal(prepared.statusCode, 200, prepared.body);
  assert.equal(prepared.json().status, "prompt_ready");
  assert.equal(database.getStoryboardAssetSlot(obsoleteSlot.id).state, "needs_generation");
  assert.equal(database.getStoryboardAssetSlot(characterSlot.id).state, "ignored");
});

test("scene asset prompts exclude violent plot actions that trigger image moderation", () => {
  const slot = {
    id: "scene-cliff",
    kind: "scene",
    entityName: "山崖·崖壁",
  };
  const shot = {
    id: "shot-1",
    episodeNumber: 33,
    shotNumber: 1,
    title: "场景33-1 shot 01 山崖·崖壁 日/外",
    assetSlotIds: [slot.id],
    sourceText: `场景33-1 shot 01 山崖·崖壁 日/外
【场景描述】
夕阳斜照近乎垂直的风化崖壁，粗糙页岩层向高处延伸。
【出场人物】
张煜、沈酥月
【剧本】
铁箭射入山羊脖颈，鲜血顺着岩石淌下，山羊尸体卡在岩缝。
【光影】
夕阳从镜头左后上方斜照崖壁，冷柔天光保留岩层纹理。`,
  };
  const prompt = buildAssetGenerationPrompt(slot, [shot], [slot]);
  assert.match(prompt, /场景空间与环境：夕阳斜照近乎垂直的风化崖壁/);
  assert.match(prompt, /环境光线：夕阳从镜头左后上方斜照崖壁/);
  assert.match(prompt, /动作只用于反推空间/);
  assert.doesNotMatch(prompt, /鲜血|尸体|射入|脖颈/);
});

test("scene asset prompts read five-layer lighting from a 30-second timeline without a pre-script light block", () => {
  const slot = {
    id: "scene-bamboo-light",
    kind: "scene",
    entityName: "竹林溪边",
  };
  const shot = {
    id: "shot-light",
    episodeNumber: 36,
    shotNumber: 1,
    title: "场景36-1 shot 01 竹林溪边 日/外",
    assetSlotIds: [slot.id],
    sourceText: `场景36-1 shot 01 竹林溪边 日/外
【场景描述】场景东侧林冠打开，溪水沿场景西侧流过。
【剧本】△张煜沿溪边停步。
【30秒分秒运镜及切镜视频提示词】
00:00-00:30 【构图】中景；【镜头状态】固定；【人物动作】张煜停步；对白：无；【光影】环境光：5600K天空漫射从场景东侧上方覆盖林地；主光：5600K日光从场景东侧高位塑形；辅光：5600K溪面反射从场景西侧下方回填；轮廓光：无独立轮廓光，由5600K日光形成肩线分离；顶光：无独立顶光，由5600K天空漫射形成垂直照度；音效：溪水声。`,
  };
  const prompt = buildAssetGenerationPrompt(slot, [shot], [slot]);
  assert.match(prompt, /环境光线：环境光：5600K天空漫射从场景东侧上方覆盖林地/);
  assert.doesNotMatch(shot.sourceText.split("【剧本】")[0], /【光影】/);
});

test("scene asset prompts derive fixed work zones from original script actions", () => {
  const slot = {
    id: "scene-oil-press",
    kind: "scene",
    entityName: "营地·榨油台",
  };
  const shot = {
    id: "oil-shot",
    episodeNumber: 44,
    shotNumber: 2,
    title: "场景44-2 shot 02 营地·榨油台 午后/外",
    assetSlotIds: [slot.id],
    sourceText: `场景44-2 shot 02 营地·榨油台 午后/外
【场景描述】
营地外侧的榨油工作区。
【剧本】
△ 水车一遍遍带动木锤，木楞只进去一小截，接油空碗放在小孔下方。
△ 两人转去旁侧捏陶区，一滴深色油液终于落进碗心。
张煜：以后在石屋里做双炉灶和温泉池。
【光影】
午后天空光从左前方照入。`,
  };
  const prompt = buildAssetGenerationPrompt(slot, [shot], [slot]);
  assert.match(prompt, /原文场景动作依据：水车一遍遍带动木锤/);
  assert.match(prompt, /接油空碗放在小孔下方/);
  assert.match(prompt, /旁侧捏陶区/);
  assert.match(prompt, /水车动力端、榨油台\/木锤\/接油区和相邻捏陶工作区/);
  assert.doesNotMatch(prompt, /以后在石屋里做双炉灶和温泉池/);
});

test("scene asset prompts preserve explicit high-ground to lower-mud-pit topology", () => {
  const slot = {
    id: "scene-slope-mouth",
    kind: "scene",
    entityName: "湾鳄海岸坡口",
  };
  const shot = {
    id: "shot-slope-mouth",
    episodeNumber: 62,
    shotNumber: 1,
    title: "场景62-1 shot 01 湾鳄海岸坡口 黄昏/外",
    assetSlotIds: [slot.id],
    sourceText: `【场景描述】黄昏坡口俯接下方湿地海岸，泥潭堵住下坡路径，山脚浅海反光。
【出场人物】张煜、沈酥月、湾鳄群
【人物位置】张煜与沈酥月在高处观察；湾鳄群位于坡下泥潭。
【剧本】△ 两人从高地看向湿地中的湾鳄群。`,
  };
  const prompt = buildAssetGenerationPrompt(slot, [shot], [slot]);
  assert.match(prompt, /垂直地形拓扑是本场景的剧情硬事实/);
  assert.match(prompt, /上层观察／站立平台—陡坡或土石坡坎—下层危险区/);
  assert.match(prompt, /至少形成一个成年人身高的可见落差/);
  assert.match(prompt, /不能仅靠前景、中景、后景或大小透视假装高低/);
  assert.match(prompt, /高处观察.*坡下泥潭/);
  assert.match(prompt, /flattened terrain/);
});

test("30-second storyboard prompt selects dramatic beats instead of fixed interval sampling", () => {
  const shot = {
    id: "shot-30",
    shotNumber: 1,
    title: "场景44-2 shot 01 营地·榨油台 午后/外",
    sourceText: `场景44-2 shot 01 营地·榨油台 午后/外
【出场人物】张煜、沈酥月
【出场道具】铁锤、陶碗
【人物位置】画面前景：陶碗在接油孔下；画面中景：张煜右、沈酥月左；画面后景：水车转动。
00:00-00:04 【构图】榨油台中全景；【镜头状态】横向移镜，随木锤前伸向右平移并停在张煜与榨油台的关系构图；【人物动作】水车带动木锤，张煜抬起铁锤；对白：无；【光影】午后侧光；音效：木锤声。
00:04-00:08 【构图】灰粒特写；【人物动作】沈酥月按住锤柄，灰粒从台边坠下；对白：沈酥月：“别砸！”；【光影】侧光；音效：骤停声。
00:08-00:12 【构图】低机位中景；【人物动作】张煜擦净台面，确认只是表层灰屑；对白：无；【光影】侧光；音效：摩擦声。
00:12-00:17 【构图】木板近景；【人物动作】张煜推近底座并垫入第四块木板；对白：张煜：“让水车慢慢压。”；【光影】侧光；音效：木板声。
00:17-00:21 【构图】木锤侧面中近景；【人物动作】木锤短促撞击，木楞被压得更深；对白：无；【光影】侧光；音效：撞击声。
00:21-00:25 【构图】双人中景；【人物动作】沈酥月修完一圈陶胚后回头看空碗；对白：无；【光影】侧光；音效：陶刀声。
00:25-00:28 【构图】接油孔特写；【人物动作】一滴深色油液从小孔坠下并落进陶碗；对白：无；【光影】侧光；音效：滴落声。
00:28-00:30 【构图】双人近景；【人物动作】沈酥月扔下陶刀转向张煜，张煜看向碗心；对白：沈酥月：“出油了！”；【光影】侧光；音效：陶刀落地声。`,
  };
  const prompt = buildStoryboardPrompt(shot, []);
  const frames = prompt.match(/^格\d+｜.*$/gm) ?? [];
  assert.equal(frames.length, 8);
  assert.match(prompt, /当前 30 秒 Shot/);
  assert.match(prompt, /叙事任务：空间、人物与当前任务定向/);
  assert.match(prompt, /叙事任务：动作结果、直接反应与连场出口/);
  assert.match(prompt, /摄影落点：横向移镜/);
  assert.match(prompt, /摄影变化锁/);
  assert.match(prompt, /景别选择锁：人物剧情默认用中全景、中景、中近景或近景/);
  assert.match(frames.at(-1), /00:30\.0/);
  assert.match(frames.at(-1), /主语：沈酥月/);
  assert.doesNotMatch(prompt, /00:02\.1/);
  assert.equal(new Set(frames).size, 8);
});

test("Seedance 2.5 shots use one live-action slightly high-angle 16:9 staging frame", () => {
  const shot = {
    id: "shot-30-staging",
    breakdownMode: "30s",
    episodeNumber: 44,
    shotNumber: 2,
    title: "场景44-2 shot 02 营地·榨油台 午后/外",
    sourceText: `场景44-2 shot 02 营地·榨油台 午后/外
【场景描述】榨油台位于营地外侧。
【出场人物】张煜、沈酥月
【出场道具】铁锤、陶碗
【人物位置】画面前景：陶碗；画面中景：张煜在右、沈酥月在左；画面后景：水车。
故事分镜参考图：
【30秒分秒运镜及切镜视频提示词】
00:00-00:30 【构图】双人全景；【镜头状态】固定广角；【人物动作】两人查看陶碗；对白：无；【光影】午后侧光；音效：水车声。`,
  };
  assert.equal(storyboardReferenceKind(shot), "character_staging");
  assert.deepEqual(storyboardReferenceSpec(shot), {
    kind: "character_staging",
    label: "角色站位参考图",
    fieldLabel: "角色站位参考图：",
    shortLabel: "角色站位图",
    fileSuffix: "staging-map",
    aspectRatio: "16:9",
    width: 1600,
    height: 900,
  });
  const prompt = buildStoryboardPrompt(shot, []);
  assert.match(prompt, /不是八宫格/);
  assert.match(prompt, /横向 16:9 单幅图/);
  assert.match(prompt, /24–28mm广角/);
  assert.match(prompt, /轻微俯视约15度/);
  assert.match(prompt, /真人实拍电影剧照/);
  assert.match(prompt, /画面禁止任何文字，包括姓名标签/);
  assert.match(prompt, /每个具名角色在整张图中必须且只能出现一次/);
  assert.match(prompt, /张煜、沈酥月/);
  assert.doesNotMatch(prompt, /^格\d+｜/m);
});

test("30-second visual references can be freely switched between storyboard modes", () => {
  const base = {
    id: "shot-manual-board",
    breakdownMode: "30s",
    episodeNumber: 44,
    shotNumber: 3,
    title: "场景44-3 shot 03 营地 午后/外",
    sourceText: `场景44-3 shot 03 营地 午后/外
【出场人物】张煜、沈酥月
【出场道具】陶碗
【30秒分秒运镜及切镜视频提示词】
00:00-00:10 【构图】双人全景；【镜头状态】固定；【人物动作】两人走向陶碗；对白：无；【光影】侧光；音效：脚步声。
00:10-00:20 【构图】中景；【镜头状态】推进；【人物动作】张煜拿起陶碗；对白：无；【光影】侧光；音效：陶碗声。
00:20-00:30 【构图】双人近景；【镜头状态】固定；【人物动作】沈酥月看向碗心后抬眼；对白：沈酥月：“出油了”；【光影】侧光；音效：风声。`,
  };
  const whiteModel = { ...base, referenceKind: "white_model" };
  assert.equal(storyboardReferenceKind(whiteModel), "white_model");
  assert.equal(storyboardReferenceSpec(whiteModel).shortLabel, "白膜故事板");
  assert.match(buildStoryboardPrompt(whiteModel, []), /4列×2行的白膜故事板/);
  assert.match(buildStoryboardPrompt(whiteModel, []), /必须全部是清晰简体中文/);

  const lineArt = { ...base, referenceKind: "line_art" };
  assert.equal(storyboardReferenceKind(lineArt), "line_art");
  assert.equal(storyboardReferenceSpec(lineArt).shortLabel, "线稿故事板");
  const lineArtPrompt = buildStoryboardPrompt(lineArt, []);
  assert.match(lineArtPrompt, /固定3列×3行、恰好九格/);
  assert.match(lineArtPrompt, /禁止英文、拼音、字母编号/);
  assert.equal(lineArtPrompt.match(/^镜[一二三四五六七八九]｜/gm)?.length, 9);

  const eightPanel = { ...base, referenceKind: "eight_panel" };
  assert.equal(storyboardReferenceKind(eightPanel), "eight_panel");
  assert.equal(storyboardReferenceSpec(eightPanel).shortLabel, "八宫格");
  const eightPanelPrompt = buildStoryboardPrompt(eightPanel, []);
  assert.match(eightPanelPrompt, /4列×2行/);
  assert.match(eightPanelPrompt, /八宫格/);
});

test("episode staging collapses repeated physical scenes and unions the full cast", () => {
  const makeShot = (id, shotNumber, characters, action) => ({
    id,
    breakdownMode: "30s",
    episodeNumber: 58,
    shotNumber,
    title: `场景58-${shotNumber} shot ${String(shotNumber).padStart(2, "0")} 南侧雨林高地·林脊 日/外`,
    sourceText: `【场景描述】\n场景名称：南侧雨林高地·林脊\n林脊贯穿南北，树线与山脊形成固定轴线。\n【出场人物】${characters.join("、")}\n【出场道具】无\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】全景；【人物动作】${action}；对白：无；【光影】日光；音效：风声。`,
  });
  const groups = buildEpisodeStagingSceneGroups([
    makeShot("scene-shot-1", 1, ["张煜", "沈酥月"], "张煜和沈酥月沿林脊向前"),
    makeShot("scene-shot-2", 2, ["张煜", "李英贤"], "张煜停步，李英贤从树线后走出"),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].representativeShotId, "scene-shot-1");
  assert.deepEqual(groups[0].shotNumbers, [1, 2]);
  assert.deepEqual(new Set(groups[0].characterNames), new Set(["张煜", "沈酥月", "李英贤"]));
});

test("30-second staging, white-model, and line-art deliveries persist independently", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-independent-boards-"));
  const database = new DramaDatabase(join(root, "boards.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("独立交付验证", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const [shot] = database.importStoryboardDocument(
    project.id,
    44,
    parseStoryboardDocument(`
场景44-3 shot 03 营地 午后/外

【出场人物】
张煜、沈酥月

【出场道具】
陶碗

【30秒分秒运镜及切镜视频提示词】
00:00-00:30 两人走到陶碗前，张煜拿起陶碗，沈酥月抬眼看他。
`),
  );
  const stagingPath = join(project.rootPath, "staging.png");
  const whiteModelPath = join(project.rootPath, "white-model.png");
  const lineArtPath = join(project.rootPath, "line-art.png");
  const stagingFrame = {
    id: "staging-frame-1",
    sceneIndex: 0,
    sceneName: "营地站位",
    timeRange: "00:00-00:30",
    characterNames: ["张煜", "沈酥月"],
    propNames: ["陶碗"],
    promptPath: null,
    outputPath: stagingPath,
    validationPath: null,
    status: "generated",
    error: null,
  };

  database.updateStoryboardShot(shot.id, {
    referenceKind: "character_staging",
    status: "generated",
    outputPath: stagingPath,
    stagingFrames: [stagingFrame],
  });
  database.updateStoryboardShot(shot.id, {
    referenceKind: "white_model",
    status: "ready",
    outputPath: null,
    validationPath: null,
    stagingFrames: [],
  });
  database.updateStoryboardShot(shot.id, {
    status: "generated",
    outputPath: whiteModelPath,
  });
  database.updateStoryboardShot(shot.id, {
    referenceKind: "line_art",
    status: "ready",
    outputPath: null,
    validationPath: null,
    stagingFrames: [],
  });
  database.updateStoryboardShot(shot.id, {
    status: "generated",
    outputPath: lineArtPath,
  });

  const deliveries = database.getStoryboardShot(shot.id).referenceDeliveries;
  assert.equal(
    deliveries.find((delivery) => delivery.kind === "character_staging")?.outputPath,
    stagingPath,
  );
  assert.equal(
    deliveries.find((delivery) => delivery.kind === "character_staging")?.stagingFrames[0]?.outputPath,
    stagingPath,
  );
  assert.equal(
    deliveries.find((delivery) => delivery.kind === "white_model")?.outputPath,
    whiteModelPath,
  );
  assert.equal(
    deliveries.find((delivery) => delivery.kind === "line_art")?.outputPath,
    lineArtPath,
  );
});

test("character staging uses one spatial anchor but includes the complete physical-scene cast", () => {
  const shot = {
    id: "shot-staging-keyframe",
    breakdownMode: "30s",
    episodeNumber: 62,
    shotNumber: 3,
    title: "场景62-3 shot 03 温热沙坑 黄昏/外",
    sourceText: `【场景描述】温热沙坑贴近山体，洞口只在画面右后侧。
【出场人物】张煜、沈酥月、阿花、阿珍、湾鳄首领
【人物位置】张煜左前，沈酥月右中，湾鳄首领后景。
【剧本】湾鳄首领倒在沙坑外。阿花、阿珍靠近毒肉，张煜横刀把它们推回去。
【30秒分秒运镜及切镜视频提示词】
00:00-00:10 【构图】全景；【人物动作】湾鳄首领朝两人压下；对白：无。
00:10-00:20 【构图】中景；【人物动作】张煜抱着沈酥月落进沙坑，首领倒在沙坑外；对白：无。
00:20-00:27 【构图】中全景；【人物动作】阿花、阿珍闻着毒肉靠近，张煜横刀挡住，把两只幼兽推回去；对白：无。
00:27-00:30 【构图】中全景；【人物动作】张煜刀身横在两只幼兽与毒肉之间，目光盯住阿花、阿珍；沈酥月坐在沙坑里看向张煜；湾鳄首领倒在沙坑外地面；对白：张煜：“谁都不许吃。”。`,
  };
  const prompt = buildStoryboardPrompt(shot, []);
  assert.match(prompt, /完整剧情的全角色调度总览/);
  assert.match(prompt, /00:27-00:30/);
  assert.match(prompt, /张煜刀身横在两只幼兽与毒肉之间/);
  assert.match(prompt, /凡在该场景剧情前段、中段或后段实际出现的角色都必须同时入图/);
  assert.match(prompt, /不得用残影或同一人物多个版本表达过程/);
  assert.match(prompt, /正在看向的具体对象/);
  assert.match(prompt, /湾鳄都不得卡在洞壁\/墙体上/);
  assert.match(prompt, /crocodile stuck in wall/);
});

test("multi-scene staging unions every physical participant and excludes screen-only people", () => {
  const shot = {
    id: "shot-scene-cast-union",
    breakdownMode: "30s",
    episodeNumber: 88,
    shotNumber: 1,
    title: "场景88-1 shot 01 营地与监控台 日/内外",
    sourceText: `【场景描述】
场景名称：石屋营地
石屋、水车和院落形成连续空间。
场景名称：监控台
操作台与监控墙位于室内。
【出场人物】张煜、沈酥月、小肥、萧宁
【出场道具】木盆
【30秒分秒运镜及切镜视频提示词】
00:00-00:08 【构图】张煜站在营地左侧；【人物动作】张煜双脚站稳看向水车；对白：无。
00:08-00:16 【构图】沈酥月位于右侧，小肥位于树上；【人物动作】沈酥月从右侧走入院落，小肥从树枝飞到水车上方；对白：无。
00:16-00:30 【构图】萧宁位于监控台中央，监控屏内显示张煜、沈酥月和小肥；【人物动作】镜头切至场景“监控台”；萧宁坐在操作台前看向监控墙；屏幕内张煜站在左侧，沈酥月走在右侧，小肥飞过水车；对白：无。`,
  };
  const plans = buildStagingScenePlans(shot);
  assert.deepEqual(plans.map((plan) => plan.sceneName), ["石屋营地", "监控台"]);
  assert.deepEqual(plans[0].characterNames, ["张煜", "沈酥月", "小肥"]);
  assert.deepEqual(plans[1].characterNames, ["萧宁"]);
  assert.match(plans[0].timeRange, /00:00-00:08/);
  assert.match(plans[0].timeRange, /00:08-00:16/);
});

test("monitor-room staging splits a generic cut embedded after a field action", () => {
  const shot = {
    id: "shot-monitor-generic-cut",
    breakdownMode: "30s",
    episodeNumber: 70,
    shotNumber: 2,
    title: "场景70-2 shot 02 山顶与监控台 日/内外",
    sourceText: `【场景描述】
场景名称：石头山顶
松土区与山崖位于室外。
场景名称：监控台
座椅、操作台与大屏位于室内。
【出场人物】张煜、沈酥月、小肥、虎头海雕、慕容晓月
【30秒分秒运镜及切镜视频提示词】
00:00-00:15 【构图】张煜与沈酥月在山顶左侧；小肥与虎头海雕在松土上方；【人物动作】小肥蹬离虎头海雕，张煜护住沈酥月后退；对白：无。
00:15-00:30 【构图】监控大屏显示松土中的虎头海雕；【人物动作】小肥落在崖边，虎头海雕睁眼。画面切到慕容晓月，她从座椅猛地站起、盯住大屏；对白：无。`,
  };
  const plans = buildStagingScenePlans(shot);
  assert.deepEqual(plans[0].characterNames, ["张煜", "沈酥月", "小肥", "虎头海雕"]);
  assert.deepEqual(plans[1].characterNames, ["慕容晓月"]);
});

test("collective cast roles receive exact deterministic headcounts", () => {
  const shot = {
    id: "shot-collective-counts",
    breakdownMode: "30s",
    episodeNumber: 75,
    shotNumber: 3,
    title: "场景75-3 shot 03 南越国木楼 日/外",
    sourceText: `【场景描述】场景名称：南越国木楼\n木楼与养殖区位于同一院落。\n【出场人物】刘长峰、尹昊、南越国队伍\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】刘长峰与尹昊在中景，南越国队伍在后景；【人物动作】刘长峰扶住围栏，尹昊砌石，南越国队伍在养殖区作业；对白：无。`,
  };
  const [plan] = buildStagingScenePlans(shot);
  const draft = buildLocalEditedStagingDraft(shot, [], [], undefined, plan);
  assert.equal(draft.characters.find((item) => item.name === "南越国队伍").count, "1组（恰好3名普通队员，不含已单列的具名人物）");
  assert.match(draft.imagePrompt, /物理存在的真人与动物总数恰好=5/);
});

test("monitor staging makes every screen free of people and animals", () => {
  const shot = {
    id: "shot-monitor-screen-clear",
    breakdownMode: "30s",
    episodeNumber: 75,
    shotNumber: 2,
    title: "场景75-2 shot 02 监控台 日/内",
    sourceText: `【场景描述】\n场景名称：监控台\n操作台与大屏位于室内。\n【出场人物】慕容晓月、总导演\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】慕容晓月与总导演站在大屏前；【人物动作】慕容晓月看向总导演，总导演回头；对白：无。`,
  };
  const [plan] = buildStagingScenePlans(shot);
  const draft = buildLocalEditedStagingDraft(shot, [], [], undefined, plan);
  assert.match(draft.imagePrompt, /所有大屏、小屏、平板、反光与回放区域内恰好0个人、0只动物/);
  assert.match(draft.imagePrompt, /非摄影式的抽象地图与几何信号/);
  assert.match(draft.imagePrompt, /原剧情对监控内容的描述已从本图场景合同中作废/);
  assert.match(draft.imagePrompt, /真人与动物总数恰好=2/);
});

test("monitor staging removes animals from scene descriptions and screen actions", () => {
  const shot = {
    id: "shot-monitor-description-scrub",
    breakdownMode: "30s",
    episodeNumber: 69,
    shotNumber: 1,
    title: "场景69-1 shot 01 监控台 日/内",
    sourceText: `【场景描述】\n场景名称：监控台\n大屏并列播放驼鹿牵引与踏树慢放。\n【出场人物】慕容晓月、罗导\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】慕容晓月在左、罗导在右，背景大屏播放驼鹿慢放；【人物动作】慕容晓月抬手沿屏幕中的驼鹿转向轨迹划过，罗导看完慢放后下令；对白：无。`,
  };
  const [plan] = buildStagingScenePlans(shot);
  const draft = buildLocalEditedStagingDraft(shot, [], [], undefined, plan);
  assert.match(draft.imagePrompt, /监控台：宽阔室内监控空间/);
  assert.doesNotMatch(draft.imagePrompt, /大屏并列播放驼鹿|背景大屏播放驼鹿|屏幕中的驼鹿/);
  assert.match(draft.imagePrompt, /屏内0人0动物/);
});

test("two scene weapons are assigned one per named holder with no third copy", () => {
  const shot = {
    id: "shot-two-weapons",
    breakdownMode: "30s",
    episodeNumber: 64,
    shotNumber: 1,
    title: "场景64-1 shot 01 海边山洞 晨/外",
    sourceText: `【场景描述】\n场景名称：海边山洞\n沙滩训练区。\n【出场人物】张煜、沈酥月\n【出场道具】重刀\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】张煜在左，沈酥月在右；【人物动作】沈酥月持重刀演练，张煜持刀跟学，两把重刀各自收回；对白：无。`,
  };
  const [plan] = buildStagingScenePlans(shot);
  const draft = buildLocalEditedStagingDraft(shot, [], [], undefined, plan);
  const prop = draft.props.find((item) => item.name === "重刀");
  assert.equal(prop.count, "两把");
  assert.equal(prop.owner, "张煜与沈酥月分别唯一持有");
  assert.match(prop.placement, /张煜持有1把，沈酥月持有1把/);
  assert.match(prop.placement, /不得.*复制第三把/);
});

test("staging prompts protect full-body margins and keep Shen and Li outfits distinct", () => {
  const shot = {
    id: "shot-rescue-outfits",
    breakdownMode: "30s",
    episodeNumber: 65,
    shotNumber: 1,
    title: "场景65-1 shot 01 救援点 日/外",
    sourceText: `【场景描述】\n场景名称：救援点\n担架、医护与安保位于开阔地。\n【出场人物】沈酥月、李英贤、朴一南\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】三人位于开阔地；【人物动作】沈酥月在前景，李英贤由人扶住，朴一南躺在担架上；对白：无。`,
  };
  const [plan] = buildStagingScenePlans(shot);
  const draft = buildLocalEditedStagingDraft(shot, [], [], undefined, plan);
  assert.match(draft.imagePrompt, /四边均至少保留8%的安全空间/);
  assert.match(draft.imagePrompt, /不得成为贴镜头的大背影或肩部前景/);
  assert.match(draft.imagePrompt, /沈酥月只出现1人/);
  assert.match(draft.imagePrompt, /整张图只能有这1名粉色系女性/);
  assert.match(draft.imagePrompt, /李英贤只出现1人/);
  assert.match(draft.imagePrompt, /蓝银色系完整长装/);
});

test("rescue staging locks medical and security groups to exactly two each", () => {
  const shot = {
    id: "shot-rescue-group-counts",
    breakdownMode: "30s",
    episodeNumber: 65,
    shotNumber: 1,
    title: "场景65-1 shot 01 营地救援点 日/外",
    sourceText: `【场景描述】\n场景名称：营地救援点\n直升机与担架位于开阔地。\n【出场人物】朴一南、医护人员、安保人员\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】担架居中；【人物动作】朴一南躺在担架上，医护人员分站担架两侧，安保人员在外围举盾；对白：无。`,
  };
  const [plan] = buildStagingScenePlans(shot);
  const draft = buildLocalEditedStagingDraft(shot, [], [], undefined, plan);
  assert.match(draft.imagePrompt, /医护人员恰好2名、不是3名/);
  assert.match(draft.imagePrompt, /禁止第三件白大褂、第三名医护/);
  assert.match(draft.imagePrompt, /安保人员恰好2名、不是3名/);
  assert.match(draft.imagePrompt, /禁止第三名安保、第三面盾/);
});

test("edited staging prompts enforce one instance per character and exact prop ledgers", () => {
  const prompt = finalizeEditedStagingPrompt(
    {
      imagePrompt: "横向真人电影定帧。张煜横刀挡在阿花与毒肉之间，沈酥月坐在沙坑右侧看向张煜，阿花停在刀外，所有动作服从重力与剧情。".repeat(3),
      characters: [
        { name: "张煜", count: 1, position: "左前景", pose: "屈膝横刀", gaze: "阿花", support: "双脚踩实沙地", heldProps: ["砍刀"] },
        { name: "沈酥月", count: 1, position: "右中景", pose: "坐在沙坑边缘", gaze: "张煜", support: "臀部与双脚受沙地支撑", heldProps: [] },
        { name: "阿花", count: 1, position: "中后景", pose: "前爪停步", gaze: "毒肉", support: "四爪踩实沙地", heldProps: [] },
      ],
      props: [
        { name: "砍刀", count: "1", owner: "张煜右手", placement: "横在阿花与毒肉之间" },
        { name: "毒肉", count: "1堆", owner: "场景道具", placement: "张煜刀后地面" },
      ],
    },
    ["张煜", "沈酥月", "阿花"],
    ["砍刀", "毒肉"],
  );
  assert.match(prompt, /张煜×1/);
  assert.match(prompt, /沈酥月×1/);
  assert.match(prompt, /砍刀×1/);
  assert.match(prompt, /毒肉×1堆/);
  assert.match(prompt, /角色清单项=3/);
  assert.throws(
    () => finalizeEditedStagingPrompt(
      {
        imagePrompt: "重复人物错误".repeat(60),
        characters: [
          { name: "沈酥月", count: 1, position: "左", pose: "站立", gaze: "前方", support: "地面", heldProps: [] },
          { name: "沈酥月", count: 1, position: "右", pose: "站立", gaze: "前方", support: "地面", heldProps: [] },
        ],
        props: [],
      },
      ["沈酥月"],
      [],
    ),
    /唯一数量校验/,
  );
});

test("character staging includes every coordinated action target exactly once", () => {
  const shot = {
    id: "shot-75-1",
    breakdownMode: "30s",
    episodeNumber: 75,
    shotNumber: 1,
    title: "场景75-1 shot 01 石屋营地 日/外",
    sourceText: `【场景描述】石屋营地、水车和出口位于同一院落。
【出场人物】张煜、沈酥月、小肥、阿花、阿珍
【30秒分秒运镜及切镜视频提示词】
00:12-00:16 【构图】前景：阿花背部位于画面左前景；主体：张煜位于画面左侧中景，沈酥月位于画面右侧后景。【人物动作】张煜看向树上小肥，再俯身用双手摸过阿花和阿珍背部；沈酥月转身跟随视线。；对白：无。`,
  };
  const [plan] = buildStagingScenePlans(shot);
  assert.deepEqual(plan.characterNames, ["张煜", "沈酥月", "小肥", "阿花", "阿珍"]);
});

test("character staging prompts keep upper characters above a lower mud pit", () => {
  const shot = {
    id: "shot-62-staging",
    breakdownMode: "30s",
    episodeNumber: 62,
    shotNumber: 1,
    title: "场景62-1 shot 01 湾鳄海岸坡口 黄昏/外",
    sourceText: `【场景描述】坡口俯接湿地，山脚泥潭位于下方。
【出场人物】张煜、沈酥月、湾鳄群
【人物位置】张煜与沈酥月在高处坡口；湾鳄群位于坡下泥潭。
【30秒分秒运镜及切镜视频提示词】
00:00-00:30 【构图】高地到湿地广角全景；【人物动作】两人在高处观察坡下湾鳄群；对白：无。`,
  };
  const prompt = buildStoryboardPrompt(shot, []);
  assert.match(prompt, /垂直地形拓扑优先级高于前／中／后景排布/);
  assert.match(prompt, /高处角色双脚和完整站立地面位于画面上部/);
  assert.match(prompt, /低处角色或动物的头顶仍明显低于高处角色脚底/);
  assert.match(prompt, /必须完整位于下层/);
  assert.match(prompt, /characters and mud pit on same level/);
});

test("character staging prompt isolates the current shot and excludes adjacent-shot plots", () => {
  const makeShot = (id, shotNumber, script, action) => ({
    id,
    breakdownMode: "30s",
    episodeNumber: 65,
    shotNumber,
    title: `场景65-1 shot 0${shotNumber} 温热沙坑 黄昏/外`,
    sourceText: `【场景描述】温热沙坑连接浅海入口。\n【出场人物】张煜、沈酥月\n【出场道具】无\n【人物位置】画面中景：张煜在左，沈酥月在右。\n【剧本】${script}\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:30 【构图】双人广角全景；【镜头状态】固定镜头；【人物动作】${action}；对白：无；【光影】黄昏侧光；音效：海浪声。`,
    outputPath: null,
  });
  const shots = [
    makeShot("previous", 1, "两人刚刚避开湾鳄冲撞。", "张煜扶住沈酥月停在沙坑左侧"),
    makeShot("current", 2, "两人确认鳄群已经失去反应。", "沈酥月站在右侧观察张煜"),
    makeShot("next", 3, "两人准备走向山体水洞。", "两人转向后景洞口"),
  ];
  const continuity = buildStoryboardContinuityContext(
    shots[1],
    shots,
    new Map(shots.map((shot) => [shot.id, ["温热沙坑"]])),
  );
  const prompt = buildStoryboardPrompt(shots[1], [], [], continuity);
  assert.match(prompt, /【当前 shot 完整剧情功能】/);
  assert.match(prompt, /两人确认鳄群已经失去反应/);
  assert.doesNotMatch(prompt, /两人刚刚避开湾鳄冲撞/);
  assert.doesNotMatch(prompt, /两人准备走向山体水洞/);
  assert.match(prompt, /相邻 shot 的图片、剧情、动作和人物姿态全部禁止输入本图/);
  assert.doesNotMatch(prompt, /当前 30 秒 shot 全文/);
});

test("GRS character staging keeps every human and animal identity reference while isolating asset-sheet backgrounds", () => {
  const shot = {
    breakdownMode: "30s",
    sourceText: "【30秒分秒运镜及切镜视频提示词】",
  };
  const reference = (kind, entityName) => ({
    kind,
    entityName,
    imagePath: `/${entityName}.png`,
  });
  const references = [
    ...["张煜", "沈酥月"].map((name) => reference("character", name)),
    ...["小肥", "阿花", "阿珍"].map((name) => reference("animal", name)),
    reference("scene", "温热沙坑"),
    reference("scene", "温热沙坑反打"),
    reference("prop", "长木棍"),
    reference("prop", "长砍刀"),
    reference("prop", "肉块"),
  ];
  const selected = selectGrsaiStoryboardReferences(shot, references, true);
  assert.deepEqual(
    selected.references.filter((item) => item.kind === "character" || item.kind === "animal").map((item) => item.entityName),
    ["张煜", "沈酥月", "小肥", "阿花", "阿珍"],
  );
  assert.equal(selected.references.filter((item) => item.kind === "scene").length, 0);
  assert.equal(selected.references.length, 5);
  assert.equal(selected.reservedSlotsGranted, false);
  assert.deepEqual(
    selected.omittedPropReferences.map((item) => item.entityName),
    ["长木棍", "长砍刀", "肉块"],
  );
});

test("30-second storyboard mode tolerates spaced headings without guessing from timecodes", () => {
  assert.equal(
    detectStoryboardBreakdownMode("【 30 秒分秒运镜及切镜视频提示词 】"),
    "30s",
  );
  assert.equal(
    detectStoryboardBreakdownMode(
      "00:00-00:10 镜头一\n00:10-00:20 镜头二\n00:20-00:30 镜头三",
    ),
    "15s",
  );
  assert.equal(
    detectStoryboardBreakdownMode("【15秒分秒运镜及切镜视频提示词】\n00:00-00:15"),
    "15s",
  );
});

test("storyboard references keep characters and scenes before props", () => {
  const withinLimit = selectStoryboardReferences([
    { kind: "character", entityName: "阿宁" },
    { kind: "scene", entityName: "营地入口" },
    { kind: "prop", entityName: "净水装置" },
    { kind: "prop", entityName: "熏鱼" },
    { kind: "prop", entityName: "火把" },
  ]);
  assert.deepEqual(
    withinLimit.references.map((reference) => reference.entityName),
    ["阿宁", "营地入口", "净水装置", "熏鱼", "火把"],
  );
  assert.equal(withinLimit.omittedPropReferences.length, 0);

  const references = [
    { kind: "prop", entityName: "净水装置" },
    { kind: "character", entityName: "阿宁" },
    { kind: "scene", entityName: "营地入口" },
    { kind: "prop", entityName: "熏鱼" },
    { kind: "character", entityName: "纪川" },
    { kind: "scene", entityName: "营地储水区" },
    { kind: "prop", entityName: "火把" },
  ];
  const selected = selectStoryboardReferences(references);
  assert.equal(selected.requiredOverflow, false);
  assert.deepEqual(
    selected.references.map((reference) => reference.entityName),
    ["阿宁", "营地入口", "纪川", "营地储水区", "净水装置"],
  );
  assert.deepEqual(
    selected.omittedPropReferences.map(
      (reference) => reference.entityName,
    ),
    ["熏鱼", "火把"],
  );

  const overflow = selectStoryboardReferences([
    ...references.filter((reference) => reference.kind !== "prop"),
    { kind: "character", entityName: "小满" },
    { kind: "scene", entityName: "营地外围" },
  ]);
  assert.equal(overflow.requiredOverflow, true);
  assert.equal(overflow.requiredReferences.length, 6);

  const grsaiSelection = selectStoryboardReferences(
    references,
    null,
    1,
  );
  assert.equal(grsaiSelection.requiredOverflow, false);
  assert.equal(grsaiSelection.references.length, references.length);
  assert.equal(grsaiSelection.omittedPropReferences.length, 0);
  assert.equal(grsaiSelection.reservedSlotsGranted, 1);
});

test("GRS storyboard preparation keeps more than five required references and owns line-art", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-grsai-refs-"));
  const database = new DramaDatabase(join(root, "grsai.sqlite"));
  const project = database.createProject("EP27验证", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const parsed = parseStoryboardDocument(`
场景27-3 shot 06 营地外围·尖刺陷阱区 夜/外

【出场人物】
张煜、沈酥月、阿北、红毛国甲、樱花国乙

【出场道具】
无

【30秒分秒运镜及切镜视频提示词】
00:00-00:30 红毛国甲连续触发两道陷阱。
`);
  const [shot] = database.importStoryboardDocument(
    project.id,
    27,
    parsed,
  );
  const slots = database.listStoryboardAssetSlots(project.id, 27);
  for (const slot of slots) {
    const imagePath = join(root, `${slot.entityName}.png`);
    await writeFile(imagePath, "reference");
    database.updateStoryboardAssetSlot(slot.id, {
      state: "uploaded",
      imagePath,
    });
  }

  const adapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 1, 1)],
    ["xiaoyunque", new MockPlatformAdapter("xiaoyunque", () => 1, 1)],
  ]);
  const scheduler = new Scheduler(
    database,
    (platform) => adapters.get(platform),
  );
  let grsaiRequest = null;
  const app = await buildApp({
    database,
    scheduler,
    adapter: (platform) => adapters.get(platform),
    grsaiStoryboardGenerator: {
      isConfigured() {
        return true;
      },
      enqueue(projectId, episodeNumber, shotIds) {
        grsaiRequest = { projectId, episodeNumber, shotIds };
        return 1;
      },
    },
  });
  t.after(async () => {
    scheduler.stop();
    await app.close();
    database.close();
  });

  const codexResponse = await app.inject({
    method: "POST",
    url: "/api/storyboards/prepare",
    payload: {
      projectId: project.id,
      episodeNumber: 27,
      shotIds: [shot.id],
      provider: "codex",
    },
  });
  assert.equal(codexResponse.statusCode, 200);
  assert.equal(codexResponse.json().status, "too_many_references");

  const grsaiResponse = await app.inject({
    method: "POST",
    url: "/api/storyboards/prepare",
    payload: {
      projectId: project.id,
      episodeNumber: 27,
      shotIds: [shot.id],
      provider: "grsai",
    },
  });
  assert.equal(grsaiResponse.statusCode, 200);
  assert.equal(grsaiResponse.json().status, "grsai_ready");
  assert.equal(grsaiResponse.json().queuedCount, 1);
  assert.deepEqual(grsaiRequest, {
    projectId: project.id,
    episodeNumber: 27,
    shotIds: [shot.id],
  });
  assert.ok(database.getStoryboardShot(shot.id).promptPath);

  grsaiRequest = null;
  const lineArtResponse = await app.inject({
    method: "POST",
    url: "/api/storyboards/prepare",
    payload: {
      projectId: project.id,
      episodeNumber: 27,
      shotIds: [shot.id],
      referenceKind: "line_art",
      provider: "codex",
    },
  });
  assert.equal(lineArtResponse.statusCode, 200);
  assert.equal(lineArtResponse.json().status, "grsai_ready");
  assert.deepEqual(grsaiRequest, {
    projectId: project.id,
    episodeNumber: 27,
    shotIds: [shot.id],
  });
  assert.equal(database.getStoryboardShot(shot.id).referenceKind, "line_art");

  const previousOutputPath = join(root, "previous-storyboard.png");
  database.updateStoryboardShot(shot.id, {
    status: "skipped",
    outputPath: previousOutputPath,
    validationPath: `${previousOutputPath}.validation.json`,
    generationProvider: "grsai",
    providerTaskId: "old-task",
    generationProgress: 100,
  });
  const regenerateResponse = await app.inject({
    method: "POST",
    url: `/api/storyboard-shots/${shot.id}/regenerate`,
  });
  assert.equal(regenerateResponse.statusCode, 200);
  const regeneratedShot = database.getStoryboardShot(shot.id);
  assert.equal(regeneratedShot.status, "prompt_ready");
  assert.equal(regeneratedShot.outputPath, previousOutputPath);
  assert.equal(
    regeneratedShot.validationPath,
    `${previousOutputPath}.validation.json`,
  );
  assert.equal(regeneratedShot.generationProvider, null);
  assert.equal(regeneratedShot.providerTaskId, null);
  assert.equal(regeneratedShot.generationProgress, 0);

  database.updateStoryboardShot(shot.id, { status: "generating" });
  const activeRegenerateResponse = await app.inject({
    method: "POST",
    url: `/api/storyboard-shots/${shot.id}/regenerate`,
  });
  assert.equal(activeRegenerateResponse.statusCode, 409);
});

test("retired image-provider rows migrate to GRS and release unfinished jobs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-provider-migration-"));
  const databasePath = join(root, "restart.sqlite");
  let database = new DramaDatabase(databasePath);
  t.after(() => database.close());
  const project = database.createProject("生图通道迁移", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const shots = database.importStoryboardDocument(
    project.id,
    33,
    parseStoryboardDocument(`
场景33-1 shot 01 山崖 日/外
【场景描述】山崖。

场景33-1 shot 02 山崖 日/外
【场景描述】山崖。

场景33-1 shot 03 山崖 日/外
【场景描述】山崖。
`),
  );
  const retiredProvider = ["cy", "ber"].join("");
  const updateLegacy = database.db.prepare(
    `UPDATE storyboard_shots
     SET status = ?, generation_provider = ?, prompt_path = ?,
         provider_task_id = 'retired-task', generation_progress = 37,
         generation_error = '旧通道失败'
     WHERE id = ?`,
  );
  updateLegacy.run("generating", retiredProvider, "/tmp/shot-1.prompt.md", shots[0].id);
  updateLegacy.run("queued", retiredProvider, "/tmp/shot-2.prompt.md", shots[1].id);
  updateLegacy.run("failed", retiredProvider, null, shots[2].id);
  database.setSetting("imageProviderGrsaiOnlyV1", false);
  database.close();
  database = new DramaDatabase(databasePath);

  const migrated = shots.map((shot) => database.getStoryboardShot(shot.id));
  assert.deepEqual(migrated.map((shot) => shot.generationProvider), ["grsai", "grsai", "grsai"]);
  assert.deepEqual(migrated.map((shot) => shot.status), ["prompt_ready", "prompt_ready", "ready"]);
  assert.ok(migrated.every((shot) => shot.providerTaskId === null));
  assert.ok(migrated.every((shot) => shot.generationError === null));
  assert.ok(migrated.every((shot) => shot.generationProgress === 0));
  assert.equal(database.setting("imageProviderGrsaiOnlyV1", false), true);
});

test("generated storyboards can start a whole-episode or single-shot platform batch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-video-send-"));
  const database = new DramaDatabase(join(root, "send.sqlite"));
  const project = database.createProject("整集视频发送", join(root, "project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  database.updateProjectCanvases(project.id, {
    jimengCanvasUrl:
      "https://jimeng.jianying.com/ai-tool/canvas/test-project",
    xiaoyunqueCanvasUrl:
      "https://xyq.jianying.com/project?projectId=test&canvasId=test",
    xiaoyunqueCanvasUrl2:
      "https://xyq.jianying.com/project?projectId=test2&canvasId=test2",
  });
  const parsed = parseStoryboardDocument(`
场景32-1 shot 01 密林溪边 日/外
【场景描述】正午密林溪边，湿泥与蕨类铺满脚下。
【出场人物】张煜
【出场道具】无
【人物位置】张煜站在溪边左侧并看向前路。
【画面视觉基调】真人电影质感，竖屏荒岛求生短剧。
【光影】正午斑驳光从树冠落下。
【剧本】张煜拨开藤蔓向前观察。
【15秒分秒运镜及切镜视频提示词】
00:00-00:15 中景跟随张煜沿溪边前进。

场景32-2 shot 02 密林深处 日/外
【场景描述】同一密林更深处，老枫树占据画面中央。
【出场人物】张煜
【出场道具】无
【人物位置】张煜站在树干左侧观察树皮。
【画面视觉基调】真人电影质感，竖屏荒岛求生短剧。
【光影】正午斑驳光保持方向不变。
【剧本】张煜伸手检查树皮。
【15秒分秒运镜及切镜视频提示词】
00:00-00:15 镜头从树皮特写切到张煜反应。
`);
  const shots = database.importStoryboardDocument(project.id, 32, parsed);
  const png = async (name, width, height, size) => {
    const path = join(root, name);
    const buffer = Buffer.alloc(size);
    Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).copy(buffer, 0);
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    await writeFile(path, buffer);
    return path;
  };
  for (const slot of database.listStoryboardAssetSlots(project.id, 32)) {
    database.updateStoryboardAssetSlot(slot.id, {
      state: "uploaded",
      imagePath: await png(
        `${slot.id}.png`,
        slot.kind === "character" ? 900 : 1600,
        slot.kind === "character" ? 1600 : 900,
        20 * 1024,
      ),
    });
  }
  for (const shot of shots) {
    database.updateStoryboardShot(shot.id, {
      status: "generated",
      outputPath: await png(
        `SH${shot.shotNumber}.png`,
        1600,
        900,
        60 * 1024,
      ),
    });
  }

  const adapters = new Map([
    ["jimeng", new MockPlatformAdapter("jimeng", () => 24, 60_000)],
    [
      "xiaoyunque",
      new MockPlatformAdapter("xiaoyunque", () => 10, 60_000),
    ],
  ]);
  const scheduler = new Scheduler(
    database,
    (platform) => adapters.get(platform),
  );
  const app = await buildApp({
    database,
    scheduler,
    adapter: (platform) => adapters.get(platform),
  });
  t.after(async () => {
    scheduler.stop();
    await app.close();
    database.close();
  });

  const wholeEpisode = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 32,
      platform: "jimeng",
    },
  });
  assert.equal(wholeEpisode.statusCode, 201);
  assert.equal(wholeEpisode.json().createdCount, 2);
  assert.equal(wholeEpisode.json().batch.status, "running");
  const jimengTasks = database.listTasks(
    "WHERE t.project_id = ? AND e.number = ? AND t.platform = ?",
    [project.id, 32, "jimeng"],
  );
  assert.equal(jimengTasks.length, 2);
  assert.deepEqual(
    jimengTasks.map((task) => task.assets[0].entityName),
    [
      "EP032_SH001_故事分镜参考图",
      "EP032_SH002_故事分镜参考图",
    ],
  );
  assert.ok(
    jimengTasks.every(
      (task) =>
        task.params.aspectRatio === "9:16" &&
        task.params.duration === 15 &&
        task.params.resolution === "720p",
    ),
  );

  database.saveStoryboardAutomationSettings(project.id, {
    breakdownMode: "30s",
  });
  const [thirtySecondShot] = database.importStoryboardDocument(
    project.id,
    33,
    parseStoryboardDocument(`
场景33-1 shot 01 密林溪边 日/外
【场景描述】正午密林溪边，湿泥与蕨类铺满脚下。
【出场人物】张煜
【出场道具】无
【人物位置】张煜站在溪边左侧并看向前路。
【画面视觉基调】真人电影质感，竖屏荒岛求生短剧。
【光影】正午斑驳光从树冠落下。
【剧本】张煜沿溪边搜寻营地物资。
【30秒分秒运镜及切镜视频提示词】
00:00-00:30 中景跟随张煜沿溪边前进。
`),
  );
  database.updateStoryboardShot(thirtySecondShot.id, {
    status: "generated",
    outputPath: await png("SH33-1.png", 1600, 900, 60 * 1024),
  });
  for (const slot of database.listStoryboardAssetSlots(project.id, 33)) {
    database.updateStoryboardAssetSlot(slot.id, {
      state: "uploaded",
      imagePath: await png(
        `${slot.id}.png`,
        slot.kind === "character" ? 900 : 1600,
        slot.kind === "character" ? 1600 : 900,
        20 * 1024,
      ),
    });
  }
  const thirtySecondSend = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 33,
      platform: "jimeng",
      shotIds: [thirtySecondShot.id],
    },
  });
  assert.equal(thirtySecondSend.statusCode, 201);
  const thirtySecondTask = thirtySecondSend.json().tasks[0];
  const { wardrobeBindings, ...thirtySecondParams } = thirtySecondTask.params;
  assert.deepEqual(thirtySecondParams, {
    executionBackend: "canvas",
    workflow: "video_2_5_30s",
    model: "seedance2.5",
    referenceMode: "全能参考",
    fixedReferenceAssetName: "2秒黑屏",
    aspectRatio: "9:16",
    duration: 30,
    resolution: "480p",
  });
  assert.equal(wardrobeBindings.length, 1);
  assert.equal(wardrobeBindings[0].characterName, "张煜");
  assert.equal(wardrobeBindings[0].lookCode, "L001");
  assert.equal(wardrobeBindings[0].characterLookId, thirtySecondTask.assets[1].characterLookId);
  assert.equal(
    thirtySecondTask.assets[0].entityName,
    "EP033_SH001_角色站位参考图",
  );
  assert.match(thirtySecondTask.prompt, /角色站位参考图：/);
  assert.doesNotMatch(thirtySecondTask.prompt, /故事分镜参考图：/);

  const thirtySecondXiaoyunqueSend = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 33,
      platform: "xiaoyunque",
      shotIds: [thirtySecondShot.id],
    },
  });
  assert.equal(thirtySecondXiaoyunqueSend.statusCode, 201);
  const thirtySecondXiaoyunqueTask =
    thirtySecondXiaoyunqueSend.json().tasks[0];
  assert.equal(thirtySecondXiaoyunqueTask.params.workflow, "video_2_5_30s");
  assert.equal(thirtySecondXiaoyunqueTask.params.duration, 30);
  assert.match(thirtySecondXiaoyunqueTask.prompt, /角色站位参考图：/);

  const singleShot = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 32,
      platform: "xiaoyunque",
      shotIds: [shots[0].id],
    },
  });
  assert.equal(singleShot.statusCode, 201);
  assert.equal(singleShot.json().createdCount, 1);
  assert.equal(singleShot.json().tasks[0].shotNumber, 1);
  assert.equal(singleShot.json().tasks[0].platform, "xiaoyunque");

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 32,
      platform: "xiaoyunque",
      shotIds: [shots[0].id],
    },
  });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.json().status, "already_queued");
  assert.equal(
    database.listTasks(
      "WHERE t.project_id = ? AND e.number = ? AND t.platform = ?",
      [project.id, 32, "xiaoyunque"],
    ).length,
    1,
  );

  const secondAccount = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 32,
      platform: "xiaoyunque",
      xiaoyunqueAccountId: "account2",
      shotIds: [shots[0].id],
    },
  });
  assert.equal(secondAccount.statusCode, 201);
  assert.equal(
    secondAccount.json().tasks[0].xiaoyunqueAccountId,
    "account2",
  );
  assert.equal(
    database.listTasks(
      "WHERE t.project_id = ? AND e.number = ? AND t.platform = ?",
      [project.id, 32, "xiaoyunque"],
    ).length,
    2,
  );

  database.updateStoryboardShot(shots[0].id, {
    status: "generated",
    generationFinishedAt: "2999-01-01T00:00:00.000Z",
  });
  const revisedStoryboard = await app.inject({
    method: "POST",
    url: "/api/storyboards/send-to-video",
    payload: {
      projectId: project.id,
      episodeNumber: 32,
      platform: "xiaoyunque",
      shotIds: [shots[0].id],
    },
  });
  assert.equal(revisedStoryboard.statusCode, 201);
  assert.equal(revisedStoryboard.json().createdCount, 1);
  assert.equal(
    database.listTasks(
      "WHERE t.project_id = ? AND e.number = ? AND t.platform = ?",
      [project.id, 32, "xiaoyunque"],
    ).length,
    3,
  );
});
