import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  buildDreaminaVideoArgs,
  dreaminaAudioReferenceDirectory,
  dreaminaAudioReferences,
  dreaminaPollResult,
  dreaminaSubmitId,
  isDreaminaCliTask,
} = await import("../build-local/server/platforms/jimeng-cli-adapter.js");
const { JimengRouterAdapter } = await import(
  "../build-local/server/platforms/jimeng-router-adapter.js"
);
const { jimengFixedReferenceCandidates } = await import(
  "../build-local/server/platforms/jimeng-fixed-reference.js"
);

function task(overrides = {}) {
  return {
    id: "task-1",
    projectId: "project-1",
    episodeId: "episode-1",
    episodeNumber: 1,
    shotNumber: 1,
    prompt: "【场景描述】雨夜街道。\n【出场人物】张煜\n【出场道具】无\n【人物位置】张煜站在画面中央。\n【画面视觉基调】电影写实。\n【光影】冷色路灯。\n【剧本】张煜回头。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 张煜快速回头。",
    mode: "image_to_video",
    platform: "jimeng",
    assignedPlatform: "jimeng",
    jimengAccountId: "account1",
    xiaoyunqueAccountId: "account1",
    status: "ready",
    params: {
      workflow: "agent_2_0_15s",
      model: "seedance2.0",
      aspectRatio: "9:16",
      duration: 15,
      resolution: "720p",
    },
    version: 1,
    retryCount: 0,
    maxRetries: 2,
    nextRetryAt: null,
    errorCode: null,
    errorMessage: null,
    remoteId: null,
    remoteUrl: null,
    outputPath: null,
    assets: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

test("Dreamina has no cross-project asset or voice fallback when the project did not bind one", () => {
  const previousAsset = process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT;
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  delete process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT;
  delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  try {
    assert.equal(dreaminaAudioReferenceDirectory(), "");
    assert.deepEqual(dreaminaAudioReferences(task()), {
      directory: "",
      speakingCharacters: [],
      references: [],
    });
  } finally {
    if (previousAsset === undefined) delete process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT;
    else process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT = previousAsset;
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
  }
});

test("Seedance fixed reference is explicit or engine-owned, never borrowed from a project", () => {
  const previous = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  try {
    const candidates = jimengFixedReferenceCandidates();
    assert.equal(candidates.length, 1);
    assert.match(candidates[0], /DramaFlow\/fixed-assets\/2秒黑屏\.mp4$/u);
    assert.equal(candidates.some((item) => item.includes("荒野求生")), false);
    assert.equal(candidates.some((item) => item.includes("Downloads")), false);
  } finally {
    if (previous === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previous;
  }
});

test("Dreamina CLI maps a 15-second task to validated multimodal2video flags", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-"));
  const image = join(root, "character.png");
  await writeFile(image, "image");
  const args = buildDreaminaVideoArgs(task({
    assets: [{
      id: "asset-1",
      taskId: "task-1",
      kind: "character",
      entityName: "张煜",
      path: image,
      sortOrder: 0,
    }],
  }));
  assert.equal(args[0], "multimodal2video");
  assert.equal(args.filter((value) => value === image).length, 1);
  assert.deepEqual(args.slice(args.indexOf("--image"), args.indexOf("--image") + 2), ["--image", image]);
  assert.deepEqual(args.slice(args.indexOf("--model_version"), args.indexOf("--model_version") + 2), ["--model_version", "seedance2.0"]);
  assert.deepEqual(args.slice(args.indexOf("--duration"), args.indexOf("--duration") + 2), ["--duration", "15"]);
  assert.deepEqual(args.slice(args.indexOf("--ratio"), args.indexOf("--ratio") + 2), ["--ratio", "9:16"]);
  assert.deepEqual(args.slice(args.indexOf("--video_resolution"), args.indexOf("--video_resolution") + 2), ["--video_resolution", "720p"]);
  assert.deepEqual(args.slice(-2), ["--poll", "0"]);
});

test("Dreamina CLI binds each speaking character to the filename-matched audio reference", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-audio-"));
  const previous = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  try {
    const zhang = join(root, "张煜声音.WAV");
    const shen = join(root, "沈酥月声音.wav");
    await Promise.all([writeFile(zhang, "audio"), writeFile(shen, "audio")]);
    const prompt = "【场景描述】海岸。\n【出场人物】张煜、沈酥月\n【出场道具】无\n【人物位置】二人并肩。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】\n张煜（低声）：走。\n沈酥月：好。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 二人撤离。";
    const args = buildDreaminaVideoArgs(task({ prompt }));
    const audioPairs = args.flatMap((value, index) =>
      value === "--audio" ? [[value, args[index + 1]]] : [],
    );
    assert.deepEqual(audioPairs, [["--audio", zhang], ["--audio", shen]]);
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.match(submittedPrompt, /【出场人物】（张煜=音频1）、（沈酥月=音频2）/);
    assert.equal(submittedPrompt.includes("【图片参考对应】"), false);
  } finally {
    if (previous === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previous;
  }
});

test("Dreamina CLI hard-binds uploaded image order to exact character identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-image-bindings-"));
  const zhang = join(root, "张煜.png");
  const shen = join(root, "沈酥月.png");
  await Promise.all([writeFile(zhang, "image"), writeFile(shen, "image")]);
  const prompt = "【场景描述】海岸。\n【出场人物】张煜、沈酥月\n【出场道具】无\n【人物位置】二人并肩。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】无对白。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 二人撤离。";
  const args = buildDreaminaVideoArgs(task({
    prompt,
    assets: [
      { id: "zhang", taskId: "task", kind: "character", entityName: "张煜", path: zhang, sortOrder: 0 },
      { id: "shen", taskId: "task", kind: "character", entityName: "沈酥月", path: shen, sortOrder: 1 },
    ],
  }));
  assert.deepEqual(
    args.flatMap((value, index) => value === "--image" ? [args[index + 1]] : []),
    [zhang, shen],
  );
  const submittedPrompt = args[args.indexOf("--prompt") + 1];
  assert.match(submittedPrompt, /【出场人物】（张煜=图片1）、（沈酥月=图片2）/);
  assert.equal(submittedPrompt.includes("【图片参考对应】"), false);
});

test("Dreamina CLI merges audio and character image references by person at the prompt start", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-merged-bindings-"));
  const previous = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  try {
    const zhangImage = join(root, "张煜.png");
    const ahuaImage = join(root, "阿花.png");
    const zhangAudio = join(root, "张煜声音.wav");
    await Promise.all([
      writeFile(zhangImage, "image"),
      writeFile(ahuaImage, "image"),
      writeFile(zhangAudio, "audio"),
    ]);
    const prompt = "【场景描述】海岸。\n【出场人物】张煜、阿花\n【出场道具】无\n【人物位置】二人并肩。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】\n张煜：走。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 二人撤离。";
    const args = buildDreaminaVideoArgs(task({
      prompt,
      assets: [
        { id: "zhang", taskId: "task", kind: "character", entityName: "张煜", path: zhangImage, sortOrder: 0 },
        { id: "ahua", taskId: "task", kind: "character", entityName: "阿花", path: ahuaImage, sortOrder: 1 },
      ],
    }));
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.match(submittedPrompt, /【出场人物】（张煜=音频1\+图片1）、（阿花=图片2）/);
    assert.equal(submittedPrompt.includes("【图片参考对应】"), false);
    assert.equal(submittedPrompt.includes("【音频参考绑定】"), false);
  } finally {
    if (previous === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previous;
  }
});

test("Dreamina CLI inserts scene, character, and prop mappings into their authored sections", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-section-bindings-"));
  const scene = join(root, "海岸.png");
  const character = join(root, "阿花.png");
  const prop = join(root, "短刀.png");
  await Promise.all([writeFile(scene, "image"), writeFile(character, "image"), writeFile(prop, "image")]);
  const prompt = "【场景描述】海岸。\n【出场人物】阿花\n【出场道具】短刀\n【人物位置】阿花站立。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】无对白。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 阿花拔刀。";
  const args = buildDreaminaVideoArgs(task({
    prompt,
    assets: [
      { id: "scene", taskId: "task", kind: "scene", entityName: "海岸", path: scene, sortOrder: 0 },
      { id: "character", taskId: "task", kind: "character", entityName: "阿花", path: character, sortOrder: 1 },
      { id: "prop", taskId: "task", kind: "prop", entityName: "短刀", path: prop, sortOrder: 2 },
    ],
  }));
  const submittedPrompt = args[args.indexOf("--prompt") + 1];
  assert.match(submittedPrompt, /【场景描述】（海岸=图片1场景参考图）/);
  assert.match(submittedPrompt, /【出场人物】（阿花=图片2）/);
  assert.match(submittedPrompt, /【出场道具】（短刀=图片3）/);
});

test("Dreamina Seedance 2.5 mentions each character image beside every name in the 30-second motion section", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-motion-mentions-"));
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  const fixed = join(root, "2秒黑屏.mp4");
  const zhang = join(root, "张煜.png");
  await Promise.all([writeFile(fixed, "video"), writeFile(zhang, "image")]);
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const prompt = "【场景描述】海岸。\n【出场人物】张煜\n【出场道具】无\n【人物位置】张煜站立。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】张煜回头。\n【30秒分秒运镜及切镜视频提示词】00:00-00:10 张煜回头；00:10-00:30 张煜奔跑。";
    const args = buildDreaminaVideoArgs(task({
      prompt,
      assets: [
        { id: "zhang", taskId: "task", kind: "character", entityName: "张煜", path: zhang, sortOrder: 0 },
      ],
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    }));
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    const motion = submittedPrompt.split("【30秒分秒运镜及切镜视频提示词】")[1];
    assert.equal((motion.match(/张煜 @图片1/g) ?? []).length, 2);
    assert.equal(submittedPrompt.includes("【人物位置】张煜 @图片1"), false);
  } finally {
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina Seedance 2.5 uploads every valid shot-bound asset even when a qualified scene name is not verbatim in the prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-bound-assets-"));
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  const fixed = join(root, "2秒黑屏.mp4");
  const character = join(root, "张煜.png");
  const sceneFront = join(root, "石头山营地·外部.png");
  const sceneBack = join(root, "石头山营地·外部·反面.png");
  await Promise.all([
    writeFile(fixed, "video"),
    writeFile(character, "image"),
    writeFile(sceneFront, "image"),
    writeFile(sceneBack, "image"),
  ]);
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const prompt = "【场景描述】石头山营地。\n【出场人物】张煜\n【出场道具】无\n【人物位置】张煜站立。\n【画面视觉基调】电影写实。\n【光影】夜色。\n【剧本】张煜回头。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 张煜回头。";
    const args = buildDreaminaVideoArgs(task({
      prompt,
      assets: [
        { id: "character", taskId: "task", kind: "character", entityName: "张煜", path: character, sortOrder: 0 },
        { id: "front", taskId: "task", kind: "scene", entityName: "石头山营地·外部", path: sceneFront, sortOrder: 1 },
        { id: "back", taskId: "task", kind: "scene", entityName: "石头山营地·外部·反面", path: sceneBack, sortOrder: 2 },
      ],
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    }));
    assert.deepEqual(
      args.flatMap((value, index) => value === "--image" ? [args[index + 1]] : []),
      [character, sceneFront, sceneBack],
    );
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.match(submittedPrompt, /（石头山营地·外部=图片2场景参考图）/);
    assert.match(submittedPrompt, /（石头山营地·外部·反面=图片3场景参考图）/);
  } finally {
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina Seedance 2.5 uploads and explicitly binds the selected line-art storyboard", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-line-art-"));
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  const fixed = join(root, "2秒黑屏.mp4");
  const lineArt = join(root, "EP058_SH001_line-art-board_v01.png");
  const character = join(root, "张煜.png");
  await Promise.all([
    writeFile(fixed, "video"),
    writeFile(lineArt, "image"),
    writeFile(character, "image"),
  ]);
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const prompt = "【场景描述】雨林高地。\n【出场人物】张煜\n【出场道具】无\n【人物位置】张煜站立。\n线稿故事板：\n【画面视觉基调】真人电影质感。\n【剧本】张煜回头。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 张煜回头。";
    const args = buildDreaminaVideoArgs(task({
      prompt,
      assets: [
        { id: "board", taskId: "task", kind: "primary", entityName: "EP058_SH001_线稿故事板", path: lineArt, sortOrder: 0 },
        { id: "character", taskId: "task", kind: "character", entityName: "张煜", path: character, sortOrder: 1 },
      ],
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    }));
    assert.deepEqual(
      args.flatMap((value, index) => value === "--image" ? [args[index + 1]] : []),
      [lineArt, character],
    );
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.match(
      submittedPrompt,
      /线稿故事板：\n图片1，仅参考构图、景别、运镜、人物站位关系、动作与九格剧情顺序/,
    );
    assert.equal(submittedPrompt.includes("EP058_SH001_线稿故事板="), false);
    assert.match(submittedPrompt, /【出场人物】（张煜=图片2）/);
  } finally {
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina Seedance 2.5 can omit a failed primary storyboard without shifting other bindings incorrectly", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-omit-primary-"));
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  const fixed = join(root, "2秒黑屏.mp4");
  const lineArt = join(root, "EP057_SH002_line-art-board_v01.png");
  const character = join(root, "张煜.png");
  await Promise.all([writeFile(fixed, "video"), writeFile(lineArt, "image"), writeFile(character, "image")]);
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const args = buildDreaminaVideoArgs(task({
      prompt: "【场景描述】雨林。\n【出场人物】张煜\n【出场道具】无\n【人物位置】张煜站立。\n线稿故事板：\n【剧本】无对白。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 张煜撤离。",
      assets: [
        { id: "board", taskId: "task", kind: "primary", entityName: "EP057_SH002_线稿故事板", path: lineArt, sortOrder: 0 },
        { id: "character", taskId: "task", kind: "character", entityName: "张煜", path: character, sortOrder: 1 },
      ],
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
        omittedReferenceNames: ["EP057_SH002_线稿故事板"],
      },
    }));
    assert.deepEqual(
      args.flatMap((value, index) => value === "--image" ? [args[index + 1]] : []),
      [character],
    );
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.equal(submittedPrompt.includes("线稿故事板："), false);
    assert.match(submittedPrompt, /【出场人物】（张煜=图片1）/);
  } finally {
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina Seedance 2.5 fills a missing authored character from the project asset library and binds it in place", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-library-character-"));
  const previousAssetRoot = process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT;
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  const { mkdir } = await import("node:fs/promises");
  const characterDir = join(root, "人物资产");
  await mkdir(characterDir, { recursive: true });
  const fixed = join(root, "2秒黑屏.mp4");
  const zhang = join(root, "张煜.png");
  const shen = join(characterDir, "沈酥月.png");
  await Promise.all([writeFile(fixed, "video"), writeFile(zhang, "image"), writeFile(shen, "image")]);
  process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT = root;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const prompt = "【场景描述】海岸。\n【出场人物】张煜、沈酥月\n【出场道具】无\n【人物位置】二人并肩。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】无对白。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 张煜和沈酥月撤离。";
    const args = buildDreaminaVideoArgs(task({
      prompt,
      assets: [
        { id: "zhang", taskId: "task", kind: "character", entityName: "张煜", path: zhang, sortOrder: 0 },
      ],
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    }));
    assert.deepEqual(
      args.flatMap((value, index) => value === "--image" ? [args[index + 1]] : []),
      [zhang, shen],
    );
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.match(submittedPrompt, /【出场人物】（张煜=图片1）、（沈酥月=图片2）/);
    assert.equal(submittedPrompt.includes("张煜、沈酥月"), false);
  } finally {
    if (previousAssetRoot === undefined) delete process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT;
    else process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT = previousAssetRoot;
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina Seedance 2.5 binds a family-group cast name to its exact base character asset", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-family-character-"));
  const previousAssetRoot = process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT;
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  const { mkdir } = await import("node:fs/promises");
  const propDir = join(root, "道具资产");
  await mkdir(propDir, { recursive: true });
  const fixed = join(root, "2秒黑屏.mp4");
  const xiaofei = join(propDir, "小肥.png");
  await Promise.all([writeFile(fixed, "video"), writeFile(xiaofei, "image")]);
  process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT = root;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const prompt = "【场景描述】营地。\n【出场人物】小肥一家\n【出场道具】无\n【人物位置】一家在中央。\n【画面视觉基调】电影写实。\n【光影】日光。\n【剧本】无对白。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 小肥一家奔跑。";
    const args = buildDreaminaVideoArgs(task({
      prompt,
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    }));
    assert.deepEqual(
      args.flatMap((value, index) => value === "--image" ? [args[index + 1]] : []),
      [xiaofei],
    );
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.match(submittedPrompt, /【出场人物】（小肥一家=图片1）/);
  } finally {
    if (previousAssetRoot === undefined) delete process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT;
    else process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT = previousAssetRoot;
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina Seedance 2.5 merges a voiced prop image with its named voice reference", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-voiced-prop-"));
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  const fixed = join(root, "2秒黑屏.mp4");
  const drone = join(root, "无人机.png");
  const directorAudio = join(root, "总导演声音.wav");
  await Promise.all([writeFile(fixed, "video"), writeFile(drone, "image"), writeFile(directorAudio, "audio")]);
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const prompt = "【场景描述】战场。\n【出场人物】无人机（总导演声音）\n【出场道具】无人机\n【人物位置】无人机在中央。\n【画面视觉基调】电影写实。\n【光影】夜色。\n【剧本】\n无人机（总导演声音）：撤离。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 无人机（总导演声音）升空。";
    const args = buildDreaminaVideoArgs(task({
      prompt,
      assets: [
        { id: "drone", taskId: "task", kind: "prop", entityName: "无人机", path: drone, sortOrder: 0 },
      ],
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    }));
    assert.deepEqual(
      args.flatMap((value, index) => value === "--audio" ? [args[index + 1]] : []),
      [directorAudio],
    );
    const submittedPrompt = args[args.indexOf("--prompt") + 1];
    assert.match(submittedPrompt, /【出场人物】（无人机=音频1\+图片1）/);
    assert.equal(submittedPrompt.includes("无人机（总导演声音）"), false);
  } finally {
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina CLI does not misbind or block a speaking character whose audio filename is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-audio-missing-"));
  const previous = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  try {
    const prompt = "【场景描述】海岸。\n【出场人物】张煜\n【出场道具】无\n【人物位置】张煜站立。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】\n张煜：走。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 张煜撤离。";
    const args = buildDreaminaVideoArgs(task({ prompt }));
    assert.equal(args.includes("--audio"), false);
  } finally {
    if (previous === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previous;
  }
});

test("Dreamina Seedance 2.5 allows no optional image references", async () => {
  const root = await mkdtemp(join(tmpdir(), "dreamina-cli-no-image-"));
  const previousAudio = process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
  const previousFixed = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = root;
  const fixed = join(root, "2秒黑屏.mp4");
  await writeFile(fixed, "video");
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixed;
  try {
    const prompt = "【场景描述】海岸。\n【出场人物】无\n【出场道具】无\n【人物位置】空镜。\n【画面视觉基调】电影写实。\n【光影】黄昏。\n【剧本】无对白。\n【30秒分秒运镜及切镜视频提示词】00:00-00:30 海浪。";
    const noImages = task({
      prompt,
      assets: [],
      params: {
        executionBackend: "cli",
        workflowProfile: "video_2_5_30s",
        model: "seedance2.5",
        duration: 30,
        aspectRatio: "9:16",
        resolution: "480p",
      },
    });
    const args = buildDreaminaVideoArgs(noImages);
    assert.equal(args.includes("--image"), false);
    assert.deepEqual(args.slice(args.indexOf("--video"), args.indexOf("--video") + 2), ["--video", fixed]);
  } finally {
    if (previousAudio === undefined) delete process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR;
    else process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR = previousAudio;
    if (previousFixed === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
    else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixed;
  }
});

test("Dreamina CLI status mapping distinguishes acceptance, success, rejection, and web compliance", () => {
  assert.deepEqual(dreaminaPollResult({ gen_status: "querying" }), { state: "generating" });
  assert.deepEqual(dreaminaPollResult({ gen_status: "success" }), { state: "ready" });
  assert.deepEqual(dreaminaPollResult({ gen_status: "fail", fail_reason: "内容审核未通过" }), {
    state: "failed",
    errorCode: "REJECTED",
    message: "内容审核未通过",
  });
  assert.deepEqual(dreaminaPollResult({ gen_status: "fail", fail_reason: "upload image: no file upload" }), {
    state: "failed",
    errorCode: "NETWORK",
    message: "upload image: no file upload",
    retryable: false,
  });
  assert.deepEqual(dreaminaPollResult({ gen_status: "fail", fail_reason: "AigcComplianceConfirmationRequired" }), {
    state: "blocked",
    errorCode: "LOGIN_REQUIRED",
    message: "该模型需先在即梦网页端完成一次生成确认，再重试 CLI 任务",
  });
});

test("Dreamina CLI remote ids retain submit_id and make task routing sticky", async () => {
  assert.equal(dreaminaSubmitId("dreamina:submit-123"), "submit-123");
  assert.equal(dreaminaSubmitId("canvas-node-1"), null);
  assert.equal(isDreaminaCliTask({ remoteId: "dreamina:submit-123" }), true);

  const calls = [];
  const adapter = (name) => ({
    platform: "jimeng",
    async openLogin() {},
    async inspectCapacity() { return { platform: "jimeng", status: "ready", maxConcurrency: 1, activeCount: 0, lastCheckedAt: null, message: null }; },
    async auditSubmission() { return { passed: true, checks: [], promptHash: "", screenshotPath: null }; },
    async submit() { calls.push(`${name}:submit`); return { remoteId: name, remoteUrl: "" }; },
    async poll() { calls.push(`${name}:poll`); return { state: "generating" }; },
    async download() { calls.push(`${name}:download`); },
    async captureFailure() {},
  });
  let backend = "cli";
  const router = new JimengRouterAdapter(adapter("canvas"), adapter("cli"), () => backend);
  await router.submit(task({ params: { ...task().params, executionBackend: "cli" } }));
  backend = "canvas";
  const submitted = task({ remoteId: "dreamina:submit-123", status: "generating" });
  await router.poll(submitted);
  await router.download(submitted, "/tmp/unused.mp4");
  backend = "cli";
  const canvasSubmitted = task({ remoteId: "canvas-node-456", status: "generating" });
  await router.poll(canvasSubmitted);
  assert.deepEqual(calls, ["cli:submit", "cli:poll", "cli:download", "canvas:poll"]);
});
