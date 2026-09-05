import { homedir } from "node:os";
import {
  appendFile,
  mkdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const POLICY_PATH = join(REPO_ROOT, "ops", "openclaw", "policy.json");
const POLICY = JSON.parse(await readFile(POLICY_PATH, "utf8"));
const COMMAND = process.argv[2] ?? "monitor";
const RUNTIME_DIR = join(process.env.DRAMAFLOW_DATA_DIR ?? join(homedir(), "Library", "Application Support", "DramaFlow"), "openclaw");

function countBy(items, key) {
  return Object.fromEntries(
    [...items]
      .reduce((map, item) => {
        const value = item[key] ?? "unknown";
        map.set(value, (map.get(value) ?? 0) + 1);
        return map;
      }, new Map())
      .entries(),
  );
}

function ageMinutes(value, currentTime) {
  const timestamp = Date.parse(value ?? "");
  return Number.isFinite(timestamp)
    ? Math.max(0, (currentTime - timestamp) / 60_000)
    : null;
}

function addAnomaly(anomalies, severity, code, subject, message, owner) {
  anomalies.push({ severity, code, subject, message, owner });
}

async function fetchJson(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLICY.requestTimeoutMs);
  try {
    const response = await fetch(`${POLICY.apiBaseUrl}${path}`, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function sha256(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function fileInfo(path, kind, includeHash, hashCache) {
  try {
    const details = await stat(path);
    if (!details.isFile()) {
      return { path, kind, exists: false, problem: "不是普通文件" };
    }
    const record = {
      path,
      kind,
      exists: true,
      size: details.size,
      modifiedAt: details.mtime.toISOString(),
    };
    const cacheKey = `${path}:${details.size}:${details.mtimeMs}`;
    if (hashCache[cacheKey]) {
      record.sha256 = hashCache[cacheKey];
    } else if (includeHash) {
      record.sha256 = await sha256(path);
      hashCache[cacheKey] = record.sha256;
    }
    const header = Buffer.alloc(24);
    const stream = createReadStream(path, { start: 0, end: 23 });
    let offset = 0;
    for await (const chunk of stream) {
      chunk.copy(header, offset);
      offset += chunk.length;
    }
    if (kind === "video" && !header.includes(Buffer.from("ftyp"))) {
      record.problem = "不是可识别的 MP4";
    }
    if (kind === "storyboard" || kind === "asset") {
      const png = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const isPng = header.subarray(0, 8).equals(png);
      const isJpeg = header[0] === 0xff && header[1] === 0xd8;
      const isWebp =
        header.subarray(0, 4).toString("ascii") === "RIFF" &&
        header.subarray(8, 12).toString("ascii") === "WEBP";
      if (kind === "storyboard" && !isPng) {
        record.problem = "故事板不是有效 PNG";
      } else if (kind === "asset" && !isPng && !isJpeg && !isWebp) {
        record.problem = "不是可识别的 PNG/JPEG/WebP 图片";
      } else if (kind === "storyboard") {
        const width = header.readUInt32BE(16);
        const height = header.readUInt32BE(20);
        record.width = width;
        record.height = height;
        if (!width || !height || Math.abs(width / height - 16 / 9) > 0.02) {
          record.problem = `故事板不是 16:9（${width}×${height}）`;
        }
      }
    }
    const minimum = POLICY.minimumBytes[kind];
    if (!record.problem && minimum && details.size < minimum) {
      record.problem = `文件小于最低门槛 ${minimum} bytes`;
    }
    return record;
  } catch (error) {
    return {
      path,
      kind,
      exists: false,
      problem: error?.code === "ENOENT" ? "文件不存在" : String(error),
    };
  }
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function uniqueRegisteredFiles(dashboard) {
  const records = [];
  for (const task of dashboard.tasks ?? []) {
    if (task.outputPath) {
      records.push({
        path: task.outputPath,
        kind: "video",
        projectId: task.projectId,
        episodeNumber: task.episodeNumber,
        shotNumber: task.shotNumber,
        status: task.status,
        id: task.id,
      });
    }
  }
  for (const shot of dashboard.storyboardShots ?? []) {
    if (shot.outputPath) {
      records.push({
        path: shot.outputPath,
        kind: "storyboard",
        projectId: shot.projectId,
        episodeNumber: shot.episodeNumber,
        shotNumber: shot.shotNumber,
        status: shot.status,
        id: shot.id,
      });
    }
  }
  for (const slot of dashboard.storyboardAssetSlots ?? []) {
    if (slot.imagePath) {
      records.push({
        path: slot.imagePath,
        kind: "asset",
        projectId: slot.projectId,
        episodeNumber: slot.episodeNumber,
        entityName: slot.entityName,
        status: slot.state,
        id: slot.id,
      });
    }
  }
  return [...new Map(records.map((record) => [record.path, record])).values()];
}

function inspectWorkflow(dashboard, nowMs) {
  const anomalies = [];
  const tasks = dashboard.tasks ?? [];
  const shots = dashboard.storyboardShots ?? [];
  const slots = dashboard.storyboardAssetSlots ?? [];
  const batches = dashboard.batches ?? [];
  const platforms = dashboard.platforms ?? [];
  const audits = dashboard.submissionAudits ?? [];
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const latestAuditByTask = new Map();
  for (const audit of audits) {
    const existing = latestAuditByTask.get(audit.taskId);
    if (
      !existing ||
      Date.parse(audit.createdAt ?? "") > Date.parse(existing.createdAt ?? "")
    ) {
      latestAuditByTask.set(audit.taskId, audit);
    }
  }
  for (const audit of latestAuditByTask.values()) {
    if (!audit.passed) {
      const task = taskById.get(audit.taskId);
      const reconciledActive =
        Boolean(task?.remoteId) &&
        [
          "generating",
          "downloading",
          "awaiting_review",
          "approved",
          "needs_reconcile",
        ].includes(task?.status);
      addAnomaly(
        anomalies,
        reconciledActive ? "P1" : "P0",
        reconciledActive
          ? "SUBMISSION_AUDIT_OVERRIDDEN"
          : "SUBMISSION_AUDIT_FAILED",
        `task:${audit.taskId}`,
        audit.checks
          .filter((item) => !item.passed)
          .map((item) => `${item.label}：${item.message}`)
          .join("；"),
        reconciledActive
          ? "任务曾人工对账进入提交阶段，保留记录并按当前状态处置"
          : "安全联锁已暂停批次，Codex 修复后重新审核",
      );
    }
  }

  for (const task of tasks) {
    const subject = `task:${task.id}:EP${task.episodeNumber}:SH${task.shotNumber}`;
    const latestAudit = latestAuditByTask.get(task.id);
    const hasReachedSubmission =
      Boolean(task.remoteId) ||
      [
        "submitting",
        "generating",
        "downloading",
        "awaiting_review",
        "approved",
        "needs_reconcile",
      ].includes(task.status);
    const reconciledAfterFailedAudit =
      Boolean(task.remoteId) &&
      Boolean(latestAudit) &&
      !latestAudit.passed &&
      [
        "generating",
        "downloading",
        "awaiting_review",
        "approved",
        "needs_reconcile",
      ].includes(task.status);
    if (POLICY.requireSubmissionAudit && hasReachedSubmission) {
      if (!latestAudit?.passed && !reconciledAfterFailedAudit) {
        addAnomaly(
          anomalies,
          "P0",
          "UNREVIEWED_SUBMISSION",
          subject,
          "任务已经到达提交阶段，但没有通过发送前审核",
          "禁止继续补位，Codex 对账",
        );
      } else {
        const currentPromptHash = createHash("sha256")
          .update((task.prompt ?? "").trim())
          .digest("hex");
        if (latestAudit.promptHash !== currentPromptHash) {
          addAnomaly(
            anomalies,
            "P0",
            "PROMPT_CHANGED_AFTER_AUDIT",
            subject,
            "提示词在审核后发生变化，审核结果已失效",
            "禁止发送并重新审核",
          );
        }
      }
    }
    if (task.status === "needs_reconcile") {
      addAnomaly(
        anomalies,
        "P1",
        "TASK_NEEDS_RECONCILE",
        subject,
        task.errorMessage ?? "提交状态不确定",
        "Codex 判断后人工确认",
      );
    } else if (task.status === "blocked") {
      addAnomaly(
        anomalies,
        "P1",
        "TASK_BLOCKED",
        subject,
        task.errorMessage ?? task.errorCode ?? "任务被阻塞",
        task.errorCode === "LOGIN_REQUIRED" || task.errorCode === "CAPTCHA"
          ? "需要人工登录/确认"
          : "Codex 判断",
      );
    } else if (task.status === "failed") {
      addAnomaly(
        anomalies,
        "P2",
        "TASK_FAILED",
        subject,
        task.errorMessage ?? task.errorCode ?? "任务失败",
        "Codex 判断",
      );
    }

    const staleLimit = POLICY.staleMinutes[task.status];
    const age = ageMinutes(task.updatedAt, nowMs);
    if (staleLimit && age != null && age > staleLimit) {
      addAnomaly(
        anomalies,
        "P1",
        "TASK_STALE",
        subject,
        `${task.status} 已持续 ${Math.round(age)} 分钟，门槛 ${staleLimit} 分钟`,
        "Codex 判断",
      );
    }
    if (
      task.status === "retry_wait" &&
      task.nextRetryAt &&
      Date.parse(task.nextRetryAt) <
        nowMs - POLICY.staleMinutes.retry_wait_overdue * 60_000
    ) {
      addAnomaly(
        anomalies,
        "P1",
        "RETRY_OVERDUE",
        subject,
        `重试释放时间已过：${task.nextRetryAt}`,
        "Codex 检查调度器",
      );
    }
  }

  for (const shot of shots) {
    const subject = `storyboard:${shot.id}:EP${shot.episodeNumber}:SH${shot.shotNumber}`;
    if (shot.status === "failed") {
      addAnomaly(
        anomalies,
        "P2",
        "STORYBOARD_FAILED",
        subject,
        shot.generationError ?? "故事板生成失败",
        "Codex 判断",
      );
    }
    const key =
      shot.status === "queued"
        ? "storyboard_queued"
        : ["generating", "validating"].includes(shot.status)
          ? "storyboard_generating"
          : null;
    const age = ageMinutes(shot.updatedAt, nowMs);
    if (key && age != null && age > POLICY.staleMinutes[key]) {
      addAnomaly(
        anomalies,
        "P1",
        "STORYBOARD_STALE",
        subject,
        `${shot.status} 已持续 ${Math.round(age)} 分钟`,
        "Codex 判断",
      );
    }
  }

  for (const slot of slots) {
    if (slot.state === "generation_failed") {
      addAnomaly(
        anomalies,
        "P2",
        "ASSET_FAILED",
        `asset:${slot.id}:${slot.entityName}`,
        slot.generationError ?? "资产生成失败",
        "Codex 判断",
      );
    }
    const age = ageMinutes(slot.updatedAt, nowMs);
    if (
      slot.state === "generating" &&
      age != null &&
      age > POLICY.staleMinutes.asset_generating
    ) {
      addAnomaly(
        anomalies,
        "P1",
        "ASSET_STALE",
        `asset:${slot.id}:${slot.entityName}`,
        `generating 已持续 ${Math.round(age)} 分钟`,
        "Codex 判断",
      );
    }
  }

  const hasRunningBatch = batches.some((batch) => batch.status === "running");
  if (hasRunningBatch) {
    for (const platform of platforms) {
      if (["needs_login", "blocked", "offline"].includes(platform.status)) {
        addAnomaly(
          anomalies,
          "P1",
          "PLATFORM_UNAVAILABLE",
          `platform:${platform.platform}`,
          platform.message ?? platform.status,
          platform.status === "needs_login"
            ? "需要人工登录/确认"
            : "Codex 判断",
        );
      }
      const age = ageMinutes(platform.lastCheckedAt, nowMs);
      if (age != null && age > POLICY.staleMinutes.platform_check) {
        addAnomaly(
          anomalies,
          "P2",
          "PLATFORM_CHECK_STALE",
          `platform:${platform.platform}`,
          `容量状态已有 ${Math.round(age)} 分钟未刷新`,
          "Codex 检查调度器",
        );
      }
    }
  }

  const readyTasks = tasks.filter((task) => task.status === "ready").length;
  const activeTasks = tasks.filter((task) =>
    ["submitting", "generating", "downloading"].includes(task.status),
  ).length;
  if (hasRunningBatch && readyTasks > 0 && activeTasks === 0) {
    addAnomaly(
      anomalies,
      "P2",
      "BATCH_NOT_FILLING",
      "scheduler",
      `运行批次仍有 ${readyTasks} 个 ready 任务，但当前没有活动任务`,
      "Codex 检查平台容量与调度器",
    );
  }

  return anomalies;
}

function markdownReport(report) {
  const counts = report.summary;
  const lines = [
    "# DramaFlow OpenClaw 巡检",
    "",
    `- 检查时间：${report.checkedAt}`,
    `- 模式：${report.mode}`,
    `- 核心服务：${report.core.ok ? "正常" : "不可用"}`,
    `- 异常：${report.anomalies.length}`,
    `- 任务：${JSON.stringify(counts.tasks)}`,
    `- 故事板：${JSON.stringify(counts.storyboards)}`,
    `- 资产：${JSON.stringify(counts.assets)}`,
    `- 发送前审核：${JSON.stringify(counts.submissionAudits ?? {})}`,
    `- 已登记文件：${report.files.length}`,
    "",
  ];
  if (!report.anomalies.length) {
    lines.push("当前没有需要升级给 Codex 的异常。", "");
  } else {
    lines.push("## 异常收件箱", "");
    for (const anomaly of report.anomalies) {
      lines.push(
        `- [${anomaly.severity}] ${anomaly.code} · ${anomaly.subject} · ${anomaly.message} · ${anomaly.owner}`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

async function persistProjectManifests(dashboard, manifest) {
  const byProject = new Map();
  for (const file of manifest.files) {
    const records = byProject.get(file.projectId) ?? [];
    records.push(file);
    byProject.set(file.projectId, records);
  }
  for (const project of dashboard.projects ?? []) {
    if (!project.rootPath || !isAbsolute(project.rootPath)) continue;
    try {
      const root = await stat(project.rootPath);
      if (!root.isDirectory()) continue;
      const output = join(
        project.rootPath,
        POLICY.projectManifestDirectory,
        "archive-manifest.json",
      );
      await writeJson(output, {
        schemaVersion: 1,
        generatedAt: manifest.generatedAt,
        project: { id: project.id, name: project.name },
        files: byProject.get(project.id) ?? [],
      });
    } catch {
      // Missing or unmounted project roots are covered by file anomalies.
    }
  }
}

async function persistReport(report) {
  const reportPath = join(RUNTIME_DIR, "latest-report.json");
  const acknowledgementPath = join(RUNTIME_DIR, "codex-ack.json");
  const acknowledgementHistoryPath = join(
    RUNTIME_DIR,
    "codex-ack-history.json",
  );
  const inboxPath = join(RUNTIME_DIR, "openclaw-inbox.json");
  const reviewPath = join(RUNTIME_DIR, "openclaw-review.json");
  const handoffPath = join(RUNTIME_DIR, "codex-handoff.json");
  const previous = await readJson(reportPath, null);
  const previousHandoff = await readJson(handoffPath, null);
  await writeJson(reportPath, report);
  await writeFile(
    join(RUNTIME_DIR, "latest-report.md"),
    markdownReport(report),
    "utf8",
  );
  const anomalySignaturePayload = (anomalies) =>
    JSON.stringify(
      anomalies.map((item) => [
        item.severity,
        item.code,
        item.subject,
      ]),
    );
  const rawSignaturePayload = anomalySignaturePayload(report.anomalies);
  const rawSignature = createHash("sha256")
    .update(rawSignaturePayload)
    .digest("hex");
  const previousRawSignature = previous
    ? createHash("sha256")
        .update(anomalySignaturePayload(previous.anomalies))
        .digest("hex")
    : null;
  const review = await readJson(reviewPath, null);
  const matchingReview =
    review?.schemaVersion === 1 &&
    review?.sourceSignature === rawSignature &&
    ["resolved", "executed", "escalate", "monitoring"].includes(
      review?.outcome,
    )
      ? review
      : null;
  const reviewedEscalations =
    matchingReview && Array.isArray(matchingReview.escalations)
      ? matchingReview.escalations
          .filter(
            (item) =>
              item &&
              typeof item.severity === "string" &&
              typeof item.code === "string" &&
              typeof item.subject === "string" &&
              typeof item.message === "string",
          )
          .map((item) => ({
            severity: item.severity,
            code: item.code,
            subject: item.subject,
            message: item.message,
            owner: item.owner ?? "Codex 审查 OpenClaw 验收包",
          }))
      : [];
  const handoffAnomalies =
    report.anomalies.length === 0
      ? []
      : matchingReview
        ? reviewedEscalations
        : [];
  const signature = matchingReview
    ? createHash("sha256")
        .update(anomalySignaturePayload(handoffAnomalies))
        .digest("hex")
    : rawSignature;
  const previousSignature = previousHandoff?.signature ?? null;
  await writeJson(inboxPath, {
    schemaVersion: 1,
    checkedAt: report.checkedAt,
    sourceSignature: rawSignature,
    previousSourceSignature: previousRawSignature,
    changed: rawSignature !== previousRawSignature,
    status:
      report.anomalies.length === 0
        ? "clear"
        : matchingReview
          ? "reviewed"
          : "pending_openclaw",
    reportPath,
    reviewPath,
    summary: report.summary,
    anomalies: report.anomalies.map(
      ({ severity, code, subject, message, owner }) => ({
        severity,
        code,
        subject,
        message,
        owner,
      }),
    ),
  });
  const acknowledgement = await readJson(acknowledgementPath, null);
  const acknowledgementHistory = await readJson(
    acknowledgementHistoryPath,
    { schemaVersion: 1, acknowledgements: [] },
  );
  const historicalAcknowledgements = Array.isArray(
    acknowledgementHistory.acknowledgements,
  )
    ? acknowledgementHistory.acknowledgements
    : [];
  if (
    acknowledgement?.signature &&
    !historicalAcknowledgements.some(
      (item) => item.signature === acknowledgement.signature,
    )
  ) {
    historicalAcknowledgements.push(acknowledgement);
    await writeJson(acknowledgementHistoryPath, {
      schemaVersion: 1,
      acknowledgements: historicalAcknowledgements.slice(-256),
    });
  }
  const matchingAcknowledgement =
    acknowledgement?.signature === signature
      ? acknowledgement
      : historicalAcknowledgements.find(
          (item) => item.signature === signature,
        ) ?? null;
  const status =
    report.anomalies.length === 0
      ? matchingAcknowledgement
        ? "clear_acknowledged"
        : "clear"
      : !matchingReview
        ? "pending_openclaw"
        : handoffAnomalies.length === 0
          ? "handled_openclaw"
          : matchingAcknowledgement
            ? "acknowledged"
            : "pending_codex";
  await writeJson(handoffPath, {
    schemaVersion: 1,
    checkedAt: report.checkedAt,
    signature,
    sourceSignature: rawSignature,
    previousSignature,
    changed: signature !== previousSignature,
    status,
    anomalyCount: handoffAnomalies.length,
    sourceAnomalyCount: report.anomalies.length,
    severityCounts: countBy(handoffAnomalies, "severity"),
    reportPath,
    inboxPath,
    reviewPath,
    openclawReview: matchingReview
      ? {
          reviewedAt: matchingReview.reviewedAt,
          outcome: matchingReview.outcome,
          summary: matchingReview.summary,
          actions: matchingReview.actions ?? [],
          verification: matchingReview.verification ?? [],
        }
      : null,
    acknowledgement: matchingAcknowledgement,
    anomalies: handoffAnomalies.map(
      ({ severity, code, subject, message, owner }) => ({
        severity,
        code,
        subject,
        message,
        owner,
      }),
    ),
  });
  if (
    report.mode === "daily-audit" ||
    rawSignature !== previousRawSignature
  ) {
    await appendFile(
      join(RUNTIME_DIR, "events.ndjson"),
      `${JSON.stringify({
        at: report.checkedAt,
        mode: report.mode,
        anomalyCount: report.anomalies.length,
        anomalies: report.anomalies,
      })}\n`,
      "utf8",
    );
  }
}

async function runInspection(mode) {
  await mkdir(RUNTIME_DIR, { recursive: true });
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const hashCachePath = join(RUNTIME_DIR, "hash-cache.json");
  const hashCache = await readJson(hashCachePath, {});
  let dashboard;
  let core;
  try {
    core = await fetchJson("/health");
    dashboard = await fetchJson("/api/dashboard");
  } catch (error) {
    const report = {
      schemaVersion: 1,
      checkedAt,
      mode,
      core: { ok: false, error: String(error) },
      summary: { tasks: {}, batches: {}, storyboards: {}, assets: {} },
      files: [],
      anomalies: [
        {
          severity: "P0",
          code: "CORE_UNAVAILABLE",
          subject: POLICY.apiBaseUrl,
          message: String(error),
          owner: "Codex 检查服务进程",
        },
      ],
    };
    await persistReport(report);
    return report;
  }

  const includeHash =
    mode === "daily-audit"
      ? POLICY.hashOnDailyAudit
      : POLICY.hashOnMonitor;
  const registered = uniqueRegisteredFiles(dashboard);
  const audits = dashboard.submissionAudits ?? [];
  const files = [];
  for (const record of registered) {
    files.push({
      ...record,
      ...(await fileInfo(record.path, record.kind, includeHash, hashCache)),
    });
  }
  const anomalies = inspectWorkflow(dashboard, nowMs);
  const writingSummaries = [];
  for (const project of POLICY.writingMonitoringEnabled === false ? [] : dashboard.projects ?? []) {
    try {
      const writing = await fetchJson(`/api/writing/projects/${project.id}/summary`);
      writingSummaries.push({ projectId: project.id, projectName: project.name, ...writing });
      for (const run of writing.runs ?? []) {
        const subject = `writing:${project.name}:${run.stage}:${run.scopeKey}:${run.id}`;
        if (run.status === "failed") {
          addAnomaly(anomalies, "P2", "WRITING_RUN_FAILED", subject, run.errorMessage ?? "编剧执行器失败", "Codex检查执行器日志；OpenClaw不得改稿或批准");
        }
        const age = ageMinutes(run.updatedAt, nowMs);
        const limit = run.status === "running" ? POLICY.staleMinutes.writing_running : run.status === "validating" ? POLICY.staleMinutes.writing_validating : null;
        if (limit && age != null && age > limit) {
          addAnomaly(anomalies, "P1", "WRITING_RUN_STALE", subject, `${run.status} 已持续 ${Math.round(age)} 分钟，门槛 ${limit} 分钟`, "Codex检查Responses API状态和回填日志；OpenClaw不得自动重写");
        }
      }
    } catch (error) {
      addAnomaly(anomalies, "P2", "WRITING_SUMMARY_UNAVAILABLE", `writing:${project.name}`, String(error), "Codex检查写作API");
    }
  }
  for (const file of files) {
    if (file.problem) {
      addAnomaly(
        anomalies,
        "P1",
        "REGISTERED_FILE_INVALID",
        file.path,
        file.problem,
        "Codex 判断，禁止 OpenClaw 自动替换",
      );
    }
  }
  const report = {
    schemaVersion: 1,
    checkedAt,
    mode,
    core: { ok: Boolean(core.ok), service: core.service },
    summary: {
      tasks: countBy(dashboard.tasks ?? [], "status"),
      batches: countBy(dashboard.batches ?? [], "status"),
      storyboards: countBy(dashboard.storyboardShots ?? [], "status"),
      assets: countBy(dashboard.storyboardAssetSlots ?? [], "state"),
      platforms: Object.fromEntries(
        (dashboard.platforms ?? []).map((platform) => [
          platform.platform,
          {
            status: platform.status,
            activeCount: platform.activeCount,
            maxConcurrency: platform.maxConcurrency,
            lastCheckedAt: platform.lastCheckedAt,
          },
        ]),
      ),
      submissionAudits: {
        total: audits.length,
        passed: audits.filter((audit) => audit.passed).length,
        failed: audits.filter((audit) => !audit.passed).length,
      },
      writingRuns: countBy(writingSummaries.flatMap((item) => item.runs ?? []), "status"),
      writingAwaitingHuman: writingSummaries.reduce((sum, item) => sum + Number(item.progress?.awaitingHumanCount ?? 0), 0),
    },
    files,
    anomalies: anomalies.sort((left, right) =>
      `${left.severity}:${left.code}:${left.subject}`.localeCompare(
        `${right.severity}:${right.code}:${right.subject}`,
      ),
    ),
  };
  const manifest = {
    schemaVersion: 1,
    generatedAt: checkedAt,
    hashMode: files.every((file) => file.sha256)
      ? "sha256"
      : "metadata-only",
    files,
  };
  await writeJson(hashCachePath, hashCache);
  await writeJson(join(RUNTIME_DIR, "archive-manifest.json"), manifest);
  await persistProjectManifests(dashboard, manifest);
  await persistReport(report);
  return report;
}

function printSummary(report) {
  if (!report.anomalies.length) {
    console.log(
      `OPS_OK checkedAt=${report.checkedAt} files=${report.files.length}`,
    );
    return;
  }
  const severities = countBy(report.anomalies, "severity");
  console.log(
    `OPS_ALERT checkedAt=${report.checkedAt} anomalies=${report.anomalies.length} severities=${JSON.stringify(severities)} report=${join(RUNTIME_DIR, "latest-report.json")}`,
  );
}

if (COMMAND === "status") {
  const report = await readJson(join(RUNTIME_DIR, "latest-report.json"), null);
  if (!report) {
    console.log("OPS_NO_REPORT run `npm run ops:monitor` first");
  } else {
    printSummary(report);
    for (const anomaly of report.anomalies) {
      console.log(
        `[${anomaly.severity}] ${anomaly.code} ${anomaly.subject} — ${anomaly.message} — ${anomaly.owner}`,
      );
    }
  }
} else if (COMMAND === "triage-status") {
  const inbox = await readJson(
    join(RUNTIME_DIR, "openclaw-inbox.json"),
    null,
  );
  const review = await readJson(
    join(RUNTIME_DIR, "openclaw-review.json"),
    null,
  );
  console.log(
    JSON.stringify({
      pending:
        inbox?.status === "pending_openclaw" &&
        review?.sourceSignature !== inbox?.sourceSignature,
      sourceSignature: inbox?.sourceSignature ?? null,
      checkedAt: inbox?.checkedAt ?? null,
    }),
  );
} else if (COMMAND === "monitor" || COMMAND === "daily-audit") {
  printSummary(await runInspection(COMMAND));
} else {
  console.error(`Unknown command: ${COMMAND}`);
  process.exitCode = 2;
}
