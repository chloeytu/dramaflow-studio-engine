const SPEECH_PUNCTUATION = /[\s，。！？：；、,.!?:;‘’“”"'《》〈〉—…·\-]/g;
const PERFORMANCE_CUE = /[（(][^）)\n]{0,40}[）)]/g;

const RAPID_SPEECH = /抢白|连珠炮|急促|飞快|厉声|喝道|怒吼|吼道|喊道|尖叫|打断/;
const SLOW_SPEECH = /哭腔|哽咽|虚弱|迟疑|颤声|气若游丝|有气无力|一字一顿|喘息|低声|喃喃/;
const STRONG_STANDALONE_ACTION = /追逐|追赶|逃跑|狂奔|冲刺|扑向|扑倒|撕打|扭打|搏斗|打斗|交锋|挥拳|出拳|踢(?:向|中)|劈(?:向|中)|砍(?:向|中)|刺(?:向|中)|撞(?:向|上|中)|击中|命中|格挡|闪避|摔倒|跌倒|倒地|坠落|跳下|攀爬|攀上|攀下|翻越|爆炸|坍塌|倒塌|破门|砸碎|撕裂|抢夺|挣脱|拖拽|扛起|背起|救起|咬住|抓伤|袭击/;
const RESULT_ACTION = /露出|揭开|揭露|发现|看清|显现|亮出|掏出|打开|落地|停住|关上|锁上|折断|碎裂|熄灭|昏迷|死亡|消失|交到|递给|接过|夺走|放下|跪下|坐下|起身/;
const PHYSICAL_TRANSITION = /(?:走|跑|冲|退|绕|穿|跨|迈|爬|登|下|上|进入|离开|出去|进来|赶到|来到).{0,18}(?:门口|门外|门内|屋外|屋内|室外|室内|院外|院内|楼上|楼下|洞口|洞内|洞外|另一侧|尽头|入口|出口)/;
const ACTION_STEP_CUE = /检查|移开|移到|拿出|放回|压平|折好|对照|比对|确认|排除|发现|俯身|蹲下|站起|起身|走过|绕过|跨过|越过|前进|后退|停步|停手|侧耳|回头|抬头|低头|握紧|压低|拨开|打开|关上|锁上|递出|接过|收起|放下|记住|等待|盯住/g;
const PARALLEL_ACTION = /看向|望向|抬眼|垂眼|低头|侧头|回头|皱眉|挑眉|眯眼|闭眼|睁眼|笑|哭|抿唇|咬唇|吞咽|吸气|呼气|点头|摇头|握紧|攥紧|松开|拿着|端着|抱着|扶着|整理|擦拭|吃|喝|夹起|放到|递出|接住|坐着|站着|转身|走到|靠近|后退|抬手|伸手|收回|指向/;
const SCRIPT_METADATA = /^(?:第\s*\d+\s*集|人物|场景|时间|地点|道具|视听基调|画面|注|备注|本集钩子)\s*[：:]?/;
const SCENE_HEADING = /^(?:\d+[.-]\d+|\d+\s*[-—]\s*\d+|场景\s*\d+|#+\s*)/;

export const SHOT_CAPACITY_ALGORITHM = "dialogue-action-overlap-v2";

export type ShotCapacityEstimate = {
  algorithm: typeof SHOT_CAPACITY_ALGORITHM;
  spokenCharacters: number;
  dialogueLines: number;
  dialogueSeconds: number;
  parallelActionLines: number;
  parallelActionGrossSeconds: number;
  parallelActionCoveredSeconds: number;
  uncoveredParallelActionSeconds: number;
  standaloneActionLines: number;
  standaloneActionSeconds: number;
  resultReadSeconds: number;
  estimatedSeconds: number;
  dialogueFloorShots: number;
  baselineShotCount: number;
  maximumWithoutBoundaryEvidence: number;
};

function visibleCharacters(value: string) {
  return value
    .replace(PERFORMANCE_CUE, "")
    .replace(SPEECH_PUNCTUATION, "")
    .length;
}

function dialogueRate(line: string) {
  if (SLOW_SPEECH.test(line)) return 4.4;
  if (RAPID_SPEECH.test(line)) return 7;
  return 6;
}

function actionClauses(line: string) {
  return line
    .replace(/^△\s*/, "")
    .split(/[。！？；.!?;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function looksLikeDialogue(line: string) {
  if (SCENE_HEADING.test(line) || SCRIPT_METADATA.test(line)) return null;
  const match = /^([^：:\n]{1,40})[：:](.+)$/.exec(line);
  if (!match) return null;
  return { speaker: match[1].trim(), speech: match[2].trim() };
}

function looksLikeActionLine(line: string) {
  if (!line || SCENE_HEADING.test(line) || SCRIPT_METADATA.test(line)) return false;
  if (/^【[^】]+】$/.test(line)) return false;
  return line.startsWith("△") || !looksLikeDialogue(line);
}

function actionSeconds(clause: string) {
  const characters = Math.max(1, visibleCharacters(clause));
  if (STRONG_STANDALONE_ACTION.test(clause)) {
    return { kind: "standalone" as const, seconds: Math.min(6, Math.max(1.8, characters / 7)), result: 0.7 };
  }
  if (PHYSICAL_TRANSITION.test(clause)) {
    return { kind: "standalone" as const, seconds: Math.min(3.5, Math.max(1.2, characters / 9)), result: 0.3 };
  }
  const actionSteps = clause.match(ACTION_STEP_CUE)?.length ?? 0;
  if (actionSteps >= 3) {
    return { kind: "standalone" as const, seconds: Math.min(4.5, Math.max(1.8, characters / 8)), result: 0.25 };
  }
  if (RESULT_ACTION.test(clause)) {
    return { kind: "standalone" as const, seconds: Math.min(2.4, Math.max(0.8, characters / 12)), result: 0.45 };
  }
  const seconds = Math.min(1.8, Math.max(0.45, characters / (PARALLEL_ACTION.test(clause) ? 16 : 13)));
  return { kind: "parallel" as const, seconds, result: 0 };
}

function scriptBody(text: string) {
  const normalized = text.replace(/\r\n?/g, "\n");
  const marker = normalized.indexOf("【剧本】");
  if (marker < 0) return normalized;
  const after = normalized.slice(marker + "【剧本】".length);
  const end = after.search(/\n【(?:15|30)秒分秒运镜及切镜视频提示词】/);
  return end >= 0 ? after.slice(0, end) : after;
}

/**
 * Estimates performed story capacity without serialising every action after dialogue.
 * Light blocking is covered by speech first; only overflow and actions whose contact,
 * transition, or result must be read independently add to the final duration.
 */
export function estimateShotCapacity(text: string): ShotCapacityEstimate {
  let spokenCharacters = 0;
  let dialogueLines = 0;
  let dialogueSeconds = 0;
  let parallelActionLines = 0;
  let parallelActionGrossSeconds = 0;
  let standaloneActionLines = 0;
  let standaloneActionSeconds = 0;
  let resultReadSeconds = 0;

  for (const rawLine of scriptBody(text).split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const dialogue = looksLikeDialogue(line);
    if (dialogue) {
      const characters = visibleCharacters(dialogue.speech);
      if (!characters) continue;
      spokenCharacters += characters;
      dialogueLines += 1;
      dialogueSeconds += characters / dialogueRate(`${dialogue.speaker}${dialogue.speech}`);
      continue;
    }
    if (!looksLikeActionLine(line)) continue;
    for (const clause of actionClauses(line)) {
      const estimate = actionSeconds(clause);
      if (estimate.kind === "standalone") {
        standaloneActionLines += 1;
        standaloneActionSeconds += estimate.seconds;
        resultReadSeconds += estimate.result;
      } else {
        parallelActionLines += 1;
        parallelActionGrossSeconds += estimate.seconds;
      }
    }
  }

  // Normal replies overlap their breath/eye/hand transitions. A small turn-taking
  // allowance remains, but it must never become one full pause per line.
  if (dialogueLines > 1) dialogueSeconds += Math.min(3, (dialogueLines - 1) * 0.18);
  const parallelCoverBudget = dialogueSeconds * 0.65;
  const parallelActionCoveredSeconds = Math.min(parallelActionGrossSeconds, parallelCoverBudget);
  const uncoveredParallelActionSeconds = Math.max(0, parallelActionGrossSeconds - parallelActionCoveredSeconds);
  const estimatedSeconds = Math.max(
    dialogueSeconds,
    dialogueSeconds + standaloneActionSeconds + resultReadSeconds + uncoveredParallelActionSeconds,
  );
  const dialogueFloorShots = Math.max(1, Math.ceil(dialogueSeconds / 30));
  const baselineShotCount = Math.max(1, Math.ceil(estimatedSeconds / 30));

  return {
    algorithm: SHOT_CAPACITY_ALGORITHM,
    spokenCharacters,
    dialogueLines,
    dialogueSeconds: Number(dialogueSeconds.toFixed(1)),
    parallelActionLines,
    parallelActionGrossSeconds: Number(parallelActionGrossSeconds.toFixed(1)),
    parallelActionCoveredSeconds: Number(parallelActionCoveredSeconds.toFixed(1)),
    uncoveredParallelActionSeconds: Number(uncoveredParallelActionSeconds.toFixed(1)),
    standaloneActionLines,
    standaloneActionSeconds: Number(standaloneActionSeconds.toFixed(1)),
    resultReadSeconds: Number(resultReadSeconds.toFixed(1)),
    estimatedSeconds: Number(estimatedSeconds.toFixed(1)),
    dialogueFloorShots,
    baselineShotCount,
    maximumWithoutBoundaryEvidence: baselineShotCount + 1,
  };
}
