import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractQuickEpisode, buildQuickExtractionPrompt } from "../build-local/server/series-quick-extraction.js";
import { seriesAnalysisArtifactPaths } from "../build-local/server/series-analysis-artifacts.js";
import { SeriesAnalysisCoordinator } from "../build-local/server/series-analysis.js";
import { DramaDatabase } from "../build-local/server/database.js";
import { originalApiError } from "../build-local/server/series-original-request.js";
import { updateLeleSettings, upgradeLelePromptRules } from "../build-local/server/lele-video-script.js";

const body = "1-1 客厅 [内] [日]\n△ 一名女子推开门，停在桌边，将手里的纸袋放在椅子上。门外脚步渐近，她回过头，指向桌上的信封。\n角色甲：东西已经放在这里了，你先看清楚里面的内容，我们再商量下一步怎么办。";
const settings = { baseUrl: "https://example.invalid/compatible-mode/v1", model: "qwen3.5-omni-flash", prompt: "按原视频时间顺序提取剧本", retryCount: 1, configured: true };
const sha = value => createHash("sha256").update(value).digest("hex");
async function fixture(t, count = 1) {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-two-tier-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = join(root, "source"), outputDir = join(root, "output");
  await mkdir(sourceDir); await mkdir(outputDir);
  const sourceVideo = join(sourceDir, "第1集.mp4"); await writeFile(sourceVideo, "video fixture");
  await writeFile(join(sourceDir, "第1集.srt"), "1\n00:00:01,000 --> 00:00:02,000\n第一句\n", "utf8");
  const calls = [], logs = [], prepared = [];
  const runtime = {
    async duration() { return count === 1 ? 176 : count * 300; },
    async prepare(options) {
      prepared.push(options);
      return Array.from({ length: count }, (_, i) => ({ path: sourceVideo, index: i + 1, count, temporary: false, startSeconds: i * 300, endSeconds: count === 1 ? 176 : (i + 1) * 300 }));
    },
    async request(_settings, _video, prompt) { calls.push(prompt); return body; },
    cleanup() {},
  };
  const values = { sourceVideo, outputDir, episode: 1, ffmpeg: "fixture", ffprobe: "fixture", settings: () => settings, run: async () => { throw new Error("unexpected process"); }, log: line => logs.push(line) };
  return { root, sourceDir, outputDir, sourceVideo, values, runtime, calls, logs, prepared };
}

test("quick extraction uses one video request and no audit, formatting or probe", async t => {
  const f = await fixture(t);
  const result = await extractQuickEpisode(f.values, f.runtime);
  assert.equal(f.calls.length, 1);
  assert.equal(f.prepared[0].maxDurationSeconds, 300);
  assert.equal(f.prepared[0].limitMb, 6);
  assert.equal(result.warning, null);
  const receipt = JSON.parse(await readFile(result.provenancePath, "utf8"));
  assert.equal(receipt.engine, "quick");
  assert.equal(receipt.model, "qwen3.5-omni-flash");
  assert.equal(receipt.evidenceValidated, false);
  assert.equal(receipt.identityAudit, false);
  assert.equal(receipt.formattingRequest, false);
  assert.deepEqual((await readdir(f.outputDir)).sort(), [".analysis", "第1集.txt"]);
  assert.doesNotMatch(f.calls[0], /跨集角色身份证据门控|后续独立审计步骤/);
});

test("quick retry reuses successful parts after a later part fails", async t => {
  const f = await fixture(t, 2);
  const original = f.runtime.request;
  let fail = true;
  f.runtime.request = async (...args) => {
    const text = await original(...args);
    if (args[2].includes("原视频第 2/2 段") && fail) throw new Error("provider fixture failure");
    return text;
  };
  await assert.rejects(extractQuickEpisode(f.values, f.runtime), /provider fixture failure/);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(await readdir(f.outputDir), [".analysis"]);
  fail = false;
  await extractQuickEpisode(f.values, f.runtime);
  assert.equal(f.calls.length, 3);
  assert.match(f.calls[2], /原视频第 2\/2 段/);
  assert.match(f.logs.join("\n"), /复用提取断点/);
});

test("existing TXT is reused without requesting settings, credentials or models", async t => {
  const f = await fixture(t);
  await writeFile(join(f.outputDir, "第1集.txt"), body);
  const result = await extractQuickEpisode({ ...f.values, settings: () => { throw new Error("credentials must not be accessed"); } }, f.runtime);
  assert.equal(result.reused, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.prepared.length, 0);
  assert.equal(await readFile(result.screenplayPath, "utf8"), body);
  assert.equal(JSON.parse(await readFile(result.provenancePath, "utf8")).sourceBindingVerified, false);
});

test("changed source hashes protect same-named output instead of overwriting or charging", async t => {
  const f = await fixture(t);
  const result = await extractQuickEpisode(f.values, f.runtime);
  const originalText = await readFile(result.screenplayPath, "utf8");
  await writeFile(f.sourceVideo, "different video");
  await assert.rejects(extractQuickEpisode(f.values, f.runtime), /源视频哈希已变化/);
  assert.equal(f.calls.length, 1);
  assert.equal(await readFile(result.screenplayPath, "utf8"), originalText);
});

test("formatting problems preserve text for review without a second model request", async t => {
  const f = await fixture(t);
  f.runtime.request = async (...args) => { f.calls.push(args); return "只有简短的候选正文，需要人工复核。"; };
  const result = await extractQuickEpisode(f.values, f.runtime);
  assert.equal(f.calls.length, 1);
  assert.match(result.warning, /未追加模型请求/);
  assert.match(await readFile(result.screenplayPath, "utf8"), /候选正文/);
});

test("only invalid media triggers one compatibility repair, never identity or formatting", async t => {
  const f = await fixture(t); let repairs = 0; const cleanup = [];
  f.runtime.normalize = async () => { repairs++; return "fixed.mp4"; };
  f.runtime.cleanup = parts => cleanup.push(...parts);
  f.runtime.request = async (config, video) => {
    f.calls.push({ config, video });
    if (video !== "fixed.mp4") throw originalApiError(400,"InvalidParameter","audio format is illegal");
    return body;
  };
  await extractQuickEpisode(f.values, f.runtime);
  assert.equal(repairs,1); assert.equal(f.calls.length,2); assert.equal(f.calls[1].config.retryCount,0);
  assert.ok(cleanup.some(p=>p.path==="fixed.mp4"&&p.temporary));
});

test("retry retains a candidate format warning without rechecking credentials or changing its receipt", async t => {
  const f = await fixture(t);
  f.runtime.request = async (...args) => { f.calls.push(args); return "只有简短的候选正文，需要人工复核。"; };
  const first = await extractQuickEpisode(f.values, f.runtime);
  const receipt = await readFile(first.provenancePath, "utf8");
  const text = await readFile(first.screenplayPath, "utf8");
  const second = await extractQuickEpisode({ ...f.values, settings: () => { throw new Error("must not access credentials"); } }, f.runtime);
  assert.equal(second.reused, true);
  assert.equal(second.warning, first.warning);
  assert.match(second.warning, /格式待复核/);
  assert.equal(f.calls.length, 1);
  assert.equal(await readFile(second.provenancePath, "utf8"), receipt);
  assert.equal(await readFile(second.screenplayPath, "utf8"), text);
});

test("a second incompatible media error stops, without recurring conversion or paid loops", async t => {
  const f = await fixture(t); let repairs=0, requests=0;
  f.runtime.normalize=async()=>{repairs++;return "fixed.mp4";};
  f.runtime.request=async()=>{requests++;throw originalApiError(400,"InvalidParameter","audio format is illegal");};
  await assert.rejects(extractQuickEpisode(f.values,f.runtime),/audio format/);
  assert.equal(repairs,1);assert.equal(requests,2);
});

test("cancel after a response saves its part but does not submit another part", async t => {
  const f = await fixture(t, 2);
  const controller = new AbortController(), original = f.runtime.request;
  f.runtime.request = async (...args) => { const text = await original(...args); controller.abort(); return text; };
  await assert.rejects(extractQuickEpisode({ ...f.values, signal: controller.signal }, f.runtime), /用户停止/);
  assert.equal(f.calls.length, 1);
  f.runtime.request = original;
  await extractQuickEpisode(f.values, f.runtime);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1], /原视频第 2\/2 段/);
});

test("Codex receives actual same-source candidate text, explicitly not evidence", async t => {
  const f = await fixture(t);
  const result = await extractQuickEpisode(f.values, f.runtime);
  const epDir = join(f.root, "evidence"); await mkdir(epDir);
  const coordinator = Object.create(SeriesAnalysisCoordinator.prototype);
  coordinator.log = () => {};
  const candidate = { id: "candidate", sourceDir: f.sourceDir, engine: "quick", status: "completed", episodes: [{ episode: 1, sourceVideo: f.sourceVideo, screenplayPath: result.screenplayPath, sha256: sha("video fixture") }] };
  coordinator.get = id => id === candidate.id ? candidate : null;
  const ep = { episode: 1, sourceVideo: f.sourceVideo, sha256: sha("video fixture") };
  assert.equal(coordinator.writeCandidateContext({ candidateJobId: candidate.id }, ep, epDir), true);
  const context = JSON.parse(await readFile(join(epDir, "candidate-script.json"), "utf8"));
  assert.equal(context.text.trim(), body);
  assert.equal(context.evidenceValidated, false);
  assert.equal(coordinator.writeCandidateContext({ candidateJobId: candidate.id }, { ...ep, sha256: sha("changed") }, epDir), false);
  assert.equal(JSON.parse(await readFile(join(epDir, "candidate-script.json"), "utf8")).text, "");
});

test("mode and candidate linkage persist; legacy starts downgrade to extraction only", async t => {
  const f = await fixture(t);
  const database = new DramaDatabase(join(f.root, "database.sqlite")); t.after(() => database.close());
  const coordinator = Object.create(SeriesAnalysisCoordinator.prototype);
  coordinator.database = database; coordinator.pump = async () => {};
  coordinator.capabilities = () => ({ ffmpeg: true, ffprobe: true, externalTranscriptRequired: true, codex: true, skills: { breakdown: true, screenplay: true }, lele: { configured: true, installed: false } });
  const base = { sourceDir: f.sourceDir, outputDir: f.outputDir, title: "fixture", episodeStart: 1, episodeEnd: 1, rightsConfirmed: true };
  const legacy = coordinator.start({ ...base, engine: "lele" });
  assert.equal(legacy.engine, "quick");
  database.db.prepare("UPDATE series_analysis_jobs SET status='completed' WHERE id=?").run(legacy.id);
  // Evidence mode is allowed with no Bailian key or original Windows component.
  coordinator.capabilities = () => ({ ffmpeg: true, ffprobe: true, externalTranscriptRequired: true, codex: true, skills: { breakdown: true, screenplay: true }, lele: { configured: false, installed: false } });
  const evidence = coordinator.start({ ...base, engine: "evidence", candidateJobId: legacy.id });
  assert.equal(evidence.engine, "evidence");
  assert.equal(coordinator.get(evidence.id).candidateJobId, legacy.id);
  database.db.prepare("UPDATE series_analysis_jobs SET status='failed' WHERE id=?").run(evidence.id);
  assert.equal(coordinator.retry(evidence.id).candidateJobId, legacy.id);
  assert.throws(() => coordinator.start({ ...base, engine: "quick", candidateJobId: legacy.id }), /只能用于资料库证据解析/);
});

test("quick coordinator runs two videos at a time and preserves ordered merged outputs", async t => {
  const f=await fixture(t);const coordinator=Object.create(SeriesAnalysisCoordinator.prototype);
  const job={id:"pool",engine:"quick",status:"queued",outputDir:f.outputDir,episodes:Array.from({length:4},(_,i)=>({episode:i+1,sourceVideo:join(f.sourceDir,`第${i+1}集.mp4`),status:"queued"}))};
  coordinator.get=()=>job;coordinator.log=()=>{};coordinator.update=(_id,patch)=>Object.assign(job,patch);
  let active=0,peak=0;
  coordinator.analyzeEpisode=async(_job,ep)=>{
    active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,10));
    ep.screenplayPath=join(f.outputDir,`第${ep.episode}集.txt`);await writeFile(ep.screenplayPath,`测试第${ep.episode}集`);ep.status="completed";active--;
  };
  await coordinator.runJob(job);
  assert.equal(peak,2);assert.equal(job.status,"completed");assert.equal(job.progressCurrent,4);
  const merged=await readFile(join(f.outputDir,"合并剧本.txt"),"utf8");
  assert.ok(merged.indexOf("测试第1集")<merged.indexOf("测试第4集"));
});

test("cancellation aborts all parallel uploads and local processes",()=>{
  const coordinator=Object.create(SeriesAnalysisCoordinator.prototype);let killed=0;
  const a=new AbortController(),b=new AbortController();coordinator.activeControllers=new Set([a,b]);
  coordinator.activeProcesses=new Set([{kill(){killed++;}},{kill(){killed++;}}]);
  coordinator.activeJobId="pool";coordinator.get=()=>({status:"analyzing"});coordinator.update=(_id,patch)=>patch;
  assert.equal(coordinator.cancel("pool").status,"cancelled");assert.ok(a.signal.aborted&&b.signal.aborted);assert.equal(killed,2);
});

test("source-directory loss stops the queue without marking unattempted episodes failed", async t => {
  const f = await fixture(t); const coordinator = Object.create(SeriesAnalysisCoordinator.prototype);
  const job = { id:"offline", engine:"evidence", sourceDir:f.sourceDir, outputDir:f.outputDir, status:"queued",
    episodes:Array.from({length:4},(_,i)=>({episode:i+1,status:"queued"})) };
  coordinator.get=()=>job; coordinator.log=()=>{}; coordinator.update=(_id,patch)=>Object.assign(job,patch);
  const attempted=[];
  coordinator.analyzeEpisode=async (_job,ep)=>{
    attempted.push(ep.episode);
    if(ep.episode===2){await rename(f.sourceDir,join(f.root,"offline-source"));throw new Error("source volume went away");}
    ep.status="completed";
  };
  await coordinator.runJob(job);
  assert.deepEqual(attempted,[1,2]); assert.equal(job.status,"interrupted");
  assert.deepEqual(job.episodes.map(ep=>ep.status),["completed","interrupted","interrupted","interrupted"]);
  assert.match(job.error,/离线/);
});

test("one missing episode does not stop a still-mounted source directory", async t => {
  const f = await fixture(t); const coordinator = Object.create(SeriesAnalysisCoordinator.prototype);
  const job = { id:"missing-one", engine:"quick", sourceDir:f.sourceDir, outputDir:f.outputDir, status:"queued",
    episodes:Array.from({length:3},(_,i)=>({episode:i+1,sourceVideo:join(f.sourceDir,`第${i+1}集.mp4`),status:"queued"})) };
  coordinator.get=()=>job; coordinator.log=()=>{}; coordinator.update=(_id,patch)=>Object.assign(job,patch);
  coordinator.analyzeEpisode=async (_job,ep)=>{
    if(ep.episode===2)throw new Error("ENOENT one video only");
    ep.screenplayPath=join(f.outputDir,`第${ep.episode}集.txt`);await writeFile(ep.screenplayPath,`正文${ep.episode}`);ep.status="completed";
  };
  await coordinator.runJob(job);
  assert.equal(job.status,"partial");assert.deepEqual(job.episodes.map(ep=>ep.status),["completed","failed","completed"]);
});

test("stopped job snapshots never appear active or revive after late phase callbacks", async t => {
  const f=await fixture(t);const database=new DramaDatabase(join(f.root,"stopped.sqlite"));t.after(()=>database.close());
  const timestamp=new Date().toISOString(),episodes=[{episode:1,status:"completed"},{episode:2,status:"analyzing"},{episode:3,status:"queued"}];
  database.db.prepare(`INSERT INTO series_analysis_jobs(id,engine,source_dir,output_dir,title,episode_start,episode_end,transcript_root,rights_confirmed,status,episodes_json,created_at,updated_at)
    VALUES('stopped','evidence',?,?, 'test',1,3,'fixture',1,'cancelled',?,?,?)`).run(f.sourceDir,f.outputDir,JSON.stringify(episodes),timestamp,timestamp);
  const coordinator=Object.create(SeriesAnalysisCoordinator.prototype);coordinator.database=database;
  assert.deepEqual(coordinator.get("stopped").episodes.map(ep=>ep.status),["completed","cancelled","cancelled"]);
  assert.equal(JSON.parse(database.db.prepare("SELECT episodes_json FROM series_analysis_jobs WHERE id='stopped'").get().episodes_json)[1].status,"analyzing","read-only normalization preserves the historical snapshot");
  coordinator.update("stopped",{status:"analyzing",episodes});
  assert.equal(coordinator.get("stopped").status,"cancelled");
  assert.deepEqual(coordinator.get("stopped").episodes.map(ep=>ep.status),["completed","cancelled","cancelled"]);
});

test("partial settings updates preserve endpoint, precision rules and retry choice",async t=>{
  const f=await fixture(t);const database=new DramaDatabase(join(f.root,"settings.sqlite"));t.after(()=>database.close());
  database.setSetting("leleBailianBaseUrl","https://dashscope.aliyuncs.com/compatible-mode/v1");
  database.setSetting("lelePromptProfile","custom");
  database.setSetting("leleVideoScriptPrompt","用户已确认的逐句提取精度规则，不要自动重置。");database.setSetting("leleRetryCount",2);
  const result=updateLeleSettings(database,{});
  assert.equal(result.prompt,upgradeLelePromptRules("用户已确认的逐句提取精度规则，不要自动重置。"));assert.equal(result.retryCount,2);
});

test("coordinator has no identity/formatting API path and evidence has no implicit Bailian fallback", async () => {
  const coordinator = await readFile(new URL("../server/series-analysis.ts", import.meta.url), "utf8");
  const quick = await readFile(new URL("../server/series-quick-extraction.ts", import.meta.url), "utf8");
  const app = await readFile(new URL("../server/app.ts", import.meta.url), "utf8");
  assert.doesNotMatch(coordinator, /requestLeleIdentityAudit|requestLeleScriptFormatting|analyzeLeleEpisode/);
  assert.doesNotMatch(quick, /requestLeleIdentityAudit|requestLeleScriptFormatting|testLeleVideoConnection/);
  assert.match(coordinator, /不调用百炼/);
  assert.match(app, /engine:z.enum\(\["quick","lele","evidence"\]\).default\("quick"\)/);
  assert.equal(buildQuickExtractionPrompt(settings, "第1集.mp4", 1, { index: 1, count: 1, startSeconds: 0, endSeconds: 90 }), "按原视频时间顺序提取剧本\n\n视频文件名：第1集");
});
