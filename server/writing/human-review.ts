import type { WritingArtifact, WritingIssue, WritingReview } from "../../shared/types.js";

type DataRecord = Record<string, unknown>;

const LABELS: Record<string, string> = {
  action: "处理动作", activeEpisodes: "生效集数", actorGoal: "角色目标", adaptationRecommendation: "改编建议",
  antagonist: "反派", antagonistMove: "反派动作", audienceLanding: "观众落点", authority: "事实优先级",
  abilityBoundary: "能力边界", approvalRequired: "需要单独批准", approvalStatus: "批准状态", batchStoryCore: "五集故事核心",
  causalAftermath: "后续因果", causalEscalation: "因果升级", characters: "人物", choiceAndCost: "选择与代价",
  climax: "高潮", concreteCost: "具体代价", conflictPattern: "冲突规律", coreConflict: "核心冲突",
  coreEvents: "核心事件", coreEvent: "本集核心事件", corePromise: "本集承诺", desire: "欲望",
  detail: "具体内容", dialogueRules: "台词规则", disposition: "处理结论", downstreamTreatment: "后续处理",
  emotionalExplosion: "情绪爆点", emotionalHook: "情感钩子", emotionalResult: "情绪结果", end: "终点状态",
  endHook: "结尾钩子", endState: "集末状态", entryState: "入口状态", evidence: "原文/剧本证据",
  deadlineEpisode: "截止集数", evidenceQuote: "原文证据", estimatedSeconds: "实估时长", exitDestination: "退出去向", exitState: "出口状态", externalPressure: "外部压力",
  fear: "恐惧", finalAction: "最后动作", formalBodyEvidence: "剧本正文证据", from: "从", functions: "保留功能",
  goal: "本集目标", gratificationBeat: "爽点", gratificationBeats: "爽点设计", gratificationPattern: "爽点规律",
  hiddenThreadAction: "隐线动作", hiddenThreadProgress: "隐线推进", highRiskChanges: "高风险改动",
  informationBoundary: "信息边界", informationRevealed: "揭示信息", inputCost: "投入代价",
  physical: "身体状态", combatProof: "已证明的战力", mysticismBoundary: "玄学边界", identity: "身份",
  trust: "信任状态", restraint: "约束状态", amount: "数量", condition: "现状",
  irreversibleChoice: "不可逆选择", kind: "类型", lastEpisode: "最后出现集", lastEvidence: "最后证据", locations: "地点",
  materialOutcome: "物质结局", migratedToEventIds: "功能迁移", name: "名称", nextEpisodeHook: "下集钩子",
  nextEpisodeObligation: "下集必须兑现", nextSeasonWindow: "第二季窗口", nextUnitHandoff: "下一单元交接",
  normalBehavior: "常态行为", obstacle: "阻碍", openingAnomaly: "开场异常", outcome: "结果",
  outputState: "产出状态", ownerCharacters: "归属人物", participants: "参与人物", payoff: "兑现", permanent: "永久宠物",
  premise: "故事线命题", pressureBehavior: "高压行为", priority: "优先级", protagonistChoice: "主角选择",
  protagonistImpact: "对主角的影响", question: "下集问题", reason: "原因", relationshipOutcome: "关系结局",
  relationshipPattern: "关系规律", relationshipTemperature: "关系温度", requiredAction: "必须完成",
  resolution: "解决方式", resourceDelta: "资源变化", result: "结果", role: "戏剧职责", rule: "规则",
  scenes: "场景与秒数", seasonClosure: "本季闭合", seasonEnd: "季末状态", seasonFunction: "本季功能", selectionReason: "入选理由", setup: "埋设内容", sourceChapterRange: "原文章节",
  sourceCoreTraits: "原著核心特质", sourceDestiny: "原著命运", sourceDeviations: "与原著差异",
  sourceEventAlignment: "原著事件对齐", sourceMode: "取材方式", speechFingerprint: "台词指纹",
  sourceEventIds: "原著事件", stakes: "风险/代价", start: "起点状态", state: "当前状态", status: "状态", storyCore: "故事核心", targetEpisode: "目标集", targetEpisodeRange: "目标集段",
  targetEpisodes: "使用集数", targetSeconds: "目标时长", temporaryAnimals: "临时动物", title: "标题", to: "到", transferTo: "功能归属", treatment: "改编处理",
  trigger: "触发", turn: "价值转折", ultimateConflict: "终极冲突", values: "价值观",
  visibleObjectOrAction: "可见钩子", visualHookPattern: "视觉钩子规律", visualPotential: "视觉潜力", want: "角色想要", whyThisEpisode: "为什么必须是这一集",
  tier: "人物层级", persistence: "使用跨度", externalWant: "角色自己的目标", relationToProtagonists: "与双主角的相互需求",
  mainlineFunctions: "主线功能", concreteInteractions: "具体互动", mainlineChange: "推动了什么", removalCounterfactual: "删除后会损失什么",
  independentSubplotPolicy: "独立支线规则", contrastDetail: "反差细节", agencyPattern: "主动行动规律", memoryPoint: "记忆点",
  conflictDelivery: "冲突怎么落地", payoffDelivery: "爽点怎么落地", comedyMechanism: "笑点机制", seasonEntry: "进入主线", seasonExitOrDestiny: "退出/命运",
  unitWant: "本单元想要", concreteAction: "本单元行动", interactionWithProtagonists: "与主角互动", mainlineFunction: "本单元主线功能", unitEndState: "单元末状态",
  supportingCharacterTurn: "配角关键转变", comedyBeat: "动作喜剧点", reactionCarrier: "谁给出可见反应", payoffType: "爽点类型",
  pressureOrHelpAction: "施压/帮助动作", contrastAndMemoryPoint: "反差与记忆点", dialogueFingerprint: "台词风格", gratificationOrComedyFunction: "爽点/笑点功能",
  activeUnits: "使用单元", entryDesign: "出场设计", exitOrDestiny: "退场/命运", retentionReason: "保留原因",
};

const titleForKind: Record<string, string> = {
  event_graph: "① 原著故事地图（前 1–220 章）",
  calibration: "② 前 35 集剧情交接表",
  canon: "③ 第 36 集起创作守则（Canon）",
  story_kernel: "④ 一句话故事核与四幕二十节拍",
  conflict_architecture: "⑤ 原著宏事件、具体冲突与接力图",
  season_plan: "第一季故事骨架",
  review_architecture: "故事骨架专项审稿",
  adaptation_strategy: "项目改编策略",
  unit_outline: "五集单元与分集集纲",
  cross_unit_review: "跨单元接缝审计",
  episode_outline: "EP36–100 分集集纲",
  episode_scene_plan: "单集分场大纲",
  episode_batch: "五集剧本批次",
};

const CONTENT_CAPACITY_GUIDE = {
  source: "单个原著原子事件120–260字；完整宏事件600–1500字；20个候选宏事件总量不少于12000字",
  calibration: "EP01–60逐集交接并写清已演事件、人物状态、反派/隐线和后续义务",
  canon: "主角每人500–900字；核心对手400–800字；配角250–500字；关系边180–350字",
  season: "完整EP01–100故事骨架5000–10000字；人物关系至少1600字；中程弧正文至少3600字；13个五集单元骨架全文至少13000字，每单元含500–1000字完整故事、次级事件、人物行动链、五集递进和结清接力；结局500–900字",
  strategy: "项目总规则1800–3200字；只有真实调序、合并、改写或原创桥接才单列，每项300–700字",
  unit: "五集完整故事1000–1800字；每集集纲420–700字；五集集纲合计不少于2100字",
  supervision: "单单元审计800–1800字；三单元阶段审计1800–4000字，问题必须绑定证据与修改位置",
  script: "90秒单集表演正文建议650–1200字；内容以完整冲突、动作、表情和自然对话为准，台词字数与回合只提示不硬凑",
  review: "每路五集审稿1500–3500字；四路均须读取五份真实TXT并引用具体证据",
} as const;

function contentCapacityLines(keys: Array<keyof typeof CONTENT_CAPACITY_GUIDE>) {
  return ["## 本环节内容容量标准", ...keys.map((key) => `- ${CONTENT_CAPACITY_GUIDE[key]}`), ""];
}

function architectureReview(data: Record<string, unknown>) {
  const lines = [
    "## 审稿结论",
    `- **结论：** ${data.verdict === "pass" ? "通过，可进入改编策略" : data.verdict === "block" ? "阻断，必须重做上游结构" : "退修，禁止进入改编策略"}`,
    `- **独立性：** ${String(data.reviewerIndependence ?? "—")}`,
    String(data.executiveConclusion ?? "—"),
    "",
    "## 逐项标准审计",
  ];
  list(data.standardAudits).map(record).forEach((audit) => {
    lines.push(
      `### ${audit.auditId ?? "审计项"}｜${audit.dimension ?? "未分类"}｜${audit.verdict ?? "未判定"}`,
      `- **标准：** ${audit.requirement ?? "—"}`,
      ...list(audit.evidence).map(record).map((evidence) => `- **证据｜${evidence.source ?? "来源"} ${evidence.ref ?? ""}：** ${evidence.finding ?? "—"}`),
      audit.issueId ? `- **问题编号：** ${audit.issueId}` : "- **问题编号：** 无",
      "",
    );
  });
  lines.push("## 原著与已演证据");
  const sourceCoverage = record(data.sourceCoverageAudit);
  const history = record(data.historicalContinuityAudit);
  lines.push(
    `- **原著宏事件核查：** ${list(sourceCoverage.macroEventIdsChecked).join("、") || "—"}`,
    `- **缺失或失真：** ${list(sourceCoverage.missingOrDistorted).join("；") || "无"}`,
    `- **原著覆盖结论：** ${sourceCoverage.conclusion ?? "—"}`,
    `- **已演范围：** ${history.approvedEpisodeRange ?? "EP01-60"}`,
    `- **已演义务：** ${list(history.obligationsChecked).join("；") || "—"}`,
    `- **连续性冲突：** ${list(history.conflicts).join("；") || "无"}`,
    `- **连续性结论：** ${history.conclusion ?? "—"}`,
    "",
    "## 结构缺口",
  );
  list(data.issues).map(record).forEach((issue) => lines.push(
    `### ${issue.issueId ?? "未编号"}｜${issue.severity ?? "major"}｜返修 ${issue.rootLayer ?? "上游"}`,
    `- **违反标准：** ${issue.standard ?? "—"}`,
    `- **问题：** ${issue.problem ?? "—"}`,
    `- **证据：** ${list(issue.evidenceRefs).join("；") || "—"}`,
    `- **继续下游的风险：** ${issue.downstreamRisk ?? "—"}`,
    `- **最小返修：** ${issue.minimumRevision ?? "—"}`,
    `- **必须保留：** ${list(issue.preserve).join("；") || "—"}`,
    "",
  ));
  const gate = record(data.downstreamGate);
  lines.push(
    "## 阻断问题",
    `- **改编策略是否放行：** ${gate.adaptationStrategyAllowed ? "是" : "否"}`,
    `- **理由：** ${gate.reason ?? "—"}`,
    "",
    "## 返修层级",
    `- ${list(gate.requiredRevisionLayers).join("、") || "无；本版通过"}`,
    "",
  );
  return lines;
}

function chapterRangeFromIds(value: unknown) {
  const chapters = list(value).flatMap((raw) => [...String(raw).matchAll(/C(\d{4})/g)].map((match) => Number(match[1]))).filter(Boolean);
  if (!chapters.length) return "章节见原著事件索引";
  const start = Math.min(...chapters);
  const end = Math.max(...chapters);
  return start === end ? `原著第${start}章` : `原著第${start}–${end}章`;
}

export function extractedSourceChapterRange(rawValue: unknown) {
  const chapters: number[] = [];
  const chapterNumberKey = /^(?:sourceChapter|sourceChapterStart|sourceChapterEnd|chapterStart|chapterEnd)$/i;
  const chapterListKey = /^(?:sourceChapters|sourceChapterNumbers)$/i;
  const visit = (value: unknown, key = "") => {
    if (typeof value === "number") {
      if (chapterNumberKey.test(key) && Number.isInteger(value) && value > 0) chapters.push(value);
      return;
    }
    if (typeof value === "string") {
      for (const match of value.matchAll(/(?:SE|SS)-C(\d{4})-\d{3}/g)) chapters.push(Number(match[1]));
      if (/chapter/i.test(key)) {
        for (const match of value.matchAll(/\d{1,4}/g)) {
          const chapter = Number(match[0]);
          if (chapter > 0) chapters.push(chapter);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "number" && chapterListKey.test(key) && Number.isInteger(item) && item > 0) chapters.push(item);
        else visit(item, key);
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const [childKey, childValue] of Object.entries(value as DataRecord)) visit(childValue, childKey);
    }
  };
  visit(rawValue);
  const unique = [...new Set(chapters)].filter(Number.isFinite).sort((left, right) => left - right);
  if (!unique.length) return "未标注章节范围";
  const start = unique[0];
  const end = unique[unique.length - 1];
  return start === end ? `第${start}章` : `第${start}–${end}章`;
}

function mediumArcSourceBasis(arc: DataRecord, units: DataRecord[], calibration?: DataRecord) {
  const directRange = extractedSourceChapterRange(arc);
  if (directRange !== "未标注章节范围") return directRange;

  const episodeStart = Number(arc.episodeStart);
  const episodeEnd = Number(arc.episodeEnd);
  const overlappingUnits = units.filter((unit) => {
    const unitStart = Number(unit.episodeStart);
    const unitEnd = Number(unit.episodeEnd);
    return Number.isFinite(episodeStart) && Number.isFinite(episodeEnd) &&
      Number.isFinite(unitStart) && Number.isFinite(unitEnd) &&
      unitStart <= episodeEnd && unitEnd >= episodeStart;
  });
  const calibratedEpisodes = list(calibration?.episodeLedger).map(record).filter((episode) => {
    const episodeNumber = Number(episode.episode);
    return Number.isFinite(episodeStart) && Number.isFinite(episodeEnd) &&
      Number.isFinite(episodeNumber) && episodeNumber >= episodeStart && episodeNumber <= episodeEnd;
  });
  const inferredRange = extractedSourceChapterRange([...calibratedEpisodes, ...overlappingUnits]);
  if (inferredRange !== "未标注章节范围") {
    return `${inferredRange}（旧版产物，由已批准校准/相交五集单元回溯）`;
  }
  return "旧版产物未标注，需补录本段原文章节";
}

const ADAPTATION_OPERATION_NAMES: Record<string, string> = {
  reorder: "调序",
  merge: "合并",
  rewrite: "改写",
  original_bridge: "新增桥接剧情",
};

function record(value: unknown): DataRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as DataRecord : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function label(key: string) {
  return LABELS[key] ?? key;
}

function valueText(value: unknown, depth = 0): string {
  if (value == null || value === "") return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (["string", "number"].includes(typeof value)) return String(value);
  if (Array.isArray(value)) {
    if (!value.length) return "无";
    return value.map((item) => valueText(item, depth + 1)).join("；");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as DataRecord).filter(([, item]) => item != null && item !== "");
    if (depth > 1) return JSON.stringify(value, null, 2);
    return entries.map(([key, item]) => `${label(key)}：${valueText(item, depth + 1)}`).join("；");
  }
  return String(value);
}

function bullets(item: DataRecord, keys: string[]) {
  return keys
    .filter((key) => item[key] != null && item[key] !== "" && (!Array.isArray(item[key]) || (item[key] as unknown[]).length > 0))
    .map((key) => `- ${label(key)}：${valueText(item[key])}`);
}

const EMPTY_MACHINE_TEXT = /^(?:未显式说明|未说明|无|—|null|undefined)$/;

function humanText(value: unknown) {
  if (value == null) return "";
  const text = String(value).replace(/\s+/g, " ").trim();
  return EMPTY_MACHINE_TEXT.test(text) ? "" : text;
}

function clip(value: unknown, max = 88) {
  const text = humanText(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function chapterLabel(event: DataRecord) {
  const start = Number(event.chapterStart ?? 0);
  const end = Number(event.chapterEnd ?? start);
  if (!start) return "原文章节待核";
  return start === end ? `第 ${start} 章` : `第 ${start}–${end} 章`;
}

function eventAction(event: DataRecord) {
  return clip(event.action || event.result || event.evidenceQuote || event.eventKey, 96);
}

function eventStory(event: DataRecord) {
  const parts: string[] = [];
  const goal = humanText(event.actorGoal);
  const action = humanText(event.action);
  const obstacle = humanText(event.obstacle);
  const result = humanText(event.result);
  const cost = humanText(event.cost);
  if (goal && !/本章推进求生处境|未显式出现双主角目标/.test(goal)) parts.push(`想要：${clip(goal, 58)}`);
  if (action) parts.push(`做了：${clip(action, 82)}`);
  if (obstacle && !/EP01–35 正文校准台账为准/.test(obstacle)) parts.push(`受阻：${clip(obstacle, 58)}`);
  if (result && !/进入冻结段溯源索引/.test(result)) parts.push(`结果：${clip(result, 72)}`);
  if (cost) parts.push(`代价：${clip(cost, 48)}`);
  return parts.join("；") || eventAction(event) || "这一处原文需要重新核对。";
}

function chineseDisposition(value: unknown) {
  const values: Record<string, string> = {
    keep: "保留", compress: "合并压缩", rewrite: "重写后保留功能", delete: "删除",
    close_and_fade: "给出小结局后淡出", merge: "并入主线", continue: "继续推进",
    retain: "保留", transfer: "转移功能", remove: "删除",
  };
  const key = humanText(value);
  return (values[key] ?? key) || "待决定";
}

function humanState(state: unknown) {
  return Object.entries(record(state))
    .map(([key, value]) => `${label(key)}：${valueText(value)}`)
    .join("；");
}


function titledRecords(
  heading: string,
  items: unknown,
  title: (item: DataRecord, index: number) => string,
  keys: string[],
) {
  const lines = [`## ${heading}`];
  list(items).forEach((raw, index) => {
    const item = record(raw);
    lines.push(`### ${title(item, index)}`, ...bullets(item, keys), "");
  });
  if (lines.length === 1) lines.push("暂无记录。", "");
  return lines;
}

function reviewAppendix(reviews: WritingReview[], issues: WritingIssue[]) {
  const roleName = { story: "故事节奏", continuity: "原著、台词与连续性", production: "时长、制作与合规", market: "红果市场适配", human: "人工审核" };
  const lines = ["## 审稿证据与遗留问题"];
  if (!reviews.length) lines.push("- 当前产物没有独立专项审稿；请直接审核正文和结构化内容。");
  for (const review of reviews) {
    lines.push(`### ${roleName[review.role]}：${review.verdict === "pass" ? "通过" : review.verdict}`);
    lines.push(`- 审稿时间：${review.createdAt}`);
    lines.push(`- 审稿意见：${review.note || (review.issues.length ? "存在下列证据化问题" : "未发现阻断问题")}`);
    if (review.role === "market" && review.assessment) {
      const scorecard = record(review.assessment);
      lines.push(`- 七维总分：${humanText(scorecard.totalScore) || "未填写"}｜评级：${humanText(scorecard.grade) || "未填写"}｜结论：${humanText(scorecard.verdict) || review.verdict}`);
      for (const dimension of list(scorecard.dimensions).map(record)) {
        lines.push(`- ${humanText(dimension.label) || humanText(dimension.key)}：${humanText(dimension.score)}分｜${humanText(dimension.diagnosis)}`);
      }
    }
    for (const issue of review.issues) lines.push(`- 证据：${valueText(issue)}`);
  }
  if (issues.length) {
    lines.push("### 问题处理台账");
    for (const issue of issues) {
      lines.push(`- ${issue.id}｜${issue.status}｜${issue.severity}｜${issue.episodeNumber ? `EP${String(issue.episodeNumber).padStart(3, "0")}` : issue.sceneRef ?? "全局"}｜证据：${issue.evidence}｜要求：${issue.proposedFix}`);
    }
  } else {
    lines.push("- 当前未发现未解决的证据化问题。");
  }
  return lines;
}

function eventGraphReview(data: DataRecord) {
  const events = list(data.events).map(record);
  const byId = new Map(events.map((event) => [String(event.id), event]));
  const threads = list(data.threads).map(record);
  const threadNames = new Map(threads.map((thread) => [String(thread.id), String(thread.name ?? "未命名故事线")]));
  const scope = record(data.seasonScope);
  const blocks: Array<[number, number]> = [];
  const scopeStart = Number(scope.start ?? 1);
  const scopeEnd = Number(scope.end ?? 220);
  const macroCatalog = list(data.macroEventCatalog).map(record);
  const macroSelection = list(data.macroEventSelection).map(record);
  const macroById = new Map(macroCatalog.map((event) => [String(event.id), event]));
  const selectedInStoryOrder = [...macroSelection]
    .sort((left, right) => Number(left.rank ?? 999) - Number(right.rank ?? 999))
    .map((selection) => macroById.get(String(selection.macroEventId)))
    .filter((event): event is DataRecord => Boolean(event));
  for (let start = scopeStart; start <= scopeEnd; start += 20) blocks.push([start, Math.min(scopeEnd, start + 19)]);
  const lines = [
    ...contentCapacityLines(["source"]),
    "## 这份材料是干什么的",
    "它回答的是“原著前 220 章到底发生了什么、哪些事前后相连”。你不需要审核节点编号，只需要确认：有没有漏掉关键剧情、人物是否写错、前因后果是否颠倒。",
    ...(data.semanticRevision === "2.1" ? ["", "> 🔴 这是旧 Graph V2.1 的可读核对版：可以查看事件内容，但不能批准、不能驱动新的季规划/集纲/剧本。必须重新生成 Graph V2.2 的完整事件与逻辑资产后才能进入创作链。"] : []),
    "",
    `## 一句话看懂第 ${scopeStart}–${scopeEnd} 章`,
    selectedInStoryOrder.length
      ? `故事从“${selectedInStoryOrder[0].title ?? "主角被迫入局"}”出发，经过${selectedInStoryOrder.slice(1, -1).map((event) => `“${event.title ?? "未命名事件"}”`).slice(0, 4).join("、")}等持续升级，最后落到“${selectedInStoryOrder.at(-1)?.title ?? "阶段结果"}”；具体顺序与取舍以本轮真实20项选优为准。`
      : "本轮真实20项选优尚未完成，禁止使用预写故事摘要替代原著扫描结果。",
    "",
    `## ${threads.length} 条主要故事线`,
    "",
  ];
  threads.forEach((thread, index) => {
    const name = String(thread.name ?? "未命名故事线");
    const threadId = String(thread.id);
    const candidates = selectedInStoryOrder.filter((event) => {
      const changes = record(event.stateChanges);
      const combined = `${event.title ?? ""} ${event.plotAdvance ?? ""} ${valueText(event.completeEvent)} ${valueText(event.conflictSystem)}`;
      if (threadId === "THR-MAINLINE") return true;
      if (threadId === "THR-RELATIONSHIP") return list(changes.relationship).length > 0 || /关系|婚|爱|承诺|共同体|守澡|亲吻/.test(combined);
      if (threadId === "THR-RESOURCE") return list(changes.resource).length > 0 || /资源|工具|砖|水泥|石屋|地基|产线|黄金|枪/.test(combined);
      if (threadId === "THR-ABILITY") return list(changes.ability).length > 0 || /心法|突破|反噬|飞刀|能力|武学|内气/.test(combined);
      if (threadId === "THR-ANTAGONIST") return /对手|敌|抢|虎|鳄|猞猁|狼|武装|威胁|攻击|守营/.test(combined);
      return false;
    });
    const maxMilestones = threadId === "THR-MAINLINE" ? 8 : 6;
    const threadMacros = candidates.length <= maxMilestones
      ? candidates
      : Array.from({ length: maxMilestones }, (_, itemIndex) => candidates[Math.round(itemIndex * (candidates.length - 1) / (maxMilestones - 1))]);
    const firstChapter = threadMacros.length ? Math.min(...threadMacros.map((event) => Number(event.chapterStart ?? scopeStart))) : scopeStart;
    const lastChapter = threadMacros.length ? Math.max(...threadMacros.map((event) => Number(event.chapterEnd ?? scopeEnd))) : scopeEnd;
    lines.push(`### ${index + 1}. ${name}（第 ${firstChapter}–${lastChapter} 章）`);
    lines.push(`- **这条线讲什么**：${humanText(thread.premise) || `围绕${valueText(thread.ownerCharacters)}的目标、选择与结果推进。`}`, `- **本轮20项选优中的关键节点**（${candidates.length}项相关，展示${threadMacros.length}项主节点）：`);
    threadMacros.forEach((event) => {
      const complete = record(event.completeEvent);
      lines.push(`  - 第 ${event.chapterStart ?? "?"}–${event.chapterEnd ?? "?"} 章《${event.title ?? "未命名事件"}》：起因是${complete.setup ?? "待核"}；主角选择${complete.choice ?? "待核"}；结果是${complete.outcome ?? "待核"}；余波是${complete.aftermath ?? "待核"}。`);
    });
    if (!threadMacros.length) lines.push("  - 本轮20项选优没有为这条线分配独立完整事件，需要人工判断它应并入哪条主线。");
    lines.push(`- **到本季取材终点的位置**：最后一个入选完整事件记录到第 ${lastChapter} 章。`, "- **后续改编怎么用**：只保留会改变主角选择、关系、资源或因果结果的部分；不再用无关配角事件填充故事线。", "");
  });
  lines.push(
    "## 按章节看故事怎么往前走",
    "以下是**原著事实层**。原著里出现的隼妈、豹妈或其他动物只用于理解原文，不代表短剧会保留；短剧永久宠物仍严格只有小肥、阿花、阿珍。",
    "",
  );
  for (const [start, end] of blocks) {
    const candidates = events.filter((event) => Number(event.chapterStart ?? 0) >= start && Number(event.chapterStart ?? 0) <= end);
    const direct = candidates.filter((event) =>
      ["direct", "causal"].includes(String(event.protagonistRelevance))
      && list(event.participants).map(String).some((name) => ["张煜", "沈酥月"].includes(name)),
    );
    const people = [...new Set(direct.flatMap((event) => list(event.participants).map(String)))];
    const usedThreads = [...new Set(direct.flatMap((event) => list(event.threadIds).map((id) => threadNames.get(String(id))).filter(Boolean)))];
    lines.push(`### 第 ${start}–${end} 章`);
    const chosen = direct.length <= 5 ? direct : [0, .25, .5, .75, 1].map((ratio) => direct[Math.round((direct.length - 1) * ratio)]);
    for (const event of chosen) lines.push(`- ${chapterLabel(event)}：${eventStory(event)}`);
    if (!chosen.length) lines.push("- 这一段没有通过主角因果门的事件；相关配角支线只留在原著索引，不进入短剧主线。");
    if (people.length) lines.push(`- 主要人物：${people.slice(0, 8).join("、")}`);
    if (usedThreads.length) lines.push(`- 主要推进：${usedThreads.slice(0, 4).join("、")}`);
    const usage = end <= 120
      ? "这一段主要已经被前 35 集改编，后续以成片剧情交接表为准。"
      : start <= 140
        ? "这是前 35 集与 EP36 之后的桥接区：先用剧情交接表排除已使用事件，再把剩余功能重新组合，禁止按章号机械续写。"
        : "这是 EP36–100 可重新组合的原著素材，不要求照原章节顺序搬运。";
    lines.push(`- 使用说明：${usage}`, "");
  }
  lines.push(
    "## 完整事件怎么抽、怎么选",
    "- **先全量、后选优**：先把整个取材范围逐章拆成原子证据，再聚合完整事件；没有扫描完最后一章，不允许先报20个结果。",
    "- **事件边界**：同一个主角目标、同一股核心阻力和同一个不可逆结果属于一件事。换章、换场不自动切事件；主角目标改变、冲突兑现或状态不可逆改变才切开。",
    "- **完整性硬门**：必须同时写清起因、触发、主角目标、阻力升级、选择、高潮、结果、后果；缺一项只能合并进别的事件，不能单独占一个名额。",
    "- **主角硬门**：删除这件事后，如果张煜/沈酥月的目标、关系、资源、能力、信息和后续选择都不变，它就是无关支线，直接进入删除台账。",
    "- **评分选优（每项0–5）**：主角相关、因果辐射、剧情推进、冲突、选择代价、情绪冲击、爽点、钩子、视觉潜力、可改编时长、制作可行性，共55分。44分以上优先做核心；36–43分可保留；28–35分只合并取功能；低于28分原则上删除。",
    "- **不是机械取前20名**：还要去除功能重复，并确保最终集合共同承担开局、升级、中点、危机、高潮和结局。选20个时，再按当前全季时长预算分配戏剧权重，而不是平均分时长。",
    "",
    `## 从第 ${scopeStart}–${scopeEnd} 章完整扫描后，最值得你先检查的 20 个事件（完整事件）`,
    "这里的“一件事”必须有起因、冲突、主角选择、高潮、结果和后果，不再拿一句台词或一个动作冒充完整事件。20 个事件是从整个取材范围聚类、比较后选出，不按章节平均抽样。",
    "",
  );
  if (macroSelection.length && macroCatalog.length) {
    macroSelection
      .sort((left, right) => Number(left.rank ?? 999) - Number(right.rank ?? 999))
      .slice(0, 20)
      .forEach((selection, index) => {
        const event = macroById.get(String(selection.macroEventId)) ?? {};
        const complete = record(event.completeEvent);
        const audience = record(event.audienceValue);
        const scores = record(event.scores);
        const conflict = record(event.conflictSystem);
        const gratification = record(event.gratificationEngine);
        const supporting = list(event.supportingCharacterFunctions).map(record);
        const comedy = record(event.comedyEngine);
        lines.push(
          `### ${String(index + 1).padStart(2, "0")}｜第 ${event.chapterStart ?? "?"}–${event.chapterEnd ?? "?"} 章｜${event.title ?? "未命名完整事件"}`,
          `- **原著完整事件**：${[complete.setup, complete.trigger, valueText(complete.escalation), complete.choice, complete.climax, complete.outcome, complete.aftermath].map(humanText).filter(Boolean).join("；")}`,
          `- **为什么与主角有关**：${event.protagonistReason ?? event.protagonistRelevance ?? "未填写"}`,
          `- **冲突双方到底在争什么**：主角要${conflict.protagonistWant ?? "未填写"}；${valueText(conflict.pressureCarriers)}要${conflict.counterWant ?? "未填写"}；双方争夺${conflict.contestedStake ?? "未填写"}，不能同时赢，因为${conflict.whyBothCannotWin ?? "未填写"}。`,
          `- **冲突怎样升级并翻转**：${valueText(conflict.pressureActions)}；主角被迫${conflict.protagonistChoice ?? "作选择"}；可翻盘点是${conflict.reversalOpportunity ?? "未填写"}；后果是${conflict.residualConsequence ?? "未填写"}。`,
          `- **配角怎样推动主线**：${supporting.length ? supporting.map((item) => `${item.characterName ?? "未命名配角"}想要${item.externalWant ?? "—"}，通过“${item.concreteInteraction ?? "—"}”令主线发生“${item.mainlineChange ?? "—"}”`).join("；") : "本事件没有独立配角功能，由对手/环境直接与双主角碰撞。"}`,
          `- **怎样推进剧情**：${event.plotAdvance ?? selection.seasonFunction ?? "未填写"}`,
          `- **爽点完整链**：压制＝${gratification.oppression ?? valueText(audience.gratification)}；误判＝${gratification.audienceMisread ?? "未填写"}；主角筹码＝${gratification.protagonistLeverage ?? "未填写"}；翻盘＝${gratification.reversal ?? "未填写"}；谁看见并反应＝${gratification.visibleReaction ?? conflict.visibleReactionTarget ?? "未填写"}；代价＝${gratification.pricePaid ?? "未填写"}。`,
          `- **笑点机会**：${Object.keys(comedy).length ? `${comedy.setup ?? ""} → ${comedy.characterCollision ?? ""} → ${comedy.visiblePunchline ?? ""}；同时推进：${comedy.storyFunction ?? "—"}` : "无硬塞笑话；需要时由人物反差与动作后果产生。"}`,
          `- **情绪爆点**：${valueText(audience.emotionalPayoff)}`,
          `- **槽点与改编风险**：${valueText(audience.weaknessRisks)}`,
          `- **入选理由**：${selection.selectionReason ?? "未填写"}；综合分 ${scores.total ?? "?"}/55；建议占 ${selection.proposedEpisodeCount ?? "?"} 集。`,
          "",
        );
      });
  } else {
    lines.push(
      "> 🔴 本轮真实完整事件目录或20项选优尚未生成完成。旧代码模板已停用；没有完整扫描、原文证据与评分结果时，页面不会再用示例内容冒充可审核产物。",
      "",
    );
  }
  lines.push(
    "## 逻辑资产审计：真正的人话版因果链、伏笔与回扣",
    "**判断规则**：时间上先发生不等于原因。只有能写清“前一事件产生了什么具体状态，后一事件为什么必须使用这个状态”，并通过“删掉前因，后果是否仍会原样发生”的反事实检查，才允许标记为因果。",
    "",
  );
  const causalLinks = list(data.causalLinks).map(record);
  if (!causalLinks.length) {
    lines.push(
      "> 🔴 当前旧图谱只有事件相邻边，没有通过“驱动机制＋反事实”校验，不能作为因果链驱动新剧本。新版事件图必须重新生成这一部分。",
      "",
    );
  } else {
    lines.push("### 经审计的因果链");
    causalLinks.slice(0, 30).forEach((link) => {
      const from = byId.get(String(link.fromEventId)) ?? {};
      const to = byId.get(String(link.toEventId)) ?? {};
      const counterfactual = record(link.counterfactualTest);
      lines.push(`- ${chapterLabel(from)}“${clip(eventAction(from), 34)}” → **${link.mechanism ?? "未写驱动机制"}** → ${chapterLabel(to)}“${clip(eventAction(to), 34)}”；删掉前因后：${counterfactual.expectedImpactOnTarget ?? "未检查"}`);
    });
    lines.push("");
  }
  const seeds = list(data.seedInventory).map(record);
  lines.push("### 伏笔种子 → 回扣");
  if (!seeds.length) lines.push("- 🔴 旧图谱没有物理化伏笔清单；新版必须逐项标出具体物件、台词或动作，并列出未回扣警告。");
  seeds.slice(0, 40).forEach((seed) => {
    lines.push(`- **${seed.element ?? "未命名种子"}**：${seed.introductionBeat ?? "未写引入"} → ${seed.payoffBeat ?? "尚未回扣"}；功能：${seed.function ?? "未写"}；状态：${seed.status === "Linked" ? "已闭环" : "🔴 有头无尾"}`);
  });
  lines.push("");
  const tempo = record(data.tempoModel);
  lines.push("### 外部动作 / 内部转变双轨");
  if (!Object.keys(tempo).length) {
    lines.push("- 🔴 旧图谱没有双轨节奏数据；新版必须按全取材范围的每 10% 分段记录动作冲突强度，并分别记录张煜、沈酥月的价值观变化。", "");
  } else {
    lines.push(
      `- 外部动作强度（每10%）：${valueText(tempo.actionDensity)}`,
      `- 张煜内部弧：${valueText(record(tempo.internalArcs).张煜)}`,
      `- 沈酥月内部弧：${valueText(record(tempo.internalArcs).沈酥月)}`,
      `- 节奏诊断：${tempo.pacingDiagnosis ?? "未填写"}`,
      "",
    );
  }
  lines.push("", "## 两位主角的行动线");
  for (const name of ["张煜", "沈酥月"]) {
    const owned = events.filter((event) => list(event.participants).map(String).includes(name));
    const chosen = owned.length <= 3 ? owned : [owned[0], owned[Math.floor((owned.length - 1) / 2)], owned[owned.length - 1]];
    lines.push(`### ${name}`, chosen.map((event) => `${chapterLabel(event)}：${clip(eventAction(event), 48)}`).join(" → ") || "暂无行动记录。", "");
  }
  lines.push("## 动物去留（只看结论）");
  for (const raw of list(data.animalFunctionTransfers)) {
    const item = record(raw);
    lines.push(`- **${item.sourceAnimal ?? "未命名动物"}**：${chineseDisposition(item.disposition)}${humanText(item.transferTo) ? `；功能交给 ${item.transferTo}` : ""}${item.approvalRequired ? "；变更前必须由你确认" : ""}`);
  }
  lines.push(
    "",
    "## 机器校验信息（不需要逐项阅读）",
    `- 原著共扫描 ${valueText(data.parsedChapterCount)} 章；本季使用第 ${scopeStart}–${scopeEnd} 章。`,
    `- 原子事件：${events.length}；原文证据：${list(data.sourceSpans).length} 处；旧关系边：${list(data.edges).length} 条；完整宏观事件：${macroCatalog.length} 个。`,
    `- 完整性校验：${valueText(data.verification)}`,
    "",
  );
  return lines;
}

function calibrationReview(data: DataRecord) {
  const dna = record(data.styleDna);
  const transition = record(data.ep35TransitionSnapshot);
  const benchmark = record(data.qualityBenchmark);
  const lines = [
    ...contentCapacityLines(["calibration"]),
    "## 这份材料是干什么的",
    "它把已经成片的 EP01–35 变成后续能接得上的交接单：前面演到了哪里、谁还没退场、哪些钩子必须在 EP36–40 还清。它不会修改你的前 35 集。",
    "",
    "## 前35集项目交接与历史观察",
    "前35集只负责回答人物、关系和剧情事实接不接得上；其中前10集的抓人方法作为历史观察保留，但后续剧本表达与对白统一向用户提供的三部优秀完整剧本模板看齐。",
    ...list(benchmark.hardBenchmarks).slice(0, 14).map((raw) => {
      const item = record(raw);
      return `- **${item.metric ?? "质量项"}**：${item.threshold ?? "待填写"}；检查方法：${item.test ?? "待填写"}`;
    }),
    "",
    "### 前10集逐集已有处理（仅供衔接，不作对白金标）",
    ...list(benchmark.episodeProfiles).map((raw) => {
      const item = record(raw);
      return `- **EP${String(item.episode ?? 0).padStart(2, "0")}**：冲突＝${clip(item.coreConflict, 68)}；可见变化 ${list(item.visibleSituationChanges).length} 次；结尾钩子＝${clip(item.endHook, 52)}`;
    }),
    "",
    "## 前 35 集形成的短剧风格",
    `- 一句话故事内核：${valueText(dna.storyCore)}`,
  ];
  lines.push(...bullets(dna, ["conflictPattern", "gratificationPattern", "relationshipPattern", "visualHookPattern", "dialogueRules"]), "");
  lines.push("## EP35 结束时，画面里真实留下了什么");
  for (const raw of list(transition.characters)) {
    const item = record(raw);
    lines.push(`- **${item.name ?? "未命名人物"}**：${humanState(item.state)}`);
  }
  lines.push("", "### 关系和物资");
  for (const raw of list(transition.relationships)) {
    const item = record(raw);
    lines.push(`- ${item.from ?? "?"} → ${item.to ?? "?"}：${item.state ?? "待核"}`);
  }
  for (const raw of list(transition.resources)) {
    const item = record(raw);
    lines.push(`- ${item.name ?? "未命名物资"}：${item.amount ?? "数量未盘点"}；${item.condition ?? "状态待核"}`);
  }
  lines.push("", "## EP36 开场必须马上接住的事情");
  for (const raw of list(transition.openHooks)) {
    const item = record(raw);
    lines.push(`- 最晚 EP${item.deadlineEpisode ?? "?"}：${item.setup ?? "待补充"}`);
  }
  lines.push("", "## 前 35 集旧反派和隐线怎么收");
  for (const raw of list(data.legacyThreadLedger)) {
    const item = record(raw);
    lines.push(`### ${valueText(item.characters)}`,
      `- 前面演到：${item.lastEvidence ?? "证据待核"}`,
      `- 处理方式：${chineseDisposition(item.disposition)}，最晚 EP${item.deadlineEpisode ?? "?"}`,
      `- 最后一场要做什么：${item.finalAction ?? "待设计"}`,
      `- 收完以后：${item.emotionalResult ?? "待设计"}；${item.exitDestination ?? "去向待定"}`, "");
  }
  lines.push("## 必须修正或偿还的连续性问题");
  for (const raw of list(data.repairObligations)) {
    const item = record(raw);
    lines.push(`- **最晚 EP${item.deadlineEpisode ?? "?"}**：${item.requiredAction ?? "待处理"}（依据：${clip(item.evidence, 90)}）`);
  }
  lines.push("", "## 已发现的前集矛盾，以哪个版本为准");
  for (const raw of list(data.conflicts)) {
    const item = record(raw);
    lines.push(`- ${clip(item.evidence, 82)} → **后续统一按：${item.resolution ?? "等待你决定"}**`);
  }
  lines.push("", "## EP01–35 剧情接力表（供查漏，不必逐条批准）");
  list(data.episodeLedger).forEach((raw) => {
    const item = record(raw);
    lines.push(`- **EP${String(item.episode ?? 0).padStart(3, "0")}**：${clip(item.coreEvents, 70)}${humanText(item.nextEpisodeHook) ? `；结尾留下：${clip(item.nextEpisodeHook, 52)}` : ""}`);
  });
  lines.push("");
  return lines;
}

function canonReview(data: DataRecord) {
  const decisions = list(data.mainlineDecisions).map(record);
  const counts = new Map<string, number>();
  decisions.forEach((item) => counts.set(String(item.treatment), (counts.get(String(item.treatment)) ?? 0) + 1));
  const lines = [
    ...contentCapacityLines(["canon"]),
    "## 这份材料是干什么的",
    "它是 EP36 以后所有季规划、集纲和剧本共同遵守的事实手册。你审核的重点不是字段是否齐全，而是人物有没有写歪、宠物有没有写错、前 35 集留下的坑有没有明确还法。",
    "",
    "## 一眼看懂：后续创作的硬规则",
    `- **原行动归属不迁移**：${record(data.protagonistGate).test ?? "先保留原行动者、动机、动作与后果；只有获批后才能改写或删除。"}`,
    `- **永久宠物只有三个**：${valueText(record(data.petCanon).permanent)}。${valueText(record(data.petCanon).forbidden)}可按原著野生身份出场，但不得变成常驻宠物；不允许新增第四只永久宠物。`,
    "- **前 35 集已经成片的事实优先**；简介、标题和人物表与正式场景冲突时，以正式场景正文为准。",
    "- **原著是人物底盘和命运护栏，不是不可调序的流水账**；为了剧情精彩可以合并、调序、增删事件，但必须补好因果。",
    "",
  ];
  const characterCanon = list(data.fullNovelCharacterCanon).map(record);
  const retainedCharacters = characterCanon.filter((item) => !["source_only_deleted"].includes(String(record(item.adaptationRole).tier ?? "")));
  const deletedCharacters = characterCanon.filter((item) => String(record(item.adaptationRole).tier ?? "") === "source_only_deleted");
  const tierLabels: Record<string, string> = {
    protagonist: "主角", core_opponent: "核心对手", arc_opponent: "阶段对手", supporting_ally: "盟友型配角",
    supporting_rival: "竞争型配角", witness_reaction: "见证/反应配角", information_resource: "信息/资源配角",
    legacy_exit: "前35集待收束人物", pet_companion: "动物伙伴",
  };
  lines.push(
    "## 人物小传：主角、对手和有效配角",
    "删除的只是与双主角没有互动、也不改变主线结果的独立支线。保留配角必须有自己的目标和主动行动，并通过阻碍、带价帮助、信息/资源筹码、关系选择、伏笔兑现或可见反应推动张煜与沈酥月。",
    "",
  );
  for (const item of retainedCharacters) {
    const role = record(item.adaptationRole);
    lines.push(`### ${item.name ?? item.characterId ?? "人物"}`,
      `- **人物层级**：${tierLabels[String(role.tier)] ?? role.tier ?? "待定"}；使用跨度：${role.persistence ?? "待定"}`,
      `- 真正想要：${item.desire ?? "待核"}`,
      `- 最害怕：${item.fear ?? "待核"}`,
      `- 平时怎么做事：${item.normalBehavior ?? "待核"}`,
      `- 压力下会犯什么错：${item.pressureBehavior ?? "待核"}`,
      `- **与主角怎么发生剧情**：${valueText(role.relationToProtagonists)}`,
      `- **具体要做什么**：${valueText(role.concreteInteractions)}`,
      `- **推动主线的结果**：${role.mainlineChange ?? "待核"}；删掉会损失：${role.removalCounterfactual ?? "待核"}`,
      `- **冲突/爽点/笑点职责**：${role.conflictDelivery ?? "待核"}；${role.payoffDelivery ?? "待核"}；${role.comedyMechanism ?? "待核"}`,
      `- **反差和记忆点**：${role.contrastDetail ?? "待核"}；${role.memoryPoint ?? "待核"}`,
      `- 台词应该怎么说：${item.speechFingerprint ?? "待核"}`,
      `- 原著最终命运：${item.sourceDestiny ?? "待核"}`,
      `- 本季怎么进、怎么出：${role.seasonEntry ?? "待核"} → ${role.seasonExitOrDestiny ?? "待核"}`,
      `- 绝对不能乱改：${valueText(item.highRiskChanges)}`, "");
  }
  if (deletedCharacters.length) lines.push(`> 原著另有 ${deletedCharacters.length} 名人物被标为“仅原著存在/删除独立支线”。他们若承载必要信息，必须把功能迁移给上面的保留角色，不能整段照搬。`, "");
  lines.push("## EP35 结束时的人物和关系");
  for (const raw of list(data.characters)) {
    const item = record(raw);
    lines.push(`- **${item.name ?? "人物"}**：${humanState(item.state)}`);
  }
  for (const raw of list(data.relationships)) {
    const item = record(raw);
    lines.push(`- **${item.from ?? "?"} → ${item.to ?? "?"}**：${item.state ?? "待核"}`);
  }
  lines.push("", "## 能力与战斗边界");
  for (const raw of list(data.abilities)) {
    const item = record(raw);
    lines.push(`- **${item.owner ?? "?"}｜${item.name ?? "能力"}**：${item.rule ?? "边界待核"}`);
  }
  lines.push("", "## 眼下真正能用的物资和地点");
  for (const raw of list(data.resources)) {
    const item = record(raw);
    lines.push(`- **${item.name ?? "资源"}**：${item.amount ?? "数量未盘点"}；${item.condition ?? "状态待核"}`);
  }
  for (const raw of list(data.locations)) {
    const item = record(raw);
    lines.push(`- **${item.name ?? "地点"}**：${item.state ?? "状态待核"}`);
  }
  lines.push("", "## EP36–40 必须兑现的坑");
  for (const raw of list(data.foreshadowing)) {
    const item = record(raw);
    lines.push(`- 最晚 EP${item.deadlineEpisode ?? "?"}：${item.setup ?? "伏笔待核"}`);
  }
  for (const raw of list(data.repairObligations)) {
    const item = record(raw);
    lines.push(`- 最晚 EP${item.deadlineEpisode ?? "?"}：${item.requiredAction ?? "待处理"}`);
  }
  lines.push("", "## 需要你判断对不对的冲突结论");
  for (const raw of list(data.conflicts)) {
    const item = record(raw);
    lines.push(`- ${clip(item.evidence, 88)} → **建议统一为：${item.resolution ?? "等待你决定"}**`);
  }
  lines.push(
    "",
    "## 机器统计（不需要逐项阅读）",
    `- 原著全书已扫描：${valueText(data.fullNovelScan)}`,
    `- 原著事件处理：${[...counts].map(([key, count]) => `${chineseDisposition(key)} ${count} 项`).join("；")}`,
    "",
  );
  return lines;
}

function hybridSeasonAnchorReview(data: DataRecord, calibration?: DataRecord) {
  const arcs = list(data.mediumArcs).map(record);
  const units = list(data.unitBriefs).map(record);
  const people = list(data.relationshipDestinies).map(record);
  const protagonists = list(data.protagonists).map(record);
  const dispositions = list(data.sourceMacroEventDisposition).map(record);
  const decisionNames: Record<string, string> = { keep: "保留", move: "调序", merge: "合并", delete: "删除" };
  const arcCharacters = arcs.reduce((sum, arc) => sum + humanText(arc.story).length, 0);
  const unitCharacters = units.reduce((sum, unit) => sum + valueText(unit).length, 0);
  const lines = [
    ...contentCapacityLines(["season"]),
    "## 一句话故事核心",
    String(data.oneSentenceStoryCore ?? "—"),
    "",
    "## 整季故事发动机",
    `- **双方共同要完成的事：** ${data.seasonCoreConflict ?? "—"}`,
  ];
  protagonists.forEach((person) => {
    lines.push(
      `- **${person.name ?? "主角"}的外部目标：** ${person.externalGoal ?? "—"}`,
      `- **${person.name ?? "主角"}的内部变化：** ${person.internalArc ?? "—"}`,
      `- **说话方式：** ${person.dialogueVoice ?? "—"}`,
    );
  });
  lines.push("", "## 完整季故事骨架");
  arcs.forEach((arc, index) => {
    lines.push(
      `### 第${index + 1}段｜EP${String(arc.episodeStart ?? "?").padStart(3, "0")}–EP${String(arc.episodeEnd ?? "?").padStart(3, "0")}｜${arc.title ?? "未命名故事弧"}`,
      `- **原文依据：** ${mediumArcSourceBasis(arc, units, calibration)}`,
      String(arc.story ?? "—"),
      `- **外部事件发生了什么变化：** ${arc.externalTurn ?? "—"}`,
      `- **人物内心与关系发生了什么变化：** ${arc.internalTurn ?? "—"}`,
      "",
    );
  });
  lines.push("## 原著完整宏事件", "下面按原著完整宏事件逐条说明，不把机器事件编号当成人类说明。", "");
  dispositions.forEach((item, index) => {
    lines.push(
      `### ${index + 1}. ${chapterRangeFromIds(item.macroEventId)}｜${decisionNames[String(item.decision ?? "")] ?? item.decision ?? "待判断"}｜安排到${item.assignedUnitId ?? "本季不展开"}`,
      `- **保留的剧情作用：** ${item.retainedFunction ?? "—"}`,
      `- **为什么这样处理：** ${item.reason ?? "—"}`,
      "",
    );
  });
  lines.push("## 人物关系图谱｜这个人是谁、想要什么、怎样推动主角、最后去哪");
  people.forEach((person) => {
    lines.push(
      `### ${person.character ?? "人物"}｜${person.level ?? "待分类"}`,
      `- **和双主角是什么关系：** ${person.relationToProtagonists ?? "—"}`,
      `- **在剧情里具体做什么：** ${person.stageFunction ?? "—"}`,
      `- **本季命运与退场方式：** ${person.destiny ?? "—"}`,
      "",
    );
  });
  lines.push("## 13个五集故事单元｜EP036–100（其中U01–U05只记录已演历史，U06–U13驱动新稿）");
  units.forEach((unit) => {
    lines.push(
      `### ${unit.unitId ?? "单元"}｜EP${String(unit.episodeStart ?? "?").padStart(3, "0")}–EP${String(unit.episodeEnd ?? "?").padStart(3, "0")}`,
      `- **五集完整故事：** ${unit.unitSynopsis ?? "—"}`,
      `- **阶段故事核心：** ${unit.storyCore ?? "—"}`,
      `- **谁和谁争什么：** ${unit.coreConflict ?? "—"}`,
      `- **观众情绪抓手：** ${unit.emotionalHook ?? "—"}`,
      `- **从什么状态开始：** ${unit.entryState ?? "—"}`,
      `- **五集结束后留下什么具体后果：** ${unit.exitState ?? "—"}`,
      `- **对应原著：** ${chapterRangeFromIds(unit.sourceEventIds)}；事件索引 ${valueText(unit.sourceEventIds)}`,
      "",
      "#### 原文次级事件如何加密主冲突",
    );
    list(unit.secondaryEventLines).map(record).forEach((eventLine, index) => lines.push(
      `- **事件${index + 1}｜${eventLine.dramaticFunction ?? "未分类"}：** ${eventLine.setup ?? "—"} → ${eventLine.pressureAction ?? "—"} → ${eventLine.payoff ?? "—"}；状态变化：${eventLine.stateChange ?? "—"}`,
    ));
    lines.push("", "#### 人物为什么此时进场，连续做了什么");
    list(unit.characterActionChains).map(record).forEach((chain) => lines.push(
      `- **${chain.character ?? "人物"}｜EP${list(chain.activeEpisodes).join("/EP")}：** ${chain.entryCause ?? "—"}；想要${chain.characterWant ?? "—"}；行动：${list(chain.activeActions).join("→") || "—"}；主线改变：${chain.mainlineChange ?? "—"}；交接：${chain.exitOrHandoff ?? "—"}`,
    ));
    lines.push("", "#### 五集逐集递进");
    list(unit.episodeProgression).map(record).forEach((episode) => {
      const hook = record(episode.endHook);
      lines.push(
        `- **EP${String(episode.episode ?? "?").padStart(3, "0")}：** 兑现${episode.previousHookPayoff ?? "—"}；目标${episode.goal ?? "—"}；反动作${episode.pressureAction ?? "—"}；转向${episode.turnOrNewLeverage ?? "—"}；情绪${episode.emotionalTurn ?? "—"}；不可逆变化${episode.stateChange ?? "—"}；集末${hook.visibleActionOrObject ?? "—"}迫使${hook.resultCausesNext ?? "—"}`,
      );
    });
    const handoff = record(unit.unitHandoff);
    lines.push(
      "",
      `- **第五集结清证据：** ${handoff.closureProof ?? "—"}`,
      `- **同集引出的下一人物/事件：** ${handoff.nextPersonOrEvent ?? "—"}`,
      `- **为什么必须立刻发生：** ${handoff.ignitionMechanism ?? "—"}`,
      "",
    );
  });
  lines.push("## 三次全季预期重置");
  list(data.expectationResets).map(record).forEach((item) => {
    lines.push(
      `### EP${item.nearEpisode ?? "?"}附近`,
      `- **观众原本以为：** ${item.establishedExpectation ?? "—"}`,
      `- **哪一个动作打破预期：** ${item.breakAction ?? "—"}`,
      `- **建立的新期待：** ${item.strongerExpectation ?? "—"}`,
      `- **原著依据：** ${chapterRangeFromIds(item.sourceSupport)}`,
      "",
    );
  });
  lines.push("## EP01–60已演状态与EP61唯一入口", String(data.ep01To60State ?? "—"), "", `- **EP61必须从这里开始：** ${data.ep61Entry ?? "—"}`, "");
  lines.push("## 结局设计", String(data.endingDesign ?? "—"), "");
  lines.push(
    "## 完整性与字数审计",
    `- 中程故事弧正文合计：${arcCharacters}字（推荐3600–6500字；每段300–650字）。`,
    `- 13个五集单元骨架全文合计：${unitCharacters}字（硬门至少13000字；每单元完整故事500–1000字，另含事件/人物/逐集/接力链）。`,
    `- 人物关系：${people.length}人（必须包含双主角、核心/阶段对手、有效配角与三宠）。`,
    `- 原著宏事件处置：${dispositions.length}条（本季范围必须至少20条）。`,
    "",
  );
  return lines;
}

function adaptationStrategyReview(data: DataRecord) {
  const decisions = list(data.structuralDecisions).map(record);
  const counts = new Map<string, number>();
  decisions.forEach((item) => counts.set(String(item.operation ?? "unknown"), (counts.get(String(item.operation ?? "unknown")) ?? 0) + 1));
  const lines = [
    ...contentCapacityLines(["strategy"]),
    "## 这份改编策略解决什么",
    String(data.projectCore ?? "—"),
    "",
    "## 原著哪些必须保留",
    String(data.sourceLoyaltyRule ?? "—"),
    "",
    "## 哪些地方允许为了更精彩而改",
    String(data.dramatizationRule ?? "—"),
    "",
    "## 什么支线才允许删除",
    String(data.protagonistBranchDeletionGate ?? "—"),
    "",
    "## 本项目的冲突和爽点发动机",
    ...bullets(record(data.conflictEngine), ["primary", "emotional", "auxiliary", "order"]),
    "",
    "## 台词怎样写",
    String(data.dialogueVoicePolicy ?? "—"),
    "",
    "## 动作、表情和画面怎样写",
    String(data.visualPerformancePolicy ?? "—"),
    "",
    "## 本季到底改动了什么",
    `- 共 ${decisions.length} 项真实结构改动：${[...counts].map(([key, count]) => `${ADAPTATION_OPERATION_NAMES[key] ?? key}${count}项`).join("、") || "无"}。普通保留和普通删减不在这里凑数。`,
    "",
  ];
  decisions.forEach((decision, index) => {
    const operation = ADAPTATION_OPERATION_NAMES[String(decision.operation ?? "")] ?? decision.operation ?? "改编";
    lines.push(
      `### ${index + 1}. ${operation}｜${chapterRangeFromIds(decision.sourceEventIds)}｜安排到EP${list(decision.targetEpisodes).join("、EP")}`,
      `- **原著原本怎么演：** ${valueText(decision.sourceOrder)}`,
      `- **短剧改成怎么演：** ${valueText(decision.adaptedOrder)}`,
      `- **具体增加、删除、合并或调了什么：** ${decision.exactChange ?? "—"}`,
      `- **为什么必须在这里改：** ${decision.whyNeededHere ?? "—"}`,
      `- **不改会有什么具体问题：** ${decision.ifUnchanged ?? "—"}`,
      `- **原著哪些功能仍然保留：** ${valueText(decision.preservedSourceFunctions)}`,
      `- **涉及的原著事件索引：** ${valueText(decision.sourceEventIds)}`,
    );
    list(decision.characterIntegrity).map(record).forEach((item) => {
      lines.push(`- **${item.character ?? "人物"}的人设保护：** 原著驱动力是“${item.sourceDrive ?? "—"}”；改编后用“${item.preservedByAction ?? "—"}”保住。`);
    });
    list(decision.continuityRepairs).map(record).forEach((item) => {
      lines.push(`- **因果补缝：** 移动/破坏了“${item.brokenOrMovedLink ?? "—"}”，在EP${item.payoffEpisode ?? "?"}前用“${item.repairBeat ?? "—"}”补回。`);
    });
    lines.push("");
  });
  lines.push("## 绝对不能改坏的项目事实");
  list(data.protectedCanon).forEach((item) => lines.push(`- ${valueText(item)}`));
  const ruleCharacters = [data.projectCore, data.sourceLoyaltyRule, data.dramatizationRule, data.protagonistBranchDeletionGate, data.dialogueVoicePolicy, data.visualPerformancePolicy]
    .reduce<number>((sum, value) => sum + humanText(value).length, 0);
  const decisionCharacters = decisions.reduce((sum, item) => sum + humanText(item.exactChange).length + humanText(item.whyNeededHere).length + humanText(item.ifUnchanged).length, 0);
  lines.push(
    "",
    "## 完整性与字数审计",
    `- 项目总规则正文：${ruleCharacters}字（推荐800–1800字）。`,
    `- ${decisions.length}项结构改动的核心说明：${decisionCharacters}字；每项完整人读说明推荐450–1100字。`,
    "- 只有真实结构改动才写理由；普通保留、压缩和无关支线删除由原著分配表呈现，不生成模板化理由。",
    "",
  );
  return lines;
}

function seasonReview(data: DataRecord, calibration?: DataRecord) {
  if (list(data.mediumArcs).length && list(data.unitBriefs).length) return hybridSeasonAnchorReview(data, calibration);
  const relation = record(data.relationshipGraph);
  const cast = record(data.castSystem);
  const ending = record(data.endingDesign);
  const roleName: Record<string, string> = {
    protagonist: "主角",
    core_opponent: "核心反派/核心对手",
    arc_opponent: "阶段对手",
    witness_reaction: "见证型配角",
    information_resource: "信息/规则型配角",
    pet_companion: "固定宠物",
  };
  const lines = [
    ...contentCapacityLines(["season"]),
    "## 一句话故事核心",
    String(data.oneSentenceStoryCore ?? "—"),
    "",
    "## 本季质量与事实依据",
    "- **表达质量标尺：用户提供的三部完整优秀剧本模板（共208集）**。后续对齐其剧本格式、单集容量、场景动作、完整问答链、冲突推进、爽点闭环和具体末钩。",
    "- **事实连续性依据：EP01–35 正式场景正文**。人物状态、三宠、反派和隐线衔接不得被原著或简介反向覆盖。",
    "",
    "## 整季故事发动机",
    String(data.storyEngine ?? "—"),
    "",
    "## 完整季故事骨架",
    String(data.fullSeasonStorySkeleton ?? "—"),
    "",
    "## 原著完整宏事件",
  ];
  list(data.sourceMaterialAllocation).forEach((raw) => {
    const item = record(raw);
    lines.push(
      `### ${item.macroEventId ?? "原著事件"}｜${item.title ?? "未命名事件"}｜${item.chapterRange ?? "章节待核"}`,
      `- **短剧位置：** ${item.episodeRange ?? "待分配"}`,
      `- **处理方式：** ${item.usage ?? "—"}`,
      `- **在本季承担什么：** ${item.storyFunction ?? "—"}`,
      ...(list(item.structuralDecisionIds).length ? [`- **涉及结构性改编：** ${valueText(item.structuralDecisionIds)}`] : []),
      "",
    );
  });
  lines.push("## 人物关系图谱｜人物层级、行为逻辑和命运");
  list(relation.nodes).forEach((raw) => {
    const item = record(raw);
    lines.push(
      `### ${item.name ?? item.id ?? "人物"}｜${roleName[String(item.tier ?? "")] ?? item.tier ?? "待分类"}`,
      `- **原著/前35集身份：** ${item.originalIdentity ?? "—"}`,
      `- **想要什么，为什么这样做：** ${item.wantAndLogic ?? "—"}`,
      `- **怎样推动主线：** ${item.mainlineFunction ?? "—"}`,
      `- **台词口吻：** ${item.dialogueStyle ?? "—"}`,
      `- **本季变化与结局：** ${item.seasonPath ?? "—"}`,
      "",
    );
  });
  lines.push("## 人物关系怎样一步步变化");
  list(relation.edges).forEach((raw) => {
    const item = record(raw);
    lines.push(
      `### ${item.from ?? "?"} → ${item.to ?? "?"}｜${item.relationshipType ?? "关系"}`,
      `- **开始：** ${item.startState ?? "—"}`,
      `- **互相需要与冲突：** ${item.mutualNeedAndConflict ?? "—"}`,
    );
    list(item.concreteProgression).forEach((step, index) => lines.push(`${index + 1}. ${valueText(step)}`));
    lines.push(`- **结束：** ${item.endState ?? "—"}`, "");
  });
  lines.push(
    "## 人物关系总说明（人话版）",
    String(data.relationshipHumanGuide ?? "—"),
    "",
    "## 配角与对手怎样推动主线",
    `- **保留标准**：${cast.retentionRule ?? "必须与双主角产生因果互动并改变主线。"}`,
    `- **删除标准**：${cast.deletionRule ?? "只删除脱离双主角独立运转、删后主线不变的支线。"}`,
    "",
    ...titledRecords("核心/阶段对手", cast.coreOpponents, (item) => String(item.character ?? "对手"), ["tier", "sourceBasis", "relationToProtagonists", "externalWant", "pressureOrHelpAction", "mainlineFunctions", "contrastAndMemoryPoint", "dialogueFingerprint", "gratificationOrComedyFunction", "activeUnits", "entryDesign", "exitOrDestiny", "retentionReason", "removalCounterfactual"]),
    ...titledRecords("有效配角", cast.supportingCharacters, (item) => String(item.character ?? "配角"), ["tier", "sourceBasis", "relationToProtagonists", "externalWant", "pressureOrHelpAction", "mainlineFunctions", "contrastAndMemoryPoint", "dialogueFingerprint", "gratificationOrComedyFunction", "activeUnits", "entryDesign", "exitOrDestiny", "retentionReason", "removalCounterfactual"]),
    ...titledRecords("前35集待收束人物", cast.legacyCharacters, (item) => String(item.character ?? "旧人物"), ["relationToProtagonists", "pressureOrHelpAction", "mainlineFunctions", "activeUnits", "exitOrDestiny", "retentionReason"]),
    ...titledRecords("旧反派和旧线收束", data.legacyThreadDispositionPlan, (item) => String(item.threadId ?? "旧线"), ["lastEvidence", "action", "targetEpisode", "finalAction", "emotionalResult", "causalAftermath", "exitDestination", "reason"]),
    "## 原著台词 DNA｜人物声音第一依据",
    "- 先用原著逐字台词确定人物说话方式，再用三部优秀模板校准完整问答链、抢话、动作穿插和攻防节奏。完整口语句不因‘太完整’判错；35字只作朗读提醒，45字以上重点复核。",
    "",
  );
  list(data.dialogueDna).forEach((raw) => {
    const item = record(raw);
    lines.push(`### ${item.character ?? "人物"}`, `- **声音指纹：** ${item.speechFingerprint ?? "—"}`, `- **写作规则：** ${item.usageRule ?? "—"}`, "- **原著逐字样本：**");
    list(item.sourceSamples).slice(0, 8).forEach((rawSample) => {
      const sample = record(rawSample);
      lines.push(`  - C${sample.chapter ?? "?"}：“${sample.quote ?? ""}”（${sample.chineseCharacters ?? "?"}字）`);
    });
    lines.push("");
  });
  lines.push("## 10段中程故事弧｜连续覆盖EP001–100");
  list(data.arcs).forEach((raw) => {
    const item = record(raw);
    const range = record(item.sourceChapterRange);
    lines.push(
      `### ${item.arcId ?? "故事弧"}｜EP${String(item.episodeStart ?? "?").padStart(3, "0")}–EP${String(item.episodeEnd ?? "?").padStart(3, "0")}｜${item.name ?? ""}｜${item.targetSeconds ?? "?"}秒`,
      `- **完整弧故事：** ${item.arcSynopsis ?? "—"}`,
      `- **核心冲突：** ${item.coreConflict ?? "—"}`,
      `- **因果推进：** ${valueText(item.causalProgression)}`,
      `- **主角选择：** ${item.protagonistChoice ?? "—"}`,
      `- **高潮与兑现：** ${item.climaxAndPayoff ?? "—"}`,
      `- **情感转变：** ${item.emotionalTurn ?? "—"}`,
      `- **代价与余波：** ${item.costAndResidue ?? "—"}`,
      `- **交给下一弧：** ${item.nextArcHandoff ?? "—"}`,
      `- **原文依据：** 第${range.start ?? "?"}–${range.end ?? "?"}章；原著宏事件 ${valueText(item.sourceMacroEventIds)}`,
      "",
    );
  });
  lines.push("## 13个五集故事核心｜EP036–100");
  list(data.fiveEpisodeUnits).forEach((raw) => {
    const item = record(raw);
    const range = record(item.sourceChapterRange);
    lines.push(
      `### ${item.unitId ?? "单元"}｜EP${String(item.episodeStart ?? "?").padStart(3, "0")}–EP${String(item.episodeEnd ?? "?").padStart(3, "0")}｜${item.title ?? ""}`,
      `- **五集完整故事：** ${item.unitSynopsis ?? "—"}`,
      ...bullets(item, ["storyCore", "coreConflict", "emotionalHook", "flatVersionToKill", "unitDilemma"]),
      `- **原著取材：** C${range.start ?? "?"}–${range.end ?? "?"}；${valueText(item.sourceMacroEventIds)}`,
      `- **为什么这样改：** ${item.sourceUseReason ?? "—"}`,
      "- **五集逐集骨架：**",
    );
    list(item.episodeSkeletons).forEach((rawEpisode) => {
      const episode = record(rawEpisode);
      lines.push(
        `#### EP${String(episode.episode ?? "?").padStart(3, "0")}`,
        `- **本集核心事件：** ${episode.coreEvent ?? "—"}`,
        `- **情绪爆点：** ${episode.emotionalExplosion ?? "—"}`,
        `- **结尾钩子：** ${episode.endHook ?? "—"}`,
        "",
      );
    });
  });
  lines.push(...titledRecords("全剧情感走向曲线", data.emotionalCurve, (item) => String(item.unitId ?? "单元"), ["externalPressure", "relationshipTemperature", "turn", "audienceLanding"]));
  lines.push("## 结局设计", ...bullets(ending, ["ultimateConflict", "protagonistChoice", "materialOutcome", "relationshipOutcome", "antagonistAndThreadClosure", "seasonClosure", "nextSeasonWindow"]), "### EP096–100完整结局动作链", String(ending.fullEndingSequence ?? "—"), "");
  lines.push(...titledRecords("人物命运保护", data.characterDestinyMap, (item) => String(item.character ?? "人物"), ["sourceDestiny", "seasonEnd", "protected"]));
  lines.push(
    "## 完整性与字数审计",
    `- 整季故事骨架：${String(data.fullSeasonStorySkeleton ?? "").length}字（要求4200–9000字）。`,
    `- 人物关系人话说明：${String(data.relationshipHumanGuide ?? "").length}字（要求1000–3200字）。`,
    `- 中程故事弧：${list(data.arcs).length}段，必须连续覆盖EP001–100。`,
    `- 五集故事单元：${list(data.fiveEpisodeUnits).length}个，每单元完整摘要300–800字。`,
    `- 原著事件分配：${list(data.sourceMaterialAllocation).length}条；原著台词DNA：${list(data.dialogueDna).length}组。`,
    `- 第一季：${data.seasonDurationSeconds ?? "?"}秒；前35集：${data.first35DurationSeconds ?? "?"}秒；EP36–100：${data.remainingDurationSeconds ?? "?"}秒；分集预算${list(data.episodeBudgets).length}集。`,
    "",
  );
  return lines;
}

function unitOutlineReview(data: DataRecord) {
  const opponent = record(data.opponent);
  const interaction = record(data.humanMainlineInteraction);
  const spine = record(data.fiveBeatSpine);
  const lines = [
    ...contentCapacityLines(["unit"]),
    `## ${data.unitId ?? "五集单元"}｜EP${String(data.batchStart ?? "?").padStart(3, "0")}–EP${String(data.batchEnd ?? "?").padStart(3, "0")}`,
    "",
    "## 五集故事核心",
    String(data.storyCore ?? "—"),
    "",
    "## 完整五集故事",
    String(data.unitStory ?? "—"),
    "",
    "## 谁和谁争什么",
    `- **核心冲突：** ${data.coreConflict ?? "—"}`,
    `- **主角不可兼得的选择：** ${data.protagonistDilemma ?? "—"}`,
    `- **情感钩子：** ${data.emotionalHook ?? "—"}`,
    `- **对手：** ${opponent.name ?? "—"}；想要的是：${opponent.contraryDesire ?? "—"}`,
    "- **对手逐集怎样施压：**",
    ...list(opponent.pressureActions).map((item, index) => `  ${index + 1}. ${valueText(item)}`),
    "",
  ];
  if (Object.keys(interaction).length) {
    lines.push(
      "## 人类角色怎样撞进双主角主线",
      `- **人物与身份：** ${interaction.character ?? "—"}｜${interaction.role ?? "—"}`,
      `- **原著依据：** ${interaction.sourceBasis ?? "—"}`,
      `- **在哪几集主动行动：** EP${list(interaction.activeEpisodes).join("、EP")}`,
      `- **与双主角怎样发生直接或因果碰撞：** ${interaction.interactionWithProtagonists ?? "—"}`,
      `- **人物主动做了什么：** ${interaction.activeAction ?? "—"}`,
      `- **主线因此改变什么：** ${interaction.mainlineChange ?? "—"}`,
      `- **如果删掉会损失什么：** ${interaction.removalCounterfactual ?? "—"}`,
      "",
    );
  }
  lines.push(
    "## 五段戏剧脊柱",
    `1. **点燃：** ${spine.ignition ?? "—"}`,
    `2. **加压：** ${spine.pressure ?? "—"}`,
    `3. **转向：** ${spine.turn ?? "—"}`,
    `4. **代价或假胜：** ${spine.costOrFalseWin ?? "—"}`,
    `5. **高潮兑现：** ${spine.climaxPayoff ?? "—"}`,
    "",
    "## 五张分集集纲",
  );
  list(data.episodes).map(record).forEach((episode) => {
    lines.push(
      `### EP${String(episode.episode ?? "?").padStart(3, "0")}｜原著第${episode.sourceChapterStart ?? "?"}–${episode.sourceChapterEnd ?? "?"}章｜${episode.targetSeconds ?? "?"}秒`,
      String(episode.outline ?? "—"),
      `- **本集核心事件：** ${episode.coreEvent ?? "—"}`,
      `- **主导戏剧问题：** ${episode.dominantDramaticQuestion ?? "—"}`,
      `- **情绪爆点：** ${episode.emotionalExplosion ?? "—"}`,
      `- **结尾具体后果：** ${episode.endConsequence ?? "—"}`,
      `- **下一集必须承接：** ${episode.nextEpisodeObligation ?? "—"}`,
      "",
    );
  });
  lines.push(
    "## 单元因果交接",
    `- **入口：** ${data.entryState ?? "—"}`,
    `- **出口：** ${data.exitState ?? "—"}`,
    `- **交给下一单元：** ${data.nextUnitObligation ?? "—"}`,
    "",
    "## 完整性与字数审计",
    `- 五集完整故事：${humanText(data.unitStory).length}字（要求450–800字）。`,
    `- 五张集纲：${list(data.episodes).map(record).reduce((sum, item) => sum + humanText(item.outline).length, 0)}字（要求合计1500–2100字，每集300–420字）。`,
    "",
  );
  return lines;
}

function crossUnitReview(data: DataRecord) {
  const lines = [
    ...contentCapacityLines(["supervision"]),
    "## 人类可读监督结论",
    String(data.reviewSummary ?? "—"),
    "",
    "## 本次审了哪些五集单元",
    `- ${valueText(data.reviewedUnitIds)}`,
    "",
    "## 单元接缝",
  ];
  list(data.seamChecks).map(record).forEach((item) => {
    lines.push(
      `### ${item.fromUnit ?? "上单元"} → ${item.toUnit ?? "下单元"}｜${item.verdict ?? "待判断"}`,
      `- **上一单元的结果怎样导致下一单元：** ${item.causalHandoff ?? "—"}`,
      `- **连续性问题：** ${valueText(item.continuityProblems)}`,
      "",
    );
  });
  lines.push(
    "## 因果链审计",
    String(data.causalityAudit ?? "—"),
    "",
    "## 连续性",
    String(data.continuityAudit ?? "—"),
    "",
    "## 重复结构指纹",
    String(data.repetitionAudit ?? "—"),
    ...(list(data.repeatedFingerprintFindings).length ? list(data.repeatedFingerprintFindings).map((item) => `- ${valueText(item)}`) : ["- 未发现达到退回阈值的重复结构。"]),
    "",
    "## 原著事件覆盖",
    String(data.sourceCoverageAudit ?? "—"),
    `- ${valueText(data.sourceCoverageProblems)}`,
    "",
    "## 对手与配角连续性",
    String(data.antagonistAudit ?? "—"),
    `- ${valueText(data.antagonistContinuityProblems)}`,
    "",
    "## 通过后下一步",
    String(data.nextAction ?? "—"),
    "",
    "## 监督结论",
    `- **${String(data.verdict ?? "待判断").toUpperCase()}**`,
    "",
  );
  return lines;
}

function outlineReview(data: DataRecord) {
  const lines = [
    ...contentCapacityLines(["unit"]),
    "## 集纲总览",
    `- 共 ${list(data.episodes).length} 集；事件分配 ${list(data.allocations).length} 条。以下每集均完整展示核心事件、情绪爆点、爽点和结尾钩子。`,
    "- 表达质量统一以三部用户优秀剧本模板为标尺；事实衔接统一以EP01–35正式场景正文为准。",
    "",
  ];
  list(data.episodes).forEach((raw) => {
    const item = record(raw);
    lines.push(
      `## EP${String(item.episode ?? 0).padStart(3, "0")}｜${item.unitId ?? ""}｜${item.targetSeconds ?? "?"} 秒｜${item.sourceChapterRange ?? ""}`,
      String(item.contentCard ?? ""),
      ...bullets(item, ["previousHookPayoff", "dramaticQuestion", "viewerExpectation", "withheldInformation", "whyThisEpisode", "sceneValueTurns", "setupCollisionPayoff", "antiFlatAudit", "mustPreserveFunction", "approvedCreativeFreedom", "characters", "locations", "scenes", "sourceEventIds", "adaptationActions", "continuityIn", "continuityOut", "originalityRisk", "approvalRequired"]),
      "",
    );
  });
  return lines;
}

function batchReview(data: DataRecord) {
  return [
    "## 五集批次总览",
    `- 范围：EP${String(data.batchStart ?? "?").padStart(3, "0")}–EP${String(data.batchEnd ?? "?").padStart(3, "0")}`,
    `- 五集故事核心：${valueText(data.batchStoryCore)}`,
    `- 核心冲突：${valueText(data.coreConflict)}`,
    `- 情感钩子：${valueText(data.emotionalHook)}`,
    "- 质量基准：逐集按三部用户优秀剧本模板的格式、容量、完整对话接力、冲突、爽点和末钩比较；人物与连续性按EP01–35。",
    "",
    ...titledRecords("五集剧情结构", data.scripts, (item) => `EP${String(item.episode ?? 0).padStart(3, "0")}`, ["targetSeconds", "estimatedSeconds", "previousHookPayoff", "coreEvent", "emotionalExplosion", "endHook", "nextEpisodeObligation", "sourceEventIds"]),
    "## 因果、钩子和人设自检",
    `- 钩子兑现：${valueText(data.hookPayoffAudit)}`,
    `- 人物台词：${valueText(data.personaVoiceAudit)}`,
    `- 五集因果：${valueText(data.causalityAudit)}`,
    "",
    "## 五集完整剧本",
    "请使用上方 EP 标签逐集阅读、修改完整 TXT 正文。",
    "",
  ];
}

function storyKernelReview(data: DataRecord) {
  const lines = [
    "## 一句话故事核",
    String(data.oneSentenceCore ?? "—"),
    "",
    "## 核心情感诉求",
    `- **主角：** ${data.protagonist ?? "—"}`,
    `- **独特方法：** ${data.uniqueMethod ?? "—"}`,
    `- **对抗力量：** ${data.opposingForce ?? "—"}`,
    `- **外部目标：** ${data.externalGoal ?? "—"}`,
    `- **真正想得到：** ${data.coreEmotionalNeed ?? "—"}`,
    `- **失败代价：** ${data.seasonFailureCost ?? "—"}`,
    "",
    "## 四幕二十节拍",
  ];
  list(data.fourActBeats).map(record).forEach((beat) => {
    lines.push(
      `### ${beat.beatNumber ?? "?"}. ${beat.act ?? ""}｜${beat.name ?? "未命名节拍"}｜EP${valueText(beat.episodeRange)}`,
      String(beat.event ?? "—"),
      `- **主角做了什么：** ${beat.protagonistAction ?? "—"}`,
      `- **观众此时期待什么：** ${beat.audienceExpectation ?? "—"}`,
      `- **观众情绪落点：** ${beat.emotionalEffect ?? "—"}`,
      `- **原著依据：** ${valueText(beat.sourceEventIds)}`,
      "",
    );
  });
  lines.push("## 季终改变", String(data.endingTransformation ?? "—"), "");
  return lines;
}

function conflictArchitectureReview(data: DataRecord) {
  const lines = [
    "## EP60唯一出口",
    String(data.ep60Exit ?? "—"),
    "",
    "## 原著完整宏事件",
  ];
  list(data.macroEvents).map(record).forEach((event) => {
    lines.push(
      `### ${event.title ?? event.macroEventId ?? "宏事件"}｜原著第${event.sourceChapterStart ?? "?"}–${event.sourceChapterEnd ?? "?"}章`,
      `- **起因：** ${event.cause ?? "—"}`,
      `- **主角想要：** ${event.protagonistGoal ?? "—"}`,
      `- **怎样升级：** ${valueText(event.escalation)}`,
      `- **高潮：** ${event.climax ?? "—"}`,
      `- **结果：** ${event.result ?? "—"}`,
      `- **结果留下什么后果：** ${event.aftermath ?? "—"}`,
      "",
    );
  });
  lines.push("## 具体冲突点（一个冲突通常3–5集结清）");
  list(data.conflicts).map(record).forEach((conflict) => {
    lines.push(
      `### ${conflict.conflictId ?? "冲突"}｜EP${conflict.startEpisode ?? "?"}–${conflict.deadlineEpisode ?? "?"}`,
      `- **主角想要：** ${conflict.protagonistWant ?? "—"}`,
      `- **反向力量想要：** ${conflict.opposingWant ?? "—"}`,
      `- **双方争什么：** ${conflict.contestedObject ?? "—"}`,
      `- **为什么不能同时赢：** ${conflict.cannotBothWinBecause ?? "—"}`,
      `- **怎样证明冲突已结清：** ${conflict.closureProof ?? "—"}`,
      "",
    );
  });
  lines.push("## 冲突接力｜旧结果怎样点燃新问题");
  list(data.relays).map(record).forEach((relay) => lines.push(
    `- **EP${relay.handoffEpisode ?? "?"}：** ${relay.closingConflictId ?? "旧冲突"}以“${relay.closureProof ?? "—"}”结清；这个结果通过“${relay.ignitionMechanism ?? "—"}”点燃${relay.nextConflictId ?? "下一冲突"}，可见种子是“${relay.nextConflictSeed ?? "—"}”。`,
  ));
  lines.push("", "## 未使用原著事件去向");
  list(data.unusedEventLedger).map(record).forEach((item) => lines.push(`- ${item.sourceEventId ?? "事件"}｜${item.decision ?? "待定"}：${item.reason ?? "—"}`));
  lines.push("");
  return lines;
}

function scenePlanReview(data: DataRecord) {
  const lines = [
    `## EP${String(data.episode ?? "?").padStart(3, "0")}单集主导问题`,
    String(data.dominantDramaticQuestion ?? "—"),
    `- **核心情绪：** ${data.coreEmotion ?? "—"}`,
    `- **原著范围：** 第${data.sourceChapterStart ?? "?"}–${data.sourceChapterEnd ?? "?"}章`,
    "",
    "## 场景因果链",
  ];
  list(data.scenes).map(record).forEach((scene) => lines.push(
    `### ${scene.sceneId ?? "场"}｜${scene.location ?? "地点"}｜${scene.timeOfDay ?? "时间"}`,
    `- **人物当场想要：** ${scene.characterWant ?? "—"}`,
    `- **反向阻力：** ${scene.resistance ?? "—"}`,
    `- **人物行动：** ${scene.action ?? "—"}`,
    `- **对方/环境反动作：** ${scene.counteraction ?? "—"}`,
    `- **信息、情绪和道具变化：** ${scene.informationChange ?? "—"}；${scene.emotionChange ?? "—"}；${scene.propState ?? "—"}`,
    `- **场末不可逆变化：** ${scene.stateChange ?? "—"}`,
    `- **怎样造成下一场：** ${scene.nextCausalLink ?? "—"}`,
    "",
  ));
  lines.push("## 原著场景与台词来源");
  list(data.dialoguePreserveList).map(record).forEach((entry) => lines.push(`- ${entry.speaker ?? "角色"}｜${entry.mode ?? "待定"}｜原著第${entry.sourceChapter ?? "?"}章：“${entry.sourceLine ?? entry.scriptLine ?? "—"}”${entry.changeReason ? `｜改动理由：${entry.changeReason}` : ""}`));
  lines.push("", "## 下集承接义务", String(data.nextEpisodeObligation ?? "—"), "");
  return lines;
}

export function buildHumanReview(
  artifact: WritingArtifact,
  rawValue: unknown,
  reviews: WritingReview[],
  issues: WritingIssue[],
  context: { calibration?: unknown } = {},
) {
  const root = record(rawValue);
  const data = record(root.data ?? root);
  const lines = [
    `# ${titleForKind[artifact.kind] ?? artifact.kind}`,
    `- 抽取原文：${extractedSourceChapterRange(rawValue)}；版本：v${artifact.version}；状态：${artifact.status === "awaiting_human" ? "等待确认" : artifact.status}`,
  ];
  lines.push("");
  if (artifact.kind === "event_graph") lines.push(...eventGraphReview(data));
  else if (artifact.kind === "calibration") lines.push(...calibrationReview(data));
  else if (artifact.kind === "canon") lines.push(...canonReview(data));
  else if (artifact.kind === "story_kernel") lines.push(...storyKernelReview(data));
  else if (artifact.kind === "conflict_architecture") lines.push(...conflictArchitectureReview(data));
  else if (artifact.kind === "season_plan") lines.push(...seasonReview(data, record(record(context.calibration).data ?? context.calibration)));
  else if (artifact.kind === "review_architecture") lines.push(...architectureReview(data));
  else if (artifact.kind === "adaptation_strategy") lines.push(...adaptationStrategyReview(data));
  else if (artifact.kind === "unit_outline") lines.push(...unitOutlineReview(data));
  else if (artifact.kind === "cross_unit_review") lines.push(...crossUnitReview(data));
  else if (artifact.kind === "episode_outline") lines.push(...outlineReview(data));
  else if (artifact.kind === "episode_scene_plan") lines.push(...scenePlanReview(data));
  else if (artifact.kind === "episode_batch") lines.push(...batchReview(data));
  else lines.push("## 完整结构化正文", JSON.stringify(data, null, 2), "");
  lines.push(...reviewAppendix(reviews, issues));
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}
