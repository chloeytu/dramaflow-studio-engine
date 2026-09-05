import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";

const run=promisify(execFile);
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),"dramaflow-skill-contract-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const paths={root,breakdown:join(root,"breakdown.json"),screenplay:join(root,"screenplay.md"),provenance:join(root,"provenance.json"),srt:join(root,"transcript.srt")};
  const beat={timecode:"00:00:02.000",type:"dialogue",speaker:"角色甲",delivery:"unknown",text:"站住。",cueIds:[1],evidence:["cue:1"],confidence:.7,inference:false};
  const data={schema:"dramaflow-reverse-breakdown/v1",episode:1,rightsStatus:"confirmed",sourceVideo:{sha256:"a".repeat(64),durationSeconds:20},scenes:[{sceneNumber:"1-1",heading:"日 内 房间",startSeconds:0,endSeconds:10,objective:"留住来人",conflict:"来人欲离开",turn:"来人停下",endState:"尚未离开",beats:[beat]}],transcriptCoverage:{totalCueIds:[1],usedCueIds:[],uncertainCueIds:[1],nonDialogueCueIds:[]},stateChange:{before:"来人行走",after:"停下"},endingHook:{text:"去留未定"}};
  const screenplay="# 《测试》第1集《去留》\n\n### 1-1 日 内 房间\n\n人物：角色甲\n\n角色甲：站住。\n";
  const provenance={schema:"dramaflow-screenplay-provenance/v1",lines:[{line:"L0001",text:"角色甲：站住。",kind:"dialogue",evidence:["cue:1"],confidence:.7}]};
  await Promise.all([writeFile(paths.breakdown,JSON.stringify(data)),writeFile(paths.screenplay,screenplay),writeFile(paths.provenance,JSON.stringify(provenance)),writeFile(paths.srt,"1\n00:00:02,000 --> 00:00:03,000\n站住。\n")]);
  return {...paths,data,screenplay,screenplayPath:paths.screenplay};
}
const screenplayArgs=f=>[join(homedir(),".codex/skills/reverse-comic-drama-screenplay/scripts/validate_screenplay.py"),"--screenplay",f.screenplayPath,"--provenance",f.provenance,"--breakdown",f.breakdown];
test("documented review appendix preserves warnings without treating them as unsourced dialogue",async t=>{
  const f=await fixture(t);await writeFile(f.screenplayPath,f.screenplay+"\n## 待人工复核\n\n- cue 1：镜头中无法确认声源，须复核。\n");
  assert.match((await run("python3",screenplayArgs(f))).stdout,/valid/);
});
test("review appendix cannot hide new scenes or action lines",async t=>{
  const f=await fixture(t);await writeFile(f.screenplayPath,f.screenplay+"\n## 待人工复核\n\n△ 没有出处的新动作。\n");
  await assert.rejects(run("python3",screenplayArgs(f)),/不能隐藏场景或剧本正文/);
});
test("actual screenplay camera directions and unsourced dialogue remain errors",async t=>{
  const f=await fixture(t);await writeFile(f.screenplayPath,f.screenplay+"\n△ 镜头拉宽。\n角色乙：没有来源的台词。\n");
  await assert.rejects(run("python3",screenplayArgs(f)),error=>{assert.match(error.stderr,/正文含镜头/);assert.match(error.stderr,/正文行缺少来源/);return true;});
});
test("EP1 regression: a cut-to-screen action is not a character action",async t=>{
  const f=await fixture(t);
  await writeFile(f.screenplayPath,f.screenplay+"\n△ 画面切到明亮卧室，女子坐在床上。\n");
  await assert.rejects(run("python3",screenplayArgs(f)),error=>{assert.match(error.stderr,/动作正文含画面切换指令/);return true;});
});
test("breakdown rejects a later scene containing beats from the episode beginning",async t=>{
  const f=await fixture(t);const script=join(homedir(),".codex/skills/reverse-comic-drama-breakdown/scripts/validate_breakdown.py");
  assert.match((await run("python3",[script,"--breakdown",f.breakdown,"--srt",f.srt])).stdout,/valid/);
  f.data.scenes.push({...f.data.scenes[0],sceneNumber:"1-2",startSeconds:10,endSeconds:20});await writeFile(f.breakdown,JSON.stringify(f.data));
  await assert.rejects(run("python3",[script,"--breakdown",f.breakdown,"--srt",f.srt]),/beat 不在所属场景时间内/);
});
