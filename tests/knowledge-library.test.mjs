import { mkdirSync as ensureFixtureDirectory } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DramaDatabase } from "../build-local/server/database.js";
import { SeriesLibraryService } from "../build-local/server/series-library.js";
import { KnowledgeLibraryService, originalityFailures } from "../build-local/server/knowledge-library.js";
import { assertKnowledgeContextAvailable, KNOWLEDGE_CONTEXT_STAGES } from "../build-local/server/knowledge-project-context.js";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

test("offline evidence waits without retry calls and resumes the correct phase when mounted", async t => {
  const root=await mkdtemp(join(tmpdir(),"dramaflow-offline-resume-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const sourceDir=join(root,"not-mounted"),run={id:"run",caseId:"case",status:"parsing",stage:"evidence_parse",linkedSeriesAnalysisJobId:"old-job"};
  const analysis={id:"old-job",sourceDir,engine:"evidence",status:"interrupted",progressCurrent:2,progressTotal:80};
  let retries=0;const logs=[];const service=Object.create(KnowledgeLibraryService.prototype);
  service.seriesAnalysis={get:()=>analysis,retry:()=>{retries++;return {id:"resumed-job"};}};
  service.updateRun=(_id,patch)=>Object.assign(run,patch);service.log=(_id,text)=>logs.push(text);
  await service.advance({...run});await service.advance({...run});
  assert.equal(run.status,"parsing");assert.equal(run.stage,"source_offline");assert.equal(retries,0);assert.equal(logs.length,1);assert.match(run.error,/离线/);
  await mkdir(sourceDir);await service.advance({...run});
  assert.equal(retries,1);assert.equal(run.linkedSeriesAnalysisJobId,"resumed-job");assert.equal(run.stage,"evidence_parse");assert.equal(run.error,null);
});

test("series library and knowledge case persist source hashes and revoke fulltext cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-knowledge-"));
  const ffprobe = join(root, "ffprobe");
  await writeFile(ffprobe, "#!/bin/sh\nprintf '81.5\\n'\n", "utf8");
  await chmod(ffprobe, 0o755);
  const previousFfprobe = process.env.DRAMAFLOW_FFPROBE;
  process.env.DRAMAFLOW_FFPROBE = ffprobe;

  const videoRoot = join(root, "测试短剧");
  await mkdir(videoRoot);
  await writeFile(join(videoRoot, "第1集.mp4"), "video-one", "utf8");
  await writeFile(join(videoRoot, "第2集.mp4"), "video-two", "utf8");
  const novelPath = join(root, "测试小说.txt");
  const novelText = [
    "第1章 系统激活",
    "系统奖励会在人物做出选择后增加身份暴露的代价。",
    "----------------------------------------",
    "第1章 对手试探",
    "对手拿着证据审问，人物必须在关系与任务之间选择。",
    "----------------------------------------",
    "第3章 承诺回收",
    "先前的选择改变了关系状态，也让新的危机进入现场。",
    "----------------------------------------",
  ].join("\n");
  await writeFile(novelPath, novelText, "utf8");

  const databasePath = join(root, "knowledge.sqlite");
  const database = new DramaDatabase(databasePath);
  const novel = database.upsertNovelLibraryItem({
    provider: "fanqie", sourceBookId: "fixture-knowledge", sourceUrl: "https://example.invalid/book",
    title: "测试小说", author: "测试作者", coverUrl: null, summary: "", outputFiles: [novelPath], formats: ["txt"],
    chapterCount: 3, missingChapters: [], checksumByPath: { [novelPath]: sha256(novelText) }, componentVersion: "test",
  });
  const seriesLibrary = new SeriesLibraryService(database);
  const series = await seriesLibrary.scan(videoRoot);
  const analysisJobs = new Map();
  const startedEngines = [];
  const analysisStub = {
    list() { return [...analysisJobs.values()]; },
    cancel() {}, retry() { return null; }, get(id) { return analysisJobs.get(id) ?? null; },
    start(options) {
      const id = randomUUID();
      const job = { id, engine: options.engine, sourceDir: options.sourceDir, outputDir: options.outputDir, candidateJobId: options.candidateJobId ?? null, status: "analyzing", progressCurrent: 0,
        progressTotal: options.episodeEnd - options.episodeStart + 1, episodes: [], outputFiles: [], error: null };
      const timestamp = new Date().toISOString();
      database.db.prepare(`INSERT INTO series_analysis_jobs(id,engine,source_dir,output_dir,title,episode_start,episode_end,transcript_root,rights_confirmed,status,progress_total,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,1,'analyzing',?,?,?)`).run(id, options.engine, options.sourceDir, options.outputDir, options.title, options.episodeStart, options.episodeEnd, options.transcriptRoot ?? options.sourceDir, job.progressTotal, timestamp, timestamp);
      analysisJobs.set(id, job); startedEngines.push(options.engine); return job;
    },
  };
  const knowledge = new KnowledgeLibraryService(database, seriesLibrary, analysisStub);
  knowledge.root = join(root, "cases");

  t.after(async () => {
    knowledge.stop();
    try { database.close(); } catch {}
    if (previousFfprobe === undefined) delete process.env.DRAMAFLOW_FFPROBE;
    else process.env.DRAMAFLOW_FFPROBE = previousFfprobe;
    await rm(root, { recursive: true, force: true });
  });

  assert.equal(series.episodeCount, 2);
  assert.equal(series.totalDurationSeconds, 163);
  assert.equal(series.episodes[0].sha256, sha256("video-one"));
  await writeFile(join(videoRoot, "第1集.mp4"), "video-ONE");
  const rescanned = await seriesLibrary.scan(videoRoot);
  assert.equal(rescanned.id, series.id);
  assert.equal(rescanned.episodes[0].size, series.episodes[0].size);
  assert.equal(rescanned.episodes[0].sha256, sha256("video-ONE"), "equal file size cannot reuse an outdated source hash");
  await writeFile(join(videoRoot, "第1集.mp4"), "video-one");
  await seriesLibrary.scan(videoRoot);

  const item = knowledge.createCase({
    novelLibraryItemId: novel.id, seriesLibraryItemId: series.id, rightsStatus: "user-provided-unverified",
    analysisAuthorized: true, fullTextAuthorized: false, globalMechanismAuthorized: true,
  });
  assert.equal(item.metrics.novelChapters, 3);
  assert.equal(knowledge.listSources(item.id).length, 2);
  const indexedEpisode = {episode:99};
  for (const [kind, field] of [["screenplay", "screenplayPath"], ["breakdown", "breakdownPath"], ["provenance", "provenancePath"], ["transcript", "transcriptPath"]]) {
    const path = join(root, kind + "-checkpoint.txt");
    await writeFile(path, kind + " checkpoint"); indexedEpisode[field] = path;
    assert.equal(knowledge.analysisEpisodeIndexed(item.id, indexedEpisode), false);
    knowledge.insertArtifact(item.id, null, kind, kind, path, {episode:99});
  }
  assert.equal(knowledge.analysisEpisodeIndexed(item.id, indexedEpisode), false, "artifact hashes alone do not establish the matching evidence-index edition");
  const checkpointSource=knowledge.upsertDerivedSource(item.id,"screenplay","checkpoint",indexedEpisode.screenplayPath,{episode:99,evidenceVersion:knowledge.episodeEvidenceVersion(indexedEpisode)});
  assert.equal(knowledge.analysisEpisodeIndexed(item.id, indexedEpisode), true);
  database.db.prepare("DELETE FROM knowledge_artifacts WHERE case_id=? AND kind='provenance'").run(item.id);
  assert.equal(knowledge.analysisEpisodeIndexed(item.id, indexedEpisode), false, "a saved screenplay alone cannot hide missing evidence registration");
  database.db.prepare("DELETE FROM knowledge_artifacts WHERE case_id=? AND json_extract(metadata_json,'$.episode')=99").run(item.id);
  database.db.prepare("DELETE FROM knowledge_sources WHERE id=?").run(checkpointSource.id);
  assert.throws(()=>knowledge.startRun(item.id,"full"),/试跑尚未通过当前证据门禁/);
  assert.equal(startedEngines.length,0,"full API must not bypass the canary gate or initiate paid video extraction");
  knowledge.refreshCaseMetrics(item.id);
  assert.equal(knowledge.getCase(item.id).metrics.unresolvedEpisodes, 2, "unprocessed episodes must not disappear from pending semantic review");

  const artifactPath = join(root, "case-structure.json");
  await writeFile(artifactPath, '{"version":1}');
  knowledge.insertArtifact(item.id, null, "case_structure", "版本1", artifactPath);
  const firstArtifact = knowledge.listArtifacts(item.id)[0];
  await writeFile(artifactPath, '{"version":2}');
  knowledge.insertArtifact(item.id, null, "case_structure", "版本2", artifactPath);
  assert.equal(await readFile(firstArtifact.path, "utf8"), '{"version":1}', "artifact version must remain readable after working-file edits");
  assert.equal(knowledge.listArtifacts(item.id).length, 2);
  assert.equal(knowledge.artifactForOpen(item.id, firstArtifact.id).path, await realpath(firstArtifact.path));
  assert.throws(() => knowledge.artifactForOpen("other-case", firstArtifact.id), /尚未授权/);
  assert.throws(() => knowledge.artifactForOpen(item.id, "other-artifact"), /不存在/);
  await writeFile(firstArtifact.path, '{"tampered":true}');
  assert.throws(() => knowledge.artifactForOpen(item.id, firstArtifact.id), /已变化/);
  await unlink(firstArtifact.path);
  await symlink(artifactPath, firstArtifact.path);
  assert.throws(() => knowledge.artifactForOpen(item.id, firstArtifact.id), /本案例登记/);
  await unlink(firstArtifact.path);
  await writeFile(firstArtifact.path, '{"version":1}');

  const screenplayPath = join(root, "还原剧本.md");
  const lineText = "行动者：现在收紧警戒线。";
  await writeFile(screenplayPath, "# 第一集\n\n### 1-1 日 内 入口\n\n" + lineText + "\n");
  const derived = knowledge.upsertDerivedSource(item.id, "screenplay", "第一集还原稿", screenplayPath, { episode: 1 });
  assert.notEqual(derived.localPath, screenplayPath);
  assert.equal(knowledge.upsertDerivedSource(item.id, "screenplay", "第一集还原稿", screenplayPath, { episode: 1 }).id, derived.id);
  await writeFile(screenplayPath, "# 外部修改的工作稿\n新内容不能冒充旧版\n");
  assert.match(await readFile(derived.localPath, "utf8"), /现在收紧警戒线/);
  const evidenceId = randomUUID();
  database.db.prepare(`INSERT INTO knowledge_evidence_units(id,case_id,source_id,source_kind,unit_kind,locator,episode_number,checksum,confidence,metadata_json,created_at)
    VALUES(?,?,?,'screenplay','line','EP001:L0042',1,?,0.9,'{}',?)`).run(evidenceId, item.id, derived.id, sha256(lineText), new Date().toISOString());

  await knowledge.setFullTextAuthorization(item.id, true);
  const reauthorized = database.db.prepare("SELECT unit_id,locator,content FROM knowledge_fulltext_fts WHERE source_id=?").all(derived.id);
  assert.equal(reauthorized.length, 1, "reauthorization indexes registered evidence, not headings and invented line IDs");
  assert.deepEqual({ ...reauthorized[0] }, { unit_id: evidenceId, locator: "EP001:L0042", content: lineText });
  assert.equal(database.db.prepare("SELECT COUNT(*) count FROM knowledge_evidence_units WHERE case_id=? AND source_kind='novel' AND unit_kind='chapter'").get(item.id).count, 3);
  assert.equal(database.db.prepare("SELECT COUNT(*) count FROM knowledge_evidence_units WHERE case_id=? AND source_kind='novel' AND unit_kind='beat'").get(item.id).count, 3);
  assert.equal(database.db.prepare("SELECT json_extract(metadata_json,'$.numberingRepaired') repaired FROM knowledge_evidence_units WHERE case_id=? AND chapter_number=2").get(item.id).repaired, 1);
  const matches = await knowledge.search("系统奖励", "fulltext", { caseId: item.id });
  assert.ok(matches.length >= 1);
  assert.match(matches[0].evidencePointer, /第1章/);
  const chapterIds=()=>database.db.prepare("SELECT id FROM knowledge_evidence_units WHERE case_id=? AND unit_kind='chapter' ORDER BY chapter_number").all(item.id).map(row=>row.id);
  const initialChapterIds=chapterIds();
  assert.equal(knowledge.evidencePreview(item.id, evidenceId).excerpt, lineText);
  assert.equal(knowledge.evidencePreview(item.id, evidenceId).locator, "EP001:L0042");
  assert.match(knowledge.evidencePreview(item.id, initialChapterIds[0]).excerpt, /系统奖励/);
  assert.doesNotMatch(JSON.stringify(knowledge.evidencePreview(item.id, evidenceId)), /localPath|\/Users\/|\/Volumes\//);
  assert.throws(() => knowledge.evidencePreview(item.id, randomUUID()), /不存在/);

  const cardId = randomUUID();
  const score = { evidence: 22, causality: 22, transferability: 22, originality: 24, total: 90, hardFailures: [] };
  const safeCard = { problem: "测试问题", mechanism: "测试机制", procedure: ["执行"], useWhen: ["适用"], avoidWhen: ["禁用"],
    test: "可证伪", risks: ["失败模式"], counterexample: "反例", tags: ["测试"], medium: ["short-cn"], level: "episode" };
  knowledge.upsertCard(item.id,"immutable-evidence-fixture",safeCard,score,[initialChapterIds[0]],"published");
  const versionedCard=knowledge.listCards({caseId:item.id}).find(card=>card.mechanismKey==="immutable-evidence-fixture");
  knowledge.upsertCard(item.id,"immutable-evidence-fixture",safeCard,score,[initialChapterIds[1]],"published");
  assert.equal(knowledge.getCard(versionedCard.id).activeVersion,2,"changed evidence requires a new immutable version");
  assert.deepEqual(JSON.parse(database.db.prepare("SELECT evidence_refs_json FROM knowledge_card_versions WHERE card_id=? AND version=1").get(versionedCard.id).evidence_refs_json),[initialChapterIds[0]]);
  knowledge.reviewCard(versionedCard.id,"suspend");
  knowledge.upsertCard(item.id,"immutable-evidence-fixture",safeCard,score,[initialChapterIds[1]],"published");
  assert.equal(knowledge.getCard(versionedCard.id).activeVersion,2);
  assert.equal(knowledge.getCard(versionedCard.id).status,"suspended","reruns cannot silently reactivate a suspended card");
  knowledge.upsertCard(item.id,"immutable-evidence-fixture",safeCard,score,[initialChapterIds[2]],"published");
  assert.equal(knowledge.getCard(versionedCard.id).activeVersion,3);
  assert.equal(knowledge.getCard(versionedCard.id).status,"suspended");
  const project = database.createProject("机制引用测试", join(root, "reference-project"));
  ensureFixtureDirectory(project.rootPath, { recursive: true });
  const originalProject = JSON.stringify(database.getProject(project.id));
  knowledge.reviewCard(versionedCard.id, "publish");
  knowledge.embed = async () => { throw new Error("test: local vector cache unavailable"); };
  database.db.prepare("UPDATE knowledge_cards SET rank_weight=3 WHERE id=?").run(versionedCard.id);
  assert.deepEqual(await knowledge.search("quasar-neutrino", "mechanism"), [], "quality and feedback cannot create relevance");
  const filtered = await knowledge.search("测试问题", "mechanism", { genre: "测试", level: "episode", maturity: "case_hypothesis", caseId: item.id });
  assert.equal(filtered.length, 1);
  assert.deepEqual(filtered[0].metadata.procedure, safeCard.procedure);
  assert.equal(filtered[0].metadata.counterexample, safeCard.counterexample);
  assert.equal(filtered[0].metadata.evidence[0].id, initialChapterIds[2]);
  assert.match(filtered[0].evidencePointer, /第3章/);
  for (const filter of [{ genre: "不相关" }, { level: "season" }, { maturity: "cross_case_rule" }, { caseId: randomUUID() }]) {
    assert.deepEqual(await knowledge.search("测试问题", "mechanism", filter), []);
  }
  knowledge.bindCardToProject(versionedCard.id, project.id);
  const selectedV3 = knowledge.projectContext(project.id);
  assert.equal(selectedV3.items[0].version, 3);
  assert.ok(selectedV3.prompt.includes(safeCard.mechanism));
  assert.ok(selectedV3.prompt.includes(safeCard.test));
  assert.doesNotMatch(JSON.stringify(selectedV3), /\/Volumes\/|\/Users\/|file:\/\//);
  assert.equal(JSON.stringify(database.getProject(project.id)), originalProject, "binding must not overwrite project canon, dialogue, or settings");
  assert.doesNotThrow(() => assertKnowledgeContextAvailable(database, project.id, selectedV3));
  knowledge.upsertCard(item.id, "immutable-evidence-fixture", { ...safeCard, mechanism: "修订后的机制正文" }, score, [initialChapterIds[2]], "published");
  assert.equal(knowledge.projectContext(project.id).items[0].version, 3, "a new card version must not silently replace a project selection");
  knowledge.bindCardToProject(versionedCard.id, project.id);
  const selectedV4 = knowledge.projectContext(project.id);
  assert.equal(selectedV4.items[0].version, 4);
  assert.throws(() => assertKnowledgeContextAvailable(database, project.id, selectedV3), /绑定或版本已变化/);
  const savedBinding = database.db.prepare("SELECT content_snapshot_json FROM knowledge_case_project_bindings WHERE card_id=? AND project_id=?").get(versionedCard.id, project.id).content_snapshot_json;
  database.db.prepare("UPDATE knowledge_case_project_bindings SET content_snapshot_json='{}' WHERE card_id=? AND project_id=?").run(versionedCard.id, project.id);
  assert.equal(knowledge.projectContext(project.id).bindings[0].status, "paused");
  database.db.prepare("UPDATE knowledge_case_project_bindings SET content_snapshot_json=? WHERE card_id=? AND project_id=?").run(savedBinding, versionedCard.id, project.id);
  const feedbackVersion = knowledge.getCard(versionedCard.id).activeVersion;
  knowledge.feedback(versionedCard.id, { projectId: project.id, outcome: "adopted_after_revision" });
  assert.equal(knowledge.listFeedback(versionedCard.id)[0].outcome, "adopted_after_revision");
  assert.equal(knowledge.listFeedback(versionedCard.id)[0].projectId, project.id);
  assert.equal(knowledge.getCard(versionedCard.id).activeVersion, feedbackVersion);
  assert.deepEqual(knowledge.projectContext(project.id).items, selectedV4.items, "feedback changes ordering only, not bound content");
  knowledge.upsertCard(item.id, "unsafe-publication-fixture", safeCard, { ...score, hardFailures: ["包含来源原句"] }, [], "review");
  const unsafe = knowledge.listCards({ caseId: item.id }).find(card => card.mechanismKey === "unsafe-publication-fixture");
  assert.throws(() => knowledge.reviewCard(unsafe.id, "publish"), /硬门失败/);
  const timestamp = new Date().toISOString();
  database.db.prepare(`INSERT INTO knowledge_cards(id,case_id,mechanism_key,status,maturity,active_version,supporting_case_ids_json,content_json,score_json,evidence_refs_json,created_at,updated_at)
    VALUES(?,?,?,'review','case_hypothesis',1,?,?,?,?,?,?)`).run(cardId, item.id, "manual-promotion-fixture", JSON.stringify([item.id]), JSON.stringify(safeCard), JSON.stringify(score), "[]", timestamp, timestamp);
  const promoted = knowledge.reviewCard(cardId, "promote");
  assert.equal(promoted.maturity, "cross_case_rule");
  assert.equal(promoted.manualMaturity, true);
  knowledge.feedback(cardId, { outcome: "production_failed", notes: "反例回灌" });
  assert.equal(knowledge.getCard(cardId).maturity, "cross_case_rule");

  await knowledge.indexNovel(item.id);
  assert.deepEqual(chapterIds(),initialChapterIds,"reindexing unchanged chapters must not invalidate alignment/card evidence coordinates");
  const run = knowledge.startRun(item.id, "canary");
  await knowledge.advance(run);
  const candidateRun = knowledge.getRun(run.id);
  assert.equal(candidateRun.stage, "candidate_parse", candidateRun.error ?? candidateRun.log);
  assert.equal(analysisJobs.get(candidateRun.linkedSeriesAnalysisJobId).outputDir, videoRoot, "quick TXT deliverables belong beside the source videos");
  analysisJobs.get(candidateRun.linkedSeriesAnalysisJobId).status = "completed";
  const priorCandidate=analysisJobs.get(candidateRun.linkedSeriesAnalysisJobId);
  for(const episode of series.episodes){
    const screenplayPath=join(root,`候选第${episode.episode}集.txt`);await writeFile(screenplayPath,"已经提取的未核证候选稿");
    priorCandidate.episodes.push({episode:episode.episode,sha256:episode.sha256,screenplayPath});
  }
  await knowledge.advance(candidateRun);
  const evidenceRun = knowledge.getRun(run.id);
  assert.equal(evidenceRun.stage, "evidence_parse");
  assert.notEqual(analysisJobs.get(evidenceRun.linkedSeriesAnalysisJobId).outputDir, videoRoot, "structured evidence stays in the private library directory");
  assert.deepEqual(startedEngines, ["quick", "evidence"]);
  assert.equal(analysisJobs.get(evidenceRun.linkedSeriesAnalysisJobId).candidateJobId, candidateRun.linkedSeriesAnalysisJobId);
  knowledge.cancelRun(run.id);
  const resumed=knowledge.startRun(item.id,"canary");await knowledge.advance(resumed);
  assert.equal(knowledge.getRun(resumed.id).linkedSeriesAnalysisJobId,priorCandidate.id);
  assert.deepEqual(startedEngines,["quick","evidence"],"same-source candidates must not create another paid extraction");
  priorCandidate.episodes=[];
  await knowledge.advance(knowledge.getRun(resumed.id));
  assert.equal(knowledge.getRun(resumed.id).status,"failed");
  assert.match(knowledge.getRun(resumed.id).error,/缺少候选稿/);
  assert.deepEqual(startedEngines,["quick","evidence"],"missing Bailian text must not silently switch to Codex extraction");

  await knowledge.setFullTextAuthorization(item.id, false);
  assert.throws(() => knowledge.evidencePreview(item.id, evidenceId), /全文授权/);
  assert.deepEqual(await knowledge.search("系统奖励", "fulltext", { caseId: item.id }), []);
  assert.equal(knowledge.projectContext(project.id).items.length, 0);
  assert.throws(() => knowledge.reviewCard(versionedCard.id, "publish"), /须重新授权/);
  assert.throws(() => assertKnowledgeContextAvailable(database, project.id, selectedV4), /授权、绑定或版本已变化/);
  knowledge.reviewCard(cardId, "suspend");
  await knowledge.setFullTextAuthorization(item.id, true);
  assert.equal(knowledge.getCard(versionedCard.id).status, "review", "reauthorization requires review instead of silently reactivating references");
  assert.equal(knowledge.getCard(cardId).status, "suspended", "manual suspension survives an unrelated fulltext authorization change");
  knowledge.reviewCard(versionedCard.id, "publish");
  assert.equal(knowledge.projectContext(project.id).items[0].version, 4);
  knowledge.unbindCardFromProject(versionedCard.id, project.id);
  assert.equal(knowledge.projectContext(project.id).bindings.length, 0);
  assert.ok(knowledge.getCard(versionedCard.id), "removing a project reference must preserve the library card");
  assert.equal(database.listWritingRuns(project.id).length, 0, "selection and feedback must not auto-start production");
  assert.equal(KNOWLEDGE_CONTEXT_STAGES.has("story_bible"), false);
  assert.equal(KNOWLEDGE_CONTEXT_STAGES.has("source_index"), false);
  assert.equal(KNOWLEDGE_CONTEXT_STAGES.has("shot_breakdown"), false);
  assert.equal(KNOWLEDGE_CONTEXT_STAGES.has("single_episode_write"), true);
  const weakScore = {evidence:18,causality:17,transferability:16,originality:18,total:69,hardFailures:[]};
  knowledge.upsertCard(item.id, "rollback-fixture", safeCard, weakScore, [initialChapterIds[0]], "candidate");
  const rollbackCard = knowledge.listCards({caseId:item.id}).find(card=>card.mechanismKey==="rollback-fixture");
  knowledge.upsertCard(item.id, "rollback-fixture", safeCard, score, [initialChapterIds[1]], "published");
  knowledge.reviewCard(rollbackCard.id, "promote");
  assert.throws(()=>knowledge.rollbackCard(rollbackCard.id, 1, 1), /当前版本已变化/);
  assert.equal(knowledge.getCard(rollbackCard.id).activeVersion, 2, "stale rollback selection cannot create a version");
  const rolled = knowledge.rollbackCard(rollbackCard.id, 1);
  assert.equal(rolled.activeVersion, 3);
  assert.equal(rolled.status, "candidate", "the old low-score version cannot inherit current publication");
  assert.equal(rolled.manualMaturity, false);
  assert.equal(rolled.maturity, "case_hypothesis");
  assert.deepEqual(rolled.supportingCaseIds, [item.id]);
  assert.deepEqual(rolled.evidenceRefs, [initialChapterIds[0]]);
  assert.deepEqual(JSON.parse(database.db.prepare("SELECT score_json FROM knowledge_card_versions WHERE card_id=? AND version=2").get(rollbackCard.id).score_json), score);
  knowledge.reviewCard(rollbackCard.id, "suspend");
  const suspendedRollback = knowledge.rollbackCard(rollbackCard.id, 2);
  assert.equal(suspendedRollback.status, "suspended");
  assert.equal(suspendedRollback.suspensionReason, "manual", "rollback must not lift a manual suspension");
  database.close();
  const reopened = new DramaDatabase(databasePath);
  assert.equal(reopened.db.prepare("SELECT COUNT(*) count FROM knowledge_cases").get().count, 1);
  assert.equal(reopened.db.prepare("SELECT COUNT(*) count FROM series_library_items").get().count, 1);
  reopened.close();
});

test("anonymous card hard gates reject private names and long source overlap", () => {
  const safe = {
    problem: "奖励机制没有制造选择压力", mechanism: "让资源收益同时增加关系或行动代价",
    procedure: ["建立真实目标", "让收益带来新风险"], useWhen: ["系统流"], avoidWhen: ["无代价循环"],
    test: "删掉界面文字后仍能看懂选择和后果", risks: ["能力膨胀"], counterexample: "选择不同但收益相同",
    tags: ["系统流"], medium: ["short-cn"], level: "series",
  };
  assert.deepEqual(originalityFailures(safe, ["金佛"], "来源文本与安全卡没有长串相同内容"), []);
  assert.ok(originalityFailures({ ...safe, mechanism: "金佛通过奖励改变处境" }, ["金佛"], "").some((item) => item.includes("专名")));
  assert.ok(originalityFailures({ ...safe, tags: ["金佛"] }, ["金佛"], "").some((item) => item.includes("专名")),"public tags must not leak source names");
  assert.ok(originalityFailures({ ...safe, level: "金佛" }, ["金佛"], "").some((item) => item.includes("专名")));
  assert.ok(originalityFailures({ ...safe, mechanism: "系统奖励会在人物做出选择后增加身份暴露的代价" }, [], "系统奖励会在人物做出选择后增加身份暴露的代价").some((item) => item.includes("超过12字")));
});

test("private voice samples exclude unresolved dialogue and learning no longer publishes template matches",async()=>{
  const root=await mkdtemp(join(tmpdir(),"dramaflow-voice-evidence-"));const path=join(root,"provenance.json");
  await writeFile(path,JSON.stringify({lines:[
    {line:"L0001",text:"角色甲：可靠样本",kind:"dialogue",confidence:.9,evidence:["cue:1"]},
    {line:"L0002",text:"角色乙：未定声源",kind:"dialogue",confidence:.9,evidence:["cue:2"],reviewRequired:true},
    {line:"L0003",text:"角色丙：弱证据",kind:"dialogue",confidence:.5,evidence:["cue:3"]},
  ]}));
  const library=Object.create(KnowledgeLibraryService.prototype);
  assert.deepEqual(library.verifiedDialogueLines({status:"completed",provenancePath:path}).map(line=>line.line),["L0001"]);
  assert.deepEqual(library.verifiedDialogueLines({status:"failed",provenancePath:path}),[]);
  const source=await readFile(new URL("../server/knowledge-library.ts",import.meta.url),"utf8");
  assert.doesNotMatch(source,/CARD_TEMPLATES/);
  assert.match(source,/await runKnowledgeLearning/);
  assert.match(source,/card\.score, card\.evidenceRefs, card\.status/);
});

test("web UI keeps one first-level screenplay library and nests source downloads before pairing", async () => {
  const [page, component] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/script-knowledge-workbench.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(page, /剧本资料库/);
  assert.match(page, /setActiveSurface\("knowledge"\)/);
  assert.doesNotMatch(page, /setActiveSurface\("downloads"\)/);
  assert.match(page, /renderSources=/);
  assert.match(page, /配成案例/);
  for (const label of ["素材中心", "总览与配对", "下载与解析", "案例库", "机制检索", "类型矩阵", "审核与版本", "用于当前项目"]) assert.match(component, new RegExp(label));
});
