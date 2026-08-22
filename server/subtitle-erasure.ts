import { createHash } from "node:crypto";
import { createReadStream, existsSync, renameSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import type { GenerationTask, SubtitleEraseJob } from "../shared/types.js";
import { DramaDatabase } from "./database.js";
import { events } from "./events.js";
import { inspectVideoFile } from "./files.js";
import { BrowserManager } from "./platforms/browser.js";

const execFileAsync = promisify(execFile);
const SOUNDVIEW_URL = "https://soundviewai.com/video-workbench?activeKey=batchErase";
export const SUBTITLE_DETECTOR_VERSION = "burned-subtitles-v1";

export interface SubtitleDetection {
  hasSubtitles: boolean;
  confidence: number;
  reasons: string[];
}

export interface ResolvedSubtitleSource {
  ready: boolean;
  sourcePath: string;
  originalSourcePath: string;
  job: SubtitleEraseJob | null;
  reason?: string;
}

async function sha256(path: string) {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

export function nextSubtitleErasePath(sourcePath: string, occupied = existsSync) {
  const extension = extname(sourcePath);
  const stem = basename(sourcePath, extension).replace(/-智能擦除(?:\.\d+)?$/u, "");
  const folder = dirname(sourcePath);
  for (let suffix = 0; suffix < 10_000; suffix += 1) {
    const marker = suffix ? `-智能擦除.${suffix}` : "-智能擦除";
    const candidate = join(folder, `${stem}${marker}.mp4`);
    if (candidate !== sourcePath && !occupied(candidate)) return candidate;
  }
  throw new Error(`无法为 ${basename(sourcePath)} 分配无覆盖的字幕擦除文件名`);
}

export class SubtitleEraseCoordinator {
  private running = new Set<string>();

  constructor(
    private readonly database: DramaDatabase,
    private readonly browsers: BrowserManager,
  ) {}

  start() {
    for (const job of this.database.listSubtitleEraseJobs()) {
      const settings = this.database.getSubtitleEraseSettings(job.projectId);
      if (settings.enabled && settings.autoSubmitConfirmed &&
        ["awaiting_confirmation", "waiting_login", "uploading", "processing", "downloading", "failed"].includes(job.status)) {
        this.queue(job.id);
      }
    }
  }

  stop() {
    // Browser contexts are owned and closed by BrowserManager.
  }

  async openLogin() {
    const page = await this.browsers.sitePage("soundview", "soundviewai.com", SOUNDVIEW_URL, "soundview");
    await page.goto(SOUNDVIEW_URL, { waitUntil: "domcontentloaded" });
    await this.browsers.activate(page);
  }

  async resolveSource(task: GenerationTask): Promise<ResolvedSubtitleSource> {
    const sourcePath = task.outputPath;
    if (!sourcePath || !existsSync(sourcePath)) {
      return { ready: false, sourcePath: sourcePath ?? "", originalSourcePath: sourcePath ?? "", job: null,
        reason: "原始视频文件离线" };
    }
    const settings = this.database.getSubtitleEraseSettings(task.projectId);
    if (!settings.enabled) {
      return { ready: true, sourcePath, originalSourcePath: sourcePath, job: null };
    }
    const inspected = await inspectVideoFile(sourcePath);
    const durationSec = await this.videoDuration(sourcePath);
    const detectionKey = createHash("sha256").update(JSON.stringify({
      checksum: inspected.checksum, version: SUBTITLE_DETECTOR_VERSION, model: settings.detectionModel,
    })).digest("hex");
    let job = this.database.ensureSubtitleEraseJob({
      projectId: task.projectId, taskId: task.id, episodeNumber: task.episodeNumber,
      shotNumber: task.shotNumber, sourcePath, sourceChecksum: inspected.checksum,
      sourceDurationSec: durationSec, detectionKey,
    });
    if (job.detectionKey !== detectionKey && job.status !== "completed") {
      job = this.database.updateSubtitleEraseJob(job.id, {
        status: "pending_detection", detectionKey, detectedHasSubtitles: null,
        detectionConfidence: 0, detectionReasons: [], errorMessage: null,
      })!;
    }
    if (job.status === "completed" && job.processedPath && existsSync(job.processedPath)) {
      const processed = await inspectVideoFile(job.processedPath).catch(() => null);
      if (processed && (!job.processedChecksum || processed.checksum === job.processedChecksum)) {
        return { ready: true, sourcePath: job.processedPath, originalSourcePath: sourcePath, job };
      }
      job = this.database.updateSubtitleEraseJob(job.id, {
        status: "failed", errorMessage: "已擦除素材离线或校验和不一致，未使用该文件",
      })!;
    }
    if (job.status === "no_subtitles") {
      return { ready: true, sourcePath, originalSourcePath: sourcePath, job };
    }
    if (job.status === "pending_detection" || job.status === "detecting") {
      job = this.detect(job);
      if (job.status === "no_subtitles") {
        return { ready: true, sourcePath, originalSourcePath: sourcePath, job };
      }
    }
    if (job.status === "awaiting_confirmation" && settings.autoSubmitConfirmed) this.queue(job.id);
    const reason = job.status === "needs_review"
      ? "字幕判断不确定，需人工确认有无字幕"
      : job.status === "awaiting_confirmation"
        ? "检测到硬字幕，等待确认 SoundView 积分消费（约 50 积分/分钟）"
        : job.status === "waiting_login"
          ? "SoundView 尚未登录，请先打开登录窗口"
          : job.status === "failed" ? `字幕擦除失败：${job.errorMessage ?? "未知错误"}`
            : "字幕擦除处理中";
    return { ready: false, sourcePath, originalSourcePath: sourcePath, job, reason };
  }

  resolveDetection(jobId: string, hasSubtitles: boolean) {
    const job = this.database.getSubtitleEraseJob(jobId);
    if (!job) throw new Error("字幕擦除任务不存在");
    const updated = this.database.updateSubtitleEraseJob(jobId, {
      detectedHasSubtitles: hasSubtitles, detectionConfidence: 1,
      detectionReasons: [hasSubtitles ? "人工确认存在硬字幕" : "人工确认没有硬字幕"],
      status: hasSubtitles ? "awaiting_confirmation" : "no_subtitles", errorMessage: null,
    })!;
    const settings = this.database.getSubtitleEraseSettings(job.projectId);
    if (hasSubtitles && settings.autoSubmitConfirmed) this.queue(jobId);
    events.publish("subtitle-erase.updated", { projectId: job.projectId, jobId });
    return updated;
  }

  retry(jobId: string) {
    const job = this.database.getSubtitleEraseJob(jobId);
    if (!job) throw new Error("字幕擦除任务不存在");
    this.database.updateSubtitleEraseJob(jobId, { status: "awaiting_confirmation", errorMessage: null });
    this.queue(jobId);
    return this.database.getSubtitleEraseJob(jobId);
  }

  queue(jobId: string) {
    if (this.running.has(jobId)) return;
    this.running.add(jobId);
    void this.process(jobId).catch((error) => {
      const job = this.database.getSubtitleEraseJob(jobId);
      const submissionUncertain = Boolean(job && ["processing", "downloading"].includes(job.status));
      this.database.updateSubtitleEraseJob(jobId, {
        status: submissionUncertain ? "needs_reconcile" : "failed",
        errorMessage: submissionUncertain
          ? `提交后状态不确定，请先在 SoundView 我的作品中核对，系统不会自动重提：${error instanceof Error ? error.message : String(error)}`
          : error instanceof Error ? error.message : String(error),
      });
      if (job) events.publish("subtitle-erase.updated", { projectId: job.projectId, jobId });
    }).finally(() => this.running.delete(jobId));
  }

  private detect(job: SubtitleEraseJob) {
    const updated = this.database.updateSubtitleEraseJob(job.id, {
      status: "needs_review", detectedHasSubtitles: null, detectionConfidence: 0,
      detectionReasons: ["不调用外部模型接口，等待 Codex 检查画面或人工确认"],
      errorMessage: "硬字幕判断已切换为 Codex 桌面检查，不使用 OpenAI API Key",
    })!;
    events.publish("subtitle-erase.updated", { projectId: job.projectId, jobId: job.id });
    return updated;
  }

  private async videoDuration(path: string) {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-of", "default=nk=1:nw=1", path,
    ]);
    const duration = Number(stdout.trim());
    if (!duration) throw new Error(`无法读取视频时长：${basename(path)}`);
    return duration;
  }

  private async process(jobId: string) {
    let job = this.database.getSubtitleEraseJob(jobId);
    if (!job) return;
    const settings = this.database.getSubtitleEraseSettings(job.projectId);
    if (!settings.enabled || !settings.autoSubmitConfirmed) return;
    const size = statSync(job.sourcePath).size;
    if (size > 1024 * 1024 * 1024) throw new Error("SoundView 单文件上限为 1024 MB");
    if (job.sourceDurationSec > 600.1) throw new Error("SoundView 单条视频最长为 10 分钟");
    if (!/\.(mp4|mov|m4v)$/i.test(job.sourcePath)) throw new Error("SoundView 只接受 MP4、MOV 或 M4V 视频");
    const { stdout: streamJson } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
      "-of", "json", job.sourcePath,
    ]);
    const stream = (JSON.parse(streamJson) as { streams?: Array<{ width?: number; height?: number }> }).streams?.[0];
    const shortEdge = Math.min(Number(stream?.width ?? 0), Number(stream?.height ?? 0));
    const longEdge = Math.max(Number(stream?.width ?? 0), Number(stream?.height ?? 0));
    if (!shortEdge || shortEdge > 1080 || longEdge > 1920) {
      throw new Error(`SoundView 当前最高支持 1080p，素材为 ${stream?.width ?? 0}×${stream?.height ?? 0}`);
    }
    const page = await this.browsers.sitePage("soundview", "soundviewai.com", SOUNDVIEW_URL, "soundview");
    await page.goto(SOUNDVIEW_URL, { waitUntil: "domcontentloaded" });
    const body = await page.locator("body").innerText().catch(() => "");
    if (!/剩余积分/.test(body)) {
      this.database.updateSubtitleEraseJob(jobId, { status: "waiting_login", errorMessage: "请登录 SoundView" });
      await this.browsers.activate(page);
      return;
    }
    if (!["processing", "downloading"].includes(job.status)) {
      this.database.updateSubtitleEraseJob(jobId, { status: "uploading", errorMessage: null });
      let input = page.locator('input[type="file"]').last();
      if (await input.count() === 0) {
        const trigger = page.getByText("智能擦除", { exact: true }).last();
        if (await trigger.count()) await trigger.click();
        input = page.locator('input[type="file"]').last();
      }
      await input.waitFor({ state: "attached", timeout: 20_000 });
      await input.setInputFiles(job.sourcePath);
      const next = page.getByRole("button", { name: "下一步", exact: true }).last();
      await next.waitFor({ state: "visible", timeout: 30_000 });
      await next.click();
      const start = page.getByRole("button", { name: "开始擦除", exact: true }).last();
      await start.waitFor({ state: "visible", timeout: 30_000 });
      // A click from this point can consume points. Persist the uncertainty
      // boundary first so a crash cannot cause an automatic duplicate submit.
      this.database.updateSubtitleEraseJob(jobId, { status: "processing", errorMessage: null });
      await start.click();
      for (const label of ["确认", "确认擦除", "立即擦除", "确定"]) {
        const confirm = page.getByRole("button", { name: label, exact: true }).last();
        if (await confirm.isVisible().catch(() => false)) {
          await confirm.click();
          break;
        }
      }
      await page.waitForTimeout(2_000);
      const submittedText = await page.locator("body").innerText().catch(() => "");
      const escaped = basename(job.sourcePath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const remoteTaskId = submittedText.match(new RegExp(`【(\\d+)】[^\\n]*${escaped}`))?.[1] ?? null;
      job = this.database.updateSubtitleEraseJob(jobId, {
        status: "processing", remoteTaskId, errorMessage: null,
      })!;
      events.publish("subtitle-erase.updated", { projectId: job.projectId, jobId });
    }
    const sourceName = basename(job.sourcePath);
    for (let attempt = 0; attempt < 480; attempt += 1) {
      if (attempt > 0) {
        await page.waitForTimeout(30_000);
        await page.goto(SOUNDVIEW_URL, { waitUntil: "domcontentloaded" }).catch(() => undefined);
      }
      const card = page.locator("div").filter({ hasText: sourceName })
        .filter({ hasText: /下载|已完成|处理完成/ }).last();
      if (!await card.count()) continue;
      const downloadButton = card.getByText("下载", { exact: true }).last();
      if (!await downloadButton.isVisible().catch(() => false)) continue;
      this.database.updateSubtitleEraseJob(jobId, { status: "downloading" });
      const downloadPromise = page.waitForEvent("download", { timeout: 30_000 });
      await downloadButton.click();
      const download = await downloadPromise;
      const outputPath = nextSubtitleErasePath(job.sourcePath);
      const partialPath = `${outputPath}.${job.id}.partial`;
      await download.saveAs(partialPath);
      await inspectVideoFile(partialPath);
      await execFileAsync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-xerror", "-i", partialPath,
        "-map", "0:v:0", "-f", "null", "-",
      ], { maxBuffer: 16 * 1024 * 1024 });
      renameSync(partialPath, outputPath);
      const processedChecksum = await sha256(outputPath);
      this.database.updateSubtitleEraseJob(jobId, {
        status: "completed", processedPath: outputPath, processedChecksum, errorMessage: null,
      });
      events.publish("subtitle-erase.completed", {
        projectId: job.projectId, taskId: job.taskId, jobId, outputPath,
      });
      return;
    }
    throw new Error("SoundView 处理等待超过 4 小时，请检查网站任务状态后重试");
  }
}
