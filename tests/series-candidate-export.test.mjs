import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportCandidateScripts, inspectCandidateExport } from "../scripts/export-series-candidate-scripts.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-candidate-export-"));
  const sourceDir = join(root, "source");
  await mkdir(sourceDir);
  const jobs = [];
  for (const n of [2, 1]) {
    const outputDir = join(root, `candidate-${n}`);
    await mkdir(outputDir);
    const sourceVideo = join(sourceDir, `第${n}集.mp4`);
    const screenplayPath = join(outputDir, `第${n}集.txt`);
    const provenancePath = join(outputDir, "receipt.json");
    const text = `第${n}集\r\n△ 实际可见动作。\r\n角色甲：测试正文。\r\n`;
    const source = `source fixture ${n}`;
    await writeFile(sourceVideo, source);
    await writeFile(screenplayPath, text);
    await writeFile(provenancePath, JSON.stringify({ schema: "quick-extraction/v1", episode: n, sourceVideo, sourceBindingVerified: true,
      sourceSha256: hash(source), scriptPath: screenplayPath, scriptSha256: hash(text), evidenceValidated: false,
      provider: "bailian", model: "qwen3.5-omni-flash", warning: n === 2 ? "格式待复核；未追加模型请求" : null }));
    jobs.push({ id: `fixture-${n}`, title: "样例", engine: "quick", status: n === 2 ? "partial" : "completed", sourceDir, outputDir,
      log: n === 2 ? "全模态接口第 1 次：上传 x.mp4\n全模态接口第 2 次：上传 x.mp4\n" : "全模态接口第 1 次：上传 y.mp4\n",
      episodes: [{ episode: n, sourceVideo, sha256: hash(source), screenplayPath, provenancePath, status: n === 2 ? "partial" : "completed" }] });
  }
  return { root, jobs, outputDir: join(root, "delivery-v001") };
}

test("exports a complete numerically ordered candidate set without rewriting originals or dropping warnings", async () => {
  const f = await fixture();
  const result = await exportCandidateScripts({ ...f, expectedEpisodes: 2 });
  assert.equal(result.episodes, 2);
  assert.deepEqual(result.formatWarningEpisodes, [2]);
  assert.equal(result.httpAttempts, 3);
  assert.equal(result.retryHttpAttempts, 1);
  assert.deepEqual((await readdir(f.outputDir)).filter(name => !name.startsWith(".")).sort(), ["合并剧本.txt", "第1集.txt", "第2集.txt"].sort());
  const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
  assert.deepEqual(manifest.episodes.map(row => row.episode), [1, 2]);
  assert.equal(manifest.evidenceValidated, false);
  assert.equal(manifest.billing.amount, null);
  for (const job of f.jobs) {
    const ep = job.episodes[0];
    assert.deepEqual(await readFile(join(f.outputDir, `第${ep.episode}集.txt`)), await readFile(ep.screenplayPath));
    assert.equal(hash(await readFile(ep.sourceVideo)), ep.sha256);
  }
  const merged = await readFile(join(f.outputDir, "合并剧本.txt"), "utf8");
  assert.ok(merged.indexOf("来源：第1集.mp4") < merged.indexOf("来源：第2集.mp4"));
  await assert.rejects(exportCandidateScripts({ ...f, expectedEpisodes: 2 }), /EEXIST/);
});

test("rejects missing, duplicated, active or evidence-mode jobs instead of presenting a complete delivery", async () => {
  const f = await fixture();
  await assert.rejects(inspectCandidateExport(f.jobs.slice(0, 1), 2), /Missing episodes: 1/);
  await assert.rejects(inspectCandidateExport([f.jobs[0], f.jobs[0]], 2), /Duplicate/);
  await assert.rejects(inspectCandidateExport([{ ...f.jobs[0], status: "analyzing" }], 2), /not a finished/);
  await assert.rejects(inspectCandidateExport([{ ...f.jobs[0], engine: "evidence" }], 2), /not a finished/);
});

test("requires both matching candidate checksum and unchanged source video", async () => {
  const f = await fixture();
  const ep = f.jobs[0].episodes[0];
  const original = await readFile(ep.screenplayPath);
  await writeFile(ep.screenplayPath, "外部修改后的候选正文");
  await assert.rejects(inspectCandidateExport(f.jobs, 2), /mismatched extraction receipt/);
  await writeFile(ep.screenplayPath, original);
  await writeFile(ep.sourceVideo, "changed source");
  await assert.rejects(inspectCandidateExport(f.jobs, 2), /source video has changed/);
});

test("does not write exports into the raw source folder, including symlink aliases", async () => {
  const f = await fixture();
  const alias = join(f.root, "source-alias");
  await symlink(f.jobs[0].sourceDir, alias);
  await assert.rejects(exportCandidateScripts({ ...f, outputDir: join(alias, "export"), expectedEpisodes: 2 }), /separate from the original/);
  assert.deepEqual((await readdir(f.jobs[0].sourceDir)).sort(), ["第1集.mp4", "第2集.mp4"].sort());
});
