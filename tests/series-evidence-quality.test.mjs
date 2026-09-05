import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readdir } from "node:fs/promises";
import { SeriesAnalysisCoordinator } from "../build-local/server/series-analysis.js";
import { evaluateSeriesEvidence, preserveSeriesEvidenceVersion, SERIES_EVIDENCE_REVIEW_VERSION } from "../build-local/server/series-evidence-quality.js";

function fixture() {
  const hash="a".repeat(64),text="我会替他好好照顾你的";
  const timedFrame=(time,index=1)=>({index,timeSeconds:time,sourceTimeCandidates:[time],timeUncertaintySeconds:0,pixelChecksum:"ABCDEF12:ABC DEF 123"});
  const beat={timecode:"00:00:02.000",type:"dialogue",speaker:"角色乙",delivery:"on_camera",text,cueIds:[1],evidence:["cue:1","segment-frame:SEG001:1"],confidence:.9,inference:false};
  return {
    manifest:{sourceVideo:{sha256:hash},frameTimingVersion:"ffmpeg-source-pts/v1",frames:[timedFrame(2)]},
    cues:[{id:1,text,startSeconds:2,endSeconds:4}],
    segments:[{evidence:{segment:1,sourceSha256:hash,frameTimingVersion:"ffmpeg-source-pts/v1",frameGrid:[timedFrame(2),timedFrame(4,2)]},observations:{sourceSha256:hash,observations:[{...structuredClone(beat),timeSeconds:2}]}}],
    breakdown:{sourceVideo:{sha256:hash},semanticReviewVersion:SERIES_EVIDENCE_REVIEW_VERSION,identityResolutions:[],transcriptCorrections:[],scenes:[{sceneNumber:"1-1",startSeconds:0,endSeconds:10,beats:[beat]}],transcriptCoverage:{totalCueIds:[1],usedCueIds:[1],uncertainCueIds:[],nonDialogueCueIds:[]}},
    provenance:{lines:[{line:"L0001",kind:"dialogue",text:`角色乙：${text}`,evidence:[...beat.evidence]}],unresolved:[]},
  };
}
const codes = f=>evaluateSeriesEvidence(f).issues.map(i=>i.code);
const first = f=>f.breakdown.scenes[0].beats[0];

test("consistent evidence passes without inventing canonical character names",()=>{
  assert.equal(evaluateSeriesEvidence(fixture()).passed,true);
});
test("old format-valid checkpoint must receive semantic review before reuse",()=>{
  const f=fixture();delete f.breakdown.semanticReviewVersion;assert.ok(codes(f).includes("review_version"));
});
test("nominal fps timestamps cannot silently pass as source-frame evidence",()=>{
  const f=fixture();delete f.manifest.frameTimingVersion;delete f.segments[0].evidence.frameTimingVersion;
  assert.equal(codes(f).filter(code=>code==="frame_timing").length,2);
});
test("a zero-error claim alone cannot authorize supplemental frame timestamps",()=>{
  const f=fixture();first(f).evidence=["cue:1","frame:00:00:02.000"];f.provenance.lines[0].evidence=[...first(f).evidence];
  delete f.manifest.frames[0].pixelChecksum;assert.ok(codes(f).includes("frame_source_timing"));
  f.manifest.frames[0].pixelChecksum="ABCDEF12:ABC DEF 123";
  f.manifest.frames[0].sourceTimeCandidates=[2,2.04];assert.ok(codes(f).includes("frame_source_timing"));
  f.manifest.frames[0].timeUncertaintySeconds=.04;assert.equal(evaluateSeriesEvidence(f).passed,true);
});
test("EP3 regression: the final scene cannot repeat earlier scenes' beats",()=>{
  const f=fixture();f.breakdown.scenes.push({sceneNumber:"1-2",startSeconds:10,endSeconds:20,beats:[structuredClone(first(f))]});
  assert.ok(codes(f).includes("beat_scene_time"));
  f.breakdown.scenes[1].startSeconds=5;assert.ok(codes(f).includes("scene_time"));
});
test("EP1 regression: one local speaker cannot silently change identities between cues",()=>{
  const f=fixture();first(f).speaker="甲人物";f.provenance.lines[0].text="甲人物："+first(f).text;
  assert.ok(codes(f).includes("speaker_mapping"));
  f.breakdown.identityResolutions=[{segment:1,localSpeaker:"角色乙",canonicalSpeaker:"甲人物",cueIds:[1],evidence:["cue:1","segment-frame:SEG001:1"],reason:"声画对应经本地复核"}];
  assert.equal(evaluateSeriesEvidence(f).passed,true);
  f.breakdown.identityResolutions.push({...f.breakdown.identityResolutions[0],canonicalSpeaker:"乙人物"});
  assert.ok(codes(f).includes("identity_conflict"));
});
test("placeholder mappings do not leak from one segment to another",()=>{
  const f=fixture();first(f).speaker="甲人物";f.provenance.lines[0].text="甲人物："+first(f).text;
  f.breakdown.identityResolutions=[{segment:2,localSpeaker:"角色乙",canonicalSpeaker:"甲人物",cueIds:[1],evidence:["cue:1","segment-frame:SEG001:1"],reason:"错误跨段替换"}];
  assert.ok(codes(f).includes("speaker_mapping"));assert.ok(codes(f).includes("identity_scope"));
});
test("EP1 regression: uncertain cues cannot silently appear as certain dialogue",()=>{
  const f=fixture();f.breakdown.transcriptCoverage.usedCueIds=[];f.breakdown.transcriptCoverage.uncertainCueIds=[1];
  assert.ok(codes(f).includes("uncertain_as_fact"));
  first(f).reviewRequired=true;first(f).delivery="unknown";f.provenance.lines[0].reviewRequired=true;
  f.provenance.unresolved=[{cueIds:[1],issue:"说话人尚不能确定",handling:"暂留角色乙"}];
  assert.equal(evaluateSeriesEvidence(f).passed,true);
});
test("EP1 regression: screenplay/provenance speaker must match the breakdown cue",()=>{
  const f=fixture();f.provenance.lines[0].text="另一角色："+first(f).text;
  assert.ok(codes(f).includes("script_dialogue_mismatch"));
});
test("ASR corrections preserve raw words and require visual coordinates",()=>{
  const f=fixture();f.cues[0].text="名里是巡查所寻找";first(f).text="明里是巡查所巡长";
  f.provenance.lines[0].text="角色乙："+first(f).text;
  assert.ok(codes(f).includes("unlogged_transcript_change"));
  f.breakdown.transcriptCorrections=[{cueId:1,rawText:f.cues[0].text,correctedText:first(f).text,evidence:["cue:1"],reason:"回看字幕"}];
  assert.ok(codes(f).includes("correction_visual_evidence"));
  f.breakdown.transcriptCorrections[0].evidence.push("segment-frame:SEG001:1");
  assert.equal(evaluateSeriesEvidence(f).passed,true);
  assert.equal(f.cues[0].text,"名里是巡查所寻找");
});
test("EP1 regression: conflicting visible caption flags raw ASR for review, never auto-rewrites",()=>{
  const f=fixture();f.cues[0].text="名里是巡查所寻找";first(f).text=f.cues[0].text;f.provenance.lines[0].text="角色乙："+first(f).text;
  f.breakdown.scenes[0].beats.push({timecode:"00:00:02.000",type:"onscreen_text",text:"明里是巡查所巡长",evidence:["segment-frame:SEG001:1"],inference:false});
  assert.ok(codes(f).includes("asr_caption_conflict"));assert.equal(first(f).text,"名里是巡查所寻找");
});
test("fake or repeated coordinates cannot satisfy the inference evidence gate",()=>{
  const f=fixture();first(f).inference=true;first(f).evidence=["cue:1","cue:1"];
  assert.ok(codes(f).includes("independent_evidence"));
  first(f).evidence=["cue:1","segment-frame:SEG001:999"];
  assert.ok(codes(f).includes("evidence_coordinate"));
});
test("used must be rendered and non-dialogue must not be rendered",()=>{
  const f=fixture();f.breakdown.scenes[0].beats=[];assert.ok(codes(f).includes("missing_used_cue"));
  const g=fixture();g.breakdown.transcriptCoverage.nonDialogueCueIds=[1];assert.ok(codes(g).includes("non_dialogue_rendered"));
});
test("EP7 regression: a format-valid last-beat-only script cannot drop the preceding dialogue",()=>{
  const f=fixture();
  f.breakdown.scenes[0].beats.push({type:"action",timecode:"00:00:04.000",text:"男子转身。",evidence:["segment-frame:SEG001:2"],inference:false});
  f.provenance.lines=[{line:"L0001",kind:"action",text:"△ 男子转身。",evidence:["segment-frame:SEG001:2"]}];
  const result=evaluateSeriesEvidence(f);
  assert.equal(result.passed,false);
  assert.deepEqual(result.issues.filter(i=>i.code==="missing_script_beat").map(i=>i.location),["00:00:02.000 dialogue"]);
});
test("every beat type must be rendered, including flagged events",()=>{
  for(const [type,prefix] of [["action","△ "],["sound","【音效】"],["onscreen_text","【字幕】"]]) {
    const f=fixture();
    f.breakdown.scenes[0].beats.push({type,timecode:"00:00:04.000",text:"待核事件",evidence:["segment-frame:SEG001:2"],reviewRequired:true});
    assert.ok(codes(f).includes("missing_script_beat"));
    f.provenance.lines.push({line:"L0002",kind:type,text:prefix+"待核事件",evidence:["segment-frame:SEG001:2"]});
    assert.ok(codes(f).includes("provenance_review"));
    f.provenance.lines[1].reviewRequired=true;
    assert.equal(evaluateSeriesEvidence(f).passed,true);
  }
});
test("same-word dialogue at different cues is not interchangeable or collapsible",()=>{
  const f=fixture();
  f.cues.push({...f.cues[0],id:2,startSeconds:4,endSeconds:5});
  f.breakdown.transcriptCoverage.totalCueIds=[1,2];f.breakdown.transcriptCoverage.usedCueIds=[1,2];
  f.breakdown.scenes[0].beats.push({...first(f),timecode:"00:00:04.000",cueIds:[2],evidence:["cue:2"]});
  assert.ok(codes(f).includes("missing_script_beat"));
  f.provenance.lines.push({...f.provenance.lines[0],line:"L0002",evidence:["cue:2"]});
  assert.equal(evaluateSeriesEvidence(f).passed,true);
  f.provenance.lines[1].evidence=["cue:1"];
  assert.ok(codes(f).includes("missing_script_beat"));assert.ok(codes(f).includes("unmapped_script_line"));
});
test("reordered or repeated script occurrences fail even when every text has evidence",()=>{
  const f=fixture();
  f.breakdown.scenes[0].beats.push({type:"action",timecode:"00:00:04.000",text:"男子转身。",evidence:["segment-frame:SEG001:2"]});
  f.provenance.lines.push({line:"L0002",kind:"action",text:"△ 男子转身。",evidence:["segment-frame:SEG001:2"]});
  f.screenplay=f.provenance.lines.map(l=>l.text).join("\n\n");
  assert.equal(evaluateSeriesEvidence(f).passed,true);
  f.provenance.lines.reverse();assert.ok(codes(f).includes("script_beat_order"));assert.ok(codes(f).includes("script_body_sequence"));
  f.provenance.lines.reverse();f.screenplay+="\n\n"+f.provenance.lines[0].text;
  assert.ok(codes(f).includes("script_body_sequence"));
});
test("EP7 regression: used and uncertain classifications cannot overlap",()=>{
  const f=fixture();f.breakdown.transcriptCoverage.uncertainCueIds=[1];
  first(f).reviewRequired=true;f.provenance.lines[0].reviewRequired=true;f.provenance.unresolved=[{cueIds:[1],issue:"待核"}];
  assert.ok(codes(f).includes("cue_partition"));
  f.breakdown.transcriptCoverage.usedCueIds=[];assert.equal(evaluateSeriesEvidence(f).passed,true);
});
test("long repeated ASR text needs independent confirmation or an explicit unresolved ledger",()=>{
  const f=fixture();const text="我会再次掩护你";
  f.cues=Array.from({length:4},(_,i)=>({id:i+1,text,startSeconds:i*2,endSeconds:i*2+1}));
  f.breakdown.scenes[0].beats=f.cues.map(cue=>({...first(f),timecode:`00:00:0${cue.startSeconds}.000`,text:cue.text,cueIds:[cue.id],evidence:[`cue:${cue.id}`]}));
  f.breakdown.transcriptCoverage={totalCueIds:[1,2,3,4],usedCueIds:[1,2,3,4],uncertainCueIds:[],nonDialogueCueIds:[]};
  f.provenance.lines=f.cues.map(cue=>({line:`L${String(cue.id).padStart(4,"0")}`,text:`角色乙：${text}`,kind:"dialogue",evidence:[`cue:${cue.id}`]}));
  assert.equal(evaluateSeriesEvidence(f).issues.filter(issue=>issue.code==="asr_repetition").length,4);
  f.breakdown.transcriptCoverage.usedCueIds=[];f.breakdown.transcriptCoverage.uncertainCueIds=[1,2,3,4];
  for(const beat of f.breakdown.scenes[0].beats)beat.reviewRequired=true;
  for(const line of f.provenance.lines)line.reviewRequired=true;
  f.provenance.unresolved=[{cueIds:[1,2,3,4],issue:"原转写出现未能独立确认的连续重复"}];
  assert.equal(evaluateSeriesEvidence(f).passed,true);
});
test("evidence repair saves immutable derived versions and preserves current files",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"dramaflow-evidence-history-")),path=join(dir,"breakdown.json");
  await writeFile(path,"original");const one=preserveSeriesEvidenceVersion(dir,[path]);
  assert.equal(await readFile(path,"utf8"),"original");assert.equal(preserveSeriesEvidenceVersion(dir,[path]),one);
  await writeFile(path,"revised");const two=preserveSeriesEvidenceVersion(dir,[path]);
  assert.notEqual(one,two);assert.equal(await readFile(join(one,"breakdown.json"),"utf8"),"original");
  assert.equal(await readFile(join(two,"breakdown.json"),"utf8"),"revised");
});

test("Codex timeout preserves redacted local diagnostics and real event names",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"dramaflow-codex-diagnostic-"));
  const coordinator=Object.create(SeriesAnalysisCoordinator.prototype);
  coordinator.codex=process.execPath;coordinator.activeProcesses=new Set();coordinator.activeJobId="diagnostic-fixture";
  const log=[];coordinator.log=(_id,message)=>log.push(message);
  await assert.rejects(coordinator.run(process.execPath,["-e","console.log(JSON.stringify({type:'item.started',item:{type:'command_execution'}}));console.error('sk-fixture-secret Bearer fake-fixture-token');setTimeout(()=>{},10000)"],dir,250),/未完成.*诊断/);
  const files=await readdir(join(dir,".diagnostics"));assert.equal(files.length,1);
  const receipt=JSON.parse(await readFile(join(dir,".diagnostics",files[0]),"utf8"));
  assert.equal(receipt.timedOut,true);assert.equal(receipt.lastEvent,"item.started/command_execution");
  assert.doesNotMatch(receipt.stderrTail,/sk-fixture-secret|fake-fixture-token/);
  assert.ok(log.includes("Codex执行状态：item.started/command_execution"));
});
test("Codex JSONL failure reason is not hidden by generic stdin stderr",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"dramaflow-codex-failure-"));
  const coordinator=Object.create(SeriesAnalysisCoordinator.prototype);
  coordinator.codex=process.execPath;coordinator.activeProcesses=new Set();coordinator.activeJobId="failure-fixture";
  const log=[];coordinator.log=(_id,message)=>log.push(message);
  await assert.rejects(coordinator.run(process.execPath,["-e","console.error('Reading additional input from stdin...');console.log(JSON.stringify({type:'turn.failed',error:{message:'Selected model is at capacity. sk-fixture-secret'}}));process.exitCode=1"],dir,1000),error=>{
    assert.match(error.message,/Selected model is at capacity/);assert.doesNotMatch(error.message,/stdin|sk-fixture-secret/);return true;
  });
  assert.ok(log.some(line=>line.includes("Codex执行原因：Selected model is at capacity")));
  assert.doesNotMatch(log.join("\n"),/sk-fixture-secret/);
});
