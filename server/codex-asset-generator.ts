import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import type {
  IncidentCategory,
  Project,
  ProjectAssetVariant,
  SceneAssetReview,
  StoryboardAssetSlot,
} from "../shared/types.js";
import { DramaDatabase } from "./database.js";
import { classifyIncident, type ControlCenter } from "./control-center.js";
import { events } from "./events.js";
import { STANDARD_CHARACTER_REFERENCE_SUFFIX } from "./market-fashion.js";
import {
  assetContinuityReferences,
  buildAssetGenerationPrompt,
  sceneFrontCounterpart,
  sceneViewRole,
  storyboardScopeDirectory,
  withSceneReverseCounterparts,
} from "./storyboards.js";
import {
  DEFAULT_GRSAI_BASE_URL,
  grsaiDownloadAndNormalize,
  grsaiPostJson,
  grsaiReferenceDataUrl,
  grsaiResultUrl,
  readGrsaiApiKey,
  type GrsaiTaskResult,
} from "./grsai-storyboard-generator.js";
import { projectAssetLibraryDirectory, safeFileSegment } from "./files.js";
import { buildCodexExecArgs, codexExecutable } from "./codex-runtime.js";

interface AssetReference {
  entityName: string;
  path: string;
}

const SYSTEMIC_INCIDENT_PROJECT_BLOCK_MS = 60 * 60 * 1000;

interface CodexAssetJob {
  project: Project;
  slot: StoryboardAssetSlot;
  prompt: string;
  promptPath: string;
  referenceScenes: AssetReference[];
  provider: "auto" | "codex" | "grsai";
  outputAspectRatio: "16:9" | "9:16";
  validationAttempt?: number;
}

export interface CharacterLookValidationResult {
  pass: boolean;
  identityMatch: boolean;
  wardrobeCoherent: boolean;
  singleIdentity: boolean;
  fullBodyComplete: boolean;
  layoutCompliant?: boolean;
  ageProportion?: boolean;
  periodMaterial?: boolean;
  cleanlinessWear?: boolean;
  paletteConflict?: boolean;
  rimHairLight?: boolean;
  reasons: string[];
}

function projectAssetVariantPhase(variant: ProjectAssetVariant) {
  const codePhase = /^A(\d{1,3})-/.exec(variant.variantCode)?.[1];
  if (codePhase) return `${codePhase}岁`;
  return variant.label.split("·", 1)[0]?.trim() || null;
}

export function matchingProjectAssetIdentity(
  variant: ProjectAssetVariant,
  variants: ProjectAssetVariant[],
) {
  const identities = variants.filter(
    (candidate) =>
      candidate.assetId === variant.assetId &&
      candidate.variantType === "identity" &&
      candidate.status !== "archived",
  );
  const phase = projectAssetVariantPhase(variant);
  return identities.find(
    (candidate) => projectAssetVariantPhase(candidate) === phase,
  ) ?? identities[0] ?? null;
}

export function expandProjectAssetVariantDependencies(
  requested: ProjectAssetVariant[],
  variants: ProjectAssetVariant[],
) {
  const expanded: ProjectAssetVariant[] = [];
  const seen = new Set<string>();
  const append = (variant: ProjectAssetVariant) => {
    if (seen.has(variant.id) || variant.status === "archived") return;
    if (["look", "state", "age_phase"].includes(variant.variantType)) {
      const identity = matchingProjectAssetIdentity(variant, variants);
      if (identity) append(identity);
    }
    seen.add(variant.id);
    expanded.push(variant);
  };
  requested.forEach(append);
  return expanded;
}

class CharacterLookValidationError extends Error {
  constructor(public readonly review: SceneAssetReview) {
    super(review.notes || "人物角色卡质检未通过");
    this.name = "CharacterLookValidationError";
  }
}

class SceneAssetValidationError extends Error {
  constructor(public readonly review: SceneAssetReview) {
    super(review.notes || "场景视觉质检未通过");
    this.name = "SceneAssetValidationError";
  }
}

function safeName(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, "_")
    .slice(0, 80);
}

function outputAspectRatioForSlot(slot: StoryboardAssetSlot) {
  return "16:9" as const;
}

function nextOutputPath(
  project: Project,
  slot: StoryboardAssetSlot,
) {
  if (slot.kind === "scene" && slot.projectAssetVariantId) {
    const directory = join(project.rootPath, "资料库", "场景库");
    mkdirSync(directory, { recursive: true });
    const canonicalName = typeof slot.assetProfile?.canonicalName === "string"
      ? slot.assetProfile.canonicalName
      : slot.entityName;
    const variantCode = typeof slot.assetProfile?.variantCode === "string"
      ? slot.assetProfile.variantCode
      : slot.lookCode ?? "SCENE";
    for (let version = 1; version <= 999; version += 1) {
      const candidate = join(directory, `${safeName(canonicalName)}_${safeName(variantCode)}_v${String(version).padStart(3, "0")}.png`);
      if (!existsSync(candidate)) return candidate;
    }
    throw new Error(`“${canonicalName}”的场景生成版本号已用完`);
  }
  if (slot.projectAssetVariantId) {
    const canonicalName = typeof slot.assetProfile?.canonicalName === "string"
      ? slot.assetProfile.canonicalName
      : slot.entityName.split("·", 1)[0]?.trim() || slot.entityName;
    const variantType = typeof slot.assetProfile?.variantType === "string" ? slot.assetProfile.variantType : "base";
    const label = typeof slot.assetProfile?.variantLabel === "string"
      ? slot.assetProfile.variantLabel
      : slot.entityName.split("·").at(-1)?.trim() || slot.lookLabel || "基础状态";
    const category = slot.kind === "animal" ? "animal" as const
      : slot.kind === "prop" ? "prop" as const
        : variantType === "look" || variantType === "age_phase" || variantType === "state" ? "wardrobe" as const
          : "character" as const;
    const directory = projectAssetLibraryDirectory(project, category, label);
    const stem = category === "wardrobe"
      ? `${safeFileSegment(canonicalName)}_${safeFileSegment(label)}`
      : safeFileSegment(canonicalName);
    for (let version = 1; version <= 999; version += 1) {
      const suffix = version === 1 ? "" : `_v${String(version).padStart(3, "0")}`;
      const candidate = join(directory, `${stem}${suffix}.png`);
      if (!existsSync(candidate)) return candidate;
    }
    throw new Error(`“${canonicalName}”的“${label}”生成版本号已用完`);
  }
  const directory = join(storyboardScopeDirectory(project, slot.episodeNumber, slot), "assets", `${slot.kind}s`);
  mkdirSync(directory, { recursive: true });
  for (let version = 1; version <= 999; version += 1) {
    const identity = slot.lookCode
      ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
      : slot.entityName;
    const candidate = join(
      directory,
      `${safeName(identity)}_generated_v${String(version).padStart(2, "0")}.png`,
    );
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error(`“${slot.entityName}”的生成版本号已用完`);
}

export function findRecoverableAssetOutput(
  project: Project,
  slot: StoryboardAssetSlot,
  aspectRatio: "16:9" | "9:16" = outputAspectRatioForSlot(slot),
) {
  const directory = join(
    storyboardScopeDirectory(project, slot.episodeNumber, slot),
    "assets",
    `${slot.kind}s`,
  );
  if (!existsSync(directory)) return null;
  const identity = slot.lookCode
    ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
    : slot.entityName;
  const prefix = `${safeName(identity)}_generated_v`;
  const candidates = readdirSync(directory)
    .filter(
      (name) => name.startsWith(prefix) && name.endsWith(".png"),
    )
    .map((name) => join(directory, name))
    .sort(
      (left, right) =>
        statSync(right).mtimeMs - statSync(left).mtimeMs,
    );
  for (const candidate of candidates) {
    try {
      validatePngAspectRatio(candidate, aspectRatio);
      return candidate;
    } catch {
      // A partial or invalid file must never be reconciled into the database.
    }
  }
  return null;
}

function validatePngAspectRatio(path: string, aspectRatio: "16:9" | "9:16") {
  if (!existsSync(path)) throw new Error("Codex 未保存生成图片");
  if (statSync(path).size < 10 * 1024) {
    throw new Error("生成图片过小，可能不是有效资产图");
  }
  const header = readFileSync(path).subarray(0, 24);
  const pngSignature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  if (!header.subarray(0, 8).equals(pngSignature)) {
    throw new Error("Codex 输出不是有效 PNG");
  }
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  const expected = aspectRatio === "9:16" ? 9 / 16 : 16 / 9;
  if (!width || !height || Math.abs(width / height - expected) > 0.02) {
    throw new Error(
      `生成图片不是 ${aspectRatio}（实际 ${width}×${height}），已阻止回填`,
    );
  }
}

function pngDimensions(path: string) {
  if (!existsSync(path)) return null;
  const header = readFileSync(path).subarray(0, 24);
  const pngSignature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  if (header.length < 24 || !header.subarray(0, 8).equals(pngSignature)) return null;
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  return width && height ? { width, height } : null;
}

async function normalizeCharacterBoard(path: string) {
  const dimensions = pngDimensions(path);
  if (dimensions?.width === 1672 && dimensions.height === 941) return dimensions;
  const bytes = await sharp(path)
    .resize(1672, 941, { fit: "fill" })
    .png({ compressionLevel: 9 })
    .toBuffer();
  writeFileSync(path, bytes);
  return { width: 1672, height: 941 };
}

export function codexExecArgs(
  projectRoot: string,
  referencePaths: string[] = [],
) {
  return buildCodexExecArgs(projectRoot, { referencePaths });
}

export function parseCharacterLookValidation(
  output: string,
): CharacterLookValidationResult {
  const candidates = output.match(/\{[^{}]*"pass"\s*:[\s\S]*?\}/g) ?? [];
  for (const candidate of candidates.reverse()) {
    try {
      const value = JSON.parse(candidate) as Partial<CharacterLookValidationResult>;
      if (
        typeof value.pass === "boolean" &&
        typeof value.identityMatch === "boolean" &&
        typeof value.wardrobeCoherent === "boolean" &&
        typeof value.singleIdentity === "boolean" &&
        typeof value.fullBodyComplete === "boolean" &&
        Array.isArray(value.reasons)
      ) {
        const result: CharacterLookValidationResult = {
          pass: value.pass,
          identityMatch: value.identityMatch,
          wardrobeCoherent: value.wardrobeCoherent,
          singleIdentity: value.singleIdentity,
          fullBodyComplete: value.fullBodyComplete,
          reasons: value.reasons.map(String),
        };
        for (const key of [
          "layoutCompliant",
          "ageProportion",
          "periodMaterial",
          "cleanlinessWear",
          "paletteConflict",
          "rimHairLight",
        ] as const) {
          if (typeof value[key] === "boolean") result[key] = value[key];
        }
        return result;
      }
    } catch {
      // Try the preceding structured result if Codex emitted progress text.
    }
  }
  throw new Error("人物造型视觉校验没有返回有效的结构化结果");
}

function runCharacterLookValidation(
  job: CodexAssetJob,
  outputPath: string,
  logPath: string,
) {
  const groupProfile = job.slot.assetProfile?.groupProfile as
    | { memberCount?: number; groupType?: string; sharedPalette?: string[] }
    | undefined;
  const isGroup = job.slot.assetClass === "cohesive_ensemble" || job.slot.assetClass === "crowd";
  const isCostumeBoard = job.slot.assetClass === "costume_board";
  const isIndividualAsset = job.slot.assetClass === "individual" && Boolean(job.slot.projectAssetVariantId);
  const identityMaster = job.referenceScenes[0]?.path ?? null;
  const imagePaths = identityMaster
    ? [identityMaster, outputPath]
    : [outputPath];
  const args = codexExecArgs(job.project.rootPath, imagePaths);
  const generatedImageNumber = identityMaster ? 2 : 1;
  const instruction = isCostumeBoard ? `你是人物服装五选一资产验收器，只审核图片，不生成或修改图片。
Image ${generatedImageNumber} 是待验收的五套服装选择板。

验收要求：
1. 严格出现5套完整全身正面造型，从左到右对应01、02、03、04、05，不多不少，头顶到鞋底完整可见。
2. 五套都适合提示词指定的剧情、年代、职业和场合，但款式、颜色、层次、面料细节、发型轮廓与鞋履有清楚差异，不能只是换颜色。
3. 不出现发饰、耳环、无关手持道具、复杂背景、说明段落、箭头、Logo或水印；只允许简洁的01–05数字编号。
4. 五套使用同一年龄阶段与同一体型展示，不得用五个体型混乱的人物冒充服装方案。
5. 必须符合本次服装板合同：${job.prompt.slice(0, 6000)}

JSON字段约定：identityMatch 表示年龄阶段与体型一致；wardrobeCoherent 表示五套都符合场景且差异充分；singleIdentity 表示没有多余人物或克隆混乱；fullBodyComplete 表示五套全身与鞋履完整。
严格只输出一行 JSON：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false。` : isGroup ? `你是生产群像资产视觉验收器，只审核图片，不生成或修改图片。
Image ${generatedImageNumber} 是待验收的“${job.slot.entityName}”群像资产板。

验收要求：
1. 严格出现 ${groupProfile?.memberCount ?? 4} 名固定成员，不多不少；每人全身、手脚和鞋履完整可见。
2. 每名成员脸型、五官和发型不同，身高、胖瘦、肩宽或年龄观感有清楚差异；不得复制脸、镜像脸或批量同体型。
3. ${job.slot.assetClass === "cohesive_ensemble" ? `服装属于同一职业/身份体系，主色接近${groupProfile?.sharedPalette?.length ? `（${groupProfile.sharedPalette.join("、")}）` : ""}，款式只做小幅区别。` : "普通群众服装应自然异质化，不得误做统一制服。"}
4. 没有无关人物、文字、Logo、水印或严重裁切。
5. 必须符合本次群像生成合同：${job.prompt.slice(0, 6000)}

JSON字段约定：identityMatch 表示成员身份体系正确；wardrobeCoherent 表示服装规则正确；singleIdentity 表示每位成员唯一且没有复制脸；fullBodyComplete 表示规定人数全身完整。
严格只输出一行 JSON，不要 Markdown、解释或代码围栏：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false，并在 reasons 写简短中文原因。` : isIndividualAsset ? `你是完整角色资产设计板验收器，只审核图片，不生成或修改图片。
${identityMaster
    ? "Image 1 是该角色身份母版；只用来核对脸、年龄感、五官比例、体型与可识别气质。"
    : "当前没有独立身份母版；必须核对资产板全部区域是同一人物。"}
Image ${generatedImageNumber} 是待验收的“${job.slot.entityName}”完整角色资产设计板。

验收要求：
1. 整图必须精确为1672×941横向PNG、干净暖白或浅灰摄影棚资产板，严格为9列×2行：左侧3/9宽、上下各一张面部近景；右侧为三个各2/9宽、全高的全身区。不得是竖图、单张肖像、双栏肖像、普通海报、信息栏、表情宫格、动作宫格或底部细节栏。
2. 左上必须是无遮挡正面头肩近景，左下必须是无遮挡左侧90度头肩近景；两处均清楚露出发际线、头顶、分缝/刘海、鬓角、耳侧发束和肩部以内主要发束。
3. 右侧必须从左至右同时出现正面、左侧90度、背面三个完整全身视图；三者头顶、手、腿、脚和鞋底均完整可见，上身:下身约3:7，不得用半身或脸部特写冒充全身。正面与左侧全身的脸必须是纯白无五官椭圆遮挡，且不覆盖头发、耳朵、颈部或服装；背面全身不得加脸部遮挡。
4. 全部五个视图必须是同一张脸、同一年龄、同一体型、同一发型、同一妆容、同一套完整服装、鞋履和配饰，不得出现无关人物或身份漂移。
5. 当前造型必须符合提示词指定的国家、年代、年龄、身份、场合、材质与色系；儿童比例不得成人化，时代材料不得穿帮，同场避色要求不得违反。
6. 默认衣服干净完整；只有提示词中的剧情证据允许轻微褪色、缝线、局部磨白或少量整齐补丁，禁止无证据的脏破烂。
7. 人物必须有柔和主光、清楚的侧后轮廓光和发丝光；不得用过曝白边代替真实轮廓光。
8. 不得缺少正面/左侧/背面任一全身、鞋履或两个面部近景；不得出现Logo、水印、乱码、箭头、可读文字、角色名、马赛克/面具式遮脸或面部标注。

JSON字段约定：identityMatch 表示全部五区身份一致；wardrobeCoherent 表示完整造型一致；singleIdentity 表示只有一个角色身份；fullBodyComplete 表示三套全身、鞋履及遮脸规则正确；layoutCompliant 表示1672×941和9×2版式正确；ageProportion 表示年龄与体型比例正确；periodMaterial 表示时代、工艺与项目指定材质正确；cleanlinessWear 表示洁净与磨损尺度有证据；paletteConflict 表示遵守项目配色与同场避色；rimHairLight 表示轮廓光和发丝光清楚自然。
严格只输出一行 JSON：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"layoutCompliant":true,"ageProportion":true,"periodMaterial":true,"cleanlinessWear":true,"paletteConflict":true,"rimHairLight":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false。` : `你是生产资产视觉验收器，只审核图片，不生成或修改图片。
${identityMaster
    ? "Image 1 是该角色身份母版；只用来核对脸、年龄感、五官比例、体型与可识别气质。"
    : "当前没有独立身份母版；必须核对资产板内所有视图是否为同一张脸、同一年龄感与同一体型。"}
Image ${generatedImageNumber} 是待验收的“${job.slot.entityName} · ${job.slot.lookCode ?? "L001"} ${job.slot.lookLabel ?? "基础造型"}”完整人物资产板。

验收要求：
1. 身份必须与母版一致；无母版时，资产板内全部五个视图必须是同一身份。
2. 整图必须为横向16:9的9列×2行固定版式：左侧上下为无遮挡正面/左侧头肩近景，右侧从左到右为正面、左侧、背面完整全身；不得改为表情、动作、信息或细节宫格。
3. 正面和左侧全身必须以纯白无五官椭圆遮脸，且不得覆盖头发、耳朵、颈部或服装；背面全身不得遮脸。全部近景与三视图必须保持同一套上装、下装、外套、鞋履、发型与配饰，不得串入另一套造型。
4. 只能出现一个角色身份，不得混脸、克隆出不同人物或出现无关人物；完整身体、手脚和鞋履必须可用于生产参考，不得严重裁切或被文字遮挡。
5. 必须符合本次造型生成合同：${job.prompt.slice(0, 6000)}

严格只输出一行 JSON，不要 Markdown、解释或代码围栏：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false，并在 reasons 写简短中文原因。`;
  return new Promise<CharacterLookValidationResult>((resolve, reject) => {
    const child = spawn(codexExecutable(), args, {
      cwd: job.project.rootPath,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    let output = "";
    const append = (chunk: Buffer) => {
      output = `${output}${chunk.toString("utf8")}`.slice(-1_000_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("人物造型视觉校验超过 5 分钟，已停止"));
    }, 5 * 60 * 1000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      if (code !== 0) {
        reject(new Error(`人物造型视觉校验进程退出码 ${code}`));
        return;
      }
      try {
        const result = parseCharacterLookValidation(output);
        const individualRequirementsPassed = !isIndividualAsset || [
          result.layoutCompliant,
          result.ageProportion,
          result.periodMaterial,
          result.cleanlinessWear,
          result.paletteConflict,
          result.rimHairLight,
        ].every((value) => value === true);
        const passed =
          result.pass &&
          result.identityMatch &&
          result.wardrobeCoherent &&
          result.singleIdentity &&
          result.fullBodyComplete &&
          individualRequirementsPassed;
        if (!passed) {
          const dimensions = pngDimensions(outputPath);
          throw new CharacterLookValidationError({
            decision: "fail", reviewer: "automatic", target: "character",
            issueCodes: [
              ...(!result.fullBodyComplete || (isIndividualAsset && result.layoutCompliant !== true) ? ["CHARACTER_BOARD_LAYOUT"] : []),
              ...(!result.identityMatch || !result.singleIdentity ? ["CHARACTER_IDENTITY_DRIFT"] : []),
              ...(isIndividualAsset && result.ageProportion !== true ? ["CHARACTER_AGE_PROPORTION"] : []),
              ...(!result.wardrobeCoherent ? ["CHARACTER_WARDROBE_CONTINUITY"] : []),
              ...(isIndividualAsset && result.periodMaterial !== true ? ["CHARACTER_PERIOD_MATERIAL"] : []),
              ...(isIndividualAsset && result.cleanlinessWear !== true ? ["CHARACTER_CLEANLINESS_WEAR"] : []),
              ...(isIndividualAsset && result.paletteConflict !== true ? ["CHARACTER_PALETTE_CONFLICT"] : []),
              ...(isIndividualAsset && result.rimHairLight !== true ? ["CHARACTER_RIM_HAIR_LIGHT"] : []),
            ],
            notes: result.reasons.join("；") || "身份或完整服装一致性未通过",
            width: dimensions?.width ?? null, height: dimensions?.height ?? null,
            layoutPassed: result.layoutCompliant ?? result.fullBodyComplete,
            identityConsistencyPassed: result.identityMatch && result.singleIdentity,
            ageProportionPassed: result.ageProportion ?? result.identityMatch,
            fullBodyFootwearPassed: result.fullBodyComplete,
            wardrobeContinuityPassed: result.wardrobeCoherent,
            periodMaterialPassed: result.periodMaterial ?? result.wardrobeCoherent,
            cleanlinessWearPassed: result.cleanlinessWear ?? result.wardrobeCoherent,
            paletteConflictPassed: result.paletteConflict ?? result.wardrobeCoherent,
            rimHairLightPassed: result.rimHairLight ?? null,
            checkedAt: new Date().toISOString(),
          });
        }
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(instruction);
  });
}

interface SceneVisualValidationResult {
  pass: boolean;
  periodMatch: boolean;
  spaceComplete: boolean;
  naturalMaterials: boolean;
  maintainedCondition: boolean;
  noModernElements: boolean;
  emptyScene: boolean;
  continuityAnchors: boolean;
  reasons: string[];
}

function parseSceneVisualValidation(output: string): SceneVisualValidationResult {
  const matches = output.match(/\{[^{}]*"pass"\s*:\s*(?:true|false)[^{}]*\}/g) ?? [];
  for (const candidate of matches.reverse()) {
    try {
      const value = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof value.pass !== "boolean") continue;
      return {
        pass: value.pass,
        periodMatch: value.periodMatch === true,
        spaceComplete: value.spaceComplete === true,
        naturalMaterials: value.naturalMaterials === true,
        maintainedCondition: value.maintainedCondition === true,
        noModernElements: value.noModernElements === true,
        emptyScene: value.emptyScene === true,
        continuityAnchors: value.continuityAnchors === true,
        reasons: Array.isArray(value.reasons) ? value.reasons.map(String) : [],
      };
    } catch {
      // Continue to the preceding structured result.
    }
  }
  throw new Error("场景视觉校验没有返回有效结构化结果");
}

function runSceneAssetValidation(job: CodexAssetJob, outputPath: string, logPath: string) {
  const dimensions = pngDimensions(outputPath);
  if (!dimensions || dimensions.width < 1600 || dimensions.height < 900) {
    const review: SceneAssetReview = {
      decision: "fail", reviewer: "automatic", issueCodes: ["FILE_MIN_RESOLUTION"],
      notes: `场景图尺寸低于1600x900：${dimensions?.width ?? 0}×${dimensions?.height ?? 0}`,
      width: dimensions?.width ?? null, height: dimensions?.height ?? null, checkedAt: new Date().toISOString(),
    };
    return Promise.reject(new SceneAssetValidationError(review));
  }
  const parentPath = job.referenceScenes[0]?.path ?? null;
  const imagePaths = parentPath ? [parentPath, outputPath] : [outputPath];
  const generatedImageNumber = parentPath ? 2 : 1;
  const instruction = `你是古装真人短剧场景资产验收器，只审核图片，不生成或修改图片。
${parentPath ? "Image 1 是当前变体依赖的同一场景母版；Image 2 是待验收图。必须检查至少三个固定锚点、尺度、开口、固定设施、材质和空间可达关系连续。" : "Image 1 是待验收的场景正面母版。"}

验收要求：
1. 符合项目明确年代与身份等级；若项目为明朝，建筑、陈设、工具和灯具必须是可信明代，不得清宫化或仙侠化。
2. 独立16:9真人电影空场，成人平视28-35mm自然透视，空间真实可搭建，有前中后景和表演通路；室内必须看见梁架、左右墙体、地面和纵深。
3. 土墙、土炕、木纹、砖石、陶器与布料等自然材质可信，保留合理使用痕迹。自然纹理不是脏破。
4. 可使用且维护正常：无垃圾、霉烂、坍塌、严重破损、随机脏污；也无无依据的豪宅式翻新、过度抛光或现代样板间。
5. 无现代水泥饰面、电器、电线、塑料、不锈钢、现代玻璃灯、玻璃罩煤油灯等穿帮。
6. 无人物、人物剪影、动物、可读文字、乱码、Logo、水印；无动漫、插画、游戏CG、模型或塑料感。
7. ${parentPath ? "与母版共享至少三个固定锚点；反面必须是同一空间严格180度反向，光线变体只允许改变光线、允许的天气和必要灯具状态。" : "正面母版至少有三个清楚可复述的固定定位锚点。"}
8. 生成合同：${job.prompt.slice(0, 6000)}

严格只输出一行JSON，不要Markdown：
{"pass":true,"periodMatch":true,"spaceComplete":true,"naturalMaterials":true,"maintainedCondition":true,"noModernElements":true,"emptyScene":true,"continuityAnchors":true,"reasons":[]}
任一硬要求失败时pass必须为false，并在reasons写简短中文问题。`;
  return new Promise<SceneAssetReview>((resolve, reject) => {
    const child = spawn(codexExecutable(), codexExecArgs(job.project.rootPath, imagePaths), {
      cwd: job.project.rootPath, env: process.env, stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    let output = "";
    const append = (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(-1_000_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timeout = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("场景视觉校验超过5分钟，已停止")); }, 5 * 60 * 1000);
    child.on("error", (error) => { clearTimeout(timeout); writeFileSync(logPath, output, "utf8"); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      if (code !== 0) { reject(new Error(`场景视觉校验进程退出码 ${code}`)); return; }
      try {
        const result = parseSceneVisualValidation(output);
        const passed = result.pass && result.periodMatch && result.spaceComplete && result.naturalMaterials &&
          result.maintainedCondition && result.noModernElements && result.emptyScene && result.continuityAnchors;
        const review: SceneAssetReview = {
          decision: passed ? "pass" : "fail", reviewer: "automatic",
          issueCodes: passed ? [] : [
            !result.periodMatch && "PERIOD_MISMATCH", !result.spaceComplete && "SPACE_INCOMPLETE",
            !result.naturalMaterials && "MATERIALS_UNNATURAL", !result.maintainedCondition && "DIRTY_RUINED_OR_OVER_RENOVATED",
            !result.noModernElements && "MODERN_INTRUSION", !result.emptyScene && "NON_EMPTY_SCENE",
            !result.continuityAnchors && "CONTINUITY_ANCHORS_FAILED",
          ].filter((item): item is string => Boolean(item)),
          notes: result.reasons.join("；") || (passed ? "自动视觉质检通过" : "场景视觉质检未通过"),
          width: dimensions.width, height: dimensions.height, checkedAt: new Date().toISOString(),
        };
        if (!passed) throw new SceneAssetValidationError(review);
        resolve(review);
      } catch (error) { reject(error); }
    });
    child.stdin.end(instruction);
  });
}

function runCodex(
  job: CodexAssetJob,
  outputPath: string,
  logPath: string,
) {
  const args = codexExecArgs(
    job.project.rootPath,
    job.referenceScenes.map((reference) => reference.path),
  );
  const referenceDescription = job.referenceScenes.length
    ? job.referenceScenes
        .map(
          (reference, index) =>
            job.slot.kind === "scene"
              ? sceneViewRole(job.slot.entityName) === "reverse" && index === 0
                ? `Image 1 = “${job.slot.entityName}”唯一强制正面母版“${reference.entityName}”：必须锁定其全部建筑、固定道具、空间坐标、画风、光影、色温和色调，只把摄影机移动到物理对侧并水平转向约180°：${reference.path}`
                : `Image ${index + 1} = 同一母场景的“${reference.entityName}”父版本／相邻区域参考图：${reference.path}`
              : job.slot.kind === "character"
                ? `Image ${index + 1} = “${job.slot.entityName}”身份母版：只锁脸、年龄感、五官比例、体型与可识别气质；必须生成当前 ${job.slot.lookCode ?? "L001"} · ${job.slot.lookLabel ?? "基础造型"} 的完整服装、鞋履、发型和配饰：${reference.path}`
                : `Image ${index + 1} = 同一道具“${reference.entityName}”的已有版本／前一状态参考图：${reference.path}`,
        )
        .join("\n")
    : "没有输入参考图。";
  const instruction = `使用已安装的 $imagegen 技能和内置 image_gen 工具生成一张新的项目资产图。
必须使用内置 image_gen，不得改用需要 OPENAI_API_KEY 的 API/CLI 后备路径。
这是一次真实生成任务，不要只回复提示词。

${referenceDescription}

${job.prompt}

保存与验收要求：
1. 图像生成完成后，从 Codex 默认生成目录选取最终图片，复制到这个精确路径：
${outputPath}
2. 最终文件必须是 PNG，严格${job.outputAspectRatio === "9:16" ? "竖向 9:16" : "横向 16:9"}。若内置结果比例不是 ${job.outputAspectRatio}，使用本机图像工具居中裁切为 ${job.outputAspectRatio} 后再保存；不得拉伸。
3. 不得覆盖或修改其他文件，不得把项目最终资产只留在 Codex 默认生成目录。
4. 保存后自行检查文件存在且画面符合提示词。只有完成保存后才能结束任务。
`;
  return new Promise<void>((resolve, reject) => {
    const child = spawn(codexExecutable(), args, {
      cwd: job.project.rootPath,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    let output = "";
    const append = (chunk: Buffer) => {
      output = `${output}${chunk.toString("utf8")}`.slice(-2_000_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Codex 图像生成超过 15 分钟，已停止"));
    }, 15 * 60 * 1000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      if (code === 0) resolve();
      else {
        const lines = output.trim().split("\n").filter(Boolean);
        const lastLine =
          lines.find((line) => /^error:/i.test(line)) ??
          lines.at(-1) ??
          `Codex 退出码 ${code}`;
        reject(new Error(lastLine));
      }
    });
    child.stdin.end(instruction);
  });
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runGrsai(
  job: CodexAssetJob,
  outputPath: string,
  onProgress: (progress: number) => void,
  onTaskId: (taskId: string | null) => void,
) {
  const apiKey = readGrsaiApiKey();
  if (!apiKey) {
    throw new Error("GRS AI 备用链路未配置 API Key");
  }
  const urls = await Promise.all(
    job.referenceScenes.map((reference) =>
      grsaiReferenceDataUrl(reference.path),
    ),
  );
  let taskId = job.slot.providerTaskId ?? undefined;
  if (!taskId) {
    const created = await grsaiPostJson(
      `${DEFAULT_GRSAI_BASE_URL}/v1/draw/completions`,
      apiKey,
      {
        model: "gpt-image-2",
        prompt: job.prompt,
        aspectRatio: job.outputAspectRatio === "9:16" ? "941x1672" : "1672x941",
        quality: "auto",
        urls,
        variants: 1,
        webHook: "-1",
        shutProgress: true,
      },
      120_000,
    );
    if (created.code != null && created.code !== 0) {
      throw new Error(`GRS AI 拒绝提交：${created.msg || created.code}`);
    }
    taskId = created.data?.id || created.id;
  }
  if (!taskId) {
    throw new Error(
      "GRS AI 提交状态不确定且未返回任务 ID；为避免重复扣费，未自动重提",
    );
  }
  onTaskId(taskId);
  let result: GrsaiTaskResult | undefined;
  for (let attempt = 0; attempt < 360; attempt += 1) {
    const envelope = await grsaiPostJson(
      `${DEFAULT_GRSAI_BASE_URL}/v1/draw/result`,
      apiKey,
      { id: taskId },
    );
    if (envelope.code != null && envelope.code !== 0) {
      throw new Error(
        `GRS AI 查询失败：${envelope.msg || envelope.code}`,
      );
    }
    result = envelope.data;
    onProgress(result?.progress ?? 0);
    events.publish("storyboard.asset.progress", {
      slotId: job.slot.id,
      provider: "grsai",
      progress: result?.progress ?? 0,
    });
    if (result?.status === "succeeded") break;
    if (result?.status === "failed") {
      throw new Error(
        `GRS AI 生成失败：${
          result.failure_reason || result.error || "未知原因"
        }`,
      );
    }
    await delay(5_000);
  }
  if (result?.status !== "succeeded") {
    throw new Error("GRS AI 生成超过 30 分钟，已停止轮询");
  }
  const url = grsaiResultUrl(result);
  if (!url) throw new Error("GRS AI 已完成但没有返回图片地址");
  await grsaiDownloadAndNormalize(url, outputPath, job.outputAspectRatio === "9:16"
    ? { width: 900, height: 1600 }
    : { width: 1600, height: 900 });
  return taskId;
}

export function buildModerationSafeAssetPrompt(
  slot: Pick<StoryboardAssetSlot, "kind" | "entityName"> &
    Partial<Pick<StoryboardAssetSlot, "lookCode" | "lookLabel" | "assetClass" | "assetProfile" | "projectAssetVariantId">>,
  originalPrompt = "",
) {
  const common = `横向 16:9 生产资产参考图；中性、干净、非剧情瞬间；禁止人物动作、动物、血液、伤口、尸体、残肢、内脏、屠宰过程、暴力、文字、Logo 和水印。`;
  const styleLock = /【项目视觉风格硬锁】[\s\S]*?(?=\n(?:输出硬锁|事实与身份提取|设定板固定版式|物种硬锁|关联剧情|negative):|$)/
    .exec(originalPrompt)?.[0]?.trim() ?? "【项目视觉风格硬锁】\n服从原任务已确定的项目选择，不得擅自改换时代或类型。";
  if (slot.kind === "scene") {
    if (sceneViewRole(slot.entityName) === "reverse") {
      return `为场景“${slot.entityName}”生成同一地点的严格反面无人物空镜。${styleLock}\nImage 1 是唯一正面母版，必须原样锁定全部建筑、固定设施、道路、地面、岩壁、海岸线、植被、固定道具、空间坐标、材质、画风、天气、光源方向、阴影、曝光、色温与色调。摄影机保持成人眼高水平正视，从正面核心拍摄区移动到物理对侧并水平转向约180°；只改变摄影机位置、观看方向和真实遮挡形成的可见面，禁止增删、移动、替换或重新设计任何固定元素，禁止水平翻转、相似场景重绘、俯拍、仰拍、航拍和斜角全景。至少保留3个与正面图可交叉定位的固定锚点。${common}
negative: person, people, animal, different building, redesigned architecture, moved prop, changed layout, changed material, changed lighting, changed color grading, mirrored image, same camera direction, aerial view, high angle, low angle, readable text, subtitle, logo, watermark`;
    }
    return `为场景“${slot.entityName}”生成一张空置、整洁、可连续取景的环境资产图。${styleLock}\n${common}
只表现建筑、地形、道路、入口、操作台、容器、棚架、火塘和光线等固定空间结构；工作台保持清空，所有食材和剧情动作均不入画。若附有同地点参考图，严格继承其建筑、地面、围栏、植被、色彩、昼夜和空间锚点。
negative: person, people, animal, meat, blood, wound, carcass, body part, anatomy, butcher scene, violence, readable text, subtitle, logo, watermark`;
  }
  if (slot.kind === "prop") {
    return `为道具“${slot.entityName}”生成一张中性摄影棚标准资产图。${styleLock}\n${common}
同一道具以正视、侧视、背视三视图从左到右等距排列，纯灰背景，完整入画，材质和比例一致。若名称涉及食材，只表现已经清洁、规整、可烹饪的非写实食品块或封装食材，不出现可辨认的动物解剖结构、皮毛、头部、肢体、骨骼断面、血液或体液。
negative: person, people, animal, blood, wound, carcass, body part, anatomy, gore, butcher scene, violence, text, label, logo, watermark`;
  }
  if (slot.kind === "animal") {
    const speciesLock = /物种硬锁：[^\n]+/.exec(originalPrompt)?.[0] ?? "物种硬锁：保持原任务指定的真实动物物种、解剖、体型与斑纹；禁止人形化。";
    return `为动物“${slot.entityName}”生成一张横向16:9中性摄影棚动物资产设定板；干净、非剧情瞬间，禁止血液、伤口、暴力、文字、Logo和水印。
${styleLock}
${speciesLock}
同一只动物、同一物种与斑纹；完整正侧背三视图、头部细节、自然状态和物种正确动作。
negative: human, person, human face, humanoid, human clothes, wrong species, mixed species, duplicate animal, text, logo, watermark`;
  }
  if (slot.assetClass === "costume_board") {
    return `为“${slot.entityName}”生成横向16:9中性摄影棚服装选择板。${styleLock}
Image 1 只锁定人物年龄阶段与体型。严格从左到右排列5套完整全身正面造型，对应01、02、03、04、05；五套都符合原任务剧情场景，但服装款式、主辅色、层次、面料、发型轮廓与鞋履明显不同，不只是换颜色。不要发饰，不要耳环，不要手持道具；头顶到鞋底完整可见。只允许简洁数字01–05，禁止其他文字、Logo和水印。
${common.replace("禁止人物动作、动物、", "禁止剧情动作、动物、").replace("文字、", "说明文字、")}
negative: fewer than five outfits, more than five outfits, duplicate outfit, same design, cropped shoes, hair accessory, earrings, unrelated prop, paragraph, arrow, logo, watermark`;
  }
  if (slot.assetClass === "cohesive_ensemble" || slot.assetClass === "crowd") {
    const profile = slot.assetProfile?.groupProfile as { memberCount?: number; sharedPalette?: string[] } | undefined;
    const count = profile?.memberCount ?? 4;
    return `为群像“${slot.entityName}”生成横向16:9中性摄影棚群像资产板。${styleLock}
严格出现${count}名完整全身成员，不多不少；每人脸型、五官、发型、身高和胖瘦不同，禁止复制脸、镜像脸和同体型克隆。${slot.assetClass === "cohesive_ensemble" ? `服装属于同一职业/身份体系，主色接近${profile?.sharedPalette?.join("、") || "原任务色系"}，款式允许小幅区别。` : "普通群众服装颜色与款式自然不同，不穿统一制服。"}中性摄影棚背景，无剧情动作、文字、Logo和水印。
negative: wrong count, duplicate face, duplicate hairstyle, cloned body, cropped feet, text, logo, watermark`;
  }
  if (slot.assetClass === "individual" && slot.projectAssetVariantId) {
    return `为人物“${slot.entityName}”生成横向16:9生产级完整角色资产设计板。${styleLock}
${STANDARD_CHARACTER_REFERENCE_SUFFIX}
Image 1（若有）只锁脸、年龄感、五官比例、体型和可识别气质。真实皮肤和面料，暖白或浅灰棚拍背景，无伤口、无血液、无Logo、无水印。
negative: portrait-only, vertical sheet, two-column portrait, information panel, expression grid, action grid, bottom detail panel, missing front left-side or back full-body view, bust-only, cropped head, cropped feet, missing shoes, unmasked front full-body face, unmasked left-side full-body face, masked back full-body face, face mask covering hair ears or neck, mask, medical mask, face covering, mosaic face, extra person, duplicate identity, blood, wound, text on face, arrow, logo, watermark`;
  }
  return `为人物“${slot.entityName}”生成一张中性摄影棚人物资产设定板，当前完整造型阶段为 ${slot.lookCode ? `${slot.lookCode} · ${slot.lookLabel ?? "完整造型"}` : "基础造型"}。${common}
${styleLock}
${STANDARD_CHARACTER_REFERENCE_SUFFIX}
Image 1（若有）只锁脸、年龄感、五官比例、体型与可识别气质；同一成年人物、同一身份、同一套当前阶段完整服装、鞋履、发型与配饰；暖白或浅灰背景，真实人体比例，手脚完整。
negative: wrong era, wrong project style, wardrobe redesign, clothing recolor, identity mixing, information panel, expression grid, action grid, bottom detail panel, unmasked front or left-side full-body face, masked back full-body face, blood, wound, violence, weapon action, body horror, extra person, cropped hands, cropped feet, text, logo, watermark`;
}

async function runGrsaiOnce(
  job: CodexAssetJob,
  outputPath: string,
  onProgress: (progress: number) => void,
  onTaskId: (taskId: string | null) => void,
) {
  // A failed provider submission may already have consumed quota. Prompt
  // rewriting and a second submit therefore require an audited repair and
  // explicit approval; the generator records the first failure instead of
  // performing an invisible paid retry here.
  return runGrsai(job, outputPath, onProgress, onTaskId);
}

export interface AssetGenerator {
  preflight(projectId: string, slotIds: string[]): void;
  preflightProjectAssets(
    projectId: string,
    slotIds: string[],
    options?: { allowAssetQuarantineRetry?: boolean },
  ): string[];
  enqueue(
    projectId: string,
    episodeNumber: number,
    slotIds?: string[],
    provider?: "auto" | "codex" | "grsai",
  ): number;
  enqueueProjectAssets(
    projectId: string,
    slotIds?: string[],
    provider?: "auto" | "codex" | "grsai",
    options?: { allowAssetQuarantineRetry?: boolean },
  ): number;
}

export class CodexAssetGenerator implements AssetGenerator {
  private readonly queue: CodexAssetJob[] = [];
  private running = false;
  private activeWorkers = 0;
  private activeSceneWorkers = 0;
  private activeNonSceneWorkers = 0;
  private readonly maxConcurrentSceneJobs = 2;
  private readonly maxConcurrentNonSceneJobs = 1;
  private readonly drainWaiters: Array<() => void> = [];

  constructor(
    private readonly database: DramaDatabase,
    private readonly controlCenter?: ControlCenter,
  ) {
    // The retired portrait-sheet contract produced 9:16 two-column images.
    // Keep the files visible for comparison, but require regeneration under
    // the complete landscape character-asset-board contract.
    for (const slot of database.listStoryboardAssetSlots(undefined, undefined, undefined, true)) {
      if (
        slot.kind !== "character" ||
        slot.assetClass !== "individual" ||
        !slot.projectAssetVariantId ||
        slot.state !== "generated" ||
        !slot.imagePath
      ) continue;
      const dimensions = pngDimensions(slot.imagePath);
      if (!dimensions || dimensions.width >= dimensions.height) continue;
      database.updateStoryboardAssetSlot(slot.id, {
        state: "generation_failed",
        generationError: "旧版竖向双栏人物图不符合完整角色资产板格式，请重生成横向16:9正侧背全身资产板",
        generationProgress: 0,
      });
    }
    const interrupted = database.listStoryboardAssetSlots(undefined, undefined, undefined, true).filter(
      (item) =>
        item.state === "generating" ||
        (item.state === "generation_failed" &&
          item.generationError ===
            "应用在生成期间退出，请重新点击生成"),
    );
    const resumableSources: string[] = [];
    for (const slot of interrupted) {
      if (slot.inheritedFromSlotId && !slot.imagePath) continue;
      let quarantineReason = "";
      try { this.assertSlotsNotQuarantined(slot.projectId, [slot]); }
      catch (error) { quarantineReason = error instanceof Error ? error.message : String(error); }
      if (quarantineReason) {
        const blocked = database.updateStoryboardAssetSlot(slot.id, {
          state: "generation_failed",
          generationError: quarantineReason.slice(0, 1000),
          generationProgress: 0,
        }) ?? slot;
        this.recordAssetProgress(blocked, "blocked", "启动恢复已被故障隔离阻断", false);
        database.releaseStoryboardAssetReservations(slot.id);
        continue;
      }
      const project = database.getProject(slot.projectId);
      const outputAspectRatio = outputAspectRatioForSlot(slot);
      const recovered = project
        ? findRecoverableAssetOutput(project, slot, outputAspectRatio)
        : null;
      if (recovered) {
        const completed = database.updateStoryboardAssetSlot(slot.id, {
          state: "generated",
          imagePath: recovered,
          generationError: null,
          generationProgress: 100,
          inheritedFromSlotId: null,
        }) ?? slot;
        database.propagateStoryboardAssetToLaterEpisodes(slot.id);
        this.recordAssetProgress(completed, "completed", "启动恢复已找到完整资产输出", false, { outputPath: recovered });
      } else if (
        project &&
        slot.generationPromptPath &&
        existsSync(slot.generationPromptPath)
      ) {
        const prompt = readFileSync(slot.generationPromptPath, "utf8");
        const references = assetContinuityReferences(
          slot,
          database.listStoryboardAssetSlots(slot.projectId),
        ).filter((candidate) => Boolean(candidate.imagePath));
        const resumed = database.updateStoryboardAssetSlot(slot.id, {
          state: "generating",
          generationError: null,
        }) ?? slot;
        this.queue.push({
          project,
          slot: database.getStoryboardAssetSlot(slot.id)!,
          prompt,
          promptPath: slot.generationPromptPath,
          referenceScenes: references.map((candidate) => ({
            entityName: candidate.entityName,
            path: candidate.imagePath!,
          })),
          provider: slot.generationProvider ?? "codex",
          outputAspectRatio,
        });
        resumableSources.push(slot.id);
        events.publish("storyboard.asset.resumed", {
          slotId: slot.id,
          provider: slot.generationProvider ?? "codex",
          providerTaskId: slot.providerTaskId,
        });
        this.recordAssetProgress(resumed, "accepted", "应用启动后已恢复中断的资产任务并重新排队", false);
      } else if (slot.state === "generating") {
        const failed = database.updateStoryboardAssetSlot(slot.id, {
          state: "generation_failed",
          generationError: "应用在生成期间退出，请重新点击生成",
          generationProgress: 0,
        }) ?? slot;
        this.recordAssetFailure(failed, "应用在生成期间退出且缺少可恢复提示词");
      }
    }
    for (const slotId of resumableSources) {
      database.reserveStoryboardAssetForLaterEpisodes(slotId);
    }
    if (this.queue.length) queueMicrotask(() => void this.drain());
  }

  private progressSubjectId(slot: StoryboardAssetSlot) {
    const variantId = slot.boundProjectAssetVariantId ?? slot.projectAssetVariantId;
    return variantId ? `dramaflow:${variantId}` : `project-asset-slot:${slot.id}`;
  }

  private slotAssetId(slot: StoryboardAssetSlot) {
    const variantId = slot.boundProjectAssetVariantId ?? slot.projectAssetVariantId;
    return variantId ? `dramaflow:${variantId}` : null;
  }

  private isSystemicIncident(incident: { errorCode: string; category: IncidentCategory }) {
    return [
      "ASSET_GENERATION_NETWORK_TIMEOUT",
      "ASSET_RESOURCE_LIMIT",
      "ASSET_AUTH_OR_RISK_CONTROL",
      "ASSET_PLATFORM_UI_CHANGED",
    ].includes(incident.errorCode);
  }

  private isRecentSystemicIncident(incident: { lastSeenAt: string }) {
    const lastSeenAt = Date.parse(incident.lastSeenAt);
    return !Number.isFinite(lastSeenAt) || Date.now() - lastSeenAt <= SYSTEMIC_INCIDENT_PROJECT_BLOCK_MS;
  }

  private incidentAffectedAssetIds(incident: {
    assetId?: string | null;
    evidence: Record<string, unknown>;
  }) {
    return new Set([
      incident.assetId,
      ...(Array.isArray(incident.evidence.assetIds)
        ? incident.evidence.assetIds.map(String)
        : []),
    ].filter((value): value is string => Boolean(value)));
  }

  private isProjectWideSystemicIncident(incident: {
    assetId?: string | null;
    errorCode: string;
    category: IncidentCategory;
    evidence: Record<string, unknown>;
  }) {
    return this.isSystemicIncident(incident) && !this.incidentAffectedAssetIds(incident).size;
  }

  private assertSlotsNotQuarantined(
    projectId: string,
    slots: StoryboardAssetSlot[],
    options: { allowAssetQuarantineRetry?: boolean } = {},
  ) {
    const activeIncidents = this.controlCenter?.listIncidents().filter((incident) =>
      incident.projectId === projectId && incident.quarantined && incident.status !== "resolved",
    ) ?? [];
    // Network, capacity, authentication, and UI incidents can indicate a
    // project-wide outage, but that signal must not freeze unrelated assets
    // forever. After the project-wide window expires, the incident's own
    // assetIds remain quarantined by the asset-specific check below.
    const systemic = activeIncidents.filter((incident) =>
      this.isProjectWideSystemicIncident(incident) &&
      this.isRecentSystemicIncident(incident));
    if (slots.length && systemic.length) {
      throw new Error(`项目级系统故障仍在隔离，禁止继续批量提交：${systemic.map((item) => item.fingerprint.slice(0, 12)).join("、")}`);
    }
    // A user who explicitly asks to regenerate a selected asset has supplied
    // a new paid-attempt authorization.  Let that one selected asset retry
    // after its prompt has been rebuilt, but never bypass a current project
    // wide outage (checked above).  This is deliberately not the default for
    // automatic/background submissions.
    if (options.allowAssetQuarantineRetry) return;
    const blocked = slots.flatMap((slot) => {
      const assetId = this.slotAssetId(slot);
      if (!assetId) return [];
      const incidents = activeIncidents.filter((incident) => {
        return this.incidentAffectedAssetIds(incident).has(assetId);
      });
      if (!incidents.length) return [];
      const variantId = slot.boundProjectAssetVariantId ?? slot.projectAssetVariantId;
      const variant = variantId ? this.database.getProjectAssetVariant(variantId) : null;
      const hasRecoveredIdentityMaster = variant?.variantType === "identity" &&
        [variant.referencePath, variant.imagePath].some((path) => Boolean(path && existsSync(path)));
      const unresolved = incidents.some((incident) =>
        incident.errorCode !== "ASSET_FILE_MISSING" || !hasRecoveredIdentityMaster);
      return unresolved ? [assetId] : [];
    });
    if (blocked.length) {
      throw new Error(`项目资产故障仍在隔离，禁止绕过诊断/审批再次提交：${[...new Set(blocked)].join("、")}`);
    }
  }

  private recordAssetProgress(
    slot: StoryboardAssetSlot,
    kind: "accepted" | "started" | "heartbeat" | "completed" | "blocked" | "failed",
    message: string,
    notifyLark = kind !== "heartbeat",
    metadata: Record<string, unknown> = {},
  ) {
    return this.controlCenter?.addProgress({
      subjectType: "project_asset",
      subjectId: this.progressSubjectId(slot),
      kind,
      current: Number(slot.generationProgress ?? 0),
      total: 100,
      message,
      hostId: this.database.setting("controlHostId", "home"),
      notifyLark,
      metadata: {
        projectId: slot.projectId,
        episodeNumber: slot.episodeNumber,
        slotId: slot.id,
        assetId: this.slotAssetId(slot),
        entityName: slot.entityName,
        provider: slot.generationProvider,
        ...metadata,
      },
    });
  }

  private recordAssetFailure(slot: StoryboardAssetSlot, message: string, options: {
    errorCode?: string;
    category?: IncidentCategory;
    evidence?: Record<string, unknown>;
  } = {}) {
    const current = this.database.getStoryboardAssetSlot(slot.id) ?? slot;
    const releasedReservations = this.database.releaseStoryboardAssetReservations(current.id);
    if (!this.controlCenter) return null;
    const assetId = current.boundProjectAssetVariantId
      ? `dramaflow:${current.boundProjectAssetVariantId}`
      : current.projectAssetVariantId
        ? `dramaflow:${current.projectAssetVariantId}`
        : "";
    const errorCode = options.errorCode ?? (/超时|超过\s*\d+(?:\.\d+)?\s*分钟|timeout|reconnect|websocket|transport|network|连接|断线/i.test(message)
      ? "ASSET_GENERATION_NETWORK_TIMEOUT"
      : /审核|moderation|违禁|敏感|rejected/i.test(message)
        ? "ASSET_PROMPT_OR_CONTENT_REJECTED"
        : /等待|缺少|母版|参考图|文件/i.test(message)
          ? "ASSET_DEPENDENCY_BLOCKED"
          : "ASSET_GENERATION_FAILED");
    const incident = this.controlCenter.recordIncident({
      idempotencyKey: `asset-slot:${current.id}:${current.updatedAt}`,
      projectId: current.projectId,
      assetId: assetId || null,
      taskId: null,
      platform: null,
      stage: "project_asset_generation",
      errorCode,
      message,
      category: options.category ?? classifyIncident(errorCode, message),
      evidence: {
        assetId,
        slotId: current.id,
        entityName: current.entityName,
        episodeNumber: current.episodeNumber,
        provider: current.generationProvider,
        providerTaskId: current.providerTaskId,
        promptPath: current.generationPromptPath,
        imagePath: current.imagePath,
        ...(options.evidence ?? {}),
      },
    });
    const affectedIds = this.incidentAffectedAssetIds(incident);
    const projectWideSystemic = this.isProjectWideSystemicIncident(incident);
    this.recordAssetProgress(
      current,
      incident.quarantined ? "blocked" : "failed",
      incident.quarantined
        ? projectWideSystemic
          ? `系统级资产故障已重复 ${incident.occurrenceCount} 次，项目资产队列已暂停并进入Codex诊断`
          : `同类资产故障已重复 ${incident.occurrenceCount} 次，仅相关资产已隔离并进入Codex诊断`
        : `资产生成失败：${message}`,
      !incident.quarantined,
      {
        incidentId: incident.id,
        fingerprint: incident.fingerprint,
        quarantineScope: projectWideSystemic ? "project" : "asset",
        releasedReservations: releasedReservations.length,
      },
    );
    if (incident.quarantined) {
      const paused = this.queue.filter((queued) => {
        if (queued.slot.projectId !== current.projectId) return false;
        if (projectWideSystemic) {
          return !current.generationProvider || queued.slot.generationProvider === current.generationProvider;
        }
        const queuedAssetId = this.slotAssetId(queued.slot);
        return Boolean(queuedAssetId && affectedIds.has(queuedAssetId));
      });
      const pausedSlotIds = new Set(paused.map((queued) => queued.slot.id));
      for (const queued of paused) {
        const queuedSlot = this.database.getStoryboardAssetSlot(queued.slot.id);
        if (!queuedSlot || queuedSlot.state !== "generating") continue;
        const blockedSlot = this.database.updateStoryboardAssetSlot(queuedSlot.id, {
          state: "needs_generation",
          generationError: `同类故障已隔离（${incident.fingerprint.slice(0, 12)}），等待Codex诊断或人工批准后恢复`,
          generationProgress: 0,
        }) ?? queuedSlot;
        this.database.releaseStoryboardAssetReservations(queuedSlot.id);
        this.recordAssetProgress(
          blockedSlot,
          "blocked",
          `受同类故障影响已暂停排队，等待Codex诊断或人工批准`,
          false,
          { incidentId: incident.id, fingerprint: incident.fingerprint },
        );
      }
      for (let index = this.queue.length - 1; index >= 0; index -= 1) {
        if (pausedSlotIds.has(this.queue[index].slot.id)) this.queue.splice(index, 1);
      }
      events.publish("storyboard.asset.queue-blocked", {
        projectId: current.projectId,
        incidentId: incident.id,
        fingerprint: incident.fingerprint,
        quarantineScope: projectWideSystemic ? "project" : "asset",
        pausedCount: paused.length,
      });
    }
    return incident;
  }

  private projectAssetReferences(
    slot: StoryboardAssetSlot,
    projectSlots: StoryboardAssetSlot[],
  ) {
    const references: AssetReference[] = [];
    const add = (entityName: string, path: string | null | undefined) => {
      if (!path || !existsSync(path) || references.some((item) => item.path === path)) return;
      references.push({ entityName, path });
    };
    if (slot.projectAssetVariantId) {
      const variants = this.database.listProjectAssetVariants(slot.projectId);
      const variant = variants.find((candidate) => candidate.id === slot.projectAssetVariantId);
      const agePrefix = /^(A(?:18|28))-/.exec(variant?.variantCode ?? "")?.[1];
      const uploadedReference = variant?.referencePath ?? variants.find((candidate) =>
        candidate.assetId === variant?.assetId &&
        Boolean(agePrefix && candidate.variantCode.startsWith(`${agePrefix}-`)) &&
        Boolean(candidate.referencePath)
      )?.referencePath;
      add(`${slot.entityName}身份参考`, uploadedReference);
      if (variant?.variantType === "identity") {
        add(`${slot.entityName}现有身份母版重排参考`, variant.imagePath);
      } else if (variant && ["look", "state", "age_phase"].includes(variant.variantType)) {
        const identity = matchingProjectAssetIdentity(variant, variants);
        add(`${slot.entityName}头像/身份母版`, identity?.referencePath ?? identity?.imagePath);
      }
      const remakeCurrentImagePath = typeof slot.assetProfile?.remakeCurrentImagePath === "string"
        ? slot.assetProfile.remakeCurrentImagePath
        : null;
      add(`${slot.entityName}当前角色卡修改参考`, remakeCurrentImagePath);
      const selectedBoardId = typeof slot.assetProfile?.selectedCostumeBoardId === "string"
        ? slot.assetProfile.selectedCostumeBoardId
        : null;
      const board = selectedBoardId
        ? this.database.getCharacterCostumeBoard(selectedBoardId)
        : null;
      add(`${slot.entityName}服装五选一`, board?.imagePath);
    } else if (slot.costumeBoardId) {
      const identityReference = typeof slot.assetProfile?.identityReferencePath === "string"
        ? slot.assetProfile.identityReferencePath
        : null;
      add(`${slot.entityName}身份与体型参考`, identityReference);
    }
    for (const candidate of assetContinuityReferences(slot, projectSlots)) {
      add(candidate.entityName, candidate.imagePath);
    }
    return references;
  }

  preflight(projectId: string, slotIds: string[]) {
    const slots = slotIds.map((id) => this.database.getStoryboardAssetSlot(id));
    if (slots.some((slot) => !slot || slot.projectId !== projectId)) {
      throw new Error("部分资产框不存在或不属于所选项目");
    }
    this.assertSlotsNotQuarantined(projectId, slots as StoryboardAssetSlot[]);
  }

  private projectAssetSlotsForRequest(projectId: string, slotIds?: string[]) {
    const projectSlots = this.database.listStoryboardAssetSlots(projectId);
    const variants = this.database.listProjectAssetVariants(projectId);
    const activeVariantIds = new Set(
      variants.filter((variant) => variant.status !== "archived").map((variant) => variant.id),
    );
    const requested = projectSlots.filter(
      (slot) =>
        (Boolean(slot.projectAssetVariantId && activeVariantIds.has(slot.projectAssetVariantId)) || slot.costumeBoardId) &&
        (slotIds === undefined || slotIds.includes(slot.id)),
    );
    const requestedVariants = requested.flatMap((slot) => {
      const variant = slot.projectAssetVariantId
        ? variants.find((candidate) => candidate.id === slot.projectAssetVariantId)
        : null;
      return variant ? [variant] : [];
    });
    const expandedVariantIds = new Set(
      expandProjectAssetVariantDependencies(requestedVariants, variants).map((variant) => variant.id),
    );
    const requestedCostumeBoardIds = new Set(
      requested.flatMap((slot) => slot.costumeBoardId ? [slot.id] : []),
    );
    return projectSlots
      .filter((slot) =>
        Boolean(slot.projectAssetVariantId && expandedVariantIds.has(slot.projectAssetVariantId)) ||
        requestedCostumeBoardIds.has(slot.id),
      )
      .sort((left, right) => {
        const rank = (slot: StoryboardAssetSlot) => {
          const variant = slot.projectAssetVariantId
            ? variants.find((candidate) => candidate.id === slot.projectAssetVariantId)
            : null;
          return variant?.variantType === "identity" ? 0 : variant?.variantType === "look" ? 1 : 2;
        };
        return rank(left) - rank(right) || left.episodeNumber - right.episodeNumber;
      });
  }

  preflightProjectAssets(
    projectId: string,
    slotIds: string[],
    options: { allowAssetQuarantineRetry?: boolean } = {},
  ) {
    const requestedSlots = slotIds.map((id) => this.database.getStoryboardAssetSlot(id));
    if (requestedSlots.some((slot) => !slot || slot.projectId !== projectId)) {
      throw new Error("部分项目资产框不存在或不属于所选项目");
    }
    const selected = this.projectAssetSlotsForRequest(projectId, slotIds);
    const eligible = selected.filter((slot) => {
      try {
        this.assertSlotsNotQuarantined(projectId, [slot], options);
        return true;
      } catch {
        return false;
      }
    });
    // A batch can safely continue with independent unblocked LOOKs. Preserve
    // the full error only when every requested asset is still quarantined.
    if (!eligible.length && selected.length) this.assertSlotsNotQuarantined(projectId, selected, options);
    return eligible.map((slot) => slot.id);
  }

  enqueue(
    projectId: string,
    episodeNumber: number,
    slotIds?: string[],
    provider: "auto" | "codex" | "grsai" = "auto",
    preproduction = false,
    options: { allowAssetQuarantineRetry?: boolean } = {},
  ) {
    const project = this.database.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const targetScopeId = slotIds !== undefined && slotIds.length
      ? this.database.getStoryboardAssetSlot(slotIds[0]!)?.scopeId
      : undefined;
    if (!preproduction) {
      this.database.assertStoryboardLineageCurrent(projectId, episodeNumber, targetScopeId);
      this.database.autoInheritStoryboardAssets(projectId, episodeNumber, targetScopeId);
    }
    const shots = this.database.listStoryboardShots(
      projectId,
      episodeNumber,
      targetScopeId,
    );
    const episodeSlots = this.database.listStoryboardAssetSlots(
      projectId,
      episodeNumber,
      targetScopeId,
    );
    const requestedSlotIds =
      slotIds !== undefined && slotIds.length > 0 && !preproduction
        ? withSceneReverseCounterparts(slotIds, episodeSlots)
        : slotIds;
    const formalProjectSlots = this.database.listStoryboardAssetSlots(projectId);
    const episodeSlotIds = new Set(episodeSlots.map((slot) => slot.id));
    const projectSlots = [
      ...episodeSlots,
      ...formalProjectSlots.filter((slot) => !episodeSlotIds.has(slot.id)),
    ];
    const selected = episodeSlots.filter(
      (slot) =>
        ["needs_generation", "generation_failed"].includes(slot.state) &&
        (preproduction ? Boolean(slot.projectAssetVariantId || slot.costumeBoardId) : !slot.projectAssetVariantId && !slot.costumeBoardId) &&
        (requestedSlotIds === undefined || requestedSlotIds.includes(slot.id)),
    ).sort((left, right) => {
      const priority = (slot: StoryboardAssetSlot) => {
        if (slot.costumeBoardId) return 5;
        const type = slot.projectAssetVariantId
          ? this.database.getProjectAssetVariant(slot.projectAssetVariantId)?.variantType
          : null;
        if (type === "identity") return 0;
        if (type === "base") return 1;
        if (type === "look") return 2;
        if (type === "state" || type === "view" || type === "lighting") return 3;
        if (slot.kind === "scene" && sceneViewRole(slot.entityName) === "reverse") return 4;
        return 2;
      };
      return priority(left) - priority(right) || left.entityName.localeCompare(right.entityName);
    });
    this.assertSlotsNotQuarantined(projectId, selected, options);
    const selectedIds = new Set(selected.map((slot) => slot.id));
    for (const slot of selected) {
      if (slot.kind !== "scene" || sceneViewRole(slot.entityName) !== "reverse") {
        continue;
      }
      const front = sceneFrontCounterpart(slot, episodeSlots);
      const frontReady = Boolean(
        front?.imagePath &&
        ["uploaded", "inherited", "generated"].includes(front.state),
      );
      if (!front || (!frontReady && !selectedIds.has(front.id))) {
        const message = `反面场景“${slot.entityName}”必须先完成本集同名正面场景图；未找到可用正面图，已阻止提交`;
        const blockedSlot = this.database.updateStoryboardAssetSlot(slot.id, {
          state: "needs_generation",
          generationError: message,
          generationProgress: 0,
        }) ?? slot;
        this.recordAssetProgress(blockedSlot, "blocked", message, false, {
          dependencyKind: "scene_front_master",
          frontSlotId: front?.id ?? null,
        });
        throw new Error(message);
      }
    }
    // Prepare every prompt before changing any slot state or starting the
    // queue. A filesystem failure must reject the whole batch without leaving
    // the first few assets marked as generating.
    const preparedJobs: CodexAssetJob[] = [];
    for (const slot of selected) {
      try {
        const promptDirectory = join(
          storyboardScopeDirectory(project, episodeNumber, slot),
          "assets",
          "_prompts",
        );
        mkdirSync(promptDirectory, { recursive: true });
        const promptPath = join(
          promptDirectory,
          `${slot.kind}_${safeName(
            slot.lookCode
              ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
              : slot.entityName,
          )}_${Date.now()}_${randomUUID().slice(0, 8)}.prompt.md`,
        );
        const prompt = buildAssetGenerationPrompt(
          slot,
          shots,
          projectSlots,
          project,
        );
        writeFileSync(promptPath, prompt, "utf8");
        const referenceScenes = this.projectAssetReferences(slot, projectSlots);
        preparedJobs.push({
          project,
          slot,
          prompt,
          promptPath,
          referenceScenes,
          provider,
          outputAspectRatio: outputAspectRatioForSlot(slot),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "资产提示词准备失败";
        const failed = this.database.updateStoryboardAssetSlot(slot.id, {
          state: "generation_failed",
          generationError: message.slice(0, 1000),
          generationProgress: 0,
        }) ?? slot;
        this.recordAssetFailure(failed, message, {
          errorCode: "ASSET_LOCAL_PREPARATION_FAILED",
          category: "archive_or_sync",
          evidence: { preparationPhase: "prompt_and_reference_preparation" },
        });
        throw error;
      }
    }
    for (const job of preparedJobs) {
      const { slot } = job;
      const startedSlot = this.database.updateStoryboardAssetSlot(slot.id, {
        state: "generating",
        generationPromptPath: job.promptPath,
        generationError: null,
        generationProvider:
          provider === "grsai"
            ? "grsai"
            : "codex",
        generationProgress: 0,
        inheritedFromSlotId: null,
      }) ?? this.database.getStoryboardAssetSlot(slot.id) ?? slot;
      this.recordAssetProgress(
        startedSlot,
        "accepted",
        `资产已入队：${startedSlot.entityName}（${startedSlot.generationProvider ?? "auto"}）`,
      );
      this.queue.push({
        ...job,
        slot: this.database.getStoryboardAssetSlot(slot.id)!,
      });
      this.database.reserveStoryboardAssetForLaterEpisodes(slot.id);
    }
    if (selected.length) void this.drain();
    return selected.length;
  }

  enqueueProjectAssets(
    projectId: string,
    slotIds?: string[],
    provider: "auto" | "codex" | "grsai" = "auto",
    options: { allowAssetQuarantineRetry?: boolean } = {},
  ) {
    const selected = this.projectAssetSlotsForRequest(projectId, slotIds);
    const eligible = selected.filter((slot) => {
      try {
        this.assertSlotsNotQuarantined(projectId, [slot], options);
        return true;
      } catch {
        return false;
      }
    });
    if (!eligible.length && selected.length) this.assertSlotsNotQuarantined(projectId, selected, options);
    const byEpisode = new Map<number, string[]>();
    for (const slot of eligible) {
      byEpisode.set(slot.episodeNumber, [...(byEpisode.get(slot.episodeNumber) ?? []), slot.id]);
    }
    let count = 0;
    for (const [episodeNumber, ids] of byEpisode) {
      count += this.enqueue(projectId, episodeNumber, ids, provider, true, options);
    }
    return count;
  }

  private queuedJobDependencyReady(job: CodexAssetJob) {
    const slot = this.database.getStoryboardAssetSlot(job.slot.id) ?? job.slot;
    if (slot.kind === "scene" && sceneViewRole(slot.entityName) === "reverse") {
      const front = sceneFrontCounterpart(
        slot,
        this.database.listStoryboardAssetSlots(slot.projectId, slot.episodeNumber, slot.scopeId),
      );
      if (front && (!front.imagePath || !["uploaded", "inherited", "generated"].includes(front.state))) {
        return false;
      }
    }
    if (slot.kind === "scene" && slot.projectAssetVariantId) {
      const variant = this.database.getProjectAssetVariant(slot.projectAssetVariantId);
      const parentKey = variant?.sceneProfile?.parentVariantKey;
      if (parentKey) {
        const parent = this.database.listProjectAssetVariants(slot.projectId)
          .find((candidate) => candidate.variantKey === parentKey);
        if (parent && (!parent.imagePath || parent.status !== "ready")) return false;
      }
    }
    if (slot.projectAssetVariantId) {
      const variant = this.database.getProjectAssetVariant(slot.projectAssetVariantId);
      if (variant?.variantType === "look") {
        const identity = matchingProjectAssetIdentity(
          variant,
          this.database.listProjectAssetVariants(slot.projectId),
        );
        if (identity && !identity.imagePath && !identity.referencePath) return false;
      }
    }
    return true;
  }

  private takeNextQueuedJob(kind: "scene" | "non_scene") {
    const matchesKind = (job: CodexAssetJob) => kind === "scene" ? job.slot.kind === "scene" : job.slot.kind !== "scene";
    let index = this.queue.findIndex(
      (job) => matchesKind(job) && this.queuedJobDependencyReady(job),
    );
    // If no worker can make progress, surface the original dependency error
    // instead of leaving a permanently stalled queue.
    if (index < 0 && this.activeWorkers === 0) {
      index = this.queue.findIndex(matchesKind);
    }
    if (index < 0) return null;
    return this.queue.splice(index, 1)[0] ?? null;
  }

  private settleDrainIfIdle() {
    if (this.queue.length || this.activeWorkers) {
      this.running = true;
      return false;
    }
    this.running = false;
    for (const resolve of this.drainWaiters.splice(0)) resolve();
    return true;
  }

  private scheduleDrain() {
    if (this.queue.length || this.activeWorkers) this.running = true;
    const start = (job: CodexAssetJob) => {
      this.activeWorkers += 1;
      if (job.slot.kind === "scene") this.activeSceneWorkers += 1;
      else this.activeNonSceneWorkers += 1;
      void this.runJob(job).finally(() => {
        this.activeWorkers -= 1;
        if (job.slot.kind === "scene") this.activeSceneWorkers -= 1;
        else this.activeNonSceneWorkers -= 1;
        this.scheduleDrain();
      });
    };
    while (this.activeSceneWorkers < this.maxConcurrentSceneJobs) {
      const job = this.takeNextQueuedJob("scene");
      if (!job) break;
      start(job);
    }
    while (this.activeNonSceneWorkers < this.maxConcurrentNonSceneJobs) {
      const job = this.takeNextQueuedJob("non_scene");
      if (!job) break;
      start(job);
    }
    this.settleDrainIfIdle();
  }

  private drain() {
    this.scheduleDrain();
    if (!this.running) return Promise.resolve();
    return new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  private async runJob(job: CodexAssetJob) {
        const currentSlot = this.database.getStoryboardAssetSlot(job.slot.id);
        if (!currentSlot || currentSlot.state !== "generating") return;
        job.slot = currentSlot;
        const jobIsCurrent = () => {
          const latest = this.database.getStoryboardAssetSlot(job.slot.id);
          return latest?.state === "generating" && latest.generationPromptPath === job.promptPath;
        };
        const updateCurrentJob = (values: Parameters<DramaDatabase["updateStoryboardAssetSlot"]>[1]) =>
          jobIsCurrent() ? this.database.updateStoryboardAssetSlot(job.slot.id, values) : null;
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        let logPath: string | null = null;
        let validationLogPath: string | null = null;
        let outputPath: string | null = null;
        let sceneReview: SceneAssetReview | null = null;
        let characterValidation: CharacterLookValidationResult | null = null;
        try {
          this.recordAssetProgress(
            currentSlot,
            "started",
            `资产已开工：${currentSlot.entityName}（${currentSlot.generationProvider ?? "auto"}）`,
          );
        if (
          job.slot.kind === "scene" &&
          sceneViewRole(job.slot.entityName) === "reverse"
        ) {
          const front = sceneFrontCounterpart(
            job.slot,
            this.database.listStoryboardAssetSlots(
              job.slot.projectId,
              job.slot.episodeNumber,
              job.slot.scopeId,
            ),
          );
          if (
            !front?.imagePath ||
            !["uploaded", "inherited", "generated"].includes(front.state)
          ) {
            const message = `反面场景“${job.slot.entityName}”缺少已完成的正面母版，已停止生成；请先完成正面图`;
            this.database.updateStoryboardAssetSlot(job.slot.id, {
              state: "generation_failed",
              generationError: message,
              generationProgress: 0,
            });
            events.publish("storyboard.asset.failed", {
              slotId: job.slot.id,
              error: message,
            });
            this.recordAssetFailure(job.slot, message);
            return;
          }
        }
        if (["scene", "prop"].includes(job.slot.kind) || job.slot.projectAssetVariantId) {
          const latestSlot =
            this.database.getStoryboardAssetSlot(job.slot.id) ?? job.slot;
          job.referenceScenes = this.projectAssetReferences(
            latestSlot,
            this.database.listStoryboardAssetSlots(latestSlot.projectId),
          );
          const variant = latestSlot.projectAssetVariantId
            ? this.database.getProjectAssetVariant(latestSlot.projectAssetVariantId)
            : null;
          if (variant && ["look", "state", "age_phase"].includes(variant.variantType)) {
            const identity = matchingProjectAssetIdentity(
              variant,
              this.database.listProjectAssetVariants(latestSlot.projectId),
            );
            const identityPath = identity?.referencePath && existsSync(identity.referencePath)
              ? identity.referencePath
              : identity?.imagePath && existsSync(identity.imagePath)
                ? identity.imagePath
                : null;
            if (!identityPath) {
              const message = `“${latestSlot.entityName}”的服装造型等待身份母版生成完成，请稍后重试`;
              this.database.updateStoryboardAssetSlot(latestSlot.id, {
                state: "generation_failed",
                generationError: message,
                generationProgress: 0,
              });
              events.publish("storyboard.asset.failed", { slotId: latestSlot.id, error: message });
              this.recordAssetFailure(latestSlot, message);
              return;
            }
          }
        }
          outputPath = nextOutputPath(job.project, job.slot);
          const episode = `EP${String(job.slot.episodeNumber).padStart(3, "0")}`;
          const logDirectory = join(
            job.project.rootPath,
            episode,
            "logs",
            "codex-assets",
          );
          mkdirSync(logDirectory, { recursive: true });
          logPath = join(
            logDirectory,
            `${safeName(job.slot.entityName)}_${Date.now()}.log`,
          );
          events.publish("storyboard.asset.generating", {
            slotId: job.slot.id,
          });
          heartbeat = setInterval(() => {
            const current = this.database.getStoryboardAssetSlot(job.slot.id);
            if (!current || current.state !== "generating") return;
            this.recordAssetProgress(
              current,
              "heartbeat",
              `资产生成中：${current.entityName}，进度 ${current.generationProgress}%`,
              false,
            );
          }, 60_000);
          const provider: "codex" | "grsai" =
            job.provider === "grsai"
              ? "grsai"
              : "codex";
          if (job.provider === "grsai") {
            await runGrsaiOnce(
              job,
              outputPath,
              (progress) => {
                updateCurrentJob({
                  generationProvider: "grsai",
                  generationProgress: progress,
                });
              },
              (taskId) => {
                updateCurrentJob({
                  providerTaskId: taskId,
                });
              },
            );
          } else {
            await runCodex(job, outputPath, logPath);
          }
          if (!jobIsCurrent()) return;
          if (job.slot.kind === "character" && job.slot.assetClass === "individual" && job.slot.projectAssetVariantId) {
            await normalizeCharacterBoard(outputPath);
          }
          validatePngAspectRatio(outputPath, job.outputAspectRatio);
          if (job.slot.kind === "character") {
            validationLogPath = join(
              logDirectory,
              `${safeName(
                `${job.slot.entityName}_${job.slot.lookCode ?? "L001"}`,
              )}_${Date.now()}.validation.log`,
            );
            characterValidation = await runCharacterLookValidation(
              job,
              outputPath,
              validationLogPath,
            );
            if (!jobIsCurrent()) return;
          }
          const sceneVariant = job.slot.kind === "scene" && job.slot.projectAssetVariantId
            ? this.database.getProjectAssetVariant(job.slot.projectAssetVariantId)
            : null;
          if (sceneVariant?.sceneProfile) {
            validationLogPath = join(
              logDirectory,
              `${safeName(`${job.slot.entityName}_scene-review`)}_${Date.now()}.validation.log`,
            );
            sceneReview = await runSceneAssetValidation(job, outputPath, validationLogPath);
            if (!jobIsCurrent()) return;
          }
          updateCurrentJob({
            state: "generated",
            imagePath: outputPath,
            generationError: null,
            generationProvider: provider,
            providerTaskId:
              provider === "grsai"
                ? this.database.getStoryboardAssetSlot(job.slot.id)
                    ?.providerTaskId ?? null
                : null,
            generationProgress: 100,
            inheritedFromSlotId: null,
          });
          if (job.slot.projectAssetVariantId) {
            const checksum = createHash("sha256").update(readFileSync(outputPath)).digest("hex");
            const dimensions = pngDimensions(outputPath);
            const target = job.slot.kind === "character"
              ? (job.slot.assetProfile?.variantType === "look" ? "wardrobe" : "character")
              : job.slot.kind === "scene" ? "scene" : job.slot.kind === "animal" ? "animal" : "prop";
            const review: SceneAssetReview = sceneReview ?? {
              decision: "pass", reviewer: "automatic", target,
              issueCodes: [], notes: characterValidation ? "角色资产板自动质检通过" : "文件、比例与生成合同预检通过",
              width: dimensions?.width ?? null, height: dimensions?.height ?? null,
              identityChecksum: job.referenceScenes[0]?.path && existsSync(job.referenceScenes[0].path)
                ? createHash("sha256").update(readFileSync(job.referenceScenes[0].path)).digest("hex")
                : checksum,
              layoutPassed: characterValidation ? characterValidation.layoutCompliant ?? characterValidation.fullBodyComplete : null,
              identityConsistencyPassed: characterValidation ? characterValidation.identityMatch && characterValidation.singleIdentity : null,
              ageProportionPassed: characterValidation ? characterValidation.ageProportion ?? characterValidation.identityMatch : null,
              fullBodyFootwearPassed: characterValidation?.fullBodyComplete ?? null,
              wardrobeContinuityPassed: characterValidation?.wardrobeCoherent ?? null,
              periodMaterialPassed: characterValidation ? characterValidation.periodMaterial ?? characterValidation.wardrobeCoherent : null,
              cleanlinessWearPassed: characterValidation ? characterValidation.cleanlinessWear ?? characterValidation.wardrobeCoherent : null,
              paletteConflictPassed: characterValidation ? characterValidation.paletteConflict ?? characterValidation.wardrobeCoherent : null,
              rimHairLightPassed: characterValidation?.rimHairLight ?? null,
              checkedAt: new Date().toISOString(),
            };
            this.database.recordProjectAssetGenerationAttempt({
              projectId: job.slot.projectId,
              variantId: job.slot.projectAssetVariantId,
              provider,
              model: provider === "codex" ? "imagegen" : "grsai",
              promptPath: job.promptPath,
              outputPath,
              checksum,
              status: "passed",
              review,
              isCurrent: true,
            });
            this.database.reviewProjectAssetVariant(job.slot.projectAssetVariantId, review);
          }
          const propagated =
            this.database.propagateStoryboardAssetToLaterEpisodes(
              job.slot.id,
            );
          events.publish("storyboard.asset.generated", {
            slotId: job.slot.id,
            path: outputPath,
            provider,
            propagatedCount: propagated.length,
          });
          const completedSlot = this.database.getStoryboardAssetSlot(job.slot.id) ?? job.slot;
          this.recordAssetProgress(
            completedSlot,
            "completed",
            `资产已完成：${completedSlot.entityName}`,
            true,
            { outputPath, propagatedCount: propagated.length },
          );
        } catch (error) {
          if (!jobIsCurrent()) return;
          const message =
            error instanceof Error ? error.message : "Codex 生成失败";
          this.database.updateStoryboardAssetSlot(job.slot.id, {
            state: "generation_failed",
            generationError: message.slice(0, 1000),
            generationProgress: 0,
          });
          if (outputPath && job.slot.projectAssetVariantId) {
            const validationReview = error instanceof SceneAssetValidationError || error instanceof CharacterLookValidationError
              ? error.review
              : null;
            const checksum = existsSync(outputPath)
              ? createHash("sha256").update(readFileSync(outputPath)).digest("hex")
              : null;
            this.database.recordProjectAssetGenerationAttempt({
              projectId: job.slot.projectId,
              variantId: job.slot.projectAssetVariantId,
              provider: job.provider === "grsai" ? "grsai" : "codex",
              model: job.provider === "grsai" ? "grsai" : "imagegen",
              promptPath: job.promptPath,
              outputPath,
              checksum,
              status: "failed",
              review: validationReview,
              isCurrent: false,
            });
            const failures = this.database.listProjectAssetGenerationAttempts(job.slot.projectId, job.slot.projectAssetVariantId)
              .filter((attempt) => attempt.status === "failed" || attempt.status === "needs_review");
            if (validationReview && failures.length === 1) {
              const variant = this.database.getProjectAssetVariant(job.slot.projectAssetVariantId);
              if (variant) this.database.updateProjectAssetGenerationPrompts(job.slot.projectId, [{
                variantId: variant.id,
                generationPrompt: `${variant.generationPrompt}\n\n【一次定点返工】只修复以下质检问题，保持身份、时代、材质、配色、版式或场景拓扑中其余已通过字段不变：${validationReview.notes}`,
              }]);
              events.publish("project.assets.auto-retry", { projectId: job.slot.projectId, variantId: job.slot.projectAssetVariantId, issues: validationReview.issueCodes });
              this.enqueueProjectAssets(job.slot.projectId, [job.slot.id], job.provider, { allowAssetQuarantineRetry: true });
              return;
            }
            if (validationReview) this.database.reviewProjectAssetVariant(job.slot.projectAssetVariantId, validationReview);
          }
          this.recordAssetFailure(job.slot, message, {
            ...(error instanceof CharacterLookValidationError
              ? { errorCode: "ASSET_QC_REJECTED", category: "image_semantic_quality" as const }
              : /版本号已用完/.test(message)
                ? { errorCode: "ASSET_LOCAL_VERSION_LIMIT", category: "resource_limit" as const }
              : {}),
            evidence: { generationLogPath: logPath, validationLogPath },
          });
          events.publish("storyboard.asset.failed", {
            slotId: job.slot.id,
            error: message,
          });
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
  }
}
