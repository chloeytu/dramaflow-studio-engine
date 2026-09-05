import { existsSync, readFileSync } from "node:fs";

/**
 * Pure compatibility helpers for the retired V3/V4 writing pipeline.
 *
 * These functions remain available so historical artifacts can still be
 * inspected and exported. New project creation and the generic screenplay
 * builder do not import this module.
 */

export function repeatedEpisodeFingerprintWindows(
  episodes: Array<{ episode: number; fingerprints?: Record<string, unknown> }>,
) {
  const findings: Array<{ episodes: number[]; matchingFields: string[] }> = [];
  for (let index = 0; index <= episodes.length - 3; index += 1) {
    const window = episodes.slice(index, index + 3);
    const fields = Object.keys(window[0].fingerprints ?? {}).filter((field) => {
      const values = window.map((item) => JSON.stringify(item.fingerprints?.[field] ?? null));
      return values[0] === values[1] && values[1] === values[2];
    });
    if (fields.length >= 4) {
      findings.push({ episodes: window.map((item) => item.episode), matchingFields: fields });
    }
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
    candidates.push(...data.episodes.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
    ));
  }
  if (Array.isArray(data.scripts)) {
    candidates.push(...data.scripts.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
    ));
  }
  if (Array.isArray(data.unitBriefs)) {
    for (const unit of data.unitBriefs) {
      if (!unit || typeof unit !== "object") continue;
      const progression = (unit as Record<string, unknown>).episodeProgression;
      if (Array.isArray(progression)) {
        candidates.push(...progression.filter(
          (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
        ));
      }
    }
  }
  const seen = new Set<string>();
  const items: ChapterDensityAuditItem[] = [];
  for (const candidate of candidates) {
    const episode = Number(candidate.episode);
    const sourceChapterStart = Number(candidate.sourceChapterStart);
    const sourceChapterEnd = Number(candidate.sourceChapterEnd);
    if (
      !Number.isInteger(episode) ||
      episode <= frozenThroughEpisode ||
      !Number.isInteger(sourceChapterStart) ||
      !Number.isInteger(sourceChapterEnd)
    ) continue;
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

export function explicitRevisionEpisodeTargets(note: string, batchEpisodes: number[]) {
  const allowed = new Set(batchEpisodes);
  return [...new Set(note.split(/\r?\n/).flatMap((line) => {
    const match = line.match(
      /^\s*(?:[-*]\s*)?(?:退修(?:集)?\s*[:：]\s*)?(?:EP\s*0*|第\s*)(\d{1,3})(?:\s*集)?(?=\s|[:：]|$)/i,
    );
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

export function auditEpisodeDramaticLoad(
  episodeCard: Record<string, unknown>,
): EpisodeDramaticLoadAudit {
  const coreEvent = String(episodeCard.coreEvent ?? "").replace(/\s+/g, "");
  const resetConnectors = [
    ...coreEvent.matchAll(/回营后|返回[^，。；]{0,8}后|随后|接着|转而|与此同时|另一边/g),
  ].map((match) => match[0]);
  const completionSignals = [
    ...coreEvent.matchAll(/确认|完成|制成|建成|取得|捕获|首次出油|藏物|出发|退场|救回|封线|运回/g),
  ].map((match) => match[0]);
  const hardClauseBreaks = (coreEvent.match(/[；。]/g) ?? []).length;
  const hasIndependentReset = resetConnectors.length > 0 && hardClauseBreaks > 0;
  const primaryEventCount = hasIndependentReset && completionSignals.length >= 3 ? 2 : 1;
  const sceneChain = Array.isArray(episodeCard.sceneChain)
    ? episodeCard.sceneChain.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
    )
    : [];
  const causalBeatCount = sceneChain.reduce((total, scene) => {
    const fields = [
      "characterWant",
      "resistance",
      "action",
      "counteraction",
      "stateChange",
      "nextCausalLink",
    ];
    return total + (fields.every((field) => String(scene[field] ?? "").trim().length >= 4) ? 1 : 0);
  }, 0);
  const hasActiveResistance = sceneChain.some(
    (scene) => String(scene.resistance ?? "").trim().length >= 8 &&
      String(scene.counteraction ?? "").trim().length >= 8,
  );
  const hasForcedChoice = String(
    episodeCard.forcedChoice ?? episodeCard.protagonistChoice ?? "",
  ).trim().length >= 15;
  const hasIrreversibleChange = String(
    episodeCard.irreversibleValueChange ?? episodeCard.visibleResult ?? "",
  ).trim().length >= 15;
  const reasons: string[] = [];
  if (primaryEventCount > 1) {
    reasons.push(
      `核心事件在“${resetConnectors[0]}”前后分别形成独立任务，并出现${completionSignals.length}个结果信号`,
      "禁止把无因果关系的两个目标—阻力—结果链压进同一集；应回到五集单元重新分配",
    );
  }
  if (sceneChain.length < 2) {
    reasons.push("缺少至少两场彼此因果相连的场景链，不能把单一操作步骤当成完整戏剧事件");
  }
  if (causalBeatCount < 2) {
    reasons.push("场景链没有逐场写清欲望—阻力—行动—反动作—状态变化—下一因果");
  }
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
  for (let index = 0; index < text.length - 1; index += 1) {
    result.add(text.slice(index, index + 2));
  }
  return result;
}

export function referenceTemplateFullEpisodes(
  episodeCard: Record<string, unknown>,
  analysisPath: string,
  limit = 2,
) {
  if (!existsSync(analysisPath)) return [];
  const query = cjkBigrams(JSON.stringify({
    coreEvent: episodeCard.coreEvent,
    emotionalExplosion: episodeCard.emotionalExplosion,
    endingHook: episodeCard.endingHook,
    locations: episodeCard.locations,
  }));
  const analysis = JSON.parse(readFileSync(analysisPath, "utf8")) as {
    series?: Array<{ title?: string; episodes?: Array<{
      number?: number;
      scenes?: number;
      dialogue_lines?: number;
      action_blocks?: number;
      performed_han_chars?: number;
      action_han_chars?: number;
      substantive_blocks?: number;
      opening_blocks?: string[];
      ending_blocks?: string[];
      benchmark_blocks?: string[];
    }> }>;
  };
  const targetScenes = Math.max(
    1,
    Math.min(4, Array.isArray(episodeCard.sceneChain) ? episodeCard.sceneChain.length : 2),
  );
  const targetDialogue = /误会|关系|表态|质问|争执|暧昧|委屈|信任/u.test(JSON.stringify(episodeCard))
    ? 18
    : 12;
  const targetActions = /追|逃|打|猎|险|攻|抢|救|塌|滑/u.test(JSON.stringify(episodeCard))
    ? 12
    : 8;
  return (analysis.series ?? []).flatMap((series) => (series.episodes ?? []).map((episode) => {
    const blocks = episode.benchmark_blocks ?? [
      ...(episode.opening_blocks ?? []),
      ...(episode.ending_blocks ?? []),
    ];
    const text = blocks.join(" ");
    const lexicalScore = [...cjkBigrams(text)].filter((item) => query.has(item)).length;
    const structuralScore = Math.max(0, 8 - Math.abs((episode.scenes ?? 0) - targetScenes) * 2) +
      Math.max(0, 8 - Math.abs((episode.dialogue_lines ?? 0) - targetDialogue) / 2) +
      Math.max(0, 8 - Math.abs((episode.action_blocks ?? 0) - targetActions) / 2);
    const score = lexicalScore + structuralScore;
    return {
      score,
      sourceTitle: series.title ?? "优秀剧本",
      episode: episode.number ?? 0,
      sceneCount: episode.scenes ?? 0,
      dialogueLines: episode.dialogue_lines ?? 0,
      actionBlocks: episode.action_blocks ?? 0,
      performedHanChars: episode.performed_han_chars ?? 0,
      actionHanChars: episode.action_han_chars ?? 0,
      substantiveBlocks: episode.substantive_blocks ?? 0,
      fullEpisodeText: blocks.join("\n"),
      opening: episode.opening_blocks ?? [],
      ending: episode.ending_blocks ?? [],
    };
  }))
    .sort((left, right) =>
      right.score - left.score ||
      left.sourceTitle.localeCompare(right.sourceTitle) ||
      left.episode - right.episode
    )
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
  const lastQuoteBoundary = Math.max(
    beforeWindow.lastIndexOf("”"),
    beforeWindow.lastIndexOf("“"),
  );
  const before = beforeWindow.slice(lastQuoteBoundary + 1).trimStart();
  if (/水友\s*[：:]\s*$/u.test(before)) return "水友";
  const speakerCues =
    "道|说|问|喊|叫|笑|骂|调侃|提醒|提议|嘟囔|反问|回答|开口|欢呼|不满|认真|醒悟|疑惑|恍然大悟|欲言又止";
  const escapedNames = characterNames.map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  const cueCandidates = escapedNames.flatMap((escapedName, index) => {
    const name = characterNames[index];
    return [...before.matchAll(
      new RegExp(`${escapedName}[^，。！？…\\n]{0,18}(?:${speakerCues})`, "gu"),
    )].map((match) => ({ name, index: match.index ?? -1 }));
  }).sort((left, right) => right.index - left.index);
  if (cueCandidates.length) return cueCandidates[0].name;
  for (const name of characterNames) {
    const immediateAfter = new RegExp(
      `^[，。！？…\\s]{0,3}${name}[^，。！？…\\n]{0,24}(?:${speakerCues})`,
    ).exec(after);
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
        const explicitSpeaker = nearestNamedSpeaker(
          body,
          quoteStart,
          quoteEnd,
          characterNames,
          previousSpeaker,
        );
        const speaker = explicitSpeaker === "原著角色（按连续对话判断）" &&
          previousSpeaker &&
          characterNames.length === 2 &&
          characterNames.includes(previousSpeaker)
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
      const namedSpeakers = new Set(
        group.map((item) => item.speaker).filter((item) => characterNames.includes(item)),
      ).size;
      scenes.push({
        chapterNumber,
        score: overlap * 10 + namedSpeakers * 3 + Math.min(group.length, 6),
        sourceText,
        utterances: group,
      });
      group = [];
    };
    for (const utterance of utterances) {
      if (
        group.length &&
        (utterance.quoteStart - group.at(-1)!.quoteEnd > 360 || group.length >= 6)
      ) flush();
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
    .filter(
      (item, index, array) => array.findIndex((candidate) => candidate.line === item.line) === index,
    )
    .slice(0, 16);
  const voiceProfiles = characterNames.map((speaker) => {
    const lines = allUtterances
      .filter((item) => item.speaker === speaker)
      .map((item) => item.line);
    const endings = lines
      .map((line) => line.match(/([啊呀吧呢嘛呗啦哦哈？！…]{1,3})$/)?.[1])
      .filter(Boolean) as string[];
    const sortedLengths = lines
      .map((line) => line.replace(/\s+/g, "").length)
      .sort((left, right) => left - right);
    return {
      speaker,
      lineCountInExactRange: lines.length,
      medianCharacters: sortedLengths.length
        ? sortedLengths[Math.floor(sortedLengths.length / 2)]
        : 0,
      commonEndings: [...new Set(endings)].slice(0, 6),
      representativeLines: lines
        .map((line) => ({
          line,
          score: [...cjkBigrams(line)].filter((item) => query.has(item)).length,
        }))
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
      allowed: [
        "删除与当前场面无关的重复信息",
        "替换已变化的称谓或道具",
        "在自然停顿、动作或对方反应处分回合",
      ],
      forbidden: [
        "只保留原句信息结论而抹掉语气和人物关系",
        "为满足回合数把一句完整口语切成多句",
        "原著已有可用台词时无理由另造同义短句",
      ],
    },
  };
}

export function normalizeEpisodeRuntimeForWriting(
  episode: Record<string, unknown> & { episode: number },
  targetSeconds: number | null | undefined,
) {
  if (targetSeconds == null || !Number.isFinite(targetSeconds) || targetSeconds <= 0) return episode;
  const normalizedTarget = Math.round(targetSeconds);
  const rawScenes = Array.isArray(episode.scenes)
    ? episode.scenes.filter(
      (scene): scene is Record<string, unknown> => Boolean(scene) && typeof scene === "object",
    )
    : [];
  const durationKey = rawScenes.some((scene) => typeof scene.seconds === "number")
    ? "seconds"
    : "durationSec";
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
        measurableChange: typeof (episode.resourceDelta as Record<string, unknown>).measurableChange ===
            "string"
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
