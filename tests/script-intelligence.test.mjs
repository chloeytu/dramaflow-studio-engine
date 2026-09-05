import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DramaDatabase } from "../build-local/server/database.js";
import {
  SCRIPT_INTELLIGENCE_ROUTE,
  ScriptIntelligenceService,
  buildTopicCombos,
  normalizeIntelligenceTags,
} from "../build-local/server/script-intelligence.js";

const observedAt = "2026-09-02T08:00:00+08:00";
const waitFor = async (check, timeout = 2000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("test timeout");
};

test("topic combinations normalize known aliases and never mix male/female evidence", () => {
  assert.deepEqual(normalizeIntelligenceTags(["萌娃", "动物沟通", "萌宝"]), ["萌宝", "兽语"]);
  const base = { id:"x",kind:"ranking_entry",sourceName:"榜单",sourceUrl:"https://example.test",observedAt,audience:"female",title:"女频A",content:"",rank:3,likes:null,replies:null,tags:["萌娃","兽语"],sampleBasis:null,rightsState:"unknown",createdAt:observedAt };
  const combos = buildTopicCombos([base, {...base,id:"y",audience:"male",title:"男频A",tags:["末世","系统"],rank:1}]);
  assert.equal(combos.length, 2);
  assert.deepEqual(combos.find(item=>item.audience==="female")?.tags, ["萌宝","兽语"]);
  assert.deepEqual(combos.find(item=>item.audience==="male")?.tags, ["末世","系统"]);
});

test("intelligence evidence is deduplicated, keeps missing metrics null, and labels comment sampling", async t => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-intel-evidence-"));
  const database = new DramaDatabase(join(root,"test.sqlite"));
  const service = new ScriptIntelligenceService(database.db,{root:join(root,"intel")});
  t.after(async()=>{database.close();await rm(root,{recursive:true,force:true});});
  const candidate={kind:"ip_candidate",sourceName:"IP库",sourceUrl:"https://example.test/ip",observedAt,audience:"female",title:"候选A",tags:["萌宝"],rightsState:"available_to_apply"};
  assert.deepEqual(service.import([candidate,candidate]),{inserted:1,duplicateCount:1});
  assert.equal(service.listEvidence()[0].rank,null);
  assert.equal(service.listEvidence()[0].likes,null);
  assert.equal(service.listEvidence()[0].rightsState,"available_to_apply");
  assert.throws(()=>service.import([{kind:"comment",sourceName:"评论",sourceUrl:"https://example.test/comment",observedAt,audience:"female",title:"作品",content:"好看"}]),/样本口径/);
  service.import([{kind:"comment",sourceName:"评论",sourceUrl:"https://example.test/comment",observedAt,audience:"female",title:"作品",content:"好看",sampleBasis:"热评前50"}]);
  assert.equal(service.listEvidence().find(item=>item.kind==="comment")?.sampleBasis,"热评前50");
});

test("two isolated sol-low stages produce only validated recommendations and keep human selection separate", async t => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-intel-run-"));
  const database = new DramaDatabase(join(root,"test.sqlite"));
  let fingerprint=""; let candidateId=""; let rankId=""; let commentId="";
  const runtime={async run({outputPath,stage,prompt}){
    if(stage==="draft") await writeFile(outputPath,JSON.stringify({schema:"dramaflow-script-intelligence-draft/v1",inputFingerprint:fingerprint,marketUncertainties:["只有热评样本"],candidates:[{
      candidateEvidenceId:candidateId,title:"候选A",audience:"female",topicCombo:["萌宝","兽语"],oneLineFit:"可用角色关系承接已验证需求",demandEvidenceRefs:[rankId,commentId],
      commentFindings:[{sentiment:"positive",aspect:"relationship",finding:"高赞评论喜欢萌宝与动物互动",evidenceRefs:[commentId]}],novelty:"在萌宝兽语中加入双向误解",adaptationPlan:"前三集建立能力、代价与家庭关系",productionRisks:["动物连续性"],scores:{demand:20,novelty:18,adaptation:20,producibility:17}
    }]}));
    else {
      const checksum=/draftChecksum=([a-f0-9]{64})/.exec(prompt)?.[1];
      assert.ok(checksum);
      await writeFile(outputPath,JSON.stringify({schema:"dramaflow-script-intelligence-review/v1",inputFingerprint:fingerprint,draftChecksum:checksum,decisions:[{candidateEvidenceId:candidateId,approve:true,checkedEvidenceRefs:[candidateId,rankId,commentId],reasons:["需求、评论对象与可拍性均有证据"],hardFailures:[]}]}));
    }
  }};
  const service = new ScriptIntelligenceService(database.db,{root:join(root,"intel"),runtime});
  t.after(async()=>{database.close();await rm(root,{recursive:true,force:true});});
  service.import([
    {kind:"ranking_entry",sourceName:"榜单",sourceUrl:"https://example.test/rank",observedAt,audience:"female",title:"榜单A",rank:2,tags:["萌宝","兽语"]},
    {kind:"comment",sourceName:"评论",sourceUrl:"https://example.test/comment",observedAt,audience:"female",title:"榜单A",content:"最喜欢宝宝和小狗互相护着",likes:300,sampleBasis:"热评前50"},
    {kind:"ip_candidate",sourceName:"IP库",sourceUrl:"https://example.test/ip",observedAt,audience:"female",title:"候选A",content:"可见简介",tags:["萌宝","兽语"],rightsState:"available_to_apply"},
  ]);
  const evidence=service.listEvidence(); candidateId=evidence.find(item=>item.kind==="ip_candidate").id; rankId=evidence.find(item=>item.kind==="ranking_entry").id; commentId=evidence.find(item=>item.kind==="comment").id;
  const run=service.startRun(); fingerprint=run.inputFingerprint;
  const terminal = await waitFor(()=>{const item=service.listRuns().find(item=>item.id===run.id);return item&&["completed","failed"].includes(item.status)?item:null;});
  assert.equal(terminal.status,"completed",terminal.error ?? "run did not complete");
  assert.deepEqual(SCRIPT_INTELLIGENCE_ROUTE,{model:"gpt-5.6-sol",reasoningEffort:"low",maxDailyRecommendations:2});
  const recommendations=service.recommendations(run.id);
  assert.equal(recommendations.length,1); assert.equal(recommendations[0].rightsState,"available_to_apply"); assert.equal(recommendations[0].selectedStatus,"pending");
  assert.equal(service.select(run.id,candidateId,"accepted","人工确认").selectedStatus,"accepted");
});
