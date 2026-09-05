#!/usr/bin/env node
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
if (!args["episode-dir"] || !args.config) throw new Error("usage: --episode-dir DIR --config FILE");

const episodeDir=resolve(args["episode-dir"]); const config=JSON.parse(readFileSync(resolve(args.config),"utf8"));
const manifest=JSON.parse(readFileSync(join(episodeDir,"evidence-manifest.json"),"utf8"));
const srtPath=join(episodeDir,"transcript.srt"); const srt=readFileSync(srtPath,"utf8");
const totalCueIds=[...srt.matchAll(/^\s*(\d+)\s*$/gm)].map(match=>Number(match[1]));
const segmentRoot=join(episodeDir,"segments");
const segmentFiles=readdirSync(segmentRoot).filter(name=>/^SEG\d+$/.test(name)).sort().map(name=>join(segmentRoot,name,`${name}-observations.json`));
const segments=segmentFiles.map(path=>JSON.parse(readFileSync(path,"utf8")));
const minDialogueConfidence=Number(config.minDialogueConfidence ?? .65);
const omit=new Set(config.omitCueIds ?? []); const overrides=config.cueOverrides ?? {};
const uncertaintyCueIds=new Set(); const usedCueIds=new Set();
const replacements=config.textReplacements ?? [];
const observations=segments.flatMap(segment=>segment.observations).map(item=>{
  const copy=structuredClone(item);
  for(const [from,to] of replacements)copy.text=copy.text.replaceAll(from,to);
  return copy;
}).filter(item=>{
  if(item.type!=="dialogue")return true;
  const cueIds=item.cueIds ?? []; const override=cueIds.map(id=>overrides[String(id)]).find(Boolean);
  if(cueIds.some(id=>omit.has(id)) || (!override && Number(item.confidence)<minDialogueConfidence)) { cueIds.forEach(id=>uncertaintyCueIds.add(id)); return false; }
  if(override) {
    if(override.text)item.text=override.text;
    if(override.speaker)item.speaker=override.speaker;
    if(override.delivery)item.delivery=override.delivery;
    if(override.confidence!=null)item.confidence=override.confidence;
    if(override.evidence)item.evidence=[...new Set([...(item.evidence??[]),...override.evidence])];
    if(override.inference)item.inference=true;
  }
  cueIds.forEach(id=>usedCueIds.add(id)); return true;
}).sort((a,b)=>a.timeSeconds-b.timeSeconds);
for(const id of totalCueIds)if(!usedCueIds.has(id))uncertaintyCueIds.add(id);

const pad=value=>String(value).padStart(2,"0");
function timecode(seconds) { const ms=Math.round(seconds*1000); return `${pad(Math.floor(ms/3600000))}:${pad(Math.floor(ms%3600000/60000))}:${pad(Math.floor(ms%60000/1000))}.${String(ms%1000).padStart(3,"0")}`; }
function normalizedBeat(item) {
  const beat={timecode:timecode(item.timeSeconds),type:item.type,text:item.text,cueIds:item.cueIds??[],evidence:item.evidence,confidence:item.confidence,inference:Boolean(item.inference)};
  if(item.type==="dialogue") { beat.speaker=item.speaker; beat.delivery=item.delivery; }
  return beat;
}
const scenes=config.scenes.map((scene,index)=>({
  sceneNumber:`${manifest.episode}-${index+1}`,heading:scene.heading,startSeconds:scene.startSeconds,endSeconds:scene.endSeconds,
  objective:scene.objective,conflict:scene.conflict,turn:scene.turn,endState:scene.endState,characters:scene.characters,
  beats:observations.filter(item=>item.timeSeconds>=scene.startSeconds && (index===config.scenes.length-1?item.timeSeconds<=scene.endSeconds:item.timeSeconds<scene.endSeconds)).map(normalizedBeat),
}));
const breakdownPath=join(episodeDir,`EP${String(manifest.episode).padStart(3,"0")}-拆解.json`);
const droppedUncertaintyPatterns=(config.dropUncertaintyPatterns??[]).map(value=>new RegExp(value));
const segmentUncertainties=segments.flatMap(segment=>segment.uncertainties.map(issue=>({timecode:timecode(segment.startSeconds),issue,handling:"保留为待人工复核，不写入确定对白"}))).filter(item=>!droppedUncertaintyPatterns.some(pattern=>pattern.test(item.issue)));
const breakdown={schema:"dramaflow-reverse-breakdown/v1",episode:manifest.episode,title:config.episodeTitle,sourceVideo:manifest.sourceVideo,rightsStatus:"confirmed",characters:config.characters,scenes:scenes.map(({characters,...scene})=>scene),stateChange:config.stateChange,endingHook:config.endingHook,transcriptCoverage:{totalCueIds,usedCueIds:[...usedCueIds].sort((a,b)=>a-b),uncertainCueIds:[...uncertaintyCueIds].sort((a,b)=>a-b),nonDialogueCueIds:[]},uncertainties:[...segmentUncertainties,...(config.uncertainties??[])]};
writeFileSync(breakdownPath,`${JSON.stringify(breakdown,null,2)}\n`);

const typeLabels={action:"动作",dialogue:"对白",sound:"音效",onscreen_text:"画面文字"};
const breakdownMd=[`# 《${config.seriesTitle}》第${manifest.episode}集成片拆解`,``,`## 集信息`,``,`- 本集标题：${config.episodeTitle}`,
  `- 时长：${manifest.sourceVideo.durationSeconds.toFixed(3)} 秒`,`- 权利状态：confirmed`,``,`## 人物`,``,...config.characters.map(item=>`- ${item.name}：${item.evidence.join("；")}`),``,`## 场景逐场拆解`,``,...scenes.flatMap(scene=>[
    `### ${scene.sceneNumber} ${scene.heading}`,``,`- 目标：${scene.objective}`,`- 冲突：${scene.conflict}`,`- 转折：${scene.turn}`,`- 场尾状态：${scene.endState}`,``,...scene.beats.map(beat=>`- ${beat.timecode} [${typeLabels[beat.type]}] ${beat.type==="dialogue"?`${beat.speaker}：`:""}${beat.text} （置信 ${beat.confidence.toFixed(2)}；证据 ${beat.evidence.join(", ")}）`),``
  ]),`## 状态变化`,``,`- 前：${config.stateChange.before}`,`- 后：${config.stateChange.after}`,``,`## 结尾钩子`,``,`- ${config.endingHook.text}`,`- 证据：${config.endingHook.evidence.join(", ")}`,``,`## 不确定项`,``,...breakdown.uncertainties.map(item=>`- ${item.timecode}：${item.issue}；${item.handling}`),``,`## 证据覆盖率`,``,`- SRT cue 总数：${totalCueIds.length}`,
  `- 已采用：${usedCueIds.size}`,
  `- 待复核：${uncertaintyCueIds.size}`,
  `- 覆盖：100% 已分类（已采用 + 待复核）`,``,].join("\n");
writeFileSync(breakdownPath.replace(/\.json$/, ".md"),breakdownMd);

function actionText(text) { return text.replace(/^(?:特写显示|特写|画面切至|画面转为|画面转入|画面转至|画面进入|画面切换至|画面上下叠化呈现|画面中|近景中|俯拍画面中|高位俯拍显示)，?/,"").replace(/，画面为近景/g,"").replace(/，画面部分被/g,"，部分被").replace(/背对镜头/g,"背对房门").replace(/出现在近景中/g,"独自哭泣").replace(/的近景/g,"的面容").replace(/近景；/g,"；"); }
const screenplayLines=[`# 《${config.seriesTitle}》第${manifest.episode}集《${config.episodeTitle}》`,``];
const provenanceLines=[]; const unresolved=[];
for(const scene of scenes) {
  screenplayLines.push(`### ${scene.sceneNumber} ${scene.heading}`,``,`人物：${scene.characters.join("、")}`,``);
  for(const beat of scene.beats) {
    let text; let kind=beat.type;
    if(beat.type==="action")text=`△ ${actionText(beat.text)}`;
    else if(beat.type==="sound")text=`【音效】${beat.text}`;
    else if(beat.type==="onscreen_text")text=`【字幕】${beat.text}`;
    else { const suffix=beat.delivery==="os"?"(O.S.)":beat.delivery==="vo"?"(V.O.)":""; text=`${beat.speaker}${suffix}：${beat.text}`; if(beat.delivery==="unknown")unresolved.push({timecode:beat.timecode,issue:`${beat.speaker}的发声位置无法由联系表确认`}); }
    screenplayLines.push(text,""); provenanceLines.push({line:`L${String(provenanceLines.length+1).padStart(4,"0")}`,text,kind,evidence:beat.evidence,confidence:beat.confidence});
  }
}
screenplayLines.push("## 待人工复核","");
for(const item of [...unresolved,...breakdown.uncertainties.map(x=>({timecode:x.timecode,issue:x.issue}))])screenplayLines.push(`- ${item.timecode} — ${item.issue.replace(/镜头内发声/g,"画内发声").replace(/[。！？]+$/,"")}。`);
screenplayLines.push("");
const screenplayPath=join(episodeDir,`EP${String(manifest.episode).padStart(3,"0")}-还原剧本.md`);
writeFileSync(screenplayPath,screenplayLines.join("\n"));
const provenance={schema:"dramaflow-screenplay-provenance/v1",episode:manifest.episode,breakdownFile:breakdownPath,lines:provenanceLines,unresolved:[...unresolved,...breakdown.uncertainties.map(x=>({timecode:x.timecode,issue:x.issue}))]};
writeFileSync(join(episodeDir,`EP${String(manifest.episode).padStart(3,"0")}-还原依据.json`),`${JSON.stringify(provenance,null,2)}\n`);
console.log(JSON.stringify({breakdownPath,screenplayPath,beats:provenanceLines.length,usedCueIds:usedCueIds.size,uncertainCueIds:uncertaintyCueIds.size},null,2));
