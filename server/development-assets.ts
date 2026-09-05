import { createHash } from "node:crypto";
import type {
  ProjectAssetDefinition,
  ProjectAssetGroupProfile,
  ProjectAssetKind,
  ProjectAssetOccurrence,
  ProjectAssetTier,
  ProjectAssetVariant,
  ProjectAssetVariantType,
  Project,
} from "../shared/types.js";
import {
  characterFashionResearchBlock,
  STANDARD_CHARACTER_REFERENCE_SUFFIX,
} from "./market-fashion.js";
import {
  characterDesignKnowledgeBlock,
} from "./character-prompt-knowledge.js";
import { inferWardrobeOccasion } from "./wardrobe.js";
import { wardrobeLookLabel } from "./wardrobe-naming.js";

type FashionProjectContext = Pick<Project, "name" | "visualStyleNotes">;

export interface DevelopmentEpisode {
  number: number;
  title: string;
  text: string;
}

export interface DevelopmentAssetPlanPreview {
  sourceChecksum: string;
  planningVersion: string;
  episodes: DevelopmentEpisode[];
  definitions: Array<Omit<ProjectAssetDefinition, "id" | "projectId" | "status" | "createdAt" | "updatedAt"> & { key: string }>;
  variants: Array<Omit<ProjectAssetVariant, "id" | "projectId" | "assetId" | "imagePath" | "checksum" | "referencePath" | "referenceChecksum" | "sourceSlotId" | "status" | "createdAt" | "updatedAt"> & { key: string; assetKey: string }>;
  occurrences: Array<Omit<ProjectAssetOccurrence, "id" | "projectId" | "assetId" | "variantId"> & { assetKey: string; variantKey: string }>;
  warnings: string[];
  summary: {
    episodeCount: number;
    assetCount: number;
    variantCount: number;
    individualCount: number;
    ensembleCount: number;
    crowdCount: number;
    sceneCount: number;
    propCount: number;
    requiredReferenceCount: number;
  };
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function unique(values: string[]) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function compact(value: string, limit = 420) {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

export function parseDevelopmentEpisodes(text: string): DevelopmentEpisode[] {
  const headings = [...text.matchAll(/^##\s*第\s*([零〇一二两三四五六七八九十百千\d]+)\s*集(?:《([^》]+)》)?[^\n]*$/gm)];
  const chinese = (value: string) => {
    if (/^\d+$/.test(value)) return Number(value);
    const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    if (value === "十") return 10;
    const ten = value.indexOf("十");
    if (ten >= 0) return (ten ? digits[value[0]] ?? 0 : 1) * 10 + (value[ten + 1] ? digits[value[ten + 1]] ?? 0 : 0);
    return Number([...value].map((item) => digits[item] ?? 0).join(""));
  };
  return headings.map((heading, index) => ({
    number: chinese(heading[1]),
    title: heading[2]?.trim() || `第${heading[1]}集`,
    text: text.slice(heading.index!, headings[index + 1]?.index ?? text.length).trim(),
  })).filter((episode) => Number.isInteger(episode.number) && episode.number > 0);
}

interface DraftDefinition {
  key: string;
  kind: ProjectAssetKind;
  canonicalName: string;
  aliases: string[];
  tier: ProjectAssetTier;
  description: string;
  evidence: string[];
  groupProfile: ProjectAssetGroupProfile | null;
}

interface DraftVariant {
  key: string;
  assetKey: string;
  variantCode: string;
  variantType: ProjectAssetVariantType;
  label: string;
  description: string;
  generationPrompt: string;
}

interface DraftOccurrence {
  assetKey: string;
  variantKey: string;
  episodeNumber: number;
  sceneKey: string;
  evidence: string;
}

const CORE_IDENTITIES = new Set(["Chloey", "Mika", "Vivian", "Dante", "Jordan", "Sienna", "Ryan"]);
const NAMED_SUPPORTING = new Set(["Mrs. Reyes", "Mrs Reyes"]);
const ROLE_ALIASES: Record<string, string> = {
  导演: "导演",
  校警: "校警",
  保安: "保安",
  同学: "同学",
  医生: "片场医生",
  爆破师: "片场爆破师",
};
const ROLE_STABLE_KEYS: Record<string, string> = {
  校警: "Blackthorne校警",
  同学: "Blackthorne同学",
};
const GROUP_RULES: Array<{
  pattern: RegExp;
  name: string;
  stableKeyName?: string;
  identity: string;
  palette: string[];
  defaultCount?: number;
}> = [
  { pattern: /工作人员/, name: "片场工作人员们", identity: "电影片场工作人员", palette: ["炭灰", "深蓝", "黑色"] },
  { pattern: /(?:学生们|人物[^\n]*学生|围观人群)/, name: "学生们", stableKeyName: "Blackthorne学生们", identity: "东海岸精英私校学生", palette: ["藏蓝", "象牙白", "酒红"] },
  { pattern: /乐队/, name: "学校乐队", stableKeyName: "Blackthorne学校乐队", identity: "私校学校乐队", palette: ["藏蓝", "金色", "象牙白"] },
  { pattern: /两名Vale保镖/, name: "Vale保镖们", identity: "Vale家族安保", palette: ["黑色", "炭灰"], defaultCount: 2 },
];
const PROP_RULES: Array<[RegExp, string, string]> = [
  [/银戒|戒指是送你|这枚/, "银戒指与项链", "十年前的银戒与当前佩戴项链是一件连续性英雄道具"],
  [/Vale家族戒指/, "Vale家族戒指", "Vale家族身份戒指"],
  [/头盔|护目镜/, "特技头盔与护目镜", "特技演员安全头盔和护目镜套件"],
  [/安全绳|主绳|钢索|绞盘/, "威亚安全系统", "安全带、主绳、绞盘与连接件组成的片场安全系统"],
  [/落地垫|气垫/, "特技落地气垫", "屋顶跳跃使用的专业落地垫与气垫"],
  [/手机|信息只有一句/, "手机", "当代智能手机；屏幕文字后期叠加"],
  [/抱着花|把花摔/, "求爱花束", "Ryan使用的求爱花束"],
  [/工作证/, "Blackbird工作证", "片场工作证；不在生成图片中制作可读文字"],
  [/收购合同|合同出口|签下名字/, "收购合同与签字笔", "纸质收购合同和签字笔；合同正文后期叠加"],
  [/药箱|棉签|上药/, "片场医疗箱", "便携医疗箱及基础外伤处理用品"],
];

function sceneBlocks(episode: DevelopmentEpisode) {
  const headings = [...episode.text.matchAll(/^###\s*(\d+-\d+)\s+([^\n]+)$/gm)];
  return headings.map((heading, index) => ({
    key: heading[1],
    title: heading[2].trim(),
    text: episode.text.slice(heading.index!, headings[index + 1]?.index ?? episode.text.length).trim(),
  }));
}

function sceneIdentity(title: string) {
  const cleaned = title
    .replace(/^(?:内景|外景|内外景)[·・\s]*/, "")
    .replace(/[·・](?:夜|日|黄昏|傍晚|清晨|上午|下午|同时|连续|稍后|现在)(?:[·・].*)?$/, "")
    .replace(/^《([^》]+)》/, "$1")
    .trim();
  if (/Chloey.*(?:拖车|化妆拖车)/i.test(cleaned)) return "Chloey化妆拖车";
  if (/Fireline:\s*Reborn.*屋顶片场/i.test(cleaned)) return "Fireline: Reborn屋顶片场";
  if (/^屋顶片场$/.test(cleaned)) return "Fireline: Reborn屋顶片场";
  return cleaned;
}

function sceneLighting(title: string) {
  if (/夜/.test(title)) return "夜景";
  if (/黄昏|傍晚/.test(title)) return "黄昏";
  return "日景";
}

function individualPrompt(
  project: FashionProjectContext,
  name: string,
  phase: string,
  wardrobe: string,
  evidence: string,
  referenceRequired: boolean,
  stateInstruction = "",
) {
  const sharedCostume = phase === "28岁" && ["Chloey", "Mika"].includes(name)
    ? " 本造型服从共享服装结构 FIRELINE-REBORN-CHLOEY-STUNT-COSTUME-01：Chloey演员版与Mika替身版可以共享可识别的轮廓、功能裁片、受力点和材料等级，但为保证同场辨识，两人的主色与近似色系必须不同；用角色专属色替换大面积面料，绝不共享或交换脸。"
    : "";
  const fashion = characterFashionResearchBlock(project, evidence, `${phase}·${wardrobe}`, name);
  const characterDesign = characterDesignKnowledgeBlock(name, null);
  return `为“${name}”生成真人写实、横向16:9生产级完整角色资产设计板。年龄阶段：${phase}；本图唯一服装阶段：${wardrobe}。${referenceRequired ? "必须先绑定用户提供的该年龄阶段真人身份参考图，只锁脸、年龄感、五官比例、体型和气质。" : "依据剧本中的职业、阶层与人物功能建立唯一身份，不使用明星脸或通用网红脸。"}${sharedCostume}
服装必须根据剧情场合与目标受众审美写清风格方向、上装、下装、外层、具体面料、裁剪轮廓、主辅点缀色、完整鞋履、必要配饰、妆容与发型；一张LOOK只允许一套完整服装，不能把不同场景服装拼在同一张图。全图保持同一张脸、同一年龄、同一体型、同一发型与同一完整服装；全身从头到脚，不裁脚，只使用9列×2行固定资产版式，不增加信息栏、表情宫格、动作宫格或底部细节栏。${stateInstruction ? `${stateInstruction.trim()} ` : ""}现代美国写实真人短剧质感，禁止文字、Logo、水印、换脸、混龄、混服装。
${characterDesign}
${fashion}
剧情证据：${evidence}
${STANDARD_CHARACTER_REFERENCE_SUFFIX}`;
}

function groupPrompt(name: string, profile: ProjectAssetGroupProfile, evidence: string) {
  const wardrobe = profile.groupType === "cohesive_identity"
    ? `所有成员服装必须属于同一职业/身份体系，主色严格集中在${profile.sharedPalette.join("、")}，允许领型、外套层次、鞋型和小配件略有差异，但必须一眼看出属于同一团队。`
    : "成员服装的颜色、款式、层次和年代细节可以明显不同，形成自然群众差异。";
  return `为群像“${name}”生成真人写实、横向16:9生产级群像资产板。严格出现${profile.memberCount}名成员，不多不少；每名成员固定编号与站位，全身从头到脚完整可见。${wardrobe}每个人的脸型、五官、肤色观感、发型必须不同，身高、胖瘦、肩宽和年龄观感必须有可辨别差异；禁止复制脸、复制发型、镜像克隆和同体型批量复制。中性摄影棚背景，禁止剧情动作、文字、Logo和水印。剧情证据：${evidence}`;
}

export function parseDevelopmentAssetPlan(text: string, projectContext?: Project): DevelopmentAssetPlanPreview {
  const sourceChecksum = sha256(text);
  const normalized = text.normalize("NFKC").replace(/\r\n/g, "\n");
  const project = projectContext ?? {
    id: "development-asset-preview",
    name: "海外短剧开发稿",
    rootPath: "",
    visualStyle: "modern",
    visualStyleNotes: normalized.slice(0, 4_000),
  };
  const episodes = parseDevelopmentEpisodes(normalized);
  if (!episodes.length) throw new Error("开发稿中没有识别到“第N集”标题");
  const definitions = new Map<string, DraftDefinition>();
  const variants = new Map<string, DraftVariant>();
  const occurrences: DraftOccurrence[] = [];
  const warnings: string[] = [];

  const addDefinition = (value: DraftDefinition) => {
    const existing = definitions.get(value.key);
    definitions.set(value.key, existing ? {
      ...existing,
      aliases: unique([...existing.aliases, ...value.aliases]),
      evidence: unique([...existing.evidence, ...value.evidence]),
      description: existing.description || value.description,
    } : value);
  };
  const addVariant = (value: DraftVariant) => {
    if (!variants.has(value.key)) variants.set(value.key, value);
  };
  const addOccurrence = (value: DraftOccurrence) => {
    if (!occurrences.some((item) => item.assetKey === value.assetKey && item.variantKey === value.variantKey && item.episodeNumber === value.episodeNumber && item.sceneKey === value.sceneKey)) occurrences.push(value);
  };

  for (const episode of episodes) {
    let inheritedLight = "日景";
    for (const scene of sceneBlocks(episode)) {
      const explicitLight = /(?:夜|黄昏|傍晚|日)/.test(scene.title) ? sceneLighting(scene.title) : null;
      if (explicitLight) inheritedLight = explicitLight;
      const cast = unique(
        [...scene.text.matchAll(/^人物[：:]\s*([^\n]+)/gm)]
          .flatMap((match) => match[1].split(/[、,，]/))
          .map((item) => item.trim()),
      );
      const evidence = compact(scene.text);
      for (const raw of cast) {
        if (["工作人员", "学生", "乐队"].includes(raw) || /保镖/.test(raw)) continue;
        const young = /^(?:少年|18岁)/i.test(raw);
        const base = raw.replace(/^(?:少年|18岁)/i, "").trim();
        const canonical = ROLE_ALIASES[base] ?? base;
        if (!canonical) continue;
        const key = `character:${ROLE_STABLE_KEYS[base] ?? canonical}`;
        const tier: ProjectAssetTier = CORE_IDENTITIES.has(canonical) ? "hero" : NAMED_SUPPORTING.has(canonical) ? "supporting" : "background";
        addDefinition({ key, kind: "character_individual", canonicalName: canonical, aliases: unique([raw, base, canonical]), tier, description: `${canonical}的稳定人物身份`, evidence: [evidence], groupProfile: null });
        const phase = young ? "18岁" : CORE_IDENTITIES.has(canonical) ? "28岁" : "成年";
        const occasion = inferWardrobeOccasion(`${scene.title}\n${scene.text}`);
        const wardrobe = wardrobeLookLabel({ sceneTitle: scene.title, sceneText: scene.text, occasion });
        const code = young ? "A18-L001" : `A${canonical === "Chloey" || canonical === "Mika" ? "28" : "ADULT"}-L001`;
        const variantKey = `${key}:${code}`;
        addVariant({ key: variantKey, assetKey: key, variantCode: code, variantType: young ? "age_phase" : "look", label: wardrobe, description: wardrobe, generationPrompt: individualPrompt(project, canonical, phase, wardrobe, evidence, CORE_IDENTITIES.has(canonical)) });
        addOccurrence({ assetKey: key, variantKey, episodeNumber: episode.number, sceneKey: scene.key, evidence });
        if (/Mika/.test(canonical) && /撞伤|烧伤|着火|受伤/.test(scene.text)) {
          const stateCode = `${code}-S-INJURED`;
          const stateKey = `${key}:${stateCode}`;
          addVariant({ key: stateKey, assetKey: key, variantCode: stateCode, variantType: "state", label: `${wardrobe}·受伤状态`, description: "保持同一身份与服装设计，只增加剧本明确的撞伤、烧伤或破损连续性状态", generationPrompt: individualPrompt(project, canonical, phase, wardrobe, evidence, true, "这是状态变体，不是新服装：严格继承基础造型，只表现剧本明确的伤病位置与服装破损，禁止血腥。") });
          addOccurrence({ assetKey: key, variantKey: stateKey, episodeNumber: episode.number, sceneKey: scene.key, evidence });
        }
      }

      for (const rule of GROUP_RULES) {
        if (!rule.pattern.test(scene.text)) continue;
        const exact = /([一二两三四五六七八九十\d]+)名[^\n，。；]*(?:保镖|医生|学生|工作人员|保安)/.exec(scene.text)?.[1];
        const parsedExact = exact === "两" || exact === "二" ? 2 : exact && /^\d+$/.test(exact) ? Number(exact) : null;
        const count = parsedExact ?? rule.defaultCount ?? 4;
        const profile: ProjectAssetGroupProfile = { groupType: "cohesive_identity", memberCount: count, countSource: parsedExact || rule.defaultCount ? "script" : "default", professionOrIdentity: rule.identity, sharedPalette: rule.palette, garmentVariance: "slight", distinctFaces: true, distinctHairstyles: true, distinctBodyTypes: true };
        const key = `ensemble:${rule.stableKeyName ?? rule.name}`;
        const variantKey = `${key}:G001`;
        addDefinition({ key, kind: "character_ensemble", canonicalName: rule.name, aliases: unique([rule.name, rule.identity]), tier: "background", description: `${rule.identity}固定群像`, evidence: [evidence], groupProfile: profile });
        addVariant({ key: variantKey, assetKey: key, variantCode: "G001", variantType: "base", label: `${count}人职业群像`, description: `${count}名固定成员，同身份同色系但面部、发型与体型不同`, generationPrompt: groupPrompt(rule.name, profile, evidence) });
        addOccurrence({ assetKey: key, variantKey, episodeNumber: episode.number, sceneKey: scene.key, evidence });
      }

      if (/(?:群众|路人|围观群众)/.test(scene.text) && !/(?:学生们|学生|乐队)/.test(scene.text)) {
        const profile: ProjectAssetGroupProfile = { groupType: "generic_crowd", memberCount: 6, countSource: "default", professionOrIdentity: "普通群众", sharedPalette: [], garmentVariance: "heterogeneous", distinctFaces: true, distinctHairstyles: true, distinctBodyTypes: true };
        const key = "crowd:普通群众";
        const variantKey = `${key}:G001`;
        addDefinition({ key, kind: "crowd", canonicalName: "普通群众", aliases: ["群众", "路人", "围观群众"], tier: "background", description: "非统一职业身份的普通群众", evidence: [evidence], groupProfile: profile });
        addVariant({ key: variantKey, assetKey: key, variantCode: "G001", variantType: "base", label: "6人普通群众", description: "服装可异质化的固定群众群像", generationPrompt: groupPrompt("普通群众", profile, evidence) });
        addOccurrence({ assetKey: key, variantKey, episodeNumber: episode.number, sceneKey: scene.key, evidence });
      }

      const quickCuts = [...scene.text.matchAll(/^【快切[A-Z]·([^·】]+)·([^】]+)】$/gm)];
      const sceneVariants = quickCuts.length
        ? quickCuts.map((match) => ({
            name: `Blackthorne${match[1].trim()}`,
            light: /夜/.test(match[2]) ? "夜景" : /黄昏|傍晚/.test(match[2]) ? "黄昏" : "日景",
            alias: match[0],
          }))
        : [{ name: sceneIdentity(scene.title), light: inheritedLight, alias: scene.title }];
      for (const sceneVariant of sceneVariants) {
        const sceneName = sceneVariant.name;
        const sceneKey = `scene:${sceneName}`;
        const light = sceneVariant.light;
        const sceneVariantKey = `${sceneKey}:${light}`;
        addDefinition({ key: sceneKey, kind: "scene", canonicalName: sceneName, aliases: [sceneName, sceneVariant.alias], tier: "supporting", description: `${sceneName}的固定空间母版`, evidence: [evidence], groupProfile: null });
        addVariant({ key: sceneVariantKey, assetKey: sceneKey, variantCode: light === "夜景" ? "NIGHT" : light === "黄昏" ? "DUSK" : "DAY", variantType: "lighting", label: light, description: `共享同一空间拓扑的${light}变体`, generationPrompt: `为“${sceneName}”生成横向16:9真人电影级无人物场景资产空镜。建立可供竖屏短剧连续取景的入口、行动路径、前中后景与至少三个固定空间锚点；${light}，现代美国，真实可搭建材质。人物、动物、临时剧情道具、可读文字、Logo和水印不得出现。剧情空间证据：${evidence}` });
        addOccurrence({ assetKey: sceneKey, variantKey: sceneVariantKey, episodeNumber: episode.number, sceneKey: scene.key, evidence });
      }

      for (const [pattern, name, description] of PROP_RULES) {
        if (!pattern.test(scene.text)) continue;
        const key = `prop:${name}`;
        const variantKey = `${key}:P001`;
        addDefinition({ key, kind: "prop", canonicalName: name, aliases: [name], tier: /银戒|Vale家族戒指/.test(name) ? "hero" : "supporting", description, evidence: [evidence], groupProfile: null });
        addVariant({ key: variantKey, assetKey: key, variantCode: "P001", variantType: "base", label: "基础状态", description, generationPrompt: `为道具“${name}”生成横向16:9纯灰摄影棚标准三视图，正、侧、背等距排列，比例、材质、颜色与磨损一致；无人物、手、场景、可读文字、Logo或水印。${description}。剧情证据：${evidence}` });
        addOccurrence({ assetKey: key, variantKey, episodeNumber: episode.number, sceneKey: scene.key, evidence });
      }
    }
  }

  for (const required of ["character:Chloey:A28-L001", "character:Chloey:A18-L001", "character:Mika:A28-L001", "character:Mika:A18-L001"]) {
    if (!variants.has(required)) warnings.push(`未从开发稿提取到核心年龄阶段：${required}`);
  }
  const definitionValues = [...definitions.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.canonicalName.localeCompare(b.canonicalName));
  const variantValues = [...variants.values()].sort((a, b) => a.assetKey.localeCompare(b.assetKey) || a.variantCode.localeCompare(b.variantCode));
  const count = (kind: ProjectAssetKind) => definitionValues.filter((item) => item.kind === kind).length;
  return {
    sourceChecksum,
    planningVersion: `development-assets-v1-${sourceChecksum.slice(0, 12)}`,
    episodes,
    definitions: definitionValues,
    variants: variantValues,
    occurrences,
    warnings,
    summary: {
      episodeCount: episodes.length,
      assetCount: definitionValues.length,
      variantCount: variantValues.length,
      individualCount: count("character_individual"),
      ensembleCount: count("character_ensemble"),
      crowdCount: count("crowd"),
      sceneCount: count("scene"),
      propCount: count("prop"),
      requiredReferenceCount: variantValues.filter((item) => /^(?:character:(?:Chloey|Mika):A(?:18|28)-L001)$/.test(item.key)).length,
    },
  };
}
