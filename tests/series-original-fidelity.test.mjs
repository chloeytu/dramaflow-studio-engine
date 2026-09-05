import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORIGINAL_VIDEO_PROMPT, ORIGINAL_PROMPT_PACKAGE_SHA256, originalPartPrompt, joinOriginalPartScripts } from "../build-local/server/series-original-prompt.js";
import { originalBailianPayload, readOriginalResponse } from "../build-local/server/series-original-protocol.js";
import { extractQuickEpisode, QUICK_EXTRACTION_VERSION } from "../build-local/server/series-quick-extraction.js";
import { getLeleSettings, updateLeleSettings, mergeLeleScripts } from "../build-local/server/lele-video-script.js";
import { SeriesAnalysisCoordinator } from "../build-local/server/series-analysis.js";
import { DramaDatabase } from "../build-local/server/database.js";

const packagePath = "/Volumes/Six/龙虾知识库/剧本知识库/乐乐视频批量转剧本/乐乐视频批量转剧本.exe";
const sha = s => createHash("sha256").update(s).digest("hex");
const part = { index: 1, count: 1, startSeconds: 0, endSeconds: 176 };
const settings = { prompt: ORIGINAL_VIDEO_PROMPT, promptProfile: "original", model: "qwen3.5-omni-flash", baseUrl: "https://fixture.invalid/compatible-mode/v1", retryCount: 0, configured: true };

test("default prompt exactly equals the user's actual release, not the old installed copy", { skip: !existsSync(packagePath) }, () => {
  const rows = execFileSync(process.execPath, ["scripts/inspect-video-script-package.mjs", packagePath, "^core.config_store$", "^core.config_store:<module>$"], { encoding: "utf8" }).trim().split("\n").map(JSON.parse);
  assert.equal(rows[0].sha256, ORIGINAL_PROMPT_PACKAGE_SHA256);
  assert.equal(ORIGINAL_VIDEO_PROMPT, rows[1].constants.find(x => typeof x === "string" && x.startsWith("# 【角色设定】")));
  assert.match(ORIGINAL_VIDEO_PROMPT, /完美剧本参考示例/);
  assert.match(ORIGINAL_VIDEO_PROMPT, /画外音.*O\.S\./);
  assert.match(ORIGINAL_VIDEO_PROMPT, /内心独白.*V\.O\./);
});

test("original single-part prompt only injects the source stem; multipart adds exact original suffix", () => {
  assert.equal(originalPartPrompt("提取正文", "/root/第7集.mp4", part), "提取正文\n\n视频文件名：第7集");
  assert.equal(originalPartPrompt("视频{video_name}；位置{relative_path}", "/root/下/第7集.mp4", part, "下/第7集.mp4"), "视频第7集；位置下/第7集.mp4");
  assert.equal(originalPartPrompt("提取正文", "/root/第7集.mp4", { ...part, count: 2, index: 2, startSeconds: 300.25, endSeconds: 421.8 }), "提取正文\n\n视频文件名：第7集\n\n当前上传的是原视频第 2/2 段，时间范围约 05:00-07:01。请只还原当前片段，严格保持本段时间顺序，不要总结，也不要虚构其他片段。");
  assert.equal(joinOriginalPartScripts([" 甲\n", "乙 "]), "【原视频分段 1/2】\n甲\n\n【原视频分段 2/2】\n乙");
  assert.equal(joinOriginalPartScripts(["甲"]), "甲");
});

test("original request contains only original payload fields and media precedes text", () => {
  const content = [{ type: "video_url", video_url: { url: "data:video/mp4;base64,Zg==", fps: 1 } }, { type: "text", text: "提取" }];
  assert.deepEqual(originalBailianPayload(settings.model, content), { model: "qwen3.5-omni-flash", messages: [{ role: "user", content }], max_tokens: 32000, modalities: ["text"], stream: true, stream_options: { include_usage: true }, enable_thinking: false });
});

function stream(events, complete = true) {
  const data = events.map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join("") + (complete ? "data: [DONE]\n\n" : "");
  const bytes = new TextEncoder().encode(data);
  return new Response(new ReadableStream({ start(controller) { for (let i=0;i<bytes.length;i+=7) controller.enqueue(bytes.slice(i,i+7)); controller.close(); } }));
}

test("stream preserves raw whitespace, VO/OS and subtitle lists; records final usage", async () => {
  const raw = " \n甲(V.O.)：我心里想。\n【字幕】\n- 招牌：茶馆\n ";
  const receipt = await readOriginalResponse(stream([{ id: "fixture-id", model: settings.model, choices: [{ delta: { content: raw }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }]));
  assert.equal(receipt.rawText, raw); assert.equal(receipt.done, true); assert.equal(receipt.finishReason, "stop"); assert.equal(receipt.requestId, "fixture-id"); assert.equal(receipt.usage.total_tokens, 130);
});

test("stream errors stay non-retryable for policy/media and missing DONE is observable", async () => {
  await assert.rejects(readOriginalResponse(stream([{ error: { code: "data_inspection_failed", message: "blocked" } }])), e => e.code === "content_policy" && !e.retryable);
  const receipt = await readOriginalResponse(stream([{ choices: [{ delta: { content: "半段正文" }, finish_reason: "length" }] }], false));
  assert.equal(receipt.rawText, "半段正文"); assert.equal(receipt.done, false); assert.equal(receipt.finishReason, "length");
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-fidelity-")); t.after(() => rm(root, { recursive: true, force: true }));
  const sourceVideo = join(root, "第7集.mp4"); await writeFile(sourceVideo, "fake video");
  const outputDir = join(root, "output"); await mkdir(outputDir);
  let calls = 0;
  const runtime = { duration: async () => 176, prepare: async () => [{ ...part, path: sourceVideo, temporary: false }], request: async () => { calls++; return "测试"; }, cleanup() {} };
  const values = { sourceVideo, outputDir, episode: 7, ffmpeg: "fixture", ffprobe: "fixture", settings: () => settings, run: async () => { throw new Error("no processes"); }, log() {} };
  return { root, sourceVideo, outputDir, runtime, values, calls: () => calls };
}

test("quick deliverable exactly preserves original response; raw and effective prompt have receipts", async t => {
  const f = await fixture(t); const raw = "\n```text\n7-1 茶馆 [内] [日]\n△ 镜头推近招牌。\n甲(V.O.)：(内心独白) 我得先想想。\n【字幕】\n- 甲：我得先想想。\n- 招牌：荟茗轩\n```\n";
  f.runtime.request = async (_settings, _path, _prompt, _signal, _log, observe) => { observe({ rawText: raw, attempt: 1, requestId: "fixture", model: settings.model, finishReason: "stop", done: true, usage: { total_tokens: 50 } }); return raw.trim(); };
  const result = await extractQuickEpisode(f.values, f.runtime);
  assert.equal(await readFile(result.screenplayPath, "utf8"), raw.trim());
  const receipt = JSON.parse(await readFile(result.provenancePath, "utf8"));
  assert.equal(receipt.schema, QUICK_EXTRACTION_VERSION); assert.equal(receipt.promptProfile, "original"); assert.equal(result.extractionProfile, "original");
  const checkpoint = JSON.parse(await readFile(receipt.parts[0].checkpointPath, "utf8"));
  assert.equal(checkpoint.rawText, raw); assert.equal(checkpoint.textSha256, sha(raw.trim())); assert.equal(checkpoint.promptSha256, sha(checkpoint.prompt));
  assert.equal(checkpoint.prompt, ORIGINAL_VIDEO_PROMPT + "\n\n视频文件名：第7集");
  assert.deepEqual(receipt.textTransformations, ["trim"]); assert.equal(checkpoint.response.usage.total_tokens, 50);
});

test("changed effective prompt invalidates part checkpoints; output remains safe from overwrite", async t => {
  const f = await fixture(t);
  const first = await extractQuickEpisode(f.values, f.runtime); assert.equal(f.calls(), 1);
  await rm(first.screenplayPath); // Test-owned output only, to exercise interrupted completion recovery.
  const custom = { ...settings, promptProfile: "custom", prompt: "用户新规则" };
  const next = await extractQuickEpisode({ ...f.values, settings: () => custom }, f.runtime); assert.equal(f.calls(), 2);
  const partsDir = join(f.outputDir, ".analysis", "第7集", "parts"); assert.equal((await readdir(partsDir)).length, 2);
  assert.equal((await extractQuickEpisode(f.values, f.runtime)).reused, true); assert.equal(f.calls(), 2);
  assert.equal(JSON.parse(await readFile(next.provenancePath, "utf8")).promptProfile, "custom");
});

test("legacy TXT is marked legacy, not silently relabelled as original or charged", async t => {
  const f = await fixture(t); await writeFile(join(f.outputDir, "第7集.txt"), "旧稿");
  const result = await extractQuickEpisode(f.values, f.runtime);
  assert.equal(result.extractionProfile, "legacy"); assert.equal(result.reused, true); assert.equal(f.calls(), 0);
});

test("truncation preserves candidate and warns without adding any API requests", async t => {
  const f = await fixture(t); let calls = 0;
  f.runtime.request = async (_s,_v,_p,_sig,_l,observe) => { calls++; observe({ rawText: "未完整正文", requestId: "test", model: settings.model, finishReason: "length", done: true, usage: null, attempt: 1 }); return "未完整正文"; };
  const result = await extractQuickEpisode(f.values, f.runtime);
  assert.match(result.warning, /length/); assert.equal(calls, 1);
});

test("original is the default; legacy custom prompt and endpoint survive profile switching", async t => {
  const f = await fixture(t); const db = new DramaDatabase(join(f.root, "settings.sqlite")); t.after(() => db.close());
  const legacy = "用户原来保存的规则：画外音标注 O.S.，内心独白标注 V.O.。";
  db.setSetting("leleVideoScriptPrompt", legacy); db.setSetting("leleBailianBaseUrl", "https://dashscope.aliyuncs.com/compatible-mode/v1");
  const current = getLeleSettings(db); assert.equal(current.prompt, ORIGINAL_VIDEO_PROMPT); assert.equal(current.customPrompt, legacy);
  assert.equal(updateLeleSettings(db, { promptProfile: "custom", retryCount: 0 }).prompt, legacy);
  const restored = updateLeleSettings(db, { promptProfile: "original", prompt: ORIGINAL_VIDEO_PROMPT });
  assert.equal(restored.prompt, ORIGINAL_VIDEO_PROMPT); assert.equal(restored.customPrompt, legacy); assert.equal(restored.baseUrl, current.baseUrl); assert.equal(restored.retryCount, 0);
});

test("manually edited TXT stays untouched and cannot claim an original-response receipt", async t => {
  const f = await fixture(t); const first = await extractQuickEpisode(f.values, f.runtime);
  await writeFile(first.screenplayPath, "用户手改稿");
  const result = await extractQuickEpisode(f.values, f.runtime);
  assert.equal(result.extractionProfile, "edited"); assert.match(result.warning, /哈希不一致/);
  assert.equal(await readFile(first.screenplayPath, "utf8"), "用户手改稿"); assert.equal(f.calls(), 1);
});

test("merge preserves script text and original separator spacing in natural episode order", async t => {
  const f = await fixture(t); const tenth = join(f.outputDir, "第10集.txt"), second = join(f.outputDir, "第2集.txt");
  await writeFile(tenth, "第十集\n\n尾声"); await writeFile(second, "第二集");
  const merged = mergeLeleScripts([{ sourceVideo: join(f.root,"第10集.mp4"), scriptPath: tenth }, { sourceVideo: join(f.root,"第2集.mp4"), scriptPath: second }], join(f.outputDir,"合并剧本.txt"), f.root);
  const header = n => `================================================================\n来源：第${n}集.mp4\n================================================================\n`;
  assert.equal(await readFile(merged,"utf8"), header(2)+"第二集\n\n"+header(10)+"第十集\n\n尾声\n\n");
});

test("job configuration and retries are immutable without storing secrets", async t => {
  const f = await fixture(t); const db = new DramaDatabase(join(f.root,"config.sqlite")); t.after(()=>db.close());
  const coordinator = Object.create(SeriesAnalysisCoordinator.prototype); coordinator.database = db;
  const job = { id: "first", outputDir: f.outputDir, retryOf: null };
  const first = coordinator.snapshotQuickSettings(job); assert.equal(first.promptProfile,"original");
  updateLeleSettings(db,{promptProfile:"custom",prompt:"用户调整后的提示词",retryCount:0});
  assert.equal(coordinator.snapshotQuickSettings(job).prompt,first.prompt);
  assert.equal(coordinator.snapshotQuickSettings({...job,id:"retry",retryOf:job.id}).prompt,first.prompt);
  assert.equal(coordinator.snapshotQuickSettings({...job,id:"new"}).prompt,"用户调整后的提示词");
  const saved=JSON.parse(await readFile(join(f.outputDir,".analysis","jobs","first","提取配置.json"),"utf8"));
  assert.deepEqual(Object.keys(saved).sort(),["schema","jobId","promptProfile","prompt","baseUrl","model","retryCount","createdAt"].sort());
});
