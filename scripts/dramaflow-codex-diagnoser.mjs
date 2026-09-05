import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CORE = process.env.DRAMAFLOW_API_BASE ?? "http://127.0.0.1:4317";
const HOST_ID = process.env.DRAMAFLOW_HOST_ID ?? "home";
const AGENT_ID = `codex-diagnoser:${HOST_ID}`;
const COMMAND = process.argv[2] ?? "run";
const CODEX = process.env.DRAMAFLOW_CODEX_BINARY?.trim() ||
  "/Applications/ChatGPT.app/Contents/Resources/codex";

const outputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "rootCauseCategory", "confidence", "evidenceAssessment", "repairCandidates", "requiresApproval", "safeAutomaticRepair"],
  properties: {
    summary: { type: "string", minLength: 1, maxLength: 1200 },
    rootCauseCategory: { type: "string", enum: [
      "input_asset", "image_semantic_quality", "prompt_compliance", "audio_compliance",
      "auth_or_risk_control", "platform_ui_change", "network", "resource_limit",
      "unknown_submission", "output_quality", "archive_or_sync",
    ] },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    evidenceAssessment: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 1000 } },
    repairCandidates: {
      type: "array", maxItems: 5,
      items: {
        type: "object", additionalProperties: false,
        required: ["title", "action", "deterministic", "noCost", "risks", "verification"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: 300 },
          action: { type: "string", minLength: 1, maxLength: 2000 },
          deterministic: { type: "boolean" },
          noCost: { type: "boolean" },
          risks: { type: "array", maxItems: 10, items: { type: "string", maxLength: 500 } },
          verification: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", maxLength: 500 } },
        },
      },
    },
    requiresApproval: { type: "boolean" },
    safeAutomaticRepair: {
      type: "object", additionalProperties: false,
      required: ["allowed", "reason"],
      properties: {
        allowed: { type: "boolean" },
        reason: { type: "string", minLength: 1, maxLength: 1000 },
      },
    },
  },
};

async function core(path, init) {
  const response = await fetch(`${CORE}${path}`, {
    ...init,
    headers: init?.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init?.headers,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(payload.error ?? `HTTP ${response.status}`));
  return payload;
}

async function runCodex(job) {
  if (!existsSync(CODEX)) throw new Error(`Codex CLI 不存在：${CODEX}`);
  const directory = await mkdtemp(join(tmpdir(), "dramaflow-codex-diagnosis-"));
  const schemaPath = join(directory, "schema.json");
  const outputPath = join(directory, "diagnosis.json");
  await writeFile(schemaPath, JSON.stringify(outputSchema));
  const prompt = `你是 DramaFlow 片场引擎的只读故障诊断 Agent。只分析证据并返回符合 JSON Schema 的诊断，不修改文件、不操作网页、不提交生成、不重试平台、不假定不存在的证据。

规则：
1. 同一故障已失败至少两次，禁止建议第三次盲目付费尝试。
2. UNKNOWN_SUBMISSION、验证码、账号风控、覆盖、删除、提示词/图片/音频修复后的付费重生成必须 requiresApproval=true。
3. 只有确定性、无扣费、可回滚且有明确复检的动作，safeAutomaticRepair.allowed 才能为 true。
4. 区分证据事实、推断和未知；修复候选必须写复检方法。

故障证据：
${JSON.stringify(job.incident, null, 2)}`;
  const args = [
    "exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
    "--cd", directory,
    "--output-schema", schemaPath, "--output-last-message", outputPath,
  ];
  const screenshot = job.incident?.evidence?.screenshot;
  if (typeof screenshot === "string" && existsSync(screenshot)) args.push("--image", screenshot);
  args.push("-");
  try {
    await new Promise((resolvePromise, reject) => {
      const child = spawn(CODEX, args, { stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-20_000); });
      child.once("error", reject);
      child.once("exit", (code) => code === 0
        ? resolvePromise()
        : reject(new Error(stderr.trim() || `Codex诊断退出：${code}`)));
      child.stdin.end(prompt);
    });
    const diagnosis = JSON.parse(await readFile(outputPath, "utf8"));
    const sensitiveCategory = new Set([
      "prompt_compliance", "image_semantic_quality", "audio_compliance",
      "auth_or_risk_control", "unknown_submission", "output_quality",
    ]).has(job.incident.category);
    const safelyAutomatic = diagnosis.safeAutomaticRepair?.allowed === true &&
      diagnosis.repairCandidates?.length > 0 &&
      diagnosis.repairCandidates.every((item) => item.deterministic === true && item.noCost === true) &&
      !sensitiveCategory;
    return {
      ...diagnosis,
      requiresApproval: safelyAutomatic ? diagnosis.requiresApproval !== false : true,
      safeAutomaticRepair: {
        ...diagnosis.safeAutomaticRepair,
        allowed: safelyAutomatic,
        reason: safelyAutomatic
          ? diagnosis.safeAutomaticRepair.reason
          : sensitiveCategory
            ? "该故障类别按片场安全策略必须人工审批"
            : diagnosis.safeAutomaticRepair?.reason || "未证明动作同时满足确定性、无扣费和可复检",
      },
      diagnosedBy: AGENT_ID,
      diagnosedAt: new Date().toISOString(),
      policyVersion: "dramaflow-diagnosis-v1",
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function processOne() {
  await core("/api/control/hosts/register", {
    method: "POST",
    body: JSON.stringify({
      id: AGENT_ID, name: `Codex故障诊断 · ${HOST_ID}`, role: "worker",
      capabilities: { platforms: [], cliBackends: [], maxConcurrency: {} }, activeLoad: 0,
    }),
  });
  const jobs = await core("/api/control/diagnosis-jobs?status=queued");
  const job = jobs[0];
  if (!job) return false;
  await core(`/api/control/diagnosis-jobs/${job.incidentId}/claim`, {
    method: "POST", body: JSON.stringify({ claimedBy: AGENT_ID, leaseSeconds: 900 }),
  });
  let heartbeatRunning = false;
  const heartbeat = async () => {
    if (heartbeatRunning) return;
    heartbeatRunning = true;
    try {
      await Promise.all([
        core(`/api/control/diagnosis-jobs/${job.incidentId}/heartbeat`, {
          method: "POST", body: JSON.stringify({ claimedBy: AGENT_ID, leaseSeconds: 900 }),
        }),
        core(`/api/control/hosts/${encodeURIComponent(AGENT_ID)}/heartbeat`, {
          method: "POST", body: JSON.stringify({ activeLoad: 1, status: "online" }),
        }),
      ]);
    } catch (error) {
      process.stderr.write(`[codex-diagnoser] 心跳失败：${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      heartbeatRunning = false;
    }
  };
  const heartbeatTimer = setInterval(() => { void heartbeat(); }, 60_000);
  try {
    const diagnosis = await runCodex(job);
    await core(`/api/control/diagnosis-jobs/${job.incidentId}/complete`, {
      method: "POST", body: JSON.stringify({ claimedBy: AGENT_ID, diagnosis }),
    });
  } catch (error) {
    await core(`/api/control/diagnosis-jobs/${job.incidentId}/fail`, {
      method: "POST",
      body: JSON.stringify({ claimedBy: AGENT_ID, message: error instanceof Error ? error.message : String(error) }),
    });
  } finally {
    clearInterval(heartbeatTimer);
  }
  return true;
}

if (COMMAND === "once") {
  process.stdout.write(`${JSON.stringify({ processed: await processOne() })}\n`);
} else if (COMMAND === "run") {
  for (;;) {
    try {
      const processed = await processOne();
      await core(`/api/control/hosts/${encodeURIComponent(AGENT_ID)}/heartbeat`, {
        method: "POST", body: JSON.stringify({ activeLoad: processed ? 1 : 0, status: "online" }),
      });
    } catch (error) {
      process.stderr.write(`[codex-diagnoser] ${error instanceof Error ? error.message : String(error)}\n`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 15_000));
  }
} else {
  throw new Error("用法：node scripts/dramaflow-codex-diagnoser.mjs <once|run>");
}
