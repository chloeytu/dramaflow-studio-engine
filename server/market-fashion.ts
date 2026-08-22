import type { Project } from "../shared/types.js";

type FashionProjectContext = Pick<Project, "name" | "visualStyleNotes">;

export const MARKET_FASHION_RESEARCH_REVISION = "us-fashion-2026-08-21-r1";
export const STANDARD_CHARACTER_REFERENCE_SUFFIX =
  "真人风格，总体比例9：16 ，左侧二分之一为全身正面，右侧二分之一按照上中下分别为人物脸部特写正面，左侧，右侧。";

function targetMarket(project: FashionProjectContext) {
  const text = `${project.name}\n${project.visualStyleNotes}`.normalize("NFKC");
  if (/美国|American|Los Angeles|洛杉矶|East Coast|东海岸|Blackthorne/i.test(text)) {
    return "US" as const;
  }
  return "UNSPECIFIED" as const;
}

function usContext(value: string) {
  const text = value.normalize("NFKC");
  if (/私校|校园|校服|学生|Academy|East Coast|Blackthorne|十年前/i.test(text)) return "east-coast-prep";
  if (/特技|替身|动作戏|安全绳|护具|屋顶片场|stunt/i.test(text)) return "la-stunt";
  if (/红毯|首映|晚宴|舞会|颁奖|酒会|庆典|正式活动|礼服|premiere|gala/i.test(text)) return "la-formal";
  if (/片场|摄影棚|制作中心|导演|制片|演员|摄制组|studio|film set/i.test(text)) return "la-creative-work";
  if (/家中|家里|公寓|住宅|宅邸|客厅|卧室|书房|居家/i.test(text)) return "la-home";
  return "contemporary-us";
}

/**
 * Dated research vocabulary for production prompts. Trend evidence is treated as
 * directional; the script's age, class, profession and occasion always win.
 */
export function characterFashionResearchBlock(
  project: FashionProjectContext,
  context: string,
  phaseOrLook: string,
) {
  if (targetMarket(project) !== "US") {
    return `【目标市场审美】
项目未标明具体国家；不得把美国、英国、澳洲或拉美审美混成泛“海外风”。只依剧情确定的地域、职业、阶层、年龄与场合设计，保留真实可采购的面料、版型、鞋履和妆发。`;
  }

  const profile = usContext(`${phaseOrLook}\n${context}`);
  const shared = `【目标市场审美·美国·2026-08-21研究版】
审美证据只提供方向，剧情中的年龄、阶层、职业、季节、场合和人物性格优先。禁止把所有流行词堆在一个人身上。
成图前必须明确选定：1个风格方向、1组主/辅/点缀色、具体上装/下装/外层版型、2–4种可见面料与工艺、完整鞋履、发型轮廓和妆面质感；不允许“高级面料/时尚发型/精致妆容”这类空话。`;

  const profiles: Record<typeof profile, string> = {
    "east-coast-prep": `场域：美国东海岸精英私校，Ivy/preppy但不做英伦奇观。
服装：海军蓝精纺羊毛或羊毛混纺校服西装，白色/粉蓝棉质牛津纺衬衫，炭灰羊毛斜纹或海军蓝-炭灰低饱和格纹百褶下装/直筒长裤，细针羊毛背心或开衫；黄铜系扣件只作小面积点缀。
鞋履：黑色或深棕缝线皮革乐福鞋、牛津鞋或简洁 Mary Jane，与中性短袜/长袜配套；禁止网红超短校服、巨大平台鞋和夸张动漫领结。
妆发：校规内的近乎素颜/透明柔焦底妆，自然眉、低饱和唇色；健康光泽的自然直发、柔和波浪、马尾或简洁分发，符合角色家庭阶层和反叛/守规差异。`,
    "la-stunt": `场域：洛杉矶高规格影视片场的特技/动作执行。
服装：优先弹力尼龙-棉、磨毛软壳、棉质府绸、耐磨 Cordura 补强、吸湿针织和哑光金属扣件；轮廓修身但保留肩、髋、膝的动作量，口袋、护具、手套、安全带和防滑鞋必须具有真实结构。
色系：炭黑、石板灰、深海军蓝为基础，按剧情只加一个高可见或金属色点缀；先保证安全与连续性，再做明星版的面料和修身度升级。
妆发：抗汗、薄透、可见真实皮肤纹理；发型必须能与头盔/护具共存，禁止遮眼大卷发和会钩挂的悬垂配饰。`,
    "la-formal": `场域：洛杉矶首映、酒会或高端社交。
服装：用真丝双绸/素绉、流丽缎、羊毛-真丝或高捃200羊毛正装、高支棉和精细黏合衬表现稀缺感；在克制裁剪与2026回归的高饱和色/精细光泽中二选一，不同时堆叠。
版型：明确肩线、腰线、裤腿/裙摆量和领口比例；首饰与包只保留一个视觉焦点，鞋履必须能支撑红毯站立和走动。
妆发：可在自然光泽/云朵柔焦肌理上选一个强调点（鲜明唇色、精细眼线或细颗粒光泽）；发型强调健康光泽、可识别轮廓和人物地位。`,
    "la-creative-work": `场域：洛杉矶高端影视片场/制作中心。
服装可在两条线中选一条：权力角色用当代精准剪裁（热带羊毛、羊毛-丝、真丝双绸、铜氨/粘纤里布、皮革乐福鞋/短靴）；创意执行角色用高克重棉T、棉府绸工装裤、成衣染外套、直筒丹宁和简洁运动鞋/工装靴。
色系：暖白、骨白、驼色、石板灰、咖啡、深海军蓝作片场可连续底色；按性格加珊瑚、酸橙、宝石蓝或金属色中的单一点缀，不把“静奢”做成全员无性格米灰。
妆发：真实皮肤、轻薄自然光泽或介于哑光与水光之间的柔焦底妆；唇色和眼妆按角色职权轻重确定。柔化bob/bixie、健康光泽棕发、自然波浪、精准短发或克制盘发均需符合原有头骨与职业。`,
    "la-home": `场域：现代美国高端居家，保留人物阶层但不穿成公开活动礼服。
服装：细针羊毛/羊绒混纺、水洗真丝、高支棉、精纺莫代尔或软质丹宁；用松而有形的上装、直筒长裤/过膝下装和低跟乐福鞋/简洁室内鞋表现“私下状态”。
色系：暖灰、奶油白、燕麦、烟草棕、墨蓝或暗酒红中选一组；用面料手感和细小层次体现价格，禁止大Logo。
妆发：薄透皮肤、自然眉睑、低饱和唇色，发型比公开场合更松弛但依然保持角色的剪发轮廓。`,
    "contemporary-us": `场域：当代美国都市日常。
服装：根据职业和收入在精准剪裁、新preppy、创意工装、当代极简或克制复古中只选一条；明写棉牛津纺、羊毛府绸、真丝双绸、丹宁、皮革或功能尼龙中剧情真正需要的2–4种，同时锁定具体版型和鞋履。
色系：中性基础色可用于连续性，2026回归的珊瑚、橙、玫红、宝石蓝等鲜明色只在符合人设时用作单一主色或点缀。
妆发：强调个体性而非流水线“网红脸”；自然光泽/柔焦皮肤、柔和唇染、健康光泽发色与低维护轮廓作为默认，艳色妆容只在性格或活动有证据时启用。`,
  };
  return `${shared}\n${profiles[profile]}`;
}
