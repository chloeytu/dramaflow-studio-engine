import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { installStagedJianyingDraftAtomically } = await import(
  "../build-local/server/jianying-atomic-install.js"
);
const { validateConcatFullClipsStaging } = await import(
  "../build-local/server/auto-edit-staging-validator.js"
);

const closedGate = async () => ({
  schemaVersion: "dramaflow-jianying-process-gate/v1",
  checkedAt: "2026-08-23T00:00:00.000Z",
  command: "ps -axo comm=",
  editorRunning: false,
  matchedProcesses: [],
});

async function createStaging(root, name, required = ["draft_content.json", "draft_info.json", "draft_meta_info.json"]) {
  const stagingRoot = join(root, ".dramaflow-auto-edit-staging");
  const stagingPath = join(stagingRoot, `${name}.partial`);
  await mkdir(stagingPath, { recursive: true });
  for (const file of required) {
    await writeFile(join(stagingPath, file), file === "draft_meta_info.json"
      ? JSON.stringify({ draft_name: "temporary", draft_fold_path: stagingPath, draft_root_path: stagingRoot })
      : "{}", "utf8");
  }
  return { stagingRoot, stagingPath };
}

function validJoinOnlyContent(sourcePath) {
  return {
    duration: 1_000_000,
    fps: 30,
    materials: {
      videos: [{
        id: "video-1", path: sourcePath, media_path: "", duration: 1_000_000, crop_scale: 1,
        crop: { upper_left_x: 0, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0,
          lower_left_x: 0, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 },
      }],
      speeds: [{ id: "speed-1", type: "speed", speed: 1, mode: 0, curve_speed: null }],
      texts: [], audios: [], audio_fades: [], transitions: [],
    },
    tracks: [{
      type: "video", name: "main_track", attribute: 0, flag: 0,
      segments: [{
        material_id: "video-1", visible: true, reverse: false, speed: 1, volume: 1,
        target_timerange: { start: 0, duration: 1_000_000 },
        source_timerange: { start: 0, duration: 1_000_000 },
        common_keyframes: [], keyframe_refs: [], extra_material_refs: ["speed-1"],
        clip: { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0,
          scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } },
      }],
    }],
  };
}

const joinOnlyExpectation = (sourcePath) => ({
  fps: 30,
  durationUs: 1_000_000,
  clips: [{ sourcePath, durationUs: 1_000_000, timelineStartUs: 0, sourceVolume: 1,
    scale: 1, transformX: 0, transformY: 0, rotation: 0 }],
});

function validCaptionAndAudioContent(videoPath, audioPath) {
  const content = validJoinOnlyContent(videoPath);
  content.materials.texts.push({
    id: "text-1",
    type: "text",
    global_alpha: 1,
    content: JSON.stringify({
      text: "系统默认字幕",
      styles: [{ fill: { alpha: 1, content: { solid: { alpha: 1 } } } }],
    }),
  });
  content.materials.audios.push({
    id: "audio-1",
    type: "extract_music",
    path: audioPath,
    media_path: "",
    duration: 1_000_000,
    wave_points: [],
  });
  content.materials.speeds.push({
    id: "speed-audio-1",
    type: "speed",
    speed: 1,
    mode: 0,
    curve_speed: null,
  });
  content.tracks.push({
    type: "text",
    name: "captions",
    attribute: 0,
    flag: 0,
    segments: [{
      material_id: "text-1",
      visible: true,
      reverse: false,
      speed: 1,
      volume: 1,
      render_index: 0,
      track_render_index: 0,
      target_timerange: { start: 100_000, duration: 400_000 },
      source_timerange: null,
      common_keyframes: [],
      keyframe_refs: [],
      extra_material_refs: [],
      clip: {
        alpha: 1,
        flip: { horizontal: false, vertical: false },
        rotation: 0,
        scale: { x: 1, y: 1 },
        transform: { x: 0, y: -0.6 },
      },
    }],
  });
  content.tracks.push({
    type: "audio",
    name: "audio_sfx",
    attribute: 0,
    flag: 0,
    segments: [{
      material_id: "audio-1",
      visible: true,
      reverse: false,
      is_tone_modify: false,
      speed: 1,
      volume: 0.8,
      render_index: 0,
      track_render_index: 0,
      target_timerange: { start: 0, duration: 1_000_000 },
      source_timerange: { start: 0, duration: 1_000_000 },
      common_keyframes: [],
      keyframe_refs: [],
      extra_material_refs: ["speed-audio-1"],
      clip: null,
      hdr_settings: null,
    }],
  });
  return content;
}

const captionAndAudioExpectation = (videoPath, audioPath) => ({
  ...joinOnlyExpectation(videoPath),
  captions: [{
    text: "系统默认字幕",
    startUs: 100_000,
    durationUs: 400_000,
    transformY: -0.6,
    maxCharacters: 16,
  }],
  audioTracks: [{
    kind: "sfx",
    sourcePath: audioPath,
    startUs: 0,
    durationUs: 1_000_000,
    volume: 0.8,
    fadeInUs: 0,
    fadeOutUs: 0,
    volumeKeyframes: [],
  }],
});

test("staged Jianying installer atomically names and installs a complete draft", async () => {
  const root = await mkdtemp(join(tmpdir(), "jianying-atomic-success-"));
  try {
    const draftRoot = join(root, "drafts");
    await mkdir(draftRoot);
    const draftName = "EP099_自动剪辑";
    const draftPath = join(draftRoot, draftName);
    const { stagingRoot, stagingPath } = await createStaging(root, draftName);
    const result = await installStagedJianyingDraftAtomically({
      stagingPath, draftPath, draftRoot, draftName,
    }, closedGate);
    assert.equal(existsSync(stagingPath), false);
    assert.equal(existsSync(draftPath), true);
    assert.deepEqual(result.stagingPolicy, {
      mode: "adjacent_staging_then_atomic_rename",
      stagingRoot,
      finalInstallUsedAtomicRename: true,
      temporaryDraftRemoved: true,
    });
    const meta = JSON.parse(await readFile(join(draftPath, "draft_meta_info.json"), "utf8"));
    assert.equal(meta.draft_name, draftName);
    assert.equal(meta.draft_fold_path, draftPath);
    assert.equal(meta.draft_root_path, draftRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staged Jianying installer returns evidence from the post-gate validation read", async () => {
  const root = await mkdtemp(join(tmpdir(), "jianying-atomic-final-evidence-"));
  try {
    const draftRoot = join(root, "drafts");
    await mkdir(draftRoot);
    const draftName = "EP099_最终证据时序";
    const draftPath = join(draftRoot, draftName);
    const sourcePath = join(root, "EP099-SH01.mp4");
    await writeFile(sourcePath, "test-source", "utf8");
    const { stagingPath } = await createStaging(root, draftName);
    const contentPath = join(stagingPath, "draft_content.json");
    await writeFile(contentPath, JSON.stringify(validJoinOnlyContent(sourcePath)), "utf8");
    const events = [];

    const result = await installStagedJianyingDraftAtomically({
      stagingPath,
      draftPath,
      draftRoot,
      draftName,
      validateStaging: async (path) => {
        events.push("staging_validation");
        const content = JSON.parse(await readFile(join(path, "draft_content.json"), "utf8"));
        const evidence = validateConcatFullClipsStaging(content, joinOnlyExpectation(sourcePath));
        return { ...evidence, gateMarker: content.gate_marker };
      },
    }, async () => {
      events.push("process_gate");
      const content = JSON.parse(await readFile(contentPath, "utf8"));
      content.gate_marker = "written-during-process-gate";
      await writeFile(contentPath, JSON.stringify(content), "utf8");
      return closedGate();
    });
    events.push("returned_after_atomic_rename");

    assert.deepEqual(events, ["process_gate", "staging_validation", "returned_after_atomic_rename"]);
    assert.equal(result.stagingValidation.gateMarker, "written-during-process-gate");
    assert.equal(result.stagingValidation.allSourceDurationsExact, true);
    assert.equal(Number.isNaN(Date.parse(result.stagingValidationCompletedAt)), false);
    assert.equal(Number.isNaN(Date.parse(result.installedAt)), false);
    assert.equal(existsSync(stagingPath), false);
    assert.equal(existsSync(draftPath), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staged Jianying installer preserves a racing final draft and removes its temporary draft", async () => {
  const root = await mkdtemp(join(tmpdir(), "jianying-atomic-race-"));
  try {
    const draftRoot = join(root, "drafts");
    const draftName = "EP099_自动剪辑";
    const draftPath = join(draftRoot, draftName);
    await mkdir(draftPath, { recursive: true });
    const sentinelPath = join(draftPath, "human-draft-sentinel.txt");
    await writeFile(sentinelPath, "must survive", "utf8");
    const { stagingPath } = await createStaging(root, draftName);
    await assert.rejects(() => installStagedJianyingDraftAtomically({
      stagingPath, draftPath, draftRoot, draftName,
    }, closedGate), /目标草稿在临时构建期间出现，禁止覆盖/u);
    assert.equal(await readFile(sentinelPath, "utf8"), "must survive");
    assert.equal(existsSync(stagingPath), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staged Jianying installer cleans up when the second editor gate fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "jianying-atomic-gate-"));
  try {
    const draftRoot = join(root, "drafts");
    await mkdir(draftRoot);
    const draftName = "EP099_自动剪辑";
    const draftPath = join(draftRoot, draftName);
    const { stagingPath } = await createStaging(root, draftName);
    await assert.rejects(() => installStagedJianyingDraftAtomically({
      stagingPath, draftPath, draftRoot, draftName,
    }, async () => { throw new Error("剪映或 CapCut 正在运行"); }), /正在运行/u);
    assert.equal(existsSync(stagingPath), false);
    assert.equal(existsSync(draftPath), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staged Jianying installer removes an incomplete worker output", async () => {
  const root = await mkdtemp(join(tmpdir(), "jianying-atomic-incomplete-"));
  try {
    const draftRoot = join(root, "drafts");
    await mkdir(draftRoot);
    const draftName = "EP099_自动剪辑";
    const draftPath = join(draftRoot, draftName);
    const { stagingPath } = await createStaging(root, draftName, ["draft_content.json"]);
    await assert.rejects(() => installStagedJianyingDraftAtomically({
      stagingPath, draftPath, draftRoot, draftName,
    }, closedGate), /临时草稿缺少 draft_info\.json/u);
    assert.equal(existsSync(stagingPath), false);
    assert.equal(existsSync(draftPath), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staged Jianying installer revalidates after the editor gate and rejects a racing 10ms trim", async () => {
  const root = await mkdtemp(join(tmpdir(), "jianying-preinstall-racing-trim-"));
  try {
    const draftRoot = join(root, "drafts");
    await mkdir(draftRoot);
    const draftName = "EP099_门禁竞态裁切";
    const draftPath = join(draftRoot, draftName);
    const sourcePath = join(root, "EP099-SH01.mp4");
    await writeFile(sourcePath, "test-source", "utf8");
    const { stagingPath } = await createStaging(root, draftName);
    const contentPath = join(stagingPath, "draft_content.json");
    await writeFile(contentPath, JSON.stringify(validJoinOnlyContent(sourcePath)), "utf8");
    let validationCount = 0;

    await assert.rejects(() => installStagedJianyingDraftAtomically({
      stagingPath, draftPath, draftRoot, draftName,
      validateStaging: async (path) => {
        validationCount += 1;
        validateConcatFullClipsStaging(
          JSON.parse(await readFile(join(path, "draft_content.json"), "utf8")),
          joinOnlyExpectation(sourcePath),
        );
      },
    }, async () => {
      const mutated = JSON.parse(await readFile(contentPath, "utf8"));
      mutated.tracks[0].segments[0].source_timerange.start = 10_000;
      mutated.tracks[0].segments[0].source_timerange.duration = 990_000;
      await writeFile(contentPath, JSON.stringify(mutated), "utf8");
      return closedGate();
    }), /源起点 必须是精确整数微秒 0/u);

    assert.equal(validationCount, 1, "安装器应在第二次进程门禁之后执行最后一次精确校验");
    assert.equal(existsSync(stagingPath), false);
    assert.equal(existsSync(draftPath), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const scenario of [
  {
    label: "10ms head trim",
    mutate(content) {
      content.tracks[0].segments[0].source_timerange.start = 10_000;
      content.tracks[0].segments[0].source_timerange.duration = 990_000;
    },
    error: /源起点 必须是精确整数微秒 0/u,
  },
  {
    label: "10ms tail trim",
    mutate(content) {
      content.tracks[0].segments[0].source_timerange.duration = 990_000;
      content.tracks[0].segments[0].target_timerange.duration = 990_000;
    },
    error: /源时长 必须是精确整数微秒 1000000/u,
  },
  {
    label: "speed change",
    mutate(content) { content.tracks[0].segments[0].speed = 1.01; },
    error: /speed 必须是数值 1/u,
  },
  {
    label: "speed material change",
    mutate(content) { content.materials.speeds[0].mode = 1; },
    error: /速度材料不是 canonical 固定 1×/u,
  },
  {
    label: "coercible string speed",
    mutate(content) { content.tracks[0].segments[0].speed = "1"; },
    error: /speed 必须是数值 1/u,
  },
]) {
  test(`staged Jianying installer rejects ${scenario.label} before exposing a final draft`, async () => {
    const root = await mkdtemp(join(tmpdir(), "jianying-preinstall-exact-"));
    try {
      const draftRoot = join(root, "drafts");
      await mkdir(draftRoot);
      const draftName = "EP099_只拼接门禁";
      const draftPath = join(draftRoot, draftName);
      const sourcePath = join(root, "EP099-SH01.mp4");
      await writeFile(sourcePath, "test-source", "utf8");
      const { stagingPath } = await createStaging(root, draftName);
      const content = validJoinOnlyContent(sourcePath);
      scenario.mutate(content);
      await writeFile(join(stagingPath, "draft_content.json"), JSON.stringify(content), "utf8");
      await assert.rejects(() => installStagedJianyingDraftAtomically({
        stagingPath, draftPath, draftRoot, draftName,
        validateStaging: async (path) => validateConcatFullClipsStaging(
          JSON.parse(await readFile(join(path, "draft_content.json"), "utf8")),
          joinOnlyExpectation(sourcePath),
        ),
      }, closedGate), scenario.error);
      assert.equal(existsSync(stagingPath), false);
      assert.equal(existsSync(draftPath), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const scenario of [
  {
    label: "racing hidden caption",
    mutate(content) { content.tracks[1].segments[0].visible = false; },
    error: /草稿第 1 条字幕 visible 必须是布尔值 true/u,
  },
  {
    label: "racing non-default caption height",
    mutate(content) { content.tracks[1].segments[0].clip.transform.y = -0.8; },
    error: /草稿第 1 条字幕系统默认 transform_y 必须是数值 -0\.6/u,
  },
  {
    label: "racing 10ms audio trim",
    mutate(content) {
      content.tracks[2].segments[0].source_timerange.duration = 990_000;
      content.tracks[2].segments[0].target_timerange.duration = 990_000;
    },
    error: /草稿声音计划第 1 条目标时长 必须是精确整数微秒 1000000/u,
  },
]) {
  test(`staged Jianying installer rejects ${scenario.label} after the editor gate`, async () => {
    const root = await mkdtemp(join(tmpdir(), "jianying-preinstall-caption-audio-race-"));
    try {
      const draftRoot = join(root, "drafts");
      await mkdir(draftRoot);
      const draftName = "EP099_字幕声音竞态门禁";
      const draftPath = join(draftRoot, draftName);
      const videoPath = join(root, "EP099-SH01.mp4");
      const audioPath = join(root, "EP099-SFX01.wav");
      await writeFile(videoPath, "test-video-source", "utf8");
      await writeFile(audioPath, "test-audio-source", "utf8");
      const { stagingPath } = await createStaging(root, draftName);
      const contentPath = join(stagingPath, "draft_content.json");
      await writeFile(contentPath, JSON.stringify(validCaptionAndAudioContent(videoPath, audioPath)), "utf8");
      let validationCount = 0;

      await assert.rejects(() => installStagedJianyingDraftAtomically({
        stagingPath,
        draftPath,
        draftRoot,
        draftName,
        validateStaging: async (path) => {
          validationCount += 1;
          validateConcatFullClipsStaging(
            JSON.parse(await readFile(join(path, "draft_content.json"), "utf8")),
            captionAndAudioExpectation(videoPath, audioPath),
          );
        },
      }, async () => {
        const mutated = JSON.parse(await readFile(contentPath, "utf8"));
        scenario.mutate(mutated);
        await writeFile(contentPath, JSON.stringify(mutated), "utf8");
        return closedGate();
      }), scenario.error);

      assert.equal(validationCount, 1, "字幕/声音精确校验必须发生在第二次进程门禁之后");
      assert.equal(existsSync(stagingPath), false);
      assert.equal(existsSync(draftPath), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
