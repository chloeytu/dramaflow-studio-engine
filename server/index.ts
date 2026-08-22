import { mkdirSync } from "node:fs";
import { API_HOST, API_PORT, APP_DATA_DIR } from "./config.js";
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
import { CodexAssetGenerator } from "./codex-asset-generator.js";
import { CodexStoryboardGenerator } from "./codex-storyboard-generator.js";
import { GrsaiApiStoryboardGenerator } from "./grsai-storyboard-generator.js";
import { RoughCutCoordinator } from "./rough-cuts.js";
import { SubtitleEraseCoordinator } from "./subtitle-erasure.js";
import { StoryboardAutomationCoordinator } from "./storyboard-automation.js";
import { ControlCenter } from "./control-center.js";

mkdirSync(APP_DATA_DIR, { recursive: true });
const database = new DramaDatabase();
const controlCenter = new ControlCenter(database);
const browsers = new BrowserManager();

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
const jimengCliAdapter = new JimengCliAdapter(() => maxConcurrency("jimeng"));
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

const scheduler = new Scheduler(database, adapter, controlCenter);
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
const subtitleEraseCoordinator = new SubtitleEraseCoordinator(database, browsers);
const roughCutCoordinator = new RoughCutCoordinator(database, subtitleEraseCoordinator);
const migrationSafeMode = process.env.DRAMAFLOW_MIGRATION_SAFE_MODE === "1";
if (!migrationSafeMode) {
  scheduler.start();
  subtitleEraseCoordinator.start();
  roughCutCoordinator.start();
} else {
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
  roughCutCoordinator,
  subtitleEraseCoordinator,
  controlCenter,
});

const shutdown = async () => {
  scheduler.stop();
  roughCutCoordinator.stop();
  subtitleEraseCoordinator.stop();
  storyboardGenerator.close();
  storyboardAutomationCoordinator.stop();
  await browsers.close();
  database.close();
  await app.close();
};

process.on("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.on("SIGTERM", () => void shutdown().finally(() => process.exit(0)));

await app.listen({ host: API_HOST, port: API_PORT });

// Storyboard automation may immediately launch a queued Codex worker or
// resume asset/storyboard generation. Start it only after the callback API is
// listening; otherwise a fast worker can finish against a closed local port
// and leave a fully generated batch forever stuck before asset extraction.
if (!migrationSafeMode) storyboardAutomationCoordinator.start();
