#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const pinnedCommit = "3c7755fc6cbe1c36b649d0fee11a300adb96a66b";
const defaultToolRoot = join(homedir(), "Library", "Application Support", "DramaFlow", "tools",
  "capcut-mate", pinnedCommit);
const argument = (name, fallback = null) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};
const legacyToolRoot = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : null;
const toolRoot = resolve(argument("--tool-root",
  legacyToolRoot ?? process.env.CAPCUT_MATE_ROOT ?? defaultToolRoot));
if (!existsSync(join(toolRoot, "src", "pyJianYingDraft"))) {
  throw new Error("usage: node scripts/test-capcut-worker.mjs [--tool-root /path/to/capcut-mate] [--output evidence-root]");
}
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

const evidenceRootArgument = argument("--output");
const evidenceRoot = evidenceRootArgument ? resolve(evidenceRootArgument) : tmpdir();
if (evidenceRootArgument) mkdirSync(evidenceRoot, { recursive: true });
const root = mkdtempSync(join(evidenceRoot,
  evidenceRootArgument ? "run-" : "dramaflow-capcut-worker-"));
try {
  const videoA = join(root, "EP032-SH001.mp4");
  const videoB = join(root, "EP032-SH002.mp4");
  const voice = join(root, "voice.wav");
  const music = join(root, "music.wav");
  const sfx = join(root, "sfx.wav");
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=red:s=360x640:r=30:d=3",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", videoA,
  ]);
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=24:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", videoB,
  ]);
  for (const [path, frequency] of [[voice, 660], [music, 220], [sfx, 880]]) {
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=4`, "-c:a", "pcm_s16le", path]);
  }
  const manifestPath = join(root, "manifest.json");
  const workerManifest = {
    schemaVersion: "dramaflow-rough-cut/v7",
    episodeNumber: 32,
    draftName: "EP032_worker_canary",
    assemblyMode: "concat_full_clips",
    videoMasterDurationUs: 5_000_000,
    captionTransformY: -0.6,
    captionMaxCharacters: 12,
    width: 1080,
    height: 1920,
    fps: 30,
    audioPostPolicy: { sourceVolume: 0.18 },
    audioTracks: [
      { kind: "voice", path: voice, sourceChecksum: sha256(voice), startSec: 0.5, endSec: 1.5, volume: 1, fadeInSec: 0.02, fadeOutSec: 0.03, duckWindows: [] },
      { kind: "voice", path: voice, sourceChecksum: sha256(voice), startSec: 0.75, endSec: 1.25, volume: 0.85,
        fadeInSec: 0.01, fadeOutSec: 0.01, duckWindows: [] },
      { kind: "music", path: music, sourceChecksum: sha256(music), startSec: 0, endSec: 4, volume: 0.2, fadeInSec: 0.35, fadeOutSec: 0.35,
        duckWindows: [{ startSec: 0.5, endSec: 1.5, volume: 0.04 }] },
      { kind: "sfx", path: sfx, sourceChecksum: sha256(sfx), startSec: 2, endSec: 4, volume: 0.72, fadeInSec: 0.02, fadeOutSec: 0.04, duckWindows: [] },
    ],
    captions: [
      { text: "整片拼接测试", startSec: 0.2, endSec: 1.2 },
      { text: "甲乙丙丁戊己庚辛壬癸子丑", startSec: 1.3, endSec: 2.3 },
    ],
    items: [
      {
        episodeNumber: 32,
        shotNumber: 1,
        sourcePath: videoA,
        originalSourcePath: videoA,
        sourceChecksum: sha256(videoA),
        subtitleErased: false,
        visualScale: 1,
        sourceDurationUs: 3_000_000,
        sourceDurationSec: 3,
        keepStartSec: 0,
        keepEndSec: 3,
        speed: 1,
        editSegments: [
          { sourceStartUs: 0, sourceEndUs: 3_000_000,
            sourceStartSec: 0, sourceEndSec: 3, speed: 1, mirrorHorizontal: false },
        ],
      },
      {
        episodeNumber: 32,
        shotNumber: 2,
        sourcePath: videoB,
        originalSourcePath: videoB,
        sourceChecksum: sha256(videoB),
        subtitleErased: true,
        visualScale: 256 / 81,
        sourceDurationUs: 2_000_000,
        sourceDurationSec: 2,
        keepStartSec: 0,
        keepEndSec: 2,
        speed: 1,
        editSegments: [{ sourceStartUs: 0, sourceEndUs: 2_000_000,
          sourceStartSec: 0, sourceEndSec: 2, speed: 1, mirrorHorizontal: false }],
      },
    ],
  };
  workerManifest.audioTracks = workerManifest.audioTracks.map((track) => {
    const startUs = Math.round(track.startSec * 1_000_000);
    const endUs = Math.round(track.endSec * 1_000_000);
    const sourceDurationUs = 4_000_000;
    const durationUs = endUs - startUs;
    return { ...track, sourceDurationUs, videoMasterDurationUs: workerManifest.videoMasterDurationUs,
      startUs, endUs, durationUs,
      rangeBinding: {
        schemaVersion: "dramaflow-auto-edit-audio-video-master-range/v1",
        authority: "video_full_clip_timeline_is_the_only_master_duration",
        videoMasterDurationUs: workerManifest.videoMasterDurationUs,
        sourceDurationUs,
        requestedStartUs: startUs,
        requestedEndUs: endUs,
        requestedDurationUs: durationUs,
        sourceAvailableEndUs: startUs + sourceDurationUs,
        startsInsideVideoMaster: startUs < workerManifest.videoMasterDurationUs,
        hasPositiveDuration: durationUs > 0,
        endsInsideVideoMaster: endUs <= workerManifest.videoMasterDurationUs,
        fitsSourceDuration: endUs <= startUs + sourceDurationUs,
        structuralToleranceUs: 0,
        mayPadLoopFreezeOrStretchAudio: false,
        mayChangeVideoTimeline: false,
      },
    };
  });
  writeFileSync(manifestPath, JSON.stringify(workerManifest), "utf8");
  const outputRoot = join(root, "drafts");
  execFileSync("uv", [
    "run", "--project", toolRoot, "python",
    resolve("scripts/capcut-mate-worker.py"), manifestPath, outputRoot, "EP032_worker_canary",
  ], {
    cwd: resolve("."),
    env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const draftPath = join(outputRoot, "EP032_worker_canary");
  for (const name of ["draft_content.json", "draft_info.json", "draft_meta_info.json"]) {
    assert.ok(existsSync(join(draftPath, name)), `${name} was not generated`);
  }
  const content = JSON.parse(readFileSync(join(draftPath, "draft_content.json"), "utf8"));
  assert.equal(content.fps, 30);
  assert.deepEqual(content.canvas_config, { width: 1080, height: 1920, ratio: "original" });
  assert.equal(content.duration, 5_000_000);
  assert.equal(content.tracks.length, 6);
  const videoTrack = content.tracks.find((track) => track.type === "video");
  assert.ok(videoTrack);
  assert.equal(videoTrack.segments.length, 2);
  assert.deepEqual(
    videoTrack.segments.map((segment) => [
      segment.target_timerange.start,
      segment.target_timerange.duration,
      segment.source_timerange.start,
      segment.source_timerange.duration,
      segment.volume,
    ]),
    [
      [0, 3_000_000, 0, 3_000_000, 0.18],
      [3_000_000, 2_000_000, 0, 2_000_000, 0.18],
    ],
  );
  assert.deepEqual(
    videoTrack.segments.map((segment) => segment.clip.flip.horizontal),
    [false, false],
  );
  assert.deepEqual(videoTrack.segments.map((segment) => segment.clip.scale.x), [1, 256 / 81]);
  assert.deepEqual(videoTrack.segments.map((segment) => segment.clip.scale.y), [1, 256 / 81]);
  assert.deepEqual(
    content.materials.videos.map((video) => video.path),
    [realpathSync(videoA), realpathSync(videoB)],
  );
  const audioTracks = content.tracks.filter((track) => track.type === "audio");
  assert.equal(audioTracks.length, 4);
  assert.deepEqual(audioTracks.map((track) => track.name).sort(),
    ["audio_music", "audio_sfx", "audio_voice", "audio_voice_2"]);
  assert.ok(content.materials.audios.some((audio) => audio.path === realpathSync(music)));
  const captionTrack = content.tracks.find((track) => track.type === "text");
  assert.ok(captionTrack);
  assert.equal(captionTrack.segments.length, 2);
  assert.equal(captionTrack.segments[0].clip.transform.y, -0.6);
  const expectedVideoPaths = [realpathSync(videoA), realpathSync(videoB)];
  const mcpPositiveReceiptPath = join(root, "jianying_safe_positive_receipt.json");
  const mcpPositiveArgs = [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-fps", String(workerManifest.fps),
    "--expected-source-volume", String(workerManifest.audioPostPolicy.sourceVolume),
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-video-scales", JSON.stringify([1, 256 / 81]),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expected-captions", JSON.stringify(workerManifest.captions),
    "--expected-caption-max-characters", String(workerManifest.captionMaxCharacters),
    "--expect-ok",
    "--output", mcpPositiveReceiptPath,
  ];
  const mcpCanary = JSON.parse(execFileSync(process.execPath, mcpPositiveArgs,
    { cwd: resolve("."), encoding: "utf8" }));
  assert.equal(mcpCanary.strictAutoEditValidation.ok, true);
  assert.equal(mcpCanary.timelineSummary.fps, 30);
  assert.equal(mcpCanary.strictAutoEditValidation.evidence.actualFps, 30);
  assert.deepEqual(mcpCanary.strictAutoEditValidation.evidence.expectedVideoDurationsUs,
    workerManifest.items.map((item) => item.sourceDurationUs));
  assert.equal(mcpCanary.strictAutoEditValidation.evidence.allVideoMaterialDurationsCanonical, true);
  assert.equal(mcpCanary.strictAutoEditValidation.evidence.expectedVideoMasterDurationUs,
    workerManifest.videoMasterDurationUs);
  assert.equal(mcpCanary.strictAutoEditValidation.evidence.actualVideoMasterDurationUs,
    workerManifest.videoMasterDurationUs);
  assert.equal(mcpCanary.strictAutoEditValidation.evidence.allAudioVideoMasterRangesCanonical, true);
  assert.deepEqual(mcpCanary.strictAutoEditValidation.evidence.audioVideoMasterRangeEvidence.map((entry) => ({
    expectedSourceDurationUs: entry.expectedSourceDurationUs,
    actualMaterialDurationUs: entry.actualMaterialDurationUs,
    expectedVideoMasterDurationUs: entry.expectedVideoMasterDurationUs,
    actualVideoMasterDurationUs: entry.actualVideoMasterDurationUs,
    expectedStartUs: entry.expectedStartUs,
    actualStartUs: entry.actualStartUs,
    expectedEndUs: entry.expectedEndUs,
    actualEndUs: entry.actualEndUs,
    expectedDurationUs: entry.expectedDurationUs,
    actualTargetDurationUs: entry.actualTargetDurationUs,
    actualSourceDurationUs: entry.actualSourceDurationUs,
  })), workerManifest.audioTracks.map((track) => ({
    expectedSourceDurationUs: track.sourceDurationUs,
    actualMaterialDurationUs: track.sourceDurationUs,
    expectedVideoMasterDurationUs: track.videoMasterDurationUs,
    actualVideoMasterDurationUs: track.videoMasterDurationUs,
    expectedStartUs: track.startUs,
    actualStartUs: track.startUs,
    expectedEndUs: track.endUs,
    actualEndUs: track.endUs,
    expectedDurationUs: track.durationUs,
    actualTargetDurationUs: track.durationUs,
    actualSourceDurationUs: track.durationUs,
  })));
  const runMcpRangeFailure = (name, expectedAudioTracks, extraArgs, issuePattern) => {
    const result = JSON.parse(execFileSync(process.execPath, [
      resolve("scripts/test-jianying-mcp.mjs"), "EP032_worker_canary",
      "--drafts-dir", outputRoot,
      "--expected-duration", "5",
      "--expected-video-paths", JSON.stringify(expectedVideoPaths),
      "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
      "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
      "--expected-audio-tracks", JSON.stringify(expectedAudioTracks),
      ...extraArgs,
      "--expect-failure",
    ], { cwd: resolve("."), encoding: "utf8" }));
    assert.match(result.strictAutoEditValidation.issues.join("；"), issuePattern, name);
  };
  runMcpRangeFailure("mcp_video_master_one_microsecond_long_must_fail", workerManifest.audioTracks,
    ["--expected-video-master-duration-us", "5000001"], /video master|sum exactly/u);
  const wrongAudioWriterEof = structuredClone(workerManifest.audioTracks);
  wrongAudioWriterEof[0].sourceDurationUs -= 1;
  runMcpRangeFailure("mcp_audio_writer_eof_one_microsecond_short_must_fail", wrongAudioWriterEof,
    ["--expected-video-master-duration-us", "5000000"], /draft material duration/u);
  const wrongAudioEnd = structuredClone(workerManifest.audioTracks);
  wrongAudioEnd[0].endUs += 1;
  wrongAudioEnd[0].durationUs += 1;
  wrongAudioEnd[0].endSec = wrongAudioEnd[0].endUs / 1_000_000;
  runMcpRangeFailure("mcp_audio_end_one_microsecond_long_must_fail", wrongAudioEnd,
    ["--expected-video-master-duration-us", "5000000"], /target\/source interval/u);
  const stringAudioRange = structuredClone(workerManifest.audioTracks);
  stringAudioRange[0].endUs = String(stringAudioRange[0].endUs);
  assert.throws(() => execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"), "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-audio-tracks", JSON.stringify(stringAudioRange),
    "--expect-failure",
  ], { cwd: resolve("."), stdio: "ignore" }),
  "MCP wrapper 必须在调用前拒绝可转换的声音整数微秒字符串");
  assert.throws(() => execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expected-caption-transform-y", "-0.8",
    "--expect-failure",
  ], { cwd: resolve("."), stdio: "ignore" }),
  "MCP 输入 schema 必须拒绝由调用方把本地导入默认 -0.8 自报成系统默认");
  assert.equal(mcpCanary.timelineSummary.videoSegmentCount, 2);
  assert.equal(mcpCanary.timelineSummary.videoTrackCount, 1);
  assert.equal(mcpCanary.timelineSummary.allVideoSegmentsFullSource, true);
  assert.equal(mcpCanary.timelineSummary.allVideoSpeedsOne, true);
  assert.equal(mcpCanary.timelineSummary.allVideoSegmentsContiguous, true);
  assert.equal(mcpCanary.timelineSummary.allVideoSegmentsPristine, true);
  assert.equal(mcpCanary.timelineSummary.allVideoTracksCanonical, true);
  assert.equal(mcpCanary.timelineSummary.allVideoSegmentsNoKeyframes, true);
  assert.equal(mcpCanary.timelineSummary.allVideoSegmentsCanonicalConstantSpeed, true);
  assert.deepEqual(mcpCanary.timelineSummary.videoSpeedMaterialEvidence, [
    { type: "speed", speed: 1, mode: 0, curvePresent: false },
    { type: "speed", speed: 1, mode: 0, curvePresent: false },
  ]);
  assert.equal(mcpCanary.timelineSummary.allVideoMaterialsUncropped, true);
  assert.equal(mcpCanary.timelineSummary.transitionCount, 0);
  assert.deepEqual(mcpCanary.timelineSummary.nonCanonicalTrackTypes, []);
  assert.deepEqual(mcpCanary.timelineSummary.nonCanonicalMaterialCategories, []);
  assert.deepEqual(mcpCanary.timelineSummary.videoVolumes, [0.18, 0.18]);
  assert.equal(mcpCanary.timelineSummary.allCaptionsAtSystemDefaultPosition, true);
  assert.equal(mcpCanary.timelineSummary.allCaptionTracksCanonical, true);
  assert.equal(mcpCanary.timelineSummary.allCaptionsVisible, true);
  assert.equal(mcpCanary.timelineSummary.allCaptionsForward, true);
  assert.equal(mcpCanary.timelineSummary.allCaptionsOpaque, true);
  assert.equal(mcpCanary.timelineSummary.allCaptionsNoKeyframes, true);
  assert.equal(mcpCanary.timelineSummary.allCaptionsCanonicalFieldTypes, true);
  assert.equal(mcpCanary.timelineSummary.textTrackCount, 1);
  assert.deepEqual(mcpCanary.timelineSummary.videoScaleValues,
    [{ x: 1, y: 1 }, { x: 256 / 81, y: 256 / 81 }]);
  assert.equal(mcpCanary.timelineSummary.allVideoTransformsCentered, true);
  assert.equal(mcpCanary.timelineSummary.audioSegmentCount, 4);
  assert.deepEqual([...mcpCanary.timelineSummary.audioKinds].sort(), ["music", "sfx", "voice", "voice"]);
  assert.equal(mcpCanary.timelineSummary.allAudioSegmentsWithinTimeline, true);
  assert.equal(mcpCanary.timelineSummary.allAudioTracksCanonical, true);
  assert.equal(mcpCanary.timelineSummary.allAudioSegmentsVisible, true);
  assert.equal(mcpCanary.timelineSummary.allAudioSegmentsForward, true);
  assert.equal(mcpCanary.timelineSummary.allAudioSegmentsSourceAligned, true);
  assert.equal(mcpCanary.timelineSummary.allAudioSegmentsCanonicalConstantSpeed, true);
  assert.equal(mcpCanary.timelineSummary.allAudioSegmentsCanonicalFade, true);
  assert.equal(mcpCanary.timelineSummary.allAudioSegmentsCanonicalFieldTypes, true);
  assert.equal(mcpCanary.timelineSummary.musicVolumeKeyframeCount, 4);
  const wrongWriterEofDurationsUs = workerManifest.items.map((item) => item.sourceDurationUs);
  wrongWriterEofDurationsUs[0] -= 1;
  const wrongWriterEofMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(wrongWriterEofDurationsUs),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.match(wrongWriterEofMcpCanary.strictAutoEditValidation.issues.join("；"),
    /does not match pinned-writer EOF/u,
    "MCP 必须拒绝与素材阶段冻结 writer EOF 相差 1 微秒的完整外观草稿");
  const wrongVideoChecksums = workerManifest.items.map((item) => item.sourceChecksum);
  wrongVideoChecksums[0] = `${wrongVideoChecksums[0][0] === "a" ? "b" : "a"}${wrongVideoChecksums[0].slice(1)}`;
  const wrongChecksumMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"), "EP032_worker_canary", "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(wrongVideoChecksums),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks), "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.match(wrongChecksumMcpCanary.strictAutoEditValidation.issues.join("；"),
    /does not match approved source checksum/u,
    "MCP 必须拒绝同路径、同 EOF 但内容指纹不属于批准素材的草稿");
  const wrongFpsContent = JSON.parse(JSON.stringify(content));
  wrongFpsContent.fps = 24;
  writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(wrongFpsContent), "utf8");
  const wrongFpsMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-fps", "30",
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.equal(wrongFpsMcpCanary.timelineSummary.fps, 24);
  assert.match(wrongFpsMcpCanary.strictAutoEditValidation.issues.join("；"),
    /draft fps 24 does not match expected 30/u);
  writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(content), "utf8");
  const wrongAudioTracks = JSON.parse(JSON.stringify(workerManifest.audioTracks));
  wrongAudioTracks.find((track) => track.kind === "music").volume = 0.9;
  const wrongAudioMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-video-scales", JSON.stringify([1, 256 / 81]),
    "--expected-audio-tracks", JSON.stringify(wrongAudioTracks),
    "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.match(wrongAudioMcpCanary.strictAutoEditValidation.issues.join("；"), /audio .* volume/u);
  const wrongAudioChecksumTracks = JSON.parse(JSON.stringify(workerManifest.audioTracks));
  wrongAudioChecksumTracks[0].sourceChecksum = "0".repeat(64);
  const wrongAudioChecksumMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"), "EP032_worker_canary", "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-audio-tracks", JSON.stringify(wrongAudioChecksumTracks), "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.match(wrongAudioChecksumMcpCanary.strictAutoEditValidation.issues.join("；"),
    /audio 1 material does not match approved source checksum/u,
    "MCP 必须拒绝同路径但内容指纹不属于准入声音的配音、音乐或音效");
  const wrongCaptions = JSON.parse(JSON.stringify(workerManifest.captions));
  wrongCaptions[0].text = "错误字幕";
  const wrongCaptionMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-video-scales", JSON.stringify([1, 256 / 81]),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expected-captions", JSON.stringify(wrongCaptions),
    "--expected-caption-max-characters", String(workerManifest.captionMaxCharacters),
    "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.match(wrongCaptionMcpCanary.strictAutoEditValidation.issues.join("；"), /caption 1 text/u);
  const wrongScaleMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-video-scales", "[1,1]",
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.match(wrongScaleMcpCanary.strictAutoEditValidation.issues.join("；"), /scale/);
  const wrongPathMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify([expectedVideoPaths[0], expectedVideoPaths[0]]),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.match(wrongPathMcpCanary.strictAutoEditValidation.issues.join("；"), /video segment 2 path/u);
  const forbiddenMaterialCategories = [
    "transitions", "material_animations", "video_effects", "masks", "effects", "canvases",
  ];
  for (const category of forbiddenMaterialCategories) {
    const mutatedContent = JSON.parse(JSON.stringify(content));
    const id = `forbidden-${category}`;
    mutatedContent.materials[category].push({ id, type: category });
    mutatedContent.tracks.find((track) => track.type === "video").segments[0].extra_material_refs.push(id);
    writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(mutatedContent), "utf8");
    const result = JSON.parse(execFileSync(process.execPath, [
      resolve("scripts/test-jianying-mcp.mjs"),
      "EP032_worker_canary",
      "--drafts-dir", outputRoot,
      "--expected-source-volume", String(workerManifest.audioPostPolicy.sourceVolume),
      "--expected-video-paths", JSON.stringify(expectedVideoPaths),
      "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
      "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
      "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
      "--expect-failure",
    ], { cwd: resolve("."), encoding: "utf8" }));
    assert.match(result.strictAutoEditValidation.issues.join("；"),
      new RegExp(`unexpected edit material categories: .*${category}`, "u"), category);
  }
  const hiddenEditCases = [
    ["audio_hidden_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").segments[0].visible = false;
    }, /audio .* is hidden/u],
    ["audio_visible_number_one_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").segments[0].visible = 1;
    }, /audio .* contains missing or non-canonical JSON field types/u],
    ["audio_reverse_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").segments[0].reverse = true;
    }, /audio .* is reversed/u],
    ["audio_volume_string_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").segments[0].volume = "1";
    }, /audio .* contains missing or non-canonical JSON field types/u],
    ["audio_speed_string_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").segments[0].speed = "1";
    }, /audio .* contains missing or non-canonical JSON field types/u],
    ["audio_track_attribute_string_zero_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").attribute = "0";
    }, /audio track state is not canonical audible state/u],
    ["audio_source_start_10ms_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "audio").segments[0];
      segment.source_timerange.start = 10_000;
      segment.source_timerange.duration -= 10_000;
    }, /audio .* target\/source interval does not exactly match expected interval/u],
    ["audio_source_duration_10ms_trim_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").segments[0].source_timerange.duration -= 10_000;
    }, /audio .* target\/source interval does not exactly match expected interval/u],
    ["audio_missing_keyframe_refs_must_fail", (mutated) => {
      delete mutated.tracks.find((track) => track.type === "audio").segments[0].keyframe_refs;
    }, /audio .* contains missing or non-canonical JSON field types/u],
    ["audio_unexpected_keyframe_property_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "audio").segments[0].common_keyframes.push({
        id: "unexpected-audio-position", material_id: "", property_type: "KFTypePositionX",
        keyframe_list: [{ curveType: "Line", graphID: "", id: "unexpected-audio-position-kf",
          left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 }, time_offset: 0, values: [0] }],
      });
    }, /audio .* contains missing or non-canonical JSON field types/u],
    ["audio_keyframe_value_string_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.name === "audio_music").segments[0]
        .common_keyframes[0].keyframe_list[0].values[0] = "0.2";
    }, /audio .* contains missing or non-canonical JSON field types/u],
    ["audio_fade_duration_string_must_fail", (mutated) => {
      mutated.materials.audio_fades[0].fade_in_duration = "350000";
    }, /audio .* contains missing or non-canonical JSON field types/u],
    ["audio_speed_mode_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "audio").segments[0];
      mutated.materials.speeds.find((material) => segment.extra_material_refs.includes(material.id)).mode = 1;
    }, /audio .* speed material is not canonical constant 1x/u],
    ["caption_hidden_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "text").segments[0].visible = false;
    }, /caption 1 is hidden/u],
    ["caption_visible_number_one_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "text").segments[0].visible = 1;
    }, /caption 1 contains missing or non-canonical JSON field types/u],
    ["caption_opacity_zero_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "text").segments[0].clip.alpha = 0;
    }, /caption 1 opacity/u],
    ["caption_position_string_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "text").segments[0].clip.transform.y = "-0.6";
    }, /caption 1 contains missing or non-canonical JSON field types/u],
    ["caption_material_global_alpha_zero_must_fail", (mutated) => {
      mutated.materials.texts[0].global_alpha = 0;
    }, /caption 1 material opacity/u],
    ["caption_track_attribute_string_zero_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "text").attribute = "0";
    }, /caption track state is not canonical visible main-track state/u],
    ["caption_missing_keyframe_arrays_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "text").segments[0];
      delete segment.common_keyframes;
      delete segment.keyframe_refs;
    }, /caption 1 contains missing or non-canonical JSON field types/u],
    ["caption_keyframe_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "text").segments[0].common_keyframes = [{
        property_type: "KFTypePositionY", keyframe_list: [{ time_offset: 0, values: [-0.55] }],
      }];
    }, /caption 1 contains visual keyframes/u],
    ["visible_number_zero_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").segments[0].visible = 0;
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["missing_visible_must_fail", (mutated) => {
      delete mutated.tracks.find((track) => track.type === "video").segments[0].visible;
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["missing_reverse_must_fail", (mutated) => {
      delete mutated.tracks.find((track) => track.type === "video").segments[0].reverse;
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["opacity_string_one_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").segments[0].clip.alpha = "1";
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["missing_opacity_must_fail", (mutated) => {
      delete mutated.tracks.find((track) => track.type === "video").segments[0].clip.alpha;
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["source_start_string_zero_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").segments[0].source_timerange.start = "0";
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["crop_string_zero_must_fail", (mutated) => {
      mutated.materials.videos[0].crop.upper_left_x = "0";
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["missing_crop_scale_must_fail", (mutated) => {
      delete mutated.materials.videos[0].crop_scale;
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["missing_keyframe_arrays_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "video").segments[0];
      delete segment.common_keyframes;
      delete segment.keyframe_refs;
    }, /video segment 1 contains missing or non-canonical JSON field types/u],
    ["track_attribute_string_zero_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").attribute = "0";
    }, /video track state is not canonical visible main-track state/u],
    ["missing_track_flag_must_fail", (mutated) => {
      delete mutated.tracks.find((track) => track.type === "video").flag;
    }, /video track state is not canonical visible main-track state/u],
    ["reverse_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").segments[0].reverse = true;
    }, /video segment 1 is reversed/u],
    ["opacity_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").segments[0].clip.alpha = 0.5;
    }, /video segment 1 opacity/u],
    ["visual_keyframe_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").segments[0].common_keyframes = [{
        property_type: "KFTypePositionX", keyframe_list: [{ time_offset: 0, values: [0.2] }],
      }];
    }, /video segment 1 contains visual keyframes/u],
    ["material_crop_must_fail", (mutated) => {
      mutated.materials.videos[0].crop.upper_left_x = 0.1;
    }, /video segment 1 material crop is not full-frame/u],
    ["extra_track_must_fail", (mutated) => {
      mutated.tracks.push({ id: "unexpected-sticker-track", type: "sticker", name: "sticker", segments: [] });
    }, /unexpected track types: sticker/u],
    ["source_volume_must_fail", (mutated) => {
      mutated.tracks.find((track) => track.type === "video").segments[0].volume = 0.7;
    }, /source volume 0.7 does not match expected 0.18/u],
    ["curve_speed_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "video").segments[0];
      const speed = mutated.materials.speeds.find((material) => segment.extra_material_refs.includes(material.id));
      speed.curve_speed = { points: [{ time: 0, speed: 0.5 }, { time: 1, speed: 1.5 }] };
      speed.mode = 1;
    }, /speed material is not canonical constant 1x/u],
    ["speed_mode_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "video").segments[0];
      const speed = mutated.materials.speeds.find((material) => segment.extra_material_refs.includes(material.id));
      speed.mode = 1;
    }, /speed material is not canonical constant 1x/u],
    ["speed_mode_null_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "video").segments[0];
      const speed = mutated.materials.speeds.find((material) => segment.extra_material_refs.includes(material.id));
      speed.mode = null;
    }, /speed material is not canonical constant 1x/u],
    ["speed_string_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "video").segments[0];
      const speed = mutated.materials.speeds.find((material) => segment.extra_material_refs.includes(material.id));
      speed.speed = "1";
    }, /speed material is not canonical constant 1x/u],
    ["missing_speed_value_must_fail", (mutated) => {
      const segment = mutated.tracks.find((track) => track.type === "video").segments[0];
      const speed = mutated.materials.speeds.find((material) => segment.extra_material_refs.includes(material.id));
      delete speed.speed;
    }, /speed material is not canonical constant 1x/u],
  ];
  for (const [name, mutate, issuePattern] of hiddenEditCases) {
    const mutatedContent = JSON.parse(JSON.stringify(content));
    mutate(mutatedContent);
    writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(mutatedContent), "utf8");
    const result = JSON.parse(execFileSync(process.execPath, [
      resolve("scripts/test-jianying-mcp.mjs"),
      "EP032_worker_canary",
      "--drafts-dir", outputRoot,
      "--expected-source-volume", String(workerManifest.audioPostPolicy.sourceVolume),
      "--expected-video-paths", JSON.stringify(expectedVideoPaths),
      "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
      "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
      "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
      "--expect-failure",
    ], { cwd: resolve("."), encoding: "utf8" }));
    assert.match(result.strictAutoEditValidation.issues.join("；"), issuePattern, name);
  }
  writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(content), "utf8");
  const exactJoinOnlyCases = [
    ["mcp_10ms_head_trim_must_fail", (mutated) => {
      const track = mutated.tracks.find((item) => item.type === "video");
      track.segments[0].source_timerange.start += 10_000;
      track.segments[0].source_timerange.duration -= 10_000;
      track.segments[0].target_timerange.duration -= 10_000;
      track.segments[1].target_timerange.start -= 10_000;
      mutated.duration -= 10_000;
    }, /not source 0 to media end|duration/u],
    ["mcp_10ms_tail_trim_must_fail", (mutated) => {
      const track = mutated.tracks.find((item) => item.type === "video");
      track.segments[0].source_timerange.duration -= 10_000;
      track.segments[0].target_timerange.duration -= 10_000;
      track.segments[1].target_timerange.start -= 10_000;
      mutated.duration -= 10_000;
    }, /not source 0 to media end|duration/u],
    ["mcp_10ms_gap_must_fail", (mutated) => {
      const track = mutated.tracks.find((item) => item.type === "video");
      track.segments[1].target_timerange.start += 10_000;
      mutated.duration += 10_000;
    }, /not contiguous|duration/u],
  ];
  for (const [name, mutate, issuePattern] of exactJoinOnlyCases) {
    const mutatedContent = JSON.parse(JSON.stringify(content));
    mutate(mutatedContent);
    writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(mutatedContent), "utf8");
    const result = JSON.parse(execFileSync(process.execPath, [
      resolve("scripts/test-jianying-mcp.mjs"),
      "EP032_worker_canary",
      "--drafts-dir", outputRoot,
      "--expected-duration", "5",
      "--expected-video-paths", JSON.stringify(expectedVideoPaths),
      "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
      "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
      "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
      "--expect-failure",
    ], { cwd: resolve("."), encoding: "utf8" }));
    assert.match(result.strictAutoEditValidation.issues.join("；"), issuePattern, name);
  }
  writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(content), "utf8");
  const gappedContent = JSON.parse(JSON.stringify(content));
  const gappedVideoTrack = gappedContent.tracks.find((track) => track.type === "video");
  gappedVideoTrack.segments[1].target_timerange.start += 500_000;
  gappedContent.duration += 500_000;
  writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(gappedContent), "utf8");
  const gapMcpCanary = JSON.parse(execFileSync(process.execPath, [
    resolve("scripts/test-jianying-mcp.mjs"),
    "EP032_worker_canary",
    "--drafts-dir", outputRoot,
    "--expected-video-paths", JSON.stringify(expectedVideoPaths),
    "--expected-video-durations-us", JSON.stringify(workerManifest.items.map((item) => item.sourceDurationUs)),
    "--expected-video-checksums", JSON.stringify(workerManifest.items.map((item) => item.sourceChecksum)),
    "--expected-audio-tracks", JSON.stringify(workerManifest.audioTracks),
    "--expect-failure",
  ], { cwd: resolve("."), encoding: "utf8" }));
  assert.equal(gapMcpCanary.timelineSummary.allVideoSegmentsContiguous, false);
  assert.match(gapMcpCanary.strictAutoEditValidation.issues.join("；"), /not contiguous/);
  const boundWorkerOutputName = (label, manifest = workerManifest) =>
    `${String(manifest.draftName ?? workerManifest.draftName)}.${label}.partial`;
  const legacySchemaCanaries = [
    [undefined, "legacy_schema_missing_must_fail"],
    ["dramaflow-rough-cut/v1", "legacy_schema_v1_must_fail"],
    ["dramaflow-rough-cut/v2", "legacy_schema_v2_must_fail"],
    ["dramaflow-rough-cut/v3", "legacy_schema_v3_must_fail"],
    ["dramaflow-rough-cut/v4", "legacy_schema_v4_must_fail"],
    ["dramaflow-rough-cut/v5", "legacy_schema_v5_must_fail"],
    ["dramaflow-rough-cut/v6", "legacy_schema_v6_must_fail"],
  ];
  for (const [schemaVersion, draftName] of legacySchemaCanaries) {
    const rejectedManifestPath = join(root, `${draftName}.json`);
    const rejectedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (schemaVersion === undefined) delete rejectedManifest.schemaVersion;
    else rejectedManifest.schemaVersion = schemaVersion;
    writeFileSync(rejectedManifestPath, JSON.stringify(rejectedManifest), "utf8");
    const workerOutputName = boundWorkerOutputName(draftName, rejectedManifest);
    assert.throws(() => execFileSync("uv", [
      "run", "--project", toolRoot, "python",
      resolve("scripts/capcut-mate-worker.py"), rejectedManifestPath, outputRoot, workerOutputName,
    ], {
      cwd: resolve("."),
      env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
      stdio: "ignore",
    }));
    assert.equal(existsSync(join(outputRoot, workerOutputName)), false,
      "旧清单必须在创建草稿目录之前失败");
  }
  const episodeIdentityRejectionCases = [
    ["missing_episode_number_must_fail", (manifest) => { delete manifest.episodeNumber; }],
    ["wrong_episode_draft_name_must_fail", (manifest) => { manifest.draftName = "EP033_worker_canary"; }],
    ["range_draft_name_must_fail", (manifest) => { manifest.draftName = "EP032-040_worker_canary"; }],
    ["mixed_episode_clip_must_fail", (manifest) => { manifest.items[1].episodeNumber = 33; }],
    ["reordered_shot_number_must_fail", (manifest) => {
      manifest.items[0].shotNumber = 2;
      manifest.items[1].shotNumber = 1;
    }],
    ["duplicate_source_must_fail", (manifest) => { manifest.items[1].sourcePath = manifest.items[0].sourcePath; }],
  ];
  for (const [draftName, mutate] of episodeIdentityRejectionCases) {
    const rejectedManifestPath = join(root, `${draftName}.json`);
    const rejectedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    mutate(rejectedManifest);
    writeFileSync(rejectedManifestPath, JSON.stringify(rejectedManifest), "utf8");
    const workerOutputName = boundWorkerOutputName(draftName, rejectedManifest);
    assert.throws(() => execFileSync("uv", [
      "run", "--project", toolRoot, "python",
      resolve("scripts/capcut-mate-worker.py"), rejectedManifestPath, outputRoot, workerOutputName,
    ], {
      cwd: resolve("."), env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot }, stdio: "ignore",
    }));
    assert.equal(existsSync(join(outputRoot, workerOutputName)), false,
      "跨集、错名、重排或重复素材必须在创建草稿目录之前失败");
  }
  const outputNameMismatch = "wrong_worker_output_name_must_fail";
  assert.throws(() => execFileSync("uv", [
    "run", "--project", toolRoot, "python",
    resolve("scripts/capcut-mate-worker.py"), manifestPath, outputRoot, outputNameMismatch,
  ], {
    cwd: resolve("."), env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot }, stdio: "ignore",
  }));
  assert.equal(existsSync(join(outputRoot, outputNameMismatch)), false,
    "worker 输出目录名必须绑定清单草稿名");
  const rejectionCases = [
    ["source_checksum_must_match_admitted_file", (item) => { item.sourceChecksum = "0".repeat(64); }],
    ["source_duration_us_must_match_writer_eof", (item) => { item.sourceDurationUs -= 1_000; }],
    ["head_trim_must_fail", (item) => {
      item.keepStartSec = 0.5;
      item.editSegments = [{ sourceStartSec: 0.5, sourceEndSec: 3, speed: 1, mirrorHorizontal: false }];
    }],
    ["subframe_head_trim_must_fail", (item) => {
      item.keepStartSec = 0.01;
      item.editSegments = [{ sourceStartSec: 0.01, sourceEndSec: 3, speed: 1, mirrorHorizontal: false }];
    }],
    ["tail_trim_must_fail", (item) => {
      item.keepEndSec = 2.5;
      item.editSegments = [{ sourceStartSec: 0, sourceEndSec: 2.5, speed: 1, mirrorHorizontal: false }];
    }],
    ["subframe_tail_trim_must_fail", (item) => {
      item.keepEndSec = 2.99;
      item.editSegments = [{ sourceStartSec: 0, sourceEndSec: 2.99, speed: 1, mirrorHorizontal: false }];
    }],
    ["split_must_fail", (item) => {
      item.editSegments = [
        { sourceStartSec: 0, sourceEndSec: 1.5, speed: 1, mirrorHorizontal: false },
        { sourceStartSec: 1.5, sourceEndSec: 3, speed: 1, mirrorHorizontal: false },
      ];
    }],
    ["speed_must_fail", (item) => { item.speed = 1.25; }],
    ["mirror_must_fail", (item) => { item.editSegments[0].mirrorHorizontal = true; }],
    ["off_center_must_fail", (item) => { item.transformX = 0.25; }],
    ["visual_scale_must_fail", (item) => { item.visualScale = 6; }],
  ];
  for (const [draftName, mutate] of rejectionCases) {
    const rejectedManifestPath = join(root, `${draftName}.json`);
    const rejectedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    mutate(rejectedManifest.items[0]);
    writeFileSync(rejectedManifestPath, JSON.stringify(rejectedManifest), "utf8");
    const workerOutputName = boundWorkerOutputName(draftName, rejectedManifest);
    assert.throws(() => execFileSync("uv", [
      "run", "--project", toolRoot, "python",
      resolve("scripts/capcut-mate-worker.py"), rejectedManifestPath, outputRoot, workerOutputName,
    ], {
      cwd: resolve("."),
      env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
      stdio: "ignore",
    }));
    assert.equal(existsSync(join(outputRoot, workerOutputName)), false);
  }
  const wrongAudioSourceManifestPath = join(root, "audio_source_checksum_must_match_admitted_file.json");
  const wrongAudioSourceManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  wrongAudioSourceManifest.audioTracks[0].sourceChecksum = "0".repeat(64);
  writeFileSync(wrongAudioSourceManifestPath, JSON.stringify(wrongAudioSourceManifest), "utf8");
  const wrongAudioOutputName = boundWorkerOutputName("audio_source_checksum_must_match_admitted_file",
    wrongAudioSourceManifest);
  assert.throws(() => execFileSync("uv", ["run", "--project", toolRoot, "python",
    resolve("scripts/capcut-mate-worker.py"), wrongAudioSourceManifestPath, outputRoot,
    wrongAudioOutputName], {
    cwd: resolve("."), env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot }, stdio: "ignore",
  }));
  assert.equal(existsSync(join(outputRoot, wrongAudioOutputName)), false);
  const audioBoundaryRejectionCases = [
    ["audio_one_microsecond_past_video_master_must_fail", (manifest) => {
      const track = manifest.audioTracks.find((candidate) => candidate.kind === "music");
      track.endUs = manifest.videoMasterDurationUs + 1;
      track.endSec = track.endUs / 1_000_000;
      track.durationUs = track.endUs - track.startUs;
      track.rangeBinding.requestedEndUs = track.endUs;
      track.rangeBinding.requestedDurationUs = track.durationUs;
    }],
    ["audio_writer_eof_one_microsecond_short_must_fail", (manifest) => {
      const track = manifest.audioTracks[0];
      track.sourceDurationUs -= 1;
      track.rangeBinding.sourceDurationUs = track.sourceDurationUs;
    }],
    ["audio_video_master_does_not_match_full_video_must_fail", (manifest) => {
      manifest.videoMasterDurationUs -= 1;
    }],
  ];
  for (const [draftName, mutate] of audioBoundaryRejectionCases) {
    const rejectedManifestPath = join(root, `${draftName}.json`);
    const rejectedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    mutate(rejectedManifest);
    rejectedManifest.draftName = `EP032_${draftName}`;
    writeFileSync(rejectedManifestPath, JSON.stringify(rejectedManifest), "utf8");
    assert.throws(() => execFileSync("uv", ["run", "--project", toolRoot, "python",
      resolve("scripts/capcut-mate-worker.py"), rejectedManifestPath, outputRoot,
      rejectedManifest.draftName], {
      cwd: resolve("."), env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot }, stdio: "ignore",
    }));
    assert.equal(existsSync(join(outputRoot, rejectedManifest.draftName)), false,
      "声音越界或 writer EOF 漂移必须在创建草稿目录之前失败");
  }
  for (const [draftName, captionTransformY] of [
    ["import_default_caption_height_must_fail", -0.8],
    ["custom_caption_height_must_fail", -0.55],
    ["caption_height_string_must_fail", "-0.6"],
    ["caption_height_boolean_must_fail", true],
    ["caption_height_null_must_fail", null],
  ]) {
    const rejectedManifestPath = join(root, `${draftName}.json`);
    const rejectedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    rejectedManifest.captionTransformY = captionTransformY;
    writeFileSync(rejectedManifestPath, JSON.stringify(rejectedManifest), "utf8");
    const workerOutputName = boundWorkerOutputName(draftName, rejectedManifest);
    assert.throws(() => execFileSync("uv", [
      "run", "--project", toolRoot, "python",
      resolve("scripts/capcut-mate-worker.py"), rejectedManifestPath, outputRoot, workerOutputName,
    ], {
      cwd: resolve("."),
      env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
      stdio: "ignore",
    }));
    assert.equal(existsSync(join(outputRoot, workerOutputName)), false,
      "错误字幕高度必须在创建草稿目录之前失败");
  }
  const nonFiniteCaptionManifestPath = join(root, "caption_height_nan_must_fail.json");
  const nonFiniteCaptionManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  nonFiniteCaptionManifest.captionTransformY = null;
  writeFileSync(nonFiniteCaptionManifestPath,
    JSON.stringify(nonFiniteCaptionManifest).replace('"captionTransformY":null', '"captionTransformY":NaN'),
    "utf8");
  const nonFiniteCaptionOutputName = boundWorkerOutputName("caption_height_nan_must_fail",
    nonFiniteCaptionManifest);
  assert.throws(() => execFileSync("uv", [
    "run", "--project", toolRoot, "python",
    resolve("scripts/capcut-mate-worker.py"), nonFiniteCaptionManifestPath, outputRoot,
    nonFiniteCaptionOutputName,
  ], {
    cwd: resolve("."), env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot }, stdio: "ignore",
  }));
  assert.equal(existsSync(join(outputRoot, nonFiniteCaptionOutputName)), false,
    "非有限字幕高度必须在创建草稿目录之前失败");
  const implicitDefaultManifestPath = join(root, "implicit_default_caption_height.json");
  const implicitDefaultManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  delete implicitDefaultManifest.captionTransformY;
  writeFileSync(implicitDefaultManifestPath, JSON.stringify(implicitDefaultManifest), "utf8");
  const implicitDefaultOutputName = boundWorkerOutputName("implicit_default_caption_height",
    implicitDefaultManifest);
  execFileSync("uv", [
    "run", "--project", toolRoot, "python",
    resolve("scripts/capcut-mate-worker.py"), implicitDefaultManifestPath, outputRoot,
    implicitDefaultOutputName,
  ], {
    cwd: resolve("."),
    env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
    stdio: "ignore",
  });
  const implicitDefaultContent = JSON.parse(readFileSync(
    join(outputRoot, implicitDefaultOutputName, "draft_content.json"), "utf8"));
  const implicitDefaultCaptionTrack = implicitDefaultContent.tracks.find((track) => track.type === "text");
  assert.ok(implicitDefaultCaptionTrack);
  assert.ok(implicitDefaultCaptionTrack.segments.every((segment) => segment.clip.transform.y === -0.6));
  const missingAssemblyModePath = join(root, "missing_assembly_mode.json");
  const missingAssemblyModeManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  delete missingAssemblyModeManifest.assemblyMode;
  writeFileSync(missingAssemblyModePath, JSON.stringify(missingAssemblyModeManifest), "utf8");
  const missingAssemblyModeOutputName = boundWorkerOutputName("missing_assembly_mode",
    missingAssemblyModeManifest);
  assert.throws(() => execFileSync("uv", [
    "run", "--project", toolRoot, "python",
    resolve("scripts/capcut-mate-worker.py"), missingAssemblyModePath, outputRoot, missingAssemblyModeOutputName,
  ], {
    cwd: resolve("."),
    env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
    stdio: "ignore",
  }));
  assert.equal(existsSync(join(outputRoot, missingAssemblyModeOutputName)), false);
  writeFileSync(join(draftPath, "draft_content.json"), JSON.stringify(content), "utf8");
  const finalMcpCanary = JSON.parse(execFileSync(process.execPath, mcpPositiveArgs,
    { cwd: resolve("."), encoding: "utf8" }));
  assert.equal(finalMcpCanary.strictAutoEditValidation.ok, true,
    "全部负例结束并恢复草稿后，真实 jianying_safe 必须再次通过");
  const mcpNegativeCaseNames = [
    "mcp_video_master_one_microsecond_long_must_fail",
    "mcp_audio_writer_eof_one_microsecond_short_must_fail",
    "mcp_audio_end_one_microsecond_long_must_fail",
    "mcp_audio_range_string_rejected_before_call",
    "mcp_caption_transform_import_default_rejected_before_call",
    "mcp_video_writer_eof_one_microsecond_short_must_fail",
    "mcp_video_checksum_mismatch_must_fail",
    "mcp_wrong_fps_must_fail",
    "mcp_wrong_audio_volume_must_fail",
    "mcp_wrong_audio_checksum_must_fail",
    "mcp_wrong_caption_text_must_fail",
    "mcp_wrong_visual_scale_must_fail",
    "mcp_wrong_video_path_must_fail",
    ...forbiddenMaterialCategories.map((category) => `mcp_forbidden_material_${category}_must_fail`),
    ...hiddenEditCases.map(([name]) => String(name)),
    ...exactJoinOnlyCases.map(([name]) => String(name)),
    "mcp_nontrivial_timeline_gap_must_fail",
  ];
  const workerNegativeCaseNames = [
    ...legacySchemaCanaries.map(([, name]) => String(name)),
    ...episodeIdentityRejectionCases.map(([name]) => String(name)),
    outputNameMismatch,
    ...rejectionCases.map(([name]) => String(name)),
    "audio_source_checksum_must_match_admitted_file",
    ...audioBoundaryRejectionCases.map(([name]) => String(name)),
    "import_default_caption_height_must_fail",
    "custom_caption_height_must_fail",
    "caption_height_string_must_fail",
    "caption_height_boolean_must_fail",
    "caption_height_null_must_fail",
    "caption_height_nan_must_fail",
    "missing_assembly_mode_must_fail",
  ];
  const summaryPath = join(root, "capcut_worker_live_mcp_result.json");
  const summary = {
    schemaVersion: "dramaflow-capcut-worker-live-mcp-canary/v1",
    status: "passed",
    root,
    toolRoot,
    manifestPath,
    draftPath,
    mcpPositiveReceiptPath,
    liveMcp: {
      transport: "stdio",
      serverVersion: finalMcpCanary.serverVersion,
      serverTools: finalMcpCanary.serverTools,
      readOnly: finalMcpCanary.preflight.readOnly,
      savePolicy: finalMcpCanary.preflight.savePolicy,
      preflightProfile: finalMcpCanary.preflight.validatorProfile,
      strictProfile: finalMcpCanary.strictAutoEditValidation.profile,
      strictOk: finalMcpCanary.strictAutoEditValidation.ok,
    },
    positiveEvidence: {
      videoSegmentCount: finalMcpCanary.timelineSummary.videoSegmentCount,
      videoTrackCount: finalMcpCanary.timelineSummary.videoTrackCount,
      allVideoSegmentsFullSource: finalMcpCanary.timelineSummary.allVideoSegmentsFullSource,
      allVideoSpeedsOne: finalMcpCanary.timelineSummary.allVideoSpeedsOne,
      allVideoSegmentsContiguous: finalMcpCanary.timelineSummary.allVideoSegmentsContiguous,
      allVideoMaterialDurationsCanonical:
        finalMcpCanary.strictAutoEditValidation.evidence.allVideoMaterialDurationsCanonical,
      allVideoMaterialChecksumsCanonical:
        finalMcpCanary.strictAutoEditValidation.evidence.allVideoMaterialChecksumsCanonical,
      allCaptionsAtSystemDefaultPosition: finalMcpCanary.timelineSummary.allCaptionsAtSystemDefaultPosition,
      audioSegmentCount: finalMcpCanary.timelineSummary.audioSegmentCount,
      allAudioMaterialChecksumsCanonical:
        finalMcpCanary.strictAutoEditValidation.evidence.allAudioMaterialChecksumsCanonical,
      allAudioVideoMasterRangesCanonical:
        finalMcpCanary.strictAutoEditValidation.evidence.allAudioVideoMasterRangesCanonical,
    },
    negativeEvidence: {
      mcpCaseCount: mcpNegativeCaseNames.length,
      mcpCaseNames: mcpNegativeCaseNames,
      workerCaseCount: workerNegativeCaseNames.length,
      workerCaseNames: workerNegativeCaseNames,
    },
  };
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({ ...summary, summaryPath }, null, 2)}\n`);
} finally {
  if (!evidenceRootArgument) rmSync(root, { recursive: true, force: true });
}
