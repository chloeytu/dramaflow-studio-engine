import type { ProjectVisualStyle, StoryboardAssetKind } from "../shared/types.js";

export const PROJECT_VISUAL_STYLE_OPTIONS: Array<{
  value: ProjectVisualStyle;
  label: string;
  description: string;
}> = [
  { value: "modern", label: "现代现实", description: "当代职业、生活与真实工业设计" },
  { value: "tang", label: "唐朝", description: "按唐代阶段、地域、身份与礼仪细分" },
  { value: "song", label: "宋朝", description: "按北宋/南宋、地域、身份与场合细分" },
  { value: "ming", label: "明朝", description: "按明代阶段、地域、身份与自然材质细分" },
  { value: "sci_fi", label: "科幻", description: "统一技术、材料、形状与社会设计语言" },
  { value: "post_apocalyptic", label: "末世", description: "由灾变、资源与生存功能决定设计" },
  { value: "custom", label: "自定义", description: "用项目补充说明定义混合或特殊世界" },
];

const SHARED: Record<ProjectVisualStyle, string> = {
  modern: "当代真实世界；服装、建筑、设备和器物必须符合项目地域、职业、阶层、季节与现实可制造性。荒岛、山林和求生环境仍使用现代户外/工作装备，不得古装化。",
  tang: "中国唐代；必须依剧情继续服从初唐/盛唐/中晚唐、地域、身份、阶层与礼仪场合。服装、木构建筑、金银铜铁、陶瓷漆木与丝路交流元素共享同一时代逻辑，不得用泛仙侠替代考据。",
  song: "中国宋代；必须依剧情继续服从北宋/南宋、地域、城乡、身份与场合。服装层次、木构模数与柱网、生活陈设、陶瓷漆木竹纸等共享同一时代逻辑，不得套用现代汉服店或明清宫廷模板。",
  ming: "中国明代；必须依剧情继续服从前中晚期、地域、城乡、身份与资源水平。木构、夯土土坯、砖石、瓦屋面、门窗、家具器物与服装共享同一时代逻辑；自然纹理不等于脏破，也不得做成清宫、仙侠影楼或现代豪宅翻新。",
  sci_fi: "科幻世界；以项目明确的社会组织、能源、通信、交通、环境与技术上限为准，让服装、建筑、载具和道具共享同一材料与形状语言。功能和可维护性优先，科幻不等于自动添加霓虹、悬浮屏或随机发光线。",
  post_apocalyptic: "末世世界；以灾变类型、距灾变时间、气候污染、资源、人口组织与剩余工业能力为准。修补、旧化、回收材料、防护、聚落和器物能源必须有来源与功能，不得随机撒锈、尖刺、火焰或赛博霓虹。",
  custom: "自定义视觉世界；只执行项目补充说明中明确的时间地点、社会、技术、材料、服装、建筑、器物、色彩与禁用元素。补充说明未定义的字段保持剧情事实优先，不得自行套用现代、古装、科幻或末世模板。",
};

const ASSET_RULES: Record<StoryboardAssetKind, Record<ProjectVisualStyle, string>> = {
  character: {
    modern: "人物穿符合身份与场合的现代成衣、职业装或功能服，保留真实缝线、口袋、扣件、鞋履和面料垂坠；禁止汉服、长袍宽袖、发冠发髻、甲胄、仙侠武侠。",
    tang: "按唐代阶段与身份确定襦、裙、袍、裤、幞头/冠帽、发髻与履靴；宫廷、官员、军士、平民、胡商分开，不得混入明清旗装官帽、现代扣件或影楼仙侠装。",
    song: "按宋代阶段与身份确定袍、衫、褙子、襦裙、裤、幞头/冠巾、发髻与鞋履；官士商军和平民分开，禁止明制立领、清制旗装和现代汉服店版型。",
    ming: "按明代阶段、地域、身份与场合确定袍、衫、袄、裙、裤、比甲、巾帽、发髻与鞋履；平民、商贩、医者、差役、官员和富户分层，禁止清代旗装马蹄袖、现代扣件和影楼仙侠装。",
    sci_fi: "服装从职业、气候与任务出发，明确防护、温控、携行、识别、关节活动与供能；普通居民不得无理由全员宇航服。",
    post_apocalyptic: "服装从防护、过滤、温控、负重、维修和阵营识别出发；旧衣、制服与回收件须有来源，磨损只落在真实受力和暴露位置。",
    custom: "人物廓形、层次、鞋履、发型、材料和身份标记严格服从项目补充说明。",
  },
  animal: {
    modern: "动物保持剧情指定的真实物种、品种、解剖、年龄体型和斑纹；现代项圈或追踪设备只有原文明确时才出现。",
    tang: "动物保持真实物种解剖；鞍具、笼具、项饰和役用装备仅按唐代身份、用途与材料出现，不得把动物拟人古装化。",
    song: "动物保持真实物种解剖；鞍具、笼具、项饰和役用装备仅按宋代身份、用途与材料出现，不得把动物拟人古装化。",
    ming: "动物保持真实物种解剖；鞍具、笼具、项饰和役用装备仅按明代身份、用途与竹木皮革金属工艺出现，不得把动物拟人古装化。",
    sci_fi: "先锁定物种解剖；只有项目明确时添加符合技术体系的生物改造、防护或追踪设备，禁止默认变成双足外星人。",
    post_apocalyptic: "先锁定物种解剖；伤病、污损或防护配件须来自灾变环境与剧情，禁止随机畸变和人形化。",
    custom: "动物物种、解剖、斑纹与允许的配件严格服从项目补充说明，默认禁止拟人化。",
  },
  scene: {
    modern: "使用真实现代结构、门窗、照明、管线与职业设备，空间能够实际施工和使用；禁止无依据的古代构件和未来全息设施。",
    tang: "使用与等级相符的唐代木构、柱网、屋面、院落/街坊和夯土砖石逻辑，禁止照搬明清宫殿细部。",
    song: "使用宋代木构模数、柱网、铺作、屋面、门窗与装修逻辑；城市商业、宅院、园林、寺观和乡村按功能区分。",
    ming: "使用与身份相符的明代木构、夯土/土坯、砖石基础、瓦屋面、门窗、院落和街巷逻辑；空间必须可搭建，土墙、土炕、木纹、砖石保留自然纹理与合理使用痕迹，但禁止垃圾霉烂坍塌、严重破损和无依据的豪宅式翻新。",
    sci_fi: "明确空间通行、维护、能源、接口、照明和安全系统；阵营形状语言稳定，禁止只靠霓虹和随机机械细节表示未来。",
    post_apocalyptic: "废弃结构与新聚落须反映水源、能源、防御、种植、维修、储藏、卫生和逃生路线；旧化程度服从灾变时间与环境。",
    custom: "建筑结构、空间组织、固定设施、材质和光照严格服从项目补充说明。",
  },
  prop: {
    modern: "使用现实工业设计、人体工学、接口、紧固件与制造痕迹，尺度和材料符合实际用途。",
    tang: "按身份与用途使用唐代陶瓷、金银铜铁、漆木、丝织、马具等工艺；禁止现代塑料拉链、宋明家具套路和幻想机关。",
    song: "按身份与用途使用宋代陶瓷、漆木、竹木、铜铁和纸墨工艺；御用名窑不可泛滥到普通民居。",
    ming: "按身份与用途使用明代竹木、陶瓷、铜铁、纸布和藤草工艺；照明限自然光、月光、蜡烛与合理浅陶油灯，禁止玻璃罩煤油灯、现代塑料不锈钢和电器接口。",
    sci_fi: "器物控制、供能、散热、重量、握持、维护和磨损服从同一技术体系；禁止无功能发光线与装饰性greeble。",
    post_apocalyptic: "器物由可获得的旧工业品、拆机件与手工维修件构成，保留原用途痕迹，并让绑扎、焊接、接口和能源真实可用。",
    custom: "道具工艺、能源、接口、尺度、材料和磨损严格服从项目补充说明。",
  },
};

export function projectVisualStyleBlock(
  visualStyle: ProjectVisualStyle,
  visualStyleNotes: string,
  kind: StoryboardAssetKind,
) {
  const notes = visualStyleNotes.trim();
  const explicitHistoricalPeriod = /(?:古代|中世纪|medieval|Regency|Georgian|Victorian|Edwardian|Edo|Meiji|Taisho|Joseon|Mughal|江户|明治|大正|朝鲜王朝|莫卧儿|维多利亚|爱德华|(?:17|18|19|20)\d0年代|(?:17|18|19|20)世纪)/i.test(notes);
  const periodOverride = visualStyle === "modern" && explicitHistoricalPeriod;
  const label = periodOverride
    ? "现实历史（按项目年代）"
    : PROJECT_VISUAL_STYLE_OPTIONS.find((item) => item.value === visualStyle)?.label ?? visualStyle;
  const worldRule = periodOverride
    ? "真实历史世界；项目补充说明中的国家、城市、具体年代、战争/经济背景、阶层和礼仪优先。服装、建筑、设备与器物必须使用当时存在的材料、工艺、能源和制造方式，禁止混入当代单品与接口。"
    : SHARED[visualStyle];
  const assetRule = periodOverride
    ? {
        character: "人物服装、内衣塑形、鞋履、发型、妆容与首饰必须按具体年代段、地区、阶层、职业和场合考据；不得把相邻年代的标志性轮廓混成泛复古。",
        animal: "动物保持真实物种解剖；鞍具、笼具、项饰和役用装备只使用该年代和地区可获得的材料与结构。",
        scene: "建筑结构、门窗、照明、取暖、管线、交通和职业设施必须符合项目年代与地区，空间仍须可施工、可通行、可连续拍摄。",
        prop: "道具的材料、工艺、动力、接口、文字载体和磨损必须符合项目年代；禁止现代塑料、电子屏和无年代依据的工业紧固件。",
      }[kind]
    : ASSET_RULES[kind][visualStyle];
  return `【项目视觉风格硬锁】\n选择：${label}\n世界规则：${worldRule}\n${assetRule}${notes ? `\n项目补充说明（优先执行）：${notes}` : ""}\n此选择由项目设置显式传入，禁止根据剧情关键词改判成另一时代或类型。`;
}

export function projectStyleFrom(
  project?: Partial<{ visualStyle: ProjectVisualStyle; visualStyleNotes: string }>,
) {
  return {
    visualStyle: project?.visualStyle ?? "custom" as ProjectVisualStyle,
    visualStyleNotes: project?.visualStyleNotes ?? "",
  };
}
