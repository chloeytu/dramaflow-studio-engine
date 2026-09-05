#!/usr/bin/env node
// A local-only, source-PTS-aware review frame. Never changes the source video.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { preserveSeriesEvidenceVersion } from "../build-local/server/series-evidence-quality.js";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const tc = value => {
  const ms=Math.round(value*1000);
  return `${String(Math.floor(ms/3600000)).padStart(2,"0")}:${String(Math.floor(ms%3600000/60000)).padStart(2,"0")}:${String(Math.floor(ms%60000/1000)).padStart(2,"0")}.${String(ms%1000).padStart(3,"0")}`;
};

export function parseReviewFrameTiming(stderr) {
  const match=/Parsed_showinfo_0[^\n]*?n:\s*0\s+pts:\s*(-?\d+)\s+pts_time:([-\d.]+)[^\n]*?checksum:([A-Fa-f0-9]+)\s+plane_checksum:\[([^\]]+)\]/.exec(stderr);
  if(!match || !Number.isFinite(Number(match[2])) || Number(match[2])<0) throw new Error("补帧缺少真实源PTS，不能用请求时间代替");
  return { sourcePts:Number(match[1]), timeSeconds:Number(match[2]), pixelChecksum:`${match[3]}:${match[4]}` };
}

export function extractReviewFrame({ episodeDir, seconds, ffmpeg=process.env.DRAMAFLOW_FFMPEG ?? "/opt/homebrew/bin/ffmpeg" }) {
  const root=resolve(episodeDir);
  if(!/^EP\d+$/.test(basename(root)) || !Number.isFinite(seconds) || seconds<0) throw new Error("须指定真实EP目录与非负秒数");
  const manifestPath=join(root,"evidence-manifest.json"), before=readFileSync(manifestPath), manifest=JSON.parse(before);
  const source=manifest.sourceVideo;
  if(!source?.path || !source.sha256 || !(seconds<source.durationSeconds)) throw new Error("请求时间不在本集源视频范围内");
  if(hash(readFileSync(source.path))!==source.sha256) throw new Error("源视频哈希已变化，停止补帧");
  // copyts retains the source timestamp after input seeking. The first showinfo
  // frame is the bitmap encoded below, not a synthetic fps/output timestamp.
  const args=["-hide_banner","-loglevel","info","-ss",String(seconds),"-copyts","-i",source.path,"-an","-vf","showinfo,scale=640:-2","-frames:v","1","-q:v","2","-f","image2pipe","-vcodec","mjpeg","pipe:1"];
  const result=spawnSync(ffmpeg,args,{encoding:null,maxBuffer:8*1024*1024,timeout:60000});
  if(result.error || result.status!==0) throw new Error(`本机FFmpeg补帧失败：${result.error?.message ?? result.status}`);
  const timing=parseReviewFrameTiming(result.stderr.toString("utf8"));
  if(result.stdout.length<5 || result.stdout[0]!==255 || result.stdout[1]!==216 || result.stdout[2]!==255 || result.stdout.at(-2)!==255 || result.stdout.at(-1)!==217 || timing.timeSeconds>=source.durationSeconds || timing.timeSeconds+0.001<seconds) throw new Error("输出帧或源PTS范围无效");
  if(hash(readFileSync(source.path))!==source.sha256) throw new Error("源视频在补帧期间发生变化，停止登记");
  if(!readFileSync(manifestPath).equals(before)) throw new Error("证据清单在补帧期间已改变，请待当前写入结束后重试");
  const checksum=hash(result.stdout), path=join(root,"verified-frames",`review-${timing.timeSeconds.toFixed(3)}-${checksum.slice(0,12)}.jpg`);
  const frame={path,...timing,seekTimeSeconds:seconds,nominalTimeSeconds:seconds,sourceTimeCandidates:[timing.timeSeconds],timeUncertaintySeconds:0,timecode:tc(timing.timeSeconds),sha256:checksum,sourceTimingVersion:"ffmpeg-copyts-showinfo/v1",purpose:"local source-PTS verified review frame"};
  mkdirSync(join(root,"verified-frames"),{recursive:true});
  if(existsSync(path)){if(hash(readFileSync(path))!==checksum)throw new Error("同名补帧字节不符，保留原文件");}
  else writeFileSync(path,result.stdout,{flag:"wx"});
  if(!(manifest.frames??[]).some(item=>item.path===path&&item.sha256===checksum)){
    preserveSeriesEvidenceVersion(root,[manifestPath]);
    manifest.frames=[...(manifest.frames??[]),frame];
    const temp=manifestPath+`.review-${process.pid}.tmp`;
    writeFileSync(temp,JSON.stringify(manifest,null,2)+"\n",{flag:"wx"});renameSync(temp,manifestPath);
  }
  return {frame,evidenceRef:`frame:${frame.timecode}`,sourceSha256:source.sha256,modelCalls:0};
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const at=process.argv.indexOf("--episode-dir"), time=process.argv.indexOf("--seconds");
  if(at<0||time<0)throw new Error("Usage: node scripts/extract-series-evidence-frame.mjs --episode-dir /absolute/EP001 --seconds 14.94");
  console.log(JSON.stringify(extractReviewFrame({episodeDir:process.argv[at+1],seconds:Number(process.argv[time+1])}),null,2));
}
