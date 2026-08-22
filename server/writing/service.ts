import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AdaptationDecisionV2,
  AdaptationConfig,
  EntityStateSnapshot,
  EpisodeEventAllocation,
  SourceSpan,
  StoryEvent,
  StoryEventEdge,
  StoryThread,
  WritingArtifact,
  WritingArtifactKind,
  WritingBudget,
  WritingRun,
  WritingStage,
  StoryKeyEvent,
  StoryboardShotCountPolicy,
  AnimalFunctionTransfer,
  ProjectAssetExtractionCategory,
  ProjectAssetExtractionPreview,
  Project,
} from "../../shared/types.js";
import type { DramaDatabase } from "../database.js";
import { API_PORT } from "../config.js";
import {
  collectScripts,
  chineseInteger,
  decodeText,
  analyzeShortDramaScript,
  estimateScriptDuration,
  immutableSnapshot,
  immutableSnapshotBytes,
  parseNovelChapters,
  scanVideoRuntimes,
  selectLatestScriptVersions,
  sha256,
  writingRoot,
} from "./parser.js";
import {
  artifactKindForStage,
  contractArtifactType,
  validateWritingOutput,
  writingOutputSchema,
} from "./schemas.js";
import {
  validateShotBreakdownDialogueFidelity,
  validateShotBreakdownDocument,
  writeAssetGenerationQueue,
} from "../storyboards.js";
import { buildHumanReview, extractedSourceChapterRange } from "./human-review.js";
import { ANIMATED_CONTENT_SAFETY_POLICY } from "./content-safety.js";
import {
  codexExecutionTelemetry,
  summarizeAiUsage,
  type AiCallTelemetry,
} from "../ai-usage.js";
import { parseDevelopmentAssetPlan } from "../development-assets.js";
import { validateExecutionScriptAlignment } from "../execution-script-alignment.js";
import {
  extractProjectAssetPreview,
  mergeProjectAssetPreviews,
  PROJECT_ASSET_EXTRACTOR_REVISION,
  refreshExtractionPreviewSummary,
  type ProjectAssetSourceEpisode,
} from "../project-asset-extraction.js";

type ShotBreakdownMode = "15s" | "30s";
export const WRITING_CONTRACT_REVISION = "toonflow-hybrid-v3";
export const WRITING_CONTRACT_REVISION_V4 = "dramaflow-season-v4";
export const WRITING_QUALITY_RUBRIC_REVISION = "conflict-emotion-market-v4";
export function minimumShotCountForTargetSeconds(
  targetSeconds: number | null | undefined,
  secondsPerShot: 15 | 30,
) {
  if (targetSeconds == null || !Number.isFinite(targetSeconds) || targetSeconds <= 0) return 1;
  return Math.max(1, Math.ceil(targetSeconds / secondsPerShot));
}
const V3_REVIEW_KINDS = ["review_story", "review_continuity", "review_production", "review_market"] as const;
const V3_REVIEW_ROLES = ["story", "continuity", "production", "market"] as const;
export function humanApprovalBlockingScriptErrors(errors: string[]) {
  // A scene number is a physical production unit, not an editorial cross-cut
  // container.  Human approval must not waive a heading that merges unrelated
  // locations: downstream shot breakdown and scene-asset generation both need
  // a one-to-one scene-number/location mapping.
  return [...errors];
}

export function approvedUploadedScriptContainsScene(sceneName: string, approvedText: string) {
  const baseName = sceneName.replace(/(?:·(?:内部|外部|反面))+$/g, "");
  return approvedText.includes(sceneName) || approvedText.includes(baseName);
}

export function approvedUploadedScriptContainsEntity(entityName: string, approvedText: string) {
  return approvedText.includes(entityName);
}

function normalizeEditableScript(value: string) {
  return value.replace(/\r\n/g, "\n").trimEnd();
}

export function repeatedEpisodeFingerprintWindows(episodes: Array<{ episode: number; fingerprints?: Record<string, unknown> }>) {
  const findings: Array<{ episodes: number[]; matchingFields: string[] }> = [];
  for (let index = 0; index <= episodes.length - 3; index += 1) {
    const window = episodes.slice(index, index + 3);
    const fields = Object.keys(window[0].fingerprints ?? {}).filter((field) => {
      const values = window.map((item) => JSON.stringify(item.fingerprints?.[field] ?? null));
      return values[0] === values[1] && values[1] === values[2];
    });
    if (fields.length >= 4) findings.push({ episodes: window.map((item) => item.episode), matchingFields: fields });
  }
  return findings;
}

export interface ChapterDensityAuditItem {
  episode: number;
  sourceChapterStart: number;
  sourceChapterEnd: number;
  chapterCount: number;
  exceedsMaximum: boolean;
}

export function auditChapterDensity(
  data: Record<string, unknown>,
  maximumChaptersPerEpisode = 4,
  frozenThroughEpisode = 60,
) {
  const candidates: Array<Record<string, unknown>> = [];
  if (Number.isFinite(Number(data.episode))) candidates.push(data);
  if (Array.isArray(data.episodes)) {
    candidates.push(...data.episodes.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")));
  }
  if (Array.isArray(data.scripts)) {
    candidates.push(...data.scripts.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")));
  }
  if (Array.isArray(data.unitBriefs)) {
    for (const unit of data.unitBriefs) {
      if (!unit || typeof unit !== "object") continue;
      const progression = (unit as Record<string, unknown>).episodeProgression;
      if (Array.isArray(progression)) {
        candidates.push(...progression.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")));
      }
    }
  }
  const seen = new Set<string>();
  const items: ChapterDensityAuditItem[] = [];
  for (const candidate of candidates) {
    const episode = Number(candidate.episode);
    const sourceChapterStart = Number(candidate.sourceChapterStart);
    const sourceChapterEnd = Number(candidate.sourceChapterEnd);
    if (!Number.isInteger(episode) || episode <= frozenThroughEpisode ||
        !Number.isInteger(sourceChapterStart) || !Number.isInteger(sourceChapterEnd)) continue;
    const key = `${episode}:${sourceChapterStart}:${sourceChapterEnd}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const chapterCount = sourceChapterEnd - sourceChapterStart + 1;
    items.push({
      episode,
      sourceChapterStart,
      sourceChapterEnd,
      chapterCount,
      exceedsMaximum: chapterCount < 1 || chapterCount > maximumChaptersPerEpisode,
    });
  }
  return {
    maximumChaptersPerEpisode,
    items,
    violations: items.filter((item) => item.exceedsMaximum),
  };
}

// Human revision notes often mention the following episode while describing a
// seam (for example, "EP081 → EP082") or explicitly say that later episodes
// must remain unchanged. Only an episode named at the beginning of an opinion
// line is a revision target; incidental references must not fan a micro-fix out
// across the whole five-episode batch.
export function explicitRevisionEpisodeTargets(note: string, batchEpisodes: number[]) {
  const allowed = new Set(batchEpisodes);
  return [...new Set(note.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(?:[-*]\s*)?(?:退修(?:集)?\s*[:：]\s*)?(?:EP\s*0*|第\s*)(\d{1,3})(?:\s*集)?(?=\s|[:：]|$)/i);
    const episode = match ? Number(match[1]) : NaN;
    return Number.isInteger(episode) && allowed.has(episode) ? [episode] : [];
  }))];
}

export interface EpisodeDramaticLoadAudit {
  verdict: "proceed" | "return_to_unit_outline";
  primaryEventCount: number;
  resetConnectors: string[];
  completionSignals: string[];
  sceneCount: number;
  causalBeatCount: number;
  hasActiveResistance: boolean;
  hasForcedChoice: boolean;
  hasIrreversibleChange: boolean;
  reasons: string[];
}

/**
 * Detect the most common false-full episode card: two already-complete tasks
 * joined by a temporal reset and then squeezed into one 90-second script.
 * This is intentionally conservative. It is a structural preflight for the
 * writer, not a prose-length score and not a substitute for story review.
 */
export function auditEpisodeDramaticLoad(episodeCard: Record<string, unknown>): EpisodeDramaticLoadAudit {
  const coreEvent = String(episodeCard.coreEvent ?? "").replace(/\s+/g, "");
  const resetConnectors = [...coreEvent.matchAll(/回营后|返回[^，。；]{0,8}后|随后|接着|转而|与此同时|另一边/g)]
    .map((match) => match[0]);
  const completionSignals = [...coreEvent.matchAll(/确认|完成|制成|建成|取得|捕获|首次出油|藏物|出发|退场|救回|封线|运回/g)]
    .map((match) => match[0]);
  const hardClauseBreaks = (coreEvent.match(/[；。]/g) ?? []).length;
  const hasIndependentReset = resetConnectors.length > 0 && hardClauseBreaks > 0;
  const primaryEventCount = hasIndependentReset && completionSignals.length >= 3 ? 2 : 1;
  const sceneChain = Array.isArray(episodeCard.sceneChain)
    ? episodeCard.sceneChain.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    : [];
  const causalBeatCount = sceneChain.reduce((total, scene) => {
    const fields = ["characterWant", "resistance", "action", "counteraction", "stateChange", "nextCausalLink"];
    return total + (fields.every((field) => String(scene[field] ?? "").trim().length >= 4) ? 1 : 0);
  }, 0);
  const hasActiveResistance = sceneChain.some((scene) => String(scene.resistance ?? "").trim().length >= 8 && String(scene.counteraction ?? "").trim().length >= 8);
  const hasForcedChoice = String(episodeCard.forcedChoice ?? episodeCard.protagonistChoice ?? "").trim().length >= 15;
  const hasIrreversibleChange = String(episodeCard.irreversibleValueChange ?? episodeCard.visibleResult ?? "").trim().length >= 15;
  const reasons: string[] = [];
  if (primaryEventCount > 1) {
    reasons.push(
      `核心事件在“${resetConnectors[0]}”前后分别形成独立任务，并出现${completionSignals.length}个结果信号`,
      "禁止把无因果关系的两个目标—阻力—结果链压进同一集；应回到五集单元重新分配",
    );
  }
  if (sceneChain.length < 2) reasons.push("缺少至少两场彼此因果相连的场景链，不能把单一操作步骤当成完整戏剧事件");
  if (causalBeatCount < 2) reasons.push("场景链没有逐场写清欲望—阻力—行动—反动作—状态变化—下一因果");
  if (!hasActiveResistance) reasons.push("没有能反向行动并迫使主角改变方案的有效阻力");
  if (!hasForcedChoice) reasons.push("没有会付出代价的主角选择");
  if (!hasIrreversibleChange) reasons.push("结尾没有不可逆的资源、关系、权力、信息或危险变化");
  return {
    verdict: reasons.length ? "return_to_unit_outline" : "proceed",
    primaryEventCount,
    resetConnectors,
    completionSignals,
    sceneCount: sceneChain.length,
    causalBeatCount,
    hasActiveResistance,
    hasForcedChoice,
    hasIrreversibleChange,
    reasons,
  };
}

function cjkBigrams(value: string) {
  const text = value.replace(/[^\u3400-\u9fff]/g, "");
  const result = new Set<string>();
  for (let index = 0; index < text.length - 1; index += 1) result.add(text.slice(index, index + 2));
  return result;
}

function referenceTemplateFullEpisodes(episodeCard: Record<string, unknown>, limit = 2) {
  const analysisPath = REFERENCE_SCRIPT_TEMPLATE_FILES[3];
  if (!existsSync(analysisPath)) return [];
  const query = cjkBigrams(JSON.stringify({
    coreEvent: episodeCard.coreEvent,
    emotionalExplosion: episodeCard.emotionalExplosion,
    endingHook: episodeCard.endingHook,
    locations: episodeCard.locations,
  }));
  const analysis = JSON.parse(readFileSync(analysisPath, "utf8")) as {
    series?: Array<{ title?: string; episodes?: Array<{
      number?: number; scenes?: number; dialogue_lines?: number;
      action_blocks?: number; performed_han_chars?: number;
      action_han_chars?: number; substantive_blocks?: number;
      opening_blocks?: string[]; ending_blocks?: string[];
      benchmark_blocks?: string[];
    }> }>;
  };
  const targetScenes = Math.max(1, Math.min(4, Array.isArray(episodeCard.sceneChain) ? episodeCard.sceneChain.length : 2));
  const targetDialogue = /误会|关系|表态|质问|争执|暧昧|委屈|信任/u.test(JSON.stringify(episodeCard)) ? 18 : 12;
  const targetActions = /追|逃|打|猎|险|攻|抢|救|塌|滑/u.test(JSON.stringify(episodeCard)) ? 12 : 8;
  return (analysis.series ?? []).flatMap((series) => (series.episodes ?? []).map((episode) => {
    const blocks = episode.benchmark_blocks ?? [
      ...(episode.opening_blocks ?? []),
      ...(episode.ending_blocks ?? []),
    ];
    const text = blocks.join(" ");
    const lexicalScore = [...cjkBigrams(text)].filter((item) => query.has(item)).length;
    const structuralScore = Math.max(0, 8 - Math.abs((episode.scenes ?? 0) - targetScenes) * 2)
      + Math.max(0, 8 - Math.abs((episode.dialogue_lines ?? 0) - targetDialogue) / 2)
      + Math.max(0, 8 - Math.abs((episode.action_blocks ?? 0) - targetActions) / 2);
    const score = lexicalScore + structuralScore;
    return {
      score, sourceTitle: series.title ?? "优秀剧本", episode: episode.number ?? 0,
      sceneCount: episode.scenes ?? 0, dialogueLines: episode.dialogue_lines ?? 0,
      actionBlocks: episode.action_blocks ?? 0,
      performedHanChars: episode.performed_han_chars ?? 0,
      actionHanChars: episode.action_han_chars ?? 0,
      substantiveBlocks: episode.substantive_blocks ?? 0,
      fullEpisodeText: blocks.join("\n"),
      opening: episode.opening_blocks ?? [], ending: episode.ending_blocks ?? [],
    };
  }))
    .sort((left, right) => right.score - left.score || left.sourceTitle.localeCompare(right.sourceTitle) || left.episode - right.episode)
    .slice(0, Math.max(1, Math.min(2, limit)))
    .map((item) => {
      const result = { ...item };
      delete (result as Partial<typeof item>).score;
      return result;
    });
}

type SourceDialogueUtterance = {
  chapterNumber: number;
  speaker: string;
  line: string;
  quoteStart: number;
  quoteEnd: number;
};

function nearestNamedSpeaker(
  text: string,
  quoteStart: number,
  quoteEnd: number,
  characterNames: string[],
  previousSpeaker?: string,
) {
  const beforeWindow = text.slice(Math.max(0, quoteStart - 140), quoteStart);
  const after = text.slice(quoteEnd, Math.min(text.length, quoteEnd + 70));
  const lastQuoteBoundary = Math.max(beforeWindow.lastIndexOf("”"), beforeWindow.lastIndexOf("“"));
  const before = beforeWindow.slice(lastQuoteBoundary + 1).trimStart();
  if (/水友\s*[：:]\s*$/u.test(before)) return "水友";
  const speakerCues = "道|说|问|喊|叫|笑|骂|调侃|提醒|提议|嘟囔|反问|回答|开口|欢呼|不满|认真|醒悟|疑惑|恍然大悟|欲言又止";
  const escapedNames = characterNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const cueCandidates = escapedNames.flatMap((escapedName, index) => {
    const name = characterNames[index];
    return [...before.matchAll(new RegExp(`${escapedName}[^，。！？…\\n]{0,18}(?:${speakerCues})`, "gu"))]
      .map((match) => ({ name, index: match.index ?? -1 }));
  }).sort((left, right) => right.index - left.index);
  if (cueCandidates.length) return cueCandidates[0].name;
  for (const name of characterNames) {
    const immediateAfter = new RegExp(`^[，。！？…\\s]{0,3}${name}[^，。！？…\\n]{0,24}(?:${speakerCues})`).exec(after);
    if (immediateAfter) return name;
  }
  const subjectCandidate = characterNames.find((name) => before.startsWith(name));
  if (subjectCandidate) return subjectCandidate;
  const namedInWindow = characterNames.filter((name) => beforeWindow.includes(name));
  if (namedInWindow.length === 1) return namedInWindow[0];
  if (previousSpeaker === "水友" && !characterNames.some((name) => before.includes(name))) return "水友";
  return "原著角色（按连续对话判断）";
}

function novelChapterBody(chapter: Record<string, unknown>) {
  return (Array.isArray(chapter.beats) ? chapter.beats as Array<Record<string, unknown>> : [])
    .map((beat) => String(beat.sourceText ?? ""))
    .filter(Boolean)
    .join("\n");
}

export function buildSourceDialoguePacket(
  chapters: Array<Record<string, unknown>>,
  characterNames: string[],
  episodeCard: Record<string, unknown>,
) {
  const query = cjkBigrams(JSON.stringify({
    outline: episodeCard.outline,
    coreEvent: episodeCard.coreEvent,
    emotionalExplosion: episodeCard.emotionalExplosion,
    protagonistGoal: episodeCard.protagonistGoal,
    visibleResult: episodeCard.visibleResult,
    endingHook: episodeCard.endingHook,
  }));
  const allUtterances: SourceDialogueUtterance[] = [];
  const scenes: Array<{
    chapterNumber: number;
    score: number;
    sourceText: string;
    utterances: SourceDialogueUtterance[];
  }> = [];
  for (const chapter of chapters) {
    const chapterNumber = Number(chapter.chapterNumber ?? 0);
    const body = novelChapterBody(chapter);
    let previousSpeaker: string | undefined;
    const utterances = [...body.matchAll(/“([\s\S]*?)”/g)]
      .map((match) => {
        const quoteStart = match.index ?? 0;
        const quoteEnd = quoteStart + match[0].length;
        const explicitSpeaker = nearestNamedSpeaker(body, quoteStart, quoteEnd, characterNames, previousSpeaker);
        const speaker = explicitSpeaker === "原著角色（按连续对话判断）" &&
          previousSpeaker && characterNames.length === 2 && characterNames.includes(previousSpeaker)
          ? characterNames.find((name) => name !== previousSpeaker) ?? explicitSpeaker
          : explicitSpeaker;
        previousSpeaker = speaker;
        return {
          chapterNumber,
          speaker,
          line: match[1].replace(/\s+/g, " ").trim(),
          quoteStart,
          quoteEnd,
        };
      })
      .filter((item) => item.line.length >= 2 && item.line.length <= 180)
      .filter((item) => !/^[啊喵叽呜嗷哈哼唔嗯～~…]+[！!？?。.]?$/u.test(item.line))
      .filter((item) => item.line.length >= 4 || /[！!？?…]/u.test(item.line));
    allUtterances.push(...utterances);
    let group: SourceDialogueUtterance[] = [];
    const flush = () => {
      if (group.length < 2) {
        group = [];
        return;
      }
      const start = Math.max(0, group[0].quoteStart - 100);
      const end = Math.min(body.length, group.at(-1)!.quoteEnd + 100);
      const sourceText = body.slice(start, end).trim();
      const overlap = [...cjkBigrams(sourceText)].filter((item) => query.has(item)).length;
      const namedSpeakers = new Set(group.map((item) => item.speaker).filter((item) => characterNames.includes(item))).size;
      scenes.push({
        chapterNumber,
        score: overlap * 10 + namedSpeakers * 3 + Math.min(group.length, 6),
        sourceText,
        utterances: group,
      });
      group = [];
    };
    for (const utterance of utterances) {
      if (group.length && (utterance.quoteStart - group.at(-1)!.quoteEnd > 360 || group.length >= 6)) flush();
      group.push(utterance);
    }
    flush();
  }
  const rankedScenes = scenes
    .sort((left, right) => right.score - left.score || left.chapterNumber - right.chapterNumber)
    .slice(0, 4)
    .map((scene) => ({
      chapterNumber: scene.chapterNumber,
      sourceText: scene.sourceText,
      utterances: scene.utterances.map((item) => ({
        chapterNumber: item.chapterNumber,
        speaker: item.speaker,
        line: item.line,
      })),
    }));
  const selectedLines = rankedScenes
    .flatMap((scene) => scene.utterances)
    .filter((item, index, array) => array.findIndex((candidate) => candidate.line === item.line) === index)
    .slice(0, 16);
  const voiceProfiles = characterNames.map((speaker) => {
    const lines = allUtterances.filter((item) => item.speaker === speaker).map((item) => item.line);
    const endings = lines.map((line) => line.match(/([啊呀吧呢嘛呗啦哦哈？！…]{1,3})$/)?.[1]).filter(Boolean) as string[];
    const sortedLengths = lines.map((line) => line.replace(/\s+/g, "").length).sort((a, b) => a - b);
    return {
      speaker,
      lineCountInExactRange: lines.length,
      medianCharacters: sortedLengths.length ? sortedLengths[Math.floor(sortedLengths.length / 2)] : 0,
      commonEndings: [...new Set(endings)].slice(0, 6),
      representativeLines: lines
        .map((line) => ({ line, score: [...cjkBigrams(line)].filter((item) => query.has(item)).length }))
        .sort((left, right) => right.score - left.score || right.line.length - left.line.length)
        .slice(0, 8)
        .map((item) => item.line),
    };
  });
  return {
    exactChapterRange: chapters.map((chapter) => Number(chapter.chapterNumber ?? 0)),
    continuousScenes: rankedScenes,
    selectedLines,
    voiceProfiles,
    preservationContract: {
      principle: "原著台词优先做保留、轻改、调序和自然接力；禁止把完整口语逐句摘要成电报短句。",
      allowed: ["删除与当前场面无关的重复信息", "替换已变化的称谓或道具", "在自然停顿、动作或对方反应处分回合"],
      forbidden: ["只保留原句信息结论而抹掉语气和人物关系", "为满足回合数把一句完整口语切成多句", "原著已有可用台词时无理由另造同义短句"],
    },
  };
}

const CONTRACT_STAGE: Record<WritingStage, string> = {
  source_scope_scan: "source-scope-proposal",
  source_index: "source-index",
  script_calibration: "existing-calibration",
  story_bible: "story-bible",
  story_kernel: "story-kernel",
  conflict_architecture: "conflict-architecture",
  season_architecture: "season-plan",
  architecture_review: "architecture-review",
  adaptation_strategy: "adaptation-strategy",
  unit_outline: "unit-outline",
  cross_unit_review: "cross-unit-review",
  episode_outline: "episode-outlines",
  episode_scene_plan: "episode-scene-plan",
  single_episode_write: "episode-script",
  five_episode_write: "script-batch",
  adaptation_review: "review",
  revision: "script-batch",
  continuity_update: "coordination",
  shot_breakdown: "shot-breakdown",
};

const WORKFLOW_ROOT = process.env.DRAMAFLOW_WORKFLOW_ROOT?.trim() || process.cwd();
const RESOURCE_ROOT =
  process.env.DRAMAFLOW_RESOURCE_ROOT?.trim() || join(WORKFLOW_ROOT, "resources");
const REFERENCE_SCRIPT_TEMPLATE_FILES = (
  process.env.DRAMAFLOW_REFERENCE_SCRIPT_TEMPLATES?.split(process.platform === "win32" ? ";" : ":") ?? []
).map((value) => value.trim()).filter(Boolean);

const HUMAN_APPROVED_EDIT_CALIBRATION_PATH =
  process.env.DRAMAFLOW_EDIT_CALIBRATION_PATH?.trim() ||
  join(RESOURCE_ROOT, "calibration", "approved-edit-calibration.json");

const MARKDOWN_HEADINGS: Record<string, string[]> = {
  "source-scope-proposal": ["扫描摘要", "章节容量地图", "宏事件目录", "三个终点候选", "风险与待批准事项"],
  "source-index": ["索引摘要", "章节卡", "人类故事地图", "主要故事线", "完整事件选优", "关键因果链", "人物行动线", "伏笔与兑现", "双轨节奏", "风险与缺口"],
  "existing-calibration": ["校准摘要", "改编台账", "剧情遗产", "风格 DNA", "Canon 冲突"],
  "story-bible": ["Canon 摘要", "完整原著人物与命运", "人物关系", "世界与资源", "待确认冲突"],
  "story-kernel": ["一句话故事核", "四幕二十节拍", "核心情感诉求", "季终改变"],
  "conflict-architecture": ["EP60唯一出口", "原著完整宏事件", "具体冲突点", "冲突接力", "未使用事件去向"],
  "season-plan": ["一句话故事核心", "完整季故事骨架（不是EP35续写简介）", "原著完整宏事件", "人物关系总说明（先用人话说明）", "人物与层级", "原著台词 DNA（人物声音的第一依据）", "10段中程故事弧（合计覆盖EP001–100）", "EP036–100：13个五集故事核心", "全剧情感走向曲线", "结局设计", "完整性与字数审计"],
  "architecture-review": ["审稿结论", "逐项标准审计", "原著与已演证据", "结构缺口", "阻断问题", "返修层级"],
  "adaptation-strategy": ["项目改编核心", "原著忠实与精彩化边界", "冲突与爽点发动机", "人物声音与画面策略", "结构性改编决定"],
  "unit-outline": ["五集故事核心", "完整五集故事", "冲突、情感与递进爽点", "五段戏剧脊柱", "五张分集集纲", "单元因果交接"],
  "cross-unit-review": ["单元接缝", "连续性", "重复结构指纹", "原著事件覆盖", "监督结论"],
  "episode-outlines": ["集纲总览", "EP36–100 Episode Cards", "需单独批准的改编", "预算核对"],
  "episode-scene-plan": ["单集主导问题", "场景因果链", "原著场景与台词来源", "下集承接义务"],
  "script-batch": ["批次摘要", "五集剧本", "改编台账增量", "连续性增量", "待审事项"],
  "episode-script": ["单集剧本"],
  review: ["审稿结论", "证据化问题", "修订建议"],
  coordination: ["当前阶段", "依赖与产物", "审稿汇总", "人工决策", "连续候选生产"],
  "shot-breakdown": ["批次摘要", "拆镜文件", "连续性检查", "故事板联动"],
};

function outputBaseName(stage: WritingStage, scopeKey: string, profile?: string) {
  if (stage === "source_scope_scan") return "source-scope-proposal";
  if (stage === "unit_outline") return `unit-outline-${scopeKey.toLowerCase()}`;
  if (stage === "single_episode_write") return `episode-${scopeKey.toLowerCase()}`;
  if (stage === "episode_scene_plan") return `scene-plan-${scopeKey.toLowerCase()}`;
  if (stage === "adaptation_strategy") return "adaptation-strategy";
  if (stage === "architecture_review") return "architecture-review";
  if (stage === "cross_unit_review") return `cross-unit-review-${scopeKey.toLowerCase()}`;
  if (stage === "five_episode_write" || stage === "revision" || stage === "shot_breakdown") {
    const values = scopeKey.match(/(\d+)\D+(\d+)/)?.slice(1).map(Number);
    const start = values?.[0] ?? Number(scopeKey.match(/\d+/)?.[0] ?? 36);
    const end = values?.[1] ?? start + 4;
    return `script-batch-e${String(start).padStart(3, "0")}-e${String(end).padStart(3, "0")}`;
  }
  if (stage === "adaptation_review") {
    return `review-${profile ?? "story-rhythm"}-${scopeKey.replace(/[^\w-]+/g, "-")}`;
  }
  return CONTRACT_STAGE[stage];
}

const STAGE_REQUIREMENTS: Partial<Record<WritingStage, WritingArtifactKind[]>> = {
  script_calibration: ["event_graph"],
  story_bible: ["event_graph", "calibration"],
  adaptation_strategy: ["event_graph", "calibration", "canon"],
  story_kernel: ["event_graph", "calibration", "canon", "adaptation_strategy"],
  conflict_architecture: ["event_graph", "calibration", "canon", "adaptation_strategy", "story_kernel"],
  season_architecture: ["event_graph", "calibration", "canon", "adaptation_strategy", "story_kernel", "conflict_architecture"],
  architecture_review: ["event_graph", "calibration", "canon", "adaptation_strategy", "story_kernel", "conflict_architecture", "season_plan"],
  unit_outline: ["event_graph", "calibration", "canon", "adaptation_strategy", "story_kernel", "conflict_architecture", "season_plan", "review_architecture"],
  cross_unit_review: ["story_kernel", "conflict_architecture", "season_plan", "adaptation_strategy", "unit_outline"],
  episode_outline: ["event_graph", "calibration", "canon", "story_kernel", "conflict_architecture", "season_plan"],
  episode_scene_plan: ["event_graph", "canon", "conflict_architecture", "season_plan", "adaptation_strategy", "unit_outline"],
  single_episode_write: ["event_graph", "canon", "conflict_architecture", "adaptation_strategy", "unit_outline", "episode_scene_plan"],
  five_episode_write: ["event_graph", "canon", "conflict_architecture", "season_plan", "adaptation_strategy", "unit_outline", "cross_unit_review"],
  adaptation_review: ["event_graph", "canon", "conflict_architecture", "unit_outline", "episode_scene_plan", "episode_batch"],
  revision: ["event_graph", "canon", "conflict_architecture", "unit_outline", "episode_scene_plan", "episode_batch"],
  continuity_update: ["episode_batch"],
  shot_breakdown: ["episode_batch"],
};

function outputArtifactKind(
  stage: WritingStage,
  profile?: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability",
): WritingArtifactKind {
  if (stage === "adaptation_review") {
    return profile === "source-continuity"
      ? "review_continuity"
      : profile === "production-facts"
        ? "review_production"
        : profile === "market-adaptability"
          ? "review_market"
          : "review_story";
  }
  return {
    source_scope_scan: "source_scope_proposal",
    source_index: "event_graph",
    script_calibration: "calibration",
    story_bible: "canon",
    story_kernel: "story_kernel",
    conflict_architecture: "conflict_architecture",
    season_architecture: "season_plan",
    architecture_review: "review_architecture",
    adaptation_strategy: "adaptation_strategy",
    unit_outline: "unit_outline",
    cross_unit_review: "cross_unit_review",
    episode_outline: "episode_outline",
    episode_scene_plan: "episode_scene_plan",
    single_episode_write: "episode_script",
    five_episode_write: "episode_batch",
    revision: "episode_batch",
    continuity_update: "continuity_ledger",
    shot_breakdown: "shot_breakdown",
  }[stage] as WritingArtifactKind;
}

function codexModelRoute(stage: WritingStage) {
  if (stage === "shot_breakdown") {
    return { model: "gpt-5.6-sol", reasoningEffort: "high", rationale: "拆镜需要逐句保全剧本、校验时码与空间连续性" };
  }
  if (stage === "architecture_review") {
    return { model: "gpt-5.6-sol", reasoningEffort: "high", rationale: "整季骨架属于高杠杆决策，使用独立高推理反方审查" };
  }
  if (["source_index", "script_calibration", "cross_unit_review", "adaptation_review", "continuity_update"].includes(stage)) {
    return { model: "gpt-5.6-terra", reasoningEffort: stage === "adaptation_review" ? "high" : "medium", rationale: "批量抽取、校准和规则审查使用高性价比模型" };
  }
  return { model: "gpt-5.6-sol", reasoningEffort: "high", rationale: "主线决策、季结构、集纲与成片剧本使用高推理模型" };
}

function ensureInside(path: string, root: string) {
  const absolute = resolve(path);
  const allowed = resolve(root);
  if (absolute !== allowed && !absolute.startsWith(`${allowed}${sep}`)) {
    throw new Error("路径越出当前写作任务目录");
  }
  return absolute;
}

function memoryTerms(text: string, limit = 160) {
  const terms = new Set(text.toLowerCase().match(/[a-z\d_]{2,}/g) ?? []);
  for (const run of text.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let size = 2; size <= Math.min(4, run.length); size += 1) {
      for (let index = 0; index <= run.length - size; index += 1) terms.add(run.slice(index, index + size));
    }
  }
  return [...terms].slice(0, limit);
}

export function normalizeEpisodeRuntimeForWriting(
  episode: Record<string, unknown> & { episode: number },
  targetSeconds: number | null | undefined,
) {
  if (targetSeconds == null || !Number.isFinite(targetSeconds) || targetSeconds <= 0) return episode;
  const normalizedTarget = Math.round(targetSeconds);
  const rawScenes = Array.isArray(episode.scenes)
    ? episode.scenes.filter((scene): scene is Record<string, unknown> => Boolean(scene) && typeof scene === "object")
    : [];
  const durationKey = rawScenes.some((scene) => typeof scene.seconds === "number") ? "seconds" : "durationSec";
  const weights = rawScenes.map((scene) => {
    const value = Number(scene[durationKey]);
    return Number.isFinite(value) && value > 0 ? value : 1;
  });
  const minimumPerScene = rawScenes.length > 0 && normalizedTarget >= rawScenes.length ? 1 : 0;
  const distributable = Math.max(0, normalizedTarget - minimumPerScene * rawScenes.length);
  const totalWeight = weights.reduce((sum, value) => sum + value, 0) || rawScenes.length || 1;
  const exact = weights.map((weight) => distributable * weight / totalWeight);
  const allocated = exact.map((value) => Math.floor(value) + minimumPerScene);
  const remainder = normalizedTarget - allocated.reduce((sum, value) => sum + value, 0);
  const remainderOrder = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (let index = 0; index < remainder && remainderOrder.length > 0; index += 1) {
    allocated[remainderOrder[index % remainderOrder.length]!.index] += 1;
  }
  const scenes = rawScenes.map((scene, index) => ({
    ...scene,
    [durationKey]: allocated[index],
  }));
  const resourceDelta = episode.resourceDelta && typeof episode.resourceDelta === "object"
    ? {
        ...(episode.resourceDelta as Record<string, unknown>),
        measurableChange: typeof (episode.resourceDelta as Record<string, unknown>).measurableChange === "string"
          ? String((episode.resourceDelta as Record<string, unknown>).measurableChange)
              .replace(/场景总计\d+(?:\.\d+)?秒/g, `场景总计${normalizedTarget}秒`)
          : (episode.resourceDelta as Record<string, unknown>).measurableChange,
      }
    : episode.resourceDelta;
  return {
    ...episode,
    targetSeconds: normalizedTarget,
    runtimeBudgetSource: "episode_writing_state",
    scenes,
    resourceDelta,
  };
}

export class WritingService {
  constructor(private readonly database: DramaDatabase) {}

  private humanApprovedEditCalibration(projectId: string) {
    if (!existsSync(HUMAN_APPROVED_EDIT_CALIBRATION_PATH)) return null;
    const project = this.database.getProject(projectId);
    if (!project) return null;
    const value = JSON.parse(readFileSync(HUMAN_APPROVED_EDIT_CALIBRATION_PATH, "utf8")) as {
      projectRoot?: string;
      sourceApprovedBatch?: { artifactId?: string; checksum?: string; scopeKey?: string; version?: number };
      [key: string]: unknown;
    };
    if (value.projectRoot !== project.rootPath) return null;
    const source = value.sourceApprovedBatch;
    if (!source?.artifactId || !source.checksum) return null;
    const artifact = this.database.getWritingArtifact(source.artifactId);
    if (!artifact || artifact.projectId !== projectId || artifact.kind !== "episode_batch" ||
      artifact.status !== "approved" || artifact.checksum !== source.checksum) {
      return null;
    }
    return {
      ...value,
      calibrationFile: {
        path: HUMAN_APPROVED_EDIT_CALIBRATION_PATH,
        sha256: sha256(readFileSync(HUMAN_APPROVED_EDIT_CALIBRATION_PATH)),
      },
    };
  }

  private validateCurrentGraphArtifact(artifact: WritingArtifact) {
    if (artifact.kind !== "event_graph" || !existsSync(artifact.path)) return false;
    try {
      if (sha256(readFileSync(artifact.path)) !== artifact.checksum) return false;
      const parsed = validateWritingOutput("source_index", JSON.parse(readFileSync(artifact.path, "utf8")));
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4) {
        const config = this.database.getAdaptationConfig(artifact.projectId);
        const data = parsed.data as {
          contractRevision?: string;
          sourceRange?: { start?: number; end?: number };
          events?: Array<{ chapterStart: number; chapterEnd: number; evidence: Array<{ chapter: number; quote: string }> }>;
        };
        if (!config || data.contractRevision !== WRITING_CONTRACT_REVISION_V4 ||
            data.sourceRange?.start !== config.sourceChapterStart ||
            data.sourceRange?.end !== config.sourceChapterEnd) return false;
        const novel = this.database.listSourceDocuments(artifact.projectId).find((item) => item.kind === "novel");
        if (!novel || !existsSync(novel.snapshotPath) || sha256(readFileSync(novel.snapshotPath)) !== novel.checksum) return false;
        const chapters = new Map(parseNovelChapters(
          novel.id,
          novel.checksum,
          decodeText(readFileSync(novel.snapshotPath)),
          config.sourceChapterStart,
          config.sourceChapterEnd,
        ).map((chapter) => [chapter.chapterNumber, chapter.beats.map((beat) => beat.sourceText).join("\n")])) as Map<number, string>;
        return (data.events ?? []).every((event) =>
          event.chapterStart >= config.sourceChapterStart &&
          event.chapterEnd <= config.sourceChapterEnd &&
          event.evidence.length > 0 &&
          event.evidence.every((evidence) => {
            const source = chapters.get(evidence.chapter);
            const comparable = (value: string) => value.replace(/[^\p{L}\p{N}]/gu, "");
            const normalizedQuote = comparable(evidence.quote);
            return Boolean(source && evidence.quote.length >= 2 && normalizedQuote.length >= 1 && comparable(source).includes(normalizedQuote));
          }),
        );
      }
      const data = parsed.data as { semanticRevision?: string };
      if (!["2.1", "2.2"].includes(String(data.semanticRevision))) return false;
      this.validateGraphSourceEvidence(artifact.projectId, parsed);
      return true;
    } catch {
      return false;
    }
  }

  private graphSemanticRevision(artifact: WritingArtifact) {
    if (artifact.kind !== "event_graph" || !existsSync(artifact.path)) return null;
    try {
      const value = JSON.parse(readFileSync(artifact.path, "utf8")) as { data?: { semanticRevision?: unknown } };
      return String(value.data?.semanticRevision ?? "");
    } catch {
      return null;
    }
  }

  private validateCurrentCreativeArtifact(artifact: WritingArtifact) {
    const stages: Partial<Record<WritingArtifactKind, WritingStage>> = {
      source_scope_proposal: "source_scope_scan",
      event_graph: "source_index",
      canon: "story_bible",
      adaptation_strategy: "adaptation_strategy",
      story_kernel: "story_kernel",
      conflict_architecture: "conflict_architecture",
      season_plan: "season_architecture",
      review_architecture: "architecture_review",
      unit_outline: "unit_outline",
      cross_unit_review: "cross_unit_review",
      episode_scene_plan: "episode_scene_plan",
      episode_outline: "episode_outline",
      episode_batch: "five_episode_write",
    };
    const stage = stages[artifact.kind];
    if (!stage || !existsSync(artifact.path)) return false;
    try {
      if (sha256(readFileSync(artifact.path)) !== artifact.checksum) return false;
      const raw = JSON.parse(readFileSync(artifact.path, "utf8"));
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4) {
        validateWritingOutput(stage, raw);
        return raw?.data?.contractRevision === WRITING_CONTRACT_REVISION_V4;
      }
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION) {
        if (artifact.kind === "season_plan") {
          validateWritingOutput("season_architecture", raw);
          return raw?.data?.contractRevision === WRITING_CONTRACT_REVISION;
        }
        if (artifact.kind === "episode_batch") {
          const output = validateWritingOutput("five_episode_write", raw) as {
            data: {
              contractRevision?: string;
              scripts?: Array<{ episode: number; cleanTextPath: string; cleanTextSha256: string }>;
            };
          };
          if (output.data.contractRevision !== WRITING_CONTRACT_REVISION || output.data.scripts?.length !== 5) return false;
          const declaredFiles = ((artifact.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
            .filter((item): item is { path: string; sha256: string } => Boolean(item.path && item.sha256));
          if (declaredFiles.length !== 5 || new Set(declaredFiles.map((item) => resolve(item.path))).size !== 5) return false;
          const filesByEpisode = new Map(declaredFiles.map((item) => [
            Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0),
            item,
          ]));
          if (filesByEpisode.size !== 5 || filesByEpisode.has(0)) return false;
          for (const script of output.data.scripts) {
            const declared = filesByEpisode.get(script.episode);
            if (!declared || declared.sha256 !== script.cleanTextSha256) return false;
            const archivedPath = resolve(declared.path);
            if (!existsSync(archivedPath) || sha256(readFileSync(archivedPath)) !== declared.sha256) return false;
          }
          return true;
        }
        // V2 no longer produces the legacy episode_outline kind. A V2 marker on
        // either legacy-only kind is therefore malformed instead of a bridge.
        return false;
      }
      if (["canon", "season_plan"].includes(artifact.kind)) {
        validateWritingOutput(stage, raw);
      } else if (raw?.data?.creativeContractVersion !== 3 || raw?.data?.adaptationReasoningVersion !== 2) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private retireInvalidCreativeArtifacts(projectId: string) {
    const artifacts = this.database.listWritingArtifacts(projectId);
    const invalid = new Set(
      artifacts
        .filter((artifact) =>
          (["canon", "season_plan", "episode_outline", "episode_batch"].includes(artifact.kind) ||
            (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4 &&
              ["source_scope_proposal", "event_graph", "adaptation_strategy", "story_kernel", "conflict_architecture", "review_architecture", "unit_outline", "cross_unit_review", "episode_scene_plan"].includes(artifact.kind))) &&
          !["legacy", "stale"].includes(artifact.status) &&
          !(artifact.status === "approved" && artifact.metadata.humanApprovalDirect === true) &&
          !(artifact.status === "approved" && artifact.metadata.directScriptImport === true) &&
          !this.validateCurrentCreativeArtifact(artifact),
        )
        .map((artifact) => artifact.id),
    );
    let changed = true;
    while (changed) {
      changed = false;
      for (const artifact of artifacts) {
        if (invalid.has(artifact.id) || ["legacy", "stale"].includes(artifact.status)) continue;
        if (artifact.status === "approved" && artifact.metadata.humanApprovalDirect === true) continue;
        if (artifact.status === "approved" && artifact.metadata.directScriptImport === true) continue;
        if (this.database.writingArtifactInputIds(artifact.id).some((id) => invalid.has(id))) {
          invalid.add(artifact.id);
          changed = true;
        }
      }
    }
    for (const id of invalid) {
      const artifact = this.database.getWritingArtifact(id);
      if (!artifact || ["legacy", "stale"].includes(artifact.status)) continue;
      this.database.updateWritingArtifactMetadata(id, {
        ...artifact.metadata,
        staleReason: "Adaptation-reasoning V2 cutover: only structural changes are justified, and every approved decision must flow through outline, script and source-continuity review",
        creativeContractRequired: "V3 + Adaptation-Reasoning-V2",
      });
      this.database.updateWritingArtifactStatus(id, "stale");
    }
    if (invalid.size > 0) {
      const config = this.database.getAdaptationConfig(projectId);
      if (config) {
        for (let episode = config.frozenThroughEpisode + 1; episode <= config.seasonEpisodeCount; episode += 1) {
          const state = this.database.getEpisodeWritingState(projectId, episode);
          if (state?.status === "approved") continue;
          this.database.upsertEpisodeWritingState(projectId, episode, {
            status: "queued",
            approvedArtifactId: null,
            unlockedByContinuityArtifactId: null,
          });
        }
      }
    }
    return invalid.size;
  }

  private hasValidCodexVerificationProof(artifact: WritingArtifact) {
    const proof = artifact.metadata.codexVerified as Record<string, unknown> | undefined;
    if (!proof || proof.verificationVersion !== 2 || proof.verifiedArtifactChecksum !== artifact.checksum) return false;
    if (proof.authority !== "provisional-chain-only" || proof.humanApprovalReplaced !== false) return false;
    return artifact.kind !== "event_graph" || (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4
      ? proof.semanticRevision === "v4" && this.validateCurrentGraphArtifact(artifact)
      : proof.semanticRevision === "2.2" && this.graphSemanticRevision(artifact) === "2.2" && this.validateCurrentGraphArtifact(artifact));
  }

  private isCodexVerifiedArtifact(artifact: WritingArtifact) {
    return artifact.status === "awaiting_human" && this.hasValidCodexVerificationProof(artifact);
  }

  private isUsableUpstreamArtifact(artifact: WritingArtifact) {
    if (["stale", "legacy"].includes(artifact.status)) return false;
    if (artifact.status === "approved") {
      return artifact.kind !== "event_graph" || (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4
        ? this.validateCurrentGraphArtifact(artifact)
        : this.graphSemanticRevision(artifact) === "2.2" && this.validateCurrentGraphArtifact(artifact));
    }
    return this.isCodexVerifiedArtifact(artifact);
  }

  private invalidateDownstreamForChangesRequested(projectId: string, source: WritingArtifact) {
    const artifacts = this.database.listWritingArtifacts(projectId);
    const invalidIds = new Set([source.id]);
    const invalidatedArtifactIds: string[] = [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const artifact of artifacts) {
        if (invalidIds.has(artifact.id) || ["legacy", "stale"].includes(artifact.status)) continue;
        if (!this.database.writingArtifactInputIds(artifact.id).some((id) => invalidIds.has(id))) continue;
        // Human-approved episode text is immutable history. A planning repair
        // must re-plan from its resulting state, not silently retire the text.
        if (artifact.kind === "episode_batch" && artifact.status === "approved") continue;
        invalidIds.add(artifact.id);
        invalidatedArtifactIds.push(artifact.id);
        changed = true;
      }
    }
    for (const id of invalidatedArtifactIds) {
      const artifact = this.database.getWritingArtifact(id);
      if (!artifact || ["legacy", "stale"].includes(artifact.status)) continue;
      this.database.updateWritingArtifactMetadata(id, {
        ...artifact.metadata,
        staleReason: `${source.kind} v${source.version} 已被人工退修；依赖该版本的下游产物必须重建`,
        staleSourceArtifactId: source.id,
      });
      this.database.updateWritingArtifactStatus(id, "stale");
    }
    const failedRunIds: string[] = [];
    for (const run of this.database.listWritingRuns(projectId)) {
      if (!["queued", "running", "validating"].includes(run.status)) continue;
      let inputIds: string[];
      try {
        inputIds = this.readManifestInputIds(run.manifestPath);
      } catch {
        continue;
      }
      if (!inputIds.some((id) => invalidIds.has(id))) continue;
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: `上游产物已退修：${source.kind} v${source.version}；禁止旧任务继续回填`,
        progressMessage: "上游已退修，当前任务已自动熔断",
      });
      failedRunIds.push(run.id);
    }
    return { invalidatedArtifactIds, failedRunIds };
  }

  private retireInvalidEventGraphs(projectId: string) {
    for (const artifact of this.database.listWritingArtifacts(projectId, "event_graph")) {
      if (["legacy", "stale"].includes(artifact.status) || this.validateCurrentGraphArtifact(artifact)) continue;
      this.database.updateWritingArtifactMetadata(artifact.id, {
        legacyReason: "Graph V2.2 cutover: current contract and immutable-source verification did not pass",
        codexVerified: null,
      });
      this.database.updateWritingArtifactStatus(artifact.id, "legacy");
    }
  }

  private hasPendingGraphV2Cutover(projectId: string) {
    return this.database
      .listWritingArtifacts(projectId, "canon_override")
      .filter((item) => item.status === "approved")
      .some((item) => {
        try {
          const value = JSON.parse(readFileSync(item.path, "utf8")) as {
            decisions?: Array<{ conflictId?: string }>;
          };
          return value.decisions?.some((decision) => ["CUTOVER-EP41-SOURCE", "CUTOVER-EP61-CONFLICT-V3"].includes(String(decision.conflictId))) ?? false;
        } catch {
          return false;
        }
      });
  }

  private context(projectId: string) {
    const project = this.database.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const config =
      this.database.getAdaptationConfig(projectId) ??
      this.database.saveAdaptationConfig(projectId);
    return { project, config, root: writingRoot(project.rootPath) };
  }

  private canonicalEntityRegistry(projectId: string) {
    const characters = new Set<string>();
    const locations = new Set<string>();
    const props = new Set<string>();
    const aliases = new Map<string, string>();
    const add = (target: Set<string>, value: unknown) => {
      if (typeof value !== "string") return;
      const name = value.trim();
      if (!name || name.includes("@")) return;
      target.add(name);
    };
    for (const slot of this.database.listStoryboardAssetSlots(projectId)) {
      if (!slot.imagePath || slot.entityName.includes("@")) continue;
      add(slot.kind === "character" ? characters : slot.kind === "scene" ? locations : props, slot.entityName);
      if (slot.kind === "character") {
        for (const component of slot.entityName.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean)) {
          add(characters, component);
        }
      }
    }
    // The current human-approved episode text is the final authority for
    // downstream breakdown entities. A manual edit may legitimately replace
    // a location or cast member after the older Canon/outline was compiled.
    // Only active approved batches participate: superseded (`stale`) drafts
    // must never leak deleted names back into prompts or the asset library.
    for (const batch of this.database
      .listWritingArtifacts(projectId, "episode_batch")
      .filter((item) => item.status === "approved")) {
      for (const file of (batch.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
        if (!file.path || !existsSync(file.path)) continue;
        const text = readFileSync(file.path, "utf8").replace(/\r\n?/g, "\n");
        for (const match of text.matchAll(/^人物\s*[：:]\s*(.+)$/gm)) {
          for (const name of match[1].split(/[、,，;；]+/).map((item) => item.trim()).filter(Boolean)) {
            add(characters, name.replace(/[（(][^）)]*[）)]\s*$/, ""));
          }
        }
        for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) {
          add(locations, match[1]);
        }
      }
    }
    const canon = this.database.listWritingArtifacts(projectId, "canon")
      .find((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item));
    if (canon && existsSync(canon.path)) {
      const data = (JSON.parse(readFileSync(canon.path, "utf8")) as {
        data?: { characters?: Array<{ name?: string }>; locations?: Array<{ name?: string }>; resources?: Array<{ name?: string; value?: unknown }> };
      }).data;
      for (const item of data?.characters ?? []) {
        add(characters, item.name);
        // Canon may retain a grouped cast label for relationship/state
        // tracking. Register each concrete on-screen participant as well.
        for (const component of item.name?.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean) ?? []) {
          add(characters, component);
        }
      }
      for (const item of data?.locations ?? []) add(locations, item.name);
      for (const item of data?.resources ?? []) {
        for (const value of Array.isArray(item.value) ? item.value : []) {
          if (["动物伙伴", "固定三宠"].includes(item.name ?? "")) add(characters, value);
          else add(props, value);
        }
      }
    }
    // The approved Event Graph is the complete source-fact layer. Named
    // participants may legitimately appear for only one source-faithful
    // scene and therefore be absent from the smaller persistent Canon cast.
    // Register them as valid on-screen entities without promoting them to
    // permanent companions or changing any story state.
    const eventGraph = this.database.listWritingArtifacts(projectId, "event_graph")
      .find((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item));
    if (eventGraph && existsSync(eventGraph.path)) {
      const events = (JSON.parse(readFileSync(eventGraph.path, "utf8")) as {
        data?: { events?: Array<{ participants?: string[] }> };
      }).data?.events ?? [];
      for (const event of events) {
        for (const participant of event.participants ?? []) {
          add(characters, participant);
          for (const component of participant.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean)) {
            add(characters, component);
          }
        }
      }
    }
    const outline = this.database.listWritingArtifacts(projectId, "episode_outline")
      .find((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item));
    if (outline && existsSync(outline.path)) {
      const episodes = (JSON.parse(readFileSync(outline.path, "utf8")) as {
        data?: { episodes?: Array<{ characters?: string[]; locations?: string[] }> };
      }).data?.episodes ?? [];
      for (const episode of episodes) {
        for (const name of episode.characters ?? []) add(characters, name);
        for (const name of episode.locations ?? []) add(locations, name);
      }
    }
    // V2 no longer has one global episode_outline artifact.  Its approved
    // unit outlines are the authority for stage opponents, effective support
    // roles and each episode's speaking cast.
    for (const artifact of this.database
      .listWritingArtifacts(projectId, "unit_outline")
      .filter((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item))) {
      if (!existsSync(artifact.path)) continue;
      const data = (JSON.parse(readFileSync(artifact.path, "utf8")) as {
        data?: {
          opponent?: { name?: string };
          supportingCharacters?: Array<{ name?: string }>;
          episodes?: Array<{ speakingCharacters?: string[]; locations?: string[] }>;
        };
      }).data;
      add(characters, data?.opponent?.name);
      // Conflict/outline records may use a grouped human-readable label such
      // as “守巢湾鳄群与湾鳄首领”.  The shooting script must still be allowed
      // to name either concrete participant naturally.
      for (const component of data?.opponent?.name?.split(/[、,，;；]|与/).map((item) => item.trim()).filter(Boolean) ?? []) {
        add(characters, component);
      }
      // Unit outlines sometimes use a human-readable role label (for example
      // “白化驼鹿仙人掌” or “受伤雌鹿与雄鹿”) while the clean
      // shooting script must use the short on-screen name.  Keep these stage
      // animals separate from the permanent-pet Canon, but register the exact
      // names that the approved unit has already authorized.
      if (data?.opponent?.name?.includes("豺")) add(characters, "豺群");
      for (const item of data?.supportingCharacters ?? []) {
        add(characters, item.name);
        for (const component of item.name?.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean) ?? []) {
          add(characters, component);
        }
        const namedMoose = item.name?.match(/^(?:白化驼鹿|白化骆驼)(.+)$/);
        if (namedMoose?.[1]) add(characters, namedMoose[1]);
        if (item.name?.includes("雌鹿") || item.name?.includes("雄鹿") || item.name?.includes("麋鹿")) {
          add(characters, "麋鹿群");
        }
      }
      for (const episode of data?.episodes ?? []) {
        for (const name of episode.speakingCharacters ?? []) add(characters, name);
        for (const name of episode.locations ?? []) {
          add(locations, name);
          if (typeof name === "string" && name.includes("·")) add(locations, name.split("·", 1)[0]);
          // A unit card may deliberately group a travel/montage location as
          // “A与B”.  Register the concrete components too so the shooting
          // script can use a precise scene heading instead of copying the
          // machine-facing grouped label verbatim.
          if (typeof name === "string" && name.includes("与")) {
            for (const component of name.split("与").map((item) => item.trim()).filter(Boolean)) {
              add(locations, component);
            }
          }
        }
      }
    }
    // Human-approved scene text is the continuity authority for later batches.
    // A location or speaking character already accepted on screen must not be
    // rejected merely because an older Canon/outline used a broader label.
    for (const artifact of this.database
      .listWritingArtifacts(projectId, "episode_batch")
      .filter((item) => item.status === "approved")) {
      const textFiles = (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [];
      for (const file of textFiles) {
        if (!file.path || !existsSync(file.path)) continue;
        const text = readFileSync(file.path, "utf8").replace(/\r\n?/g, "\n");
        for (const match of text.matchAll(/^人物\s*[：:]\s*(.+)$/gm)) {
          for (const name of match[1].split(/[、,，;；]+/).map((item) => item.trim()).filter(Boolean)) {
            add(characters, name);
          }
        }
        for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) {
          add(locations, match[1]);
        }
      }
    }
    // Deterministic five-episode assembly must not reject a scene heading
    // that already passed the isolated episode gate and human approval. Read
    // only locations from approved single-episode TXT here; characters stay
    // strict so misspellings such as “隙妈” cannot silently become Canon.
    for (const artifact of this.database
      .listWritingArtifacts(projectId, "episode_script")
      // A chain-only episode may become stale solely because an earlier batch
      // changed. Its immutable checksum proof still authorizes names already
      // present in that exact TXT; it must not authorize the stale artifact as
      // a continuity input, only its previously validated entity vocabulary.
      .filter((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item) ||
        (item.status === "stale" && this.hasValidCodexVerificationProof(item)))) {
      if (!existsSync(artifact.path)) continue;
      const envelope = JSON.parse(readFileSync(artifact.path, "utf8")) as {
        data?: { cleanTextPath?: string; cleanTextSha256?: string };
      };
      const path = envelope.data?.cleanTextPath;
      if (!path || !existsSync(path) || (envelope.data?.cleanTextSha256 && sha256(readFileSync(path)) !== envelope.data.cleanTextSha256)) continue;
      const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
      for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) {
        add(locations, match[1]);
      }
    }
    for (const slot of this.database.listStoryboardAssetSlots(projectId)) {
      const match = slot.entityName.match(/^(.+?)\s*@.+$/);
      if (match) aliases.set(slot.entityName, match[1].trim());
      const stateVariant = slot.entityName.match(/^(.+?)[（(](?:屋内|屋外|屏幕画面|回忆|远景)[）)]$/);
      if (stateVariant) aliases.set(slot.entityName, stateVariant[1].trim());
    }
    const preferredAliases: Record<string, string> = {
      猎隼小肥: "小肥",
      猎隼雏鸟: "小肥",
      猞猁: "阿珍",
      猞猁阿珍: "阿珍",
      雪豹: "阿花",
      小雪豹: "阿花",
      净水设备: "净水装置",
      淡水净化系统: "净水装置",
      营地: "主角营地",
      雄猞猁: "雄性猞猁",
    };
    for (const [alias, standard] of Object.entries(preferredAliases)) aliases.set(alias, standard);
    // Source-faithful one-scene animal roles that the current Event Graph
    // evidence contains but whose legacy participant arrays omitted them.
    // They are valid transient cast, not additions to the permanent pet set.
    for (const name of ["乌龟", "大麟", "麒麟们"]) add(characters, name);
    return {
      characters: [...characters].sort(),
      locations: [...locations].sort(),
      props: [...props].sort(),
      aliases: Object.fromEntries([...aliases].sort(([left], [right]) => left.localeCompare(right))),
    };
  }

  private validateScriptEntityNames(projectId: string, path: string) {
    const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
    if (text.includes("@")) throw new Error(`${basename(path)} 出现素材标记 @，剧本只能使用标准名称`);
    const registry = this.canonicalEntityRegistry(projectId);
    const characterSet = new Set(registry.characters);
    const locationSet = new Set(registry.locations);
    const aliases = new Map(Object.entries(registry.aliases));
    const check = (name: string, kind: "角色" | "场景") => {
      const value = name
        .trim()
        .replace(/[（(]\s*(?:无台词|画外音|旁白|广播音?|电话音|系统音|O\.?S\.?|V\.?O\.?)\s*[）)]$/i, "")
        .trim();
      if (kind === "角色" && /^(?:一名|两名|三名|几名)?(?:陌生)?(?:参赛者|窥路者|路人|工作人员|操作员|选手|队员|黑衣人)(?:甲|乙|丙)?$/.test(value)) return;
      const standard = aliases.get(value);
      if (standard && standard !== value) throw new Error(`${basename(path)} 的${kind}“${value}”应统一为标准名称“${standard}”`);
      const allowed = kind === "角色" ? characterSet : locationSet;
      if (kind === "场景" && value.includes("·")) {
        const base = value.split("·", 1)[0].trim();
        const canonicalBase = aliases.get(base) ?? base;
        if (allowed.has(base) || allowed.has(canonicalBase)) return;
      }
      // Some approved template scripts attach a visible action directly to
      // the speaker before the colon ("张煜放下木薯，抽出砍刀：…").
      // Validate its leading canonical speaker instead of treating the whole
      // performance phrase as a newly invented character name.
      if (kind === "角色" && [...allowed].some((name) => value.startsWith(name))) return;
      if (!allowed.has(value)) throw new Error(`${basename(path)} 使用了未登记的${kind}名称“${value}”，请先在 Canon/集纲中确定标准名称`);
    };
    for (const match of text.matchAll(/^人物\s*[：:]\s*(.+)$/gm)) {
      for (const name of match[1].split(/[、,，;；]+/).map((item) => item.trim()).filter(Boolean)) check(name, "角色");
    }
    for (const match of text.matchAll(/^(?!人物\s*[：:]|视听基调\s*[：:])([^△#【\d\s][^：:\n]{0,30})[：:]/gm)) {
      check(match[1].replace(/[（(][^）)]*[）)]\s*$/, ""), "角色");
    }
    for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) check(match[1], "场景");
  }

  private validateStoryboardEntityNames(
    projectId: string,
    path: string,
    expectedShotCount = 6,
    secondsPerShot: 15 | 30 = 15,
    shotCountPolicy: StoryboardShotCountPolicy = "adaptive",
  ) {
    const parsed = validateShotBreakdownDocument(
      readFileSync(path, "utf8"),
      Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0),
      expectedShotCount,
      secondsPerShot,
      shotCountPolicy,
    );
    const registry = this.canonicalEntityRegistry(projectId);
    const knownCharacters = new Set(registry.characters);
    const knownLocations = new Set(registry.locations);
    const aliases = new Map(Object.entries(registry.aliases));
    const episode = Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0);
    const approvedArtifactId = this.database.getEpisodeWritingState(projectId, episode)?.approvedArtifactId;
    const approvedBatch = approvedArtifactId ? this.database.getWritingArtifact(approvedArtifactId) : null;
    const approvedScript = approvedBatch?.kind === "episode_batch"
      ? ((approvedBatch.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [])
          .map((item) => item.path)
          .find((item) => item && Number(basename(item).match(/EP(\d{3})/i)?.[1] ?? 0) === episode)
      : null;
    const approvedText = approvedScript && existsSync(approvedScript)
      ? readFileSync(approvedScript, "utf8")
      : "";
    const approvedDirectImport = approvedBatch?.metadata.directScriptImport === true;
    for (const shot of parsed) {
      for (const [kind, names] of [["角色", shot.characters], ["场景", shot.scenes], ["道具", shot.props]] as const) {
        for (const name of names) {
          const standard = aliases.get(name);
          if (
            standard &&
            standard !== name &&
            !(approvedDirectImport && approvedUploadedScriptContainsEntity(name, approvedText))
          ) {
            throw new Error(`${basename(path)} 的${kind}“${name}”应统一为标准名称“${standard}”`);
          }
          if (kind === "角色" && !knownCharacters.has(name) && !approvedText.includes(name)) {
            throw new Error(`${basename(path)} 出现既未登记、也未在当前上传剧本中出现的角色“${name}”`);
          }
          if (kind === "场景" && !knownLocations.has(name)) {
            // “·内部/·外部/·反面”是资产库为同一 Canon 场景派生的视角，
            // 不是拆镜新增的场景实体。校验母场景名称，仍然拒绝真正的未登记地点。
            const baseName = name.replace(/(?:·(?:内部|外部|反面))+$/g, "");
            const baseStandard = aliases.get(baseName);
            if (baseStandard && baseStandard !== baseName) {
              throw new Error(`${basename(path)} 的场景“${name}”应统一为标准名称“${baseStandard}${name.slice(baseName.length)}”`);
            }
            const isApprovedSubdivision = [...knownLocations].some((location) => name.startsWith(`${location}·`));
            // The storyboard parser may turn an uploaded `夜/内外` heading into
            // the render-side variants `·内部` and `·外部`. The source script
            // quite correctly contains only the base scene name, so authorize
            // the derived view when that base appears in the currently approved
            // uploaded episode. This remains strict to the current script and
            // does not admit unrelated locations.
            const isExplicitlyInCurrentScript = approvedUploadedScriptContainsScene(name, approvedText);
            if (!knownLocations.has(baseName) && !isApprovedSubdivision && !isExplicitlyInCurrentScript) {
              throw new Error(`${basename(path)} 出现未登记场景“${name}”`);
            }
          }
        }
      }
    }
  }

  saveConfig(
    projectId: string,
    values: Partial<Omit<AdaptationConfig, "projectId" | "createdAt" | "updatedAt">>,
  ) {
    this.context(projectId);
    if (values.batchSize != null && values.batchSize !== 5) {
      throw new Error("冲突驱动改编 V3 固定为每批 5 集");
    }
    const current = this.database.getAdaptationConfig(projectId)!;
    const targetChaptersPerEpisode = values.targetChaptersPerEpisode ?? current.targetChaptersPerEpisode;
    const maxChaptersPerEpisode = values.maxChaptersPerEpisode ?? current.maxChaptersPerEpisode;
    if (targetChaptersPerEpisode < 1 || targetChaptersPerEpisode > 4 ||
        maxChaptersPerEpisode < 1 || maxChaptersPerEpisode > 4 ||
        targetChaptersPerEpisode > maxChaptersPerEpisode) {
      throw new Error("章节密度必须满足：目标1–4章/集、上限1–4章/集，且目标不得高于上限");
    }
    const config = this.database.saveAdaptationConfig(projectId, values);
    this.applyBudget(projectId);
    return config;
  }

  selectSourceScope(
    projectId: string,
    artifactId: string,
    candidateId: "conservative" | "balanced" | "expansive",
    note?: string,
  ) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId || artifact.kind !== "source_scope_proposal") throw new Error("取材范围候选产物不存在");
    if (["legacy", "stale"].includes(artifact.status)) throw new Error("封存或过期的取材候选不能批准");
    if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) throw new Error("取材范围候选缺失或已被外部修改");
    const parsed = validateWritingOutput("source_scope_scan", JSON.parse(readFileSync(artifact.path, "utf8")));
    const data = parsed.data as { discoveryRange: { start: number; end: number }; endpointCandidates: Array<{ id: string; endChapter: number }> };
    const candidate = data.endpointCandidates.find((item) => item.id === candidateId);
    if (!candidate) throw new Error("所选终点候选不存在");
    const current = this.database.getAdaptationConfig(projectId)!;
    if (current.contractRevision !== WRITING_CONTRACT_REVISION_V4 || current.priorSeasonPolicy !== "none") throw new Error("只有独立新季 V4 项目可以使用取材范围候选门禁");
    if (candidate.endChapter < current.discoveryChapterStart || candidate.endChapter > current.discoveryChapterEnd) throw new Error("所选结束章越出发现范围");
    const config = this.database.saveAdaptationConfig(projectId, {
      sourceChapterStart: current.discoveryChapterStart,
      sourceChapterEnd: candidate.endChapter,
      selectedSourceEnd: candidate.endChapter,
    });
    const novel = this.database.listSourceDocuments(projectId).find((item) => item.kind === "novel");
    if (!novel || !existsSync(novel.snapshotPath) || sha256(readFileSync(novel.snapshotPath)) !== novel.checksum) throw new Error("原著不可变快照缺失或摘要不符");
    const chapters = parseNovelChapters(novel.id, novel.checksum, decodeText(readFileSync(novel.snapshotPath)), config.sourceChapterStart, config.sourceChapterEnd);
    this.database.replaceSourceChapters(novel.id, chapters);
    this.database.updateWritingArtifactMetadata(artifact.id, { selectedCandidateId: candidateId, selectedSourceEnd: candidate.endChapter, selectedAt: new Date().toISOString(), selectionNote: note ?? null, humanApprovalRequired: true });
    const approved = this.database.promoteWritingArtifact(artifact.id)!;
    this.database.addWritingReview({ projectId, artifactId, role: "human", verdict: "pass", issues: [], note: note ?? `批准${candidateId}终点：第${candidate.endChapter}章` });
    return { artifact: approved, candidate, config, seasonChapterCount: chapters.filter((chapter) => chapter.inSeasonRange).length };
  }

  importNovel(projectId: string, sourcePath: string) {
    const { project, config } = this.context(projectId);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      throw new Error("原著必须是存在的 TXT 文件");
    }
    if (extname(sourcePath).toLowerCase() !== ".txt") {
      throw new Error("原著目前只支持 TXT 文件");
    }
    const snapshot = immutableSnapshot(sourcePath, project.rootPath);
    const document = this.database.addSourceDocument({
      projectId,
      kind: "novel",
      name: basename(sourcePath),
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: { immutable: true, size: snapshot.size },
    });
    const chapters = parseNovelChapters(
      document.id,
      document.checksum,
      decodeText(readFileSync(snapshot.destination)),
      config.sourceChapterStart,
      config.sourceChapterEnd,
    );
    this.database.replaceSourceChapters(document.id, chapters);
    const chapterNumbers = new Set(chapters.map((chapter) => chapter.chapterNumber));
    const missingChapters = Array.from(
      { length: Math.max(0, chapters.at(-1)?.chapterNumber ?? 0) },
      (_, index) => index + 1,
    ).filter((number) => !chapterNumbers.has(number));
    return {
      document,
      totalChapters: chapters.length,
      seasonChapters: chapters.filter((chapter) => chapter.inSeasonRange).length,
      firstChapter: chapters[0]?.chapterNumber ?? null,
      lastChapter: chapters.at(-1)?.chapterNumber ?? null,
      missingChapters,
    };
  }

  importScripts(
    projectId: string,
    sourcePath: string,
    options: {
      extractProjectAssets?: boolean;
      assetCategories?: ProjectAssetExtractionCategory[];
    } = {},
  ) {
    const { project, config } = this.context(projectId);
    const candidates = collectScripts(sourcePath)
      .flatMap((script) => {
        // Markdown script bundles commonly use headings such as
        // `## 第一集《标题》`. Keep the match line-bound so a bundle title like
        // `第1—5集` cannot be mistaken for a single episode heading.
        const headings = [...script.text.matchAll(
          /^[\t ]*(?:#{1,6}[\t ]*)?(?:第[\t ]*([零〇一二两三四五六七八九十百千\d]+)[\t ]*集|EP(?:ISODE)?[\t ]*[-_：:]?[\t ]*(\d{1,3})).*$/gim,
        )];
        if (headings.length <= 1 && script.episodeNumber !== null) return [script];
        if (!headings.length) return [];
        return headings.map((heading, index) => {
          const episodeNumber = heading[1]
            ? chineseInteger(heading[1])
            : Number(heading[2]);
          const start = heading.index ?? 0;
          const end = headings[index + 1]?.index ?? script.text.length;
          const text = script.text.slice(start, end).trim();
          return {
            ...script,
            episodeNumber,
            episodeLabel: String(episodeNumber),
            name: `EP${String(episodeNumber).padStart(3, "0")}.txt`,
            sourcePath: `${script.sourcePath}#EP${String(episodeNumber).padStart(3, "0")}`,
            bytes: new TextEncoder().encode(text),
            text,
            kind: "reference_script" as const,
            estimatedDurationSec: estimateScriptDuration(text),
          };
        });
      })
      .filter((script) => script.kind === "reference_script" && script.episodeNumber !== null)
      .sort((left, right) => left.episodeNumber! - right.episodeNumber! || left.name.localeCompare(right.name));
    if (!candidates.length) throw new Error("目录或 ZIP 中没有识别到带集号的 TXT、MD 或 DOCX 剧本");
    const { selected: scripts, skipped: skippedVersions } =
      selectLatestScriptVersions(candidates);
    const imported = scripts.map((script) => {
      const snapshot = immutableSnapshotBytes(
        script.bytes,
        project.rootPath,
        script.name,
      );
      const document = this.database.addSourceDocument({
        projectId,
        kind: "reference_script",
        name: script.name,
        originalPath: script.sourcePath,
        snapshotPath: snapshot.destination,
        checksum: snapshot.checksum,
        metadata: {
          immutable: true,
          directScriptImport: true,
          importRoot: resolve(sourcePath),
          episodeNumber: script.episodeNumber,
          episodeLabel: script.episodeLabel,
          estimatedDurationSec: script.estimatedDurationSec,
          selectedVersion: script.versionParts,
          selectedSourcePath: script.sourcePath,
        },
      });
      return { script, snapshot, document };
    });
    const byBatch = new Map<number, typeof imported>();
    for (const item of imported) {
      const episode = item.script.episodeNumber!;
      const batchStart = Math.floor((episode - 1) / 5) * 5 + 1;
      byBatch.set(batchStart, [...(byBatch.get(batchStart) ?? []), item]);
    }
    const artifacts: WritingArtifact[] = [];
    const incompleteBatches: Array<{ scopeKey: string; episodes: number[]; missingEpisodes: number[] }> = [];
    for (const [batchStart, items] of [...byBatch.entries()].sort(([left], [right]) => left - right)) {
      const episodeNumbers = items.map((item) => item.script.episodeNumber!).sort((left, right) => left - right);
      const expected = Array.from({ length: 5 }, (_, index) => batchStart + index);
      const scopeKey = `EP${String(batchStart).padStart(3, "0")}-${String(batchStart + 4).padStart(3, "0")}`;
      const missingEpisodes = expected.filter((episode) => !episodeNumbers.includes(episode));
      if (missingEpisodes.length) {
        incompleteBatches.push({ scopeKey, episodes: episodeNumbers, missingEpisodes });
        continue;
      }
      const ordered = expected.map((episode) => items.find((item) => item.script.episodeNumber === episode)!);
      const fingerprint = sha256(JSON.stringify(ordered.map((item) => [item.script.episodeNumber, item.snapshot.checksum])));
      const existing = this.database.listWritingArtifacts(projectId, "episode_batch", scopeKey)
        .find((artifact) => artifact.status === "approved" && artifact.metadata.directImportFingerprint === fingerprint);
      let artifact = existing;
      if (!artifact) {
        const root = writingRoot(project.rootPath);
        const artifactFolder = join(root, "artifacts", "episode_batch", scopeKey);
        mkdirSync(artifactFolder, { recursive: true });
        const envelope = {
          schemaVersion: "1.0",
          artifactId: `script-import-${scopeKey}-${fingerprint.slice(0, 12)}`,
          artifactType: "episode_batch",
          version: 1,
          projectId,
          status: "approved",
          data: {
            importMode: "direct-script",
            batchStart,
            batchEnd: batchStart + 4,
            scripts: ordered.map((item) => ({
              episode: item.script.episodeNumber,
              targetSeconds: item.script.estimatedDurationSec ?? config.targetEpisodeSec,
              cleanTextPath: item.snapshot.destination,
              cleanTextSha256: item.snapshot.checksum,
            })),
          },
        };
        const bytes = `${JSON.stringify(envelope, null, 2)}\n`;
        const checksum = sha256(bytes);
        const artifactPath = join(artifactFolder, `${checksum}.json`);
        const markdownPath = join(artifactFolder, `${checksum}.md`);
        if (!existsSync(artifactPath)) writeFileSync(artifactPath, bytes, { flag: "wx" });
        if (!existsSync(markdownPath)) {
          writeFileSync(markdownPath, `# ${scopeKey} 上传剧本\n\n已按集数归档，可直接生成 15 秒或 30 秒分镜提示词。\n`, { flag: "wx" });
        }
        const created = this.database.createWritingArtifact({
          projectId,
          kind: "episode_batch",
          scopeKey,
          path: artifactPath,
          checksum,
          contractRevision: config.contractRevision,
          metadata: {
            directScriptImport: true,
            directImportFingerprint: fingerprint,
            episodeNumbers,
            textFiles: ordered.map((item) => ({ path: item.snapshot.destination, sha256: item.snapshot.checksum })),
            markdownPath,
            markdownChecksum: sha256(readFileSync(markdownPath)),
          },
        });
        artifact = this.database.promoteWritingArtifact(created.id)!;
      }
      artifacts.push(artifact);
      for (const item of ordered) {
        this.database.upsertEpisodeWritingState(projectId, item.script.episodeNumber!, {
          estimatedDurationSec: item.script.estimatedDurationSec,
          targetDurationSec: item.script.estimatedDurationSec ?? config.targetEpisodeSec,
          status: "approved",
          approvedArtifactId: artifact.id,
        });
      }
    }
    const extractionRun = options.extractProjectAssets === false
      ? null
      : this.startProjectAssetExtraction(
          projectId,
          options.assetCategories ?? ["character", "wardrobe", "animal", "scene", "prop"],
        );
    return {
      count: imported.length,
      recognizedEpisodes: imported.map((item) => item.script.episodeNumber!),
      documents: imported.map((item) => item.document),
      artifacts,
      completeBatches: artifacts.map((artifact) => ({ scopeKey: artifact.scopeKey, artifactId: artifact.id, episodes: artifact.metadata.episodeNumbers })),
      incompleteBatches,
      skippedVersions: skippedVersions.map((script) => ({
        episodeNumber: script.episodeNumber,
        name: script.name,
        sourcePath: script.sourcePath,
        version: script.versionParts,
      })),
      assetExtractionRunId: extractionRun?.id ?? null,
    };
  }

  private latestImportedAssetSourceEpisodes(projectId: string): ProjectAssetSourceEpisode[] {
    const latest = new Map<number, ReturnType<DramaDatabase["listSourceDocuments"]>[number]>();
    for (const document of this.database.listSourceDocuments(projectId)) {
      if (document.kind !== "reference_script" || document.metadata.directScriptImport !== true) continue;
      const episodeNumber = Number(document.metadata.episodeNumber);
      if (!Number.isInteger(episodeNumber) || episodeNumber <= 0 || latest.has(episodeNumber)) continue;
      if (!existsSync(document.snapshotPath)) continue;
      latest.set(episodeNumber, document);
    }
    return [...latest.entries()].sort(([left], [right]) => left - right).map(([number, document]) => ({
      number,
      title: `第${number}集`,
      text: decodeText(readFileSync(document.snapshotPath)),
      checksum: document.checksum,
    }));
  }

  startProjectAssetExtraction(
    projectId: string,
    categories: ProjectAssetExtractionCategory[] = ["character", "wardrobe", "animal", "scene", "prop"],
  ) {
    const { project } = this.context(projectId);
    const episodes = this.latestImportedAssetSourceEpisodes(projectId);
    if (!episodes.length) throw new Error("项目中没有已导入的正式剧本，无法抽取整剧资产");
    const normalizedCategories = [...new Set(categories)];
    if (normalizedCategories.includes("wardrobe") && !normalizedCategories.includes("character")) {
      normalizedCategories.unshift("character");
    }
    const episodeChecksums = Object.fromEntries(episodes.map((episode) => [String(episode.number), episode.checksum]));
    const sourceFingerprint = sha256(JSON.stringify({
      extractorRevision: PROJECT_ASSET_EXTRACTOR_REVISION,
      episodeChecksums,
    }));
    const existing = this.database.listProjectAssetExtractionRuns(projectId)
      .find((run) => run.sourceFingerprint === sourceFingerprint &&
        JSON.stringify(run.categories) === JSON.stringify(normalizedCategories) &&
        ["queued", "extracting", "awaiting_confirmation"].includes(run.status));
    if (existing) return existing;
    const run = this.database.createProjectAssetExtractionRun({
      projectId,
      sourceFingerprint,
      categories: normalizedCategories,
      progressTotal: episodes.length,
    });
    queueMicrotask(() => {
      try {
        this.processProjectAssetExtractionRun(run.id, project, episodes);
      } catch (error) {
        this.database.updateProjectAssetExtractionRun(run.id, {
          status: "failed",
          errorMessage: error instanceof Error ? error.message : "整剧资产抽取失败",
        });
      }
    });
    return run;
  }

  processProjectAssetExtractionRun(
    runId: string,
    projectOverride?: Project | null,
    episodeOverride?: ProjectAssetSourceEpisode[],
  ) {
    const run = this.database.getProjectAssetExtractionRun(runId);
    if (!run) throw new Error("整剧资产抽取任务不存在");
    const project = projectOverride ?? this.database.getProject(run.projectId);
    if (!project) throw new Error("项目不存在");
    const episodes = episodeOverride ?? this.latestImportedAssetSourceEpisodes(run.projectId);
    if (!episodes.length) throw new Error("没有可抽取的正式剧本");
    this.database.updateProjectAssetExtractionRun(runId, {
      status: "extracting",
      progressCurrent: 0,
      progressTotal: episodes.length,
      errorMessage: null,
    });
    const allCategories: ProjectAssetExtractionCategory[] = ["character", "wardrobe", "animal", "scene", "prop"];
    const previews: ProjectAssetExtractionPreview[] = [];
    for (const [index, episode] of episodes.entries()) {
      const cacheChecksum = sha256(JSON.stringify({
        extractorRevision: PROJECT_ASSET_EXTRACTOR_REVISION,
        sourceChecksum: episode.checksum,
      }));
      let preview = this.database.getProjectAssetEpisodeCache(project.id, episode.number, cacheChecksum);
      if (!preview) {
        preview = extractProjectAssetPreview({ project, episodes: [episode], categories: allCategories });
        this.database.putProjectAssetEpisodeCache(project.id, episode.number, cacheChecksum, preview);
      }
      previews.push(preview);
      this.database.updateProjectAssetExtractionRun(runId, { progressCurrent: index + 1 });
    }
    const episodeChecksums = Object.fromEntries(episodes.map((episode) => [String(episode.number), episode.checksum]));
    const preview = mergeProjectAssetPreviews({ previews, episodeChecksums, categories: run.categories });
    this.database.updateProjectAssetExtractionRun(runId, {
      status: "awaiting_confirmation",
      progressCurrent: episodes.length,
      preview,
      errorMessage: null,
    });
    return this.database.getProjectAssetExtractionRun(runId)!;
  }

  updateProjectAssetExtractionPreview(
    projectId: string,
    runId: string,
    preview: ProjectAssetExtractionPreview,
  ) {
    const run = this.database.getProjectAssetExtractionRun(runId);
    if (!run || run.projectId !== projectId) throw new Error("整剧资产抽取任务不存在");
    if (run.status !== "awaiting_confirmation") throw new Error("当前资产清单不能编辑");
    if (preview.sourceFingerprint !== run.sourceFingerprint || preview.items.length > 2000) {
      throw new Error("资产清单来源不匹配或数量异常");
    }
    return this.database.updateProjectAssetExtractionRun(runId, {
      preview: refreshExtractionPreviewSummary(preview),
    })!;
  }

  confirmProjectAssetExtraction(projectId: string, runId: string) {
    const run = this.database.getProjectAssetExtractionRun(runId);
    if (!run || run.projectId !== projectId || !run.preview) throw new Error("待确认资产清单不存在");
    if (run.status !== "awaiting_confirmation") throw new Error("资产清单已经应用或仍在抽取");
    const source = this.database.listSourceDocuments(projectId)
      .find((document) => document.kind === "reference_script" && document.metadata.directScriptImport === true);
    if (!source) throw new Error("资产清单缺少正式剧本来源");
    const selectedItems = run.preview.items.filter((item) => item.selected);
    const selectedVariantKeys = new Set(selectedItems.flatMap((item) =>
      item.variants.filter((variant) => variant.selected).map((variant) => variant.key)));
    const converted = {
      sourceChecksum: source.checksum,
      planningVersion: run.preview.planningVersion,
      episodes: Object.keys(run.preview.episodeChecksums).map(Number).sort((a, b) => a - b)
        .map((number) => ({ number, title: `第${number}集`, text: "" })),
      definitions: selectedItems.map((item) => ({
        key: item.key,
        kind: item.kind,
        canonicalName: item.canonicalName,
        aliases: item.aliases,
        tier: item.tier,
        description: item.description,
        evidence: item.evidence,
        groupProfile: item.groupProfile,
      })),
      variants: selectedItems.flatMap((item) => item.variants
        .filter((variant) => variant.selected)
        .map((variant) => ({
          key: variant.key,
          assetKey: item.key,
          variantCode: variant.variantCode,
          variantType: variant.variantType,
          label: variant.label,
          description: variant.description,
          generationPrompt: variant.generationPrompt,
        }))),
      occurrences: selectedItems.flatMap((item) => item.occurrences
        .filter((occurrence) => selectedVariantKeys.has(occurrence.variantKey))
        .map((occurrence) => ({
          assetKey: item.key,
          variantKey: occurrence.variantKey,
          episodeNumber: occurrence.episodeNumber,
          sceneKey: occurrence.sceneKey,
          evidence: occurrence.evidence,
          narrativePhase: occurrence.narrativePhase,
          continuityState: occurrence.continuityState,
        }))),
      warnings: run.preview.warnings,
      summary: {
        episodeCount: Object.keys(run.preview.episodeChecksums).length,
        assetCount: selectedItems.length,
        variantCount: selectedVariantKeys.size,
        individualCount: selectedItems.filter((item) => item.kind === "character_individual").length,
        ensembleCount: selectedItems.filter((item) => item.kind === "character_ensemble").length,
        crowdCount: selectedItems.filter((item) => item.kind === "crowd").length,
        sceneCount: selectedItems.filter((item) => item.kind === "scene").length,
        propCount: selectedItems.filter((item) => item.kind === "prop").length,
        requiredReferenceCount: 0,
      },
    };
    const applied = this.database.applyDevelopmentAssetPlan(projectId, source.id, converted);
    this.database.archiveProjectAssetsMissingFrom(projectId, selectedItems.map((item) => item.key));
    this.database.archiveProjectAssetVariantsMissingFrom(projectId, [...selectedVariantKeys]);
    this.database.updateProjectAssetPlanSource(projectId, run.sourceFingerprint, run.preview.planningVersion);
    this.database.syncProjectCharacterAssets(projectId);
    this.database.updateProjectAssetExtractionRun(runId, { status: "applied" });
    return { ...applied, run: this.database.getProjectAssetExtractionRun(runId) };
  }

  previewDevelopmentAssets(projectId: string, sourcePath: string) {
    this.context(projectId);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      throw new Error("中文开发稿必须是存在的文件");
    }
    if (!/\.(?:md|markdown|txt)$/i.test(sourcePath)) {
      throw new Error("中文开发稿只支持 MD、MARKDOWN 或 TXT 文件");
    }
    const text = readFileSync(sourcePath, "utf8");
    const preview = parseDevelopmentAssetPlan(text, this.context(projectId).project);
    if (preview.episodes.length > 5) {
      throw new Error("一次资产预生产最多导入5集开发稿");
    }
    return { sourcePath: resolve(sourcePath), ...preview };
  }

  importDevelopmentAssets(projectId: string, sourcePath: string) {
    const { project } = this.context(projectId);
    const preview = this.previewDevelopmentAssets(projectId, sourcePath);
    const snapshot = immutableSnapshot(sourcePath, project.rootPath);
    if (snapshot.checksum !== preview.sourceChecksum) {
      throw new Error("中文开发稿在预览和快照之间发生变化，请重新预览");
    }
    const document = this.database.addSourceDocument({
      projectId,
      kind: "development_script",
      name: basename(sourcePath),
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: {
        immutable: true,
        assetPreproduction: true,
        episodeNumbers: preview.episodes.map((episode) => episode.number),
        planningVersion: preview.planningVersion,
      },
    });
    const applied = this.database.applyDevelopmentAssetPlan(projectId, document.id, preview);
    return { document, preview, ...applied };
  }

  previewExecutionScriptAlignment(projectId: string, sourcePath: string) {
    this.context(projectId);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      throw new Error("英文执行稿必须是存在的文件");
    }
    if (!/\.(?:md|markdown|txt)$/i.test(sourcePath)) {
      throw new Error("英文执行稿只支持 MD、MARKDOWN 或 TXT 文件");
    }
    const development = this.database.listSourceDocuments(projectId)
      .find((item) => item.kind === "development_script");
    if (!development || !existsSync(development.snapshotPath)) {
      throw new Error("请先应用中文开发稿资产计划");
    }
    const developmentText = readFileSync(development.snapshotPath, "utf8");
    const executionText = readFileSync(sourcePath, "utf8");
    return {
      sourcePath: resolve(sourcePath),
      developmentDocumentId: development.id,
      ...validateExecutionScriptAlignment(developmentText, executionText),
    };
  }

  importExecutionScript(projectId: string, sourcePath: string) {
    const { project } = this.context(projectId);
    const plan = this.database.listProjectAssetPlans(projectId)[0];
    if (!plan || plan.status !== "asset_library_ready") {
      throw new Error("项目资产库尚未全部就绪，英文执行稿不能进入拆镜阶段");
    }
    const alignment = this.previewExecutionScriptAlignment(projectId, sourcePath);
    if (!alignment.passed) {
      throw new Error(`英文执行稿不满足“仅修改台词正文”：发现${alignment.errors.length}处结构差异`);
    }
    if (alignment.dialogueLanguage !== "en-US") {
      throw new Error("执行稿台词未识别为英文；请检查是否仍为中文开发台词");
    }
    const snapshot = immutableSnapshot(sourcePath, project.rootPath);
    if (snapshot.checksum !== alignment.executionChecksum) {
      throw new Error("英文执行稿在对齐和快照之间发生变化，请重新检查");
    }
    const document = this.database.addSourceDocument({
      projectId,
      kind: "execution_script",
      name: basename(sourcePath),
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: {
        immutable: true,
        alignedDevelopmentDocumentId: alignment.developmentDocumentId,
        developmentChecksum: alignment.developmentChecksum,
        dialogueLanguage: alignment.dialogueLanguage,
        dialogueLineCount: alignment.dialogueLines.length,
        dialogueKeys: alignment.dialogueLines.map((item) => item.key),
        timingPolicy: "english-words-per-minute",
      },
    });
    return { document, alignment };
  }

  scanRuntimes(projectId: string, sourcePath: string) {
    const { project, config } = this.context(projectId);
    const scanned = scanVideoRuntimes(sourcePath).filter(
      (item) => item.episodeNumber <= config.frozenThroughEpisode,
    );
    // A delivery folder may contain a numbered file and an ep-* alias. Count one per EP.
    const best = new Map<number, (typeof scanned)[number]>();
    const score = (item: (typeof scanned)[number]) =>
      (/^ep[-_\s]/i.test(basename(item.path)) ? 100 : 0) +
      statSync(item.path).mtimeMs / 1e15;
    for (const item of scanned) {
      const prior = best.get(item.episodeNumber);
      if (!prior || score(item) > score(prior)) best.set(item.episodeNumber, item);
    }
    for (const item of best.values()) {
      this.database.upsertEpisodeWritingState(projectId, item.episodeNumber, {
        actualRuntimeSec: item.durationSec,
        runtimeSource: "video",
      });
    }
    const manifest = {
      scannedAt: new Date().toISOString(),
      sourcePath: resolve(sourcePath),
      episodes: [...best.values()].sort((a, b) => a.episodeNumber - b.episodeNumber),
    };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2));
    const snapshot = immutableSnapshotBytes(bytes, project.rootPath, "runtime-scan.json");
    const document = this.database.addSourceDocument({
      projectId,
      kind: "runtime_scan",
      name: "runtime-scan.json",
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: {
        episodeCount: best.size,
        importRoot: resolve(sourcePath),
        sourcePath: resolve(sourcePath),
      },
    });
    return { document, episodes: manifest.episodes, budget: this.applyBudget(projectId) };
  }

  setRuntime(projectId: string, episodeNumber: number, actualRuntimeSec: number) {
    const { config } = this.context(projectId);
    if (episodeNumber > config.frozenThroughEpisode) {
      throw new Error("手工成片时长只用于已完成的冻结集");
    }
    const episode = this.database.upsertEpisodeWritingState(projectId, episodeNumber, {
      actualRuntimeSec,
      runtimeSource: "manual",
    });
    return { episode, budget: this.applyBudget(projectId) };
  }

  budget(projectId: string): WritingBudget {
    const { config } = this.context(projectId);
    const episodes = this.database.listEpisodeWritingStates(projectId);
    const measuredRuntimeSec = episodes
      .filter((episode) => episode.episodeNumber <= config.frozenThroughEpisode)
      .reduce(
        (sum, episode) =>
          sum + (episode.actualRuntimeSec ?? episode.estimatedDurationSec ?? 0),
        0,
      );
    const remainingEpisodeCount = Math.max(
      0,
      config.seasonEpisodeCount - config.frozenThroughEpisode,
    );
    // Planning budgets are whole seconds so EP36–100 can sum exactly to the cap.
    const knownRuntimeSec = Math.round(measuredRuntimeSec);
    const fixedNewEpisodeSec =
      config.minNewEpisodeSec === config.maxNewEpisodeSec
        ? config.minNewEpisodeSec
        : null;
    const remainingSec = fixedNewEpisodeSec == null
      ? Math.max(0, config.seasonTotalSec - knownRuntimeSec)
      : fixedNewEpisodeSec * remainingEpisodeCount;
    const effectiveSeasonTotalSec =
      fixedNewEpisodeSec == null
        ? config.seasonTotalSec
        : knownRuntimeSec + remainingSec;
    const averageRemainingSec =
      remainingEpisodeCount > 0 ? remainingSec / remainingEpisodeCount : 0;
    const missingFrozen = episodes.filter(
      (episode) =>
        episode.episodeNumber <= config.frozenThroughEpisode &&
        episode.actualRuntimeSec == null &&
        episode.estimatedDurationSec == null,
    ).length;
    const outside =
      averageRemainingSec < config.minNewEpisodeSec ||
      averageRemainingSec > config.maxNewEpisodeSec;
    return {
      seasonTotalSec: effectiveSeasonTotalSec,
      knownRuntimeSec,
      remainingSec,
      remainingEpisodeCount,
      averageRemainingSec: Math.round(averageRemainingSec * 100) / 100,
      blocked: missingFrozen > 0 || outside,
      reason:
        missingFrozen > 0
          ? `前${config.frozenThroughEpisode}集中还有${missingFrozen}集缺少成片时长或剧本估时`
          : outside
            ? `剩余单集平均${averageRemainingSec.toFixed(1)}秒，不在${config.minNewEpisodeSec}–${config.maxNewEpisodeSec}秒范围内`
            : null,
    };
  }

  private applyBudget(projectId: string) {
    const { config } = this.context(projectId);
    const budget = this.budget(projectId);
    if (budget.blocked || budget.remainingEpisodeCount === 0) return budget;
    const totalInteger = Math.round(budget.remainingSec);
    const base = Math.floor(totalInteger / budget.remainingEpisodeCount);
    let extra = totalInteger - base * budget.remainingEpisodeCount;
    for (
      let episode = config.frozenThroughEpisode + 1;
      episode <= config.seasonEpisodeCount;
      episode += 1
    ) {
      const targetDurationSec = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      const state = this.database.getEpisodeWritingState(projectId, episode);
      if (state?.status !== "approved") {
        this.database.upsertEpisodeWritingState(projectId, episode, {
          targetDurationSec,
        });
      }
    }
    return this.budget(projectId);
  }

  private currentStoryGraphSummary(projectId: string, artifacts: WritingArtifact[]) {
    const persisted = this.database.storyGraphSummary(projectId);
    const artifact = artifacts.find(
      (item) => item.kind === "event_graph" && this.isUsableUpstreamArtifact(item),
    );
    if (!artifact) {
      return {
        ...persisted,
        artifactId: null,
        status: persisted.eventCount > 0 ? "approved" : "missing",
        authority: "activated-structured-state" as const,
      };
    }
    try {
      const raw = JSON.parse(readFileSync(artifact.path, "utf8")) as Record<string, unknown>;
      const data = (raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown>;
      const count = (key: string) => Array.isArray(data[key]) ? data[key].length : 0;
      const graphVersion = Number(data.graphVersion ?? raw.graphVersion ?? 0);
      return {
        graphVersion,
        semanticRevision: String(data.semanticRevision ?? raw.semanticRevision ?? ""),
        sourceSpanCount: count("sourceSpans"),
        eventCount: count("events"),
        edgeCount: count("edges"),
        threadCount: count("threads"),
        keyEventCount: count("keyEventSelection"),
        macroEventCount: count("macroEventCatalog"),
        selectedMacroEventCount: count("macroEventSelection"),
        causalLinkCount: count("causalLinks"),
        seedAssetCount: count("seedInventory"),
        animalTransferCount: count("animalFunctionTransfers"),
        decisionCount: count("mainlineDecisions"),
        allocationCount: count("allocations"),
        artifactId: artifact.id,
        status: artifact.status,
        authority: artifact.status === "approved" ? "approved-artifact" as const : "provisional-artifact" as const,
        // Kept only for diagnostics. It is not an input to the active creative chain.
        persistedLegacy: persisted,
      };
    } catch {
      // isUsableUpstreamArtifact already validates graph artifacts. This fallback
      // only protects the dashboard from a file disappearing between both reads.
      return {
        ...persisted,
        artifactId: null,
        status: persisted.eventCount > 0 ? "approved" : "missing",
        authority: "activated-structured-state" as const,
      };
    }
  }

  summary(projectId: string) {
    const { config } = this.context(projectId);
    const sourceDocuments = this.database.listSourceDocuments(projectId);
    const artifacts = this.database.listWritingArtifacts(projectId);
    const runs = this.database.listWritingRuns(projectId);
    const reviews = this.database.listWritingReviews(projectId);
    const episodeStates = this.database.listEpisodeWritingStates(projectId);
    const outlineArtifact = artifacts.find(
      (item) =>
        item.kind === "episode_outline" &&
        (item.status === "approved" || item.status === "awaiting_human"),
    );
    let outlineEpisodes: Array<Record<string, unknown>> = [];
    if (outlineArtifact && existsSync(outlineArtifact.path)) {
      try {
        const parsed = JSON.parse(readFileSync(outlineArtifact.path, "utf8")) as {
          data?: { episodes?: Array<Record<string, unknown>> };
        };
        outlineEpisodes = parsed.data?.episodes ?? [];
      } catch {
        // The artifact checksum/content endpoint remains the source of truth for
        // malformed files; a summary failure must not hide the whole workspace.
      }
    }
    const outlineByEpisode = new Map(
      outlineEpisodes.map((episode) => [Number(episode.episode), episode]),
    );
    const batchByEpisode = new Map<number, {
      script: Record<string, unknown>;
      title?: string;
      hook?: string;
    }>();
    for (const artifact of artifacts.filter(
      (item) =>
        item.kind === "episode_batch" &&
        (item.status === "approved" || (
          item.status === "awaiting_human" &&
          item.metadata.qualityRubricRevision === WRITING_QUALITY_RUBRIC_REVISION
        )),
    )) {
      if (!existsSync(artifact.path)) continue;
      try {
        const parsed = JSON.parse(readFileSync(artifact.path, "utf8")) as {
          data?: { scripts?: Array<Record<string, unknown>> };
        };
        const textFiles = (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [];
        for (const script of parsed.data?.scripts ?? []) {
          const episodeNumber = Number(script.episode);
          if (!Number.isInteger(episodeNumber) || batchByEpisode.has(episodeNumber)) continue;
          const textPath = textFiles.find((item) =>
            item.path?.endsWith(`EP${String(episodeNumber).padStart(3, "0")}.txt`),
          )?.path;
          let title: string | undefined;
          let hook: string | undefined;
          if (textPath && existsSync(textPath)) {
            const text = readFileSync(textPath, "utf8");
            title = text.match(/^#\s*EP\d+\s*[：:]\s*(.+)$/m)?.[1]?.trim();
            const lines = text
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line && line !== "【切黑】" && !line.startsWith("#"));
            if (lines.length) hook = `当前修订稿结尾：${lines.at(-1)}`;
          }
          batchByEpisode.set(episodeNumber, { script, title, hook });
        }
      } catch {
        // A malformed artifact is exposed by the content endpoint; summary falls back to the outline.
      }
    }
    const latestNovel = sourceDocuments.find((item) => item.kind === "novel");
    const sourceBeatById = new Map(
      latestNovel
        ? this.database
            .listSourceChapters(latestNovel.id, true)
            .flatMap((chapter) =>
              chapter.beats.map((beat) => [
                beat.sourceBeatId,
                {
                  sourceBeatId: beat.sourceBeatId,
                  chapterNumber: chapter.chapterNumber,
                  chapterTitle: chapter.title,
                  sourceText: beat.sourceText,
                },
              ] as const),
            )
        : [],
    );
    const episodes = episodeStates.map((state) => {
      const outline = outlineByEpisode.get(state.episodeNumber);
      const batch = batchByEpisode.get(state.episodeNumber);
      if (!outline && !batch) return state;
      const sourceBeatIds = batch?.script.sourceBeatIds ?? outline?.sourceBeatIds;
      return {
        ...state,
        title: batch?.title ?? outline?.title,
        sourceBeatIds,
        sourceBeatDetails: Array.isArray(sourceBeatIds)
          ? sourceBeatIds
              .map((id) => sourceBeatById.get(String(id)))
              .filter(Boolean)
          : [],
        adaptationActions: batch
          ? [{ action: "rewrite", sourceBeatIds, reason: "当前待审剧本修订稿" }]
          : outline?.adaptationActions,
        corePromise: batch ? batch.title : outline?.corePromise,
        coreEvent: batch?.script.coreEvent ?? outline?.coreEvent,
        emotionalExplosion: batch?.script.emotionalExplosion ?? outline?.emotionalExplosion,
        endHook: batch?.script.endHook ?? outline?.endHook,
        hook: batch?.hook ?? (typeof outline?.endHook === "string" ? outline.endHook : undefined),
        scenes: batch?.script.scenes ?? outline?.scenes,
      };
    });
    const graph = this.currentStoryGraphSummary(projectId, artifacts);
    const memory = this.database.writingMemorySummary(projectId);
    const issues = this.database.listWritingIssues(projectId);
    const aiUsage = summarizeAiUsage({
      calls: this.database.listAiRunCalls(projectId),
      runs,
      artifacts,
      reviews,
      episodeStates,
    });
    return {
      config,
      // Documents only contain metadata here; chapter bodies and beats are separate.
      sourceDocuments,
      artifacts,
      runs,
      reviews,
      issues,
      aiUsage,
      graph,
      memory,
      episodes,
      budget: this.budget(projectId),
      progress: {
        sourceDocumentCount: sourceDocuments.length,
        artifactCount: artifacts.length,
        approvedArtifactCount: artifacts.filter((item) => item.status === "approved").length,
        staleArtifactCount: artifacts.filter((item) => item.status === "stale").length,
        legacyArtifactCount: artifacts.filter((item) => item.status === "legacy").length,
        awaitingHumanCount: artifacts.filter((item) => item.status === "awaiting_human").length,
        approvedEpisodeCount: episodeStates.filter((item) => item.status === "approved").length,
        unlockedEpisodeCount: episodeStates.filter((item) => item.status !== "locked").length,
        eventGraphNodeCount: graph.eventCount,
        eventGraphEdgeCount: graph.edgeCount,
        openWritingIssueCount: issues.filter((item) => ["open", "reopened"].includes(item.status)).length,
      },
    };
  }

  aiUsage(projectId: string) {
    const runs = this.database.listWritingRuns(projectId);
    const artifacts = this.database.listWritingArtifacts(projectId);
    const reviews = this.database.listWritingReviews(projectId);
    const episodeStates = this.database.listEpisodeWritingStates(projectId);
    const calls = this.database.listAiRunCalls(projectId);
    return {
      summary: summarizeAiUsage({ calls, runs, artifacts, reviews, episodeStates }),
      calls,
    };
  }

  legacyCutover(
    projectId: string,
    values: {
      preserveArtifactIds?: string[];
      reason: string;
      boundaryEpisode: number;
      bridgeArtifactId?: string;
    },
  ) {
    const { config } = this.context(projectId);
    if (values.boundaryEpisode < config.frozenThroughEpisode + 1 || values.boundaryEpisode > config.seasonEpisodeCount) {
      throw new Error("旧线收束边界必须位于冻结集之后且不超过本季集数");
    }
    const preserve = new Set(values.preserveArtifactIds ?? []);
    let bridgeEpisodes: Array<{ episode: number; estimatedSeconds: number }> = [];
    if (values.bridgeArtifactId) preserve.add(values.bridgeArtifactId);
    for (const artifactId of preserve) {
      const artifact = this.database.getWritingArtifact(artifactId);
      if (!artifact || artifact.projectId !== projectId) throw new Error(`保留产物不存在：${artifactId}`);
      if (["legacy", "stale"].includes(artifact.status)) throw new Error(`不能保留已封存产物：${artifactId}`);
    }
    if (values.bridgeArtifactId) {
      const bridge = this.database.getWritingArtifact(values.bridgeArtifactId)!;
      const episodes = (bridge.metadata.episodeNumbers as number[] | undefined) ?? [];
      if (
        bridge.kind !== "episode_batch" ||
        episodes.length !== 5 ||
        Math.min(...episodes) !== config.frozenThroughEpisode + 1 ||
        Math.max(...episodes) !== values.boundaryEpisode
      ) {
        throw new Error("桥接产物必须完整覆盖冻结集后的五集收束批次");
      }
      const payload = JSON.parse(readFileSync(bridge.path, "utf8")) as {
        data?: { scripts?: Array<{ episode?: number; estimatedSeconds?: number }> };
      };
      bridgeEpisodes = (payload.data?.scripts ?? []).map((item) => ({
        episode: Number(item.episode),
        estimatedSeconds: Number(item.estimatedSeconds),
      }));
      if (
        bridgeEpisodes.length !== episodes.length ||
        bridgeEpisodes.some((item) => !Number.isInteger(item.episode) || !Number.isFinite(item.estimatedSeconds))
      ) {
        throw new Error("桥接产物缺少可回填的逐集估时");
      }
    }
    const retired = this.database.retireWritingLineage({
      projectId,
      preserveArtifactIds: [...preserve],
      reason: values.reason,
      boundaryEpisode: values.boundaryEpisode,
      bridgeArtifactId: values.bridgeArtifactId,
      bridgeEpisodes,
    });
    return { ...retired, preservedArtifactIds: [...preserve], summary: this.summary(projectId) };
  }

  importDeliveryPackage(projectId: string, packageRootPath: string, options?: { rebindProject?: boolean }) {
    const { project, root } = this.context(projectId);
    const packageRoot = resolve(packageRootPath);
    const indexPath = ensureInside(join(packageRoot, "package-index.json"), packageRoot);
    if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
      throw new Error("交付包缺少 package-index.json");
    }
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as {
      projectId?: string;
      artifacts?: Array<{
        artifactType?: string;
        artifactId?: string;
        jsonPath?: string;
        markdownPath?: string;
        status?: string;
      }>;
      scripts?: string[];
    };
    let packageProjectRoot = project.rootPath;
    if (index.projectId !== projectId) {
      if (!options?.rebindProject || !index.projectId) throw new Error("交付包 projectId 与当前项目不一致");
      const sourceProject = this.database.getProject(index.projectId);
      if (!sourceProject) throw new Error("交付包来源项目不存在，不能安全重绑定");
      packageProjectRoot = sourceProject.rootPath;
      ensureInside(packageRoot, writingRoot(sourceProject.rootPath));
      const sourceDocuments = this.database.listSourceDocuments(sourceProject.id);
      const targetDocuments = this.database.listSourceDocuments(projectId);
      const sourceNovel = sourceDocuments.find((item) => item.kind === "novel")?.checksum;
      const targetNovel = targetDocuments.find((item) => item.kind === "novel")?.checksum;
      const sourceScripts = new Set(sourceDocuments.filter((item) => item.kind === "reference_script" || item.kind === "supplement").map((item) => item.checksum));
      const targetScripts = new Set(targetDocuments.filter((item) => item.kind === "reference_script" || item.kind === "supplement").map((item) => item.checksum));
      if (!sourceNovel || sourceNovel !== targetNovel || [...sourceScripts].some((checksum) => !targetScripts.has(checksum))) {
        throw new Error("目标项目的原著或EP01–60批准快照与交付包来源不一致，拒绝重绑定");
      }
    } else {
      ensureInside(packageRoot, root);
    }
    if (!Array.isArray(index.artifacts) || !index.artifacts.length) throw new Error("交付包没有可回填产物");

    const specs: Record<string, {
      stage: WritingStage;
      kind: WritingArtifactKind;
      scopeKey: string;
    }> = {
      "source-index": { stage: "source_index", kind: "event_graph", scopeKey: "season-1" },
      "existing-calibration": { stage: "script_calibration", kind: "calibration", scopeKey: "season-1" },
      "story-bible": { stage: "story_bible", kind: "canon", scopeKey: "season-1" },
      "season-plan": { stage: "season_architecture", kind: "season_plan", scopeKey: "season-1" },
      "episode-outlines": { stage: "episode_outline", kind: "episode_outline", scopeKey: "EP036-100" },
      "script-batch": { stage: "five_episode_write", kind: "episode_batch", scopeKey: "EP036-040" },
      coordination: { stage: "continuity_update", kind: "continuity_ledger", scopeKey: "EP036-040" },
    };
    const artifactByContractId = new Map(
      this.database.listWritingArtifacts(projectId).flatMap((artifact) => {
        const contractId = artifact.metadata.contractArtifactId;
        return typeof contractId === "string" ? [[contractId, artifact] as const] : [];
      }),
    );
    const imported = new Map<string, WritingArtifact>();
    const dependencyIds: Partial<Record<WritingArtifactKind, WritingArtifactKind[]>> = {
      calibration: ["event_graph"],
      canon: ["event_graph", "calibration"],
      season_plan: ["event_graph", "calibration", "canon"],
      episode_outline: ["event_graph", "calibration", "canon", "season_plan"],
      episode_batch: ["event_graph", "calibration", "canon", "season_plan", "episode_outline"],
      review_story: ["episode_batch"],
      review_continuity: ["episode_batch"],
      review_production: ["episode_batch"],
      review_market: ["episode_batch"],
      continuity_ledger: ["episode_batch", "review_story", "review_continuity", "review_production", "review_market"],
    };
    const ordered = [...index.artifacts].sort((left, right) => {
      const order = ["source-index", "existing-calibration", "story-bible", "season-plan", "episode-outlines", "script-batch", "review", "coordination"];
      return order.indexOf(left.artifactType ?? "") - order.indexOf(right.artifactType ?? "");
    });
    for (const declaration of ordered) {
      if (!declaration.jsonPath || !declaration.markdownPath || !declaration.artifactType) {
        throw new Error("交付包产物声明不完整");
      }
      const jsonPath = ensureInside(declaration.jsonPath, packageRoot);
      const markdownPath = ensureInside(declaration.markdownPath, packageRoot);
      if (!existsSync(jsonPath) || !existsSync(markdownPath)) throw new Error("交付包声明文件不存在");
      let bytes = readFileSync(jsonPath);
      const markdownBytes = readFileSync(markdownPath);
      const parsed = JSON.parse(decodeText(bytes)) as {
        artifactId?: string;
        artifactType?: string;
        projectId?: string;
        status?: string;
        markdownSha256?: string;
        data?: {
          profile?: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability";
          verdict?: "pass" | "revise" | "block";
          issues?: unknown[];
          episodes?: Array<{ episode: number; targetSeconds: number }>;
          scripts?: Array<{ episode: number; targetSeconds: number; estimatedSeconds: number; cleanTextPath: string }>;
        };
      };
      if (
        parsed.projectId !== index.projectId ||
        parsed.artifactType !== declaration.artifactType ||
        parsed.artifactId !== declaration.artifactId ||
        parsed.status !== "awaiting_human" ||
        parsed.markdownSha256 !== sha256(markdownBytes)
      ) {
        throw new Error(`交付包封套或摘要不一致：${basename(jsonPath)}`);
      }
      if (parsed.projectId !== projectId) {
        parsed.projectId = projectId;
        bytes = Buffer.from(JSON.stringify(parsed, null, 2));
      }
      const reviewProfile = declaration.artifactType === "review" ? parsed.data?.profile : undefined;
      const spec = declaration.artifactType === "review"
        ? {
            stage: "adaptation_review" as WritingStage,
            kind: reviewProfile === "source-continuity"
              ? "review_continuity" as WritingArtifactKind
              : reviewProfile === "production-facts"
                ? "review_production" as WritingArtifactKind
                : "review_story" as WritingArtifactKind,
            scopeKey: "EP036-040",
          }
        : specs[declaration.artifactType];
      if (!spec) throw new Error(`交付包包含不支持的产物类型：${declaration.artifactType}`);
      validateWritingOutput(spec.stage, parsed);
      const markdownText = decodeText(markdownBytes);
      if (!markdownText.startsWith("# ")) throw new Error(`Markdown 必须以一级标题开始：${basename(markdownPath)}`);
      for (const heading of MARKDOWN_HEADINGS[declaration.artifactType] ?? []) {
        if (!markdownText.includes(`## ${heading}`)) throw new Error(`${basename(markdownPath)} 缺少二级标题：${heading}`);
      }
      const existing = parsed.artifactId ? artifactByContractId.get(parsed.artifactId) : undefined;
      if (existing) {
        if (existing.checksum !== sha256(bytes)) throw new Error(`同一 contractArtifactId 已存在不同内容：${parsed.artifactId}`);
        imported.set(spec.kind, existing);
        continue;
      }
      if (spec.stage === "season_architecture" || spec.stage === "episode_outline" || spec.stage === "five_episode_write") {
        this.validateDurations(projectId, spec.stage, parsed);
      }
      const artifactFolder = join(root, "artifacts", spec.kind, spec.scopeKey);
      mkdirSync(artifactFolder, { recursive: true });
      const checksum = sha256(bytes);
      const immutablePath = join(artifactFolder, `${checksum}.json`);
      const immutableMarkdownPath = join(artifactFolder, `${checksum}.md`);
      if (!existsSync(immutablePath)) writeFileSync(immutablePath, bytes, { flag: "wx" });
      if (!existsSync(immutableMarkdownPath)) writeFileSync(immutableMarkdownPath, markdownBytes, { flag: "wx" });
      const textFiles: Array<{ path: string; sha256: string }> = [];
      if (spec.kind === "episode_batch") {
        const scripts = parsed.data?.scripts ?? [];
        if (scripts.length !== 5) throw new Error("剧本交付包必须包含 5 集");
        for (const script of scripts) {
          const source = ensureInside(script.cleanTextPath, packageProjectRoot);
          if (!existsSync(source) || !statSync(source).isFile()) throw new Error(`剧本正文不存在：EP${script.episode}`);
          const text = readFileSync(source, "utf8");
          const analysis = analyzeShortDramaScript(text, script.targetSeconds);
          if (analysis.errors.length) throw new Error(`EP${script.episode} 未达到 ${script.targetSeconds} 秒预算的剧本门槛：${analysis.errors.join("；")}`);
          if (/猞猁阿珍|猎隼小肥/.test(text)) throw new Error(`EP${script.episode} 违反固定三宠命名 Canon`);
          const destination = join(artifactFolder, `${checksum}-EP${String(script.episode).padStart(3, "0")}.txt`);
          if (!existsSync(destination)) copyFileSync(source, destination);
          textFiles.push({ path: destination, sha256: sha256(readFileSync(destination)) });
        }
      }
      const inputs = (dependencyIds[spec.kind] ?? []).map((kind) => imported.get(kind)?.id).filter((id): id is string => Boolean(id));
      if (inputs.length !== (dependencyIds[spec.kind] ?? []).length) throw new Error(`${spec.kind} 的交付包依赖不完整`);
      const episodeNumbers = spec.kind === "episode_outline"
        ? (parsed.data?.episodes ?? []).map((item) => item.episode)
        : spec.kind === "episode_batch"
          ? (parsed.data?.scripts ?? []).map((item) => item.episode)
          : undefined;
      const artifact = this.database.createWritingArtifact({
        projectId,
        kind: spec.kind,
        scopeKey: spec.scopeKey,
        path: immutablePath,
        checksum,
        metadata: {
          stage: spec.stage,
          contractArtifactId: parsed.artifactId,
          importedPackageRoot: packageRoot,
          markdownPath: immutableMarkdownPath,
          markdownChecksum: sha256(markdownBytes),
          ...(episodeNumbers ? { episodeNumbers } : {}),
          ...(textFiles.length ? { textFiles } : {}),
        },
        inputArtifactIds: inputs,
      });
      // Candidate imports remain isolated until explicit approval promotes them.
      imported.set(spec.kind, artifact);
      if (spec.kind.startsWith("review_")) {
        const batch = imported.get("episode_batch");
        if (!batch || !reviewProfile || !parsed.data?.verdict) throw new Error("审稿交付包缺少目标批次或 profile");
        const role = reviewProfile === "story-rhythm"
          ? "story"
          : reviewProfile === "source-continuity"
            ? "continuity"
            : reviewProfile === "production-facts"
              ? "production"
              : "market";
        const alreadyRecorded = this.database.listWritingReviews(projectId, batch.id).some((review) => review.role === role);
        if (!alreadyRecorded) {
          this.database.addWritingReview({
            projectId,
            artifactId: batch.id,
            role,
            verdict: parsed.data.verdict === "pass" ? "pass" : parsed.data.verdict === "revise" ? "changes_requested" : "blocked",
            issues: parsed.data.issues ?? [],
            note: `从已校验交付包回填：${parsed.artifactId}`,
          });
        }
      }
    }
    const outline = imported.get("episode_outline");
    if (outline) this.applyOutlineTargets(outline);
    const batch = imported.get("episode_batch");
    for (const episodeNumber of (batch?.metadata.episodeNumbers as number[] | undefined) ?? []) {
      this.database.upsertEpisodeWritingState(projectId, episodeNumber, {
        status: "awaiting_human",
        approvedArtifactId: null,
      });
    }
    return {
      packageRoot,
      imported: [...imported.values()],
      reviews: batch ? this.database.listWritingReviews(projectId, batch.id) : [],
      summary: this.summary(projectId),
    };
  }

  startRun(projectId: string, values: {
    stage: WritingStage;
    scopeKey?: string;
    inputArtifactIds?: string[];
    idempotencyKey?: string;
    reviewProfile?: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability";
    executor?: "codex" | "chatgpt";
    previewOnly?: boolean;
    reviewAhead?: boolean;
    breakdownMode?: ShotBreakdownMode;
    sourceBreakdownArtifactId?: string;
    shotCountTargets?: Array<{ episode: number; shotCount: number }>;
    remakeInstruction?: string;
    retryRootId?: string;
    retryAttempt?: number;
    retryStrategyChange?: string;
  }) {
    const { project, config, root } = this.context(projectId);
    const isV4 = config.contractRevision === WRITING_CONTRACT_REVISION_V4;
    const activeContractRevision = isV4 ? WRITING_CONTRACT_REVISION_V4 : WRITING_CONTRACT_REVISION;
    const directScriptRequest = values.stage === "shot_breakdown" && (values.inputArtifactIds ?? []).some((id) => {
      const artifact = this.database.getWritingArtifact(id);
      return artifact?.projectId === projectId && artifact.kind === "episode_batch" &&
        artifact.status === "approved" && artifact.metadata.directScriptImport === true;
    });
    this.retireInvalidEventGraphs(projectId);
    this.retireInvalidCreativeArtifacts(projectId);
    if (values.executor === "chatgpt") {
      throw new Error("ChatGPT Thinking 创作节点已按项目决定暂停；当前写作任务只允许 Codex 执行面");
    }
    if (["five_episode_write", "single_episode_write", "adaptation_review", "revision"].includes(values.stage) && config.batchSize !== 5) {
      throw new Error("冲突驱动改编 V3 写作与审稿固定为每批 5 集，请先修正项目配置");
    }
    const scopeKey = values.scopeKey || `season-${config.seasonNumber}`;
    if (isV4 && values.stage === "script_calibration") throw new Error("独立新季禁止导入或校准上一季剧本");
    if (isV4 && !directScriptRequest && values.stage !== "source_scope_scan" && config.selectedSourceEnd == null) {
      throw new Error("请先完成第221章以后余文扫描，并由用户批准一个取材结束章");
    }
    if (isV4 && config.priorSeasonPolicy === "none") {
      const forbiddenInputs = (values.inputArtifactIds ?? []).map((id) => this.database.getWritingArtifact(id)).filter((item) => item && item.projectId !== projectId);
      if (forbiddenInputs.length) throw new Error("独立新季禁止引用其他项目或上一季产物");
    }
    const isUsableUpstream = (artifact: WritingArtifact) => this.isUsableUpstreamArtifact(artifact);
    if (!isV4 && !directScriptRequest && this.hasPendingGraphV2Cutover(projectId) && values.stage !== "source_index") {
      const approvedGraph = this.database
        .listWritingArtifacts(projectId, "event_graph", "season-1")
        .some((item) => isUsableUpstream(item));
      if (!approvedGraph) {
        throw new Error("旧生成链已封存；请先生成事件图谱 Graph V2.2，并完成人工批准或 Codex 监督校验，旧原子节点选择和伪因果链禁止驱动新剧本");
      }
    }
    if (values.stage === "adaptation_review" && !values.reviewProfile) {
      throw new Error("专项审稿必须指定 reviewProfile");
    }
    const hybridStages: WritingStage[] = ["story_kernel", "conflict_architecture", "season_architecture", "architecture_review", "adaptation_strategy", "unit_outline", "cross_unit_review", "episode_scene_plan", "single_episode_write", "five_episode_write", "adaptation_review", "revision"];
    const explicitInputs = (values.inputArtifactIds ?? []).map((id) => {
      const artifact = this.database.getWritingArtifact(id);
      if (!artifact || artifact.projectId !== projectId) throw new Error(`输入产物不存在：${id}`);
      if (isV4 && artifact.contractRevision !== activeContractRevision) {
        throw new Error(`第二季 V4 禁止引用旧合同产物：${artifact.kind} ${artifact.id}`);
      }
      const requestedBatchStart = Number(scopeKey.match(/\d+/)?.[0] ?? 0);
      const inputEpisodes = (artifact.metadata.episodeNumbers as number[] | undefined) ?? [];
      const isAdjacentAwaitingBatch = values.stage === "five_episode_write" &&
        artifact.kind === "episode_batch" && artifact.contractRevision === activeContractRevision &&
        artifact.status === "awaiting_human" && inputEpisodes.length === config.batchSize &&
        inputEpisodes.every((episode, index) => episode === requestedBatchStart - config.batchSize + index);
      const allowed =
        isUsableUpstream(artifact) ||
        // Candidate generation is deliberately continuous: a V3 batch that has
        // reached human review may seed only the immediately following batch.
        // Formal storyboard/export remains gated on explicit human approval.
        isAdjacentAwaitingBatch ||
        (values.stage === "architecture_review" &&
          ["event_graph", "calibration", "canon", "adaptation_strategy", "story_kernel", "conflict_architecture", "season_plan"].includes(artifact.kind) &&
          artifact.contractRevision === activeContractRevision && artifact.status === "awaiting_human") ||
        (["conflict_architecture", "season_architecture"].includes(values.stage) && isV4 &&
          artifact.kind === "review_architecture" &&
          artifact.contractRevision === activeContractRevision && ["awaiting_human", "stale"].includes(artifact.status)) ||
        (values.stage === "adaptation_review" && artifact.kind === "episode_batch" &&
          ["awaiting_human", "changes_requested"].includes(artifact.status)) ||
        (values.stage === "five_episode_write" && Boolean(values.retryRootId) && artifact.kind === "episode_batch" &&
          artifact.contractRevision === activeContractRevision && artifact.status === "changes_requested") ||
        (values.stage === "five_episode_write" && Boolean(values.retryRootId) &&
          (V3_REVIEW_KINDS as readonly string[]).includes(artifact.kind) &&
          artifact.contractRevision === activeContractRevision && artifact.status === "awaiting_human") ||
        (values.stage === "revision" &&
          ["awaiting_human", "changes_requested"].includes(artifact.status)) ||
        (Boolean(values.retryRootId) && artifact.status === "changes_requested" &&
          artifact.kind === outputArtifactKind(values.stage, values.reviewProfile) &&
          artifact.contractRevision === activeContractRevision);
      const isV4RepairReview = isV4 && ["conflict_architecture", "season_architecture"].includes(values.stage) &&
        artifact.kind === "review_architecture" && artifact.contractRevision === activeContractRevision &&
        ["awaiting_human", "stale"].includes(artifact.status);
      if (!allowed || (artifact.status === "stale" && !isV4RepairReview)) {
        throw new Error(`输入产物尚未批准：${id}`);
      }
      return artifact;
    });
    const inputs = [...explicitInputs];
    const assertHybridBatchInput = (artifact: WritingArtifact) => {
      if (!hybridStages.includes(values.stage)) return;
      if (artifact.kind !== "episode_batch") return;
      const episodes = (artifact.metadata.episodeNumbers as number[] | undefined) ?? [];
      const requestedStart = Number(scopeKey.match(/\d+/)?.[0] ?? 0);
      // A frozen, human-approved historical batch may cross a contract
      // revision only as the immutable continuity boundary for the first
      // episode of a new batch.  Keeping this generic avoids hard-coding one
      // migration seam (formerly EP036-040 -> EP041) and correctly supports
      // later frozen cutovers such as EP056-060 -> EP061.
      const isApprovedFrozenBoundary = values.stage === "five_episode_write" && requestedStart > 0 &&
        artifact.status === "approved" && requestedStart - 1 <= config.frozenThroughEpisode &&
        episodes.includes(requestedStart - 1);
      if (artifact.contractRevision !== activeContractRevision && !isApprovedFrozenBoundary) {
        throw new Error(`冲突驱动改编 V3 禁止引用旧剧本批次 ${artifact.scopeKey} v${artifact.version}`);
      }
      if (["adaptation_review", "revision"].includes(values.stage) && isApprovedFrozenBoundary) {
        throw new Error("历史批准版只允许作为连续性证据，不得重新进入V3审稿或退修链");
      }
      if (values.stage === "adaptation_review" && artifact.metadata.qualityRubricRevision !== WRITING_QUALITY_RUBRIC_REVISION) {
        throw new Error(`${artifact.scopeKey} 使用已废止的剧本质量标尺，旧审稿禁止重新进入活动链；请按当前原著台词保真合同重新生成`);
      }
      if (!isV4 && values.stage === "revision" && artifact.contractRevision === WRITING_CONTRACT_REVISION) {
        throw new Error("V3退修禁止旧整批revision合同；必须重新进入分场大纲、五个隔离单集与确定性组装");
      }
    };
    inputs.forEach(assertHybridBatchInput);
    const bridgeBatch = explicitInputs.find((item) => item.kind === "episode_batch" && item.metadata.bridgeCutover === true);
    const v4Requirements: Partial<Record<WritingStage, WritingArtifactKind[]>> = {
      source_index: ["source_scope_proposal"],
      story_bible: ["event_graph"],
      adaptation_strategy: ["event_graph", "canon"],
      story_kernel: ["event_graph", "canon", "adaptation_strategy"],
      conflict_architecture: ["event_graph", "canon", "adaptation_strategy", "story_kernel"],
      season_architecture: ["event_graph", "canon", "adaptation_strategy", "story_kernel", "conflict_architecture"],
      architecture_review: ["event_graph", "canon", "adaptation_strategy", "story_kernel", "conflict_architecture", "season_plan"],
      unit_outline: ["event_graph", "canon", "adaptation_strategy", "story_kernel", "conflict_architecture", "season_plan", "review_architecture"],
      cross_unit_review: ["event_graph", "canon", "story_kernel", "conflict_architecture", "season_plan", "adaptation_strategy", "unit_outline"],
      episode_scene_plan: ["event_graph", "canon", "conflict_architecture", "season_plan", "adaptation_strategy", "unit_outline"],
      single_episode_write: ["event_graph", "canon", "conflict_architecture", "adaptation_strategy", "unit_outline", "episode_scene_plan"],
      five_episode_write: ["event_graph", "canon", "conflict_architecture", "season_plan", "adaptation_strategy", "unit_outline", "cross_unit_review"],
      adaptation_review: ["event_graph", "canon", "conflict_architecture", "unit_outline", "episode_scene_plan", "episode_batch"],
      revision: ["event_graph", "canon", "conflict_architecture", "unit_outline", "episode_scene_plan", "episode_batch"],
      continuity_update: ["episode_batch"], shot_breakdown: ["episode_batch"],
    };
    const requiredKinds = bridgeBatch && ["adaptation_review", "revision"].includes(values.stage)
      ? (["canon_override", "event_graph", "calibration", "canon", "episode_batch"] as WritingArtifactKind[])
      : ((isV4 ? v4Requirements : STAGE_REQUIREMENTS)[values.stage] ?? []);
    for (const kind of requiredKinds) {
      if (inputs.some((item) => item.kind === kind)) continue;
      const candidates = this.database
        .listWritingArtifacts(projectId, kind)
        .filter((item) =>
          values.stage === "adaptation_review" || values.stage === "architecture_review"
            ? item.status === "awaiting_human" || item.status === "approved"
            : isUsableUpstream(item),
        );
      const requestedEpisode = Number(scopeKey.match(/\d+/)?.[0] ?? 0);
      const latest = candidates.find((item) => item.scopeKey === scopeKey)
        ?? (kind === "unit_outline" && requestedEpisode > 0
          ? candidates.find((item) => ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(requestedEpisode))
          : undefined)
        ?? (kind === "cross_unit_review" && values.stage === "five_episode_write"
          ? candidates.find((item) => {
              if (!existsSync(item.path) || sha256(readFileSync(item.path)) !== item.checksum) return false;
              const data = validateWritingOutput("cross_unit_review", JSON.parse(readFileSync(item.path, "utf8"))).data as {
                reviewedUnitIds: string[];
                verdict: string;
              };
              const unit = inputs.find((input) => input.kind === "unit_outline");
              return data.verdict === "pass" && Boolean(unit && data.reviewedUnitIds.includes(unit.scopeKey));
            })
          : undefined)
        ?? candidates[0];
      if (!latest) throw new Error(`阶段 ${values.stage} 缺少已批准的上游产物：${kind}`);
      assertHybridBatchInput(latest);
      inputs.push(latest);
    }
    if (hybridStages.includes(values.stage) && !inputs.some((item) => item.kind === "canon_override")) {
      const latestOverride = this.database.listWritingArtifacts(projectId, "canon_override", "season-1")
        .find((item) => item.status === "approved");
      if (latestOverride) inputs.push(latestOverride);
    }
    if (!isV4 && values.stage === "unit_outline") {
      const unitNumber = Number(scopeKey.match(/^U(\d{2})$/i)?.[1] ?? 0);
      if (unitNumber >= 6 && unitNumber <= 13) {
        const previousScopeKey = `U${String(unitNumber - 1).padStart(2, "0")}`;
        const previousUnit = this.database
          .listWritingArtifacts(projectId, "unit_outline", previousScopeKey)
          .find((item) => item.status === "approved" && item.contractRevision === WRITING_CONTRACT_REVISION);
        if (!previousUnit) {
          const previousStart = 36 + (unitNumber - 2) * 5;
          const previousEpisodes = Array.from({ length: 5 }, (_, index) => previousStart + index);
          const approvedBoundaryBatch = this.database
            .listWritingArtifacts(projectId, "episode_batch", `EP${String(previousStart).padStart(3, "0")}-${String(previousStart + 4).padStart(3, "0")}`)
            .find((item) => item.status === "approved" &&
              ((item.metadata.episodeNumbers as number[] | undefined) ?? []).every((episode, index) => episode === previousEpisodes[index]));
          const boundaryStatesApproved = previousEpisodes.every((episode) =>
            this.database.getEpisodeWritingState(projectId, episode)?.status === "approved",
          );
          if (!approvedBoundaryBatch || !boundaryStatesApproved) {
            throw new Error(`五集单元 ${scopeKey} 缺少上一单元 ${previousScopeKey} 的已批准不可变输入或已批准正文边界`);
          }
          // A newly approved season anchor legitimately makes the historical
          // outline stale.  Finished episodes remain immutable facts, so seed
          // the next unit from the approved batch instead of forcing a rewrite
          // of already produced work merely to recreate an outline checksum.
          if (!inputs.some((item) => item.id === approvedBoundaryBatch.id)) inputs.push(approvedBoundaryBatch);
        } else if (!inputs.some((item) => item.id === previousUnit.id)) {
          inputs.push(previousUnit);
        }
      }
    }
    if (!isV4 && values.stage === "cross_unit_review") {
      const unitNumber = Number(scopeKey.match(/^U(\d{2})$/i)?.[1] ?? 0);
      if (unitNumber >= 6 && unitNumber <= 13) {
        const phaseEnd = [8, 11, 13].includes(unitNumber);
        const first = phaseEnd ? Math.max(5, unitNumber - 2) : Math.max(5, unitNumber - 1);
        for (let number = first; number <= unitNumber; number += 1) {
          const unitScope = `U${String(number).padStart(2, "0")}`;
          const unit = this.database.listWritingArtifacts(projectId, "unit_outline", unitScope)
            .find((item) => item.status === "approved" && item.contractRevision === WRITING_CONTRACT_REVISION);
          if (unit) {
            if (!inputs.some((item) => item.id === unit.id)) inputs.push(unit);
            continue;
          }
          const unitStart = 36 + (number - 1) * 5;
          const unitEpisodes = Array.from({ length: 5 }, (_, index) => unitStart + index);
          const approvedBoundaryBatch = this.database
            .listWritingArtifacts(projectId, "episode_batch", `EP${String(unitStart).padStart(3, "0")}-${String(unitStart + 4).padStart(3, "0")}`)
            .find((item) => item.status === "approved" &&
              ((item.metadata.episodeNumbers as number[] | undefined) ?? []).every((episode, index) => episode === unitEpisodes[index]));
          const boundaryStatesApproved = unitEpisodes.every((episode) =>
            this.database.getEpisodeWritingState(projectId, episode)?.status === "approved",
          );
          if (!approvedBoundaryBatch || !boundaryStatesApproved) {
            throw new Error(`跨单元监督缺少已批准单元 ${unitScope} 或对应的已批准正文边界`);
          }
          if (!inputs.some((item) => item.id === approvedBoundaryBatch.id)) inputs.push(approvedBoundaryBatch);
        }
      }
    }
    if (hybridStages.includes(values.stage)) {
      for (const kind of ["season_plan", "adaptation_strategy", "unit_outline"] as WritingArtifactKind[]) {
        const artifact = inputs.find((item) => item.kind === kind);
        if (artifact && artifact.contractRevision !== activeContractRevision) {
          throw new Error(`${activeContractRevision} 禁止引用其他合同 ${kind} v${artifact.version}`);
        }
      }
    }
    if (values.stage === "five_episode_write") {
      const requestedStart = Number(scopeKey.match(/\d+/)?.[0] ?? config.frozenThroughEpisode + 1);
      const requiredEpisodes = Array.from({ length: config.batchSize }, (_, index) => requestedStart + index);
      const scenePlans = this.database.listWritingArtifacts(projectId, "episode_scene_plan")
        .filter((item) => item.contractRevision === activeContractRevision && isUsableUpstream(item))
        .filter((item) => ((item.metadata.episodeNumbers as number[] | undefined) ?? []).some((episode) => requiredEpisodes.includes(episode)))
        .filter((item, index, all) => {
          const episode = ((item.metadata.episodeNumbers as number[] | undefined) ?? [])[0];
          return all.findIndex((candidate) => ((candidate.metadata.episodeNumbers as number[] | undefined) ?? [])[0] === episode) === index;
        });
      if (scenePlans.length !== config.batchSize) {
        const found = new Set(scenePlans.flatMap((item) => (item.metadata.episodeNumbers as number[] | undefined) ?? []));
        throw new Error(`五集写作必须先完成五份V3分场大纲；当前缺少 ${requiredEpisodes.filter((episode) => !found.has(episode)).map((episode) => `EP${episode}`).join("、")}`);
      }
      for (const plan of scenePlans) if (!inputs.some((item) => item.id === plan.id)) inputs.push(plan);
      const unit = inputs.find((item) => item.kind === "unit_outline");
      const supervision = inputs.find((item) => item.kind === "cross_unit_review");
      if (!unit || !supervision || !existsSync(supervision.path) || sha256(readFileSync(supervision.path)) !== supervision.checksum) {
        throw new Error("逐集写作必须绑定当前五集单元及其已批准跨单元监督报告");
      }
      const review = validateWritingOutput("cross_unit_review", JSON.parse(readFileSync(supervision.path, "utf8"))).data as {
        reviewedUnitIds: string[];
        verdict: string;
      };
      const supervisionInputs = this.database.writingArtifactInputIds(supervision.id);
      if (review.verdict !== "pass" || !review.reviewedUnitIds.includes(unit.scopeKey) || !supervisionInputs.includes(unit.id)) {
        throw new Error(`五集单元 ${unit.scopeKey} 尚未通过与当前版本绑定的跨单元监督`);
      }
    }
    const inheritedPreview = inputs.some((item) => item.metadata.previewOnly === true || item.metadata.previewLineage === true);
    const previewOnly = Boolean(values.previewOnly || inheritedPreview);
    let reviewAheadBatch: WritingArtifact | undefined;
    if (values.stage === "five_episode_write") {
      const requestedStart = Number(scopeKey.match(/\d+/)?.[0] ?? config.frozenThroughEpisode + 1);
      const previousBatch = this.database
        .listWritingArtifacts(projectId, "episode_batch")
        .find((item) =>
          ["approved", "awaiting_human"].includes(item.status) &&
          (item.contractRevision === activeContractRevision || (
            item.status === "approved" && requestedStart - 1 <= config.frozenThroughEpisode
          )) &&
          item.metadata.previewOnly !== true &&
          item.metadata.previewLineage !== true &&
          ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(requestedStart - 1),
        );
      if (previousBatch && !inputs.some((item) => item.id === previousBatch.id)) inputs.push(previousBatch);
      if (values.reviewAhead) {
        // V3 can continue producing the immediately following candidate batch
        // after the previous batch has passed all four evidence reviews.
        if (requestedStart !== config.frozenThroughEpisode + config.batchSize * 2 + 1) {
          throw new Error("提前送审当前只允许紧邻首批的第二个五集批次");
        }
        reviewAheadBatch = this.database
          .listWritingArtifacts(projectId, "episode_batch")
          .find((item) =>
            item.status === "awaiting_human" &&
            item.contractRevision === activeContractRevision &&
            item.metadata.previewOnly !== true &&
            ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(requestedStart - 1),
          );
        if (!reviewAheadBatch) throw new Error("提前送审必须等待上一批正式稿进入人工审核");
        const latestByRole = new Map<string, string>();
        for (const review of this.database.listWritingReviews(projectId, reviewAheadBatch.id)) {
          if ((V3_REVIEW_ROLES as readonly string[]).includes(review.role) && !latestByRole.has(review.role)) {
            latestByRole.set(review.role, review.verdict);
          }
        }
        if (V3_REVIEW_ROLES.some((role) => latestByRole.get(role) !== "pass")) {
          throw new Error("提前送审必须等待上一批四路专项审稿全部通过");
        }
        if (!inputs.some((item) => item.id === reviewAheadBatch!.id)) inputs.push(reviewAheadBatch);
      }
    }
    const revisionTarget = values.stage === "revision"
      ? inputs.find((item) => item.kind === "episode_batch")
      : undefined;
    if (revisionTarget) {
      for (const kind of V3_REVIEW_KINDS) {
        const report = this.database
          .listWritingArtifacts(projectId, kind, revisionTarget.scopeKey)
          .find((item) =>
            ["awaiting_human", "approved"].includes(item.status) &&
            this.database.writingArtifactInputIds(item.id).includes(revisionTarget.id),
          );
        if (report && !inputs.some((item) => item.id === report.id)) inputs.push(report);
      }
    }
    const revisionIssues = revisionTarget
      ? this.database.listWritingIssues(projectId, revisionTarget.id).filter((item) => ["open", "reopened"].includes(item.status))
      : [];
    if (values.stage === "revision" && revisionIssues.length === 0) {
      throw new Error("退修任务没有绑定任何开放问题，禁止无证据重新生成");
    }
    if (values.stage === "source_scope_scan" || values.stage === "source_index") {
      const novel = this.database.listSourceDocuments(projectId).find((item) => item.kind === "novel");
      if (!novel) throw new Error("请先导入原著 TXT");
    }
    if (values.stage === "script_calibration") {
      const scripts = this.database.listSourceDocuments(projectId).filter((item) => item.kind !== "novel");
      if (!scripts.length) throw new Error("请先导入参考剧本");
    }
    if (["story_kernel", "conflict_architecture", "season_architecture", "architecture_review", "adaptation_strategy", "unit_outline", "episode_outline", "episode_scene_plan", "five_episode_write"].includes(values.stage)) {
      const budget = this.applyBudget(projectId);
      if (budget.blocked) throw new Error(budget.reason || "时长预算未通过");
    }
    if (values.stage === "five_episode_write") {
      const match = scopeKey.match(/(?:ep|batch-?)(\d+)/i);
      const batchStart = match ? Number(match[1]) : config.frozenThroughEpisode + 1;
      const state = this.database.getEpisodeWritingState(projectId, batchStart);
      if (!state) throw new Error(`EP${batchStart} 缺少写作状态`);
      if (state.status === "locked" && !previewOnly) {
        this.database.upsertEpisodeWritingState(projectId, batchStart, { status: "queued" });
      }
      if (state?.status !== "locked" && values.previewOnly) throw new Error(`EP${batchStart} 已解锁，无需创建预览支线`);
    }
    const storyboardAutomationSettings = values.stage === "shot_breakdown"
      ? this.database.getStoryboardAutomationSettings(projectId)
      : null;
    const breakdownMode: ShotBreakdownMode | null = values.stage === "shot_breakdown"
      ? values.breakdownMode ?? storyboardAutomationSettings!.breakdownMode
      : null;
    const breakdownSeconds: 15 | 30 | null = breakdownMode === "30s" ? 30 : breakdownMode === "15s" ? 15 : null;
    const breakdownShotCountPolicy = breakdownMode === "30s"
      ? storyboardAutomationSettings?.shotCountPolicy ?? "adaptive"
      : "exactly-6-per-episode";
    const breakdownSkillName = breakdownMode === "30s"
      ? "seedance25-30s-shot-breakdown"
      : "xuebao-shot-breakdown";
    const directScriptBatch = values.stage === "shot_breakdown"
      ? inputs.find((item) => item.kind === "episode_batch")
      : undefined;
    const directScriptEpisodes = ((directScriptBatch?.metadata.episodeNumbers as number[] | undefined) ?? [])
      .map(Number)
      .filter(Number.isInteger)
      .sort((left, right) => left - right);
    const requestedShotCountTargets = [...(values.shotCountTargets ?? [])]
      .map((item) => ({ episode: Number(item.episode), shotCount: Number(item.shotCount) }))
      .sort((left, right) => left.episode - right.episode);
    if (requestedShotCountTargets.length) {
      if (values.stage !== "shot_breakdown" || breakdownMode !== "30s") {
        throw new Error("自定义 shot 条数只适用于 Seedance 2.5 的30秒拆镜");
      }
      if (!values.sourceBreakdownArtifactId) {
        throw new Error("调整 shot 条数必须绑定要重制的拆镜版本");
      }
      if (requestedShotCountTargets.some((item) => !Number.isInteger(item.episode) || !Number.isInteger(item.shotCount) || item.shotCount < 1)) {
        throw new Error("每集目标 shot 数必须是正整数");
      }
      if (
        breakdownShotCountPolicy === "fixed-3-4-dialogue-gated-fifth" &&
        requestedShotCountTargets.some((item) => item.shotCount < 3 || item.shotCount > 5)
      ) {
        throw new Error("当前30秒拆镜合同每集只能设置3–5条；通常使用3–4条，第5条仅用于逐字台词120秒内确实读不完的集数");
      }
      if (new Set(requestedShotCountTargets.map((item) => item.episode)).size !== requestedShotCountTargets.length) {
        throw new Error("同一集不能设置多个目标 shot 数");
      }
      if (requestedShotCountTargets.length !== directScriptEpisodes.length ||
          requestedShotCountTargets.some((item, index) => item.episode !== directScriptEpisodes[index])) {
        throw new Error("目标 shot 数必须逐集完整覆盖当前拆镜批次");
      }
      const undersizedTargets = breakdownShotCountPolicy === "fixed-3-4-dialogue-gated-fifth"
        ? []
        : requestedShotCountTargets.flatMap((item) => {
        const targetSeconds = this.database.getEpisodeWritingState(projectId, item.episode)?.targetDurationSec;
        const minimum = minimumShotCountForTargetSeconds(targetSeconds, 30);
        return item.shotCount < minimum
          ? [{ ...item, targetSeconds, minimum }]
          : [];
        });
      if (undersizedTargets.length) {
        throw new Error(
          `目标 shot 数装不下完整剧本：${undersizedTargets.map((item) =>
            `EP${String(item.episode).padStart(3, "0")}约${Math.round(item.targetSeconds ?? 0)}秒，30秒 shot 至少${item.minimum}条`,
          ).join("；")}。请增加条数或改用自适应重制，系统不会靠删台词、删动作或超速口播硬塞。`,
        );
      }
    }
    if (values.sourceBreakdownArtifactId) {
      const sourceBreakdown = this.database.getWritingArtifact(values.sourceBreakdownArtifactId);
      if (!sourceBreakdown || sourceBreakdown.projectId !== projectId || sourceBreakdown.kind !== "shot_breakdown") {
        throw new Error("要重制的拆镜版本不存在");
      }
      const sourceEpisodes = ((sourceBreakdown.metadata.episodeNumbers as number[] | undefined) ?? [])
        .map(Number)
        .filter(Number.isInteger)
        .sort((left, right) => left - right);
      if (sourceBreakdown.scopeKey !== scopeKey ||
          sourceEpisodes.length !== directScriptEpisodes.length ||
          sourceEpisodes.some((episode, index) => episode !== directScriptEpisodes[index])) {
        throw new Error("要重制的拆镜版本与当前剧本批次不一致");
      }
      const sourceMode = sourceBreakdown.metadata.breakdownMode as ShotBreakdownMode | undefined;
      if (sourceMode && sourceMode !== breakdownMode) {
        throw new Error("重制拆镜必须保持原来的15秒/30秒模式");
      }
    }
    const derivedStableKey = sha256(JSON.stringify({
      stage: values.stage,
      scopeKey,
      reviewProfile: values.reviewProfile ?? null,
      executor: values.executor ?? "codex",
      contractRevision: values.stage === "source_scope_scan" ? activeContractRevision : values.stage === "source_index" ? (isV4 ? activeContractRevision : "Graph-V2.2-cast-conflict-r1") : values.stage === "story_bible" ? (isV4 ? activeContractRevision : "Canon-V3-cast-r1") : ["story_kernel", "conflict_architecture", "season_architecture", "architecture_review", "adaptation_strategy", "unit_outline", "cross_unit_review", "episode_scene_plan", "single_episode_write", "five_episode_write", "adaptation_review", "revision"].includes(values.stage) ? activeContractRevision : null,
      inputs: inputs.map((item) => [item.id, item.checksum]),
      revisionIssueIds: revisionIssues.map((item) => item.id),
      previewOnly,
      reviewAhead: Boolean(values.reviewAhead),
      breakdownMode,
      breakdownShotCountPolicy,
      sourceBreakdownArtifactId: values.sourceBreakdownArtifactId ?? null,
      shotCountTargets: requestedShotCountTargets,
      remakeInstruction: values.remakeInstruction?.trim() || null,
      sourceFidelityMode: config.sourceFidelityMode,
      targetChaptersPerEpisode: config.targetChaptersPerEpisode,
      maxChaptersPerEpisode: config.maxChaptersPerEpisode,
    }));
    // One active review per immutable script batch and profile. Callers may use
    // friendly idempotency labels for other stages, but allowing them to fork a
    // second review task makes the UI, executor and DB disagree about which
    // report is authoritative. A rejected review is retried through retryRun.
    const explicitRetryKey = values.idempotencyKey?.includes(":retry:") === true;
    const stableKey = values.stage === "adaptation_review" && !explicitRetryKey
      ? derivedStableKey
      : values.idempotencyKey || derivedStableKey;
    if (["source_scope_scan", "source_index", "story_bible", "story_kernel", "conflict_architecture", "season_architecture", "architecture_review", "adaptation_strategy", "unit_outline", "cross_unit_review", "episode_outline", "episode_scene_plan", "five_episode_write"].includes(values.stage)) {
      this.database.failSupersededWritingRuns({
        projectId,
        stage: values.stage,
        scopeKey,
        currentIdempotencyKey: stableKey,
        reason: `已被新的${values.stage}合同或输入版本取代，禁止继续驱动创作`,
      });
    }
    const existing = this.database.findWritingRunByIdempotency(projectId, stableKey);
    if (existing) return existing;
    const token = randomUUID();
    const runId = randomUUID();
    const manifestId = `manifest-${randomUUID()}`;
    const callbackToken = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
    const runDir = join(root, "runs", token);
    const outputDir = join(runDir, "output");
    mkdirSync(outputDir, { recursive: true });
    const outputBase = outputBaseName(values.stage, scopeKey, values.reviewProfile);
    const outputPath = join(outputDir, `${outputBase}.json`);
    const markdownPath = join(outputDir, `${outputBase}.md`);
    const manifestPath = join(runDir, "manifest.json");
    const revisionOrderInput = revisionTarget ? join(runDir, "revision-order-input.json") : null;
    if (revisionOrderInput && revisionTarget) {
      writeFileSync(revisionOrderInput, JSON.stringify({
        schemaVersion: "1.0",
        sourceArtifactId: revisionTarget.id,
        issues: revisionIssues,
        instruction: "只修改问题证据所指向的集/场/台词；未被问题命中的内容必须保持，修订稿逐项声明 fixedIssueIds 和 changeLog。",
      }, null, 2), { flag: "wx" });
    }
    const expectedSchema = writingOutputSchema(values.stage);
    const selectedRoute = codexModelRoute(values.stage);
    const sourceDialogueFidelityPrompt = `原著台词是人物声音的第一证据。必须先逐字读取source.chapters声明范围内每一章和source.dialoguePacket的连续对话场、角色口吻档案及保留合同，再写台词。原著已有自然、有性格、能服务当前场面的句子时，优先逐字保留或轻改称谓/道具后使用；不得只提取信息结论，再另造几个字的同义电报句。精简只能删除与当前动作无关的重复说明，不能删掉人物的语气、玩笑、嘴硬、迟疑、反问和关系感。拆句只能发生在原句自然停顿、对手真实回应或可见动作打断处；禁止为凑回合把一句完整口语切碎。新增台词不是默认润色手段：只有原著在当前动作因果处确实没有可复用表达，且缺少该句会造成决定、关系、行动或信息衔接断裂时才允许新增一句；删掉后不改变人物下一步的解释画面、重复情绪、复述结论、陪聊和撑时长台词一律禁止。获准新增的台词仍须沿用voiceProfiles中的称呼、句式、反问、语气词和攻防习惯。若当前章连续对白不足，adjacentVoiceReference只可校准说话声音，严禁把相邻章节事件偷写进本集；禁止退回随机孤立台词。若当前事件是原创桥接、原著没有可直接复用的台词，也必须以同角色连续原话作为声音标尺，不得写成报告腔或统一短句腔。`;
    const chapterDensityPrompt = isV4
      ? `容量合同：不得按平均章数决定终点或分集。每个90秒单集必须由一个完整主导戏剧问题承载2–4场、5–8个因果节拍、一次局势转向、一次带价选择和结果型钩子；章数只作为证据坐标，不是配额。`
      : `章节密度合同：本项目采用${config.sourceFidelityMode === "close" ? "尽量贴原著" : config.sourceFidelityMode === "balanced" ? "原著与戏剧平衡" : "自由戏剧化"}模式，EP${String(config.frozenThroughEpisode + 1).padStart(2, "0")}–EP${config.seasonEpisodeCount}以约${config.targetChaptersPerEpisode}章原著对应1集为基准，但必须按剧情动态调整，禁止机械平均切章。单章已经完成团战、生死危机、终极反击或重大关系选择时，可用1章独立成集；常规强冲突段优先2章成集；环境、生存细节、内心和支线铺垫较多时可用3–4章完成铺垫—冲突—钩子。任何一集覆盖超过${config.maxChaptersPerEpisode}章或把5章以上合并进1集都直接阻断。EP${config.frozenThroughEpisode}及以前是冻结历史，不得为满足密度回写。EP${config.frozenThroughEpisode + 1}起每张Episode Card必须填写连续的sourceChapterStart/sourceChapterEnd、chapterDensityMode和chapterDensityReason；理由必须说明本集为何在这些章节上形成完整冲突与结尾钩子。调序、跨章合并或原创桥接仍须走既有structuralDecision合同，不得借密度规则偷改原著因果。`;
    const sourceFidelityPrompt = isV4
      ? `独立新季硬合同：唯一可用原著证据范围为第${config.sourceChapterStart}–${config.sourceChapterEnd}章；配置中的排除章段与priorSeasonPolicy=none对应的全部旧季资产严禁读取、引用或推断。后文章节明确重述过去事实时，只能引用当前批准范围内的重述原文。主线事件必须全部分配到集/场并保留原行动者、动机、行动与结果；低影响支线只有删除反事实通过、且不承载命运、伏笔、人物首次/退场或核心关系时才允许自动精选，并记录原文证据、删除反事实和去向。每个主要冲突弧持续${config.majorConflictArcMinEpisodes}–${config.majorConflictArcMaxEpisodes}集，必须有行动型对手和有效配角的连续行动线；五集只是生产批次，不是故事边界。每集固定${config.targetEpisodeSec}秒、2–4场、5–8个因果节拍、一次局势转向、一次带价选择和结果型钩子。成稿使用导演级动作颗粒：站位、移动、攻防、道具、视线、停顿、身体反应、他人反动作和可见结果必须落到正文，抽象心理一律动作化。`
      : `贴文优先硬合同：原著事件图是完整事实层，宏事件选优只决定篇幅，不能决定事件消失。真实剧情事件只允许preserve_full、compress_in_place、merge_same_ownership、approved_rewrite或approved_omit；任何功能迁移、换人完成、只保留结果或无批准改变命运都直接阻断。每一集都必须让张煜或沈酥月至少一人在当前时空有效出场并通过行动或选择改变剧情。`;
    const hybridWriterPrompt = `必须使用技能 sixreel-single-episode-writer 与 hit-short-drama-adaptation。当前Episode Card不能直接写正文，必须先逐项读取并执行已通过的episode_scene_plan；分场大纲已经绑定每场欲望、阻力、行动、反动作、状态变化、连续原文章段和台词来源。若分场只剩“寻找、制作、搬运、搭建并成功”，停止写稿并退回单元层，禁止靠补台词救结构。一集只允许一个主导戏剧问题，但允许2–4场；后一场必须由前一场的失败、反动作、选择或结果造成。每个场号只对应一个连续物理地点和单一内/外景状态；只要换地点或由内景切到外景（反之亦然），必须按顺序另起场号。严禁在一个场景标题中使用“地点A/地点B”、“地点A／地点B”、“日/内外”或“夜/内外”。内部执行动作骨架、完整会话链、表演与空间、三大密度、3-10-30-45/60节奏、黄金单集、信息差与预期、因果/情绪/台词/视觉四次手术；只输出用户模板格式的干净TXT和机器JSON。每集至少五个正文可定位的因果推进点，其中至少一次对手或现实反动作、一次新筹码、一次带价选择和一次不可逆状态改变。不得把对白字数、回合数、短句比例、动作块数量或估时当成创作目标。动作是因、台词是果；正常口语不得切成电报短句。每场写清空间、站位、动作、表情、神态、服装、道具状态和可见结果；客串首次出现补年龄感、体型、服装和辨识特征。血液最多轻微渗出一滴。只有张煜明确主动使用全真心法并因透支失力时，才允许出现一次脚软下跪；奔跑、紧张、普通受伤或战斗一律不得触发，也不得每集复用。三只永久动物伙伴固定为小肥、阿花、阿珍；白化骆驼等原著阶段动物可保留但不得升级成永久宠物。\n${sourceDialogueFidelityPrompt}`;
    const humanEditCalibrationPrompt = `若精准上下文含approvedHumanEditCalibration，必须先读learnedPrinciples、episodeEvidence、continuityCorrection和antiOverfit。这是用户手改后的项目级表达权威：学习删除假密度、保留原著完整人物声音、用身体动作表达关系、在真正高潮处停笔的判断，不得复制具体笑话、句式或错把已建立客串当首次出场重写外貌。当用户批准稿删掉了无因果过渡场时，不得为字数、估时或硬钩把它填回去。`;
    const v4StagePrompt: Partial<Record<WritingStage, string>> = {
      source_index: `正式事件图只允许覆盖已批准的第${config.sourceChapterStart}–${config.sourceChapterEnd}章。逐事件建立“原著章—人物—事件—处理方式—目标集—目标场”账本；主线零遗漏，只可原位压缩；支线删除必须有原文证据、删除反事实与删除台账。任何换人完成、只留结果、越界证据或未分配主线事件都必须阻断。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      story_bible: `从批准范围原文重新建立Canon，绝不读取priorSeasonPolicy=none排除的旧季档案。角色、关系、地点都用稳定ID；角色同时填写standardName与同值canonicalName，记录别名、首次/末次证据、欲望、恐惧、能力/信息边界、范围内原话样本、关系变化、活跃冲突弧、进退场和当前状态。地点同时填写standardName与同值canonicalName，记录别名、子空间和移动关系；aliasRegistry必须唯一。建立双坐标钩子账本与逐角色情感弧。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      adaptation_strategy: `制定第二季独立改编策略：贴文边界、主线全保留/支线选择门、冲突与兑现引擎、人物声音、可拍视觉与导演级动作规则。禁止跨季连续性推断。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      story_kernel: `基于批准范围与新Canon建立一句话故事核和四幕二十节拍情感架构；每个节拍写触发事件、压力选择、代价与可见新状态。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      conflict_architecture: `把完整宏事件组织成动态冲突弧。若精准上下文含architectureReview且verdict不是pass，必须逐项执行其requiredMinimumRevision与blockingIssues：重新建立弧—集—事件三向账本，逐事件核对actor/motive/action/result，不得用后续日常事件冒充前弧闭环，也不得把原著不同地点和人物线压成同一个对手行动。主要冲突严格3–5集，次级冲突1–2集；每弧持续有行动型对手和有效配角，逐集写对手目标、具体动作、造成的状态变化和下一动作；有效配角必须以独立欲望改变主角选择。closureProof必须是对手失去当前手段或争夺物发生可见改变。两位主角的主导权可以逐集轮换，但四幕都必须分别有可见选择与关系delta。写清双方欲望、反动作、转向、真实A/B选择、被放弃方案、即时损失、高潮结清与下一弧因果接力。五集仅是生产批次。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      season_architecture: `生成连续EP01–100整季骨架与20个五集生产批次映射。若精准上下文含architectureReview且verdict不是pass，当前任务是证据化返修：逐条执行其requiredRevisions，禁止复用被指出的事件调序、弧内复制转向/选择/情绪、倒置钩子、行动者错配、通用走位、无传递远端插播和伪闭环。每集必须有主导问题、2–4场、5–8个具体状态变化型因果节拍、该集独有的转向、该集独有的带价选择、结果钩子、情绪价值转向、对手行动、配角行动和原著事件ID。原著事件在各集各场严格按chapterStart/chapterEnd与eventId顺序推进；确需调序时逐项登记原状态、传递对象、戏剧收益和保护项。禁止100集统一三场六节拍等机械模板；场数和节拍数必须由该集完整冲突容量决定并呈合理变化。每场绑定Canon locationId/子空间，写具体起点—路径—终点、跨地触发、关键道具状态和场尾去向；一个场号不得跨物理地点。远端场必须由同一可见信息、物件、规则或人物行动接力，不能改变主角目标、筹码、关系或危险的远端插播应删除或原位压缩。activeCharacterIds不能冒充出场，至少一位主角必须以同集可见行动或选择改变结果；配角ID、姓名、动作正文和后果必须属于同一行动者。自然力不得冒充人物对手ID。每个短钩写下一集前段兑现坐标，长钩写提醒窗口、计划兑现和逾期规则；任何plannedPayoff坐标不得早于setup。危险结果只用后退、脱手、遮挡、尘土、环境与人物反应或最多一点血迹，禁止血泊、放血过程、血肉模糊与内脏。EP100先兑现EP99钩子，再以主角可见取舍、站位和资产新状态完成季终图像；正式婚姻仍开放。冲突弧可跨生产批次，禁止把五集强行当故事边界。字段必须直接包含dominantQuestion、字符串causalBeats、conflictArcIds和emotionalTurn。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      architecture_review: `作为独立反方审稿，检查100集连续性、主线覆盖、动态冲突闭环、对手/配角行动、双坐标钩子、人物情感弧、地点移动与制作可行性；任一真实遗漏或逾期关闭下游门。当前链允许带Codex provisional-chain-only证明的awaiting_human候选继续生成下一候选，因此不得仅因未获人工最终批准而判block；必须用产物正文和原文证据判断内容质量。只审不改，输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      unit_outline: `只展开当前五集生产批次，但按实际冲突弧组织。整季卡只提供路由候选，不是原文事实：必须逐段重读currentEpisodes对应的sourceChapters，逐场复核行动者、地点、先后和可见状态；若一个半章事件ID跨越两个物理地点或两条人物线，必须按原文段落边界拆成不同场，并在每场继续保留同一eventId证据，禁止把节目总部、主角营地、山坑或山顶的人物塞进同一地点。任何季卡中的地点、activeCharacters、turn、choice或hook与连续原文冲突时，以批准范围连续原文为准并在correctionLedger登记修正。输出1000–1800字故事和五张Episode Card；每卡必须有2–4场、5–8因果节拍、转向、带价选择、结果型hookId、情绪转向、对手/配角可追踪动作与原著事件ID。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      cross_unit_review: `独立检查当前接缝或三批阶段的因果、人物进退场、对手/配角连续行动、地点/道具/伤势移动、事件覆盖、钩子提醒/兑现和重复结构指纹；只审不改。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      episode_scene_plan: `生成单集2–4场分场，秒数严格合计90。必须再次逐段读取本集批准范围连续原文；Episode Card和整季场景只提供改编路由，若其行动者、物理地点、事件先后或道具状态与原文冲突，按原文纠正并写correctionLedger。一个半章事件跨人物线或地点时按原文切点拆场，绝不让远端人物无移动过程出现在主角地点。每场只能引用Canon地点ID，写情绪价值前后、站位、移动、攻防/反动作、道具操作、视线、停顿、身体反应和可见结果；后一场必须由前一场结果造成。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      single_episode_write: `${hybridWriterPrompt}\n第二季独立V4：只使用当前分场、批准范围原文章节、最新上一集和切片Canon。正文不显示机械秒数标签，但机器JSON场景秒数必须合计90；动作必须达到导演级颗粒。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      five_episode_write: `只编排五个隔离单集步骤并确定性组装；五集不是故事边界。每集使用各自已批准分场，后集只接前集最新校验和，组装后启动故事节奏、原著/连续性、制作事实、市场适配四路审稿。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      adaptation_review: `按manifest唯一profile读取五份真实TXT独立审稿。四路分别审故事节奏、原著/Canon连续性、制作事实、市场适配；核对90秒、2–4场、导演级动作、情绪转向、对手/配角行动、地点ID、双坐标钩子及下一集前段回应。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
      revision: `只按证据化问题返修命中集场，保持无问题内容与原著人物归属。重新通过90秒、动作、场景、情绪、冲突和钩子门禁。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`,
    };
    const breakdownRemakePrompt = values.stage === "shot_breakdown" && values.sourceBreakdownArtifactId
      ? `这是用户主动发起的重制拆镜，不得照抄旧拆镜。原剧本的全部台词、动作、打斗、击打、对打、情绪反应、场景转换、情节结果和先后顺序仍必须完整保留；只能在真实戏剧节拍、台词时长与不可拆动作边界上重新合并或拆分 shot。${requestedShotCountTargets.length
          ? `本次逐集目标条数是硬合同：${requestedShotCountTargets.map((item) => `EP${String(item.episode).padStart(3, "0")}=${item.shotCount}条`).join("，")}。不得自行增减；减少条数时合并相邻连续节拍，增加条数时只在动作状态、情绪反应、信息揭示或空间关系真正变化处切开，禁止删剧情、删台词、删关键动作或用无价值空镜凑数。`
          : "本次保持当前模式重新设计镜头节拍与表演，不得降低动作和情绪的视觉强度。"}${values.remakeInstruction?.trim() ? ` 用户补充要求：${values.remakeInstruction.trim()}` : ""}\n`
      : "";
    const shortDramaPacingPrompt = breakdownMode === "30s"
      ? `用户明确要求直接进事、不要拖沓铺垫：每条从第一个改变局面的动作、异常、决定、后果或带目的台词进入；禁止为场景展示单设空拍，禁止人物站定环顾、重复凝视、无因慢推、重复瞄准和为凑满30秒延长余波，必要环境信息必须与冲突动作或目的台词同步出现。任何连续完全没有台词的时段不得超过10秒，跨多个相邻时间区间累计计算；打斗、追逐、动物袭击、环境危险和复杂动作也不例外，必须在10秒内由原稿已有台词进入。原剧本每一句台词必须在各 shot【剧本】与30秒时间轴对白中按原顺序逐字完整出现，绝对禁止删除、遗漏、合并、改写、调序或拆碎；也禁止为满足无台词时长规则新增台词。节奏只能通过压缩动作、停顿、空镜和铺垫来加快。除此之外不得在技能外新增固定秒窗、固定动态区间数、固定物理镜头数或统一压力曲线；条数、段长、情绪节奏、动作读取和镜头边界全部服从 seedance25-30s-shot-breakdown 技能本身。\n`
      : "";
    const shotCountPolicyPrompt = breakdownShotCountPolicy === "fixed-3-4-dialogue-gated-fifth"
      ? `当前项目使用 fixed-3-4-dialogue-gated-fifth：每集必须优先收敛为3–4条30秒 shot，并先做相邻条双向合并审计；只有该集全部逐字台词按角色真实语气在前4条合计120秒内确实读不完，才允许使用第5条。动作、打斗、场面规模、分场、转场、反应、运镜、摄影变化、旧拆镜条数以及 episodeTargets 的旧估算时长都不得触发第5条，更不得输出6条或以上。不得删台词、加速口播或删关键动作来硬塞；对白可覆盖走位、持物、轻动作和听者反应。`
      : breakdownShotCountPolicy === "fixed-2-dialogue-gated-third"
        ? `若为 fixed-2-dialogue-gated-third，则每集默认2条，只有逐字台词按角色真实语气在60秒内确实说不完时才使用第3条，动作、打斗、场面规模、分场、转场、反应或摄影变化不得扩条。`
        : `若为 adaptive，则按技能的最少可行条数装箱法根据剧本决定，可使用4条或更多；manifest.parameters.episodeTargets 是完整剧本时长基线，每集 shot 数不得少于 targetSeconds÷30 向上取整。`;
    const directScriptBreakdownPrompt =
      `请完整读取并执行这个本地拆镜任务：${manifestPath}\n` +
      `这是“上传已完成剧本 → 拆镜提示词”的独立任务，不是网文改编、续写、审稿或新季规划任务。禁止使用 sixreel 系列改编技能，禁止读取原著、Canon、旧季产物或其他写作上下文。\n` +
      `唯一内容来源是 manifest.inputFiles 中 kind=episode_batch-script-text 的五份用户成稿。必须逐行保留原剧本的全部台词、动作、场景转换、情节结果与先后顺序；不得改写剧情、压缩成摘要、遗漏后半集，也不得添加原稿没有的剧情。每集拆镜必须覆盖该集从开头到结尾的完整正文。\n` +
      (breakdownMode === "30s"
        ? `必须使用 seedance25-30s-shot-breakdown 技能，完整读取 SKILL.md 及其全部必读引用。每条最长30秒，不得用一条30秒 shot 冒充整集。${shotCountPolicyPrompt}`
        : `必须使用 xuebao-shot-breakdown 技能，完整读取 SKILL.md 及其全部必读引用，每集严格输出6条约15秒 shot。`) +
      `\n${shortDramaPacingPrompt}${breakdownRemakePrompt}` +
      `对每份 TXT 反复运行技能自带校验器，必须清零所有错误后才算完成。\n` +
      `同时写入 manifest.expectedOutputs 声明的 JSON 和 Markdown。JSON 必须是标准封套，data 精确为：{ batchStart, batchEnd, breakdownMode, secondsPerShot, episodes: [{ episode, targetSeconds, shotCount, cleanTextPath }] }。episodes 必须连续覆盖五集，shotCount 必须等于对应 TXT 的真实 shot 数，cleanTextPath 必须使用 manifest 声明的绝对 TXT 路径。\n` +
      `任务开始、每完成一集及最终校验后，按 manifest.progress 更新进度。如本机回调暂时不可达，保留已校验文件交给本机服务自动回收，不得因此放弃内容校验。不得访问数据库。`;
    const basePrompt = directScriptRequest
      ? directScriptBreakdownPrompt
      :
      `请完整读取并执行这个本地写作任务：${manifestPath}\n` +
      `模型路由：${selectedRoute.model}，推理强度 ${selectedRoute.reasoningEffort}；原因：${selectedRoute.rationale}。若当前任务无法切换到该模型，仍须按 manifest 合同执行，不得改用 ChatGPT 或 OpenClaw 创作。\n` +
      `任务开始后立即使用manifest.progress回报running状态；完成素材读取、内容生成和校验时更新里程碑，避免执行器、数据库与界面状态失步。不得在日志中打印callback token。\n` +
      `${chapterDensityPrompt}\n` +
      `${sourceFidelityPrompt}\n` +
      (isV4 && values.stage !== "source_scope_scan"
        ? `${v4StagePrompt[values.stage] ?? `执行独立新季V4合同，输出contractRevision=${WRITING_CONTRACT_REVISION_V4}。`}\n`
        : values.stage === "source_scope_scan"
        ? `必须使用 sixreel-source-indexer 的证据抽取原则，但只做第${config.discoveryChapterStart}–${config.discoveryChapterEnd}章余文扫描，不生成正式事件图、不写剧情。逐章建立容量卡，聚类完整宏事件，按100集×${config.targetEpisodeSec}秒、每集2–4场/5–8因果节拍/转向/带价选择/结果钩子估算戏剧容量。给出保守、平衡、进取三个不同结束章候选，分别量化容量匹配、冲突闭环、人物弧闭环、未偿钩子风险、群像连续性和制作可行性；候选必须落在完整冲突闭环后。输出contractRevision=${WRITING_CONTRACT_REVISION_V4}，等待用户通过专用终点选择接口批准，禁止自行批准推荐项。\n`
        : values.stage === "five_episode_write"
        ? `必须使用技能 sixreel-batch-writing-coordinator。此任务只负责编排五个隔离单集步骤；每集必须先有当前V3 Episode Card绑定的episode_scene_plan，再写正文。后集只读取前一集最新自审通过候选校验和，不得读取其他旧稿。每集完成后调用对应episode callback；五集齐全后由服务端确定性组装episode_batch并自动启动故事节奏、原著台词连续性、制作合规、红果市场适配四路真实TXT审稿。协调器不得自行改主线、集纲、分场或正文。\n`
        : values.stage === "single_episode_write"
          ? `${hybridWriterPrompt}\n${humanEditCalibrationPrompt}\n`
        : values.stage === "story_kernel"
          ? `建立本项目唯一故事核与四幕二十节拍。完整读取原著宏事件、已批准正文和Canon；一句话必须按“主角以独特方法对抗反向力量，实现核心情感目标”写40–100字。二十个节拍每个120–260字，写清具体事件、主角行动、观众预期、情绪效果和原著事件来源，总量3000–5500字；主题、人物弧和阶段发动机必须从当前项目证据推导，不得写入项目外的固定剧情。输出contractRevision=toonflow-hybrid-v3。\n`
        : values.stage === "conflict_architecture"
          ? `把原著前220章拆成完整MacroEvent，再拆成双方不能同时实现欲望的ConflictArc与点燃、加压、转向/假胜、代价、高潮、结清、接力节拍。每个宏事件600–1500字并绑定连续原文证据；每个具体冲突必须声明small/major、至少两个原文事件及2–5条eventPayloads，逐条写人物行动、反动作、情绪效果和状态改变。重要冲突通常3–5集闭环且至少4个节拍，必须含转向与高潮；小冲突1–2集也必须有行动—反动作—结果，不得用一句任务摘要冒充冲突。宏事件跨单元时必须切换目标、对手、争夺物、筹码或代价。每个冲突结清结果必须直接点燃下一冲突，出现“随后、第二天、又去”但无状态驱动时拒绝。人物不得作为抽象“压力字段”出现：必须有原文依据、当前欲望、连续行动和对主线的可见后果。EP60唯一出口是湾鳄首领吞下毒肉；EP61只快速兑现毒发结果，再由湾鳄在低温环境生存的异常推导火山、温水洞、硫磺和藏宝箱。输出contractRevision=toonflow-hybrid-v3。\n`
        : values.stage === "episode_scene_plan"
          ? `生成一集600–1000字episode_scene_plan，不能写剧本正文。只读取当前Episode Card、当前冲突接力、对应完整原文章节与连续对话场、上一集最终正文和下一集唯一义务。设计2–4场，每场写欲望、反向行动、反击、信息和筹码变化、情绪变化、关键道具、不可逆状态以及下一因果；后一场必须由前一场结果造成。标明原著场景保留/改造/替换/删除/新增，并列8–15条优先保留台词，逐条标exact/light_edit/adapted/new_bridge；new_bridge必须解释删掉后会断裂的因果。若结构仍只是制作、搬运、搭建、寻找并成功，直接退回五集单元。输出contractRevision=toonflow-hybrid-v3。\n`
        : values.stage === "season_architecture"
          ? `必须使用新版技能 sixreel-season-architect。读取已批准story_kernel与conflict_architecture，生成EP01–100完整故事骨架5000–10000字；EP01–60只作为已演事实，EP61–100重新分配。必须包含全季核心矛盾、双主角内外弧、人物关系与命运、8–12个中程弧、13个五集单元骨架、三次期待重置、EP50/70/90/100高潮、五条曲线、原著宏事件去向和EP100结局。完整季故事骨架的每一个mediumArcs段都必须填写sourceChapterStart、sourceChapterEnd和sourceEventIds，明确显示本段根据原文第几章到第几章形成；缺少任一项、章节倒置或事件编号落在声明范围外都不得提交。五集单元不得再写成“一句话可讲完的任务”：每单元必须有500–1000字完整故事、一个主冲突、2–4条来自原文的次级反制/揭示/假胜/代价事件、至少一条跨两集的人物连续行动链、五条逐集递进和第五集结清接力。每集骨架都要写上集钩子兑现、本集目标、施压/反动作、新筹码或转向、情绪变化、不可逆状态改变和由结果造成的下集钩子；禁止只写“继续测试/运输/施工”。人物出现必须写原文依据、入场原因、自身欲望、连续动作、对主角选择造成的变化和退场/交接，不得作为无主动行动的“规则压力”突然冒出。每个单元第五集必须在可见高潮结清后，由其结果在同集末引出下一人物、物件、信息或危险，最迟下集前5秒兑现。EP61入口必须逐字服从EP60“湾鳄首领吞下毒肉”，并以其结果点燃火山温水洞线。人物关系与命运合计至少1600字；中程弧正文至少3600字；13个单元骨架的全部文本合计至少13000字；结局500–900字。本阶段仍不写40张详细Episode Cards，但必须给后续单元展开留下足够的原文事件、人物与情绪因果。输出contractRevision=toonflow-hybrid-v3。\n`
        : values.stage === "architecture_review"
          ? `你是与故事核、冲突架构、整季骨架作者完全隔离的骨架专项审稿人，只审不写、不得替作者补稿或替用户批准。必须重新读取事件图谱的原文证据、EP01–60批准正文与遗产账本、Canon、当前story_kernel、conflict_architecture和season_plan，不能相信作者自述或只核对JSON字段。逐项执行十二维反方审查：唯一故事核心；原著证据与完整宏事件；EP01–60连续性和未偿债；冲突双方/争夺物/代价/结清/接力；双主角外弧与内弧；反派配角主动行动及进退场；情绪曲线与三次期待重置；宏事件去向与删除反事实；单元入口出口因果；EP100回扣与季终改变；制作合规及能力代价；合同完整性。其中五集单元必须另做密度反证：如果一句话就能讲完五集、去掉次级事件后主线仍原样成立、五集只是同一制作/运输/测试任务的重复步骤、人物没有跨两集的主动行动、逐集没有不可逆状态与情绪价值变化、或第五集钩子没有让下一人物/事件已经开始行动，直接判major。每一维都必须引用具体原著章段、批准集数或当前产物字段作为证据。漂亮但无证据、字段齐全但平淡、缺少人的问题、重复求生任务、冲突靠随后/第二天硬接、已演人物或隐线消失，均不得pass。任一major或block问题都必须给ISS-ARCH编号、根因层级、下游风险、最小返修要求和必须保留内容，并关闭adaptationStrategyAllowed；不得用平均分掩盖硬伤。只有十二维全部通过、无未解决问题时才能pass。输出contractRevision=toonflow-hybrid-v3与reviewerIndependence=independent-red-team-no-authoring。\n`
        : values.stage === "adaptation_strategy"
          ? `必须使用技能 sixreel-adaptation-strategist。基于V3故事核、冲突架构、全季骨架、原著和EP01–60批准事实，制定1800–3200字人读项目总则。删除门只删除与双主角既无互动、又无因果作用的独立支线；正在逼近主角、瞄准其资产/关系或制造后续碰撞条件的配角线必须保留。每项真实调序、合并、改写或原创桥接写300–700字，说明原著章节与原事件、具体改法、为什么更精彩、不改的损失、人物内核保护、后续因果补缝；普通保留与简单删除不写伪理由。输出contractRevision=toonflow-hybrid-v3。\n`
        : values.stage === "unit_outline"
          ? `必须使用技能 sixreel-unit-outliner。只展开当前五集。读取当前MacroEvent、ConflictArc、上一冲突结清证据、下一冲突种子、全季骨架、策略、连续原文和Canon。输出1000–1800字完整单元故事和五张各420–700字Episode Cards。重要具体冲突在3–5集内出现高潮与结清；小冲突1–2集完成，不得凑五集；宏事件跨单元必须切换目标、对手、争夺物、筹码或代价。每次冲突结果直接点燃下一冲突。配角仅在原著有依据且与主角产生直接或因果作用时保留，不强制每单元凭空增加人类对手。每卡含2–4场因果链、情绪爆点、带价选择、不可逆结果和具体末钩。EP61前5秒兑现首领吞毒肉，随后由低温生存异常点燃火山、温水洞、硫磺、藏宝箱，不得再写五集湾鳄。输出contractRevision=toonflow-hybrid-v3。\n`
        : values.stage === "cross_unit_review"
          ? `必须使用技能 sixreel-cross-unit-supervisor。逐项检查上一单元结果是否导致下一单元入口，人物/地点/物资/伤势/能力/三宠/伏笔连续，原著事件是否重复或遗漏，对手是否无缘登退；再做重复指纹和每三个单元阶段监督。EP01–60批准TXT是不可改写历史边界。原著当前有人类对手、盟友、竞争者或信息规则角色时，必须检查其主动动作、必要铺垫和对双主角的实际后果；若碰撞需要的铺垫被删或只留陌生人突然出现的结果，判revise。原著自然冲突阶段不得为指标凭空制造陌生人类反派。发现相邻三集四项以上指纹相同，必须退回单元层重构。只提交问题和证据，不改作者稿。\n`
        : values.stage === "revision"
     ? `必须同时使用技能 sixreel-single-episode-writer 与 hit-short-drama-adaptation，完整读取两个 SKILL.md 及其必读引用；故事精彩度第一。三个用户提供的完整优秀剧本模板及其208集量化拆解，是格式、内容容量、场景动作、对白组织、冲突推进和结尾钩子的首要表达质量标尺；EP01–60批准正文只承担本项目已演人物、关系、事件与连续性事实。原著事件是素材而非不可移动的顺序表：守住批准的人物内核、戏剧功能、因果输出与Canon。只有集纲引用的 appliedAdaptationDecisionIds 才允许执行调序、合并、改写或原创桥接；逐项读取对应决策的原著基线、选中方案、人物保护和因果补缝，写入 adaptationExecutionAudit。无决策ID不得擅自改变结构，已有决策不得静默换方案；若批准集纲本身只是完成求生任务的平淡流程，必须退回决策层，不能由编剧私改。manifest 的 episodeTargets 是每集唯一时长标准，不得套用通用90秒篇幅，不得用自报estimatedSeconds或重复台词冒充时长。台词回合和字数只作容量提示，不得作为硬阻断或电报式拆句目标；OS、旁白、系统播报不计。回合下限禁止通过拆分同一人物的一句话满足；连续同一说话者台词若中间没有动作、对手反应或明确表演停顿，必须合并。写台词前先读取对应原文章段的角色原话，提取其称呼、用词、句式、反问、玩笑、回避和发火方式；再按三个优秀模板组织完整的意图—回应—反击链。原著决定人格声音，优秀模板决定剧本表达。正常完整口语句不得为追求短句而切碎。35字只作真人朗读提醒，45字以上重点检查讲解感、表演时长和自然分回合点。可读剧本不展示分场秒数；只在语气可能误读时写简短表演提示。完成后运行 hit-short-drama-adaptation 自带校验器。\n`
        : values.stage === "adaptation_review"
        ? `必须使用技能 sixreel-adaptation-review，并严格按manifest指定的唯一profile审五份真实TXT。story-rhythm审冲突是否清楚、场景是否因果相生、3秒钩子/10秒入戏/30秒冲突/45–60秒转向、角色主动选择和事件结清后是否立刻点燃下一冲突。source-continuity逐句对照连续原文章段、DialogueSourceEntry与Canon，检查人物声音、关系、命运、三宠、白化骆驼阶段身份和全真心法条件；原著自然长句被压成电报句或无理由新增同义废话均判major。production-facts审80–100秒正常提示、60–79或101–115秒人工重点、低于60或高于115阻断，以及空间、动作、神态、服装、道具、轻微血液和AI可拍性。market-adaptability执行七维100分：投流开局15、完播20、赛道10、合规15、AI制作10、追更15、生命周期15；总分75以上且完播/生命周期各70以上、合规无阻断才pass，任一维度低于70必须绑定集数、场次、逐字TXT证据和最小修改方案。每路报告1500–3500字，给出五集一句话评价、每集真实证据、严重度、根因层级、最小修改方案、必须保留内容和返修层级；不得复述机器JSON代替读正文。\n`
        : values.stage === "script_calibration"
          ? `必须使用技能 sixreel-existing-script-calibrator。EP01–35用于提取已演事实、人物成长、关系状态、反派隐线、项目内改编习惯和EP35交接；其中EP01–10的抓人方法仅作为本项目历史观察，不再是后续对白与剧本表达的首要标尺。后续表达质量统一服从用户提供的三部完整优秀剧本模板与208集量化拆解，人物声音服从原著对应章段原话。\n`
        : values.stage === "story_bible"
          ? `必须使用技能 sixreel-story-bible-builder。人物小传不得只有张煜和沈酥月：扫描完整原著后，分出核心对手、阶段对手、盟友型配角、竞争型配角、见证反应角色、信息/资源角色、EP01–60历史人物和仅原著删除人物。删除的是与双主角没有互动、删后主线不变的独立支线，不是删除全部配角。每个保留配角必须有自己的外部欲望、主动行动、与双主角的相互需求、具体互动、主线改变、删除反事实、反差/记忆点、台词指纹、冲突/爽点/笑点职责和本季进退场。不得把配角写成只递工具或只会崇拜主角的纸片人。\n`
        : false
          ? `必须使用技能 sixreel-season-architect。先实际读取事件图谱、校准、Canon与season-architecture-context中的完整宏事件、原著章段和台词样本；未引用这些内容或只从EP35顺延，禁止输出。规划对象固定为EP001–100、manifest当前全季预算${config.seasonTotalSec}秒，EP036–040只能桥接收束旧反派和隐线，五鹿不得升格为整季核心。本任务是完整原著改编，禁止使用面向原创项目的“创作点火”“反庸俗坟场”、全季三种抽象创意方向或首席追问；起点必须是原著事件因果、人物底盘、EP01–35改编事实和未偿还线索。只有单元确实需要调序、合并、改写或原创桥接时，才建立结构性改编决策；正常保留不写说明。输出4200–9000字完整整季骨架、至少1000字人话人物关系说明、连续覆盖EP001–100且时长合计${config.seasonTotalSec}秒的8–12个中程弧、20条以上原著完整事件去向、13个300–800字五集故事、每单元五条逐集核心事件/情绪爆点/结尾钩子，以及至少650字季终动作链。建立完整castSystem并标明主角、核心/阶段对手、有效配角、旧线退场和固定三宠。人物声音先抽取原著逐字台词DNA；剧本结构、场景容量、完整对话接力与口语攻防统一用三个用户优秀剧本模板校准，EP01–35只提供已演事实和关系状态。35字只作朗读提醒，45字以上重点复核。配角戏必须撞进双主角主线，每单元至少一个推进剧情的可拍笑点。\n`
        : values.stage === "episode_outline"
          ? `必须使用技能 sixreel-episode-outliner。原著事件只提供事实、人物内核与戏剧功能，不锁死顺序。只允许消费季规划 structuralAdaptations 中已批准的调序、合并、改写和原创桥接：在目标集填写相同 decisionId 的 appliedAdaptationDecisionIds 与 adaptationActions；正常保留不写理由，普通压缩和无关支线删除只走台账。禁止生成新的结构决策或用“增强冲突、提升节奏”替代具体执行节拍。每集必须写观众期待/误判、暂扣信息、每场价值转折、铺设—碰撞—兑现及反平淡审计；若概括后仍只是“主角成功完成X”，不得回填。\n`
        : values.stage === "source_index"
          ? `必须使用技能 sixreel-source-indexer，并按 Graph V2.2 执行。先扫描 manifest 配置的完整原著取材范围，不得只看后段、不得按章节平均抽样。第一层拆原子事件并保留逐字证据；第二层按同一目标、连续冲突和不可逆状态变化聚类成完整宏观事件目录；第三层按 manifest 的 macroEventSelectionCount（默认20）从完整目录评分选优。每个完整事件必须有起因、触发、主角目标、阻力、升级、选择、高潮、结果和后果，并明确主角相关性、剧情推进、爽点、情绪爆点、槽点与改编风险。另必须填写冲突系统：主角想要什么、谁/什么承载压力、人物对手的反向欲望、争夺对象、为什么双方不能同时赢、施压动作、主角选择、翻盘机会、谁给出可见反应和后续代价；没有具体冲突承载者、没有压制—误判—翻筹码—可见反应—代价的事件不能入选。配角不是一律删除：保留会阻碍主角、带价帮助、提供信息/资源筹码、迫使关系选择、承载伏笔回扣、放大打脸反应或形成动作喜剧的角色；只删除与双主角没有互动且删后主线不变的独立支线。互动不等于必须立刻同场：角色若正在逼近主角地点、瞄准主角资产/关系、改变主角以后会面对的规则或为一至两个单元内的碰撞制造必要状态，标causal并与兑现事件成链，禁止因暂未同场标unrelated。若后续入选事件依赖某条人类行动铺垫，铺垫事件必须一并保留或把功能迁入同一单元，不能只留陌生人突然出现的结果。11项评分共55分：44分以上优先核心，36–43保留，28–35只合并取功能，低于28原则删除；与主角无关、完整性不合格或无原文证据一票否决，重复功能还要扣重。时间相邻不等于因果：causalLinks 必须写清前因产生的状态、后果依赖的状态、驱动机制，并通过“删掉前因，后果是否仍会原样发生”的反事实检查。伏笔必须是具体物件、台词或动作，建立 seedInventory 引入—回扣索引；未回扣和机械降神发红色警告。tempoModel 必须按完整范围每10%建立外部动作强度，以及张煜、沈酥月各自的内部价值变化。JSON 保存完整机器图；Markdown 另写给非技术用户阅读的人类故事地图，直接展示完整事件卡，不得用事件ID或一句台词冒充事件。\n`
        : values.stage === "shot_breakdown"
      ? breakdownMode === "30s"
        ? `必须使用技能 seedance25-30s-shot-breakdown（Seedance 2.5 30秒拆镜），完整读取其 SKILL.md 与全部必读引用，并运行技能自带校验器。该技能是30秒拆镜内容规则的唯一真源；禁止复用、补充或推断引擎旧版条数、构图、镜头状态、人物动作、光影或输出规则。当前项目条数策略由 manifest.parameters.shotCountPolicy 指定；若 manifest.parameters.shotCountTargets 存在，已通过项目条数合同校验的用户逐集目标覆盖自动条数策略并且必须精确满足；否则${shotCountPolicyPrompt}JSON data 必须写 breakdownMode="30s"、secondsPerShot=30，并为每集写实际 shotCount。${shortDramaPacingPrompt}${breakdownRemakePrompt}每完成并校验一集 TXT，立即按 manifest.progress 的地址和凭证 PATCH 当前已完成集数、总集数与正在处理的集数；长步骤至少每5分钟回报一次心跳，最后再执行 callback。\n`
        : `必须使用技能 xuebao-shot-breakdown（15秒拆镜提示词），完整读取其 SKILL.md 与全部必读引用；每集严格输出6个约15秒的6.4拆镜段，并运行技能自带校验器；JSON data 必须写 breakdownMode="15s"、secondsPerShot=15，且每集 shotCount=6。每完成并校验一集 TXT，立即按 manifest.progress 的地址和凭证 PATCH 当前已完成集数、总集数与正在处理的集数；长步骤至少每5分钟回报一次心跳，最后再执行 callback。\n`
        : "") +
    (values.stage === "architecture_review" ? `本审稿必须同时绑定并审查前置adaptation_strategy；下游字段使用unitOutliningAllowed，忽略上方adaptationStrategyAllowed旧称。逐集填protagonistPresenceGaps，并填actorOwnershipViolations与unapprovedRewriteOrOmissionIds；任一非空不得pass。\n` : "") +
    `按 manifest 声明写 JSON、Markdown 及所需 TXT，校验后回填。不要访问数据库。`;
    const dramaticCapacityReviewPrompt = `必须区分机器容量和戏剧容量：估时、对白字数、动作字数与回合数只识别明显异常，不能作为故事通过证据。先从场号到集末逐行阅读完整主模板，再完全忽略作者稿自带的causalityAudit/stateChanges结论，直接从真实TXT独立还原每集的主导戏剧问题和场景因果链。每集至少定位五个正文证据点，证明欲望→反动作→新筹码→带价选择→不可逆变化成立；证据不足不得判pass。只有一个小任务、技术流程无反作用、靠长动作段冒充推进、或后一场不是前一场结果造成，至少判major；需要重新设计sceneChain时判blocking并明确退回单元集纲层。台词审稿必须把真实TXT逐句对照source.dialoguePacket：原著已有自然可用句却被压成几个字的同义摘要、删掉人物语气和关系感、或无理由改成统一短句腔，判major；连续两集重复出现则blocking。逐句执行删句反事实：新增句若不改变决定、关系、行动或信息，或只是在解释画面、重复情绪、复述结论、陪聊、撑时长，判major；能使用原著原句却另造同义句同样判major。不能用“更短、更口语”作为无证据改写原著台词的理由。`;
    const prompt = values.stage === "adaptation_review"
      ? `${basePrompt}\n${dramaticCapacityReviewPrompt}\n${humanEditCalibrationPrompt}`
      : basePrompt;
    const codexDeepLink =
      `codex://new?path=${encodeURIComponent(project.rootPath)}` +
      `&prompt=${encodeURIComponent(prompt)}`;
    const sourceInputs = this.database
      .listSourceDocuments(projectId)
      .filter((item) =>
        values.stage === "source_scope_scan" || values.stage === "source_index" || values.stage === "story_bible"
          ? item.kind === "novel"
          : values.stage === "script_calibration"
            ? item.kind !== "novel" && item.kind !== "runtime_scan"
            : false,
      )
      .map((item) => {
        let inputPath = item.snapshotPath;
        let inputChecksum = item.checksum;
        if (isV4 && item.kind === "novel") {
          const normalizedSource = decodeText(readFileSync(item.snapshotPath))
            .replace(/^\uFEFF/, "")
            .replace(/\r\n?/g, "\n");
          const chapters = parseNovelChapters(item.id, item.checksum, normalizedSource, 1, Number.MAX_SAFE_INTEGER);
          const authorizedStart = config.discoveryChapterStart;
          const authorizedEnd = values.stage === "source_scope_scan"
            ? config.discoveryChapterEnd
            : config.selectedSourceEnd;
          if (authorizedEnd === null) throw new Error("正式事件索引前必须批准取材结束章");
          const firstChapter = chapters.find((chapter) => chapter.chapterNumber === authorizedStart);
          const lastChapter = chapters.find((chapter) => chapter.chapterNumber === authorizedEnd);
          if (!firstChapter || !lastChapter) {
            throw new Error(`无法建立第${authorizedStart}–${authorizedEnd}章授权原著切片`);
          }
          const authorizedText = normalizedSource.slice(firstChapter.startOffset, lastChapter.endOffset);
          inputPath = join(runDir, `authorized-source-chapters-${authorizedStart}-${authorizedEnd}.txt`);
          writeFileSync(inputPath, authorizedText, { flag: "wx" });
          inputChecksum = sha256(authorizedText);
        }
        return {
          kind: item.kind === "novel" ? "source-novel" : item.kind,
          path: inputPath,
          sha256: inputChecksum,
          version: 1,
          sourceDocumentId: item.id,
          episodeNumber: typeof item.metadata.episodeNumber === "number" ? item.metadata.episodeNumber : null,
          episodeLabel: typeof item.metadata.episodeLabel === "string" ? item.metadata.episodeLabel : null,
        };
      });
    const compiledContextPath = this.compileTaskContext(
      projectId,
      values.stage,
      scopeKey,
      inputs,
      runDir,
      values.reviewProfile,
    ) ?? this.compileHybridPlanningContext(projectId, values.stage, scopeKey, inputs, runDir);
    const compactedKinds = new Set<WritingArtifactKind>(["event_graph", "calibration", "canon", "story_kernel", "conflict_architecture", "season_plan", "adaptation_strategy", "unit_outline", "episode_outline", "episode_scene_plan", "episode_batch"]);
    const artifactInputs = inputs
      .filter((item) =>
        !compiledContextPath ||
        !compactedKinds.has(item.kind) ||
        (values.stage === "unit_outline" && item.kind === "unit_outline" && item.scopeKey !== scopeKey),
      )
      .map((item) => ({
        kind: item.kind,
        path: item.path,
        sha256: item.checksum,
        version: item.version,
      }));
    const compiledContextInputs = compiledContextPath
      ? [{ kind: "compiled-writing-context", path: compiledContextPath, sha256: sha256(readFileSync(compiledContextPath)), version: 1 }]
      : [];
    const referenceTemplateInputs = ["season_architecture", "adaptation_strategy", "unit_outline", "episode_outline", "episode_scene_plan", "single_episode_write", "five_episode_write", "adaptation_review", "revision"].includes(values.stage)
      ? REFERENCE_SCRIPT_TEMPLATE_FILES
          .filter((path) => existsSync(path))
          .map((path) => ({ kind: "user-script-template-standard", path, sha256: sha256(readFileSync(path)), version: 1 }))
      : [];
    const artifactTextInputs = inputs.flatMap((item) =>
      ((item.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
        .filter((file): file is { path: string; sha256: string } => Boolean(file.path && file.sha256))
        .map((file) => ({
          kind: `${item.kind}-script-text`,
          path: file.path,
          sha256: file.sha256,
          version: item.version,
        })),
    );
    const revisionInputs = revisionOrderInput
      ? [{
          kind: "revision-order",
          path: revisionOrderInput,
          sha256: sha256(readFileSync(revisionOrderInput)),
          version: 1,
        }]
      : [];
    const batchStart = Number(scopeKey.match(/\d+/)?.[0] ?? config.frozenThroughEpisode + 1);
    const allEpisodeTargets = this.database
      .listEpisodeWritingStates(projectId)
      .filter((item) => values.stage === "shot_breakdown"
        ? directScriptEpisodes.includes(item.episodeNumber)
        : item.episodeNumber > config.frozenThroughEpisode);
    const scopeBoundStages: WritingStage[] = [
      "episode_scene_plan",
      "single_episode_write",
      "five_episode_write",
      "revision",
      "adaptation_review",
      "shot_breakdown",
    ];
    const episodeTargets = (scopeBoundStages.includes(values.stage)
      ? allEpisodeTargets.filter(
          (item) => item.episodeNumber >= batchStart && item.episodeNumber < batchStart + config.batchSize,
        )
      : allEpisodeTargets
    ).map((item) => ({ episode: item.episodeNumber, targetSeconds: item.targetDurationSec }));
    const outputEpisodeNumbers = values.stage === "shot_breakdown" && directScriptEpisodes.length
      ? directScriptEpisodes
      : Array.from({ length: config.batchSize }, (_, index) => batchStart + index);
    const textPaths =
      values.stage === "five_episode_write" || values.stage === "revision" || values.stage === "shot_breakdown"
        ? outputEpisodeNumbers.map((episode) =>
            join(outputDir, `EP${String(episode).padStart(3, "0")}.txt`),
          )
        : undefined;
    const artifactVersion = Math.max(
      0,
      ...this.database
        .listWritingArtifacts(
          projectId,
          outputArtifactKind(values.stage, values.reviewProfile),
          scopeKey,
        )
        .map((item) => item.version),
    ) + 1;
    const sharedManifestConfig = {
      totalEpisodes: config.seasonEpisodeCount,
      seasonDurationSeconds: this.budget(projectId).seasonTotalSec,
      sourceChapterStart: config.sourceChapterStart,
      sourceChapterEnd: values.stage === "source_scope_scan" ? config.discoveryChapterEnd : config.sourceChapterEnd,
      discoveryChapterStart: config.discoveryChapterStart,
      discoveryChapterEnd: config.discoveryChapterEnd,
      selectedSourceEnd: config.selectedSourceEnd,
      excludedChapterRanges: config.excludedChapterRanges,
      priorSeasonPolicy: config.priorSeasonPolicy,
      targetEpisodeSeconds: config.targetEpisodeSec,
      actionGranularity: config.actionGranularity,
      ensemblePolicy: config.ensemblePolicy,
      conflictArcEpisodeRange: [config.majorConflictArcMinEpisodes, config.majorConflictArcMaxEpisodes],
      sidePlotPolicy: config.sidePlotPolicy,
      contractRevision: activeContractRevision,
      expectedSourceChapterCount: 959,
      macroEventSelectionCount: 20,
      frozenEpisodeStart: 1,
      frozenEpisodeEnd: config.frozenThroughEpisode,
      batchSize: config.batchSize,
      reviewRoles: ["story-rhythm", "source-continuity", "production-facts", "market-adaptability"] as const,
      format: "hongguo-male-vertical-9x16",
      genreMode: "hard-survival-limited-mysticism",
      chapterDensityPolicy: {
        mode: "adaptive",
        sourceFidelityMode: config.sourceFidelityMode,
        targetChaptersPerEpisode: config.targetChaptersPerEpisode,
        minimumChaptersPerEpisode: 1,
        maximumChaptersPerEpisode: config.maxChaptersPerEpisode,
        climaxChaptersPerEpisode: 1,
        slowBuildRange: [3, 4] as const,
        forbidFiveOrMoreChaptersPerEpisode: true,
      },
      contentSafetyPolicy: ANIMATED_CONTENT_SAFETY_POLICY,
      ...(values.stage === "shot_breakdown" ? {
        breakdownMode,
        secondsPerShot: breakdownSeconds,
        shotCountPolicy: breakdownShotCountPolicy,
        ...(values.sourceBreakdownArtifactId ? {
          sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
          shotCountTargets: requestedShotCountTargets,
          remakeInstruction: values.remakeInstruction?.trim() || null,
        } : {}),
      } : {}),
    };
    const unitOutlineInput = inputs.find((item) => item.kind === "unit_outline");
    if (values.stage === "five_episode_write" && !unitOutlineInput) {
      throw new Error("V3五集写作缺少已批准单元集纲，不能生成分场与单集合同");
    }
    const exactNovelChaptersForWriting = values.stage === "five_episode_write"
      ? (() => {
          const novel = this.database.listSourceDocuments(projectId).find((item) => item.kind === "novel");
          if (!novel || !existsSync(novel.snapshotPath)) throw new Error("缺少不可变原著快照，不能生成原著台词上下文");
          if (sha256(readFileSync(novel.snapshotPath)) !== novel.checksum) throw new Error("不可变原著快照校验和不匹配");
          return parseNovelChapters(
            novel.id,
            novel.checksum,
            decodeText(readFileSync(novel.snapshotPath)),
            config.sourceChapterStart,
            config.sourceChapterEnd,
          );
        })()
      : [];
    const episodeStepSpecs = values.stage === "five_episode_write"
      ? episodeTargets.map((target, index) => {
          const episodeDir = join(runDir, "episodes", `EP${String(target.episode).padStart(3, "0")}`);
          mkdirSync(episodeDir, { recursive: true });
          const stepContextPath = join(episodeDir, "context.json");
          const batchContext = compiledContextPath
            ? JSON.parse(readFileSync(compiledContextPath, "utf8")) as Record<string, unknown>
            : {};
          const allEpisodes = Array.isArray(batchContext.episodes) ? batchContext.episodes as Array<Record<string, unknown>> : [];
          const episodeCard = allEpisodes.find((item) => Number(item.episode) === target.episode);
          if (!episodeCard) throw new Error(`EP${target.episode} 缺少V3单集卡，不能创建隔离写作步骤`);
          const chapterStart = Number(episodeCard.sourceChapterStart ?? (episodeCard.sourceChapterRange as { start?: number } | undefined)?.start ?? 1);
          const chapterEnd = Number(episodeCard.sourceChapterEnd ?? (episodeCard.sourceChapterRange as { end?: number } | undefined)?.end ?? chapterStart);
          const graph = (batchContext.graph ?? {}) as Record<string, unknown>;
          const currentEventIds = new Set((episodeCard.sourceEventIds as string[] | undefined) ?? []);
          const currentEvents = (Array.isArray(graph.events) ? graph.events as Array<Record<string, unknown>> : [])
            .filter((item) => currentEventIds.has(String(item.id)));
          const currentSpanIds = new Set(currentEvents.flatMap((item) => (item.sourceSpanIds as string[] | undefined) ?? []));
          const previousText = (Array.isArray(batchContext.immutableScriptInputs)
            ? batchContext.immutableScriptInputs as Array<{ path?: string; sha256?: string }>
            : []).find((item) => basename(item.path ?? "").includes(`EP${String(target.episode - 1).padStart(3, "0")}`)) ?? null;
          if (index === 0 && !(isV4 && target.episode === 1) && (!previousText?.path || !previousText.sha256 || !existsSync(previousText.path) ||
            sha256(readFileSync(previousText.path)) !== previousText.sha256)) {
            throw new Error(`EP${target.episode} 缺少上一批最终集的不可变TXT校验和，不能启动单集创作`);
          }
          const unitOutline = (batchContext.unitOutline ?? {}) as Record<string, unknown>;
          const unitCore = {
            unitId: unitOutline.unitId,
            unitStory: unitOutline.unitStory,
            storyCore: unitOutline.storyCore,
            coreConflict: unitOutline.coreConflict,
            emotionalHook: unitOutline.emotionalHook,
            protagonistDilemma: unitOutline.protagonistDilemma,
            opponent: unitOutline.opponent,
            supportingCharacters: unitOutline.supportingCharacters,
            escalatingPayoffs: unitOutline.escalatingPayoffs,
            fiveBeatSpine: unitOutline.fiveBeatSpine,
            entryState: unitOutline.entryState,
            exitState: unitOutline.exitState,
            nextUnitObligation: unitOutline.nextUnitObligation,
            structuralDecisions: unitOutline.structuralDecisions,
          };
          const currentSpans = (Array.isArray(graph.sourceSpans) ? graph.sourceSpans as Array<Record<string, unknown>> : [])
            .filter((span) => currentSpanIds.has(String(span.id)) || (
              Number(span.chapterNumber) >= chapterStart && Number(span.chapterNumber) <= chapterEnd
            ));
          const currentCharacters = ((episodeCard.speakingCharacters as string[] | undefined) ?? [])
            .filter((name) => typeof name === "string" && name.length > 0);
          const dialogueCharacters = [...new Set(isV4 ? currentCharacters : ["张煜", "沈酥月", ...currentCharacters])];
          const canonNames = new Set([
            ...dialogueCharacters,
            ...(isV4 ? [] : ["小肥", "阿花", "阿珍"]),
            ...currentEvents.flatMap((event) => {
              const participants = event.participants;
              return Array.isArray(participants) ? participants.map(String) : [];
            }),
          ]);
          const canonContainsCurrentEpisode = (value: unknown) => {
            const serialized = JSON.stringify(value);
            return [...canonNames].some((name) => serialized.includes(name));
          };
          const episodeText = JSON.stringify({ episodeCard, currentEvents });
          const textMentions = (value: unknown) => {
            const label = String(value ?? "").trim();
            return label.length > 0 && episodeText.includes(label);
          };
          const episodeRangeMentions = (value: unknown) => {
            const serialized = JSON.stringify(value);
            for (const match of serialized.matchAll(/EP(\d{1,3})(?:[–-](\d{1,3}))?/g)) {
              const rangeStart = Number(match[1]);
              const rangeEnd = Number(match[2] ?? match[1]);
              if (target.episode >= rangeStart && target.episode <= rangeEnd) return true;
            }
            return false;
          };
          const foreshadowingRelevant = (item: unknown) => {
            const record = (item && typeof item === "object") ? item as Record<string, unknown> : {};
            const id = String(record.id ?? "");
            if (textMentions(id) || episodeRangeMentions(item)) return true;
            if (id === "HT-PETS") return ["小肥", "阿花", "阿珍", "三宠", "宠物"].some((term) => episodeText.includes(term));
            if (id === "HT-HOME") return ["家", "营地", "归途", "守家"].some((term) => episodeText.includes(term));
            if (id === "HT-RAIN") return ["雨", "节目组", "无人机", "取证", "直播"].some((term) => episodeText.includes(term));
            if (id === "HT-MYSTIC") return ["全真", "心法", "腿软", "下跪", "能力"].some((term) => episodeText.includes(term));
            return false;
          };
          const batchCanon = (batchContext.canon ?? {}) as Record<string, unknown>;
          const episodeCanon = Object.fromEntries(
            Object.entries(batchCanon).map(([key, value]) => {
              if (!Array.isArray(value)) return [key, value];
              if (["characters", "fullNovelCharacterCanon", "relationships", "factions", "injuries"].includes(key)) {
                return [key, value.filter(canonContainsCurrentEpisode)];
              }
              if (key === "petCanon") {
                return [key, value.filter((item) => ["小肥", "阿花", "阿珍"].some((name) => JSON.stringify(item).includes(name)))];
              }
              if (key === "showRules") return [key, value];
              if (key === "foreshadowing") return [key, value.filter(foreshadowingRelevant)];
              if (key === "resources") return [key, value.filter((item) => {
                const record = item as Record<string, unknown>;
                const name = String(record?.name ?? "");
                return name === "固定三宠" || textMentions(name) || episodeRangeMentions(item);
              })];
              if (key === "abilities") return [key, value.filter((item) => String((item as Record<string, unknown>)?.name ?? "")
                .split(/[\/、|｜]/).map((term) => term.trim()).filter(Boolean).some(textMentions))];
              if (key === "locations") return [key, value.filter((item) => textMentions((item as Record<string, unknown>)?.name))];
              if (key === "repairObligations") return [key, value.filter((item) => episodeRangeMentions(item) || foreshadowingRelevant(item))];
              const relevantIds = new Set([...currentEventIds, ...currentSpanIds]);
              return [key, value.filter((item) => episodeRangeMentions(item) ||
                [...relevantIds].some((id) => JSON.stringify(item).includes(id)))];
            }),
          );
          const revisionBatch = inputs.find((item) => item.kind === "episode_batch" && item.contractRevision === activeContractRevision && item.scopeKey === scopeKey);
          const revisionText = revisionBatch
            ? ((revisionBatch.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
                .find((item) => basename(item.path ?? "").includes(`EP${String(target.episode).padStart(3, "0")}`)) ?? null
            : null;
          const revisionIssues = inputs
            .filter((item) => (V3_REVIEW_KINDS as readonly string[]).includes(item.kind))
            .flatMap((item) => {
              const review = JSON.parse(readFileSync(item.path, "utf8")) as { data?: { issues?: Array<Record<string, unknown>> } };
              return (review.data?.issues ?? []).filter((issue) => Number(issue.episode) === target.episode);
            });
          if (revisionBatch) {
            revisionIssues.push(...this.database.listWritingIssues(projectId, revisionBatch.id)
              .filter((issue) => ["open", "reopened"].includes(issue.status) && (issue.episodeNumber === null || issue.episodeNumber === target.episode))
              .map((issue) => ({
                issueId: issue.id, severity: issue.severity, episode: issue.episodeNumber,
                sceneRef: issue.sceneRef, evidence: issue.evidence, rule: issue.rule,
                recommendation: issue.proposedFix,
              })));
          }
          const deduplicatedRevisionIssues = [...new Map(revisionIssues.map((issue) => [
            String(issue.issueId ?? `${issue.evidence ?? ""}:${issue.rule ?? ""}`), issue,
          ])).values()];
          const currentSourceChapters = exactNovelChaptersForWriting
            .filter((chapter) => Number(chapter.chapterNumber) >= chapterStart && Number(chapter.chapterNumber) <= chapterEnd);
          if (!currentSourceChapters.length) {
            throw new Error(`EP${target.episode} 对应原文章节全文为空，不能启动单集创作`);
          }
          const sourceDialogue = buildSourceDialoguePacket(
            currentSourceChapters as unknown as Array<Record<string, unknown>>,
            dialogueCharacters,
            episodeCard,
          );
          const adjacentVoicePacket = sourceDialogue.selectedLines.length >= 4
            ? null
            : buildSourceDialoguePacket(
                exactNovelChaptersForWriting
                  .filter((chapter) => Number(chapter.chapterNumber) >= Math.max(1, chapterStart - 5) && Number(chapter.chapterNumber) <= Math.min(config.sourceChapterEnd, chapterEnd + 5)) as unknown as Array<Record<string, unknown>>,
                dialogueCharacters,
                episodeCard,
              );
          const scenePlanArtifact = inputs.find((item) => item.kind === "episode_scene_plan" &&
            ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(target.episode));
          if (!scenePlanArtifact || !existsSync(scenePlanArtifact.path) || sha256(readFileSync(scenePlanArtifact.path)) !== scenePlanArtifact.checksum) {
            throw new Error(`EP${target.episode} 缺少已校验V3分场大纲`);
          }
          const scenePlanEnvelope = JSON.parse(readFileSync(scenePlanArtifact.path, "utf8")) as { data?: Record<string, unknown> };
          const stepContext = {
            schemaVersion: activeContractRevision,
            episodeCard,
            episodeScenePlan: scenePlanEnvelope.data,
            episodeScenePlanArtifact: { artifactId: scenePlanArtifact.id, sha256: scenePlanArtifact.checksum },
            dramaticLoadAudit: auditEpisodeDramaticLoad(episodeCard),
            unitCore,
            source: {
              chapters: currentSourceChapters,
              events: currentEvents,
              spans: currentSpans,
              dialogueSamples: sourceDialogue.selectedLines,
              dialoguePacket: {
                ...sourceDialogue,
                adjacentVoiceReference: adjacentVoicePacket ? {
                  policy: "仅在当前章连续对白不足时补充相邻五章的人物声音；不得把相邻事件写进本集",
                  chapterRange: adjacentVoicePacket.exactChapterRange,
                  continuousScenes: adjacentVoicePacket.continuousScenes,
                  voiceProfiles: adjacentVoicePacket.voiceProfiles,
                } : null,
              },
            },
            previousEpisode: index === 0
              ? (isV4 && target.episode === 1 ? null : previousText)
              : { stepKey: `EP${String(target.episode - 1).padStart(3, "0")}`, requireLatestChecksum: true },
            nextEpisodeObligation: episodeCard.nextEpisodeObligation,
            canon: episodeCanon,
            revisionTarget: revisionText,
            revisionIssues: deduplicatedRevisionIssues,
            revisionMode: revisionBatch ? "evidence-bound-single-episode" : null,
            mustPreserveExactWhenNoIssues: Boolean(revisionBatch),
            referenceScriptBenchmark: {
              authority: (batchContext.referenceScriptStandard as Record<string, unknown> | undefined)?.authority,
              observedMedians: (batchContext.referenceScriptStandard as Record<string, unknown> | undefined)?.observedMedians,
              dialogueRule: (batchContext.referenceScriptStandard as Record<string, unknown> | undefined)?.dialogueRule,
              capacityRule: (batchContext.referenceScriptStandard as Record<string, unknown> | undefined)?.capacityRule,
            },
            approvedHumanEditCalibration: batchContext.approvedHumanEditCalibration ?? null,
            templateRetrieval: {
              count: 2,
              policy: "one-primary-full-episode-plus-one-secondary-full-episode-selected-by-dramatic-function",
              fullEpisodes: referenceTemplateFullEpisodes(episodeCard, 2),
            },
            forbiddenContext: ["全季全部集纲", "其他四集完整卡片", "EP01-10对白金标", "旧版本候选", "无关Canon"],
          };
          writeFileSync(stepContextPath, JSON.stringify(stepContext, null, 2), { flag: "wx" });
          const stepOutputDir = join(episodeDir, "output");
          mkdirSync(stepOutputDir, { recursive: true });
          const stepKey = `EP${String(target.episode).padStart(3, "0")}`;
          const stepManifestPath = join(episodeDir, "manifest.json");
          const stepManifest = {
            schemaVersion: "1.0",
            contractRevision: activeContractRevision,
            runId, manifestId, projectId: project.id, stepKey, episode: target.episode,
            stage: "episode-script",
            createdAt: new Date().toISOString(),
            outputDir: stepOutputDir,
            config: sharedManifestConfig,
            inputFiles: [{
              kind: "precise-episode-context",
              path: stepContextPath,
              sha256: sha256(readFileSync(stepContextPath)),
              version: 1,
            }],
            modelRoute: { model: "gpt-5.6-sol", reasoningEffort: "high" },
            context: { path: stepContextPath, sha256: sha256(readFileSync(stepContextPath)) },
            outputs: {
              jsonPath: join(stepOutputDir, `${stepKey}.json`),
              markdownPath: join(stepOutputDir, `${stepKey}.md`),
              textPath: join(outputDir, `${stepKey}.txt`),
            },
            expectedOutputs: [{
              kind: "episode-script",
              jsonPath: join(stepOutputDir, `${stepKey}.json`),
              markdownPath: join(stepOutputDir, `${stepKey}.md`),
              textPaths: [join(outputDir, `${stepKey}.txt`)],
            }],
            artifactVersion,
            unitOutline: {
              artifactId: unitOutlineInput!.id,
              sha256: unitOutlineInput!.checksum,
            },
            episodeScenePlan: {
              artifactId: scenePlanArtifact.id,
              sha256: scenePlanArtifact.checksum,
            },
            callback: {
              url: `http://127.0.0.1:${API_PORT}/api/writing/runs/${runId}/episodes/${target.episode}/callback`,
              runId,
              token: callbackToken,
              tokenHeader: "x-dramaflow-callback-token",
              requestBodyContract: {
                schemaVersion: "1.0",
                runId,
                manifestId,
                projectId: project.id,
                artifactType: "episode-script",
                artifactId: `${stepKey.toLowerCase()}-${runId}`,
                version: artifactVersion,
                status: "awaiting_human",
                jsonPath: join(stepOutputDir, `${stepKey}.json`),
                markdownPath: join(stepOutputDir, `${stepKey}.md`),
                textPath: join(outputDir, `${stepKey}.txt`),
                checksumFields: ["jsonSha256", "markdownSha256", "textSha256"],
              },
            },
            dependency: index === 0 ? null : {
              previousStepKey: `EP${String(target.episode - 1).padStart(3, "0")}`,
              previousTextPath: join(outputDir, `EP${String(target.episode - 1).padStart(3, "0")}.txt`),
              requireLatestTxtChecksum: true,
            },
            writerContract: `${hybridWriterPrompt}\n${humanEditCalibrationPrompt}`,
          };
          writeFileSync(stepManifestPath, JSON.stringify(stepManifest, null, 2), { flag: "wx" });
          return {
            stepKey, episode: target.episode, manifestPath: stepManifestPath,
            manifestSha256: sha256(readFileSync(stepManifestPath)),
            expectedOutputPath: stepManifest.outputs.jsonPath,
            textPath: stepManifest.outputs.textPath,
            inputChecksum: sha256(JSON.stringify({ context: stepManifest.context.sha256, unit: inputs.find((item) => item.kind === "unit_outline")?.checksum ?? null })),
          };
        })
      : [];
    const manifest = {
      schemaVersion: "1.0",
      contractRevision: directScriptRequest
        ? "direct-script-shot-breakdown-v1"
        : activeContractRevision,
      manifestId,
      projectId: project.id,
      stage: CONTRACT_STAGE[values.stage],
      createdAt: new Date().toISOString(),
      outputDir,
      callback: {
        url: `http://127.0.0.1:${API_PORT}/api/writing/runs/${runId}/callback`,
        runId,
        token: callbackToken,
        tokenHeader: "x-dramaflow-callback-token",
      },
      progress: {
        url: `http://127.0.0.1:${API_PORT}/api/writing/runs/${runId}/progress`,
        runId,
        token: callbackToken,
        tokenHeader: "x-dramaflow-callback-token",
        method: "PATCH",
        body: {
          current: 0,
          total: (textPaths?.length ?? 0) > 0 ? textPaths!.length : 4,
          message: (textPaths?.length ?? 0) > 0 ? "正在处理 EPxxx" : "正在读取写作输入",
        },
      },
      config: directScriptRequest
        ? {
            contractRevision: "direct-script-shot-breakdown-v1",
            batchSize: config.batchSize,
            breakdownMode,
            secondsPerShot: breakdownSeconds,
            shotCountPolicy: breakdownShotCountPolicy,
            ...(values.sourceBreakdownArtifactId ? {
              sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
              shotCountTargets: requestedShotCountTargets,
              remakeInstruction: values.remakeInstruction?.trim() || null,
            } : {}),
            sourceAuthority: "uploaded-episode-script-text-only",
            preserveScriptVerbatim: true,
          }
        : sharedManifestConfig,
      inputFiles: [...sourceInputs, ...compiledContextInputs, ...referenceTemplateInputs, ...artifactInputs, ...artifactTextInputs, ...revisionInputs],
      expectedOutputs: [
        {
          kind: contractArtifactType(values.stage),
          jsonPath: outputPath,
          markdownPath,
          ...(textPaths ? { textPaths } : {}),
        },
      ],
      parameters: directScriptRequest ? {
        scopeKey,
        artifactVersion,
        previewOnly: false,
        reviewAhead: false,
        codexModelRoute: selectedRoute,
        contextPolicy: "uploaded-script-only",
        inputArtifactIds: inputs.map((item) => item.id),
        skillName: breakdownSkillName,
        breakdownMode,
        secondsPerShot: breakdownSeconds,
        shotCountPolicy: breakdownShotCountPolicy,
        ...(breakdownMode === "30s" && breakdownShotCountPolicy === "fixed-3-4-dialogue-gated-fifth"
          ? {
              preferredShotsPerEpisode: [3, 4],
              fifthShotGate: "only-when-verbatim-dialogue-cannot-fit-120s-at-character-appropriate-pace",
              maximumShotsPerEpisode: 5,
              ignoreLegacyTargetDurationFloor: true,
              forbidFifthShotReasons: ["action", "fight", "scene-count", "scene-transition", "reaction", "camera-change", "legacy-target-seconds"],
            }
          : {}),
        ...(values.sourceBreakdownArtifactId ? {
          sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
          shotCountTargets: requestedShotCountTargets,
          remakeInstruction: values.remakeInstruction?.trim() || null,
        } : {}),
        preserveAllDialogueAndActions: true,
        completeEpisodeCoverageRequired: true,
        episodeTargets,
        stageRetryPolicy: {
          maxUnchangedAttempts: 2,
          onExhaustion: "diagnose-change-strategy-and-preflight",
          requiredDiagnosis: ["failurePattern", "rootCauseEvidence", "correctiveChange", "qualityInvariant", "preflightValidation"],
          forbidden: "third-run-with-same-scope-context-prompt-and-validator",
          allowedStrategyChanges: ["fix-validator-without-regeneration", "target-only-failed-issues", "change-model-route"],
          rootRunId: values.retryRootId ?? runId,
          attempt: values.retryAttempt ?? 0,
          strategyChange: values.retryStrategyChange ?? null,
        },
      } : {
        scopeKey,
        artifactVersion,
        ...(values.stage === "source_index"
          ? {
              macroEventSelectionCount: 20,
              graphContract: "2.2",
              chunkRetryPolicy: {
                maxUnchangedAttempts: 2,
                onExhaustion: "diagnose-and-change-strategy",
                requiredDiagnosis: ["failurePattern", "rootCauseEvidence", "correctiveChange", "qualityInvariant", "preflightValidation"],
                failureClasses: ["scope_overload", "contract_overload", "source_location", "semantic_fabrication", "schema_mapping", "runtime_tooling", "validator_false_positive"],
              },
            }
          : {}),
        previewOnly,
        reviewAhead: Boolean(values.reviewAhead),
        codexModelRoute: selectedRoute,
        contextPolicy: compiledContextPath ? "compiled-minimum-context" : "stage-authoritative-inputs",
        qualityBenchmarkPolicy: isV4
          ? {
              primaryReference: "approved-source-range-and-v4-project-contract",
              primaryDimensions: ["complete-conflict-capacity", "causal-beats", "costly-choice", "character-arc-closure", "ensemble-continuity", "hook-payoff", "production-feasibility"],
              continuityEpisodes: [],
              precedence: "facts-and-identities-follow-only-approved-v4-source-evidence; no-prior-season-context",
            }
          : {
              primaryReference: "user-supplied-complete-script-templates-208-episodes",
              primaryDimensions: ["script-format", "episode-capacity", "scene-action-density", "complete-dialogue-exchanges", "conflict-progression", "gratification-closure", "end-hook"],
              continuityEpisodes: [1, 35],
              precedence: "facts-follow-EP01-35-and-source-canon; expression-quality-follows-user-script-templates",
            },
        contentCapacityPolicy: isV4 ? {
          principle: "章节只是证据坐标，不是集数配额；容量由完整主导问题、2–4场、5–8因果节拍、局势转向、带价选择和结果型钩子共同决定。",
          source_scope_scan: "逐章容量卡覆盖发现范围；候选终点必须位于完整冲突闭环后，并分别量化容量、人物弧、钩子、群像与制作风险。",
          source_index: "批准连续范围内主线事件零遗漏；完整宏事件保留连续原文证据、行动者、动机、行动、结果与覆盖去向。",
          story_bible: "只从批准范围重新抽取稳定人物、关系、地点、信息边界、情感弧和双坐标钩子，不继承任何旧季实体。",
          season_architecture: "EP01–100完整骨架；主要冲突3–5集、次级冲突1–2集，五集仅作生产批次。",
          single_episode_write: "每集固定90秒、2–4场、5–8因果节拍，导演级动作颗粒；正文不显示机械秒数。",
        } : {
          principle: "字数用于防止空壳与后半程偷懒，不是灌水指标；所有内容必须由具体事件、人物欲望、反动作、选择、结果、因果交接或原文证据构成。",
          source_index: "原著原子事件每条120–260字；完整宏事件每个600–1500字，并保留连续原文证据",
          script_calibration: "EP01–60逐集交接、人物关系、反派隐线与改编账本；每集写清已演事实、状态和后续义务",
          story_bible: "主角每人500–900字；核心对手400–800字；配角250–500字；关系边180–350字",
          story_kernel: "一句话40–100字；四幕二十节拍每个120–260字，总量3000–5500字",
          conflict_architecture: "宏事件每个600–1500字；具体冲突写完整欲望、争夺物、3–5集寿命、结清证据和下一冲突点火",
          season_architecture: "EP01–100完整故事骨架5000–10000字；人物关系至少1600字；中程弧正文至少3600字；13个五集单元骨架全文至少13000字，每单元500–1000字完整故事并带次级事件、人物行动链、五集递进和结清接力；结局500–900字",
          adaptation_strategy: "项目总则1800–3200字；每项真实结构变化300–700字",
          unit_outline: "五集完整故事1000–1800字；每集集纲420–700字；五集集纲合计至少2100字",
          episode_scene_plan: "每集600–1000字；2–4场完整因果链；8–15条原著优先台词来源",
          architecture_review: "独立专项审稿至少覆盖12维；每个未通过项必须有双重证据、根因层级和最小返修要求",
          cross_unit_review: "单单元800–1800字；三单元阶段审计1800–4000字",
          single_episode_write: "90秒可表演正文建议650–1200字；以完整冲突、动作表演和可拍容量为准，不按台词回合凑数",
          adaptation_review: "每路五集审稿1500–3500字；逐集引用真实TXT；市场路完整七维评分",
        },
        qualityRubricRevision: WRITING_QUALITY_RUBRIC_REVISION,
        stageRetryPolicy: {
          maxUnchangedAttempts: 2,
          onExhaustion: "diagnose-change-strategy-and-preflight",
          requiredDiagnosis: ["failurePattern", "rootCauseEvidence", "excludedCauses", "correctiveChange", "qualityInvariant", "preflightValidation"],
          forbidden: "third-run-with-same-scope-context-prompt-and-validator",
          allowedStrategyChanges: ["shrink-scope", "split-fact-and-creative-phases", "add-deterministic-context", "change-model-route", "target-only-failed-issues", "fix-validator-without-regeneration"],
          rootRunId: values.retryRootId ?? runId,
          attempt: values.retryAttempt ?? 0,
          strategyChange: values.retryStrategyChange ?? null,
        },
        ...(values.stage === "revision" ? {
          revisionMicroBlockPolicy: {
            trigger: "every-evidence-bound-revision; mandatory-after-second-rejection",
            auditWindow: "issue evidence plus the nearest preceding instruction/action and following reaction/result/explanation",
            requiredChecks: [
              "action-result causal polarity is consistent",
              "character knowledge does not exceed Canon information boundary",
              "resource quantities still reconcile before and after the edit",
              "the next line does not restate the removed error in different words",
            ],
            forbidden: "isolated lexical replacement without rereading and validating the whole local causal block",
          },
        } : {}),
        inputArtifactIds: inputs.map((item) => item.id),
        ...(values.reviewProfile ? { profile: values.reviewProfile } : {}),
        ...(values.stage === "five_episode_write" || values.stage === "revision"
          ? {
              skillNames: ["sixreel-single-episode-writer", "hit-short-drama-adaptation"],
              durationPolicy: "episodeTargets-authoritative",
              dialogueDensityPolicy: "已废止按回合数、台词字数和短句比例指导创作。容量由一个主导戏剧问题、2–4场因果链、至少五个正文推进点、原著完整会话链与可拍表演共同形成；机器统计仅在成稿后提示明显异常，禁止据此删戏、拆句、凑句或缩写原著。",
              dramaticChangeIntervalSeconds: { min: 15, max: 20 },
              dramaticCapacityPolicy: "机器字数/回合/估时不等于剧情通过。90秒剧本围绕一个主导戏剧问题，必须有2–4场因果相连的戏、至少五个可在TXT定位的推进点、有效反动作、带价选择和不可逆状态变化。次级动作可以存在，但必须服务同一问题并由上一节拍造成；无关B线禁止。技术步骤只有触发质疑、失败、争夺、选择或代价才计入戏剧容量。",
              templateRetrievalPolicy: "逐行读取一集完整主模板和一集完整辅助模板，从首个场号读到集末。对齐完整单集的场景功能、欲望攻防、动作反应、局势变化、对话接力和兑现容量；禁止只看开头、结尾、零碎片段或量化摘要。",
              dialogueStylePolicy: "逐字读取Episode Card声明范围内全部原文章节、语义相关的连续原著对话场和角色口吻档案。原著已有自然可用台词时优先逐字保留或只轻改称谓/道具；精简只删当前场面不需要的重复说明，不得把完整口语概括成几个字的同义电报句。新增台词仅限原著缺少当前动作因果的必要桥接句，且必须改变决定、关系、行动或信息；删掉后不改变人物下一步的解释画面、重复情绪、复述结论、陪聊和撑时长台词禁止写。获准新增句仍须沿用原著称呼、句式、反问、玩笑、迟疑和发火方式，再以三个用户优秀模板的完整对话链、动作穿插和场面容量组织成稿。每场先写清意图—回应—反击/退让；下一句必须接住上一句的具体信息或态度，除非以可见动作故意打断。禁止电报式短句、无回应独白、集纲念白、报告腔和技术讲义。删掉人物标签后仍应辨认角色和当下目的。35字只作朗读提醒，45字以上重点检查讲解感、时长和自然分回合点。",
              visualOpeningPolicy: "特殊镜头只用于开场钩子、爽点、情绪爆发和秘密揭示；按场景功能选择景别，不强制每场特写开头",
              endingDesignPolicy: "禁止论点化：结尾必须是具体动作/画面，严禁角色说道理或主题，结尾必须带代价或错位，第五集给出封闭式（实质解决+不可逆代价）和悬置式（张力无解瞬间）两种走向",
              foreshadowingPolicy: "伏笔物理化：所有钩子必须是具体物件/动作/台词（能被摄影机拍到），禁止抽象情感钩",
              avDesignPolicy: "视听设计每集必填：标题后标注调性/光影/声音三维度",
              depsychologizePolicy: "去心理化：严禁'我觉得''他想''感到''意识到''回忆起'等心理描写，所有情感通过可见动作表达",
              scriptWorkflow: "三阶段流水线——Stage1按批准集纲与原文建立可拍动作骨架→Stage2参考优秀模板写完整会话接力（原著句法、当场意图、真实回应、动作打断），禁止电报式拆句→Stage3逐场朗读并审查人物声音、信息接力、冲突变化、视听与结尾钩子",
              creativePriorityPolicy: "故事精彩度第一。人物核心、人物命运护栏、Canon与批准的戏剧功能必须守住。只执行集纲 appliedAdaptationDecisionIds 已批准的调序、合并、改写或原创桥接，并在成稿审计中证明兑现；正常保留不写说明，禁止编剧私自新增结构变化。技术成功本身不是爽点，必须有压制—误判—翻筹码—可见反应—代价。",
              violenceSafetyPolicy: ANIMATED_CONTENT_SAFETY_POLICY,
              abilityCostPolicy: "只有张煜在正文中明确主动使用全真心法并因透支失力后，才允许脚软下跪；普通奔跑、紧张、伤势或战斗禁止触发。不得吐血、喷血、无代价昏迷，也不得每集重复。",
              scriptPresentationFormat: {
                showSceneTimings: false,
                dialogueFormat: "人物（可表演情绪/语气）：台词",
                performanceCueRequiredOnEveryLine: false,
              },
            }
          : {}),
        ...(values.stage === "adaptation_review"
          ? {
              skillNames: ["sixreel-adaptation-review", "hit-short-drama-adaptation"],
              reviewActualScriptText: true,
              reviewEvidenceContract: "reviewedTextFiles必须是5个对象；evidence必须为TXT中连续逐字原文且<=160字符；evidenceSha256=SHA256(该evidence字符串UTF-8)，不是TXT文件SHA；source-continuity决策核验必须完整填写episodes/verdict/scriptEvidence/issueId。",
              creativeQualityPolicy: "剧情精彩度优先。直接审查成稿中的人物欲望碰撞、主角两难与选择代价、铺设—升级—翻盘—兑现、五集因果衔接和结尾钩子是否成立；必须引用具体集、场、动作或台词作为证据。不得要求面向原创项目的创作点火、反庸俗坟场、全局三种创意方向、已选创意或首席追问。只有成稿实际执行了已批准的结构性调序、合并、改写或原创桥接时，才核验对应 decisionId 的具体戏剧收益与连续性代价；正常保留、普通压缩和无关支线删除不因此退稿。",
              dramaticCapacityPolicy: "对白字数、动作字数、回合和估时不得作为故事通过证据。忽略作者稿自带的因果审计结论，逐集从真实TXT独立还原主导戏剧问题与2–4场因果链；至少提交五个正文证据点，证明反动作、新筹码、带价选择和不可逆变化。无法重建时不得pass，sceneChain本身错误则退回单元层。",
              dialogueStylePolicy: "逐一读取五集TXT、Episode Card声明范围内全部原文章节、连续原著对话场和角色口吻档案，并以三个用户优秀剧本模板校准场面表达。逐句核对原著台词复用质量：原著已有自然可用句却被缩成同义电报句、人物语气/玩笑/关系感被删、或新增台词与角色原话句式明显不一致，必须退修。新增句还要做删句反事实：删除后若不改变决定、关系、行动或信息，或只是解释画面、重复情绪、复述结论、陪聊、撑时长，必须退修；能用原著原句却另造同义句同样退修。逐场核对意图—回应—反击/退让链：下一句是否接住上一句的具体问题、指责、试探或信息；有意回避必须产生对方追问或动作后果。同一人物连续短句没有动作/反应视为凑回合拆句。检查书面腔、集纲念白、技术讲义、无回应独白与角色同声；正常完整口语句不得因不够短而退修。",
              violenceSafetyPolicy: ANIMATED_CONTENT_SAFETY_POLICY,
              abilityCostPolicy: "审查脚软下跪前是否有明确主动使用全真心法及透支因果；无心法触发、普通疲劳误触发、连续重复或吐血喷血均阻断。",
              scriptPresentationFormat: {
                showSceneTimings: false,
                dialogueFormat: "人物（可表演情绪/语气）：台词",
                performanceCueRequiredOnEveryLine: false,
              },
            }
          : {}),
        ...(values.stage === "shot_breakdown" ? {
          skillName: breakdownSkillName,
          breakdownMode,
          secondsPerShot: breakdownSeconds,
          ...(values.sourceBreakdownArtifactId ? {
            sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
            shotCountTargets: requestedShotCountTargets,
            remakeInstruction: values.remakeInstruction?.trim() || null,
          } : {}),
          ...(breakdownMode === "15s"
            ? { shotsPerEpisode: 6, shotCountPolicy: "exactly-6-per-episode" }
            : {
                shotCountPolicy: breakdownShotCountPolicy,
                ...(breakdownShotCountPolicy === "fixed-2-dialogue-gated-third"
                  ? {
                      defaultShotsPerEpisode: 2,
                      thirdShotGate: "only-when-verbatim-dialogue-cannot-fit-60s-at-character-appropriate-pace",
                      forbidExpansionReasons: ["action", "fight", "scene-count", "scene-transition", "reaction", "camera-change"],
                    }
                  : breakdownShotCountPolicy === "fixed-3-4-dialogue-gated-fifth"
                    ? {
                        preferredShotsPerEpisode: [3, 4],
                        fifthShotGate: "only-when-verbatim-dialogue-cannot-fit-120s-at-character-appropriate-pace",
                        maximumShotsPerEpisode: 5,
                        ignoreLegacyTargetDurationFloor: true,
                        forbidFifthShotReasons: ["action", "fight", "scene-count", "scene-transition", "reaction", "camera-change", "legacy-target-seconds"],
                      }
                  : {
                      shotCountDecision: "adaptive-minimum-viable-count-from-script-performance-and-indivisible-boundaries",
                      fourthShotAllowed: true,
                    }),
              }),
          violenceSafetyPolicy: ANIMATED_CONTENT_SAFETY_POLICY,
        } : {}),
        sourceAdaptationPolicy: isV4
          ? "只使用当前独立季批准范围内原文证据。主线完整保留或原位压缩；低影响支线只有删除反事实通过、且不承载人物命运、首次/末次登场、核心关系或伏笔时才能精选，并保留删除台账。禁止读取、引用或推断旧季内容。"
          : "故事精彩度第一；用户明确决定最高。EP01–60批准正文决定已演事实和当前状态；完整原著决定人物底盘、行为逻辑、关系、声音和命运；三部优秀模板决定表达容量。只删除与双主角既无互动、又无因果作用的独立支线。正常保留不生成理由；只有真正调序、合并、改写或原创桥接才记录结构决定和收益代价。",
        castAndConflictPolicy: isV4
          ? "人物身份和关系全部从批准范围重新抽取。每个3–5集主要冲突弧持续拥有行动型对手与有效配角；记录人物进退场、反动作、信息边界、带价选择、结清证据和下一冲突点火。"
          : "人物层级覆盖双主角、原著核心/阶段对手和有效配角。每个具体冲突写清不能同时实现的欲望、争夺对象、反动作、筹码、选择、结清证据和下一冲突点火。原著有人类压力必须保留；自然冲突阶段不得为指标凭空制造陌生反派。",
        canonicalEntities: directScriptBatch?.metadata.directScriptImport === true
          ? { characters: [], locations: [], props: [], aliases: {}, authority: "extract-from-uploaded-script" }
          : isV4
          ? { characters: [], locations: [], props: [], aliases: {} }
          : this.canonicalEntityRegistry(projectId),
        entityNamingPolicy: directScriptBatch?.metadata.directScriptImport === true
          ? "人物、场景和道具名称只能从当前上传剧本逐字提取并保持一致；禁止虚构 Canon 名称、@素材标记或同物多名。"
          : isV4
          ? "扫描阶段不得预置人物、地点、道具或别名；批准终点后由范围内证据生成稳定ID与标准名，后续只引用新V4 Canon。"
          : "人物、场景、道具必须使用 canonicalEntities 标准名称；禁止@素材标记和同物多名。台词中角色标准名称后必须用全角括号标注当句可表演的情绪或语气，括号不属于角色名。新实体须先在集纲/Canon登记，后续剧本、拆镜、故事板和资产库复用同一名称。",
        episodeTargets,
      },
      ...(episodeStepSpecs.length ? {
        orchestration: {
          mode: "sequential-isolated-single-episode",
          coordinatorSkill: "sixreel-batch-writing-coordinator",
          episodeWriterSkill: "sixreel-single-episode-writer",
          deterministicAssembly: true,
          steps: episodeStepSpecs,
        },
      } : {}),
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { flag: "wx" });
    const manifestSha256 = sha256(readFileSync(manifestPath));
    const createdRun = this.database.createWritingRun({
      id: runId,
      projectId,
      stage: values.stage,
      scopeKey,
      manifestPath,
      expectedOutputPath: outputPath,
      expectedSchema: {
        ...expectedSchema,
        manifestSha256,
        executor: values.executor ?? "codex",
        ...(values.stage === "shot_breakdown" ? {
          breakdownMode,
          secondsPerShot: breakdownSeconds,
          shotCountPolicy: breakdownShotCountPolicy,
          ...(values.sourceBreakdownArtifactId ? {
            sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
            shotCountTargets: requestedShotCountTargets,
          } : {}),
        } : {}),
      },
      contractRevision: directScriptRequest
        ? "direct-script-shot-breakdown-v1"
        : isV4 || ["story_kernel", "conflict_architecture", "season_architecture", "architecture_review", "adaptation_strategy", "unit_outline", "cross_unit_review", "episode_scene_plan", "single_episode_write", "five_episode_write", "adaptation_review", "revision"].includes(values.stage)
        ? activeContractRevision
        : "legacy-v1",
      manifestId,
      callbackTokenHash: sha256(callbackToken),
      codexDeepLink,
      idempotencyKey: stableKey,
    });
    for (const step of episodeStepSpecs) {
      this.database.upsertWritingRunStep({
        runId: createdRun.id,
        stepKey: step.stepKey,
        episodeNumber: step.episode,
        manifestPath: step.manifestPath,
        expectedOutputPath: step.expectedOutputPath,
        inputChecksum: step.inputChecksum,
      });
    }
    return createdRun;
  }

  updateRunProgress(
    runId: string,
    values: { current: number; total: number; message?: string },
    callbackToken: string,
  ) {
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    if (!callbackToken || !this.database.writingRunCallbackMatches(runId, sha256(callbackToken))) {
      throw new Error("进度回报凭证无效");
    }
    if (run.status === "failed") throw new Error("已失败或被替代的任务不能恢复进度；请启动正式重试任务");
    const progressEnabledStages: WritingStage[] = [
      "source_scope_scan",
      "story_kernel",
      "conflict_architecture",
      "season_architecture",
      "architecture_review",
      "adaptation_strategy",
      "unit_outline",
      "cross_unit_review",
      "episode_scene_plan",
      "single_episode_write",
      "five_episode_write",
      "adaptation_review",
      "revision",
      "shot_breakdown",
    ];
    if (!progressEnabledStages.includes(run.stage)) throw new Error("当前任务不支持进度回报");
    if (run.outputArtifactId) return run;
    if (values.current > values.total) throw new Error("已完成集数不能大于总集数");
    return this.database.updateWritingRun(runId, {
      status: "running",
      progressCurrent: values.current,
      progressTotal: values.total,
      progressMessage: values.message?.trim() || `已完成 ${values.current}/${values.total} 个步骤`,
      heartbeatAt: new Date().toISOString(),
      errorMessage: null,
    });
  }

  getRunOrchestration(runId: string) {
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    const runManifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as { parameters?: { stageRetryPolicy?: { rootRunId?: string } } };
    const rootRunId = runManifest.parameters?.stageRetryPolicy?.rootRunId ?? run.id;
    const latestDiagnosis = this.database
      .listWritingArtifacts(run.projectId, "root_cause_diagnosis", run.scopeKey)
      .find((artifact) => artifact.contractRevision === run.contractRevision && artifact.status === "approved" && artifact.metadata.rootRunId === rootRunId) ?? null;
    return {
      run,
      contractRevision: run.contractRevision,
      steps: this.database.listWritingRunSteps(runId),
      nextStep: this.database.listWritingRunSteps(runId).find((step) => step.status !== "completed") ?? null,
      retryGuidance: latestDiagnosis ? {
        artifactId: latestDiagnosis.id,
        path: latestDiagnosis.path,
        checksum: latestDiagnosis.checksum,
        diagnosis: JSON.parse(readFileSync(latestDiagnosis.path, "utf8")),
      } : null,
    };
  }

  outlineCatalog(projectId: string) {
    this.context(projectId);
    const expectedUnits = Array.from({ length: 8 }, (_, index) => ({
      unitId: `U${String(index + 6).padStart(2, "0")}`,
      batchStart: 61 + index * 5,
      batchEnd: 65 + index * 5,
    }));
    const approvedByUnit = new Map<string, WritingArtifact>();
    for (const artifact of this.database.listWritingArtifacts(projectId, "unit_outline")) {
      if (artifact.contractRevision !== WRITING_CONTRACT_REVISION || artifact.status !== "approved") continue;
      if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
        throw new Error(`已批准单元 ${artifact.scopeKey} 缺失或校验和不匹配`);
      }
      const parsed = JSON.parse(readFileSync(artifact.path, "utf8"));
      const output = validateWritingOutput("unit_outline", parsed);
      const data = output.data as { unitId: string; batchStart: number; batchEnd: number };
      if (!approvedByUnit.has(data.unitId)) approvedByUnit.set(data.unitId, artifact);
    }
    const units = expectedUnits.flatMap((expected) => {
      const artifact = approvedByUnit.get(expected.unitId);
      if (!artifact) return [];
      const data = validateWritingOutput("unit_outline", JSON.parse(readFileSync(artifact.path, "utf8"))).data as Record<string, unknown>;
      if (Number(data.batchStart) !== expected.batchStart || Number(data.batchEnd) !== expected.batchEnd) return [];
      return [{
          artifactId: artifact.id,
          checksum: artifact.checksum,
          unitId: data.unitId, batchStart: data.batchStart, batchEnd: data.batchEnd,
          storyCore: data.storyCore, coreConflict: data.coreConflict, emotionalHook: data.emotionalHook,
          unitStory: data.unitStory, entryState: data.entryState, exitState: data.exitState,
          nextUnitObligation: data.nextUnitObligation,
          episodes: (data.episodes as Array<Record<string, unknown>>).map((episode) => ({
            episode: episode.episode, outline: episode.outline, coreEvent: episode.coreEvent,
            emotionalExplosion: episode.emotionalExplosion, endingHook: episode.endingHook,
          })),
      }];
    });
    const supervisedUnitIds = new Set<string>();
    for (const artifact of this.database.listWritingArtifacts(projectId, "cross_unit_review")) {
      if (artifact.contractRevision !== WRITING_CONTRACT_REVISION || artifact.status !== "approved") continue;
      if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
        throw new Error(`已批准监督报告 ${artifact.scopeKey} 缺失或校验和不匹配`);
      }
      const output = validateWritingOutput("cross_unit_review", JSON.parse(readFileSync(artifact.path, "utf8")));
      const data = output.data as { reviewedUnitIds: string[]; verdict: string };
      const inputIds = new Set(this.database.writingArtifactInputIds(artifact.id));
      const evidenceBound = data.reviewedUnitIds.every((unitId) => {
        const current = approvedByUnit.get(unitId);
        return Boolean(current && inputIds.has(current.id));
      });
      if (data.verdict === "pass" && evidenceBound) data.reviewedUnitIds.forEach((unitId) => supervisedUnitIds.add(unitId));
    }
    // A mid-season architecture cutover must not force already approved
    // scripts back through outline generation. When a unit has no current
    // outline, an exact approved five-episode batch is its immutable history
    // boundary. Future/unwritten units still require both a current outline
    // and evidence-bound cross-unit supervision.
    const historicalApprovedUnits = expectedUnits.flatMap((expected) => {
      if (approvedByUnit.has(expected.unitId)) return [];
      const expectedEpisodes = Array.from(
        { length: expected.batchEnd - expected.batchStart + 1 },
        (_, index) => expected.batchStart + index,
      );
      const batch = this.database.listWritingArtifacts(projectId, "episode_batch")
        .find((artifact) => artifact.contractRevision === WRITING_CONTRACT_REVISION &&
          artifact.status === "approved" &&
          JSON.stringify(((artifact.metadata.episodeNumbers as number[] | undefined) ?? []).map(Number).sort((a, b) => a - b)) ===
            JSON.stringify(expectedEpisodes));
      if (!batch) return [];
      if (!existsSync(batch.path) || sha256(readFileSync(batch.path)) !== batch.checksum) {
        throw new Error(`已批准历史剧本 ${batch.scopeKey} 缺失或校验和不匹配`);
      }
      return [{
        unitId: expected.unitId,
        batchStart: expected.batchStart,
        batchEnd: expected.batchEnd,
        artifactId: batch.id,
        checksum: batch.checksum,
        scopeKey: batch.scopeKey,
        status: "approved_history" as const,
      }];
    });
    const historicalUnitIds = new Set(historicalApprovedUnits.map((item) => item.unitId));
    const exactEpisodeCoverage = expectedUnits.flatMap((expected) => {
      if (historicalUnitIds.has(expected.unitId)) {
        return Array.from({ length: 5 }, (_, index) => expected.batchStart + index);
      }
      const unit = units.find((item) => item.unitId === expected.unitId);
      return unit ? unit.episodes.map((episode) => Number(episode.episode)) : [];
    });
    const supervisedUnitList = [...supervisedUnitIds].sort();
    const catalogChecksum = sha256(JSON.stringify({
      contractRevision: WRITING_CONTRACT_REVISION,
      expectedUnits: 8,
      supervisedUnitIds: supervisedUnitList,
      historicalApprovedUnits,
      units,
    }));
    return {
      contractRevision: WRITING_CONTRACT_REVISION,
      expectedUnits: 8,
      complete: units.length + historicalApprovedUnits.length === 8 &&
        exactEpisodeCoverage.length === 40 &&
        exactEpisodeCoverage.every((episode, index) => episode === 61 + index) &&
        expectedUnits.every((item) => historicalUnitIds.has(item.unitId) || supervisedUnitIds.has(item.unitId)),
      catalogChecksum,
      supervisedUnitIds: supervisedUnitList,
      historicalApprovedUnits,
      units,
    };
  }

  episodeCallback(
    runId: string,
    episode: number,
    values: {
      schemaVersion: "1.0";
      runId: string;
      manifestId: string;
      projectId: string;
      artifactType: "episode-script";
      artifactId: string;
      version: number;
      status: "awaiting_human";
      jsonPath: string;
      markdownPath: string;
      textPath: string;
      jsonSha256: string;
      markdownSha256: string;
      textSha256: string;
      telemetry?: {
        provider?: string;
        pricingProfile?: string;
        calls: AiCallTelemetry[];
      };
    },
    callbackToken: string,
  ) {
    const run = this.database.getWritingRun(runId);
    if (!run || run.stage !== "five_episode_write") throw new Error("五集单集编排任务不存在");
    if (![WRITING_CONTRACT_REVISION, WRITING_CONTRACT_REVISION_V4].includes(run.contractRevision as typeof WRITING_CONTRACT_REVISION)) {
      throw new Error("未知合同任务不能回填单集");
    }
    const isV4Run = run.contractRevision === WRITING_CONTRACT_REVISION_V4;
    if (!callbackToken || !this.database.writingRunCallbackMatches(runId, sha256(callbackToken))) throw new Error("回填凭证无效");
    if (run.status === "failed") throw new Error("已失败或被替代的五集任务不能继续回填；请使用重试任务的新凭证");
    const stepKey = `EP${String(episode).padStart(3, "0")}`;
    const step = this.database.getWritingRunStep(runId, stepKey);
    if (!step || step.episodeNumber !== episode) throw new Error(`未声明单集步骤：${stepKey}`);
    const episodeRootRunId = (() => {
      try {
        const currentManifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as { parameters?: { stageRetryPolicy?: { rootRunId?: string } } };
        return currentManifest.parameters?.stageRetryPolicy?.rootRunId ?? run.id;
      } catch {
        return run.id;
      }
    })();
    if (step.status === "completed") {
      const artifact = step.outputArtifactId ? this.database.getWritingArtifact(step.outputArtifactId) : null;
      if (!artifact || artifact.checksum !== values.jsonSha256) throw new Error(`${stepKey} 已回填，不能覆盖为另一版本`);
      return { run, step, artifact, assembled: Boolean(run.outputArtifactId) };
    }
    if (step.status === "failed" && step.attemptCount >= 2 && step.errorMessage?.includes(`checksum:${values.jsonSha256}`)) {
      const diagnosis = this.rootCauseForRetry(run.projectId, run, episodeRootRunId, 3, this.readManifestInputIds(run.manifestPath));
      throw new Error(`${stepKey} 第三次仍提交相同候选，已在执行前拒绝；请读取根因诊断 ${diagnosis.artifact.path} 并改变方法`);
    }
    try {
    const parentManifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      manifestId: string; projectId: string; outputDir: string;
      expectedOutputs: Array<{ kind: string; jsonPath: string; markdownPath: string; textPaths?: string[] }>;
      parameters: {
        artifactVersion?: number;
        inputArtifactIds?: string[];
        codexModelRoute?: { model?: string; reasoningEffort?: string };
      };
      orchestration?: { steps?: Array<{ episode: number; manifestPath: string; manifestSha256: string; textPath: string }> };
    };
    const declaration = parentManifest.orchestration?.steps?.find((item) => item.episode === episode);
    if (!declaration || resolve(declaration.manifestPath) !== resolve(step.manifestPath)) throw new Error("单集步骤与父manifest不匹配");
    if (sha256(readFileSync(step.manifestPath)) !== declaration.manifestSha256) throw new Error("单集manifest已被修改");
    const stepManifest = JSON.parse(readFileSync(step.manifestPath, "utf8")) as {
      runId: string; manifestId: string; projectId: string; episode: number;
      context: { path: string; sha256: string };
      outputs: { jsonPath: string; markdownPath: string; textPath: string };
      dependency: { previousStepKey: string; requireLatestTxtChecksum: boolean } | null;
      modelRoute?: { model?: string; reasoningEffort?: string };
    };
    if (values.runId !== runId || values.manifestId !== parentManifest.manifestId || values.projectId !== run.projectId) {
      throw new Error("单集回填封套与任务不匹配");
    }
    if (stepManifest.runId !== runId || stepManifest.projectId !== run.projectId || stepManifest.episode !== episode) throw new Error("单集manifest身份不匹配");
    if (!existsSync(stepManifest.context.path) || sha256(readFileSync(stepManifest.context.path)) !== stepManifest.context.sha256) throw new Error("单集精准上下文缺失或校验和错误");
    const { root, config } = this.context(run.projectId);
    const allowedRoot = join(root, "runs");
    const jsonPath = ensureInside(values.jsonPath, allowedRoot);
    const markdownPath = ensureInside(values.markdownPath, allowedRoot);
    const textPath = ensureInside(values.textPath, allowedRoot);
    if (jsonPath !== resolve(stepManifest.outputs.jsonPath) || markdownPath !== resolve(stepManifest.outputs.markdownPath) || textPath !== resolve(stepManifest.outputs.textPath)) {
      throw new Error("单集回填路径与manifest声明不一致");
    }
    for (const [path, expected, label] of [[jsonPath, values.jsonSha256, "JSON"], [markdownPath, values.markdownSha256, "Markdown"], [textPath, values.textSha256, "TXT"]] as const) {
      if (!existsSync(path) || sha256(readFileSync(path)) !== expected) throw new Error(`${stepKey} ${label}不存在或校验和不匹配`);
    }
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
    const output = validateWritingOutput("single_episode_write", parsed);
    const densityAudit = auditChapterDensity(
      output.data as Record<string, unknown>,
      config.maxChaptersPerEpisode,
      config.frozenThroughEpisode,
    );
    if (densityAudit.violations.length) {
      throw new Error(`${stepKey} 章节密度超限：${densityAudit.violations.map((item) => `第${item.sourceChapterStart}–${item.sourceChapterEnd}章（${item.chapterCount}章）`).join("；")}`);
    }
    const data = output.data as {
      episode: number; targetSeconds: number; estimatedSeconds: number;
      cleanTextPath: string; cleanTextSha256: string; previousEpisodeSha256: string | null;
      protagonistsPresent?: Array<"张煜" | "沈酥月">;
      protagonistActionReactionChain: string;
      protagonistPlotEffect: string;
      unitOutlineSha256: string;
      scenePlanSha256: string;
      adaptationDecisionIds: string[];
      revisionAudit?: {
        sourceArtifactId: string; fixedIssueIds: string[]; unchangedExact: boolean;
        changeLog: Array<{ issueId: string; sceneRef: string; before: string; after: string }>;
      };
    };
    if (data.episode !== episode || resolve(data.cleanTextPath) !== textPath || data.cleanTextSha256 !== values.textSha256) throw new Error(`${stepKey} 机器数据与真实TXT不一致`);
    const cleanText = readFileSync(textPath, "utf8");
    const declaredProtagonists = data.protagonistsPresent ?? (["张煜", "沈酥月"] as const).filter((name) => cleanText.includes(name));
    const visibleProtagonists = declaredProtagonists.filter((name) => cleanText.includes(name));
    if (visibleProtagonists.length === 0) {
      throw new Error(`${stepKey} 真实TXT没有张煜或沈酥月的可定位出场，不能用机器声明、提及或无关露面替代主角有效行动链`);
    }
    const unitArtifactForStep = (parentManifest.parameters.inputArtifactIds ?? [])
      .map((id) => this.database.getWritingArtifact(id))
      .find((item) => item?.kind === "unit_outline");
    if (!unitArtifactForStep || (!isV4Run && data.unitOutlineSha256 !== unitArtifactForStep.checksum)) {
      throw new Error(`${stepKey} 没有绑定当前批准五集单元的校验和`);
    }
    const preciseContext = JSON.parse(readFileSync(stepManifest.context.path, "utf8")) as {
      episodeCard?: { approvedStructuralDecisionIds?: string[] };
      revisionTarget?: { path?: string; sha256?: string } | null;
      revisionIssues?: Array<{ issueId?: string }>;
      previousEpisode?: { path?: string; sha256?: string; stepKey?: string; requireLatestChecksum?: boolean } | null;
      episodeScenePlanArtifact?: { artifactId?: string; sha256?: string } | null;
    };
    if (!preciseContext.episodeScenePlanArtifact?.sha256 || (!isV4Run && data.scenePlanSha256 !== preciseContext.episodeScenePlanArtifact.sha256)) {
      throw new Error(`${stepKey} 没有绑定当前批准分场大纲的校验和`);
    }
    const expectedAdaptationDecisionIds = [...new Set(
      preciseContext.episodeCard?.approvedStructuralDecisionIds ?? [],
    )].sort();
    const actualAdaptationDecisionIds = [...new Set(data.adaptationDecisionIds ?? [])].sort();
    if (!isV4Run && (expectedAdaptationDecisionIds.length !== actualAdaptationDecisionIds.length ||
      expectedAdaptationDecisionIds.some((id, index) => id !== actualAdaptationDecisionIds[index]))) {
      throw new Error(`${stepKey} 没有逐项传递当前Episode Card批准的结构性改编决策`);
    }
    if (preciseContext.revisionTarget?.sha256) {
      const expectedIssueIds = [...new Set((preciseContext.revisionIssues ?? []).map((issue) => String(issue.issueId ?? "")).filter(Boolean))].sort();
      if (!expectedIssueIds.length) {
        if (values.textSha256 !== preciseContext.revisionTarget.sha256 || data.revisionAudit?.unchangedExact !== true) {
          throw new Error(`${stepKey} 未命中退修问题，必须逐字沿用上一版TXT`);
        }
      } else {
        const fixedIssueIds = [...new Set(data.revisionAudit?.fixedIssueIds ?? [])].sort();
        const changeLogIds = new Set(data.revisionAudit?.changeLog.map((change) => change.issueId) ?? []);
        const oldText = preciseContext.revisionTarget.path ? readFileSync(preciseContext.revisionTarget.path, "utf8") : "";
        const newText = readFileSync(textPath, "utf8");
        if (!data.revisionAudit || data.revisionAudit.sourceArtifactId !== (parentManifest.parameters.inputArtifactIds ?? [])
          .map((id) => this.database.getWritingArtifact(id)).find((item) => item?.kind === "episode_batch" && item.scopeKey === run.scopeKey)?.id ||
          fixedIssueIds.length !== expectedIssueIds.length || fixedIssueIds.some((id, index) => id !== expectedIssueIds[index]) ||
          expectedIssueIds.some((id) => !changeLogIds.has(id)) ||
          data.revisionAudit.unchangedExact !== false || values.textSha256 === preciseContext.revisionTarget.sha256 ||
          data.revisionAudit.changeLog.some((change) => !expectedIssueIds.includes(change.issueId) || change.before === change.after ||
            !oldText.includes(change.before) || !newText.includes(change.after))) {
          throw new Error(`${stepKey} 退修审计未逐项绑定本集问题编号`);
        }
      }
    }
    const previousStep = stepManifest.dependency
      ? this.database.getWritingRunStep(runId, stepManifest.dependency.previousStepKey)
      : null;
    if (stepManifest.dependency && (!previousStep || previousStep.status !== "completed" || !previousStep.outputChecksum)) {
      throw new Error(`${stepKey} 必须等待 ${stepManifest.dependency.previousStepKey} 最新稿回填`);
    }
    if (previousStep && !isV4Run && data.previousEpisodeSha256 !== previousStep.outputChecksum) throw new Error(`${stepKey} 没有读取前一集最新TXT校验和`);
    if (!stepManifest.dependency) {
      const previousEpisode = preciseContext.previousEpisode;
      if (!(isV4Run && episode === 1) && (!previousEpisode?.path || !previousEpisode.sha256 || !existsSync(previousEpisode.path) ||
        sha256(readFileSync(previousEpisode.path)) !== previousEpisode.sha256 ||
        (!isV4Run && data.previousEpisodeSha256 !== previousEpisode.sha256))) {
        throw new Error(`${stepKey} 没有绑定上一批最终集的最新TXT校验和`);
      }
    }
    const analysis = analyzeShortDramaScript(readFileSync(textPath, "utf8"), data.targetSeconds);
    if (analysis.errors.length) throw new Error(`${stepKey} 剧本硬校验失败：${analysis.errors.join("；")}`);
    if (analysis.estimatedContentSeconds < 60 || analysis.estimatedContentSeconds > 115) throw new Error(`${stepKey} 实估超出60–115秒自动候选硬阻断范围`);
    data.estimatedSeconds = analysis.estimatedContentSeconds;
    const artifactFolder = join(root, "artifacts", "episode_script", stepKey);
    mkdirSync(artifactFolder, { recursive: true });
    const immutableJson = join(artifactFolder, `${values.jsonSha256}.json`);
    const immutableMarkdown = join(artifactFolder, `${values.jsonSha256}.md`);
    const immutableText = join(artifactFolder, `${values.textSha256}.txt`);
    if (!existsSync(immutableJson)) copyFileSync(jsonPath, immutableJson);
    if (!existsSync(immutableMarkdown)) copyFileSync(markdownPath, immutableMarkdown);
    if (!existsSync(immutableText)) copyFileSync(textPath, immutableText);
    const artifact = this.database.createWritingArtifact({
      projectId: run.projectId,
      kind: "episode_script",
      scopeKey: stepKey,
      path: immutableJson,
      checksum: values.jsonSha256,
      contractRevision: run.contractRevision,
      metadata: {
        episodeNumbers: [episode], estimatedSeconds: analysis.estimatedContentSeconds,
        durationWarnings: analysis.warnings, markdownPath: immutableMarkdown,
        textFiles: [{ path: immutableText, sha256: values.textSha256 }],
        qualityRubricRevision: WRITING_QUALITY_RUBRIC_REVISION,
      },
      inputArtifactIds: parentManifest.parameters.inputArtifactIds,
    });
    this.database.updateWritingRunStep(runId, stepKey, {
      status: "completed", outputArtifactId: artifact.id,
      outputChecksum: values.textSha256, errorMessage: null,
    });
    if (values.telemetry) {
      this.database.recordAiRunTelemetry(runId, values.telemetry);
    } else if (run.expectedSchema.executor === "codex") {
      const route = stepManifest.modelRoute ?? parentManifest.parameters.codexModelRoute;
      this.database.recordAiRunTelemetry(runId, codexExecutionTelemetry({
        run,
        responseId: `codex-step:${run.id}:${stepKey}:${values.jsonSha256.slice(0, 16)}`,
        requestedModel: route?.model ?? "unknown-codex-route",
        reasoningEffort: route?.reasoningEffort ?? "unknown",
        requestHash: declaration.manifestSha256,
        outputHash: values.jsonSha256,
        startedAt: step.createdAt,
      }));
    }
    const steps = this.database.listWritingRunSteps(runId);
    this.database.updateWritingRun(runId, {
      status: "running", progressCurrent: steps.filter((item) => item.status === "completed").length,
      progressTotal: steps.length, progressMessage: `${stepKey} 已回填，等待下一集`, heartbeatAt: new Date().toISOString(),
    });
    if (steps.some((item) => item.status !== "completed")) return { run: this.database.getWritingRun(runId), step, artifact, assembled: false };

    const unitArtifact = (parentManifest.parameters.inputArtifactIds ?? [])
      .map((id) => this.database.getWritingArtifact(id))
      .find((item) => item?.kind === "unit_outline");
    if (!unitArtifact) throw new Error("五集组装缺少V2单元集纲");
    const childArtifacts = steps.map((item) => this.database.getWritingArtifact(item.outputArtifactId!)!);
    const scripts = childArtifacts.map((item) => (JSON.parse(readFileSync(item.path, "utf8")) as { data: unknown }).data);
    const batchDeclaration = parentManifest.expectedOutputs.find((item) => item.kind === "script-batch");
    if (!batchDeclaration) throw new Error("父manifest缺少剧本批次声明");
    const batchMarkdown = [
      `# 剧本：EP${String(episode - 4).padStart(3, "0")}-${String(episode).padStart(3, "0")}`,
      "## 批次摘要", "五个隔离单集已按前集最新校验和顺序完成。",
      "## 五集剧本", ...scripts.map((item) => `EP${String((item as { episode: number }).episode).padStart(3, "0")}：见对应干净TXT。`),
      "## 改编台账增量", "机器层保存于单集产物与单元集纲。",
      "## 连续性增量", "后集均绑定前集最新TXT校验和。",
      "## 待审事项", "等待故事节奏、原著台词连续性、制作合规、红果市场适配四路真实TXT专项审稿。", "",
    ].join("\n");
    // Run-local assembly files are recoverable working outputs, not immutable
    // artifacts. A callback may legitimately resume here after a downstream
    // validation error. Overwrite these two deterministic files so a stale
    // partial assembly cannot turn a corrected retry into EEXIST.
    writeFileSync(batchDeclaration.markdownPath, batchMarkdown);
    const batchStart = Math.min(...steps.map((item) => item.episodeNumber).filter((item): item is number => item !== null));
    const unitEnvelope = JSON.parse(readFileSync(unitArtifact.path, "utf8")) as { data?: { batchId?: string; unitId?: string } };
    const batchHookLedger = scripts.flatMap((item) => {
      const value = item as { hookLedger?: unknown[] };
      return Array.isArray(value.hookLedger) ? value.hookLedger : [];
    });
    const batchEnvelope = {
      schemaVersion: "1.0", artifactId: `batch-${runId}`, artifactType: "script-batch",
      version: parentManifest.parameters.artifactVersion ?? 1, projectId: run.projectId,
      generatedAt: new Date().toISOString(), sourceManifestSha256: sha256(readFileSync(run.manifestPath)),
      markdownSha256: sha256(batchMarkdown), status: "awaiting_human",
      data: {
        contractRevision: run.contractRevision,
        batchStart, batchEnd: batchStart + 4,
        ...(isV4Run
          ? { batchId: unitEnvelope.data?.batchId ?? run.scopeKey, hookLedger: batchHookLedger }
          : { unitId: unitEnvelope.data?.unitId ?? `U${String(Math.floor((batchStart - 36) / 5) + 1).padStart(2, "0")}` }),
        unitOutlineArtifactId: unitArtifact.id, scripts,
        assembly: "deterministic-from-five-immutable-episode-scripts",
      },
    };
    writeFileSync(batchDeclaration.jsonPath, JSON.stringify(batchEnvelope, null, 2));
    const assembled = this.callback(runId, {
      schemaVersion: "1.0", runId, manifestId: parentManifest.manifestId,
      projectId: run.projectId, artifactType: "script-batch", artifactId: batchEnvelope.artifactId,
      version: batchEnvelope.version, status: "awaiting_human",
      jsonPath: batchDeclaration.jsonPath, markdownPath: batchDeclaration.markdownPath,
      jsonSha256: sha256(readFileSync(batchDeclaration.jsonPath)), markdownSha256: batchEnvelope.markdownSha256,
      textFiles: steps.map((item) => ({ path: parentManifest.orchestration!.steps!.find((declared) => declared.episode === item.episodeNumber)!.textPath, sha256: item.outputChecksum! })),
    }, callbackToken);
    return { ...assembled, step: this.database.getWritingRunStep(runId, stepKey), assembled: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "单集回填失败";
      const attemptCount = step.attemptCount + 1;
      this.database.updateWritingRunStep(runId, stepKey, {
        status: "failed", attemptCount, errorMessage: `checksum:${values.jsonSha256}; ${message}`,
      });
      this.database.updateWritingRun(runId, {
        status: "running", progressMessage: `${stepKey} 第${attemptCount}次失败：${message}`,
        heartbeatAt: new Date().toISOString(), errorMessage: null,
      });
      if (attemptCount === 2) {
        this.rootCauseForRetry(run.projectId, run, episodeRootRunId, attemptCount, this.readManifestInputIds(run.manifestPath));
      }
      throw error;
    }
  }

  callback(
    runId: string,
    values: {
      schemaVersion: "1.0";
      runId: string;
      manifestId: string;
      projectId: string;
      artifactType: string;
      artifactId: string;
      version: number;
      status: "awaiting_human";
      jsonPath: string;
      markdownPath: string;
      jsonSha256: string;
      markdownSha256: string;
      textFiles?: Array<{ path: string; sha256: string }>;
      telemetry?: {
        provider?: string;
        pricingProfile?: string;
        calls: AiCallTelemetry[];
      };
    },
    callbackToken: string,
  ) {
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    if (!callbackToken || !this.database.writingRunCallbackMatches(runId, sha256(callbackToken))) {
      throw new Error("回填凭证无效");
    }
    const failedDuringCallbackValidation =
      run.status === "failed" &&
      !run.outputArtifactId &&
      (run.progressMessage === "拆镜回填校验失败" ||
        run.progressMessage === "后台执行未完成回填" ||
        run.progressMessage === "后台执行已中断，可重试" ||
        run.progressMessage === "生成完成，但本机回填校验失败" ||
        run.progressMessage?.startsWith("校验失败："));
    if (run.status === "failed" && !failedDuringCallbackValidation) {
      throw new Error("已失败或被替代的任务不能继续回填；请使用重试任务的新凭证");
    }
    const { root, config } = this.context(run.projectId);
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      manifestId: string;
      projectId: string;
      outputDir: string;
      expectedOutputs: Array<{
        kind: string;
        jsonPath: string;
        markdownPath: string;
        textPaths?: string[];
      }>;
      parameters?: {
        profile?: string;
        previewOnly?: boolean;
        reviewAhead?: boolean;
        qualityRubricRevision?: string;
        breakdownMode?: ShotBreakdownMode;
        secondsPerShot?: 15 | 30;
        shotCountPolicy?: "exactly-6-per-episode" | StoryboardShotCountPolicy;
        sourceBreakdownArtifactId?: string;
        shotCountTargets?: Array<{ episode: number; shotCount: number }>;
        remakeInstruction?: string | null;
        codexModelRoute?: { model?: string; reasoningEffort?: string };
      };
      inputFiles: Array<{ path: string; sha256: string }>;
    };
    const originalManifestHash = run.expectedSchema.manifestSha256;
    if (
      typeof originalManifestHash !== "string" ||
      sha256(readFileSync(run.manifestPath)) !== originalManifestHash
    ) {
      throw new Error("任务 manifest 已被外部修改");
    }
    if (
      values.runId !== run.id ||
      values.manifestId !== manifest.manifestId ||
      values.projectId !== run.projectId ||
      values.artifactType !== contractArtifactType(run.stage)
    ) {
      throw new Error("回填封套与任务 manifest 不匹配");
    }
    if (values.telemetry) {
      this.database.recordAiRunTelemetry(runId, values.telemetry);
    }
    if (run.outputArtifactId) {
      const artifact = this.database.getWritingArtifact(run.outputArtifactId);
      if (!artifact) throw new Error("任务已有回填记录，但产物丢失");
      if (artifact.checksum !== values.jsonSha256) throw new Error("任务已经回填，不能覆盖为另一份产物");
      return { run, artifact };
    }
    const declaration = manifest.expectedOutputs.find(
      (item) => item.kind === values.artifactType,
    );
    if (!declaration) throw new Error("manifest 未声明该产物类型");
    for (const input of manifest.inputFiles) {
      if (
        !existsSync(input.path) ||
        !/^[a-f\d]{64}$/.test(input.sha256) ||
        sha256(readFileSync(input.path)) !== input.sha256
      ) {
        throw new Error(`不可变输入缺失或摘要不符：${basename(input.path)}`);
      }
    }
    const outputRoot = ensureInside(manifest.outputDir, join(root, "runs"));
    const supplied = ensureInside(values.jsonPath, outputRoot);
    const markdown = ensureInside(values.markdownPath, outputRoot);
    if (
      supplied !== resolve(declaration.jsonPath) ||
      markdown !== resolve(declaration.markdownPath)
    ) {
      throw new Error("回填路径与 manifest 声明不一致");
    }
    if (!existsSync(supplied) || !statSync(supplied).isFile()) throw new Error("回填 JSON 不存在");
    if (!existsSync(markdown) || !statSync(markdown).isFile()) throw new Error("回填 Markdown 不存在");
    const validationProgressMessage: Partial<Record<WritingStage, string>> = {
      season_architecture: "整季骨架已回填，正在校验结构合同",
      architecture_review: "骨架专项审稿已回填，正在校验证据与门禁",
      adaptation_strategy: "改编策略已回填，正在校验项目覆盖层",
      unit_outline: "五集单元已回填，正在校验集纲与重复指纹",
      cross_unit_review: "跨单元监督报告已回填，正在校验证据",
      single_episode_write: "单集剧本已回填，正在校验正文与连续性",
      five_episode_write: "五份单集剧本已齐，正在确定性组装五集批次",
      adaptation_review: "专项审稿报告已回填，正在校验证据",
      revision: "证据化返修已回填，正在校验问题闭环",
      shot_breakdown: "拆镜 TXT 已回填，正在校验并导入故事板",
    };
    const completedProgressMessage: Partial<Record<WritingStage, string>> = {
      season_architecture: "整季骨架已校验，等待流程确认",
      architecture_review: "骨架专项审稿证据已校验，等待人工处理结论",
      adaptation_strategy: "改编策略已校验，等待流程确认",
      unit_outline: "五集单元已校验，等待跨单元监督",
      cross_unit_review: "跨单元监督证据已校验",
      single_episode_write: "单集剧本已校验并锁定",
      five_episode_write: "五集剧本已确定性组装，专项审稿已启动",
      adaptation_review: "专项审稿证据已校验",
      revision: "证据化返修已校验，专项复审已启动",
      shot_breakdown: "拆镜已校验并导入故事板",
    };
    const callbackProgressTotal = run.progressTotal > 0
      ? run.progressTotal
      : (values.textFiles?.length ?? 0) > 0
        ? values.textFiles!.length
        : 4;
    this.database.updateWritingRun(runId, {
      status: "validating",
      errorMessage: null,
      progressMessage: validationProgressMessage[run.stage] ?? "写作产物已回填，正在校验",
      progressCurrent: Math.max(run.progressCurrent, Math.max(0, callbackProgressTotal - 1)),
      progressTotal: callbackProgressTotal,
      heartbeatAt: new Date().toISOString(),
    });
    try {
      const bytes = readFileSync(supplied);
      const checksum = sha256(bytes);
      const markdownBytes = readFileSync(markdown);
      const markdownChecksum = sha256(markdownBytes);
      if (checksum !== values.jsonSha256) throw new Error("回填 JSON SHA-256 不匹配");
      if (markdownChecksum !== values.markdownSha256) throw new Error("回填 Markdown SHA-256 不匹配");
      const markdownText = decodeText(markdownBytes);
      if (!markdownText.startsWith("# ")) throw new Error("回填 Markdown 必须以一级标题开始");
      const parsed = JSON.parse(decodeText(bytes));
      const semanticRevision = String((parsed as { data?: { semanticRevision?: unknown } }).data?.semanticRevision ?? "");
      // Legacy V3 headings encode historical boundary assumptions (for
      // example the old EP60 exit). V4 artifacts have their own JSON contract
      // and human-readable layouts, so applying those headings would reject a
      // valid independent season merely for not repeating prior-season labels.
      const requiredHeadings = run.contractRevision === WRITING_CONTRACT_REVISION_V4
        ? []
        : (MARKDOWN_HEADINGS[values.artifactType] ?? []).filter((heading) =>
            values.artifactType !== "source-index" || semanticRevision === "2.2" || !["完整事件选优", "双轨节奏"].includes(heading),
          );
      const markdownHeadings = new Set(
        markdownText
          .split(/\r?\n/)
          .filter((line) => line.startsWith("## "))
          .map((line) => line.slice(3).trim()),
      );
      for (const heading of requiredHeadings) {
        if (!markdownHeadings.has(heading)) {
          throw new Error(`回填 Markdown 缺少二级标题：${heading}`);
        }
      }
      const output = validateWritingOutput(run.stage, parsed);
      if (run.contractRevision === WRITING_CONTRACT_REVISION_V4) {
        const revision = String((output.data as { contractRevision?: unknown }).contractRevision ?? "");
        if (revision !== WRITING_CONTRACT_REVISION_V4) throw new Error("第二季 V4 任务拒绝旧合同产物");
        const serialized = JSON.stringify(output.data);
        const chapterRefs = [
          ...serialized.matchAll(/"(?:chapter|chapterStart|chapterEnd|sourceChapter(?:Start|End)?|sourceSetupChapter|sourcePayoffChapter)"\s*:\s*(\d{1,4})/gi),
          ...serialized.matchAll(/第\s*(\d{1,4})\s*(?:[—–~-]\s*\d{1,4}\s*)?章/g),
        ].map((match) => Number(match[1]));
        const invalidChapter = chapterRefs.find((chapter) => chapter < config.discoveryChapterStart || chapter > (config.selectedSourceEnd ?? config.discoveryChapterEnd));
        if (invalidChapter != null) throw new Error(`第二季产物引用越界章节：第${invalidChapter}章`);
        // EP035 and EP060 are legitimate episode coordinates inside an
        // independently numbered V4 season.  Only explicit prior-season
        // references and forbidden source chapter coordinates are evidence of
        // leakage; rejecting bare episode numbers made a valid 100-episode V4
        // plan impossible.
        if (/(?:第一季|上一季|第(?:1|2|3|4|5|6|7|8|9|[1-9]\d|1\d\d|2[01]\d|220)章)/u.test(serialized)) {
          throw new Error("第二季独立产物包含第一季或第1–220章引用");
        }
        if (run.stage === "source_scope_scan") {
          const scan = output.data as { parsedChapterCount: number; discoveryRange: { start: number; end: number }; chapterCards: Array<{ chapter: number }> };
          const discovered = this.database.listSourceDocuments(run.projectId).find((item) => item.kind === "novel");
          if (!discovered) throw new Error("余文扫描缺少原著快照");
          const all = this.database.listSourceChapters(discovered.id);
          if (all.at(-1)?.chapterNumber !== 959 || scan.parsedChapterCount !== 959 || scan.discoveryRange.start !== 221 || scan.discoveryRange.end !== 959) {
            throw new Error("余文扫描必须完整识别959章，且候选范围严格为221–959章");
          }
          const expectedCount = 959 - 221 + 1;
          if (new Set(scan.chapterCards.map((item) => item.chapter)).size !== expectedCount) throw new Error("余文扫描必须为第221–959章逐章建立章节卡");
        }
      }
      // V4 deliberately selects its source endpoint by complete conflict
      // capacity, not by the V3 fixed chapters-per-episode heuristic.  Its
      // episode contract is enforced by scene, causal-beat, turn, choice and
      // hook schemas instead.  Retaining the legacy four-chapter ceiling made
      // a valid 221+ independent season mathematically impossible.
      if (run.contractRevision !== WRITING_CONTRACT_REVISION_V4) {
        const densityAudit = auditChapterDensity(
          output.data as Record<string, unknown>,
          config.maxChaptersPerEpisode,
          config.frozenThroughEpisode,
        );
        if (densityAudit.violations.length) {
          throw new Error(`章节密度超限：${densityAudit.violations.map((item) => `EP${item.episode}覆盖第${item.sourceChapterStart}–${item.sourceChapterEnd}章（${item.chapterCount}章）`).join("；")}`);
        }
      }
      if (run.contractRevision === WRITING_CONTRACT_REVISION &&
          ["season_architecture", "architecture_review", "adaptation_strategy", "unit_outline", "cross_unit_review", "five_episode_write"].includes(run.stage)) {
        const revision = String((output.data as { contractRevision?: unknown }).contractRevision ?? "");
        if (revision !== WRITING_CONTRACT_REVISION) {
          throw new Error(`V2任务拒绝旧正文合同：${run.stage}`);
        }
        if (run.stage === "five_episode_write") {
          const steps = this.database.listWritingRunSteps(run.id);
          if (steps.length !== 5 || steps.some((step) => step.status !== "completed" || !step.outputArtifactId || !step.outputChecksum)) {
            throw new Error("V2五集批次只能由五个已完成的不可变单集步骤组装，禁止整批旧稿直接回填");
          }
        }
      }
      if (run.stage === "unit_outline") {
        const episodes = (output.data as { episodes: Array<{ episode: number; fingerprints?: Record<string, unknown> }> }).episodes;
        const repeated = repeatedEpisodeFingerprintWindows(episodes);
        if (repeated.length) {
          throw new Error(`五集单元出现模板重复指纹：${repeated.map((item) => `EP${item.episodes.join("/")}重复${item.matchingFields.join("、")}`).join("；")}`);
        }
      }
      if (run.stage === "cross_unit_review" && run.contractRevision !== WRITING_CONTRACT_REVISION_V4) {
        const expectedUnits = this.readManifestInputIds(run.manifestPath)
          .map((id) => this.database.getWritingArtifact(id))
          .filter((item): item is WritingArtifact => Boolean(item && item.kind === "unit_outline"))
          .map((item) => item.scopeKey)
          .sort();
        const reviewedUnits = [...(output.data as { reviewedUnitIds: string[] }).reviewedUnitIds].sort();
        if (JSON.stringify(expectedUnits) !== JSON.stringify(reviewedUnits)) {
          throw new Error("跨单元监督必须完整覆盖 manifest 绑定的当前单元或三单元阶段");
        }
      }
      if (
        output.projectId !== run.projectId ||
        output.sourceManifestSha256 !== sha256(readFileSync(run.manifestPath)) ||
        output.markdownSha256 !== markdownChecksum
      ) {
        throw new Error("产物封套的项目、manifest 或 Markdown 摘要不匹配");
      }
      if (
        run.stage === "adaptation_review" &&
        (output.data as { profile?: string }).profile !== manifest.parameters?.profile
      ) {
        throw new Error("审稿 profile 与 manifest 指定角色不一致");
      }
      const shotBreakdownData = run.stage === "shot_breakdown"
        ? output.data as {
            breakdownMode: ShotBreakdownMode;
            secondsPerShot: 15 | 30;
            episodes: Array<{ episode: number; shotCount: number; cleanTextPath: string }>;
          }
        : null;
      if (shotBreakdownData) {
        const expectedMode = manifest.parameters?.breakdownMode ?? "15s";
        const expectedSeconds = manifest.parameters?.secondsPerShot ?? (expectedMode === "30s" ? 30 : 15);
        const exactShotCountTargets = manifest.parameters?.shotCountTargets ?? [];
        if (
          shotBreakdownData.breakdownMode !== expectedMode ||
          shotBreakdownData.secondsPerShot !== expectedSeconds
        ) {
          throw new Error(`拆镜产物模式与任务合同不一致：任务要求 ${expectedMode}`);
        }
        if (
          expectedMode === "30s" &&
          exactShotCountTargets.length === 0 &&
          manifest.parameters?.shotCountPolicy === "fixed-2-dialogue-gated-third" &&
          shotBreakdownData.episodes.some((episode) => ![2, 3].includes(episode.shotCount))
        ) {
          throw new Error("当前项目30秒拆镜合同要求每集默认2条，只有逐字台词60秒内确实说不完时才可使用第3条");
        }
        if (
          expectedMode === "30s" &&
          exactShotCountTargets.length === 0 &&
          manifest.parameters?.shotCountPolicy === "fixed-3-4-dialogue-gated-fifth" &&
          shotBreakdownData.episodes.some((episode) => ![3, 4, 5].includes(episode.shotCount))
        ) {
          throw new Error("当前30秒拆镜合同要求每集优先3–4条，只有逐字台词120秒内确实读不完时才可使用第5条");
        }
        if (exactShotCountTargets.length) {
          const actualByEpisode = new Map(shotBreakdownData.episodes.map((episode) => [episode.episode, episode.shotCount]));
          if (shotBreakdownData.episodes.length !== exactShotCountTargets.length ||
              exactShotCountTargets.some((target) => actualByEpisode.get(target.episode) !== target.shotCount)) {
            throw new Error(`重制拆镜未达到用户指定条数：${exactShotCountTargets.map((target) => `EP${String(target.episode).padStart(3, "0")}必须${target.shotCount}条`).join("、")}`);
          }
        }
      }
      const inputArtifactIds = [
        ...this.readManifestInputIds(run.manifestPath),
        ...(run.stage === "five_episode_write"
          ? this.database.listWritingRunSteps(run.id).flatMap((step) => step.outputArtifactId ? [step.outputArtifactId] : [])
          : []),
      ];
      if (run.stage === "architecture_review" && run.contractRevision !== WRITING_CONTRACT_REVISION_V4) {
        const bound = new Map(inputArtifactIds
          .map((id) => this.database.getWritingArtifact(id))
          .filter((item): item is WritingArtifact => Boolean(item))
          .map((item) => [item.kind, item.id]));
        const reviewed = (output.data as {
          reviewedArtifacts: {
            adaptationStrategyArtifactId: string;
            storyKernelArtifactId: string;
            conflictArchitectureArtifactId: string;
            seasonPlanArtifactId: string;
          };
        }).reviewedArtifacts;
        if (reviewed.adaptationStrategyArtifactId !== bound.get("adaptation_strategy") ||
            reviewed.storyKernelArtifactId !== bound.get("story_kernel") ||
            reviewed.conflictArchitectureArtifactId !== bound.get("conflict_architecture") ||
            reviewed.seasonPlanArtifactId !== bound.get("season_plan")) {
          throw new Error("骨架专项审稿声明的版本与 manifest 实际绑定版本不一致");
        }
      }
      if (run.stage === "cross_unit_review") {
        const reviewedUnitIds = new Set((output.data as { reviewedUnitIds: string[] }).reviewedUnitIds);
        const boundUnitIds = new Set(inputArtifactIds
          .map((id) => this.database.getWritingArtifact(id))
          .filter((item): item is WritingArtifact => Boolean(item?.kind === "unit_outline" && item.contractRevision === run.contractRevision))
          .map((item) => {
            const unit = validateWritingOutput("unit_outline", JSON.parse(readFileSync(item.path, "utf8"))).data as { unitId?: string; batchId?: string };
            return String(run.contractRevision === WRITING_CONTRACT_REVISION_V4 ? unit.batchId : unit.unitId);
          }));
        if (reviewedUnitIds.size !== boundUnitIds.size || [...reviewedUnitIds].some((unitId) => !boundUnitIds.has(unitId))) {
          throw new Error("跨单元监督声明与实际输入单元不一致，禁止虚报已审单元");
        }
      }
      this.validateAdaptationDecisionFlow(run.stage, output, inputArtifactIds);
      if (run.stage === "adaptation_review") this.validateReviewEvidence(output, manifest.inputFiles);
      if (run.stage === "source_index" && run.contractRevision !== WRITING_CONTRACT_REVISION_V4) this.validateGraphSourceEvidence(run.projectId, output);
      this.validateTextOutputs(run.projectId, run.stage, output, declaration.textPaths, values.textFiles, outputRoot);
      this.validateDurations(run.projectId, run.stage, output, manifest.parameters?.previewOnly !== true);
      if (run.stage === "shot_breakdown") {
        const episodeSpecs = new Map(
          (shotBreakdownData?.episodes ?? []).map((episode) => [episode.episode, episode]),
        );
        const sourceBatch = inputArtifactIds
          .map((id) => this.database.getWritingArtifact(id))
          .find((item): item is WritingArtifact => item?.kind === "episode_batch");
        for (const file of values.textFiles ?? []) {
          const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
          const spec = episodeSpecs.get(episode);
          if (!spec) throw new Error(`EP${episode} 缺少拆镜条数声明`);
          const breakdownText = readFileSync(file.path, "utf8");
          validateShotBreakdownDocument(
            breakdownText,
            episode,
            spec.shotCount,
            shotBreakdownData!.secondsPerShot,
            manifest.parameters?.shotCountTargets?.length
              ? "adaptive"
              : manifest.parameters?.shotCountPolicy === "fixed-2-dialogue-gated-third"
              ? "fixed-2-dialogue-gated-third"
              : manifest.parameters?.shotCountPolicy === "fixed-3-4-dialogue-gated-fifth"
                ? "fixed-3-4-dialogue-gated-fifth"
              : "adaptive",
          );
          if (shotBreakdownData!.secondsPerShot === 30) {
            const sourceScript = ((sourceBatch?.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [])
              .find((item) => item.path && Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0) === episode);
            if (!sourceScript?.path || !existsSync(sourceScript.path)) {
              throw new Error(`EP${episode} 缺少批准版单集 TXT，无法执行台词零删减校验`);
            }
            validateShotBreakdownDialogueFidelity(
              readFileSync(sourceScript.path, "utf8"),
              breakdownText,
              episode,
            );
          }
          this.validateStoryboardEntityNames(
            run.projectId,
            file.path,
            spec.shotCount,
            shotBreakdownData!.secondsPerShot,
            manifest.parameters?.shotCountTargets?.length
              ? "adaptive"
              : manifest.parameters?.shotCountPolicy === "fixed-2-dialogue-gated-third"
              ? "fixed-2-dialogue-gated-third"
              : manifest.parameters?.shotCountPolicy === "fixed-3-4-dialogue-gated-fifth"
                ? "fixed-3-4-dialogue-gated-fifth"
              : "adaptive",
          );
        }
      }
      const kind = artifactKindForStage(run.stage, output);
      const artifactFolder = join(root, "artifacts", kind, run.scopeKey);
      mkdirSync(artifactFolder, { recursive: true });
      const immutablePath = join(artifactFolder, `${checksum}.json`);
      if (!existsSync(immutablePath)) writeFileSync(immutablePath, bytes, { flag: "wx" });
      const immutableMarkdownPath = join(artifactFolder, `${checksum}.md`);
      if (!existsSync(immutableMarkdownPath)) writeFileSync(immutableMarkdownPath, markdownBytes, { flag: "wx" });
      const archivedTextFiles = (values.textFiles ?? []).map((item) => {
        const source = ensureInside(item.path, outputRoot);
        const destination = join(
          artifactFolder,
          `${checksum}-${basename(source)}`,
        );
        if (!existsSync(destination)) copyFileSync(source, destination);
        return { path: destination, sha256: item.sha256 };
      });
      const artifact = this.database.createWritingArtifact({
        projectId: run.projectId,
        kind,
        scopeKey: run.scopeKey,
        path: immutablePath,
        checksum,
        contractRevision: run.contractRevision,
        metadata: {
          ...this.artifactMetadata(run.stage, output),
          markdownPath: immutableMarkdownPath,
          markdownChecksum,
          textFiles: archivedTextFiles,
          contractArtifactId: output.artifactId,
          ...(manifest.parameters?.previewOnly ? { previewOnly: true } : {}),
          ...(manifest.parameters?.reviewAhead ? { reviewAhead: true } : {}),
          ...(manifest.parameters?.qualityRubricRevision
            ? { qualityRubricRevision: manifest.parameters.qualityRubricRevision }
            : {}),
        },
        inputArtifactIds,
      });
      // Creating a newer immutable candidate retires prior candidates and their
      // transitive consumers. Any still-running worker that was compiled from
      // one of those retired inputs must be failed immediately, otherwise the
      // executor, database and UI can disagree and a late callback can revive
      // an obsolete writing chain.
      this.failRunsWithRetiredInputs(run.projectId, runId);
      // Worker callbacks create immutable candidates only; approval promotes
      // structured state in one controlled step.
      if (run.stage === "shot_breakdown") {
        const project = this.database.getProject(run.projectId)!;
        const sourceBatch = inputArtifactIds
          .map((id) => this.database.getWritingArtifact(id))
          .find((item): item is WritingArtifact => item?.kind === "episode_batch");
        if (!sourceBatch || sourceBatch.status !== "approved") {
          throw new Error("拆镜回填时绑定的剧本已不是当前批准版；禁止导入旧拆镜和提取资产");
        }
        const episodeSpecs = new Map(
          (shotBreakdownData?.episodes ?? []).map((episode) => [episode.episode, episode]),
        );
        const files = (values.textFiles ?? []).slice().sort((a, b) => a.path.localeCompare(b.path));
        for (const file of files) {
          const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
          const text = readFileSync(file.path, "utf8");
          const spec = episodeSpecs.get(episode);
          if (!spec) throw new Error(`EP${episode} 缺少拆镜条数声明`);
          const approvedArtifactId = this.database.getEpisodeWritingState(
            run.projectId,
            episode,
          )?.approvedArtifactId;
          if (approvedArtifactId !== sourceBatch.id) {
            throw new Error(
              `EP${episode} 当前批准剧本已经变化；禁止旧拆镜回填和资产提取`,
            );
          }
          const sourceScript = ((sourceBatch.metadata.textFiles as Array<{
            path?: string;
            sha256?: string;
          }> | undefined) ?? []).find((item) =>
            item.path && Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0) === episode,
          );
          if (
            !sourceScript?.path ||
            !sourceScript.sha256 ||
            !existsSync(sourceScript.path) ||
            sha256(readFileSync(sourceScript.path)) !== sourceScript.sha256
          ) {
            throw new Error(`EP${episode} 当前批准版单集 TXT 缺失或已被外部修改`);
          }
          const parsedShots = validateShotBreakdownDocument(
            text,
            episode,
            spec.shotCount,
            shotBreakdownData!.secondsPerShot,
            manifest.parameters?.shotCountPolicy === "fixed-2-dialogue-gated-third"
              ? "fixed-2-dialogue-gated-third"
              : manifest.parameters?.shotCountPolicy === "fixed-3-4-dialogue-gated-fifth"
                ? "fixed-3-4-dialogue-gated-fifth"
              : "adaptive",
          );
          if (shotBreakdownData!.secondsPerShot === 30) {
            validateShotBreakdownDialogueFidelity(
              readFileSync(sourceScript.path, "utf8"),
              text,
              episode,
            );
          }
          this.database.importStoryboardDocument(run.projectId, episode, parsedShots, {
            status: "verified",
            sourceArtifactId: sourceBatch.id,
            sourceArtifactVersion: sourceBatch.version,
            sourceArtifactChecksum: sourceBatch.checksum,
            sourceScriptPath: sourceScript.path,
            sourceScriptSha256: sourceScript.sha256,
            breakdownArtifactId: artifact.id,
            breakdownArtifactVersion: artifact.version,
            breakdownArtifactChecksum: artifact.checksum,
          });
          writeAssetGenerationQueue(
            project,
            episode,
            this.database.listStoryboardAssetSlots(run.projectId, episode),
            this.database.listStoryboardShots(run.projectId, episode),
          );
        }
      }
      const downstreamRuns = [];
      const executor = run.expectedSchema.executor === "chatgpt" ? "chatgpt" as const : "codex" as const;
      if (run.stage === "adaptation_review") {
        const review = output.data as {
          profile: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability";
          verdict: "pass" | "revise" | "block";
          issues: unknown[];
          marketScorecard?: Record<string, unknown>;
        };
        const target = inputArtifactIds
          .map((id) => this.database.getWritingArtifact(id))
          .find((item) => item?.kind === "episode_batch");
        const targetId = target?.id;
        if (!targetId) throw new Error("审稿任务缺少目标剧本产物");
        const storedReview = this.database.addWritingReview({
          projectId: run.projectId,
          artifactId: targetId,
          role:
            review.profile === "story-rhythm"
              ? "story"
              : review.profile === "source-continuity"
                ? "continuity"
                : review.profile === "production-facts"
                  ? "production"
                  : "market",
          verdict:
            review.verdict === "pass"
              ? "pass"
              : review.verdict === "revise"
                ? "changes_requested"
                : "blocked",
          issues: review.issues,
          assessment: review.marketScorecard ?? null,
          note: null,
        });
        for (const issue of review.issues as Array<{
          issueId: string;
          severity: "blocking" | "major" | "minor";
          episode: number;
          sceneRef: string;
          evidence: string;
          sourceEventId: string | null;
          rule: string;
          recommendation: string;
        }>) {
          const priorIssue = this.database.getWritingIssue(issue.issueId);
          // Reviewers may deliberately carry the same logical issue across a
          // revised immutable batch. writing_issues.id is globally unique, so
          // namespace the persisted occurrence by the reviewed batch instead
          // of failing halfway through callback and leaving DB/UI out of sync.
          const storedIssueId = priorIssue && priorIssue.artifactId !== targetId
            ? `${issue.issueId}-A${target.checksum.slice(0, 8).toUpperCase()}`
            : issue.issueId;
          // A review callback can be retried after a downstream scheduling
          // failure even though its issue was already persisted for this exact
          // immutable batch. Reusing that evidence is idempotent; inserting the
          // same primary key again would incorrectly fail the valid review and
          // desynchronize the executor, database and UI.
          if (priorIssue?.artifactId === targetId) continue;
          this.database.createWritingIssue({
            id: storedIssueId,
            projectId: run.projectId,
            artifactId: targetId,
            reviewId: storedReview.id,
            role: storedReview.role,
            severity: issue.severity,
            status: "open",
            episodeNumber: issue.episode,
            eventId: issue.sourceEventId,
            sceneRef: issue.sceneRef,
            evidence: issue.evidence,
            rule: issue.rule,
            proposedFix: issue.recommendation,
            resolvedInArtifactId: null,
            verifier: null,
          });
        }
        const revisionRun = this.advanceEpisodeBatchReviewGate(run.projectId, target, executor);
        if (revisionRun) downstreamRuns.push(revisionRun);
      }
      if (run.stage === "five_episode_write" || run.stage === "revision") {
        downstreamRuns.push(...this.startEpisodeBatchReviews(run.projectId, artifact, executor));
      }
      this.database.updateWritingRun(runId, {
        status: "awaiting_human",
        outputArtifactId: artifact.id,
        errorMessage: null,
        progressMessage: completedProgressMessage[run.stage] ?? "写作产物已校验",
        progressCurrent: callbackProgressTotal,
        progressTotal: callbackProgressTotal,
        heartbeatAt: new Date().toISOString(),
        ...(run.stage === "shot_breakdown" ? {
          progressCurrent: values.textFiles?.length ?? run.progressTotal,
          progressTotal: values.textFiles?.length ?? run.progressTotal,
        } : {}),
      });
      if (!values.telemetry && executor === "codex" && run.stage !== "five_episode_write") {
        const route = manifest.parameters?.codexModelRoute;
        this.database.recordAiRunTelemetry(runId, codexExecutionTelemetry({
          run,
          responseId: `codex-run:${run.id}:${checksum.slice(0, 16)}`,
          requestedModel: route?.model ?? "unknown-codex-route",
          reasoningEffort: route?.reasoningEffort ?? "unknown",
          requestHash: originalManifestHash,
          outputHash: checksum,
        }));
      }
      return { run: this.database.getWritingRun(runId), artifact, downstreamRuns };
    } catch (error) {
      this.database.updateWritingRun(runId, {
        status: "failed",
        errorMessage: error instanceof Error ? error.message : "回填验证失败",
        progressMessage: `校验失败：${error instanceof Error ? error.message : "回填验证失败"}`,
        progressTotal: callbackProgressTotal,
        heartbeatAt: new Date().toISOString(),
        ...(run.stage === "shot_breakdown" ? {
          progressMessage: "拆镜回填校验失败",
          heartbeatAt: new Date().toISOString(),
        } : {}),
      });
      throw error;
    }
  }

  private startEpisodeBatchReviews(projectId: string, artifact: WritingArtifact, executor: "codex" | "chatgpt" = "codex") {
    return (["story-rhythm", "source-continuity", "production-facts", "market-adaptability"] as const).map((reviewProfile) =>
      this.startRun(projectId, {
        stage: "adaptation_review",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [artifact.id],
        reviewProfile,
        executor,
      }),
    );
  }

  private advanceEpisodeBatchReviewGate(projectId: string, artifact: WritingArtifact, executor: "codex" | "chatgpt" = "codex") {
    const latestByRole = new Map<string, string>();
    for (const review of this.database.listWritingReviews(projectId, artifact.id)) {
      if ((V3_REVIEW_ROLES as readonly string[]).includes(review.role) && !latestByRole.has(review.role)) {
        latestByRole.set(review.role, review.verdict);
      }
    }
    if (V3_REVIEW_ROLES.some((role) => !latestByRole.has(role))) return undefined;
    if ([...latestByRole.values()].every((verdict) => verdict === "pass")) {
      const value = JSON.parse(readFileSync(artifact.path, "utf8")) as {
        data?: {
          revisionOrder?: { sourceArtifactId?: string; fixedIssueIds?: string[] };
          scripts?: Array<{ revisionAudit?: { sourceArtifactId: string; fixedIssueIds: string[] } }>;
        };
      };
      const order = value.data?.revisionOrder;
      if (order?.sourceArtifactId && order.fixedIssueIds?.length) {
        for (const issueId of order.fixedIssueIds) {
          const issue = this.database.getWritingIssue(issueId);
          if (!issue || issue.artifactId !== order.sourceArtifactId) {
            throw new Error(`修订声明引用了无效问题：${issueId}`);
          }
          this.database.resolveWritingIssue(issueId, artifact.id, "four-review-gate");
        }
      }
      for (const audit of (value.data?.scripts ?? []).flatMap((script) => script.revisionAudit ? [script.revisionAudit] : [])) {
        for (const issueId of audit.fixedIssueIds) {
          const issue = this.database.getWritingIssue(issueId);
          if (!issue || issue.artifactId !== audit.sourceArtifactId) throw new Error(`V3修订声明引用了无效问题：${issueId}`);
          if (issue.status !== "fixed") this.database.resolveWritingIssue(issueId, artifact.id, "v3-four-review-gate");
        }
      }
      return undefined;
    }
    this.database.updateWritingArtifactStatus(artifact.id, "changes_requested");
    if (artifact.metadata.previewOnly !== true && artifact.metadata.previewLineage !== true) {
      for (const episodeNumber of (artifact.metadata.episodeNumbers as number[] | undefined) ?? []) {
        this.database.upsertEpisodeWritingState(projectId, episodeNumber, { status: "changes_requested" });
      }
    }
    const producerRun = this.database.listWritingRuns(projectId).find((item) => item.outputArtifactId === artifact.id);
    let retryRootId = producerRun?.id;
    let retryAttempt = 1;
    let retryStrategyChange: string | undefined;
    let revisionInputIds = [artifact.id];
    if (producerRun) {
      const producerManifest = JSON.parse(readFileSync(producerRun.manifestPath, "utf8")) as {
        parameters?: { stageRetryPolicy?: { rootRunId?: string; attempt?: number } };
      };
      retryRootId = producerManifest.parameters?.stageRetryPolicy?.rootRunId ?? producerRun.id;
      retryAttempt = Number(producerManifest.parameters?.stageRetryPolicy?.attempt ?? 0) + 1;
      if (retryAttempt >= 2) {
        const diagnosis = this.rootCauseForRetry(projectId, producerRun, retryRootId, retryAttempt, revisionInputIds);
        retryStrategyChange = diagnosis.strategyChange;
        revisionInputIds = [...revisionInputIds, diagnosis.artifact.id];
      }
    }
    if (artifact.contractRevision === WRITING_CONTRACT_REVISION) {
      const reviewIds = (V3_REVIEW_KINDS as readonly WritingArtifactKind[])
        .flatMap((kind) => {
          const latest = this.database.listWritingArtifacts(projectId, kind, artifact.scopeKey)
            .find((reviewArtifact) => reviewArtifact.contractRevision === WRITING_CONTRACT_REVISION &&
              !["stale", "legacy"].includes(reviewArtifact.status) &&
              this.database.writingArtifactInputIds(reviewArtifact.id).includes(artifact.id));
          return latest ? [latest.id] : [];
        });
      return this.startRun(projectId, {
        stage: "five_episode_write",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [...revisionInputIds, ...reviewIds],
        executor,
        retryRootId,
        retryAttempt,
        retryStrategyChange: retryStrategyChange ?? "只重写存在blocking/major证据的单集与场景；无问题单集逐字沿用上一版TXT",
        idempotencyKey: `${artifact.id}:v3-evidence-revision:${randomUUID()}`,
      });
    }
    return this.startRun(projectId, {
      stage: "revision",
      scopeKey: artifact.scopeKey,
      inputArtifactIds: revisionInputIds,
      executor,
      retryRootId,
      retryAttempt,
      retryStrategyChange,
    });
  }

  private readManifestInputIds(path: string) {
    const value = JSON.parse(readFileSync(path, "utf8")) as {
      parameters?: { inputArtifactIds?: string[] };
    };
    return value.parameters?.inputArtifactIds ?? [];
  }

  private failRunsWithRetiredInputs(projectId: string, excludeRunId?: string) {
    for (const run of this.database.listWritingRuns(projectId)) {
      if (run.id === excludeRunId) continue;
      if (!["queued", "running", "validating"].includes(run.status)) continue;
      let inputIds: string[];
      try {
        inputIds = this.readManifestInputIds(run.manifestPath);
      } catch {
        continue;
      }
      const retired = inputIds
        .map((id) => this.database.getWritingArtifact(id))
        .filter((artifact) => artifact && ["stale", "legacy"].includes(artifact.status));
      if (!retired.length) continue;
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: `上游产物已被新版取代：${retired.map((artifact) => `${artifact!.kind} v${artifact!.version}`).join("、")}；禁止旧任务继续回填`,
      });
    }
  }

  private artifactMetadata(stage: WritingStage, value: unknown) {
    if (stage === "source_scope_scan") {
      const data = (value as { data: { endpointCandidates: unknown[]; recommendationId: string; discoveryRange: { start: number; end: number } } }).data;
      return { endpointCandidates: data.endpointCandidates, recommendationId: data.recommendationId, discoveryRange: data.discoveryRange, requiresEndpointSelection: true };
    }
    if (stage === "season_architecture") {
      const data = (value as { data: { productionBatches?: Array<{ episodeStart: number; episodeEnd: number }>; fiveEpisodeUnits?: Array<{ episodeStart: number; episodeEnd: number }>; unitBriefs?: Array<{ episodeStart: number; episodeEnd: number }> } }).data;
      const units = data.productionBatches ?? data.unitBriefs ?? data.fiveEpisodeUnits ?? [];
      const episodeHashes: Record<string, string> = {};
      for (const unit of units) {
        const unitHash = sha256(JSON.stringify(unit));
        for (let episode = unit.episodeStart; episode <= unit.episodeEnd; episode += 1) {
          episodeHashes[String(episode)] = unitHash;
        }
      }
      return {
        episodeNumbers: Object.keys(episodeHashes).map(Number).sort((a, b) => a - b),
        episodeHashes,
      };
    }
    if (stage === "episode_outline") {
      const episodes = (value as { data: { episodes: Array<{ episode: number }> } }).data.episodes;
      return {
        episodeNumbers: episodes.map((item) => item.episode),
        episodeHashes: Object.fromEntries(
          episodes.map((item) => [String(item.episode), sha256(JSON.stringify(item))]),
        ),
      };
    }
    if (stage === "unit_outline") {
      const data = (value as { data: { episodes: Array<{ episode: number }> } }).data;
      return {
        episodeNumbers: data.episodes.map((item) => item.episode),
        episodeHashes: Object.fromEntries(data.episodes.map((item) => [String(item.episode), sha256(JSON.stringify(item))])),
      };
    }
    if (stage === "episode_scene_plan" || stage === "single_episode_write") {
      const data = (value as { data: { episode: number } }).data;
      return { episodeNumbers: [data.episode] };
    }
    if (stage === "five_episode_write" || stage === "revision") {
      return { episodeNumbers: (value as { data: { scripts: Array<{ episode: number }> } }).data.scripts.map((item) => item.episode) };
    }
    if (stage === "shot_breakdown") {
      const data = (value as {
        data: {
          breakdownMode: ShotBreakdownMode;
          secondsPerShot: 15 | 30;
          episodes: Array<{ episode: number; shotCount: number }>;
        };
      }).data;
      return {
        episodeNumbers: data.episodes.map((item) => item.episode),
        breakdownMode: data.breakdownMode,
        secondsPerShot: data.secondsPerShot,
        shotCounts: Object.fromEntries(data.episodes.map((item) => [String(item.episode), item.shotCount])),
        downstream: ["storyboards", "assets", "grsai", "eight-panel", "video"],
      };
    }
    return { stage };
  }

  private compileTaskContext(
    projectId: string,
    stage: WritingStage,
    scopeKey: string,
    inputs: WritingArtifact[],
    runDir: string,
    reviewProfile?: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability",
  ) {
    if (!["episode_scene_plan", "five_episode_write", "single_episode_write", "revision", "adaptation_review"].includes(stage)) return null;
    const projectConfig = this.database.getAdaptationConfig(projectId)!;
    const isV4 = projectConfig.contractRevision === WRITING_CONTRACT_REVISION_V4;
    const start = Number(scopeKey.match(/\d+/)?.[0] ?? (isV4 ? 1 : 61));
    const end = stage === "episode_scene_plan" || stage === "single_episode_write" ? start : start + 4;
    const approvedHumanEditCalibration = isV4 ? null : this.humanApprovedEditCalibration(projectId);
    const readData = (kind: WritingArtifactKind) => {
      const artifact = inputs.find((item) => item.kind === kind);
      if (!artifact) return null;
      const envelope = JSON.parse(readFileSync(artifact.path, "utf8")) as { data?: Record<string, unknown> };
      return envelope.data ?? null;
    };
    const outline = readData("episode_outline") as {
      episodes?: Array<Record<string, unknown> & { episode: number; sourceEventIds?: string[]; characters?: string[] }>;
    } | null;
    const unitOutline = readData("unit_outline") as {
      unitId?: string; batchStart?: number; batchEnd?: number; storyCore?: string;
      coreConflict?: string; emotionalHook?: string;
      episodes?: Array<Record<string, unknown> & { episode: number; sourceEventIds?: string[]; speakingCharacters?: string[] }>;
    } | null;
    const batch = readData("episode_batch") as {
      batchStart?: number; batchEnd?: number; unitId?: string; batchStoryCore?: string;
      coreConflict?: string; emotionalHook?: string; scripts?: Array<Record<string, unknown> & {
        episode: number; sourceEventIds?: string[]; characters?: string[];
      }>;
    } | null;
    const outlineEpisodes = (unitOutline?.episodes ?? outline?.episodes ?? []).filter((item) => item.episode >= start && item.episode <= end);
    const batchEpisodes = (batch?.scripts ?? []).filter((item) => item.episode >= start && item.episode <= end);
    const expectedEpisodeCount = end - start + 1;
    const baseEpisodes = outlineEpisodes.length === expectedEpisodeCount ? outlineEpisodes : batchEpisodes;
    const episodes = baseEpisodes.map((episode) => normalizeEpisodeRuntimeForWriting(
      episode,
      this.database.getEpisodeWritingState(projectId, episode.episode)?.targetDurationSec,
    ));
    if (episodes.length !== expectedEpisodeCount) throw new Error(`无法为 ${scopeKey} 编译V3最小上下文：当前单元集纲缺失或范围不匹配`);
    const selectedEventIds = new Set(episodes.flatMap((item) => item.sourceEventIds ?? []));
    const rawGraph = readData("event_graph") as Record<string, unknown> | null;
    const graph = (isV4 && rawGraph
      ? {
          ...rawGraph,
          events: ((rawGraph.events as Array<Record<string, unknown>> | undefined) ?? []).map((event) => ({
            ...event,
            id: String(event.eventId ?? event.id),
            participants: (event.characters as string[] | undefined) ?? [],
            sourceSpanIds: ((event.evidence as Array<Record<string, unknown>> | undefined) ?? []).map((_, index) => `V4-${String(event.eventId ?? event.id)}-${index + 1}`),
            threadIds: [],
          })),
          sourceSpans: ((rawGraph.events as Array<Record<string, unknown>> | undefined) ?? []).flatMap((event) =>
            ((event.evidence as Array<Record<string, unknown>> | undefined) ?? []).map((evidence, index) => ({
              id: `V4-${String(event.eventId ?? event.id)}-${index + 1}`,
              sourceDocumentId: this.database.listSourceDocuments(projectId).find((item) => item.kind === "novel")?.id ?? "",
              chapterNumber: Number(evidence.chapter),
              sourceText: String(evidence.quote ?? ""),
              paragraphStart: 0, paragraphEnd: 0, sourceBeatIds: [],
            }))),
          edges: [], threads: [], causalLinks: [], seedInventory: [], macroEventCatalog: [], macroEventSelection: [],
        }
      : rawGraph) as {
      graphVersion?: number;
      sourceSpans?: SourceSpan[];
      events?: StoryEvent[];
      edges?: StoryEventEdge[];
      threads?: StoryThread[];
      causalLinks?: Array<{ fromEventId: string; toEventId: string }>;
      seedInventory?: Array<{ introductionEventId: string; payoffEventId: string | null }>;
      macroEventCatalog?: Array<{ id: string; sourceEventIds: string[] }>;
      macroEventSelection?: Array<{ macroEventId: string }>;
      tempoModel?: unknown;
    } | null;
    if (!graph?.events?.length || !graph.sourceSpans?.length) throw new Error("无法编译写作上下文：事件图数据缺失");
    const adjacentEdges = (graph.edges ?? []).filter((edge) =>
      selectedEventIds.has(edge.fromEventId) || selectedEventIds.has(edge.toEventId),
    );
    for (const edge of adjacentEdges) {
      if (["causes", "enables", "foreshadows", "pays_off", "requires_state"].includes(edge.type)) {
        selectedEventIds.add(edge.fromEventId);
        selectedEventIds.add(edge.toEventId);
      }
    }
    const events = graph.events.filter((event) => selectedEventIds.has(event.id));
    const causalLinks = (graph.causalLinks ?? []).filter((link) =>
      selectedEventIds.has(link.fromEventId) || selectedEventIds.has(link.toEventId),
    );
    const seedInventory = (graph.seedInventory ?? []).filter((seed) =>
      selectedEventIds.has(seed.introductionEventId) || Boolean(seed.payoffEventId && selectedEventIds.has(seed.payoffEventId)),
    );
    const selectedMacroIds = new Set((graph.macroEventSelection ?? []).map((item) => item.macroEventId));
    const macroEvents = (graph.macroEventCatalog ?? []).filter((item) =>
      selectedMacroIds.has(item.id) && item.sourceEventIds.some((id) => selectedEventIds.has(id)),
    );
    const spanIds = new Set(events.flatMap((event) => event.sourceSpanIds));
    const threadIds = new Set(events.flatMap((event) => event.threadIds));
    const sourceSpans = graph.sourceSpans.filter((span) => spanIds.has(span.id));
    const selectedChapterNumbersByDocument = new Map<string, Set<number>>();
    for (const span of sourceSpans) {
      const selected = selectedChapterNumbersByDocument.get(span.sourceDocumentId) ?? new Set<number>();
      selected.add(span.chapterNumber);
      selectedChapterNumbersByDocument.set(span.sourceDocumentId, selected);
    }
    const sourceChapters = [...selectedChapterNumbersByDocument.entries()]
      .flatMap(([documentId, chapterNumbers]) =>
        this.database
          .listSourceChapters(documentId)
          .filter((chapter) => chapterNumbers.has(chapter.chapterNumber))
          .map((chapter) => ({
            documentId: chapter.documentId,
            chapterNumber: chapter.chapterNumber,
            title: chapter.title,
            checksum: chapter.checksum,
            beats: chapter.beats,
          })),
      )
      .sort((left, right) => left.chapterNumber - right.chapterNumber);
    if (sourceChapters.length !== new Set(sourceSpans.map((span) => `${span.sourceDocumentId}:${span.chapterNumber}`)).size) {
      throw new Error("无法编译写作上下文：集纲引用章缺少完整原文章卡");
    }
    const threads = (graph.threads ?? []).filter((thread) => threadIds.has(thread.id));
    const selectedCharacters = new Set([
      ...(isV4 ? [] : ["张煜", "沈酥月", "小肥", "阿花", "阿珍"]),
      ...episodes.flatMap((episode) => (episode.characters as string[] | undefined) ?? (episode.speakingCharacters as string[] | undefined) ?? []),
      ...events.flatMap((event) => event.participants),
    ]);
    const calibration = isV4 ? null : readData("calibration") as Record<string, unknown> | null;
    const ep01To10ReferenceScripts = isV4 ? [] : this.database
      .listSourceDocuments(projectId)
      .filter((item) => {
        const episodeNumber = item.metadata.episodeNumber;
        return item.kind === "reference_script" &&
          typeof episodeNumber === "number" &&
          episodeNumber >= 1 && episodeNumber <= 10;
      })
      .sort((left, right) =>
        Number(left.metadata.episodeNumber) - Number(right.metadata.episodeNumber),
      )
      .map((item) => ({
        episode: item.metadata.episodeNumber,
        path: item.snapshotPath,
        sha256: item.checksum,
      }));
    const canon = readData("canon") as Record<string, unknown> | null;
    const canonOverrideArtifact = inputs.find((item) => item.kind === "canon_override");
    const canonOverride = canonOverrideArtifact
      ? (() => {
          const parsed = JSON.parse(readFileSync(canonOverrideArtifact.path, "utf8")) as Record<string, unknown> & { data?: Record<string, unknown> };
          return parsed.data ?? parsed;
        })()
      : null;
    const season = readData("season_plan") as {
      oneSentenceStoryCore?: unknown;
      storyEngine?: unknown;
      fiveEpisodeUnits?: Array<{ episodeStart?: number; episodeEnd?: number }>;
      relationshipGraph?: unknown;
      emotionalCurve?: unknown;
      endingDesign?: unknown;
    } | null;
    if (isV4) {
      const v4ScenePlans = inputs
        .filter((item) => item.kind === "episode_scene_plan")
        .map((item) => ({
          artifactId: item.id,
          checksum: item.checksum,
          data: (JSON.parse(readFileSync(item.path, "utf8")) as { data?: Record<string, unknown> }).data ?? null,
        }));
      const v4Context = {
        schemaVersion: WRITING_CONTRACT_REVISION_V4,
        contractRevision: WRITING_CONTRACT_REVISION_V4,
        projectId,
        scope: { startEpisode: start, endEpisode: end, stage },
        reviewProfile: reviewProfile ?? null,
        sourceIsolation: {
          allowedChapterStart: projectConfig.sourceChapterStart,
          allowedChapterEnd: projectConfig.sourceChapterEnd,
          priorSeasonPolicy: "none",
          allowOnlyEvidenceInsideApprovedRange: true,
        },
        authorityOrder: [
          "approved-source-range",
          "approved-v4-event-ledger",
          "approved-v4-canon",
          "approved-v4-architecture",
          "external-expression-benchmarks",
        ],
        capacityContract: {
          targetEpisodeSeconds: projectConfig.targetEpisodeSec,
          scenesPerEpisode: [2, 4],
          causalBeatsPerEpisode: [5, 8],
          requiresSituationTurn: true,
          requiresCostlyChoice: true,
          requiresResultHook: true,
          actionGranularity: projectConfig.actionGranularity,
        },
        referenceScriptStandard: {
          authority: "expression-quality-only",
          templates: REFERENCE_SCRIPT_TEMPLATE_FILES.slice(0, 3),
          analysis: REFERENCE_SCRIPT_TEMPLATE_FILES.slice(3),
          dialogueRule: "完整意图—回应—反击链优先；自然完整口语，不为凑回合拆成电报句。",
          actionRule: "站位、移动、攻防、道具、视线、停顿、身体反应、他人反动作与可见结果均须可拍。",
        },
        permissions: {
          mayChangeApprovedEventAssignment: false,
          mayChangeCharacterFate: false,
          mayUseOutOfRangeEvidence: false,
          mayApprove: false,
        },
        eventGraph: {
          sourceRange: rawGraph?.sourceRange,
          events,
          sourceSpans,
          sourceChapters,
          hookLedger: rawGraph?.hookLedger,
          deletionLedger: rawGraph?.deletionLedger,
          episodeCapacityMap: rawGraph?.episodeCapacityMap,
        },
        canon,
        storyKernel: readData("story_kernel"),
        conflictArchitecture: readData("conflict_architecture"),
        seasonPlan: readData("season_plan"),
        unitOutline,
        episodes,
        scenePlans: v4ScenePlans,
        scriptBatch: batch,
        immutableScriptInputs: inputs
          .filter((item) => item.kind === "episode_batch")
          .flatMap((item) => (item.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
          .filter((item) => item.path && item.sha256),
      };
      const path = join(runDir, "v4-writing-context.json");
      writeFileSync(path, JSON.stringify(v4Context, null, 2), { flag: "wx" });
      return path;
    }
    const filterCharacters = (items: unknown) => Array.isArray(items)
      ? items.filter((item) => {
          const text = JSON.stringify(item);
          return [...selectedCharacters].some((name) => text.includes(name));
        })
      : [];
    const memoryQuery = [...selectedCharacters, ...episodes.map((item) => String(item.coreEvent ?? ""))].join(" ");
    const context = {
      schemaVersion: "3.0",
      projectId,
      scope: { startEpisode: start, endEpisode: end, stage },
      authorityOrder: ["EP01–60人工批准正文", "完整原著人物底盘、行为逻辑、关系、声音与命运", "用户确认Canon", "V3故事核、冲突架构、季骨架、策略与单元", "三个用户优秀剧本模板（表达质量）", "Agent必要桥接"],
      referenceScriptStandard: {
        authority: "首要表达质量标尺，永久用于后续所有剧本与审稿；不覆盖本项目原著人物声音和Canon事实",
        templates: REFERENCE_SCRIPT_TEMPLATE_FILES.slice(0, 3),
        analysis: REFERENCE_SCRIPT_TEMPLATE_FILES.slice(3),
        sampleEpisodes: 208,
        observedMedians: { scenesPerEpisode: "1-2", dialogueTurnsPerEpisode: "8.5-18", performedHanCharactersPerEpisode: "433-542", actionHanCharactersPerEpisode: "150-175", dialogueCharactersPerLine: "13-14", p90CharactersPerLine: "37-44" },
        dialogueRule: "完整意图—回应—反击链优先；正常完整口语句不得为凑回合拆成电报式短句",
        capacityRule: "文字容量只防空稿；戏剧容量以单一主事件、三次以上实质局势变化、完整攻防和可见代价判断",
      },
      approvedHumanEditCalibration,
      permissions: {
        decisionLayer: "只提供已批准事件分配与改编决策，不写正文",
        executionLayer: "不得改变主线、事件分配、人物命运和宠物Canon",
        supervisionLayer: "只提交带TXT证据的问题，不覆盖作者稿",
      },
      graph: {
        graphVersion: graph.graphVersion,
        sourceSpans,
        sourceChapters,
        events,
        edges: adjacentEdges,
        causalLinks,
        seedInventory,
        macroEvents,
        tempoModel: graph.tempoModel,
        threads,
      },
      ep35Inheritance: calibration ? {
        qualityAuthority: "三个用户优秀剧本模板是表达质量金标；EP01–60批准正文承担已演事实、人设与连续性权威",
        qualityBenchmark: calibration.qualityBenchmark,
        ep01To10ReferenceScripts,
        styleDna: calibration.styleDna,
        transitionSnapshot: calibration.ep35TransitionSnapshot,
        legacyThreadLedger: start <= 40 ? calibration.legacyThreadLedger : [],
        repairObligations: start <= 40 ? calibration.repairObligations : [],
        conflicts: calibration.conflicts,
      } : null,
      storyKernel: readData("story_kernel"),
      conflictArchitecture: readData("conflict_architecture"),
      scenePlans: inputs
        .filter((item) => item.kind === "episode_scene_plan")
        .map((item) => ({ artifactId: item.id, checksum: item.checksum, data: (JSON.parse(readFileSync(item.path, "utf8")) as { data?: Record<string, unknown> }).data ?? null })),
      canon: canon ? {
        protagonistGate: canon.protagonistGate,
        petCanon: canon.petCanon,
        characters: filterCharacters(canon.characters),
        fullNovelCharacterCanon: filterCharacters(canon.fullNovelCharacterCanon),
        relationships: filterCharacters(canon.relationships),
        factions: canon.factions,
        injuries: canon.injuries,
        locations: canon.locations,
        resources: canon.resources,
        abilities: canon.abilities,
        repairObligations: canon.repairObligations,
        showRules: canon.showRules,
        foreshadowing: canon.foreshadowing,
        conflicts: canon.conflicts,
        futureCausalityProtections: canon.futureCausalityProtections,
        canonOverrides: [
          ...(Array.isArray(canon.canonOverrides) ? canon.canonOverrides : []),
          ...(Array.isArray(canonOverride?.decisions) ? canonOverride.decisions : []),
        ],
        mainlineDecisions: Array.isArray(canon.mainlineDecisions)
          ? canon.mainlineDecisions.filter((item) => selectedEventIds.has(String((item as { eventId?: unknown }).eventId ?? "")))
          : [],
      } : null,
      season: season ? {
        oneSentenceStoryCore: season.oneSentenceStoryCore,
        storyEngine: season.storyEngine,
        unit: season.fiveEpisodeUnits?.find((unit) => unit.episodeStart === start && unit.episodeEnd === end),
        relationshipGraph: season.relationshipGraph,
        emotionalCurve: season.emotionalCurve,
        endingDesign: season.endingDesign,
      } : null,
      unitOutline,
      episodes,
      scriptBatch: batch ? {
        batchStart: batch.batchStart,
        batchEnd: batch.batchEnd,
        unitId: batch.unitId,
        batchStoryCore: batch.batchStoryCore,
        coreConflict: batch.coreConflict,
        emotionalHook: batch.emotionalHook,
        adaptationExecutionAudit: (batch as Record<string, unknown>).adaptationExecutionAudit,
        scripts: (batch.scripts ?? []).map((script) => ({
          episode: script.episode,
          targetSeconds: script.targetSeconds,
          cleanTextPath: script.cleanTextPath,
          sourceEventIds: script.sourceEventIds,
          sourceSpanIds: script.sourceSpanIds,
          appliedAdaptationDecisionIds: script.appliedAdaptationDecisionIds,
          previousHookPayoff: script.previousHookPayoff,
          coreEvent: script.coreEvent,
          emotionalExplosion: script.emotionalExplosion,
          endHook: script.endHook,
          nextEpisodeObligation: script.nextEpisodeObligation,
        })),
      } : null,
      approvedMemory: [
        ...this.database.searchWritingMemories(projectId, `${projectId}:source-evidence`, memoryQuery, 10),
        ...this.database.searchWritingMemories(projectId, `${projectId}:approved-writing`, memoryQuery, 5),
      ],
      semanticMemory: {
        provider: "local-onnx",
        model: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
        isolationKeys: [`${projectId}:source-evidence`, `${projectId}:approved-writing`],
        searchCli: join(process.cwd(), "scripts", "dramaflow-memory-vectors.mjs"),
        authority: "recall-only-cannot-override-canon",
        fallback: "deterministic-cjk-ngram",
      },
      immutableScriptInputs: inputs
        .filter((item) => item.kind === "episode_batch")
        .flatMap((item) => (item.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
        .filter((item) => item.path && item.sha256),
    };
    // The isolated writer receives exactly one card later, so preserving the
    // complete approved Episode Card here does not broaden its context.  Do
    // not maintain a second hand-written allow-list: it previously dropped
    // sourceChapterStart/sourceChapterEnd and silently starved the writer of
    // the corresponding source chapters.
    const compactEpisodes = context.episodes.map((episode) => ({ ...episode }));
    const compactBenchmark = context.ep35Inheritance?.qualityBenchmark
      ? {
          authorityPolicy: (context.ep35Inheritance.qualityBenchmark as Record<string, unknown>).authorityPolicy,
          hardBenchmarks: (context.ep35Inheritance.qualityBenchmark as Record<string, unknown>).hardBenchmarks,
          dialogueRules: (context.ep35Inheritance.qualityBenchmark as Record<string, unknown>).dialogueRules,
          usageRule: (context.ep35Inheritance.qualityBenchmark as Record<string, unknown>).usageRule,
        }
      : null;
    const compactUnit = context.season?.unit
      ? (() => {
          const unit = context.season!.unit as Record<string, unknown>;
          return {
            unitId: unit.unitId,
            episodeStart: unit.episodeStart,
            episodeEnd: unit.episodeEnd,
            title: unit.title,
            storyCore: unit.storyCore,
            unitSynopsis: unit.unitSynopsis,
            coreConflict: unit.coreConflict,
            dramaticSpine: unit.dramaticSpine,
            unitDilemma: unit.unitDilemma,
            opponentCounterWant: unit.opponentCounterWant,
            antagonistMove: unit.antagonistMove,
            activeCast: unit.activeCast,
            causalEscalation: unit.causalEscalation,
            irreversibleChoice: unit.irreversibleChoice,
            concreteCost: unit.concreteCost,
            climax: unit.climax,
            emotionalHook: unit.emotionalHook,
            emotionalResidue: unit.emotionalResidue,
            comedyBeat: unit.comedyBeat,
            entryState: unit.entryState,
            exitState: unit.exitState,
            nextUnitHandoff: unit.nextUnitHandoff,
            sourceChapterRange: unit.sourceChapterRange,
            sourceEventIds: unit.sourceEventIds,
            sourceFunctions: unit.sourceFunctions,
            structuralAdaptations: unit.structuralAdaptations,
          };
        })()
      : null;
    const compactCanon = context.canon
      ? {
          ...context.canon,
          fullNovelCharacterCanon: context.canon.fullNovelCharacterCanon,
          repairObligations: context.canon.repairObligations,
          mainlineDecisions: context.canon.mainlineDecisions,
        }
      : null;
    const compactContext = stage === "adaptation_review"
      ? {
          ...context,
          graph: reviewProfile === "source-continuity"
            ? {
                graphVersion: context.graph.graphVersion,
                sourceSpans: context.graph.sourceSpans,
                sourceChapters: context.graph.sourceChapters,
                events: context.graph.events,
                causalLinks: context.graph.causalLinks,
                seedInventory: context.graph.seedInventory,
              }
            : { graphVersion: context.graph.graphVersion },
          ep35Inheritance: context.ep35Inheritance
            ? reviewProfile === "story-rhythm"
              ? {
                  qualityAuthority: context.ep35Inheritance.qualityAuthority,
                  qualityBenchmark: compactBenchmark,
                  styleDna: context.ep35Inheritance.styleDna,
                }
              : reviewProfile === "source-continuity"
                ? {
                    qualityAuthority: context.ep35Inheritance.qualityAuthority,
                    styleDna: context.ep35Inheritance.styleDna,
                    transitionSnapshot: context.ep35Inheritance.transitionSnapshot,
                    legacyThreadLedger: context.ep35Inheritance.legacyThreadLedger,
                    repairObligations: context.ep35Inheritance.repairObligations,
                    conflicts: context.ep35Inheritance.conflicts,
                  }
                : null
            : null,
          canon: reviewProfile === "story-rhythm" ? null : compactCanon,
          season: context.season
            ? {
                oneSentenceStoryCore: context.season.oneSentenceStoryCore,
                unit: compactUnit,
              }
            : null,
          episodes: compactEpisodes,
          approvedMemory: [],
          semanticMemory: undefined,
        }
      : {
          ...context,
          graph: {
            ...context.graph,
            macroEvents: undefined,
            tempoModel: undefined,
            threads: undefined,
            edges: undefined,
          },
          ep35Inheritance: context.ep35Inheritance
            ? {
                ...context.ep35Inheritance,
                qualityBenchmark: compactBenchmark,
                ep01To10ReferenceScripts: undefined,
                conflicts: undefined,
              }
            : null,
          canon: compactCanon,
          season: context.season
            ? {
                oneSentenceStoryCore: context.season.oneSentenceStoryCore,
                storyEngine: context.season.storyEngine,
                unit: compactUnit,
              }
            : null,
          episodes: compactEpisodes,
          approvedMemory: context.approvedMemory.slice(0, 5),
          semanticMemory: undefined,
        };
    const path = join(runDir, "compiled-writing-context.json");
    writeFileSync(path, JSON.stringify(compactContext, null, 2), { flag: "wx" });
    return path;
  }

  private compileHybridPlanningContext(
    projectId: string,
    stage: WritingStage,
    scopeKey: string,
    inputs: WritingArtifact[],
    runDir: string,
  ) {
    if (!["story_kernel", "conflict_architecture", "season_architecture", "architecture_review", "adaptation_strategy", "unit_outline", "cross_unit_review"].includes(stage)) return null;
    const projectConfig = this.database.getAdaptationConfig(projectId)!;
    const isV4 = projectConfig.contractRevision === WRITING_CONTRACT_REVISION_V4;
    const approvedHumanEditCalibration = isV4 ? null : this.humanApprovedEditCalibration(projectId);
    const readData = (kind: WritingArtifactKind) => {
      const artifact = inputs.find((item) => item.kind === kind);
      if (!artifact) return null;
      return (JSON.parse(readFileSync(artifact.path, "utf8")) as { data?: Record<string, unknown> }).data ?? null;
    };
    const graph = readData("event_graph") ?? {};
    const calibration = readData("calibration");
    const canon = readData("canon");
    const storyKernel = readData("story_kernel");
    const conflictArchitecture = readData("conflict_architecture");
    const planningCanonOverrideArtifact = inputs.find((item) => item.kind === "canon_override");
    const planningCanonOverride = planningCanonOverrideArtifact
      ? (() => {
          const parsed = JSON.parse(readFileSync(planningCanonOverrideArtifact.path, "utf8")) as Record<string, unknown> & { data?: Record<string, unknown> };
          return parsed.data ?? parsed;
        })()
      : null;
    const season = readData("season_plan");
    const strategy = readData("adaptation_strategy");
    const unitReviewFeedback = readData("cross_unit_review");
    if (isV4) {
      const seasonPlan = season as {
        episodes?: Array<Record<string, unknown> & { episode: number; sourceEventIds?: string[] }>;
        productionBatches?: Array<{ batchId?: string; episodeStart: number; episodeEnd: number }>;
      } | null;
      const batch = seasonPlan?.productionBatches?.find((item) => item.batchId === scopeKey)
        ?? seasonPlan?.productionBatches?.find((item) => {
          const requested = Number(scopeKey.match(/\d+/)?.[0] ?? 0);
          return requested > 0 && item.episodeStart === (requested - 1) * 5 + 1;
        })
        ?? null;
      const episodeStart = batch?.episodeStart ?? 1;
      const episodeEnd = batch?.episodeEnd ?? 5;
      const scopedEpisodes = stage === "unit_outline" || stage === "cross_unit_review"
        ? (seasonPlan?.episodes ?? []).filter((item) => item.episode >= episodeStart && item.episode <= episodeEnd)
        : seasonPlan?.episodes ?? [];
      const scopedEventIds = new Set(scopedEpisodes.flatMap((item) => item.sourceEventIds ?? []));
      const allEvents = ((graph.events ?? []) as Array<Record<string, unknown>>);
      const scopedEvents = scopedEventIds.size
        ? allEvents.filter((item) => scopedEventIds.has(String(item.eventId ?? item.id)))
        : allEvents;
      const chapterNumbers = new Set<number>();
      for (const event of scopedEvents) {
        const chapterStart = Number(event.chapterStart);
        const chapterEnd = Number(event.chapterEnd ?? chapterStart);
        for (let chapter = chapterStart; chapter <= chapterEnd; chapter += 1) chapterNumbers.add(chapter);
      }
      const novel = this.database.listSourceDocuments(projectId).find((item) => item.kind === "novel");
      const sourceChapters = novel
        ? this.database.listSourceChapters(novel.id)
            .filter((chapter) => chapterNumbers.has(chapter.chapterNumber))
            .map((chapter) => ({
              documentId: chapter.documentId,
              chapterNumber: chapter.chapterNumber,
              title: chapter.title,
              checksum: chapter.checksum,
              beats: chapter.beats,
            }))
        : [];
      const context = {
        schemaVersion: WRITING_CONTRACT_REVISION_V4,
        contractRevision: WRITING_CONTRACT_REVISION_V4,
        projectId,
        stage,
        scopeKey,
        sourceIsolation: {
          allowedChapterStart: projectConfig.sourceChapterStart,
          allowedChapterEnd: projectConfig.sourceChapterEnd,
          priorSeasonPolicy: "none",
          forbidden: ["excluded-source-range", "prior-season-scripts", "prior-season-canon", "prior-season-locations", "prior-season-hooks", "prior-season-emotional-arcs", "prior-season-cached-prompts"],
        },
        authorityOrder: ["用户批准的第221–638章范围", "V4事件覆盖账本", "V4新Canon", "V4改编策略与冲突架构", "用户外部优秀剧本表达标尺"],
        capacityContract: {
          targetEpisodeSeconds: projectConfig.targetEpisodeSec,
          scenesPerEpisode: [2, 4],
          causalBeatsPerEpisode: [5, 8],
          majorConflictArcEpisodes: [projectConfig.majorConflictArcMinEpisodes, projectConfig.majorConflictArcMaxEpisodes],
          requiresTurn: true,
          requiresCostlyChoice: true,
          requiresResultHook: true,
          actionGranularity: projectConfig.actionGranularity,
        },
        eventGraph: {
          sourceRange: graph.sourceRange,
          events: scopedEvents,
          deletionLedger: graph.deletionLedger,
          hookLedger: graph.hookLedger,
          episodeCapacityMap: graph.episodeCapacityMap,
          mainlineCoverageComplete: graph.mainlineCoverageComplete,
          unassignedMainlineEventIds: graph.unassignedMainlineEventIds,
          transferredCharacterFunctions: graph.transferredCharacterFunctions,
        },
        sourceChapters,
        canon,
        adaptationStrategy: strategy,
        storyKernel,
        conflictArchitecture,
        seasonPlan,
        architectureReview: readData("review_architecture"),
        currentBatch: batch,
        currentEpisodes: scopedEpisodes,
        currentUnitOutline: readData("unit_outline"),
        unitReviewFeedback,
        permissions: {
          canWriteScript: false,
          canApprove: false,
          mayGenerateCandidateOnly: true,
        },
      };
      const path = join(runDir, "v4-planning-context.json");
      writeFileSync(path, JSON.stringify(context, null, 2), { flag: "wx" });
      return path;
    }
    const start = Number(scopeKey.match(/\d+/)?.[0] ?? 0) >= 61
      ? Number(scopeKey.match(/\d+/)?.[0])
      : scopeKey.match(/^U(\d{2})$/i)
        ? 36 + (Number(scopeKey.match(/^U(\d{2})$/i)![1]) - 1) * 5
        : 0;
    const briefs = ((season?.unitBriefs ?? season?.fiveEpisodeUnits ?? []) as Array<Record<string, unknown>>);
    const currentBrief = briefs.find((brief) => Number(brief.episodeStart) === start) ?? null;
    const briefIndex = currentBrief ? briefs.indexOf(currentBrief) : -1;
    const eventIds = new Set((currentBrief?.sourceEventIds as string[] | undefined) ?? []);
    const structuralDecisionsForUnit = ((strategy?.structuralDecisions ?? []) as Array<Record<string, unknown>>).filter((decision) =>
      ((decision.targetEpisodes ?? []) as number[]).some((episode) => episode >= start && episode <= start + 4),
    );
    for (const decision of structuralDecisionsForUnit) {
      for (const eventId of (decision.sourceEventIds ?? []) as string[]) eventIds.add(eventId);
    }
    const sourceEventChapter = (eventId: string) => Number(eventId.match(/^SE-C(\d{4})-/)?.[1] ?? 0);
    const explicitEventChapters = [...eventIds].map(sourceEventChapter).filter((chapter) => chapter > 0);
    const unitChapterStart = explicitEventChapters.length ? Math.min(...explicitEventChapters) : null;
    const unitChapterEnd = explicitEventChapters.length ? Math.max(...explicitEventChapters) : null;
    // Macro events may be deliberately broad (for example a construction arc
    // spanning C097–C150). Expand only the atomic events inside this unit's
    // explicit source window; otherwise one overlapping macro floods a five-
    // episode task with dozens of unrelated chapters and defeats precise
    // source retrieval.
    const currentUnitId = String(currentBrief?.unitId ?? scopeKey).toUpperCase();
    const assignedMacroEventIds = new Set(
      ((season?.sourceMacroEventDisposition ?? []) as Array<Record<string, unknown>>)
        .filter((item) => String(item.assignedUnitId ?? "").toUpperCase() === currentUnitId && String(item.decision ?? "") !== "delete")
        .map((item) => String(item.macroEventId ?? ""))
        .filter(Boolean),
    );
    const resolvedAssignedMacroEventIds = new Set<string>();
    for (const macroEvent of (graph.macroEventCatalog ?? []) as Array<Record<string, unknown>>) {
      if (!assignedMacroEventIds.has(String(macroEvent.id ?? ""))) continue;
      resolvedAssignedMacroEventIds.add(String(macroEvent.id));
      const inWindow = ((macroEvent.sourceEventIds ?? []) as string[]).filter((eventId) => {
        if (unitChapterStart === null || unitChapterEnd === null) return true;
        const chapter = sourceEventChapter(eventId);
        return chapter >= unitChapterStart && chapter <= unitChapterEnd;
      });
      if (inWindow.length === 0) continue;
      for (const eventId of inWindow) eventIds.add(eventId);
    }
    const missingMacroEventIds = [...assignedMacroEventIds].filter((id) => !resolvedAssignedMacroEventIds.has(id));
    if (stage === "unit_outline" && missingMacroEventIds.length) {
      throw new Error(`五集单元分配的完整宏事件不存在：${missingMacroEventIds.join("、")}`);
    }
    const graphEvents = (graph.events ?? []) as Array<Record<string, unknown>>;
    const availableEventIds = new Set(graphEvents.map((event) => String(event.id)));
    const missingAtomicEventIds = [...eventIds].filter((id) => !availableEventIds.has(id));
    if (stage === "unit_outline" && missingAtomicEventIds.length) {
      throw new Error(`五集单元引用的原著事件不存在：${missingAtomicEventIds.join("、")}`);
    }
    const events = graphEvents.filter((event) => eventIds.has(String(event.id)));
    const spanIds = new Set(events.flatMap((event) => (event.sourceSpanIds as string[] | undefined) ?? []));
    const spans = ((graph.sourceSpans ?? []) as Array<Record<string, unknown>>).filter((span) => spanIds.has(String(span.id)));
    const chapterNumbersByDocument = new Map<string, Set<number>>();
    for (const span of spans) {
      const documentId = String(span.sourceDocumentId ?? "");
      if (!documentId) continue;
      const numbers = chapterNumbersByDocument.get(documentId) ?? new Set<number>();
      numbers.add(Number(span.chapterNumber));
      chapterNumbersByDocument.set(documentId, numbers);
    }
    const sourceChapters = [...chapterNumbersByDocument.entries()].flatMap(([documentId, chapterNumbers]) =>
      this.database.listSourceChapters(documentId)
        .filter((chapter) => chapterNumbers.has(chapter.chapterNumber))
        .map((chapter) => ({
          documentId: chapter.documentId,
          chapterNumber: chapter.chapterNumber,
          title: chapter.title,
          checksum: chapter.checksum,
          beats: chapter.beats,
        })),
    ).sort((left, right) => left.chapterNumber - right.chapterNumber);
    if (sourceChapters.length !== [...chapterNumbersByDocument.values()].reduce((sum, numbers) => sum + numbers.size, 0)) {
      throw new Error("五集单元上下文缺少对应原文章全文，禁止只凭事件摘要生成集纲");
    }
    const previousUnit = start > 61
      ? this.database.listWritingArtifacts(projectId, "unit_outline")
          .filter((item) => item.contractRevision === WRITING_CONTRACT_REVISION && item.status === "approved")
          .find((item) => ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(start - 1))
      : undefined;
    const previousUnitData = previousUnit
      ? (JSON.parse(readFileSync(previousUnit.path, "utf8")) as { data?: Record<string, unknown> }).data
      : null;
    const previousApprovedBatch = start > 60
      ? this.database.listWritingArtifacts(projectId, "episode_batch")
          .filter((item) => item.status === "approved")
          .find((item) => ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(start - 1))
      : undefined;
    const previousApprovedFinalText = ((previousApprovedBatch?.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
      .find((item) => Number(basename(item.path ?? "").match(/EP(\d{3})/i)?.[1] ?? 0) === start - 1) ?? null;
    const currentApprovedBatch = stage === "unit_outline"
      ? this.database.listWritingArtifacts(projectId, "episode_batch")
          .filter((item) => item.status === "approved")
          .find((item) => {
            const numbers = (item.metadata.episodeNumbers as number[] | undefined) ?? [];
            return numbers.length === 5 && numbers.every((episode, index) => episode === start + index);
          })
      : undefined;
    const currentApprovedScripts = ((currentApprovedBatch?.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
      .map((item) => {
        if (!item.path || !existsSync(item.path)) return null;
        const bytes = readFileSync(item.path);
        if (item.sha256 && sha256(bytes) !== item.sha256) {
          throw new Error(`当前单元批准TXT校验和不匹配：${item.path}`);
        }
        return {
          episode: Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0),
          path: item.path,
          sha256: sha256(bytes),
          text: bytes.toString("utf8"),
        };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const approvedPlanningHistory = ["season_architecture", "architecture_review", "adaptation_strategy"].includes(stage)
      ? this.database.listWritingArtifacts(projectId, "episode_batch")
          .filter((item) => item.status === "approved")
          .map((item) => ({
            artifact: item,
            episodes: ((item.metadata.episodeNumbers as number[] | undefined) ?? []).map(Number).sort((a, b) => a - b),
          }))
          .filter((item) => item.episodes.length === 5)
          .sort((left, right) => left.episodes[0] - right.episodes[0])
          .map(({ artifact: item, episodes }) => ({
            artifactId: item.id,
            scopeKey: item.scopeKey,
            checksum: item.checksum,
            episodeNumbers: episodes,
            authority: "human-approved-immutable-history",
            scripts: ((item.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
              .map((file) => {
                if (!file.path || !existsSync(file.path)) return null;
                const bytes = readFileSync(file.path);
                if (file.sha256 && sha256(bytes) !== file.sha256) {
                  throw new Error(`批准TXT校验和不匹配：${file.path}`);
                }
                return {
                  episode: Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0),
                  sha256: sha256(bytes),
                  text: bytes.toString("utf8"),
                };
              })
              .filter((file): file is NonNullable<typeof file> => Boolean(file))
              .sort((left, right) => left.episode - right.episode),
          }))
      : [];
    const reviewedUnits = stage === "cross_unit_review"
      ? inputs.filter((item) => item.kind === "unit_outline" &&
          item.contractRevision === (isV4 ? WRITING_CONTRACT_REVISION_V4 : WRITING_CONTRACT_REVISION) &&
          (isV4 ? this.isUsableUpstreamArtifact(item) : item.status === "approved"))
          .map((item) => validateWritingOutput("unit_outline", JSON.parse(readFileSync(item.path, "utf8"))).data)
      : [];
    const historicalApprovedBoundaries = stage === "cross_unit_review"
      ? inputs.filter((item) => item.kind === "episode_batch" && item.status === "approved")
          .map((item) => ({
            artifactId: item.id,
            scopeKey: item.scopeKey,
            checksum: item.checksum,
            episodeNumbers: (item.metadata.episodeNumbers as number[] | undefined) ?? [],
            scripts: ((item.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
              .map((file) => {
                if (!file.path || !existsSync(file.path)) return null;
                const bytes = readFileSync(file.path);
                if (file.sha256 && sha256(bytes) !== file.sha256) {
                  throw new Error(`跨单元监督批准TXT校验和不匹配：${file.path}`);
                }
                return {
                  episode: Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0),
                  sha256: sha256(bytes),
                  text: bytes.toString("utf8"),
                };
              })
              .filter((file): file is NonNullable<typeof file> => Boolean(file))
              .sort((left, right) => left.episode - right.episode),
          }))
      : approvedPlanningHistory.length
        ? approvedPlanningHistory
      : stage === "unit_outline" && currentApprovedBatch
        ? [{
            artifactId: currentApprovedBatch.id,
            scopeKey: currentApprovedBatch.scopeKey,
            checksum: currentApprovedBatch.checksum,
            episodeNumbers: (currentApprovedBatch.metadata.episodeNumbers as number[] | undefined) ?? [],
            authority: "human-approved-immutable-history",
            scripts: currentApprovedScripts,
          }]
        : [];
    const compactMacroEventCatalog = ((graph.macroEventCatalog ?? []) as Array<Record<string, unknown>>).map((event) => ({
      id: event.id,
      title: event.title,
      chapterStart: event.chapterStart,
      chapterEnd: event.chapterEnd,
      sourceEventIds: event.sourceEventIds,
      participants: event.participants,
      protagonistRelevance: event.protagonistRelevance,
      protagonistReason: event.protagonistReason,
      completeEvent: event.completeEvent,
      stateChanges: event.stateChanges,
      plotAdvance: event.plotAdvance,
      conflictSystem: event.conflictSystem,
      gratificationEngine: event.gratificationEngine,
      audienceValue: event.audienceValue,
      scores: event.scores,
      adaptationRecommendation: event.adaptationRecommendation,
    }));
    const strategicGraph = stage === "cross_unit_review"
      ? { seedInventory: graph.seedInventory, tempoModel: graph.tempoModel }
      : {
          macroEventCatalog: compactMacroEventCatalog,
          macroEventSelection: graph.macroEventSelection,
          threads: graph.threads,
          causalLinks: graph.causalLinks,
          seedInventory: graph.seedInventory,
          tempoModel: graph.tempoModel,
        };
    const context = {
      schemaVersion: WRITING_CONTRACT_REVISION,
      stage,
      scopeKey,
      authorityOrder: ["用户明确决定", "EP01–60人工批准正文", "完整原著人物内核/行为逻辑/关系/台词声音/命运", "批准Canon", "V3故事核与冲突架构", "全季骨架与改编策略", "用户优秀剧本表达标尺", "Agent必要桥接"],
      toonflowHybridCore: {
        densities: ["emotion", "information", "plot"],
        expectation: ["establish", "break", "stronger-new-expectation"],
        goldenEpisode: ["continuity", "escalation", "value-change", "next-hook"],
        conflictLadder: ["ordinary-obstacle", "incompatible-choice", "reasonable-dilemma", "worse-consequence-caused-by-protagonist"],
        psychologicalPayoffs: ["advantage", "belonging", "order"],
        emotionSpring: ["suppression", "false-relief", "more-pressure", "counter-chip", "visible-payoff"],
      },
      projectOverrides: {
        protagonists: ["张煜", "沈酥月"], pets: ["小肥（猎隼雏鸟）", "阿花（小雪豹）", "阿珍（猞猁）"],
        petIdentityPolicy: "固定三宠只限制永久宠物身份；白化骆驼等原著阶段动物若直接改变双主角的冲突、选择、运输、资源或伏笔，必须保留，不得仅因三宠规则删除",
        stageAnimalPolicy: "阶段野生动物可以短时受控、协助、对抗、提供兽道或完成一次运输试验；不得无代价长期跟队或被收编为第四只永久宠物",
        canonOverridePrecedence: "canon.canonOverrides中的用户确认决定高于season与strategy内的旧结构决定；发生冲突时必须执行覆盖决定并在结构审计中指出被覆盖的旧条款",
        abilityCost: "只有张煜明确主动使用全真心法并因透支失力后，才允许脚软下跪；奔跑、紧张、普通伤势和普通战斗不得触发，且不得每集重复",
        violence: "允许打斗和轻伤；血液最多轻微渗出一滴",
        branchGate: "只删除与双主角无互动且删除后主线不变的独立支线；能阻碍、带价帮助、提供筹码、改变关系或制造动作笑点的配角保留",
      },
      approvedHumanEditCalibration,
      graph: stage === "unit_outline"
        ? { events, sourceSpans: spans, sourceChapters, causalLinks: (graph.causalLinks as Array<Record<string, unknown>> | undefined)?.filter((link) => eventIds.has(String(link.fromEventId)) || eventIds.has(String(link.toEventId))), seedInventory: graph.seedInventory }
        : strategicGraph,
      calibration: calibration ? { ep60TransitionSnapshot: calibration.ep60TransitionSnapshot ?? calibration.transitionSnapshot, legacyThreadLedger: calibration.legacyThreadLedger, repairObligations: calibration.repairObligations, styleDna: calibration.styleDna } : null,
      canon: canon ? {
        characters: canon.characters,
        fullNovelCharacterCanon: canon.fullNovelCharacterCanon,
        relationships: canon.relationships,
        factions: canon.factions,
        injuries: canon.injuries,
        locations: canon.locations,
        resources: canon.resources,
        abilities: canon.abilities,
        petCanon: canon.petCanon,
        repairObligations: canon.repairObligations,
        showRules: canon.showRules,
        foreshadowing: canon.foreshadowing,
        conflicts: canon.conflicts,
        futureCausalityProtections: canon.futureCausalityProtections,
        canonOverrides: [
          ...(Array.isArray(canon.canonOverrides) ? canon.canonOverrides : []),
          ...(Array.isArray(planningCanonOverride?.decisions) ? planningCanonOverride.decisions : []),
        ],
      } : null,
      storyKernel,
      conflictArchitecture,
      season,
      strategy,
      unitReviewFeedback: stage === "unit_outline" ? unitReviewFeedback : null,
      reviewedUnits,
      historicalApprovedBoundaries,
      currentUnitBrief: currentBrief,
      assignedCompleteMacroEventIds: stage === "unit_outline" ? [...assignedMacroEventIds] : [],
      approvedStructuralDecisionsForUnit: stage === "unit_outline" ? structuralDecisionsForUnit : [],
      previousUnitArtifact: previousUnit
        ? {
            artifactId: previousUnit.id,
            scopeKey: previousUnit.scopeKey,
            version: previousUnit.version,
            checksum: previousUnit.checksum,
          }
        : null,
      previousUnitExit: previousUnitData
        ? { unitId: previousUnitData.unitId, exitState: previousUnitData.exitState, nextUnitObligation: previousUnitData.nextUnitObligation }
        : previousApprovedBatch
          ? {
              unitId: briefIndex > 0 ? briefs[briefIndex - 1]?.unitId : null,
              source: `${previousApprovedBatch.scopeKey} approved episode boundary`,
              approvedBatchArtifactId: previousApprovedBatch.id,
              approvedBatchChecksum: previousApprovedBatch.checksum,
              finalEpisodeText: previousApprovedFinalText,
              exitState: briefIndex > 0 ? briefs[briefIndex - 1]?.exitState : null,
              nextUnitObligation: currentBrief?.entryState ?? null,
            }
        : null,
      nextUnitBrief: briefIndex >= 0 ? briefs[briefIndex + 1] ?? null : null,
      unitGenerationRule: stage === "unit_outline"
        ? currentApprovedBatch
          ? "本次只反向校准当前五集人工批准TXT：Episode Cards必须逐集忠实记录已发生的事件、冲突、选择和结果，不得用新版规划改写批准正文，也不得生成其他单元"
          : "本次只生成一个五集单元；不得偷写或总结其他单元"
        : null,
    };
    const path = join(runDir, "hybrid-planning-context.json");
    writeFileSync(path, JSON.stringify(context, null, 2), { flag: "wx" });
    return path;
  }

  private persistStructuredArtifact(stage: WritingStage, artifact: WritingArtifact, value: unknown) {
    const envelope = value as { projectId: string; data: Record<string, unknown> };
    if (envelope.data.contractRevision === WRITING_CONTRACT_REVISION_V4) return;
    if (stage === "source_index") {
      const data = envelope.data as unknown as {
        graphVersion: number;
        semanticRevision: "2.1" | "2.2";
        sourceDocumentId: string;
        sourceDocumentSha256: string;
        sourceSpans: SourceSpan[];
        events: StoryEvent[];
        edges: StoryEventEdge[];
        threads: StoryThread[];
        keyEventSelection: StoryKeyEvent[];
        animalFunctionTransfers: AnimalFunctionTransfer[];
      };
      const source = this.database.listSourceDocuments(artifact.projectId).find((item) => item.id === data.sourceDocumentId && item.kind === "novel");
      if (!source || source.checksum !== data.sourceDocumentSha256) {
        throw new Error("事件图引用的原著快照或校验和不匹配");
      }
      this.database.replaceStoryGraph({
        projectId: artifact.projectId,
        graphVersion: data.graphVersion,
        semanticRevision: data.semanticRevision,
        sourceArtifactId: artifact.id,
        serverVerification: {
          contract: `Graph-V${data.semanticRevision}`,
          sourceArtifactChecksum: artifact.checksum,
          independentlyRecomputed: true,
          checks: ["immutable-source-sha256", "chapter-substring", "span-sha256", "quote-membership"],
        },
        sourceSpans: data.sourceSpans,
        events: data.events,
        edges: data.edges,
        threads: data.threads,
        keyEvents: data.keyEventSelection,
        animalFunctionTransfers: data.animalFunctionTransfers,
      });
      for (const span of data.sourceSpans) {
        this.database.upsertWritingMemory({
          id: `MEM-${span.id}`,
          projectId: artifact.projectId,
          isolationKey: `${artifact.projectId}:source-evidence`,
          kind: "source_evidence",
          content: span.sourceText,
          summary: `第${span.chapterNumber}章 原文跨度 ${span.paragraphStart}-${span.paragraphEnd}`,
          terms: memoryTerms(span.sourceText, 120),
          sourceArtifactId: artifact.id,
          sourceDocumentId: span.sourceDocumentId,
          episodeNumber: null,
          approved: false,
        });
      }
      return;
    }
    if (stage === "script_calibration") {
      const snapshot = (envelope.data as { ep35TransitionSnapshot: EntityStateSnapshot }).ep35TransitionSnapshot;
      this.database.saveEntityStateSnapshot({ ...snapshot, sourceArtifactId: artifact.id });
      return;
    }
    if (stage === "story_bible") {
      const data = envelope.data as unknown as { graphVersion: number; mainlineDecisions: AdaptationDecisionV2[] };
      this.database.replaceAdaptationDecisions(artifact.projectId, data.graphVersion, data.mainlineDecisions);
      return;
    }
    if (stage === "episode_outline") {
      const data = envelope.data as unknown as { graphVersion: number; allocations: EpisodeEventAllocation[] };
      this.database.replaceEpisodeEventAllocations(artifact.projectId, data.graphVersion, data.allocations);
    }
  }

  private validateGraphSourceEvidence(projectId: string, value: unknown) {
    const data = (value as { data: {
      sourceDocumentId: string;
      sourceDocumentSha256: string;
      sourceSpans: SourceSpan[];
      events: StoryEvent[];
    } }).data;
    const source = this.database.listSourceDocuments(projectId).find((item) => item.id === data.sourceDocumentId && item.kind === "novel");
    if (!source || source.checksum !== data.sourceDocumentSha256 || sha256(readFileSync(source.snapshotPath)) !== source.checksum) {
      throw new Error("事件图原著快照或摘要不匹配");
    }
    const normalized = decodeText(readFileSync(source.snapshotPath)).replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
    const chapters = new Map(parseNovelChapters(source.id, source.checksum, normalized, 1, 959).map((chapter) => [chapter.chapterNumber, normalized.slice(chapter.startOffset, chapter.endOffset)]));
    const spans = new Map(data.sourceSpans.map((span) => [span.id, span]));
    for (const span of data.sourceSpans) {
      const chapterText = chapters.get(span.chapterNumber);
      const paragraphSlice = chapterText?.split("\n").slice(span.paragraphStart, span.paragraphEnd + 1).join("\n");
      if (sha256(span.sourceText) !== span.checksum || !chapterText?.includes(span.sourceText) || paragraphSlice !== span.sourceText) {
        throw new Error(`原文跨度不是声明章节的逐字子串或校验和错误：${span.id}`);
      }
      if (span.sourceBeatIds.length === 0) throw new Error(`原文跨度缺少稳定 sourceBeatId：${span.id}`);
    }
    for (const event of data.events) {
      const sourceText = event.sourceSpanIds.map((id) => spans.get(id)?.sourceText ?? "").join("\n");
      if (!sourceText.includes(event.evidenceQuote)) throw new Error(`事件逐字证据不在原文跨度内：${event.id}`);
    }
  }

  private validateDurations(projectId: string, stage: WritingStage, value: unknown, mutateEpisodeState = true) {
    if (stage === "season_architecture") {
      const revision = (value as { data?: { contractRevision?: string } }).data?.contractRevision;
      if (revision === WRITING_CONTRACT_REVISION || revision === WRITING_CONTRACT_REVISION_V4) return;
      const budget = this.budget(projectId);
      const data = (value as {
        data: {
          first35DurationSeconds: number;
          remainingDurationSeconds: number;
        };
      }).data;
      if (
        data.first35DurationSeconds !== budget.knownRuntimeSec ||
        data.remainingDurationSeconds !== budget.remainingSec
      ) {
        throw new Error("季规划时长与当前实际成片/剧本预算不一致");
      }
      return;
    }
    if (stage === "episode_outline" || stage === "unit_outline") {
      const episodes = (value as {
        data: { episodes: Array<{ episode: number; targetSeconds: number }> };
      }).data.episodes;
      for (const episode of episodes) {
        const expected = this.database.getEpisodeWritingState(
          projectId,
          episode.episode,
        )?.targetDurationSec;
        if (expected == null || episode.targetSeconds !== expected) {
          throw new Error(`EP${episode.episode} 集纲目标时长与当前预算不一致`);
        }
      }
      return;
    }
    if (stage !== "five_episode_write" && stage !== "revision" && stage !== "single_episode_write") return;
    const data = (value as { data: { scripts?: Array<{ episode: number; estimatedSeconds: number; targetSeconds: number }>; episode?: number; estimatedSeconds?: number; targetSeconds?: number } }).data;
    if ((data as { contractRevision?: string }).contractRevision === WRITING_CONTRACT_REVISION_V4) return;
    const episodes = data.scripts ?? [{ episode: Number(data.episode), estimatedSeconds: Number(data.estimatedSeconds), targetSeconds: Number(data.targetSeconds) }];
    for (const episode of episodes) {
      const state = this.database.getEpisodeWritingState(projectId, episode.episode);
      if (episode.estimatedSeconds < 55 || episode.estimatedSeconds > 145) {
        throw new Error(`EP${episode.episode} 估时 ${episode.estimatedSeconds} 秒，超出自动候选明显异常范围 55–145 秒`);
      }
      if (state?.targetDurationSec != null && Math.abs(episode.targetSeconds - state.targetDurationSec) > 0.01) {
        throw new Error(`EP${episode.episode} 目标时长与批准集纲不一致`);
      }
      if (mutateEpisodeState) {
        this.database.upsertEpisodeWritingState(projectId, episode.episode, {
          estimatedDurationSec: episode.estimatedSeconds,
          status: "awaiting_human",
        });
      }
    }
  }

  private validateReviewEvidence(
    value: unknown,
    inputs: Array<{ kind?: string; path: string; sha256: string }>,
  ) {
    const data = (value as {
      data: {
        reviewedTextFiles: Array<{ episode: number; path: string; sha256: string }>;
        issues: Array<{ episode: number; textPath: string; evidence: string; evidenceSha256: string }>;
        independentSceneChainAudit?: Array<{
          episode: number;
          evidencePoints: Array<{ evidence: string; evidenceSha256: string }>;
        }>;
      };
    }).data;
    const immutableTexts = new Map(
      inputs
        .filter((item) => item.kind?.endsWith("-script-text"))
        .map((item) => [resolve(item.path), item.sha256]),
    );
    const reviewedPaths = data.reviewedTextFiles.map((file) => resolve(file.path));
    if (immutableTexts.size !== 5 || new Set(reviewedPaths).size !== 5 ||
        reviewedPaths.some((path) => !immutableTexts.has(path)) ||
        [...immutableTexts.keys()].some((path) => !reviewedPaths.includes(path))) {
      throw new Error("审稿必须完整且唯一地映射 manifest 声明的五集 TXT");
    }
    for (const file of data.reviewedTextFiles) {
      const path = resolve(file.path);
      const filenameEpisode = Number(basename(path).match(/EP(\d{3})\.txt$/i)?.[1] ?? 0);
      if (filenameEpisode !== file.episode) throw new Error(`EP${file.episode} 的审稿 TXT 文件名不匹配`);
      if (immutableTexts.get(path) !== file.sha256 || !existsSync(path) || sha256(readFileSync(path)) !== file.sha256) {
        throw new Error(`审稿没有引用 manifest 内的真实 TXT：EP${file.episode}`);
      }
    }
    for (const issue of data.issues) {
      const path = resolve(issue.textPath);
      const declared = data.reviewedTextFiles.find((file) => file.episode === issue.episode && resolve(file.path) === path);
      if (!declared) throw new Error(`问题 ${issue.episode} 的正文路径不属于本次审稿`);
      const text = readFileSync(path, "utf8");
      if (!text.includes(issue.evidence) || sha256(issue.evidence) !== issue.evidenceSha256) {
        throw new Error(`EP${issue.episode} 的审稿证据无法在真实 TXT 中定位`);
      }
    }
    for (const audit of data.independentSceneChainAudit ?? []) {
      const declared = data.reviewedTextFiles.find((file) => file.episode === audit.episode);
      if (!declared) throw new Error(`EP${audit.episode} 的独立场景链审计没有对应真实TXT`);
      const text = readFileSync(resolve(declared.path), "utf8");
      if (audit.evidencePoints.length < 5) throw new Error(`EP${audit.episode} 独立场景链证据不足五处`);
      for (const point of audit.evidencePoints) {
        if (!text.includes(point.evidence) || sha256(point.evidence) !== point.evidenceSha256) {
          throw new Error(`EP${audit.episode} 的独立场景链证据无法在真实TXT中定位`);
        }
      }
    }
  }

  private validateAdaptationDecisionFlow(stage: WritingStage, value: unknown, inputArtifactIds: string[]) {
    const readInputData = (kind: WritingArtifactKind) => {
      const artifact = inputArtifactIds
        .map((id) => this.database.getWritingArtifact(id))
        .find((item) => item?.kind === kind);
      if (!artifact || !existsSync(artifact.path)) return null;
      return (JSON.parse(readFileSync(artifact.path, "utf8")) as { data?: Record<string, unknown> }).data ?? null;
    };
    const output = (value as { data: Record<string, unknown> }).data;

    if (stage === "unit_outline") {
      type Decision = {
        decisionId: string;
        operation: string;
        sourceEventIds: string[];
        targetEpisodes: number[];
        exactChange: string;
      };
      const strategy = readInputData("adaptation_strategy") as { structuralDecisions?: Decision[] } | null;
      const unitDecisions = (output.structuralDecisions as Decision[] | undefined) ?? [];
      const episodes = (output.episodes as Array<{ episode: number; approvedStructuralDecisionIds?: string[] }> | undefined) ?? [];
      const strategyById = new Map((strategy?.structuralDecisions ?? []).map((decision) => [decision.decisionId, decision]));
      const unitById = new Map<string, Decision>();
      const identity = (decision: Decision) => JSON.stringify({
        operation: decision.operation,
        sourceEventIds: [...decision.sourceEventIds].sort(),
        targetEpisodes: [...decision.targetEpisodes].sort((left, right) => left - right),
        exactChange: decision.exactChange.trim(),
      });
      for (const decision of unitDecisions) {
        if (unitById.has(decision.decisionId)) throw new Error(`五集单元重复声明结构性改编决策 ${decision.decisionId}`);
        unitById.set(decision.decisionId, decision);
        const approved = strategyById.get(decision.decisionId);
        if (approved && identity(approved) !== identity(decision)) {
          throw new Error(`结构性改编决策 ${decision.decisionId} 内容漂移：同一编号不能换成另一件事`);
        }
      }
      const consumed = new Map<string, number[]>();
      for (const episode of episodes) {
        for (const decisionId of episode.approvedStructuralDecisionIds ?? []) {
          if (!unitById.has(decisionId)) throw new Error(`EP${episode.episode} 引用了单元未声明的结构性改编决策 ${decisionId}`);
          consumed.set(decisionId, [...(consumed.get(decisionId) ?? []), episode.episode]);
        }
      }
      for (const decision of unitDecisions) {
        // A project-level structural decision may intentionally span more
        // than one five-episode unit (for example EP051-060). Each unit must
        // consume exactly its own intersection, never pretend to consume
        // future episodes and never drop the decision locally.
        const episodeNumbers = episodes.map((episode) => episode.episode);
        const unitStart = Math.min(...episodeNumbers);
        const unitEnd = Math.max(...episodeNumbers);
        const expected = [...decision.targetEpisodes]
          .filter((episode) => episode >= unitStart && episode <= unitEnd)
          .sort((left, right) => left - right);
        const actual = [...(consumed.get(decision.decisionId) ?? [])].sort((left, right) => left - right);
        if (expected.length !== actual.length || expected.some((episode, index) => episode !== actual[index])) {
          throw new Error(`${decision.decisionId} 没有被Episode Cards在目标集数中逐项消费`);
        }
      }
      return;
    }

    if (stage === "episode_outline") {
      const season = readInputData("season_plan") as {
        fiveEpisodeUnits?: Array<{
          structuralAdaptations?: Array<{ decisionId: string; targetEpisodes: number[] }>;
        }>;
      } | null;
      const expected = new Map<string, number[]>();
      for (const unit of season?.fiveEpisodeUnits ?? []) {
        for (const decision of unit.structuralAdaptations ?? []) expected.set(decision.decisionId, decision.targetEpisodes);
      }
      const episodes = (output.episodes as Array<{ episode: number; appliedAdaptationDecisionIds: string[] }>) ?? [];
      const consumed = new Map<string, number[]>();
      for (const episode of episodes) {
        for (const id of episode.appliedAdaptationDecisionIds) {
          if (!expected.has(id)) throw new Error(`EP${episode.episode} 引用了季规划不存在的结构性改编决策 ${id}`);
          consumed.set(id, [...(consumed.get(id) ?? []), episode.episode]);
        }
      }
      for (const [id, targets] of expected) {
        const actual = consumed.get(id) ?? [];
        if (targets.length !== actual.length || targets.some((episode) => !actual.includes(episode))) {
          throw new Error(`${id} 没有被集纲在批准集数中完整消费`);
        }
      }
      return;
    }

    if (stage === "five_episode_write" || stage === "revision") {
      if (output.contractRevision === WRITING_CONTRACT_REVISION) {
        const unitOutline = readInputData("unit_outline") as {
          episodes?: Array<{ episode: number; approvedStructuralDecisionIds?: string[] }>;
        } | null;
        const expectedByEpisode = new Map((unitOutline?.episodes ?? []).map((episode) => [
          episode.episode,
          episode.approvedStructuralDecisionIds ?? [],
        ]));
        const scripts = (output.scripts as Array<{ episode: number; adaptationDecisionIds?: string[] }>) ?? [];
        for (const script of scripts) {
          const expected = expectedByEpisode.get(script.episode) ?? [];
          const actual = script.adaptationDecisionIds ?? [];
          if (expected.length !== actual.length || expected.some((id) => !actual.includes(id))) {
            throw new Error(`EP${script.episode} V2剧本没有按单元集纲传递结构性改编决策`);
          }
        }
        return;
      }
      const outline = readInputData("episode_outline") as {
        episodes?: Array<{ episode: number; appliedAdaptationDecisionIds?: string[] }>;
      } | null;
      const expectedByEpisode = new Map((outline?.episodes ?? []).map((episode) => [episode.episode, episode.appliedAdaptationDecisionIds ?? []]));
      const scripts = (output.scripts as Array<{ episode: number; appliedAdaptationDecisionIds?: string[] }>) ?? [];
      for (const script of scripts) {
        const expected = expectedByEpisode.get(script.episode) ?? [];
        const actual = script.appliedAdaptationDecisionIds ?? [];
        if (expected.length !== actual.length || expected.some((id) => !actual.includes(id))) {
          throw new Error(`EP${script.episode} 剧本没有按集纲传递结构性改编决策`);
        }
      }
      return;
    }

    if (stage === "adaptation_review" && output.profile === "source-continuity") {
      const batch = readInputData("episode_batch") as {
        contractRevision?: string;
        scripts?: Array<{
          adaptationDecisionIds?: string[];
          appliedAdaptationDecisionIds?: string[];
        }>;
      } | null;
      const expected = new Set((batch?.scripts ?? []).flatMap((script) =>
        batch?.contractRevision === WRITING_CONTRACT_REVISION
          ? script.adaptationDecisionIds ?? []
          : script.appliedAdaptationDecisionIds ?? [],
      ));
      const checks = (output.adaptationDecisionChecks as Array<{ decisionId: string }> | undefined) ?? [];
      const actual = new Set(checks.map((check) => check.decisionId));
      if (expected.size !== actual.size || [...expected].some((id) => !actual.has(id))) {
        throw new Error("原著/连续性审稿没有逐项核验本批次结构性改编决策");
      }
    }
  }

  private validateTextOutputs(
    projectId: string,
    stage: WritingStage,
    value: unknown,
    declaredPaths: string[] | undefined,
    reported: Array<{ path: string; sha256: string }> | undefined,
    outputRoot: string,
  ) {
    if (stage !== "five_episode_write" && stage !== "revision" && stage !== "shot_breakdown") return;
    if (!declaredPaths || declaredPaths.length !== 5 || !reported || reported.length !== 5) {
      throw new Error("五集剧本必须声明并回填 5 个干净 TXT");
    }
    const scripts = stage === "shot_breakdown"
      ? (value as { data: { episodes: Array<{ cleanTextPath: string }> } }).data.episodes
      : (value as { data: { scripts: Array<{ cleanTextPath: string }> } }).data.scripts;
    const reports = new Map(reported.map((item) => [resolve(item.path), item.sha256]));
    for (const [index, declared] of declaredPaths.entries()) {
      const expected = ensureInside(declared, outputRoot);
      const scriptPath = ensureInside(scripts[index].cleanTextPath, outputRoot);
      if (scriptPath !== expected) throw new Error("剧本 TXT 路径与 manifest 声明不一致");
      const reportedHash = reports.get(expected);
      if (!reportedHash || !/^[a-f\d]{64}$/.test(reportedHash)) throw new Error("剧本 TXT 缺少有效 SHA-256");
      if (!existsSync(expected) || sha256(readFileSync(expected)) !== reportedHash) {
        throw new Error(`剧本 TXT 摘要不匹配：${basename(expected)}`);
      }
      if (stage === "five_episode_write" || stage === "revision") {
        this.validateScriptEntityNames(projectId, expected);
        const episodeNumber = Number(basename(expected).match(/EP(\d{3})/i)?.[1] ?? index + 1);
        const targetSeconds = this.database.getEpisodeWritingState(projectId, episodeNumber)?.targetDurationSec ?? undefined;
        const analysis = analyzeShortDramaScript(readFileSync(expected, "utf8"), targetSeconds);
        if (analysis.errors.length) {
          const episode = basename(expected).match(/EP(\d{3})/i)?.[1] ?? String(index + 1);
          throw new Error(`EP${episode} 未达到 ${targetSeconds ?? "本集"} 秒预算的剧本门槛：${analysis.errors.join("；")}`);
        }
      }
    }
  }

  artifactContent(projectId: string, artifactId: string) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId) throw new Error("写作产物不存在");
    const bytes = readFileSync(artifact.path);
    if (sha256(bytes) !== artifact.checksum) throw new Error("写作产物已被外部修改");
    const markdownPath = artifact.metadata.markdownPath;
    const markdown =
      typeof markdownPath === "string" && existsSync(markdownPath)
        ? readFileSync(markdownPath, "utf8")
        : null;
    const cleanScripts = artifact.kind === "episode_batch"
      ? ((artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [])
          .map((item) => item.path)
          .filter((path): path is string => Boolean(path && existsSync(path)))
          .map((path) => {
            const episode = Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0);
            const text = readFileSync(path, "utf8");
            const targetSeconds = this.database.getEpisodeWritingState(projectId, episode)?.targetDurationSec ?? undefined;
            return {
              episode,
              path,
              sha256: sha256(text),
              text,
              analysis: analyzeShortDramaScript(text, targetSeconds),
            };
          })
          .filter((item) => item.episode > 0)
          .sort((a, b) => a.episode - b.episode)
      : [];
    const parsed = JSON.parse(decodeText(bytes)) as unknown;
    const reviews = this.database.listWritingReviews(projectId, artifactId);
    const issues = this.database.listWritingIssues(projectId, artifactId);
    let calibration: unknown;
    if (artifact.kind === "season_plan") {
      const calibrationArtifact = this.database.writingArtifactInputIds(artifact.id)
        .map((inputId) => this.database.getWritingArtifact(inputId))
        .find((input): input is WritingArtifact => input?.kind === "calibration");
      if (calibrationArtifact && existsSync(calibrationArtifact.path)) {
        const calibrationBytes = readFileSync(calibrationArtifact.path);
        if (sha256(calibrationBytes) === calibrationArtifact.checksum) {
          calibration = JSON.parse(decodeText(calibrationBytes)) as unknown;
        }
      }
    }
    const structuredHumanReview = buildHumanReview(artifact, parsed, reviews, issues, { calibration });
    const humanReview = artifact.kind.startsWith("review_") && markdown
      ? `${markdown}\n\n${structuredHumanReview}`
      : structuredHumanReview;
    return {
      artifact,
      content: decodeText(bytes),
      markdown,
      humanReview,
      sourceChapterRange: extractedSourceChapterRange(parsed),
      cleanScripts,
      reviews,
      issues,
    };
  }

  manualReviseStructuredArtifact(
    projectId: string,
    artifactId: string,
    data: unknown,
    note?: string,
  ) {
    const source = this.database.getWritingArtifact(artifactId);
    if (!source || source.projectId !== projectId) throw new Error("写作产物不存在");
    if (["legacy", "stale"].includes(source.status)) throw new Error("封存或过期产物不能继续修改");
    const stageByKind: Partial<Record<WritingArtifactKind, WritingStage>> = {
      source_index: "source_index",
      event_graph: "source_index",
      calibration: "script_calibration",
      canon: "story_bible",
      adaptation_strategy: "adaptation_strategy",
      story_kernel: "story_kernel",
      conflict_architecture: "conflict_architecture",
      season_plan: "season_architecture",
      unit_outline: "unit_outline",
      episode_outline: "episode_outline",
      episode_scene_plan: "episode_scene_plan",
    };
    const stage = stageByKind[source.kind];
    if (!stage) throw new Error("该产物只能查看，不能在界面中直接修改");
    if (!existsSync(source.path) || sha256(readFileSync(source.path)) !== source.checksum) {
      throw new Error("写作产物缺失或已被外部修改");
    }

    const original = JSON.parse(readFileSync(source.path, "utf8")) as Record<string, unknown>;
    const revisionId = randomUUID();
    const markdown = `# ${source.kind} ${source.scopeKey} 人工修订版\n\n结构化内容已由人工在对应阶段界面修改。\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`\n`;
    const markdownBytes = Buffer.from(markdown);
    const markdownChecksum = sha256(markdownBytes);
    const envelope = {
      ...original,
      artifactId: `${String(original.artifactId ?? source.id)}-human-${revisionId.slice(0, 8)}`,
      version: source.version + 1,
      projectId,
      generatedAt: new Date().toISOString(),
      markdownSha256: markdownChecksum,
      status: "awaiting_human",
      data,
    };
    const validated = validateWritingOutput(stage, envelope);
    const bytes = Buffer.from(JSON.stringify(validated, null, 2));
    const checksum = sha256(bytes);
    const { root } = this.context(projectId);
    const artifactDir = join(root, "artifacts", source.kind, source.scopeKey);
    mkdirSync(artifactDir, { recursive: true });
    const jsonPath = join(artifactDir, `${checksum}.json`);
    const markdownPath = join(artifactDir, `${checksum}.md`);
    if (!existsSync(jsonPath)) writeFileSync(jsonPath, bytes, { flag: "wx" });
    if (!existsSync(markdownPath)) writeFileSync(markdownPath, markdownBytes, { flag: "wx" });
    const preservedMetadata = { ...source.metadata };
    delete preservedMetadata.codexVerified;
    delete preservedMetadata.markdownPath;
    delete preservedMetadata.markdownChecksum;
    const artifact = this.database.createWritingArtifact({
      projectId,
      kind: source.kind,
      scopeKey: source.scopeKey,
      path: jsonPath,
      checksum,
      contractRevision: source.contractRevision,
      metadata: {
        ...preservedMetadata,
        ...this.artifactMetadata(stage, validated),
        markdownPath,
        markdownChecksum,
        manuallyRevisedFrom: source.id,
        manualRevision: true,
      },
      inputArtifactIds: this.database.writingArtifactInputIds(source.id),
    });
    this.database.addWritingReview({
      projectId,
      artifactId: artifact.id,
      role: "human",
      verdict: "changes_requested",
      issues: [],
      note: note?.trim() || "人工在对应阶段界面直接修改结构化内容",
    });
    return { artifact };
  }

  manualReviseEpisodeBatch(
    projectId: string,
    artifactId: string,
    scripts: Array<{
      episode: number;
      text: string;
      baseSha256?: string;
      title?: string;
      sourceBeatIds?: string[];
      sourceEventIds?: string[];
      sourceSpanIds?: string[];
      appliedAdaptationDecisionIds?: string[];
      previousHookPayoff?: { hookId: string; payoff: string };
      coreEvent?: string;
      emotionalExplosion?: string;
      endHook?: { hookId: string; visibleObjectOrAction: string; question: string };
      nextEpisodeObligation?: string;
    }>,
    note?: string,
    options?: {
      batch?: {
        batchStoryCore: string;
        coreConflict: string;
        emotionalHook: string;
        ledgerDelta: unknown[];
        continuityDelta: unknown[];
        hookPayoffAudit?: unknown[];
        personaVoiceAudit?: unknown[];
        causalityAudit?: unknown[];
        adaptationExecutionAudit?: unknown[];
      };
      inputArtifactIds?: string[];
      startReviews?: boolean;
      reviewMarkdown?: string;
      humanApproval?: boolean;
    },
  ) {
    const source = this.database.getWritingArtifact(artifactId);
    if (!source || source.projectId !== projectId || source.kind !== "episode_batch") {
      throw new Error("只能人工修改五集剧本产物");
    }
    if (["legacy", "stale"].includes(source.status)) throw new Error("封存或过期剧本不能继续修改");
    const expected = ((source.metadata.episodeNumbers as number[] | undefined) ?? []).slice().sort((a, b) => a - b);
    const received = scripts.map((item) => item.episode).sort((a, b) => a - b);
    if (expected.length !== 5 || JSON.stringify(expected) !== JSON.stringify(received)) {
      throw new Error("人工修改必须完整提交同一批次的 5 集剧本");
    }
    if (scripts.some((item) => !item.text.trim() || item.text.length > 100_000)) {
      throw new Error("每集剧本必须有正文且不能超过 10 万字");
    }
    const sourceShaByEpisode = new Map(
      ((source.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? []).map((file) => [
        Number(basename(file.path ?? "").match(/EP(\d{3})/i)?.[1] ?? 0),
        file.sha256,
      ]),
    );
    if (scripts.some((item) => item.baseSha256 && sourceShaByEpisode.get(item.episode) !== item.baseSha256)) {
      throw new Error("页面中的五集正文来自另一个剧本版本；已拒绝覆盖，请重新载入当前版本后再提交");
    }
    // 人工改稿必须始终可保存。严重估时、血腥或制作问题交给随后四路
    // 真实 TXT 审稿提示；自动候选只阻断明显异常的 55–145 秒，
    // 不能让估时器反向删掉完整戏剧链。
    const inputArtifactIds = options?.inputArtifactIds ?? this.database.writingArtifactInputIds(source.id);
    for (const inputId of inputArtifactIds) {
      const input = this.database.getWritingArtifact(inputId);
      if (!input || input.projectId !== projectId || (!options?.humanApproval && !this.isUsableUpstreamArtifact(input))) {
        throw new Error(`人工修订的新上游必须已批准或通过当前 Codex 临时链核验：${inputId}`);
      }
    }
    const { root, config } = this.context(projectId);
    const revisionId = randomUUID();
    const revisionDir = join(root, "manual-revisions", source.scopeKey, revisionId);
    mkdirSync(revisionDir, { recursive: true });
    const textFiles = scripts
      .slice()
      .sort((a, b) => a.episode - b.episode)
      .map((item) => {
        const path = join(revisionDir, `EP${String(item.episode).padStart(3, "0")}.txt`);
        writeFileSync(path, item.text, { flag: "wx" });
        return { path, sha256: sha256(readFileSync(path)) };
      });
    const original = JSON.parse(readFileSync(source.path, "utf8")) as {
      artifactId: string;
      version: number;
      generatedAt: string;
      status: string;
      data: { scripts: Array<Record<string, unknown>> };
      [key: string]: unknown;
    };
    const scriptByEpisode = new Map(scripts.map((item) => [item.episode, item]));
    const textFileByEpisode = new Map(textFiles.map((item) => [
      Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0),
      item,
    ]));
    const originalScriptByEpisode = new Map(original.data.scripts.map((item) => [Number(item.episode), item]));
    const firstEpisode = expected[0];
    let firstPreviousEpisodeSha256 = originalScriptByEpisode.get(firstEpisode)?.previousEpisodeSha256 ?? null;
    if (firstEpisode > config.frozenThroughEpisode + 1) {
      const previousEpisode = firstEpisode - 1;
      const previousBatch = this.database.listWritingArtifacts(projectId, "episode_batch")
        .find((item) =>
          item.id !== source.id &&
          item.contractRevision === source.contractRevision &&
          !["legacy", "stale"].includes(item.status) &&
          ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(previousEpisode),
        );
      const previousFile = ((previousBatch?.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
        .find((item) => Number(basename(item.path ?? "").match(/EP(\d{3})/i)?.[1] ?? 0) === previousEpisode);
      if (!previousFile?.path || !previousFile.sha256 || !existsSync(previousFile.path) ||
        sha256(readFileSync(previousFile.path)) !== previousFile.sha256) {
        throw new Error(`人工修订 EP${String(firstEpisode).padStart(3, "0")} 前缺少当前 EP${String(previousEpisode).padStart(3, "0")} TXT 校验链`);
      }
      firstPreviousEpisodeSha256 = previousFile.sha256;
    }
    original.artifactId = `${original.artifactId}-human-${revisionId.slice(0, 8)}`;
    original.version = source.version + 1;
    original.generatedAt = new Date().toISOString();
    original.status = "awaiting_human";
    original.data.scripts = original.data.scripts.map((script) => {
      const episode = Number(script.episode);
      const revision = scriptByEpisode.get(episode);
      const text = revision?.text ?? "";
      const targetSeconds = this.database.getEpisodeWritingState(projectId, episode)?.targetDurationSec ?? undefined;
      const analysis = analyzeShortDramaScript(text, targetSeconds);
      const textFile = textFileByEpisode.get(episode);
      const previousEpisodeSha256 = episode === firstEpisode
        ? firstPreviousEpisodeSha256
        : (textFileByEpisode.get(episode - 1)?.sha256 ?? null);
      return {
        ...script,
        ...(revision?.title ? { title: revision.title } : {}),
        ...(revision?.sourceBeatIds ? { sourceBeatIds: revision.sourceBeatIds } : {}),
        ...(revision?.sourceEventIds ? { sourceEventIds: revision.sourceEventIds } : {}),
        ...(revision?.sourceSpanIds ? { sourceSpanIds: revision.sourceSpanIds } : {}),
        ...(revision?.appliedAdaptationDecisionIds
          ? { appliedAdaptationDecisionIds: revision.appliedAdaptationDecisionIds }
          : {}),
        ...(revision?.previousHookPayoff ? { previousHookPayoff: revision.previousHookPayoff } : {}),
        ...(revision?.coreEvent ? { coreEvent: revision.coreEvent } : {}),
        ...(revision?.emotionalExplosion ? { emotionalExplosion: revision.emotionalExplosion } : {}),
        ...(revision?.endHook ? { endHook: revision.endHook } : {}),
        ...(revision?.nextEpisodeObligation ? { nextEpisodeObligation: revision.nextEpisodeObligation } : {}),
        cleanTextPath: textFile?.path,
        ...(source.contractRevision === WRITING_CONTRACT_REVISION ? {
          cleanTextSha256: textFile?.sha256,
          previousEpisodeSha256,
        } : {}),
        scriptText: text,
        dialogueCharacters: analysis.dialogueCharacters,
        dialogueLines: analysis.dialogueLines,
        effectiveDialogueCharacters: analysis.effectiveDialogueCharacters,
        effectiveDialogueLines: analysis.effectiveDialogueLines,
        minimumDialogueCharacters: analysis.minimumDialogueCharacters,
        minimumDialogueLines: analysis.minimumDialogueLines,
        actionNodes: analysis.actionNodes,
        estimatedSeconds: analysis.estimatedContentSeconds,
      };
    });
    if (options?.batch) Object.assign(original.data, options.batch);
    const bytes = Buffer.from(JSON.stringify(original, null, 2));
    const checksum = sha256(bytes);
    const artifactDir = join(root, "artifacts", "episode_batch", source.scopeKey);
    mkdirSync(artifactDir, { recursive: true });
    const jsonPath = join(artifactDir, `${checksum}.json`);
    writeFileSync(jsonPath, bytes, { flag: "wx" });
    const markdownText = options?.reviewMarkdown ?? `# ${source.scopeKey} 人工修订稿\n\n## 批次摘要\n${options?.batch?.batchStoryCore ?? "人工修改后的五集剧本。"}\n\n## 五集剧本\n${scripts.map((item) => `### EP${String(item.episode).padStart(3, "0")} ${item.title ?? ""}\n\n${item.text}`).join("\n\n")}\n\n## 改编台账增量\n${JSON.stringify(options?.batch?.ledgerDelta ?? [], null, 2)}\n\n## 连续性增量\n${JSON.stringify(options?.batch?.continuityDelta ?? [], null, 2)}\n\n## 待审事项\n${options?.humanApproval ? "人工已确认当前正文，可直接批准。" : "人工修改内容须重新通过四路专项审稿。"}\n`;
    const markdownPath = join(artifactDir, `${checksum}.md`);
    writeFileSync(markdownPath, markdownText, { flag: "wx" });
    const artifact = this.database.createWritingArtifact({
      projectId,
      kind: "episode_batch",
      scopeKey: source.scopeKey,
      path: jsonPath,
      checksum,
      contractRevision: source.contractRevision,
      metadata: {
        episodeNumbers: expected,
        markdownPath,
        markdownChecksum: sha256(readFileSync(markdownPath)),
        textFiles,
        manuallyRevisedFrom: source.id,
        ...(source.metadata.qualityRubricRevision
          ? { qualityRubricRevision: source.metadata.qualityRubricRevision }
          : {}),
        ...(options?.humanApproval ? { humanApprovalDirect: true } : {}),
        ...((source.metadata.previewOnly === true || source.metadata.previewLineage === true)
          ? { previewOnly: true, previewLineage: true }
          : {}),
        ...(options?.batch ? { bridgeCutover: true } : {}),
        ...(options?.reviewMarkdown ? { reviewContractVersion: 2 } : {}),
      },
      inputArtifactIds,
    });
    if (!options?.humanApproval) {
      this.database.addWritingReview({
        projectId,
        artifactId: artifact.id,
        role: "human",
        verdict: "changes_requested",
        issues: [],
        note: note ?? "人工编辑剧本，等待四路重新审稿",
      });
    }
    if (source.metadata.previewOnly !== true && source.metadata.previewLineage !== true) {
      for (const episode of expected) {
        this.database.upsertEpisodeWritingState(projectId, episode, { status: "awaiting_human" });
      }
    }
    const reviewRuns = options?.humanApproval || options?.startReviews === false
      ? []
      : this.startEpisodeBatchReviews(projectId, artifact, "codex");
    return { artifact, reviewRuns };
  }

  approveManuallyEditedEpisodeBatch(
    projectId: string,
    artifactId: string,
    scripts: Array<{ episode: number; text: string; baseSha256?: string }>,
    note?: string,
    breakdownMode?: ShotBreakdownMode,
  ) {
    const source = this.database.getWritingArtifact(artifactId);
    const sourceFiles = source?.kind === "episode_batch"
      ? ((source.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
      : [];
    const sourceShaByEpisode = new Map(sourceFiles.map((file) => [
      Number(basename(file.path ?? "").match(/EP(\d{3})/i)?.[1] ?? 0),
      file.sha256,
    ]));
    if (scripts.some((script) => script.baseSha256 && sourceShaByEpisode.get(script.episode) !== script.baseSha256)) {
      throw new Error("页面中的五集正文来自另一个剧本版本；已拒绝批准，请重新载入当前版本后再提交");
    }
    const submittedByEpisode = new Map(scripts.map((script) => [script.episode, normalizeEditableScript(script.text)]));
    const sourceUnchanged = sourceFiles.length === scripts.length && sourceFiles.every((file) => {
      if (!file.path || !existsSync(file.path)) return false;
      const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
      return submittedByEpisode.get(episode) === normalizeEditableScript(readFileSync(file.path, "utf8"));
    });
    if (sourceUnchanged) {
      const savedHumanRevision = typeof source?.metadata.manuallyRevisedFrom === "string";
      return this.approve(projectId, artifactId, note, {
        humanOverride: savedHumanRevision,
        breakdownMode,
      });
    }
    const revised = this.manualReviseEpisodeBatch(projectId, artifactId, scripts, note, {
      startReviews: false,
      humanApproval: true,
    });
    return this.approve(projectId, revised.artifact.id, note, { humanOverride: true, breakdownMode });
  }

  approve(
    projectId: string,
    artifactId: string,
    note?: string,
    options?: { humanOverride?: boolean; breakdownMode?: ShotBreakdownMode },
  ) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId) throw new Error("写作产物不存在");
    if (artifact.kind === "source_scope_proposal") throw new Error("取材范围必须在三个候选中明确选择终点，不能使用普通批准");
    if (["legacy", "stale"].includes(artifact.status)) throw new Error("封存或过期产物不能批准");
    if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
      throw new Error("写作产物缺失或已被外部修改");
    }
    if (artifact.kind === "event_graph" && artifact.contractRevision !== WRITING_CONTRACT_REVISION_V4 && (this.graphSemanticRevision(artifact) !== "2.2" || !this.validateCurrentGraphArtifact(artifact))) {
      throw new Error("只有完成完整事件、反事实因果、伏笔回扣与双轨节奏审计的 Graph V2.2 才能批准并驱动新剧本");
    }
    if (artifact.kind === "review_architecture") {
      const review = validateWritingOutput("architecture_review", JSON.parse(readFileSync(artifact.path, "utf8"))).data as {
        verdict: "pass" | "revise" | "block";
        issues: unknown[];
        downstreamGate: { unitOutliningAllowed: boolean };
      };
      if (review.verdict !== "pass" || review.issues.length > 0 || !review.downstreamGate.unitOutliningAllowed) {
        throw new Error("骨架专项审稿未通过；必须先返修贴文策略、故事核、冲突架构或整季骨架，禁止进入五集单元");
      }
    }
    const humanOverride = options?.humanOverride === true &&
      artifact.kind === "episode_batch" &&
      (artifact.metadata.humanApprovalDirect === true || typeof artifact.metadata.manuallyRevisedFrom === "string");
    if (!humanOverride && artifact.kind !== "episode_batch" && ![...V3_REVIEW_KINDS, "continuity_ledger", "shot_breakdown"].includes(artifact.kind as typeof V3_REVIEW_KINDS[number] | "continuity_ledger" | "shot_breakdown")) {
      const pendingInputs = this.database.writingArtifactInputIds(artifact.id)
        .map((id) => this.database.getWritingArtifact(id))
        .filter((input) => input && !input.kind.startsWith("review_") && input.status !== "approved");
      if (pendingInputs.length) {
        throw new Error(`请先批准上游产物：${pendingInputs.map((input) => `${input!.kind} v${input!.version}`).join("、")}`);
      }
    }
    if (artifact.kind === "episode_batch") {
      if (!humanOverride && artifact.contractRevision === WRITING_CONTRACT_REVISION &&
        artifact.metadata.qualityRubricRevision !== WRITING_QUALITY_RUBRIC_REVISION) {
        throw new Error("该剧本批次使用已废止的质量标尺和审稿结论，不能批准；请按当前原著台词保真合同重新生成");
      }
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION && !this.validateCurrentCreativeArtifact(artifact)) {
        throw new Error("V2五集剧本的机器JSON、五份TXT或跨集校验和已变化，不能批准");
      }
      if (artifact.metadata.previewOnly === true || artifact.metadata.previewLineage === true) {
        throw new Error("预览支线及其所有修订后代只能供比较，不能正式批准");
      }
      for (const file of (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
        if (!file.path || !existsSync(file.path)) throw new Error("五集剧本缺少可复核的单集 TXT");
        const episodeNumber = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
        const targetSeconds = this.database.getEpisodeWritingState(projectId, episodeNumber)?.targetDurationSec ?? undefined;
        const episodeText = readFileSync(file.path, "utf8");
        if (artifact.contractRevision !== WRITING_CONTRACT_REVISION_V4 && !/张煜|沈酥月/u.test(episodeText)) {
          throw new Error(`EP${String(episodeNumber).padStart(3, "0")} 没有张煜或沈酥月的可定位出场，不能批准`);
        }
        const analysis = analyzeShortDramaScript(episodeText, targetSeconds);
        const blockingErrors = humanApprovalBlockingScriptErrors(analysis.errors);
        if (!humanOverride && blockingErrors.length) {
          throw new Error(`EP${String(episodeNumber).padStart(3, "0")} 未通过当前剧本硬门，不能批准：${blockingErrors.join("；")}`);
        }
      }
      if (!humanOverride) {
        const latestByRole = new Map<string, string>();
        for (const review of this.database.listWritingReviews(projectId, artifact.id)) {
          if (!latestByRole.has(review.role)) latestByRole.set(review.role, review.verdict);
        }
        for (const role of ["story", "continuity", "production"]) {
          if (latestByRole.get(role) !== "pass") throw new Error(`缺少通过的${role}专项审稿`);
        }
        const unresolved = this.database
          .listWritingIssues(projectId, artifact.id)
          .filter((issue) => ["open", "reopened"].includes(issue.status) && issue.severity !== "minor");
        if (unresolved.length) {
          throw new Error(`仍有 ${unresolved.length} 个未关闭的阻断/重大问题，不能批准`);
        }
      }
      for (const episodeNumber of artifact.metadata.episodeNumbers as number[] ?? []) {
        this.database.upsertEpisodeWritingState(projectId, episodeNumber, {
          status: "approved",
          approvedArtifactId: artifact.id,
        });
      }
    }
    if (artifact.kind === "continuity_ledger") {
      this.unlockNextBatch(projectId, artifact, false);
    }
    if (artifact.kind === "episode_outline") this.applyOutlineTargets(artifact);
    const structuredStage = ({
      event_graph: "source_index",
      calibration: "script_calibration",
      canon: "story_bible",
      episode_outline: "episode_outline",
    } as Partial<Record<WritingArtifactKind, WritingStage>>)[artifact.kind];
    if (structuredStage) {
      const parsed = validateWritingOutput(structuredStage, JSON.parse(readFileSync(artifact.path, "utf8")));
      if (structuredStage === "source_index") this.validateGraphSourceEvidence(projectId, parsed);
      this.persistStructuredArtifact(structuredStage, artifact, parsed);
    }
    if (humanOverride && artifact.metadata.humanApprovalDirect !== true) {
      this.database.updateWritingArtifactMetadata(artifact.id, { humanApprovalDirect: true });
    }
    const approved = this.database.promoteWritingArtifact(artifact.id)!;
    const producerRun = this.database.listWritingRuns(projectId).find((run) => run.outputArtifactId === artifact.id);
    if (producerRun) {
      const total = producerRun.progressTotal > 0 ? producerRun.progressTotal : 4;
      this.database.updateWritingRun(producerRun.id, {
        status: "approved",
        progressCurrent: total,
        progressTotal: total,
        progressMessage: "产物已批准，运行与数据库状态已同步",
        heartbeatAt: new Date().toISOString(),
        errorMessage: null,
      });
    }
    this.database.setWritingMemoriesApprovedByArtifact(artifact.id, true);
    if (artifact.kind === "episode_batch") {
      for (const file of (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
        if (!file.path || !existsSync(file.path)) continue;
        const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
        const content = readFileSync(file.path, "utf8");
        this.database.upsertWritingMemory({
          id: `MEM-EP${String(episode).padStart(3, "0")}-${artifact.checksum.slice(0, 12)}`,
          projectId,
          isolationKey: `${projectId}:approved-writing`,
          kind: "approved_episode",
          content,
          summary: `EP${episode} 批准版剧本，产物 v${artifact.version}`,
          terms: memoryTerms(content, 160),
          sourceArtifactId: artifact.id,
          sourceDocumentId: null,
          episodeNumber: episode,
          approved: true,
        });
      }
    }
    this.database.addWritingReview({
      projectId,
      artifactId,
      role: "human",
      verdict: "pass",
      issues: [],
      note: note ?? null,
    });
    if (artifact.kind === "episode_batch") {
      const continuityRun = this.startRun(projectId, {
        stage: "continuity_update",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [artifact.id],
        executor: "codex",
      });
      const shotBreakdownRun = this.startRun(projectId, {
        stage: "shot_breakdown",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [artifact.id],
        executor: "codex",
        breakdownMode: options?.breakdownMode,
      });
      return Object.assign(approved, { downstreamRuns: [continuityRun, shotBreakdownRun] });
    }
    if (artifact.kind === "continuity_ledger") this.unlockNextBatch(projectId, artifact);
    return approved;
  }

  verifyForProvisionalChain(projectId: string, artifactId: string, evidence: string) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId) throw new Error("写作产物不存在");
    if (artifact.status !== "awaiting_human") throw new Error("只有等待人工审核的产物可以进入 Codex 临时验证链");
    if (["episode_batch", ...V3_REVIEW_KINDS, "continuity_ledger", "shot_breakdown", "export_bundle"].includes(artifact.kind as "episode_batch" | typeof V3_REVIEW_KINDS[number] | "continuity_ledger" | "shot_breakdown" | "export_bundle")) {
      throw new Error("剧本、审稿、连续性、拆镜与导出产物不能用 Codex 临时验证替代人工批准");
    }
    if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
      throw new Error("写作产物缺失或已被外部修改");
    }
    if (evidence.trim().length < 20) throw new Error("Codex 监督校验证据过短");
    if (artifact.kind === "event_graph" && !this.validateCurrentGraphArtifact(artifact)) {
      throw new Error("事件图的结构、完整范围或逐字证据校验未通过");
    }
    const graphSemanticRevision = artifact.kind === "event_graph"
      ? artifact.contractRevision === WRITING_CONTRACT_REVISION_V4
        ? "v4"
        : String((JSON.parse(readFileSync(artifact.path, "utf8")) as { data?: { semanticRevision?: string } }).data?.semanticRevision ?? "")
      : null;
    return this.database.updateWritingArtifactMetadata(artifact.id, {
      codexVerified: {
        verificationVersion: 2,
        verifier: "codex-supervisor",
        verifiedAt: new Date().toISOString(),
        evidence: evidence.trim(),
        verifiedArtifactChecksum: artifact.checksum,
        semanticRevision: graphSemanticRevision,
        serverChecks: artifact.kind === "event_graph"
          ? ["current-zod-contract", "immutable-source-sha256", "chapter-substring", "span-sha256", "quote-membership"]
          : ["current-zod-contract", "immutable-artifact-sha256"],
        authority: "provisional-chain-only",
        humanApprovalReplaced: false,
      },
    })!;
  }

  private applyOutlineTargets(artifact: WritingArtifact) {
    const value = JSON.parse(readFileSync(artifact.path, "utf8")) as {
      data: { episodes: Array<{ episode: number; targetSeconds: number }> };
    };
    for (const episode of value.data.episodes) {
      this.database.upsertEpisodeWritingState(artifact.projectId, episode.episode, {
        targetDurationSec: episode.targetSeconds,
      });
    }
  }

  private unlockNextBatch(
    projectId: string,
    continuity: WritingArtifact,
    apply = true,
  ) {
    const inputIds = this.database.writingArtifactInputIds(continuity.id);
    const batch = inputIds
      .map((id) => this.database.getWritingArtifact(id))
      .find((item) => item?.kind === "episode_batch");
    if (!batch || batch.status !== "approved") throw new Error("连续性账本必须引用已批准的五集剧本");
    const numbers = (batch.metadata.episodeNumbers as number[] | undefined) ?? [];
    if (!numbers.length || numbers.some((number) => this.database.getEpisodeWritingState(projectId, number)?.status !== "approved")) {
      throw new Error("当前五集批次尚未全部批准");
    }
    const config = this.database.getAdaptationConfig(projectId)!;
    const nextStart = Math.max(...numbers) + 1;
    if (!apply) return;
    for (let number = nextStart; number < nextStart + config.batchSize && number <= config.seasonEpisodeCount; number += 1) {
      const state = this.database.getEpisodeWritingState(projectId, number);
      if (state?.status === "locked") this.database.upsertEpisodeWritingState(projectId, number, {
        status: "queued",
        unlockedByContinuityArtifactId: continuity.id,
      });
    }
  }

  requestChanges(projectId: string, artifactId: string, note: string) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId) throw new Error("写作产物不存在");
    if (["legacy", "stale"].includes(artifact.status)) throw new Error("封存或过期产物不能退修");
    const batchEpisodes = (artifact.metadata.episodeNumbers as number[] | undefined) ?? [];
    const humanTargetEpisodes = artifact.kind === "episode_batch" && artifact.contractRevision === WRITING_CONTRACT_REVISION
      ? explicitRevisionEpisodeTargets(note, batchEpisodes)
      : [];
    if (artifact.kind === "episode_batch" && artifact.contractRevision === WRITING_CONTRACT_REVISION && !humanTargetEpisodes.length) {
      throw new Error("V2退修意见必须写明具体集号，例如“EP042 42-2场：修改要求”；禁止把模糊意见扩散到五集");
    }
    const updated = this.database.updateWritingArtifactStatus(artifactId, "changes_requested")!;
    const invalidation = this.invalidateDownstreamForChangesRequested(projectId, updated);
    const review = this.database.addWritingReview({
      projectId,
      artifactId,
      role: "human",
      verdict: "changes_requested",
      issues: [],
      note,
    });
    for (const episodeNumber of humanTargetEpisodes.length ? humanTargetEpisodes : [null]) {
      this.database.createWritingIssue({
        id: `ISS-HUMAN-${randomUUID().toUpperCase()}`,
        projectId,
        artifactId,
        reviewId: review.id,
        role: "human",
        severity: "major",
        status: "open",
        episodeNumber,
        eventId: null,
        sceneRef: episodeNumber ? `EP${String(episodeNumber).padStart(3, "0")}人工审核` : "人工审核",
        evidence: note,
        rule: "用户退修意见必须逐项响应",
        proposedFix: note,
        resolvedInArtifactId: null,
        verifier: null,
      });
    }
    if (artifact.metadata.previewOnly !== true && artifact.metadata.previewLineage !== true) {
      for (const episodeNumber of (artifact.metadata.episodeNumbers as number[] | undefined) ?? []) {
        this.database.upsertEpisodeWritingState(projectId, episodeNumber, { status: "changes_requested" });
      }
    }
    if (artifact.kind === "episode_batch") {
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION) {
        const producerRun = this.database.listWritingRuns(projectId).find((run) => run.outputArtifactId === artifact.id);
        const revisionRun = this.startRun(projectId, {
          stage: "five_episode_write",
          scopeKey: artifact.scopeKey,
          inputArtifactIds: [artifact.id],
          executor: "codex",
          retryRootId: producerRun?.id ?? artifact.id,
          retryAttempt: 1,
          retryStrategyChange: "按人工问题证据只修命中单集与场景，保留其余已通过正文",
          idempotencyKey: `${artifact.id}:human-v2-revision:${randomUUID()}`,
        });
        return Object.assign(updated, { downstreamRuns: [revisionRun], invalidation });
      }
      const revisionRun = this.startRun(projectId, {
        stage: "revision",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [artifact.id],
        executor: "codex",
      });
      return Object.assign(updated, { downstreamRuns: [revisionRun], invalidation });
    }
    return Object.assign(updated, { invalidation });
  }

  createCanonOverride(
    projectId: string,
    decisions: Array<{
      conflictId: string;
      decision: string;
      evidence?: string;
    }>,
    note?: string,
  ) {
    const { root } = this.context(projectId);
    const canon = this.database
      .listWritingArtifacts(projectId, "canon")
      .find((item) => item.status === "approved");
    if (!canon) throw new Error("必须先批准 Story Bible 才能创建 Canon 修正层");
    const confirmedAt = new Date().toISOString();
    const value = {
      schemaVersion: "1.0",
      artifactType: "canon-override",
      projectId,
      confirmedAt,
      userConfirmed: true,
      note: note ?? null,
      decisions: decisions.map((item) => ({
        ...item,
        userConfirmed: true,
        confirmedAt,
      })),
    };
    const bytes = Buffer.from(JSON.stringify(value, null, 2));
    const checksum = sha256(bytes);
    const folder = join(root, "artifacts", "canon_override", "season-1");
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `${checksum}.json`);
    if (!existsSync(path)) writeFileSync(path, bytes, { flag: "wx" });
    const artifact = this.database.createWritingArtifact({
      projectId,
      kind: "canon_override",
      scopeKey: "season-1",
      path,
      checksum,
      metadata: { confirmedAt, userConfirmed: true, decisionCount: decisions.length },
      inputArtifactIds: [canon.id],
    });
    this.database.updateWritingArtifactStatus(artifact.id, "approved");
    return this.database.getWritingArtifact(artifact.id)!;
  }

  private rootCauseForRetry(
    projectId: string,
    run: WritingRun,
    rootRunId: string,
    nextAttempt: number,
    inputArtifactIds: string[],
  ) {
    const related = this.database.listWritingRuns(projectId)
      .filter((item) => item.id === rootRunId || (() => {
        try {
          const itemManifest = JSON.parse(readFileSync(item.manifestPath, "utf8")) as { parameters?: { stageRetryPolicy?: { rootRunId?: string } } };
          return itemManifest.parameters?.stageRetryPolicy?.rootRunId === rootRunId;
        } catch { return false; }
      })())
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const evidence = [
      ...related.map((item) => item.errorMessage).filter(Boolean) as string[],
      ...related.flatMap((item) => this.database.listWritingRunSteps(item.id)
        .map((step) => step.errorMessage)
        .filter(Boolean) as string[]),
    ];
    const issueEvidence = inputArtifactIds.flatMap((artifactId) =>
      this.database.listWritingIssues(projectId, artifactId)
        .filter((issue) => ["open", "reopened"].includes(issue.status))
        .flatMap((issue) => [issue.evidence, issue.rule, issue.proposedFix]),
    );
    const repeatedSchema = evidence.filter((message) => /schema|字段|合同|Markdown|标题/.test(message)).length >= 2;
    const repeatedDuration = evidence.filter((message) => /秒|时长|估时|台词/.test(message)).length >= 2;
    const choiceTimingFailure = issueEvidence.some((message) =>
      /visible-choice|选择|取舍|成功前|兑现前|代价.*前|先.*再/.test(message),
    );
    const resourceStatePropagation = issueEvidence.some((message) =>
      /数量|余下|剩余|库存|物资|前后|连续|状态|根竹筒|升水/.test(message),
    );
    const strategyChange = choiceTimingFailure
      ? "把人物选择和代价移到结果兑现之前：先用同场可见物件建立不可兼得，再让角色当场决定并立刻损失；结果场只呈现代价，不用台词事后补报，也不改已通过情节"
      : resourceStatePropagation
      ? "先修证据命中句，再扫描同一物资或实体在本场与整集的所有出现，逐项核对进入量、损耗量、余量和下集出口；只修状态传播尾巴，不重写已通过场景"
      : repeatedSchema
      ? "先用本地预校验构造最小合法封套，再创作正文；失败字段单独修复，不重写已通过内容"
      : repeatedDuration
        ? "保留故事和对白，只对超界场景做动作/停顿实估与局部增删；台词回合和字数不作为重写目标"
        : "缩小到失败集或失败单元，分离事实定位与创意执行，只修改证据命中的因果块";
    const currentManifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      parameters?: { stageRetryPolicy?: { strategyChange?: string | null } };
    };
    if (nextAttempt > 3 && currentManifest.parameters?.stageRetryPolicy?.strategyChange === strategyChange) {
      throw new Error("第三次归因后仍提交相同重写方法，已拒绝；必须改变失败范围、证据定位或修订策略");
    }
    const { root } = this.context(projectId);
    const diagnosis = {
      contractRevision: run.contractRevision, rootRunId, failedRunIds: related.map((item) => item.id),
      failurePattern: [...evidence, ...issueEvidence], rootCauseClass: choiceTimingFailure ? "choice-after-payoff" : resourceStatePropagation ? "entity-state-propagation" : repeatedSchema ? "contract-overload" : repeatedDuration ? "validator-or-duration" : "scope-or-method",
      correctiveChange: strategyChange,
      qualityInvariant: "不得牺牲已通过的主线因果、人物声音、原著事实、可拍动作和人工修改正文",
      createdAt: new Date().toISOString(),
    };
    const bytes = Buffer.from(JSON.stringify(diagnosis, null, 2));
    const checksum = sha256(bytes);
    const folder = join(root, "artifacts", "root_cause_diagnosis", run.scopeKey);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `${checksum}.json`);
    if (!existsSync(path)) writeFileSync(path, bytes, { flag: "wx" });
    const artifact = this.database.createWritingArtifact({
      projectId, kind: "root_cause_diagnosis", scopeKey: run.scopeKey, path, checksum,
      contractRevision: run.contractRevision, metadata: { rootRunId, nextAttempt }, inputArtifactIds,
    });
    this.database.updateWritingArtifactStatus(artifact.id, "approved");
    return { artifact, strategyChange };
  }

  retryRun(projectId: string, runId: string) {
    const run = this.database.getWritingRun(runId);
    if (!run || run.projectId !== projectId) throw new Error("写作任务不存在");
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      parameters?: {
        profile?: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability";
        breakdownMode?: ShotBreakdownMode;
        sourceBreakdownArtifactId?: string;
        shotCountTargets?: Array<{ episode: number; shotCount: number }>;
        remakeInstruction?: string | null;
        stageRetryPolicy?: { rootRunId?: string; attempt?: number; strategyChange?: string | null };
      };
    };
    const previousAttempt = Number(manifest.parameters?.stageRetryPolicy?.attempt ?? 0);
    const nextAttempt = previousAttempt + 1;
    const rootRunId = manifest.parameters?.stageRetryPolicy?.rootRunId ?? run.id;
    let inputArtifactIds = this.readManifestInputIds(run.manifestPath);
    const retryTarget = run.outputArtifactId ? this.database.getWritingArtifact(run.outputArtifactId) : null;
    if (retryTarget?.status === "changes_requested" &&
        retryTarget.contractRevision === WRITING_CONTRACT_REVISION &&
        !inputArtifactIds.includes(retryTarget.id)) {
      inputArtifactIds = [...inputArtifactIds, retryTarget.id];
    }
    let retryStrategyChange: string | undefined;
    if (nextAttempt >= 2 && run.stage !== "shot_breakdown") {
      const diagnosis = this.rootCauseForRetry(projectId, run, rootRunId, nextAttempt, inputArtifactIds);
      retryStrategyChange = diagnosis.strategyChange;
      inputArtifactIds = [...inputArtifactIds, diagnosis.artifact.id];
    }
    return this.startRun(projectId, {
      stage: run.stage,
      scopeKey: run.scopeKey,
      inputArtifactIds,
      reviewProfile: manifest.parameters?.profile,
      breakdownMode: manifest.parameters?.breakdownMode,
      sourceBreakdownArtifactId: manifest.parameters?.sourceBreakdownArtifactId,
      shotCountTargets: manifest.parameters?.shotCountTargets,
      remakeInstruction: manifest.parameters?.remakeInstruction ?? undefined,
      idempotencyKey: `${run.id}:retry:${randomUUID()}`,
      retryRootId: rootRunId,
      retryAttempt: nextAttempt,
      retryStrategyChange,
    });
  }

  exportApproved(projectId: string, artifactIds?: string[]) {
    const { root } = this.context(projectId);
    const candidates = artifactIds?.length
      ? artifactIds.map((id) => this.database.getWritingArtifact(id))
      : this.database
          .listWritingArtifacts(projectId)
          .filter(
            (item) =>
              item.status === "approved" && item.kind !== "export_bundle",
          );
    const artifacts = candidates.filter(
      (item): item is WritingArtifact => Boolean(item && item.projectId === projectId && item.status === "approved"),
    );
    if (!artifacts.length) throw new Error("没有可导出的已批准产物");
    for (const artifact of artifacts) {
      if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
        throw new Error(`批准产物缺失或摘要不符：${artifact.id}`);
      }
    }
    const exportPath = join(root, "exports", new Date().toISOString().replace(/[:.]/g, "-"));
    mkdirSync(exportPath, { recursive: false });
    const files = artifacts.flatMap((artifact) => {
      const prefix = `${artifact.kind}-${artifact.scopeKey}-v${artifact.version}`;
      const sources = [artifact.path];
      if (typeof artifact.metadata.markdownPath === "string") {
        sources.push(artifact.metadata.markdownPath);
      }
      for (const textFile of (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
        if (textFile.path) sources.push(textFile.path);
      }
      return sources.map((source, index) => {
        const destination = join(
          exportPath,
          `${prefix}-${index}-${basename(source)}`,
        );
        copyFileSync(source, destination);
        return destination;
      });
    });
    const manifestPath = join(exportPath, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ exportedAt: new Date().toISOString(), artifacts, files }, null, 2));
    const checksum = sha256(readFileSync(manifestPath));
    const artifact = this.database.createWritingArtifact({
      projectId,
      kind: "export_bundle",
      scopeKey: basename(exportPath),
      path: manifestPath,
      checksum,
      metadata: { exportPath, files },
      inputArtifactIds: artifacts.map((item) => item.id),
    });
    this.database.updateWritingArtifactStatus(artifact.id, "approved");
    return { exportPath, manifestPath, files, artifact: this.database.getWritingArtifact(artifact.id) };
  }
}
