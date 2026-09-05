#!/usr/bin/env node
// Backfill exact source timestamps only when FFmpeg reproduces the old JPEG byte-for-byte.
// This is a local evidence-coordinate migration, never a transcript or video rewrite.
import {createHash} from "node:crypto";
import {existsSync,readFileSync,writeFileSync,renameSync,readdirSync} from "node:fs";
import {basename,join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {spawnSync} from "node:child_process";
import {parseReviewFrameTiming} from "./extract-series-evidence-frame.mjs";
import {evaluateSeriesEvidence,preserveSeriesEvidenceVersion} from "../build-local/server/series-evidence-quality.js";
import {parseSeriesSrt} from "../build-local/server/series-analysis.js";

const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const tc=seconds=>{
  const ms=Math.round(seconds*1000);
  return `${String(Math.floor(ms/3600000)).padStart(2,"0")}:${String(Math.floor(ms%3600000/60000)).padStart(2,"0")}:${String(Math.floor(ms%60000/1000)).padStart(2,"0")}.${String(ms%1000).padStart(3,"0")}`;
};
function replaceRefs(value,replacements) {
  if(typeof value==="string")return replacements.get(value)??value;
  if(Array.isArray(value))return value.map(item=>replaceRefs(item,replacements));
  if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,replaceRefs(item,replacements)]));
  return value;
}
export function verifySeriesReviewTiming({episodeDir,apply=false,ffmpeg=process.env.DRAMAFLOW_FFMPEG??"/opt/homebrew/bin/ffmpeg"}) {
  const root=resolve(episodeDir),tag=basename(root);
  if(!/^EP\d+$/.test(tag))throw new Error("须指定单集EP目录");
  const files={manifest:join(root,"evidence-manifest.json"),breakdown:join(root,`${tag}-拆解.json`),breakdownMarkdown:join(root,`${tag}-拆解.md`),provenance:join(root,`${tag}-还原依据.json`),screenplay:join(root,`${tag}-还原剧本.md`),transcript:join(root,"transcript.srt")};
  const original=Object.fromEntries(Object.entries(files).map(([key,path])=>[key,readFileSync(path)]));
  const manifest=JSON.parse(original.manifest),source=manifest.sourceVideo;
  if(!source?.sha256||hash(readFileSync(source.path))!==source.sha256)throw new Error("源视频哈希不符，停止定位复核");
  const results=[],replacements=new Map();
  for(const frame of manifest.frames.filter(frame=>!frame.pixelChecksum)) {
    if(!Number.isFinite(frame.timeSeconds)||frame.timeSeconds<0||frame.timeSeconds>=source.durationSeconds)throw new Error("旧补帧请求时间越界");
    if(!resolve(frame.path).startsWith(root+"/")||hash(readFileSync(frame.path))!==frame.sha256)throw new Error("旧补帧路径或字节校验失败");
    const args=["-hide_banner","-loglevel","info","-ss",String(frame.timeSeconds),"-copyts","-i",source.path,"-an","-vf","showinfo","-frames:v","1","-q:v","2","-f","image2pipe","-vcodec","mjpeg","pipe:1"];
    const process=spawnSync(ffmpeg,args,{encoding:null,maxBuffer:16*1024*1024,timeout:60000});
    if(process.error||process.status!==0)throw new Error(`FFmpeg定点核验失败：${process.error?.message??process.status}`);
    // No perceptual threshold: visually similar or differently encoded frames are not sufficient proof.
    if(hash(process.stdout)!==frame.sha256)throw new Error(`无法逐字节重现旧JPEG，保留旧记录待复核：${frame.path}`);
    const timing=parseReviewFrameTiming(process.stderr.toString("utf8"));
    if(timing.timeSeconds+0.001<frame.timeSeconds||timing.timeSeconds>=source.durationSeconds)throw new Error("实际源PTS不在请求范围");
    const oldRef=`frame:${tc(frame.timeSeconds)}`,newRef=`frame:${tc(timing.timeSeconds)}`;
    if(replacements.has(oldRef)&&replacements.get(oldRef)!==newRef)throw new Error("同一旧坐标对应不同源时间，不能自动替换");
    if(oldRef!==newRef&&manifest.frames.some(other=>other!==frame&&Math.abs(other.timeSeconds-frame.timeSeconds)<.002&&other.sha256!==frame.sha256))throw new Error("旧坐标指向多个不同画面，须人工消歧");
    replacements.set(oldRef,newRef);
    results.push({path:frame.path,sha256:frame.sha256,oldTimeSeconds:frame.timeSeconds,oldRef,newRef,...timing});
  }
  if(!results.length)return {schema:"series-review-timing-verification/v1",applied:false,sourceSha256:source.sha256,verifiedFrames:0,changedCoordinates:0,modelCalls:0,results:[]};
  const updated=structuredClone(manifest);
  for(const result of results){
    const frame=updated.frames.find(frame=>frame.path===result.path);
    Object.assign(frame,{sourcePts:result.sourcePts,timeSeconds:result.timeSeconds,timecode:tc(result.timeSeconds),seekTimeSeconds:result.oldTimeSeconds,
      sourceTimeCandidates:[result.timeSeconds],timeUncertaintySeconds:0,pixelChecksum:result.pixelChecksum,sourceTimingVersion:"ffmpeg-copyts-showinfo/v1",
      timingVerification:{method:"identical-jpeg-sha256",sha256:result.sha256,legacyTimeSeconds:result.oldTimeSeconds}});
  }
  const breakdown=replaceRefs(JSON.parse(original.breakdown),replacements),provenance=replaceRefs(JSON.parse(original.provenance),replacements);
  const segmentRoot=join(root,"segments");
  const segments=existsSync(segmentRoot)?readdirSync(segmentRoot).filter(name=>/^SEG\d+$/.test(name)).sort().map(name=>({evidence:JSON.parse(readFileSync(join(segmentRoot,name,`${name}-evidence.json`))),observations:JSON.parse(readFileSync(join(segmentRoot,name,`${name}-observations.json`)))})):[];
  const quality=evaluateSeriesEvidence({manifest:updated,breakdown,provenance,segments,cues:parseSeriesSrt(original.transcript.toString("utf8")),screenplay:original.screenplay.toString("utf8")});
  const report={schema:"series-review-timing-verification/v1",applied:false,sourceSha256:source.sha256,verifiedFrames:results.length,changedCoordinates:results.filter(r=>r.oldRef!==r.newRef).length,modelCalls:0,quality,results};
  if(!apply)return report;
  if(!quality.passed)throw new Error(`拟变更产物未通过证据合同，不写入：${quality.issues.slice(0,3).map(i=>i.code).join(",")}`);
  if(hash(readFileSync(source.path))!==source.sha256||Object.entries(files).some(([key,path])=>!readFileSync(path).equals(original[key]))||results.some(result=>hash(readFileSync(result.path))!==result.sha256))throw new Error("复核期间源文件或产物已改变，停止写入");
  const qualityPath=join(root,"semantic-quality.json");
  const history=preserveSeriesEvidenceVersion(root,[...Object.values(files),qualityPath]);
  const writeAtomic=(path,content)=>{const temp=path+`.timing-${globalThis.process.pid}.tmp`;writeFileSync(temp,content,{flag:"wx"});renameSync(temp,path);};
  const markdown=original.breakdownMarkdown.toString("utf8").replace(/frame:\d{2,}:\d{2}:\d{2}\.\d{3}/g,ref=>replacements.get(ref)??ref);
  writeAtomic(files.manifest,JSON.stringify(updated,null,2)+"\n");
  writeAtomic(files.breakdown,JSON.stringify(breakdown,null,2)+"\n");
  writeAtomic(files.provenance,JSON.stringify(provenance,null,2)+"\n");
  writeAtomic(files.breakdownMarkdown,markdown);
  writeAtomic(qualityPath,JSON.stringify(quality,null,2)+"\n");
  const fingerprint=hash(JSON.stringify({sourceSha256:source.sha256,inputs:Object.fromEntries(Object.entries(original).map(([key,bytes])=>[key,hash(bytes)])),results}));
  const receiptPath=join(root,`timing-verification-${fingerprint.slice(0,16)}.json`);
  const receipt={...report,applied:true,history,createdAt:new Date().toISOString(),fingerprint,receiptPath};
  writeFileSync(receiptPath,JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});
  return receipt;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const index=process.argv.indexOf("--episode-dir");
  if(index<0||!process.argv[index+1])throw new Error("Usage: node scripts/verify-series-review-timing.mjs --episode-dir /absolute/EP001 [--apply]");
  const result=verifySeriesReviewTiming({episodeDir:process.argv[index+1],apply:process.argv.includes("--apply")});
  console.log(JSON.stringify(result,null,2));
}
