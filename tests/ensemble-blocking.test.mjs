import assert from "node:assert/strict";
import test from "node:test";

const {
  ENSEMBLE_BLOCKING_MIN_CAST,
  buildBlockingManifest,
  compilePromptWithBlocking,
  detectEnsembleBlockingScenes,
  projectBlockingManifest,
  validateBlockingManifest,
} = await import("../build-local/server/ensemble-blocking.js");
const { buildInlineReferencePrompt } = await import("../build-local/server/platforms/jimeng-cli-adapter.js");

function shot(id, sourceText) {
  return {
    id, shotNumber: Number(id.replace(/\D/g, "")) || 1, title: `场景 shot ${id} 大厅 日/内`,
    sourceText, breakdownMode: "30s", referenceKind: "character_staging", referenceDeliveries: [],
    stagingFrames: [], assetSlotIds: [],
  };
}

function source(cast, scenes, blocks) {
  return `【场景描述】\n${scenes.map((name) => `场景名称：${name}\n室内空间。`).join("\n")}\n【出场人物】\n${cast.join("、")}\n【人物位置】\n${cast.join("、")}在场。\n【出场道具】\n椅子\n${blocks.join("\n")}`;
}

const block = (time, action, scene = "") => `${time}\n【构图】${scene}${action}\n【人物动作】${action}；对白：无\n【镜头状态】35mm，中全景，固定拍摄。`;

test("群像触发阈值固定为同一物理场景三人", () => {
  assert.equal(ENSEMBLE_BLOCKING_MIN_CAST, 3);
  const three = shot("1", source(["甲", "乙", "丙"], ["大厅"], [block("00:00-00:03", "甲看向乙，乙转向丙，丙站在门边") ]));
  const two = shot("2", source(["甲", "乙"], ["大厅"], [block("00:00-00:03", "甲看向乙，乙回应") ]));
  assert.equal(detectEnsembleBlockingScenes([three]).length, 1);
  assert.equal(detectEnsembleBlockingScenes([two]).length, 0);
});

test("三人分属两个物理场景不会按 shot 总人数误触发", () => {
  const split = shot("3", source(["甲", "乙", "丙"], ["大厅", "走廊"], [
    block("00:00-00:03", "甲与乙对话", "大厅"),
    block("00:03-00:06", "镜头切至场景走廊，丙独自行走", "走廊"),
  ]));
  assert.equal(detectEnsembleBlockingScenes([split]).length, 0);
});

test("单场景群像合并完整出场人物而不漏掉暂时没有动作的角色", () => {
  const prompt = `【场景描述】\n场景名称：大厅\n室内空间。\n【出场人物】\nC1：甲、C2：乙、C3：丙、C4：丁\n【人物位置】\n甲、乙、丙、丁都在大厅。\n【剧本】\n1-1 日/内 大厅\n人物：甲、乙、丙、丁\n甲、乙、丙交谈，丁在门边听。\n00:00-00:03\n【构图】甲、乙、丙形成三角站位。\n【人物动作】甲看向乙，乙转向丙，丙回应；对白：无`;
  const [detected] = detectEnsembleBlockingScenes([shot("10", prompt)]);
  assert.deepEqual(detected.characterNames, ["甲", "乙", "丙", "丁"]);
});

test("多场景只合并各自人物行而不把整段总名单灌入每场", () => {
  const prompt = `【场景描述】\n场景名称：大厅\n大厅。\n场景名称：走廊\n走廊。\n【出场人物】\n甲、乙、丙、丁、戊\n【人物位置】\n甲、乙、丙在大厅。\n【剧本】\n1-1 日/内 大厅\n人物：甲、乙、丙\n甲、乙说话，丙在门边听。\n1-2 日/内 走廊\n人物：丁、戊\n丁与戊离开。\n00:00-00:03\n【构图】大厅，甲和乙对话，丙在门边。\n【人物动作】甲看向乙，丙旁听；对白：无\n00:03-00:06\n【构图】镜头切至场景走廊，丁与戊交谈。\n【人物动作】丁与戊行走；对白：无`;
  const detected = detectEnsembleBlockingScenes([shot("11", prompt)]);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].sceneName, "大厅");
  assert.deepEqual(detected[0].characterNames, ["甲", "乙", "丙"]);
});

test("一个三人场景加一个两人场景只建立一个站位单元", () => {
  const mixed = shot("4", source(["甲", "乙", "丙", "丁", "戊"], ["大厅", "走廊"], [
    block("00:00-00:03", "甲、乙、丙在大厅对峙", "大厅"),
    block("00:03-00:06", "镜头切至场景走廊，丁与戊交谈", "走廊"),
  ]));
  const detected = detectEnsembleBlockingScenes([mixed]);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].sceneName, "大厅");
});

test("机位反打重新投影左右关系但不改变世界坐标", () => {
  const scene = detectEnsembleBlockingScenes([shot("5", source(["甲", "乙", "丙"], ["大厅"], [block("00:00-00:03", "甲、乙、丙站立对话")]))])[0];
  const manifest = buildBlockingManifest(scene);
  const before = JSON.stringify(manifest.characters.map(({ x, y, z }) => ({ x, y, z })));
  const front = projectBlockingManifest(manifest, "00:00-00:03", 0);
  const reverse = projectBlockingManifest(manifest, "00:03-00:06", 180);
  assert.equal(front.characters[0].horizontal, "left");
  assert.equal(reverse.characters[0].horizontal, "right");
  assert.equal(JSON.stringify(manifest.characters.map(({ x, y, z }) => ({ x, y, z }))), before);
  assert.deepEqual(validateBlockingManifest(manifest, ["甲", "乙", "丙"]), []);
});

test("俯视蓝图从拆镜关系格提取坐标而不再按名单横排", () => {
  const prompt = `【场景描述】\n大厅门口与长桌形成纵深。\n【出场人物】\n甲、乙、丙\n【出场道具】\n无\n【人物位置】\n画面前景：甲在画面左侧，身体朝向乙，视线看向乙\n画面中景：乙在画面中央，身体朝向甲，视线看向甲\n画面后景：丙在画面右后方，身体朝向乙，视线看向乙\n00:00-00:03\n【构图】前景：甲在画面左侧，视线看向乙；主体（位置）：乙在画面中央，视线看向甲；背景：丙在画面右后方，视线看向乙；大厅门口。\n【人物动作】甲跨近一步，乙留在长桌旁，丙守住门口；对白：无`;
  const [scene] = detectEnsembleBlockingScenes([shot("6", prompt)]);
  const manifest = buildBlockingManifest(scene, {}, prompt);
  const byName = Object.fromEntries(manifest.characters.map((item) => [item.canonicalName, item]));
  assert.equal(manifest.version, 2);
  assert.equal(manifest.sourceTimeRange, "00:00-00:03");
  assert.ok(byName.甲.x < byName.乙.x && byName.乙.x < byName.丙.x);
  assert.ok(byName.甲.z < byName.丙.z);
  assert.equal(byName.甲.placementSource, "keyframe_composition");
  assert.equal(byName.甲.gazeTarget, "乙");
  assert.ok(manifest.sourceSections.some((item) => item.module === "构图" && item.timeRange === "00:00-00:03"));
});

test("多场景 shot 的后续场景不继承开场人物位置", () => {
  const prompt = `【场景描述】\n场景名称：大厅\n大厅。\n场景名称：走廊\n走廊。\n【出场人物】\n甲、乙、丙、丁、戊、己\n【出场道具】\n无\n【人物位置】\n画面中景：甲在画面左侧；乙在画面中央；丙在画面右侧\n00:00-00:03\n【构图】前景：；主体（位置）：甲在画面左侧；乙在画面中央；丙在画面右侧；背景：大厅。\n【人物动作】甲、乙、丙在大厅对话；对白：无\n00:03-00:06\n【构图】前景：丁在画面右前方；主体（位置）：戊在画面中央；己在画面左后方；背景：走廊出口。\n【人物动作】镜头切至场景走廊，丁、戊、己停在出口；对白：无`;
  const scenes = detectEnsembleBlockingScenes([shot("7", prompt)]);
  const corridor = scenes.find((item) => item.sceneName === "走廊");
  assert.ok(corridor);
  assert.equal(corridor.openingPositionText, "");
  const manifest = buildBlockingManifest(corridor, {}, prompt);
  assert.equal(manifest.sourceSections.some((item) => item.module === "人物位置"), false);
  assert.equal(manifest.characters.find((item) => item.canonicalName === "丁").sourceTimeRange, "00:03-00:06");
});

test("动物站位关联 animal 资产而不伪装成人物", () => {
  const [scene] = detectEnsembleBlockingScenes([shot("8", source(["甲", "乙", "球球"], ["大厅"], [block("00:00-00:03", "甲与乙看向球球，球球蹲在石头上")]))]);
  const manifest = buildBlockingManifest(scene, { 球球: "animal-slot" }, "", { 球球: "animal" });
  const animal = manifest.characters.find((item) => item.canonicalName === "球球");
  assert.equal(animal.entityKind, "animal");
  assert.equal(animal.assetSlotId, "animal-slot");
  assert.equal(animal.pose, "crouching");
});

test("批准后把俯视标注空间投影回编到现有人物位置与逐格构图", () => {
  const prompt = `【场景描述】\n大厅。\n【出场人物】\n甲、乙、丙\n【出场道具】\n无\n【人物位置】\n画面前景：地面\n画面中景：甲在画面左侧；乙在画面中央\n画面后景：丙在画面右侧；门口\n\n00:00-00:03 中全景，固定拍摄。【构图】前景：地面；主体（位置）：甲在画面左侧；乙在画面中央；背景：丙在画面右侧；门口；【镜头状态】35mm镜头，中全景，固定拍摄。【人物动作】三人对话；对白：无`;
  const [scene] = detectEnsembleBlockingScenes([shot("9", prompt)]);
  const manifest = buildBlockingManifest(scene, {}, prompt);
  const projection = projectBlockingManifest(manifest, "00:00-00:03");
  const compiled = compilePromptWithBlocking(prompt, [{
    status: "approved", analysis: { globalStructure: "", fixedRelations: [], confusingCharacters: [], conversionRules: [], validationErrors: [] },
    projections: [projection], manifest, sceneIndex: 0, sceneName: "大厅", characterNames: ["甲", "乙", "丙"],
  }]);
  assert.match(compiled, /画面前景：/);
  assert.match(compiled, /画面中景：/);
  assert.match(compiled, /画面后景：/);
  assert.match(compiled, /【构图】前景：/);
  assert.match(compiled, /(?:也就是|身体前后轴)/);
  assert.doesNotMatch(compiled, /【镜头状态】【镜头状态】/);
});

test("场景标记站位双图排在线稿之后并注入稳定C编号", () => {
  const prompt = `【场景描述】\n雪窝。\n【出场人物】\nC1：苏晚、C2：苏远、C10：球球\n【出场道具】\n无\n线稿故事板：\n【30秒分秒运镜及切镜视频提示词】\n00:00-00:03【构图】苏晚在左，苏远在中，球球在右；【镜头状态】中全景；【人物动作】苏晚看向苏远。`;
  const task = { prompt, episodeNumber: 1, shotNumber: 1, params: {}, assets: [] };
  const references = [
    { path: "/tmp/line.png", kind: "primary", entityName: "线稿" },
    { path: "/tmp/top.png", kind: "blocking", entityName: "后山雪窝", referenceRole: "annotated_topdown" },
    { path: "/tmp/still.png", kind: "blocking", entityName: "后山雪窝", referenceRole: "cinematic_still" },
    { path: "/tmp/a.png", kind: "character", entityName: "苏晚" },
    { path: "/tmp/b.png", kind: "character", entityName: "苏远" },
    { path: "/tmp/c.png", kind: "animal", entityName: "球球" },
  ];
  const compiled = buildInlineReferencePrompt(task, "video_2_5_30s", references).prompt;
  assert.match(compiled, /线稿故事板：\n图片1/);
  assert.match(compiled, /角色群像站位参考图1：图片2/);
  assert.match(compiled, /角色群像站位参考图2：图片3/);
  assert.match(compiled, /C1苏晚 @图片4/);
  assert.match(compiled, /C10球球 @图片6/);
  assert.doesNotMatch(compiled, /C1球球/u);
  assert.match(compiled, /图中文字与编号是元数据，成片不得出现/);
});
