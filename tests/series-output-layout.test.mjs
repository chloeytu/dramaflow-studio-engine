import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { seriesAnalysisArtifactPaths } from "../build-local/server/series-analysis-artifacts.js";
import { SeriesAnalysisCoordinator, evaluateLeleIdentityQuality } from "../build-local/server/series-analysis.js";
import { createLeleCharacterRegistry, LELE_CONTINUITY_CONTRACT_VERSION, mergeLeleScripts, writeLeleScript } from "../build-local/server/lele-video-script.js";
import { formatSeriesToolMessage } from "../build-local/shared/series-tool-display.js";

const script = "1-1 客厅 [内] [日]\n△ 一名女子推开门，停在桌边，将手里的纸袋放在椅子上。门外脚步渐近，她回过头，指向桌上的信封。\n角色甲：东西已经放在这里了，你先看清楚里面的内容，我们再商量下一步怎么办。";
const ledgers = [{ schema: "dramaflow-character-identity/v1", episode: 1, claims: [{ scriptName: "角色甲", canonicalName: "角色甲", decision: "new_named", evidence: [] }], unresolved: [] }];

test("new multimodal output keeps only same-stem script and merged delivery visible", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-clean-output-"));
  const video = join(root, "第1集.mp4");
  const paths = seriesAnalysisArtifactPaths(root, video);
  await writeFile(video, "source fixture");
  await mkdir(paths.diagnosticDir, { recursive: true });
  writeLeleScript(paths.scriptPath, script);
  await writeFile(paths.provenancePath, "{}");
  await writeFile(join(paths.diagnosticDir, "首次正文.txt"), "diagnostic fixture");
  mergeLeleScripts([{ sourceVideo: video, scriptPath: paths.scriptPath }], join(root, "合并剧本.txt"));
  assert.deepEqual((await readdir(root)).filter(name => !name.startsWith(".")).sort(), ["合并剧本.txt", "第1集.mp4", "第1集.txt"].sort());
  assert.equal(await readFile(video, "utf8"), "source fixture");
  assert.equal(paths.provenancePath, join(root, ".analysis", "第1集", "执行依据.json"));
  assert.equal(basename(seriesAnalysisArtifactPaths(root, "/source/第10集 终章.mov").scriptPath), "第10集 终章.txt");
});

for (const layout of ["legacy", "current"]) {
  test(`${layout} valid checkpoint restores without model calls or moving files`, async () => {
    const root = await mkdtemp(join(tmpdir(), "dramaflow-output-resume-"));
    const video = join(root, "第1集.mp4");
    const paths = seriesAnalysisArtifactPaths(root, video);
    const provenancePath = layout === "legacy" ? paths.legacyProvenancePath : paths.provenancePath;
    await mkdir(dirname(provenancePath), { recursive: true });
    writeLeleScript(paths.scriptPath, script);
    const provenance = JSON.stringify({
      continuityContractVersion: LELE_CONTINUITY_CONTRACT_VERSION,
      durationSeconds: 90, sourceSha256: "a".repeat(64),
      quality: evaluateLeleIdentityQuality(ledgers),
      continuity: { lockedCharacters: [{ name: "角色甲", firstSeenEpisode: 1, evidence: [] }], identityEvidenceLedgers: ledgers },
    });
    await writeFile(provenancePath, provenance);
    // No constructor, database, API key, FFmpeg or paid gateway is available in this test.
    const coordinator = Object.create(SeriesAnalysisCoordinator.prototype);
    coordinator.log = () => {};
    const episode = { episode: 1, sourceVideo: video, status: "queued" };
    const registry = createLeleCharacterRegistry();
    assert.equal(coordinator.restoreLeleCheckpoint({ id: "fixture", outputDir: root }, episode, registry), true);
    assert.equal(episode.status, "completed");
    assert.equal(episode.provenancePath, provenancePath);
    assert.equal(registry.characters[0].name, "角色甲");
    assert.equal(await readFile(provenancePath, "utf8"), provenance);
    assert.deepEqual((await readdir(root)).sort(), (layout === "legacy" ? ["第1集.txt", "第1集-乐乐执行依据.json"] : ["第1集.txt", ".analysis"]).sort());
    await writeFile(provenancePath, JSON.stringify({ ...JSON.parse(provenance), continuityContractVersion: "obsolete-contract" }));
    assert.equal(coordinator.restoreLeleCheckpoint({ outputDir: root }, { sourceVideo: video }, registry, false), false);
  });
}

test("display removes tool signatures without stripping story characters or warnings", () => {
  const text = "[乐乐友情提醒] 免责声明：请合法使用。\n|  乐乐 B 站主页：https://space.bilibili.com/243758920 |\n剧名: 乐乐的故事 | 集数: 12\n乐乐：我回来了。\n乐乐接口返回空响应";
  const displayed = formatSeriesToolMessage(text);
  assert.match(displayed, /\[下载提示\] 免责声明：请合法使用/);
  assert.doesNotMatch(displayed, /B 站主页|space\.bilibili|乐乐接口/);
  assert.match(displayed, /剧名: 乐乐的故事/);
  assert.match(displayed, /乐乐：我回来了/);
  assert.equal(formatSeriesToolMessage("剧名: 乐乐剧本课 | /原包/乐乐视频批量转剧本.exe"), "剧名: 乐乐剧本课 | /原包/乐乐视频批量转剧本.exe");
  assert.equal(formatSeriesToolMessage(displayed), displayed);
});

test("UI and downloader remove product promotion while retaining provenance access", async () => {
  const ui = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  const downloader = await readFile(new URL("../vendor/lele-guozi-down/scripts/download.py", import.meta.url), "utf8");
  assert.doesNotMatch(ui, /乐乐|rpalele|attribution\.product|attribution\.organization/);
  assert.match(ui, /与视频同目录/);
  assert.match(ui, /open\(ep\.provenancePath!/);
  assert.match(ui, /formatSeriesToolMessage\(selected\.log\)/);
  assert.doesNotMatch(downloader, /乐乐友情提醒|乐乐 B 站主页|243758920/);
  assert.match(downloader, /免责声明/);
});
