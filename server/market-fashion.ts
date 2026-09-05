import type { Project } from "../shared/types.js";
import { CHARACTER_RESEARCH_20260831_REVISION, datedCharacterResearchBlock } from "./character-research-2026-08-31.js";
import {
  CHARACTER_PROMPT_KNOWLEDGE_REVISION,
  periodStyleKnowledgeBlock,
} from "./character-prompt-knowledge.js";

type FashionProjectContext = Pick<Project, "name" | "visualStyleNotes">;

export const MARKET_FASHION_RESEARCH_REVISION = `global-fashion-${CHARACTER_PROMPT_KNOWLEDGE_REVISION}-${CHARACTER_RESEARCH_20260831_REVISION}`;
export const STANDARD_CHARACTER_REFERENCE_SUFFIX =
  "【固定角色资产图版式·9列×2行】真人写实生产级角色资产板，最终文件固定1672×941横向PNG，暖白或浅灰无缝摄影棚背景、柔和主光、清楚的侧后轮廓光与发丝光、纯白细分隔线；不得出现角色名、文字、编号、信息区、箭头、尺寸线、Logo或水印。画面严格按9等分列、2等分行排版，分隔线不计入内容区：左侧占总宽3/9（33.33%），再均分为左上和左下两个面部近景区，各占总高1/2（各占整图16.67%）；右侧占总宽6/9（66.67%），均分为三个等宽全身区，每个占总宽2/9（22.22%）、占全高100%。左上为同一人物无遮挡正面头肩近景，左下为同一人物无遮挡左侧90度头肩近景；两张近景均须完整呈现发型结构：发际线、头顶、分缝/刘海、鬓角、耳侧发束与肩部以内主要发束清楚可见，长发的完整发尾由背面全身区展示。右侧从左至右依次为同一人物、同一当前完整造型的正面全身、左侧90度全身、背面全身；三者必须从头顶到鞋底完整入画，鞋履不得裁切，上身:下身严格约3:7，腰线偏高、双腿自然修长，禁止短腿、五五身、大头或比例漂移。正面全身和左侧全身的面部必须用纯白、无五官、无纹理、不透明椭圆遮挡蒙版精准覆盖发际线至下巴；蒙版边缘平滑干净，不得覆盖头发、耳朵、颈部或服装，不得使用口罩、真人面具、马赛克或模糊替代。背面全身不加脸部遮挡，完整展示后脑发型、头发长度、服装后背结构与鞋后跟。全部五个可见人物视图必须保持同一张脸、同一年龄、同一体型、同一发型、同一妆容、同一服装、同一鞋履和配饰；真实皮肤、发丝、布料和鞋履纹理清晰，人体解剖稳定。服装默认干净完整，只有剧情证据允许轻微褪色、自然缝线、局部磨白或少量整齐补丁，禁止过度脏污和破烂。禁止单张肖像、竖图、旧版信息栏/表情宫格/动作宫格/底部细节栏、缺少任一正面/左侧/背面全身、缺脚缺鞋、不同人物、换脸、面部遮挡不完整、文字贴脸、脏背景、乱码、箭头、Logo和水印。";

function targetMarket(project: FashionProjectContext) {
  const text = `${project.name}\n${project.visualStyleNotes}`.normalize("NFKC");
  if (/英国|British|United Kingdom|\bUK\b|London|伦敦/i.test(text)) return "UK" as const;
  if (/法国|French|France|Paris|巴黎/i.test(text)) return "FRANCE" as const;
  if (/意大利|Italian|Italy|Milan|米兰|Rome|罗马/i.test(text)) return "ITALY" as const;
  if (/日本|Japanese|Japan|Tokyo|东京|Kyoto|京都/i.test(text)) return "JAPAN" as const;
  if (/韩国|Korean|Korea|Seoul|首尔/i.test(text)) return "KOREA" as const;
  if (/印度|Indian|India|Mumbai|孟买|Delhi|德里/i.test(text)) return "INDIA" as const;
  if (/澳大利亚|Australian|Australia|Sydney|悉尼|Melbourne|墨尔本/i.test(text)) return "AUSTRALIA" as const;
  if (/拉丁美洲|Latin America|墨西哥|Mexico|巴西|Brazil|阿根廷|Argentina|哥伦比亚|Colombia/i.test(text)) return "LATAM" as const;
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
  characterName = "",
) {
  const market = targetMarket(project);
  const routingText = `${project.name}\n${project.visualStyleNotes}\n${phaseOrLook}\n${context}`;
  const period = periodStyleKnowledgeBlock(routingText);
  const datedResearch = datedCharacterResearchBlock(market, routingText, period);
  if (market !== "US") {
    const australiaProfile = /墨尔本|Melbourne/i.test(routingText)
      ? `澳大利亚·墨尔本：先服从南半球实际季节、城市职业与场合。若剧情是2025/26暖季都市日常，可参考【编辑趋势快照·2026-04-16】：有意图但不过度造作的松弛造型；在宽松长裤、及膝裙、百慕大短裤或宽腿capri中选一种，搭配剪裁清楚的轻薄上装或同材质套装；使用透气棉、亚麻或轻薄黏胶，巧克力棕/柔和中性色、细条纹或窄幅蕾丝边只选一个方向，鞋履优先平底凉鞋或便于全天行走的低跟鞋。【制作推断】妆发保留自然皮肤与真实发丝、控制抗热光泽；这不是所有年龄、职业和季节的固定制服。`
      : "澳大利亚：依据具体城市、海岸/内陆、南半球季节与职业选择松弛剪裁、透气亚麻棉、轻羊毛、耐晒功能面料和实用鞋履；妆发偏健康真实与自然纹理，但高端都市角色仍需精确结构，不能全员度假装。";
    const marketProfiles = {
      UK: "英国：从精准裁剪、实穿针织、天气型外层和克制的亚文化细节中按人物选择；明确羊毛呢、华达呢、灯芯绒、蜡棉或皮革及真实鞋履。妆发允许自然纹理与个性，不把全员做成王室复古或伦敦朋克。",
      FRANCE: "法国：强调比例、面料手感、克制层次和低Logo；用精确肩腰线、羊毛/真丝/针织/小羊皮建立质感。妆面保留真实皮肤、柔和唇缘和一个轻巧重点，发型追求剪裁轮廓而非过度卷烫。",
      ITALY: "意大利：强调合体剪裁、触感面料、皮革鞋包与成熟色彩控制；羊毛、丝、亚麻、绒面革的光泽和垂坠要具体。妆发精致有光泽，但按城市、职业与阶层区分米兰理性、罗马戏剧性和地区日常。",
      JAPAN: "日本当代：可选结构极简、精细层搭、制服再设计或街头混搭中的一条，写清面料表面与比例；传统和服只在剧情和礼仪需要时使用。妆发重视整洁轮廓、透明感和可维护细节，不把二次元符号当现实穿着。",
      KOREA: "韩国当代：强调利落比例、精细层次、真实可购买的都市单品与镜头友好妆发；可使用光泽直发、结构bob、柔雾唇或缎光皮肤，但必须保留毛孔。传统hanbok只在节庆、婚礼、历史或明确现代改良语境使用。",
      INDIA: "印度：先锁定城市/邦、宗教、阶层、场合和季节，再决定现代西式、融合式或传统服装；明确棉、丝、苎麻、手织纹理、印染和刺绣技法。首饰的金属、宝石、尺度与佩戴位置要和礼仪匹配，禁止把不同地区婚礼元素拼贴成泛印度风。",
      AUSTRALIA: australiaProfile,
      LATAM: "拉丁美洲：必须进一步尊重剧本的具体国家和城市，不把墨西哥、巴西、阿根廷或哥伦比亚混成单一风格；鲜艳色彩、刺绣或贴身轮廓只有在人设和场合有证据时使用，并明确本地气候、阶层、面料和妆发。",
      UNSPECIFIED: "项目未标明具体国家；不得把美国、英国、澳洲、东亚、南亚或拉美审美混成泛“海外风”。先依据剧本锁定国家/城市、职业、阶层、年龄、季节和场合，再设计可采购的面料、版型、鞋履和妆发。",
    } as const;
    return `【目标市场审美·${MARKET_FASHION_RESEARCH_REVISION}】
${marketProfiles[market]}
${period}
${datedResearch}
每套造型必须明写：风格方向；上装/下装/外层的具体版型；2–4种可见面料及工艺；主/辅/点缀色比例；完整鞋履；发色底调、长度、分缝和质感；皮肤纹理、眉眼颊唇；1–3件配饰及材质/尺度/位置。禁止用“高级、时尚、精致”代替设计。`;
  }

  const profile = usContext(`${phaseOrLook}\n${context}`);
  const isHighStatus = /(?:一线|明星|主演|名流|豪宅|富裕|上层|权力角色|高社会地位)/i.test(`${context}\n${phaseOrLook}`);
  const shared = `【目标市场审美·美国·2026-08-21研究版】
审美证据只提供方向，剧情中的年龄、阶层、职业、季节、场合和人物性格优先。禁止把所有流行词堆在一个人身上。
成图前必须明确选定：1个风格方向、1组主/辅/点缀色、具体上装/下装/外层版型、2–4种可见面料与工艺、完整鞋履、发型轮廓和妆面质感；不允许“高级面料/时尚发型/精致妆容”这类空话。`;

  const profiles: Record<typeof profile, string> = {
    "east-coast-prep": `场域：美国东海岸精英私校，Ivy/preppy但不做英伦奇观。
服装：海军蓝精纺羊毛或羊毛混纺校服西装，白色/粉蓝棉质牛津纺衬衫，炭灰羊毛斜纹或海军蓝-炭灰低饱和格纹百褶下装/直筒长裤，细针羊毛背心或开衫；黄铜系扣件只作小面积点缀。
鞋履：黑色或深棕缝线皮革乐福鞋、牛津鞋或简洁 Mary Jane，与中性短袜/长袜配套；禁止网红超短校服、巨大平台鞋和夸张动漫领结。
妆发：校规内的近乎素颜/透明柔焦底妆，自然眉、低饱和唇色；健康光泽的自然直发、柔和波浪、马尾或简洁分发，符合角色家庭阶层和反叛/守规差异。`,
    "la-stunt": `场域：洛杉矶高规格影视片场的特技/动作执行。${isHighStatus ? " 若剧情证据明确此人是入镜主演或高地位角色，动作戏服必须体现量身定制与镜头辨识度，不能误做普通剧组制服。" : ""}
服装：优先弹力尼龙-棉、磨毛软壳、棉质府绸、耐磨 Cordura 补强、吸湿针织和哑光金属扣件；轮廓修身但保留肩、髋、膝的动作量，口袋、护具、手套、安全带和防滑鞋必须具有真实结构。
色系：服从当前项目视觉合同和同场避色矩阵；${isHighStatus ? "用精确腰线、定制结构、功能织物与高级面料的克制反差体现身价，禁止廉价工装感。" : "先保证安全与连续性，再用一个角色专属主色或点缀建立辨识度。"}
妆发：抗汗、薄透、可见真实皮肤纹理；发型必须能与头盔/护具共存，禁止遮眼大卷发和会钩挂的悬垂配饰。`,
    "la-formal": `场域：洛杉矶首映、酒会或高端社交。
服装：用真丝双绸/素绉、流丽缎、羊毛-真丝或高捃200羊毛正装、高支棉和精细黏合衬表现稀缺感；在克制裁剪与2026回归的高饱和色/精细光泽中二选一，不同时堆叠。
版型：明确肩线、腰线、裤腿/裙摆量和领口比例；首饰与包只保留一个视觉焦点，鞋履必须能支撑红毯站立和走动。
妆发：可在自然光泽/云朵柔焦肌理上选一个强调点（鲜明唇色、精细眼线或细颗粒光泽）；发型强调健康光泽、可识别轮廓和人物地位。`,
    "la-creative-work": `场域：洛杉矶高端影视片场/制作中心。
服装按证据选择：${isHighStatus ? "明星/权力角色使用当代精准剪裁、稀缺面料和镜头友好的结构细节，禁止误做普通员工制服。" : "权力角色用精准剪裁；创意执行角色用高克重棉、棉府绸工装、成衣染外套、直筒丹宁和实用鞋履。"}
色系：暖白、骨白、驼色、石板灰、咖啡、深海军蓝作片场可连续底色；按性格加珊瑚、酸橙、宝石蓝或金属色中的单一点缀，不把“静奢”做成全员无性格米灰。
妆发：真实皮肤、轻薄自然光泽或介于哑光与水光之间的柔焦底妆；唇色和眼妆按角色职权轻重确定。柔化bob/bixie、健康光泽棕发、自然波浪、精准短发或克制盘发均需符合原有头骨与职业。`,
    "la-home": `场域：现代美国居家，保留人物已确认阶层但不穿成公开活动礼服。${isHighStatus ? " 高资源人物在私下仍用水洗真丝、羊绒、精纺针织或定制家居剪裁表现低调质感。" : ""}
服装：细针羊毛/羊绒混纺、水洗真丝、高支棉、精纺莫代尔或软质丹宁；用松而有形的上装、直筒长裤/过膝下装和低跟乐福鞋/简洁室内鞋表现“私下状态”。
色系：暖灰、奶油白、燕麦、烟草棕、墨蓝或暗酒红中选一组；用面料手感和细小层次体现价格，禁止大Logo。
妆发：薄透皮肤、自然眉睑、低饱和唇色，发型比公开场合更松弛但依然保持角色的剪发轮廓。`,
    "contemporary-us": `场域：当代美国都市日常。
服装：根据职业和收入在精准剪裁、新preppy、创意工装、当代极简或克制复古中只选一条；明写棉牛津纺、羊毛府绸、真丝双绸、丹宁、皮革或功能尼龙中剧情真正需要的2–4种，同时锁定具体版型和鞋履。
色系：中性基础色可用于连续性，2026回归的珊瑚、橙、玫红、宝石蓝等鲜明色只在符合人设时用作单一主色或点缀。
妆发：强调个体性而非流水线“网红脸”；自然光泽/柔焦皮肤、柔和唇染、健康光泽发色与低维护轮廓作为默认，艳色妆容只在性格或活动有证据时启用。`,
  };
  return `${shared}\n${profiles[profile]}\n${period}`;
}
