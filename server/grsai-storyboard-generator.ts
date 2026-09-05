import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import type {
  Project,
  StoryboardAssetSlot,
  StoryboardShot,
  StoryboardStagingFrame,
} from "../shared/types.js";
import { DramaDatabase } from "./database.js";
import { events } from "./events.js";
import { TEMP_DIR } from "./config.js";
import {
  inspectStoryboardPng,
  nextStoryboardOutputPath,
} from "./codex-storyboard-generator.js";
import {
  buildStoryboardContinuityContext,
  isBackgroundOnlyStoryboardCharacter,
  orderStoryboardReferencesForShot,
  selectStoryboardReferences,
  storyboardReferenceKind,
  storyboardReferenceSpec,
  writeStoryboardPrompt,
} from "./storyboards.js";
import { projectStyleFrom, projectVisualStyleBlock } from "./visual-style.js";

const execFileAsync = promisify(execFile);
const KEYCHAIN_ACCOUNT = "DramaFlow";
const KEYCHAIN_SERVICE = "com.dramaflow.grsai.api-key";
export const DEFAULT_GRSAI_BASE_URL = "https://grsai.dakka.com.cn";

export function imageDownloadCurlArgs(url: string, outputPath: string) {
  return [
    "--fail",
    "--location",
    "--silent",
    "--show-error",
    "--retry",
    "2",
    "--retry-all-errors",
    "--retry-delay",
    "2",
    "--connect-timeout",
    "20",
    // Image CDNs occasionally leave a connection open while delivering only a
    // few bytes per second. Without a low-speed limit one bad URL blocks the
    // single storyboard queue for up to 20 minutes (per retry).
    "--speed-limit",
    "8192",
    "--speed-time",
    "30",
    "--max-time",
    "300",
    "--output",
    outputPath,
    url,
  ];
}

export async function downloadHttpImageInRanges(url: string, outputPath: string) {
  const { stdout: headers } = await execFileAsync(
    "/usr/bin/curl",
    [
      "--head",
      "--location",
      "--silent",
      "--show-error",
      "--connect-timeout",
      "20",
      "--max-time",
      "60",
      url,
    ],
    { maxBuffer: 2 * 1024 * 1024 },
  );
  const lengths = [...headers.matchAll(/^content-length:\s*(\d+)\s*$/gim)];
  const contentLength = Number(lengths.at(-1)?.[1] ?? 0);
  // Some GRS result CDNs answer HEAD with a one-byte placeholder even though
  // a normal GET returns the complete image. Treat implausibly small HEAD
  // lengths as unknown and use the proven full-download path; constructing a
  // 0-0 range from that placeholder otherwise produces the recurring
  // “分段下载大小不符：1/1” failure after generation has already succeeded.
  if (!Number.isFinite(contentLength) || contentLength < 50 * 1024) {
    await execFileAsync(
      "/usr/bin/curl",
      imageDownloadCurlArgs(url, outputPath),
      { maxBuffer: 2 * 1024 * 1024 },
    );
    return;
  }

  // Provider CDNs can throttle one long-lived transfer to a few KB/s, while
  // byte-range requests remain healthy. Download bounded chunks with a
  // small amount of concurrency, then assemble the exact original payload.
  const chunkSize = 1024 * 1024;
  const parts = Array.from(
    { length: Math.ceil(contentLength / chunkSize) },
    (_, index) => ({
      index,
      start: index * chunkSize,
      end: Math.min(contentLength - 1, (index + 1) * chunkSize - 1),
      path: `${outputPath}.part-${String(index).padStart(3, "0")}`,
    }),
  );
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, parts.length) }, async () => {
    while (cursor < parts.length) {
      const part = parts[cursor++];
      await execFileAsync(
        "/usr/bin/curl",
        [
          "--fail",
          "--location",
          "--silent",
          "--show-error",
          "--retry",
          "4",
          "--retry-all-errors",
          "--retry-delay",
          "2",
          "--connect-timeout",
          "20",
          "--max-time",
          "300",
          "--range",
          `${part.start}-${part.end}`,
          "--output",
          part.path,
          url,
        ],
        { maxBuffer: 2 * 1024 * 1024 },
      );
      const expected = part.end - part.start + 1;
      if (readFileSync(part.path).byteLength !== expected) {
        throw new Error(`分段下载大小不符：${part.index + 1}/${parts.length}`);
      }
    }
  });
  try {
    await Promise.all(workers);
    writeFileSync(
      outputPath,
      Buffer.concat(parts.map((part) => readFileSync(part.path))),
    );
  } finally {
    for (const part of parts) {
      if (existsSync(part.path)) unlinkSync(part.path);
    }
  }
}

interface EditedStagingPrompt {
  imagePrompt: string;
  characters: Array<{
    name: string;
    count: number | string;
    position: string;
    pose: string;
    gaze: string;
    bodyDirection: string;
    support: string;
    heldProps: string[];
  }>;
  props: Array<{
    name: string;
    count: string;
    owner: string;
    placement: string;
  }>;
}

function isCollectiveStagingRole(name: string) {
  return /群|众|队|族|群体|若干|人员/.test(name);
}

function inferCharacterCount(
  name: string,
  sourceText: string,
  keyframeText = "",
): number | string {
  if (!isCollectiveStagingRole(name)) return 1;
  if (/豺/.test(name)) {
    const directCount = /([零〇一二两三四五六七八九十百千万\d]+只)豺/.exec(keyframeText)?.[1];
    const mentioned = keyframeText.match(/(?:一只|一头|1只|1头)[^，；。]{0,8}豺/g)?.length ?? 0;
    const impliedTwo = /阿花[^；。]{0,30}(?:豺)[^；。]{0,50}阿珍[^；。]{0,30}(?:豺)/.test(keyframeText);
    if (directCount) return `1组（恰好${directCount}豺）`;
    if (mentioned || impliedTwo) return `1组（恰好${Math.max(mentioned, impliedTwo ? 2 : 0)}只豺）`;
  }
  if (/麋鹿|鹿群/.test(name)) {
    const deerCount = /([零〇一二两三四五六七八九十百千万\d]+头)(?:虚弱)?麋鹿/.exec(keyframeText)?.[1] ??
      /([零〇一二两三四五六七八九十百千万\d]+头)(?:虚弱)?麋鹿/.exec(sourceText)?.[1];
    if (deerCount) return `1组（恰好${deerCount}麋鹿）`;
  }
  const ordinaryCount = /([零〇一二两三四五六七八九十百千万\d]+(?:多|余|来)?条)湾鳄/.exec(sourceText)?.[1];
  if (/首领/.test(name) && ordinaryCount) {
    return `1组（湾鳄首领1条＋普通湾鳄${ordinaryCount}）`;
  }
  if (/队伍|队员/.test(name)) return `1组（恰好3名普通队员，不含已单列的具名人物）`;
  if (/操作员/.test(name)) return `1组（恰好3名互不重复的操作员）`;
  if (/安保/.test(name)) return `1组（恰好2名互不重复的安保人员）`;
  if (/医护/.test(name)) return `1组（恰好2名互不重复的医护人员）`;
  return "1组（恰好3个互不重复的群体成员）";
}

function stagingChineseNumber(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits: Record<string, number> = {
    "零": 0, "〇": 0, "一": 1, "两": 2, "二": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
  };
  if (value === "十") return 10;
  if (value.includes("十")) {
    const [tens, ones] = value.split("十");
    return (tens ? digits[tens] ?? 0 : 1) * 10 + (ones ? digits[ones] ?? 0 : 0);
  }
  return digits[value] ?? 1;
}

function stagingVisibleBodyCount(count: number | string) {
  if (typeof count === "number") return count;
  const quantities = [...count.matchAll(/([\d零〇一二两三四五六七八九十百千]+)(?:名|个|只|头|条)/g)]
    .map((match) => stagingChineseNumber(match[1]));
  return quantities.length ? quantities.reduce((sum, value) => sum + value, 0) : 1;
}

function stagingSourceSection(sourceText: string, name: string) {
  return new RegExp(
    `【${name}】\\s*([\\s\\S]*?)(?=\\n【[^】]+】|$)`,
  ).exec(sourceText)?.[1]?.trim() ?? "";
}

function uniqueNames(value: string) {
  return [...new Set(value
    .split(/[、,，;；\n]/)
    .map((item) => item.trim())
    .filter((item) => item && item !== "无"))];
}

interface StagingTimelineEntry {
  time: string;
  composition: string;
  action: string;
  dialogue: string;
}

export interface StagingScenePlan {
  sceneIndex: number;
  sceneName: string;
  sceneDescription: string;
  timeRange: string;
  entries: StagingTimelineEntry[];
  keyframe: StagingTimelineEntry | null;
  characterNames: string[];
  propNames: string[];
  sourceShotIds?: string[];
}

function cleanStagingAction(action: string) {
  // Keep transition markers and both sides of a compound timed action. Scene
  // planning below owns the physical-scene split; truncating here used to
  // erase the field action before a monitoring-room reaction.
  return action
    .split(/[；。]/)
    .map((clause) => clause.trim())
    .filter((clause) => clause &&
      !/也就是.+自身[左右]手边看向/.test(clause) &&
      !/位于画面[^；。]{0,36}也就是[^；。]{0,30}[左右]手边/.test(clause) &&
      !/抬眼回应，嘴角绷直、肩线转向/.test(clause) &&
      !/若发生位移|主行动者受当前变化刺激|说话时保持自然口型|保持在画面[左右]侧/.test(clause))
    .join("；");
}

interface StagingPromptInventory {
  characterNames: string[];
  propNames: string[];
  keyframe: StagingTimelineEntry | null;
}

function stagingTimeline(sourceText: string): StagingTimelineEntry[] {
  return [...sourceText.matchAll(
    /(\d{2}:\d{2}(?:\.\d+)?-\d{2}:\d{2}(?:\.\d+)?)([\s\S]*?)(?=\n\d{2}:\d{2}(?:\.\d+)?-\d{2}:\d{2}(?:\.\d+)?|$)/g,
  )].map((match) => {
    const block = match[2];
    const rawAction = /【人物动作】([\s\S]*?)(?=；?对白：|$)/.exec(block)?.[1]?.trim() ?? "";
    return {
      time: match[1],
      composition: /【构图】([\s\S]*?)(?=；?【|对白：|$)/.exec(block)?.[1]?.trim() ?? "",
      action: cleanStagingAction(rawAction),
      dialogue: /对白：([\s\S]*?)(?=【光影】|【音效】|音效：|$)/.exec(block)?.[1]?.trim() ?? "",
    };
  }).filter((entry) => entry.action || entry.dialogue);
}

function stagingSceneDefinitions(shot: StoryboardShot) {
  const section = stagingSourceSection(shot.sourceText, "场景描述");
  const matches = [...section.matchAll(
    /场景名称：([^\n]+)\s*([\s\S]*?)(?=\n\s*场景名称：|$)/g,
  )];
  if (matches.length) {
    return matches.map((match, sceneIndex) => ({
      sceneIndex,
      sceneName: match[1].trim(),
      sceneDescription: match[2].trim(),
    }));
  }
  return [{
    sceneIndex: 0,
    sceneName: /shot\s*\d+\s+(.+?)\s+(?:凌晨|清晨|晨|上午|中午|正午|下午|傍晚|黄昏|夜|日)\s*\//i.exec(shot.title ?? "")?.[1]?.trim() || shot.title || "当前场景",
    sceneDescription: section,
  }];
}

function stagingSceneScore(text: string, sceneName: string, description: string) {
  let score = text.includes(sceneName) ? 120 : 0;
  const rules: Array<[RegExp, RegExp]> = [
    [/监控台|演播|导播/, /监控|大屏|主屏|操作台|座椅|监控墙|机位|回放信号/],
    [/病房|医院/, /病床|病房|床侧|医疗|设备低鸣/],
    [/书房|木楼|沈家/, /书桌|书房|木楼|躺椅|宅院/],
    [/海边|海岸|沙滩|湾鳄/, /海边|海岸|沙滩|潮水|湿沙|湾鳄|坡口/],
    [/沙坑|水洞|洞口|山洞/, /沙坑|水洞|洞口|山洞|铁链|矿石|钛合金箱/],
    [/营地|石屋|生产点/, /营地|石屋|水车|砖棚|砖窑|水槽|石坡|救援机|院外/],
    [/密林|丛林/, /密林|树后|林口|灌木|兽道|腐叶/],
  ];
  for (const [scenePattern, evidencePattern] of rules) {
    if (scenePattern.test(sceneName) && evidencePattern.test(text)) score += 45;
  }
  const allowDescriptionMatch = !/监控台|演播|导播/.test(sceneName) ||
    /监控|大屏|主屏|操作台|座椅|监控墙|机位|回放信号/.test(text);
  const fragments = allowDescriptionMatch ? description
    .split(/[，。；、\s]/)
    .flatMap((part) => part.length >= 4 ? [part.slice(0, 4), part.slice(-4)] : [part])
    .filter((part) => part.length >= 2) : [];
  score += fragments.filter((fragment) => text.includes(fragment)).length * 7;
  return score;
}

function stagingExplicitScene(text: string, names: string[]) {
  const quoted = /(?:镜头切至场景|视线切至场景|镜头切到|画面切到)[“"]?([^”"；。]+)[”"]?/.exec(text)?.[1]?.trim();
  if (quoted) return names.find((name) => quoted.includes(name) || name.includes(quoted)) ?? null;
  return names.find((name) => text.includes(`场景“${name}”`) || text.includes(`场景\"${name}\"`)) ?? null;
}

export function buildStagingScenePlans(shot: StoryboardShot): StagingScenePlan[] {
  const scenes = stagingSceneDefinitions(shot);
  const sourceCharacters = uniqueNames(stagingSourceSection(shot.sourceText, "出场人物"));
  const sourceProps = uniqueNames(stagingSourceSection(shot.sourceText, "出场道具"));
  const timeline = stagingTimeline(shot.sourceText);
  if (scenes.length === 1) {
    const candidates = timeline.map((entry) => ({
      entry,
      roles: sourceCharacters.filter((name) =>
        stagingRoleVisibleInAction(`${entry.composition}\n${entry.action}`, name) ||
        stagingMentionsRole(entry.composition, name),
      ),
    }));
    const best = candidates.reduce<typeof candidates[number] | null>((chosen, candidate) => {
      if (!chosen) return candidate;
      const chosenScore = chosen.roles.length * 100 + stagingKeyframeScore(chosen.entry, sourceCharacters, sourceProps, 0);
      const candidateScore = candidate.roles.length * 100 + stagingKeyframeScore(candidate.entry, sourceCharacters, sourceProps, 0);
      return candidateScore >= chosenScore ? candidate : chosen;
    }, null);
    const keyframe = best?.entry ?? selectStagingKeyframe(timeline, sourceCharacters, sourceProps);
    const sceneText = timeline.map((entry) => `${entry.composition}\n${entry.action}`).join("\n");
    const physicalRoles = sourceCharacters.filter((name) =>
      candidates.some((candidate) => candidate.roles.includes(name)) ||
      stagingMentionsRole(stagingSourceSection(shot.sourceText, "人物位置"), name),
    );
    return [{
      ...scenes[0],
      timeRange: timeline.map((entry) => entry.time).filter(Boolean).join("、"),
      entries: timeline,
      keyframe,
      characterNames: physicalRoles.length ? physicalRoles : sourceCharacters,
      propNames: sourceProps.filter((name) => sceneText.includes(name)),
    }];
  }

  const assigned = scenes.map(() => [] as StagingTimelineEntry[]);
  let currentScene = 0;
  for (const entry of timeline) {
    const monitorIndex = scenes.findIndex((scene) => /监控台|演播|导播/.test(scene.sceneName));
    const explicitMonitorMarker = ["画面随监控信号切到", "监控画面切到", "切回监控"]
      .map((marker) => entry.action.lastIndexOf(marker))
      .reduce((highest, index) => Math.max(highest, index), -1);
    const genericCutMarker = entry.action.lastIndexOf("画面切到");
    const genericMonitorMarker = monitorIndex >= 0 && genericCutMarker >= 0 &&
      /监控|操作台|座椅|大屏|屏幕|站起|盯住/.test(entry.action.slice(genericCutMarker))
      ? genericCutMarker
      : -1;
    const monitorMarker = Math.max(explicitMonitorMarker, genericMonitorMarker);
    const primaryEntry = monitorMarker > 0
      ? {
        ...entry,
        // The composition of these malformed compound entries usually
        // describes the destination monitor screen, not the field action that
        // occurs before the cut. Keeping it would pull screen-only subjects
        // into the monitoring room's physical cast.
        composition: "",
        action: entry.action.slice(0, monitorMarker).trim(),
      }
      : entry;
    const text = `${primaryEntry.composition}\n${primaryEntry.action}`;
    const explicitName = stagingExplicitScene(text, scenes.map((scene) => scene.sceneName));
    const scores = scenes.map((scene) => stagingSceneScore(text, scene.sceneName, scene.sceneDescription));
    const highest = Math.max(...scores);
    let selected = explicitName
      ? scenes.findIndex((scene) => scene.sceneName === explicitName)
      : highest > 0 ? scores.indexOf(highest) : currentScene;
    // A field location visible only inside a monitor is not the physical
    // location of the camera. Lock these entries to the monitoring room so a
    // camp frame can never become "people watching the camp on a screen".
    const isMonitorCamera = /监控屏|监控画面|屏幕内|屏幕显示|操作台|大屏|另一块屏幕|萧宁虚化的脸侧/.test(text);
    if (monitorIndex >= 0 && isMonitorCamera) selected = monitorIndex;
    // Some generated breakdowns put a destination label before one last field
    // action. Concrete environment evidence wins over that malformed label.
    if (explicitName && highest >= 45 && scores[selected] < highest) selected = scores.indexOf(highest);
    currentScene = Math.max(0, selected);
    assigned[currentScene].push(primaryEntry);

    // One timed entry can contain a field action followed by a monitoring-room
    // reaction. Add a synthetic entry for the latter physical scene.
    if (monitorMarker >= 0) {
      if (monitorIndex >= 0 && monitorIndex !== currentScene) {
        assigned[monitorIndex].push({
          ...entry,
          composition: "",
          action: entry.action.slice(monitorMarker),
        });
      }
    }
  }

  // Ensure every declared physical scene receives a frame even when the source
  // uses an imprecise transition phrase.
  return scenes.map((scene, index) => {
    let entries = assigned[index];
    if (!entries.length) {
      entries = timeline.filter((entry) =>
        stagingSceneScore(`${entry.composition}\n${entry.action}`, scene.sceneName, scene.sceneDescription) > 0,
      );
    }
    const sceneText = entries.map((entry) => `${entry.composition}\n${entry.action}`).join("\n");
    let sceneCharacters = sourceCharacters.filter((name) => stagingMentionsRole(sceneText, name));
    const candidates = entries.map((entry) => ({
      entry,
      roles: sourceCharacters.filter((name) =>
        stagingRoleVisibleInAction(`${entry.composition}\n${entry.action}`, name) ||
        (!/监控台|演播|导播/.test(scene.sceneName) && stagingMentionsRole(entry.composition, name)),
      ),
    }));
    const best = candidates.reduce<typeof candidates[number] | null>((chosen, candidate) => {
      if (!chosen) return candidate;
      const chosenScore = chosen.roles.length * 100 + stagingKeyframeScore(chosen.entry, sourceCharacters, sourceProps, 0);
      const candidateScore = candidate.roles.length * 100 + stagingKeyframeScore(candidate.entry, sourceCharacters, sourceProps, 0);
      return candidateScore >= chosenScore ? candidate : chosen;
    }, null);
    // A staging frame represents the complete plot inside one physical scene,
    // not a single timestamp. Include the union of every role that physically
    // appears anywhere in this scene, while still excluding screen-only roles
    // and people from the shot's other physical locations.
    const physicalSceneCharacters = sourceCharacters.filter((name) =>
      candidates.some((candidate) => candidate.roles.includes(name)),
    );
    if (physicalSceneCharacters.length) sceneCharacters = physicalSceneCharacters;
    const keyframe = best?.entry ?? null;
    const keyframeText = `${keyframe?.composition ?? ""}\n${keyframe?.action ?? ""}`;
    return {
      ...scene,
      timeRange: entries.map((entry) => entry.time).filter(Boolean).join("、"),
      entries,
      keyframe,
      characterNames: sceneCharacters,
      propNames: sourceProps.filter((name) => sceneText.includes(name)),
    };
  });
}

function episodeStagingSceneKey(value: string) {
  return value
    .normalize("NFKC")
    .replace(/·(?:反面|背面|后视).*$/u, "")
    .replace(/\s+(?:凌晨|清晨|晨|上午|中午|正午|下午|傍晚|黄昏|夜|日)\s*\/(?:内外|内|外)\s*$/u, "")
    .replace(/[\s_\-/·]+/g, "")
    .trim()
    .toLocaleLowerCase();
}

export interface EpisodeStagingSceneGroup extends StagingScenePlan {
  representativeShotId: string;
  shotNumbers: number[];
}

/**
 * Collapse a full episode into physical-scene staging work. A scene that runs
 * across several shots is represented once, with the union of every role,
 * prop and dramatic beat that physically appears there.
 */
export function buildEpisodeStagingSceneGroups(
  shots: StoryboardShot[],
): EpisodeStagingSceneGroup[] {
  const groups = new Map<string, EpisodeStagingSceneGroup>();
  for (const shot of [...shots].sort((left, right) => left.shotNumber - right.shotNumber)) {
    for (const plan of buildStagingScenePlans(shot)) {
      const key = episodeStagingSceneKey(plan.sceneName) || `${shot.id}:${plan.sceneIndex}`;
      const existing = groups.get(key);
      if (!existing) {
        groups.set(key, {
          ...plan,
          sceneIndex: groups.size,
          representativeShotId: shot.id,
          sourceShotIds: [shot.id],
          shotNumbers: [shot.shotNumber],
        });
        continue;
      }
      existing.entries.push(...plan.entries);
      existing.timeRange = [
        existing.timeRange,
        plan.timeRange,
      ].filter(Boolean).join("、");
      existing.characterNames = [...new Set([
        ...existing.characterNames,
        ...plan.characterNames,
      ])];
      existing.propNames = [...new Set([
        ...existing.propNames,
        ...plan.propNames,
      ])];
      existing.sourceShotIds = [...new Set([
        ...(existing.sourceShotIds ?? []),
        shot.id,
      ])];
      existing.shotNumbers.push(shot.shotNumber);
      if (!existing.sceneDescription && plan.sceneDescription) {
        existing.sceneDescription = plan.sceneDescription;
      }
      if (!existing.keyframe || plan.characterNames.length >= existing.characterNames.length) {
        existing.keyframe = plan.keyframe ?? existing.keyframe;
      }
    }
  }
  return [...groups.values()].map((group, sceneIndex) => ({
    ...group,
    sceneIndex,
    shotNumbers: [...new Set(group.shotNumbers)].sort((left, right) => left - right),
  }));
}

function stagingRoleTokens(name: string) {
  const tokens = name.split(/[与及和]/).map((item) => item.trim()).filter(Boolean);
  const collectiveBase = name.replace(/(?:若干|数名|多人|一行人|一群|众人|群体)$/u, "").trim();
  if (collectiveBase && collectiveBase !== name) tokens.push(collectiveBase);
  if (/队伍$/.test(name)) tokens.push(name.replace(/队伍$/, "队员"));
  if (/湾鳄/.test(name)) tokens.push("湾鳄", "鳄群", "鳄鱼", "首领");
  if (/麋鹿|鹿群/.test(name)) tokens.push("麋鹿", "鹿群");
  if (/豺/.test(name)) tokens.push("豺群", "豺");
  return tokens.length ? tokens : [name];
}

function stagingMentionsRole(text: string, name: string) {
  return stagingRoleTokens(name).some((token) => text.includes(token));
}

const stagingPhysicalVerb =
  /横刀|挡|握|持|举|拿|拾|抱|推|拉|抓|踢|踩|扑|跃|冲|跑|走|蹲|跪|坐|伏|倒|站|抬|转身|转头|回头|看向|盯住|瞄准|射|落地|贴地|绕|拦|护住|指向|贴住|压住|撑住|攥|跟跑|盘旋|飞|包抄|接住|放下|俯身|前倾|后撤|侧身|翻滚|翻身|摸过|抚摸|摸向|摸|穿过|靠近|拎|挖|低头|抬头|炖煮|洗|刮|提起|检查|扶住|作业|码到|滑动|操作|站起|坐直|停步|等待/;

function stagingRoleVisibleInAction(action: string, name: string) {
  return stagingRoleTokens(name).some((token) => {
    let from = 0;
    while (from < action.length) {
      const index = action.indexOf(token, from);
      if (index < 0) return false;
      const clauseStart = Math.max(
        action.lastIndexOf("；", index),
        action.lastIndexOf("。", index),
        action.lastIndexOf("，", index),
      ) + 1;
      const clauseEndCandidates = ["；", "。"].map((separator) => {
        const found = action.indexOf(separator, index);
        return found < 0 ? action.length : found;
      });
      const clauseEnd = Math.min(...clauseEndCandidates);
      const before = action.slice(clauseStart, index);
      const after = action.slice(index + token.length, Math.min(clauseEnd, index + token.length + 40));
      const sentenceStart = Math.max(
        action.lastIndexOf("；", index),
        action.lastIndexOf("。", index),
        action.lastIndexOf("\n", index),
      ) + 1;
      const sentenceBefore = action.slice(sentenceStart, index);
      const screenOnly = (
        /(?:屏幕|主屏|大屏|监控屏|监控墙|回放|照片|机位)(?:中|里|上|内)?/.test(before) ||
        /(?:屏幕|主屏|大屏|监控屏|监控墙)(?:中|里|上|内)[^；。\n]*$/.test(sentenceBefore) ||
        /(?:屏幕|主屏|大屏|监控屏|监控墙)显示[^；。\n]*$/.test(sentenceBefore) ||
        /^的(?:工具|画面|住所|地基|营地|生产|运输|住房|评分)/.test(after) ||
        /(?:出现在|位于)[^；。]{0,24}(?:屏幕|主屏|大屏|监控屏|监控墙)(?:中|里|上|内)/.test(after)
      ) && /屏幕|主屏|大屏|监控|回放|画面|机位/.test(action);
      const watchedOnly = /(?:看向|盯住|注视|指向|望向)[^；。]{0,12}$/.test(before) &&
        !stagingPhysicalVerb.test(after) &&
        /屏幕|监控|回放|机位/.test(action);
      const acts = stagingPhysicalVerb.test(after);
      const receivesPhysicalAction =
        /(?:拉着|拉|抱着|抱|护住|托住|扶着|推着|抓住|递给|挡在|扑撞|扑倒|扑向|直指|靠近|推向|摸过|抚摸|摸)[^；。]{0,24}$/.test(before);
      const visibleLookTarget =
        /(?:看向|盯住|注视|望向)[^；。]{0,12}$/.test(before) &&
        !/屏幕|监控|回放|机位/.test(action);
      if (!screenOnly && !watchedOnly && (acts || receivesPhysicalAction || visibleLookTarget)) return true;
      from = index + token.length;
    }
    return false;
  });
}

function stagingKeyframeScore(
  entry: StagingTimelineEntry,
  characterNames: string[],
  propNames: string[],
  index: number,
) {
  const text = entry.action;
  const physicalVerbs = text.match(
    /横刀|挡|握|持|举|拿|拾|抱|推|拉|抓|踢|踩|扑|跃|冲|跑|走|蹲|跪|坐|伏|倒|站|抬|转身|回头|看向|盯住|瞄准|射|落地|贴地|绕|拦|护住|指向|贴住|压住|撑住/g,
  )?.length ?? 0;
  const visibleRoles = characterNames.filter((name) => stagingRoleVisibleInAction(text, name)).length;
  const visibleProps = propNames.filter((name) => text.includes(name)).length;
  const genericPenalty = /先完成可见判断|保持剧本规定|完成对应的可见反应|承接上一段/.test(text) ? 8 : 0;
  const moderationPenalty = text.match(
    /流血|血迹|伤口|刺入|钉入|砍中|斩中|轰中|砸中|咬中|贯穿|撕裂|刀锋正对|砍刀|长刀|匕首|上颚|鳄口|横踢|卡在[^，。；]{0,20}(?:鳄口|上颚|身体)/g,
  )?.length ?? 0;
  return physicalVerbs * 5 + visibleRoles * 3 + visibleProps * 3 + index / 100 - genericPenalty - moderationPenalty * 24;
}

function selectStagingKeyframe(
  entries: StagingTimelineEntry[],
  characterNames: string[],
  propNames: string[],
) {
  if (!entries.length) return null;
  return entries.reduce((best, entry, index) =>
    stagingKeyframeScore(entry, characterNames, propNames, index) >=
        stagingKeyframeScore(best.entry, characterNames, propNames, best.index)
      ? { entry, index }
      : best,
  { entry: entries[0], index: 0 }).entry;
}

export function stagingPromptInventory(shot: StoryboardShot): StagingPromptInventory {
  const sourceCharacters = uniqueNames(stagingSourceSection(shot.sourceText, "出场人物"));
  const sourceProps = uniqueNames(stagingSourceSection(shot.sourceText, "出场道具"));
  const entries = stagingTimeline(shot.sourceText);
  const keyframe = selectStagingKeyframe(entries, sourceCharacters, sourceProps);
  const keyframeText = keyframe?.action ?? stagingSourceSection(shot.sourceText, "剧本");
  let characterNames = sourceCharacters.filter((name) => stagingRoleVisibleInAction(keyframeText, name));
  if (!characterNames.length && keyframe) {
    for (const entry of entries.slice(0, entries.indexOf(keyframe)).reverse()) {
      characterNames = sourceCharacters.filter((name) => stagingRoleVisibleInAction(entry.action, name));
      if (characterNames.length) break;
    }
  }
  if (!characterNames.length && sourceCharacters.length) {
    const foregroundLedger = stagingSourceSection(shot.sourceText, "人物位置")
      .split(/画面后景：/)[0];
    characterNames = sourceCharacters.filter((name) => stagingMentionsRole(foregroundLedger, name));
  }
  if (!characterNames.length && sourceCharacters.length) {
    characterNames = [sourceCharacters[0]];
  }
  if (
    keyframeText.includes("母鹿") &&
    !characterNames.some((name) => /麋鹿|鹿群|母鹿/.test(name))
  ) {
    characterNames.push("虚弱母鹿");
  }
  const exactProps = sourceProps.filter((name) => keyframeText.includes(name));
  const propNames = exactProps.length
    ? exactProps
    : sourceProps.filter((name) => {
      if (/刀|剑/.test(name)) return /刀|剑/.test(keyframeText);
      if (/弓|箭/.test(name)) return keyframeText.includes(name.slice(-1));
      return false;
    }).slice(0, 1);
  return { characterNames, propNames, keyframe };
}

function stagingClauses(text: string) {
  return text
    .split(/[。；;\n]/)
    .map((item) => item.replace(/^[-—\s]+/, "").trim())
    .filter(Boolean);
}

function stagingRelevantClause(
  role: string,
  keyframe: StagingTimelineEntry | null,
  entries: StagingTimelineEntry[],
  script: string,
) {
  // The staging image is one spatial tableau for the complete plot inside this
  // physical scene. Give every scene participant one representative action,
  // preferring their latest visible state so entrances, handoffs and exits are
  // reflected without cloning the same person across multiple timestamps.
  const candidates = entries
    .flatMap((entry) => entry.action.split(/[。；;\n]/))
    .map((item) => item.trim())
    .filter((item) => item && stagingMentionsRole(item, role));
  const physical = candidates.filter((clause) => stagingRoleVisibleInAction(clause, role));
  return physical.at(-1) ?? candidates.at(-1) ??
    (keyframe ? stagingClauses(keyframe.action).find((clause) => stagingMentionsRole(clause, role)) : undefined) ??
    [...stagingClauses(script)].reverse().find((clause: string) => stagingMentionsRole(clause, role)) ?? "";
}

function stagingPosition(
  role: string,
  roleIndex: number,
  roleCount: number,
  clause: string,
  sourceText: string,
) {
  for (const token of stagingRoleTokens(role)) {
    const index = clause.indexOf(token);
    if (index < 0) continue;
    const nearby = clause.slice(index, index + token.length + 30);
    const explicitPosition = /(?:位于|在|从|由)?(画面(?:左|右|中央|中部)[^，；。]{0,12})/.exec(nearby)?.[1];
    if (explicitPosition) return explicitPosition;
  }
  if (!clause) {
    const ledgerPosition = stagingClauses(stagingSourceSection(sourceText, "人物位置"))
      .find((item) => stagingMentionsRole(item, role));
    if (ledgerPosition) return ledgerPosition;
  }
  if (roleCount === 1) return "画面中景中心，完整露出身体与脚下支撑";
  const positions = roleCount <= 3
    ? ["左侧中景", "画面中央中景", "右侧中景"]
    : ["左前景", "中央前景", "右前景", "左后景", "中央后景", "右后景"];
  return `${positions[roleIndex % positions.length]}，与其互动对象保持无遮挡的可读距离`;
}

function stagingBodyDirection(role: string, clause: string, gaze: string) {
  const side = /背对镜头/.test(clause)
    ? "背对镜头"
    : /正对镜头|正面对镜头/.test(clause)
      ? "正面对镜头"
      : /侧对镜头|侧面/.test(clause)
        ? "侧面对镜头"
        : `躯干斜向${gaze}`;
  const screenDirection = /画面左侧|向左|左后/.test(clause)
    ? "人物左手靠画面左侧、右手靠画面右侧"
    : /画面右侧|向右|右后/.test(clause)
      ? "人物右手靠画面右侧、左手靠画面左侧"
      : "左右手按人物自身方向准确区分，禁止镜像互换";
  return `${side}；${screenDirection}`;
}

function stagingSceneForKeyframe(
  shot: StoryboardShot,
  entries: StagingTimelineEntry[],
  keyframe: StagingTimelineEntry | null,
) {
  const selectedIndex = keyframe ? entries.indexOf(keyframe) : entries.length - 1;
  let sceneName = "";
  let hasExplicitSceneCut = false;
  for (const entry of entries.slice(0, selectedIndex + 1)) {
    const explicit = /(?:镜头切至场景|镜头切到|画面切到)[“\"]?([^”\"；。]+)[”\"]?/.exec(entry.action)?.[1]?.trim();
    if (explicit) {
      sceneName = explicit;
      hasExplicitSceneCut = true;
    }
  }
  if (!sceneName) {
    sceneName = /shot\s*\d+\s+(.+?)\s+(?:凌晨|清晨|晨|上午|中午|正午|下午|傍晚|黄昏|夜|日)\s*\/./i.exec(shot.title)?.[1]?.trim() ?? "";
  }
  const sceneSection = stagingSourceSection(shot.sourceText, "场景描述");
  const availableSceneNames = [...sceneSection.matchAll(/场景名称：([^\n]+)/g)]
    .map((match) => match[1].trim());
  if (!hasExplicitSceneCut && availableSceneNames.length > 1) {
    const action = keyframe?.action ?? "";
    const inferred = availableSceneNames.find((name) => {
      if (/监控台/.test(name)) return /监控墙|监控屏|操作台|大屏|回放|机位切换/.test(action);
      if (/木楼|书房|病房/.test(name)) return /躺椅|书桌|病床|床侧|病房|书房/.test(action);
      if (/沙坑|水洞/.test(name)) return /钛合金箱|箱口|铁链|黄色矿石|水洞/.test(action);
      if (/海边沙滩/.test(name)) return /钛合金箱|海边|潮水|湿沙|骑鹿|缰绳/.test(action);
      if (/营地溪边/.test(name)) return /石板|鱼塘|引水线|玄武岩/.test(action);
      if (/营地|石屋外/.test(name)) return /石屋|水槽|石坡|救援机|砖窑|营地|小肥|李英贤|朴一南|俯冲|伏地|跟拍机/.test(action);
      return false;
    });
    if (inferred) sceneName = inferred;
  }
  if (sceneName) {
    const escaped = sceneName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const description = new RegExp(
      `场景名称：${escaped}\\s*([\\s\\S]*?)(?=\\n\\s*场景名称：|$)`,
    ).exec(sceneSection)?.[1]?.trim();
    return description ? `${sceneName}：${description}` : sceneName;
  }
  return sceneSection.split(/\n\s*场景名称：/)[0].trim() || shot.title || "";
}

function stagingSupport(role: string, pose: string) {
  if (/鸟|鹰|隼|鹦鹉|乌鸦/.test(role)) {
    return /飞|掠|扑|俯冲|盘旋|振翼/.test(pose) ? "双翼真实承重并符合飞行动力学" : "双爪抓牢剧情规定的落点";
  }
  if (/鳄|犬|狗|狼|虎|豹|猫|兽|鹿|熊/.test(role)) {
    return /倒|伏|趴/.test(pose) ? "躯干与四肢贴合地面，轮廓完整且不嵌入墙体或地面" : "四肢真实踩实地面，轮廓完整且不嵌墙、不悬空";
  }
  if (/坐/.test(pose)) return "臀部由座面或地面承托，双脚落地";
  if (/伏|倒|躺|趴/.test(pose)) return "躯干由地面真实承托，四肢位置符合动作结果";
  if (/蹲|跪/.test(pose)) return "双脚与膝部按动作真实接触地面，重心稳定";
  if (/跃|扑|横飞|摔/.test(pose)) return "身体运动轨迹与起落点清晰，符合真实重力";
  return "双脚踩实地面，重心与动作方向一致";
}

function stagingRoleIdentity(role: string) {
  if (role === "沈酥月") return "身份与服装硬锁：沈酥月只出现1人，严格复制她本人参考图的脸、发型与粉色系完整服装；整张图只能有这1名粉色系女性，绝对不得把沈酥月的脸或粉色服装复制给李英贤或任何配角";
  if (role === "李英贤") return "身份与服装硬锁：李英贤只出现1人，严格复制她本人参考图的脸、发型与蓝银色系完整长装；她不是沈酥月，绝对不得穿粉色服装、不得复制沈酥月的脸或造型";
  if (role === "朴一南") return "身份与服装硬锁：朴一南只出现1人，严格复制本人参考图的脸与深色完整服装；受伤时作为担架上的唯一伤员，不得复制为医护或安保";
  if (role === "医护人员") return "集合人物数量硬锁：医护人员恰好2名、不是3名；仅这2人穿白色医护服，分别站在唯一伤员/担架两侧执行救援；禁止第三件白大褂、第三名医护或把李英贤误作医护";
  if (role === "安保人员") return "集合人物数量硬锁：安保人员恰好2名、不是3名；仅这2人穿黑色安保制服，每人各持唯一1面防爆盾；禁止第三名安保、第三面盾或复制具名人物";
  if (role === "小肥") return "物种硬锁：小肥是1只真实猎隼雏鸟，羽毛、双翼、鸟喙和双爪清晰；绝对不是人类，不得拟人化";
  if (role === "阿花") return "物种硬锁：阿花是1只真实小雪豹，四足、雪豹斑纹、长尾和兽脸清晰；绝对不是人类女性，不得拟人化";
  if (role === "阿珍") return "物种硬锁：阿珍是1只真实猞猁，四足、短尾、耳尖黑簇毛和兽脸清晰；绝对不是人类女性，不得拟人化";
  if (role === "仙人掌") return "物种硬锁：仙人掌是1头真实白化驼鹿，四足、白色毛皮、驼鹿长脸与鹿蹄清晰；绝对不是植物或人类";
  if (/驼鹿|麋鹿|鹿群|母鹿|雄鹿/.test(role)) return "物种硬锁：真实四足鹿科动物，鹿蹄踩地；绝对不是人类";
  if (/豺/.test(role)) return "物种硬锁：真实四足豺群，犬科兽脸与四爪清晰；绝对不是人类";
  if (/鳄/.test(role)) return "物种硬锁：真实湾鳄，四足贴地、长吻与鳞甲清晰；绝对不是人类或龙";
  if (/海雕|猎隼|鹰|鸟/.test(role)) return "物种硬锁：真实鸟类，羽毛、双翼、鸟喙和双爪清晰；绝对不是人类";
  if (isCollectiveStagingRole(role)) return "集合人物硬锁：按数量账本生成指定人数的互不重复真人，每人只有1个身体和1张不同的脸；服装属于同一队伍世界与色系，但不得复制已单列具名人物的脸或完整造型";
  return "身份硬锁：真实人类，只生成1个身体与1张脸，不得兽化或复制";
}

function stagingGaze(
  role: string,
  clause: string,
  keyframeText: string,
  characterNames: string[],
  propNames: string[],
) {
  for (const token of stagingRoleTokens(role)) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const explicit = new RegExp(
      `${escaped}[^。；]{0,24}(?:看向|盯住|望向|注视|瞄准|凝视)([^，。；]+)`,
    ).exec(keyframeText)?.[1]?.trim();
    if (explicit) {
      const visibleTarget = characterNames.some((name) => stagingMentionsRole(explicit, name)) ||
        propNames.some((name) => explicit.includes(name));
      if (/屏幕|监控|回放|机位/.test(keyframeText) && !visibleTarget) {
        return "监控墙上的对应机位区域（屏幕内不生成任何人物）";
      }
      return explicit;
    }
  }
  const otherRole = characterNames.find((name) =>
    name !== role && stagingMentionsRole(clause || keyframeText, name),
  );
  if (otherRole) return otherRole;
  const prop = propNames.find((name) => (clause || keyframeText).includes(name));
  if (prop) return prop;
  return "当前剧情动作的正前方，不看镜头";
}

function propContext(sourceText: string, prop: string) {
  return stagingClauses(sourceText).find((clause) => clause.includes(prop)) ?? "";
}

function inferPropCount(prop: string, sourceText: string) {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quantity = new RegExp(
    `([零〇一二两三四五六七八九十百千万\\d]+(?:[至到—-][零〇一二两三四五六七八九十百千万\\d]+)?(?:多|余|来)?(?:个|只|把|支|张|块|堆|组|窝|具|条|枚|袋|箱|根|柄|件|套|对|双|排|串|捆|筐|盆|桶|发|颗)?)(?:标准|完整|成箱的|散落的|被压裂的)?${escaped}`,
  ).exec(sourceText)?.[1];
  if (quantity) return quantity;
  if (new RegExp(`(?:全是|遍地|成群|成片|密密麻麻)[^。；]{0,16}${escaped}`).test(sourceText)) {
    return `1组（组内数量按当前shot原文）`;
  }
  if (/群|卵|物资|碎片|脚印/.test(prop)) return "1组（组内数量按当前shot原文）";
  if (/刀|剑|弓|斧|锤|枪/.test(prop)) return "1把";
  if (/箭|针|笔|烟/.test(prop)) return "1支";
  return "1件";
}

function inferPropOwner(
  prop: string,
  context: string,
  characterNames: string[],
) {
  const owner = characterNames.find((role) => {
    const roleMention = stagingRoleTokens(role).some((token) => context.includes(token));
    return roleMention && /握|持|举|拿|拾|抱|背|挂|佩|拉|推|踩|压|挡|射/.test(context);
  });
  return owner ?? "场景固定道具，无人持有";
}

function stagingClauseUsesProp(clause: string, prop: string) {
  if (clause.includes(prop)) return true;
  if (/弓/.test(prop) && /弓/.test(clause)) return true;
  if (/箭/.test(prop) && /箭/.test(clause)) return true;
  if (/刀|剑/.test(prop) && /刀|剑/.test(clause)) return true;
  return false;
}

function stagingMonitorSafeText(text: string) {
  return stagingClauses(text).map((clause) => {
    if (!/(?:大屏|屏幕|监控画面|回放|慢放)/.test(clause)) return clause;
    const rewritten = clause
      .replace(/屏幕中(?:的)?[^，。；]{0,28}/g, "抽象地图上的无生命几何轨迹")
      .replace(/看完(?:慢放|回放|监控画面)/g, "看完抽象几何信号")
      .replace(/沿(?:大屏|屏幕)[^，。；]{0,24}/g, "沿抽象地图上的无生命几何轨迹");
    if (rewritten !== clause && !/(?:播放|显示)[^，。；]*(?:人|动物|兽|鸟|鹿|鳄|豹|虎|狼|豺|鹰)/.test(rewritten)) {
      return rewritten;
    }
    return "背景所有屏幕仅显示无文字的非摄影式抽象地图与几何信号，屏内0人0动物";
  }).filter(Boolean).join("；");
}

function stagingHandoffOwner(
  prop: string,
  keyframeText: string,
  characterNames: string[],
) {
  const escapedProp = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const candidates = characterNames.flatMap((role) => {
    const rolePattern = stagingRoleTokens(role)
      .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    const patterns = [
      new RegExp(`(?:${rolePattern})[^。；]{0,28}(?:接过|接住|接到|收下|拿到)[^。；]{0,20}${escapedProp}`, "g"),
      new RegExp(`(?:${rolePattern})[^。；]{0,12}从[^。；]{0,20}(?:接过|接住)[^。；]{0,20}${escapedProp}`, "g"),
    ];
    return patterns.flatMap((pattern) => [...keyframeText.matchAll(pattern)].map((match) => ({ role, index: match.index })));
  });
  return candidates.sort((left, right) => right.index - left.index)[0]?.role;
}

export function buildLocalEditedStagingDraft(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  inventoryReferences: StoryboardAssetSlot[],
  projectStyle?: Pick<Project, "visualStyle" | "visualStyleNotes">,
  scenePlan?: StagingScenePlan,
): EditedStagingPrompt {
  const inventory = stagingPromptInventory(shot);
  const characterNames = scenePlan?.characterNames.length
    ? scenePlan.characterNames
    : inventory.characterNames.length
      ? inventory.characterNames
    : [...new Set(inventoryReferences.filter((item) => item.kind === "character").map((item) => item.entityName))].slice(0, 1);
  const propNames = scenePlan ? scenePlan.propNames : inventory.propNames;
  const entries = scenePlan?.entries ?? stagingTimeline(shot.sourceText);
  const keyframe = scenePlan?.keyframe ?? inventory.keyframe;
  const script = stagingSourceSection(shot.sourceText, "剧本");
  const isMonitorScene = /监控台|演播|导播/.test(scenePlan?.sceneName ?? "");
  const rawScenePlotText = entries.length
    ? entries.map((entry) => `${entry.time}；${entry.composition}；${entry.action}`).join("\n")
    : script;
  const scenePlotText = isMonitorScene
    ? rawScenePlotText.split("\n").map(stagingMonitorSafeText).join("\n")
    : rawScenePlotText;
  const keyframeText = keyframe ? `${keyframe.composition}；${keyframe.action}` : scenePlotText;
  const bindings = references.map((item, index) =>
    `Image ${index + 1}=${item.kind}:${item.entityName}（${item.kind === "character" ? "左侧脸部身份特写＋右侧完整正面全身服装母版；两者是同一个人，最终画面只能出现1次该角色" : "仅作为对应资产外观依据"}；图中禁止出现姓名、标签和资产板版式）`,
  ).join("；");
  const livingReferenceBindings = references
    .map((item, index) => ({ item, number: index + 1 }))
    .filter(({ item }) => item.kind === "character" || item.kind === "animal");
  const humanBindings = livingReferenceBindings.filter(({ item }) => item.kind === "character");
  const animalBindings = livingReferenceBindings.filter(({ item }) => item.kind === "animal");
  const instanceBijection = livingReferenceBindings
    .map(({ item, number }) => isCollectiveStagingRole(item.entityName)
      ? `Image ${number}只提供${item.entityName}的队伍外观，组内人数仍以数量账本为准且不得克隆同一张脸`
      : `Image ${number}只生成${item.entityName}×1`)
    .join("；");
  const style = projectStyleFrom(projectStyle);
  const styleBlock = projectVisualStyleBlock(style.visualStyle, style.visualStyleNotes, "character");
  const handoffOwners = new Map(
    propNames.map((prop) => [prop, stagingHandoffOwner(prop, scenePlotText, characterNames)]),
  );
  const characters = characterNames.map((name, index) => {
    const actionClause = stagingRelevantClause(name, keyframe, entries, script);
    const compositionClause = keyframe && stagingMentionsRole(keyframe.composition, name)
      ? stagingClauses(keyframe.composition).find((item) => stagingMentionsRole(item, name)) ?? ""
      : "";
    const clause = [compositionClause, actionClause].filter(Boolean).join("；");
    const pose = (isMonitorScene ? stagingMonitorSafeText(clause) : clause) || "停在人物位置账本规定的落点，身体朝向当前剧情焦点，不复现定格前动作";
    const heldProps = propNames.filter((prop) => {
      const handoffOwner = handoffOwners.get(prop);
      if (handoffOwner) return handoffOwner === name;
      return stagingClauseUsesProp(clause, prop) &&
        /握|持|举|拿|拾|抱|背|挂|佩|拉弓|攥|抬向|推|挡|射/.test(clause);
    });
    const gaze = stagingGaze(name, clause, scenePlotText, characterNames, propNames);
    return {
      name,
      count: inferCharacterCount(name, shot.sourceText, keyframeText),
      position: stagingPosition(name, index, characterNames.length, clause, shot.sourceText),
      pose,
      gaze,
      bodyDirection: stagingBodyDirection(name, clause, gaze),
      support: stagingSupport(name, pose),
      heldProps,
    };
  });
  const props = propNames.map((name) => {
    const count = inferPropCount(name, `${scenePlotText}\n${script}\n${shot.sourceText}`);
    const multiCount = /刀|剑|弓|斧|锤|枪/.test(name) &&
      /(?:两|二|2)(?:把|支|件|个|柄|对|双)/.test(count);
    const sceneClauses = stagingClauses(scenePlotText);
    const explicitOwners = multiCount
      ? characters.filter((character) => sceneClauses.some((item) =>
        stagingMentionsRole(item, character.name) &&
        stagingClauseUsesProp(item, name) &&
        /握|持|举|拿|收刀|入鞘|拉弓|攒|抬|接过|接住/.test(item),
      )).slice(0, 2)
      : [];
    if (explicitOwners.length === 2) {
      for (const owner of explicitOwners) {
        if (!owner.heldProps.includes(name)) owner.heldProps.push(name);
      }
    }
    const holder = explicitOwners.length === 2
      ? null
      : characters.find((character) => character.heldProps.includes(name));
    const context = scenePlotText.includes(name)
      ? propContext(scenePlotText, name)
      : "当前定格中仅出现一次，位于剧情规定的唯一固定落点，不与角色身体穿模";
    return {
      name,
      count,
      owner: explicitOwners.length === 2
        ? `${explicitOwners[0].name}与${explicitOwners[1].name}分别唯一持有`
        : holder?.name ?? inferPropOwner(name, context, characterNames),
      placement: explicitOwners.length === 2
        ? `总数恰好${count}：${explicitOwners[0].name}持有1把，${explicitOwners[1].name}持有1把；不得落地、放在桌上或复制第三把`
        : holder
        ? /绳结/.test(scenePlotText)
          ? `同一道具主体完整落在${holder.name}的双前臂上，由双手与前臂共同接住并托稳，不得只捏绳端；另一角色只握住连接在该道具上的唯一绳结，绳结不是第二件道具；包裹必须是封闭且完全不透明的帆布外皮，绝对看不见内部内容；不得落地、不得悬挂到背景、不得复制`
          : `只出现于${holder.name}手中，不得再落地或复制到背景`
        : context || "按当前shot剧情落在唯一、清晰且不与人物穿模的位置",
    };
  });
  const scene = scenePlan
    ? isMonitorScene
      ? `${scenePlan.sceneName}：宽阔室内监控空间，操作台、座椅与大屏构成连续纵深；所有屏幕只显示无文字的非摄影式抽象地图与几何信号，屏内0人0动物`
      : `${scenePlan.sceneName}${scenePlan.sceneDescription ? `：${scenePlan.sceneDescription}` : ""}`
    : stagingSceneForKeyframe(shot, entries, keyframe);
  const characterDirection = characters.map((item) =>
    `${item.name}数量${item.count}：画面位置=${item.position}；动作姿态=${item.pose}；人物朝向与左右手=${item.bodyDirection}；视线明确看向=${item.gaze}；与他人关系轴必须由上述动作真实形成；${stagingRoleIdentity(item.name)}；${item.support}；持物=${item.heldProps.join("、") || "无"}`,
  ).join("\n");
  const propDirection = props.map((item) =>
    `${item.name}${item.count}：${item.owner}；${item.placement}`,
  ).join("\n") || "无可移动道具，不得自行添加。";
  const draft = {
    imagePrompt: `只生成当前shot中“${scenePlan?.sceneName ?? "当前物理场景"}”的一张角色站位图，不得混入本shot其他物理场景或其他shot的角色与剧情。真人实拍电影剧照，横向16:9，20–24mm广角，约5–7米高机位，俯视约20–25度，摄影机继续后退，环境占画面至少65%，强化入口、道路、层级和前中后景纵深。所有人物必须从头顶到鞋底完整可见，动物从头到爪/尾完整可见，脚下保留清晰地面。每个生命体的完整轮廓距离画面上、下、左、右四边均至少保留8%的安全空间；任何人都不得成为贴镜头的大背影或肩部前景，不得拥挤、贴边、裁头、裁腿或裁鞋。\n${styleBlock}\n本图唯一物理场景：${scene}\n场景硬锁：只搭建上述一个地点；shot标题如果与本图地点不同，只是段落起点信息，必须忽略。禁止参考图中其他地点、资产展示台或角色资产板背景。\n【完整剧情合成站位定义】这不是单一秒点的定格，而是当前物理场景内本段完整剧情的单幅调度总览。必须把该场景完整剧情中实际出场的全部人物与动物同时收齐在同一个连续空间里，每个角色只出现一次；早出场、晚出场、随后离场的人只要属于本场景这段剧情都必须入图。不得用宫格、分栏、屏幕画面、倒影、残影或同一角色多个时间版本表达过程。以关键构图作为空间锚点，再为每名角色安排其在本场景剧情中的代表动作、朝向、目光和关系位置。\n场景完整时间范围：${scenePlan?.timeRange || keyframe?.time || "当前场景全部时间段"}\n空间锚点：${keyframe ? `构图=${keyframe.composition}` : scene}\n当前场景完整剧情动作依据：\n${scenePlotText}\n【参考图站位锁定】\n${characterDirection}\n【角色参考图一对一实例硬锁】最终画面生命体总数=${livingReferenceBindings.length}，其中人类=${humanBindings.length}、动物=${animalBindings.length}；${instanceBijection || "无角色参考"}。每张角色参考图只能实例化一次，生成对应角色后立即停止使用该参考；严禁把同一参考再次用于前景、后景、树上、地面、倒影或陪衬，严禁用复制品补动作对象。\n【人物连续性锁定】上述清单是当前物理场景完整剧情的出场角色并集，清单内角色无论在剧情前段、中段或后段出现，都必须同时进入本张站位图且各出现一次。未列出的角色属于其他物理场景、仅存在于监控屏/回放或其他shot，绝对不能混入。\n【道具连续性锁定】\n${propDirection}\n道具按当前物理场景完整剧情的交接结果锁定唯一持有人、持手和状态；交接路径必须从交出者所在画面一侧通向接取者，交接后只跟随最终接取者。已经落地、用空、撒落、熄灭、破损或被收起的道具不得恢复旧状态或复制第二件。\n参考绑定：${bindings || "无"}\n服装不可变合同：每个具名人物的服装唯一来源是其对应人物 Image 中央完整正面全身母版。逐项原样复制脸、发型、体型、上装、下装、外套、鞋履、头饰、配饰、颜色、面料、纹样、层次数量和既有磨损；同一shot的所有场景必须使用同一套服装。本图只允许改变姿态、表情以及剧情明确要求的湿污/破损状态。禁止重新设计、换款、换色、增减衣层、互换角色服装、把裤装改裙装或把短装改长袍。只有剧本明确写出换上/换下/脱掉/穿上/更衣/换装/乔装时才允许使用已经定稿的新服装阶段，不得现场凭空发明新造型。\n角色名字只供模型理解身份，绝不要求也绝不允许把名字写进画面。每张角色参考图只决定对应角色的脸、完整服装或动物物种，不得采用参考图背景，不得把资产板多个视图理解成多人。所有可见角色动作、目光和身体朝向必须共同服务于上述同一场景剧情；真人真实比例与重力支撑，角色之间不重叠，鳄鱼等动物不得卡墙、嵌地或悬空。禁止生成其他场景、未列出的角色、路人、倒影人物、屏幕人物或重复角色。禁止把小肥、阿花、阿珍、仙人掌等动物名字理解成人类姓名或生成人类替身。禁止额外道具、重复道具或把同一道具复制到背景。整张图不得出现任何文字、姓名、角色标签、编号、字幕、Logo和水印；禁止漫画、插画、彩铅、二次元、3D和CG风格。`,
    characters,
    props,
  };
  const finalVisibleBodyCount = characters.reduce(
    (sum, character) => sum + stagingVisibleBodyCount(character.count),
    0,
  );
  if (isMonitorScene && keyframe) {
    draft.imagePrompt = draft.imagePrompt.replace(
      `空间锚点：构图=${keyframe.composition}`,
      `空间锚点：构图=${stagingMonitorSafeText(keyframe.composition)}`,
    );
  }
  draft.imagePrompt = draft.imagePrompt.replace(
    `最终画面生命体总数=${livingReferenceBindings.length}，其中人类=${humanBindings.length}、动物=${animalBindings.length}`,
    `已绑定生命体参考资产数=${livingReferenceBindings.length}，其中人类资产=${humanBindings.length}、动物资产=${animalBindings.length}`,
  );
  draft.imagePrompt += `\n【画面实际数量硬锁】上述参考资产数不是画面最终人头数。画面实际人物与动物数量只以下方“角色唯一数量与调度硬锁”逐项账本为准。没有单独参考图的集合角色必须按账本生成互不重复的匿名成员，不得复制具名角色脸部。`;
  draft.imagePrompt += `\n【最终生命体总数】画面中物理存在的真人与动物总数恰好=${finalVisibleBodyCount}；多1个、少1个、屏幕内再出现1个、倒影内再出现1个都是数量错误。`;
  if (/监控台|演播|导播/.test(scenePlan?.sceneName ?? "")) {
    draft.imagePrompt += "\n【监控屏生命体清零】当前物理场景是监控室；所有大屏、小屏、平板、反光与回放区域内恰好0个人、0只动物、0个人形轮廓。所有屏幕像素只能组成无文字、非摄影式的抽象地图与几何信号；禁止照片、录像、空场摄影画面、树林、海岸以及其他物理场景，绝对不显示人物或动物。原剧情对监控内容的描述已从本图场景合同中作废，只保留室内实际人物的观看动作。";
  }
  return draft;
}

export function finalizeEditedStagingPrompt(
  draft: EditedStagingPrompt,
  characterNames: string[],
  propNames: string[],
) {
  const actualCharacters = draft.characters.map((item) => item.name);
  if (
    actualCharacters.length !== characterNames.length ||
    new Set(actualCharacters).size !== actualCharacters.length ||
    characterNames.some((name) => !actualCharacters.includes(name)) ||
    actualCharacters.some((name) => !characterNames.includes(name)) ||
    draft.characters.some((item) =>
      isCollectiveStagingRole(item.name)
        ? !String(item.count).trim()
        : item.count !== 1)
  ) {
    throw new Error(
      `角色站位提示词编辑未通过唯一数量校验：应为 ${characterNames.map((name) => isCollectiveStagingRole(name) ? `${name}×剧情数量` : `${name}×1`).join("、")}`,
    );
  }
  const actualProps = draft.props.map((item) => item.name);
  if (
    new Set(actualProps).size !== actualProps.length ||
    propNames.some((name) => !actualProps.includes(name)) ||
    actualProps.some((name) => !propNames.includes(name)) ||
    draft.props.some((item) => !item.count.trim())
  ) {
    throw new Error(
      `角色站位提示词编辑未通过道具数量校验：应逐项覆盖 ${propNames.join("、") || "无道具"}`,
    );
  }
  const characterLedger = draft.characters
    .map((item) =>
      `${item.name}×${item.count}：${item.position}；姿态=${item.pose}；目光=${item.gaze}；支撑=${item.support}；持物=${item.heldProps.join("、") || "无"}`,
    )
    .join("\n");
  const propLedger = draft.props.length
    ? draft.props.map((item) =>
      `${item.name}×${item.count}：归属=${item.owner}；落点=${item.placement}`,
    ).join("\n")
    : "无道具；禁止生成任何额外可移动道具。";
  return `${draft.imagePrompt.trim()}

角色唯一数量与调度硬锁（逐项执行，禁止增删、克隆或镜像复制）：
${characterLedger}

道具唯一数量与归属硬锁（同名道具总数不得超过下列数量；禁止复制到另一只手或背景）：
${propLedger}

最终复核：只画当前物理场景完整剧情的一张单幅调度总览；角色清单项=${characterNames.length}，清单内所有角色必须同时入图。每个具名人物和具名单体动物恰好1个；集合角色只按账本的一组及组内明写数量生成，不得在前中后景复制整组。同名人物、同脸人物和同服装替身均不得重复。人物参考图即使是多视图/多姿态资产板，也只提取身份外观，禁止把资产板里的多个视图都画入。每件道具只出现账本规定的数量且只属于规定角色/落点；道具参考图即使包含正侧背多视图，也只能按账本数量生成，禁止把每个视图当成一件道具。集合类道具只出现账本规定的一组/一堆/一窝，禁止在前中后景重复铺三份。真人实拍电影剧照，20–24mm广角，约5–7米高机位，俯视约20–25度，摄影机后退，环境占画面至少65%，所有人物头顶至鞋底完整可见，横向16:9；无任何文字、姓名、字幕、Logo或水印；禁止漫画、插画、彩铅和CG。`;
}

export async function editCharacterStagingPrompt(
  _projectRoot: string,
  shot: StoryboardShot,
  _basePrompt: string,
  references: StoryboardAssetSlot[],
  inventoryReferences: StoryboardAssetSlot[],
  promptPath: string,
  projectStyle?: Pick<Project, "visualStyle" | "visualStyleNotes">,
  scenePlan?: StagingScenePlan,
) {
  const draft = buildLocalEditedStagingDraft(
    shot,
    references,
    inventoryReferences,
    projectStyle,
    scenePlan,
  );
  const characterNames = draft.characters.map((item) => item.name);
  const propNames = draft.props.map((item) => item.name);
  const finalPrompt = finalizeEditedStagingPrompt(draft, characterNames, propNames);
  const sceneSuffix = scenePlan
    ? `.SC${String(scenePlan.sceneIndex + 1).padStart(2, "0")}`
    : "";
  const editedPath = promptPath.replace(/\.prompt\.md$/i, `${sceneSuffix}.edited.prompt.md`);
  writeFileSync(editedPath, finalPrompt, "utf8");
  return { prompt: finalPrompt, promptPath: editedPath };
}

export interface GrsaiTaskResult {
  id?: string;
  progress?: number;
  status?: "running" | "succeeded" | "failed";
  failure_reason?: string;
  error?: string;
  url?: string;
  results?: Array<{ url?: string } | string>;
}

interface GrsaiEnvelope {
  code?: number;
  msg?: string;
  data?: GrsaiTaskResult & { id?: string };
  id?: string;
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function buildModerationSafeStoryboardPrompt(prompt: string) {
  let safePrompt = prompt
    .replace(/\n参考绑定：[\s\S]*?(?=\n角色名字只供模型理解身份)/, "")
    .replace(/洞内挂肉区位于洞口后方/g, "洞内是完全空置的作业区，除角色手中交接的唯一密封食材包外没有任何储物")
    .replace(/旧鹿腿和新豺腿均有固定悬挂位置/g, "所有悬挂位置完全空置")
    .replace(/五头鹿|鹿群|死鹿|动物尸体/g, "动物群")
    .replace(/鹿肉|毒肉|肉块|豺腿|旧鹿腿|新豺腿|挂肉/g, "完全不透明的密封帆布食材包")
    .replace(/拿起刀|砍刀|长刀|匕首/g, "拿起烹饪工具")
    .replace(/正在洗澡|留在溪水中洗澡|在溪水里洗澡|洗澡/g, "穿着完整定稿服装在浅水区整理随身物品")
    .replace(/身体沉在溪水中/g, "穿着完整定稿服装站在浅水区")
    .replace(/只露出头颈与肩部/g, "从头顶到鞋底完整可见")
    .replace(/肩部以下|肩部仍停在水面下方|水面与长发保持遮挡/g, "完整服装覆盖全身")
    .replace(/露水肩部|露出水面的近侧面颊与肩部|颈部与露水肩线/g, "完整服装的肩颈轮廓")
    .replace(/黄金AK|金枪管|子弹|硫磺/g, "金属设备")
    .replace(/炸到[^，。；\n]{0,20}/g, "发生设备故障")
    .replace(/扑向/g, "快速靠近但尚未接触")
    .replace(/迎面冲回/g, "迅速回到正面安全站位")
    .replace(/屠宰|血液|血迹|伤口|残肢|内脏/g, "")
    .replace(/(?:重重)?(?:击中|轰中|刺入|钉入|擦过|卡在|斩中|砍中|咬中|撞中)[^，。；\n]{0,60}/g, "在动作对象前保持安全间距");
  const activeScene = /本定格唯一场景：([^\n]+)/.exec(safePrompt)?.[1]?.trim() ?? "";
  if (activeScene && !/监控台/.test(activeScene)) {
    safePrompt = safePrompt.replace(/监控台/g, "其他画外地点");
  }
  return `${safePrompt}

内容审核降敏硬锁：这是影视拍摄前的无接触走位排练图，不表现受伤、体液、解剖结构或攻击接触；人物与动物外观完整。剧情中的角色、道具数量、站位、目光、场景结构和光线保持不变；敏感食材只呈现为密封食材包，刀具只呈现为无锋利细节的烹饪工具；定格在接触发生前的安全距离，手持道具不得碰到人物或动物。`;
}

function buildStrictModerationSafeStagingPrompt(prompt: string) {
  return buildModerationSafeStoryboardPrompt(prompt)
    .replace(
      /当前场景完整剧情动作依据：[\s\S]*?(?=【参考图站位锁定】)/,
      "当前场景完整剧情动作依据：只呈现下方数量账本和站位账本规定的安全排练姿态，不表现任何接触、伤害或敏感食材细节。\n",
    )
    .replace(/中毒|毒性|中毒状态/g, "疲惫伏低")
    .replace(/嗜血|攻击|拼命|屠宰|受伤/g, "紧张排练")
    .replace(/刀|剑|枪|弓|箭/g, "无锋训练道具")
    .replace(/肉面|血腥|腐败|尸体/g, "密封帆布包外表")
    .concat("\n严格安全重试：这是走位排练现场，只有完整穿着的真人、外观完整的动物和无害道具；无伤害、无体液、无解剖、无裸露、无攻击接触。");
}

function moderationSensitiveReference(reference: StoryboardAssetSlot) {
  return reference.kind === "prop" && /肉|血|骨|尸|内脏|刀|剑|枪|弓|箭|斧/.test(reference.entityName);
}

export function readGrsaiApiKey() {
  try {
    return execFileSync(
      "/usr/bin/security",
      [
        "find-generic-password",
        "-a",
        KEYCHAIN_ACCOUNT,
        "-s",
        KEYCHAIN_SERVICE,
        "-w",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return "";
  }
}

export function saveGrsaiApiKey(apiKey: string) {
  execFileSync(
    "/usr/bin/security",
    [
      "add-generic-password",
      "-a",
      KEYCHAIN_ACCOUNT,
      "-s",
      KEYCHAIN_SERVICE,
      "-w",
      apiKey,
      "-U",
    ],
    { stdio: "ignore" },
  );
}

function mimeForPath(path: string) {
  const extension = extname(path).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".webp") return "image/webp";
  return "image/jpeg";
}

export async function grsaiReferenceDataUrl(
  path: string,
  options: {
    isolateSingleSubject?: boolean;
    isolationAnchor?: "left" | "center" | "right" | "identity_outfit";
  } = {},
) {
  if (!existsSync(path)) {
    throw new Error(`参考图不存在：${basename(path)}`);
  }
  mkdirSync(TEMP_DIR, { recursive: true });
  const compact = join(
    TEMP_DIR,
    `grsai-ref-${crypto.randomUUID()}.jpg`,
  );
  try {
    const image = sharp(path, { failOn: "none" });
    const metadata = await image.metadata();
    const shouldCrop = options.isolateSingleSubject &&
      Boolean(metadata.width && metadata.height && metadata.width / metadata.height >= 1.45);
    const cropWidth = Math.max(1, Math.round(metadata.width! * 0.38));
    const cropLeft = options.isolationAnchor === "center"
      ? Math.max(0, Math.round((metadata.width! - cropWidth) / 2))
      : options.isolationAnchor === "right"
        ? Math.max(0, metadata.width! - cropWidth)
        : 0;
    if (shouldCrop && options.isolationAnchor === "identity_outfit") {
      const portrait = await sharp(path, { failOn: "none" })
        .extract({ left: 0, top: 0, width: cropWidth, height: metadata.height! })
        .resize(430, 980, { fit: "contain", background: "white" })
        .jpeg({ quality: 90 })
        .toBuffer();
      const outfit = await sharp(path, { failOn: "none" })
        .extract({
          left: Math.max(0, Math.round((metadata.width! - cropWidth) / 2)),
          top: 0,
          width: cropWidth,
          height: metadata.height!,
        })
        .resize(594, 980, { fit: "contain", background: "white" })
        .jpeg({ quality: 90 })
        .toBuffer();
      await sharp({
        create: { width: 1024, height: 1024, channels: 3, background: "white" },
      })
        .composite([
          { input: portrait, left: 0, top: 22 },
          { input: outfit, left: 430, top: 22 },
        ])
        .jpeg({ quality: 90 })
        .toFile(compact);
      return `data:image/jpeg;base64,${readFileSync(compact).toString("base64")}`;
    }
    const pipeline = shouldCrop
      ? image.extract({
        left: cropLeft,
        top: 0,
        width: cropWidth,
        height: metadata.height!,
      })
      : image;
    await pipeline
      .resize(1024, 1024, { fit: "contain", background: "white" })
      .jpeg({ quality: 86 })
      .toFile(compact);
    return `data:image/jpeg;base64,${readFileSync(compact).toString("base64")}`;
  } finally {
    if (existsSync(compact)) unlinkSync(compact);
  }
}

export async function grsaiPostJson(
  url: string,
  apiKey: string,
  body: unknown,
  timeoutMilliseconds = 60_000,
) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMilliseconds),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GRS AI HTTP ${response.status}：${text.slice(0, 300)}`);
  }
  try {
    return JSON.parse(text) as GrsaiEnvelope;
  } catch {
    throw new Error(`GRS AI 返回了无法解析的数据：${text.slice(0, 200)}`);
  }
}

export function grsaiResultUrl(result: GrsaiTaskResult) {
  const first = result.results?.[0];
  if (typeof first === "string") return first;
  return first?.url || result.url || "";
}

export async function grsaiDownloadAndNormalize(
  url: string,
  outputPath: string,
  options: {
    width?: number;
    height?: number;
    validateStoryboard?: boolean;
    onStage?: (stage: "downloading" | "normalizing") => void;
  } = {},
) {
  const width = options.width ?? 1600;
  const height = options.height ?? 900;
  mkdirSync(TEMP_DIR, { recursive: true });
  const sourcePath = join(
    TEMP_DIR,
    `grsai-result-${crypto.randomUUID()}.${mimeForPath(url).split("/")[1]}`,
  );
  const partialPath = `${outputPath}.grsai.png`;
  try {
    if (/^https?:\/\//i.test(url)) {
      try {
        options.onStage?.("downloading");
        await downloadHttpImageInRanges(url, sourcePath);
      } catch (error) {
        throw new Error(
          `下载 GRS AI 成片失败：${
            error instanceof Error ? error.message : "curl failed"
          }`,
        );
      }
    } else {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(20 * 60_000),
      });
      if (!response.ok) {
        throw new Error(
          `下载 GRS AI 成片失败（HTTP ${response.status}）`,
        );
      }
      writeFileSync(
        sourcePath,
        Buffer.from(await response.arrayBuffer()),
      );
    }
    const bytes = readFileSync(sourcePath);
    if (bytes.length < 50 * 1024 || bytes.length > 50 * 1024 * 1024) {
      throw new Error(`GRS AI 成片大小异常（${bytes.length} bytes）`);
    }
    options.onStage?.("normalizing");
    await execFileAsync(
      "/opt/homebrew/bin/ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        sourcePath,
        "-vf",
        `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:white`,
        "-frames:v",
        "1",
        partialPath,
      ],
      { maxBuffer: 2 * 1024 * 1024 },
    );
    if (options.validateStoryboard) inspectStoryboardPng(partialPath);
    renameSync(partialPath, outputPath);
  } finally {
    if (existsSync(sourcePath)) unlinkSync(sourcePath);
    if (existsSync(partialPath)) unlinkSync(partialPath);
  }
}

function writeValidation(
  outputPath: string,
  taskId: string,
  referenceCount: number,
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  model: string,
) {
  const spec = storyboardReferenceSpec(shot);
  const inspection = inspectStoryboardPng(outputPath, shot);
  const validationPath = outputPath.replace(/\.png$/i, "-validation.json");
  writeFileSync(
    validationPath,
    JSON.stringify(
      {
        status: "passed",
        checkedAt: new Date().toISOString(),
        provider: "grsai",
        model,
        providerTaskId: taskId,
        referenceCount,
        automaticValidationScope:
          `仅校验文件可读性、大小与 ${spec.aspectRatio} 尺寸，不代表人物身份或剧情职责已经通过`,
        structureStatus: "passed",
        visualReviewStatus: "required",
        deliveryStatus: "awaiting_identity_role_review",
        characterRoleBindings: references
          .map((reference, index) => ({ reference, number: index + 1 }))
          .filter(({ reference }) => reference.kind === "character" || reference.kind === "animal")
          .map(({ reference, number }) => ({
            character: reference.entityName,
            imageNumber: number,
            role:
              isBackgroundOnlyStoryboardCharacter(
                shot,
                reference.entityName,
              )
                ? "background_observer_only"
                : "principal_action_role",
          })),
        requiredVisualChecks: storyboardReferenceKind(shot) === "character_staging" ? [
          "必须是单幅16:9广角人物站位图，不得出现宫格或多画面",
          "所有出场角色完整入画且每个具名角色只出现一次，禁止复制人物",
          "图内不得出现姓名、文字、字幕、Logo和水印",
          "人物动作姿态、重心、左右前后站位、朝向、目光、距离、持物、接触和脚下支撑符合当前剧情定格时点",
          "真人实拍电影剧照风格，24–28mm广角、约3–5米高机位、轻俯约15度，禁止漫画、插画与CG",
          "人物身份、服装、场景与各自参考图一致",
        ] : [
          "主动作、对白、站位与持物是否由绑定 Image 的正确人物执行",
          "隐藏或后景观察人物是否没有代演主动作",
          "人物脸、发型、体型和服装是否与各自参考图一致",
          "相邻格是否保持同一世界坐标、人物左右前后关系和相互距离",
          "正反打与特写是否遵守 180°轴线，视线方向是否指向正确对象",
          "挟持、抓握、持刀手、刀尖方向等身体与道具接触是否连续",
          "场景、道具、4×2 八宫格和彩色铅笔画风是否正确",
        ],
        expectedLayout: storyboardReferenceKind(shot) === "character_staging"
          ? "16:9 live-action wide shot, slightly high-angle character staging frame, no text"
          : "9:8 master, 4x2, exactly 8 panels",
        file: outputPath,
        ...inspection,
        note:
          `GRS AI 生成；已立即下载并转换为 ${spec.width}×${spec.height} PNG，未保留临时外链。`,
      },
      null,
      2,
    ),
    "utf8",
  );
  return validationPath;
}

export interface GrsaiStoryboardGenerator {
  isConfigured(): boolean;
  enqueue(
    projectId: string,
    episodeNumber: number,
    shotIds?: string[],
  ): number;
  cancelEpisode?(projectId: string, episodeNumber: number): number;
}

const GRSAI_STORYBOARD_CONCURRENCY = 4;
const GRSAI_STORYBOARD_STALL_MS = 12 * 60 * 1000;

export function selectGrsaiStoryboardReferences(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  _wantsPreviousStoryboard: boolean,
  scenePlan?: StagingScenePlan,
) {
  if (storyboardReferenceKind(shot) !== "character_staging") {
    return selectStoryboardReferences(
      references,
      null,
      _wantsPreviousStoryboard ? 1 : 0,
    );
  }
  const visibleCharacters = scenePlan?.characterNames ?? stagingPromptInventory(shot).characterNames;
  const requiredNames = visibleCharacters.length
    ? visibleCharacters
    : references.filter((reference) => reference.kind === "character" || reference.kind === "animal").map((reference) => reference.entityName);
  const characters = references.filter((reference) =>
    (reference.kind === "character" || reference.kind === "animal") &&
    requiredNames.includes(reference.entityName) &&
    !isCollectiveStagingRole(reference.entityName),
  );
  const entries = stagingTimeline(shot.sourceText);
  const inventory = stagingPromptInventory(shot);
  const sceneName = scenePlan?.sceneName ?? stagingSceneForKeyframe(shot, entries, inventory.keyframe).split("：")[0].trim();
  const normalizeSceneName = (value: string) => value.replace(/·(?:内部|外部|反面).*$/, "").trim();
  const matchingScenes = references.filter((reference) =>
    reference.kind === "scene" && normalizeSceneName(reference.entityName) === normalizeSceneName(sceneName),
  );
  const wantsExterior = /(?:外$|户外|室外|海边|沙滩|营地|山|坡|林|溪|洞口)/.test(sceneName);
  const primaryScene = matchingScenes.find((reference) =>
    wantsExterior && /·外部(?:·反面)?$/.test(reference.entityName),
  ) ?? matchingScenes.find((reference) => !/·(?:内部|外部|反面)/.test(reference.entityName))
    ?? matchingScenes[0]
    ?? references.find((reference) => reference.kind === "scene");
  const essential = [
    ...characters,
  ];
  // Scene asset frames can already contain people or animals from their source
  // episode. Binding them to a staging request silently duplicates those
  // subjects. Current-shot environment is therefore rendered from the edited
  // scene text only; character identity refs remain isolated and explicit.
  void primaryScene;
  // Character staging is an isolated current-shot keyframe. Never spend a
  // reference slot on another shot's rendered people or poses.
  const reservedSlotsGranted = false;
  // Prop asset sheets frequently contain repeated orthographic views. Staging
  // frames encode props as counted text-only facts and never bind those sheets.
  const optionalProps = references.filter((reference) => reference.kind === "prop");
  const selectedProps: StoryboardAssetSlot[] = [];
  return {
    references: [...essential, ...selectedProps],
    omittedPropReferences: optionalProps,
    requiredReferences: essential,
    requiredOverflow: false,
    reservedSlotsGranted,
  };
}

export class GrsaiApiStoryboardGenerator
  implements GrsaiStoryboardGenerator
{
  private readonly queued = new Set<string>();
  private readonly resumableTasks = new Map<string, string>();
  private readonly cancelled = new Set<string>();
  private readonly activeShotIds = new Set<string>();
  private readonly activeEpisodeKeys = new Set<string>();
  private activeWorkerCount = 0;

  constructor(
    private readonly database: DramaDatabase,
    private readonly baseUrl = DEFAULT_GRSAI_BASE_URL,
  ) {
    for (const shot of database
      .listStoryboardShots(undefined, undefined, undefined, true)
      .filter(
        (item) =>
          item.generationProvider === "grsai" &&
          ["queued", "generating", "validating"].includes(item.status),
      )
      .sort((left, right) => {
        const leftResumable = left.providerTaskId ? 1 : 0;
        const rightResumable = right.providerTaskId ? 1 : 0;
        return (
          rightResumable - leftResumable ||
          right.episodeNumber - left.episodeNumber ||
          left.shotNumber - right.shotNumber
        );
      })) {
      this.queued.add(shot.id);
      if (shot.providerTaskId) {
        this.resumableTasks.set(shot.id, shot.providerTaskId);
      }
    }
    this.ensureWorkers();
  }

  isConfigured() {
    return Boolean(readGrsaiApiKey());
  }

  enqueue(projectId: string, episodeNumber: number, shotIds?: string[]) {
    const targetScopeId = shotIds?.length
      ? this.database.getStoryboardShot(shotIds[0]!)?.scopeId
      : undefined;
    this.database.assertStoryboardLineageCurrent(projectId, episodeNumber, targetScopeId);
    const shots = this.database
      .listStoryboardShots(projectId, episodeNumber, targetScopeId)
      .filter(
        (shot) =>
          ["prompt_ready", "failed", "queued"].includes(shot.status) &&
          (!shotIds?.length || shotIds.includes(shot.id)),
      )
      .sort((left, right) => left.shotNumber - right.shotNumber);
    if (!shots.length) return 0;
    const newShots = shots.filter((shot) => !this.queued.has(shot.id));
    for (const shot of newShots) {
      if (shot.providerTaskId) {
        this.resumableTasks.set(shot.id, shot.providerTaskId);
      }
      this.database.updateStoryboardShot(shot.id, {
        status: "queued",
        generationError: null,
        generationLogPath: "GRS AI · gpt-image-2 · 等待提交",
        generationStartedAt: null,
        generationFinishedAt: null,
        generationProvider: "grsai",
        generationProgress: 0,
      });
    }
    if (shotIds?.length) {
      // A user's explicit single-shot retry must not sit behind unrelated
      // background episode queues. Reorder only waiting tasks; active provider
      // jobs are untouched and never duplicated.
      const priorityIds = shots.map((shot) => shot.id);
      const remainingIds = [...this.queued].filter((id) => !priorityIds.includes(id));
      this.queued.clear();
      priorityIds.forEach((id) => this.queued.add(id));
      remainingIds.forEach((id) => this.queued.add(id));
    } else {
      newShots.forEach((shot) => this.queued.add(shot.id));
    }
    events.publish("storyboards.grsai.queued", {
      projectId,
      episodeNumber,
      count: shots.length,
    });
    this.ensureWorkers();
    return shots.length;
  }

  cancelEpisode(projectId: string, episodeNumber: number) {
    const shots = this.database
      .listStoryboardShots(projectId, episodeNumber)
      .filter(
        (shot) =>
          shot.generationProvider === "grsai" &&
          ["queued", "generating", "validating"].includes(shot.status),
      );
    for (const shot of shots) {
      this.queued.delete(shot.id);
      this.resumableTasks.delete(shot.id);
      if (this.activeShotIds.has(shot.id)) this.cancelled.add(shot.id);
    }
    return shots.length;
  }

  private assertNotCancelled(shotId: string) {
    const current = this.database.getStoryboardShot(shotId);
    if (
      this.cancelled.has(shotId) ||
      !current ||
      !["queued", "generating", "validating"].includes(current.status)
    ) {
      throw new Error("GRS AI 本集任务已取消");
    }
  }

  private episodeKey(shot: StoryboardShot) {
    return `${shot.projectId}:${shot.episodeNumber}:${shot.scopeId}`;
  }

  private takeNextShot() {
    for (const shotId of this.queued) {
      const shot = this.database.getStoryboardShot(shotId);
      if (!shot || ["generated", "skipped"].includes(shot.status)) {
        this.queued.delete(shotId);
        continue;
      }
      const episodeKey = this.episodeKey(shot);
      if (this.activeEpisodeKeys.has(episodeKey)) continue;
      this.queued.delete(shotId);
      this.activeShotIds.add(shot.id);
      this.activeEpisodeKeys.add(episodeKey);
      return shot;
    }
    return null;
  }

  private hasRunnableShot() {
    for (const shotId of this.queued) {
      const shot = this.database.getStoryboardShot(shotId);
      if (shot && !["generated", "skipped"].includes(shot.status) &&
        !this.activeEpisodeKeys.has(this.episodeKey(shot))) {
        return true;
      }
    }
    return false;
  }

  private ensureWorkers() {
    while (
      this.activeWorkerCount < GRSAI_STORYBOARD_CONCURRENCY &&
      this.hasRunnableShot()
    ) {
      this.activeWorkerCount += 1;
      void this.runWorker().finally(() => {
        this.activeWorkerCount -= 1;
        this.ensureWorkers();
      });
    }
  }

  private async runWorker() {
    while (this.queued.size) {
      const shot = this.takeNextShot();
      if (!shot) return;
      const episodeKey = this.episodeKey(shot);
      try {
        const taskId = this.resumableTasks.get(shot.id);
        this.resumableTasks.delete(shot.id);
        const stagingRequest = storyboardReferenceKind(shot) === "character_staging";
        try {
          // Live-action animal confrontation shots are phrased safely on their
          // first submission so we do not pay for a predictably rejected task.
          if (stagingRequest) {
            await this.generateStagingFrames(shot, taskId);
          } else {
            await this.generate(shot, taskId, stagingRequest);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const moderationFailure = /output_moderation/i.test(message);
          const providerRejectedInput =
            /upload image failed|generate image failed/i.test(message);
          if (!moderationFailure && !providerRejectedInput) throw error;
          if (stagingRequest) throw error;
          this.database.updateStoryboardShot(shot.id, {
            providerTaskId: null,
            generationProgress: 0,
            generationError: null,
            generationLogPath: moderationFailure
              ? "GRS AI · 内容审核降敏后自动重试"
              : "GRS AI · 明确拒绝本次输入，精简非必要道具参考后自动重试",
          });
          events.publish(
            moderationFailure
              ? "storyboard.shot.moderation-retry"
              : "storyboard.shot.transient-retry",
            {
              shotId: shot.id,
              provider: "grsai",
              reason: message,
            },
          );
          await this.generate(shot, undefined, true);
        }
      } catch (error) {
        if (this.cancelled.delete(shot.id)) continue;
        const current = this.database.getStoryboardShot(shot.id);
        if (!current || !["queued", "generating", "validating"].includes(current.status)) continue;
        const message =
          error instanceof Error ? error.message : "GRS AI 备用生成失败";
        this.database.updateStoryboardShot(shot.id, {
          status: "failed",
          generationError: message.slice(0, 1000),
          generationFinishedAt: new Date().toISOString(),
          generationProgress: 0,
          ...(message.startsWith("GRS AI 生成失败：")
            ? { providerTaskId: null }
            : {}),
        });
        events.publish("storyboard.shot.failed", {
          shotId: shot.id,
          provider: "grsai",
          error: message,
        });
      } finally {
        this.activeShotIds.delete(shot.id);
        this.activeEpisodeKeys.delete(episodeKey);
      }
    }
  }

  private async generate(
    shot: StoryboardShot,
    existingTaskId?: string,
    moderationSafe = false,
    scenePlan?: StagingScenePlan,
    sceneOutputPath?: string,
    strictRetry = false,
  ) {
    this.assertNotCancelled(shot.id);
    const stagingRequest = storyboardReferenceKind(shot) === "character_staging";
    const providerModel = "gpt-image-2";
    const apiKey = readGrsaiApiKey();
    if (!apiKey) throw new Error("尚未在 Mac 钥匙串中配置 GRS AI API Key");
    const project = this.database.getProject(shot.projectId);
    if (!project) throw new Error("项目不存在");
    const episodeShots = this.database
      .listStoryboardShots(shot.projectId, shot.episodeNumber, shot.scopeId)
      .sort((left, right) => left.shotNumber - right.shotNumber);
    const sceneNamesByShot = new Map(
      episodeShots.map((episodeShot) => [
        episodeShot.id,
        this.database
          .storyboardSlotsForShot(episodeShot.id)
          .filter((slot) => slot.kind === "scene")
          .map((slot) => slot.entityName),
      ]),
    );
    const outputPathsByShot = new Map(
      episodeShots
        .filter((episodeShot) => Boolean(episodeShot.outputPath))
        .map((episodeShot) => [
          episodeShot.id,
          episodeShot.outputPath!,
        ]),
    );
    const continuity = buildStoryboardContinuityContext(
      shot,
      episodeShots,
      sceneNamesByShot,
      outputPathsByShot,
    );
    if (
      continuity.previousStoryboardPath &&
      !existsSync(continuity.previousStoryboardPath)
    ) {
      continuity.previousStoryboardPath = null;
    }
    const stagingGroup = scenePlan?.sourceShotIds?.length
      ? scenePlan.sourceShotIds
          .map((shotId) => this.database.getStoryboardShot(shotId))
          .filter((item): item is StoryboardShot => Boolean(item))
      : [shot];
    const effectiveShot = stagingRequest && stagingGroup.length > 1
      ? {
          ...shot,
          title: `${scenePlan?.sceneName ?? shot.title} · 整集场景站位`,
          sourceText: stagingGroup
            .map((item) => `\n【${String(item.shotNumber).padStart(2, "0")}号 Shot】\n${item.sourceText}`)
            .join("\n"),
          assetSlotIds: [...new Set(stagingGroup.flatMap((item) => item.assetSlotIds))],
        }
      : shot;
    const allReferences = orderStoryboardReferencesForShot(
      effectiveShot,
      [...new Map(stagingGroup
        .flatMap((item) => this.database.storyboardSlotsForShot(item.id))
        .map((slot) => [slot.id, slot])).values()]
        .filter(
          (slot): slot is StoryboardAssetSlot & { imagePath: string } =>
            slot.state !== "ignored" && Boolean(slot.imagePath),
        ),
    );
    const eligibleReferences = moderationSafe
      ? allReferences.filter((reference) => !moderationSensitiveReference(reference))
      : allReferences;
    const retryReferences = strictRetry
      ? eligibleReferences.filter((reference) =>
        reference.kind !== "animal" && !isCollectiveStagingRole(reference.entityName),
      )
      : eligibleReferences;
    this.database.updateStoryboardShot(shot.id, {
      status: "generating",
      generationError: null,
      generationLogPath: stagingRequest
        ? "角色站位图 · 正在编译当前物理场景完整剧情的全角色合成站位提示词"
        : "八宫格 · 正在编译专用生图提示词",
      generationStartedAt: shot.generationStartedAt ?? new Date().toISOString(),
      generationFinishedAt: null,
      generationProvider: "grsai",
    });
    const selection = selectGrsaiStoryboardReferences(
      effectiveShot,
      retryReferences,
      storyboardReferenceKind(effectiveShot) === "character_staging"
        ? false
        : Boolean(continuity.previousStoryboardPath),
      scenePlan,
    );
    if (selection.requiredOverflow) {
      throw new Error(
        "人物＋场景参考图超过 5 张，GRS AI 自动流程已暂停此 shot，请人工拆分参考组",
      );
    }
    const effectiveContinuity = storyboardReferenceKind(shot) === "character_staging"
      ? { ...continuity, previousStoryboardPath: null }
      : continuity.previousStoryboardPath && !selection.reservedSlotsGranted
        ? { ...continuity, previousStoryboardPath: null }
        : continuity;
    const basePromptPath = writeStoryboardPrompt(
      project,
      effectiveShot,
      selection.references,
      selection.omittedPropReferences,
      effectiveContinuity,
    );
    const basePrompt = readFileSync(basePromptPath, "utf8");
    const edited = stagingRequest
      ? await editCharacterStagingPrompt(
        project.rootPath,
        effectiveShot,
        basePrompt,
        selection.references,
        retryReferences,
        basePromptPath,
        project,
        scenePlan,
      )
      : { prompt: basePrompt, promptPath: basePromptPath };
    const promptPath = edited.promptPath;
    const originalPrompt = edited.prompt;
    const spec = storyboardReferenceSpec(shot);
    const prompt = strictRetry
      ? buildStrictModerationSafeStagingPrompt(originalPrompt)
      : moderationSafe
      ? buildModerationSafeStoryboardPrompt(originalPrompt)
      : originalPrompt;
    if (moderationSafe) writeFileSync(promptPath, prompt, "utf8");
    const referencePaths = [
      ...selection.references.map((reference) => reference.imagePath!),
      ...(effectiveContinuity.previousStoryboardPath
        ? [effectiveContinuity.previousStoryboardPath]
        : []),
    ];
    const urls = existingTaskId
      ? []
      : await Promise.all(referencePaths.map((path, index) => {
        const reference = selection.references[index];
        return grsaiReferenceDataUrl(path, {
          isolateSingleSubject:
            stagingRequest &&
            (reference?.kind === "character" || reference?.kind === "animal") &&
            !isCollectiveStagingRole(reference.entityName),
          isolationAnchor:
            stagingRequest &&
            (reference?.kind === "character" || reference?.kind === "animal") &&
            !isCollectiveStagingRole(reference.entityName)
              ? "identity_outfit"
              : undefined,
        });
      }));
    this.assertNotCancelled(shot.id);
    const previousReferenceCount = Number(
      shot.generationLogPath?.match(/(\d+) 张参考图/)?.[1] ?? 0,
    );
    const providerReferenceCount = existingTaskId && previousReferenceCount
      ? previousReferenceCount
      : referencePaths.length;
    this.database.updateStoryboardShot(shot.id, {
      status: "generating",
      promptPath,
      generationError: null,
      generationLogPath:
        existingTaskId
          ? `GRS AI · ${providerModel} · 正在恢复任务 ${existingTaskId}`
          : `GRS AI · ${providerModel} · 提示词编译完成 · 正在提交 ${referencePaths.length} 张参考图`,
      generationStartedAt: shot.generationStartedAt ?? new Date().toISOString(),
      generationFinishedAt: null,
      generationProvider: "grsai",
      generationProgress: shot.generationProgress || 0,
    });
    events.publish("storyboard.shot.generating", {
      shotId: shot.id,
      provider: "grsai",
      referenceCount: providerReferenceCount,
    });

    let taskId = existingTaskId;
    if (!taskId) {
      const created = await grsaiPostJson(
        `${this.baseUrl}/v1/draw/completions`,
        apiKey,
        {
          model: providerModel,
          prompt,
          aspectRatio: `${spec.width}x${spec.height}`,
          quality: "auto",
          urls,
          variants: 1,
          webHook: "-1",
          shutProgress: true,
        },
        120_000,
      );
      this.assertNotCancelled(shot.id);
      if (created.code != null && created.code !== 0) {
        throw new Error(`GRS AI 拒绝提交：${created.msg || created.code}`);
      }
      taskId = created.data?.id || created.id;
    }
    if (!taskId) {
      throw new Error(
        "GRS AI 提交状态不确定且未返回任务 ID；为避免重复扣费，未自动重提",
      );
    }
    this.database.updateStoryboardShot(shot.id, {
      providerTaskId: taskId,
      generationLogPath:
        `GRS AI · ${providerModel} · ${taskId} · ${providerReferenceCount} 张参考图 · ${shot.generationProgress || 0}%`,
    });

    let result: GrsaiTaskResult | undefined;
    let lastProgress = -1;
    let lastProgressAt = Date.now();
    for (let attempt = 0; attempt < 360; attempt += 1) {
      this.assertNotCancelled(shot.id);
      let envelope: GrsaiEnvelope;
      try {
        envelope = await grsaiPostJson(
          `${this.baseUrl}/v1/draw/result`,
          apiKey,
          { id: taskId },
        );
      } catch (error) {
        if (Date.now() - lastProgressAt >= GRSAI_STORYBOARD_STALL_MS) {
          throw new Error(
            `GRS AI 任务 ${taskId} 已连续 12 分钟无法取得进度；已释放本地队列锁，保留任务 ID 供原任务恢复，未重复提交扣费`,
          );
        }
        this.database.updateStoryboardShot(shot.id, {
          generationLogPath:
            `GRS AI · ${taskId} · 查询暂时失败，保留任务 ID 继续轮询（${
              error instanceof Error ? error.message.slice(0, 120) : "网络异常"
            }）`,
        });
        await delay(5_000);
        continue;
      }
      if (envelope.code != null && envelope.code !== 0) {
        throw new Error(
          `GRS AI 查询失败：${envelope.msg || envelope.code}`,
        );
      }
      result = envelope.data;
      const progress = result?.progress ?? 0;
      if (progress > lastProgress || result?.status === "succeeded") {
        lastProgress = progress;
        lastProgressAt = Date.now();
      } else if (Date.now() - lastProgressAt >= GRSAI_STORYBOARD_STALL_MS) {
        throw new Error(
          `GRS AI 任务 ${taskId} 已连续 12 分钟无进度；已释放本地队列锁，保留任务 ID 供原任务恢复，未重复提交扣费`,
        );
      }
      this.database.updateStoryboardShot(shot.id, {
        generationLogPath:
          `GRS AI · ${providerModel} · ${providerReferenceCount} 张参考图 · ${progress}%`,
        generationProgress: progress,
      });
      events.publish("storyboard.shot.progress", {
        shotId: shot.id,
        provider: "grsai",
        progress,
      });
      if (result?.status === "succeeded") break;
      if (result?.status === "failed") {
        throw new Error(
          `GRS AI 生成失败：${result.failure_reason || "error"}${
            result.error ? ` · ${result.error}` : ""
          }`,
        );
      }
      await delay(5_000);
    }
    this.assertNotCancelled(shot.id);
    if (result?.status !== "succeeded") {
      throw new Error("GRS AI 生成等待超过 30 分钟，任务已停止轮询");
    }
    const url = grsaiResultUrl(result);
    if (!url) throw new Error("GRS AI 成功响应中没有成片链接");
    this.database.updateStoryboardShot(shot.id, {
      status: "validating",
      generationProgress: 100,
      generationLogPath: "GRS AI · 成片已生成，正在下载并归档",
    });
    const outputPath = sceneOutputPath ?? nextStoryboardOutputPath(project, shot);
    await grsaiDownloadAndNormalize(url, outputPath, {
      width: spec.width,
      height: spec.height,
      validateStoryboard: false,
    });
    inspectStoryboardPng(outputPath, shot);
    this.assertNotCancelled(shot.id);
    const validationPath = writeValidation(
      outputPath,
      taskId,
      providerReferenceCount,
      shot,
      selection.references,
      providerModel,
    );
    if (scenePlan) {
      return {
        outputPath,
        validationPath,
        promptPath,
        taskId,
      };
    }
    this.database.updateStoryboardShot(shot.id, {
      status: "generated",
      outputPath,
      validationPath,
      generationError: null,
      generationLogPath: `GRS AI · ${providerModel} · ${taskId}`,
      generationFinishedAt: new Date().toISOString(),
      generationProvider: "grsai",
      providerTaskId: taskId,
      generationProgress: 100,
    });
    events.publish("storyboard.shot.generated", {
      shotId: shot.id,
      provider: "grsai",
      path: outputPath,
    });
  }

  private async generateStagingFrames(
    shot: StoryboardShot,
    existingTaskId?: string,
  ) {
    const project = this.database.getProject(shot.projectId);
    if (!project) throw new Error("项目不存在");
    const episodeShots = this.database
      .listStoryboardShots(shot.projectId, shot.episodeNumber, shot.scopeId)
      .sort((left, right) => left.shotNumber - right.shotNumber);
    const episodePlans = buildEpisodeStagingSceneGroups(episodeShots)
      .filter((plan) => plan.representativeShotId === shot.id);
    const plans = episodePlans.length ? episodePlans : buildStagingScenePlans(shot);
    if (!plans.length) throw new Error("未能从当前 shot 解析出物理场景");
    const previousFrames = new Map(
      (shot.stagingFrames ?? [])
        .filter((frame) =>
          frame.status === "generated" &&
          Boolean(frame.outputPath) &&
          existsSync(frame.outputPath!),
        )
        .map((frame) => [frame.sceneIndex, frame]),
    );
    let frames: StoryboardStagingFrame[] = plans.map((plan) => ({
      id: `${shot.id}-scene-${plan.sceneIndex + 1}`,
      sceneIndex: plan.sceneIndex,
      sceneName: plan.sceneName,
      timeRange: plan.timeRange,
      characterNames: plan.characterNames,
      propNames: plan.propNames,
      promptPath: previousFrames.get(plan.sceneIndex)?.promptPath ?? null,
      outputPath: previousFrames.get(plan.sceneIndex)?.outputPath ?? null,
      validationPath: previousFrames.get(plan.sceneIndex)?.validationPath ?? null,
      status: previousFrames.has(plan.sceneIndex) ? "generated" : "pending",
      error: previousFrames.get(plan.sceneIndex)?.error ?? null,
    }));
    this.database.updateStoryboardShot(shot.id, {
      status: "generating",
      stagingFrames: frames,
      outputPath: null,
      validationPath: null,
      generationError: null,
      generationStartedAt: new Date().toISOString(),
      generationFinishedAt: null,
      generationProvider: "grsai",
      generationProgress: 2,
      generationLogPath: `GRS AI · gpt-image-2 · 已解析 ${plans.length} 个物理场景`,
    });
    events.publish("storyboard.shot.generating", {
      shotId: shot.id,
      provider: "grsai",
      sceneCount: plans.length,
    });

    let resumableTaskId = existingTaskId;
    let lastTaskId: string | null = null;
    for (const plan of plans) {
      if (previousFrames.has(plan.sceneIndex)) continue;
      const outputPath = nextStoryboardOutputPath(project, shot, plan.sceneIndex);
      frames = frames.map((frame) => frame.sceneIndex === plan.sceneIndex
        ? { ...frame, status: "generating", error: null }
        : frame);
      const startProgress = 5 + Math.floor((plan.sceneIndex / plans.length) * 88);
      this.database.updateStoryboardShot(shot.id, {
        status: "generating",
        stagingFrames: frames,
        generationProgress: startProgress,
        generationLogPath:
          `GRS AI · gpt-image-2 · 场景 ${plan.sceneIndex + 1}/${plans.length}：${plan.sceneName} · 正在生成`,
      });
      try {
        let result;
        try {
          result = await this.generate(
            shot,
            resumableTaskId,
            true,
            plan,
            outputPath,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/upload image failed|generate image failed|output_moderation/i.test(message)) {
            throw error;
          }
          this.database.updateStoryboardShot(shot.id, {
            status: "generating",
            providerTaskId: null,
            generationProgress: startProgress,
            generationError: null,
            generationLogPath:
              `GRS AI · gpt-image-2 · 场景 ${plan.sceneIndex + 1}/${plans.length}：${plan.sceneName} · 严格降敏且仅保留人物服装参考重试`,
          });
          result = await this.generate(
            shot,
            undefined,
            true,
            plan,
            outputPath,
            true,
          );
        }
        resumableTaskId = undefined;
        if (!result) throw new Error(`GRS AI 场景 ${plan.sceneName} 未返回归档结果`);
        lastTaskId = result.taskId;
        frames = frames.map((frame) => frame.sceneIndex === plan.sceneIndex
          ? {
            ...frame,
            promptPath: result.promptPath,
            outputPath: result.outputPath,
            validationPath: result.validationPath,
            status: "generated",
            error: null,
          }
          : frame);
        this.database.updateStoryboardShot(shot.id, {
          stagingFrames: frames,
          generationProgress: 5 + Math.floor(((plan.sceneIndex + 1) / plans.length) * 88),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "场景站位图生成失败";
        frames = frames.map((frame) => frame.sceneIndex === plan.sceneIndex
          ? { ...frame, status: "failed", error: message }
          : frame);
        this.database.updateStoryboardShot(shot.id, { stagingFrames: frames });
        throw error;
      }
    }

    const first = frames.find((frame) => frame.outputPath);
    this.database.updateStoryboardShot(shot.id, {
      status: "generated",
      stagingFrames: frames,
      outputPath: first?.outputPath ?? null,
      promptPath: first?.promptPath ?? null,
      validationPath: first?.validationPath ?? null,
      generationError: null,
      generationFinishedAt: new Date().toISOString(),
      generationProvider: "grsai",
      providerTaskId: lastTaskId,
      generationProgress: 100,
      generationLogPath: `GRS AI · gpt-image-2 · ${frames.length} 个场景全部完成`,
    });
    events.publish("storyboard.shot.generated", {
      shotId: shot.id,
      provider: "grsai",
      paths: frames.map((frame) => frame.outputPath),
      sceneCount: frames.length,
    });
  }
}
