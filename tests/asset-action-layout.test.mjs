import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(
  new URL("../app/globals.css", import.meta.url),
  "utf8",
);
const page = readFileSync(
  new URL("../app/page.tsx", import.meta.url),
  "utf8",
);
const serverApp = readFileSync(
  new URL("../server/app.ts", import.meta.url),
  "utf8",
);
const assetGenerator = readFileSync(
  new URL("../server/codex-asset-generator.ts", import.meta.url),
  "utf8",
);

test("asset-card actions keep complete labels across responsive card widths", () => {
  assert.match(
    css,
    /\.asset-slot-grid\s*\{[^}]*minmax\(min\(210px, 100%\), 1fr\)/,
  );
  assert.match(
    css,
    /\.asset-actions\.has-generate\s*\{[^}]*repeat\(3, minmax\(0, 1fr\)\)/,
  );
  const actionRule = /\.asset-actions label, \.asset-actions button\s*\{([^}]*)\}/.exec(css)?.[1];
  assert.ok(actionRule, "asset action rule must exist");
  assert.match(actionRule, /white-space:\s*nowrap/);
  assert.match(actionRule, /word-break:\s*keep-all/);
  assert.doesNotMatch(actionRule, /overflow-wrap:\s*anywhere/);
});

test("ready project assets expose a Finder reveal action", () => {
  assert.match(page, /revealProjectAssetVariant/);
  assert.match(page, /在访达中显示/);
  assert.match(page, /\/api\/storyboard-assets\/\$\{variant\.sourceSlotId\}\/reveal/);
  assert.match(css, /\.project-asset-slot-preview\s*\{[^}]*position:\s*relative/);
});

test("project-library uploads do not depend on a storyboard production slot", () => {
  assert.match(page, /project-asset-variants\/\$\{variant\.id\}\/image\?selectCurrent=true/);
  assert.doesNotMatch(page, /project-asset-upload-\$\{variant\.id\}`;[\s\S]{0,500}!variant\.sourceSlotId/);
  assert.match(serverApp, /用户手动上传并确认为当前资产版本/);
  assert.match(serverApp, /resize\(1672, 941, \{ fit: "fill" \}\)/);
});

test("single regenerate resets a ready project asset before enqueueing it", () => {
  assert.match(serverApp, /if \(body\.variantIds\?\.length\)/);
  assert.match(serverApp, /\["uploaded", "generated", "inherited"\]\.includes\(slot\.state\)/);
  assert.match(serverApp, /state: "needs_generation"/);
});

test("project asset generation rewrites prompts before enqueueing", () => {
  assert.match(page, /rewritePrompts: true/);
  assert.match(serverApp, /rewritePrompts: z\.boolean\(\)\.default\(true\)/);
  assert.match(serverApp, /writing\.refreshProjectAssetVariantPrompts/);
  assert.match(serverApp, /refreshedPromptCount/);
});

test("identity regeneration keeps the existing image as the face reference", () => {
  assert.match(assetGenerator, /variant\?\.variantType === "identity"/);
  assert.match(assetGenerator, /现有身份母版重排参考/);
  assert.match(assetGenerator, /variant\.imagePath/);
});

test("asset-library first page separates identity masters from scene looks", () => {
  assert.match(page, /全剧项目资产库/);
  assert.match(page, /身份角色卡 · 剧情换装系谱/);
  assert.match(page, /无头像不生成服装/);
  assert.match(page, /matchingIdentityVariant/);
  assert.match(page, /identityReady/);
  assert.match(css, /\.yearbook-identity-card/);
  assert.match(css, /\.principal-look-grid/);
});

test("an uploaded identity reference takes precedence over a stale generated preview", () => {
  const imageUrl = /const imageUrl = \(variant: ProjectAssetVariant\)[\s\S]*?: null;/.exec(page)?.[0];
  assert.ok(imageUrl, "principal identity image URL selector must exist");
  assert.match(imageUrl, /variant\.variantType === "identity" && variant\.referencePath/);
  assert.match(imageUrl, /project-asset-variants\/\$\{variant\.id\}\/file/);
  assert.match(page, /identity\.referencePath \? "" : identity\.imagePath \? "identity-sheet-crop"/);
});

test("each principal can enqueue all ready missing looks in one action", () => {
  assert.match(page, /const pendingLookIds = looks\.filter/);
  assert.match(page, /identityReady && \(!look\.imagePath \|\| look\.status === "validation_failed"\) && look\.status !== "generating" && Boolean\(look\.sourceSlotId\)/);
  assert.match(page, /一键生成待补服装/);
  assert.match(page, /onGenerate\(pendingLookIds\)/);
  assert.match(css, /\.principal-look-generate-all/);
});

test("anonymous crew roles do not appear in the principal yearbook studio", () => {
  assert.match(page, /ANONYMOUS_PRODUCTION_ROLE_NAME/);
  assert.match(page, /projectAssetDefinitionIsPrincipal/);
  assert.match(page, /sceneCount >= 8/);
  assert.match(page, /projectAssetDefinitionIsPrincipal\(item, projectAssetOccurrences\)/);
});

test("character looks are blocked server-side until an identity master exists", () => {
  assert.match(serverApp, /matchingProjectAssetIdentity\(variant, allVariants\)/);
  assert.match(serverApp, /!\["look", "state", "age_phase"\]\.includes\(variant\.variantType\)/);
  assert.match(serverApp, /已禁止生成服装/);
  assert.match(serverApp, /project-asset-variants\/:variantId\/reference-file/);
  assert.match(assetGenerator, /identity\?\.referencePath \?\? identity\?\.imagePath/);
});

test("only true project-wide incidents block every asset; asset-specific quarantine permits the rest of a batch", () => {
  assert.match(assetGenerator, /SYSTEMIC_INCIDENT_PROJECT_BLOCK_MS = 60 \* 60 \* 1000/);
  assert.match(assetGenerator, /isRecentSystemicIncident/);
  assert.match(assetGenerator, /isProjectWideSystemicIncident/);
  assert.match(assetGenerator, /!this\.incidentAffectedAssetIds\(incident\)\.size/);
  assert.match(assetGenerator, /if \(projectWideSystemic\)/);
  assert.match(assetGenerator, /quarantineScope: projectWideSystemic \? "project" : "asset"/);
  assert.match(assetGenerator, /旧版竖向双栏人物图不符合完整角色资产板格式/);
  assert.match(assetGenerator, /dimensions\.width >= dimensions\.height/);
  assert.match(assetGenerator, /const eligible = selected\.filter/);
  assert.match(assetGenerator, /for \(const slot of eligible\)/);
  assert.match(assetGenerator, /hasRecoveredIdentityMaster/);
  assert.match(assetGenerator, /incident\.errorCode !== "ASSET_FILE_MISSING" \|\| !hasRecoveredIdentityMaster/);
  assert.match(assetGenerator, /identity\?\.referencePath && existsSync\(identity\.referencePath\)/);
  assert.match(serverApp, /dryRun: z\.boolean\(\)\.default\(false\)/);
  assert.match(serverApp, /eligibleSlotIdSet\.has\(variant\.sourceSlotId\)/);
  assert.match(serverApp, /assetGenerator\.enqueueProjectAssets\(id, eligibleSlotIds, requestedProvider/);
});

test("principal wardrobe controls expose a per-character Finder folder", () => {
  assert.match(page, /打开服装文件夹/);
  assert.match(page, /wardrobe-assets\/reveal/);
  assert.match(serverApp, /organizeProjectWardrobeAssets/);
});

test("asset extraction and confirmation live in the asset library instead of the storyboard page", () => {
  assert.match(page, /assetLibraryTab === "generate"/);
  assert.match(page, /view="assets"/);
  assert.match(page, /pipeline-asset-handoff/);
  assert.match(page, /人物、服装、动物、场景和道具的清单、确认与成品图统一在资产库处理/);
  assert.match(css, /\.pipeline-writing > \.asset-workflow-card/);
  assert.match(css, /\.pipeline-writing > \.whole-series-asset-extraction/);
  assert.match(css, /\.pipeline-assets > \.shot-breakdown-module/);
  assert.match(page, /showLegacyProductionAssetPanel && selectedProjectUsesOverseasWorkflow/);
});

test("asset catalog keeps each character and scene on one ordered horizontal shelf", () => {
  assert.match(page, /className="asset-family-rail"/);
  assert.match(page, /对应：EP/);
  assert.match(page, /className="asset-family-rail scene-family-rail"/);
  assert.match(page, /scenePeriodOrder/);
  assert.match(page, /sceneViewOrder/);
  assert.match(page, /compareSceneDefinitionsByNarrativeOrder/);
  assert.match(page, /场景按剧情首次出现顺序排列/);
  assert.doesNotMatch(page, /scene-asset-matrix/);
  assert.match(page, /characterDisplayRoleOrder/);
  assert.match(page, /variantDisplayOrder/);
  assert.match(css, /\.asset-family-rail\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /\.asset-catalog-card\s*\{[^}]*width:\s*218px;[^}]*min-width:\s*218px/);
  assert.match(css, /\.scene-family-rail\s*\{[^}]*grid-column:\s*2/);
});

test("scene shelves follow first plot appearance instead of scene-name order", async () => {
  const { compareSceneDefinitionsByNarrativeOrder, sceneNarrativeOrder } = await import("../build-local/shared/project-asset-order.js");
  const definition = (id, canonicalName, firstAppearance = null) => ({
    id, canonicalName, kind: "scene", sceneProfile: { firstAppearance },
  });
  const occurrence = (assetId, episodeNumber, sceneKey, sourceAuthority = "approved_script") => ({
    assetId, episodeNumber, sceneKey, sourceAuthority,
  });
  const early = definition("early", "村口老槐树");
  const late = definition("late", "白虎崖");
  const occurrences = [
    occurrence("late", 58, "58-1", "legacy_scene_prompt"),
    occurrence("early", 5, "5-2", "legacy_scene_prompt"),
  ];
  assert.deepEqual(
    [late, early].sort((left, right) => compareSceneDefinitionsByNarrativeOrder(left, right, occurrences)).map((item) => item.id),
    ["early", "late"],
  );

  const sceneTwo = definition("scene-two", "乙场景");
  const sceneTen = definition("scene-ten", "甲场景");
  const sameEpisode = [
    occurrence("scene-ten", 1, "1-10"),
    occurrence("scene-two", 1, "1-2"),
  ];
  assert.deepEqual(
    [sceneTen, sceneTwo].sort((left, right) => compareSceneDefinitionsByNarrativeOrder(left, right, sameEpisode)).map((item) => item.id),
    ["scene-two", "scene-ten"],
  );

  const legacyFirst = definition("legacy-first", "后山雪窝");
  const approvedThird = definition("approved-third", "崖下避风处");
  const legacyEleventh = definition("legacy-eleventh", "苏家旧屋外院");
  const mixedSameEpisode = [
    occurrence("approved-third", 1, "1-3", "approved_script"),
    occurrence("legacy-eleventh", 1, "legacy-prompt:S11", "legacy_scene_prompt"),
    occurrence("legacy-first", 1, "legacy-prompt:S01", "legacy_scene_prompt"),
  ];
  assert.deepEqual(
    [approvedThird, legacyEleventh, legacyFirst]
      .sort((left, right) => compareSceneDefinitionsByNarrativeOrder(left, right, mixedSameEpisode))
      .map((item) => item.id),
    ["legacy-first", "approved-third", "legacy-eleventh"],
  );

  const approvedWins = definition("approved", "正式剧本优先");
  assert.deepEqual(sceneNarrativeOrder(approvedWins, [
    occurrence("approved", 1, "legacy-prompt:S01", "legacy_scene_prompt"),
    occurrence("approved", 4, "4-2", "approved_script"),
  ]), { episodeNumber: 4, sceneKey: "4-2" });

  const fallback = definition("fallback", "暂无集场记录", { episodeNumber: 12, sceneKey: "12-3" });
  assert.deepEqual(sceneNarrativeOrder(fallback, []), { episodeNumber: 12, sceneKey: "12-3" });
});

test("character role view orders lead antagonist supporting and keeps the master beside costumes", () => {
  const characterLibrary = readFileSync(new URL("../app/components/character-asset-library.tsx", import.meta.url), "utf8");
  assert.match(characterLibrary, /lead:\s*0, antagonist:\s*1, supporting:\s*2/);
  assert.match(characterLibrary, /identity:\s*0, look:\s*1/);
  assert.match(characterLibrary, /母版右侧 · 变装与状态/);
  assert.match(characterLibrary, /hasAdditionalCards && <details className="character-library-variants" open>/);
  assert.match(characterLibrary, /is-expanded/);
  assert.match(characterLibrary, /is-compact/);
  assert.match(characterLibrary, /character-library-episodes/);
  assert.match(characterLibrary, /对应 EP/);
  assert.match(characterLibrary, /codex-remake/);
  assert.match(characterLibrary, /aria-label={`重新制作/);
  assert.match(css, /grid-template-columns:\s*repeat\(5, minmax\(150px, 1fr\)\)/);
  assert.match(css, /\.character-library-card\.is-expanded/);
  assert.match(css, /\.character-library-card\.is-compact/);
});

test("wardrobe cards display their own image instead of the identity reference", () => {
  const characterLibrary = readFileSync(new URL("../app/components/character-asset-library.tsx", import.meta.url), "utf8");
  assert.match(characterLibrary, /project-asset-variants\/\$\{variant\.id\}\/file/);
  assert.match(page, /variant\.variantType === "identity" && variant\.referencePath/);
});
