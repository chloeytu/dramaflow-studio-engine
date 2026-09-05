import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { basename, extname, join, resolve, sep } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import type { SourceBeat, SourceChapterCard } from "../../shared/types.js";
import { analyzeAnimatedContentSafety, animatedContentSafetyError } from "./content-safety.js";
import { analyzeDialogueNaturalness, type DialogueNaturalnessIssue } from "./dialogue-naturalness.js";

export function sha256(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

export function writingRoot(projectRoot: string) {
  if (!existsSync(projectRoot) || !statSync(projectRoot).isDirectory()) throw new Error("项目目录不可用，需要重新定位；不会新建同名目录");
  const actualRoot = realpathSync(projectRoot);
  for (const part of [".dramaflow", ".dramaflow/writing", ".dramaflow/writing/sources", ".dramaflow/writing/runs", ".dramaflow/writing/artifacts", ".dramaflow/writing/exports"]) {
    const path = join(projectRoot, part);
    if (existsSync(path) && !realpathSync(path).startsWith(actualRoot + sep)) throw new Error("项目写作目录的符号链接指向其他位置，已拒绝写入");
  }
  const root = join(projectRoot, ".dramaflow", "writing");
  for (const folder of ["sources", "runs", "artifacts", "exports"]) {
    mkdirSync(join(root, folder), { recursive: true });
  }
  return root;
}

export function immutableSnapshot(
  sourcePath: string,
  projectRoot: string,
  preferredName?: string,
) {
  const bytes = readFileSync(sourcePath);
  const checksum = sha256(bytes);
  const safeName = (preferredName ?? basename(sourcePath)).replace(
    /[^\p{L}\p{N}._-]+/gu,
    "_",
  );
  const destination = join(
    writingRoot(projectRoot),
    "sources",
    `${checksum.slice(0, 16)}-${safeName}`,
  );
  if (!existsSync(destination)) copyFileSync(sourcePath, destination);
  return { destination, checksum, size: bytes.byteLength };
}

export function immutableSnapshotBytes(
  bytes: Uint8Array,
  projectRoot: string,
  name: string,
) {
  const checksum = sha256(bytes);
  const safeName = name.replace(/[^\p{L}\p{N}._-]+/gu, "_");
  const destination = join(
    writingRoot(projectRoot),
    "sources",
    `${checksum.slice(0, 16)}-${safeName}`,
  );
  if (!existsSync(destination)) writeFileSync(destination, bytes);
  return { destination, checksum, size: bytes.byteLength };
}

function normalizeText(value: string) {
  return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/**
 * Flags a naked time/scene bridge that introduces a new activity without a
 * visible consequence from the previous beat.  This is intentionally narrow:
 * a time phrase is allowed when the same sentence names the causal result,
 * changed evidence, injury, resource loss, pursuit, or decision that makes the
 * next action necessary.
 */
export function detectsUncausedTimeJump(text: string) {
  const normalized = normalizeText(text).trim();
  if (!/(?:随后|之后|第二天|次日|翌日|过了一会儿|不久后|他们又|两人又)/u.test(normalized)) return false;
  const causalEvidence = /(?:因为|由于|导致|逼得|迫使|所以|因此|于是|结果|才|顺着|循着|发现|看见|听见|闻到|留下|引来|暴露|失去|受伤|中毒|倒下|沉底|涌出|断裂|坍塌|追来|逃向|决定|必须|不得不)/u;
  return !causalEvidence.test(normalized);
}

function isNonPerformedScriptMetadata(line: string) {
  return /^(?:第[零〇一二三四五六七八九十百千万\d]+集《[^》]+》|EP\s*0*\d+\b|视听基调\s*[：:｜|])/i.test(line.trim());
}

// Scene headings in the user's reference scripts use both compact markers
// (日/夜/晨/昏) and natural dayparts (上午/中午/下午/傍晚/黄昏/深夜/凌晨).
const SCRIPT_SCENE_HEADING = /^\s*\d+(?:-\d+)?\s+.+?(?:清晨|上午|中午|下午|傍晚|黄昏|深夜|凌晨|日|夜|晨|昏)\s*\/\s*(?:内|外)/;

export function decodeText(bytes: Uint8Array) {
  // TextDecoder handles UTF-8 BOM. GB18030 covers common legacy Chinese TXT.
  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const replacements = (utf8.match(/�/g) ?? []).length;
  if (replacements <= Math.max(2, utf8.length / 1000)) {
    return normalizeText(utf8);
  }
  try {
    return normalizeText(new TextDecoder("gb18030").decode(bytes));
  } catch {
    return normalizeText(utf8);
  }
}

function paragraphBeats(
  _documentChecksum: string,
  chapterNumber: number,
  content: string,
): SourceBeat[] {
  return content
    .split(/\n\s*\n|(?<=[。！？!?])\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((sourceText, paragraphIndex) => ({
      sourceBeatId: "",
      paragraphIndex,
      sourceText,
      characters: [],
      locations: [],
      conflict: null,
      resourceChange: null,
      visualPotential: null,
      downstreamCause: null,
    }))
    .map((beat, index) => ({
      ...beat,
      sourceBeatId: `SB-C${String(chapterNumber).padStart(4, "0")}-${String(
        index + 1,
      ).padStart(3, "0")}`,
    }));
}

export function parseNovelChapters(
  documentId: string,
  documentChecksum: string,
  raw: string,
  seasonStart = 1,
  seasonEnd = 220,
): SourceChapterCard[] {
  const text = normalizeText(raw);
  // Keep blank lines between chapters out of the heading match. JavaScript's
  // `\s` includes newlines, which otherwise shifts paragraph offsets from the
  // second chapter onward.
  const heading = /^[\t \u3000]*(?:#{1,6}[\t \u3000]*)?第[\t \u3000]*([零〇一二三四五六七八九十百千万\d]+)[\t \u3000]*章(?:[\t \u3000]+|[：:、.-]*)(.*?)[\t \u3000]*$/gm;
  type Heading = { numberText: string; title: string; startOffset: number; bodyStart: number; segmentEnd?: number };
  const standardHeadings: Heading[] = [...text.matchAll(heading)].map((match) => ({
    numberText: match[1], title: match[2]?.trim() ?? "", startOffset: match.index ?? 0,
    bodyStart: (match.index ?? 0) + match[0].length,
  }));
  // Some downloaders preserve one immutable divider per catalog chapter but
  // occasionally export a heading as `第86 标题` (missing only the `章`).  A
  // naked fallback across the whole novel would mistake body prose for a new
  // chapter, so accept this form only as the first non-blank line immediately
  // after a 20+ character divider, then merge it with standard headings by
  // immutable source offset.
  const divider = /^[\t \u3000]*-{20,}[\t \u3000]*$/gm;
  const dividers = [...text.matchAll(divider)];
  const dividerHeadings: Heading[] = dividers.flatMap((boundary, index) => {
    const segmentStart = (boundary.index ?? 0) + boundary[0].length;
    const segmentEnd = dividers[index + 1]?.index ?? text.length;
    const segment = text.slice(segmentStart, segmentEnd);
    const standard = /^[\t \u3000]*(?:#{1,6}[\t \u3000]*)?第[\t \u3000]*([零〇一二三四五六七八九十百千万\d]+)[\t \u3000]*章(?:[\t \u3000]+|[：:、.-]*)(.*?)[\t \u3000]*$/m.exec(segment);
    const missingMarker = standard ? null : /^[\t \u3000]*(?:#{1,6}[\t \u3000]*)?第[\t \u3000]*([零〇一二三四五六七八九十百千万\d]+)[\t \u3000]+(.+?)[\t \u3000]*$/m.exec(segment);
    const match = standard ?? missingMarker;
    if (!match || match.index == null || segment.slice(0, match.index).trim()) return [];
    const startOffset = segmentStart + match.index;
    return [{ numberText: match[1], title: match[2]?.trim() ?? "", startOffset,
      bodyStart: startOffset + match[0].length, segmentEnd }];
  });
  // Exporters may place the first chapter before their first divider and use
  // dividers only between chapters. Merge by immutable heading offset instead
  // of requiring the divider scan to rediscover chapter one.
  const mergedHeadings = new Map(standardHeadings.map(item => [item.startOffset, item]));
  for (const item of dividerHeadings) if (!mergedHeadings.has(item.startOffset)) mergedHeadings.set(item.startOffset, item);
  const merged = [...mergedHeadings.values()].sort((left, right) => left.startOffset - right.startOffset);
  const matches = merged.length > standardHeadings.length ? merged : standardHeadings;
  if (!matches.length) throw new Error("没有识别到“第N章”章节标题");
  const volumes = [...text.matchAll(/^[\t \u3000]*(?:#{1,6}[\t \u3000]*)?(第[零〇一二三四五六七八九十百千万\d]+[卷部][^\n]*)$/gm)];
  const seen = new Set<number>();
  let offset = 0;
  let previousVolume = -1;
  let volume = -1;
  return matches.map((match, index) => {
    const printedNumber = chineseInteger(match.numberText);
    if (!Number.isInteger(printedNumber) || printedNumber < 1) {
      throw new Error(`无法识别章节号：${match.numberText}`);
    }
    const startOffset = match.startOffset;
    while (volume + 1 < volumes.length && volumes[volume + 1].index! < startOffset) volume++;
    // Restart numbering only at an explicit new volume, never silently merge
    // duplicate headings or use file order to conceal missing chapter numbers.
    if (index > 0 && printedNumber === 1 && volume > previousVolume) {
      offset = Math.max(...seen);
    }
    previousVolume = volume;
    const chapterNumber = offset + printedNumber;
    if (seen.has(chapterNumber)) throw new Error(`发现重复章节：第${chapterNumber}章`);
    seen.add(chapterNumber);
    const bodyStart = match.bodyStart;
    const nextChapter = matches[index + 1]?.startOffset ?? text.length;
    const endOffset = match.segmentEnd ?? (volumes.find((item) => item.index! > bodyStart && item.index! < nextChapter)?.index ?? nextChapter);
    const content = text.slice(bodyStart, endOffset).trim();
    return {
      id: `${documentId}-chapter-${chapterNumber}`,
      documentId,
      chapterNumber,
      title: `${volume >= 0 ? `${volumes[volume][1].trim()} · 第${printedNumber}章 ` : ""}${match.title || `第${printedNumber}章`}`,
      startOffset,
      endOffset,
      checksum: sha256(content),
      inSeasonRange:
        chapterNumber >= seasonStart && chapterNumber <= seasonEnd,
      beats: paragraphBeats(documentChecksum, chapterNumber, content),
    };
  });
}

export function chineseInteger(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits: Record<string, number> = {
    零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4,
    五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 两: 2,
  };
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let section = 0;
  let number = 0;
  for (const char of value) {
    if (char in digits) number = digits[char];
    else if (char in units) {
      const unit = units[char];
      if (unit === 10000) {
        section = (section + number) * unit;
        total += section;
        section = 0;
      } else section += (number || 1) * unit;
      number = 0;
    }
  }
  return total + section + number;
}

export interface ImportedScript {
  episodeNumber: number | null;
  episodeLabel: string | null;
  name: string;
  sourcePath: string;
  versionParts: number[] | null;
  modifiedAtMs: number | null;
  bytes: Uint8Array;
  text: string;
  kind: "reference_script" | "supplement";
  estimatedDurationSec: number | null;
}

export function episodeNumberFromName(name: string) {
  const normalized = name.trim();
  const match = normalized.match(
    /(?:^|[^a-z])(?:ep(?:isode)?\s*[-_：:]?\s*)?(\d{1,3})(?:\.5)?(?:[^\d]|$)/i,
  );
  return match ? Number(match[1]) : null;
}

export function episodeNumberForArtifactTextFile(
  file: { path?: unknown; episodeNumber?: unknown },
  index: number,
  artifactEpisodeNumbers: unknown[] = [],
) {
  const declared = Number(file.episodeNumber);
  if (Number.isInteger(declared) && declared > 0) return declared;
  const ordered = Number(artifactEpisodeNumbers[index]);
  if (Number.isInteger(ordered) && ordered > 0) return ordered;
  if (typeof file.path !== "string") return null;
  const name = basename(file.path);
  const explicit = name.match(/(?:^|[-_])EP(\d{1,3})(?!\d)/i) ?? name.match(/第\s*0*(\d{1,3})\s*集/);
  return explicit ? Number(explicit[1]) : null;
}

function scriptVersionFromName(name: string) {
  const stem = basename(name, extname(name));
  const matches = [
    ...stem.matchAll(/v(?:er(?:sion)?)?\s*[-_.]?\s*(\d+(?:[._]\d+)*)/gi),
    ...stem.matchAll(/版本\s*[-_.]?\s*(\d+(?:[._]\d+)*)/g),
  ].sort((left, right) => (left.index ?? 0) - (right.index ?? 0));
  const marker = matches.at(-1);
  return marker
    ? marker[1].split(/[._]/).map((part) => Number(part))
    : null;
}

function compareVersionParts(left: number[], right: number[]) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function selectLatestScriptVersions(scripts: ImportedScript[]) {
  const selected: ImportedScript[] = [];
  const skipped: ImportedScript[] = [];
  const grouped = new Map<number, ImportedScript[]>();
  for (const script of scripts) {
    if (script.episodeNumber == null) {
      selected.push(script);
      continue;
    }
    grouped.set(script.episodeNumber, [
      ...(grouped.get(script.episodeNumber) ?? []),
      script,
    ]);
  }
  for (const candidates of grouped.values()) {
    const ranked = candidates.slice().sort((left, right) => {
      if (left.versionParts && !right.versionParts) return -1;
      if (!left.versionParts && right.versionParts) return 1;
      if (left.versionParts && right.versionParts) {
        const versionDifference = compareVersionParts(
          right.versionParts,
          left.versionParts,
        );
        if (versionDifference) return versionDifference;
      }
      const modifiedDifference =
        (right.modifiedAtMs ?? 0) - (left.modifiedAtMs ?? 0);
      if (modifiedDifference) return modifiedDifference;
      return right.name.localeCompare(left.name, "zh-CN", {
        numeric: true,
        sensitivity: "base",
      });
    });
    selected.push(ranked[0]);
    skipped.push(...ranked.slice(1));
  }
  return { selected, skipped };
}

export function declaredScriptDuration(text: string) {
  const seconds = text.match(/目标时长\s*[：:]\s*(\d+(?:\.\d+)?)\s*秒/);
  if (seconds) return Math.round(Number(seconds[1]));
  const minuteSeconds = text.match(
    /目标时长\s*[：:]\s*(\d+)\s*分(?:钟)?\s*(\d+)\s*秒/,
  );
  if (minuteSeconds) {
    return Number(minuteSeconds[1]) * 60 + Number(minuteSeconds[2]);
  }
  const minutes = text.match(/目标时长\s*[：:]\s*(\d+(?:\.\d+)?)\s*分钟/);
  return minutes ? Math.round(Number(minutes[1]) * 60) : null;
}

export function estimateScriptDuration(text: string, options?: { ignoreDeclared?: boolean }) {
  const declared = options?.ignoreDeclared ? null : declaredScriptDuration(text);
  if (declared != null && declared > 0) return declared;
  const lines = normalizeText(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("#"))
    .filter((line) => !/^[-—]{3,}$/.test(line))
    .filter((line) => !isNonPerformedScriptMetadata(line))
    .filter((line) => !SCRIPT_SCENE_HEADING.test(line));
  let seconds = 0;
  for (const line of lines) {
    if (/^人物[：:]/.test(line)) continue;
    // Action directions frequently use a label such as `△特写：...`.  They
    // must be timed as visible action, not as a long spoken line.  Keep this
    // exclusion aligned with analyzeShortDramaScript and the TXT preflight.
    const dialogue = line.match(/^(?![△▲【])[^：:]{1,24}[：:](.+)$/);
    if (dialogue) {
      const spoken = dialogue[1];
      const spokenChars = (spoken.match(/[\u3400-\u9fff]/g) ?? []).length;
      const pauses = (spoken.match(/[，。？！…]/g) ?? []).length;
      seconds += Math.max(0.8, spokenChars / 4.2 + pauses * 0.12);
      continue;
    }
    if (/^(?:△|▲|【动作】)/.test(line)) {
      const actionChars = (line.match(/[\u3400-\u9fff]/g) ?? []).length;
      seconds += Math.min(4, Math.max(0.7, actionChars / 9));
      continue;
    }
    const proseChars = (line.match(/[\u3400-\u9fff]/g) ?? []).length;
    seconds += Math.min(3, Math.max(0.5, proseChars / 10));
  }
  return Math.max(1, Math.round(seconds));
}

export interface ShortDramaScriptAnalysis {
  declaredTargetSeconds: number | null;
  estimatedContentSeconds: number;
  sceneCount: number;
  dialogueCharacters: number;
  dialogueLines: number;
  effectiveDialogueCharacters: number;
  effectiveDialogueLines: number;
  minimumDialogueCharacters: number;
  minimumDialogueLines: number;
  speakerCount: number;
  speakers: string[];
  actionNodes: number;
  actionCharacters: number;
  performedCharacters: number;
  performedBlocks: number;
  shortDialogueRatio: number;
  performanceCueCoverage: number;
  dialogueNaturalnessScore: number;
  dialogueNaturalnessIssues: DialogueNaturalnessIssue[];
  timedRanges: Array<[number, number]>;
  errors: string[];
  warnings: string[];
}

export function analyzeShortDramaScript(
  text: string,
  targetSeconds?: number,
): ShortDramaScriptAnalysis {
  const lines = normalizeText(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const dialoguePattern = /^(?!人物[：:])([^#△【\s][^：:]{0,24})[：:](.+)$/;
  const scenePattern = SCRIPT_SCENE_HEADING;
  const rangePattern = /【\s*(\d+)\s*[–—-]\s*(\d+)\s*秒\s*】/;
  const dialogue: Array<{ speaker: string; cue: string | null; content: string; characters: number }> = [];
  const actions: string[] = [];
  const performedBlocks: string[] = [];
  const scenes: string[] = [];
  const timedRanges: Array<[number, number]> = [];
  for (const line of lines) {
    if (isNonPerformedScriptMetadata(line)) continue;
    if (scenePattern.test(line)) {
      scenes.push(line);
      const range = line.match(rangePattern);
      if (range) timedRanges.push([Number(range[1]), Number(range[2])]);
      continue;
    }
    if (!/^人物[：:]/.test(line) && !isNonPerformedScriptMetadata(line)) performedBlocks.push(line);
    const match = line.match(dialoguePattern);
    if (match) {
      const label = match[1].trim();
      const cue = label.match(/[（(]([^）)]+)[）)]\s*$/)?.[1]?.trim() ?? null;
      dialogue.push({
        speaker: label.replace(/[（(][^）)]*[）)]\s*$/, "").trim(),
        cue,
        content: match[2].trim(),
        characters: (match[2].match(/[\u3400-\u9fff]/g) ?? []).length,
      });
    } else if (line.startsWith("△")) {
      actions.push(line.slice(1).trim());
    }
  }
  const declaredTarget = text.match(/目标时长\s*[：:]\s*(\d+)\s*秒/);
  const declaredTargetSeconds = declaredTarget ? Number(declaredTarget[1]) : null;
  const effectiveTargetSeconds = targetSeconds ?? declaredTargetSeconds ?? 90;
  if (!Number.isFinite(effectiveTargetSeconds) || effectiveTargetSeconds <= 0) {
    throw new Error("剧本目标时长必须是正数");
  }
  const durationRatio = effectiveTargetSeconds / 90;
  // The three user-supplied finished-script templates average 8.5-18 dialogue
  // turns per episode. Requiring 20 turns for a 90-second episode encouraged
  // generators to split one natural sentence into several telegram fragments.
  // Keep a capacity floor, but let spoken character count and read-aloud timing
  // carry the duration check.
  const minimumDialogueLines = Math.max(8, Math.ceil(effectiveTargetSeconds / 6));
  const minimumDialogueCharacters = Math.max(90, Math.ceil(effectiveTargetSeconds * 2.25));
  const dialogueCharacterMin = Math.max(80, Math.round(230 * durationRatio));
  const dialogueCharacterMax = Math.max(dialogueCharacterMin + 30, Math.round(320 * durationRatio));
  const dialogueLineMin = Math.max(8, Math.round(12 * durationRatio));
  const dialogueLineMax = Math.max(dialogueLineMin + 5, Math.round(30 * durationRatio));
  const dialogueCharacters = dialogue.reduce((sum, item) => sum + item.characters, 0);
  const actionCharacters = actions.reduce((sum, item) => sum + (item.match(/[\u3400-\u9fff]/g) ?? []).length, 0);
  const performedCharacters = performedBlocks.reduce((sum, item) => sum + (item.match(/[\u3400-\u9fff]/g) ?? []).length, 0);
  const effectiveDialogue = dialogue.filter((item) =>
    !/(?:广播|通报|系统|播报|旁白|画外音|字幕)|^OS$/i.test(item.speaker)
    && !/(?:^|\b)OS(?:\b|$)|旁白|独白|画外音/i.test(item.cue ?? ""),
  );
  const effectiveDialogueCharacters = effectiveDialogue.reduce((sum, item) => sum + item.characters, 0);
  const speakers = [...new Set(dialogue.map((item) => item.speaker))].sort();
  const shortDialogueRatio = dialogue.length
    ? dialogue.filter((item) => item.characters <= 22).length / dialogue.length
    : 0;
  const performanceCueCoverage = dialogue.length
    ? dialogue.filter((item) => item.cue).length / dialogue.length
    : 0;
  const errors: string[] = [];
  const warnings: string[] = [];
  const contentSafetyIssues = analyzeAnimatedContentSafety(text);
  if (contentSafetyIssues.length) errors.push(animatedContentSafetyError(contentSafetyIssues));
  const uncausedBridge = lines.find((line) => detectsUncausedTimeJump(line));
  if (uncausedBridge) {
    errors.push(`发现无因果时间/场景跳转：${uncausedBridge.slice(0, 100)}。必须写明上一事件的结果如何迫使人物进入下一事件`);
  }
  const compositeSceneHeading = scenes.find((line) => {
    const location = line
      .replace(/^\s*\d+(?:-\d+)?\s+/, "")
      .replace(
        /\s+(?:(?:暴雨|大雨|小雨|雨|雪)?(?:清晨|上午|中午|下午|傍晚|黄昏|深夜|凌晨|日|夜|晨|昏)(?:\s*(?:转|至|→)\s*(?:清晨|上午|中午|下午|傍晚|黄昏|深夜|凌晨|日|夜|晨|昏))?|日夜|昼夜)\s*\/\s*(?:内外|外内|内|外).*$/,
        "",
      )
      .trim();
    const mergesLocations = /[\/／]/.test(location);
    const mergesInteriorAndExterior = /\/\s*(?:内外|外内)(?:\s|$)/u.test(line);
    return mergesLocations || mergesInteriorAndExterior;
  });
  if (compositeSceneHeading) {
    errors.push(
      `场景标题把多个场景写在同一场：${compositeSceneHeading}。每个场号只允许一个物理地点和单一内/外景状态；换地点或内外景切换必须另起连续场号`,
    );
  }
  const dialogueNaturalness = analyzeDialogueNaturalness(text);
  errors.push(...dialogueNaturalness.errors);
  warnings.push(...dialogueNaturalness.warnings);
  const estimatedContentSeconds = estimateScriptDuration(text, { ignoreDeclared: true });
  if (targetSeconds != null && declaredTargetSeconds != null && declaredTargetSeconds !== targetSeconds) {
    warnings.push(`正文声明 ${declaredTargetSeconds} 秒，与本集预算 ${targetSeconds} 秒不一致；以数据库目标为准`);
  }
  if (scenes.length < 1 || scenes.length > 4) warnings.push(`场次数为 ${scenes.length}；请按目标秒数检查是否为凑场或场景过载，不按固定场数自动退稿`);
  if (timedRanges.length) errors.push("可读剧本的场景标题不应展示分秒时间轴；节拍只保留在内部结构数据中");
  if (estimatedContentSeconds < 55 || estimatedContentSeconds > 145) {
    errors.push(`按对白与可拍动作实估 ${estimatedContentSeconds} 秒，超出自动候选的明显异常范围 55–145 秒`);
  } else if (estimatedContentSeconds < 80 || estimatedContentSeconds > 110) {
    warnings.push(`按对白与可拍动作实估 ${estimatedContentSeconds} 秒，偏离90秒目标；请人工检查表演速度和剪辑，但不得为命中估时删掉必要戏剧节拍`);
  }
  if (effectiveDialogue.length < minimumDialogueLines) {
    warnings.push(`按目标 ${effectiveTargetSeconds} 秒，建议至少 ${minimumDialogueLines} 个自然有效台词回合；当前 ${effectiveDialogue.length} 个。不得为达标拆成电报短句`);
  }
  if (effectiveDialogueCharacters < minimumDialogueCharacters) {
    warnings.push(`按目标 ${effectiveTargetSeconds} 秒，建议约 ${minimumDialogueCharacters} 个有效台词汉字；当前 ${effectiveDialogueCharacters} 字。字数只提示，需结合动作与表演判断`);
  }
  if (dialogueCharacters < dialogueCharacterMin || dialogueCharacters > dialogueCharacterMax) {
    const message = `中文对白为 ${dialogueCharacters} 字；本集以动作计时后为 ${estimatedContentSeconds} 秒，不以固定字数单独判断`;
    warnings.push(message);
  }
  if (dialogue.length < dialogueLineMin || dialogue.length > dialogueLineMax) {
    warnings.push(`对白回合为 ${dialogue.length} 行；${dialogueLineMin}–${dialogueLineMax} 行仅作朗读密度参考，不作为硬门`);
  }
  if (speakers.length < 2 || speakers.length > 5) {
    warnings.push(`有台词角色为 ${speakers.length} 人；请逐人检查是否直接施压、帮助、给证据或改变主角选择`);
  }
  if (actions.length < 4) warnings.push(`独立动作节点为 ${actions.length} 个；请检查目标、阻击、转向、选择、代价与钩子是否可拍`);
  if (dialogue.length && shortDialogueRatio < 0.4) {
    warnings.push(`22字以内台词占${Math.round(shortDialogueRatio * 100)}%；请朗读确认节奏，但不得为追求短句比例破坏原著人物口吻`);
  }
  if (performanceCueCoverage < 0.6) {
    warnings.push(`可表演语气/动作提示覆盖率为${Math.round(performanceCueCoverage * 100)}%；只给需要消除歧义的台词补提示，不强制每句加括号`);
  }
  if (dialogue.some((item) => item.cue && (item.cue.match(/[\u3400-\u9fff]/g) ?? []).length > 16)) {
    warnings.push("有台词括号提示超过16字，请检查是否能改成镜头可见动作；不自动阻断台词");
  }
  const repeated = [...new Set(dialogue.map((item) => item.content).filter((content, index, all) => all.indexOf(content) !== index))];
  if (repeated.length) warnings.push(`存在重复台词：${repeated.slice(0, 3).join("；")}`);
  if (actions.some((item) => (item.match(/[\u3400-\u9fff]/g) ?? []).length > 80)) {
    warnings.push("存在超过 80 个汉字的动作段，请拆成可拍动作与反应");
  }
  return {
    declaredTargetSeconds,
    estimatedContentSeconds,
    sceneCount: scenes.length,
    dialogueCharacters,
    dialogueLines: dialogue.length,
    effectiveDialogueCharacters,
    effectiveDialogueLines: effectiveDialogue.length,
    minimumDialogueCharacters,
    minimumDialogueLines,
    speakerCount: speakers.length,
    speakers,
    actionNodes: actions.length,
    actionCharacters,
    performedCharacters,
    performedBlocks: performedBlocks.length,
    shortDialogueRatio,
    performanceCueCoverage,
    dialogueNaturalnessScore: dialogueNaturalness.score,
    dialogueNaturalnessIssues: dialogueNaturalness.issues,
    timedRanges,
    errors,
    warnings,
  };
}

export function docxText(bytes: Uint8Array) {
  const archive = unzipSync(bytes);
  const document = archive["word/document.xml"];
  if (!document) throw new Error("DOCX 缺少 word/document.xml");
  return strFromU8(document)
    .replace(/<w:tab\/?\s*>/g, "\t")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function documentTextFromBytes(name: string, bytes: Uint8Array) {
  const extension = extname(name).toLowerCase();
  if (![".txt", ".md", ".markdown", ".docx"].includes(extension)) {
    throw new Error("仅支持 TXT、MD 或 DOCX 文本来源");
  }
  return extension === ".docx" ? docxText(bytes) : decodeText(bytes);
}

function scriptFromBytes(
  name: string,
  sourcePath: string,
  bytes: Uint8Array,
  modifiedAtMs: number | null,
) {
  const extension = extname(name).toLowerCase();
  if (![".txt", ".md", ".markdown", ".docx"].includes(extension)) return null;
  const text = documentTextFromBytes(name, bytes);
  const kind = /补|supplement/i.test(sourcePath)
    ? "supplement"
    : "reference_script";
  const fileName = basename(name);
  const decimalLabel = fileName.match(/(?:^|\D)(\d{1,3}\.5)(?:\D|$)/)?.[1] ?? null;
  const episodeNumber =
    decimalLabel && kind === "supplement"
      ? null
      : episodeNumberFromName(fileName);
  return {
    episodeNumber,
    episodeLabel: decimalLabel,
    name: basename(name),
    sourcePath,
    versionParts: scriptVersionFromName(name),
    modifiedAtMs,
    bytes,
    text,
    kind,
    estimatedDurationSec:
      episodeNumber == null ? null : estimateScriptDuration(text),
  } satisfies ImportedScript;
}

export function collectScripts(inputPath: string): ImportedScript[] {
  const absolute = resolve(inputPath);
  if (!existsSync(absolute)) throw new Error(`找不到剧本路径：${absolute}`);
  if (statSync(absolute).isFile() && extname(absolute).toLowerCase() === ".zip") {
    const archive = unzipSync(readFileSync(absolute));
    const archiveModifiedAtMs = statSync(absolute).mtimeMs;
    return Object.entries(archive)
      .filter(([name]) => !name.endsWith("/") && !basename(name).startsWith("."))
      .map(([name, bytes]) =>
        scriptFromBytes(name, `${absolute}:${name}`, bytes, archiveModifiedAtMs),
      )
      .filter((item): item is ImportedScript => Boolean(item));
  }
  const files: string[] = [];
  const visit = (path: string) => {
    const info = statSync(path);
    if (info.isDirectory()) {
      for (const child of readdirSync(path)) {
        if (!child.startsWith(".")) visit(join(path, child));
      }
    } else files.push(path);
  };
  visit(absolute);
  return files
    .map((path) =>
      scriptFromBytes(
        basename(path),
        path,
        readFileSync(path),
        statSync(path).mtimeMs,
      ),
    )
    .filter((item): item is ImportedScript => Boolean(item));
}

export function scanVideoRuntimes(inputPath: string) {
  const absolute = resolve(inputPath);
  if (!existsSync(absolute)) throw new Error(`找不到成片路径：${absolute}`);
  const videos: string[] = [];
  const visit = (path: string) => {
    const info = statSync(path);
    if (info.isDirectory()) {
      for (const child of readdirSync(path)) {
        if (!child.startsWith(".")) visit(join(path, child));
      }
    } else if (/\.(?:mp4|mov|m4v)$/i.test(path)) videos.push(path);
  };
  visit(absolute);
  return videos.flatMap((path) => {
    const episodeNumber = episodeNumberFromName(
      path.split(sep).slice(-2).join("/"),
    );
    if (episodeNumber == null) return [];
    try {
      const output = execFileSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
        { encoding: "utf8" },
      );
      const durationSec = Number(output.trim());
      return Number.isFinite(durationSec)
        ? [{ episodeNumber, durationSec: Math.round(durationSec * 100) / 100, path }]
        : [];
    } catch {
      return [];
    }
  });
}
