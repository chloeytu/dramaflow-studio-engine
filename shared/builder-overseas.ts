import { z } from "zod";

const text = z.string().trim().max(16000);
const id = z.string().min(1).max(100).regex(/^[\w-]+$/);
const list = <T extends z.ZodType>(item: T, max = 100) => z.array(item).max(max).default([]);

export const OVERSEAS_METHOD_VERSION = "overseas-builder-v1" as const;
export const OVERSEAS_SKILL_ID = "overseas-writing-skill" as const;
export const OVERSEAS_PUBLIC_SKILL_VERSION = "20260810" as const;

export const OVERSEAS_METHOD_SOURCES = [
  {
    sourceId: "public-skill-20260810",
    kind: "public_skill" as const,
    title: "overseas-writing-skill 公开分享包",
    version: OVERSEAS_PUBLIC_SKILL_VERSION,
    checksum: "74734475bafd033a9db5bd19e88c43ff4661fad804617ac8f0b1f6cd5e97bce1",
    use: "目标市场、语言模式、本地化、黄金三集、付费卡点与原创边界的公开工作流",
  },
  {
    sourceId: "action-scene-handbook-20260902",
    kind: "user_handbook" as const,
    title: "动作与场景描写圣经使用手册",
    version: "v1.0 / 2026-09-02",
    checksum: "672ff5a7195f2864eae091e8fd2140e7273e3ea3b4f64a09c5051fc8fe3a36d2",
    use: "提炼可观察、可表演、可生成、可拆镜的动作与场景治理方法",
  },
  {
    sourceId: "overseas-dialogue-handbook-20260902",
    kind: "user_handbook" as const,
    title: "海外台词圣经使用手册",
    version: "v1.0 / 2026-09-02",
    checksum: "8be3ec2749ba41b1766a38c6216950f74f631431acac73b532681c80cb615988",
    use: "提炼目标语言正声、人物声纹、关系接话、翻译腔复核与滚动校准方法",
  },
] as const;

const sourceSchema = z.object({
  sourceId: id,
  kind: z.enum(["public_skill", "user_handbook"]),
  title: text.min(1), version: text.min(1), checksum: z.string().regex(/^[a-f0-9]{64}$/), use: text.min(1),
}).strict();

const scoped = { fromEpisode: z.number().int().positive().optional(), toEpisode: z.number().int().positive().optional() };

export const overseasBibleSchema = z.object({
  requirementsId: z.string().uuid(),
  methodVersion: z.literal(OVERSEAS_METHOD_VERSION),
  sources: z.array(sourceSchema).min(3).max(8),
  positioning: z.object({
    universalPromise: text,
    primaryTrope: text,
    secondaryTropes: text,
    relationshipEngine: text,
    antagonistPressure: text,
    culturalPremises: text,
    originalityBoundary: text,
    paywallEthics: text,
  }).strict(),
  goldenThree: z.array(z.object({
    episode: z.number().int().min(1).max(3),
    openingContradiction: text,
    activeChoice: text,
    earnedPayoff: text,
    changedState: text,
    endQuestion: text,
  }).strict()).length(3),
  localizationBeats: list(z.object({
    id, sourceFunction: text, targetBehavior: text, institutionRule: text,
    relationshipDistance: text, expressionBoundary: text, changedConsequence: text,
    status: z.enum(["provisional", "researched", "native_reviewed"]), ...scoped,
  }).strict(), 300),
  paywallLadder: list(z.object({
    id, episode: z.number().int().positive(), payoff: text, changedState: text,
    nextDesireOrDanger: text, causedByCharacterAction: text,
  }).strict(), 500),
  dialogueBible: z.object({
    languageAuthority: text,
    translationPolicy: text,
    overallVoice: text,
    globalRules: list(z.object({ id, name: text.min(1), test: text, projectBoundary: text }).strict(), 50),
    characterVoices: list(z.object({
      id, characterId: text, targetLanguageRegister: text, contractionsAndCadence: text,
      confrontationStyle: text, euphemismAndTaboo: text, codeSwitching: text,
      bilingualNote: text, readAloudEvidence: text,
      confidence: z.enum(["provisional", "source_supported", "performance_checked"]),
    }).strict(), 500),
  }).strict(),
  actionBible: z.object({
    productionMode: z.enum(["live_action", "ai_photoreal", "comic_animation"]),
    executableCriterion: text,
    verticalFramePolicy: text,
    onScreenTextPolicy: text,
    contentBoundary: text,
    productionNotePolicy: text,
    rules: list(z.object({
      id, name: text.min(1), rule: text, test: text, exceptionPolicy: text,
      status: z.enum(["provisional", "active", "superseded"]),
    }).strict(), 50),
  }).strict(),
  reviewGates: list(z.object({
    id, name: text.min(1), evidence: text,
    status: z.enum(["pending", "issues", "checked", "waived"]),
  }).strict(), 50),
  notes: text,
}).strict().superRefine((data, context) => {
  if (new Set(data.goldenThree.map(item => item.episode)).size !== 3) {
    context.addIssue({ code: "custom", message: "黄金三集必须分别登记 EP1、EP2、EP3" });
  }
  for (const item of [...data.localizationBeats, ...data.paywallLadder, ...data.dialogueBible.globalRules,
    ...data.dialogueBible.characterVoices, ...data.actionBible.rules, ...data.reviewGates]) {
    // Every list is independently keyed so edits can invalidate exact consumers.
    if (!item.id) context.addIssue({ code: "custom", message: "海外剧资料条目缺少ID" });
  }
});

export type OverseasBible = z.infer<typeof overseasBibleSchema>;

export interface OverseasSkillStatus {
  installed: boolean;
  skillId: typeof OVERSEAS_SKILL_ID;
  publicVersion: string | null;
  authorization: "authorized" | "requires_activation" | "expired" | "unknown";
  protectedRetrievalAvailable: boolean;
  message: string;
}

export function createOverseasBibleTemplate(requirementsId: string): OverseasBible {
  return overseasBibleSchema.parse({
    requirementsId,
    methodVersion: OVERSEAS_METHOD_VERSION,
    sources: OVERSEAS_METHOD_SOURCES.map(item => ({ ...item })),
    positioning: {
      universalPromise: "",
      primaryTrope: "",
      secondaryTropes: "",
      relationshipEngine: "",
      antagonistPressure: "",
      culturalPremises: "",
      originalityBoundary: "只迁移因果机制；不复制参考作品的角色名、行业、证据物、桥段顺序或台词。",
      paywallEthics: "收费转折前先交付真实局部兑现和可见状态变化，再让角色行动制造新的欲望或危险。",
    },
    goldenThree: [1, 2, 3].map(episode => ({ episode, openingContradiction: "", activeChoice: "", earnedPayoff: "", changedState: "", endQuestion: "" })),
    localizationBeats: [],
    paywallLadder: [],
    dialogueBible: {
      languageAuthority: "按项目语言模式决定正声；英文制作稿以目标市场自然表演英语为准，中文开发稿不得假称已完成本地化。",
      translationPolicy: "保留人物当下目的与戏剧功能，用目标语言重写行为和接话；不逐词回译，不把中译当英文创作基准。",
      overallVoice: "",
      globalRules: [
        { id: "dialogue-immediate-objective", name: "对白有当下动作", test: "这句在争取、拒绝、试探、交换或掩饰什么，并迫使对方怎样回应？", projectBoundary: "不把陈述立场或解释背景冒充戏剧行动。" },
        { id: "dialogue-speaker-specificity", name: "人物不可互换", test: "遮住姓名后，能否凭词汇、信息权限、关系距离和战术判断说话人？", projectBoundary: "不靠口头禅、错字、方言或全员碎句制造区别。" },
        { id: "dialogue-information-permission", name: "信息权限", test: "人物此刻是否真的知道、愿意说、能当众说这件事？", projectBoundary: "不能为了观众听懂让人物越权解说。" },
        { id: "dialogue-target-language", name: "目标语言自然度", test: "按表演速度口读后，句法、缩略、礼貌距离和情绪转向是否属于目标市场？", projectBoundary: "缩略、俚语、脏话和标点阈值必须按本项目人物和评级设定，不设跨项目统一配额。" },
        { id: "dialogue-read-aloud", name: "口读与接话", test: "实际口读是否顺口；对方的打断、沉默或动作是否改变局势？", projectBoundary: "没有口读证据只能标待检查，不能宣称已去除 AI 腔。" },
      ],
      characterVoices: [],
    },
    actionBible: {
      productionMode: "ai_photoreal",
      executableCriterion: "把动作单独交给演员、导演或生成引擎时，能否明确知道拍谁、做什么、在什么空间发生、结果落到哪里？",
      verticalFramePolicy: "用主体、身体部位、道具和空间关系明确竖屏焦点；景别与构图服务戏剧信息，不把横向群像硬塞进同一画面。",
      onScreenTextPolicy: "画面内文字使用目标市场可读写法；具体标点、日期和大小写先做生成与后期可读性测试。",
      contentBoundary: "",
      productionNotePolicy: "每集记录难点镜头拆分、动作/手部风险、场景与道具连续性；反复出现的制作问题经人工确认后再升格为项目规则。",
      rules: [
        { id: "action-continuity", name: "连续动作写清因果", rule: "同一镜头内动作关系连续，切拍时明确新主体或新状态。", test: "镜头、演员或引擎能否按顺序执行而不补猜因果？", exceptionPolicy: "有意重复或节奏停顿须写明戏剧功能。", status: "active" },
        { id: "action-no-redundant-explanation", name: "动作说清即止", rule: "可见动作已经交付的信息，不再追加作者结论或同义解释。", test: "删去补充句后，剧情、情绪或人物信息是否无损？", exceptionPolicy: "新增信息必须落到新动作、证据或后果。", status: "active" },
        { id: "action-observable", name: "心理转成可观察行为", rule: "重要心理和比喻落到动作、道具、空间、声音或可见反馈。", test: "演员或生成引擎能否直接执行，而不需要理解作者的抽象判断？", exceptionPolicy: "有意主观段落须由项目格式和制作方案明确批准。", status: "active" },
        { id: "action-no-invisible-note", name: "清理不可见旁注", rule: "身份、评价和只有读者知道的说明不能替代画面证据。", test: "观众能否从角色行为、对白、物件或视觉对比获得同一信息？", exceptionPolicy: "制作元数据放到制作备注，不混入可拍正文。", status: "active" },
        { id: "action-generatable-unit", name: "一拍一个可执行动作单元", rule: "停顿、反转或目标改变时拆成独立动作拍，避免把互相冲突的状态挤进一行。", test: "这一拍能否被一次表演或一次生成稳定完成？", exceptionPolicy: "载体不是 AI 仿真人时可按导演调度放宽，但仍需可表演。", status: "active" },
        { id: "action-self-contained", name: "动作拍可独立识别", rule: "每个关键动作明确主体、关注部位或道具、空间方向和落点。", test: "单独抽出这一拍，是否仍知道拍谁、拍哪、结果是什么？", exceptionPolicy: "连续镜头可承接上一拍已明确的主体，但不得产生指代歧义。", status: "active" },
      ],
    },
    reviewGates: [
      { id: "gate-market", name: "目标市场、平台、语言模式与评级已锁定", evidence: "", status: "pending" },
      { id: "gate-rights", name: "改编权利状态与来源边界已记录", evidence: "", status: "pending" },
      { id: "gate-localization", name: "制度、亲属、金钱、职场与公共表达已逐场本地化", evidence: "", status: "pending" },
      { id: "gate-golden-three", name: "黄金三集均有主动选择、局部兑现和状态变化", evidence: "", status: "pending" },
      { id: "gate-paywall", name: "付费卡点不是冻结门、重复未遂或无关震惊", evidence: "", status: "pending" },
      { id: "gate-dialogue", name: "人物声纹、信息权限与目标语言口读已复核", evidence: "", status: "pending" },
      { id: "gate-action", name: "关键动作通过表演/生成可执行性检查", evidence: "", status: "pending" },
      { id: "gate-production", name: "难点镜头、连续性与制作备注已登记", evidence: "", status: "pending" },
      { id: "gate-sensitivity", name: "法律、文化、身份与敏感内容由适当人员复核", evidence: "", status: "pending" },
      { id: "gate-cloud-retrieval", name: "云端机制库已鉴权并保留本次检索回执", evidence: "", status: "pending" },
    ],
    notes: "",
  });
}
