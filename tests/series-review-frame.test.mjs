import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parseReviewFrameTiming,extractReviewFrame} from "../scripts/extract-series-evidence-frame.mjs";

const line='[Parsed_showinfo_0 @ 0x1] n:   0 pts: 191488 pts_time:14.96 duration:512 checksum:CB27D950 plane_checksum:[5C6EBD89 48B37F51 494A9C67]';
test("review frames use decoded source PTS rather than the requested seek time",()=>{
  assert.deepEqual(parseReviewFrameTiming(line),{sourcePts:191488,timeSeconds:14.96,pixelChecksum:'CB27D950:5C6EBD89 48B37F51 494A9C67'});
  assert.throws(()=>parseReviewFrameTiming('seek=14.94'),/真实源PTS/);
  assert.throws(()=>parseReviewFrameTiming(line.replace('n:   0','n:   1')),/真实源PTS/);
});
test("local review extraction preserves sources and old manifests with no model calls",async t=>{
  const root=await mkdtemp(join(tmpdir(),'dramaflow-review-frame-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const episodeDir=join(root,'EP001');await mkdir(episodeDir);const video=join(root,'第1集.mp4');await writeFile(video,'source fixture');
  const digest=createHash('sha256').update('source fixture').digest('hex');const manifest=JSON.stringify({sourceVideo:{path:video,sha256:digest,durationSeconds:30},frames:[]});
  const manifestPath=join(episodeDir,'evidence-manifest.json');await writeFile(manifestPath,manifest);
  const ffmpeg=join(root,'ffmpeg');await writeFile(ffmpeg,`#!/bin/sh\nprintf '\\377\\330\\377fixture\\377\\331'\nprintf '%s\\n' '${line}' >&2\n`);await chmod(ffmpeg,0o755);
  const result=extractReviewFrame({episodeDir,seconds:14.94,ffmpeg});
  assert.equal(result.evidenceRef,'frame:00:00:14.960');assert.equal(result.frame.seekTimeSeconds,14.94);assert.equal(result.modelCalls,0);
  assert.equal(await readFile(video,'utf8'),'source fixture');assert.deepEqual(await readFile(result.frame.path),Buffer.from([255,216,255,...Buffer.from('fixture'),255,217]));
  const history=await readdir(join(episodeDir,'.history'));assert.equal(history.length,1);assert.equal(await readFile(join(episodeDir,'.history',history[0],'evidence-manifest.json'),'utf8'),manifest);
  extractReviewFrame({episodeDir,seconds:14.94,ffmpeg});assert.equal(JSON.parse(await readFile(manifestPath,'utf8')).frames.length,1);
  await writeFile(video,'different source');assert.throws(()=>extractReviewFrame({episodeDir,seconds:14.94,ffmpeg}),/哈希已变化/);
});
