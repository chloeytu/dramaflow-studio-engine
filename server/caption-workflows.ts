import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type {
  CaptionCue,
  CaptionIssue,
  CaptionJob,
  CaptionSettings,
  Project,
} from "../shared/types.js";
import { APP_DATA_DIR, now } from "./config.js";
import type { DramaDatabase } from "./database.js";
import { buildRoughCutExecutionPolicy, type RoughCutExecutionPolicy } from "./rough-cut-routing.js";
import { z } from "zod";

export const CAPTION_RULES_VERSION = "dramaflow-caption-zh-v6";

export const CAPTION_RULES = [
  "全部字幕先使用剪映 文本→智能文本→识别字幕 生成，再按对应剧本逐句检查和修改",
  "识别后保留剪映识别字幕的系统默认高度；本项目 transform_y=-0.6，严禁把本地字幕导入默认 -0.8 当成系统默认",
  "横屏字号六号，竖屏字号十二号",
  "使用剪映默认字体，并启用阴影默认参数",
  "单独喊人的名字要独立分割；句中带人名时不要机械分割",
  "同一画面能完整显示的一句话不要断成多个短字幕",
  "字幕只能单行且全部字形必须落在剪映的字幕/操作安全区内；竖屏十二号默认字体每条最多十一字并以安全区实线目测为准，超出时必须在原字幕总时长内按语义和声头声尾切成前后两条，完整保留所有台词，不得删字、剪掉剧情、缩小字号或用拉宽字幕框代替切条",
  "禁止错别字，必须按剧本和实际配音核对",
  "字幕禁止标点符号",
  "字幕禁止阿拉伯数字，必须改成符合语境的中文数字",
  "字幕禁止空格",
  "字幕入点和出点必须与配音声头声尾对齐；只使用剪映原生识别字幕及其时间范围，拆分长字幕优先使用剪映提供的词级时间戳计算共享边界，前后字幕共同占用原识别字幕的时间范围；严禁把后半句顺延、按字数或等时长猜测，时间证据不足必须标记人工复核",
  "两个人连句说话必须按说话人分割，字幕不加标点",
  "按人物性别使用他或她，动物使用它",
  "禁止缺字幕、字幕重叠和字幕未对齐；保存前必须把剧本台词逐句与全部字幕拼接文本比对，任何未覆盖台词都要补齐或标记人工复核",
  "辱骂等敏感词按项目约定使用安全替代字，例如小可爱",
] as const;

export interface CaptionWordTiming {
  text: string;
  startSec: number;
  endSec: number;
  confidence?: number;
}

export type CaptionSplitAlignment =
  | {
      status: "aligned";
      boundarySec: number;
      left: { text: string; startSec: number; endSec: number };
      right: { text: string; startSec: number; endSec: number };
      evidence: "jianying_native_word_timestamps";
    }
  | {
      status: "needs_manual";
      reason: string;
    };

function normalizeAlignmentText(value: string) {
  return value.replace(punctuationPattern, "").replace(/\s+/gu, "");
}

/**
 * Align a safe-area caption split to Jianying native word/token timestamps.
 *
 * The function intentionally has no character-ratio fallback. When the words
 * cannot be matched confidently and in order, callers must keep the original
 * cue and request review instead of inventing a boundary.
 */
export function alignCaptionSplitToWords(values: {
  leftText: string;
  rightText: string;
  recognitionStartSec: number;
  recognitionEndSec: number;
  words: CaptionWordTiming[];
  fps?: number;
  minimumConfidence?: number;
}): CaptionSplitAlignment {
  const fps = values.fps ?? 30;
  const minimumConfidence = values.minimumConfidence ?? 0.8;
  if (!Number.isFinite(fps) || fps <= 0) return { status: "needs_manual", reason: "INVALID_FPS" };
  if (!Number.isFinite(values.recognitionStartSec) || !Number.isFinite(values.recognitionEndSec) ||
    values.recognitionEndSec <= values.recognitionStartSec) {
    return { status: "needs_manual", reason: "INVALID_RECOGNITION_RANGE" };
  }
  const leftText = normalizeAlignmentText(values.leftText);
  const rightText = normalizeAlignmentText(values.rightText);
  if (!leftText || !rightText) return { status: "needs_manual", reason: "EMPTY_SPLIT_TEXT" };
  const words = values.words
    .filter((word) => normalizeAlignmentText(word.text))
    .sort((left, right) => left.startSec - right.startSec || left.endSec - right.endSec);
  if (!words.length || words.some((word) => !Number.isFinite(word.startSec) ||
    !Number.isFinite(word.endSec) || word.endSec < word.startSec)) {
    return { status: "needs_manual", reason: "WORD_TIMESTAMPS_MISSING" };
  }
  if (words.some((word) => Number(word.confidence ?? 1) < minimumConfidence)) {
    return { status: "needs_manual", reason: "LOW_WORD_CONFIDENCE" };
  }

  let joined = "";
  const characterToWord: number[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const normalized = normalizeAlignmentText(words[index].text);
    joined += normalized;
    characterToWord.push(...Array.from(normalized, () => index));
  }
  const expected = leftText + rightText;
  const matchStart = joined.indexOf(expected);
  if (matchStart < 0 || joined.indexOf(expected, matchStart + 1) >= 0) {
    return { status: "needs_manual", reason: "TEXT_NOT_UNIQUELY_MATCHED" };
  }
  const leftLastCharacter = matchStart + Array.from(leftText).length - 1;
  const rightFirstCharacter = leftLastCharacter + 1;
  const leftWord = words[characterToWord[leftLastCharacter]];
  const rightWord = words[characterToWord[rightFirstCharacter]];
  if (!leftWord || !rightWord || rightWord.startSec < leftWord.startSec) {
    return { status: "needs_manual", reason: "WORD_ORDER_CONFLICT" };
  }
  const rawBoundary = (leftWord.endSec + rightWord.startSec) / 2;
  const boundarySec = Math.round(rawBoundary * fps) / fps;
  if (boundarySec <= values.recognitionStartSec || boundarySec >= values.recognitionEndSec) {
    return { status: "needs_manual", reason: "BOUNDARY_OUTSIDE_RECOGNITION_RANGE" };
  }
  return {
    status: "aligned",
    boundarySec,
    left: { text: values.leftText, startSec: values.recognitionStartSec, endSec: boundarySec },
    right: { text: values.rightText, startSec: boundarySec, endSec: values.recognitionEndSec },
    evidence: "jianying_native_word_timestamps",
  };
}

export function findMissingCaptionLines(scriptLines: string[], cues: CaptionCue[]) {
  const captionText = cues
    .slice()
    .sort((left, right) => left.startSec - right.startSec || left.index - right.index)
    .map((cue) => normalizeAlignmentText(cue.text))
    .join("");
  return scriptLines.filter((line) => {
    const normalized = normalizeAlignmentText(line.replace(/^[^：:]{1,20}[：:]/u, ""));
    return normalized.length > 0 && !captionText.includes(normalized);
  });
}

export interface CaptionWorkOrder {
  schemaVersion: "dramaflow-caption-work-order/v3";
  generatedAt: string;
  jobId: string;
  projectId: string;
  projectName: string;
  episodeNumber: number;
  draftName: string;
  draftPath: string;
  scriptPath: string;
  orientation: "portrait" | "landscape";
  fontSize: 6 | 12;
  executionMode: "codex_desktop";
  recognitionSource: "jianying_speech_recognition";
  alignmentSource: "jianying_native_word_timestamps";
  maxRuntimeSec: 600;
  executionPolicy: RoughCutExecutionPolicy;
  rulesVersion: string;
  rules: readonly string[];
  reportPath: string;
}

export const captionReportCueSchema = z.object({
  index: z.number().int().nonnegative(),
  text: z.string(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  speaker: z.string().nullable().optional(),
  fontSize: z.number().nullable().optional(),
  lineCount: z.number().int().positive().nullable().optional(),
  positionChanged: z.boolean().optional(),
  shadowEnabled: z.boolean().nullable().optional(),
  safeAreaContained: z.boolean().nullable().optional(),
  recognitionCueId: z.string().nullable().optional(),
  recognitionStartSec: z.number().nonnegative().nullable().optional(),
  recognitionEndSec: z.number().nonnegative().nullable().optional(),
  speechStartSec: z.number().nonnegative().nullable().optional(),
  speechEndSec: z.number().nonnegative().nullable().optional(),
  alignmentVerified: z.boolean().nullable().optional(),
});

const punctuationPattern = /[，。！？；：、,.!?;:'"“”‘’（）()【】\[\]《》〈〉…—\-~～·]/u;
const arabicDigitPattern = /[0-9]/u;
const whitespacePattern = /\s/u;

export function validateCaptionCues(
  cues: CaptionCue[],
  orientation: "portrait" | "landscape",
): CaptionIssue[] {
  const issues: CaptionIssue[] = [];
  const expectedFontSize = orientation === "portrait" ? 12 : 6;
  const ordered = [...cues].sort((left, right) => left.startSec - right.startSec || left.index - right.index);
  for (const cue of ordered) {
    const push = (code: string, message: string, actual?: string) => issues.push({
      code, severity: "error", cueIndex: cue.index, message, ...(actual ? { actual } : {}),
    });
    if (!cue.text.trim()) push("EMPTY_TEXT", "字幕内容为空");
    if (punctuationPattern.test(cue.text)) push("PUNCTUATION", "字幕含有标点符号", cue.text);
    if (arabicDigitPattern.test(cue.text)) push("ARABIC_DIGIT", "字幕含有阿拉伯数字", cue.text);
    if (whitespacePattern.test(cue.text)) push("WHITESPACE", "字幕含有空格、换行或其他空白字符", cue.text);
    if (/\r|\n/u.test(cue.text) || Number(cue.lineCount ?? 1) > 1) {
      push("MULTILINE", "字幕不是单行", cue.text);
    }
    if (orientation === "portrait" && Array.from(cue.text).length > 11) {
      push("SAFE_AREA_LENGTH", "竖屏十二号默认字体每条最多十一字，必须按语义和声音边界切条", cue.text);
    }
    if (cue.safeAreaContained === false) {
      push("SAFE_AREA_OVERFLOW", "字幕字形超出剪映字幕/操作安全区，必须切条并重新目测复核", cue.text);
    }
    if (!Number.isFinite(cue.startSec) || !Number.isFinite(cue.endSec) || cue.endSec <= cue.startSec) {
      push("INVALID_TIMING", "字幕时间区间无效");
    }
    if (!cue.recognitionCueId || !Number.isFinite(cue.recognitionStartSec) ||
      !Number.isFinite(cue.recognitionEndSec) || Number(cue.recognitionEndSec) <= Number(cue.recognitionStartSec)) {
      push("RECOGNITION_RANGE_MISSING", "缺少剪映原识别字幕的时间范围，无法确认拆条没有顺延");
    } else if (cue.startSec < Number(cue.recognitionStartSec) - 0.01 ||
      cue.endSec > Number(cue.recognitionEndSec) + 0.01) {
      push("OUTSIDE_RECOGNITION_RANGE", "字幕超出原识别字幕时间范围，禁止把拆出的后半句顺延", `${cue.startSec.toFixed(2)}–${cue.endSec.toFixed(2)}`);
    }
    if (cue.alignmentVerified !== true || !Number.isFinite(cue.speechStartSec) ||
      !Number.isFinite(cue.speechEndSec) || Number(cue.speechEndSec) <= Number(cue.speechStartSec)) {
      push("SPEECH_ALIGNMENT_UNVERIFIED", "必须逐条记录并复核实际声头和声尾");
    } else {
      if (Math.abs(cue.startSec - Number(cue.speechStartSec)) > 0.12) {
        push("SPEECH_START_MISMATCH", "字幕入点没有对齐实际声头", `${cue.startSec.toFixed(2)} / ${Number(cue.speechStartSec).toFixed(2)}`);
      }
      if (Math.abs(cue.endSec - Number(cue.speechEndSec)) > 0.12) {
        push("SPEECH_END_MISMATCH", "字幕出点没有对齐实际声尾", `${cue.endSec.toFixed(2)} / ${Number(cue.speechEndSec).toFixed(2)}`);
      }
    }
    if (cue.fontSize !== null && cue.fontSize !== undefined && Math.abs(cue.fontSize - expectedFontSize) > 0.01) {
      push("FONT_SIZE", `${orientation === "portrait" ? "竖屏" : "横屏"}字幕字号必须为${expectedFontSize}号`, String(cue.fontSize));
    }
    if (cue.positionChanged) push("POSITION_CHANGED", "字幕位置被移动，必须恢复剪映默认高度");
    if (cue.shadowEnabled === false) push("SHADOW_DISABLED", "字幕必须使用阴影默认参数");
  }
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (current.startSec < previous.endSec - 0.01) {
      issues.push({
        code: "OVERLAP", severity: "error", cueIndex: current.index,
        message: `与上一条字幕重叠 ${(previous.endSec - current.startSec).toFixed(2)} 秒`,
      });
    }
    const gap = current.startSec - previous.endSec;
    if (gap >= -0.01 && gap <= 0.12 &&
      previous.speaker && previous.speaker === current.speaker &&
      previous.text.length <= 7 && current.text.length <= 7 &&
      previous.text.length + current.text.length <= 14) {
      issues.push({
        code: "POSSIBLE_FRAGMENT", severity: "warning", cueIndex: current.index,
        message: "同一说话人的相邻短字幕可能可以合并为一个画面，请按完整语义和配音复核",
        actual: `${previous.text}+${current.text}`,
      });
    }
  }
  const recognitionGroups = new Map<string, CaptionCue[]>();
  for (const cue of ordered) {
    if (!cue.recognitionCueId) continue;
    const group = recognitionGroups.get(cue.recognitionCueId) ?? [];
    group.push(cue);
    recognitionGroups.set(cue.recognitionCueId, group);
  }
  for (const group of recognitionGroups.values()) {
    if (group.length < 2) continue;
    const groupOrdered = [...group].sort((left, right) => left.startSec - right.startSec);
    const expectedStart = Number(groupOrdered[0].recognitionStartSec);
    const expectedEnd = Number(groupOrdered[0].recognitionEndSec);
    if (Number.isFinite(expectedStart) && Number.isFinite(expectedEnd) &&
      (Math.abs(groupOrdered[0].startSec - expectedStart) > 0.01 ||
        Math.abs(groupOrdered[groupOrdered.length - 1].endSec - expectedEnd) > 0.01)) {
      issues.push({
        code: "SPLIT_RANGE_NOT_COVERED", severity: "error",
        cueIndex: groupOrdered[groupOrdered.length - 1].index,
        message: "拆分字幕没有完整覆盖原识别字幕外边界，禁止把后半句压短或截断话尾",
        actual: `${groupOrdered[0].startSec.toFixed(2)}–${groupOrdered[groupOrdered.length - 1].endSec.toFixed(2)} / ${expectedStart.toFixed(2)}–${expectedEnd.toFixed(2)}`,
      });
    }
    for (let index = 1; index < groupOrdered.length; index += 1) {
      const gap = groupOrdered[index].startSec - groupOrdered[index - 1].endSec;
      if (gap > 0.12) {
        issues.push({
          code: "SPLIT_TIMING_GAP", severity: "error", cueIndex: groupOrdered[index].index,
          message: `同一识别字幕拆条后出现 ${gap.toFixed(2)} 秒空档，必须按实际半句声头声尾复核`,
        });
      }
    }
  }
  return issues;
}

function walkTextFiles(root: string, depth = 0): string[] {
  if (!existsSync(root) || depth > 5) return [];
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...walkTextFiles(path, depth + 1));
    else if (entry.isFile() && /\.(txt|md|docx)$/iu.test(entry.name)) result.push(path);
  }
  return result;
}

export function resolveEpisodeScript(
  project: Project,
  settings: CaptionSettings,
  episodeNumber: number,
  explicitPath?: string,
) {
  if (explicitPath) {
    const path = resolve(explicitPath);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`剧本文件不存在：${path}`);
    return path;
  }
  const roots = [
    settings.scriptRoot,
    join(dirname(project.videoOutputRoot || project.rootPath), "剧本"),
    join(project.rootPath, "剧本"),
    project.rootPath,
  ].filter(Boolean).map((path) => resolve(path));
  const patterns = [
    new RegExp(`(^|[^0-9])EP0*${episodeNumber}([^0-9]|$)`, "iu"),
    new RegExp(`(^|[^0-9])0*${episodeNumber}([^0-9]|$)`, "u"),
  ];
  for (const root of [...new Set(roots)]) {
    const matches = walkTextFiles(root).filter((path) => patterns.some((pattern) => pattern.test(basename(path))));
    if (matches.length) return matches.sort((left, right) => left.length - right.length || left.localeCompare(right))[0];
  }
  throw new Error(`找不到第${episodeNumber}集剧本，请在字幕设置中指定剧本目录`);
}

function buildPrompt(order: CaptionWorkOrder) {
  return `请直接执行“${order.projectName}”第${order.episodeNumber}集的剪映字幕工单，不要只复述方案。

工单：${join(dirname(order.reportPath), "work-order.json")}
剧本：${order.scriptPath}
剪映草稿：${order.draftPath || order.draftName}

必须使用 computer-use 技能操作本机剪映；不要启动 codex exec，不要调用任何 OpenAI API，不要创建子代理。
严格读取工单中的 executionPolicy：确定性检查和剪映原生字幕识别不得升级为模型任务；Codex 任务只使用对应的模型、推理强度、局部证据和 token 上限。每个阶段最多尝试一次，达到预算或证据不足时保留原内容并标记 needs_manual，禁止用更高推理强度反复重试。

执行顺序：
1. 完整读取工单、剧本和其中16条字幕规则，先确认只编辑第${order.episodeNumber}集对应的子草稿或时间段，其他集内容不得改动。
2. 在剪映进入 文本→智能文本→识别字幕，用剪映本地/客户端识别生成全部对白字幕。
3. 逐条听配音并对照剧本校正错字、漏字、他她它、中文数字、说话人分割、称呼分割和敏感词替代；剧本与实际配音冲突时以实际配音语义为准并在报告记录。
4. 保持默认字幕位置和默认字体，启用阴影默认参数；本片为${order.orientation === "portrait" ? "竖屏" : "横屏"}，字号统一设为${order.fontSize}号。
5. 在播放器菜单开启“安全区→字幕/操作安全区”。删除全部标点、阿拉伯数字、空格与换行；能在一个画面完整显示且不越安全区的一句话不得拆碎；每条只能一行。竖屏十二号默认字体每条最多十一字，并以全部字形落在安全区实线内的目测结果为最终标准。超出时必须在原字幕总时长内按语义和实际发声边界切成前后两条，完整保留全部文字；严禁删字、缩小字号、缩短视频、剪掉剧情或用拉宽字幕框代替切条。
6. 直接使用剪映原生识别字幕及其时间范围，逐条听校并把入点对齐声头、出点对齐声尾；剪映能提供可靠词级时间戳时，切开的前后字幕必须通过 alignCaptionSplitToWords 计算同一个共享帧边界，并共同留在原识别字幕总范围内。严禁提取音频调用本地语音模型，也严禁按字数或等时长猜时间、给后半句新增时长或把后续字幕整体推迟；词序、置信度或时间戳不满足时保持原字幕并标记 needs_manual。执行 findMissingCaptionLines 将剧本台词逐句与字幕拼接文本比对，补齐漏句；检查两人连句、字幕重叠，保持安全区显示并完整播放复检一次第${order.episodeNumber}集。
7. 把最终字幕清单和问题写到 ${order.reportPath}，JSON字段为 status、recognitionCueCount、cues、issues、notes。cues 每项必须包含 index、text、startSec、endSec、recognitionCueId、recognitionStartSec、recognitionEndSec、speechStartSec、speechEndSec、alignmentVerified，并记录 fontSize、lineCount、positionChanged、shadowEnabled、safeAreaContained。
8. 保存草稿后执行：
   curl -sS -X POST http://127.0.0.1:4317/api/caption-jobs/${order.jobId}/complete-from-report -H 'Content-Type: application/json' --data '{}'
9. 如果剪映识别、草稿访问或校对无法完成，把 status 写为 needs_manual 或 failed，并在 issues/notes 中写明具体阻塞，再执行同一回填命令。

严禁凭空补台词、移动字幕位置、修改其他集、覆盖原始视频或使用外部 API。`;
}

export function createCaptionWorkOrder(database: DramaDatabase, values: {
  projectId: string;
  episodeNumber: number;
  roughCutBatchId?: string | null;
  draftName: string;
  draftPath: string;
  scriptPath?: string;
  orientation?: "portrait" | "landscape";
}): CaptionJob {
  const project = database.getProject(values.projectId);
  if (!project) throw new Error("项目不存在");
  const settings = database.getCaptionSettings(values.projectId);
  const scriptPath = resolveEpisodeScript(project, settings, values.episodeNumber, values.scriptPath);
  const orientation = values.orientation ?? "portrait";
  const job = database.createCaptionJob({
    projectId: values.projectId,
    roughCutBatchId: values.roughCutBatchId ?? null,
    episodeNumber: values.episodeNumber,
    draftName: values.draftName,
    draftPath: values.draftPath,
    scriptPath,
    orientation,
  });
  const folder = join(APP_DATA_DIR, "captions", values.projectId, `EP${String(values.episodeNumber).padStart(3, "0")}`, job.id);
  mkdirSync(folder, { recursive: true });
  const reportPath = join(folder, "report.json");
  const workOrderPath = join(folder, "work-order.json");
  const promptPath = join(folder, "codex-worker.prompt.md");
  const order: CaptionWorkOrder = {
    schemaVersion: "dramaflow-caption-work-order/v3", generatedAt: now(), jobId: job.id,
    projectId: project.id, projectName: project.name, episodeNumber: values.episodeNumber,
    draftName: values.draftName, draftPath: values.draftPath, scriptPath, orientation,
    fontSize: orientation === "portrait" ? 12 : 6,
    executionMode: "codex_desktop", recognitionSource: "jianying_speech_recognition",
    alignmentSource: "jianying_native_word_timestamps", maxRuntimeSec: 600,
    executionPolicy: buildRoughCutExecutionPolicy(),
    rulesVersion: CAPTION_RULES_VERSION, rules: CAPTION_RULES, reportPath,
  };
  writeFileSync(workOrderPath, JSON.stringify(order, null, 2), "utf8");
  writeFileSync(promptPath, buildPrompt(order), "utf8");
  const prompt = `请完整读取并执行这个本地任务文件：${promptPath}\n直接开始，不要只复述内容。`;
  const codexDeepLink = `codex://new?path=${encodeURIComponent(project.rootPath)}&prompt=${encodeURIComponent(prompt)}`;
  return database.updateCaptionJob(job.id, {
    workOrderPath, promptPath, reportPath, codexDeepLink, status: "queued",
  })!;
}
