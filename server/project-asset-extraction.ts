import { createHash } from "node:crypto";
import type {
  Project,
  ProjectAssetExtractionCategory,
  ProjectAssetExtractionDraftItem,
  ProjectAssetExtractionPreview,
  ProjectAssetKind,
  ProjectAssetVariantType,
  WardrobeOccasion,
} from "../shared/types.js";
import { storyboardEntityIsAnimal } from "./storyboards.js";
import { projectVisualStyleBlock } from "./visual-style.js";
import { inferWardrobeOccasion } from "./wardrobe.js";
import {
  characterFashionResearchBlock,
  STANDARD_CHARACTER_REFERENCE_SUFFIX,
} from "./market-fashion.js";

export const PROJECT_ASSET_EXTRACTOR_REVISION = "whole-series-v10-canonical-memory";

export interface ProjectAssetSourceEpisode {
  number: number;
  title: string;
  text: string;
  checksum: string;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function unique(values: string[]) {
  const seen = new Set<string>();
  return values.filter((value) => {
    const normalized = value.trim();
    const key = normalized.replace(/\s+/g, "").toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function compact(value: string, limit = 520) {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

function stablePart(value: string) {
  return value.normalize("NFKC").replace(/[\s·・._/\\—–-]+/g, "").toLocaleLowerCase();
}

function stableCode(value: string) {
  return sha256(value).slice(0, 10).toUpperCase();
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const META_LABELS = new Set([
  "人物", "出场人物", "出场动物", "动物", "出场道具", "道具", "场景", "地点", "时间",
  "内外景", "画面", "前景", "中景", "后景", "镜头", "备注", "服装", "造型",
]);
const NULL_NAMES = new Set(["无", "暂无", "无人物", "无动物", "无道具", "none", "null"]);
const WARDROBE_TRANSITION = /换上|换下|脱掉|穿上|套上|更衣|换装|乔装|改穿|仍穿着|正穿着|穿着/;
const TIME_TOKENS = /(?:清晨|早晨|黎明|上午|中午|下午|黄昏|傍晚|日|夜|凌晨|同时|连续|稍后|当晚|次日|翌日|第二天)/g;

function stripCharacterPhase(value: string) {
  const normalized = value
    .replace(/[（(][^）)\n]*[）)]\s*$/g, "")
    .trim();
  const match = normalized.match(/^(少年|青年|中年|老年|幼年|童年|年轻时|年老时|\d{1,3}岁)\s*(.+)$/);
  return match
    ? { canonicalName: match[2].trim(), phase: match[1] }
    : { canonicalName: normalized, phase: "默认年龄阶段" };
}

function characterIsNonVisualLabel(name: string) {
  return /^(?:同上|屏幕|屏幕字幕|字幕|邮件主题|系统声|画外音|旁白|广播|录音|手机屏幕)$/i.test(name);
}

function characterIsGroup(name: string) {
  return /(?:们|人群|群众|剧组|摄制组|动作组|工作人员|安保|保镖|宾客|董事|成员|学生|同学|医护|警员|记者|车手|地下人员|乐队|狗仔)$/.test(name) ||
    /^(?:两名|三名|四名|五名|数名|多名|一群)/.test(name);
}


function normalizeGroupName(name: string) {
  return name.replace(/^(?:两|三|四|五|六|数|多)名/, "").trim();
}

function sceneBlocks(episode: ProjectAssetSourceEpisode) {
  const normalized = episode.text.normalize("NFKC").replace(/\r\n?/g, "\n");
  const headings = [...normalized.matchAll(
    /^(?:#{1,6}\s*)?(?:(\d{1,3})[-—–.](\d{1,3})\s+|场景\s*(\d+)\s*[:：]?\s*)([^\n]+)$/gm,
  )];
  if (!headings.length) {
    return [{ key: `${episode.number}-1`, title: episode.title || `第${episode.number}集`, text: normalized }];
  }
  return headings.map((heading, index) => ({
    key: heading[1] && heading[2]
      ? `${heading[1]}-${heading[2]}`
      : `${episode.number}-${heading[3] ?? index + 1}`,
    title: String(heading[4] ?? "").trim(),
    text: normalized.slice(heading.index!, headings[index + 1]?.index ?? normalized.length).trim(),
  }));
}

function listFields(text: string, labels: string[]) {
  const expression = new RegExp(
    `^(?:【)?(?:${labels.join("|")})(?:】)?\\s*[：:]\\s*([^\\n]+)$`,
    "gmi",
  );
  return [...text.matchAll(expression)]
    .flatMap((match) => match[1].split(/[、,，;；/]/))
    .map((item) => item.replace(/^[\-*•\d.、\s]+/, "").trim())
    .filter((item) => item && !NULL_NAMES.has(item.toLocaleLowerCase()));
}

function dialogueNames(text: string) {
  return [...text.matchAll(/^([^#△【\n：:]{1,24}?)(?:（[^）\n]+）)?[：:]\s*.+$/gm)]
    .map((match) => match[1].trim())
    .filter((name) => !META_LABELS.has(name) && !NULL_NAMES.has(name.toLocaleLowerCase()));
}

function sceneNameFromTitle(title: string) {
  return title
    .replace(/^(?:内景|外景|内外景|内|外)\s*[·・/\\-]?\s*/, "")
    .replace(TIME_TOKENS, "")
    .replace(/[·・](?:[一二三四五六七八九十\d]+年?前|[一二三四五六七八九十\d]+分钟前|数月后|多年后|若干年后)(?=[·・]|$)/g, "")
    .replace(/[·・](?:现在|片刻后|稍后|深处|深|暴雨|雨中|交叉|记忆快切)$/g, "")
    .replace(/[·・/\\-]+\s*$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function sceneCandidatesFromTitle(title: string) {
  const normalized = title.replace(/／/g, "/").trim();
  const defaultPerspective = normalized.match(/^(内外景|内景|外景|内|外)\s*[·・/\\-]?/)?.[1] ?? "";
  const body = normalized.replace(/^(?:内外景|内景|外景|内|外)\s*[·・/\\-]?\s*/, "");
  return body.split("/").map((part) => {
    const hasPerspective = /^(?:内外景|内景|外景|内|外)\s*[·・-]?/.test(part);
    const qualified = hasPerspective ? part : `${defaultPerspective}·${part}`;
    return { name: sceneNameFromTitle(qualified), title: qualified };
  }).filter((candidate) =>
    candidate.name &&
    !/^(?:暴雨|雨中|城市地图|全球巨幕|现在|片刻后|稍后|连续|交叉|数月后)$/.test(candidate.name));
}

function sceneVariant(title: string) {
  const view = /内外景|内外/.test(title) ? "内外" : /外景|\b外\b/.test(title) ? "外部" : /内景|\b内\b/.test(title) ? "内部" : "剧本视角";
  const light = /夜|凌晨/.test(title) ? "夜景" : /黄昏|傍晚/.test(title) ? "黄昏" : "日景";
  return { view, light, label: `${view}·${light}` };
}

function characterIdentityPrompt(project: Project, name: string, phase: string, evidence: string) {
  return `${projectVisualStyleBlock(project.visualStyle, project.visualStyleNotes, "character")}

【资产职责】为“${name}”建立${phase}身份母版，只锁定脸、年龄感、五官比例、肤色、体型、气质与可识别性；不把某一套剧情服装固化为唯一服装。
【标准人物参考图】竖向9:16单张排版；左半区只放同一人物的完整正面全身，头顶到鞋底全部可见，上身:下身约3:7；右半区自上而下为正脸、左侧脸、右侧脸三张干净近景。四个区域必须同一张脸、同一年龄、同一体型和同一发型，不生成表情行、动作行、文字信息区或额外人物。
【参考职责】后续服装图只继承本身份母版的脸、年龄与体型；服装、发型、鞋履由对应 wardrobe phase 单独控制。

${characterFashionResearchBlock(project, evidence, phase)}
【剧情证据】${evidence}
禁止明星脸、通用网红脸、换脸、混龄、短腿、五五身、缺脚、塑料皮肤、面部箭头或标注、乱码、Logo、水印。
${STANDARD_CHARACTER_REFERENCE_SUFFIX}`;
}

function characterLookPrompt(project: Project, name: string, phase: string, label: string, evidence: string) {
  return `${projectVisualStyleBlock(project.visualStyle, project.visualStyleNotes, "character")}

【参考图职责】Image 1 = “${name}·${phase}”身份母版，只控制脸、年龄感、五官比例、肤色、体型和气质；不得复制身份母版中的临时服装。
【服装阶段】${label}。依据当前剧情场景建立一套完整、可采购/可制作的连续性造型：必须明写上装版型、下装版型、外套层次、面料与表面工艺、主/辅/点缀色、鞋履、发型、妆容、首饰和固定随身配件，并作为不可拆分整体。不得只换颜色就冒充新服装。
【标准人物服装参考图】竖向9:16单张排版；左半区是穿当前唯一完整造型的正面全身，头顶、手、外套、上下装、配饰与鞋底全部可见；右半区自上而下为同一人物正脸、左侧脸、右侧脸近景。四区域必须同脸、同年龄、同发型、同妆容、同完整服装系统；禁止额外表情行、动作行或文字信息区。

${characterFashionResearchBlock(project, evidence, `${phase}·${label}`)}
【剧情证据】${evidence}
禁止重新设计身份、不同视图换衣、只换颜色冒充新款、缺鞋、短腿、五五身、文字箭头、Logo、水印。
${STANDARD_CHARACTER_REFERENCE_SUFFIX}`;
}

const OCCASION_LOOK_LABELS: Record<WardrobeOccasion, string> = {
  daily: "基础日常",
  home: "居家",
  work: "职场",
  date: "约会",
  formal: "正式活动",
  outdoor: "户外动作",
  sleep: "睡眠",
  disguise: "乔装",
};

function implicitWardrobePhase(phase: string, sceneTitle: string, sceneText: string, occasion: WardrobeOccasion) {
  const context = `${sceneTitle}\n${sceneText}`;
  if (/私校|校园|校服|学生|Academy|Blackthorne/i.test(context)) {
    return { label: `${phase}·东海岸私校造型`, signature: `${phase}:us-prep-school` };
  }
  if (/特技|替身|动作戏|安全绳|护具|stunt/i.test(context)) {
    return { label: `${phase}·洛杉矶片场特技造型`, signature: `${phase}:la-stunt` };
  }
  if (/片场|摄影棚|制作中心|导演|制片|演员|摄制组|studio/i.test(context)) {
    return { label: `${phase}·洛杉矶片场工作造型`, signature: `${phase}:la-film-work` };
  }
  return {
    label: `${phase}·${OCCASION_LOOK_LABELS[occasion]}连续造型`,
    signature: `${phase}:${occasion}`,
  };
}

function animalPrompt(project: Project, name: string, evidence: string, state = "基础状态") {
  return `${projectVisualStyleBlock(project.visualStyle, project.visualStyleNotes, "animal")}

为动物“${name}”生成横向16:9生产级动物资产板，状态：${state}。锁定真实物种/品种、年龄体型、真实解剖、四肢/双翼、头脸、尾部、皮毛/鳞片/羽色斑纹、伤病和剧本明确配件。包含正、侧、背完整视图、头部近景与四种真实动物动作。
剧情证据：${evidence}
禁止真人脸、人类躯干、直立人形、人的发型、人的服装、拟人手脚、物种漂移、额外肢体、文字、Logo、水印。`;
}

function scenePrompt(project: Project, name: string, variant: string, evidence: string) {
  return `${projectVisualStyleBlock(project.visualStyle, project.visualStyleNotes, "scene")}

为场景“${name}”生成横向16:9无人物空间母版，视角/光线：${variant}。锁定入口、行动路径、前中后景、固定建筑与设施、真实材质、至少三个定位锚点和可连续拍摄的空间拓扑。只生成剧本实际出现的内/外侧别。
剧情证据：${evidence}
禁止人物、动物、临时剧情道具、不可施工结构、无依据的时代元素、可读文字、Logo、水印。`;
}

function propPrompt(project: Project, name: string, evidence: string, state = "基础状态") {
  return `${projectVisualStyleBlock(project.visualStyle, project.visualStyleNotes, "prop")}

为道具“${name}”生成横向16:9生产级标准资产板，状态：${state}。正、侧、背三视图等距排列，锁定用途、使用者、尺度、结构、材料、工艺、技术等级、颜色、接口和合理磨损；状态变化不得重新设计道具。
剧情证据：${evidence}
禁止人物、手、场景、纯装饰概念、无法实现结构、可读文字、Logo、水印。`;
}

function phaseEvidence(name: string, text: string) {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const subjectTransition = new RegExp(`${escapeRegExp(name)}[^，。；\\n]{0,12}(?:换上|换下|脱掉|穿上|套上|更衣|换装|乔装|改穿|仍穿着|正穿着|穿着)`);
  const line = lines.find((candidate) => subjectTransition.test(candidate) && !/套上(?:宣传)?标题/.test(candidate))
    ?? lines.find((candidate) => /^(?:服装|造型)[：:]/.test(candidate));
  if (!line) return "";
  const afterTransition = line.match(/(?:换上|穿上|套上|改穿|仍穿着|正穿着|穿着)([^，,。；;]{1,36})/)?.[1]
    ?.replace(/(?:站|坐|走|跑|守|背对|面对|靠|冲|从|在).*/, "")
    .trim();
  const extracted = compact(afterTransition || line.replace(/^△/, ""), 80).replace(/^[的地得\s]+/, "").replace(/[，,]+$/, "");
  return /标题|衣架|衣柜|走廊|楼梯|出口/.test(extracted) ? "" : extracted;
}

const PROP_TERMS = [
  "银戒", "戒指", "项链", "手机", "头盔", "护目镜", "安全绳", "钢索", "绞盘", "落地垫",
  "监视器", "折椅", "摄影轨道", "横幅", "花束", "药箱", "工作证", "收购合同", "合同", "签字笔",
  "钥匙", "门卡", "U盘", "硬盘", "芯片", "档案", "日志", "录音笔", "耳机", "麦克风", "相机",
  "摄像机", "控制器", "遥控器", "引爆器", "证据袋", "文件袋", "公文包", "手铐", "枪", "刀",
  "氧气瓶", "安全带", "急救箱", "担架", "轮椅", "平板电脑", "笔记本电脑", "存储卡", "追踪器",
];

function inferredProps(text: string) {
  const explicit = listFields(text, ["道具", "出场道具", "关键道具"]);
  const mentioned = [...PROP_TERMS]
    .sort((left, right) => right.length - left.length)
    .filter((term, index, terms) => {
      const searchable = term === "枪" ? text.replace(/枪伤|枪声|枪响|枪战/g, "") : text;
      return searchable.includes(term) && !terms.slice(0, index).some((longer) => longer.includes(term) && searchable.includes(longer));
    });
  return unique([...explicit, ...mentioned]).filter((name) =>
    !["档案"].includes(name) || /拿|递|翻|烧|藏|打开|调取|文件|纸质/.test(text));
}

function continuityStateEvidence(name: string, text: string) {
  const escapedName = escapeRegExp(name);
  const state = "受损|烧毁|烧焦|淋湿|湿透|泥污|血污|破损|撕裂|完好|损坏|断裂|打开|关闭|空了|装满";
  const before = new RegExp(`((?:${state})(?:的)?[^，,。；;\\n]{0,5}${escapedName})`);
  const after = new RegExp(`(${escapedName}[^，,。；;\\n]{0,3}(?:${state}))`);
  for (const line of text.split("\n")) {
    const match = line.match(before) ?? line.match(after);
    if (match) return compact(match[1].replace(/^△/, ""), 80);
  }
  return "";
}

function propStableName(name: string) {
  if (name === "银戒" || name === "戒指") return "戒指";
  if (name === "收购合同" || name === "合同") return "合同";
  return name;
}

function mergeAssetDrafts(
  target: ProjectAssetExtractionDraftItem,
  source: ProjectAssetExtractionDraftItem,
  items: Map<string, ProjectAssetExtractionDraftItem>,
) {
  if (target.key === source.key) return target;
  target.aliases = unique([...target.aliases, source.canonicalName, ...source.aliases]);
  target.evidence = unique([...target.evidence, ...source.evidence]);
  const remappedKeys = new Map<string, string>();
  for (const variant of source.variants) {
    const key = `${target.key}:${variant.variantCode}`;
    remappedKeys.set(variant.key, key);
    addVariant(target, {
      ...variant,
      key,
      generationPrompt: variant.generationPrompt
        .split(source.canonicalName)
        .join(target.canonicalName),
    });
  }
  for (const occurrence of source.occurrences) {
    addOccurrence(target, {
      ...occurrence,
      variantKey: remappedKeys.get(occurrence.variantKey) ?? occurrence.variantKey,
    });
  }
  items.delete(source.key);
  return target;
}

function firstOccurrenceOrder(item: ProjectAssetExtractionDraftItem) {
  const occurrences = [...item.occurrences].sort((left, right) =>
    left.episodeNumber - right.episodeNumber || left.sceneKey.localeCompare(right.sceneKey));
  return occurrences[0] ?? { episodeNumber: Number.MAX_SAFE_INTEGER, sceneKey: "" };
}

function firstAppearanceBefore(
  left: ProjectAssetExtractionDraftItem,
  right: ProjectAssetExtractionDraftItem,
) {
  const a = firstOccurrenceOrder(left);
  const b = firstOccurrenceOrder(right);
  return a.episodeNumber < b.episodeNumber ||
    (a.episodeNumber === b.episodeNumber && a.sceneKey.localeCompare(b.sceneKey) <= 0);
}

function canonicalAliasKeys(item: ProjectAssetExtractionDraftItem) {
  const names = [item.canonicalName, ...item.aliases];
  if (item.kind === "character_ensemble") {
    return unique(names.map((name) => normalizeGroupName(name).replace(/们$/u, "")))
      .map(stablePart);
  }
  if (item.kind === "prop") return unique(names.map(propStableName)).map(stablePart);
  return names.map(stablePart);
}

function coalesceCanonicalDrafts(items: Map<string, ProjectAssetExtractionDraftItem>) {
  let changed = true;
  while (changed) {
    changed = false;
    const drafts = [...items.values()].filter((item) =>
      item.kind === "character_individual" ||
      item.kind === "character_ensemble" ||
      item.kind === "crowd" ||
      item.kind === "animal" ||
      item.kind === "prop");
    pair: for (let leftIndex = 0; leftIndex < drafts.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < drafts.length; rightIndex += 1) {
        const left = drafts[leftIndex];
        const right = drafts[rightIndex];
        if (left.kind !== right.kind) continue;
        const leftAliases = new Set(canonicalAliasKeys(left));
        if (!canonicalAliasKeys(right).some((alias) => leftAliases.has(alias))) continue;
        const target = firstAppearanceBefore(left, right) ? left : right;
        const source = target === left ? right : left;
        mergeAssetDrafts(target, source, items);
        changed = true;
        break pair;
      }
    }
  }
}

function coalesceSceneDrafts(items: Map<string, ProjectAssetExtractionDraftItem>) {
  let changed = true;
  while (changed) {
    changed = false;
    const scenes = [...items.values()].filter((item) => item.kind === "scene");
    pair: for (let leftIndex = 0; leftIndex < scenes.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < scenes.length; rightIndex += 1) {
        const left = scenes[leftIndex];
        const right = scenes[rightIndex];
        const sharedSimpleAlias = left.aliases.some((alias) =>
          alias.length >= 2 && !/[·・]|内景|外景/.test(alias) && right.aliases.includes(alias));
        const shorter = left.canonicalName.length <= right.canonicalName.length ? left : right;
        const longer = shorter === left ? right : left;
        const suffixRelated = longer.canonicalName.endsWith(shorter.canonicalName);
        const qualifier = suffixRelated
          ? longer.canonicalName.slice(0, longer.canonicalName.length - shorter.canonicalName.length).trim()
          : "";
        const nearby = left.occurrences.some((leftOccurrence) => right.occurrences.some((rightOccurrence) =>
          Math.abs(leftOccurrence.episodeNumber - rightOccurrence.episodeNumber) <= 1));
        const ownerQualified = suffixRelated && /^[A-Za-z][A-Za-z .0-9_-]*$/.test(qualifier);
        if (!sharedSimpleAlias && !(suffixRelated && nearby) && !ownerQualified) continue;
        const firstEpisode = (item: ProjectAssetExtractionDraftItem) =>
          Math.min(...item.occurrences.map((occurrence) => occurrence.episodeNumber));
        const target = firstEpisode(left) <= firstEpisode(right) ? left : right;
        const source = target === left ? right : left;
        mergeAssetDrafts(target, source, items);
        changed = true;
        break pair;
      }
    }
  }
}

function groupPrompt(project: Project, name: string, evidence: string) {
  return `${projectVisualStyleBlock(project.visualStyle, project.visualStyleNotes, "character")}

为群像“${name}”生成横向16:9生产级固定群像资产板。成员属于同一职业/身份体系，服装使用统一时代、职业和色彩逻辑，但每个人脸型、五官、发型、身高、胖瘦、肩宽和年龄观感必须可区分；全身含鞋履完整入画。剧情未明确人数时以4人固定群像制作，后续持续复用同一成员身份。
剧情证据：${evidence}
禁止复制脸、镜像克隆、相同发型体型、群众海报构图、文字、Logo、水印。`;
}

function createDraftItem(
  kind: ProjectAssetKind,
  canonicalName: string,
  aliases: string[],
  description: string,
  confidence = 0.96,
): ProjectAssetExtractionDraftItem {
  const prefix = kind === "character_individual" ? "character" : kind;
  return {
    key: `${prefix}:${stablePart(canonicalName)}`,
    kind,
    canonicalName,
    aliases: unique([canonicalName, ...aliases]),
    tier: kind === "character_individual" ? "supporting" : "supporting",
    description,
    selected: true,
    confidence,
    evidence: [],
    groupProfile: null,
    variants: [],
    occurrences: [],
  };
}

function addVariant(
  item: ProjectAssetExtractionDraftItem,
  variant: ProjectAssetExtractionDraftItem["variants"][number],
) {
  if (!item.variants.some((candidate) => candidate.key === variant.key)) item.variants.push(variant);
}

function addOccurrence(
  item: ProjectAssetExtractionDraftItem,
  occurrence: ProjectAssetExtractionDraftItem["occurrences"][number],
) {
  if (!item.occurrences.some((candidate) =>
    candidate.variantKey === occurrence.variantKey &&
    candidate.episodeNumber === occurrence.episodeNumber &&
    candidate.sceneKey === occurrence.sceneKey
  )) item.occurrences.push(occurrence);
}

export function extractProjectAssetPreview(values: {
  project: Project;
  episodes: ProjectAssetSourceEpisode[];
  categories: ProjectAssetExtractionCategory[];
}): ProjectAssetExtractionPreview {
  const categories = new Set(values.categories);
  if (categories.has("wardrobe")) categories.add("character");
  const items = new Map<string, ProjectAssetExtractionDraftItem>();
  const episodeChecksums = Object.fromEntries(values.episodes.map((episode) => [String(episode.number), episode.checksum]));
  const sourceFingerprint = sha256(JSON.stringify({
    extractorRevision: PROJECT_ASSET_EXTRACTOR_REVISION,
    episodeChecksums,
  }));

  const ensure = (draft: ProjectAssetExtractionDraftItem) => {
    const existing = items.get(draft.key);
    if (existing) {
      existing.aliases = unique([...existing.aliases, ...draft.aliases]);
      return existing;
    }
    items.set(draft.key, draft);
    return draft;
  };

  for (const episode of [...values.episodes].sort((a, b) => a.number - b.number)) {
    let previousCast: string[] = [];
    for (const scene of sceneBlocks(episode)) {
      const evidence = compact(scene.text);
      const explicitAnimals = unique(listFields(scene.text, ["动物", "出场动物"]));
      const declaredCast = unique(listFields(scene.text, ["人物", "出场人物", "角色"]));
      const inheritedCast = declaredCast.some((name) => name === "同上")
        ? [...previousCast, ...declaredCast.filter((name) => name !== "同上")]
        : declaredCast;
      const cast = unique(inheritedCast.length ? [...inheritedCast, ...explicitAnimals] : [...explicitAnimals, ...dialogueNames(scene.text)]);
      if (inheritedCast.length) previousCast = inheritedCast;
      for (const rawName of cast) {
        const cleanedRaw = stripCharacterPhase(rawName).canonicalName;
        if (!cleanedRaw || characterIsNonVisualLabel(cleanedRaw)) continue;
        const animal = explicitAnimals.includes(rawName) ||
          (!/狗仔|记者/.test(cleanedRaw) && storyboardEntityIsAnimal(cleanedRaw, ""));
        if (animal && categories.has("animal")) {
          const item = ensure(createDraftItem("animal", cleanedRaw, [rawName], `${cleanedRaw}的稳定动物身份`, 0.98));
          item.evidence = unique([...item.evidence, evidence]);
          const baseKey = `${item.key}:BASE`;
          addVariant(item, { key: baseKey, variantCode: "BASE", variantType: "base", label: "身份母版", description: "物种、体型与斑纹稳定母版", generationPrompt: animalPrompt(values.project, cleanedRaw, evidence), selected: true });
          addOccurrence(item, { variantKey: baseKey, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: "基础阶段", continuityState: "基础状态" });
          const stateEvidence = continuityStateEvidence(cleanedRaw, scene.text);
          if (stateEvidence) {
            const state = stateEvidence;
            const stateKey = `${item.key}:STATE-${stableCode(state)}`;
            addVariant(item, { key: stateKey, variantCode: `STATE-${stableCode(state)}`, variantType: "state", label: state, description: "继承动物母版，只改变剧情明确状态", generationPrompt: animalPrompt(values.project, cleanedRaw, evidence, state), selected: true });
            addOccurrence(item, { variantKey: stateKey, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: "状态变化", continuityState: state });
          }
          continue;
        }
        if (animal || !categories.has("character")) continue;
        const parsed = stripCharacterPhase(rawName);
        if (!parsed.canonicalName || META_LABELS.has(parsed.canonicalName)) continue;
        const isGroup = characterIsGroup(parsed.canonicalName);
        if (isGroup) parsed.canonicalName = normalizeGroupName(parsed.canonicalName);
        const item = ensure(createDraftItem(
          isGroup ? "character_ensemble" : "character_individual",
          parsed.canonicalName,
          [rawName],
          `${parsed.canonicalName}的稳定${isGroup ? "群像" : "人物身份"}`,
        ));
        item.evidence = unique([...item.evidence, evidence]);
        if (isGroup) {
          const groupKey = `${item.key}:GROUP`;
          item.tier = "background";
          item.groupProfile = {
            groupType: "cohesive_identity", memberCount: 4, countSource: "default",
            professionOrIdentity: parsed.canonicalName, sharedPalette: [], garmentVariance: "slight",
            distinctFaces: true, distinctHairstyles: true, distinctBodyTypes: true,
          };
          addVariant(item, { key: groupKey, variantCode: "GROUP", variantType: "base", label: "固定群像", description: "默认4名固定成员；服装同体系、脸型发型体型各异", generationPrompt: groupPrompt(values.project, parsed.canonicalName, evidence), selected: true });
          addOccurrence(item, { variantKey: groupKey, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: "群像阶段", continuityState: "固定成员" });
          continue;
        }
        const identityCode = `IDENTITY-${stableCode(parsed.phase)}`;
        const identityKey = `${item.key}:${identityCode}`;
        addVariant(item, { key: identityKey, variantCode: identityCode, variantType: "identity", label: `${parsed.phase}·身份母版`, description: "只锁脸、年龄感、体型和气质，不锁剧情服装", generationPrompt: characterIdentityPrompt(values.project, parsed.canonicalName, parsed.phase, evidence), selected: true });
        addOccurrence(item, { variantKey: identityKey, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: parsed.phase, continuityState: "身份稳定" });
        if (categories.has("wardrobe")) {
          const explicit = phaseEvidence(parsed.canonicalName, scene.text);
          const occasion: WardrobeOccasion = inferWardrobeOccasion(`${scene.title}\n${scene.text}`);
          const implicit = implicitWardrobePhase(parsed.phase, scene.title, scene.text, occasion);
          const lookLabel = explicit ? compact(explicit, 110) : implicit.label;
          const signature = explicit ? `${parsed.phase}:${stablePart(explicit)}` : implicit.signature;
          const lookCode = `LOOK-${stableCode(signature)}`;
          const lookKey = `${item.key}:${lookCode}`;
          addVariant(item, { key: lookKey, variantCode: lookCode, variantType: "look", label: lookLabel, description: `${parsed.canonicalName}在${occasion}场合的完整服装阶段`, generationPrompt: characterLookPrompt(values.project, parsed.canonicalName, parsed.phase, lookLabel, evidence), selected: true });
          addOccurrence(item, { variantKey: lookKey, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: `${parsed.phase}·${occasion}`, continuityState: explicit ? "明确服装阶段" : "基础连续造型" });
        }
      }

      if (categories.has("scene")) {
        for (const sceneCandidate of sceneCandidatesFromTitle(scene.title)) {
          const sceneName = sceneCandidate.name;
          if (sceneName && !/^第?\d+集/.test(sceneName)) {
          const related = [...items.values()].filter((candidate) => {
            if (candidate.kind !== "scene") return false;
            if (Math.min(candidate.canonicalName.length, sceneName.length) < 2) return false;
            if (!(candidate.canonicalName.endsWith(sceneName) || sceneName.endsWith(candidate.canonicalName))) return false;
            return true;
          });
          const nearbyAlias = related.find((candidate) => {
            const episodes = candidate.occurrences.map((occurrence) => occurrence.episodeNumber);
            return episodes.some((number) => Math.abs(number - episode.number) <= 1);
          });
          let item = nearbyAlias ?? ensure(createDraftItem("scene", sceneName, [scene.title], `${sceneName}的稳定空间母版`));
          if (nearbyAlias) {
            for (const candidate of related) {
              if (candidate.key !== item.key &&
                (candidate.canonicalName.endsWith(item.canonicalName) || item.canonicalName.endsWith(candidate.canonicalName))) {
                item = mergeAssetDrafts(item, candidate, items);
              }
            }
          }
          item.aliases = unique([...item.aliases, sceneName, scene.title]);
          item.evidence = unique([...item.evidence, evidence]);
          const variant = sceneVariant(sceneCandidate.title);
          const code = `VIEW-${stableCode(variant.label)}`;
          const key = `${item.key}:${code}`;
          addVariant(item, { key, variantCode: code, variantType: variant.view === "剧本视角" ? "base" : "view", label: variant.label, description: `共享空间拓扑的${variant.label}变体`, generationPrompt: scenePrompt(values.project, sceneName, variant.label, evidence), selected: true });
          addOccurrence(item, { variantKey: key, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: variant.light, continuityState: variant.view });
          }
        }
      }

      if (categories.has("prop")) {
        for (const propName of inferredProps(scene.text)) {
          const draft = createDraftItem("prop", propName, [], `${propName}的稳定设计与工艺母版`, 0.99);
          draft.key = `prop:${stablePart(propStableName(propName))}`;
          const item = ensure(draft);
          item.evidence = unique([...item.evidence, evidence]);
          const baseKey = `${item.key}:BASE`;
          addVariant(item, { key: baseKey, variantCode: "BASE", variantType: "base", label: "基础状态", description: "结构、尺度、材质与工艺母版", generationPrompt: propPrompt(values.project, propName, evidence), selected: true });
          addOccurrence(item, { variantKey: baseKey, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: "基础阶段", continuityState: "基础状态" });
          const stateEvidence = continuityStateEvidence(propName, scene.text);
          if (stateEvidence) {
            const state = stateEvidence;
            const stateCode = `STATE-${stableCode(state)}`;
            const stateKey = `${item.key}:${stateCode}`;
            addVariant(item, { key: stateKey, variantCode: stateCode, variantType: "state", label: state, description: "继承道具母版，只改变剧情明确状态", generationPrompt: propPrompt(values.project, propName, evidence, state), selected: true });
            addOccurrence(item, { variantKey: stateKey, episodeNumber: episode.number, sceneKey: scene.key, evidence, narrativePhase: "状态变化", continuityState: state });
          }
        }
      }
    }
  }

  coalesceCanonicalDrafts(items);
  coalesceSceneDrafts(items);
  const draftItems = [...items.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.canonicalName.localeCompare(b.canonicalName));
  const variants = draftItems.flatMap((item) => item.variants);
  const warnings = draftItems.filter((item) => item.confidence < 0.8).map((item) => `“${item.canonicalName}”分类置信度较低，请确认`);
  return {
    sourceFingerprint,
    planningVersion: `project-assets-v2-${sourceFingerprint.slice(0, 12)}`,
    episodeChecksums,
    items: draftItems,
    warnings,
    summary: {
      episodeCount: values.episodes.length,
      assetCount: draftItems.length,
      variantCount: variants.length,
      selectedVariantCount: variants.filter((variant) => variant.selected).length,
      characterCount: draftItems.filter((item) => item.kind === "character_individual" || item.kind === "character_ensemble" || item.kind === "crowd").length,
      wardrobeCount: variants.filter((variant) => variant.variantType === "look").length,
      animalCount: draftItems.filter((item) => item.kind === "animal").length,
      sceneCount: draftItems.filter((item) => item.kind === "scene").length,
      propCount: draftItems.filter((item) => item.kind === "prop").length,
      lowConfidenceCount: draftItems.filter((item) => item.confidence < 0.8).length,
    },
  };
}

export function refreshExtractionPreviewSummary(preview: ProjectAssetExtractionPreview) {
  const items = preview.items.filter((item) => item.selected);
  const variants = items.flatMap((item) => item.variants);
  return {
    ...preview,
    summary: {
      ...preview.summary,
      assetCount: items.length,
      variantCount: preview.items.flatMap((item) => item.variants).length,
      selectedVariantCount: variants.filter((variant) => variant.selected).length,
      characterCount: items.filter((item) => ["character_individual", "character_ensemble", "crowd"].includes(item.kind)).length,
      wardrobeCount: variants.filter((variant) => variant.selected && variant.variantType === "look").length,
      animalCount: items.filter((item) => item.kind === "animal").length,
      sceneCount: items.filter((item) => item.kind === "scene").length,
      propCount: items.filter((item) => item.kind === "prop").length,
      lowConfidenceCount: items.filter((item) => item.confidence < 0.8).length,
    },
  };
}

export function mergeProjectAssetPreviews(values: {
  previews: ProjectAssetExtractionPreview[];
  episodeChecksums: Record<string, string>;
  categories: ProjectAssetExtractionCategory[];
}) {
  const categories = new Set(values.categories);
  if (categories.has("wardrobe")) categories.add("character");
  const itemMap = new Map<string, ProjectAssetExtractionDraftItem>();
  for (const preview of values.previews) {
    for (const source of preview.items) {
      const include = source.kind === "animal"
        ? categories.has("animal")
        : source.kind === "scene"
          ? categories.has("scene")
          : source.kind === "prop"
            ? categories.has("prop")
            : categories.has("character");
      if (!include) continue;
      const sourceVariants = source.variants.filter((variant) =>
        variant.variantType !== "look" || categories.has("wardrobe"));
      if (!sourceVariants.length) continue;
      const existing = itemMap.get(source.key);
      if (!existing) {
        itemMap.set(source.key, {
          ...source,
          aliases: [...source.aliases],
          evidence: [...source.evidence],
          variants: sourceVariants.map((variant) => ({ ...variant })),
          occurrences: source.occurrences.filter((occurrence) =>
            sourceVariants.some((variant) => variant.key === occurrence.variantKey)),
        });
        continue;
      }
      existing.aliases = unique([...existing.aliases, ...source.aliases]);
      existing.evidence = unique([...existing.evidence, ...source.evidence]);
      for (const variant of sourceVariants) addVariant(existing, { ...variant });
      for (const occurrence of source.occurrences) {
        if (sourceVariants.some((variant) => variant.key === occurrence.variantKey)) {
          addOccurrence(existing, { ...occurrence });
        }
      }
    }
  }
  coalesceCanonicalDrafts(itemMap);
  coalesceSceneDrafts(itemMap);
  const sourceFingerprint = sha256(JSON.stringify({
    extractorRevision: PROJECT_ASSET_EXTRACTOR_REVISION,
    episodeChecksums: values.episodeChecksums,
  }));
  const preview: ProjectAssetExtractionPreview = {
    sourceFingerprint,
    planningVersion: `project-assets-v2-${sourceFingerprint.slice(0, 12)}`,
    episodeChecksums: values.episodeChecksums,
    items: [...itemMap.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.canonicalName.localeCompare(b.canonicalName)),
    warnings: unique(values.previews.flatMap((preview) => preview.warnings)),
    summary: {
      episodeCount: Object.keys(values.episodeChecksums).length,
      assetCount: 0,
      variantCount: 0,
      selectedVariantCount: 0,
      characterCount: 0,
      wardrobeCount: 0,
      animalCount: 0,
      sceneCount: 0,
      propCount: 0,
      lowConfidenceCount: 0,
    },
  };
  return refreshExtractionPreviewSummary(preview);
}
