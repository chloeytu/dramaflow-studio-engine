import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { ORIGINAL_EXTRACTION_CONTRACT, originalEncodingSettings, originalEncodingArgs, prepareOriginalVideoParts, normalizeOriginalVideoMedia } from "../build-local/server/series-original-media.js";
import { originalApiError, requestWithOriginalRetries } from "../build-local/server/series-original-request.js";
import { cleanupLeleParts } from "../build-local/server/lele-video-script.js";

test("encoding matches original wordcode at bitrate and scale boundaries", () => {
  for (const duration of [30, 60, 176.36, 240, 300]) for (const safety of [.88, .72, .84]) {
    const total = Math.max(72, Math.floor(6 * 1024 * 1024 * 8 * safety / duration / 1000));
    const audio = total >= 520 ? 48 : total >= 300 ? 40 : total >= 170 ? 32 : 24;
    const video = Math.max(48, total - audio - 8);
    assert.deepEqual(originalEncodingSettings(duration, 6, safety), { audio, video, scale: video >= 700 ? "854:480" : video >= 220 ? "640:360" : "426:240" });
  }
  const args = originalEncodingArgs(["-i", "in.mp4"], "out.mp4", 176, 6, .88);
  assert.equal(args[args.indexOf("-r") + 1], "15");
  assert.equal(args[args.indexOf("-c:a") + 1], "aac");
  assert.equal(args[args.indexOf("-ar") + 1], "24000");
  assert.equal(ORIGINAL_EXTRACTION_CONTRACT.concurrency, 2);
});
async function fixture(t, duration = 176) {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-original-")); t.after(() => rm(root, { recursive: true, force: true }));
  const inputPath = join(root, "video.mp4"); await writeFile(inputPath, Buffer.alloc(7 * 1048576));
  const calls = [], outputs = [];
  const options = { inputPath, duration, ffmpeg: "fixture", log() {}, async run(_cmd, args) { calls.push(args); outputs.push(args.at(-1)); await writeFile(args.at(-1), "compressed"); } };
  t.after(() => Promise.all(outputs.map(path => rm(path, { force: true }))));
  return { options, calls };
}
test("whole-episode compression precedes splitting; long videos use 300 second ranges", async t => {
  const f = await fixture(t);
  let parts = await prepareOriginalVideoParts(f.options);
  assert.equal(f.calls.length, 1); assert.equal(parts.length, 1); assert.ok(!f.calls[0].includes("-ss")); cleanupLeleParts(parts);
  f.calls.length = 0;
  parts = await prepareOriginalVideoParts({ ...f.options, duration: 650 });
  assert.deepEqual(parts.map(p => [p.startSeconds,p.endSeconds]), [[0,300],[300,600],[600,650]]);
  assert.equal(f.calls.length, 3); cleanupLeleParts(parts);
});
test("two oversized compression passes cause adaptive halves, with no missing ranges", async t => {
  const f = await fixture(t, 176);
  const run = f.options.run;
  f.options.run = async (cmd, args) => { await run(cmd, args); if (!args.includes("-ss")) await writeFile(args.at(-1), Buffer.alloc(7 * 1048576)); };
  const parts = await prepareOriginalVideoParts(f.options);
  assert.deepEqual(parts.map(p => [p.startSeconds,p.endSeconds]), [[0,88],[88,176]]);
  assert.equal(f.calls.length, 4); assert.deepEqual(parts.map(p => p.count), [2,2]); cleanupLeleParts(parts);
});
test("preparation failure cleans every created temporary, never the input", async t => {
  const f = await fixture(t, 650); const run = f.options.run;
  f.options.run = async (cmd,args) => { await run(cmd,args); if(f.calls.length===2)throw new Error("cancelled encoding"); };
  await assert.rejects(prepareOriginalVideoParts(f.options), /cancelled/);
  for(const args of f.calls)await assert.rejects(stat(args.at(-1)), /ENOENT/);
  assert.equal((await stat(f.options.inputPath)).size, 7 * 1048576);
});
test("compatibility repair forces H264/AAC even on small input and rejects oversized output", async t => {
  const f = await fixture(t); await writeFile(f.options.inputPath, "small");
  const fixed = await normalizeOriginalVideoMedia(f.options); assert.notEqual(fixed, f.options.inputPath); assert.equal(f.calls.length, 1);
  const run = f.options.run; f.options.run = async (cmd,args) => { await run(cmd,args); await writeFile(args.at(-1),Buffer.alloc(7*1048576)); };
  await assert.rejects(normalizeOriginalVideoMedia(f.options), /未再次提交API/);
});
test("original retries: initial + retries, transient extras only, no parameter-error retry", async () => {
  for (const [status, retries, expected] of [[408,2,3],[503,2,6],[429,0,4],[400,3,1],[401,3,1]]) {
    let calls=0, clock=0;
    await assert.rejects(requestWithOriginalRetries({ key:randomUUID(), retryCount:retries, log() {}, request: async()=>{calls++;throw originalApiError(status,"fixture","error");} }, { now:()=>clock, wait:async ms=>{clock+=ms;} }));
    assert.equal(calls,expected);
  }
});
test("content policy, media and billing failures never enter generic retries", async () => {
  for (const message of ["data_inspection_failed", "audio format is illegal", "image cannot be opened", "invalid video file", "Arrearage"]) {
    let calls=0;
    await assert.rejects(requestWithOriginalRetries({ key:randomUUID(), retryCount:3, log(){}, request:async()=>{calls++;throw originalApiError(0,"",message);} },{now:()=>0,wait:async()=>{throw new Error("unexpected retry");}}));
    assert.equal(calls,1);
  }
});
