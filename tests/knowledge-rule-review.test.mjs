import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, readFile, writeFile, rm, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RULE_REVIEW_VERSION, ruleIndependenceIssues, sealRuleReview, validateRuleReview, runRuleReview} from '../build-local/server/knowledge-rule-review.js';
import {KnowledgeLibraryService} from '../build-local/server/knowledge-library.js';
import {DramaDatabase} from '../build-local/server/database.js';
import {SERIES_EVIDENCE_REVIEW_VERSION} from '../build-local/server/series-evidence-quality.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const content = {problem:'主动解限后缺少代价', mechanism:'解除当前限制的行动使下一层反力获得追踪机会。', procedure:['建立限制','让解除动作暴露踪迹'], useWhen:['解限与隐蔽目标冲突'], avoidWhen:['代价与行动无关'], test:'撤去动作后代价是否仍出现', risks:['用巧合替代因果'], counterexample:'假设：任意行为都产生同一后果，机制不成立', tags:['代价'], medium:['short-cn'], level:'scene'};
const side = id => ({cardId:'card-'+id, version:1, caseId:'case-'+id, content, novelChecksum:hash('novel-'+id), videoChecksums:[hash('video-'+id)], evidence:['novel','screenplay'].map(kind=>({id:kind+'-'+id,sourceKind:kind,locator:kind+' loc',text:kind+' evidence '+id,checksum:hash(kind+' evidence '+id),sourceChecksum:hash(kind+id)}))});
const decision = (packet, overrides={}) => ({schema:RULE_REVIEW_VERSION,inputFingerprint:packet.inputFingerprint,independentSources:true,sameCausalMechanism:true,compatibleBoundaries:true,criticalCounterexample:false,checkedEvidenceRefs:[...packet.left.evidence,...packet.right.evidence].map(e=>e.id),reasons:['两个已审案例均由主动解限引出新的追踪反力，边界相符'],counterexamples:[],...overrides});

test('distinct case IDs do not prove independent novel and video sources', () => {
  const a=side('a'), b=side('b');
  assert.deepEqual(ruleIndependenceIssues(a,b),[]);
  assert.match(ruleIndependenceIssues(a,{...b,novelChecksum:a.novelChecksum}).join(''),/小说来源相同/);
  assert.match(ruleIndependenceIssues(a,{...b,videoChecksums:[...b.videoChecksums,...a.videoChecksums]}).join(''),/重叠/);
  assert.match(ruleIndependenceIssues(a,{...b,caseId:a.caseId}).join(''),/同一案例/);
  assert.match(ruleIndependenceIssues(a,{...b,evidence:b.evidence.slice(0,1)}).join(''),/双源/);
});

test('matching keys require independent semantic review and complete source references', () => {
  const p=sealRuleReview('same-key',side('a'),side('b'));
  assert.equal(validateRuleReview(decision(p),p).allowed,true);
  for (const change of [{independentSources:false},{sameCausalMechanism:false},{compatibleBoundaries:false},{criticalCounterexample:true}]) assert.equal(validateRuleReview(decision(p,change),p).allowed,false);
  assert.throws(()=>validateRuleReview(decision(p,{inputFingerprint:'stale'}),p),/版本不符/);
  assert.throws(()=>validateRuleReview(decision(p,{checkedEvidenceRefs:[p.left.evidence[0].id]}),p),/全部依据/);
  assert.throws(()=>validateRuleReview(decision(p,{counterexamples:[{status:'observed',finding:'声称已观察',evidenceRefs:[]}]}),p),/反例/);
  assert.throws(()=>sealRuleReview('same-key',{...side('a'),evidence:[{...side('a').evidence[0],text:'tampered'}]},side('b')),/校验和/);
});

test('rule review reuses only completed decisions; failed model output cannot self-publish', async t => {
  const root=await mkdtemp(join(tmpdir(),'dramaflow-rule-review-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const p=sealRuleReview('same-key',side('a'),side('b'));let calls=0;
  const runtime={async run({prompt,outputPath}){calls++;assert.match(prompt,/不调用百炼/);assert.match(prompt,/不创建子代理/);await writeFile(outputPath,JSON.stringify(decision(p)));if(calls===1)throw Error('interrupted');}};
  await assert.rejects(()=>runRuleReview(p,root,{runtime,log(){}}),/interrupted/);
  const result=await runRuleReview(p,root,{runtime,log(){}});assert.equal(result.allowed,true);assert.equal(calls,2);
  await runRuleReview(p,root,{runtime,log(){}});assert.equal(calls,2);
  const input=await readFile(join(result.root,'input.json'),'utf8');assert.deepEqual(JSON.parse(input),p);
  const decisionPath=join(result.root,'decision.json');const validDecision=await readFile(decisionPath,'utf8');
  await writeFile(decisionPath,JSON.stringify(decision(p,{sameCausalMechanism:false})));
  await assert.rejects(()=>runRuleReview(p,root,{runtime,log(){}}),/校验和/);assert.equal(calls,2);
  await writeFile(decisionPath,validDecision);
  await unlink(join(result.root,'decision.receipt.json'));
  const recovered=await runRuleReview(p,root,{runtime,log(){}});
  assert.equal(recovered.allowed,true);assert.equal(calls,2,'a crash between decision and receipt persistence must recover without another model request');
  await unlink(join(result.root,'decision.receipt.json'));await unlink(decisionPath);
  await runRuleReview(p,root,{runtime,log(){}});assert.equal(calls,2,'a completed attempt remains recoverable even if the canonical decision was never saved');
});

test('real database promotion requires source-independent version-bound receipts, feedback only ranks', async t => {
  const root=await mkdtemp(join(tmpdir(),'dramaflow-rule-db-'));const database=new DramaDatabase(join(root,'test.sqlite'));t.after(async()=>{database.close();await rm(root,{recursive:true,force:true});});
  const series=new Map();let calls=0;let approve=true;
  const service=Object.create(KnowledgeLibraryService.prototype);
  Object.assign(service,{database,root:join(root,'cases'),seriesLibrary:{get:id=>series.get(id)},ruleController:null,ruleSignature:'',rulePairsCache:[],stopped:false,
    learningRuntime:{async run({prompt,outputPath}){calls++;const p=JSON.parse(prompt.split('\n输入：')[1]);await writeFile(outputPath,JSON.stringify(decision(p,{sameCausalMechanism:approve})));}}});
  const score={evidence:24,causality:23,transferability:23,originality:24,total:94,hardFailures:[]};
  const addCase=async(id,novelText,videoHash)=>{
    const novelPath=join(root,id+'.txt');await writeFile(novelPath,'第1章 选择\n'+novelText+'\n');
    const novelBytes=await readFile(novelPath);const novel=database.upsertNovelLibraryItem({provider:'fanqie',sourceBookId:id,sourceUrl:'https://example.invalid/'+id,title:id,author:'fixture',coverUrl:null,summary:'',outputFiles:[novelPath],formats:['txt'],chapterCount:1,missingChapters:[],checksumByPath:{[novelPath]:hash(novelBytes)},componentVersion:'test'});
    const seriesId=randomUUID();series.set(seriesId,{id:seriesId,title:id,sourceUrl:null,rootPath:root,status:'available',episodeCount:1,totalDurationSeconds:90,episodes:[{episode:1,sha256:videoHash}]});
    // createCase references the persistent series registry foreign key.
    const stamp=new Date().toISOString();database.db.prepare("INSERT INTO series_library_items(id,title,root_path,episode_count,total_duration_seconds,total_bytes,status,episodes_json,created_at,updated_at) VALUES(?,?,?,1,90,1,'ready','[]',?,?)").run(seriesId,id,join(root,id),stamp,stamp);
    const item=service.createCase({novelLibraryItemId:novel.id,seriesLibraryItemId:seriesId,analysisAuthorized:true,globalMechanismAuthorized:true,rightsStatus:'user-provided-unverified'});
    await service.indexNovel(item.id);
    const n=database.db.prepare("SELECT id FROM knowledge_evidence_units WHERE case_id=? AND unit_kind='chapter'").get(item.id);
    const text='行动者：'+novelText;const path=join(root,id+'.md');await writeFile(path,text+'\n');const source=service.upsertDerivedSource(item.id,'screenplay',id,path,{episode:1});const e=randomUUID();
    database.db.prepare("INSERT INTO knowledge_evidence_units(id,case_id,source_id,source_kind,unit_kind,locator,episode_number,checksum,confidence,metadata_json,created_at) VALUES(?,?,?,'screenplay','line','EP001:L0001',1,?,1,?,?)").run(e,item.id,source.id,hash(text),JSON.stringify({reviewRequired:false,semanticReviewVersion:SERIES_EVIDENCE_REVIEW_VERSION}),stamp);
    service.upsertCard(item.id,'rescue-exposure',content,score,[n.id,e],'published');return service.listCards({caseId:item.id})[0];
  };
  const a=await addCase('a','开门救人后报警灯亮起。',hash('video-a'));
  await service.advanceRuleReviews();assert.equal(calls,0);assert.equal(service.getCard(a.id).maturity,'case_hypothesis');
  const b=await addCase('b','解开缆绳让同伴登船，巡逻艇沿浮标追来。',hash('video-b'));
  service.promoteCrossCaseRules();assert.equal(service.getCard(a.id).maturity,'case_hypothesis','a shared mechanism key alone is not a review');
  await service.advanceRuleReviews();assert.equal(calls,1);assert.equal(service.getCard(a.id).maturity,'cross_case_rule');assert.equal(service.getCard(b.id).supportingCaseIds.length,2);
  const approvedRow=database.db.prepare("SELECT id,decision_json FROM knowledge_rule_reviews WHERE status='completed'").get();
  database.db.prepare("UPDATE knowledge_rule_reviews SET decision_json=? WHERE id=?").run(JSON.stringify({...JSON.parse(approvedRow.decision_json),reasons:['被改写的结论']}),approvedRow.id);
  service.promoteCrossCaseRules();assert.equal(service.getCard(a.id).maturity,'case_hypothesis','database fields alone cannot impersonate the completed review');
  database.db.prepare("UPDATE knowledge_rule_reviews SET decision_json=? WHERE id=?").run(approvedRow.decision_json,approvedRow.id);
  service.promoteCrossCaseRules();assert.equal(service.getCard(a.id).maturity,'cross_case_rule');
  service.feedback(a.id,{outcome:'production_failed',notes:'未经独立核证的使用反馈'});await service.advanceRuleReviews();assert.equal(calls,1);assert.equal(service.getCard(a.id).maturity,'cross_case_rule');assert.equal(service.getCard(a.id).activeVersion,1);
  approve=false;service.upsertCard(a.caseId,a.mechanismKey,{...content,mechanism:'新版本改变了前提，须重新复核。'},score,a.evidenceRefs,'published');
  service.promoteCrossCaseRules();assert.equal(service.getCard(b.id).maturity,'case_hypothesis','old accepted receipt cannot support changed content');
  await service.advanceRuleReviews();assert.equal(calls,2);assert.equal(service.getCard(a.id).maturity,'case_hypothesis');assert.equal(service.listRuleReviews().length,2);
  service.reviewCard(a.id,'promote');assert.equal(service.getCard(a.id).manualMaturity,true);
  service.upsertCard(a.caseId,a.mechanismKey,{...content,mechanism:'第三版变化不能继承人工批准。'},score,a.evidenceRefs,'published');assert.equal(service.getCard(a.id).manualMaturity,false);
  const c=await addCase('c','解开水闸后救生通道暴露。',hash('video-b'));await service.advanceRuleReviews();
  assert.ok(service.listRuleReviews().some(review=>review.status==='blocked'&&review.error.includes('视频来源')));
  assert.equal(service.getCard(c.id).maturity,'case_hypothesis');
});
