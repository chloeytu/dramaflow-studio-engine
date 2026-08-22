#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const toolRoot = resolve(process.argv[2] ?? process.env.CAPCUT_MATE_ROOT ?? "");
if (!existsSync(join(toolRoot, "src", "pyJianYingDraft"))) {
  throw new Error("usage: node scripts/test-capcut-worker.mjs /path/to/capcut-mate");
}

const root = mkdtempSync(join(tmpdir(), "dramaflow-capcut-worker-"));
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
    "-f", "lavfi", "-i", "color=c=blue:s=360x640:r=24:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", videoB,
  ]);
  for (const [path, frequency] of [[voice, 660], [music, 220], [sfx, 880]]) {
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=4`, "-c:a", "pcm_s16le", path]);
  }
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: "dramaflow-rough-cut/v4",
    width: 1080,
    height: 1920,
    fps: 30,
    audioPostPolicy: { sourceVolume: 0.18 },
    audioTracks: [
      { kind: "voice", path: voice, startSec: 0.5, endSec: 1.5, volume: 1, fadeInSec: 0.02, fadeOutSec: 0.03, duckWindows: [] },
      { kind: "music", path: music, startSec: 0, endSec: 4, volume: 0.2, fadeInSec: 0.35, fadeOutSec: 0.35,
        duckWindows: [{ startSec: 0.5, endSec: 1.5, volume: 0.04 }] },
      { kind: "sfx", path: sfx, startSec: 2, endSec: 4, volume: 0.72, fadeInSec: 0.02, fadeOutSec: 0.04, duckWindows: [] },
    ],
    items: [
      {
        sourcePath: videoA,
        originalSourcePath: videoA,
        subtitleErased: false,
        keepStartSec: 0.5,
        keepEndSec: 2.5,
        editSegments: [
          { sourceStartSec: 0.5, sourceEndSec: 1, mirrorHorizontal: false },
          { sourceStartSec: 1, sourceEndSec: 2.5, mirrorHorizontal: true },
        ],
      },
      { sourcePath: videoB, originalSourcePath: videoB, subtitleErased: true, keepStartSec: 0, keepEndSec: 2 },
    ],
  }), "utf8");
  const outputRoot = join(root, "drafts");
  execFileSync("uv", [
    "run", "--project", toolRoot, "python",
    resolve("scripts/capcut-mate-worker.py"), manifestPath, outputRoot, "EP031-040_worker_canary",
  ], {
    cwd: resolve("."),
    env: { ...process.env, CAPCUT_MATE_ROOT: toolRoot },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const draftPath = join(outputRoot, "EP031-040_worker_canary");
  for (const name of ["draft_content.json", "draft_info.json", "draft_meta_info.json"]) {
    assert.ok(existsSync(join(draftPath, name)), `${name} was not generated`);
  }
  const content = JSON.parse(readFileSync(join(draftPath, "draft_content.json"), "utf8"));
  assert.deepEqual(content.canvas_config, { width: 1080, height: 1920, ratio: "original" });
  assert.equal(content.duration, 4_000_000);
  assert.equal(content.tracks.length, 4);
  const videoTrack = content.tracks.find((track) => track.type === "video");
  assert.ok(videoTrack);
  assert.equal(videoTrack.segments.length, 3);
  assert.deepEqual(
    videoTrack.segments.map((segment) => [
      segment.target_timerange.start,
      segment.target_timerange.duration,
      segment.source_timerange.start,
      segment.source_timerange.duration,
      segment.volume,
    ]),
    [
      [0, 500_000, 500_000, 500_000, 0.18],
      [500_000, 1_500_000, 1_000_000, 1_500_000, 0.18],
      [2_000_000, 2_000_000, 0, 2_000_000, 0.18],
    ],
  );
  assert.deepEqual(
    videoTrack.segments.map((segment) => segment.clip.flip.horizontal),
    [false, true, false],
  );
  assert.deepEqual(
    content.materials.videos.map((video) => video.path),
    [realpathSync(videoA), realpathSync(videoB)],
  );
  const audioTracks = content.tracks.filter((track) => track.type === "audio");
  assert.equal(audioTracks.length, 3);
  assert.deepEqual(audioTracks.map((track) => track.name).sort(), ["audio_music", "audio_sfx", "audio_voice"]);
  assert.ok(content.materials.audios.some((audio) => audio.path === realpathSync(music)));
  process.stdout.write("CapCut Mate worker canary passed: video + voice/music/sfx tracks with dialogue ducking\n");
} finally {
  rmSync(root, { recursive: true, force: true });
}
