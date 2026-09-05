import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createSourceFrameTimingCollector } from "../build-local/server/series-frame-timing.js";

const line=(filter,n,time,checksum)=>`[Parsed_showinfo_${filter} @ fixture] n: ${n} pts: 1 pts_time:${time} fmt:yuv420p checksum:${checksum}\n`;
test("fps output PTS is replaced with actual matching source PTS, including segment offsets",()=>{
  const c=createSourceFrameTimingCollector(60);
  const log=line(0,24,.96,"ABCD0123")+line(2,0,0,"ABCD0123")+line(0,74,2.96,"ABCD4567")+line(2,1,2,"ABCD4567");
  for(let i=0;i<log.length;i+=17)c.write(log.slice(i,i+17));
  assert.deepEqual(c.samples().map(f=>({time:f.timeSeconds,nominal:f.nominalTimeSeconds})),[{time:60.96,nominal:60},{time:62.96,nominal:62}]);
});
test("identical source frames retain timing ambiguity rather than invented exact timing",()=>{
  const c=createSourceFrameTimingCollector(0);c.write(line(0,0,0,"ABCD0123")+line(0,1,.04,"ABCD0123")+line(2,0,0,"ABCD0123"));
  assert.deepEqual(c.samples()[0].sourceTimeCandidates,[0,.04]);assert.equal(c.samples()[0].timeUncertaintySeconds,.04);
});
test("unmatched frame checksums fail closed",()=>{
  const c=createSourceFrameTimingCollector(0);c.write(line(0,0,0,"ABCD0123")+line(2,0,0,"ABCD4567"));assert.throws(()=>c.samples(),/未能关联真实源时间/);
});
test("real FFmpeg fps sampling has shifted source PTS which the collector recovers",async()=>{
  const {stderr}=await promisify(execFile)("/opt/homebrew/bin/ffmpeg",["-f","lavfi","-i","testsrc2=duration=4:size=64x64:rate=25","-vf","showinfo,fps=1/2,showinfo","-an","-f","null","-"],{maxBuffer:2000000});
  const c=createSourceFrameTimingCollector(0);c.write(stderr);const frames=c.samples();
  assert.deepEqual(frames.map(f=>f.nominalTimeSeconds),[0,2]);assert.deepEqual(frames.map(f=>f.timeSeconds),[.96,2.96]);
});
test("a sub-second tail without fps output retains a real first-frame coordinate",async()=>{
  const run=promisify(execFile);
  const input=["-f","lavfi","-i","testsrc2=duration=0.16:size=64x64:rate=25"];
  const original=await run("/opt/homebrew/bin/ffmpeg",[...input,"-vf","showinfo,fps=1/2,showinfo","-an","-f","null","-"],{maxBuffer:2000000});
  const empty=createSourceFrameTimingCollector(210);empty.write(original.stderr);assert.deepEqual(empty.samples(),[]);
  const fallback=await run("/opt/homebrew/bin/ffmpeg",[...input,"-vf","showinfo,select='eq(n,0)',showinfo","-an","-f","null","-"],{maxBuffer:2000000});
  const first=createSourceFrameTimingCollector(210);first.write(fallback.stderr);
  assert.equal(first.samples().length,1);assert.equal(first.samples()[0].timeSeconds,210);
  assert.equal(first.samples()[0].timeUncertaintySeconds,0);
});
