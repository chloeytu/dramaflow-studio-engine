import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const WORKSPACE = join(
  REPO_ROOT,
  "ops",
  "openclaw",
  "agent-workspace",
);
const OPENCLAW = "/opt/homebrew/bin/openclaw";
const NODE = "/opt/homebrew/bin/node";
const AGENT_ID = "dramaflow-ops";
const common = [
  "--agent",
  AGENT_ID,
  "--command-cwd",
  REPO_ROOT,
  "--no-deliver",
];

function run(args, options = {}) {
  return execFileSync(OPENCLAW, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function json(args) {
  return JSON.parse(run(args));
}

const agents = json(["agents", "list", "--json"]);
if (!agents.some((agent) => agent.id === AGENT_ID)) {
  run(
    [
      "agents",
      "add",
      AGENT_ID,
      "--non-interactive",
      "--workspace",
      WORKSPACE,
      "--model",
      "volcengine-plan/doubao-seed-2.0-lite",
    ],
    { inherit: true },
  );
}
run(
  [
    "agents",
    "set-identity",
    "--agent",
    AGENT_ID,
    "--name",
    "片场值守",
    "--emoji",
    "🛰️",
  ],
  { inherit: true },
);

run(
  [
    "cron",
    "add",
    "--name",
    "DramaFlow 成片下载归档",
    "--display-name",
    "DramaFlow 成片下载归档（零模型调用）",
    "--description",
    "仅在存在生成任务时每 2 分钟扫描即梦和小云雀画布，校验后按集数和 Shot 下载归档；空闲时自动停用，不提交生成、不覆盖文件。",
    "--declaration-key",
    "dramaflow.ops.video-archive.v1",
    "--every",
    "2m",
    "--disabled",
    "--command-argv",
    JSON.stringify([NODE, "scripts/openclaw-archive-videos.mjs"]),
    "--timeout-seconds",
    "300",
    "--output-max-bytes",
    "4096",
    ...common,
    "--json",
  ],
  { inherit: true },
);

run(
  [
    "cron",
    "add",
    "--name",
    "DramaFlow 运行巡检",
    "--display-name",
    "DramaFlow 运行巡检（零模型调用）",
    "--description",
    "每 5 分钟检查核心服务、队列、平台、卡滞与已登记文件；只写本地报告。",
    "--declaration-key",
    "dramaflow.ops.monitor.v1",
    "--every",
    "5m",
    "--command-argv",
    JSON.stringify([NODE, "scripts/openclaw-ops.mjs", "monitor"]),
    "--timeout-seconds",
    "60",
    "--output-max-bytes",
    "4096",
    ...common,
    "--json",
  ],
  { inherit: true },
);

run(
  [
    "cron",
    "add",
    "--name",
    "DramaFlow 每日归档审计",
    "--display-name",
    "DramaFlow 每日归档审计（零模型调用）",
    "--description",
    "每天生成交付文件清单，并对新增或变化文件计算 SHA-256。",
    "--declaration-key",
    "dramaflow.ops.archive-audit.v1",
    "--cron",
    "30 3 * * *",
    "--tz",
    "Asia/Shanghai",
    "--command-argv",
    JSON.stringify([NODE, "scripts/openclaw-ops.mjs", "daily-audit"]),
    "--timeout-seconds",
    "1800",
    "--output-max-bytes",
    "8192",
    ...common,
    "--json",
  ],
  { inherit: true },
);

console.log("OpenClaw DramaFlow agent and cron declarations are installed.");
