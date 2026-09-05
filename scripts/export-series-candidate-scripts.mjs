import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const terminal = new Set(["completed", "partial"]);
const isInside = (parent, child) => { const path = relative(parent, child); return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path)); };

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Read-only preflight. A format warning never authorizes rewriting or another model request. */
export async function inspectCandidateExport(jobs, expectedEpisodes) {
  if (!Number.isSafeInteger(expectedEpisodes) || expectedEpisodes < 1) throw new Error("expectedEpisodes must be a positive integer");
  if (!Array.isArray(jobs) || !jobs.length) throw new Error("At least one quick-extraction job is required");
  const rows = [];
  const numbers = new Set();
  const names = new Set();
  const sourceRoots = new Set();
  const title = jobs[0].title;
  const sourceDir = await realpath(jobs[0].sourceDir);
  for (const job of jobs) {
    if (job.engine !== "quick" || !terminal.has(job.status)) throw new Error(`Job ${job.id} is not a finished quick-extraction job`);
    if (job.title !== title || await realpath(job.sourceDir) !== sourceDir) throw new Error("Jobs must belong to the same source series");
    sourceRoots.add(await realpath(job.sourceDir));
    sourceRoots.add(await realpath(job.outputDir));
    for (const episode of job.episodes) {
      const number = episode.episode;
      if (!Number.isSafeInteger(number) || number < 1 || number > expectedEpisodes || numbers.has(number)) throw new Error(`Duplicate or unexpected episode: ${number}`);
      if (!terminal.has(episode.status) || !episode.screenplayPath || !episode.provenancePath) throw new Error(`Episode ${number} has no completed candidate file`);
      const sourceVideo = await realpath(episode.sourceVideo);
      if (!isInside(sourceDir, sourceVideo)) throw new Error(`Episode ${number} is outside the registered source directory`);
      const name = `${basename(episode.sourceVideo, extname(episode.sourceVideo))}.txt`;
      if (name.startsWith(".") || name === "合并剧本.txt" || names.has(name.normalize("NFC").toLowerCase())) throw new Error(`Unsafe or duplicate delivery filename: ${name}`);
      const receipt = JSON.parse(await readFile(episode.provenancePath, "utf8"));
      const script = await readFile(episode.screenplayPath);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(script);
      if (!text.trim() || text.includes("\0")) throw new Error(`Episode ${number} is not a readable UTF-8 script`);
      const scriptHash = sha256(script);
      if (receipt.schema !== "quick-extraction/v1" || receipt.sourceBindingVerified !== true || receipt.evidenceValidated !== false || receipt.episode !== number || receipt.sourceSha256 !== episode.sha256 || receipt.scriptSha256 !== scriptHash) throw new Error(`Episode ${number} has a missing or mismatched extraction receipt`);
      if (await realpath(receipt.sourceVideo) !== sourceVideo || await realpath(receipt.scriptPath) !== await realpath(episode.screenplayPath)) throw new Error(`Episode ${number} receipt points to a different file`);
      if (await hashFile(sourceVideo) !== episode.sha256) throw new Error(`Episode ${number} source video has changed`);
      numbers.add(number); names.add(name.normalize("NFC").toLowerCase());
      rows.push({ episode: number, name, jobId: job.id, sourceVideo: episode.sourceVideo, sourceSha256: episode.sha256,
        originalScriptPath: episode.screenplayPath, receiptPath: episode.provenancePath, scriptSha256: scriptHash,
        status: episode.status, warning: receipt.warning || episode.error || null,
        provider: receipt.provider, model: receipt.model, extractionContract: receipt.extractionContract?.version,
        evidenceValidated: false, bytes: script.length, script });
    }
  }
  const missing = Array.from({ length: expectedEpisodes }, (_, i) => i + 1).filter(number => !numbers.has(number));
  if (missing.length) throw new Error(`Missing episodes: ${missing.join(", ")}`);
  rows.sort((a, b) => a.episode - b.episode);
  return { title, sourceDir, sourceRoots: [...sourceRoots], rows, jobs: jobs.map(job => ({
    id: job.id, status: job.status, episodeStart: job.episodeStart, episodeEnd: job.episodeEnd,
    httpAttempts: [...(job.log || "").matchAll(/全模态接口第\s+(\d+)\s+次：上传/g)].length,
    retryHttpAttempts: [...(job.log || "").matchAll(/全模态接口第\s+(\d+)\s+次：上传/g)].filter(match => Number(match[1]) > 1).length,
    logMayBeTruncated: (job.log || "").length >= 100_000,
  })) };
}

/** New private delivery only: no source moves, candidate edits, model calls, or DB writes. */
export async function exportCandidateScripts({ jobs, expectedEpisodes, outputDir }) {
  if (!isAbsolute(outputDir)) throw new Error("An absolute, new output directory is required");
  const checked = await inspectCandidateExport(jobs, expectedEpisodes);
  // Resolve the existing parent to reject symlink aliases of a source/output directory.
  const output = resolve(await realpath(dirname(outputDir)), basename(outputDir));
  if (checked.sourceRoots.some(root => isInside(root, output))) throw new Error("Delivery must be separate from the original source and extraction folders");
  await mkdir(output); // Intentionally no recursive/overwrite: an existing version is immutable.
  const analysisDir = resolve(output, ".analysis");
  await mkdir(analysisDir);
  const manifestPath = resolve(analysisDir, "交付清单.json");
  const manifest = {
    schema: "dramaflow-quick-candidate-delivery/v1", createdAt: new Date().toISOString(), title: checked.title,
    expectedEpisodes, actualEpisodes: checked.rows.length, evidenceValidated: false,
    label: "快速提取候选稿；含待复核项，不是资料库证据验收或制作定稿",
    contentPolicy: "逐集TXT按字节复制，不改原稿；源视频原位管理；不含任何新增模型调用",
    billing: { amount: null, currency: null, reason: "请求日志不是账单；未保存提供商usage，不能据此推算费用",
      requestLogScope: "仅统计所选任务日志；复用候选稿更早任务的调用不含在本次汇总内" },
    jobs: checked.jobs, formatWarningEpisodes: checked.rows.filter(row => row.warning).map(row => row.episode),
    episodes: checked.rows.map(({ script, ...row }) => row),
  };
  // Save the preflight first, so any interrupted export remains auditable rather than appearing complete.
  await writeFile(resolve(analysisDir, "预检记录.json"), JSON.stringify({ ...manifest, status: "writing" }, null, 2), { flag: "wx", mode: 0o600 });
  for (const row of checked.rows) await writeFile(resolve(output, row.name), row.script, { flag: "wx", mode: 0o600 });
  const { mergeLeleScripts } = await import("../build-local/server/lele-video-script.js");
  const mergedPath = resolve(output, "合并剧本.txt");
  mergeLeleScripts(checked.rows.map(row => ({ sourceVideo: row.sourceVideo, scriptPath: resolve(output, row.name) })), mergedPath);
  for (const row of checked.rows) if (sha256(await readFile(resolve(output, row.name))) !== row.scriptSha256) throw new Error(`Export checksum mismatch: episode ${row.episode}`);
  const final = { ...manifest, status: "completed", mergedFile: { name: basename(mergedPath), sha256: await hashFile(mergedPath) } };
  await writeFile(manifestPath, JSON.stringify(final, null, 2), { flag: "wx", mode: 0o600 });
  return { outputDir: output, manifestPath, episodes: checked.rows.length, formatWarningEpisodes: final.formatWarningEpisodes,
    httpAttempts: final.jobs.reduce((sum, job) => sum + job.httpAttempts, 0), retryHttpAttempts: final.jobs.reduce((sum, job) => sum + job.retryHttpAttempts, 0) };
}

async function main() {
  const args = process.argv.slice(2);
  const value = key => { const index = args.indexOf(key); return index < 0 ? undefined : args[index + 1]; };
  const ids = value("--jobs")?.split(",") || [];
  if (!ids.length || ids.some(id => !/^[a-f\d-]{36}$/.test(id)) || !value("--output") || !value("--expected")) throw new Error("Usage: node scripts/export-series-candidate-scripts.mjs --jobs id1,id2 --expected 80 --output /absolute/new-directory");
  const base = new URL(value("--base") || "http://127.0.0.1:4317");
  if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) || base.username || base.password) throw new Error("Only the local DramaFlow read-only API is supported");
  const jobs = [];
  for (const id of ids) {
    const response = await fetch(new URL(`/api/series-analysis/${id}`, base), { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Job ${id}: HTTP ${response.status}`);
    jobs.push(await response.json());
  }
  console.log(JSON.stringify(await exportCandidateScripts({ jobs, expectedEpisodes: Number(value("--expected")), outputDir: value("--output") }), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
