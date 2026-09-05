import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { assertProjectWritable } from "../project-folders.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DramaDatabase } from "../database.js";
import { parseStoryboardDocument } from "../storyboards.js";
import { buildCodexExecArgs, codexExecutable } from "../codex-runtime.js";
import { WRITING_RUNTIME_POLICY } from "../agent-policy.js";
import { events } from "../events.js";
import { assertKnowledgeContextAvailable } from "../knowledge-project-context.js";
import { acceptBuilderRunOutput, builderFailureCategory, executionMode, prepareBuilderExecution, prepareDevelopmentExecution,
  prepareSeasonReviewExecution, readBuilderManifest } from "./builder-execution.js";
import { BUILDER_CONTRACT } from "./builder-store.js";
import type { BuilderMechanismRetriever } from "./builder-skill.js";
import { developmentActionKinds, developmentInput, type DevelopmentActionKind } from "./builder-development.js";

const MAX_DIAGNOSTIC_CHARS = 1_000_000;
const MAX_RUN_MS = WRITING_RUNTIME_POLICY.maxRuntimeMs;
const MAX_SHOT_BREAKDOWN_RUN_MS = WRITING_RUNTIME_POLICY.maxShotBreakdownRuntimeMs;
const RUNTIME_LEASE_FILENAME = "runtime-lease.json";
const defaultTextProviderAdapter = () => resolve(process.env.DRAMAFLOW_ROOT || process.cwd(), "scripts/adapters/screenplay-text-provider.py");
function isBuilderRun(run: { contractRevision: string; manifestPath: string }) {
  if (run.contractRevision !== BUILDER_CONTRACT) return false;
  try { return JSON.parse(readFileSync(run.manifestPath, "utf8")).schema === "script-builder-run/v1"; }
  catch { return false; }
}

function runtimeLeasePath(run: { manifestPath: string }) {
  return join(dirname(run.manifestPath), RUNTIME_LEASE_FILENAME);
}

function readRuntimeLease(run: { id: string; manifestPath: string }) {
  try {
    const parsed = JSON.parse(readFileSync(runtimeLeasePath(run), "utf8")) as {
      runId?: unknown;
      pid?: unknown;
      startedAt?: unknown;
    };
    const pid = Number(parsed.pid);
    const startedAt = typeof parsed.startedAt === "string" ? parsed.startedAt : "";
    if (parsed.runId !== run.id || !Number.isInteger(pid) || pid <= 0 || !Number.isFinite(Date.parse(startedAt))) {
      return null;
    }
    return { pid, startedAt };
  } catch {
    return null;
  }
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runtimeLimitMs(run: { stage: string }) {
  return run.stage === "shot_breakdown" ? MAX_SHOT_BREAKDOWN_RUN_MS : MAX_RUN_MS;
}

export function shotBreakdownFileProgress(manifestPath: string) {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      expectedOutputs?: Array<{ textPaths?: string[] }>;
    };
    const paths = manifest.expectedOutputs?.[0]?.textPaths ?? [];
    const completed = paths.filter((path) => {
      if (!existsSync(path)) return false;
      try { return parseStoryboardDocument(readFileSync(path, "utf8")).length > 0; }
      catch { return false; }
    }).length;
    return { completed, total: paths.length };
  } catch {
    return { completed: 0, total: 0 };
  }
}

function targetedRemakeEpisodes(run: { stage: string; manifestPath: string } | null) {
  if (!run || run.stage !== "shot_breakdown") return null;
  try {
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      parameters?: { remakeEpisodeNumbers?: unknown[] };
    };
    const episodes = new Set(
      (manifest.parameters?.remakeEpisodeNumbers ?? [])
        .map(Number)
        .filter((episode) => Number.isInteger(episode) && episode > 0),
    );
    return episodes.size ? episodes : null;
  } catch {
    return null;
  }
}

export function disjointTargetedRemakes(
  incoming: { stage: string; manifestPath: string },
  activeRuns: Array<{ stage: string; manifestPath: string } | null>,
) {
  const incomingEpisodes = targetedRemakeEpisodes(incoming);
  if (!incomingEpisodes) return false;
  return activeRuns.every((activeRun) => {
    const activeEpisodes = targetedRemakeEpisodes(activeRun);
    return Boolean(activeEpisodes) && ![...incomingEpisodes].some((episode) => activeEpisodes!.has(episode));
  });
}

const coordinators = new WeakMap<DramaDatabase, WritingAutomationCoordinator>();
export function writingAutomationFor(database: DramaDatabase) {
  let coordinator = coordinators.get(database);
  if (!coordinator) {
    coordinator = new WritingAutomationCoordinator(database);
    coordinators.set(database, coordinator);
  }
  return coordinator;
}

export class WritingAutomationCoordinator {
  private readonly jobs = new Map<string, {
    projectId: string;
    child: ChildProcessWithoutNullStreams;
    done: Promise<void>;
    stop(): void;
  }>();
  private stopping = false;
  private queueTimer: NodeJS.Timeout | null = null;
  private readonly preparations = new Map<string, Promise<{ run: ReturnType<DramaDatabase["getWritingRun"]>; launched: boolean; queued: boolean }>>();

  private scheduleQueueCheck() {
    if (this.stopping || this.queueTimer) return;
    this.queueTimer = setTimeout(() => {
      this.queueTimer = null;
      try {
        this.recoverInterruptedRuns();
        this.recoverQueuedRuns();
      } catch (error) {
        events.publish("writing.automation.error", { message: String(error) });
      }
    }, 5_000);
    this.queueTimer.unref();
  }

  constructor(private readonly database: DramaDatabase, private readonly testSeams: {
    textProviderAdapter?: string;
    retrieveMechanisms?: BuilderMechanismRetriever;
  } = {}) {
    // A queued manifest may be for a desktop handoff. Only an explicit launch
    // request authorizes unattended execution, including after a restart.
    database.db.exec(`CREATE TABLE IF NOT EXISTS writing_background_queue (
      run_id TEXT PRIMARY KEY REFERENCES writing_runs(id) ON DELETE CASCADE,
      requested_at TEXT NOT NULL
    )`);
  }

  prepareAndLaunchBuilder(projectId: string, batchStart: number, retrieveMechanisms?: BuilderMechanismRetriever) {
    const key = `${projectId}:${batchStart}`;
    const existing = this.preparations.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const run = await prepareBuilderExecution(this.database, projectId, batchStart,
        { retrieveMechanisms: retrieveMechanisms ?? this.testSeams.retrieveMechanisms });
      const launched = this.launch(run.id);
      const current = this.database.getWritingRun(run.id);
      return { run: current, launched, queued: !launched && current?.status === "queued" };
    })();
    this.preparations.set(key, pending);
    void pending.finally(() => this.preparations.delete(key)).catch(() => undefined);
    return pending;
  }

  prepareAndLaunchSeasonReview(projectId: string, retrieveMechanisms?: BuilderMechanismRetriever) {
    const key = `${projectId}:season-review`;
    const existing = this.preparations.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const run = await prepareSeasonReviewExecution(this.database, projectId,
        { retrieveMechanisms: retrieveMechanisms ?? this.testSeams.retrieveMechanisms });
      const launched = this.launch(run.id);
      const current = this.database.getWritingRun(run.id);
      return { run: current, launched, queued: !launched && current?.status === "queued" };
    })();
    this.preparations.set(key, pending);
    void pending.finally(() => this.preparations.delete(key)).catch(() => undefined);
    return pending;
  }

  prepareAndLaunchDevelopment(projectId: string, kind: DevelopmentActionKind, batchStart?: number,
    retrieveMechanisms?: BuilderMechanismRetriever) {
    const key = `${projectId}:development:${kind}:${batchStart ?? 1}`;
    const existing = this.preparations.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const recovered=await this.recoverLatestCompletedDevelopmentOutput(projectId,kind,batchStart);
      if(recovered)return {run:recovered,launched:false,queued:false};
      const run = await prepareDevelopmentExecution(this.database, projectId, kind,
        { batchStart, retrieveMechanisms: retrieveMechanisms ?? this.testSeams.retrieveMechanisms });
      const launched = this.launch(run.id);
      const current = this.database.getWritingRun(run.id);
      return { run: current, launched, queued: !launched && current?.status === "queued" };
    })();
    this.preparations.set(key, pending);
    void pending.finally(() => this.preparations.delete(key)).catch(() => undefined);
    return pending;
  }

  private async recoverLatestCompletedDevelopmentOutput(projectId:string,kind:DevelopmentActionKind,batchStart?:number) {
    const input=developmentInput(this.database,projectId,kind,batchStart);
    const start=kind==="scenes_draft"&&"batchStart" in input?Number(input.batchStart):1;
    const rows=this.database.db.prepare("SELECT id FROM writing_runs WHERE project_id=? AND status='failed' AND contract_revision=? AND output_artifact_id IS NULL ORDER BY created_at DESC LIMIT 20").all(projectId,BUILDER_CONTRACT) as Array<{id:string}>;
    for(const row of rows) {
      const run=this.database.getWritingRun(row.id);if(!run||!isBuilderRun(run))continue;
      try {
        const manifest=readBuilderManifest(run);
        if(manifest.action.kind!==kind||manifest.batchStart!==start||manifest.inputChecksum!==input.inputChecksum||!existsSync(manifest.outputPath)||!existsSync(manifest.transportReceiptPath))continue;
        const transport=JSON.parse(readFileSync(manifest.transportReceiptPath,"utf8")) as {status?:unknown};
        if(transport.status!=="completed")continue;
        if(await this.recoverCompletedOutput(run.id,{allowFailedCompletedTransport:true}))return this.database.getWritingRun(run.id);
      } catch(error) {
        this.database.updateWritingRun(run.id,{status:"failed",errorMessage:`完整模型回执本机重验未通过：${error instanceof Error?error.message:String(error)}`,
          progressMessage:"旧回执未通过当前本机门禁，将按本次明确执行重新生成",heartbeatAt:new Date().toISOString()});
        return null;
      }
    }
    return null;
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
      const expectedEpisodes = [...targets.keys()].sort((left, right) => left - right);
      if (
        episodes.length < 1 || episodes.length > 5 ||
        episodes.some((item, index) =>
          !Number.isInteger(item.episode) || item.episode < 1 || item.episode !== episodes[0].episode + index) ||
        expectedEpisodes.length !== episodes.length ||
        episodes.some((item, index) => item.episode !== expectedEpisodes[index])
      ) {
        throw new Error("拆镜产物必须与本次输入一致，并包含连续的1–5集 TXT");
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

  private async recoverCompletedOutput(runId: string,options:{allowFailedCompletedTransport?:boolean}={}) {
    const run = this.database.getWritingRun(runId);
    if (!run || run.outputArtifactId || ["awaiting_human", "approved"].includes(run.status)||(run.status==="failed"&&!options.allowFailedCompletedTransport)) return false;
    if (this.database.getProject(run.projectId)?.archivedAt) return false;
    if (isBuilderRun(run)) {
      const manifest = readBuilderManifest(run);
      if (!existsSync(manifest.outputPath) || !existsSync(manifest.transportReceiptPath)) return false;
      this.database.updateWritingRun(run.id, {
        status: "validating", progressMessage: "模型输出完成，正在校验当前输入与回执", heartbeatAt: new Date().toISOString(),
      });
      const accepted = acceptBuilderRunOutput(this.database, run.id);
      if (manifest.action.kind === "analysis_draft" && accepted.artifact.metadata.developmentContinuation === true) {
        try {
          const next = await prepareDevelopmentExecution(this.database, run.projectId, "analysis_draft",
            { retrieveMechanisms: this.testSeams.retrieveMechanisms });
          this.launch(next.id);
        } catch (error) {
          this.database.updateWritingRun(run.id, {
            progressMessage: `当前原著分卷已登记；自动分卷续跑已停：${error instanceof Error ? error.message : String(error)}`,
            heartbeatAt: new Date().toISOString(),
          });
        }
        return true;
      }
      if (["draft", "review", "revision"].includes(manifest.action.kind) && executionMode(this.database, run.projectId) === "automatic_batches") {
        try {
          const next = await prepareBuilderExecution(this.database, run.projectId, manifest.batchStart,
            { retrieveMechanisms: this.testSeams.retrieveMechanisms });
          this.launch(next.id);
        } catch (error) {
          this.database.updateWritingRun(run.id, {
            progressMessage: `本次输出已登记；自动续跑停在当前质量门：${error instanceof Error ? error.message : String(error)}`,
            heartbeatAt: new Date().toISOString(),
          });
        }
      }
      return true;
    }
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
      signal: AbortSignal.timeout(WRITING_RUNTIME_POLICY.callbackTimeoutMs),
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
    if (this.stopping || this.jobs.has(runId)) return false;
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    if (run.status === "failed") throw new Error("失败任务必须先创建正式重试，不能原地重启");
    if (run.outputArtifactId || run.status !== "queued") return false;
    const project = this.database.getProject(run.projectId);
    if (!project || project.archivedAt) throw new Error("写作项目不存在或已归档");
    assertProjectWritable(this.database, project.id);
    if (run.stage !== "shot_breakdown" && run.contractRevision !== BUILDER_CONTRACT) {
      this.database.updateWritingRun(run.id, { status: "failed", errorMessage: "旧项目专属生成入口已退役，请使用通用构建剧本流程" });
      throw new Error("旧项目专属生成入口已退役，历史产物仍可查看");
    }
    const builderRun = isBuilderRun(run);
    let executable: string, args: string[], prompt: string | null, progressLabel: string;
    if (builderRun) {
      const manifest = readBuilderManifest(run);
      if (manifest.route.provider === "codex_cli") {
        executable = codexExecutable();
        const baseArgs = buildCodexExecArgs(project.rootPath, { model: manifest.route.model, reasoningEffort: manifest.route.reasoningEffort });
        args = [...baseArgs.slice(0, -1), "--output-last-message", manifest.outputPath, baseArgs.at(-1)!];
        prompt = readFileSync(manifest.promptPath, "utf8");
      } else {
        const adapter = this.testSeams.textProviderAdapter ?? defaultTextProviderAdapter();
        if (!existsSync(adapter)) throw new Error("片场引擎文本提供商适配器缺失");
        executable = "/usr/bin/python3";
        args = [adapter, "--provider", manifest.route.provider, "--model", manifest.route.model,
          "--prompt-file", manifest.promptPath, "--output", manifest.outputPath, "--receipt", manifest.transportReceiptPath];
        prompt = null;
      }
      progressLabel = `${manifest.route.provider} · ${manifest.route.model}`;
    } else {
      if (!run.codexDeepLink) throw new Error("写作任务缺少 Codex 执行提示词");
      prompt = new URL(run.codexDeepLink).searchParams.get("prompt");
      if (!prompt) throw new Error("写作任务缺少可执行提示词");
      const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
        parameters?: { codexModelRoute?: { model?: string; reasoningEffort?: string } };
        selectedKnowledgeMechanisms?: unknown;
      };
      assertKnowledgeContextAvailable(this.database, run.projectId, manifest.selectedKnowledgeMechanisms);
      const route = manifest.parameters?.codexModelRoute;
      if (run.stage === "shot_breakdown") {
        executable = process.execPath;
        args = [
          resolve(process.env.DRAMAFLOW_ROOT || process.cwd(), "scripts/shot-breakdown-worker.mjs"),
          "--manifest", run.manifestPath,
          "--codex", codexExecutable(),
          "--model", route?.model || "gpt-5.6-sol",
          "--reasoning-effort", route?.reasoningEffort || "high",
          "--project-root", project.rootPath,
          "--concurrency", "5",
        ];
        progressLabel = "Codex · 五集并行";
      } else {
        executable = codexExecutable();
        args = buildCodexExecArgs(project.rootPath, { ...route });
        progressLabel = "Codex";
      }
    }
    this.database.db.prepare(
      "INSERT OR IGNORE INTO writing_background_queue(run_id, requested_at) VALUES (?, ?)",
    ).run(run.id, new Date().toISOString());
    const active = new Map((this.database.db.prepare(
      "SELECT id, project_id FROM writing_runs WHERE status IN ('running', 'validating') AND output_artifact_id IS NULL",
    ).all() as Array<{ id: string; project_id: string }>).map((row) => [row.id, row.project_id]));
    for (const [id, job] of this.jobs) active.set(id, job.projectId);
    const activeProjectRunIds = [...active.entries()]
      .filter(([, projectId]) => projectId === project.id)
      .map(([id]) => id);
    const activeProjectRuns = activeProjectRunIds.map((id) => this.database.getWritingRun(id));
    const projectParallelAllowed = activeProjectRunIds.length === 0 || disjointTargetedRemakes(run, activeProjectRuns);
    if (active.size >= WRITING_RUNTIME_POLICY.maxConcurrentJobs ||
      activeProjectRunIds.length >= WRITING_RUNTIME_POLICY.maxJobsPerProject ||
      !projectParallelAllowed) {
      this.database.updateWritingRun(run.id, {
        progressMessage: activeProjectRunIds.length && !projectParallelAllowed
          ? "后台队列等待同集或整批任务完成"
          : "后台队列等待执行槽位",
      });
      this.scheduleQueueCheck();
      return false;
    }
    const claimed = this.database.db.prepare(
      "UPDATE writing_runs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'",
    ).run(new Date().toISOString(), run.id);
    if (Number(claimed.changes) !== 1) return false;

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(executable, args, {
        cwd: project.rootPath, env: process.env, stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      writeFileSync(runtimeLeasePath(run), `${JSON.stringify({
        schema: "dramaflow-writing-runtime-lease/v1",
        runId: run.id,
        pid: child.pid,
        startedAt: new Date().toISOString(),
      }, null, 2)}\n`, "utf8");
    } catch (error) {
      this.database.updateWritingRun(run.id, { status: "failed", errorMessage: String(error) });
      throw error;
    }
    const initialShotProgress = !builderRun && run.stage === "shot_breakdown"
      ? shotBreakdownFileProgress(run.manifestPath)
      : null;
    this.database.updateWritingRun(run.id, {
      progressCurrent: Math.max(0, run.progressCurrent),
      progressTotal: run.progressTotal || initialShotProgress?.total || 4,
      progressMessage: `${progressLabel} 后台执行已启动`,
      heartbeatAt: new Date().toISOString(), errorMessage: null,
    });
    let diagnostics = "";
    const collect = (chunk: Buffer) => {
      diagnostics = `${diagnostics}${chunk.toString("utf8")}`.slice(-MAX_DIAGNOSTIC_CHARS);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.stdin.on("error", (error) => collect(Buffer.from(`\nstdin: ${error.message}`)));
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    let terminationTimer: NodeJS.Timeout | undefined;
    let terminationReason: string | null = null;
    let recoveryInFlight: Promise<boolean> | null = null;
    const signalWorker = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    const terminate = (reason: string | null) => {
      if (terminationTimer) return;
      terminationReason = reason;
      clearInterval(recoveryPoll);
      signalWorker("SIGTERM");
      terminationTimer = setTimeout(() => signalWorker("SIGKILL"), WRITING_RUNTIME_POLICY.terminationGraceMs);
    };
    const recoveryPoll = setInterval(() => {
      if (recoveryInFlight || this.stopping) return;
      if (this.database.getProject(project.id)?.archivedAt) { terminate("项目已归档，不再执行"); return; }
      if (!builderRun && run.stage === "shot_breakdown") {
        const progress = shotBreakdownFileProgress(run.manifestPath);
        const currentRun = this.database.getWritingRun(run.id);
        if (currentRun && !currentRun.outputArtifactId && ["running", "validating"].includes(currentRun.status)) {
          const message = progress.completed
            ? `已写出 ${progress.completed}/${progress.total} 集，正在逐集校验`
            : progress.total > 1 ? `正在并行生成 ${progress.total} 集拆镜` : "正在生成第 1 集拆镜";
          this.database.updateWritingRun(run.id, {
            progressCurrent: progress.completed,
            progressTotal: progress.total || currentRun.progressTotal,
            progressMessage: message,
            heartbeatAt: new Date().toISOString(),
          });
          events.publish("writing.run.progress", {
            projectId: project.id,
            runId: run.id,
            current: progress.completed,
            total: progress.total || currentRun.progressTotal,
            message,
          });
        }
      }
      recoveryInFlight = this.recoverCompletedOutput(run.id).catch(() => false);
      void recoveryInFlight.then((recovered) => {
        if (recovered) terminate(null);
      }).finally(() => { recoveryInFlight = null; });
    }, 5_000);
    const maxRuntimeMs = !builderRun && run.stage === "shot_breakdown" ? MAX_SHOT_BREAKDOWN_RUN_MS : MAX_RUN_MS;
    const timeout = setTimeout(
      () => terminate(run.stage === "shot_breakdown"
        ? "拆镜生成超过20分钟，已停止无上限返工；请查看失败集后创建正式重试"
        : "后台生成超过2小时，已停止；请创建正式重试"),
      maxRuntimeMs,
    );
    this.jobs.set(run.id, { projectId: project.id, child, done, stop: () => terminate("核心服务停止，后台执行已回收；请检查产物后创建正式重试") });
    child.once("error", (error) => {
      terminationReason = builderRun ? `无法启动文本生成进程：${error.message}` : `无法启动本机 Codex：${error.message}`;
    });
    child.once("close", (code) => {
      clearInterval(recoveryPoll);
      clearTimeout(timeout);
      if (terminationTimer) {
        clearTimeout(terminationTimer);
      }
      const finalize = async () => {
        if (this.database.getProject(project.id)?.archivedAt) return;
        writeFileSync(join(dirname(run.manifestPath), builderRun ? "provider-background.log" : "codex-background.log"), diagnostics, "utf8");
        if (recoveryInFlight) await recoveryInFlight;
        const current = this.database.getWritingRun(run.id);
        if (!current || current.outputArtifactId || ["awaiting_human", "approved", "failed"].includes(current.status)) return;
        if (isBuilderRun(current) && !terminationReason && code === 0) {
          const manifest = readBuilderManifest(current);
          if (manifest.route.provider === "codex_cli" && existsSync(manifest.outputPath) && !existsSync(manifest.transportReceiptPath)) {
            writeFileSync(manifest.transportReceiptPath, `${JSON.stringify({
              schema: "dramaflow-text-transport/v1", provider: "codex_cli", requested_model: manifest.route.model,
              response_model: manifest.route.model, reasoning_effort: manifest.route.reasoningEffort,
              transport: "codex", started_at: Date.parse(current.updatedAt) / 1000,
              completed_at: Date.now() / 1000, status: "completed", failure_category: null,
            }, null, 2)}\n`, { flag: "wx" });
          }
        }
        if (!this.stopping && !terminationReason && await this.recoverCompletedOutput(run.id)) return;
        if (isBuilderRun(current)) {
          const category = builderFailureCategory(current);
          if (!this.stopping && ["quota_exhausted_local_window", "quota_exhausted_remote"].includes(category ?? "")) {
            const manifest = readBuilderManifest(current);
            try {
              const options = { routeIndex: manifest.routeIndex + 1, attemptId: manifest.attemptId,
                retrieveMechanisms: this.testSeams.retrieveMechanisms };
              const replacement = manifest.action.kind === "season_review"
                ? await prepareSeasonReviewExecution(this.database, current.projectId, options)
                : developmentActionKinds.includes(manifest.action.kind as DevelopmentActionKind)
                  ? await prepareDevelopmentExecution(this.database, current.projectId, manifest.action.kind as DevelopmentActionKind,
                    { ...options, batchStart: manifest.batchStart })
                  : await prepareBuilderExecution(this.database, current.projectId, manifest.batchStart, options);
              this.database.updateWritingRun(current.id, {
                status: "failed", errorMessage: `当前路由已确认额度用尽（${category}），已切换下一条已确认路由`,
                progressMessage: "额度用尽，下一路由已进入同一后台队列", heartbeatAt: new Date().toISOString(),
              });
              this.launch(replacement.id);
              return;
            } catch (fallbackError) {
              this.database.updateWritingRun(current.id, {
                status: "failed", errorMessage: `当前路由额度用尽，但没有可启动的下一条确认路由：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
                progressMessage: "额度用尽，备用路由未能启动", heartbeatAt: new Date().toISOString(),
              });
              return;
            }
          }
        }
        const tail = diagnostics.trim().split("\n").filter(Boolean).slice(-6).join("\n");
        const explicitFailure = diagnostics.split("\n").filter((line) => line.startsWith("[dramaflow-error] ")).at(-1)
          ?.replace(/^\[dramaflow-error\]\s*/, "");
        const safeCategory = isBuilderRun(current) ? builderFailureCategory(current) : null;
        this.database.updateWritingRun(run.id, {
          status: "failed", errorMessage: terminationReason || explicitFailure || (safeCategory ? `文本提供商停止：${safeCategory}（未切换备用模型）` : tail) || `后台执行未回填产物（退出码 ${code ?? "未知"}）`,
          progressMessage: "后台执行已结束，未完成回填", heartbeatAt: new Date().toISOString(),
        });
      };
      void finalize().catch((error) => {
        this.database.updateWritingRun(run.id, {
          status: "failed", errorMessage: error instanceof Error ? error.message : String(error),
          progressMessage: "生成完成，但本机回填校验失败", heartbeatAt: new Date().toISOString(),
        });
      }).finally(() => {
        rmSync(runtimeLeasePath(run), { force: true });
        this.jobs.delete(run.id);
        this.database.db.prepare("DELETE FROM writing_background_queue WHERE run_id = ?").run(run.id);
        finished();
        if (!this.stopping) this.recoverQueuedRuns();
      }).catch((error) => {
        // Never leave an unhandled rejection in a child-process event handler.
        finished();
        events.publish("writing.automation.error", { runId: run.id, message: String(error) });
      });
    });
    child.stdin.end(prompt ?? undefined);
    return true;
  }

  async stopProject(projectId: string) {
    const jobs = [...this.jobs.values()].filter(job => job.projectId === projectId);
    for (const job of jobs) job.stop();
    await Promise.all(jobs.map(job => job.done));
  }

  recoverQueuedRuns() {
    if (this.stopping) return [];
    const queued = this.database.db.prepare(
      `SELECT r.id FROM writing_background_queue q JOIN writing_runs r ON r.id = q.run_id
       JOIN projects p ON p.id = r.project_id
       WHERE r.status = 'queued' AND r.output_artifact_id IS NULL AND p.archived_at IS NULL
       ORDER BY q.requested_at, r.created_at`,
    ).all() as Array<{ id: string }>;
    const launched: string[] = [];
    for (const run of queued) {
      try {
        if (this.launch(run.id)) launched.push(run.id);
      } catch (error) {
        events.publish("writing.automation.error", { runId: run.id, message: String(error) });
      }
    }
    return launched;
  }

  recoverInterruptedRuns() {
    const recovered: string[] = [];
    let needsRecheck = false;
    for (const project of this.database.listProjects()) {
      for (const run of this.database.listWritingRuns(project.id)) {
        if (!["running", "validating"].includes(run.status) || run.outputArtifactId) continue;
        if (this.jobs.has(run.id)) continue;
        const lease = readRuntimeLease(run);
        const startedAt = Date.parse(lease?.startedAt ?? run.createdAt);
        const expired = !Number.isFinite(startedAt) || Date.now() - startedAt >= runtimeLimitMs(run);
        if (lease && processIsAlive(lease.pid) && !expired) {
          // A detached worker can survive a core hot restart. Its persisted
          // lease proves that the process still exists; keep watching it until
          // callback completion or the stage-specific wall-clock deadline.
          needsRecheck = true;
          continue;
        }
        rmSync(runtimeLeasePath(run), { force: true });
        this.database.updateWritingRun(run.id, {
          status: "failed",
          errorMessage: expired && run.stage === "shot_breakdown"
            ? "拆镜任务已超过20分钟，且重启后没有存活的后台进程；已结束假运行状态，现有草稿已保留，可重新生成"
            : "片场引擎重启后未找到原后台执行进程；已结束假运行状态，现有草稿已保留，可重新生成",
          progressMessage: "后台进程已失联，任务已自动结案，可重新生成",
          heartbeatAt: new Date().toISOString(),
        });
        this.database.db.prepare("DELETE FROM writing_background_queue WHERE run_id = ?").run(run.id);
        recovered.push(run.id);
      }
    }
    if (needsRecheck) this.scheduleQueueCheck();
    return recovered;
  }

  recoverOutput(runId: string) {
    return this.recoverCompletedOutput(runId);
  }

  async stopAll() {
    this.stopping = true;
    if (this.queueTimer) clearTimeout(this.queueTimer);
    this.queueTimer = null;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.stop();
    await Promise.all(jobs.map((job) => job.done));
  }
}
