import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { SeriesLibraryService } from "./series-library.js";
import { formatSeriesToolMessage } from "../shared/series-tool-display.js";

export type SeriesDownloadStatus = "running" | "completed" | "failed" | "cancelled";

export interface SeriesDownloadJob {
  id: string;
  input: string;
  outputDir: string;
  threads: number;
  status: SeriesDownloadStatus;
  progressCurrent: number;
  progressTotal: number;
  successCount: number;
  failedCount: number;
  series: Array<{ title: string; episodeCount: number }>;
  log: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

type InternalJob = SeriesDownloadJob & { process: ChildProcessWithoutNullStreams | null };

const MAX_LOG_CHARS = 80_000;

function publicJob(job: InternalJob): SeriesDownloadJob {
  const view: Partial<InternalJob> = { ...job };
  delete view.process;
  view.log = formatSeriesToolMessage(job.log);
  view.error = job.error ? formatSeriesToolMessage(job.error) : null;
  return view as SeriesDownloadJob;
}

function appendLog(job: InternalJob, chunk: string) {
  job.log = `${job.log}${chunk}`.slice(-MAX_LOG_CHARS);
  job.updatedAt = new Date().toISOString();

  for (const line of job.log.slice(-20_000).split(/\r?\n/)) {
    const series = /\u5267\u540d:\s*(.+?)\s*\|\s*\u96c6\u6570:\s*(\d+)/.exec(line);
    if (series) {
      const title = series[1].trim();
      const episodeCount = Number(series[2]);
      if (!job.series.some((item) => item.title === title)) {
        job.series.push({ title, episodeCount });
      }
      job.progressTotal = Math.max(
        job.progressTotal,
        job.series.reduce((sum, item) => sum + item.episodeCount, 0),
      );
    }
    const progress = /\[\u8fdb\u5ea6\]\s*\u5df2\u5b8c\u6210\s*(\d+)\/(\d+).*?\u5931\u8d25\s*(\d+)/.exec(line);
    if (progress) {
      job.progressCurrent = Number(progress[1]);
      job.progressTotal = Number(progress[2]);
      job.failedCount = Number(progress[3]);
    }
    const finished = /\u5168\u90e8\u5b8c\u6210[:\uff1a]\s*\u6210\u529f\s*(\d+)\uff0c\u5931\u8d25\s*(\d+)/.exec(line);
    if (finished) {
      job.successCount = Number(finished[1]);
      job.failedCount = Number(finished[2]);
      job.progressCurrent = job.successCount + job.failedCount;
      job.progressTotal = Math.max(job.progressTotal, job.progressCurrent);
    }
  }
}

export class SeriesDownloader {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly scriptPath: string;

  constructor(
    scriptPath = process.env.DRAMAFLOW_SERIES_DOWNLOADER ?? resolve(process.cwd(), "vendor", "lele-guozi-down", "scripts", "download.py"),
    private readonly library?: SeriesLibraryService,
  ) {
    this.scriptPath = scriptPath;
  }

  defaultOutputDir() {
    return join(homedir(), "Desktop");
  }

  available() {
    return existsSync(this.scriptPath);
  }

  list() {
    return [...this.jobs.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(publicJob);
  }

  get(id: string) {
    const job = this.jobs.get(id);
    return job ? publicJob(job) : null;
  }

  start(input: string, outputDir: string, threads: number) {
    if (!this.available()) throw new Error("漫剧下载组件未安装");
    if (!isAbsolute(outputDir)) throw new Error("保存目录必须是绝对路径");
    mkdirSync(outputDir, { recursive: true });

    const now = new Date().toISOString();
    const job: InternalJob = {
      id: randomUUID(),
      input,
      outputDir,
      threads,
      status: "running",
      progressCurrent: 0,
      progressTotal: 0,
      successCount: 0,
      failedCount: 0,
      series: [],
      log: "",
      error: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      process: null,
    };
    this.jobs.set(job.id, job);

    const child = spawn(
      process.env.DRAMAFLOW_PYTHON ?? "python3",
      [this.scriptPath, "--confirmed", "--threads", String(threads), "--out", outputDir, input],
      { cwd: dirname(this.scriptPath), env: { ...process.env, PYTHONUNBUFFERED: "1" } },
    );
    // The downloader supports piped stdin for CLI use. The web app passes the
    // link as an argument, so close this pipe immediately; otherwise an
    // unrecognised link waits for stdin forever instead of returning an error.
    child.stdin.end();
    job.process = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => appendLog(job, chunk));
    child.stderr.on("data", (chunk: string) => appendLog(job, chunk));
    child.on("error", (error) => {
      job.status = "failed";
      job.error = error.message;
      job.completedAt = new Date().toISOString();
      job.updatedAt = job.completedAt;
      job.process = null;
    });
    child.on("close", (code, signal) => {
      if (job.status === "cancelled") return;
      job.status = code === 0 ? "completed" : "failed";
      job.error = code === 0 ? null : signal ? `下载进程被 ${signal} 终止` : `下载进程退出码 ${code ?? "unknown"}`;
      job.completedAt = new Date().toISOString();
      job.updatedAt = job.completedAt;
      job.process = null;
      if (code === 0 && this.library) {
        for (const item of job.series) {
          const rootPath = join(job.outputDir, item.title);
          if (existsSync(rootPath)) void this.library.scan(rootPath, { title: item.title, sourceUrl: job.input }).catch((error: unknown) => {
            appendLog(job, `\n[资料库登记失败] ${error instanceof Error ? error.message : String(error)}\n`);
          });
        }
      }
    });

    return publicJob(job);
  }

  cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.status !== "running" || !job.process) return publicJob(job);
    job.status = "cancelled";
    job.error = "已由用户中止";
    job.completedAt = new Date().toISOString();
    job.updatedAt = job.completedAt;
    job.process.kill("SIGINT");
    job.process = null;
    return publicJob(job);
  }

  stopAll() {
    for (const job of this.jobs.values()) {
      if (job.status === "running" && job.process) {
        job.process.kill("SIGINT");
        job.process = null;
      }
    }
  }
}
