import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function waitFor(check, timeoutMs = 4_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("series downloader test timed out");
}

test("series downloader exposes parsed title, progress, result, and log", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-series-downloader-"));
  const script = join(root, "fake-download.py");
  await writeFile(script, [
    "print('[乐乐友情提醒] 解析到 1 个分享链接，并发线程 3', flush=True)",
    "print('  [乐乐友情提醒] 剧名: 测试漫剧 | 集数: 12', flush=True)",
    "print('[乐乐友情提醒] [进度] 已完成 5/12 (41.7%) | 下载中 7 | 失败 0 | 已用 5s', flush=True)",
    "print('[乐乐友情提醒] 全部完成：成功 12，失败 0，耗时 9s', flush=True)",
  ].join("\n"), "utf8");

  const { SeriesDownloader } = await import("../build-local/server/series-downloader.js");
  const downloader = new SeriesDownloader(script);
  const started = downloader.start("https://example.invalid/s/test", root, 3);
  const completed = await waitFor(() => {
    const job = downloader.get(started.id);
    return job?.status === "completed" ? job : null;
  });

  assert.deepEqual(completed.series, [{ title: "测试漫剧", episodeCount: 12 }]);
  assert.equal(completed.progressCurrent, 12);
  assert.equal(completed.progressTotal, 12);
  assert.equal(completed.successCount, 12);
  assert.equal(completed.failedCount, 0);
  assert.match(completed.log, /全部完成：成功 12/);
});
