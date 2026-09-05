import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  buildXiaoyunqueCliPrompt,
  buildXiaoyunqueVideoArgs,
  isPippitCliTask,
  pippitPollResult,
  pippitRemoteIdentity,
  pippitTransientQueryError,
  xiaoyunqueCliReferenceLimits,
} = await import("../build-local/server/platforms/xiaoyunque-cli-adapter.js");
const { XiaoyunqueRouterAdapter } = await import(
  "../build-local/server/platforms/xiaoyunque-router-adapter.js"
);

function task(overrides = {}) {
  return {
    id: "task-xyq-1",
    projectId: "project-1",
    episodeId: "episode-1",
    episodeNumber: 1,
    shotNumber: 1,
    prompt: "【场景描述】雨夜街道。\n【出场人物】张煜\n【出场道具】短刀\n【人物位置】张煜站在画面中央。\n【画面视觉基调】真人电影质感。\n【光影】冷色路灯。\n【剧本】张煜握紧短刀。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 中景跟随张煜快速回头并拔刀。",
    mode: "image_to_video",
    platform: "xiaoyunque",
    assignedPlatform: "xiaoyunque",
    jimengAccountId: "account1",
    xiaoyunqueAccountId: "account1",
    status: "ready",
    params: {
      executionBackend: "cli",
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

test("Pippit CLI maps studio assets to Jimeng-style inline bindings and direct-video flags", async () => {
  const root = await mkdtemp(join(tmpdir(), "pippit-cli-assets-"));
  const storyboard = join(root, "storyboard.png");
  const character = join(root, "张煜.png");
  const prop = join(root, "短刀.png");
  await Promise.all([
    writeFile(storyboard, "image"),
    writeFile(character, "image"),
    writeFile(prop, "image"),
  ]);
  const current = task({
    assets: [
      { id: "character", taskId: "task-xyq-1", kind: "character", entityName: "张煜", path: character, sortOrder: 1 },
      { id: "primary", taskId: "task-xyq-1", kind: "primary", entityName: "故事分镜参考图", path: storyboard, sortOrder: 0 },
      { id: "prop", taskId: "task-xyq-1", kind: "prop", entityName: "短刀", path: prop, sortOrder: 2 },
    ],
  });
  const bundle = buildXiaoyunqueCliPrompt(current);
  assert.deepEqual(bundle.images.map((item) => item.entityName), [
    "故事分镜参考图",
    "张煜",
    "短刀",
  ]);
  assert.match(bundle.prompt, /【出场人物】（张煜=图片2）/);
  assert.match(bundle.prompt, /【出场道具】（短刀=图片3）/);
  assert.equal(bundle.prompt.includes("【图片参考绑定】"), false);
  assert.equal(bundle.prompt.includes("【音频参考绑定】"), false);
  assert.equal(bundle.prompt.includes("【绑定规则】"), false);

  const args = buildXiaoyunqueVideoArgs(current);
  assert.equal(args[0], "generate-video");
  assert.deepEqual(
    args.flatMap((value, index) => value === "--image" ? [args[index + 1]] : []),
    [storyboard, character, prop],
  );
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), [
    "--model",
    "Seedance_2.0_mini_lite",
  ]);
  assert.deepEqual(args.slice(args.indexOf("--ratio"), args.indexOf("--ratio") + 2), [
    "--ratio",
    "9:16",
  ]);
});

test("Pippit Seedance 2.5 binds storyboard, scene, cast, prop, and every timed cast mention in place", async () => {
  const root = await mkdtemp(join(tmpdir(), "pippit-cli-inline-bindings-"));
  const storyboard = join(root, "线稿故事板.png");
  const scene = join(root, "四季山营地.png");
  const character = join(root, "张煜.png");
  const prop = join(root, "木哨.png");
  await Promise.all([
    writeFile(storyboard, "image"),
    writeFile(scene, "image"),
    writeFile(character, "image"),
    writeFile(prop, "image"),
  ]);
  const current = task({
    prompt: "【场景描述】四季山营地。\n【出场人物】张煜\n【出场道具】木哨\n【人物位置】张煜站在画面中央。\n线稿故事板：\n【画面视觉基调】真人电影质感。\n【剧本】张煜握紧木哨。\n【30秒分秒运镜及切镜视频提示词】00:00-00:10 张煜回头；00:10-00:30 张煜吹响木哨。",
    assets: [
      { id: "primary", taskId: "task-xyq-1", kind: "primary", entityName: "EP02_SH04_线稿故事板", path: storyboard, sortOrder: 0 },
      { id: "scene", taskId: "task-xyq-1", kind: "scene", entityName: "四季山营地", path: scene, sortOrder: 1 },
      { id: "character", taskId: "task-xyq-1", kind: "character", entityName: "张煜", path: character, sortOrder: 2 },
      { id: "prop", taskId: "task-xyq-1", kind: "prop", entityName: "木哨", path: prop, sortOrder: 3 },
    ],
    params: {
      executionBackend: "cli",
      workflow: "video_2_5_30s",
      model: "seedance2.5",
      aspectRatio: "9:16",
      duration: 30,
      resolution: "480p",
    },
  });
  const bundle = buildXiaoyunqueCliPrompt(current);
  assert.match(bundle.prompt, /【场景描述】（四季山营地=图片3场景参考图）/);
  assert.match(bundle.prompt, /【出场人物】（张煜=图片2）/);
  assert.match(bundle.prompt, /【出场道具】（木哨=图片4）/);
  assert.match(
    bundle.prompt,
    /线稿故事板：\n图片1，仅参考构图、景别、运镜、人物站位关系、动作与九格剧情顺序/,
  );
  const motion = bundle.prompt.split("【30秒分秒运镜及切镜视频提示词】")[1];
  assert.equal((motion.match(/张煜 @图片2/g) ?? []).length, 2);
  assert.equal(bundle.prompt.includes("【人物位置】张煜 @图片2"), false);
  assert.equal(bundle.prompt.includes("EP02_SH04_线稿故事板="), false);
});

test("Pippit inline bindings keep overlapping entity names independent", async () => {
  const root = await mkdtemp(join(tmpdir(), "pippit-cli-overlapping-bindings-"));
  const machete = join(root, "砍刀.png");
  const knife = join(root, "刀.png");
  await Promise.all([writeFile(machete, "image"), writeFile(knife, "image")]);
  const bundle = buildXiaoyunqueCliPrompt(task({
    prompt: "【场景描述】营地。\n【出场人物】无\n【出场道具】砍刀、刀\n【人物位置】无。\n【剧本】无对白。\n【15秒分秒运镜及切镜视频提示词】00:00-00:15 展示道具。",
    assets: [
      { id: "machete", taskId: "task-xyq-1", kind: "prop", entityName: "砍刀", path: machete, sortOrder: 0 },
      { id: "knife", taskId: "task-xyq-1", kind: "prop", entityName: "刀", path: knife, sortOrder: 1 },
    ],
  }));
  assert.match(bundle.prompt, /【出场道具】（砍刀=图片1）、（刀=图片2）/);
  assert.equal(bundle.prompt.includes("砍（刀="), false);
});

test("Pippit CLI maps Seedance 2.5 to the 50-material profile and adds an unbound fixed video", async () => {
  const root = await mkdtemp(join(tmpdir(), "pippit-cli-seedance25-"));
  const fixedVideo = join(root, "2秒黑屏.mp4");
  await writeFile(fixedVideo, "video");
  const previousFixedVideo = process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = fixedVideo;
  const current = task({
    params: {
      executionBackend: "cli",
      workflow: "video_2_5_30s",
      model: "seedance2.5",
      aspectRatio: "9:16",
      duration: 30,
      resolution: "480p",
    },
  });
  const args = buildXiaoyunqueVideoArgs(current);
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), [
    "--model",
    "Seedance_2.5",
  ]);
  assert.deepEqual(args.slice(args.indexOf("--duration"), args.indexOf("--duration") + 2), [
    "--duration",
    "30",
  ]);
  assert.deepEqual(
    args.flatMap((value, index) => value === "--video" ? [args[index + 1]] : []),
    [fixedVideo],
  );
  assert.doesNotMatch(args[args.indexOf("--prompt") + 1], /2秒黑屏|视频1/);
  assert.deepEqual(xiaoyunqueCliReferenceLimits(current), {
    seedance25: true,
    maximumTotal: 50,
    maximumImages: 50,
    maximumVideos: 50,
    maximumAudio: 50,
  });
  if (previousFixedVideo === undefined) delete process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE;
  else process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE = previousFixedVideo;
});

test("Pippit CLI keeps Seedance 2.0 on the 9 image / 3 video / 3 audio limits", () => {
  assert.deepEqual(xiaoyunqueCliReferenceLimits(task()), {
    seedance25: false,
    maximumTotal: 15,
    maximumImages: 9,
    maximumVideos: 3,
    maximumAudio: 3,
  });
});

test("Pippit remote identity round-trips without exposing IDs in the prefix", () => {
  const encoded = `pippit:${Buffer.from(JSON.stringify({
    threadId: "thread-123",
    runId: "run-456",
  })).toString("base64url")}`;
  assert.deepEqual(pippitRemoteIdentity(encoded), {
    threadId: "thread-123",
    runId: "run-456",
  });
  assert.equal(isPippitCliTask({ remoteId: encoded }), true);
  assert.equal(pippitRemoteIdentity("xiaoyunque-canvas-task"), null);
});

test("Pippit query results distinguish generation, completion, login, and rejection", () => {
  assert.deepEqual(pippitPollResult({ completed: false }), { state: "generating" });
  assert.deepEqual(
    pippitPollResult({ completed: true, videos: [{ output_path: "/tmp/out.mp4" }] }),
    { state: "ready" },
  );
  assert.equal(
    pippitPollResult({ completed: true, error_message: "token unauthorized" }).state,
    "blocked",
  );
  assert.equal(
    pippitPollResult({ completed: true, error_message: "内容审核拒绝" }).errorCode,
    "REJECTED",
  );
  assert.equal(pippitTransientQueryError("Ak查询失败 log_id=20260819ABC"), true);
  assert.equal(pippitTransientQueryError("network timeout"), false);
});

test("Xiaoyunque router sticks existing Pippit tasks to CLI after backend changes", async () => {
  const calls = [];
  const adapter = (name) => ({
    platform: "xiaoyunque",
    openLogin: async () => {},
    inspectCapacity: async () => ({ platform: "xiaoyunque", status: "ready", maxConcurrency: 1, activeCount: 0, lastCheckedAt: null, message: null }),
    auditSubmission: async () => ({ passed: true, checks: [], promptHash: "", screenshotPath: null }),
    submit: async () => ({ remoteId: `${name}-remote`, remoteUrl: "" }),
    poll: async () => { calls.push(`${name}:poll`); return { state: "generating" }; },
    download: async () => { calls.push(`${name}:download`); },
    captureFailure: async () => {},
  });
  let backend = "canvas";
  const router = new XiaoyunqueRouterAdapter(
    adapter("canvas"),
    adapter("cli"),
    () => backend,
  );
  const encoded = `pippit:${Buffer.from(JSON.stringify({ threadId: "t", runId: "r" })).toString("base64url")}`;
  backend = "canvas";
  await router.poll(task({ remoteId: encoded }));
  await router.poll(task({ remoteId: "xiaoyunque-canvas-task" }));
  assert.deepEqual(calls, ["cli:poll", "canvas:poll"]);
});
