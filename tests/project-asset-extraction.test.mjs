import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { DramaDatabase } = await import("../build-local/server/database.js");
const { extractProjectAssetPreview, mergeProjectAssetPreviews } = await import("../build-local/server/project-asset-extraction.js");
const { WritingService } = await import("../build-local/server/writing/service.js");
const { parseStoryboardDocument } = await import("../build-local/server/storyboards.js");
const { STANDARD_CHARACTER_REFERENCE_SUFFIX } = await import("../build-local/server/market-fashion.js");

const categories = ["character", "wardrobe", "animal", "scene", "prop"];
const projectShape = {
  id: "asset-extraction-test",
  name: "连续性测试",
  rootPath: "/tmp/asset-extraction-test",
  visualStyle: "modern",
  visualStyleNotes: "现实都市动作片",
};

test("episode character reference can switch only between ready wardrobe cards for the same role", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-wardrobe-picker-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("本集服装替换测试", root, "ming", "明代农家");
  const firstPath = join(root, "甲-冰雪初遇.png");
  const secondPath = join(root, "甲-山贼对战.png");
  const otherPath = join(root, "乙-山贼对战.png");
  await writeFile(firstPath, "first-wardrobe-card", "utf8");
  await writeFile(secondPath, "second-wardrobe-card", "utf8");
  await writeFile(otherPath, "other-role-card", "utf8");
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const first = database.registerCharacterLibraryCard(project.id, {
    canonicalName: "甲", variantType: "look", label: "冰雪初遇",
    imagePath: firstPath, checksum: sha("first-wardrobe-card"), promptPath: null,
  }).variant;
  const second = database.registerCharacterLibraryCard(project.id, {
    canonicalName: "甲", variantType: "look", label: "山贼对战",
    imagePath: secondPath, checksum: sha("second-wardrobe-card"), promptPath: null,
  }).variant;
  const other = database.registerCharacterLibraryCard(project.id, {
    canonicalName: "乙", variantType: "look", label: "山贼对战",
    imagePath: otherPath, checksum: sha("other-role-card"), promptPath: null,
  }).variant;
  const parsed = parseStoryboardDocument(`场景1-1 shot 01 雪地 日/外
【出场人物】甲
【场景描述】甲站在雪地里。
00:00-00:03 甲抬头。`);
  const imported = database.importStoryboardDocument(project.id, 1, parsed);
  const automatic = database.storyboardSlotsForShot(imported[0].id)
    .find((item) => item.kind === "character" && item.entityName === "甲");
  assert.ok([first.id, second.id].includes(automatic.boundProjectAssetVariantId));
  assert.ok([firstPath, secondPath].includes(automatic.imagePath));
  assert.equal(automatic.state, "inherited");
  const slot = database.listStoryboardAssetSlots(project.id, 1)
    .find((item) => item.kind === "character" && item.entityName === "甲");
  const selectedFirst = database.selectStoryboardCharacterWardrobeVariant(slot.id, first.id);
  assert.equal(selectedFirst.boundProjectAssetVariantId, first.id);
  assert.equal(selectedFirst.imagePath, firstPath);
  assert.equal(selectedFirst.state, "inherited");
  const selectedSecond = database.selectStoryboardCharacterWardrobeVariant(slot.id, second.id);
  assert.equal(selectedSecond.boundProjectAssetVariantId, second.id);
  assert.equal(selectedSecond.imagePath, secondPath);
  assert.throws(
    () => database.selectStoryboardCharacterWardrobeVariant(slot.id, other.id),
    /不匹配/,
  );
});

test("an identity-only library card becomes the supporting role's usable storyboard look", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-identity-look-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("配角母版直绑测试", root, "ming", "明代农家");
  const imagePath = join(root, "刘氏.png");
  await writeFile(imagePath, "supporting-role-identity", "utf8");
  const variant = database.registerCharacterLibraryCard(project.id, {
    canonicalName: "刘氏", variantType: "identity", label: "身份母版",
    imagePath, checksum: createHash("sha256").update("supporting-role-identity").digest("hex"), promptPath: null,
  }).variant;
  const imported = database.importStoryboardDocument(project.id, 1, parseStoryboardDocument(`场景1-1 shot 01 苏家院外 日/外
【出场人物】刘氏
【场景描述】刘氏站在院外。`));
  const characterSlot = database.storyboardSlotsForShot(imported[0].id)
    .find((item) => item.kind === "character" && item.entityName === "刘氏");
  assert.equal(characterSlot.boundProjectAssetVariantId, variant.id);
  assert.equal(characterSlot.imagePath, imagePath);
  assert.equal(characterSlot.state, "inherited");
  const assignment = database.listShotCharacterLookAssignments(project.id)
    .find((item) => item.shotId === imported[0].id);
  assert.equal(database.getCharacterLook(assignment.characterLookId).projectAssetVariantId, variant.id);
});

test("registered scene IDs unify aliases while preserving child regions and variants", () => {
  const base = (id, canonicalName, aliases, parentLocationId = null, subspaceName = "", allowedInteriorExterior = ["exterior"]) => ({
    id, canonicalName, parentLocationId, subspaceName, aliases, origin: "adaptation", evidence: [], allowedInteriorExterior,
    allowedTimes: ["日", "夜"], allowedSeasons: [], allowedWeather: ["雨"], allowedStates: [], status: "confirmed",
    decision: { basis: "adaptation_design", note: "asset registry fixture", version: 1 },
  });
  const sceneRegistry = { requirementsId: "00000000-0000-4000-8000-000000000010", analysisId: "00000000-0000-4000-8000-000000000011", locations: [
    base("stockade", "黑风寨", ["山寨", "寨子"]),
    base("stockade_hall", "黑风寨·大厅", [], "stockade", "大厅", ["interior"]),
    base("stockade_yard", "黑风寨·后院", [], "stockade", "后院", ["exterior"]),
  ] };
  const preview = extractProjectAssetPreview({ project: projectShape, categories: ["scene"], sceneRegistry, episodes: [{
    number: 1, title: "第1集", checksum: "registered-scene-1", text: [
      "### 1-1 外景·山寨·日", "人物：甲", "△甲走进寨门。", "",
      "### 1-2 外景·寨子·夜", "人物：甲", "△雨落下来。", "",
      "### 1-3 内景·黑风寨·大厅·夜", "人物：甲", "△甲推开大厅木门。", "",
      "### 1-4 外景·黑风寨·后院·日", "人物：甲", "△甲绕到后院。",
    ].join("\n"),
  }] });
  const scenes = preview.items.filter(item => item.kind === "scene");
  assert.deepEqual(scenes.map(item => item.key).sort(), ["scene:stockade", "scene:stockade_hall", "scene:stockade_yard"]);
  assert.equal(scenes.find(item => item.key === "scene:stockade").canonicalName, "黑风寨");
  assert.equal(scenes.find(item => item.key === "scene:stockade").sceneProfile.locationId, "stockade");
  assert.deepEqual(scenes.find(item => item.key === "scene:stockade").variants.map(item => item.variantCode).sort(),
    ["EXTERIOR-DAY-FRONT", "EXTERIOR-DAY-REVERSE", "EXTERIOR-NIGHT-FRONT", "EXTERIOR-NIGHT-REVERSE"]);
  assert.equal(scenes.find(item => item.key === "scene:stockade_hall").canonicalName, "黑风寨·大厅");
  assert.equal(scenes.find(item => item.key === "scene:stockade_yard").canonicalName, "黑风寨·后院");
});

test("unregistered or ambiguous registered-scene names stay unselected for manual mapping", () => {
  const base = (id, canonicalName, aliases) => ({ id, canonicalName, parentLocationId: null, subspaceName: "", aliases,
    origin: "adaptation", evidence: [], allowedInteriorExterior: ["exterior"], allowedTimes: [], allowedSeasons: [], allowedWeather: [], allowedStates: [],
    status: "confirmed", decision: { basis: "adaptation_design", note: "mapping fixture", version: 1 } });
  const sceneRegistry = { requirementsId: "00000000-0000-4000-8000-000000000010", analysisId: "00000000-0000-4000-8000-000000000011",
    locations: [base("a", "甲寨", ["寨子"]), base("b", "乙寨", ["寨子"])] };
  const preview = extractProjectAssetPreview({ project: projectShape, categories: ["scene"], sceneRegistry, episodes: [{
    number: 1, title: "第1集", checksum: "unresolved-scene-1", text: [
      "### 1-1 外景·寨子·日", "人物：甲", "△甲停步。", "",
      "### 1-2 外景·未登记河滩·日", "人物：甲", "△甲下水。",
    ].join("\n"),
  }] });
  const scenes = preview.items.filter(item => item.kind === "scene");
  assert.equal(scenes.length, 2);
  assert.ok(scenes.every(item => item.selected === false));
  assert.deepEqual(scenes.map(item => item.locationMappingStatus).sort(), ["ambiguous", "unregistered"]);
  assert.ok(preview.warnings.some(item => /待确认映射/.test(item)));
});

test("whole-series extraction keeps identities, wardrobe, animals, scenes and props in separate stable lineages", () => {
  const preview = extractProjectAssetPreview({
    project: projectShape,
    categories,
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "ep-1",
      text: `## 第1集《重逢》
### 1-1 外景·Chloey豪宅主卧·夜
人物：Chloey、Mika、两名保镖
动物：黑马
△Mika穿着Chloey的戏服，手里攥着湿透的银戒。Chloey听见枪声后回头。
CHLOEY（压低声音）：别动。

### 1-2 内景·主卧·连续
人物：同上、医生
△Mika把戒指放到桌面，医生打开药箱。黑马留在窗外。`,
    }],
  });

  const byName = (name) => preview.items.find((item) => item.canonicalName === name);
  assert.equal(preview.summary.episodeCount, 1);
  assert.equal(byName("CHLOEY"), undefined, "dialogue performance labels must not become characters");
  assert.ok(byName("Chloey"));
  assert.ok(byName("Mika"));
  assert.equal(byName("保镖").kind, "character_ensemble");
  assert.equal(byName("黑马").kind, "animal");
  assert.match(byName("黑马").variants[0].generationPrompt, /真实物种\/品种/);

  const chloeyLooks = byName("Chloey").variants.filter((item) => item.variantType === "look");
  const mikaLooks = byName("Mika").variants.filter((item) => item.variantType === "look");
  assert.deepEqual(chloeyLooks.map((item) => item.label), ["居家造型"]);
  assert.ok(mikaLooks.some((item) => item.label === "洛杉矶片场演出服"));
  assert.match(mikaLooks[0].generationPrompt, /Image 1/);
  assert.match(mikaLooks[0].generationPrompt, /身份参考，不是编辑目标或服装风格参考/);
  assert.match(mikaLooks[0].generationPrompt, /每次重生成都重复这些不可变项/);

  const bedrooms = preview.items.filter((item) => item.kind === "scene");
  assert.equal(bedrooms.length, 2, "interior and exterior must remain separate scene families");
  const exteriorBedroom = bedrooms.find((item) => item.sceneProfile?.interiorExterior === "exterior");
  const interiorBedroom = bedrooms.find((item) => item.sceneProfile?.interiorExterior === "interior");
  assert.equal(exteriorBedroom.canonicalName, "Chloey豪宅主卧");
  assert.equal(interiorBedroom.canonicalName, "主卧");
  assert.deepEqual(exteriorBedroom.variants.map((item) => item.sceneProfile.viewRole).sort(), ["front", "reverse"]);
  assert.match(exteriorBedroom.variants[0].generationPrompt, /空间拓扑/);

  const ring = preview.items.find((item) => item.kind === "prop" && item.key === "prop:戒指");
  assert.ok(ring);
  assert.deepEqual(ring.aliases.sort(), ["戒指", "银戒"]);
  assert.equal(preview.items.some((item) => item.kind === "prop" && item.canonicalName === "枪"), false);
  assert.deepEqual(ring.variants.filter((item) => item.variantType === "state").map((item) => item.label), ["湿透的银戒"]);
});

test("whole-series merge preserves the first character-group name as canonical", () => {
  const preview = extractProjectAssetPreview({
    project: projectShape,
    categories,
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "group-ep-1",
      text: `### 1-1 外景·校门·日
人物：学生们
△学生们围在校门前。`,
    }, {
      number: 2,
      title: "第2集",
      checksum: "group-ep-2",
      text: `### 2-1 外景·校门·日
人物：学生
△学生继续围观。`,
    }],
  });

  const students = preview.items.filter((item) =>
    item.kind === "character_ensemble" && item.aliases.some((alias) => alias === "学生"));
  assert.equal(students.length, 1);
  assert.equal(students[0].canonicalName, "学生们");
  assert.deepEqual(students[0].occurrences.map((item) => item.episodeNumber).sort(), [1, 2]);
});

test("Ming scene extraction creates strict front/reverse pairs and only script-required day-night variants", () => {
  const preview = extractProjectAssetPreview({
    project: { ...projectShape, visualStyle: "ming", visualStyleNotes: "明代北方村落；自然材质，不脏破，不豪装" },
    categories: ["scene"],
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "ming-scene-1",
      text: `### 1-1 内景·苏家灶房·日
人物：苏晚
△苏晚从门口走到土灶前。

### 1-2 内景·苏家灶房·夜
人物：苏晚
△浅陶油灯亮着，苏晚穿过灶房。`,
    }],
  });
  const scenes = preview.items.filter((item) => item.kind === "scene");
  assert.equal(scenes.length, 1);
  assert.deepEqual(scenes[0].variants.map((item) => item.variantCode).sort(), [
    "DAY-FRONT", "DAY-REVERSE", "NIGHT-FRONT", "NIGHT-REVERSE",
  ]);
  const byCode = new Map(scenes[0].variants.map((item) => [item.variantCode, item]));
  assert.equal(byCode.get("DAY-FRONT").sceneProfile.parentVariantKey, null);
  assert.equal(byCode.get("DAY-REVERSE").sceneProfile.parentVariantKey, byCode.get("DAY-FRONT").key);
  assert.equal(byCode.get("NIGHT-FRONT").sceneProfile.parentVariantKey, byCode.get("DAY-FRONT").key);
  assert.equal(byCode.get("NIGHT-REVERSE").sceneProfile.parentVariantKey, byCode.get("NIGHT-FRONT").key);
  assert.match(byCode.get("DAY-FRONT").generationPrompt, /平视|28-35mm/);
  assert.match(byCode.get("DAY-FRONT").generationPrompt, /天然纹理不等于脏破/);
  assert.match(byCode.get("DAY-REVERSE").generationPrompt, /严格180度反面/);
  assert.ok(scenes[0].occurrences.every((item) => item.sourceAuthority === "approved_script"));
});

test("scar removal stays in one stable character lineage with before and after state assets", () => {
  const preview = extractProjectAssetPreview({
    project: { ...projectShape, visualStyle: "ming", visualStyleNotes: "明代真人女频" },
    categories,
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "scar-before",
      text: `### 1-1 内景·苏家堂屋·日\n人物：苏清禾\n△苏清禾左眼角延伸到下巴的暗红伤疤清楚可见。`,
    }, {
      number: 20,
      title: "第20集",
      checksum: "scar-after",
      text: `### 20-1 内景·医馆·日\n人物：苏清禾\n△苏清禾的疤痕已经祛除，脸上无疤，她第一次抬头直视众人。`,
    }],
  });
  const characters = preview.items.filter((item) => item.kind === "character_individual" && item.canonicalName === "苏清禾");
  assert.equal(characters.length, 1);
  assert.equal(characters[0].variants.filter((item) => item.variantType === "identity").length, 1);
  assert.deepEqual(characters[0].variants.filter((item) => item.variantType === "state").map((item) => item.label).sort(), ["无疤·疤痕消退状态", "有疤状态"]);
  assert.ok(characters[0].variants.filter((item) => item.variantType === "state").every((item) => /不得拆成新角色/.test(item.generationPrompt)));
});

test("whole-series extraction groups similar scene regions and prop states under the first name", () => {
  const preview = extractProjectAssetPreview({
    project: projectShape,
    categories,
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "semantic-ep-1",
      text: `### 1-1 内景·Vale家族餐厅·夜
人物：Chloey
道具：手机
△Chloey把手机放在餐桌上。`,
    }, {
      number: 2,
      title: "第2集",
      checksum: "semantic-ep-2",
      text: `### 2-1 内景·Vale庄园餐厅·夜
人物：Chloey
道具：破损手机
△Chloey拿起破损手机。`,
    }],
  });

  const restaurants = preview.items.filter((item) =>
    item.kind === "scene" && item.aliases.some((alias) => alias === "Vale庄园餐厅"));
  assert.equal(restaurants.length, 1);
  assert.equal(restaurants[0].canonicalName, "Vale家族餐厅");
  const phones = preview.items.filter((item) =>
    item.kind === "prop" && item.aliases.some((alias) => alias === "破损手机"));
  assert.equal(phones.length, 1);
  assert.equal(phones[0].canonicalName, "手机");
  assert.deepEqual([...new Set(phones[0].occurrences.map((item) => item.episodeNumber))].sort(), [1, 2]);
});

test("US character prompts split scene wardrobes and end with the fixed 9×2 character asset suffix", () => {
  const preview = extractProjectAssetPreview({
    project: {
      ...projectShape,
      name: "US vertical drama",
      visualStyleNotes: "现代美国洛杉矶真人竖屏短剧；十年前为东海岸Blackthorne精英私校",
    },
    categories: ["character", "wardrobe"],
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "us-fashion-1",
      text: `## 第1集《两种生活》
### 1-1 内景·Blackthorne教室·日
人物：Chloey
△Chloey穿校服走进教室。

### 1-2 外景·洛杉矶屋顶片场·日
人物：Chloey
△Chloey换上特技戏服，扣紧安全绳。

### 1-3 内景·Chloey家中·夜
人物：Chloey
△Chloey换上居家服坐下。`,
    }],
  });
  const character = preview.items.find((item) => item.canonicalName === "Chloey");
  const looks = character.variants.filter((item) => item.variantType === "look");
  const identity = character.variants.find((item) => item.variantType === "identity");
  assert.match(identity.generationPrompt, /当前项目视觉合同下的中性生产摄影/);
  assert.doesNotMatch(identity.generationPrompt, /美式中学\/大学毕业年鉴肖像/);
  assert.deepEqual(looks.map((item) => item.label), ["东海岸私校校服", "洛杉矶片场演出服", "居家造型"]);
  for (const variant of character.variants.filter((item) => ["identity", "look"].includes(item.variantType))) {
    assert.ok(variant.generationPrompt.endsWith(STANDARD_CHARACTER_REFERENCE_SUFFIX));
    assert.match(variant.generationPrompt, /面料|羊毛|尼龙|棉/);
    assert.match(variant.generationPrompt, /鞋履/);
    assert.match(variant.generationPrompt, /妆|发型/);
    assert.match(variant.generationPrompt, /1672×941/);
    assert.match(variant.generationPrompt, /固定角色资产图版式·9列×2行/);
    assert.match(variant.generationPrompt, /正面全身和左侧全身的面部必须用纯白/);
    assert.match(variant.generationPrompt, /背面全身不加脸部遮挡/);
    assert.doesNotMatch(variant.generationPrompt, /6种表情|4种全身动作/);
  }
});

test("co-scene named characters receive distinct project-assigned palette families and detailed styling", () => {
  const preview = extractProjectAssetPreview({
    project: {
      ...projectShape,
      name: "My Long-Lost First Love Is My Body Double",
      visualStyleNotes: "现代美国洛杉矶真人竖屏短剧",
    },
    categories: ["character", "wardrobe"],
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "principal-palette-1",
      text: `## 第1集《同场》
### 1-1 外景·洛杉矶屋顶片场·日
人物：Chloey、Mika
△Chloey和Mika同时走向监视器。`,
    }],
  });
  const chloey = preview.items.find((item) => item.canonicalName === "Chloey");
  const mika = preview.items.find((item) => item.canonicalName === "Mika");
  assert.equal(chloey.selected, true);
  assert.equal(mika.selected, true);
  const chloeyPalette = /角色专属主色系：([^（]+)/.exec(chloey.variants[0].generationPrompt)?.[1];
  const mikaPalette = /角色专属主色系：([^（]+)/.exec(mika.variants[0].generationPrompt)?.[1];
  assert.ok(chloeyPalette);
  assert.ok(mikaPalette);
  assert.notEqual(chloeyPalette, mikaPalette);
  for (const variant of chloey.variants) {
    assert.match(variant.generationPrompt, /Mika/);
    assert.match(variant.generationPrompt, /55%–70%/);
    assert.match(variant.generationPrompt, /锁定发色\/发型/);
    assert.match(variant.generationPrompt, /锁定妆容\/肤质/);
    assert.match(variant.generationPrompt, /锁定配饰/);
  }
  for (const variant of mika.variants) {
    assert.match(variant.generationPrompt, /Chloey/);
    assert.match(variant.generationPrompt, /角色专属主色系/);
  }
});

test("anonymous production roles are not promoted to principals by three scene mentions", () => {
  const preview = extractProjectAssetPreview({
    project: {
      ...projectShape,
      name: "Studio ensemble",
      visualStyleNotes: "现代美国洛杉矶影视片场真人短剧",
    },
    categories: ["character", "wardrobe"],
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "anonymous-production-role-tier",
      text: `### 1-1 内景·摄影棚·日
人物：导演、Avery
△导演让Avery重来一次。

### 1-2 内景·监视器前·日
人物：导演、Avery
△导演查看回放，Avery等待结果。

### 1-3 外景·屋顶片场·日
人物：导演、Avery
△导演宣布转场，Avery走向安全区。`,
    }],
  });
  assert.equal(preview.items.find((item) => item.canonicalName === "导演").tier, "supporting");
  assert.equal(preview.items.find((item) => item.canonicalName === "Avery").tier, "hero");
});

test("one-scene named guests receive reusable identity assets", () => {
  const singleEpisode = extractProjectAssetPreview({
    project: projectShape,
    categories: ["character", "wardrobe"],
    episodes: [{
      number: 28,
      title: "第28集",
      checksum: "one-scene-eddie",
      text: "### 28-1 内景·酒会·夜\n人物：Chloey、Eddie\n△Eddie递来一张请帖。",
    }],
  });
  const merged = mergeProjectAssetPreviews({
    previews: [singleEpisode],
    episodeChecksums: { "28": "one-scene-eddie" },
    categories: ["character", "wardrobe"],
  });
  const eddie = merged.items.find((item) => item.canonicalName === "Eddie");
  assert.equal(eddie.tier, "supporting");
  assert.equal(eddie.selected, true);
  assert.equal(eddie.variants.find((variant) => variant.variantType === "identity")?.selected, true);
  assert.equal(merged.items.find((item) => item.canonicalName === "Chloey").selected, true);
});

test("country and period routing adds script-compatible historical details", () => {
  const preview = extractProjectAssetPreview({
    project: {
      ...projectShape,
      name: "London 1926 mystery",
      visualStyleNotes: "英国伦敦，1920年代Art Deco悬疑真人短剧",
    },
    categories: ["character", "wardrobe"],
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "period-market-1",
      text: `## 第1集《宴会》
### 1-1 内景·伦敦酒店舞厅·夜
人物：Evelyn
△Evelyn进入晚宴。`,
    }],
  });
  const prompt = preview.items.find((item) => item.canonicalName === "Evelyn")
    .variants.find((item) => item.variantType === "look").generationPrompt;
  assert.match(prompt, /英国：从精准裁剪/);
  assert.match(prompt, /现实历史（按项目年代）/);
  assert.match(prompt, /1920年代\/Art Deco/);
  assert.match(prompt, /几何珠绣/);
  assert.match(prompt, /不用1950s束腰大摆/);
  assert.doesNotMatch(prompt, /符合身份与场合的现代成衣/);
});

test("Melbourne warm-season and British Regency routes stay market- and period-specific", () => {
  const melbourne = extractProjectAssetPreview({
    project: {
      ...projectShape,
      name: "Melbourne summer drama",
      visualStyleNotes: "2026澳大利亚墨尔本暖季都市真人短剧",
    },
    categories: ["character", "wardrobe"],
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "melbourne-fashion-2026",
      text: `### 1-1 外景·墨尔本市中心·日
人物：Avery
△Avery参加城市日间聚会。`,
    }],
  });
  const melbournePrompt = melbourne.items.find((item) => item.canonicalName === "Avery")
    .variants.find((item) => item.variantType === "look").generationPrompt;
  assert.match(melbournePrompt, /澳大利亚·墨尔本/);
  assert.match(melbournePrompt, /编辑趋势快照·2026-04-16/);
  assert.match(melbournePrompt, /百慕大短裤|宽腿capri/);
  assert.match(melbournePrompt, /不是所有年龄、职业和季节的固定制服/);

  const regency = extractProjectAssetPreview({
    project: {
      ...projectShape,
      name: "British Regency mystery",
      visualStyleNotes: "英国摄政时期1811–1820伦敦历史真人剧",
    },
    categories: ["character", "wardrobe"],
    episodes: [{
      number: 1,
      title: "第1集",
      checksum: "british-regency-1815",
      text: `### 1-1 外景·伦敦宅邸花园·日
人物：Evelyn
△Evelyn在1815年的户外拜访中步入花园。`,
    }],
  });
  const regencyPrompt = regency.items.find((item) => item.canonicalName === "Evelyn")
    .variants.find((item) => item.variantType === "look").generationPrompt;
  assert.match(regencyPrompt, /英国摄政时期/);
  assert.match(regencyPrompt, /胸下高腰Empire轮廓/);
  assert.match(regencyPrompt, /spencer、pelisse或redingote/);
  assert.match(regencyPrompt, /poke bonnet/);
  assert.match(regencyPrompt, /不可混入维多利亚后期/);
});

test("episode caches are recolored into one whole-series character palette plan", () => {
  const makeEpisode = (number, peer) => ({
    number,
    title: `第${number}集`,
    checksum: `palette-cache-${number}`,
    text: `## 第${number}集《连续》
### ${number}-1 内景·办公室·日
人物：Avery、${peer}
△Avery与${peer}对话。`,
  });
  const episodes = [makeEpisode(1, "Blake"), makeEpisode(2, "Casey"), makeEpisode(3, "Devon")];
  const previews = episodes.map((episode) => extractProjectAssetPreview({
    project: { ...projectShape, name: "US ensemble", visualStyleNotes: "现代美国纽约真人短剧" },
    categories: ["character", "wardrobe"],
    episodes: [episode],
  }));
  const merged = mergeProjectAssetPreviews({
    previews,
    episodeChecksums: Object.fromEntries(episodes.map((episode) => [String(episode.number), episode.checksum])),
    categories: ["character", "wardrobe"],
  });
  const avery = merged.items.find((item) => item.canonicalName === "Avery");
  const palettes = new Set(avery.variants.map((variant) =>
    variant.generationPrompt.match(/角色专属主色系：([^（]+)/)?.[1]));
  assert.equal(palettes.size, 1);
  assert.equal(avery.tier, "hero");
  for (const peer of ["Blake", "Casey", "Devon"]) {
    assert.match(avery.variants[0].generationPrompt, new RegExp(peer));
  }
});

test("confirmed whole-series assets preserve IDs and generated images across evidence-only reimports and bind storyboards by project variant ID", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-whole-assets-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const project = database.createProject("整剧资产增量", join(root, "project"), "modern", "现实都市动作片");
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const service = new WritingService(database);
  const scriptPath = join(root, "episodes.md");
  const script = (detail) => `## 第1集《重逢》
### 1-1 外景·屋顶片场·夜
人物：Chloey、Mika
△Mika穿着替身戏服，Chloey握着银戒。${detail}

## 第2集《连续》
### 2-1 外景·屋顶片场·日
人物：Chloey、Mika
△两人走到安全绳旁。`;
  await writeFile(scriptPath, script("她们隔着监视器对视。"), "utf8");
  service.importScripts(project.id, scriptPath, { extractProjectAssets: false });

  const firstRun = service.startProjectAssetExtraction(project.id, categories);
  await new Promise((resolve) => setImmediate(resolve));
  const extracted = database.getProjectAssetExtractionRun(firstRun.id);
  assert.equal(extracted.status, "awaiting_confirmation");
  assert.equal(extracted.preview.summary.episodeCount, 2);
  assert.deepEqual(Object.keys(extracted.preview.episodeChecksums).sort(), ["1", "2"]);
  service.confirmProjectAssetExtraction(project.id, firstRun.id);

  const chloeyDefinition = database.listProjectAssetDefinitions(project.id)
    .find((item) => item.canonicalName === "Chloey");
  const chloeyIdentity = database.listProjectAssetVariants(project.id)
    .find((item) => item.assetId === chloeyDefinition.id && item.variantType === "identity");
  const chloeyLook = database.listProjectAssetVariants(project.id)
    .find((item) => item.assetId === chloeyDefinition.id && item.variantType === "look");
  const generatedPath = join(root, "chloey-look.png");
  await writeFile(generatedPath, "stable-image", "utf8");
  database.updateStoryboardAssetSlot(chloeyLook.sourceSlotId, {
    state: "generated",
    imagePath: generatedPath,
  });
  assert.equal(database.getProjectAssetVariant(chloeyLook.id).status, "ready");

  const parsed = parseStoryboardDocument(`场景1-1 shot 01 屋顶片场 夜/外
【出场人物】Chloey
【出场道具】银戒
【场景描述】Chloey站在屋顶边缘。
00:00-00:03 Chloey回头。`);
  const imported = database.importStoryboardDocument(project.id, 1, parsed);
  const boundCharacter = database.storyboardSlotsForShot(imported[0].id)
    .find((slot) => slot.kind === "character" && slot.entityName === "Chloey");
  assert.equal(boundCharacter.boundProjectAssetVariantId, chloeyLook.id);
  assert.equal(boundCharacter.imagePath, generatedPath);
  assert.equal(boundCharacter.state, "inherited");

  await writeFile(scriptPath, script("她们隔着监视器沉默地对视。"), "utf8");
  service.importScripts(project.id, scriptPath, { extractProjectAssets: false });
  const secondRun = service.startProjectAssetExtraction(project.id, categories);
  await new Promise((resolve) => setImmediate(resolve));
  service.confirmProjectAssetExtraction(project.id, secondRun.id);

  const retained = database.getProjectAssetVariant(chloeyLook.id);
  assert.equal(retained.id, chloeyLook.id);
  assert.equal(retained.imagePath, generatedPath);
  assert.equal(retained.status, "ready");
  assert.ok(database.getProjectAssetVariant(chloeyIdentity.id));
  assert.equal(database.listProjectAssetDefinitions(project.id).find((item) => item.canonicalName === "Chloey").id, chloeyDefinition.id);

  database.archiveProjectAssetsMissingFrom(project.id, [chloeyDefinition.assetKey]);
  const activeLibrary = database.refreshProjectAssetPlan(project.id);
  assert.ok(activeLibrary.definitions.some((item) => item.id === chloeyDefinition.id));
  assert.equal(activeLibrary.definitions.some((item) => item.status === "archived"), false);
  assert.equal(activeLibrary.variants.some((item) => item.status === "archived"), false);
});
