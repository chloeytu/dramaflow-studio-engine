import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const OPENCLAW = "/opt/homebrew/bin/openclaw";
const DECLARATION_KEY = "dramaflow.ops.video-archive.v1";

type CronList = {
  jobs?: Array<{
    id: string;
    declarationKey?: string;
    enabled?: boolean;
  }>;
};

/** Keeps the video archive poller off unless a video task is actually active. */
export class VideoArchiveCronController {
  private desired: boolean | null = null;
  private applied: boolean | null = null;
  private syncing = false;

  setActive(active: boolean) {
    this.desired = active;
    void this.sync();
  }

  private async sync() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      while (this.desired !== null && this.desired !== this.applied) {
        const target = this.desired;
        const { stdout } = await execFileAsync(
          OPENCLAW,
          ["cron", "list", "--all", "--json"],
          { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
        );
        const job = (JSON.parse(stdout) as CronList).jobs?.find(
          (item) => item.declarationKey === DECLARATION_KEY,
        );
        if (!job) {
          console.warn(`找不到归档定时任务：${DECLARATION_KEY}`);
          return;
        }
        if (Boolean(job.enabled) !== target) {
          await execFileAsync(
            OPENCLAW,
            ["cron", target ? "enable" : "disable", job.id],
            { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
          );
        }
        this.applied = target;
      }
    } catch (error) {
      this.applied = null;
      console.warn(
        "同步成片归档定时任务开关失败：",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.syncing = false;
      if (this.desired !== null && this.desired !== this.applied) {
        setTimeout(() => void this.sync(), 5_000).unref();
      }
    }
  }
}
