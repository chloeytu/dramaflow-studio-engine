export const ANIMATED_CONTENT_SAFETY_POLICY = {
  id: "animated-short-drama-minimal-blood-v1",
  summary: "允许打斗和轻微受伤；血液只能作为瞬时、极少量提示，最多表现为一滴或一点。",
  allowed: [
    "渗出一滴血液",
    "嘴角只沾着一点血迹",
    "轻微擦伤",
    "用受力后退、武器脱手、声响、尘土和人物反应表现打斗结果",
  ],
  forbidden: [
    "喷血、飞溅、喷涌或连续流淌",
    "血泊、血滩、满地血、厚血迹或大量失血",
    "伤口、骨骼、断肢、内脏或血肉模糊特写",
    "把原文中的血腥结果在剧本、拆镜或故事板中放大",
  ],
} as const;

export interface AnimatedContentSafetyIssue {
  line: number;
  evidence: string;
  reason: string;
}

const HARD_GORE_PATTERNS: Array<[RegExp, string]> = [
  [/(大量|大口|满口|满脸|满身|满地|一地|遍地|成片|一盆|一滩|一汪|一大片).{0,8}(血|鲜血|血液|血迹|血水)/, "血液呈现超过一滴或一点"],
  [/(血|鲜血|血液|血水).{0,8}(大量|满地|一地|遍地|成片|一盆|一滩|一汪|一大片)/, "血液呈现超过一滴或一点"],
  [/(血水|血泊|血浆|血河|血雾|血层|厚血迹|厚厚的?血|血肉模糊)/, "出现血泊、厚重血迹或血肉化描写"],
  [/(喷血|喷出.{0,4}血|血.{0,4}(喷射|喷涌|喷溅|飞溅|四溅))/, "出现喷射或飞溅血液"],
  [/(血|鲜血|血液|血水).{0,6}(流淌|流成|淌成|横流|汇成|汇流|往下淌)/, "出现连续流淌血液"],
  [/(吐出|咳出|呕出).{0,6}(鲜血|血液|血水)|吐血/, "吐血画面不符合轻微血液上限"],
  [/(断肢|肢解|开膛|内脏外露|斩首|砍头|头颅滚落|劈开.{0,8}头骨|骨头外露)/, "出现身体恐怖或骨骼破坏画面"],
  [/(挑掉|割掉|剜掉).{0,6}(伤口肉|腐肉|烂肉)|伤口肉/, "出现伤口组织处理特写"],
];

const BLOOD_TERMS = /(鲜血|血液|血水|血迹|血痕|流血|渗血|吐血|鼻血|带血|血味|失血|暗血)/;
const MILD_QUALIFIERS = /(一滴|一点|极少|少量|轻微|细小|浅浅|薄薄|米粒大小|仅有|只有|只渗|只沾|微微)/;
const ABSENCE_OR_CESSATION = /(没有|无|不见|未见|不再|止住|已经止住|擦净|清理干净).{0,8}(血|渗血|血迹)|(血|渗血|血迹).{0,8}(止住|停止|不再|擦净|清理干净)/;

function compactEvidence(line: string) {
  const normalized = line.trim().replace(/\s+/g, " ");
  return normalized.length > 120 ? `${normalized.slice(0, 117)}…` : normalized;
}

export function analyzeAnimatedContentSafety(text: string): AnimatedContentSafetyIssue[] {
  const issues: AnimatedContentSafetyIssue[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((line, index) => {
    const normalized = line.trim();
    if (!normalized) return;
    for (const [pattern, reason] of HARD_GORE_PATTERNS) {
      if (pattern.test(normalized)) {
        issues.push({ line: index + 1, evidence: compactEvidence(normalized), reason });
        return;
      }
    }
    if (BLOOD_TERMS.test(normalized) && !ABSENCE_OR_CESSATION.test(normalized) && !MILD_QUALIFIERS.test(normalized)) {
      issues.push({
        line: index + 1,
        evidence: compactEvidence(normalized),
        reason: "血液描写未明确限定为一滴、一点或轻微痕迹",
      });
    }
  });
  return issues;
}

export function animatedContentSafetyText(value: unknown): string {
  const parts: string[] = [];
  const evidenceOnlyKeys = new Set([
    "lastEvidence", "sourceSamples", "sourceBasis", "sourceFunctions", "sourceUseReason",
    "storyFunction", "sourceDestiny", "sourceEvidence", "evidence", "evidenceQuote",
  ]);
  const walk = (item: unknown, key?: string) => {
    // Immutable trace evidence can quote source material that the adaptation explicitly removes.
    // The visual safety gate applies to planned/produced content, not its historical evidence.
    if (key && evidenceOnlyKeys.has(key)) return;
    if (typeof item === "string") parts.push(item);
    else if (Array.isArray(item)) item.forEach((child) => walk(child, key));
    else if (item && typeof item === "object") Object.entries(item).forEach(([childKey, child]) => walk(child, childKey));
  };
  walk(value);
  return parts.join("\n");
}

export function animatedContentSafetyError(issues: AnimatedContentSafetyIssue[]) {
  const first = issues.slice(0, 5).map((issue) => `第${issue.line}行“${issue.evidence}”：${issue.reason}`).join("；");
  const omitted = issues.length > 5 ? `；另有 ${issues.length - 5} 处` : "";
  return `漫剧血液与伤害画面门未通过（允许打斗，血液最多一滴或一点）：${first}${omitted}`;
}
