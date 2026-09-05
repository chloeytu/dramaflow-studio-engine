import { createHash } from "node:crypto";
import type { WardrobeOccasion } from "../shared/types.js";

export interface WardrobePlannerShot {
  id: string;
  episodeNumber: number;
  shotNumber: number;
  title: string;
  sourceText: string;
  characters: string[];
}

export interface WardrobePlannerLook {
  id: string;
  characterName: string;
  lookCode: string;
  label: string;
  occasion: WardrobeOccasion;
}

export interface WardrobePlannerLockedAssignment {
  shotId: string;
  characterName: string;
  lookId: string;
}

export interface WardrobeLookRequirement {
  key: string;
  characterName: string;
  occasion: WardrobeOccasion;
  label: string;
  description: string;
}

export interface WardrobePlannedAssignment {
  shotId: string;
  characterName: string;
  lookId: string | null;
  requirementKey: string | null;
  occasion: WardrobeOccasion;
  reason: string;
  confidence: number;
  narrativeDay: number;
  locked: boolean;
}

const OCCASION_LABELS: Record<WardrobeOccasion, string> = {
  daily: "日常",
  home: "居家",
  work: "职场",
  date: "约会",
  formal: "正式活动",
  outdoor: "户外",
  sleep: "睡衣",
  disguise: "乔装",
};

const DAY_ADVANCE =
  /(?:次日|翌日|第二天|隔天|第二日|数日后|几天后|[一二两三四五六七八九十百\d]+天后|一周后|数周后|几年后|多年后|时间来到|转眼到了)/;
const WARDROBE_CHANGE =
  /(?:换上|换下|脱掉|穿上|更衣|换装|乔装|改穿|制服替换|礼服替换)/;

export function shotContainsWardrobeTransition(sourceText: string) {
  return WARDROBE_CHANGE.test(sourceText.normalize("NFKC"));
}

export function inferWardrobeOccasion(value: string): WardrobeOccasion {
  const text = value.normalize("NFKC");
  if (/乔装|伪装|假扮|易容/.test(text)) return "disguise";
  if (/睡衣|睡袍|卧室|上床|起床|洗漱|深夜休息/.test(text)) return "sleep";
  if (/约会|相亲|烛光晚餐|浪漫晚餐|见恋人|情侣/.test(text)) return "date";
  if (/婚礼|晚宴|宴会|庆典|发布会|颁奖|舞会|典礼|酒会|红毯|正式活动|礼服/.test(text)) {
    return "formal";
  }
  if (/公司|办公室|工位|会议室|上班|下班|出勤|商务|客户|汇报|职场|制服|工装/.test(text)) {
    return "work";
  }
  if (/家中|家里|客厅|厨房|卧室|书房|公寓|住宅|居家|宅邸|寝宫|寝室/.test(text)) {
    return "home";
  }
  if (/户外|野外|荒野|森林|山地|雪地|海边|沙漠|露营|徒步|登山|训练|战斗|巡逻/.test(text)) {
    return "outdoor";
  }
  return "daily";
}

function sourceChecksum(shots: WardrobePlannerShot[]) {
  const hash = createHash("sha256");
  for (const shot of shots) {
    hash.update(`${shot.id}\u0000${shot.episodeNumber}\u0000${shot.shotNumber}\u0000`);
    hash.update(shot.title);
    hash.update("\u0000");
    hash.update(shot.sourceText);
    hash.update("\u0000");
    hash.update(shot.characters.join("\u0001"));
  }
  return hash.digest("hex");
}

export function buildWardrobeContinuityPlan(input: {
  shots: WardrobePlannerShot[];
  looks: WardrobePlannerLook[];
  lockedAssignments?: WardrobePlannerLockedAssignment[];
}) {
  const shots = [...input.shots].sort(
    (left, right) =>
      left.episodeNumber - right.episodeNumber ||
      left.shotNumber - right.shotNumber,
  );
  const checksum = sourceChecksum(shots);
  const plannerVersion = `wardrobe-v1-${checksum.slice(0, 12)}`;
  const requirements: WardrobeLookRequirement[] = [];
  const assignments: WardrobePlannedAssignment[] = [];
  const locked = new Map(
    (input.lockedAssignments ?? []).map((item) => [
      `${item.shotId}\u0000${item.characterName}`,
      item.lookId,
    ]),
  );
  const looksByCharacter = new Map<string, Array<WardrobePlannerLook & { requirementKey?: string }>>();
  for (const look of input.looks) {
    const values = looksByCharacter.get(look.characterName) ?? [];
    values.push(look);
    looksByCharacter.set(look.characterName, values);
  }
  for (const values of looksByCharacter.values()) {
    values.sort((left, right) => left.lookCode.localeCompare(right.lookCode));
  }

  const lastByCharacter = new Map<
    string,
    { day: number; occasion: WardrobeOccasion; lookKey: string }
  >();
  const rotationByCharacterOccasion = new Map<string, number>();
  let narrativeDay = 1;

  const ensureRequirement = (
    characterName: string,
    occasion: WardrobeOccasion,
  ) => {
    const values = looksByCharacter.get(characterName) ?? [];
    const sameOccasion = values.filter((item) => item.occasion === occasion);
    const index = sameOccasion.length + 1;
    const key = `${characterName}\u0000${occasion}\u0000${index}`;
    const requirement: WardrobeLookRequirement = {
      key,
      characterName,
      occasion,
      label: `${OCCASION_LABELS[occasion]}${String(index).padStart(2, "0")}`,
      description:
        `为${characterName}建立${OCCASION_LABELS[occasion]}场合的第${index}套完整造型；` +
        "脸、年龄感、体型和人物气质继承身份母版，服装、鞋履、发型与配饰作为一个不可拆分阶段锁定。",
    };
    requirements.push(requirement);
    values.push({
      id: "",
      characterName,
      lookCode: `P${String(requirements.length).padStart(3, "0")}`,
      label: requirement.label,
      occasion,
      requirementKey: key,
    });
    looksByCharacter.set(characterName, values);
    return values.at(-1)!;
  };

  for (const shot of shots) {
    const text = `${shot.title}\n${shot.sourceText}`;
    if (DAY_ADVANCE.test(text) && assignments.length) narrativeDay += 1;
    const occasion = inferWardrobeOccasion(text);
    const explicitChange = shotContainsWardrobeTransition(text);
    for (const characterName of shot.characters) {
      const lockedLookId = locked.get(`${shot.id}\u0000${characterName}`);
      if (lockedLookId) {
        const look = input.looks.find(
          (candidate) =>
            candidate.id === lockedLookId && candidate.characterName === characterName,
        );
        if (look) {
          assignments.push({
            shotId: shot.id,
            characterName,
            lookId: look.id,
            requirementKey: null,
            occasion: look.occasion,
            reason: "人工锁定造型",
            confidence: 1,
            narrativeDay,
            locked: true,
          });
          lastByCharacter.set(characterName, {
            day: narrativeDay,
            occasion: look.occasion,
            lookKey: look.id,
          });
          continue;
        }
      }

      const last = lastByCharacter.get(characterName);
      if (last && !explicitChange) {
        const previous = (looksByCharacter.get(characterName) ?? []).find(
          (candidate) => (candidate.id || candidate.requirementKey) === last.lookKey,
        );
        assignments.push({
          shotId: shot.id,
          characterName,
          lookId: previous?.id || null,
          requirementKey: previous?.requirementKey ?? null,
          occasion: previous?.occasion ?? last.occasion,
          reason: `原文未出现换装证据，继承上一 Shot 完整造型（叙事日${narrativeDay}）`,
          confidence: 0.98,
          narrativeDay,
          locked: false,
        });
        continue;
      }

      let compatible = (looksByCharacter.get(characterName) ?? []).filter(
        (candidate) => candidate.occasion === occasion,
      );
      if (explicitChange && last) {
        compatible = compatible.filter(
          (candidate) => (candidate.id || candidate.requirementKey) !== last.lookKey,
        );
      }
      if (!compatible.length) {
        compatible = [...compatible, ensureRequirement(characterName, occasion)];
      }
      const rotationKey = `${characterName}\u0000${occasion}`;
      const previousIndex = rotationByCharacterOccasion.get(rotationKey) ?? -1;
      let selectedIndex = compatible.length === 1 ? 0 : (previousIndex + 1) % compatible.length;
      if (
        compatible.length > 1 &&
        last &&
        (compatible[selectedIndex]!.id || compatible[selectedIndex]!.requirementKey) ===
          last.lookKey
      ) {
        selectedIndex = (selectedIndex + 1) % compatible.length;
      }
      rotationByCharacterOccasion.set(rotationKey, selectedIndex);
      const selected = compatible[selectedIndex]!;
      const selectedKey = selected.id || selected.requirementKey!;
      const reason = explicitChange
        ? `Shot 明确出现换装证据，切换为${OCCASION_LABELS[occasion]}造型`
        : `角色首次出场，使用${OCCASION_LABELS[occasion]}造型`;
      assignments.push({
        shotId: shot.id,
        characterName,
        lookId: selected.id || null,
        requirementKey: selected.requirementKey ?? null,
        occasion,
        reason,
        confidence: explicitChange ? 0.99 : occasion === "daily" ? 0.82 : 0.92,
        narrativeDay,
        locked: false,
      });
      lastByCharacter.set(characterName, {
        day: narrativeDay,
        occasion,
        lookKey: selectedKey,
      });
    }
  }

  return {
    plannerVersion,
    sourceChecksum: checksum,
    requirements,
    assignments,
  };
}
