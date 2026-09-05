import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { seriesAnalysisArtifactPaths } from "./series-analysis-artifacts.js";
import { LELE_DEFAULT_MODEL, prepareLeleParts, cleanupLeleParts, requestLeleScript, videoDuration, type LeleSettings, type LeleVideoPart } from "./lele-video-script.js";
import { ORIGINAL_PROMPT_VERSION, ORIGINAL_VIDEO_PROMPT, originalPartPrompt, joinOriginalPartScripts } from "./series-original-prompt.js";
import type { OriginalRequestObserver } from "./series-original-protocol.js";
import { normalizeOriginalVideoMedia, ORIGINAL_EXTRACTION_CONTRACT } from "./series-original-media.js";
import { isOriginalMediaError } from "./series-original-request.js";

export const QUICK_EXTRACTION_VERSION = "quick-extraction/v2-original-fidelity";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function json(path: string): Record<string, any> | null {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}
function save(path: string, value: unknown) {
  saveText(path, JSON.stringify(value, null, 2));
}
function saveText(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${randomUUID()}`;
  writeFileSync(temporary, text); renameSync(temporary, path);
}

export function buildQuickExtractionPrompt(settings: LeleSettings, video: string, _episode: number, part: LeleVideoPart, relativePath = basename(video)) {
  return originalPartPrompt(settings.promptProfile === "original" ? ORIGINAL_VIDEO_PROMPT : settings.prompt, video, part, relativePath);
}

/** Advisory only. No dialogue/VO/OS normalization, subtitle deletion, or rewrite. */
export function quickScriptWarning(text: string): string | null {
  const issues = [text.length < 80 ? "正文过短" : "", !text.includes("△") ? "缺少动作行" : "", !/^\s*[^△【#\n]{1,40}[：:].+/m.test(text) ? "缺少独立对白行" : ""].filter(Boolean);
  return issues.length ? `正文已提取，格式待复核：${issues.join("、")}；原文保留，未追加模型请求` : null;
}

export const quickExtractionRuntime = {
  duration: videoDuration,
  prepare: prepareLeleParts,
  request: requestLeleScript,
  cleanup: cleanupLeleParts,
  normalize: normalizeOriginalVideoMedia,
};

/** Extraction only. No identity-audit, formatting, Codex, or automatic connection probes. */
export async function extractQuickEpisode(values: {
  sourceVideo: string; sourceDir?: string; outputDir: string; episode: number; ffmpeg: string; ffprobe: string;
  settings: () => LeleSettings; signal?: AbortSignal;
  run: (command: string, args: string[], timeoutMs?: number) => Promise<void>;
  log: (message: string) => void;
  phase?: (status: "extracting" | "analyzing") => void;
}, runtime = quickExtractionRuntime) {
  const paths = seriesAnalysisArtifactPaths(values.outputDir, values.sourceVideo);
  const sourceSha256 = hash(readFileSync(values.sourceVideo));
  const checkCancelled = () => { if (values.signal?.aborted) throw new Error("用户停止"); };
  checkCancelled();

  // Reuse existing output without changing its text or upgrading an evidence contract.
  if (existsSync(paths.scriptPath) && readFileSync(paths.scriptPath, "utf8").trim()) {
    const receiptPath = [paths.extractionPath, paths.provenancePath, paths.legacyProvenancePath].find(existsSync);
    const receipt = receiptPath ? json(receiptPath) : null;
    if (receipt?.sourceSha256 && receipt.sourceSha256 !== sourceSha256) {
      throw new Error("同名剧本对应的源视频哈希已变化；已保护原稿，请选择新的输出目录");
    }
    const importedPath = join(paths.evidenceDir, "已有剧本复用记录.json");
    if (!receiptPath) save(importedPath, { schema: QUICK_EXTRACTION_VERSION, origin: "existing-unverified", sourceVideo: values.sourceVideo, sourceSha256, sourceBindingVerified: false, evidenceValidated: false, scriptPath: paths.scriptPath, reusedAt: new Date().toISOString() });
    values.log(`第 ${values.episode} 集已有TXT，直接复用；未调用百炼，未提升为证据通过`);
    // A retry must not silently promote a previously flagged draft to format-passed.
    const edited = Boolean(receipt?.scriptSha256 && receipt.scriptSha256 !== hash(readFileSync(paths.scriptPath)));
    const warning = edited ? "本地正文与提取回执哈希不一致；保留现有稿，未覆盖或付费重提" : typeof receipt?.warning === "string" && receipt.warning.trim() ? receipt.warning : null;
    const extractionProfile = edited ? "edited" : receipt?.schema === QUICK_EXTRACTION_VERSION ? String(receipt.promptProfile ?? "custom") : "legacy";
    if (extractionProfile === "legacy") values.log(`第 ${values.episode} 集保留历史快速稿；不是本次原版接入重提的结果`);
    return { screenplayPath: paths.scriptPath, provenancePath: receiptPath ?? importedPath, sha256: sourceSha256, durationSeconds: Number(receipt?.durationSeconds) || null, warning, reused: true, extractionProfile };
  }

  const settings = values.settings();
  if (!settings.configured) throw new Error("快速提取需要先配置阿里云百炼指定模型 API Key");
  values.phase?.("extracting");
  const durationSeconds = await runtime.duration(values.ffprobe, values.sourceVideo);
  const parts = await runtime.prepare({ inputPath: values.sourceVideo, duration: durationSeconds, ffmpeg: values.ffmpeg, maxDurationSeconds: 300, limitMb: 6, run: values.run, log: values.log });
  const prompts = parts.map(part => buildQuickExtractionPrompt(settings, values.sourceVideo, values.episode, part, values.sourceDir ? relative(values.sourceDir, values.sourceVideo) : basename(values.sourceVideo)));
  const signature = hash(JSON.stringify({ version: QUICK_EXTRACTION_VERSION, promptVersion: ORIGINAL_PROMPT_VERSION, mediaContract: ORIGINAL_EXTRACTION_CONTRACT, sourceSha256, model: LELE_DEFAULT_MODEL, endpoint: settings.baseUrl, prompts, ranges: parts.map(p => [p.startSeconds, p.endSeconds]) }));
  const scripts: string[] = [];
  const responseWarnings: string[] = [];
  const records: Array<Record<string, unknown>> = [];
  try {
    values.phase?.("analyzing");
    for (const part of parts) {
      checkCancelled();
      const checkpointPath = join(paths.evidenceDir, "parts", signature, `${String(part.index).padStart(3, "0")}.json`);
      const prompt = prompts[part.index - 1];
      const cached = json(checkpointPath);
      if (cached?.signature === signature && cached.promptSha256 === hash(prompt) && cached.startSeconds === part.startSeconds && cached.endSeconds === part.endSeconds && typeof cached.text === "string" && cached.text.trim() && cached.textSha256 === hash(cached.text)) {
        scripts.push(cached.text);
        records.push({ index: part.index, checkpointPath, promptSha256: cached.promptSha256, response: cached.response ?? null });
        if (cached.warning) responseWarnings.push(cached.warning);
        values.log(`第 ${values.episode} 集第 ${part.index}/${part.count} 段复用提取断点，跳过百炼`);
        continue;
      }
      const responses: Array<Parameters<OriginalRequestObserver>[0]> = [];
      const observe: OriginalRequestObserver = receipt => responses.push(receipt);
      let raw: string;
      try { raw = await runtime.request(settings, part.path, prompt, values.signal, values.log, observe); }
      catch (error) {
        checkCancelled();
        if (!isOriginalMediaError(error)) throw error;
        values.log(`第${values.episode}集第${part.index}段媒体格式不兼容，按原工具规则转为H.264 + AAC后重试一次`);
        const fixed = await runtime.normalize({ inputPath: part.path, duration: part.endSeconds - part.startSeconds, ffmpeg: values.ffmpeg, limitMb: 6, run: values.run, log: values.log });
        try { checkCancelled(); raw = await runtime.request({ ...settings, retryCount: 0 }, fixed, prompt, values.signal, values.log, observe); }
        finally { runtime.cleanup([{ ...part, path: fixed, temporary: true }]); }
      }
      if (!raw.trim()) throw new Error("百炼返回空正文；未写入成功检查点");
      const text = raw.trim();
      const response = responses.at(-1) ?? null;
      const warning = response && (response.finishReason === "length" || response.finishReason === "content_filter" || !response.done) ? `第${part.index}段返回可能不完整（finish_reason=${response.finishReason ?? "未知"}，结束标记=${response.done}）；保留原文待复核，不自动付费重提` : null;
      if (warning) responseWarnings.push(warning);
      save(checkpointPath, { signature, sourceSha256, startSeconds: part.startSeconds, endSeconds: part.endSeconds, prompt, promptSha256: hash(prompt), rawText: response?.rawText ?? raw, text, textSha256: hash(text), response, warning, createdAt: new Date().toISOString() });
      records.push({ index: part.index, checkpointPath, promptSha256: hash(prompt), response: response ? { ...response, rawText: undefined } : null });
      scripts.push(text);
      checkCancelled();
    }
    const script = joinOriginalPartScripts(scripts);
    const warning = [quickScriptWarning(script), ...responseWarnings].filter(Boolean).join("；") || null;
    checkCancelled();
    saveText(paths.scriptPath, script);
    save(paths.extractionPath, {
      schema: QUICK_EXTRACTION_VERSION, engine: "quick", episode: values.episode, sourceVideo: values.sourceVideo, sourceSha256,
      sourceBindingVerified: true, durationSeconds, scriptPath: paths.scriptPath, scriptSha256: hash(readFileSync(paths.scriptPath)), evidenceValidated: false,
      provider: "bailian", model: LELE_DEFAULT_MODEL, baseUrl: settings.baseUrl, promptProfile: settings.promptProfile ?? "custom", promptVersion: ORIGINAL_PROMPT_VERSION, effectivePromptSha256s: prompts.map(hash), signature,
      extractionContract: ORIGINAL_EXTRACTION_CONTRACT,
      identityAudit: false, formattingRequest: false, warning, createdAt: new Date().toISOString(),
      textTransformations: ["trim", ...(parts.length > 1 ? ["original-part-headers"] : [])],
      parts: parts.map((part, i) => ({ ...records[i], startSeconds: part.startSeconds, endSeconds: part.endSeconds })),
    });
    return { screenplayPath: paths.scriptPath, provenancePath: paths.extractionPath, sha256: sourceSha256, durationSeconds, warning, reused: false, extractionProfile: settings.promptProfile ?? "custom" };
  } finally { runtime.cleanup(parts); }
}
