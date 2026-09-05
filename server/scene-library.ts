import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import sharp from "sharp";
import type { Project, SceneAssetLightPeriod, SceneAssetProfile, SceneAssetReview } from "../shared/types.js";
import type { DramaDatabase, SceneLibraryImportPayload } from "./database.js";

const MING_SCENE_PROMPT_CONTRACT = [
  "明朝真人电影实景，独立16:9横屏，平视28-35mm",
  "真实可搭建空间，前中后景，至少三个固定定位锚点，保留表演通路",
  "室内显示梁架、左右墙体、地面和纵深",
  "保留土墙土炕木纹砖石及合理使用痕迹；自然纹理不等于脏破",
  "禁止垃圾霉烂坍塌严重破损，也禁止无依据豪宅式翻新",
  "禁止现代建材电器塑料不锈钢玻璃罩煤油灯、可读乱码、人物动物、Logo和水印",
].join("\n");

interface LegacyManifestAsset {
  id: string;
  scene_id: number;
  scene_name: string;
  view: string;
  source_metadata?: string;
  prompt_path?: string;
  current_prompt_path?: string;
  submitted_prompt_path?: string;
  library_path: string;
  width?: number;
  height?: number;
  sha256?: string;
  review?: Record<string, unknown>;
}

interface LegacyManifest {
  project: string;
  source_path?: string;
  source_sha256?: string;
  active_style_policy?: Record<string, unknown>;
  final_review?: Record<string, unknown>;
  assets: LegacyManifestAsset[];
}

export interface SceneLibraryImportPreview {
  manifestPath: string;
  sourceAuthority: "legacy_scene_prompt";
  promptContractHash: string;
  summary: {
    definitionCount: number;
    variantCount: number;
    validFileCount: number;
    invalidFileCount: number;
    duplicateChecksumCount: number;
    expectedImageCount: number;
  };
  warnings: string[];
  errors: string[];
  payload: SceneLibraryImportPayload;
}

function sha256File(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function stablePart(value: string) {
  return value.normalize("NFKC").replace(/[\s·・._/\\—–-]+/g, "").toLocaleLowerCase();
}

function lightPeriod(view: string): SceneAssetLightPeriod {
  if (/黑夜|夜景|夜版/.test(view)) return "night";
  if (/黄昏|傍晚/.test(view)) return "dusk";
  if (/清晨|黎明|破晓/.test(view)) return "dawn";
  if (/白天|日景|日版/.test(view)) return "day";
  return "base";
}

function viewRole(view: string) {
  return /反面|反向|反打/.test(view) ? "reverse" as const : "front" as const;
}

function lightLabel(value: SceneAssetLightPeriod) {
  return ({ base: "基础", dawn: "清晨", day: "日景", dusk: "黄昏", night: "夜景" } as const)[value];
}

function interiorExterior(name: string, metadata: string) {
  if (/(?:洞外|医馆[·・]?外|外院|小院|村口|井台|岸边|门面|大门|后院|院中|屋顶|远眺|战场|晒药场)/.test(name)) return "exterior" as const;
  if (/(?:洞内|内堂|炕间|灶房|堂屋|卧房|祠堂|医馆|大堂|内室|公堂|甬道|石室|幻境|破庙)/.test(name)) return "interior" as const;
  if (/(?:崖|山|林|坡|街|田|村道|墓外围|石门)/.test(name)) return "exterior" as const;
  return /(?:室内|内景)/.test(metadata) ? "interior" as const : "exterior" as const;
}

function extractFixedFacilities(prompt: string, scope: "interior" | "exterior") {
  const hard = /硬装[:：]([^。\n]+)/.exec(prompt)?.[1]
    ?.split(/[、，,；;]/).map((item) => item.trim()).filter(Boolean) ?? [];
  const values = [...new Set(hard)].slice(0, 8);
  if (values.length >= 3) return values;
  return scope === "interior"
    ? [...values, "主要出入口", "梁架与左右墙体", "地面纵深轴线"].slice(0, 5)
    : [...values, "主通行路径", "前景地貌边界", "背景地貌或建筑轮廓"].slice(0, 5);
}

function promptFor(asset: LegacyManifestAsset) {
  const path = [asset.current_prompt_path, asset.submitted_prompt_path, asset.prompt_path]
    .find((candidate) => Boolean(candidate && existsSync(candidate)));
  return path ? readFileSync(path, "utf8") : "";
}

function promptPathFor(asset: LegacyManifestAsset) {
  return [asset.current_prompt_path, asset.submitted_prompt_path, asset.prompt_path]
    .find((candidate) => Boolean(candidate && existsSync(candidate))) ?? null;
}

function legacyEpisodeNumbers(metadata: string) {
  const line = /出现集数[:：]([^\n]+)/.exec(metadata)?.[1] ?? "";
  return [...new Set([...line.matchAll(/\d{1,3}/g)].map((match) => Number(match[0])))]
    .filter((value) => value > 0 && value <= 999);
}

function parentVariantKey(asset: LegacyManifestAsset, all: LegacyManifestAsset[]) {
  const family = all.filter((item) => item.scene_id === asset.scene_id);
  const light = lightPeriod(asset.view);
  const role = viewRole(asset.view);
  const keyOf = (item: LegacyManifestAsset) => `scene:${stablePart(item.scene_name)}:${lightPeriod(item.view)}:${viewRole(item.view)}`;
  if (role === "reverse") {
    const front = family.find((item) => lightPeriod(item.view) === light && viewRole(item.view) === "front");
    return front ? keyOf(front) : null;
  }
  const base = family.find((item) => viewRole(item.view) === "front" && ["base", "day"].includes(lightPeriod(item.view)));
  return base && base.id !== asset.id ? keyOf(base) : null;
}

function ensureInsideSceneLibrary(project: Project, path: string) {
  const root = resolve(project.rootPath, "资料库", "场景库");
  const resolved = resolve(path);
  const rel = relative(root, resolved);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
}

export async function previewSceneLibraryImport(project: Project, manifestPath: string): Promise<SceneLibraryImportPreview> {
  const resolvedManifest = resolve(manifestPath);
  if (!existsSync(resolvedManifest)) throw new Error(`场景清单不存在：${resolvedManifest}`);
  const manifest = JSON.parse(readFileSync(resolvedManifest, "utf8")) as LegacyManifest;
  if (!Array.isArray(manifest.assets) || !manifest.assets.length) throw new Error("场景清单没有资产记录");
  const errors: string[] = [];
  const warnings: string[] = [];
  const checksums = new Map<string, string[]>();
  const verified = await Promise.all(manifest.assets.map(async (asset) => {
    const path = resolve(asset.library_path);
    if (!ensureInsideSceneLibrary(project, path)) errors.push(`${asset.id} 不在项目资料库/场景库内`);
    if (!existsSync(path)) {
      errors.push(`${asset.id} 文件不存在：${path}`);
      return { asset, path, width: 0, height: 0, checksum: "", valid: false };
    }
    let width = 0;
    let height = 0;
    try {
      const metadata = await sharp(path).metadata();
      width = metadata.width ?? 0;
      height = metadata.height ?? 0;
      if (metadata.format !== "png") errors.push(`${asset.id} 不是有效 PNG`);
    } catch {
      errors.push(`${asset.id} 无法读取为图片`);
    }
    const checksum = sha256File(path);
    if (asset.width && asset.width !== width) errors.push(`${asset.id} 宽度与清单不一致`);
    if (asset.height && asset.height !== height) errors.push(`${asset.id} 高度与清单不一致`);
    if (asset.sha256 && asset.sha256 !== checksum) errors.push(`${asset.id} SHA-256 与清单不一致`);
    if (width < 1600 || height < 900) errors.push(`${asset.id} 尺寸低于1600x900`);
    if (height && Math.abs(width / height - 16 / 9) > 0.01) errors.push(`${asset.id} 不是16:9横屏`);
    checksums.set(checksum, [...checksums.get(checksum) ?? [], asset.id]);
    return { asset, path, width, height, checksum, valid: width >= 1600 && height >= 900 && Boolean(checksum) };
  }));
  const duplicateChecksums = [...checksums.entries()].filter(([checksum, ids]) => checksum && ids.length > 1);
  for (const [, ids] of duplicateChecksums) errors.push(`重复图片哈希：${ids.join("、")}`);

  const promptContractHash = createHash("sha256").update(JSON.stringify({
    contract: MING_SCENE_PROMPT_CONTRACT,
    stylePolicy: manifest.active_style_policy ?? {},
  })).digest("hex");
  const byScene = new Map<number, typeof verified>();
  for (const item of verified) byScene.set(item.asset.scene_id, [...byScene.get(item.asset.scene_id) ?? [], item]);
  const definitions: SceneLibraryImportPayload["definitions"] = [];
  const variants: SceneLibraryImportPayload["variants"] = [];
  const occurrences: SceneLibraryImportPayload["occurrences"] = [];
  for (const [sceneId, items] of [...byScene.entries()].sort((a, b) => a[0] - b[0])) {
    const first = items[0].asset;
    const assetKey = `scene:${stablePart(first.scene_name)}`;
    const metadata = first.source_metadata ?? "";
    const prompt = promptFor(first);
    const scope = interiorExterior(first.scene_name, metadata);
    const facilities = extractFixedFacilities(prompt, scope);
    const episodeNumbers = legacyEpisodeNumbers(metadata);
    const familyProfile: SceneAssetProfile = {
      sceneFamilyId: `S${String(sceneId).padStart(2, "0")}`,
      // Legacy scene families predate the location registry, but the family is
      // already a stable project-local identity. Expose it as locationId so
      // aliases canonicalize before storyboard binding.
      locationId: assetKey,
      interiorExterior: scope,
      spatialScope: first.scene_name,
      viewRole: "front",
      lightPeriod: lightPeriod(first.view),
      anchors: facilities.slice(0, 3),
      fixedFacilities: facilities,
      temporaryProps: [],
      baseState: "用户认可的本批空场基础状态",
      materialPolicy: "明朝真人实景；保留土墙、土炕、木纹、砖石与合理使用痕迹；禁止脏乱霉烂坍塌、严重破损和豪宅式翻新",
      sourceAuthority: "legacy_scene_prompt",
      parentVariantKey: null,
      firstAppearance: episodeNumbers.length ? { episodeNumber: Math.min(...episodeNumbers), sceneKey: `legacy-prompt:S${String(sceneId).padStart(2, "0")}` } : null,
    };
    definitions.push({
      assetKey, canonicalName: first.scene_name, aliases: [first.scene_name],
      description: `${first.scene_name}的明朝真人电影场景家族`,
      evidence: metadata ? [`[legacy_scene_prompt] ${metadata}`] : ["[legacy_scene_prompt] 历史场景清单"],
      sceneProfile: familyProfile,
    });
    for (const item of items) {
      const asset = item.asset;
      const light = lightPeriod(asset.view);
      const role = viewRole(asset.view);
      const variantKey = `${assetKey}:${light}:${role}`;
      const assetPrompt = promptFor(asset);
      const assetFacilities = extractFixedFacilities(assetPrompt, scope);
      const review: SceneAssetReview = {
        decision: "pass", reviewer: "import", issueCodes: [],
        notes: "用户已明确认可本批场景质量；导入时重新核验PNG、尺寸、路径与SHA-256。旧提示词集数仅作legacy_scene_prompt。",
        width: item.width, height: item.height,
        checkedAt: String(manifest.final_review?.checked_at ?? new Date().toISOString()),
      };
      const profile: SceneAssetProfile = {
        ...familyProfile, viewRole: role, lightPeriod: light,
        anchors: assetFacilities.slice(0, 3), fixedFacilities: assetFacilities,
        parentVariantKey: parentVariantKey(asset, manifest.assets),
      };
      variants.push({
        variantKey, assetKey,
        variantCode: `${light.toUpperCase()}-${role.toUpperCase()}`,
        label: `${lightLabel(light)}·${role === "front" ? "正面" : "180度反面"}`,
        description: `${first.scene_name} ${lightLabel(light)}${role === "front" ? "正面母版" : "严格180度反面"}`,
        generationPrompt: assetPrompt || MING_SCENE_PROMPT_CONTRACT,
        imagePath: item.path, checksum: item.checksum,
        promptPath: promptPathFor(asset), sceneProfile: profile, review, status: "ready",
      });
      for (const episodeNumber of episodeNumbers) occurrences.push({
        variantKey, assetKey, episodeNumber,
        sceneKey: `legacy-prompt:S${String(sceneId).padStart(2, "0")}`,
        evidence: metadata, sourceAuthority: "legacy_scene_prompt",
      });
    }
  }
  const anchors = [12, 17, 29].flatMap((sceneId) => {
    const keys = variants.filter((variant) => variant.sceneProfile.sceneFamilyId === `S${String(sceneId).padStart(2, "0")}`);
    const baseLight = keys.some((variant) => variant.sceneProfile.lightPeriod === "base") ? "base" : "day";
    return keys.filter((variant) => variant.sceneProfile.lightPeriod === baseLight).map((variant) => variant.variantKey);
  });
  if (manifest.project !== project.name) warnings.push(`清单项目名“${manifest.project}”与当前项目“${project.name}”不同`);
  const invalidFileCount = verified.filter((item) => !item.valid).length;
  return {
    manifestPath: resolvedManifest,
    sourceAuthority: "legacy_scene_prompt",
    promptContractHash,
    summary: {
      definitionCount: definitions.length, variantCount: variants.length,
      validFileCount: verified.length - invalidFileCount, invalidFileCount,
      duplicateChecksumCount: duplicateChecksums.length,
      expectedImageCount: manifest.assets.length,
    },
    warnings, errors,
    payload: { promptContractHash, provider: "codex", model: "imagegen", definitions, variants, occurrences, anchorVariantKeys: anchors },
  };
}

export function applySceneLibraryImport(database: DramaDatabase, project: Project, preview: SceneLibraryImportPreview) {
  if (preview.errors.length) throw new Error(`场景库导入预检失败：${preview.errors.join("；")}`);
  const libraryRoot = join(project.rootPath, "资料库", "场景库");
  const canonicalPath = join(libraryRoot, "scene-library.json");
  let savedDefinitions: Array<{ assetKey?: string; aliases?: string[] }> = [];
  if (existsSync(canonicalPath)) {
    try {
      const saved = JSON.parse(readFileSync(canonicalPath, "utf8")) as {
        projectId?: string;
        definitions?: Array<{ assetKey?: string; aliases?: string[] }>;
      };
      if (!saved.projectId || saved.projectId === project.id) savedDefinitions = saved.definitions ?? [];
    } catch {
      throw new Error("项目场景库 scene-library.json 无法读取，已停止覆盖导入");
    }
  }
  const savedByKey = new Map(savedDefinitions.map((item) => [item.assetKey, item.aliases ?? []]));
  const definitions = preview.payload.definitions.map((definition) => ({
    ...definition,
    aliases: [...new Set([
      definition.canonicalName,
      ...definition.aliases,
      ...(savedByKey.get(definition.assetKey) ?? []),
    ].map((item) => item.trim()).filter(Boolean))],
  }));
  const aliasOwners = new Map<string, string>();
  for (const definition of definitions) {
    for (const alias of definition.aliases) {
      const key = alias.normalize("NFKC").replace(/[\s·・_\-/]+/g, "").toLocaleLowerCase();
      const owner = aliasOwners.get(key);
      if (owner && owner !== definition.assetKey) throw new Error(`场景别名“${alias}”同时指向多个场景，已停止导入`);
      aliasOwners.set(key, definition.assetKey);
    }
  }
  const payload = { ...preview.payload, definitions };
  const result = database.importSceneAssetLibrary(project.id, payload);
  const workRoot = join(libraryRoot, "工作记录");
  mkdirSync(workRoot, { recursive: true });
  const canonical = {
    schemaVersion: 1,
    projectId: project.id,
    projectName: project.name,
    sourceAuthority: preview.sourceAuthority,
    sourceManifest: preview.manifestPath,
    promptContractHash: preview.promptContractHash,
    importedAt: new Date().toISOString(),
    summary: preview.summary,
    definitions,
    variants: payload.variants.map((item) => ({
      ...item,
      generationPrompt: undefined,
    })),
    anchorVariantKeys: preview.payload.anchorVariantKeys,
  };
  writeFileSync(canonicalPath, JSON.stringify(canonical, null, 2), "utf8");
  writeFileSync(join(workRoot, `原位导入_${new Date().toISOString().replace(/[:.]/g, "-")}.json`), JSON.stringify({
    preview: { ...preview, payload: undefined },
    result: {
      insertedDefinitions: result.insertedDefinitions,
      insertedVariants: result.insertedVariants,
      insertedAttempts: result.insertedAttempts,
    },
  }, null, 2), "utf8");
  return { ...result, manifestPath: join(libraryRoot, "scene-library.json") };
}

export function sceneAssetPromptContract() {
  return MING_SCENE_PROMPT_CONTRACT;
}
