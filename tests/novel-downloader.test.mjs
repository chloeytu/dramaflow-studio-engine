import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DramaDatabase } from "../build-local/server/database.js";
import {
  detectNovelSource,
  ensureInsideDirectory,
  NovelDownloadCoordinator,
  NOVEL_PROVIDERS,
  safeNovelFileName,
} from "../build-local/server/novel-downloader.js";

async function waitFor(check, timeoutMs = 4_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("novel downloader test timed out");
}

async function fakeGenericComponent(root) {
  const componentRoot = join(root, "novel-downloader", "v3.1.1");
  const python = join(componentRoot, "venv", "bin", "python");
  const bridge = join(componentRoot, "bridge.py");
  await mkdir(join(componentRoot, "venv", "bin"), { recursive: true });
  await writeFile(python, "#!/bin/sh\nexec /usr/bin/python3 \"$@\"\n", "utf8");
  await chmod(python, 0o755);
  await writeFile(bridge, [
    "import json, os, sys, time",
    "op, payload = sys.argv[1], json.loads(sys.argv[2])",
    "preview = {'provider': payload.get('provider', 'qidian'), 'bookId': payload.get('bookId', '123456'), 'sourceUrl': payload.get('sourceUrl', ''), 'title': '公开测试小说', 'author': '测试作者', 'summary': '测试简介', 'coverUrl': None, 'chapterCount': 3, 'firstChapterTitle': '第一章', 'lastChapterTitle': '第三章', 'wordCount': '1000', 'serialStatus': '连载'}",
    "if op == 'search': print(json.dumps({'event':'result','items':[{'provider':'qidian','bookId':'123456','title':'公开测试小说','author':'测试作者','sourceUrl':'https://www.qidian.com/book/123456/','coverUrl':None,'latestChapter':'第三章'}]}), flush=True)",
    "elif op == 'preview': print(json.dumps({'event':'result','preview':preview}), flush=True)",
    "elif op == 'health': print(json.dumps({'event':'result','health':{'ok':True,'provider':'qidian','bookId':payload.get('bookId'),'title':'公开测试小说','chapterTitle':'第一章'}}), flush=True)",
    "elif op == 'download':",
    "  print(json.dumps({'event':'metadata','preview':preview,'selectedTotal':3}), flush=True)",
    "  print(json.dumps({'event':'progress','current':1,'total':3}), flush=True)",
    "  if payload.get('bookId') == '999999': time.sleep(3)",
    "  os.makedirs(payload['outputDir'], exist_ok=True)",
    "  output = os.path.join(payload['outputDir'], '公开测试小说.txt')",
    "  open(output, 'w', encoding='utf8').write('第一章\\n公开正文')",
    "  print(json.dumps({'event':'complete','files':[output],'missingChapters':[3],'downloadedChapters':2,'total':3}), flush=True)",
  ].join("\n"), "utf8");
}

test("novel source detection supports the seven approved domestic providers", () => {
  const cases = [
    ["fanqie", "https://fanqienovel.com/page/123456", "123456"],
    ["qidian", "https://www.qidian.com/book/1039391177/", "1039391177"],
    ["n17k", "https://www.17k.com/book/987654.html", "987654"],
    ["faloo", "https://b.faloo.com/765432.html", "765432"],
    ["qqbook", "https://book.qq.com/book-detail/456789", "456789"],
    ["ciweimao", "https://www.ciweimao.com/book/345678", "345678"],
    ["sfacg", "https://m.sfacg.com/b/234567/", "234567"],
  ];
  for (const [provider, url, bookId] of cases) {
    assert.deepEqual(detectNovelSource(url), {
      provider,
      bookId,
      sourceUrl: detectNovelSource(bookId, provider).sourceUrl,
    });
  }
  assert.deepEqual(NOVEL_PROVIDERS.map((item) => item.id), cases.map(([provider]) => provider));
  assert.throws(() => detectNovelSource(cases[0][1], "qidian"), /平台与链接域名不一致/);
  assert.throws(() => detectNovelSource("not-a-book"), /无法识别/);
});

test("novel filenames and output paths cannot escape the selected directory", () => {
  assert.equal(safeNovelFileName("  我/的:小说?*..  "), "我_的_小说__");
  assert.equal(safeNovelFileName("..."), "未命名小说");
  assert.equal(ensureInsideDirectory("/tmp/library", "/tmp/library/作品.txt"), "/tmp/library/作品.txt");
  assert.throws(() => ensureInsideDirectory("/tmp/library", "/tmp/library-other/作品.txt"), /越出/);
  assert.throws(() => ensureInsideDirectory("/tmp/library", "/tmp/library/../secret.txt"), /越出/);
});

test("novel jobs and library survive restart and running jobs recover as interrupted", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-novel-db-"));
  const databasePath = join(root, "database.sqlite");
  const first = new DramaDatabase(databasePath);
  const job = first.createNovelDownloadJob({
    provider: "qidian",
    sourceInput: "1039391177",
    sourceBookId: "1039391177",
    sourceUrl: "https://www.qidian.com/book/1039391177/",
    title: "公开测试小说",
    author: "测试作者",
    outputDir: root,
    formats: ["txt", "epub"],
    rangeStart: 1,
    rangeEnd: 8,
    componentVersion: "3.1.1",
  });
  first.updateNovelDownloadJob(job.id, {
    status: "running",
    progressCurrent: 3,
    progressTotal: 8,
    downloadedChapters: 3,
    log: "已下载 3 章\n",
  });
  first.upsertNovelLibraryItem({
    provider: "qidian",
    sourceBookId: "1039391177",
    sourceUrl: "https://www.qidian.com/book/1039391177/",
    title: "公开测试小说",
    author: "测试作者",
    coverUrl: null,
    summary: "",
    outputFiles: [join(root, "公开测试小说.txt")],
    formats: ["txt"],
    chapterCount: 3,
    missingChapters: [4],
    checksumByPath: { [join(root, "公开测试小说.txt")]: "abc" },
    componentVersion: "3.1.1",
  });
  first.close();

  const reopened = new DramaDatabase(databasePath);
  t.after(() => reopened.close());
  assert.equal(reopened.recoverInterruptedNovelDownloads(), 1);
  const recovered = reopened.getNovelDownloadJob(job.id);
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.progressCurrent, 3);
  assert.deepEqual(recovered.formats, ["txt", "epub"]);
  assert.deepEqual(reopened.listNovelLibraryItems()[0].missingChapters, [4]);
});

test("NDJSON adapter drives preview, progress, partial library completion, and retry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-novel-adapter-"));
  const toolRoot = join(root, "tools");
  await fakeGenericComponent(toolRoot);
  const database = new DramaDatabase(join(root, "database.sqlite"));
  const coordinator = new NovelDownloadCoordinator(database, { toolRoot });
  t.after(() => { coordinator.stop(); database.close(); });

  const results = await coordinator.search("qidian", "公开测试");
  assert.equal(results[0].bookId, "123456");
  const preview = await coordinator.preview("qidian", "123456");
  assert.equal(preview.chapterCount, 3);
  const health = await coordinator.healthCheck("qidian", "123456");
  assert.equal(health.chapterTitle, "第一章");
  const started = coordinator.start({ preview, sourceInput: "123456", outputDir: root, formats: ["txt"] });
  const partial = await waitFor(() => coordinator.get(started.id)?.status === "partial" ? coordinator.get(started.id) : null);
  assert.equal(partial.downloadedChapters, 2);
  assert.deepEqual(partial.missingChapters, [3]);
  assert.equal(partial.outputFiles.length, 1);
  assert.equal(database.listNovelLibraryItems()[0].checksumByPath[partial.outputFiles[0]].length, 64);

  const retried = coordinator.retry(partial.id);
  assert.equal(retried.retryOf, partial.id);
  await waitFor(() => coordinator.get(retried.id)?.status === "partial");
});

test("NDJSON adapter cancels active and queued jobs without writing fake output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-novel-cancel-"));
  const toolRoot = join(root, "tools");
  await fakeGenericComponent(toolRoot);
  const database = new DramaDatabase(join(root, "database.sqlite"));
  const coordinator = new NovelDownloadCoordinator(database, { toolRoot });
  t.after(() => { coordinator.stop(); database.close(); });
  const preview = {
    provider: "qidian", bookId: "999999", sourceUrl: "https://www.qidian.com/book/999999/",
    title: "慢任务", author: "", summary: "", coverUrl: null, chapterCount: 3,
    firstChapterTitle: null, lastChapterTitle: null, wordCount: null, serialStatus: null,
  };
  const active = coordinator.start({ preview, sourceInput: "999999", outputDir: root, formats: ["txt"] });
  const queued = coordinator.start({ preview, sourceInput: "999999", outputDir: root, formats: ["txt"] });
  await waitFor(() => coordinator.get(active.id)?.status === "running");
  assert.equal((await coordinator.cancel(queued.id)).status, "cancelled");
  assert.equal((await coordinator.cancel(active.id)).status, "cancelled");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(coordinator.get(active.id).outputFiles.length, 0);
  assert.equal(database.listNovelLibraryItems().length, 0);
});

test("knowledge source center exposes novel workflow but no deferred platform entries", async () => {
  const [source, knowledge] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/script-knowledge-workbench.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(source, /function DownloadCenter/);
  assert.match(knowledge, /素材中心/);
  assert.match(source, /漫剧下载/);
  assert.match(source, /小说下载/);
  assert.match(source, /仅下载我有权访问的公开免费章节/);
  assert.doesNotMatch(source, />七猫</);
  assert.doesNotMatch(source, />晋江</);
  assert.doesNotMatch(source, /海外小说下载/);
  assert.doesNotMatch(source, /拆解剧本|改编原创/);
});
