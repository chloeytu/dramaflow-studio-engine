import type {
  GenerationTask,
  PlatformAccountId,
  Platform,
  TaskStatus,
} from "../shared/types.js";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { now } from "./config.js";
import { DramaDatabase } from "./database.js";
import { events } from "./events.js";
import {
  debugPathFor,
  outputPathFor,
  tempDownloadPath,
  validateAndMoveVideo,
} from "./files.js";
import type { PlatformAdapter } from "./platforms/types.js";
import { PlatformError } from "./platforms/types.js";
import { ControlCenter } from "./control-center.js";
import { ContentSafetyPreflight } from "./content-safety-preflight.js";

const ACTIVE: TaskStatus[] = ["submitting", "generating", "downloading"];
const SUCCESS_TERMINAL: TaskStatus[] = [
  "awaiting_review",
  "approved",
];
const ATTENTION_TERMINAL: TaskStatus[] = ["failed", "blocked", "needs_reconcile"];

function createPromptFingerprint(prompt: string) {
  return createHash("sha256").update(prompt.trim()).digest("hex");
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private readonly idleWaiters: Array<() => void> = [];
  private readonly contentPreflight: ContentSafetyPreflight;

  constructor(
    private readonly database: DramaDatabase,
    private readonly adapters: (platform: Platform) => PlatformAdapter,
    private readonly control = new ControlCenter(database),
    private readonly videoArchiveCron?: { setActive(active: boolean): void },
  ) {
    this.contentPreflight = new ContentSafetyPreflight(database);
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    this.syncVideoArchiveCron();
    this.timer = setInterval(() => void this.tick(), 1500);
    void this.tick();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    return this.ticking ? new Promise<void>((resolve) => this.idleWaiters.push(resolve)) : Promise.resolve();
  }

  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      this.releaseRetries();
      this.publishTaskHeartbeats();
      const runningBatches = this.database.runningBatches();
      // Fill the live batch before walking historical active tasks. A paused
      // batch may retain stale `generating` rows that require slow browser
      // reconciliation; polling those first used to starve newly queued work
      // indefinitely even when the platform reported free capacity.
      for (const batch of runningBatches) {
        try {
          await this.fillSlots(batch.id);
        } catch (error) {
          this.reportError("capacity_or_submission", error, batch.id);
        }
      }
      // Prompt assembly is an exclusive browser phase. A queued `ready` row
      // is not active browser work: it can remain queued simply because every
      // concurrency slot is occupied. Blocking polls on `ready` creates a
      // deadlock because completed generations can never release those slots.
      // Only an actual in-flight `submitting` row suppresses polling.
      const promptAssemblyPending = runningBatches.some(
        (batch) =>
          this.database.batchTasks(batch.id, ["submitting"]).some(
            (task) => Date.now() - Date.parse(task.updatedAt) < 120_000,
          ),
      );
      if (!promptAssemblyPending) {
        for (const batch of this.database.pollableBatches()) {
          await this.pollActive(batch.id);
        }
      }
      for (const batch of runningBatches) {
        this.completeIfDone(batch.id);
      }
    } catch (error) {
      this.reportError("tick", error);
    } finally {
      this.ticking = false;
      for (const resolve of this.idleWaiters.splice(0)) resolve();
      if (!this.stopped) this.syncVideoArchiveCron();
    }
  }

  private reportError(stage: string, error: unknown, subjectId?: string) {
    events.publish("scheduler.error", {
      stage, subjectId,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  private submissionStillCurrent(task: GenerationTask, batchId: string) {
    if (this.stopped || this.database.getBatch(batchId)?.status !== "running") return false;
    const current = this.database.getTask(task.id);
    return current?.status === "ready" && JSON.stringify(current) === JSON.stringify(task);
  }

  private publishTaskHeartbeats() {
    const tasks = this.database.listTasks(
      `WHERE t.status IN (${ACTIVE.map(() => "?").join(",")})`,
      ACTIVE,
    );
    for (const task of tasks) {
      const latest = this.control.listProgress("task", task.id, 1)[0];
      if (latest && Date.now() - Date.parse(latest.createdAt) < 60_000) continue;
      this.control.addProgress({
        subjectType: "task",
        subjectId: task.id,
        kind: "heartbeat",
        message: `任务仍在运行：${task.status}`,
        metadata: {
          status: task.status,
          platform: task.assignedPlatform ?? task.platform,
          updatedAt: task.updatedAt,
        },
      });
    }
  }

  private syncVideoArchiveCron() {
    if (!this.videoArchiveCron || this.database.setting("simulationMode", false)) return;
    const active = this.database.listTasks(
      `WHERE t.status IN (${ACTIVE.map(() => "?").join(",")})`,
      ACTIVE,
    );
    this.videoArchiveCron.setActive(active.length > 0);
  }

  private releaseRetries() {
    const tasks = this.database.listTasks(
      "WHERE t.status = 'retry_wait' AND t.next_retry_at <= ?",
      [now()],
    );
    for (const task of tasks) {
      const retryDownload = task.errorCode === "DOWNLOAD_FAILED";
      this.database.updateTask(task.id, {
        // A failed download must never submit and charge for a new video.
        // Keep the confirmed remote result and retry only its download.
        status: retryDownload ? "downloading" : "ready",
        nextRetryAt: null,
        errorCode: retryDownload ? task.errorCode : null,
        errorMessage: retryDownload ? task.errorMessage : null,
      });
      events.publish("task.updated", { taskId: task.id });
      this.control.addProgress({
        subjectType: "task",
        subjectId: task.id,
        kind: "stage_completed",
        message: retryDownload ? "已进入安全下载重试" : "重试等待结束，重新进入发送前审核",
        metadata: { retryCount: task.retryCount, retryDownload },
      });
    }
  }

  private async pollActive(batchId: string) {
    const tasks = this.database.batchTasks(batchId, [
      "generating",
      "downloading",
      "submitting",
    ]);
    for (const task of tasks) {
      if (!task.assignedPlatform) continue;
      if (task.status === "submitting") {
        // A submitting row belongs to an in-flight `fillSlots()` call. A hot
        // reload can momentarily expose it to the restarted scheduler, but it
        // must not be rewritten while the browser-side submission may still
        // complete. The submit path has its own 90-second reconciliation.
        if (Date.now() - Date.parse(task.updatedAt) < 120_000) continue;
        this.database.updateTask(task.id, {
          status: "needs_reconcile",
          errorCode: "UNKNOWN_SUBMISSION",
          errorMessage: "提交过程被中断，已阻止自动重复提交",
        });
        continue;
      }
      if (task.status === "generating") {
        let result;
        try {
          result = await this.adapters(task.assignedPlatform).poll(task);
        } catch (error) {
          // A failed status read is not a failed generation. Keep its remote
          // identity and let other tasks progress without spending retry credits.
          this.reportError("poll", error, task.id);
          continue;
        }
        // Submission retries can replace remoteId while an older poll is still
        // in flight. Never let that stale result fail, download, or otherwise
        // mutate the newer remote generation.
        const current = this.database.getTask(task.id);
        if (
          current?.status !== "generating" ||
          current.remoteId !== task.remoteId
        ) {
          continue;
        }
        if (result.state === "generating") continue;
        if (result.state === "blocked") {
          this.database.updateTask(task.id, {
            status: "needs_reconcile",
            errorCode: result.errorCode ?? "UNKNOWN_SUBMISSION",
            errorMessage: result.message ?? "需要人工对账",
          });
          events.publish("task.updated", { taskId: task.id });
          continue;
        }
        if (result.state === "failed") {
          await this.handleFailure(
            task,
            result.errorCode ?? "NETWORK",
            result.message ?? "生成失败",
            // Regeneration can charge again even inside the same conversation.
            // A human-approved retry must create the next submission explicitly.
            false,
          );
          continue;
        }
        this.database.updateTask(task.id, { status: "downloading" });
        events.publish("task.updated", { taskId: task.id });
      }
      const fresh = this.database.getTask(task.id);
      if (fresh?.status === "downloading") await this.download(fresh);
    }
  }

  private async fillSlots(batchId: string) {
    const batch = this.database.getBatch(batchId);
    if (!batch || batch.status !== "running" || this.stopped) return;
    for (const platform of ["jimeng", "xiaoyunque"] as const) {
      const readyTasks = this.database
        .batchTasks(batchId, ["ready"])
        .filter(
          (task) =>
            task.platform === platform ||
            (task.platform === "auto" && task.assignedPlatform == null),
        );
      const activeTasks = this.database.listTasks(
        `WHERE t.assigned_platform = ? AND t.status IN (${ACTIVE.map(() => "?").join(",")})`,
        [platform, ...ACTIVE],
      );
      // Do not create/navigate a platform browser when this batch has neither
      // work for that platform nor an active task to monitor. In particular,
      // a Jimeng-only batch must never keep popping Xiaoyunque's login page.
      if (!readyTasks.length && !activeTasks.length) continue;
      const accountScopes: PlatformAccountId[] = [
        ...new Set(
          [...readyTasks, ...activeTasks].map((task) =>
            platform === "jimeng"
              ? task.jimengAccountId
              : task.xiaoyunqueAccountId,
          ),
        ),
      ];
      for (const accountId of accountScopes) {
        if (platform === "jimeng" && accountId === "account2") {
          const enabledAt = this.database.setting<string | null>(
            "jimengAccount2EnabledAt",
            null,
          );
          if (enabledAt && Date.now() < Date.parse(enabledAt)) continue;
        }
        const localActive = activeTasks.filter(
          (task) =>
            (platform === "jimeng"
              ? task.jimengAccountId
              : task.xiaoyunqueAccountId) === accountId,
        ).length;
        let capacity;
        try {
          capacity = await this.adapters(platform).inspectCapacity(localActive, batch.projectId, accountId);
        } catch (error) {
          this.reportError("capacity", error, `${platform}:${accountId}`);
          continue;
        }
        this.database.updatePlatform(platform, capacity);
        events.publish("platform.updated", capacity);
        if (capacity.status !== "ready") continue;
        const open = Math.max(
          0,
          capacity.maxConcurrency - Math.max(capacity.activeCount, localActive),
        );
        const candidates = readyTasks
          .filter(
            (task) =>
              (platform === "jimeng"
                ? task.jimengAccountId
                : task.xiaoyunqueAccountId) === accountId,
          )
          .slice(0, open);
        for (const task of candidates) {
          const safeToContinue = await this.submit(task, platform, batchId);
          if (!safeToContinue) return;
        }
      }
    }
  }

  private async submit(
    task: GenerationTask,
    platform: Platform,
    batchId: string,
  ) {
    if (!this.submissionStillCurrent(task, batchId)) return false;
    let preparedTask = task;
    let audit;
    try {
      preparedTask = platform === "jimeng"
        ? (this.database.syncTaskAssetsFromStoryboardShot(task.id) ?? task)
        : task;
      audit = await this.adapters(platform).auditSubmission({
        ...preparedTask,
        assignedPlatform: platform,
      });
      const promptScan = this.contentPreflight.scanText(preparedTask.prompt);
      audit = {
        ...audit,
        passed: audit.passed && promptScan.status === "passed",
        checks: [
          ...audit.checks,
          {
            id: "content_safety_terms",
            label: "本地提示词受限词预检",
            passed: promptScan.status === "passed",
            message: promptScan.status === "passed"
              ? `已按 ${String(promptScan.metadata.policyTermCount ?? 0)} 条本地规则扫描`
              : promptScan.findings.map((finding) => finding.message).join("；"),
          },
        ],
      };
    } catch (error) {
      audit = {
        passed: false,
        checks: [
          {
            id: "audit_runtime",
            label: "发送前审核执行",
            passed: false,
            message: error instanceof Error ? error.message : String(error),
          },
        ],
        promptHash: "",
        screenshotPath: null,
      };
    }
    // Pause, edits, archive and another claimant may all happen while the
    // platform audit awaits I/O. An audit only authorizes its exact snapshot.
    if (!this.submissionStillCurrent(preparedTask, batchId)) return false;
    this.database.addSubmissionAudit(preparedTask.id, platform, audit);
    events.publish("task.audit", {
      taskId: preparedTask.id,
      platform,
      passed: audit.passed,
      checks: audit.checks,
    });
    if (!audit.passed) {
      const failures = audit.checks
        .filter((item) => !item.passed)
        .map((item) => `${item.label}：${item.message}`)
        .join("；");
      this.database.updateTask(preparedTask.id, {
        status: "blocked",
        assignedPlatform: platform,
        errorCode: "SUBMISSION_AUDIT_FAILED",
        errorMessage: `发送前审核未通过：${failures}`,
      });
      const incident = this.control.recordIncident({
        projectId: preparedTask.projectId,
        taskId: preparedTask.id,
        platform,
        stage: "submission_audit",
        errorCode: "SUBMISSION_AUDIT_FAILED",
        message: failures,
        evidence: {
          promptHash: createPromptFingerprint(preparedTask.prompt),
          assets: preparedTask.assets.map((asset) => ({
            id: asset.id, kind: asset.kind, path: asset.path,
          })),
          checks: audit.checks,
        },
      });
      this.control.addProgress({
        subjectType: "task",
        subjectId: preparedTask.id,
        kind: "blocked",
        message: incident.quarantined
          ? "相同发送前故障已重复两次，停止盲目重试并等待 Codex 诊断"
          : `发送前审核阻断：${failures}`,
        metadata: { incidentId: incident.id, fingerprint: incident.fingerprint },
      });
      events.publish("task.updated", { taskId: preparedTask.id });
      // Preserve shot order. Never skip a failed prompt and continue filling
      // later shots, which makes the canvas appear to jump ahead even though
      // nothing was submitted. Pause the batch at the first audit failure.
      this.database.setBatchStatus(batchId, "paused");
      events.publish("batch.paused", {
        batchId,
        reason: "submission_audit_failed",
        message: `SH${String(preparedTask.shotNumber).padStart(3, "0")}：${failures}`,
      });
      return false;
    }
    const attempt = this.database.claimTaskForSubmission(preparedTask, batchId, platform);
    if (!attempt) return false;
    this.syncVideoArchiveCron();
    events.publish("task.updated", { taskId: preparedTask.id });
    this.control.addProgress({
      subjectType: "task",
      subjectId: preparedTask.id,
      kind: "started",
      message: `开始向${platform === "jimeng" ? "即梦" : "小云雀"}提交`,
      metadata: { platform, batchId },
    });
    try {
      const result = await this.adapters(platform).submit({
        ...preparedTask,
        assignedPlatform: platform,
      });
      this.database.finishAttempt(attempt, "submitted", result.remoteId);
      this.database.updateTask(preparedTask.id, {
        status: "generating",
        remoteId: result.remoteId,
        remoteUrl: result.remoteUrl,
      });
      events.publish("task.updated", { taskId: preparedTask.id });
      this.control.addProgress({
        subjectType: "task",
        subjectId: preparedTask.id,
        kind: "awaiting_platform",
        message: "平台已确认提交，等待生成完成",
        metadata: { platform, remoteId: result.remoteId, remoteUrl: result.remoteUrl },
      });
      return true;
    } catch (error) {
      const platformError =
        error instanceof PlatformError && error.code !== "NETWORK"
          ? error
          : new PlatformError(
              "UNKNOWN_SUBMISSION",
              error instanceof Error ? error.message : "提交结果未知，需先对账",
              false,
            );
      this.database.finishAttempt(
        attempt,
        "failed",
        null,
        platformError.code,
        platformError.message,
      );
      await this.handleFailure(
        { ...preparedTask, assignedPlatform: platform },
        platformError.code,
        platformError.message,
        platformError.retryable,
      );
      if (
        [
          "SITE_CHANGED",
          "LOGIN_REQUIRED",
          "CAPTCHA",
          "UNKNOWN_SUBMISSION",
        ].includes(
          platformError.code,
        )
      ) {
        this.tripBatchInterlock(
          batchId,
          platform,
          `${platformError.code}：${platformError.message}`,
        );
        return false;
      }
      return true;
    }
  }

  private tripBatchInterlock(
    batchId: string,
    platform: Platform,
    message: string,
  ) {
    const batch = this.database.getBatch(batchId);
    if (batch?.status === "running") {
      this.database.setBatchStatus(batchId, "paused");
      events.publish("batch.paused", {
        batchId,
        reason: "submission_safety_interlock",
        message,
      });
    }
    this.database.updatePlatform(platform, {
      status: "blocked",
      message: `安全联锁：${message}`,
    });
    events.publish("platform.updated", {
      platform,
      status: "blocked",
      message,
    });
  }

  private async download(task: GenerationTask) {
    const platform = task.assignedPlatform!;
    const project = this.database.getProject(task.projectId)!;
    const temp = tempDownloadPath(task.id);
    const stillCurrent = () => {
      const current = this.database.getTask(task.id);
      return current?.status === "downloading" && current.remoteId === task.remoteId;
    };
    try {
      await this.adapters(platform).download(task, temp);
      if (!stillCurrent()) return;
      const destination = outputPathFor(project, task, platform);
      const artifact = await validateAndMoveVideo(temp, destination);
      if (!stillCurrent()) return;
      this.database.addArtifact(
        task.id,
        destination,
        artifact.size,
        artifact.checksum,
      );
      this.database.updateTask(task.id, {
        status: "awaiting_review",
        outputPath: destination,
        errorCode: null,
        errorMessage: null,
      });
      events.publish("task.downloaded", { taskId: task.id, destination });
      this.control.addProgress({
        subjectType: "task",
        subjectId: task.id,
        kind: "awaiting_review",
        message: "成片已下载、校验并登记，等待质量验收",
        metadata: { destination, checksum: artifact.checksum, size: artifact.size },
      });
    } catch (error) {
      if (!stillCurrent()) return;
      await this.handleFailure(
        task,
        "DOWNLOAD_FAILED",
        error instanceof Error ? error.message : "下载失败",
        true,
      );
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }

  private async handleFailure(
    task: GenerationTask,
    code: string,
    message: string,
    retryable: boolean,
  ) {
    const fresh = this.database.getTask(task.id);
    if (!fresh) return;
    const retryCount = fresh.retryCount + 1;
    const project = this.database.getProject(task.projectId);
    let screenshot: string | null = null;
    if (project && task.assignedPlatform) {
      screenshot = debugPathFor(project, task, "error.png");
      await this.adapters(task.assignedPlatform).captureFailure(task, screenshot).catch(() => undefined);
    }
    if (JSON.stringify(this.database.getTask(task.id)) !== JSON.stringify(fresh)) return;
    const incident = this.control.recordIncident({
      projectId: task.projectId,
      taskId: task.id,
      platform: task.assignedPlatform,
      stage: fresh.status,
      errorCode: code,
      message,
      evidence: {
        screenshot,
        retryCount,
        promptHash: createPromptFingerprint(task.prompt),
        assetChecksums: task.assets.map((asset) => ({
          id: asset.id,
          kind: asset.kind,
          path: asset.path,
        })),
        remoteId: task.remoteId,
        remoteUrl: task.remoteUrl,
      },
    });
    let status: TaskStatus = "failed";
    let nextRetryAt: string | null = null;
    if (code === "UNKNOWN_SUBMISSION") status = "needs_reconcile";
    else if (incident.quarantined) status = "blocked";
    else if (code === "LOGIN_REQUIRED" || code === "CAPTCHA") status = "blocked";
    else if (retryable && retryCount <= fresh.maxRetries) {
      status = "retry_wait";
      nextRetryAt = new Date(
        Date.now() + 15_000 * 2 ** (retryCount - 1),
      ).toISOString();
    }
    const finalMessage = incident.quarantined
      ? `${message}（同类故障已重复 ${incident.occurrenceCount} 次，已停止盲目重试并进入 Codex 诊断）`
      : status === "failed" && retryable
        ? `${message}（已连续失败 ${retryCount} 次，请检查剧情、提示词、参考图或平台审核）`
        : message;
    this.database.updateTask(task.id, {
      status,
      retryCount,
      nextRetryAt,
      errorCode: code,
      errorMessage: finalMessage,
    });
    events.publish("task.failed", {
      taskId: task.id,
      status,
      code,
      message: finalMessage,
      incidentId: incident.id,
      fingerprint: incident.fingerprint,
    });
    this.control.addProgress({
      subjectType: "task",
      subjectId: task.id,
      kind: status === "retry_wait" ? "stage_completed" : status === "blocked" ? "blocked" : "failed",
      message: finalMessage,
      metadata: {
        incidentId: incident.id,
        fingerprint: incident.fingerprint,
        occurrenceCount: incident.occurrenceCount,
        nextRetryAt,
      },
    });
  }

  private completeIfDone(batchId: string) {
    const batch = this.database.getBatch(batchId);
    if (!batch || batch.status !== "running") return;
    const tasks = this.database.batchTasks(batchId);
    if (
      tasks.some((task) => ATTENTION_TERMINAL.includes(task.status)) &&
      tasks.every((task) =>
        [...SUCCESS_TERMINAL, ...ATTENTION_TERMINAL].includes(task.status)
      )
    ) {
      this.database.setBatchStatus(batchId, "paused");
      events.publish("batch.paused", {
        batchId,
        reason: "terminal_task_attention",
        message: "批次含失败、阻断或待对账任务，已暂停等待处理",
      });
      return;
    }
    if (
      tasks.length > 0 &&
      tasks.every((task) => SUCCESS_TERMINAL.includes(task.status))
    ) {
      this.database.setBatchStatus(batchId, "completed");
      events.publish("batch.completed", { batchId });
    }
  }
}
