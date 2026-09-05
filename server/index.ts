import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { API_HOST, API_PORT, APP_DATA_DIR, DATABASE_PATH } from "./config.js";
import { DramaDatabase } from "./database.js";
import { buildApp } from "./app.js";
import { BrowserManager } from "./platforms/browser.js";
import { WebPlatformAdapter, platformConfigs } from "./platforms/web-adapter.js";
import { JimengCanvasAdapter } from "./platforms/jimeng-canvas-adapter.js";
import { JimengCliAdapter } from "./platforms/jimeng-cli-adapter.js";
import { JimengRouterAdapter, type JimengBackend } from "./platforms/jimeng-router-adapter.js";
import { XiaoyunqueCliAdapter } from "./platforms/xiaoyunque-cli-adapter.js";
import {
  XiaoyunqueRouterAdapter,
  type XiaoyunqueBackend,
} from "./platforms/xiaoyunque-router-adapter.js";
import { MockPlatformAdapter } from "./platforms/mock-adapter.js";
import type { Platform } from "../shared/types.js";
import type { PlatformAdapter } from "./platforms/types.js";
import { Scheduler } from "./scheduler.js";
import { VideoArchiveCronController } from "./video-archive-cron.js";
import { CodexAssetGenerator } from "./codex-asset-generator.js";
import { CodexStoryboardGenerator } from "./codex-storyboard-generator.js";
import { GrsaiApiStoryboardGenerator } from "./grsai-storyboard-generator.js";
import { RoughCutCoordinator } from "./rough-cuts.js";
import { SubtitleEraseCoordinator } from "./subtitle-erasure.js";
import { StoryboardAutomationCoordinator } from "./storyboard-automation.js";
import { ControlCenter } from "./control-center.js";
import { TaskboardService } from "./taskboard-service.js";
import { EnsembleBlockingAutomationCoordinator } from "./ensemble-blocking-automation.js";

mkdirSync(APP_DATA_DIR, { recursive: true });
const normalizedDatabasePath = resolve(DATABASE_PATH);
mkdirSync(dirname(normalizedDatabasePath), { recursive: true });
const coreLockPath = `${normalizedDatabasePath}.core.lock`;
const coreOwnerToken = randomUUID();
const coreLeaseDatabase = new DatabaseSync(normalizedDatabasePath);
coreLeaseDatabase.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;");
coreLeaseDatabase.exec(`
  CREATE TABLE IF NOT EXISTS core_instance_leases (
    name TEXT PRIMARY KEY,
    owner_token TEXT NOT NULL,
    pid INTEGER NOT NULL,
    acquired_at TEXT NOT NULL,
    heartbeat_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )
`);
const CORE_LEASE_MS = 60_000;
function acquireCoreProcessLock() {
  const acquiredAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + CORE_LEASE_MS).toISOString();
  coreLeaseDatabase.exec("BEGIN IMMEDIATE");
  try {
    const result = coreLeaseDatabase.prepare(
      `INSERT INTO core_instance_leases(name, owner_token, pid, acquired_at, heartbeat_at, expires_at)
       VALUES ('dramaflow-core', ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         owner_token = excluded.owner_token,
         pid = excluded.pid,
         acquired_at = excluded.acquired_at,
         heartbeat_at = excluded.heartbeat_at,
         expires_at = excluded.expires_at
       WHERE core_instance_leases.expires_at <= excluded.acquired_at`,
    ).run(coreOwnerToken, process.pid, acquiredAt, acquiredAt, expiresAt);
    if (Number(result.changes) !== 1) {
      throw new Error("片场引擎核心已有有效执行租约，已拒绝第二实例恢复/提交任务");
    }
    coreLeaseDatabase.exec("COMMIT");
    writeFileSync(coreLockPath, JSON.stringify({
      pid: process.pid,
      ownerToken: coreOwnerToken,
      startedAt: acquiredAt,
      expiresAt,
    }), { mode: 0o600 });
  } catch (error) {
    try { coreLeaseDatabase.exec("ROLLBACK"); } catch { /* transaction was already closed */ }
    coreLeaseDatabase.close();
    throw error;
  }
}
acquireCoreProcessLock();
const coreLeaseHeartbeat = setInterval(() => {
  const heartbeatAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + CORE_LEASE_MS).toISOString();
  try {
    const result = coreLeaseDatabase.prepare(
      `UPDATE core_instance_leases SET heartbeat_at = ?, expires_at = ?
       WHERE name = 'dramaflow-core' AND owner_token = ?`,
    ).run(heartbeatAt, expiresAt, coreOwnerToken);
    if (Number(result.changes) !== 1) {
      console.error("[DramaFlow] 核心执行租约已丢失，正在停止当前实例以避免双主。");
      process.kill(process.pid, "SIGTERM");
    }
  } catch (error) {
    console.error(`[DramaFlow] 核心租约心跳失败：${error instanceof Error ? error.message : String(error)}`);
  }
}, 10_000);
function releaseCoreProcessLock() {
  clearInterval(coreLeaseHeartbeat);
  try {
    coreLeaseDatabase.prepare(
      "DELETE FROM core_instance_leases WHERE name = 'dramaflow-core' AND owner_token = ?",
    ).run(coreOwnerToken);
  } catch { /* the expiring database lease remains authoritative */ }
  try {
    const existing = JSON.parse(readFileSync(coreLockPath, "utf8")) as { ownerToken?: string };
    if (existing.ownerToken === coreOwnerToken) unlinkSync(coreLockPath);
  } catch { /* diagnostic lock files are non-authoritative */ }
  try { coreLeaseDatabase.close(); } catch { /* already closed */ }
}
const database = new DramaDatabase();
const controlCenter = new ControlCenter(database);
const browsers = new BrowserManager();
const taskboardService = new TaskboardService();

const liveAdapters = new Map<Platform, PlatformAdapter>();
const mockAdapters = new Map<Platform, MockPlatformAdapter>();

function maxConcurrency(platform: Platform) {
  return (
    database.platforms().find((item) => item.platform === platform)
      ?.maxConcurrency ?? 1
  );
}

const jimengCanvasAdapter = new JimengCanvasAdapter(
    browsers,
    () => maxConcurrency("jimeng"),
    (projectId, accountId) => {
      const project = projectId ? database.getProject(projectId) : null;
      if (accountId === "account2") return project?.jimengCanvasUrl2 ?? "";
      return (
        project?.jimengCanvasUrl || database.setting("jimengCanvasUrl", "")
      );
    },
    database,
    (accountId) =>
      accountId === "account2" ? "jimeng-account2" : "default",
  );
const jimengCliAdapter = new JimengCliAdapter(() => maxConcurrency("jimeng"), database);
liveAdapters.set(
  "jimeng",
  new JimengRouterAdapter(
    jimengCanvasAdapter,
    jimengCliAdapter,
    () => database.setting<JimengBackend>("jimengBackend", "canvas"),
  ),
);
const xiaoyunqueCanvasAdapter = new WebPlatformAdapter(
    browsers,
    platformConfigs.xiaoyunque,
    () => maxConcurrency("xiaoyunque"),
    (projectId, accountId) => {
      const project = projectId ? database.getProject(projectId) : null;
      if (accountId === "account2") {
        return project?.xiaoyunqueCanvasUrl2 ?? "";
      }
      return (
        project?.xiaoyunqueCanvasUrl ||
        database.setting("xiaoyunqueCanvasUrl", "")
      );
    },
    (accountId) =>
      accountId === "account2" ? "xiaoyunque-account2" : "default",
  );
const xiaoyunqueCliAdapter = new XiaoyunqueCliAdapter(
  () => maxConcurrency("xiaoyunque"),
  database,
);
liveAdapters.set(
  "xiaoyunque",
  new XiaoyunqueRouterAdapter(
    xiaoyunqueCanvasAdapter,
    xiaoyunqueCliAdapter,
    () => database.setting<XiaoyunqueBackend>("xiaoyunqueBackend", "canvas"),
  ),
);

for (const platform of ["jimeng", "xiaoyunque"] as const) {
  mockAdapters.set(
    platform,
    new MockPlatformAdapter(platform, () => maxConcurrency(platform)),
  );
}

const adapter = (platform: Platform) =>
  database.setting("simulationMode", false)
    ? mockAdapters.get(platform)!
    : liveAdapters.get(platform)!;

const scheduler = new Scheduler(database, adapter, controlCenter, new VideoArchiveCronController());
const assetGenerator = new CodexAssetGenerator(database, controlCenter);
const storyboardGenerator = new CodexStoryboardGenerator(database);
const grsaiStoryboardGenerator = new GrsaiApiStoryboardGenerator(
  database,
);
const storyboardAutomationCoordinator = new StoryboardAutomationCoordinator(
  database,
  assetGenerator,
  grsaiStoryboardGenerator,
);
const ensembleBlockingAutomationCoordinator = new EnsembleBlockingAutomationCoordinator(database);
const subtitleEraseCoordinator = new SubtitleEraseCoordinator(database, browsers);
const roughCutCoordinator = new RoughCutCoordinator(database, subtitleEraseCoordinator);
const migrationSafeMode = process.env.DRAMAFLOW_MIGRATION_SAFE_MODE === "1";
if (migrationSafeMode) {
  console.warn(
    "[DramaFlow] 迁移安全模式已启用：不会轮询、提交、下载、粗剪或启动故事板自动化。",
  );
}
const app = await buildApp({
  database,
  scheduler,
  adapter,
  loginAdapter: (platform) => liveAdapters.get(platform)!,
  assetGenerator,
  storyboardGenerator,
  grsaiStoryboardGenerator,
  storyboardAutomationCoordinator,
  ensembleBlockingAutomationCoordinator,
  roughCutCoordinator,
  subtitleEraseCoordinator,
  controlCenter,
});

let shutdownPromise: Promise<void> | null = null;
const shutdown = () => shutdownPromise ??= (async () => {
  taskboardService.stop();
  await scheduler.stop();
  roughCutCoordinator.stop();
  subtitleEraseCoordinator.stop();
  storyboardGenerator.close();
  storyboardAutomationCoordinator.stop();
  await browsers.close();
  await app.close();
  database.close();
  releaseCoreProcessLock();
})();

process.on("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.on("SIGTERM", () => void shutdown().finally(() => process.exit(0)));

await app.listen({ host: API_HOST, port: API_PORT });
taskboardService.start();

if (!migrationSafeMode) {
  scheduler.start();
  subtitleEraseCoordinator.start();
  roughCutCoordinator.start();
}

// Storyboard automation may immediately launch a queued Codex worker or
// resume asset/storyboard generation. Start it only after the callback API is
// listening; otherwise a fast worker can finish against a closed local port
// and leave a fully generated batch forever stuck before asset extraction.
if (!migrationSafeMode) storyboardAutomationCoordinator.start();
