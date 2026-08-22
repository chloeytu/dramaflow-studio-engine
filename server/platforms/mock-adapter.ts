import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  GenerationTask,
  Platform,
  PlatformSession,
} from "../../shared/types.js";
import type {
  PlatformAdapter,
  PollResult,
  SubmitResult,
} from "./types.js";

export class MockPlatformAdapter implements PlatformAdapter {
  private started = new Map<string, number>();

  constructor(
    readonly platform: Platform,
    private readonly maxConcurrency: () => number,
    private readonly completionDelay = 900,
  ) {}

  async openLogin() {}

  async inspectCapacity(localActive: number): Promise<PlatformSession> {
    return {
      platform: this.platform,
      status:
        localActive >= this.maxConcurrency() ? "busy" : "ready",
      maxConcurrency: this.maxConcurrency(),
      activeCount: localActive,
      lastCheckedAt: new Date().toISOString(),
      message: "模拟模式",
    };
  }

  async auditSubmission(task: GenerationTask) {
    return {
      passed: true,
      checks: [
        {
          id: "simulation",
          label: "模拟模式无需访问外部平台",
          passed: true,
          message: "仅验证调度状态机",
        },
      ],
      promptHash: `mock-${task.id}`,
      screenshotPath: null,
    };
  }

  async submit(task: GenerationTask): Promise<SubmitResult> {
    this.started.set(task.id, Date.now());
    return {
      remoteId: `mock-${this.platform}-${task.id}`,
      remoteUrl: `mock://${this.platform}/${task.id}`,
    };
  }

  async poll(task: GenerationTask): Promise<PollResult> {
    const started = this.started.get(task.id);
    if (!started) {
      return {
        state: "blocked",
        errorCode: "UNKNOWN_SUBMISSION",
        message: "模拟任务状态丢失",
      };
    }
    return Date.now() - started > this.completionDelay
      ? { state: "ready" }
      : { state: "generating" };
  }

  async download(_task: GenerationTask, targetPath: string) {
    mkdirSync(dirname(targetPath), { recursive: true });
    const header = Buffer.from([
      0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0,
      105, 115, 111, 109, 105, 115, 111, 50,
    ]);
    writeFileSync(targetPath, Buffer.concat([header, Buffer.alloc(4096)]));
  }

  async captureFailure() {}
}
