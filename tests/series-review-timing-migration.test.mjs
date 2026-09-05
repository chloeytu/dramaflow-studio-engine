import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {verifySeriesReviewTiming} from "../scripts/verify-series-review-timing.mjs";
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),"dramaflow-timing-backfill-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const episodeDir=join(root,"EP001");await mkdir(episodeDir);const source=join(root,"source.mp4");
  execFileSync('/opt/homebrew/bin/ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=duration=2:size=96x160:rate=25','-c:v','libx264',source]);
  const sourceSha=sha(await readFile(source));const framePath=join(episodeDir,"legacy.jpg");
  const jpeg=execFileSync('/opt/homebrew/bin/ffmpeg',['-v','error','-ss','0.5','-i',source,'-frames:v','1','-q:v','2','-f','image2pipe','-vcodec','mjpeg','pipe:1']);await writeFile(framePath,jpeg);
  const ref="frame:00:00:00.500",body="△ 斑块移动。";
  const manifest={sourceVideo:{path:source,sha256:sourceSha,durationSeconds:2},frameTimingVersion:"ffmpeg-source-pts/v1",frames:[{path:framePath,sha256:sha(jpeg),timeSeconds:.5,timecode:"00:00:00.500",timeUncertaintySeconds:0}]};
  const breakdown={sourceVideo:{sha256:sourceSha},semanticReviewVersion:"series-evidence-semantic/v1",scenes:[{sceneNumber:"1-1",startSeconds:0,endSeconds:2,beats:[{type:"action",text:"斑块移动。",timecode:"00:00:00.500",evidence:[ref]}]}],transcriptCoverage:{totalCueIds:[],usedCueIds:[],uncertainCueIds:[],nonDialogueCueIds:[]}};
  const provenance={lines:[{line:"L0001",kind:"action",text:body,evidence:[ref]}],unresolved:[]};
  for(const[name,content]of Object.entries({"evidence-manifest.json":JSON.stringify(manifest),"EP001-拆解.json":JSON.stringify(breakdown),"EP001-拆解.md":"证据："+ref,"EP001-还原依据.json":JSON.stringify(provenance),"EP001-还原剧本.md":body,"transcript.srt":""}))await writeFile(join(episodeDir,name),content);
  return{root,episodeDir,source,sourceSha,framePath,jpeg,manifest,breakdown,provenance};
}
test("byte-identical source frame backfills exact PTS without modifying source, JPEG or script",async t=>{
  const f=await fixture(t),manifestPath=join(f.episodeDir,"evidence-manifest.json"),before=await readFile(manifestPath);
  const dry=verifySeriesReviewTiming({episodeDir:f.episodeDir});
  assert.equal(dry.applied,false);assert.equal(dry.verifiedFrames,1);assert.equal(dry.changedCoordinates,1);assert.equal(dry.results[0].timeSeconds,.52);assert.equal(dry.quality.passed,true);
  assert.deepEqual(await readFile(manifestPath),before);
  const report=verifySeriesReviewTiming({episodeDir:f.episodeDir,apply:true});assert.equal(report.applied,true);assert.equal(report.modelCalls,0);
  assert.equal(sha(await readFile(f.source)),f.sourceSha);assert.deepEqual(await readFile(f.framePath),f.jpeg);assert.equal(await readFile(join(f.episodeDir,"EP001-还原剧本.md"),"utf8"),"△ 斑块移动。");
  assert.deepEqual(await readFile(join(report.history,"evidence-manifest.json")),before);
  const after=JSON.parse(await readFile(manifestPath,"utf8"));assert.equal(after.frames[0].timeSeconds,.52);assert.equal(after.frames[0].sourceTimingVersion,"ffmpeg-copyts-showinfo/v1");
  assert.equal(JSON.parse(await readFile(join(f.episodeDir,"EP001-还原依据.json"),"utf8")).lines[0].evidence[0],"frame:00:00:00.520");
  assert.equal(verifySeriesReviewTiming({episodeDir:f.episodeDir,apply:true}).verifiedFrames,0);
});
test("a stored checksum is not enough when the old JPEG is not the decoded source frame",async t=>{
  const f=await fixture(t);await writeFile(f.framePath,"unrelated image");f.manifest.frames[0].sha256=sha("unrelated image");
  const path=join(f.episodeDir,"evidence-manifest.json"),before=JSON.stringify(f.manifest);await writeFile(path,before);
  assert.throws(()=>verifySeriesReviewTiming({episodeDir:f.episodeDir,apply:true}),/无法逐字节重现/);
  assert.equal(await readFile(path,"utf8"),before);assert.equal((await readdir(f.episodeDir)).includes(".history"),false);
});
test("timing migration cannot bless an incomplete screenplay or mutate an altered source",async t=>{
  const f=await fixture(t),path=join(f.episodeDir,"EP001-还原依据.json");await writeFile(path,JSON.stringify({...f.provenance,lines:[]}));
  assert.throws(()=>verifySeriesReviewTiming({episodeDir:f.episodeDir,apply:true}),/未通过证据合同/);
  await writeFile(f.source,"changed");assert.throws(()=>verifySeriesReviewTiming({episodeDir:f.episodeDir,apply:true}),/源视频哈希不符/);
});
