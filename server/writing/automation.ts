import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DramaDatabase } from "../database.js";
import { parseStoryboardDocument } from "../storyboards.js";

const MAX_DIAGNOSTIC_CHARS = 1_000_000;
const MAX_RUN_MS = 2 * 60 * 60 * 1000;

export class WritingAutomationCoordinator {
  private readonly jobs = new Map<string, ChildProcessWithoutNullStreams>();

  constructor(private readonly database: DramaDatabase) {}

  private codexExecutable() {
    const configured = process.env.DRAMAFLOW_CODEX_EXECUTABLE;
    const candidates = [
      configured,
      "/Applications/Codex.app/Contents/Resources/codex",
      "/Applications/ChatGPT.app/Contents/Resources/codex",
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
    ].filter((value): value is string => Boolean(value));
    return candidates.find((value) => existsSync(value)) ?? "codex";
  }

  private sha256(path: string) {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  }

  private normalizeOutputEnvelope(
    run: { contractRevision: string; projectId: string; stage: string; manifestPath: string },
    output: { kind: string; jsonPath: string; markdownPath: string; textPaths?: string[] },
  ) {
    const parsed = JSON.parse(readFileSync(output.jsonPath, "utf8")) as Record<string, unknown>;
    if (run.stage === "shot_breakdown") {
      const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
        parameters?: {
          artifactVersion?: number;
          breakdownMode?: "15s" | "30s";
          secondsPerShot?: 15 | 30;
          episodeTargets?: Array<{ episode: number; targetSeconds: number }>;
        };
      };
      const targets = new Map(
        (manifest.parameters?.episodeTargets ?? []).map((item) => [item.episode, item.targetSeconds]),
      );
      const episodes = (output.textPaths ?? []).map((path) => {
        if (!existsSync(path)) throw new Error(`回填拆镜不存在：${path}`);
        const episode = Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0);
        const shotCount = parseStoryboardDocument(readFileSync(path, "utf8")).length;
        return {
          episode,
          targetSeconds: Math.max(1, Number(targets.get(episode) ?? 1)),
          shotCount,
          cleanTextPath: path,
        };
      }).sort((left, right) => left.episode - right.episode);
      if (episodes.length !== 5 || episodes.some((item) => !Number.isInteger(item.episode) || item.episode < 1)) {
        throw new Error("拆镜产物必须包含连续五集 TXT");
      }
      const mode = manifest.parameters?.breakdownMode ?? "15s";
      const envelope = {
        schemaVersion: "1.0",
        artifactId: typeof parsed.artifactId === "string" ? parsed.artifactId : randomUUID(),
        artifactType: output.kind,
        version: Number(parsed.version ?? manifest.parameters?.artifactVersion ?? 1),
        projectId: run.projectId,
        generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : new Date().toISOString(),
        sourceManifestSha256: this.sha256(run.manifestPath),
        markdownSha256: this.sha256(output.markdownPath),
        status: "awaiting_human",
        data: {
          batchStart: episodes[0].episode,
          batchEnd: episodes.at(-1)!.episode,
          breakdownMode: mode,
          secondsPerShot: manifest.parameters?.secondsPerShot ?? (mode === "30s" ? 30 : 15),
          episodes,
        },
      };
      writeFileSync(output.jsonPath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
      return;
    }
    if (run.contractRevision !== "dramaflow-season-v4") return;
    const existingData = parsed.data && typeof parsed.data === "object"
      ? parsed.data as Record<string, unknown>
      : null;
    if ((existingData?.contractRevision ?? parsed.contractRevision) !== "dramaflow-season-v4") return;

    const data = { ...(existingData ?? parsed) } as Record<string, unknown>;
    if (run.stage === "architecture_review") {
      data.issues = Array.isArray(data.issues)
        ? data.issues
        : (Array.isArray(data.blockingFindings)
            ? data.blockingFindings
            : (Array.isArray(data.blockingIssues) ? data.blockingIssues : []));
      if (!data.downstreamGate || typeof data.downstreamGate !== "object") {
        data.downstreamGate = { unitOutliningAllowed: Boolean(data.unitOutliningAllowed) };
      }
    }
    if (["cross_unit_review", "adaptation_review"].includes(run.stage) && !Array.isArray(data.issues)) {
      data.issues = Array.isArray(data.blockingFindings)
        ? data.blockingFindings
        : (Array.isArray(data.findings) ? data.findings : []);
    }

    const envelope = {
      schemaVersion: "1.0",
      artifactId: typeof parsed.artifactId === "string" ? parsed.artifactId : randomUUID(),
      artifactType: output.kind,
      version: Number(parsed.artifactVersion ?? parsed.version ?? 1),
      projectId: run.projectId,
      generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : new Date().toISOString(),
      sourceManifestSha256: this.sha256(run.manifestPath),
      markdownSha256: this.sha256(output.markdownPath),
      status: "awaiting_human",
      data,
    };
    writeFileSync(output.jsonPath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
  }

  private async recoverCompletedOutput(runId: string) {
    const run = this.database.getWritingRun(runId);
    if (!run || run.outputArtifactId || ["awaiting_human", "approved"].includes(run.status)) return false;
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      manifestId: string;
      projectId: string;
      callback: { url: string; token: string; tokenHeader: string };
      expectedOutputs: Array<{
        kind: string;
        jsonPath: string;
        markdownPath: string;
        textPaths?: string[];
      }>;
    };
    const output = manifest.expectedOutputs[0];
    if (!output || !existsSync(output.jsonPath) || !existsSync(output.markdownPath)) return false;
    this.normalizeOutputEnvelope(run, output);
    const envelope = JSON.parse(readFileSync(output.jsonPath, "utf8")) as {
      artifactId?: string;
      version?: number;
    };
    const textFiles = (output.textPaths ?? []).map((path) => {
      if (!existsSync(path)) throw new Error(`回填正文不存在：${path}`);
      return { path, sha256: this.sha256(path) };
    });
    const response = await fetch(manifest.callback.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [manifest.callback.tokenHeader]: manifest.callback.token,
      },
      body: JSON.stringify({
        schemaVersion: "1.0",
        runId,
        manifestId: manifest.manifestId,
        projectId: manifest.projectId,
        artifactType: output.kind,
        artifactId: envelope.artifactId || `${output.kind}-${runId}`,
        version: Number(envelope.version ?? 1),
        status: "awaiting_human",
        jsonPath: output.jsonPath,
        markdownPath: output.markdownPath,
        jsonSha256: this.sha256(output.jsonPath),
        markdownSha256: this.sha256(output.markdownPath),
        ...(textFiles.length ? { textFiles } : {}),
      }),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 4000);
      throw new Error(`本机自动回填校验失败：${detail || response.status}`);
    }
    return true;
  }

  launch(runId: string) {
    if (this.jobs.has(runId)) return false;
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    if (run.outputArtifactId || ["awaiting_human", "approved"].includes(run.status)) return false;
    if (run.status === "failed") throw new Error("失败任务必须先创建正式重试，不能原地重启");
    if (!run.codexDeepLink) throw new Error("写作任务缺少 Codex 执行提示词");
    const project = this.database.getProject(run.projectId);
    if (!project) throw new Error("写作项目不存在");

    const prompt = new URL(run.codexDeepLink).searchParams.get("prompt");
    if (!prompt) throw new Error("写作任务缺少可执行提示词");
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      parameters?: { codexModelRoute?: { model?: string; reasoningEffort?: string } };
    };
    const route = (manifest.parameters?.codexModelRoute ?? {}) as {
      model?: string;
      reasoningEffort?: string;
    };
    const args = [
      "exec", "--ephemeral", "--skip-git-repo-check", "--ignore-rules",
      "--sandbox", "workspace-write",
      ...(route.model ? ["--model", route.model] : []),
      ...(route.reasoningEffort
        ? ["--config", `model_reasoning_effort="${route.reasoningEffort}"`]
        : []),
      "-C", project.rootPath, "-",
    ];
    const child = spawn(this.codexExecutable(), args, {
      cwd: project.rootPath,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    this.jobs.set(run.id, child);
    this.database.updateWritingRun(run.id, {
      status: "running",
      progressCurrent: Math.max(0, run.progressCurrent),
      progressTotal: run.progressTotal || 4,
      progressMessage: run.stage === "source_scope_scan"
        ? "后台扫描已启动，正在读取第221–959章授权切片"
        : "Codex 后台执行已启动",
      heartbeatAt: new Date().toISOString(),
      errorMessage: null,
    });

    let diagnostics = "";
    const collect = (chunk: Buffer) => {
      diagnostics = `${diagnostics}${chunk.toString("utf8")}`.slice(-MAX_DIAGNOSTIC_CHARS);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.stdin.end(prompt);
    // Sandboxed workers can write valid local outputs but cannot always reach
    // the loopback callback. Poll the immutable output paths from the trusted
    // core process and perform the callback here as soon as validation passes.
    // Partial files simply fail this attempt and are retried while the worker
    // is still active.
    let recoveryInFlight = false;
    const recoveryPoll = setInterval(async () => {
      if (recoveryInFlight) return;
      recoveryInFlight = true;
      try {
        if (await this.recoverCompletedOutput(run.id)) child.kill("SIGTERM");
      } catch {
        // The worker may still be writing or validating. Its close handler
        // remains responsible for surfacing a final validation error.
      } finally {
        recoveryInFlight = false;
      }
    }, 5_000);
    const timeout = setTimeout(() => {
      clearInterval(recoveryPoll);
      child.kill("SIGTERM");
      const current = this.database.getWritingRun(run.id);
      if (current && !current.outputArtifactId && current.status !== "failed") {
        this.database.updateWritingRun(run.id, {
          status: "failed",
          errorMessage: "Codex 后台执行超过2小时，已停止；可从失败任务创建重试",
          progressMessage: "后台执行超时",
          heartbeatAt: new Date().toISOString(),
        });
      }
    }, MAX_RUN_MS);
    child.on("error", (error) => {
      clearInterval(recoveryPoll);
      clearTimeout(timeout);
      this.jobs.delete(run.id);
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: `无法启动本机 Codex：${error.message}`,
        progressMessage: "后台执行启动失败",
        heartbeatAt: new Date().toISOString(),
      });
    });
    child.on("close", async (code) => {
      clearInterval(recoveryPoll);
      clearTimeout(timeout);
      this.jobs.delete(run.id);
      writeFileSync(join(dirname(run.manifestPath), "codex-background.log"), diagnostics, "utf8");
      const current = this.database.getWritingRun(run.id);
      if (!current || current.outputArtifactId || ["awaiting_human", "approved", "failed"].includes(current.status)) return;
      try {
        if (await this.recoverCompletedOutput(run.id)) return;
      } catch (error) {
        this.database.updateWritingRun(run.id, {
          status: "failed",
          errorMessage: error instanceof Error ? error.message : "本机自动回填失败",
          progressMessage: "生成完成，但本机回填校验失败",
          heartbeatAt: new Date().toISOString(),
        });
        return;
      }
      const tail = diagnostics.trim().split("\n").filter(Boolean).slice(-6).join("\n");
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: tail || `Codex 后台执行未回填产物（退出码 ${code ?? "未知"}）`,
        progressMessage: "后台执行未完成回填",
        heartbeatAt: new Date().toISOString(),
      });
    });
    return true;
  }

  recoverQueuedRuns() {
    const projectIds = new Set(this.database.listProjects().map((project) => project.id));
    const launched: string[] = [];
    for (const projectId of projectIds) {
      for (const run of this.database.listWritingRuns(projectId)) {
        if (run.status !== "queued" || run.outputArtifactId || !run.codexDeepLink) continue;
        try {
          if (this.launch(run.id)) launched.push(run.id);
        } catch {
          // A malformed historical run remains visible and retryable; startup
          // recovery must not prevent the rest of DramaFlow from loading.
        }
      }
    }
    return launched;
  }

  recoverInterruptedRuns() {
    const recovered: string[] = [];
    for (const project of this.database.listProjects()) {
      for (const run of this.database.listWritingRuns(project.id)) {
        if (!["running", "validating"].includes(run.status) || run.outputArtifactId) continue;
        const lastActivity = Date.parse(run.heartbeatAt ?? run.updatedAt);
        // The Codex worker is a separate local process and can survive a core
        // hot restart. Keep its run recoverable for the same two-hour window
        // as launch timeout; immutable callback validation remains decisive.
        if (Number.isFinite(lastActivity) && Date.now() - lastActivity < MAX_RUN_MS) continue;
        this.database.updateWritingRun(run.id, {
          status: "failed",
          errorMessage: "片场引擎重启时检测到后台执行已中断；点击扫描按钮会从不可变 manifest 创建正式重试",
          progressMessage: "后台执行已中断，可重试",
          heartbeatAt: new Date().toISOString(),
        });
        recovered.push(run.id);
      }
    }
    return recovered;
  }

  stopAll() {
    for (const child of this.jobs.values()) child.kill("SIGTERM");
    this.jobs.clear();
  }
}
