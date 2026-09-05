import type { WardrobeOccasion } from "../shared/types.js";

const AGE_PREFIX = /^(?:(?:默认年龄阶段|当前年龄|少年|青年|中年|老年|幼年|童年|年轻时|年老时|\d{1,3}岁)\s*[·・—–-]\s*)+/;

/**
 * A LOOK title is both the UI label and the saved-card filename. Keep it
 * short, scene-led, and readable outside the application.
 */
export function wardrobeLookLabel(input: {
  sceneTitle?: string;
  sceneText?: string;
  occasion: WardrobeOccasion;
  explicit?: string;
}) {
  const context = `${input.sceneTitle ?? ""}\n${input.sceneText ?? ""}\n${input.explicit ?? ""}`;
  const explicit = input.explicit ?? "";
  if (/私校|校园|校服|学生|Academy|Blackthorne/i.test(context)) return "东海岸私校校服";
  if (/晚礼服|礼服|红毯|酒会|颁奖|典礼|宴会|发布会|舞会/i.test(context)) return "活动礼服";
  if (/睡衣|睡袍|卧室|上床|起床|入睡/i.test(context)) return "睡衣";
  if (/特技|替身|戏服|演出|拍戏|表演|演员|主演|明星|动作戏|安全绳|护具|stunt/i.test(explicit)) return "洛杉矶片场演出服";
  if (/片场|摄影棚|剧组|摄制组|studio/i.test(explicit)) return "片场工作造型";
  // A home scene still wins for a character who is not the one explicitly
  // changing into a costume in that scene.
  if (/居家|家中|公寓|家里|客厅|主卧|卧室|厨房/i.test(context)) return "居家造型";
  if (/片场|摄影棚|剧组|摄制组|studio|特技|替身|戏服|演出|演员|主演|明星|动作戏|安全绳|护具|stunt/i.test(context)) {
    return /特技|替身|戏服|演出|拍戏|表演|演员|主演|明星|动作戏|安全绳|护具|stunt/i.test(context)
      ? "洛杉矶片场演出服"
      : "片场工作造型";
  }
  if (/约会|餐厅|烛光|求婚|告白/i.test(context)) return "约会造型";
  if (/户外|屋顶|球场|街头|公园|码头|追逐|跑向|雨中|登山/i.test(context)) return "户外造型";
  if (input.occasion === "formal") return "活动礼服";
  if (input.occasion === "sleep") return "睡衣";
  if (input.occasion === "home") return "居家造型";
  if (input.occasion === "date") return "约会造型";
  if (input.occasion === "outdoor") return "户外造型";
  if (input.occasion === "work") return "职场造型";
  if (input.occasion === "disguise") return "乔装造型";

  const compactExplicit = explicit
    .replace(AGE_PREFIX, "")
    .replace(/^(?:换上|穿上|套上|改穿|仍穿着|正穿着|穿着)/, "")
    .replace(/[，,。；;].*$/, "")
    .replace(/(?:完整|基础|默认)?(?:连续)?(?:服装|造型)$/, "")
    .trim();
  return compactExplicit && compactExplicit.length <= 18 ? compactExplicit : "日常造型";
}

/** Normalize legacy labels when their cards are moved into the wardrobe library. */
export function normalizedWardrobeLookLabel(
  label: string,
  occasion: WardrobeOccasion,
  description = "",
) {
  return wardrobeLookLabel({ sceneText: `${label}\n${description}`, occasion, explicit: label });
}
