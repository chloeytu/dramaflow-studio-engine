export interface DialogueNaturalnessIssue {
  line: number;
  speaker: string;
  dialogue: string;
  rule: "bookish_wording" | "author_summary" | "over_duration_line" | "fragmented_exchange";
  message: string;
}

export interface DialogueNaturalnessAnalysis {
  score: number;
  dialogueLines: number;
  oralCueRatio: number;
  medianDialogueCharacters: number;
  shortFragmentRatio: number;
  issues: DialogueNaturalnessIssue[];
  errors: string[];
  warnings: string[];
}

const SYSTEM_SPEAKER = /广播|通报|系统|播报|旁白|画外音|字幕/i;
// “不得/禁止”单独出现并不能证明书面腔；像“舍不得”“恨不得”本来就是
// 高频口语，旧规则会把人物的自然反问误判为报告腔。这里只保留真正稳定的
// 公文连接词和流程化表达，命令是否自然交给上下文与朗读审核判断。
const BOOKISH_WORDING = /因此|然而|尽管如此|与此同时|换言之|由此可见|综上|必须确保|予以|实施|进行(?:处理|确认|检查|保存)|完成(?:救治|闭环|处理)|建立(?:规则|机制)/;
const AUTHOR_SUMMARY = /不等于|才算真正|才算真的|才是真正|不靠你逼|让失败也进墙|我们才算赢|一个都不能丢|谁急谁停工|未来一周还是零雨|从今天起.{0,12}都|预报和实测|一人一半|代价还吃得起/;
const ABSTRACT_TERM = /规则|原则|机制|权限|决定权|代价|状态|结果|参数|实测|预报|证据|因果|资源|风险|计划|方案|边界|信任|臣服|关系|选择/g;
const OUTLINE_VERB = /完成|进行|确认|确保|建立|执行|恢复|分配|兑现|推进|形成|实现/;
const ORAL_CUE = /[？！…]|啊|呀|呢|吧|嘛|呗|哎|诶|喂|嘘|怎么|什么|哪|别|行|好|算了|得了|真|还|就|先|快|少|敢|不许|知道|等等|完了/;

function chineseLength(value: string) {
  return (value.match(/[\u3400-\u9fff]/g) ?? []).length;
}

/**
 * A deterministic aid, not a replacement for original-dialogue DNA or read-aloud review.
 * All deterministic findings are advisory. Complete-script benchmarks show that
 * characterful emotional lines can exceed 35 Chinese characters; read-aloud timing,
 * scene intent and the listener's response decide whether a split is needed.
 */
export function analyzeDialogueNaturalness(text: string): DialogueNaturalnessAnalysis {
  const dialoguePattern = /^(?!人物[：:])([^#△【\s][^：:]{0,24})[：:](.+)$/;
  const entries: Array<{ line: number; speaker: string; dialogue: string }> = [];
  const rawLines = text.split(/\r?\n/);
  rawLines.forEach((raw, index) => {
    if (/^视听基调\s*[：:｜|]/.test(raw.trim())) return;
    const match = raw.trim().match(dialoguePattern);
    if (!match) return;
    entries.push({
      line: index + 1,
      speaker: match[1].replace(/[（(][^）)]*[）)]\s*$/, "").trim(),
      dialogue: match[2].trim(),
    });
  });

  const issues: DialogueNaturalnessIssue[] = [];
  for (const entry of entries) {
    if (SYSTEM_SPEAKER.test(entry.speaker)) continue;
    if (BOOKISH_WORDING.test(entry.dialogue)) {
      issues.push({ ...entry, rule: "bookish_wording", message: "使用报告/书面连接词，改成当场反应或命令" });
    }
    if (AUTHOR_SUMMARY.test(entry.dialogue)) {
      issues.push({ ...entry, rule: "author_summary", message: "角色正在替作者总结主题或规则，应改成攻防、追问或可见反应" });
    }
    const abstractTerms = entry.dialogue.match(ABSTRACT_TERM) ?? [];
    if (
      !issues.some((issue) => issue.line === entry.line && issue.rule === "author_summary") &&
      ((abstractTerms.length >= 2 && !/[？！…]/.test(entry.dialogue)) || (abstractTerms.length >= 1 && OUTLINE_VERB.test(entry.dialogue)))
    ) {
      issues.push({ ...entry, rule: "author_summary", message: "抽象名词和规划动词过密，像在念集纲；改成具体人、物、动作和即时后果" });
    }
    if (chineseLength(entry.dialogue) > 35) {
      const length = chineseLength(entry.dialogue);
      issues.push({
        ...entry,
        rule: "over_duration_line",
        message: length > 45
          ? "超过45个汉字，请重点朗读并检查作者讲解或自然分回合点"
          : "超过35个汉字，请真人朗读确认表演时长；不因字数单独退稿",
      });
    }
  }

  const nonSystem = entries.filter((entry) => !SYSTEM_SPEAKER.test(entry.speaker));
  const lengths = nonSystem.map((entry) => chineseLength(entry.dialogue)).sort((a, b) => a - b);
  const medianDialogueCharacters = lengths.length
    ? lengths.length % 2
      ? lengths[(lengths.length - 1) / 2]
      : (lengths[lengths.length / 2 - 1] + lengths[lengths.length / 2]) / 2
    : 0;
  const shortFragmentRatio = nonSystem.length
    ? nonSystem.filter((entry) => chineseLength(entry.dialogue) <= 6).length / nonSystem.length
    : 0;
  for (let index = 1; index < nonSystem.length; index += 1) {
    const previous = nonSystem[index - 1];
    const current = nonSystem[index];
    const between = rawLines.slice(previous.line, current.line - 1);
    const hasVisibleInterruption = between.some((line) => /^\s*△/.test(line));
    if (previous.speaker === current.speaker && !hasVisibleInterruption && (chineseLength(previous.dialogue) <= 8 || chineseLength(current.dialogue) <= 8)) {
      issues.push({
        ...current,
        rule: "fragmented_exchange",
        message: "同一人物连续短句缺少对手反应或动作承接，疑似为凑回合拆句",
      });
    }
  }
  const oralCueRatio = nonSystem.length
    ? nonSystem.filter((entry) => ORAL_CUE.test(entry.dialogue)).length / nonSystem.length
    : 0;
  const errors: string[] = [];
  const warnings: string[] = [];
  const durationIssues = issues.filter((item) => item.rule === "over_duration_line");
  const styleIssues = issues.filter((item) => item.rule !== "over_duration_line");
  if (durationIssues.length) {
    const veryLong = durationIssues.filter((item) => chineseLength(item.dialogue) > 45);
    warnings.push(`有 ${durationIssues.length} 句超过35字（其中 ${veryLong.length} 句超过45字）；请结合原著声音、对手反应和真人朗读复核，不自动阻断：${durationIssues.slice(0, 3).map((item) => `第${item.line}行“${item.dialogue}”`).join("；")}`);
  }
  if (styleIssues.length) {
    warnings.push(`有 ${styleIssues.length} 句疑似书面说明或作者总结；请结合原著人物台词DNA和上下文朗读判断，不自动阻断：${styleIssues.slice(0, 3).map((item) => `第${item.line}行“${item.dialogue}”`).join("；")}`);
  }
  if (nonSystem.length && oralCueRatio < 0.45) {
    warnings.push(`口语反应线索覆盖率仅 ${Math.round(oralCueRatio * 100)}%；请朗读检查问答、打断、省略和即时反应，不要机械添加语气词`);
  }
  if (nonSystem.length >= 8 && shortFragmentRatio > 0.35 && medianDialogueCharacters < 10) {
    warnings.push(`短碎句比例为 ${Math.round(shortFragmentRatio * 100)}%，单句中位数仅 ${medianDialogueCharacters} 字；请对照优秀模板恢复完整的意图—回应—反击链，禁止用拆句凑回合`);
  }
  const score = Math.max(0, Math.round(100 - durationIssues.reduce((sum, item) => sum + (chineseLength(item.dialogue) > 45 ? 5 : 2), 0) - styleIssues.length * 4 - Math.max(0, 0.45 - oralCueRatio) * 30));
  return { score, dialogueLines: entries.length, oralCueRatio, medianDialogueCharacters, shortFragmentRatio, issues, errors, warnings };
}
