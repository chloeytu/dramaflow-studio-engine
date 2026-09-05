import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { APP_DATA_DIR } from "./config.js";

export const TASKBOARD_PORT = Number(process.env.DRAMAFLOW_TASKBOARD_PORT ?? 47824);
export const TASKBOARD_ORIGIN = `http://127.0.0.1:${TASKBOARD_PORT}`;
export const TASKBOARD_MODE = process.env.DRAMAFLOW_TASKBOARD_EMBEDDED ?? "readonly";

const taskboardRoot = resolve(
  process.env.DRAMAFLOW_TASKBOARD_ROOT
    ?? join(process.cwd(), "tools", "dashi-taskboard-dramaflow"),
);
const taskboardData = resolve(
  process.env.DRAMAFLOW_TASKBOARD_DATA_DIR
    ?? join(APP_DATA_DIR, "taskboard"),
);
const taskboardDatabase = join(taskboardData, "taskboard.sqlite");

function migrateExistingDatabaseOnce() {
  if (existsSync(taskboardDatabase)) return;
  const existing = join(
    homedir(),
    "Library",
    "Application Support",
    "Codex Taskboard",
    "taskboard.sqlite",
  );
  if (!existsSync(existing)) return;
  mkdirSync(dirname(taskboardDatabase), { recursive: true });
  copyFileSync(existing, taskboardDatabase);
  console.log(`[DramaFlow] 已将原 Taskboard 数据复制到独立数据库：${taskboardDatabase}`);
}

export class TaskboardService {
  #child: ChildProcess | null = null;

  start() {
    if (TASKBOARD_MODE === "off" || TASKBOARD_MODE === "0" || this.#child) return;
    const entry = join(taskboardRoot, "server", "index.mjs");
    const staticEntry = join(taskboardRoot, "dist", "web", "index.html");
    if (!existsSync(entry) || !existsSync(staticEntry)) {
      console.warn(`[DramaFlow] Dashi 尚未构建，保留旧任务中心回退：${taskboardRoot}`);
      return;
    }
    migrateExistingDatabaseOnce();
    mkdirSync(taskboardData, { recursive: true });
    this.#child = spawn(process.execPath, [entry], {
      cwd: taskboardRoot,
      env: {
        ...process.env,
        CODEX_TASKBOARD_HOST: "127.0.0.1",
        CODEX_TASKBOARD_PORT: String(TASKBOARD_PORT),
        CODEX_TASKBOARD_DATA_DIR: taskboardData,
        CODEX_TASKBOARD_VERSION: "dramaflow-v1",
        DRAMAFLOW_CORE_URL: `http://127.0.0.1:${process.env.DRAMAFLOW_API_PORT ?? 4317}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#child.stdout?.on("data", (chunk) => process.stdout.write(`[Taskboard] ${chunk}`));
    this.#child.stderr?.on("data", (chunk) => process.stderr.write(`[Taskboard] ${chunk}`));
    this.#child.once("exit", (code, signal) => {
      console.warn(`[DramaFlow] Taskboard 已停止（code=${code ?? "-"}, signal=${signal ?? "-"}），旧任务中心仍可回退。`);
      this.#child = null;
    });
  }

  stop() {
    const child = this.#child;
    this.#child = null;
    if (child && !child.killed) child.kill("SIGTERM");
  }
}
