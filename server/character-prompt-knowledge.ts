import { createHash } from "node:crypto";

export const CHARACTER_PROMPT_KNOWLEDGE_REVISION = "project-contract-character-2026-08-31-r4";

export interface CharacterPaletteRule {
  id: string;
  zh: string;
  en: string;
  anchorColors: string;
  forbiddenNearFamilies: string;
}

export const CHARACTER_PALETTE_BANK: CharacterPaletteRule[] = [
  { id: "cobalt", zh: "钴蓝/群青蓝", en: "cobalt and ultramarine blue", anchorColors: "钴蓝、群青、墨水蓝", forbiddenNearFamilies: "宝蓝、海军蓝、靛蓝、蓝紫" },
  { id: "burnt-orange", zh: "焦橙/铜橙", en: "burnt orange and oxidized copper", anchorColors: "焦橙、铜橙、铁锈橙", forbiddenNearFamilies: "珊瑚、赤陶、橙红、暖棕" },
  { id: "emerald", zh: "祖母绿/森林绿", en: "emerald and forest green", anchorColors: "祖母绿、森林绿、孔雀石绿", forbiddenNearFamilies: "橄榄绿、青绿、薄荷绿、蓝绿" },
  { id: "aubergine", zh: "茄紫/黑莓紫", en: "aubergine and blackberry violet", anchorColors: "茄紫、黑莓紫、深葡萄紫", forbiddenNearFamilies: "梅子色、紫红、薰衣草紫、蓝紫" },
  { id: "ochre", zh: "赭黄/姜黄金", en: "ochre and turmeric gold", anchorColors: "赭黄、姜黄、古金", forbiddenNearFamilies: "芥末黄、柠檬黄、香槟金、黄橙" },
  { id: "carmine", zh: "胭脂红/牛血红", en: "carmine and oxblood red", anchorColors: "胭脂红、牛血红、深石榴红", forbiddenNearFamilies: "酒红、樱桃红、玫红、红紫" },
  { id: "peacock-teal", zh: "孔雀蓝绿/深青色", en: "peacock teal and deep cyan", anchorColors: "孔雀蓝绿、深青、汽油蓝绿", forbiddenNearFamilies: "湖蓝、青绿、松石色、海军蓝" },
  { id: "rose", zh: "灰玫瑰/覆盆子粉", en: "dusty rose and raspberry pink", anchorColors: "灰玫瑰、覆盆子粉、冷粉", forbiddenNearFamilies: "玫红、珊瑚粉、藕粉、红紫" },
  { id: "chartreuse", zh: "黄绿/酸橙色", en: "chartreuse and acid lime", anchorColors: "黄绿、酸橙、嫩芽绿", forbiddenNearFamilies: "橄榄绿、芥末黄、荧光绿、草绿" },
  { id: "chocolate", zh: "可可棕/浓缩咖啡棕", en: "cocoa and espresso brown", anchorColors: "可可棕、浓缩咖啡棕、栗棕", forbiddenNearFamilies: "驼色、烟草棕、焦糖色、铜橙" },
  { id: "ice-lilac", zh: "冰丁香紫/冷雾紫", en: "icy lilac and cool mist violet", anchorColors: "冰丁香紫、冷雾紫、银紫", forbiddenNearFamilies: "薰衣草紫、粉紫、蓝紫、灰玫瑰" },
  { id: "warm-ivory", zh: "暖象牙白/奶油白", en: "warm ivory and cream", anchorColors: "暖象牙白、奶油白、骨白", forbiddenNearFamilies: "燕麦色、米色、浅驼、暖灰" },
];

interface SignatureProfile {
  paletteId: string;
  style: string;
  silhouette: string;
  materials: string;
  hair: string;
  makeup: string;
  accessories: string;
  statusWardrobe: string;
}


function fallbackProfile(name: string): SignatureProfile {
  const digest = createHash("sha256").update(name.normalize("NFKC")).digest();
  return {
    paletteId: CHARACTER_PALETTE_BANK[digest[0] % CHARACTER_PALETTE_BANK.length].id,
    style: "依据人物欲望、职业、阶层和身体行动建立单一清晰设计语言；至少设置一个可跨场景继承的剪裁或工艺识别点",
    silhouette: "明确肩线、腰线、衣长、裤腿/裙摆量和领口比例；拒绝无差别基础T恤加普通长裤",
    materials: "从真实可采购面料中选择2–4种，写明织法、克重感、光泽、垂坠或耐磨特征",
    hair: "写明基础发色、冷暖底调、长度、分缝、层次、卷度、表面光泽和场景可维护方式",
    makeup: "写明皮肤真实纹理、底妆光泽、眉形、眼部、颊部和唇色；只保留一个视觉妆容重点",
    accessories: "选择1–3件与身份、动作和连续性有关的首饰/眼镜/腕表/包袋；写明材质、尺度、佩戴位置与安全限制",
    statusWardrobe: "身份与阶层硬锁：先从剧情提取财富、权力、职业级别与生活条件。明确富裕、名流、明星、家族权力或豪宅语境的人物，必须通过定制比例、稀缺面料、精细工艺和克制配饰体现身价；不得用廉价快时尚、普通工装或无差别基础款降格。",
  };
}

export function paletteById(id: string | undefined) {
  return CHARACTER_PALETTE_BANK.find((palette) => palette.id === id) ?? null;
}

export function characterDesignKnowledgeBlock(
  name: string,
  assignedPalette?: CharacterPaletteRule | null,
  coScenePeers: string[] = [],
) {
  const profile = fallbackProfile(name);
  const palette = assignedPalette ?? paletteById(profile.paletteId) ?? CHARACTER_PALETTE_BANK[0];
  const peerRule = coScenePeers.length
    ? `当前同场需避让的命名角色：${coScenePeers.join("、")}；即使共享校服、制服或礼服场合，也只能共享剪裁制度/徽章逻辑，不能共享主色或近似色系。`
    : "若后续与其他主要角色同场，必须读取场景配色分配表，禁止自行改回黑灰蓝等公共默认色。";
  return `【角色造型知识库·${CHARACTER_PROMPT_KNOWLEDGE_REVISION}】
${profile.statusWardrobe}
角色设计语言：${profile.style}。
轮廓与结构：${profile.silhouette}。
材质与工艺：${profile.materials}。
锁定发色/发型：${profile.hair}。
锁定妆容/肤质：${profile.makeup}。
锁定配饰：${profile.accessories}。
角色专属主色系：${palette.zh}（${palette.en}），锚点色为${palette.anchorColors}。画面可见服装面积约55%–70%必须由该色系承担；辅色20%–30%，点缀色不超过15%。不得把黑、白、灰、米、海军蓝做成所有主角共同主色。
近似色禁区：${palette.forbiddenNearFamilies}。${peerRule}
特色门槛：每套LOOK至少包含一个与人物有关的可见设计特征（非对称闭合、雕塑领、结构省道、控制性褶裥、功能补强、特殊织纹或定制五金之一），但全套视觉焦点不超过两个；禁止无剧情依据的元素堆砌。`;
}

/**
 * OpenAI quality contract (2026-08-24), plus Google reference clarity and
 * targeted edits (2026-08-31). Output layout remains project-owned.
 */
export function characterReferenceQualityBlock(mode: "identity" | "look") {
  const reference = mode === "identity"
    ? "【参考图角色与不变量】本图是身份母版，不是服装风格参考。按“背景/场域→人物→关键细节→不可变项→输出用途”组织；重生成时仍须保持同一角色的年龄阶段、身体比例和各视图一致性，不擅自增加人物、道具、Logo或剧情。"
    : "【参考图角色与不变量】Image 1 = 身份参考，不是编辑目标或服装风格参考；只改变当前LOOK的服装、鞋履、妆发和配饰，脸、年龄感、五官比例、肤色、体型与气质保持不变。每次重生成都重复这些不可变项，禁止额外人物、道具、Logo或未被剧情要求的设计。";
  return `${reference}\n【参考清晰度与编辑边界·2026-08-31核验】输入参考须清晰，并用角色名/资产ID区分人物和物件；这些标识只用于提示引用，不绘制到图上。修改时逐项写明“修改对象→目标变化→保持项”，不使用含糊的“更好看”。各视图、最终像素与画幅只服从项目版式合同；提示词中的要求不是验收结果，成图仍须核验身份一致性、视图完整性和实际尺寸。`;
}

export function periodStyleKnowledgeBlock(value: string) {
  const text = value.normalize("NFKC");
  const profiles: Array<[RegExp, string]> = [
    [/英国摄政|British Regency|Regency era|1795\s*[–-]\s*1820|1811\s*[–-]\s*1820/i, "时代：英国摄政时期（核心1811–1820；长摄政语境可追溯至1795）。女装以胸下高腰Empire轮廓、贴近身体并强调自然动作的轻质棉纱或真丝垂褶为基础；按日装/外出加入短款spencer、pelisse或redingote，不把室内薄裙直接当户外完整造型。户外头饰可用高冠、前伸帽檐的poke bonnet，并按身份与礼仪控制缎带、花饰和羽饰；不可混入维多利亚后期紧身胸衣、裙撑或臀垫轮廓。"],
    [/江户|Edo|17世纪日本|18世纪日本|日本[^\n]{0,12}(?:1603|1615)/, "时代：日本江户期。使用直线裁片、左襟压右襟、obi腰带、季节/身份对应的染织纹样；普通人和武家/艺伎/游女不得混用面料、纹样密度与发饰。"],
    [/明治|Meiji|日本[^\n]{0,12}(?:1868|1912)/, "时代：日本明治期。根据人物阶层明确和装、西式服装或和洋折衷；男装可出现近代制服与西装，女装不可把现代浴衣当作所有正式和装。"],
    [/大正|Taisho|日本[^\n]{0,12}(?:1912|1926)/, "时代：日本大正期。城市新女性可采用和服配西式鞋帽、hakama与短发等和洋折衷，材质与图案保持20世纪初印染逻辑。"],
    [/朝鲜王朝|Joseon|韩国[^\n]{0,12}(?:1392|1910)/, "时代：朝鲜王朝。围绕jeogori上衣、chima裙或baji裤、goreum系带与平面裁剪建立造型；严格区分身份、礼仪、季节、丝/苎麻/麻/棉材质和头饰。"],
    [/莫卧儿|Mughal|16世纪印度|17世纪印度|18世纪印度/, "时代：印度莫卧儿及宫廷语境。依据地区、宗教、阶层和礼仪选择peshwaz、jama、churidar、dupatta等结构，明确细棉、丝、锦缎、金银线与手工刺绣；禁止把不同地区婚礼元素随意拼接。"],
    [/维多利亚|Victorian|1837|1901/, "时代：维多利亚时期。先锁定具体年代段与阶层，再写紧身胸衣塑形、袖型、裙撑/臀垫、套装与帽饰；1850s、1870s和1890s轮廓不可混用。"],
    [/爱德华|Edwardian|1901|1910|Belle Époque|美好年代/, "时代：爱德华/美好年代。强调S形或直立过渡轮廓、高领日装、羊腿袖/精细蕾丝、长裙与大帽，但必须按职业和阶层控制装饰量。"],
    [/1920|咆哮的二十年代|Roaring Twenties|Art Deco|装饰艺术/, "时代：1920年代/Art Deco。日装使用低腰直筒或宽松分体，晚装使用几何珠绣、流苏与细光泽面料；首饰采用铂色、黑玛瑙、钻石/水晶式几何，不用1950s束腰大摆。"],
    [/1930|大萧条|Golden Age Hollywood/, "时代：1930年代。斜裁长裙、流动真丝缎、清晰肩线与好莱坞光泽适用于上层/晚装；普通日装需体现经济背景、耐穿面料与克制装饰。"],
    [/1940|二战|战时|wartime/, "时代：1940年代战时。配给与实用主义优先：节省面料的窄裙、方肩短外套、制服化细节、低跟鞋与可维护发型；避免战后New Look的大裙量。"],
    [/1950|战后|New Look/, "时代：1947–1959。正式女装可用收腰、圆肩、丰量裙摆与精细手套/帽饰；男装为较宽肩和高腰长裤。角色阶层决定是否有高级羊毛、真丝和完整套装。"],
    [/1960|Swinging London|Mod|太空时代/, "时代：1960年代。前期端整套装与后期青年Mod/迷你轮廓分开；高对比色块、几何印花、PVC/聚酯/丙烯酸等新材料只在合适人物使用。"],
    [/1970|disco|嬉皮|朋克早期/, "时代：1970年代。根据亚文化只选一条：自然波西米亚、夸张领驳/喇叭裤、disco光泽或朋克DIY；不可把四条路线堆在同一角色。"],
    [/1980|power dressing|新浪漫|new romantic/, "时代：1980年代。强化肩线、收腰、高腰褶裥、色彩妆容和金属配饰；企业权力装、运动装与地下音乐风必须分流。"],
    [/1990|grunge|极简主义|supermodel/, "时代：1990年代。根据人物选择极简直线剪裁、grunge层搭或抛光超模风；面料与妆发保持低技术年代质感，避免2020s athleisure细节。"],
    [/Y2K|千禧|2000年代|2000s/, "时代：2000–2009。低腰比例、短上装、亮面尼龙/金属感、窄围巾、法棍包、细眉或高光唇等必须按年份和角色筛选；避免把所有Y2K符号一次堆满。"],
    [/近未来|未来|near future|future/, "时代：近未来。先从当代服装结构演化，添加一种可解释的新材料、闭合方式或穿戴设备；不得用无功能霓虹线和全员紧身战衣替代设计。"],
  ];
  const selected = profiles.find(([pattern]) => pattern.test(text));
  return selected?.[1] ?? "时代：当代（2015年至今）。根据剧本明确年份、季节和城市校正单品；当季趋势只作角色化选择，不把2026秀场元素强加给每个人。";
}
