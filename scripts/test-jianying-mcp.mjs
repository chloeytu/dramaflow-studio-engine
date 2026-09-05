#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertFullClipManifest } from "./lib/validate-full-clip-manifest.mjs";

function argument(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const draft = process.argv[2] && !process.argv[2].startsWith("--")
  ? process.argv[2] : argument("--draft", "EP100_自动剪辑测试");
const draftsDir = argument("--drafts-dir", process.env.CAPCUT_DRAFTS_DIR ??
  "/Users/chloey/Movies/JianyingPro/User Data/Projects/com.lveditor.draft");
const expectedOk = process.argv.includes("--expect-ok");
const expectedFailure = process.argv.includes("--expect-failure");
const manifestPath = argument("--manifest") ? resolve(argument("--manifest")) : null;
const outputPath = argument("--output") ? resolve(argument("--output")) : null;
const manifest = manifestPath ? JSON.parse(readFileSync(manifestPath, "utf8")) : null;
if (manifest) assertFullClipManifest(manifest);
const mcpRoot = "/Users/chloey/.codex/mcp/capcut-mcp";
const [{ Client }, { StdioClientTransport }] = await Promise.all([
  import(pathToFileURL(`${mcpRoot}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`).href),
  import(pathToFileURL(`${mcpRoot}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`).href),
]);
const client = new Client({ name: "dramaflow-jianying-canary", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [`${mcpRoot}/src/server.js`],
  cwd: mcpRoot,
  env: { CAPCUT_DRAFTS_DIR: draftsDir, CAPCUT_READ_ONLY: "1" },
  stderr: "pipe",
});

function contentJson(result) {
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (!text) throw new Error("MCP 工具没有返回 JSON 文本");
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name);
  const readOnlyTools = ["capcut_preflight", "capcut_list_drafts", "capcut_read_timeline",
    "capcut_validate", "capcut_validate_auto_edit"];
  assert.deepEqual([...names].sort(), [...readOnlyTools].sort(),
    "jianying_safe 服务端必须只暴露 5 个只读验收工具");
  const preflight = contentJson(await client.callTool({ name: "capcut_preflight", arguments: {} }));
  assert.equal(preflight.readOnly, true, "jianying_safe 预检必须明确处于服务端只读模式");
  assert.equal(preflight.savePolicy, "read-only-validation-no-write-tools",
    "jianying_safe 预检不得声明任何保存策略");
  assert.equal(preflight.validatorProfile, "dramaflow-auto-edit/concat-full-clips-audio-video-master-bound-v9",
    "jianying_safe 仍是旧验收进程；请重载 MCP 后再验收");
  const timeline = contentJson(await client.callTool({ name: "capcut_read_timeline", arguments: { draft } }));
  const generic = contentJson(await client.callTool({ name: "capcut_validate", arguments: { draft } }));
  const manifestItems = Array.isArray(manifest?.items) ? manifest.items : null;
  const expectedDurationSec = Number(argument("--expected-duration", manifestItems
    ? String(manifestItems.reduce((sum, item) => sum + Number(item.keepEndSec) - Number(item.keepStartSec), 0))
    : String(timeline.durationSec)));
  const expectedFps = Number(argument("--expected-fps", String(manifest?.fps ?? timeline.fps)));
  assert.ok([24, 25, 30, 50, 60].includes(expectedFps), `不支持的严格验收帧率：${expectedFps}`);
  const expectedSourceVolume = Number(argument("--expected-source-volume",
    String(manifest?.audioPostPolicy?.sourceVolume ?? timeline.tracks
      .find((track) => track.type === "video")?.segments?.[0]?.volume ?? 1)));
  assert.ok(Number.isFinite(expectedSourceVolume) && expectedSourceVolume >= 0 && expectedSourceVolume <= 4,
    `不支持的原音音量：${expectedSourceVolume}`);
  const expectedVideoSegmentCount = Number(argument("--expected-video-segments", manifestItems
    ? String(manifestItems.length) : String(timeline.summary.videoSegmentCount)));
  const expectedVideoPathsArgument = argument("--expected-video-paths");
  if (!expectedVideoPathsArgument && !manifestItems) {
    throw new Error("严格自动剪辑验收必须通过 --expected-video-paths 或 --manifest 提供批准素材清单");
  }
  const expectedVideoPaths = expectedVideoPathsArgument ? JSON.parse(expectedVideoPathsArgument)
    : manifestItems.map((item) => item.sourcePath);
  const expectedVideoDurationsArgument = argument("--expected-video-durations-us");
  if (!expectedVideoDurationsArgument && (!manifestItems || manifestItems.some((item) =>
    !Number.isSafeInteger(item.sourceDurationUs) || item.sourceDurationUs <= 0))) {
    throw new Error("严格自动剪辑验收必须通过 --expected-video-durations-us 或 v6 manifest 提供逐源 writer EOF 整数微秒");
  }
  const expectedVideoDurationsUs = expectedVideoDurationsArgument
    ? JSON.parse(expectedVideoDurationsArgument) : manifestItems.map((item) => item.sourceDurationUs);
  if (!Array.isArray(expectedVideoDurationsUs) || expectedVideoDurationsUs.some((value) =>
    !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("严格自动剪辑验收的逐源 writer EOF 必须是正整数微秒");
  }
  const expectedVideoMasterDurationUsArgument = argument("--expected-video-master-duration-us");
  const expectedVideoMasterDurationUs = expectedVideoMasterDurationUsArgument
    ? JSON.parse(expectedVideoMasterDurationUsArgument)
    : Number.isSafeInteger(manifest?.videoMasterDurationUs) && manifest.videoMasterDurationUs > 0
      ? manifest.videoMasterDurationUs
      : expectedVideoDurationsUs.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(expectedVideoMasterDurationUs) || expectedVideoMasterDurationUs <= 0) {
    throw new Error("严格自动剪辑验收必须提供正整数 expectedVideoMasterDurationUs");
  }
  const expectedVideoChecksumsArgument = argument("--expected-video-checksums");
  if (!expectedVideoChecksumsArgument && (!manifestItems || manifestItems.some((item) =>
    !/^[a-f0-9]{64}$/u.test(String(item.sourceChecksum ?? ""))))) {
    throw new Error("严格自动剪辑验收必须通过 --expected-video-checksums 或 v7 manifest 提供逐源 SHA-256 内容指纹");
  }
  const expectedVideoChecksums = expectedVideoChecksumsArgument
    ? JSON.parse(expectedVideoChecksumsArgument) : manifestItems.map((item) => item.sourceChecksum);
  const expectedVideoScales = JSON.parse(argument("--expected-video-scales",
    JSON.stringify(manifestItems ? manifestItems.map((item) => Number(item.visualScale ?? 1))
      : timeline.tracks.filter((track) => track.type === "video")
        .flatMap((track) => track.segments.map((segment) => segment.scale.x)))));
  const expectedAudioTracks = JSON.parse(argument("--expected-audio-tracks",
    JSON.stringify(Array.isArray(manifest?.audioTracks) ? manifest.audioTracks
      : timeline.tracks.filter((track) => track.type === "audio")
        .flatMap((track) => track.segments.map((segment) => ({
        kind: segment.audioKind,
        path: segment.materialPath,
        startSec: segment.atSec,
        endSec: segment.atSec + segment.durSec,
        volume: segment.volume,
        fadeInSec: segment.fade?.inSec ?? 0,
        fadeOutSec: segment.fade?.outSec ?? 0,
        duckWindows: [],
        }))))));
  if (expectedAudioTracks.some((track) => !/^[a-f0-9]{64}$/u.test(String(track.sourceChecksum ?? "")))) {
    throw new Error("严格自动剪辑验收必须为每条外部声音提供素材阶段冻结的 sourceChecksum");
  }
  if (expectedAudioTracks.some((track) => !Number.isSafeInteger(track.sourceDurationUs) ||
    track.sourceDurationUs <= 0 || !Number.isSafeInteger(track.videoMasterDurationUs) ||
    track.videoMasterDurationUs <= 0 || !Number.isSafeInteger(track.startUs) || track.startUs < 0 ||
    !Number.isSafeInteger(track.endUs) || track.endUs <= 0 || !Number.isSafeInteger(track.durationUs) ||
    track.durationUs <= 0)) {
    throw new Error("严格自动剪辑验收的声音 writer EOF、视频主时钟与区间必须是 canonical 整数微秒");
  }
  const expectedCaptions = JSON.parse(argument("--expected-captions",
    JSON.stringify(Array.isArray(manifest?.captions) ? manifest.captions
      : timeline.tracks.filter((track) => track.type === "text")
        .flatMap((track) => track.segments)
        .sort((left, right) => left.atSec - right.atSec)
        .map((segment) => ({ text: segment.text, startSec: segment.atSec,
          endSec: segment.atSec + segment.durSec })))));
  const expectedCaptionMaxCharacters = Number(argument("--expected-caption-max-characters",
    String(Number(manifest?.captionMaxCharacters ??
      Math.max(1, ...expectedCaptions.map((caption) => Array.from(caption.text ?? "").length))))));
  const captionsRequired = process.argv.includes("--captions-required") ? true
    : process.argv.includes("--captions-not-required") ? false : timeline.summary.textSegmentCount > 0;
  const expectedCaptionTransformY = Number(argument("--expected-caption-transform-y", "-0.6"));
  const strict = contentJson(await client.callTool({
    name: "capcut_validate_auto_edit",
    arguments: {
      draft,
      expectedDurationSec,
      expectedVideoMasterDurationUs,
      expectedFps,
      expectedSourceVolume,
      expectedVideoSegmentCount,
      expectedVideoPaths,
      expectedVideoDurationsUs,
      expectedVideoChecksums,
      expectedVideoScales,
      captionsRequired,
      expectedCaptionTransformY,
      expectedCaptions,
      expectedCaptionMaxCharacters,
      expectedAudioTracks,
    },
  }));
  assert.equal(strict.profile, "dramaflow-auto-edit/concat-full-clips-audio-video-master-bound-v9");
  assert.match(client.getServerVersion()?.version ?? "", /^0\.1\.0-dramaflow\.(?:1[6-9]|[2-9]\d+)$/,
    "jianying_safe 仍未加载固定剪映系统默认字幕权威版本");
  assert.equal(Number(timeline.fps), Number(strict.evidence.actualFps));
  assert.equal(Number(strict.evidence.expectedFps), expectedFps);
  assert.equal(Number(strict.evidence.expectedSourceVolume), expectedSourceVolume);
  assert.equal(strict.evidence.expectedVideoMasterDurationUs, expectedVideoMasterDurationUs);
  assert.equal(strict.evidence.actualVideoMasterDurationUs, timeline.durationUs);
  assert.deepEqual(strict.evidence.expectedVideoDurationsUs, expectedVideoDurationsUs);
  assert.deepEqual(strict.evidence.expectedVideoChecksums, expectedVideoChecksums);
  assert.equal(typeof strict.evidence.allVideoMaterialChecksumsCanonical, "boolean");
  assert.ok(Array.isArray(strict.evidence.videoMaterialChecksumEvidence));
  if (expectedOk) assert.equal(strict.evidence.allVideoMaterialChecksumsCanonical, true);
  assert.equal(typeof strict.evidence.allVideoMaterialDurationsCanonical, "boolean");
  if (expectedOk) assert.equal(strict.evidence.allVideoMaterialDurationsCanonical, true);
  assert.equal(typeof timeline.summary.allVideoSegmentsFullSource, "boolean");
  assert.equal(typeof timeline.summary.allVideoSpeedsOne, "boolean");
  assert.equal(typeof timeline.summary.allVideoSegmentsContiguous, "boolean");
  assert.equal(typeof timeline.summary.allVideoSegmentsPristine, "boolean");
  assert.equal(typeof timeline.summary.allVideoSegmentsNoKeyframes, "boolean");
  assert.equal(typeof timeline.summary.allVideoMaterialsUncropped, "boolean");
  assert.equal(typeof timeline.summary.allVideoSegmentsCanonicalFieldTypes, "boolean");
  assert.ok(Array.isArray(timeline.summary.videoCanonicalFieldTypeEvidence));
  assert.equal(typeof timeline.summary.allVideoSegmentsOnlyCanonicalSpeedRef, "boolean");
  assert.equal(typeof timeline.summary.allVideoSegmentsCanonicalConstantSpeed, "boolean");
  assert.ok(Array.isArray(timeline.summary.videoSpeedMaterialEvidence));
  assert.ok(Array.isArray(timeline.summary.nonCanonicalTrackTypes));
  assert.ok(Array.isArray(timeline.summary.nonCanonicalMaterialCategories));
  assert.equal(typeof timeline.summary.videoTrackCount, "number");
  assert.equal(typeof timeline.summary.textTrackCount, "number");
  assert.ok(Array.isArray(timeline.summary.videoScaleValues));
  assert.ok(Array.isArray(timeline.summary.videoMaterialPaths));
  assert.equal(typeof timeline.summary.allVideoTransformsCentered, "boolean");
  assert.equal(typeof timeline.summary.allCaptionTracksCanonical, "boolean");
  assert.equal(typeof timeline.summary.allCaptionsVisible, "boolean");
  assert.equal(typeof timeline.summary.allCaptionsForward, "boolean");
  assert.equal(typeof timeline.summary.allCaptionsOpaque, "boolean");
  assert.equal(typeof timeline.summary.allCaptionsNoKeyframes, "boolean");
  assert.equal(typeof timeline.summary.allCaptionsCanonicalFieldTypes, "boolean");
  assert.ok(Array.isArray(timeline.summary.captionCanonicalFieldTypeEvidence));
  assert.ok(Array.isArray(timeline.summary.captionMaterialOpacityEvidence));
  assert.equal(typeof timeline.summary.audioTrackCount, "number");
  assert.equal(typeof timeline.summary.audioSegmentCount, "number");
  assert.ok(Array.isArray(timeline.summary.audioKinds));
  assert.equal(typeof timeline.summary.allAudioSegmentsWithinTimeline, "boolean");
  assert.equal(typeof timeline.summary.allAudioTracksCanonical, "boolean");
  assert.equal(typeof timeline.summary.allAudioSegmentsVisible, "boolean");
  assert.equal(typeof timeline.summary.allAudioSegmentsForward, "boolean");
  assert.equal(typeof timeline.summary.allAudioSegmentsSourceAligned, "boolean");
  assert.equal(typeof timeline.summary.allAudioSegmentsCanonicalConstantSpeed, "boolean");
  assert.equal(typeof timeline.summary.allAudioSegmentsCanonicalFade, "boolean");
  assert.equal(typeof timeline.summary.allAudioSegmentsCanonicalFieldTypes, "boolean");
  assert.equal(typeof strict.evidence.allAudioMaterialChecksumsCanonical, "boolean");
  assert.ok(Array.isArray(strict.evidence.audioMaterialChecksumEvidence));
  if (expectedOk) assert.equal(strict.evidence.allAudioMaterialChecksumsCanonical, true);
  assert.equal(typeof strict.evidence.allAudioVideoMasterRangesCanonical, "boolean");
  assert.ok(Array.isArray(strict.evidence.audioVideoMasterRangeEvidence));
  if (expectedOk) assert.equal(strict.evidence.allAudioVideoMasterRangesCanonical, true);
  assert.ok(Array.isArray(timeline.summary.audioCanonicalFieldTypeEvidence));
  assert.ok(Array.isArray(timeline.summary.audioSpeedMaterialEvidence));
  assert.ok(Array.isArray(timeline.summary.audioFadeMaterialEvidence));
  assert.ok(Array.isArray(timeline.summary.audioVolumeKeyframeEvidence));
  assert.equal(typeof timeline.summary.musicVolumeKeyframeCount, "number");
  if (expectedOk) assert.equal(strict.ok, true, strict.issues.join("；"));
  if (expectedFailure) assert.equal(strict.ok, false, "预期严格校验失败，但结果为通过");
  const report = {
    status: "passed",
    serverVersion: client.getServerVersion(),
    serverTools: names,
    preflight,
    draft,
    timelineSummary: { fps: Number(timeline.fps), ...timeline.summary },
    genericValidation: generic,
    strictAutoEditValidation: strict,
  };
  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify({ ...report, outputPath }, null, 2));
} finally {
  await client.close();
}
