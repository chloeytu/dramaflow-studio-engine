import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { arch, homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  NovelDownloadFormat,
  NovelDownloadJob,
  NovelPreview,
  NovelProvider,
  NovelProviderId,
  NovelSearchResult,
} from "../shared/types.js";
import { APP_DATA_DIR } from "./config.js";
import type { DramaDatabase } from "./database.js";

const execFileAsync = promisify(execFile);
const MAX_LOG_CHARS = 80_000;
const TOMATO_VERSION = "2.4.13";
const GENERIC_VERSION = "3.1.1";
const GENERIC_WHEEL_URL = "https://files.pythonhosted.org/packages/39/13/dad64a93386d8c47fd091e7b39905d8308f8f9a296154c270a73099fb16d/novel_downloader-3.1.1-py3-none-any.whl";
const GENERIC_WHEEL_SHA256 = "eabca2f71589b640921ae4cedbe85f53bf491c2be0121608c0981545e26d0429";

const TOMATO_ASSETS = {
  arm64: {
    name: `TomatoNovelDownloader-macOS_arm64-v${TOMATO_VERSION}`,
    sha256: "39a8ab10b0a88d18454f45c9a6f6f59ebee4546212547f220660b1ce7bd668e6",
  },
  x64: {
    name: `TomatoNovelDownloader-macOS_amd64-v${TOMATO_VERSION}`,
    sha256: "06ef58c5ae8fe1f0dfdd08eb8e542f26942caa74ce66a211b3eb1c4c79a897c8",
  },
} as const;

export const NOVEL_PROVIDERS: ReadonlyArray<Omit<NovelProvider, "status" | "message">> = [
  { id: "fanqie", name: "番茄小说", homeUrl: "https://fanqienovel.com", component: "tomato", supportsSearch: true, supportsIdInput: true },
  { id: "qidian", name: "起点中文网", homeUrl: "https://www.qidian.com", component: "novel-downloader", supportsSearch: true, supportsIdInput: true },
  { id: "n17k", name: "17K 小说网", homeUrl: "https://www.17k.com", component: "novel-downloader", supportsSearch: false, supportsIdInput: true },
  { id: "faloo", name: "飞卢小说网", homeUrl: "https://b.faloo.com", component: "novel-downloader", supportsSearch: false, supportsIdInput: true },
  { id: "qqbook", name: "QQ 阅读", homeUrl: "https://book.qq.com", component: "novel-downloader", supportsSearch: false, supportsIdInput: true },
  { id: "ciweimao", name: "刺猬猫", homeUrl: "https://www.ciweimao.com", component: "novel-downloader", supportsSearch: false, supportsIdInput: true },
  { id: "sfacg", name: "SF 轻小说", homeUrl: "https://m.sfacg.com", component: "novel-downloader", supportsSearch: false, supportsIdInput: true },
];

const PROVIDER_PATTERNS: Array<{ provider: NovelProviderId; pattern: RegExp }> = [
  { provider: "fanqie", pattern: /fanqienovel\.com\/(?:page|reader)\/(\d+)/i },
  { provider: "qidian", pattern: /qidian\.com\/(?:book|chapter)\/(\d+)/i },
  { provider: "n17k", pattern: /17k\.com\/(?:book|list|chapter)\/(\d+)/i },
  { provider: "faloo", pattern: /faloo\.com\/(\d+)(?:_\d+)?\.html/i },
  { provider: "qqbook", pattern: /book\.qq\.com\/(?:book-detail|book-read)\/(\d+)/i },
  { provider: "ciweimao", pattern: /ciweimao\.com\/(?:book|chapter-list)\/(\d+)/i },
  { provider: "sfacg", pattern: /sfacg\.com\/(?:b|i)\/(\d+)/i },
];

const CANONICAL_URL: Record<NovelProviderId, (bookId: string) => string> = {
  fanqie: (id) => `https://fanqienovel.com/page/${id}`,
  qidian: (id) => `https://www.qidian.com/book/${id}/`,
  n17k: (id) => `https://www.17k.com/book/${id}.html`,
  faloo: (id) => `https://b.faloo.com/${id}.html`,
  qqbook: (id) => `https://book.qq.com/book-detail/${id}`,
  ciweimao: (id) => `https://www.ciweimao.com/book/${id}`,
  sfacg: (id) => `https://m.sfacg.com/b/${id}/`,
};

export function detectNovelSource(input: string, requestedProvider?: NovelProviderId) {
  const value = input.trim();
  for (const candidate of PROVIDER_PATTERNS) {
    const match = candidate.pattern.exec(value);
    if (match) {
      if (requestedProvider && requestedProvider !== candidate.provider) {
        throw new Error("所选平台与链接域名不一致");
      }
      return { provider: candidate.provider, bookId: match[1], sourceUrl: CANONICAL_URL[candidate.provider](match[1]) };
    }
  }
  if (requestedProvider && /^\d{3,30}$/.test(value)) {
    return { provider: requestedProvider, bookId: value, sourceUrl: CANONICAL_URL[requestedProvider](value) };
  }
  throw new Error("无法识别书籍链接；使用书籍 ID 时请先选择平台");
}

export function safeNovelFileName(value: string) {
  const cleaned = value.normalize("NFKC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/[. ]+$/g, "")
    .trim();
  return (cleaned || "未命名小说").slice(0, 180);
}

export function ensureInsideDirectory(root: string, target: string) {
  if (!isAbsolute(root) || !isAbsolute(target)) throw new Error("保存路径必须是绝对路径");
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
    throw new Error("文件路径越出所选保存目录");
  }
  return resolvedTarget;
}

function fileSha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function appendJobLog(database: DramaDatabase, jobId: string, text: string) {
  const current = database.getNovelDownloadJob(jobId);
  if (!current) return;
  database.updateNovelDownloadJob(jobId, { log: `${current.log}${text}`.slice(-MAX_LOG_CHARS) });
}

function listFilesRecursive(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? listFilesRecursive(path) : [path];
  });
}

function uniqueDestination(outputDir: string, source: string) {
  const extension = extname(source).toLowerCase();
  const stem = safeNovelFileName(basename(source, extname(source)));
  let candidate = join(outputDir, `${stem}${extension}`);
  let index = 2;
  while (existsSync(candidate)) {
    candidate = join(outputDir, `${stem} (${index})${extension}`);
    index += 1;
  }
  return ensureInsideDirectory(outputDir, candidate);
}

async function findFreePort() {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}

async function downloadVerified(url: string, destination: string, expectedSha256: string) {
  mkdirSync(dirname(destination), { recursive: true });
  const temporary = `${destination}.download-${randomBytes(4).toString("hex")}`;
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`组件下载失败：HTTP ${response.status}`);
  writeFileSync(temporary, Buffer.from(await response.arrayBuffer()));
  const actual = fileSha256(temporary);
  if (actual !== expectedSha256) {
    rmSync(temporary, { force: true });
    throw new Error(`组件校验失败：期望 ${expectedSha256}，实际 ${actual}`);
  }
  renameSync(temporary, destination);
}

type InstallState = { status: "idle" | "installing" | "ready" | "error"; message: string | null };
type BridgeEvent = Record<string, unknown> & { event?: string };

export class NovelDownloadCoordinator {
  private readonly toolRoot: string;
  private readonly bridgeSource: string;
  private readonly tomatoBinary: string;
  private readonly genericPython: string;
  private readonly installedBridge: string;
  private installState: InstallState = { status: "idle", message: null };
  private activeProcess: ChildProcessWithoutNullStreams | null = null;
  private activeJobId: string | null = null;
  private tomatoProcess: ChildProcessWithoutNullStreams | null = null;
  private tomatoBaseUrl: string | null = null;
  private tomatoPassword: string | null = null;
  private tomatoRemoteJobId: number | null = null;
  private readonly tomatoCoverTokens = new Map<string, string>();
  private draining = false;

  constructor(
    private readonly database: DramaDatabase,
    options: { toolRoot?: string; bridgeSource?: string } = {},
  ) {
    this.toolRoot = options.toolRoot ?? join(APP_DATA_DIR, "tools", "novel-downloads");
    this.bridgeSource = options.bridgeSource ?? resolve(process.cwd(), "server", "novel-downloader-bridge.py");
    this.tomatoBinary = join(this.toolRoot, "tomato", `v${TOMATO_VERSION}`, "tomato-novel-downloader");
    this.genericPython = join(this.toolRoot, "novel-downloader", `v${GENERIC_VERSION}`, "venv", "bin", "python");
    this.installedBridge = join(this.toolRoot, "novel-downloader", `v${GENERIC_VERSION}`, "bridge.py");
    this.database.recoverInterruptedNovelDownloads();
    void this.drain();
  }

  private tomatoAvailable() {
    return existsSync(this.tomatoBinary);
  }

  private genericAvailable() {
    return existsSync(this.genericPython) && existsSync(this.installedBridge);
  }

  capabilities() {
    const tomatoReady = this.tomatoAvailable();
    const genericReady = this.genericAvailable();
    return {
      install: this.installState,
      versions: { tomato: TOMATO_VERSION, generic: GENERIC_VERSION },
      licenses: [
        { component: "Tomato-Novel-Downloader", license: "MIT", source: "https://github.com/zhongbai2333/Tomato-Novel-Downloader" },
        { component: "NovelDownloader", license: "MIT", source: "https://github.com/saudadez21/novel-downloader" },
      ],
      providers: NOVEL_PROVIDERS.map((provider): NovelProvider => {
        const ready = provider.component === "tomato" ? tomatoReady : genericReady;
        return {
          ...provider,
          status: this.installState.status === "installing" ? "installing" : ready ? "available" : this.installState.status === "error" ? "error" : "missing",
          message: ready ? "公开免费章节可用" : this.installState.message ?? "需要安装小说下载组件",
        };
      }),
    };
  }

  async install() {
    if (this.installState.status === "installing") return this.capabilities();
    this.installState = { status: "installing", message: "正在安装固定版本组件" };
    try {
      const machine = arch() === "arm64" ? TOMATO_ASSETS.arm64 : TOMATO_ASSETS.x64;
      if (!this.tomatoAvailable()) {
        const url = `https://github.com/zhongbai2333/Tomato-Novel-Downloader/releases/download/v${TOMATO_VERSION}/${machine.name}`;
        await downloadVerified(url, this.tomatoBinary, machine.sha256);
        chmodSync(this.tomatoBinary, 0o755);
      }

      const venvRoot = dirname(dirname(this.genericPython));
      const genericRoot = dirname(venvRoot);
      const wheel = join(genericRoot, "wheels", `novel_downloader-${GENERIC_VERSION}-py3-none-any.whl`);
      if (!existsSync(wheel)) await downloadVerified(GENERIC_WHEEL_URL, wheel, GENERIC_WHEEL_SHA256);
      if (!existsSync(this.genericPython)) {
        const uv = process.env.DRAMAFLOW_UV ?? (existsSync(join(homedir(), ".local", "bin", "uv")) ? join(homedir(), ".local", "bin", "uv") : "uv");
        mkdirSync(genericRoot, { recursive: true });
        await execFileAsync(uv, ["venv", "--python", "3.13", venvRoot], { maxBuffer: 10 * 1024 * 1024 });
        await execFileAsync(uv, ["pip", "install", "--python", this.genericPython, wheel], { maxBuffer: 20 * 1024 * 1024 });
      }
      mkdirSync(dirname(this.installedBridge), { recursive: true });
      copyFileSync(this.bridgeSource, this.installedBridge);
      await execFileAsync(this.genericPython, ["-c", "import novel_downloader; print('ok')"]);
      const notice = `Component licenses\n\nTomato-Novel-Downloader v${TOMATO_VERSION}: MIT\nhttps://github.com/zhongbai2333/Tomato-Novel-Downloader\n\nNovelDownloader ${GENERIC_VERSION}: MIT\nhttps://github.com/saudadez21/novel-downloader\n`;
      writeFileSync(join(this.toolRoot, "THIRD-PARTY-NOTICES.txt"), notice, "utf8");
      this.installState = { status: "ready", message: "小说下载组件已安装" };
    } catch (error) {
      this.installState = { status: "error", message: error instanceof Error ? error.message : "组件安装失败" };
      throw error;
    }
    return this.capabilities();
  }

  private async runBridge(operation: "search" | "preview" | "health" | "download", payload: Record<string, unknown>, onEvent?: (event: BridgeEvent) => void) {
    if (!this.genericAvailable()) throw new Error("NovelDownloader 组件未安装");
    return await new Promise<BridgeEvent>((resolveResult, reject) => {
      const child = spawn(this.genericPython, [this.installedBridge, operation, JSON.stringify(payload)], {
        cwd: dirname(this.installedBridge),
        env: { ...process.env, PYTHONUNBUFFERED: "1", NO_COLOR: "1" },
      });
      if (operation === "download") this.activeProcess = child;
      let buffer = "";
      let result: BridgeEvent | null = null;
      let bridgeError: string | null = null;
      const consume = (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line) as BridgeEvent;
            if (event.event === "result" || event.event === "complete") result = event;
            if (event.event === "error" && typeof event.message === "string") bridgeError = event.message;
            onEvent?.(event);
          } catch {
            onEvent?.({ event: "log", message: line });
          }
        }
      };
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", consume);
      child.stderr.on("data", (chunk: string) => onEvent?.({ event: "log", message: chunk }));
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (operation === "download") this.activeProcess = null;
        if (buffer.trim()) {
          const tail = buffer;
          buffer = "";
          consume(`${tail}\n`);
        }
        if (code === 0 && result) resolveResult(result);
        else reject(new Error(bridgeError ?? (signal ? `下载进程被 ${signal} 终止` : `下载组件退出码 ${code ?? "unknown"}`)));
      });
    });
  }

  private async ensureTomatoServer() {
    if (!this.tomatoAvailable()) throw new Error("番茄下载组件未安装");
    if (this.tomatoProcess && this.tomatoBaseUrl && this.tomatoPassword) return;
    const port = await findFreePort();
    const password = randomBytes(24).toString("base64url");
    const dataDir = join(this.toolRoot, "tomato", `v${TOMATO_VERSION}`, "data");
    mkdirSync(dataDir, { recursive: true });
    const child = spawn(this.tomatoBinary, ["--server", "--password", password, "--data-dir", dataDir], {
      cwd: dirname(this.tomatoBinary),
      env: { ...process.env, TOMATO_WEB_ADDR: `127.0.0.1:${port}`, TOMATO_WEB_PASSWORD: password },
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.once("close", () => {
      this.tomatoProcess = null;
      this.tomatoBaseUrl = null;
      this.tomatoPassword = null;
    });
    this.tomatoProcess = child;
    this.tomatoBaseUrl = `http://127.0.0.1:${port}`;
    this.tomatoPassword = password;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${this.tomatoBaseUrl}/api/status`, { headers: { "x-tomato-password": password } });
        if (response.ok) return;
      } catch {
        // The sidecar is still starting.
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    }
    child.kill("SIGTERM");
    throw new Error("番茄本地服务启动超时");
  }

  private async tomatoRequest(path: string, init: RequestInit = {}) {
    await this.ensureTomatoServer();
    const response = await fetch(`${this.tomatoBaseUrl}${path}`, {
      ...init,
      headers: { "content-type": "application/json", "x-tomato-password": this.tomatoPassword!, ...(init.headers ?? {}) },
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) as Record<string, unknown> : {};
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : `番茄组件请求失败：HTTP ${response.status}`);
    return body;
  }

  async tomatoCover(token: string) {
    const path = this.tomatoCoverTokens.get(token);
    if (!path) throw new Error("番茄封面令牌已失效");
    await this.ensureTomatoServer();
    const response = await fetch(`${this.tomatoBaseUrl}${path}`, {
      headers: { "x-tomato-password": this.tomatoPassword! },
    });
    if (!response.ok) throw new Error(`封面读取失败：HTTP ${response.status}`);
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "image/jpeg",
    };
  }

  private registerTomatoCover(path: string) {
    if (!path.startsWith("/") || path.includes("..")) return null;
    const token = randomBytes(18).toString("base64url");
    this.tomatoCoverTokens.set(token, path);
    while (this.tomatoCoverTokens.size > 200) {
      const oldest = this.tomatoCoverTokens.keys().next().value as string | undefined;
      if (!oldest) break;
      this.tomatoCoverTokens.delete(oldest);
    }
    return `/api/novel-downloads/tomato-cover?token=${encodeURIComponent(token)}`;
  }

  async search(provider: NovelProviderId, query: string): Promise<NovelSearchResult[]> {
    const definition = NOVEL_PROVIDERS.find((item) => item.id === provider);
    if (!definition?.supportsSearch) throw new Error("该平台请直接粘贴书籍链接或书籍 ID");
    if (provider === "fanqie") {
      const body = await this.tomatoRequest(`/api/search?q=${encodeURIComponent(query)}`);
      return ((body.items as Array<Record<string, unknown>> | undefined) ?? []).map((item) => ({
        provider,
        bookId: String(item.book_id ?? ""),
        title: String(item.title ?? ""),
        author: String(item.author ?? ""),
        sourceUrl: CANONICAL_URL.fanqie(String(item.book_id ?? "")),
        coverUrl: null,
        latestChapter: null,
      }));
    }
    const result = await this.runBridge("search", { provider, query, limit: 20 });
    return (result.items as NovelSearchResult[] | undefined) ?? [];
  }

  async preview(provider: NovelProviderId, input: string): Promise<NovelPreview> {
    const source = detectNovelSource(input, provider);
    if (source.provider === "fanqie") {
      const raw = await this.tomatoRequest(`/api/preview/${encodeURIComponent(source.bookId)}`);
      const coverPath = typeof raw.cover_url === "string" ? raw.cover_url : null;
      return {
        provider: "fanqie",
        bookId: source.bookId,
        sourceUrl: source.sourceUrl,
        title: String(raw.book_name ?? raw.original_book_name ?? source.bookId),
        author: String(raw.author ?? ""),
        summary: String(raw.description ?? ""),
        coverUrl: coverPath
          ? /^https?:\/\//i.test(coverPath)
            ? coverPath
            : this.registerTomatoCover(coverPath)
          : null,
        chapterCount: Number(raw.chapter_count ?? 0),
        freeChapterCount: Number(raw.chapter_count ?? 0),
        freeRangeStart: Number(raw.chapter_count ?? 0) > 0 ? 1 : null,
        freeRangeEnd: Number(raw.chapter_count ?? 0) > 0 ? Number(raw.chapter_count) : null,
        firstChapterTitle: raw.first_chapter_title ? String(raw.first_chapter_title) : null,
        lastChapterTitle: raw.last_chapter_title ? String(raw.last_chapter_title) : null,
        wordCount: raw.word_count == null ? null : String(raw.word_count),
        serialStatus: raw.finished == null ? null : raw.finished ? "完结" : "连载",
      };
    }
    const result = await this.runBridge("preview", {
      provider: source.provider,
      bookId: source.bookId,
      sourceUrl: source.sourceUrl,
      workDir: join(this.toolRoot, "cache", source.provider, source.bookId),
    });
    return result.preview as NovelPreview;
  }

  async healthCheck(provider: NovelProviderId, input: string) {
    const source = detectNovelSource(input, provider);
    const temporaryRoot = join(tmpdir(), `dramaflow-novel-health-${randomBytes(8).toString("hex")}`);
    mkdirSync(temporaryRoot, { recursive: true });
    try {
      if (provider === "fanqie") {
        const preview = await this.preview(provider, input);
        await this.configureTomato(temporaryRoot, "txt");
        const created = await this.tomatoRequest("/api/jobs", {
          method: "POST",
          body: JSON.stringify({ book_id: source.bookId, range_start: 1, range_end: 1 }),
        });
        const remoteId = Number(created.id);
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const listed = await this.tomatoRequest(`/api/jobs?id=${remoteId}&all=true`);
          const remote = ((listed.items as Array<Record<string, unknown>> | undefined) ?? [])[0];
          if (!remote) throw new Error("番茄健康检查任务不存在");
          const state = String(remote.state ?? "").toLowerCase();
          if (state === "done") {
            const files = listFilesRecursive(temporaryRoot).filter((path) => statSync(path).size > 0);
            if (!files.length) throw new Error("番茄首个公开章节没有生成有效正文");
            return { ok: true, provider, bookId: source.bookId, title: preview.title, chapterTitle: preview.firstChapterTitle, checkedAt: new Date().toISOString() };
          }
          if (["failed", "canceled", "cancelled"].includes(state)) throw new Error(String(remote.message ?? "番茄平台健康检查失败"));
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 800));
        }
        await this.tomatoRequest(`/api/jobs/${remoteId}/cancel`, { method: "POST", body: "{}" }).catch(() => undefined);
        throw new Error("番茄平台健康检查超时");
      }
      const result = await this.runBridge("health", {
        provider: source.provider,
        bookId: source.bookId,
        sourceUrl: source.sourceUrl,
        workDir: temporaryRoot,
      });
      return { ...(result.health as Record<string, unknown>), checkedAt: new Date().toISOString() };
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }

  start(values: { preview: NovelPreview; sourceInput: string; outputDir: string; formats: NovelDownloadFormat[]; rangeStart?: number | null; rangeEnd?: number | null }) {
    if (!isAbsolute(values.outputDir)) throw new Error("保存目录必须是绝对路径");
    mkdirSync(values.outputDir, { recursive: true });
    const componentVersion = values.preview.provider === "fanqie" ? TOMATO_VERSION : GENERIC_VERSION;
    const job = this.database.createNovelDownloadJob({
      provider: values.preview.provider,
      sourceInput: values.sourceInput,
      sourceBookId: values.preview.bookId,
      sourceUrl: values.preview.sourceUrl,
      title: values.preview.title,
      author: values.preview.author,
      coverUrl: values.preview.coverUrl,
      summary: values.preview.summary,
      outputDir: values.outputDir,
      formats: values.formats,
      rangeStart: values.rangeStart ?? null,
      rangeEnd: values.rangeEnd ?? null,
      componentVersion,
    });
    void this.drain();
    return job;
  }

  list() {
    return this.database.listNovelDownloadJobs();
  }

  get(id: string) {
    return this.database.getNovelDownloadJob(id);
  }

  retry(id: string) {
    const previous = this.get(id);
    if (!previous) return null;
    if (["queued", "running"].includes(previous.status)) throw new Error("当前任务仍在队列中");
    const job = this.database.createNovelDownloadJob({
      provider: previous.provider,
      sourceInput: previous.sourceInput,
      sourceBookId: previous.sourceBookId,
      sourceUrl: previous.sourceUrl,
      title: previous.title,
      author: previous.author,
      coverUrl: previous.coverUrl,
      summary: previous.summary,
      outputDir: previous.outputDir,
      formats: previous.formats,
      rangeStart: previous.rangeStart,
      rangeEnd: previous.rangeEnd,
      componentVersion: previous.componentVersion,
      retryOf: previous.id,
    });
    void this.drain();
    return job;
  }

  async cancel(id: string) {
    const job = this.get(id);
    if (!job) return null;
    if (job.status === "queued") {
      return this.database.updateNovelDownloadJob(id, { status: "cancelled", error: "已由用户取消", completedAt: new Date().toISOString() });
    }
    if (job.status !== "running" || this.activeJobId !== id) return job;
    this.database.updateNovelDownloadJob(id, { status: "cancelled", error: "已由用户取消", completedAt: new Date().toISOString() });
    if (job.provider === "fanqie" && this.tomatoRemoteJobId != null) {
      await this.tomatoRequest(`/api/jobs/${this.tomatoRemoteJobId}/cancel`, { method: "POST", body: "{}" }).catch(() => undefined);
    }
    this.activeProcess?.kill("SIGINT");
    return this.get(id);
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.activeJobId) {
        const next = this.database.nextQueuedNovelDownloadJob();
        if (!next) break;
        this.activeJobId = next.id;
        await this.runJob(next).catch(() => undefined);
        this.activeJobId = null;
      }
    } finally {
      this.draining = false;
    }
  }

  private handleBridgeEvent(jobId: string, event: BridgeEvent) {
    if (event.event === "progress") {
      this.database.updateNovelDownloadJob(jobId, {
        progressCurrent: Number(event.current ?? 0),
        progressTotal: Number(event.total ?? 0),
      });
    } else if (event.event === "metadata" && event.preview && typeof event.preview === "object") {
      const preview = event.preview as NovelPreview;
      this.database.updateNovelDownloadJob(jobId, {
        title: preview.title,
        author: preview.author,
        coverUrl: preview.coverUrl,
        summary: preview.summary,
        progressTotal: Number(event.selectedTotal ?? preview.chapterCount),
      });
    } else if (typeof event.message === "string") {
      appendJobLog(this.database, jobId, `${event.message}\n`);
    }
  }

  private async runGenericJob(job: NovelDownloadJob, staging: string) {
    const result = await this.runBridge("download", {
      provider: job.provider,
      bookId: job.sourceBookId,
      sourceUrl: job.sourceUrl,
      workDir: join(this.toolRoot, "cache", job.provider, job.sourceBookId),
      outputDir: staging,
      formats: job.formats,
      rangeStart: job.rangeStart,
      rangeEnd: job.rangeEnd,
    }, (event) => this.handleBridgeEvent(job.id, event));
    return {
      files: (result.files as string[] | undefined) ?? [],
      missingChapters: (result.missingChapters as number[] | undefined) ?? [],
      downloadedChapters: Number(result.downloadedChapters ?? 0),
      total: Number(result.total ?? 0),
    };
  }

  private async configureTomato(staging: string, format: NovelDownloadFormat) {
    const config = await this.tomatoRequest("/api/config/full");
    await this.tomatoRequest("/api/config/full", {
      method: "POST",
      body: JSON.stringify({
        ...config,
        save_path: staging,
        novel_format: format,
        bulk_files: false,
        ask_format_after_download: false,
        enable_audiobook: false,
        enable_segment_comments: false,
        auto_open_downloaded_files: false,
      }),
    });
  }

  private async runTomatoJob(job: NovelDownloadJob, staging: string) {
    let downloaded = 0;
    let total = 0;
    for (const format of job.formats) {
      await this.configureTomato(staging, format);
      const created = await this.tomatoRequest("/api/jobs", {
        method: "POST",
        body: JSON.stringify({ book_id: job.sourceBookId, range_start: job.rangeStart, range_end: job.rangeEnd }),
      });
      const remoteId = Number(created.id);
      this.tomatoRemoteJobId = remoteId;
      while (true) {
        const current = this.get(job.id);
        if (!current || current.status === "cancelled") throw new Error("任务已取消");
        const listed = await this.tomatoRequest(`/api/jobs?id=${remoteId}&all=true`);
        const remote = ((listed.items as Array<Record<string, unknown>> | undefined) ?? [])[0];
        if (!remote) throw new Error("番茄组件没有返回下载任务");
        const progress = (remote.progress as Record<string, unknown> | null) ?? {};
        downloaded = Number(progress.saved_chapters ?? downloaded);
        total = Number(progress.chapter_total ?? total);
        this.database.updateNovelDownloadJob(job.id, {
          title: remote.title ? String(remote.title) : job.title,
          author: remote.author ? String(remote.author) : job.author,
          progressCurrent: downloaded,
          progressTotal: total,
        });
        const state = String(remote.state ?? "").toLowerCase();
        if (state === "done") break;
        if (state === "failed" || state === "canceled" || state === "cancelled") {
          throw new Error(String(remote.message ?? `番茄任务状态：${state}`));
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 800));
      }
      this.tomatoRemoteJobId = null;
    }
    const files = listFilesRecursive(staging).filter((path) => job.formats.includes(extname(path).slice(1).toLowerCase() as NovelDownloadFormat));
    const missingCount = Math.max(0, total - downloaded);
    const start = job.rangeStart ?? 1;
    const missingChapters = Array.from({ length: missingCount }, (_, index) => start + downloaded + index);
    return { files, missingChapters, downloadedChapters: downloaded, total };
  }

  private async runJob(job: NovelDownloadJob) {
    const now = new Date().toISOString();
    this.database.updateNovelDownloadJob(job.id, { status: "running", error: null, completedAt: null, log: `${job.log}开始下载公开免费章节…\n` });
    const staging = ensureInsideDirectory(job.outputDir, join(job.outputDir, `.dramaflow-novel-${job.id}`));
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      const result = job.provider === "fanqie"
        ? await this.runTomatoJob(job, staging)
        : await this.runGenericJob(job, staging);
      const latest = this.get(job.id);
      if (!latest || latest.status === "cancelled") return;
      const outputFiles: string[] = [];
      for (const source of result.files) {
        if (!existsSync(source) || !statSync(source).isFile() || statSync(source).size === 0) continue;
        ensureInsideDirectory(staging, source);
        const destination = uniqueDestination(job.outputDir, source);
        renameSync(source, destination);
        outputFiles.push(destination);
      }
      if (!outputFiles.length) throw new Error("没有生成可用的小说文件");
      const status = result.missingChapters.length ? "partial" : "completed";
      const completedAt = new Date().toISOString();
      const completed = this.database.updateNovelDownloadJob(job.id, {
        status,
        progressCurrent: result.total,
        progressTotal: result.total,
        downloadedChapters: result.downloadedChapters,
        missingChapters: result.missingChapters,
        outputFiles,
        error: result.missingChapters.length ? `有 ${result.missingChapters.length} 章未获取；可能是付费、空正文或平台限制` : null,
        completedAt,
        log: `${this.get(job.id)?.log ?? ""}${status === "completed" ? "下载与校验完成" : "下载完成，但存在缺章"}\n`,
      });
      if (completed) {
        this.database.upsertNovelLibraryItem({
          provider: completed.provider,
          sourceBookId: completed.sourceBookId,
          sourceUrl: completed.sourceUrl,
          title: completed.title || safeNovelFileName(basename(outputFiles[0], extname(outputFiles[0]))),
          author: completed.author,
          coverUrl: completed.coverUrl,
          summary: completed.summary,
          outputFiles,
          formats: completed.formats,
          chapterCount: completed.downloadedChapters,
          missingChapters: completed.missingChapters,
          checksumByPath: Object.fromEntries(outputFiles.map((path) => [path, fileSha256(path)])),
          componentVersion: completed.componentVersion,
        });
      }
    } catch (error) {
      const current = this.get(job.id);
      if (current?.status !== "cancelled") {
        const message = error instanceof Error ? error.message : "小说下载失败";
        this.database.updateNovelDownloadJob(job.id, {
          status: "failed",
          error: message,
          completedAt: new Date().toISOString(),
          log: `${this.get(job.id)?.log ?? ""}${message}\n`,
        });
      }
    } finally {
      this.activeProcess = null;
      this.tomatoRemoteJobId = null;
      rmSync(staging, { recursive: true, force: true });
      if (this.get(job.id)?.status === "running") {
        this.database.updateNovelDownloadJob(job.id, { status: "interrupted", error: "任务意外中断", completedAt: now });
      }
    }
  }

  stop() {
    if (this.activeJobId) {
      this.database.updateNovelDownloadJob(this.activeJobId, {
        status: "interrupted",
        error: "片场引擎已关闭，可点击重试",
        completedAt: new Date().toISOString(),
      });
    }
    this.activeProcess?.kill("SIGTERM");
    this.tomatoProcess?.kill("SIGTERM");
    this.activeProcess = null;
    this.tomatoProcess = null;
  }
}
