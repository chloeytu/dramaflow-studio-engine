/** Dated, optional evidence. Never supplies identity, palette or board layout. */
export const CHARACTER_RESEARCH_20260831_REVISION = "overseas-research-2026-08-31-r1";

export function datedCharacterResearchBlock(market: string, text: string, period: string) {
  const normalized = text.normalize("NFKC");
  if (market === "KOREA" && /韩山苎麻|韩山细苎麻|한산모시|Hansan\s+(?:mosi|ramie)/i.test(normalized)) {
    return `【传统织物证据·韩国忠清南道舒川韩山·2026-08-31核验】
【事实·Korea Foundation/Koreana 2025秋】韩山mosi是用于韩国夏装的细苎麻织物；可观察到细匀织纹与挺爽表面。工艺包含细分植物纤维、接成长线、整经、上浆和织造；资料记述成布后洗去浆料。2011是UNESCO列入名录年份，不是这类服装起源年份。
【制作约束】这是一种地区材料与工艺，不是完整服制。必须另有具体年代、身份及日常/礼仪/丧服证据，才能确定领襟、衣长、系带、鞋履、发式和首饰；不得因白色织物自动判定丧服，也不得把所有韩国角色换成白衣。主角色仍服从同场主色/近似色避让，配角群众豁免；若史实礼制与配色合同冲突，交由人工确认，不伪造历史颜色。织机和线束只用于剧情明确的织造场景，不作为每人的随身配饰。`;
  }

  // Deliberately narrow: an editorial snapshot is not a country-wide default.
  const years: string[] = normalized.match(/\b(?:18|19|20)\d{2}\b/g) ?? [];
  const historicalOrOtherSeason = /回忆|闪回|年前|flashback|historical|古代|历史|江户|明治|大正|昭和|朝鲜王朝|冬|秋|winter|autumn|fall\b/i;
  const incompatibleOccasion = /儿童|幼儿|婴儿|小孩|少年|未成年|学生|校服|制服|婚礼|丧礼|祭祀|特技|动作戏|child|toddler|infant|teen|school|uniform|wedding|mourning|stunt|(?:^|\D)(?:\d|1[0-7])\s*(?:岁|years?[- ]old)/i;
  if (market !== "JAPAN" || !period.startsWith("时代：当代") || !years.includes("2026")
    || years.some((year) => year !== "2026") || !/夏|summer|暖季/i.test(normalized)
    || historicalOrOtherSeason.test(normalized) || incompatibleOccasion.test(normalized)
    || !/成年|成人|成熟女性|adult|mature/i.test(normalized)) return "";

  return `【日本读者时尚编辑候选·2026夏·2026-08-31核验】
【编辑趋势·Vogue Japan 2026-02-01】日本刊物对国际秀场外穿搭的选择，不是东京居民抽样或全国偏好结论：可从气球形内收裙摆、欧根纱/雪纺/薄纱叠层、异材质细节丹宁中只选一个设计重点；趋势不覆盖职业与已定稿LOOK。
【制作推断】按场合以不透内层支撑轻透外层，说明内外层长度、领口、缝边、透度与材料；例如棉府绸内层加欧根纱外层，不能只写“高级轻盈”。纤维成分和具体剪裁须由剧情或服装设计确认，不能从照片臆测。
【编辑技法·Vogue Japan 2026-05-28】仅成年成熟肌肤适配：控制鼻部油光，用局部面状高光连接柔化边缘的霜状腮红；不是整脸镜面水光。【制作约束】保留原有肤色冷暖底调、毛孔、细纹；不美白、不减龄、不改定稿发色，发型只作当前场景可维护整理。
鞋履、首饰与随身物仍按剧情选择，明确鞋头/鞋底、金属材质/位置和手持方式；不得为追趋势新增道具。主角沿用已分配色系，不追随所有人同穿黑白或同色；配角群众不强制分色。场景只提供时间、气候、行动和光线依据，人物资产板背景与版式仍服从项目合同。`;
}
