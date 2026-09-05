const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "videoType", "publishPlatform", "targetDurationSec", "pace", "paceRequirements",
  "subtitle", "visual", "audio", "output", "requirements", "assets",
]);
const ALLOWED_AUXILIARY_KINDS = new Set(["audio", "music", "sfx"]);
const ALLOWED_RIGHTS_TERMS = new Set(["perpetual", "expires", "unknown"]);

export function normalizeAutoEditCliConfig(value) {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("--config 必须是 JSON 对象");
  const unknownKeys = Object.keys(value).filter((key) => !ALLOWED_TOP_LEVEL_KEYS.has(key));
  if (unknownKeys.length) throw new Error(`--config 含未知或受保护字段：${unknownKeys.join("、")}`);
  for (const key of ["subtitle", "visual", "audio", "output"]) {
    if (value[key] !== undefined && (!value[key] || typeof value[key] !== "object" || Array.isArray(value[key]))) {
      throw new Error(`--config ${key} 必须是 JSON 对象`);
    }
  }
  const assets = value.assets ?? [];
  if (!Array.isArray(assets)) throw new Error("--config assets 必须是数组");
  for (const [index, asset] of assets.entries()) {
    if (!asset || typeof asset !== "object" || Array.isArray(asset)) {
      throw new Error(`--config assets[${index}] 必须是对象`);
    }
    if (!ALLOWED_AUXILIARY_KINDS.has(String(asset.kind ?? ""))) {
      throw new Error(`--config assets[${index}] 只允许 audio、music 或 sfx；视频与字幕顺序只能由命令行冻结`);
    }
    if (typeof asset.path !== "string" || !asset.path.trim()) {
      throw new Error(`--config assets[${index}] 缺少声音素材路径`);
    }
    if (asset.rightsEvidencePath !== undefined && asset.rightsEvidencePath !== null &&
      (typeof asset.rightsEvidencePath !== "string" || !asset.rightsEvidencePath.trim())) {
      throw new Error(`--config assets[${index}] rightsEvidencePath 必须是非空路径`);
    }
    if (asset.rightsTerm !== undefined && !ALLOWED_RIGHTS_TERMS.has(asset.rightsTerm)) {
      throw new Error(`--config assets[${index}] rightsTerm 必须为 perpetual、expires 或 unknown`);
    }
    if (asset.rightsTerm === "expires" &&
      (typeof asset.rightsExpiresAt !== "string" || !Number.isFinite(Date.parse(asset.rightsExpiresAt)))) {
      throw new Error(`--config assets[${index}] 有截止时间时必须填写 ISO rightsExpiresAt`);
    }
    if (asset.rightsTerm === "perpetual" && asset.rightsExpiresAt) {
      throw new Error(`--config assets[${index}] 永久授权不能同时填写 rightsExpiresAt`);
    }
  }
  if (value.subtitle?.mode !== undefined && value.subtitle.mode !== "provided") {
    throw new Error("正式草稿 CLI 当前只接受已校对 SRT，subtitle.mode 必须为 provided");
  }
  if (value.visual?.transitionStyle !== undefined && value.visual.transitionStyle !== "hard_cut") {
    throw new Error("完整片段纯拼接固定使用 hard_cut，禁止配置转场");
  }
  if (value.visual?.cropMode === "smart_reframe" || value.visual?.allowGeneratedFill === true) {
    throw new Error("正式草稿 CLI 尚未接受主体跟踪或生成补画证据，只允许 fit、fill 或 source");
  }
  return structuredClone(value);
}
