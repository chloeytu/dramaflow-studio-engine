import assert from "node:assert/strict";
import test from "node:test";

import { assertFullClipManifest, validateFullClipManifest } from
  "../scripts/lib/validate-full-clip-manifest.mjs";

const item = (index, durationSec = 2) => ({
  episodeNumber: 1,
  shotNumber: index + 1,
  sourcePath: `/tmp/EP001_SH${String(index + 1).padStart(2, "0")}.mp4`,
  sourceDurationSec: durationSec,
  keepStartSec: 0,
  keepEndSec: durationSec,
  speed: 1,
  timelineStartSec: index * durationSec,
  timelineEndSec: (index + 1) * durationSec,
  editSegments: [{ sourceStartSec: 0, sourceEndSec: durationSec, speed: 1,
    mirrorHorizontal: false }],
});

const exactItem = (index, durationUs = 2_000_000) => ({
  ...item(index, durationUs / 1_000_000),
  sourceDurationUs: durationUs,
  editSegments: [{ sourceStartUs: 0, sourceEndUs: durationUs,
    sourceStartSec: 0, sourceEndSec: durationUs / 1_000_000, speed: 1,
    mirrorHorizontal: false }],
});

const contentBoundItem = (index, durationUs = 2_000_000) => ({
  ...exactItem(index, durationUs),
  sourceChecksum: "a".repeat(64),
});

const v7Manifest = (items, overrides = {}) => ({
  schemaVersion: "dramaflow-rough-cut/v7",
  episodeNumber: 1,
  draftName: "EP001_自动剪辑",
  assemblyMode: "concat_full_clips",
  items,
  ...overrides,
});

test("v7 full-clip manifest accepts only one content-bound complete 1x segment per approved source", () => {
  const manifest = v7Manifest([contentBoundItem(0), contentBoundItem(1)]);
  assert.deepEqual(validateFullClipManifest(manifest), []);
  assert.equal(assertFullClipManifest(manifest).durationSec, 4);
});

test("v7 full-clip manifest binds human seconds to exact Jianying EOF microseconds", () => {
  const candidate = contentBoundItem(0, 30_017_000);
  const manifest = v7Manifest([candidate]);
  assert.deepEqual(validateFullClipManifest(manifest), []);
  assert.equal(assertFullClipManifest(manifest).durationSec, 30.017);

  for (const mutate of [
    (value) => { value.sourceDurationUs -= 1_000; },
    (value) => { value.editSegments[0].sourceStartUs = 1; },
    (value) => { value.editSegments[0].sourceEndUs -= 1_000; },
    (value) => { value.editSegments[0].sourceEndSec -= 0.001; },
  ]) {
    const rejected = structuredClone(candidate);
    mutate(rejected);
    assert.throws(() => assertFullClipManifest(v7Manifest([rejected])), /完整片段纯拼接清单无效/u);
  }
});

test("v7 full-clip manifest additionally binds every source to its admitted SHA-256", () => {
  const manifest = v7Manifest([contentBoundItem(0, 30_017_000)]);
  assert.deepEqual(validateFullClipManifest(manifest), []);
  assert.equal(assertFullClipManifest(manifest).durationSec, 30.017);
  for (const sourceChecksum of [undefined, "A".repeat(64), "a".repeat(63), "g".repeat(64)]) {
    const rejected = contentBoundItem(0);
    rejected.sourceChecksum = sourceChecksum;
    assert.throws(() => assertFullClipManifest(v7Manifest([rejected])), /sourceChecksum/u);
  }
});

test("automatic full-clip validation rejects absent and legacy manifest schemas", () => {
  for (const schemaVersion of [undefined, ...Array.from({ length: 6 }, (_, index) =>
    `dramaflow-rough-cut/v${index + 1}`)]) {
    const manifest = v7Manifest([contentBoundItem(0)], { schemaVersion });
    if (schemaVersion === undefined) delete manifest.schemaVersion;
    assert.throws(() => assertFullClipManifest(manifest), /只接受 dramaflow-rough-cut\/v7/u);
  }
});

test("full-clip manifest rejects every temporal mutation and ordering gap", () => {
  const mutations = [
    ["裁头", (candidate) => { candidate.keepStartSec = 0.5; }],
    ["裁头", (candidate) => { candidate.keepStartSec = 0.00001; }],
    ["裁尾", (candidate) => { candidate.keepEndSec = 1.5; }],
    ["裁尾", (candidate) => { candidate.keepEndSec = 1.99999; }],
    ["速度", (candidate) => { candidate.speed = 1.25; }],
    ["只能生成一个", (candidate) => { candidate.editSegments.push({ ...candidate.editSegments[0] }); }],
    ["子片段发生裁头", (candidate) => { candidate.editSegments[0].sourceStartSec = 0.25; }],
    ["子片段发生裁头", (candidate) => { candidate.editSegments[0].sourceStartSec = 0.00001; }],
    ["子片段发生裁尾", (candidate) => { candidate.editSegments[0].sourceEndSec = 1.75; }],
    ["子片段发生裁尾", (candidate) => { candidate.editSegments[0].sourceEndSec = 1.99999; }],
    ["子片段速度", (candidate) => { candidate.editSegments[0].speed = 0.9; }],
    ["镜像", (candidate) => { candidate.editSegments[0].mirrorHorizontal = true; }],
    ["首尾连续", (candidate) => { candidate.timelineStartSec = 0.5; }],
  ];
  for (const [message, mutate] of mutations) {
    const candidate = contentBoundItem(0);
    mutate(candidate);
    assert.throws(() => assertFullClipManifest(v7Manifest([candidate])),
      new RegExp(message));
  }
  assert.throws(() => assertFullClipManifest(v7Manifest([contentBoundItem(0)], { assemblyMode: "legacy" })),
    /concat_full_clips/);
});

test("v7 full-clip manifest rejects cross-episode, wrong-name, reordered, and duplicate inputs", () => {
  const cases = [
    ["episodeNumber", v7Manifest([contentBoundItem(0)], { episodeNumber: undefined })],
    ["草稿名称", v7Manifest([contentBoundItem(0)], { draftName: "EP002_自动剪辑" })],
    ["多集范围", v7Manifest([contentBoundItem(0)], { draftName: "EP001-010_自动剪辑" })],
    ["集号", v7Manifest([{ ...contentBoundItem(0), episodeNumber: 2 }])],
    ["严格递增", v7Manifest([{ ...contentBoundItem(0), shotNumber: 2 },
      { ...contentBoundItem(1), shotNumber: 1 }])],
    ["重复使用", v7Manifest([contentBoundItem(0), { ...contentBoundItem(1),
      sourcePath: contentBoundItem(0).sourcePath }])],
  ];
  for (const [message, manifest] of cases) {
    assert.throws(() => assertFullClipManifest(manifest), new RegExp(message));
  }
});
