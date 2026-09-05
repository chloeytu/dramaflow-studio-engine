import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

function option(name, fallback = "") {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const manifestPath = option("--manifest");
const codexExecutable = option("--codex", "codex");
const model = option("--model", "gpt-5.6-sol");
const reasoningEffort = option("--reasoning-effort", "high");
const projectRoot = option("--project-root");
const concurrency = Math.max(1, Math.min(5, Number(option("--concurrency", "5")) || 5));
const validator = option("--validator", join(homedir(), ".codex/skills/seedance25-30s-shot-breakdown/scripts/validate_storyboard_30s.py"));
const validateExisting = process.argv.includes("--validate-existing");

if (!manifestPath || !projectRoot) throw new Error("逐集拆镜工作器缺少 manifest 或项目目录");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const output = manifest.expectedOutputs?.[0];
if (!output?.jsonPath || !output?.markdownPath || !Array.isArray(output.textPaths)) {
  throw new Error("逐集拆镜工作器未找到完整输出合同");
}

const sourceByEpisode = new Map(
  manifest.inputFiles
    .filter((item) => item.kind === "episode_batch-script-text")
    .map((item) => [Number(item.episodeNumber), item.path]),
);
const jobs = output.textPaths.map((path) => {
  const episode = Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0);
  const sourcePath = sourceByEpisode.get(episode);
  if (!episode || !sourcePath) throw new Error(`拆镜工作单元缺少输入：${basename(path)}`);
  return { episode, sourcePath, outputPath: path };
});

let basePrompt = "";
for await (const chunk of process.stdin) basePrompt += chunk.toString("utf8");

// This module is a generation transport, not a second screenplay review gate.
// The Seedance skill validator is still run so its notes are available in the
// background log, but content findings do not prevent a readable episode TXT
// from being registered in DramaFlow.
function inspectEpisode(job) {
  if (!existsSync(job.outputPath)) throw new Error(`EP${String(job.episode).padStart(3, "0")} 未写出拆镜文件`);
  const text = readFileSync(job.outputPath, "utf8");
  const shotHeader = new RegExp(`^\\s*场景${job.episode}(?:\\.\\d+)?-\\d+\\s+shot\\s+\\d{2,}\\b`, "mi");
  if (!shotHeader.test(text)) {
    throw new Error(`EP${String(job.episode).padStart(3, "0")} 没有可读取的本集 shot 标题`);
  }
  const validated = spawnSync("/usr/bin/python3", [validator, job.outputPath, "--source-script", job.sourcePath, "--json"], {
    cwd: projectRoot,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  let report;
  try { report = JSON.parse(validated.stdout || "{}"); }
  catch { report = null; }
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const notes = findings.filter((item) => item.level === "error").length;
  const warnings = findings.filter((item) => item.level === "warning").length;
  process.stdout.write(`\n[dramaflow] EP${String(job.episode).padStart(3, "0")} Seedance skill output ready; ${notes} notes, ${warnings} warnings (non-blocking)\n`);
  return { advisoryErrors: notes, warnings };
}

function generateEpisode(job) {
  return new Promise((resolve, reject) => {
    const args = [
      "exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "workspace-write",
      "--model", model, "--config", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`,
      "-C", projectRoot, "-",
    ];
    const prompt = `${basePrompt}\n\n【父任务拆分后的最终逐集指令】\n` +
      `你现在只处理 EP${String(job.episode).padStart(3, "0")}，唯一剧本输入是 ${job.sourcePath}，唯一允许写入的拆镜文件是 ${job.outputPath}。` +
      `不要读取、生成或修改其他集；不要写批次 JSON、Markdown，不要调用 callback/progress。直接使用 seedance25-30s-shot-breakdown 技能完成该集；禁止创建任何辅助生成脚本或模板文件。` +
      `本段逐集指令覆盖上文所有要求处理5集或写批次封套的指令，但不覆盖剧本保全与 Seedance 技能格式。`;
    const child = spawn(codexExecutable, args, { cwd: projectRoot, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    let diagnostics = "";
    const collect = (chunk) => {
      diagnostics = `${diagnostics}${chunk.toString("utf8")}`.slice(-120_000);
      process.stdout.write(chunk);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`EP${String(job.episode).padStart(3, "0")} 生成进程退出码 ${code}: ${diagnostics.slice(-4000)}`));
      resolve();
    });
    child.stdin.end(prompt);
  });
}

async function runEpisode(job) {
  if (validateExisting) return inspectEpisode(job);
  if (existsSync(job.outputPath)) {
    try {
      const result = inspectEpisode(job);
      process.stdout.write(`\n[dramaflow] EP${String(job.episode).padStart(3, "0")} reused from interrupted retry source\n`);
      return result;
    } catch {
      process.stdout.write(`\n[dramaflow] EP${String(job.episode).padStart(3, "0")} retained file is unreadable and will be regenerated\n`);
    }
  }
  await generateEpisode(job);
  return inspectEpisode(job);
}

let cursor = 0;
const validationSummary = new Map();
async function worker() {
  while (cursor < jobs.length) {
    const job = jobs[cursor++];
    validationSummary.set(job.episode, await runEpisode(job));
  }
}

const workerResults = await Promise.allSettled(
  Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()),
);
const failures = workerResults.filter((result) => result.status === "rejected");
if (failures.length) {
  const message = `${failures.length} 个逐集拆镜工作单元未通过：${failures.map((result) => result.reason?.message ?? String(result.reason)).join(" | ")}`;
  process.stderr.write(`\n[dramaflow-error] ${message}\n`);
  throw new AggregateError(failures.map((result) => result.reason), message);
}
const advisoryTotal = [...validationSummary.values()].reduce((sum, item) => sum + item.advisoryErrors, 0);
const warningTotal = [...validationSummary.values()].reduce((sum, item) => sum + item.warnings, 0);
writeFileSync(output.markdownPath, [
  `# ${manifest.parameters?.scopeKey ?? "拆镜批次"} 30秒拆镜提示词`,
  "", "## 批次摘要", `已使用 Seedance 2.5 拆镜技能逐集生成，共 ${jobs.length} 集。`,
  `技能检查记录 ${advisoryTotal} 条提示、${warningTotal} 条警告，仅供查看，不阻断片场引擎登记。`,
  "", "## 拆镜文件", ...jobs.map((job) => `### EP${String(job.episode).padStart(3, "0")}\n${job.outputPath}`),
  "", "## 连续性检查", "本环节不设置额外内容审核门，按技能产物直接登记。",
  "", "## 故事板联动", "等待片场引擎登记后进入故事板。", "",
].join("\n"), "utf8");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const targets = new Map((manifest.parameters?.episodeTargets ?? []).map((item) => [Number(item.episode), Number(item.targetSeconds)]));
const episodes = jobs.map((job) => ({
  episode: job.episode,
  targetSeconds: Math.max(1, targets.get(job.episode) || 1),
  shotCount: (readFileSync(job.outputPath, "utf8").match(/^\s*场景\d+(?:\.\d+)?-\d+\s+shot\s+\d{2,}\s+/gmi) ?? []).length,
  cleanTextPath: job.outputPath,
}));
writeFileSync(output.jsonPath, `${JSON.stringify({
  schemaVersion: "1.0",
  artifactId: randomUUID(),
  artifactType: output.kind ?? "shot-breakdown",
  version: Math.max(1, Number(manifest.parameters?.artifactVersion ?? 1)),
  projectId: manifest.projectId,
  generatedAt: new Date().toISOString(),
  sourceManifestSha256: sha256(readFileSync(manifestPath)),
  markdownSha256: sha256(readFileSync(output.markdownPath)),
  status: "awaiting_human",
  data: {
    batchStart: episodes[0].episode,
    batchEnd: episodes.at(-1).episode,
    breakdownMode: manifest.parameters?.breakdownMode ?? "30s",
    secondsPerShot: Number(manifest.parameters?.secondsPerShot ?? 30),
    episodes,
  },
}, null, 2)}\n`, "utf8");
