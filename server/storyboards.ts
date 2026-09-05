import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type {
  Project,
  ProjectVisualStyle,
  StoryboardAssetKind,
  StoryboardAssetSlot,
  StoryboardReferenceKind,
  StoryboardShot,
  StoryboardShotCountPolicy,
} from "../shared/types.js";
import { ensureProjectFolders, safeFileSegment, wardrobeCharacterDirectory } from "./files.js";
import { STANDARD_CHARACTER_REFERENCE_SUFFIX } from "./market-fashion.js";
import { projectStyleFrom, projectVisualStyleBlock } from "./visual-style.js";
import { estimateShotCapacity } from "./writing/shot-capacity.js";

const NULL_ENTITIES = new Set(["", "无", "暂无", "无道具", "none", "null"]);
const SHOT_HEAD =
  /^(?<title>[^\r\n]*?\bshot\s*0*(?<shot>\d+)\b[^\r\n]*)\s*$/gim;
const DAYPART =
  "(?:清晨|早晨|黎明|拂晓|凌晨|上午|中午|下午|午后|黄昏|傍晚|日|夜|晨|午|暮|夕|晚|早)";
const DAYPART_RANGE = `${DAYPART}(?:\\s*(?:至|到|转|—|-|→)\\s*${DAYPART})?`;
const TIME_SUFFIX = new RegExp(
  `\\s+${DAYPART_RANGE}(?:\\s*\\/\\s*(?:内外|内|外))?\\s*$`,
);
const SCENE_SPACE_SUFFIX = new RegExp(
  `\\s+${DAYPART_RANGE}\\s*\\/\\s*(内外|内|外)\\s*$`,
);
export const SHOT_BREAKDOWN_FIXED_HEADER =
  "【禁止出现任何文字、字幕、LOGO或水印】【视频严禁生成提示词】【字幕透明度为0%】【禁止BGM,允许音效】";
const SHOT_BREAKDOWN_FIXED_VISUAL_TONE =
  "电影级品质，photorealistic，极具张力。画面中无文字、无字幕。细节丰富，清晰的脸部肌肤纹理和细微绒毛，8k，角色表情自然流畅，会有轻微肢体小动作牵引角色面部表情，强调角色情绪表达的丝滑感；角色动作有重力感和惯性，动作节奏张弛有度，快动作干脆利落，慢动作细腻舒缓；环境有微风、轻雾、空气颗粒与光影流动，电影级稳定器拍摄质感，强烈逆光与边缘轮廓光从角色身后勾勒发丝与肩膀，柔和补光照亮面部，侧逆光照亮半边脸另半边沉入阴影，极浅景深，大光圈背景虚化为柔和散乱的光斑，主体与背景边缘锐利分离，高光边缘带柔美溢出光晕，空气中弥漫轻微散射光尘，暖金高光冷青暗部，胶片颗粒感。保持真人电影质感。";

export interface ParsedStoryboardShot {
  shotNumber: number;
  title: string;
  sourceText: string;
  characters: string[];
  animals: string[];
  scenes: string[];
  props: string[];
}

const NON_DIALOGUE_LINE_LABELS = new Set([
  "人物", "出场人物", "出场道具", "时间", "地点", "场景", "内外景",
  "画面前景", "画面中景", "画面后景", "故事分镜参考图", "画外声",
]);

function sourceDialogueLines(text: string) {
  const normalized = text.replace(/\r\n?/g, "\n");
  // Directly uploaded episode TXT files may carry a non-dramatic cloud
  // mechanism audit after the approved screenplay.  Those records contain
  // colons but are not spoken lines and must never be forced into a shot.
  const screenplay = normalized.split(
    /\n##\s*(?:云端机制采用记录|v3原著声纹复校(?:与机制采用)?记录)\s*(?:\n|$)/,
    1,
  )[0];
  return screenplay
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      if (/^(?:#|△|【)/.test(line)) return [];
      const match = line.match(/^([^：\n]{1,40})：(.+)$/);
      if (!match) return [];
      const label = match[1].trim();
      if (NON_DIALOGUE_LINE_LABELS.has(label)) return [];
      return [{ label, text: match[2].trim() }];
    });
}

/**
 * A 30-second Seedance breakdown may redistribute dialogue across shots, but
 * it may never delete, rewrite, merge, or reorder a line from the approved
 * episode script.  Require every original utterance verbatim both in the
 * per-shot script excerpts and in the chronological video timeline.
 */
export function validateShotBreakdownDialogueFidelity(
  sourceScriptText: string,
  breakdownText: string,
  expectedEpisode: number,
) {
  const expected = sourceDialogueLines(sourceScriptText);
  if (!expected.length) return;
  const shots = parseStoryboardDocument(breakdownText);
  const scriptText = shots.map((shot) => section(shot.sourceText, "剧本")).join("\n");
  const timelineDialogue = shots.flatMap((shot) => {
    const marker = "【30秒分秒运镜及切镜视频提示词】";
    const timeline = shot.sourceText.slice(shot.sourceText.indexOf(marker) + marker.length);
    return timeline.split("\n").flatMap((row) => {
      const start = row.indexOf("对白：");
      const end = row.indexOf("【光影】", start);
      return start >= 0 && end > start ? [row.slice(start + "对白：".length, end)] : [];
    });
  }).join("\n");
  const timelineSpokenText = timelineDialogue
    .replace(/(?:^|\n)(?:无|无对白|无台词|没有|—|-)。?(?=\n|$)/g, "")
    .replace(/”(?=；|\n|$)/g, "")
    .replace(/(?:^|[；\n])[^；：\n]{1,40}(?:（画外音延续）)?：“/g, "")
    .replace(/[；\n]/g, "");

  const assertVerbatimInOrder = (
    haystack: string,
    location: string,
    allowTimelineClauseSplits = false,
  ) => {
    let cursor = 0;
    for (const [index, dialogue] of expected.entries()) {
      const fragments = allowTimelineClauseSplits
        ? dialogue.text.match(/[^。！？!?]+(?:[。！？!?]+|$)/g)
            ?.map((fragment) => fragment.trim())
            .filter(Boolean) ?? [dialogue.text]
        : [dialogue.text];
      let found = cursor;
      for (const fragment of fragments) {
        found = haystack.indexOf(fragment, found);
        if (found < 0) break;
        found += fragment.length;
      }
      if (found < 0) {
        const preview = dialogue.text.length > 32
          ? `${dialogue.text.slice(0, 32)}…`
          : dialogue.text;
        throw new Error(
          `EP${expectedEpisode} 原剧本第${index + 1}句台词未在${location}逐字保留：${dialogue.label}：“${preview}”；Seedance 2.5 拆镜绝对禁止删、漏、合并、改写或调序原台词`,
        );
      }
      cursor = found;
    }
  };

  assertVerbatimInOrder(scriptText, "各 shot【剧本】");
  // One approved utterance may span adjacent physical grids. Remove only the
  // generated speaker wrappers, then require the complete original stream.
  assertVerbatimInOrder(timelineSpokenText, "30秒时间轴对白");
}

export function detectStoryboardBreakdownMode(
  sourceText: string,
): "15s" | "30s" {
  const normalized = sourceText.normalize("NFKC").replace(/\u00a0/g, " ");
  if (/【\s*30\s*秒\s*分秒运镜及切镜视频提示词\s*】/i.test(normalized)) {
    return "30s";
  }
  if (
    /seedance\s*2(?:\s*[.．]\s*|\s+)5/i.test(normalized) &&
    /30\s*(?:秒|s\b)/i.test(normalized)
  ) {
    return "30s";
  }
  return "15s";
}

export function storyboardReferenceKind(
  shot: Pick<StoryboardShot, "breakdownMode" | "sourceText" | "referenceKind">,
): StoryboardReferenceKind {
  if (shot.referenceKind) return shot.referenceKind;
  return shot.breakdownMode === "30s" ||
    detectStoryboardBreakdownMode(shot.sourceText) === "30s"
    ? "character_staging"
    : "eight_panel";
}

export function storyboardReferenceSpec(
  shot: Pick<StoryboardShot, "breakdownMode" | "sourceText" | "referenceKind">,
) {
  const kind = storyboardReferenceKind(shot);
  return kind === "character_staging"
    ? {
        kind,
        label: "角色站位参考图",
        fieldLabel: "角色站位参考图：",
        shortLabel: "角色站位图",
        fileSuffix: "staging-map",
        aspectRatio: "16:9",
        width: 1600,
        height: 900,
      } as const
    : kind === "white_model"
      ? {
          kind,
          label: "白膜故事板",
          fieldLabel: "白膜故事板：",
          shortLabel: "白膜故事板",
          fileSuffix: "white-model-board",
          aspectRatio: "16:9",
          width: 1600,
          height: 900,
        } as const
      : kind === "line_art"
        ? {
            kind,
            label: "线稿故事板",
            fieldLabel: "线稿故事板：",
            shortLabel: "线稿故事板",
            fileSuffix: "line-art-board",
            aspectRatio: "16:9",
            width: 1600,
            height: 900,
          } as const
        : {
        kind,
        label: "故事分镜参考图",
        fieldLabel: "故事分镜参考图：",
        shortLabel: "八宫格",
        fileSuffix: "8panel",
        aspectRatio: "9:8",
        width: 1440,
        height: 1280,
      } as const;
}

function unique(values: string[]) {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.replace(/\s+/g, "").toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function entityList(value: string) {
  return unique(
    value
      .split(/[、,，;；\n]+|\s{2,}/)
      .map((item) =>
        item
          .replace(/^[\-*•\d.、\s]+/, "")
          .replace(/\s*[（(][^）)]*(?:备注|不出镜)[^）)]*[）)]\s*$/, "")
          // Dialogue-delivery annotations describe how a canonical role is
          // heard; they must not create a second character asset.
          .replace(/\s*[（(]\s*(?:画外音?|旁白|广播音?|电话音|系统音|O\.?S\.?|V\.?O\.?)\s*[）)]\s*$/i, "")
          .trim(),
      )
      .filter(
        (item) => !NULL_ENTITIES.has(item.toLocaleLowerCase()),
      ),
  );
}

// These labels describe an audio source, not an on-camera performer.  Keep
// real characters such as “沈酥月（画外音）” canonicalized by entityList(),
// while preventing synthetic broadcast/system speakers from entering the
// character asset, wardrobe, staging, and storyboard pipelines.
const NON_VISUAL_VOICE_ENTITY = /^(?:(?:节目组|无人机)(?:广播|播报|通报)|系统(?:广播|播报|通报|提示音|警报|音)|现场广播|广播|播报|通报|旁白|画外音|O\.?S\.?|V\.?O\.?)$/i;

export function storyboardEntityIsNonVisualVoice(name: string) {
  return NON_VISUAL_VOICE_ENTITY.test(name.trim());
}

const KNOWN_ANIMAL_IDENTITIES: Record<string, string> = {
  小肥: "猎隼雏鸟",
  阿花: "小雪豹",
  阿珍: "猞猁",
  仙人掌: "白化驼鹿",
};
// Counted human groups can contain an animal cue as part of a person's role
// (for example “三名黑衣人” contains “鸟” across the adjacent characters
// “衣人” after normalization-sensitive matching). Resolve explicit human
// groups before the broad species cue so they are never queued twice as both
// character and animal assets.
const HUMAN_GROUP_CUE = /^(?:[一二两三四五六七八九十百\d]+名|多名|数名|一群)(?:黑衣人|白衣人|蒙面人|士兵|安保人员|医护人员|工作人员|参赛者|选手|男人|女人|老人|少年|少女|孩童)$/;
const ANIMAL_NAME_CUE = /鳄|豺|狼|犬|狗|猫|猞猁|豹|虎|狮|熊|鹿|驼|马|牛|羊|猪|兔|鼠|狐|猴|猿|鹰|隼|雕|鸟|鸡|鸭|鹅|蛇|蟒|龟|鱼|鲨|鲸|兽|宠物|动物/;

// Context inference must stay attached to the candidate entity itself.  The
// previous implementation searched a wide window on either side of a name;
// in a mixed cast that made `罗导：驯养动物…` turn 罗导 into an
// animal, and made human leads inherit a nearby wolf's claws or fur.  These
// cues are deliberately grammatical/behavioural rather than generic animal
// words, so another cast member cannot leak its kind across a sentence.
// Only anatomy, vocalisation and locomotion that are intrinsically animal
// may establish an unknown nickname's kind on their own.  Ordinary dramatic
// verbs such as 闻到、扑向、舔、蹭 and 驮 can all describe a human (EP018's
// “张煜闻到药香” used to classify the lead as an animal), so they must never
// be standalone evidence.
const ANIMAL_EXCLUSIVE_SELF_CUE =
  /(?:保持原稿所述动物姿态|四(?:爪|足)着地|四蹄|振翅|展翅|扑翅|炸毛|低吼|嚎叫|喵叫|鸣叫|鹿鸣|犬吠|爪尖|利爪|足爪|前爪|后爪|鸟喙|獠牙|螺旋角|用角顶|甩尾|扬蹄|爬行|蛇行|前蹄|后蹄)/;
const ANIMAL_AMBIGUOUS_ACTION_CUE =
  /(?:咬(?!牙)(?:掉|断|开|住|着)?|叼(?:起|着|住|走|掉|断|开)?|啄食|嗅|闻到|想扑|扑向|舔|蹭|驮)/;

function storyboardEntityHasScopedAnimalEvidence(
  name: string,
  sourceText: string,
) {
  if (!sourceText.trim()) return false;
  const escaped = escapeRegExp(name);
  const explicitIdentity = new RegExp(
    `(?:^|[\n。！？；，：])\\s*${escaped}\\s*(?:是|为|属于|原本是|其实是)\\s*(?:一|这|那)?(?:只|头|匹|条|羽|群)?[^\n。！？；，]{0,12}(?:${ANIMAL_NAME_CUE.source})`,
  );
  if (explicitIdentity.test(sourceText)) return true;

  // A newly named animal often first appears as "暂叫阿强" before later
  // shots use only the nickname.  Treat an explicit naming phrase as animal
  // evidence only when the same shot also names a species/known animal.
  const animalNamedHere = new RegExp(
    `(?:暂叫|先暂叫|取名(?:为)?|命名(?:为)?|改名(?:为)?|名叫)\\s*${escaped}(?:$|[\n。！？；，：])`,
  );
  if (
    animalNamedHere.test(sourceText) &&
    (Object.keys(KNOWN_ANIMAL_IDENTITIES).some((animal) => sourceText.includes(animal)) ||
      ANIMAL_NAME_CUE.test(sourceText))
  ) {
    return true;
  }

  const clauses = sourceText
    .split(/[\n。！？；，]+/)
    .map((clause) => clause.trim())
    .filter(Boolean);
  return clauses.some((clause, clauseIndex) => {
    if (!clause.includes(name)) return false;
    const afterName = clause.slice(clause.indexOf(name) + name.length);
    // Keep the cue close to the candidate and reject a second named subject
    // before it.  This permits "阿强立刻炸毛" and
    // "阿强的利爪", but not "张煜看向阿强，阿强炸毛".
    const scoped = afterName.slice(0, 80);
    const subjectPrefix = "^(?:的)?\\s*(?:立刻|随即|猛地|仍|又|已经|正在|开始|继续)?\\s*";
    const directExclusiveBehaviour = new RegExp(
      `${subjectPrefix}(?:${ANIMAL_EXCLUSIVE_SELF_CUE.source})`,
    );
    const directAmbiguousBehaviour = new RegExp(
      `${subjectPrefix}(?:${ANIMAL_AMBIGUOUS_ACTION_CUE.source})`,
    );
    const positionedAnimal = new RegExp(
      `^(?:在|位于)[^。！？；，\n]{0,64}(?:保持原稿所述动物姿态|四(?:爪|足)着地)`,
    );
    const nextClause = clauses[clauseIndex + 1] ?? "";
    const continuedExclusiveBehaviour = new RegExp(
      `^(?:它|其)?\\s*(?:立刻|随即|猛地|仍|又|已经|正在|开始|继续)?\\s*(?:${ANIMAL_EXCLUSIVE_SELF_CUE.source})`,
    );
    return directExclusiveBehaviour.test(scoped) ||
      positionedAnimal.test(scoped) ||
      (
        directAmbiguousBehaviour.test(scoped) &&
        (
          ANIMAL_EXCLUSIVE_SELF_CUE.test(scoped) ||
          continuedExclusiveBehaviour.test(nextClause)
        )
      );
  });
}

export function storyboardEntityIsAnimal(name: string, sourceText = "") {
  if (HUMAN_GROUP_CUE.test(name)) return false;
  if (KNOWN_ANIMAL_IDENTITIES[name]) return true;
  if (ANIMAL_NAME_CUE.test(name)) return true;
  return storyboardEntityHasScopedAnimalEvidence(name, sourceText);
}

// A generic animal description may be replaced by a proper name in the same
// story beat (for example “头鹿 → 大麟” or “雄猞猁 → 阿强”).  This is a
// rename of one identity, not a new asset.  Keep the predecessor deliberately
// conservative: named animals and groups must never be merged merely because
// they share a shot with a naming line.
const GENERIC_ANIMAL_DESCRIPTOR = /^(?:(?:这|那|一)?(?:只|头|匹|条|羽)?(?:受伤的?|成年|年幼|幼年|白化|野生|驯养|雄性?|雌性?|雄|雌)?)(?:湾鳄|鳄鱼|猞猁|雪豹|花豹|猎豹|老虎|虎|狮子|狮|棕熊|灰熊|黑熊|熊|麋鹿|驼鹿|梅花鹿|鹿|野马|马|野牛|牦牛|牛|山羊|羊|野猪|猪|野兔|兔|狐狸|狐|狼|犬|狗|猫|鹰|猎隼|隼|雕|鸟|蛇|蟒)(?:首领|头领|幼崽|雏鸟)?$/;

export function storyboardAnimalNamingLinks(
  previousName: string,
  namedName: string,
  sourceText: string,
) {
  const previous = previousName.trim();
  const named = namedName.trim();
  if (
    !previous || !named || previous === named ||
    previous.includes("群") || KNOWN_ANIMAL_IDENTITIES[previous] ||
    !GENERIC_ANIMAL_DESCRIPTOR.test(previous) ||
    !sourceText.includes(previous)
  ) {
    return false;
  }
  const escaped = escapeRegExp(named);
  const naming = new RegExp(
    `(?:那就|就|先|暂时|以后)?\\s*(?:叫|取名(?:为)?|命名(?:为)?|改名(?:为)?|名叫)\\s*[“\"']?${escaped}[”\"']?`,
  );
  const match = naming.exec(sourceText);
  if (!match) return false;
  const tail = sourceText.slice(match.index);
  const sentenceEnd = tail.search(/[。！？；\n]/);
  const sentence = tail.slice(0, sentenceEnd >= 0 ? sentenceEnd : tail.length);
  // “叫大麟吧，跟仙人掌……” explicitly distinguishes the compared
  // existing name from the newly named subject.
  if (sentence.slice(match[0].length).includes(previous)) return false;
  return true;
}

function animalSpeciesRule(name: string, context: string) {
  const known = KNOWN_ANIMAL_IDENTITIES[name];
  const species = known ?? ANIMAL_NAME_CUE.exec(name)?.[0] ?? "剧情明确的真实物种";
  return `物种硬锁：${name}是${species}。从关联剧情与参考图锁定真实物种/品种、年龄体型、性别（有证据时）、四肢/双翼、头脸、尾部、皮毛/鳞片/羽色斑纹、伤病和明确配件。保持真实动物解剖与运动结构；禁止真人脸、人类躯干、直立人形、人的发型、人的服装、拟人手脚或把名字理解成人类角色。${context.includes("拟人") ? "只有原文明确要求的拟人行为可表现，但物种外形仍不得变成人类。" : "不得拟人化。"}`;
}

function section(block: string, name: string) {
  const expression = new RegExp(
    `【${name}】\\s*([\\s\\S]*?)(?=【[^】]+】|$)`,
  );
  return expression.exec(block)?.[1]?.trim() ?? "";
}

function storyboardLighting(block: string) {
  const scriptStart = block.indexOf("【剧本】");
  const sceneLightStart = block.indexOf("【光影】");
  if (sceneLightStart >= 0 && (scriptStart < 0 || sceneLightStart < scriptStart)) {
    return section(block, "光影");
  }
  const timelineStart = block.indexOf("【30秒分秒运镜及切镜视频提示词】");
  const timeline = timelineStart >= 0 ? block.slice(timelineStart) : block;
  return /【光影】([\s\S]*?)(?=；?音效：|$)/.exec(timeline)?.[1]?.trim() ?? "";
}

const HIGH_TERRAIN_CUE =
  /高地|高处|坡顶|坡口|坡上|崖顶|崖上|台地|山脊|高台|上层地形|俯瞰|俯接/;
const LOW_TERRAIN_CUE =
  /低处|坡下|下坡|崖下|山脚|谷底|洼地|泥潭|湿地|深坑|沟底|下层地形/;
const VERTICAL_TERRAIN_CUE = new RegExp(
  `${HIGH_TERRAIN_CUE.source}|${LOW_TERRAIN_CUE.source}`,
);

/**
 * Pulls only explicit terrain-height evidence from the shot text. Requiring
 * both a high and a low terrain cue keeps ordinary object relationships such
 * as "碗在孔下方" from being mistaken for a two-level landscape.
 */
export function verticalTerrainTopologyEvidence(value: string) {
  const normalized = value.normalize("NFKC").replace(/\u00a0/g, " ");
  if (!HIGH_TERRAIN_CUE.test(normalized) || !LOW_TERRAIN_CUE.test(normalized)) {
    return "";
  }
  return unique(
    normalized
      .replace(/[。；]/g, "$&\n")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && VERTICAL_TERRAIN_CUE.test(line))
      .map((line) => line.replace(/^\d{2}:\d{2}(?:\.\d+)?\s*-\s*\d{2}:\d{2}(?:\.\d+)?\s*/, ""))
      .map((line) => line.length > 180 ? `${line.slice(0, 180)}…` : line),
  )
    .slice(0, 12)
    .join("；");
}

function fallbackCast(block: string) {
  const value = /^(?:人物|角色)\s*[：:]\s*(.+)$/m.exec(block)?.[1] ?? "";
  return unique(
    value
      .split(/[、,，;；\s]+/)
      .map((item) => item.trim())
      .filter(
        (item) => !NULL_ENTITIES.has(item.toLocaleLowerCase()),
      ),
  );
}

function sceneNames(title: string) {
  const withoutShot = title.replace(
    /^.*?\bshot\s*0*\d+\s*/i,
    "",
  );
  const value = withoutShot.replace(TIME_SUFFIX, "").trim();
  return unique(
    value
      .split(/\s+(?:转|转至|转到)\s+|→|->/)
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function namedSceneDescriptions(sourceText: string) {
  const body = section(sourceText, "场景描述");
  const matches = [...body.matchAll(/(?:^|\n)场景名称[：:]\s*([^\n]+)\s*\n([\s\S]*?)(?=(?:\n场景名称[：:])|$)/g)];
  return matches.map((match) => ({
    name: match[1].trim().replace(/^[“"]|[”"]$/g, ""),
    description: match[2].trim(),
  })).filter((item) => item.name && item.description);
}

function sceneNamesForSource(title: string, sourceText: string) {
  const described = namedSceneDescriptions(sourceText).map((item) => item.name);
  return described.length >= 2 ? unique(described) : sceneNames(title);
}

function sceneTransitionNames(sourceText: string) {
  return unique(
    [...sourceText.matchAll(/场景切\s*([^，,。；\n]+)\s*[，,]|(?:镜头切至|转场至|动作匹配切至|视线切至|遮挡切至|声音桥(?:转场)?至|快速甩摇转场至|硬切至|跳切至)场景[“"]([^”"\n]+)[”"]/g)]
      .map((match) => String(match[1] ?? match[2] ?? "").trim())
      .filter(Boolean),
  );
}

function shotStoryLoad(sourceText: string) {
  return estimateShotCapacity(sourceText);
}

export function compositeSceneTitle(title: string) {
  const withoutShot = title.replace(
    /^.*?\bshot\s*0*\d+\s*/i,
    "",
  );
  const value = withoutShot.replace(TIME_SUFFIX, "").trim();
  return /[\/／]/.test(value);
}

function sceneSpace(title: string): "interior" | "exterior" | "both" | null {
  const value = SCENE_SPACE_SUFFIX.exec(title)?.[1];
  return value === "内"
    ? "interior"
    : value === "外"
      ? "exterior"
      : value === "内外"
        ? "both"
        : null;
}

type SceneSpace = "interior" | "exterior" | "both" | null;

const INTERIOR_SCENE_CUE = /洞内|屋内|室内|房内|帐内|棚内|仓内|楼内|院内|店内|车内|内景/;
const EXTERIOR_SCENE_CUE = /洞外|屋外|室外|房外|帐外|棚外|仓外|楼外|院外|店外|车外|外景/;

function sceneSpaceFromEvidence(value: string): SceneSpace {
  const interior = INTERIOR_SCENE_CUE.test(value);
  const exterior = EXTERIOR_SCENE_CUE.test(value);
  if (interior && exterior) return "both";
  if (interior) return "interior";
  if (exterior) return "exterior";
  return null;
}

function sceneShowsInteriorExteriorTraversal(sourceText: string) {
  // Topology notes such as "门帘通向院外" describe what exists beyond
  // the frame; they do not prove that this shot actually shows both spaces.
  // Only story/timeline action with visible movement across the boundary may
  // request both render-side assets for one named location.
  const performedText = sourceText.replace(
    /【场景描述】[\s\S]*?(?=【出场人物】|【剧本】|【(?:15|30)秒分秒运镜及切镜视频提示词】|$)/u,
    "",
  );
  if (sceneSpaceFromEvidence(performedText) !== "both") return false;
  return /(?:从|由).{0,18}(?:洞内|屋内|室内|房内|帐内|棚内|仓内|楼内|院内|店内|车内|内部).{0,30}(?:走|跑|冲|踏|迈|穿|推门|移动|转场|切到|来到|出).{0,30}(?:洞外|屋外|室外|房外|帐外|棚外|仓外|楼外|院外|店外|车外|外部|外景)|(?:从|由).{0,18}(?:洞外|屋外|室外|房外|帐外|棚外|仓外|楼外|院外|店外|车外|外部).{0,30}(?:走|跑|冲|踏|迈|穿|推门|移动|转场|切到|来到|进).{0,30}(?:洞内|屋内|室内|房内|帐内|棚内|仓内|楼内|院内|店内|车内|内部)/u.test(performedText);
}

function sceneSpaceForName(
  title: string,
  sourceText: string,
  sceneName: string,
  sceneCount: number,
) {
  const declared = sceneSpace(title);
  const primaryScene = sceneNames(title).some(
    (name) => normalizedSceneName(name) === normalizedSceneName(sceneName),
  );
  const namedSide = sceneSpaceFromEvidence(sceneName);
  const namedDescription = namedSceneDescriptions(sourceText).find(
    (item) => normalizedSceneName(item.name) === normalizedSceneName(sceneName),
  )?.description;
  const descriptionEvidence =
    namedDescription ?? (sceneCount === 1 ? section(sourceText, "场景描述") : "");
  const evidenced = sceneSpaceFromEvidence(
    descriptionEvidence,
  );
  const traversesBoundary = sceneShowsInteriorExteriorTraversal(sourceText);

  // A name such as "石屋外" or "洞内" already identifies the requested
  // physical side. Nearby story text may mention the other side without showing it.
  if (namedSide) return namedSide;

  // A shot may name several physical locations. The title's 内/外 belongs
  // only to its primary location; a later "屋外" transition must never create
  // an exterior asset for an unrelated primary location such as a hospital room.
  if (primaryScene) {
    if ((evidenced === "both" || declared === "both") && traversesBoundary) return "both" as const;
    if (declared && declared !== "both") return declared;
    return evidenced === "both" ? null : evidenced;
  }
  if (evidenced === "both") return traversesBoundary ? "both" : null;
  if (evidenced) return evidenced;
  return sceneCount === 1 && declared !== "both" ? declared : null;
}

export function parseStoryboardDocument(text: string): ParsedStoryboardShot[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  const matches = [...normalized.matchAll(SHOT_HEAD)];
  if (!matches.length) {
    throw new Error(
      "没有找到 shot 标题；示例：场景21-1 shot 01 木屋前 夜/外",
    );
  }
  const blockStart = (match: RegExpMatchArray) => {
    const titleStart = match.index ?? 0;
    const headerStart = normalized.lastIndexOf(SHOT_BREAKDOWN_FIXED_HEADER, titleStart);
    return headerStart >= 0 && !normalized.slice(headerStart + SHOT_BREAKDOWN_FIXED_HEADER.length, titleStart).trim()
        ? headerStart
        : titleStart;
  };
  const parsed = matches.map((match, index) => {
    const start = blockStart(match);
    const end =
      index + 1 < matches.length
        ? blockStart(matches[index + 1])
        : normalized.length;
    const sourceText = normalized.slice(start, end).trim();
    const title = match.groups?.title?.trim() ?? match[0].trim();
    const shotNumber = Number(match.groups?.shot);
    const listedCharacters = entityList(
      section(sourceText, "出场人物"),
    );
    const cast = (listedCharacters.length ? listedCharacters : fallbackCast(sourceText))
      .filter((name) => !storyboardEntityIsNonVisualVoice(name));
    const scenes = sceneNamesForSource(title, sourceText);
    const sceneSpaces = new Map(
      scenes.map((name) => [
        name,
        sceneSpaceForName(title, sourceText, name, scenes.length),
      ]),
    );
    return {
      shotNumber,
      title,
      sourceText,
      characters: cast.filter((name) => !storyboardEntityIsAnimal(name, sourceText)),
      animals: cast.filter((name) => storyboardEntityIsAnimal(name, sourceText)),
      scenes,
      sceneSpaces,
      props: entityList(section(sourceText, "出场道具")),
    };
  });
  const spacesByScene = new Map<string, Set<string>>();
  for (const shot of parsed) {
    for (const name of shot.scenes) {
      const spaces = spacesByScene.get(name) ?? new Set<string>();
      const space = shot.sceneSpaces.get(name);
      if (space === "both") {
        spaces.add("interior");
        spaces.add("exterior");
      } else if (space) {
        spaces.add(space);
      }
      spacesByScene.set(name, spaces);
    }
  }
  // Entity kind is an episode-level identity, not a per-shot mood.  If one
  // shot contains explicit animal evidence for a nickname, every occurrence
  // of that nickname in the imported episode must use the same animal slot.
  // This also makes a future parser regression fail visibly instead of
  // silently creating one human card and one animal card for the same name.
  const episodeAnimalNames = new Set(
    parsed.flatMap((shot) => shot.animals),
  );
  return parsed.map(({ sceneSpaces, ...shot }) => ({
    ...shot,
    characters: shot.characters.filter((name) => !episodeAnimalNames.has(name)),
    animals: unique([
      ...shot.animals,
      ...shot.characters.filter((name) => episodeAnimalNames.has(name)),
    ]),
    scenes: shot.scenes.flatMap((name) => {
      const space = sceneSpaces.get(name);
      const spaces = spacesByScene.get(name);
      const needsSplit =
        space === "both" ||
        (spaces?.has("interior") && spaces.has("exterior"));
      // Multiple named locations in one shot are already distinct physical
      // assets. Do not turn a simple cut from an indoor named scene to a
      // different outdoor named scene into synthetic `·内部/·外部`
      // variants for both names. Split only when the same named location is
      // actually shown on both sides in the imported episode.
      if (!needsSplit) return [name];
      if (space === "both") return [`${name}·外部`, `${name}·内部`];
      if (!space) return [name];
      return [`${name}·${space === "interior" ? "内部" : "外部"}`];
    }),
  }));
}

export function validateShotBreakdownDocument(
  text: string,
  expectedEpisode: number,
  expectedShotCount = 6,
  secondsPerShot: 15 | 30 = 15,
  shotCountPolicy: StoryboardShotCountPolicy | "exactly-6-per-episode" = "adaptive",
  enforceLegacyHeuristics = true,
) {
  const shots = parseStoryboardDocument(text);
  const repeatedActionClauses = new Map<string, number>();
  const repeatedActionFragments = new Map<string, number>();
  let episodeConsecutiveSilentSeconds = 0;
  if (shots.length !== expectedShotCount) {
    throw new Error(`EP${expectedEpisode} 拆镜必须包含 ${expectedShotCount} 个 shot`);
  }
  if (secondsPerShot === 30 && enforceLegacyHeuristics) {
    const loads = shots.map((shot) => shotStoryLoad(shot.sourceText));
    const totalEstimatedSeconds = loads.reduce((sum, load) => sum + load.estimatedSeconds, 0);
    const baselineShots = Math.max(1, Math.ceil(totalEstimatedSeconds / 30));
    if (shots.length > baselineShots + 1) {
      throw new Error(
        `EP${expectedEpisode} 全集粗估约${totalEstimatedSeconds.toFixed(1)}秒有效容量，基准约${baselineShots}条、复杂动作弹性最多约${baselineShots + 1}条；当前${shots.length}条属于明显过拆，必须跨原分场/旧shot重新装箱`,
      );
    }
    for (let index = 0; index < shots.length - 1; index += 1) {
      if (loads[index].estimatedSeconds < 18) {
        throw new Error(
          `EP${expectedEpisode} shot ${shots[index].shotNumber} 粗估仅约${loads[index].estimatedSeconds.toFixed(1)}秒有效容量，非末条严重低载；必须移动边界并继续装入后续剧情，换场不构成停止装箱的理由`,
        );
      }
      const combined = loads[index].estimatedSeconds + loads[index + 1].estimatedSeconds;
      if (combined <= 30) {
        throw new Error(
          `EP${expectedEpisode} shot ${shots[index].shotNumber} 与 ${shots[index + 1].shotNumber} 粗估合计仅约${combined.toFixed(1)}秒，可在一条30秒内完成；必须合并，换场时使用“场景切地点名，景别，运镜。”`,
        );
      }
    }
  }
  const required = [
    "【场景描述】", "【出场人物】", "【出场道具】", "【人物位置】",
    "故事分镜参考图：", "【画面视觉基调】",
    "【当前段情绪主色】", "【剧本】",
    `【${secondsPerShot}秒分秒运镜及切镜视频提示词】`,
  ];
  if (secondsPerShot === 15) required.splice(6, 0, "【光影】");
  for (const [index, shot] of shots.entries()) {
    const isVariableFinalShot = secondsPerShot === 30 && index === shots.length - 1 && (
      shotCountPolicy === "adaptive" ||
      (shotCountPolicy === "fixed-2-dialogue-gated-third" && shots.length === 3) ||
      (shotCountPolicy === "fixed-3-4-dialogue-gated-fifth" && shots.length === 5)
    );
    if (shot.shotNumber !== index + 1) {
      throw new Error(`EP${expectedEpisode} shot 编号必须从 01 连续到 ${String(expectedShotCount).padStart(2, "0")}`);
    }
    if (!new RegExp(`场景${expectedEpisode}-\\d+\\s+shot\\s*0*${shot.shotNumber}\\b`, "i").test(shot.title)) {
      throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 场景标题集数不一致`);
    }
    if (compositeSceneTitle(shot.title)) {
      throw new Error(
        `EP${expectedEpisode} shot ${shot.shotNumber} 场景标题不能用斜杠合并不同物理地点；标题只写开场地点，后续换场在场景描述和对应3秒格中点名`,
      );
    }
    if (!shot.sourceText.startsWith(`${SHOT_BREAKDOWN_FIXED_HEADER}\n`)) {
      throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 缺少技能规定的固定抬头`);
    }
    if (secondsPerShot === 30) {
      const graphicActionPattern = /鲜血|血液|血水|喷血|血泊|内脏|血肉模糊|骨头外露|断肢|开膛|斩首|(?:贯入|刺入|扎进|插进|捅进|穿透|贯穿|嵌进)[^，。；\n]{0,18}(?:腹|胸|背|颈|喉|眼|头|身体|皮肉|躯干|上颚|下颚|四肢|手臂|腿)|(?:废|刺|扎|插|捅|剜)[^，。；\n]{0,10}(?:眼睛|眼球|眼眶|咽喉|喉咙|脖颈)|伤口特写|身体撕裂|骨骼摩擦|皮肉撕裂/;
      const timelineStart = shot.sourceText.indexOf("【30秒分秒运镜及切镜视频提示词】");
      const platformPrompt = timelineStart >= 0 ? shot.sourceText.slice(timelineStart) : shot.sourceText;
      if (graphicActionPattern.test(platformPrompt)) {
        throw new Error(
          `EP${expectedEpisode} shot ${shot.shotNumber} 的平台安全版动作提示含血液、身体穿刺、脆弱部位攻击或猎奇伤害；请改为闪避、格挡、偏转、封路、失衡、缴械、武器/地面接触与环境反馈`,
        );
      }
      const scriptStart = shot.sourceText.indexOf("【剧本】");
      const preScript = scriptStart >= 0 ? shot.sourceText.slice(0, scriptStart) : shot.sourceText;
      if (preScript.includes("【光影】")) {
        throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 必须删除【剧本】前的独立【光影】模块`);
      }
      if (section(shot.sourceText, "画面视觉基调") !== SHOT_BREAKDOWN_FIXED_VISUAL_TONE) {
        throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【画面视觉基调】必须逐字使用固定正文`);
      }
      const describedScenes = namedSceneDescriptions(shot.sourceText);
      const transitionScenes = sceneTransitionNames(shot.sourceText);
      if (describedScenes.length >= 2) {
        const describedNames = describedScenes.map((item) => item.name);
        if (new Set(describedNames).size !== describedNames.length) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【场景描述】存在重复场景名称`);
        }
        const openingScene = sceneNames(shot.title)[0];
        if (openingScene && describedNames[0] !== openingScene) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的标题必须写开场场景，且与第一段场景名称一致`);
        }
        if (!transitionScenes.length) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 含多个场景描述段，换场区间必须点名目标场景`);
        }
        const missingTransitions = describedNames.slice(1).filter((name) => !transitionScenes.includes(name));
        if (missingTransitions.length) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的换场区间未点名场景：${missingTransitions.join("、")}`);
        }
      } else if (transitionScenes.length) {
        throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的时间轴发生场景切换，【场景描述】必须按场景名称逐场分段`);
      }
      const positionStart = shot.sourceText.indexOf("【人物位置】") + "【人物位置】".length;
      const positionEnd = shot.sourceText.indexOf("故事分镜参考图：", positionStart);
      const positionText = positionEnd > positionStart
        ? shot.sourceText.slice(positionStart, positionEnd)
        : "";
      const positionFields = ["画面前景：", "画面中景：", "画面后景："];
      const positionLines = positionText.split("\n").map((line) => line.trim()).filter(Boolean);
      const positionFieldIndexes = positionFields.map((field) =>
        positionLines.findIndex((line) => line.startsWith(field) && line.slice(field.length).trim().length > 0),
      );
      if (
        positionFieldIndexes.some((position) => position < 0) ||
        positionFieldIndexes.some((position, index) => index > 0 && position < positionFieldIndexes[index - 1])
      ) {
        throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【人物位置】必须固定填写画面前景、画面中景、画面后景`);
      }
      if (/持物手与移动方向清晰|移动方向清晰|持物手清晰|人物关系清晰|人物关系明确|站位明确|站位清楚|保持连续性|延续上一条|承接上一条|当前动作目标|当前动作落点|当前对象|镜头外的对象/.test(positionText)) {
        throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【人物位置】禁止不可视觉生成的总结语；请只写具体站位、视线目标、持物和姿态`);
      }
    }
    if (shot.sourceText.includes("@")) throw new Error(`EP${expectedEpisode} 拆镜正文禁止出现 @ 或素材映射`);
    for (const marker of required) {
      if (!shot.sourceText.includes(marker)) throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 缺少 ${marker}`);
    }
    if (!/故事分镜参考图：\s*(?:\n|$)/.test(shot.sourceText)) {
      throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的故事分镜参考图标签必须留空`);
    }
    const ranges = [...shot.sourceText.matchAll(
      /(?:^|\n)(\d{2}):(\d{2}(?:\.\d+)?)-(\d{2}):(\d{2}(?:\.\d+)?)/g,
    )].map((range) => ({
      start: Number(range[1]) * 60 + Number(range[2]),
      end: Number(range[3]) * 60 + Number(range[4]),
    }));
    const lastEnd = ranges.at(-1)?.end ?? 0;
    const expectedIntervals = secondsPerShot === 30 ? Math.ceil(lastEnd / 3) : null;
    const minimumIntervals = secondsPerShot === 30 ? (expectedIntervals ?? 0) : 4;
    const maximumIntervals = secondsPerShot === 30 ? (expectedIntervals ?? 0) : 6;
    if (
      ranges.length < minimumIntervals ||
      ranges.length > maximumIntervals ||
      ranges[0]?.start !== 0 ||
      (isVariableFinalShot
        ? (ranges.at(-1)?.end ?? 0) > secondsPerShot
        : ranges.at(-1)?.end !== secondsPerShot)
    ) {
      throw new Error(
        `EP${expectedEpisode} shot ${shot.shotNumber} 必须用连续时间码从 00:00 ${isVariableFinalShot ? `覆盖至剧情实际结束且不超过00:${secondsPerShot}` : `覆盖到00:${secondsPerShot}`}`,
      );
    }
    if (ranges.some((range, rangeIndex) =>
      range.end <= range.start ||
      (secondsPerShot === 30 && (!Number.isInteger(range.start) || !Number.isInteger(range.end))) ||
      (secondsPerShot === 30 && (
        rangeIndex === ranges.length - 1 && isVariableFinalShot
          ? range.end - range.start > 3
          : range.end - range.start !== 3
      )) ||
      (rangeIndex > 0 && range.start !== ranges[rangeIndex - 1].end)
    )) {
      throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的30秒时间码必须使用整数秒边界、首尾连续并严格每3秒切镜；仅整集末条最后余量可不足3秒`);
    }
    if (secondsPerShot === 30) {
      const storyLoad = shotStoryLoad(shot.sourceText);
      if (enforceLegacyHeuristics && lastEnd >= 27 && storyLoad.estimatedSeconds < 18) {
        throw new Error(
          `EP${expectedEpisode} shot ${shot.shotNumber} 时间轴接近30秒，但【剧本】粗估仅约${storyLoad.estimatedSeconds.toFixed(1)}秒有效容量；禁止用空镜、凝视、慢推、重复反应或可并行动作假撑满`,
        );
      }
      const timeFields = ["【构图】", "【镜头状态】", "【人物动作】", "对白：", "【光影】", "音效："];
      const compositionFields = ["前景：", "主体（位置）：", "背景："];
      const lightFields = ["环境光：", "主光：", "辅光：", "轮廓光：", "顶光："];
      const timeline = shot.sourceText.slice(
        shot.sourceText.indexOf("【30秒分秒运镜及切镜视频提示词】") + "【30秒分秒运镜及切镜视频提示词】".length,
      );
      const timelineRows = timeline.split("\n").filter((line) => /^\d{2}:\d{2}/.test(line));
      const reverseBackgrounds = new Map<number, string>();
      let physicalShotIndex = 0;
      for (const [rowIndex, row] of timelineRows.entries()) {
        if (rowIndex > 0) physicalShotIndex += 1;
        const positions = timeFields.map((field) => row.indexOf(field));
        if (positions.some((position) => position < 0) || positions.some((position, fieldIndex) => fieldIndex > 0 && position < positions[fieldIndex - 1])) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的30秒时间码字段缺失或顺序错误`);
        }
        const compositionStart = row.indexOf("【构图】") + "【构图】".length;
        const opening = row
          .slice(0, row.indexOf("【构图】"))
          .replace(/^\d{2}:\d{2}(?:\.\d+)?-\d{2}:\d{2}(?:\.\d+)?\s*/, "")
          .trim();
        const cameraOpening = opening.replace(/^场景切\s*[^，,。；\n]+\s*[，,]\s*/, "");
        if (
          !/(?:大特写|大全景|远景|全景|中全景|中景|中近景|近景|特写)/.test(cameraOpening) ||
          !/(?:固定|推近|推进|前推|前移|上移|下移|慢推|缓推|快速推|推镜|拉远|后拉|横摇|左摇|右摇|上摇|下摇|摇镜|横移|侧移|左移|右移|升镜|降镜|升降|弧移|环绕|跟拍|跟移|手持|主观|变焦)/.test(cameraOpening) ||
          /镜头切|视线切|动作匹配|遮挡切|声音桥|甩镜|硬切|跳切|切入|转场|\d{2,3}\s*mm/i.test(cameraOpening)
        ) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的每个3秒格在时间码后只允许“景别＋主要运镜”；换场格可在最前写“场景切地点名，”`);
        }
        const cameraStart = row.indexOf("【镜头状态】", compositionStart);
        const composition = row.slice(compositionStart, cameraStart);
        const compositionPositions = compositionFields.map((field) => composition.indexOf(field));
        if (
          cameraStart < compositionStart ||
          compositionPositions.some((position) => position < 0) ||
          compositionPositions.some((position, fieldIndex) => fieldIndex > 0 && position < compositionPositions[fieldIndex - 1])
        ) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【构图】必须依次填写前景、主体（位置）、背景`);
        }
        const compositionValues = compositionFields.map((field, fieldIndex) => {
          const valueStart = compositionPositions[fieldIndex] + field.length;
          const valueEnd = fieldIndex + 1 < compositionFields.length ? compositionPositions[fieldIndex + 1] : composition.length;
          return composition.slice(valueStart, valueEnd).replace(/[；;。\s]+$/g, "").trim();
        });
        if (!compositionValues[1] || !compositionValues[2]) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【构图】主体与背景不得为空；前景没有有效内容时保留空字段`);
        }
        if (compositionValues[0] === "无") {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 无有效前景时请留空为“前景：；”，不要写“无”`);
        }
        if (compositionValues[2] === "无" || compositionValues[2].includes("虚化的当前场景色块")) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的背景必须结合剧情写具体可见内容；可以虚化，但必须点明具体对象`);
        }
        if (/构图方式：|第一视觉重心：/.test(composition)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【构图】禁止输出构图方式或第一视觉重心；请改写为具体人物、道具和场景位置`);
        }
        if (/视线(?:看向|望向|落向|锁向)(?:当前动作目标|当前目标|当前动作落点|当前对象|镜头外的对象)/.test(composition)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【构图】视线目标必须点名具体人物、道具或画外方向，禁止使用“当前目标/当前对象”等占位词`);
        }
        const actionStart = row.indexOf("【人物动作】", cameraStart);
        const camera = actionStart > cameraStart
          ? row.slice(cameraStart + "【镜头状态】".length, actionStart)
          : "";
        if (/基态：|视点与机位：|焦段与景深：|运动：|停止画格：|焦点：|观众侧关系视点|当前交互区|当前动作接触点|显出当前目标|最终落在结果|保留人物关系/.test(camera)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【镜头状态】禁止六项摄影分析模板与用途废话；只写具体毫米焦段、景别、必要角度和运镜`);
        }
        if (!/(?<!\d)\d{2,3}\s*mm\s*镜头/i.test(camera) || !/(?:大全景|全景|中全景|中景|中近景|近景|特写)/.test(camera) || !/(?:固定|推近|推进|前推|前移|上移|下移|拉远|后拉|横摇|左摇|右摇|摇镜|横移|侧移|左移|右移|升镜|降镜|升降|弧移|环绕|跟拍|跟移|手持|主观|变焦)/.test(camera)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【镜头状态】必须直接写清具体毫米焦段、景别及固定/推拉摇移跟等实际运镜`);
        }
        if (/跟随人物|跟随两人|沿潮线|沿地面|贴着地面|动作触发|停在|最终落在/.test(camera)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【镜头状态】只写简短运镜，不写人物、环境路径、触发或落点`);
        }
        const dialogueStart = row.indexOf("对白：", actionStart);
        const action = actionStart >= 0 && dialogueStart > actionStart
          ? row.slice(actionStart + "【人物动作】".length, dialogueStart)
          : "";
        const lightStartForDialogue = row.indexOf("【光影】", dialogueStart);
        const dialogue = dialogueStart >= 0 && lightStartForDialogue > dialogueStart
          ? row.slice(dialogueStart + "对白：".length, lightStartForDialogue).replace(/[；;。\s]/g, "")
          : "";
        const hasSpokenDialogue = Boolean(dialogue) && !/^(?:无|无对白|无台词|没有|—|-)$/.test(dialogue);
        const rowDuration = ranges[rowIndex]?.end - ranges[rowIndex]?.start;
        episodeConsecutiveSilentSeconds = hasSpokenDialogue
          ? 0
          : episodeConsecutiveSilentSeconds + (Number.isFinite(rowDuration) ? rowDuration : 0);
        if (episodeConsecutiveSilentSeconds > 10) {
          throw new Error(
            `EP${expectedEpisode} shot ${shot.shotNumber} 连续无台词达到 ${episodeConsecutiveSilentSeconds} 秒；用户合同禁止任何连续无台词时段超过10秒，动作戏也不例外`,
          );
        }
        for (const clause of action.split(/[；;。]+/).map((item) => item.trim()).filter((item) => item.length >= 16)) {
          repeatedActionClauses.set(clause, (repeatedActionClauses.get(clause) ?? 0) + 1);
        }
        const normalizedAction = action.replace(/\s+/g, "");
        const fragmentsInRow = new Set<string>();
        for (let offset = 0; offset <= normalizedAction.length - 24; offset += 1) {
          fragmentsInRow.add(normalizedAction.slice(offset, offset + 24));
        }
        for (const fragment of fragmentsInRow) {
          repeatedActionFragments.set(fragment, (repeatedActionFragments.get(fragment) ?? 0) + 1);
        }
        if (/神情复杂|表情复杂|表情凝重|神色凝重|目光坚定|眼神坚定|十分生气|非常生气|十分害怕|非常害怕/.test(action)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【人物动作】禁止抽象表情标签；请写当前景别可见的眉眼、嘴部、头肩、手部或重心变化`);
        }
        if (/保持剧本规定的身体任务|稳定呼吸与肩线|逐字对应台词|句末闭口|视线落回当前对象|先把目光落向当前刺激|眉间与下颌随判断收紧|手部动作紧接台词目标|在同框中先出现可见反应|再完成原文规定的直接动作|说话者保持自然口型|听者的视线与手部任务随信息落点改变|镜头外的对象|保持原稿规定姿态|以停手或停步读取变化|以一步内的重心调整接住这一结果|手部从身体近侧移到画面中央的既定接触位置|再让重心朝自身前方压稳|视线从画面侧方证据移到|目光先落向具体声源再回到/.test(action)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【人物动作】禁止通用表演套话；请写剧情刺激引发的具体肢体动作和表情神态`);
        }
        const visibleHumanAction = shot.characters.some((name) => action.includes(name));
        const expressionOrPerformanceCue = /眉|眼|目光|视线|嘴|唇|下颌|鼻翼|面部|脸|头|肩|手指|重心|呼吸|吞咽|喉结|后仰|前倾|低头|抬眼/.test(action);
        const expressionExemptFraming = /大全景|全景|远景|背影|背面|后脑/.test(`${composition}${camera}`);
        if (enforceLegacyHeuristics && visibleHumanAction && !expressionOrPerformanceCue && !expressionExemptFraming) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【人物动作】写了可见人物行为，却缺少与当前剧情刺激相连的表情、视线、头肩、手指、呼吸或重心反应`);
        }
        if (enforceLegacyHeuristics && /过肩|身后拍向/.test(row) && !/镜头从[^，；。]{1,20}身后拍向/.test(composition)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的过肩/背后机位必须写镜头从谁身后拍向谁`);
        }
        if (enforceLegacyHeuristics && /(?:递|交给|接住|放到|移到|走到|退到|跑到|卷起|吸入|伸出|推|拉|扔|抛|飞|流向|掠向|转向|抬起(?:左手|右手|手臂|刀|剑|碗|头|脚|腿)|(?:左手|右手|手臂|刀|剑|碗|头|脚|腿)[^，；。]{0,8}(?:抬起|落下))/.test(action) && !/(?:从|由|自)[^；。]{1,60}(?:到|至|向)|(?:递向|移到|走到|退到|跑到|卷向|吸入|流向|掠向|抬到|落到|伸向|推向|拉向|扔向|抛向|飞向|转向)/.test(action)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的人物、道具或特效位移必须写明确起点与终点`);
        }
        const compositionBoilerplate = /无实物遮挡|开放前层|让出人物动作|让出动作路径|持物与受力路径|未出场对象保持画外|既有地面、入口和行动纵深/;
        if (compositionBoilerplate.test(composition)) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【构图】禁止解释型套话；无有效前景时保留空字段“前景：；”`);
        }
        if (/(?:占画比例|画面占比|占(?:据)?(?:画面|画幅|画框)(?:约|近|大约)?\s*(?:百分之|\d)|\d+(?:\.\d+)?\s*[%％])/.test(compositionValues[1])) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的主体（位置）不得写占画比例或百分比`);
        }
        if (/正打|反打|过肩|肩背|脏框/.test(row) && !reverseBackgrounds.has(physicalShotIndex)) {
          reverseBackgrounds.set(physicalShotIndex, compositionValues[2].replace(/[\s，,；;。]/g, ""));
        }
        const lightStart = row.indexOf("【光影】") + "【光影】".length;
        const soundStart = row.indexOf("音效：", lightStart);
        const light = row.slice(lightStart, soundStart);
        const lightPositions = lightFields.map((field) => light.indexOf(field));
        if (
          soundStart < lightStart ||
          lightPositions.some((position) => position < 0) ||
          lightPositions.some((position, fieldIndex) => fieldIndex > 0 && position < lightPositions[fieldIndex - 1])
        ) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【光影】必须依次填写环境光、主光、辅光、轮廓光、顶光`);
        }
        const lightValues = lightFields.map((field, fieldIndex) => {
          const valueStart = lightPositions[fieldIndex] + field.length;
          const valueEnd = fieldIndex + 1 < lightFields.length ? lightPositions[fieldIndex + 1] : light.length;
          return light.slice(valueStart, valueEnd);
        });
        for (const [fieldIndex, field] of lightFields.entries()) {
          if (!lightValues[fieldIndex].replace(/[；;。\s]/g, "")) {
            throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的【光影】字段不得为空：${field}`);
          }
        }
        if (!/(?:主色调|色值|#[0-9A-Fa-f]{6}|暖金|冷青|暖黄|冷蓝|青灰|琥珀|银蓝)/.test(lightValues[0])) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的环境光必须写局部主色调或色值`);
        }
        if (enforceLegacyHeuristics && !/阴影|暗部|明暗交界|低反差|高反差/.test(lightValues[0])) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的环境光必须写阴影状态`);
        }
        if (!/气氛特效[：:][^；;。]+/.test(lightValues[0])) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的环境光必须写可见的气氛特效关键词`);
        }
        if (!/无独立轮廓光/.test(lightValues[3]) && !/发丝光/.test(lightValues[3])) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的轮廓光必须同时写明发丝光；若无人物则明确写“无独立轮廓光”`);
        }
        if (enforceLegacyHeuristics && shot.characters.length && !shot.characters.some((name) => lightValues[1].includes(name))) {
          throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的主光：必须点名目标角色`);
        }
        // 构图中的人物可能只是虚化背景、监控屏内容或动作参照，不能据此
        // 强迫每一种光位反复点名角色。保留五项光位、环境色与阴影校验即可。
      }
      if (timeline.includes("反打") && reverseBackgrounds.size >= 2 && new Set(reverseBackgrounds.values()).size === 1) {
        throw new Error(`EP${expectedEpisode} shot ${shot.shotNumber} 的正反打不能复制完全相同的背景；必须分别写两名人物各自身后的不同空间面`);
      }
    }
  }
  if (secondsPerShot === 30) {
    const copiedClause = [...repeatedActionClauses.entries()].find(([, count]) => count >= 3)?.[0];
    if (copiedClause) {
      throw new Error(
        `EP${expectedEpisode} 的【人物动作】跨区间重复同一长句，疑似批量套用表演模板：“${copiedClause.slice(0, 48)}”；请逐拍改写为当前剧情刺激、可见反应与明确动作结果`,
      );
    }
    const copiedFragment = [...repeatedActionFragments.entries()].find(([, count]) => count >= 3)?.[0];
    if (copiedFragment) {
      throw new Error(
        `EP${expectedEpisode} 的【人物动作】跨区间重复同一长片段，疑似用变量替换角色名规避模板校验：“${copiedFragment}”；请逐拍重写为当前剧情独有的刺激、反应、动作路径与结果`,
      );
    }
  }
  return shots;
}

function safeName(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, "_")
    .replace(/-+/g, "-")
    .slice(0, 80);
}

export function importStoryboardAsset(
  project: Project,
  episodeNumber: number,
  kind: StoryboardAssetKind,
  entityName: string,
  source: string,
  scope?: Pick<StoryboardAssetSlot, "scopeKind" | "scopeCode" | "projectAssetVariantId" | "assetClass" | "assetProfile">,
) {
  if (!existsSync(source)) throw new Error(`找不到参考图：${source}`);
  ensureProjectFolders(project, episodeNumber);
  const wardrobeCharacter = scope?.assetClass === "individual" && scope.projectAssetVariantId &&
    scope.assetProfile?.variantType === "look" && typeof scope.assetProfile.canonicalName === "string"
    ? scope.assetProfile.canonicalName
    : null;
  const directory = wardrobeCharacter
    ? wardrobeCharacterDirectory(project, wardrobeCharacter)
    : join(storyboardScopeDirectory(project, episodeNumber, scope), "assets", `${kind}s`);
  mkdirSync(directory, { recursive: true });
  const extension = extname(source).toLocaleLowerCase() || ".png";
  const wardrobeLabel = wardrobeCharacter
    ? entityName.split("·").at(-1)?.trim() ||
      (typeof scope?.assetProfile?.variantLabel === "string" ? scope.assetProfile.variantLabel : null)
    : null;
  const destination = join(
    directory,
    wardrobeLabel ? `${safeFileSegment(wardrobeLabel)}${extension}` : `${safeName(entityName)}_reference${extension}`,
  );
  if (resolve(source) !== resolve(destination)) {
    copyFileSync(source, destination);
  }
  return destination;
}

export function episodeStoryboardDirectory(
  project: Project,
  episodeNumber: number,
  scope?: Pick<StoryboardShot, "scopeKind" | "scopeCode">,
) {
  ensureProjectFolders(project, episodeNumber);
  const directory = join(storyboardScopeDirectory(project, episodeNumber, scope), "storyboards");
  mkdirSync(join(directory, "prompts"), { recursive: true });
  mkdirSync(join(directory, "jobs"), { recursive: true });
  return directory;
}

export function storyboardScopeDirectory(
  project: Project,
  episodeNumber: number,
  scope?: Pick<StoryboardShot, "scopeKind" | "scopeCode">,
) {
  const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
  const episodeRoot = join(project.rootPath, episode);
  if (scope?.scopeKind === "remake") {
    const directory = join(episodeRoot, "remakes", scope.scopeCode);
    mkdirSync(directory, { recursive: true });
    return directory;
  }
  return episodeRoot;
}

function kindLabel(kind: StoryboardAssetKind) {
  return kind === "character" ? "人物" : kind === "animal" ? "动物" : kind === "scene" ? "场景" : "道具";
}

function characterOrderForShot(shot: StoryboardShot) {
  const listed = entityList(section(shot.sourceText, "出场人物"));
  return (listed.length ? listed : fallbackCast(shot.sourceText))
    .filter((name) => !storyboardEntityIsNonVisualVoice(name));
}

function nonVisualVoiceEntitiesForShot(shot: StoryboardShot) {
  return entityList(section(shot.sourceText, "出场人物"))
    .filter(storyboardEntityIsNonVisualVoice);
}

function stagingPositionLedger(shot: StoryboardShot, audioOnlyNames: string[]) {
  const raw = section(shot.sourceText, "人物位置");
  if (!raw) {
    return "按当前 shot 开场构图建立人物左右、前后、高低、朝向、视线和相互距离。";
  }
  if (!audioOnlyNames.length) return raw;
  const visualClauses = raw
    .split(/[；;\n]+/)
    .map((clause) => clause.trim())
    .filter((clause) => clause && !audioOnlyNames.some((name) => clause.includes(name)));
  return visualClauses.join("；") ||
    "忽略原稿中把仅声音实体写成真人站位的错误描述；只按实际可见角色建立空间关系。";
}

const BACKGROUND_ONLY_CUE =
  /藏在|躲在|隐蔽|后景|远处|树丛|只露|仅露|轮廓|未出现|不出镜|暂时未出现|观察|埋伏|暗处/;

function escapeExpression(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isCharacterListLine(line: string, characterNames: string[]) {
  let residue = line
    .replace(/^(?:【?出场人物】?|人物|角色)\s*[：:]?\s*/, "")
    .trim();
  for (const name of [...characterNames].sort((a, b) => b.length - a.length)) {
    residue = residue.replace(
      new RegExp(escapeExpression(name), "g"),
      "",
    );
  }
  return !residue.replace(/[、,，;；\s]/g, "");
}

export function isBackgroundOnlyStoryboardCharacter(
  shot: StoryboardShot,
  characterName: string,
) {
  const characterNames = characterOrderForShot(shot);
  const narrativeLines = shot.sourceText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.includes(characterName) &&
        !isCharacterListLine(line, characterNames),
    );
  return (
    narrativeLines.length > 0 &&
    narrativeLines.every((line) => BACKGROUND_ONLY_CUE.test(line))
  );
}

export function orderStoryboardReferencesForShot(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
) {
  const characterOrder = new Map(
    characterOrderForShot(shot).map((name, index) => [name, index]),
  );
  const sceneOrder = new Map(
    sceneNamesForSource(shot.title, shot.sourceText).map((name, index) => [name, index]),
  );
  const propOrder = new Map(
    entityList(section(shot.sourceText, "出场道具")).map(
      (name, index) => [name, index],
    ),
  );
  return references
    .map((reference, originalIndex) => ({
      reference,
      originalIndex,
      backgroundOnly:
        (reference.kind === "character" || reference.kind === "animal") &&
        isBackgroundOnlyStoryboardCharacter(shot, reference.entityName),
    }))
    .sort((left, right) => {
      const group = (item: typeof left) =>
        item.reference.kind === "character" || item.reference.kind === "animal"
          ? item.backgroundOnly
            ? 2
            : 0
          : item.reference.kind === "scene"
            ? 1
            : 3;
      const groupDifference = group(left) - group(right);
      if (groupDifference) return groupDifference;
      const order = (item: typeof left) => {
        const map =
          item.reference.kind === "character" || item.reference.kind === "animal"
            ? characterOrder
            : item.reference.kind === "scene"
              ? sceneOrder
              : propOrder;
        return map.get(item.reference.entityName) ?? Number.MAX_SAFE_INTEGER;
      };
      return order(left) - order(right) || left.originalIndex - right.originalIndex;
    })
    .map((item) => item.reference);
}

function normalizedSceneName(value: string) {
  return value
    .normalize("NFKC")
    .split("@")[0]
    .replace(/(?:·|[\s_\-/])?(?:正面|反面|背面|前视|后视)$/i, "")
    .replace(/海岸|海滩/g, "海边")
    .replace(/[\s·、，,：:（）()\-_/]/g, "")
    .replace(/(?:内部){2,}$/g, "内部")
    .replace(/(?:外部){2,}$/g, "外部")
    .replace(/营地溪边/g, "溪边营地")
    .replace(/水潭瀑布/g, "瀑布水潭")
    .toLocaleLowerCase();
}

/**
 * Return only the evidence that describes one scene.  Using the complete shot
 * here makes a multi-location shot leak the structures of every other scene
 * into the inheritance decision (for example, a monitor room can make an
 * unchanged camp appear to have gained an operation desk).
 */
export function storyboardSceneEvidence(
  sourceText: string,
  entityName: string,
) {
  const target = normalizedSceneName(entityName);
  const descriptions = namedSceneDescriptions(sourceText);
  const exact = descriptions.find(
    (item) => normalizedSceneName(item.name) === target,
  );
  if (exact) return `场景名称：${exact.name}\n${exact.description}`;

  const sceneDescription = section(sourceText, "场景描述").trim();
  // A structured multi-scene section without a matching name is ambiguous.
  // Returning the entity name is safer than borrowing another location's
  // structures and incorrectly blocking or allowing inheritance.
  return descriptions.length ? entityName : sceneDescription || entityName;
}

const PROP_CANONICAL_ALIASES = new Map<string, string>([
  ["空水瓶", "水瓶"],
  ["新木桩", "木桩"],
  ["湿柴", "木柴"],
  ["柴火", "木柴"],
  ["木柴火", "木柴"],
  ["粗麻绳", "粗绳"],
  ["绳索", "绳"],
]);

function normalizedAssetName(value: string) {
  return value
    .normalize("NFKC")
    .split("@")[0]
    .replace(/_generated_v\d+|_reference|参考图|资产图/gi, "")
    .replace(/[（(](?:电话声|耳机声|广播声|录音|视频|直播|远处|画外音|画外|内心独白|VO|OS)[）)]$/i, "")
    .replace(/[\s·、，,：:（）()\-_/]/g, "")
    .replace(/繩/g, "绳")
    .replace(/鐵/g, "铁")
    .replace(/鍋/g, "锅")
    .toLocaleLowerCase();
}

export function canonicalAssetName(
  kind: StoryboardAssetKind,
  value: string,
) {
  if (kind === "scene") return normalizedSceneName(value);
  const normalized = normalizedAssetName(value);
  if (kind !== "prop") return normalized;
  return PROP_CANONICAL_ALIASES.get(normalized) ?? normalized;
}

function editDistance(left: string, right: string) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        current[rightIndex - 1] + 1,
        previous[rightIndex] + 1,
        previous[rightIndex - 1] +
          (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[right.length];
}

const PROP_MATERIAL_MARKERS = [
  "铁", "木", "竹", "陶", "石", "塑料", "藤", "皮", "麻", "玻璃", "铜",
];

export function assetNamesEquivalent(
  kind: StoryboardAssetKind,
  left: string,
  right: string,
) {
  const a = canonicalAssetName(kind, left);
  const b = canonicalAssetName(kind, right);
  if (a === b) return true;
  if (kind !== "prop" || Math.min(a.length, b.length) < 4) return false;
  if (a.at(-1) !== b.at(-1) || editDistance(a, b) !== 1) return false;
  const materials = (value: string) =>
    PROP_MATERIAL_MARKERS.filter((marker) => value.includes(marker));
  const leftMaterials = materials(a);
  const rightMaterials = materials(b);
  return (
    leftMaterials.length === rightMaterials.length &&
    leftMaterials.every((marker) => rightMaterials.includes(marker))
  );
}

const PROP_STATE_PREFIX = /^(?:(?:被)?(?:空|新|旧|湿|干|破损|损坏|烧焦|烧毁|翻倒|捆好|捆好的|装满|洗净|切好|处理好)(?:的)?)+/u;

function propDesignFamilyName(value: string) {
  return canonicalAssetName("prop", value).replace(PROP_STATE_PREFIX, "");
}

const SCENE_REGION_SUFFIX = /(?:(?:·)?(?:内部|外部|门口|入口|出口|地面|训练区|控制台后方|档案终端前|内|外))+$/u;

function sceneDesignFamily(value: string) {
  const normalized = normalizedSceneName(value);
  const withoutRegion = normalized.replace(SCENE_REGION_SUFFIX, "");
  return {
    regionReduced: withoutRegion !== normalized,
    name: withoutRegion
      .replace(/旧/gu, "")
      .replace(/豪华化妆(?=拖车$)/gu, "")
      .replace(/(?:家族|庄园)(?=餐厅$)/gu, "")
      .replace(/^片场(?=动作棚$)/u, ""),
  };
}

/**
 * A production-asset similarity check, deliberately narrower than general
 * fuzzy string matching. It groups state/region descriptions of one design
 * while keeping genuinely different tools and locations separate.
 */
export function assetNamesLikelySame(
  kind: StoryboardAssetKind,
  left: string,
  right: string,
) {
  if (assetNamesEquivalent(kind, left, right)) return true;
  if (kind === "prop") {
    const a = propDesignFamilyName(left);
    const b = propDesignFamilyName(right);
    return a.length >= 2 && a === b;
  }
  if (kind === "scene") {
    const a = sceneDesignFamily(left);
    const b = sceneDesignFamily(right);
    if (a.name === b.name) return true;
    if (!(a.regionReduced || b.regionReduced) || Math.min(a.name.length, b.name.length) < 4) {
      return false;
    }
    const shorter = a.name.length <= b.name.length ? a.name : b.name;
    const longer = shorter === a.name ? b.name : a.name;
    if (!longer.endsWith(shorter)) return false;
    const prefix = longer.slice(0, longer.length - shorter.length);
    return !/[至到往经沿]|(?:通向|通往)/u.test(prefix);
  }
  return false;
}

const SCENE_STRUCTURE_TERMS = [
  "营地", "石屋", "木屋", "棚屋", "山洞", "洞口", "洞内", "洞外",
  "入口", "出口", "通道", "道路", "小路", "海岸线", "海边", "潮沟",
  "操作台", "分肉台", "榨油台", "生产点", "工作区", "收纳区", "阴凉区",
  "火塘", "火堆", "炉灶", "燃烧室", "泥槽", "木槽", "木罩", "蒸馏锅",
  "水车", "木架", "棚架", "挡雨棚", "警戒线", "围栏", "木桩", "陷阱区",
  "砖窑", "炼铁炉", "绞盘", "齿轮", "烟筒", "烟道", "新墙", "墙体",
  "墙角", "墙洞", "墙门", "兽棚", "吊索区", "直升机坪",
  "坡道", "岩壁", "悬崖", "树林", "棕榈丛", "水源", "储水区",
];

export function sceneStructureTerms(value: string) {
  const normalized = value.normalize("NFKC");
  return SCENE_STRUCTURE_TERMS.filter((term) => normalized.includes(term));
}

const SCENE_FAMILY_ANCHORS = [
  "临时营地",
  "营地",
  "基地",
  "木屋",
  "竹屋",
  "别墅",
  "公寓",
  "酒店",
  "学校",
  "医院",
  "宫殿",
  "府邸",
  "城堡",
  "山洞",
  "海边",
  "仓库",
  "工厂",
  "村庄",
  "小镇",
  "森林",
];

function sceneFamilyName(value: string) {
  const normalized = normalizedSceneName(value);
  let end = -1;
  for (const anchor of SCENE_FAMILY_ANCHORS) {
    const index = normalized.lastIndexOf(anchor);
    if (index >= 0) end = Math.max(end, index + anchor.length);
  }
  return end > 0 ? normalized.slice(0, end) : normalized;
}

function commonPrefixLength(left: string, right: string) {
  const a = normalizedSceneName(left);
  const b = normalizedSceneName(right);
  let index = 0;
  while (index < Math.min(a.length, b.length) && a[index] === b[index]) {
    index += 1;
  }
  return index;
}

function sceneFamiliesRelated(left: string, right: string) {
  const a = sceneFamilyName(left);
  const b = sceneFamilyName(right);
  return (
    a === b ||
    (Math.min(a.length, b.length) >= 2 &&
      (a.startsWith(b) || b.startsWith(a)))
  );
}

export function sceneViewRole(value: string): "front" | "reverse" {
  return /(?:·|[\s_\-/])?(?:反面|背面|后视)$/i.test(value)
    ? "reverse"
    : "front";
}

const SCENE_REVERSE_SUFFIX = /(?:·|[\s_\-/])?(?:反面|背面|后视)$/i;

export function sceneFrontCounterpart(
  slot: StoryboardAssetSlot,
  slots: StoryboardAssetSlot[],
) {
  if (slot.kind !== "scene" || sceneViewRole(slot.entityName) !== "reverse") {
    return null;
  }
  const frontName = slot.entityName.replace(SCENE_REVERSE_SUFFIX, "");
  return slots.find(
    (candidate) =>
      candidate.kind === "scene" &&
      candidate.projectId === slot.projectId &&
      candidate.episodeNumber === slot.episodeNumber &&
      candidate.scopeId === slot.scopeId &&
      candidate.entityName === frontName &&
      sceneViewRole(candidate.entityName) === "front",
  ) ?? null;
}

export function sceneReverseCounterpart(
  slot: StoryboardAssetSlot,
  slots: StoryboardAssetSlot[],
) {
  if (slot.kind !== "scene" || sceneViewRole(slot.entityName) !== "front") {
    return null;
  }
  return slots.find(
    (candidate) =>
      candidate.kind === "scene" &&
      sceneViewRole(candidate.entityName) === "reverse" &&
      sceneFrontCounterpart(candidate, slots)?.id === slot.id,
  ) ?? null;
}

export function withSceneReverseCounterparts(
  slotIds: string[],
  slots: StoryboardAssetSlot[],
) {
  const expanded = [...slotIds];
  const selected = new Set(slotIds);
  for (const slot of slots) {
    if (!selected.has(slot.id)) continue;
    const reverse = sceneReverseCounterpart(slot, slots);
    if (!reverse || reverse.state === "ignored" || selected.has(reverse.id)) {
      continue;
    }
    selected.add(reverse.id);
    expanded.push(reverse.id);
  }
  return expanded;
}

export function relatedSceneNames(
  slot: StoryboardAssetSlot,
  slots: StoryboardAssetSlot[],
) {
  if (slot.kind !== "scene") return [];
  const current = normalizedSceneName(slot.entityName);
  return slots
    .filter(
      (candidate) =>
        candidate.kind === "scene" &&
        candidate.id !== slot.id &&
        (sceneFamiliesRelated(candidate.entityName, slot.entityName) ||
          normalizedSceneName(candidate.entityName).includes(current) ||
          current.includes(normalizedSceneName(candidate.entityName)) ||
          commonPrefixLength(slot.entityName, candidate.entityName) >= 4),
    )
    .map((candidate) => candidate.entityName)
    .filter((name, index, names) => names.indexOf(name) === index)
    .slice(0, 16);
}

export function sceneContinuityReferences(
  slot: StoryboardAssetSlot,
  slots: StoryboardAssetSlot[],
  limit = 4,
) {
  if (slot.kind !== "scene") return [];
  if (sceneViewRole(slot.entityName) === "reverse") {
    const front = sceneFrontCounterpart(slot, slots);
    return front?.imagePath &&
      ["uploaded", "inherited", "generated"].includes(front.state)
      ? [front]
      : [];
  }
  const related = new Set(relatedSceneNames(slot, slots));
  const current = normalizedSceneName(slot.entityName);
  const statePriority: Record<string, number> = {
    uploaded: 40,
    inherited: 35,
    generated: 30,
  };
  const score = (candidate: StoryboardAssetSlot) => {
    const normalized = normalizedSceneName(candidate.entityName);
    const containment =
      normalized.includes(current) || current.includes(normalized)
        ? 1000
        : 0;
    return (
      containment +
      commonPrefixLength(slot.entityName, candidate.entityName) * 100 +
      (candidate.episodeNumber === slot.episodeNumber ? 80 : 0) +
      Math.min(candidate.episodeNumber, slot.episodeNumber) +
      (statePriority[candidate.state] ?? 0)
    );
  };
  return slots
    .filter(
      (candidate) =>
        candidate.kind === "scene" &&
        candidate.id !== slot.id &&
        candidate.episodeNumber <= slot.episodeNumber &&
        !(
          candidate.episodeNumber === slot.episodeNumber &&
          sceneViewRole(slot.entityName) === "front" &&
          sceneViewRole(candidate.entityName) === "reverse"
        ) &&
        Boolean(candidate.imagePath) &&
        related.has(candidate.entityName),
    )
    .sort((left, right) => score(right) - score(left))
    .slice(0, limit);
}

function propFamilyName(value: string) {
  return canonicalAssetName("prop", value).replace(
    /^(?:捆好的|切好的|洗净的|带骨|空|新|旧|湿|干|热|温|冷|碎|长|短|粗|细|重|轻)+/,
    "",
  );
}

export function propContinuityReferences(
  slot: StoryboardAssetSlot,
  slots: StoryboardAssetSlot[],
  limit = 1,
) {
  if (slot.kind !== "prop") return [];
  const family = propFamilyName(slot.entityName);
  return slots
    .filter(
      (candidate) =>
        candidate.kind === "prop" &&
        candidate.id !== slot.id &&
        candidate.episodeNumber <= slot.episodeNumber &&
        Boolean(candidate.imagePath) &&
        propFamilyName(candidate.entityName) === family,
    )
    .sort(
      (left, right) =>
        Number(assetNamesEquivalent("prop", slot.entityName, right.entityName)) -
          Number(assetNamesEquivalent("prop", slot.entityName, left.entityName)) ||
        right.episodeNumber - left.episodeNumber,
    )
    .slice(0, limit);
}

export function assetContinuityReferences(
  slot: StoryboardAssetSlot,
  slots: StoryboardAssetSlot[],
) {
  return slot.kind === "scene"
    ? sceneContinuityReferences(slot, slots)
    : slot.kind === "prop"
      ? propContinuityReferences(slot, slots)
      : slot.kind === "character"
        ? slots
            .filter(
              (candidate) =>
                candidate.kind === "character" &&
                candidate.id !== slot.id &&
                candidate.entityName === slot.entityName &&
                Boolean(candidate.imagePath) &&
                ["uploaded", "generated", "inherited"].includes(candidate.state),
            )
            .sort(
              (left, right) =>
                Number(right.id === slot.inheritedFromSlotId) -
                  Number(left.id === slot.inheritedFromSlotId) ||
                Number(right.lookCode === "L001") - Number(left.lookCode === "L001") ||
                left.episodeNumber - right.episodeNumber,
            )
            .slice(0, 1)
        : [];
}

function assetStoryContext(
  slot: StoryboardAssetSlot,
  shots: StoryboardShot[],
) {
  const related = shots.filter((shot) => shot.assetSlotIds.includes(slot.id));
  if (!related.length) return "未找到关联 shot，依据资产名称建立中性标准设定。";
  if (slot.kind === "scene") {
    return related
      .map((shot) => {
        const sceneDescriptionBlocks = namedSceneDescriptions(shot.sourceText);
        const sceneDescription = sceneDescriptionBlocks.find(
          (item) => normalizedSceneName(item.name) === normalizedSceneName(slot.entityName),
        )?.description ?? section(shot.sourceText, "场景描述");
        const scriptEvidence = section(shot.sourceText, "剧本")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.startsWith("△"))
          .map((line) => line.replace(/^△\s*/, ""))
          .filter(
            (line) =>
              !/鲜血|血迹|流血|喷溅|伤口|尸体|死亡|杀死|咬死|砍杀|射入|脖颈|断肢|内脏/.test(
                line,
              ),
          )
          .slice(0, 8)
          .join(" ");
        const lighting = storyboardLighting(shot.sourceText);
        return [
          `--- ${formatEpisode(shot.episodeNumber)} SH${String(shot.shotNumber).padStart(3, "0")} ---`,
          `场景标题：${shot.title}`,
          sceneDescription
            ? `场景空间与环境：${sceneDescription}`
            : "场景空间与环境：依据场景标题建立中性、可连续取景的环境。",
          scriptEvidence
            ? `原文场景动作依据：${scriptEvidence}`
            : "原文场景动作依据：原文未提供可安全提取的环境动作；不得据此虚构设施。",
          lighting
            ? `环境光线：${lighting}`
            : "环境光线：使用与场景标题所示昼夜一致的自然光。",
        ].join("\n");
      })
      .join("\n\n");
  }
  return related
    .map(
      (shot) =>
        `--- ${formatEpisode(shot.episodeNumber)} SH${String(shot.shotNumber).padStart(3, "0")} ---\n${shot.sourceText}`,
    )
    .join("\n\n");
}

function formatEpisode(number: number) {
  return `EP${String(number).padStart(3, "0")}`;
}

const LEGACY_VERTICAL_CHARACTER_REFERENCE_SUFFIX =
  "真人风格；整图总体比例必须为竖向9：16。整张图只能使用均匀、无纹理、无渐变、无地面接缝、无投影、无布景的纯灰色（neutral pure gray）背景。左侧二分之一必须且只能为同一人物从头顶到鞋底完整入画的正面全身；右侧二分之一必须严格由上到下依次为同一人物的正脸特写、左侧脸特写、右侧脸特写。不得改为半身照、拼贴、海报、环境人像、三视图、表情宫格或动作宫格。";

function landscapeCharacterPlannedPrompt(prompt: string) {
  return prompt
    .replaceAll(LEGACY_VERTICAL_CHARACTER_REFERENCE_SUFFIX, STANDARD_CHARACTER_REFERENCE_SUFFIX)
    .replace(
      /真人写实生产级角色资产板；整图必须为横向16:9[\s\S]*?Logo和水印。/g,
      "【标准人物资产板】使用下方“固定角色资产图版式·9列×2行”。",
    )
    .replace(
      /【标准人物参考图】竖向9:16单张排版；[^\n]+/g,
      `【标准人物资产板】${STANDARD_CHARACTER_REFERENCE_SUFFIX}`,
    )
    .replace(
      /【标准人物服装参考图】竖向9:16单张排版；[^\n]+/g,
      `【标准人物服装资产板】${STANDARD_CHARACTER_REFERENCE_SUFFIX}`,
    )
    .replace(
      /【标准人物(?:服装)?资产板】横向16:9单张排版；[^\n]+/g,
      "【标准人物资产板】使用下方“固定角色资产图版式·9列×2行”。",
    )
    .replace(/真人写实、竖向9:16生产级标准人物参考图/g,
      "真人写实、横向16:9生产级完整角色资产设计板");
}

export function buildAssetGenerationPrompt(
  slot: StoryboardAssetSlot,
  shots: StoryboardShot[],
  episodeSlots: StoryboardAssetSlot[],
  projectStyle?: Partial<{ visualStyle: ProjectVisualStyle; visualStyleNotes: string }>,
) {
  const context = assetStoryContext(slot, shots);
  const style = projectStyleFrom(projectStyle);
  const styleBlock = projectVisualStyleBlock(style.visualStyle, style.visualStyleNotes, slot.kind);
  const plannedPrompt = typeof slot.assetProfile?.generationPrompt === "string"
    ? slot.assetProfile.generationPrompt.trim()
    : "";
  if ((slot.projectAssetVariantId || slot.costumeBoardId) && plannedPrompt) {
    if (slot.kind === "scene" && slot.projectAssetVariantId) {
      const sceneProfile = slot.assetProfile?.sceneProfile as {
        viewRole?: string; lightPeriod?: string; parentVariantKey?: string | null; anchors?: string[];
      } | undefined;
      return `任务来源：已批准正式剧本的项目级场景资产计划。

${styleBlock}

${plannedPrompt}

项目级场景资产硬锁：
- 当前场景变体ID：${slot.projectAssetVariantId}；视角=${sceneProfile?.viewRole ?? "未标注"}，时段=${sceneProfile?.lightPeriod ?? "未标注"}，父变体=${sceneProfile?.parentVariantKey ?? "无"}。
- 固定空间锚点：${sceneProfile?.anchors?.join("、") || "至少三个已登记固定锚点"}。正反面和日夜版本必须保持同一空间拓扑、尺度、开口、固定设施与材质。
- 真人电影实景、独立16:9横屏、成人平视28-35mm、真实可搭建；室内完整呈现梁架、左右墙体、地面、纵深和表演通路。
- 保留自然材质与合理使用痕迹；禁止垃圾、霉烂、坍塌、严重破损，也禁止无依据豪宅式翻新。
- 禁止人物、动物、剪影、现代穿帮、可读文字、乱码、Logo和水印。`;
    }
    if (slot.kind === "character" && slot.assetClass === "individual" && slot.projectAssetVariantId) {
      return `任务来源：已批准中文开发稿的项目级单人资产预生产计划。

${styleBlock}

${landscapeCharacterPlannedPrompt(plannedPrompt)}

项目级资产硬锁：
- 本资产的稳定标识为 ${slot.projectAssetVariantId}；不得与同名人物的其他年龄、服装或受伤状态互换。
- 完整角色资产板版式覆盖任何旧版竖向9:16、信息栏、表情/动作宫格、底部细节栏、左全身+右侧脸部特写或双栏肖像要求；必须严格使用下方固定9列×2行资产板，保留无遮挡正面/左侧面部近景，以及正面/左侧遮脸全身和背面不遮脸全身。
- 一张图只生成当前一套完整造型；不同剧情场合必须由不同 LOOK 资产承载，不在同一张图里混搭多套衣服。
- 真人写实、目标国家当代可采购/可制作的版型与材质；禁止可读文字、字幕、Logo和水印。

${STANDARD_CHARACTER_REFERENCE_SUFFIX}`;
    }
    return `任务来源：已批准中文开发稿的项目级资产预生产计划。

${styleBlock}

${plannedPrompt}

项目级资产硬锁：
- 本资产的稳定标识为 ${slot.projectAssetVariantId ?? slot.costumeBoardId}；不得与同名人物的其他年龄、服装或受伤状态互换。
- 只生成当前资产计划指定的单人、职业群像、群众、场景或道具；不得根据文件名临时猜测。
- 真人写实并严格服从上方项目视觉风格与时代材料；${slot.assetClass === "costume_board" ? "只允许每套脚下出现01–05数字编号" : "禁止可读文字"}，禁止字幕、Logo和水印。`;
  }
  const topologyEvidence =
    slot.kind === "scene" && sceneViewRole(slot.entityName) === "reverse"
      ? ""
      : verticalTerrainTopologyEvidence(
          shots
            .filter((shot) => shot.assetSlotIds.includes(slot.id))
            .map((shot) => shot.sourceText)
            .join("\n"),
        );
  if (slot.kind === "prop") {
    return `任务：根据下方关联剧情，为道具“${slot.entityName}”生成一张标准资产参考图。

${styleBlock}

输出硬锁：
- 一张横向 16:9 图片，中性均匀的纯灰色摄影棚背景。
- 如果附有同一道具、同义名或前一状态的参考图，必须继承其主体轮廓、材料、制作工艺、比例、颜色和磨损；只改变本集原文明确要求的空／满、干／湿、完整／切分等状态。不得因为名称多一个字、少一个字或换了近义说法就重新设计一个道具。
- 同一个道具的标准三视图：正视图、侧视图、背视图；从左到右等距排列，比例、尺寸、颜色、材质、磨损和结构完全一致。
- 道具必须完整入画，不裁切；三视图处于同一水平基线，光照中性、阴影克制，便于后续分镜准确调用。
- 根据剧情中的年代、用途、使用方式和环境，补全合理材质、尺度、旧化与功能细节，但不得擅自增加会改变剧情的部件。
- 画面中禁止人物、手、身体、场景布景、文字、尺寸标注、箭头、Logo、水印或多余道具。

关联剧情：
${context}

negative: person, people, hand, body, character, environment scene, white background, black background, text, label, measurement, arrow, logo, watermark, cropped object, duplicated object, inconsistent three views, different materials, different colors`;
  }
  if (slot.kind === "animal") {
    return `任务：根据下方关联剧情，为动物“${slot.entityName}”生成一张可长期复用的横向 16:9 生产级动物资产设定板。

${styleBlock}

${animalSpeciesRule(slot.entityName, context)}

输出硬锁：
- 干净暖白或浅灰摄影棚背景；同一只动物、同一物种身份、同一斑纹和配件贯穿全部视图。
- 中央为完整正面、侧面、背面三视图，四足/双翼和尾部完整入画；右侧为头部与皮毛/鳞片/羽毛细节、6种自然状态、4个符合物种的动作姿态。
- 动作必须符合真实骨骼、关节、重心、步态和栖息方式；不得把资产板多视图误生成多只动物。
- 文字只允许出现在左侧信息区或底部细节区，禁止贴在动物头脸和身体上。

关联剧情：
${context}

negative: human, person, human face, humanoid body, upright human pose, human clothes, hairstyle, anthropomorphic hands, wrong species, mixed species, duplicate animal, extra animal, malformed limbs, cropped paws, cropped wings, cropped tail, text on face, logo, watermark`;
  }
  if (slot.kind === "scene") {
    const isReverseScene = sceneViewRole(slot.entityName) === "reverse";
    const related = relatedSceneNames(slot, episodeSlots);
    const relatedRegions = related.filter(
      (name) => normalizedSceneName(name) !== normalizedSceneName(slot.entityName),
    );
    const viewRule = isReverseScene
      ? `本图是同一场景的严格反面机位。Image 1 必须且只能是本集同名正面场景图，它是不可改动的空间与美术母版：固定全部建筑和构筑物的数量、外形、尺寸、朝向、门窗位置、屋顶、道路、地面、岩壁、海岸线、树木、固定道具及其相对坐标；固定画风、写实程度、材质、年代、天气、季节、光源方向、阴影方向、曝光、色温、色调和空气感。摄影机保持成人眼高的水平正视视角，从正面摄影机所在核心拍摄区移动到其物理对侧，再水平转向约 180°，生成同一空间朝相反方向观看的无人物空镜；只允许改变摄影机位置、观看方向以及由真实遮挡关系产生的可见面，禁止移动、增删、替换、缩放或重新设计任何固定元素。反面必须能与 Image 1 通过至少 3 个固定空间锚点交叉定位。反面不是第二个地点、不是相似风格新场景、不是正面图水平翻转，也不是继续沿正面方向拍摄；禁止俯拍、仰拍、航拍和为了展示全景改成斜角广角。若没有输入 Image 1 正面场景图，必须停止生成。`
      : `本图是场景正面机位：从剧情最常用的进入方向或主要行动路径朝核心功能区建立空间全貌，并为之后的反面机位留下可反向辨认的入口、道路、建筑／地形和固定标志物。正面与反面必须属于同一时刻、同一空间，不能做成剧情发生前／后的对比图。`;
    const continuity = relatedRegions.length
      ? `本项目同一母场景的关联区域：${relatedRegions.join("、")}。这些区域与“${slot.entityName}”必须共享建筑/地形结构逻辑、主材质、年代、天气、道路或出入口关系及至少两个可识别标志物；只改变机位与所处区域，让观众明确看出是同一个地方。若名称包含入口、内部、外部、洞口、洞内、后方、外围、功能区、边缘、林间、悬崖边、陷阱区等方位，它们是同一空间中可连续到达的相邻区域，不是重新设计的新地点。营地的操作台、火塘、挡雨棚、榨油台等功能区必须服从同一张营地总平面；海边、海滩、潮沟、洞口、洞内和生产点必须服从同一条海岸线及可见进出路径。`
      : `如果后续出现“${slot.entityName}”的入口、内部、外部、前后院、边缘或深处等区域，必须继承本图的建筑/地形结构、主材质、天气、光线方向、道路与标志物。`;
    return `任务：根据下方关联剧情，为场景“${slot.entityName}”生成一张无人物环境资产参考图。

${styleBlock}

输出硬锁：
- 一张横向 16:9 的电影级场景空镜；画面中绝对没有人物、动物、人影、人形剪影或身体局部。
- ${viewRule}
- ${topologyEvidence
      ? `垂直地形拓扑是本场景的剧情硬事实：必须在同一张 16:9 空镜中同时看清“上层观察／站立平台—陡坡或土石坡坎—下层危险区”三个连续部分。上层平台与下层湿地／泥潭至少形成一个成年人身高的可见落差；上层地面明确位于画面上部，下层泥潭明确位于画面下部，坡坎立面或陡坡侧面必须在两者之间完整可见。高处与低处必须有各自独立、可站立的地面，不能仅靠前景、中景、后景或大小透视假装高低，也不能把坡口、高地、坡下湿地／泥潭／山脚压成同一缓坡或同一平面。摄影机采用侧斜广角建立机位，让观众能同时看到上层平台的表面、坡坎侧面和下层泥潭表面；上下层之间保留原文可达但明显向下的路径，严禁把陡坡改成平坦海滩。原文垂直空间证据：${topologyEvidence}`
      : "若原文明确出现高低、内外或上下层关系，必须把它落实为可见、可连续取景的真实空间结构，不能只写成景深层次。"}
- 先从“原文场景动作依据”反推剧情真正需要的空间功能与固定美术元素，再建立清楚的前景、中景、后景、入口、道路、建筑或地形坐标；空间必须实际支持原文中的操作、移动、观察、接触与后续 9:16 分镜机位。
- 事实优先级为：原文场景动作依据 > 剧本分场标题与场景空间描述 > 同地点已确认参考图 > 资产名称常识。不得把泛化环境模板置于原文之上。
- 把人物动作只当作空间需求证据，成图仍不得出现人物；例如原文出现水车带动木锤、接油孔下落油、旁侧捏陶，就应建立彼此位置合理的水车动力端、榨油台/木锤/接油区和相邻捏陶工作区，而不是普通荒野空地。
- 场景资产统一表现最早关联 shot 开场时的基础空间状态。砍倒树木、破坏设施、移动容器、堆放原料、留下脚印、涨潮淹没等剧情进行后才产生的结果不得提前出现在场景资产里；正反面也不得分别画成变化前与变化后。
- 人物会搬动或消耗的剧情道具、原料、食材、工具、车辆和临时容器不属于场景固定结构，除非原文明说它已永久安装，否则不得画入场景资产；它们由独立道具资产和故事板承担。
- 只呈现当前剧情已经存在、正在使用或明确可见的固定结构与工作区。对白里关于未来建造、设想或计划的设施不得提前建成。
- 禁止“土石、积雪或硬质地面”“入口、道路或坡面”等多选占位描述；必须依据原文选定具体地面、结构、装置、材质和相对位置。
- 严格匹配剧情的年代、地域、昼夜、天气、季节、材质、陈设、危险状态与光源方向；不添加与剧情冲突的装饰。
- ${continuity}
- 如果任务附带了同地点上一版参考图，它就是本场景的父版本，不是普通灵感图。必须锁定原有海岸线／山体／道路／入口、建筑位置、地面、围栏、植被、主材质、色彩和整体质感；至少保留 3 个可交叉定位的空间锚点。新增道具或功能区只能在原图中逻辑可到达的空位上扩建，禁止移动旧设施、旋转整块地形、改换海岸方向或重新设计另一个地点。
- 场景增建版遵循“旧空间不动，只增本集明确建成部分”：原有区域占画面与空间关系的主体，新功能区必须能从上一版通过一条清楚路径到达；后续版本继续以本版为父参考逐代延续，不能跳回无设施的初始空地。
- 参考图若处于不同昼夜，只继承其固定空间、材质和陈设设定，再按当前剧情调整自然光与人工光；不得因此改变场景身份。
- 禁止文字、招牌可读字、字幕、Logo、水印、海报式构图或人物设定表排版。

场景设定与原文剧情依据（动作只用于反推空间，不把人物画入资产）：
${context}

negative: person, people, human, character, animal, silhouette, crowd, face, hand, body, readable text, subtitle, logo, watermark, poster composition, unrelated location, inconsistent architecture, inconsistent lighting${topologyEvidence ? ", flattened terrain, same-level upper and lower zones, flat beach replacing slope, missing elevation drop" : ""}`;
  }
  return `任务：根据下方关联剧情，为人物“${slot.entityName}”生成一张可长期复用的横向 16:9 生产级人物资产设定板，不是单张写真、海报或普通全身照。

当前完整造型阶段：${slot.lookCode ?? "L001"} · ${slot.lookLabel ?? "基础造型"}（${slot.lookOccasion ?? "daily"}）。
如果附有 Image 1，它只负责锁定该角色的脸、年龄感、眼神、五官比例、体型和可识别气质；本图仍必须完整生成当前造型阶段的上装、下装、外套、鞋履、发型、首饰与固定配饰。禁止把脸部身份母版与其他角色混合，禁止只生成服装图。

事实与身份提取：
${styleBlock}
- 只从关联剧情提取性别、年龄感、时代/世界观、身份阶层、人物关系、性格、服装阶段、伤病与状态；文本没有证明的身份、配饰、武器或服装变化不得擅自补写。
- 若关联剧情或已有参考图已经确定脸型、五官比例、年龄感、眼神、发型、体型、服装和配饰，全部视为身份硬锁，不得换脸、年轻化、网红化或借用其他角色特征。
- 禁止明星脸、演员仿脸、通用网红脸、塑料磨皮，以及任何与原文明示时代、职业和剧情环境冲突的服饰。

设定板固定版式：
${STANDARD_CHARACTER_REFERENCE_SUFFIX}

一致性与画面质量：
- 真人短剧角色资产质感，柔和中性棚拍光，真实皮肤与布料纹理，边缘干净、人体解剖稳定。
- 正面/左侧近景与正面/左侧/背面全身保持完全同一身份、发型、服装、鞋履、配饰和成人比例。
- 禁止多余人物、重复身体、身份混合、脸部模糊、脏背景、乱码、Logo、水印、裁头、裁手、裁脚、畸形手指、畸形鞋履。

关联剧情：
${context}`;
}

export function writeAssetGenerationQueue(
  project: Project,
  episodeNumber: number,
  slots: StoryboardAssetSlot[],
  shots: StoryboardShot[] = [],
) {
  const scope = slots[0] ?? shots[0];
  const storyboardDirectory = episodeStoryboardDirectory(project, episodeNumber, scope);
  const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
  const scopeDirectory = storyboardScopeDirectory(project, episodeNumber, scope);
  const queuePath = join(scopeDirectory, "assets", "_generation-queue.json");
  const promptDirectory = join(scopeDirectory, "assets", "_prompts");
  mkdirSync(promptDirectory, { recursive: true });
  const pending = slots
    .filter((slot) =>
      ["needs_generation", "generation_failed"].includes(slot.state),
    )
    .sort(
      (left, right) =>
        Number(
          left.kind === "scene" && sceneViewRole(left.entityName) === "reverse",
        ) -
        Number(
          right.kind === "scene" && sceneViewRole(right.entityName) === "reverse",
        ),
    )
    .map((slot) => {
      const front = sceneFrontCounterpart(slot, slots);
      const requiresFront =
        slot.kind === "scene" && sceneViewRole(slot.entityName) === "reverse";
      const frontReady = Boolean(
        front?.imagePath &&
        ["uploaded", "inherited", "generated"].includes(front.state),
      );
      const promptPath = join(
        promptDirectory,
        `${kindLabel(slot.kind)}_${safeName(
          slot.lookCode
            ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
            : slot.entityName,
        )}.prompt.md`,
      );
      const instruction = buildAssetGenerationPrompt(slot, shots, slots, project);
      writeFileSync(promptPath, instruction, "utf8");
      return {
        slotId: slot.id,
        entityName: slot.entityName,
        kind: slot.kind,
        aspectRatio: "16:9",
        promptPath,
        instruction,
        relatedScenes: relatedSceneNames(slot, slots),
        referencePolicy: requiresFront ? "exact_episode_front_only" : "continuity",
        requiredFrontSlotId: requiresFront ? front?.id ?? null : null,
        blockedUntilFrontReady: requiresFront && !frontReady,
        uploadEndpoint: `/api/storyboard-assets/${slot.id}/image?state=generated`,
      };
    });
  writeFileSync(
    queuePath,
    JSON.stringify(
      {
        schemaVersion: 1,
        episodeNumber,
        status: pending.length ? "needs_generation" : "ready",
        pending,
        storyboardDirectory,
      },
      null,
      2,
    ),
    "utf8",
  );
  return queuePath;
}

function timeToSeconds(value: string) {
  const [minutes, seconds] = value.split(":");
  return Number(minutes) * 60 + Number(seconds);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lastDialogueSpeaker(
  sourceText: string,
  characterNames: string[],
) {
  let match: { name: string; index: number } | null = null;
  for (const name of characterNames) {
    const expression = new RegExp(
      `${escapeRegExp(name)}\\s*(?:[（(][^）)]*[）)])?\\s*[：:]`,
      "g",
    );
    for (const result of sourceText.matchAll(expression)) {
      if ((result.index ?? -1) > (match?.index ?? -1)) {
        match = { name, index: result.index ?? -1 };
      }
    }
  }
  return match?.name ?? null;
}

export interface StoryboardContinuityContext {
  sharedScenes: string[];
  previousNarrativeShot: StoryboardShot | null;
  nextNarrativeShot: StoryboardShot | null;
  previousShot: StoryboardShot | null;
  nextShot: StoryboardShot | null;
  previousStoryboardPath: string | null;
  sceneHistoryShots: StoryboardShot[];
  stateCueLines: string[];
}

const CONTINUITY_STATE_CUE =
  /拿起|捡起|拾起|握住|攥住|抓住|手持|抱起|背起|扛起|戴上|穿上|收起|藏起|插入|拔出|递给|交给|抢走|换手|放下|丢下|扔下|掉落|落地|受伤|伤口|擦伤|割伤|中弹|中刀|流血|血迹|瘀伤|跛行|昏迷|虚弱|衣服.{0,4}(?:破|裂|湿|脏)|破损|折断|断裂|碎裂|打开|关上|关闭|锁上|解锁|点燃|燃烧|熄灭|火堆|烟雾|浓烟|倒塌|坍塌|陷阱|积水|泥泞|脚印/;

const COMPACT_CONTINUITY_STATE_CUE =
  /拿起|捡起|拾起|握住|攥住|抓住|(?:双手|单手|左手|右手)持|抱起|背起|扛起|戴上|穿上|收起|藏起|插入|拔出|递给|交给|抢走|换手|放下|丢下|扔下|掉落|受伤|伤口|擦伤|割伤|中弹|中刀|流血|血迹|瘀伤|跛行|昏迷|虚弱|衣服.{0,4}(?:破|裂|湿|脏)|破损|折断|断裂|碎裂|打开|关上|关闭|锁上|解锁|点燃|燃烧|熄灭|烟雾|浓烟|倒塌|坍塌|陷阱|积水|泥泞|脚印/;

function extractContinuityStateCues(shots: StoryboardShot[]) {
  const cues: string[] = [];
  for (const shot of shots) {
    for (const line of shot.sourceText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !CONTINUITY_STATE_CUE.test(trimmed)) continue;
      cues.push(
        `SH${String(shot.shotNumber).padStart(3, "0")}：${trimmed}`,
      );
    }
  }
  return [...new Set(cues)].slice(-24);
}

export function buildStoryboardContinuityContext(
  shot: StoryboardShot,
  episodeShots: StoryboardShot[],
  sceneNamesByShot: ReadonlyMap<string, string[]>,
  outputPathsByShot: ReadonlyMap<string, string> = new Map(),
): StoryboardContinuityContext {
  const ordered = [...episodeShots].sort(
    (left, right) => left.shotNumber - right.shotNumber,
  );
  const index = ordered.findIndex((candidate) => candidate.id === shot.id);
  const currentScenes = sceneNamesByShot.get(shot.id) ?? [];
  const sharedScenesWith = (candidate?: StoryboardShot) => {
    if (!candidate) return [];
    const candidateScenes = sceneNamesByShot.get(candidate.id) ?? [];
    const normalizedCandidates = new Set(
      candidateScenes.map(normalizedSceneName),
    );
    return currentScenes.filter((name) =>
      normalizedCandidates.has(normalizedSceneName(name)),
    );
  };
  const previousCandidate = index > 0 ? ordered[index - 1] : undefined;
  const nextCandidate =
    index >= 0 && index + 1 < ordered.length
      ? ordered[index + 1]
      : undefined;
  const previousSharedScenes = sharedScenesWith(previousCandidate);
  const nextSharedScenes = sharedScenesWith(nextCandidate);
  const previousShot = previousSharedScenes.length
    ? previousCandidate ?? null
    : null;
  const normalizedCurrentScenes = new Set(
    currentScenes.map(normalizedSceneName),
  );
  const sceneHistoryShots: StoryboardShot[] = [];
  if (index > 0) {
    for (let historyIndex = index - 1; historyIndex >= 0; historyIndex -= 1) {
      const historyShot = ordered[historyIndex];
      const historyScenes = sceneNamesByShot.get(historyShot.id) ?? [];
      if (
        !historyScenes.some((name) =>
          normalizedCurrentScenes.has(normalizedSceneName(name)),
        )
      ) {
        break;
      }
      sceneHistoryShots.unshift(historyShot);
    }
  }
  return {
    sharedScenes: [...new Set([...previousSharedScenes, ...nextSharedScenes])],
    previousNarrativeShot: previousCandidate ?? null,
    nextNarrativeShot: nextCandidate ?? null,
    previousShot,
    nextShot: nextSharedScenes.length ? nextCandidate ?? null : null,
    previousStoryboardPath: previousShot
      ? outputPathsByShot.get(previousShot.id) ??
        previousShot.outputPath ??
        null
      : null,
    sceneHistoryShots,
    stateCueLines: extractContinuityStateCues(sceneHistoryShots),
  };
}

interface CompactTimedSegment {
  start: number;
  end: number;
  composition: string;
  camera: string;
  action: string;
  actionUnits: string[];
  dialogue: string;
}

function taggedStoryboardField(value: string, name: string) {
  return new RegExp(
    `【${name}】([\\s\\S]*?)(?=【[^】]+】|；对白|；音效|$)`,
  ).exec(value)?.[1]?.trim() ?? "";
}

function compactStoryboardText(value: string, limit = 90) {
  const compact = value
    .replace(/（Image\s+\d+[^）]*）/g, "")
    .replace(/\(Image\s+\d+[^)]*\)/g, "")
    .replace(/[（(][^）)]*(?:语气|声音|画外|括号内|不发音)[^）)]*[）)]/g, "")
    .replace(/^(?:镜头切。|动作匹配切，[^。]*。|视线切，[^。]*。)/, "")
    .replace(/说到“[^”]+”时/g, "")
    .replace(/鹿尸|尸体/g, "倒地猎物")
    .replace(/垂死/g, "虚弱")
    .replace(/咬死|杀死|砍杀/g, "制服")
    .replace(/(?:鲜血|鹿血|血迹|喷溅)/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[，、；。\s]+|[，、；。\s]+$/g, "")
    .trim();
  const characters = [...compact];
  return characters.length > limit
    ? `${characters.slice(0, limit).join("")}…`
    : compact;
}

function compactStoryboardActionUnits(value: string) {
  const units = value
    .replace(/，?说到“[^”]+”时/g, "；")
    .split(/[；。]/)
    .map((item) => compactStoryboardText(item, 76))
    .filter(Boolean)
    .filter(
      (item) =>
        !/^(?:对白|光影|音效|镜头状态|摄影机|焦段|机距)/.test(item),
    );
  return units.length ? units : ["保持当前动作末态"];
}

function compactStoryboardEnvironment(
  shot: StoryboardShot,
  composition: string,
) {
  const layers = composition
    .split(/[，,；;]/)
    .map((item) => item.trim())
    .filter((item) => /前景|中景|后景|深景|上方|下方|入口|道路|溪流|河谷|密林|营地|碎石|岩壁|灌木|篝火/.test(item))
    .map((item) =>
      compactStoryboardText(
        item
          .replace(/占画面约[^，,；;]*/g, "")
          .replace(/位于画面/g, "")
          .replace(/位于/g, ""),
        30,
      ),
    );
  const fallback = compactStoryboardText(
    section(shot.sourceText, "场景描述").split(/[。；]/)[0] ?? "",
    44,
  );
  return unique([
    ...sceneNamesForSource(shot.title, shot.sourceText),
    ...layers,
    ...(layers.length ? [] : [fallback]),
  ]).filter(Boolean).slice(0, 4).join("；");
}

function compactStoryboardSegments(sourceText: string): CompactTimedSegment[] {
  return [...sourceText.matchAll(
    /^(\d{2}:\d{2}(?:\.\d+)?)\s*-\s*(\d{2}:\d{2}(?:\.\d+)?)\s+([\s\S]*?)(?=^\d{2}:\d{2}(?:\.\d+)?\s*-|\n【禁止|$)/gm,
  )].map((match) => {
    const composition = taggedStoryboardField(match[3], "构图");
    const camera = taggedStoryboardField(match[3], "镜头状态");
    const action =
      taggedStoryboardField(match[3], "人物动作") ||
      compactStoryboardText(match[3], 120);
    const dialogue = /对白：([\s\S]*?)(?=【光影】|；音效：|$)/
      .exec(match[3])?.[1]?.trim() ?? "";
    return {
      start: timeToSeconds(match[1]),
      end: timeToSeconds(match[2]),
      composition,
      camera,
      action,
      actionUnits: compactStoryboardActionUnits(action),
      dialogue,
    };
  });
}

interface StoryboardFrameCandidate {
  segmentIndex: number;
  time: number;
  action: string;
  kind: "space" | "action" | "information";
  score: number;
}

interface StoryboardFramePlan extends StoryboardFrameCandidate {
  role: string;
}

const KEY_ACTION_CUE =
  /进入|走到|靠近|拿起|抬起|按住|抓住|递出|放下|扔下|插入|拔出|点燃|熄灭|撞|砸|压|切|倒|落|坠|接触|握|推|拉|扑|转身|回头|发现|确认|打开|关闭|完成|结果|反应|笑|哭|惊|停住/;
const RESULT_ACTION_CUE =
  /接触|落下|坠下|进入|点燃|熄灭|裂|断|倒|停住|完成|终于|结果|反应|露出|亮起|睡|舒展/;

function formatStoryboardTime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${remainder.toFixed(1).padStart(4, "0")}`;
}

function storyboardFrameRole(
  candidate: StoryboardFrameCandidate,
  index: number,
  total: number,
) {
  if (index === 0) return "空间、人物与当前任务定向";
  if (index === total - 1) return "动作结果、直接反应与连场出口";
  if (candidate.kind === "information") return "台词信息落点与听者反应";
  if (RESULT_ACTION_CUE.test(candidate.action)) return "关键接触、结果或状态改变";
  if (KEY_ACTION_CUE.test(candidate.action)) return "动作推进与因果衔接";
  if (candidate.kind === "space") return "空间关系或观看立场变化";
  return "人物关系与可见反应";
}

function storyboardFramePlans(
  segments: CompactTimedSegment[],
): StoryboardFramePlan[] {
  if (!segments.length) {
    return Array.from({ length: 8 }, (_, index) => ({
      segmentIndex: 0,
      time: index * (15 / 7),
      action: index === 0 ? "建立场景与人物关系" : "按原文推进一个不同动作阶段",
      kind: index === 0 ? "space" : "action",
      score: 0,
      role:
        index === 0
          ? "空间、人物与当前任务定向"
          : index === 7
            ? "动作结果、直接反应与连场出口"
            : "动作推进与因果衔接",
    }));
  }

  const candidates: StoryboardFrameCandidate[] = [];
  for (const [segmentIndex, segment] of segments.entries()) {
    const span = Math.max(0.5, segment.end - segment.start);
    const composition = compactStoryboardText(segment.composition, 76);
    if (composition) {
      candidates.push({
        segmentIndex,
        time: segment.start + Math.min(0.2, span * 0.1),
        action: `建立空间与关系：${composition}`,
        kind: "space",
        score: segmentIndex === 0 ? 140 : 18,
      });
    }
    for (const [actionIndex, action] of segment.actionUnits.entries()) {
      const position = (actionIndex + 1) / (segment.actionUnits.length + 1);
      candidates.push({
        segmentIndex,
        time: segment.start + span * position,
        action,
        kind: "action",
        score:
          34 +
          (KEY_ACTION_CUE.test(action) ? 18 : 0) +
          (RESULT_ACTION_CUE.test(action) ? 22 : 0) +
          (actionIndex === segment.actionUnits.length - 1 ? 4 : 0),
      });
    }
    if (segment.dialogue && !/^\s*无[。.]?\s*$/.test(segment.dialogue)) {
      candidates.push({
        segmentIndex,
        time: segment.start + span * 0.72,
        action: `信息落点与听者反应：${compactStoryboardText(segment.dialogue, 72)}`,
        kind: "information",
        score: 42 + (/[？！?!]/.test(segment.dialogue) ? 12 : 0),
      });
    }
  }

  if (
    segments.length === 1 &&
    new Set(candidates.map((candidate) => candidate.action.replace(/\s+/g, ""))).size < 4
  ) {
    const segment = segments[0];
    const duration = Math.max(0.5, segment.end - segment.start);
    const action = compactStoryboardText(segment.action, 64) || "当前动作";
    const composition = compactStoryboardText(segment.composition, 64) || "当前场景与人物关系";
    const stages = [
      ["空间、人物与当前任务定向", `动作前的空间与人物关系：${composition}`],
      ["刺激与动作准备", `动作触发前的身体、视线与道具准备：${action}`],
      ["动作启动", `动作刚刚启动的瞬间：${action}`],
      ["动作路径", `动作尚未完成的路径中段：${action}`],
      ["关键接触或信息落点", `动作接触、视线落点或信息被看见的瞬间：${action}`],
      ["可见结果", `动作完成后最先出现的可见结果：${action}`],
      ["直接反应", `相关人物或目标对结果的直接反应：${action}`],
      ["动作结果、直接反应与连场出口", `动作余波与可接续末态：${action}`],
    ] as const;
    return stages.map(([role, stageAction], index) => ({
      segmentIndex: 0,
      time: segment.start + duration * (index / 7),
      action: stageAction,
      kind: index === 0 ? "space" : "action",
      score: 0,
      role,
    }));
  }

  const selected: StoryboardFrameCandidate[] = [];
  const select = (candidate: StoryboardFrameCandidate | undefined) => {
    if (!candidate || selected.includes(candidate)) return;
    selected.push(candidate);
  };
  select(candidates.find((candidate) => candidate.segmentIndex === 0));
  const lastSegmentIndex = segments.length - 1;
  select(
    [...candidates]
      .reverse()
      .find(
        (candidate) =>
          candidate.segmentIndex === lastSegmentIndex &&
          candidate.kind !== "space",
      ),
  );

  if (segments.length <= 8) {
    for (const segmentIndex of segments.keys()) {
      select(
        candidates
          .filter((candidate) => candidate.segmentIndex === segmentIndex)
          .sort((left, right) => right.score - left.score)[0],
      );
    }
  }

  while (selected.length < 8) {
    const selectedActions = new Set(
      selected.map((candidate) => candidate.action.replace(/\s+/g, "")),
    );
    const next = candidates
      .filter((candidate) => !selected.includes(candidate))
      .map((candidate) => {
        const nearest = selected.length
          ? Math.min(
              ...selected.map((current) =>
                Math.abs(current.time - candidate.time),
              ),
            )
          : 0;
        const repeated = selectedActions.has(
          candidate.action.replace(/\s+/g, ""),
        );
        return {
          candidate,
          value: candidate.score + Math.min(nearest, 8) * 3 - (repeated ? 80 : 0),
        };
      })
      .sort((left, right) => right.value - left.value)[0]?.candidate;
    if (!next) break;
    select(next);
  }

  const first = selected.find((candidate) => candidate.segmentIndex === 0);
  const last = [...selected]
    .reverse()
    .find((candidate) => candidate.segmentIndex === lastSegmentIndex);
  const middle = selected
    .filter((candidate) => candidate !== first && candidate !== last)
    .sort((left, right) => right.score - left.score)
    .slice(0, 6);
  const finalSelection = [first, ...middle, last]
    .filter((candidate): candidate is StoryboardFrameCandidate => Boolean(candidate))
    .sort((left, right) => left.time - right.time);

  while (finalSelection.length < 8) {
    const fallbackIndex = Math.min(finalSelection.length, segments.length - 1);
    const segment = segments[fallbackIndex];
    finalSelection.splice(finalSelection.length - 1, 0, {
      segmentIndex: fallbackIndex,
      time: segment.start + (segment.end - segment.start) * 0.5,
      action: `从该节拍中选择不同于相邻格的动作阶段：${compactStoryboardText(segment.action, 62)}`,
      kind: "action",
      score: 0,
    });
  }

  finalSelection[0].time = segments[0].start;
  finalSelection[finalSelection.length - 1].time = segments.at(-1)!.end;
  return finalSelection.map((candidate, index) => ({
    ...candidate,
    role: storyboardFrameRole(candidate, index, finalSelection.length),
  }));
}

function compactContinuityState(stateCueLines: string[]) {
  return unique(
    stateCueLines
      .flatMap((line) => {
        const cleaned = line
          .replace(/^SH\d+：\s*/, "")
          .replace(/^\d{2}:\d{2}(?:\.\d+)?\s*-\s*\d{2}:\d{2}(?:\.\d+)?\s*/, "");
        const action = taggedStoryboardField(cleaned, "人物动作");
        return (action || cleaned)
          .split(/[；。\n]/)
          .map((item) => compactStoryboardText(item, 46))
          .filter((item) => item && COMPACT_CONTINUITY_STATE_CUE.test(item));
      })
      .filter(Boolean),
  )
    .slice(-4)
    .join("；");
}

function compactAdjacentAction(shot: StoryboardShot | null, edge: "first" | "last") {
  if (!shot) return "";
  const segments = compactStoryboardSegments(shot.sourceText);
  const segment = edge === "first" ? segments[0] : segments.at(-1);
  const action = edge === "first"
    ? segment?.actionUnits[0]
    : segment?.actionUnits.at(-1);
  return compactStoryboardText((action ?? "").split(/[，,]/)[0], 30);
}

function compactStagingNarrativeContext(
  shot: StoryboardShot | null,
  edge: "previous" | "current" | "next",
) {
  if (!shot) {
    return edge === "previous"
      ? "无前一 shot；按当前文本自足建立站位。"
      : edge === "next"
        ? "无后一 shot；不预演额外动作。"
        : "无当前 shot 文本。";
  }
  const script = compactStoryboardText(
    section(shot.sourceText, "剧本"),
    edge === "current" ? 520 : 260,
  );
  const segments = compactStoryboardSegments(shot.sourceText);
  const first = segments[0];
  const last = segments.at(-1);
  const opening = compactStoryboardText(
    first?.actionUnits.slice(0, 2).join("；") || first?.action || "",
    edge === "current" ? 180 : 110,
  );
  const ending = compactStoryboardText(
    last?.actionUnits.slice(-2).join("；") || last?.action || "",
    edge === "current" ? 180 : 110,
  );
  return [
    `SH${String(shot.shotNumber).padStart(3, "0")}｜${shot.title}`,
    script ? `剧情：${script}` : "",
    opening ? `入口动作：${opening}` : "",
    ending ? `出口动作：${ending}` : "",
  ].filter(Boolean).join("\n");
}

function stagingKeyframeContext(shot: StoryboardShot) {
  const segments = compactStoryboardSegments(shot.sourceText);
  if (!segments.length) {
    return {
      required: "未解析到时间轴；从【剧本】末段选择本 shot 已经发生、且最能改变人物关系或空间关系的单一动作结果作为定格。",
      prior: "无；不得借用其他 shot 的动作。",
    };
  }
  const timestamp = (seconds: number) => {
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds - minutes * 60;
    return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  };
  const meaningfulActions = (segment: CompactTimedSegment) => segment.actionUnits
    .filter((action) =>
      !/[“”]/.test(action) &&
      !/保持剧本规定的身体任务|开口前先稳定呼吸|口型逐字对应|句末闭口|观看空间走到/.test(action)
    );
  let selectedIndex = segments.length - 1;
  while (selectedIndex > 0 && !meaningfulActions(segments[selectedIndex]).length) {
    selectedIndex -= 1;
  }
  const selected = segments[selectedIndex];
  const actions = compactStoryboardText(
    meaningfulActions(selected).join("；") || selected.action,
    320,
  );
  const dialogue = compactStoryboardText(selected.dialogue, 140);
  const prior = segments[Math.max(0, selectedIndex - 1)];
  const priorActions = compactStoryboardText(
    meaningfulActions(prior).join("；") || prior.action,
    180,
  );
  return {
    required: `${timestamp(selected.start)}-${timestamp(selected.end)}｜${actions || "保持该段结果姿态"}${dialogue ? `｜对白落点：${dialogue}` : ""}`,
    prior: selectedIndex > 0
      ? `${timestamp(prior.start)}-${timestamp(prior.end)} 已发生：${priorActions || "上一动作已完成"}`
      : "本 shot 无更早时间段；严格按唯一剧情定格。",
  };
}

export function buildCharacterStagingGenerationPrompt(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  omittedPropReferences: StoryboardAssetSlot[] = [],
  continuity?: StoryboardContinuityContext,
) {
  const characterNames = characterOrderForShot(shot);
  const audioOnlyNames = nonVisualVoiceEntitiesForShot(shot);
  const sceneNamesForShot = references
    .filter((slot) => slot.kind === "scene")
    .map((slot) => slot.entityName);
  const imageBindings = references.map(
    (slot, index) =>
      `Image ${index + 1}=${kindLabel(slot.kind)}：${slot.entityName}（${basename(slot.imagePath!)}）`,
  );
  const positionLedger = stagingPositionLedger(shot, audioOnlyNames);
  const topologyEvidence = verticalTerrainTopologyEvidence(shot.sourceText);
  const currentSegments = compactStoryboardSegments(shot.sourceText);
  const openingComposition = compactStoryboardText(
    currentSegments[0]?.composition ?? "",
    220,
  );
  const keyframeContext = stagingKeyframeContext(shot);
  const omittedProps = omittedPropReferences.map((slot) => slot.entityName);
  const visibleCharacters = characterNames.length
    ? characterNames.join("、")
    : "无（保持场景空镜，不添加人物姓名）";
  return `任务：为下面这一段 Seedance 2.5 30 秒 shot 生成一张独立的“角色站位参考图”。这不是八宫格，也不是剧情分镜；只用一个真人写实电影单幅调度总览，收齐同一物理场景完整剧情中的全部实际出场角色，并清楚交代动作、目光与空间关系。
段名：${shot.title}

参考图绑定：
${imageBindings.length ? imageBindings.join("\n") : "无参考图"}
${omittedProps.length ? `未绑定外观的道具：${omittedProps.join("、")}` : ""}

输出硬锁：
- ${audioOnlyNames.length
      ? `仅声音实体：${audioOnlyNames.join("、")}。它们只作为画外广播、设备声或系统声存在，画面中不得生成对应人物、人影、身体、脸、口型、服装、站位或额外生命体；若原稿的位置账本或时间轴把它们写成真人，忽略该错误视觉描述。`
      : "本 shot 没有被标记为仅声音的实体。"}
- 只输出一张横向 16:9 单幅图，使用24–28mm广角、约3–5米高机位、轻微俯视约15度的单一真人电影机位；画面像真实片场在关键动作落点截取的一帧。禁止鸟瞰、鱼眼、超广角畸变、宫格、分栏、连环画、时间轴和角色设定板版式。
- 风格必须是真人实拍电影剧照：真实演员、真实皮肤与毛发、真实服装材质、自然光影和摄影机景深；禁止彩色铅笔、素描、漫画、动漫、插画、油画、概念图、3D、CG和游戏渲染。
- 所有实际出场角色必须同时完整入画并可辨认：${visibleCharacters}。每个具名角色在整张图中必须且只能出现一次；人物从头顶到脚底完整可见，动物全身可见，不得裁切、严重遮挡、克隆、镜像复制或把同一人物的参考图再次画进背景。
- 画面禁止任何文字，包括姓名标签、编号、对白、字幕、Logo和水印；角色靠绑定人物 Image 的脸、发型、体型与服装辨认。
- 必须准确表现人物在画面左/中/右、前/中/后景、高低、身体朝向、视线目标、彼此距离、遮挡关系、持物手和接触关系；不得为了排版把人物重新排成一字横队。
- 每名角色都必须有与本 shot 剧情一致且彼此不同的动作姿态：明确双脚/四肢支撑、身体重心、躯干扭转、手臂路径、持物手、头部转角和正在看向的具体对象。禁止全员直立看镜头、同姿势复制、无任务站桩或用“面向中央”替代真实目光。
- 这张图不是某一个秒点的截图，而是同一物理场景内完整剧情的全角色调度总览。凡在该场景剧情前段、中段或后段实际出现的角色都必须同时入图，每个角色只出现一次并采用其代表动作；禁止参考或复刻任何相邻 shot 站位图，也不得用残影或同一人物多个版本表达过程。
- 所有人物与动物都必须受真实地面、水面、座椅或原文接触物支撑；脚掌、爪、腹部和道具不能穿墙、嵌进岩壁、悬空或与场景融为一体。洞口、门框和墙面只作为可通过或遮挡的空间边界，除非原文明写进入，否则任何角色或湾鳄都不得卡在洞壁/墙体上。
- ${topologyEvidence
      ? `垂直地形拓扑优先级高于前／中／后景排布：采用能看见坡坎侧面的侧斜广角，画面必须同时看清上层人物站立平台、陡坡或土石坡坎、下层湿地／泥潭／山脚危险区。上层平台与下层泥潭至少形成一个成年人身高的可见落差：高处角色双脚和完整站立地面位于画面上部，低处角色或动物的头顶仍明显低于高处角色脚底；两层之间必须露出连续坡坎立面，不能只是脚边一条模糊泥线。原文写在高处、坡口、高地的角色必须停在坡顶平台，从上向下观察，开场不得提前走到下坡通道；原文写在坡下、湿地、泥潭、山脚的角色或动物必须完整位于下层。严禁把上下双方排在同一块泥地、同一条海滩、同一条缓坡或仅用远近大小假装高低。原文垂直空间证据：${topologyEvidence}`
      : "若原文明确人物处在不同高度，必须画出真实地面落差与上下视线，不能只靠前后景区分。"}
- 广角机位必须看清${sceneNamesForShot.length ? sceneNamesForShot.join("、") : "当前场景"}的入口、道路/动线、固定陈设、前中后景和人物可移动路径，使该图可直接作为 9:16 视频内部切镜的统一空间底图。
- 人物脸型、发型、体型、服装和配饰严格对应各自人物 Image；场景几何和光源方向严格对应场景 Image；道具只属于原文指定人物，数量、持手和落点准确。
- 参考用户模板的调度语言：高位广角让观众一眼看清完整环境、人物间距、各自任务与交叉视线；只迁移机位和空间可读性，不迁移模板中的办公室、人物、服装或道具。

空间锚点（只控制主构图，不得据此删除场景剧情前后实际出场的角色）：
${keyframeContext.required}
就主构图的关系与结果状态而言，这是唯一允许出现在画面里的动作时点，必须照此画；前段才出场的角色只能以唯一实例补齐，不得改变该时点的结果。

当前场景此前与后续动作均用于收齐角色和确定代表站位；不得把同一角色画成多个时间版本：
${keyframeContext.prior}

专用生图提示词编译依据（只允许读取并表现当前 shot；禁止借用、拼接或预演任何其他 shot 的剧情）：
【当前 shot 完整剧情功能】
${compactStagingNarrativeContext(shot, "current")}

本 shot 开场角色站位账本（仅作为入口，若剧情定格窗口已经发生移动，以移动后的落点为准）：
${positionLedger}
${openingComposition ? `当前时间轴首镜构图补充：${openingComposition}` : ""}

连场要求：
只依据当前 shot 文本建立空间轴线、人物动作和结果状态。相邻 shot 的图片、剧情、动作和人物姿态全部禁止输入本图；不得擅自新增伤情、持物或场景变化。

生成时只画一张连续空间内的完整场景剧情调度总览，不拆成多个画格或残影。先在内部逐人核对“该场景完整出场并集—唯一实例—代表动作—重心—朝向—目光目标—持物/接触—脚下支撑”，全部一致后再出图。

negative: grid, panels, storyboard sequence, comic layout, timeline, any text, name label, caption, subtitle, logo, watermark, duplicate character, cloned person, two copies of the same character, repeated face, mirror duplicate, missing character, cropped head, cropped feet, severe occlusion, lineup pose, standing still facing camera, wrong gaze target, wrong face, wrong costume, wrong scene, mirrored staging, left-right swap, 180-degree line crossing, duplicated prop, wrong holding hand, floating body, floating feet, embedded body, body fused into wall, crocodile stuck in wall, animal emerging from solid rock, impossible contact, colored pencil, pencil sketch, hand-drawn, comic, anime, manga, illustration, oil painting, concept art, 3D render, smooth CG${topologyEvidence ? ", flattened terrain, characters and mud pit on same level, flat beach replacing slope, missing elevation drop" : ""}`;
}

function manualStoryboardImageBindings(references: StoryboardAssetSlot[]) {
  return references.map(
    (slot, index) =>
      `Image ${index + 1}=${kindLabel(slot.kind)}：${slot.entityName}（${basename(slot.imagePath!)}）；只锁定同名实体，禁止身份混用。`,
  ).join("\n") || "无参考图";
}

function chineseNumeral(value: number) {
  return ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"][value] ?? String(value);
}

function manualStoryboardFramePlan(shot: StoryboardShot, count: number) {
  const segments = compactStoryboardSegments(shot.sourceText);
  const plans = storyboardFramePlans(segments);
  const selected: StoryboardFramePlan[] = plans.length >= count
    ? Array.from({ length: count }, (_, index) =>
        plans[Math.round(index * (plans.length - 1) / Math.max(1, count - 1))])
    : [...plans];
  if (count === 9 && selected.length === 8) {
    const ending = selected.at(-1)!;
    const previous = selected.at(-2)!;
    selected.splice(7, 0, {
      ...ending,
      time: previous.time + (ending.time - previous.time) * 0.55,
      role: "结果确认与关系余波",
      action: `先确认动作结果，再捕捉相关人物对结果的直接反应：${compactStoryboardText(ending.action, 72)}`,
    });
    selected[8] = {
      ...ending,
      role: "动作余波与连场出口",
      action: `停在可直接接续下一镜的出口状态：${compactStoryboardText(ending.action, 72)}`,
    };
  }
  return selected.map((plan, index) => {
    const segment = segments[plan.segmentIndex] ?? segments.at(-1);
    const scale = segment?.composition.match(
      /中远景|中全景|大特写|全景|中近景|近景|特写|中景|远景/,
    )?.[0] ?? "中景";
    const camera = compactStoryboardText(segment?.camera ?? "固定", 36);
    return `镜${chineseNumeral(index + 1)}｜${formatStoryboardTime(plan.time)}｜${plan.role}｜${scale}｜${camera}｜${compactStoryboardText(plan.action, 96)}`;
  }).join("\n");
}

function buildWhiteModelStoryboardPrompt(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  omittedPropReferences: StoryboardAssetSlot[] = [],
) {
  return `任务：使用白膜故事板技能，把当前30秒 shot 制作成一张横向16:9、4列×2行的白膜故事板。这是空间与动作可行性预演，不是成片美术图。
段名：${shot.title}

资产绑定：
${manualStoryboardImageBindings(references)}
${omittedPropReferences.length ? `未绑定外观的非关键道具：${omittedPropReferences.map((slot) => slot.entityName).join("、")}` : ""}

群像站位继承（出现“角色群像站位参考图”时强制执行）：
- 群像角色身份索引只回答“谁长什么样”；俯视标注图锁定世界空间中的人物位置、姿态、朝向、距离、家具支撑和摄影机通道；无字电影全景锁定同一场景的正拍视觉关系。三者不能互相替代。
- 九格必须从已确认的世界空间关系出发，再按每格摄影机机位重算画面左右、前后景、遮挡和画外方向；禁止把俯视图的上下左右原样抄进正拍画面。
- 每个C编号对应角色在同一时刻只出现一次；角色因剧情移动时写清起点、路径和终点，未发生移动的角色不得在相邻格漂位或换位。

输出硬锁：
- 恰好八格，从左到右、从上到下；每格保持目标竖屏构图意识，但整板为横向16:9。
- 场景、人物、动物、服装体积和道具全部使用统一哑光灰白低细节模型；中性灰背景、柔和环境光和清楚接触阴影。禁止肤色、彩色纹理、毛孔、电影调色、光斑和成片宣传感。
- 每格必须清楚显示相机方向、人物相对距离、脚下支撑、遮挡、视线、动作方向、道具归属、接触点和动作结果。
- 每个具名角色在单格中只能出现一次；人物数量、左右、朝向、持物手、起止位置和场景固定陈设不得漂移。
- 运动镜头冻结在关键落点，不画透明残影；动作接触必须物理成立，无穿模、悬浮、嵌墙或错误融合。
- 允许功能性中文格头，格式仅为“镜一｜全景｜固定”。画内若出现文字，必须全部是清晰简体中文；禁止英文、拼音、字母、乱码、Logo和水印。

八个关键状态：
${manualStoryboardFramePlan(shot, 8)}

当前 shot 全文：
${shot.sourceText}

验收：逐格核对空间尺度、轴线、屏幕方向、视线、支撑、遮挡、接触、持物和因果顺序。任何一项不成立就返修，不能用漂亮光影掩盖。
负面：照片级材质、彩色纹理、光滑成片CG、角色复制、身份混用、左右互换、越轴、错误持手、穿模、悬浮、透明残影、英文、字母、乱码、Logo、水印。`;
}

function buildLineArtStoryboardPrompt(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  omittedPropReferences: StoryboardAssetSlot[] = [],
) {
  return `任务：使用线稿故事板技能，把当前30秒 shot 制作成一张横向导演线稿故事板，固定3列×3行、恰好九格。优先表达叙事节拍、表演、构图、镜头运动和连续性，不追求精修插画。
段名：${shot.title}

资产绑定：
${manualStoryboardImageBindings(references)}
${omittedPropReferences.length ? `未绑定外观的非关键道具：${omittedPropReferences.map((slot) => slot.entityName).join("、")}` : ""}

输出硬锁：
- 黑白灰粗铅笔线稿，可见手绘笔触和简练明暗块；空间结构足够清楚。禁止真人照片、彩色成片、光滑CG、精修漫画和过密排线。
- 九格从左到右、从上到下；每格一个不可替代的叙事任务，相邻格不得以相同主体、景别、动作和信息重复凑数。
- 人物表演具体可见：重心、肩颈、手势、目光、嘴角、呼吸和关系反应符合剧情；禁止全员站桩看镜头。
- 红色实线箭头只表示人物/道具运动；蓝色实线箭头只表示摄影机运动；橙色虚线只表示光线方向；黑色细线只在必要时表示视线。箭头不得遮住脸、手、接触点或关键道具。
- 每格格头只用简体中文，例如“镜一｜中景｜缓慢推进”。板下字段如出现，只能使用：角色动作、镜头运动、构图/视线、光影/声音、氛围/台词。禁止英文、拼音、字母编号、乱码、Logo、水印和对白气泡。
- 人物身份、服装轮廓、场景几何、固定陈设、光源、道具数量/归属/持手以及轴线必须连续。

九个关键画格：
${manualStoryboardFramePlan(shot, 9)}

当前 shot 全文：
${shot.sourceText}

验收：检查节拍递进、动作因果、轴线、左右方向、表演可读性、箭头语义、道具归属和中文文字。任何英文、乱码或伪文字均判失败。
负面：照片、彩色成片、光滑CG、精修漫画、角色复制、身份混用、镜像站位、越轴、错误持手、无意义箭头、英文、字母、乱码、Logo、水印、对白气泡。`;
}

export function buildStoryboardPrompt(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  omittedPropReferences: StoryboardAssetSlot[] = [],
  continuity?: StoryboardContinuityContext,
) {
  const referenceKind = storyboardReferenceKind(shot);
  if (referenceKind === "white_model") {
    return buildWhiteModelStoryboardPrompt(shot, references, omittedPropReferences);
  }
  if (referenceKind === "line_art") {
    return buildLineArtStoryboardPrompt(shot, references, omittedPropReferences);
  }
  if (referenceKind === "character_staging") {
    return buildCharacterStagingGenerationPrompt(
      shot,
      references,
      omittedPropReferences,
      continuity,
    );
  }
  const imageBindings = references.map(
    (slot, index) =>
      `Image ${index + 1}=${kindLabel(slot.kind)}：${slot.entityName}（${basename(slot.imagePath!)}）`,
  );
  const continuityImageNumber = references.length + 1;
  if (continuity?.previousStoryboardPath) {
    imageBindings.push(
      `Image ${continuityImageNumber}=上一 Shot 八宫格（${basename(continuity.previousStoryboardPath)}），只读取第8格末态`,
    );
  }

  const characterNames = characterOrderForShot(shot);
  const segments = compactStoryboardSegments(shot.sourceText);
  const previousEnding = compactAdjacentAction(
    continuity?.previousShot ?? null,
    "last",
  );
  const nextOpening = compactAdjacentAction(
    continuity?.nextShot ?? null,
    "first",
  );
  const persistentState = compactContinuityState(
    continuity?.stateCueLines ?? [],
  );
  const previousShotLabel = continuity?.previousShot
    ? `SH${String(continuity.previousShot.shotNumber).padStart(3, "0")}`
    : "";
  const nextShotLabel = continuity?.nextShot
    ? `SH${String(continuity.nextShot.shotNumber).padStart(3, "0")}`
    : "";
  const framePlans = storyboardFramePlans(segments);
  const duration = segments.at(-1)?.end ?? 15;
  const frames = framePlans.map((plan, index) => {
    const segment = segments[plan.segmentIndex] ?? segments.at(-1);
    let action = plan.action;
    const segmentSubjects = characterNames.filter((name) =>
      segment?.action.includes(name),
    );
    const compositionSubjects = characterNames.filter((name) =>
      segment?.composition.includes(name),
    );
    const explicitSubject = characterNames.find((name) =>
      action.startsWith(name),
    );
    const dialogueSubject = characterNames.find((name) =>
      new RegExp(
        `${escapeExpression(name)}(?:（[^）]{0,24}）|\\([^)]{0,24}\\))?\\s*[：:]`,
      ).test(action),
    );
    const actionSubjects = characterNames.filter((name) =>
      action.includes(name),
    );
    const subjects = unique(
      explicitSubject
        ? [explicitSubject]
        : dialogueSubject
          ? [dialogueSubject]
        : actionSubjects.length
          ? [actionSubjects[0]]
          : segmentSubjects.length
          ? [segmentSubjects[0]]
          : compositionSubjects.slice(0, 1),
    ).slice(0, 1);
    if (
      subjects.length &&
      !subjects.some((name) => action.includes(name)) &&
      (action.startsWith("他的") || action.startsWith("她的"))
    ) {
      action = `${subjects[0]}的${action.slice(2)}`;
    }
    const scale =
      segment?.composition.match(
        /中远景|中全景|大特写|全景|中近景|近景|特写|中景|远景/,
      )?.[0] ?? "中景";
    const environment = compactStoryboardEnvironment(
      shot,
      segment?.composition ?? "",
    );
    const cameraLanding = compactStoryboardText(
      segment?.camera ?? "按当前叙事任务选择机位",
      54,
    );
    return `格${index + 1}｜${formatStoryboardTime(plan.time)}｜叙事任务：${plan.role}｜竖屏${scale}｜摄影落点：${cameraLanding || "按当前叙事任务选择机位"}｜主语：${subjects.join("、") || "场内主体"}｜关键画格：${compactStoryboardText(action, 88)}｜环境：${environment || sceneNamesForSource(shot.title, shot.sourceText).join("、")}`;
  });

  const omittedProps = omittedPropReferences.map((slot) => slot.entityName);
  return `任务：根据当前 ${duration} 秒 Shot 的完整剧情与摄影时间轴，先做导演拆镜取舍，再生成一张横向9:8、4×2八宫格彩色铅笔分镜母版；每格是一个不可由相邻格替代的竖屏关键画格。
段名：${shot.title}

参考图绑定：
${imageBindings.length ? imageBindings.join("\n") : "无参考图"}
${omittedProps.length ? `未绑定外观的道具：${omittedProps.join("、")}` : ""}

版式与画风：
- 严格4列×2行、恰好8格；从左到右、从上到下；每格内部9:16竖屏，窄白色分隔线。
- 完整写实彩色铅笔画，可见笔触、叠色和纸张纹理；真人比例，非照片、非动漫。
- 参考图只锁定同名人物、动物、场景或道具，禁止身份混用、复制角色或复制道具。
- 八格不是把${duration}秒平均切成八份。必须按空间建立→动作启动→关键接触/信息落点→结果→直接反应→出口组织，删除任何与相邻格同动作、同主体、同景别、同信息的重复画格。
- 景别选择锁：人物剧情默认用中全景、中景、中近景或近景。大全景/全景只用于不可替代的复杂空间地图、长距离路径、包围/孤立、高低差、多人调度、环境规模或整体结果；场景已在上一 shot 或前格建立后禁止重复拉远，改成中全景仍不损失空间信息时必须收紧。
- 摄影变化锁：读取原时间轴的【镜头状态】和切镜接口；运动镜头冻结在动作触发、路径关键点或改变关系后的停止构图。双人对白按剧情交替关系双人镜、过肩/脏框、听者反应、道具落点与新关系构图，禁止连续三格相近景别的固定单人构图，也禁止逐句机械正反打。

前后 Shot 连场锁：
${continuity?.previousShot
    ? `- 前接：格1继承${continuity.previousStoryboardPath ? ` Image ${continuityImageNumber} 第8格` : ` ${previousShotLabel}`}的站位、朝向、持物、服装状态与光线${!continuity.previousStoryboardPath && previousEnding ? `（末态：${previousEnding}）` : ""}；必须换景别、机位或主体，不复制上一格构图。`
    : "- 前接：格1建立场景、人物方向与光线，后续格不无故换轴。"}
${persistentState ? `- 持续状态（以最近变化为准）：${persistentState}` : "- 持续状态：只延续当前画面已确认的持物、站位、服装与环境状态，不自行新增变化。"}
${continuity?.nextShot
    ? `- 后接：格8停在当前 Shot 动作完成后的可接续末态，保持站位、持物与光线可直接进入 ${nextShotLabel}${nextOpening ? `；不得提前执行下一 Shot 的“${nextOpening}”` : ""}。`
    : "- 后接：格8停在当前 Shot 动作完成后的明确末态，不额外预演下一段动作。"}

八个关键瞬间：
${frames.join("\n")}

安全与负面约束：
- 打斗、受伤、倒地与武器均使用克制的彩铅预演表达；若原文必须交代受伤，血液最多只出现一滴或一点，禁止伤口特写、喷溅、流淌、血泊、尸体恐怖化或真实伤害细节，也不得把剧本中的轻伤放大。
- 图内无文字、编号、时间码、对白、字幕、气泡、Logo、水印；不缺头手脚，不多手指，不镜像换位。
no readable text, no panel numbers, no subtitles, no logo, no watermark, no photorealistic image, no anime, no manga, no duplicated character, no duplicated prop, no gore, no blood, no wound detail`;
}

function buildVerboseStoryboardPrompt(
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  omittedPropReferences: StoryboardAssetSlot[] = [],
  continuity?: StoryboardContinuityContext,
) {
  const referenceKind = storyboardReferenceKind(shot);
  if (referenceKind === "white_model") {
    return buildWhiteModelStoryboardPrompt(shot, references, omittedPropReferences);
  }
  if (referenceKind === "line_art") {
    return buildLineArtStoryboardPrompt(shot, references, omittedPropReferences);
  }
  if (referenceKind === "character_staging") {
    return buildCharacterStagingGenerationPrompt(
      shot,
      references,
      omittedPropReferences,
      continuity,
    );
  }
  const characterReferenceNumbers = new Map(
    references
      .map((reference, index) => ({ reference, number: index + 1 }))
      .filter(({ reference }) => reference.kind === "character" || reference.kind === "animal")
      .map(({ reference, number }) => [reference.entityName, number]),
  );
  const propReferenceNumbers = new Map(
    references
      .map((reference, index) => ({ reference, number: index + 1 }))
      .filter(({ reference }) => reference.kind === "prop")
      .map(({ reference, number }) => [reference.entityName, number]),
  );
  const backgroundOnlyCharacters = references
    .filter(
      (reference) =>
        (reference.kind === "character" || reference.kind === "animal") &&
        isBackgroundOnlyStoryboardCharacter(shot, reference.entityName),
    )
    .map((reference) => reference.entityName);
  const principalCharacters = references
    .filter(
      (reference) =>
        (reference.kind === "character" || reference.kind === "animal") &&
        !backgroundOnlyCharacters.includes(reference.entityName),
    )
    .map((reference) => reference.entityName);
  const images = references
    .map(
      (slot, index) => {
        const number = index + 1;
        if (slot.kind !== "character" && slot.kind !== "animal") {
          return `Image ${number} = ${kindLabel(slot.kind)}：${slot.entityName}；${basename(slot.imagePath!)}；只锁定“${slot.entityName}”，不得替代人物身份。`;
        }
        const backgroundOnly = backgroundOnlyCharacters.includes(
          slot.entityName,
        );
        return `Image ${number} = ${slot.kind === "animal" ? "动物" : "人物"}：${slot.entityName}；${basename(slot.imagePath!)}；这是“${slot.entityName}”唯一${slot.kind === "animal" ? "物种、体型、斑纹与配件" : "身份、脸、发型、体型与服装"}参考，其他 Image 不得借用。${
          backgroundOnly
            ? `本 shot 中“${slot.entityName}”仅是隐藏/后景观察角色，只能按原文作为后景轮廓，不得执行挟持、说话、持关键道具或其他主动作。`
            : `原文属于“${slot.entityName}”的对白、动作、站位和持物只能由 Image ${number} 的人物执行，禁止其他人物代演。`
        }`;
      },
    )
    .join("\n");
  const omittedProps = omittedPropReferences
    .map((slot) => slot.entityName)
    .join("、");
  const characterNames = references
    .filter((slot) => slot.kind === "character" || slot.kind === "animal")
    .map((slot) => slot.entityName);
  const sceneNames = references
    .filter((slot) => slot.kind === "scene")
    .map((slot) => slot.entityName);
  const propNames = references
    .filter((slot) => slot.kind === "prop")
    .map((slot) => slot.entityName);
  const continuityImageNumber = references.length + 1;
  const continuityImage = continuity?.previousStoryboardPath
    ? `Image ${continuityImageNumber} = 连场参考：上一段 SH${String(
        continuity.previousShot?.shotNumber ?? 0,
      ).padStart(3, "0")} 的八宫格；${basename(
        continuity.previousStoryboardPath,
      )}；读取第 8 格的空间与动作末态来锁定本 shot 格 1，但必须换主体、景别或机位，禁止复制上一格构图。`
    : "";
  const previousSpeaker = continuity?.previousShot
    ? lastDialogueSpeaker(
        continuity.previousShot.sourceText,
        characterNames,
      )
    : null;
  const reactionCharacters = previousSpeaker
    ? characterNames.filter((name) => name !== previousSpeaker)
    : characterNames;
  const openingCutRule = previousSpeaker
    ? `上一段末尾说话者识别为“${previousSpeaker}”。本 shot 格 1 禁止继续用“${previousSpeaker}”作为与上一格相同或相近景别的画面主体。${
        reactionCharacters.length
          ? `优先切到${reactionCharacters
              .map((name) => `“${name}”`)
              .join("、")}中最符合剧情者的表情、视线或动作反应；即使“${previousSpeaker}”仍在说话，也可让其作为画外音。`
          : `若没有其他角色可切，改用眼神、手部、道具接触、脚步、环境落点或明显不同焦段/机位的特写；不得延续上一格的同人同景别构图。`
      }`
    : `本 shot 格 1 必须与上一段格 8 形成明确剪辑变化：优先切听者反应、视线反打、手部/道具/脚步特写或环境落点；不得重复上一格的同一主体、同一景别和同一构图。`;
  const previousContinuity = continuity?.previousShot
    ? `上一段同场景 shot：SH${String(
        continuity.previousShot.shotNumber,
      ).padStart(3, "0")} ${continuity.previousShot.title}
必须让本 shot 格 1 在真实状态上承接上一段格 8：所有人物仍处在相同的世界空间坐标，保持轴线关系、面对方向、视线目标、身体重心、动作结束姿态、伤情、服装状态，以及道具在哪个人的哪只手、地面或固定位置。只有本 shot 原文明确写出的动作才能改变这些状态，禁止在切 shot 时重置站位、换手、转向、瞬移或让道具复原。
但“状态承接”绝不等于“画面复制”：${openingCutRule}
上一段原文（仅用于承接末态）：
${continuity.previousShot.sourceText}`
    : "本 shot 没有紧邻的同场景上一段；先依据当前场景参考图建立清楚、可延续的空间坐标。";
  const nextContinuity = continuity?.nextShot
    ? `下一段仍在同场景：SH${String(
        continuity.nextShot.shotNumber,
      ).padStart(3, "0")} ${continuity.nextShot.title}
本 shot 格 8 必须停在下一段能够直接接续的动作末态，不得提前完成下一段才发生的动作，也不得无故换轴、换位、换手或改变道具状态。
下一段原文（仅用于设计可衔接末帧）：
${continuity.nextShot.sourceText}`
    : "下一段不是同一场景或不存在；格 8 仍须准确落在当前剧情的动作结果与空间关系上。";
  const cumulativeStateLedger = continuity?.sceneHistoryShots.length
    ? `连续场景累计状态账本（从本场景开始到上一 shot，必须自动延续）：
- 人物状态：伤情部位与程度、血迹/污渍/湿水、衣物破损、疲劳与姿态会持续存在；人物资产图只锁身份和基础服装，禁止把人物恢复成干净、未受伤的初始设定。
- 道具状态：谁拿起了什么、由哪只手持有、如何背/抱/佩戴、是否交接、落点、朝向、开关、点燃/熄灭、完整/破损状态必须持续；只要剧情没有明确放下、换手、交给、丢失、损坏或离场，就必须一直保留到本场景结束。
- 场景状态：门窗开关、火焰烟雾、照明、陷阱、破损、积水、泥泞、脚印和被移动的陈设必须持续；场景资产图只锁基础空间，不能覆盖剧情已经造成的变化。
- 可见性不等于状态消失：首格为了换镜切到其他角色或特写时，画外人物和道具仍保持原状态；它们再次入画时必须正确恢复，不得凭空消失或复原。
- 状态优先级：上一张八宫格格 8 与本场景累计剧情状态 > 人物/场景/道具的干净资产参考图。只有当前 shot 原文明确发生的新动作才能更新账本。

自动检出的持续状态线索：
${continuity.stateCueLines.length ? continuity.stateCueLines.join("\n") : "未检出关键词；仍须从历次八宫格格 8 与完整剧情中检查持物、伤情、衣物、道具和场景变化，禁止默认清零。"}`
    : `本 shot 是当前连续场景的起点：建立人物初始状态、道具归属/左右手/落点以及场景可变状态，后续 shot 必须一直延续到场景结束。`;
  const boundCharacterPattern = characterReferenceNumbers.size
    ? new RegExp(
        [...characterReferenceNumbers.keys()]
          .sort((left, right) => right.length - left.length)
          .map(escapeExpression)
          .join("|"),
        "g",
      )
    : null;
  const bindCharacterReferences = (value: string) =>
    boundCharacterPattern
      ? value.replace(boundCharacterPattern, (name) => {
          const number = characterReferenceNumbers.get(name);
          return `${name}（Image ${number}，仅此身份）`;
        })
      : value;
  const boundPropPattern = propReferenceNumbers.size
    ? new RegExp(
        [...propReferenceNumbers.keys()]
          .sort((left, right) => right.length - left.length)
          .map(escapeExpression)
          .join("|"),
        "g",
      )
    : null;
  const bindPropReferences = (value: string) =>
    boundPropPattern
      ? value.replace(boundPropPattern, (name) => {
          const number = propReferenceNumbers.get(name);
          return `${name}（Image ${number}，全场唯一实例）`;
        })
      : value;
  const bindEntityReferences = (value: string) =>
    bindPropReferences(bindCharacterReferences(value));
  const fixedSpatialLedger = bindEntityReferences(
    section(shot.sourceText, "人物位置") ||
      "原文没有单列人物位置；必须从第一个分秒段建立一次世界坐标，后续各格不得重置。",
  );
  const timedSegments = [...shot.sourceText.matchAll(
    /^(\d{2}:\d{2}(?:\.\d+)?)\s*-\s*(\d{2}:\d{2}(?:\.\d+)?)\s+([\s\S]*?)(?=^\d{2}:\d{2}(?:\.\d+)?\s*-|\n【禁止|$)/gm,
  )].map((match) => ({
    start: timeToSeconds(match[1]),
    end: timeToSeconds(match[2]),
    text: match[3].replace(/\s+/g, " ").trim(),
  }));
  const compactSegments = compactStoryboardSegments(shot.sourceText);
  const framePlans = storyboardFramePlans(compactSegments);
  const duration = compactSegments.at(-1)?.end ?? timedSegments.at(-1)?.end ?? 15;
  const frames = framePlans
    .map(
      (plan, index) => {
        const timedSegment = timedSegments[plan.segmentIndex] ?? timedSegments.at(-1);
        const actionAnchor = bindEntityReferences(plan.action);
        const segmentContext = timedSegment
          ? bindEntityReferences(timedSegment.text)
          : "按原文当前节拍建立画格";
        const cameraLanding = bindEntityReferences(
          compactStoryboardText(
            compactSegments[plan.segmentIndex]?.camera ?? "",
            110,
          ) || "按本格叙事任务选择可解释的机位与停止构图",
        );
        const continuityRule =
          index === 0
            ? `本格负责建立唯一世界坐标基准，严格服从下方“当前 shot 固定世界坐标账本”；人物左右、前后、面对方向、视线目标、相互距离和道具接触一旦建立，不得在格内漂移。`
            : `本格必须从格${index}末帧的原位置和原朝向开始；除非该分秒段明确写出移动、转身或换位，否则所有人物保持相同左右/前后关系、面对方向、视线目标、相互距离、持物手和身体接触。切镜、推拉、焦段变化或反打只改变摄影机，不得重新摆人。`;
        return (
        `格${index + 1}｜${formatStoryboardTime(plan.time)}｜叙事任务：${plan.role}。本格只冻结“${actionAnchor}”这一不可替代瞬间，不得把对应时间段的全部动作塞进同一格，也不得与相邻格复用同一动作阶段、主体和近似构图。明确景别、焦段感、机位侧、人物在固定空间坐标中的左右/前后站位、面对方向、视线、身体重心、手部与道具接触；保持头、手、脚和关键道具在竖屏安全区。${
          index === 0
            ? "若有上一段同场景连场参考，本格必须承接其格 8 的真实状态，但必须通过切听者反应、视线反打、手部/道具/环境特写或明显不同景别与机位完成换镜；禁止复制上一格的同人同景别构图。"
            : index === 7
               ? "本格必须记录动作完成后的精确末态，作为下一 shot 的唯一连场起点。"
               : "与前一格只发生原文允许的时间推进，不得跳轴、瞬移、换手或重置道具。"
        }
空间与视线继承硬锁：${continuityRule}
对应分秒段只作事实边界：${segmentContext}
摄影取帧依据：${cameraLanding}。若原镜运动，冻结在动作触发、路径关键点或关系改变后的停止构图；不得把运镜词当作静态装饰。
该格唯一动作硬锚（不得更换执行者或改成别的动作阶段）：${actionAnchor}`
        );
      },
    )
    .join("\n");
  return `任务：根据下方这一段 ${duration} 秒 shot、完整原剧本和分秒摄影时间轴，先做导演拆镜取舍，再生成该 shot 专属的一张横向 9:8、4×2 八宫格故事板。
段名：${shot.title}
${images || "本 shot 没有保留参考图槽位。"}
${continuityImage}
${omittedProps
  ? `未随本次任务传入参考图的道具：${omittedProps}。这些道具仍须按原 shot 的剧情、位置和动作关系正常呈现，但不做外观一致性硬锁；不得为了匹配这些道具而牺牲人物身份或场景一致性。`
  : ""}

版式硬锁：
- 输出一张横向 9:8 母版，严格 4 列 × 2 行，恰好 8 格。
- 每个内部画面必须保持真实 9:16 竖屏构图，八格等宽等高铺满母版，不得拉宽小格。
- 从左到右、从上到下阅读；使用窄而清晰的白色分隔线。
- 图内禁止任何文字、格号、时间码、对白、字幕、气泡、Logo、水印或随机字符。

画风硬锁：
- 写实彩色铅笔画风格，真人短剧摄影预演质感；可见彩铅笔触、细腻叠色、纸张纹理、真实人体比例与材质。
- 画面是完整的彩色铅笔绘画，不是纯线稿，不是线稿上色；非动漫、非漫画、非厚涂、非油画、非光滑海报、非角色设定表。
- 严格继承原 shot 的光源方向、色温、主补光关系、昼夜、场景几何、服装、道具归属与轴线。
- 参考图只锁定对应实体，禁止相互借脸、借服装、借场景。
- 八格不得按${duration}秒平均采样。必须围绕空间/任务定向、动作启动、关键接触、信息或关系变化、结果、直接反应与出口选择8个不可互换的画格；删除任何与相邻格同动作、同主体、同景别、同信息的重复格。
- 景别选择锁：人物剧情默认使用中全景、中景、中近景或近景。大全景/全景只能承担不可由中全景替代的复杂空间地图、长距离路径、包围/孤立、高低差、多人调度、环境规模或整体结果；同一场景已建立后不得重复全景，不能为了八格“景别丰富”机械拉远。
- 摄影变化锁：完整读取每段【镜头状态】和切镜接口。运动镜头选取能显示动作触发、路径或停止构图的关键瞬间；固定镜头用人物走位、前景、景深或焦点变化重构关系。双人对白必须按剧情适当覆盖关系双人镜、过肩/脏框、听者反应、道具落点和改变后的双人构图；禁止连续三格相近景别、同轴线侧的固定单人构图，禁止逐句机械正反打。

身份、空间与连场硬锁：
- 场景几何锁：${sceneNames.length ? `${sceneNames.join("、")}以对应场景参考图为唯一美术设定；固定建筑/地形结构、入口、道路、前中后景、地面、围栏、植被、材质、光源世界方向和可识别标志物。` : "根据原文建立固定的场景坐标，八格内不得改变空间结构。"}
- 人物身份锁：${characterNames.length ? `${characterNames.map((name) => `${name}=Image ${characterReferenceNumbers.get(name)}`).join("；")}。每个角色分别严格匹配自己 Image 的脸型、五官比例、发型、体型、服装与配饰；单格内同一人物只出现一次。` : "只出现原文明确要求的人物，八格内身份、服装和体型保持不变。"}
- 角色职责锁：先确定原文每句对白、动作、站位、持物和受力的主语，再调用该角色绑定的 Image；角色名、Image 编号、外观和剧情职责是不可拆分的整体，禁止因为服装颜色醒目、构图方便或人物相似而让另一 Image 代演。
- 主动作人物：${principalCharacters.length ? principalCharacters.map((name) => `${name}=Image ${characterReferenceNumbers.get(name)}`).join("；") : "按原文识别"}。属于他们的动作只能由各自 Image 执行。
- 隐藏/后景观察人物：${backgroundOnlyCharacters.length ? backgroundOnlyCharacters.map((name) => `${name}=Image ${characterReferenceNumbers.get(name)}`).join("；") : "无"}。这些人物只可在原文指定时以后景轮廓或观察状态出现，不得替代任何主动作人物，不得抢占对白、挟持、攻击、持关键道具或情绪特写。
- 道具归属锁：${propNames.length ? `${propNames.map((name) => `${name}=Image ${propReferenceNumbers.get(name)}`).join("；")}。每个命名道具在整个世界中只有一个实例；外观、尺寸、落点、持有人和左右手接触必须按剧情连续记录。` : "所有剧情道具都必须保持外观、落点、持有人和左右手接触连续。"}
- 道具数量与手位锁：除非原文明写复数或新增同类道具，每个命名道具在单格内及八格世界中都只能出现一次，禁止复制成两把、在两人手中同时出现或凭空再生。严格按“当前 shot 固定世界坐标账本”和逐格动作锚点执行谁的哪只手持有什么；明确空着的手必须保持空手，禁止为了构图平衡给另一只手添加武器。
- 连场锁：同一场景的连续 shot 共用同一套空间坐标和银幕方向。${continuity?.sharedScenes.length ? `本段连场场景为：${continuity.sharedScenes.join("、")}。` : ""}
- 轴线锁：先在格 1 固定人物左右、景深前后、面对方向、移动方向和视线轴；除非原文明确越轴或换机位，格 2–8 以及下一段开场不得镜像翻转。
- 换镜锁：相邻 shot 的“格 8 → 格 1”必须保持世界状态连续、画面构图变化。上一段末格若以说话者为主体，下一段首格优先切听者反应；台词可继续作为画外音。无听者时切眼神、手部、道具、脚步或环境特写，禁止连续两格使用同一人物、同一景别、同一机位和近似构图。

单 shot 空间、180°轴线与视线硬锁：
- 当前 shot 固定世界坐标账本（这是格 1–8 的共同底图，不是每格重新理解）：
${fixedSpatialLedger}
- 三人或多人关系锁：把每个人记录为“世界区域＋画面左/中/右＋前/中/后景＋面对目标＋视线目标＋与他人距离＋身体/道具接触”的固定元组。当前分秒段没有明确改变哪个字段，就必须原样继承上一格，禁止交换两个人的位置或让人瞬移到另一侧。
- 180°轴线锁：格 1 选定人物关系轴后，格 2–8 的摄影机只能停留在轴线同一侧。允许正反打、过肩、特写和焦段变化，但画面左侧人物持续看向画面右侧目标，画面右侧人物持续看向画面左侧目标；禁止镜像、越轴、左右互换或把正确肩位拍成反肩。
- 视线匹配锁：每个人的眼睛、脸和上身朝向必须共同指向原文指定目标。反打时两人的视线方向必须相反并能在空间中相交；画外目标仍按固定方向保留，禁止所有人看同一侧、看向空处或看错对象。
- 接触关系锁：挟持、搀扶、拥抱、抓腕、持刀抵靠等接触必须连续。前一格中谁在谁身后、哪条手臂绕过哪里、哪只手持何物、刀尖朝向何处，下一格必须保持，除非原文明确出现松手、换手、转身或挣脱。
- 关键道具可读性锁：原文正在驱动危险或动作的道具必须在对应宽景、中景或特写中保持可辨认；不得用手臂、衣服或构图把它完全吞掉，也不得为了让它可见而换手、复制或改变刀尖方向。
- 相邻格状态锁：格 N+1 必须从格 N 的末帧物理状态开始，再推进当前时间点允许的一个动作。景别变化不能当作重新排演；近景或特写看不见的角色仍保留在原世界坐标，再次入画时不得换边、换朝向或改变距离。

${cumulativeStateLedger}

${previousContinuity}

${nextContinuity}

逐格画面分配：
${frames}

原 ${duration} 秒 shot 全文：
${shot.sourceText}

最终媒介复核（优先级高于上方原文中的视觉基调措辞）：
- 原文里的“照片级写实、院线电影、8K、禁止卡通/动漫”等词只用于约束真实人体比例、镜头、光影和材质逻辑，绝不表示输出照片。
- 最终成图必须明显呈现完整的写实彩色铅笔绘画媒介：可见彩铅笔触、叠色颗粒与纸张纹理；禁止生成真人照片、摄影截图或光滑 CG。

安全与负面约束：
仅表现剧情必需动作、人物反应、环境危险和道具接触；血液最多只出现一滴或一点，不表现血腥伤口特写、喷溅、流淌、血泊、尸体恐怖化或身体恐怖变形，也不得把上游轻伤放大。
no photorealistic photo, no live-action still, no smooth CG, no readable text, no panel numbers, no timecodes, no subtitles, no logo, no watermark, no random letters, no poster composition, no anime, no manga, no cartoon, no speech bubbles, no character-sheet layout, no duplicated named character in one panel, no cloned body, no identity mixing, no wrong face, no wrong hairstyle, no wrong costume, no wrong scene, no floating prop, no duplicated prop, no extra weapon, no weapon in both hands, no wrong prop owner, no wrong holding hand, no invisible action prop, no extra fingers, no missing fingers, no cropped hands, no cropped heads, no cropped feet, no broken eyelines, no crossed eyelines, no wrong gaze target, no mirrored staging, no 180-degree line crossing, no reversed screen direction, no left-right position swap, no unexplained character teleport
`;
}

export function writeStoryboardPrompt(
  project: Project,
  shot: StoryboardShot,
  references: StoryboardAssetSlot[],
  omittedPropReferences: StoryboardAssetSlot[] = [],
  continuity?: StoryboardContinuityContext,
) {
  const directory = episodeStoryboardDirectory(
    project,
    shot.episodeNumber,
    shot,
  );
  const episode = `EP${String(shot.episodeNumber).padStart(3, "0")}`;
  const shotName = `SH${String(shot.shotNumber).padStart(3, "0")}`;
  const spec = storyboardReferenceSpec(shot);
  const path = join(
    directory,
    "prompts",
    `${episode}_${shotName}_${spec.fileSuffix}.prompt.md`,
  );
  writeFileSync(
    path,
    buildVerboseStoryboardPrompt(
      shot,
      references,
      omittedPropReferences,
      continuity,
    ),
    "utf8",
  );
  return path;
}

export function selectStoryboardReferences(
  references: StoryboardAssetSlot[],
  limit: number | null = 5,
  reservedSlots = 0,
) {
  const effectiveLimit = limit ?? Number.MAX_SAFE_INTEGER;
  const requiredReferences = references.filter(
    (reference) =>
      reference.kind === "character" || reference.kind === "animal" || reference.kind === "scene",
  );
  const propReferences = references.filter(
    (reference) => reference.kind === "prop",
  );
  const requiredOverflow = requiredReferences.length > effectiveLimit;
  const reservedSlotsGranted = requiredOverflow
    ? 0
    : Math.min(
        reservedSlots,
        Math.max(0, effectiveLimit - requiredReferences.length),
      );
  const remainingPropSlots = Math.max(
    0,
    effectiveLimit - reservedSlotsGranted - requiredReferences.length,
  );

  return {
    references: requiredOverflow
      ? requiredReferences
      : [
          ...requiredReferences,
          ...propReferences.slice(0, remainingPropSlots),
        ],
    omittedPropReferences: propReferences.slice(remainingPropSlots),
    requiredReferences,
    requiredOverflow,
    reservedSlotsGranted,
  };
}

export function writeStoryboardGenerationQueue(
  project: Project,
  episodeNumber: number,
  jobs: Array<{
    shot: StoryboardShot;
    promptPath: string;
    references: StoryboardAssetSlot[];
    omittedPropReferences?: StoryboardAssetSlot[];
    continuity?: StoryboardContinuityContext;
    expectedOutput?: string;
  }>,
  codexThreadId?: string,
) {
  const directory = episodeStoryboardDirectory(project, episodeNumber, jobs[0]?.shot);
  const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
  const kinds = new Set(jobs.map(({ shot }) => storyboardReferenceKind(shot)));
  const queueKind = kinds.size === 1 && kinds.has("character_staging")
    ? "staging-map"
    : kinds.size === 1
      ? "8panel"
      : "visual-reference";
  const queuePath = join(directory, "jobs", `${episode}_${queueKind}_jobs.json`);
  writeFileSync(
    queuePath,
    JSON.stringify(
      {
        schemaVersion: 1,
        episodeNumber,
        rule: "一段 shot 对应一张视觉参考图；无论15秒或30秒，均由用户在八宫格分镜图、角色站位图、线稿故事板中自由选择",
        style: "15秒八宫格使用完整写实彩色铅笔画风；30秒角色站位图使用真人实拍电影剧照风格、16:9真人广角无字单幅；线稿使用16:9黑白3×3铅笔分镜。凡画内有文字，必须全部为简体中文",
        referencePriority:
          "三类手选视觉参考只绑定当前shot的人物、场景与必要道具资产，禁止绑定相邻shot图片；同场景连续八宫格可为上一张分镜预留1个参考位。人物与场景资产必须保留，只省略放不下的道具",
        codexThreadId: codexThreadId ?? null,
        jobs: jobs.map(({
          shot,
          promptPath,
          references,
          omittedPropReferences = [],
          continuity,
          expectedOutput,
        }) => ({
          shotId: shot.id,
          shotNumber: shot.shotNumber,
          title: shot.title,
          referenceKind: storyboardReferenceKind(shot),
          referenceSpec: storyboardReferenceSpec(shot),
          promptPath,
          referenceImages: references.map((reference) => ({
            entityName: reference.entityName,
            kind: reference.kind,
            path: reference.imagePath,
          })),
          omittedPropReferences: omittedPropReferences.map((reference) => ({
            entityName: reference.entityName,
            kind: reference.kind,
            reason: "超过单次5张参考图上限，人物与场景优先",
          })),
          continuity: continuity
            ? {
                sharedScenes: continuity.sharedScenes,
                previousNarrativeShotId:
                  continuity.previousNarrativeShot?.id ?? null,
                previousNarrativeShotNumber:
                  continuity.previousNarrativeShot?.shotNumber ?? null,
                nextNarrativeShotId:
                  continuity.nextNarrativeShot?.id ?? null,
                nextNarrativeShotNumber:
                  continuity.nextNarrativeShot?.shotNumber ?? null,
                previousShotId: continuity.previousShot?.id ?? null,
                previousShotNumber:
                  continuity.previousShot?.shotNumber ?? null,
                previousStoryboardPath:
                  storyboardReferenceKind(shot) === "character_staging"
                    ? null
                    : continuity.previousStoryboardPath,
                sceneHistoryShotNumbers:
                  continuity.sceneHistoryShots.map(
                    (historyShot) => historyShot.shotNumber,
                  ),
                stateCueLines: continuity.stateCueLines,
                nextShotId: continuity.nextShot?.id ?? null,
                nextShotNumber: continuity.nextShot?.shotNumber ?? null,
              }
            : null,
          expectedOutput:
            expectedOutput ??
            join(
              directory,
              `${episode}_SH${String(shot.shotNumber).padStart(3, "0")}_${storyboardReferenceSpec(shot).fileSuffix}.png`,
            ),
        })),
      },
      null,
      2,
    ),
    "utf8",
  );
  return queuePath;
}

export function readStoryboardSource(path: string) {
  return readFileSync(path, "utf8");
}
