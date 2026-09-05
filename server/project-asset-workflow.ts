import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type {
  AssetEvidenceRef,
  CharacterAssetBiography,
  Project,
  ProjectAssetExtractionDraftItem,
  ProjectAssetLibraryImportPreview,
  ProjectAssetSourceConflict,
  ProjectAssetWorkflowPlan,
  ProjectAssetWorkflowRun,
  ProjectVisualContractVersion,
  SourceDocument,
  WardrobePhase,
} from "../shared/types.js";
import { buildCodexExecArgs, codexExecutable } from "./codex-runtime.js";
import type { DramaDatabase } from "./database.js";
import {
  extractProjectAssetPreview,
  PROJECT_ASSET_EXTRACTOR_REVISION,
  type ProjectAssetSourceEpisode,
} from "./project-asset-extraction.js";
import type { WritingService } from "./writing/service.js";
import { documentTextFromBytes, sha256 } from "./writing/parser.js";

const WORKFLOW_ANALYZER_REVISION = "whole-series-asset-workbench-v1";
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

function timestamp() {
  return new Date().toISOString();
}

function safeSegment(value: string) {
  return value.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").replace(/\s+/g, " ") || "未命名";
}

function versionedPath(path: string) {
  if (!existsSync(path)) return path;
  const extension = extname(path);
  const stem = path.slice(0, -extension.length);
  for (let version = 2; version < 10_000; version += 1) {
    const candidate = `${stem}_v${String(version).padStart(3, "0")}${extension}`;
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error(`无法为资产分配新版本：${path}`);
}

function sourceEpisodes(documents: SourceDocument[], database: DramaDatabase) {
  const scripts = new Map<number, SourceDocument>();
  for (const document of documents) {
    if (document.kind !== "reference_script" || document.metadata.directScriptImport !== true) continue;
    const episode = Number(document.metadata.episodeNumber);
    if (!Number.isInteger(episode) || episode < 1 || scripts.has(episode)) continue;
    scripts.set(episode, document);
  }
  if (scripts.size) {
    return [...scripts.entries()].sort(([left], [right]) => left - right).map(([number, document]) => ({
      number,
      title: `第${number}集`,
      text: documentTextFromBytes(document.name, readFileSync(document.snapshotPath)),
      checksum: document.checksum,
    } satisfies ProjectAssetSourceEpisode));
  }
  const novel = documents.find((document) => document.kind === "novel");
  if (!novel) return [];
  return database.listSourceChapters(novel.id).map((chapter) => ({
    number: chapter.chapterNumber,
    title: chapter.title,
    text: chapter.beats.map((beat) => beat.sourceText).join("\n\n"),
    checksum: chapter.checksum,
  } satisfies ProjectAssetSourceEpisode));
}

function stableCharacterId(projectId: string, canonicalName: string) {
  return `character-${createHash("sha256").update(`${projectId}\0${canonicalName.trim().toLocaleLowerCase()}`).digest("hex").slice(0, 24)}`;
}

function inferGender(text: string): CharacterAssetBiography["gender"] {
  if (/(?:她|女子|姑娘|夫人|妻子|母亲|娘亲|姐姐|妹妹|女儿|奶奶|婆婆)/u.test(text)) return "female";
  if (/(?:他|男子|少年|丈夫|父亲|爹|哥哥|弟弟|儿子|爷爷|老汉)/u.test(text)) return "male";
  return "unknown";
}

function inferAge(text: string) {
  const exact = text.match(/(?:年方|年仅|只有|才|约莫|大约)?\s*(\d{1,2})\s*岁/u);
  if (exact) return { value: Number(exact[1]), label: `${exact[1]}岁`, provisional: !/(?:年方|年仅|只有|才)\s*\d{1,2}\s*岁/u.test(exact[0]) };
  const chinese = text.match(/([一二两三四五六七八九十]{1,3})岁/u)?.[1];
  const map: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (chinese && chinese.length === 1) return { value: map[chinese] ?? null, label: `${chinese}岁`, provisional: true };
  const label = /婴儿|襁褓/u.test(text) ? "婴幼儿" : /幼童|孩童|孩子|小娃/u.test(text) ? "儿童" : /少年|少女/u.test(text) ? "少年" : /老者|老人/u.test(text) ? "老年" : "年龄待确认";
  return { value: null, label, provisional: true };
}

function appearanceForItem(item: ProjectAssetExtractionDraftItem, last = false) {
  const occurrence = [...item.occurrences].sort((left, right) =>
    left.episodeNumber - right.episodeNumber || left.sceneKey.localeCompare(right.sceneKey)).at(last ? -1 : 0);
  return {
    chapterNumber: occurrence?.sourceAuthority === "approved_script" ? null : occurrence?.episodeNumber ?? null,
    episodeNumber: occurrence?.sourceAuthority === "approved_script" ? occurrence?.episodeNumber ?? null : null,
    sceneKey: occurrence?.sceneKey ?? null,
  };
}

function visualContract(project: Project, runId: string, sourceFingerprint: string, version: number): ProjectVisualContractVersion {
  const now = timestamp();
  const historical = ["tang", "song", "ming"].includes(project.visualStyle);
  const era = project.visualStyle === "ming" ? "中国明代" : project.visualStyleNotes.trim() || project.visualStyle;
  return {
    id: randomUUID(), projectId: project.id, workflowRunId: runId, version,
    medium: "live_action", audienceStyle: "female_frequency", era, region: "按来源证据与用户修订",
    seasons: [], climate: [], classResourceGradient: "服装、建筑和器物随剧情资源变化递进；贫寒不自动等于脏破。",
    architectureMaterials: historical ? ["木构", "夯土或土坯", "砖石基础", "瓦或茅草屋面", "竹木藤草"] : ["按项目时代与地域可获得材料"],
    wardrobeMaterials: historical ? ["棉布", "粗麻", "细麻", "植物染色织物"] : ["符合时代、身份与场合的真实面料"],
    craftTechnologyCeiling: historical ? ["禁止现代塑料、拉链、电器接口和跨时代工业件"] : ["不得超过项目明确技术上限"],
    paletteSystem: {
      natural: historical
        ? ["艾草绿", "麦穗金", "姜黄", "豆青", "靛蓝", "原麻白"]
        : ["钴蓝", "焦橙", "祖母绿", "茄紫", "赭黄", "胭脂红", "孔雀蓝绿", "灰玫瑰"],
      child: ["柔粉", "杏粉", "藕粉"],
      avoidance: ["同场主要人物主色不得重复"],
    },
    sameSceneColorAvoidance: [],
    cleanlinessWearRules: ["默认干净完整", "只有剧情证据允许轻微褪色、缝线、局部磨白或少量整齐补丁", "禁止过度脏污、破烂和霉烂"],
    lightingRules: ["柔和主光", "清楚的侧后轮廓光", "清楚的发丝光", "白或浅中性摄影棚背景"],
    negativeConstraints: ["禁止美式年鉴造型", "禁止固定英文人名模板", "禁止现代穿帮", "禁止仙侠影楼感", "禁止过度脏破", "图片本体禁止写角色名"],
    userNotes: project.visualStyleNotes,
    sourceChecksum: sourceFingerprint,
    createdAt: now, updatedAt: now,
  };
}

function compileEvidence(
  run: ProjectAssetWorkflowRun,
  item: ProjectAssetExtractionDraftItem,
  documents: SourceDocument[],
  novelText: string,
) {
  const refs: AssetEvidenceRef[] = [];
  const scriptByEpisode = new Map(documents
    .filter((document) => document.kind === "reference_script")
    .map((document) => [Number(document.metadata.episodeNumber), document]));
  for (const [index, occurrence] of item.occurrences.entries()) {
    const document = scriptByEpisode.get(occurrence.episodeNumber) ?? documents.find((candidate) => candidate.kind === "novel");
    if (!document) continue;
    refs.push({
      id: randomUUID(), projectId: run.projectId, workflowRunId: run.id,
      entityType: item.kind === "character_individual" ? "character" : item.kind === "scene" ? "scene" : item.kind === "animal" ? "animal" : item.kind === "prop" ? "prop" : "character",
      entityId: item.key, sourceKind: document.kind === "novel" ? "novel" : "script",
      sourceDocumentId: document.id, sourceChecksum: document.checksum,
      chapterNumber: document.kind === "novel" ? occurrence.episodeNumber : null,
      episodeNumber: document.kind === "novel" ? null : occurrence.episodeNumber,
      sceneKey: document.kind === "novel" ? null : occurrence.sceneKey,
      startOffset: null, endOffset: null, excerpt: occurrence.evidence.slice(0, 500),
      authority: document.kind === "novel" ? "supplemental" : "performed",
      confidence: item.confidence, createdAt: timestamp(),
    });
  }
  if (novelText && item.canonicalName && !refs.some((ref) => ref.sourceKind === "novel")) {
    const offset = novelText.indexOf(item.canonicalName);
    if (offset >= 0) {
      const document = documents.find((candidate) => candidate.kind === "novel")!;
      refs.push({
        id: randomUUID(), projectId: run.projectId, workflowRunId: run.id,
        entityType: item.kind === "character_individual" ? "character" : item.kind === "scene" ? "scene" : item.kind === "animal" ? "animal" : "prop",
        entityId: item.key, sourceKind: "novel", sourceDocumentId: document.id,
        sourceChecksum: document.checksum, chapterNumber: null, episodeNumber: null,
        sceneKey: null, startOffset: Math.max(0, offset - 120), endOffset: Math.min(novelText.length, offset + 380),
        excerpt: novelText.slice(Math.max(0, offset - 120), Math.min(novelText.length, offset + 380)).replace(/\s+/g, " "),
        authority: "supplemental", confidence: Math.min(0.9, item.confidence), createdAt: timestamp(),
      });
    }
  }
  return refs;
}

function biographyForItem(run: ProjectAssetWorkflowRun, item: ProjectAssetExtractionDraftItem, evidence: AssetEvidenceRef[]) {
  const text = [...item.evidence, ...evidence.map((ref) => ref.excerpt)].join("；");
  const age = inferAge(text);
  const now = timestamp();
  const markers = [
    /(?:疤痕|刀疤|伤疤|胎记|痣|残疾|跛|独眼|断臂)[^，。；]{0,30}/u.exec(text)?.[0],
  ].filter((value): value is string => Boolean(value));
  const orderedEvidence = [...evidence].sort((left, right) =>
    (left.episodeNumber ?? left.chapterNumber ?? Number.MAX_SAFE_INTEGER) -
    (right.episodeNumber ?? right.chapterNumber ?? Number.MAX_SAFE_INTEGER));
  const evidenceAppearance = (ref: AssetEvidenceRef | undefined) => ({
    chapterNumber: ref?.chapterNumber ?? null,
    episodeNumber: ref?.episodeNumber ?? null,
    sceneKey: ref?.sceneKey ?? null,
  });
  return {
    id: randomUUID(), projectId: run.projectId, workflowRunId: run.id, version: 1,
    stableCharacterId: stableCharacterId(run.projectId, item.canonicalName),
    canonicalName: item.canonicalName, aliases: item.aliases, gender: inferGender(text), age,
    tier: item.tier, storyRole: item.description || "剧情定位待确认",
    personality: [], desires: [], abilities: [], relationships: [], growthArc: "待根据全剧证据确认",
    keyStateChanges: [...new Set(item.occurrences.map((occurrence) => occurrence.continuityState).filter(Boolean))],
    faceShape: "以确认后的身份角色卡为准", facialFeatures: [], bodyType: "按年龄、身份与来源证据确认",
    hairstyle: "按时代、年龄与身份确认", scarsAndMarkers: markers,
    firstAppearance: orderedEvidence.length ? evidenceAppearance(orderedEvidence[0]) : appearanceForItem(item),
    lastAppearance: orderedEvidence.length ? evidenceAppearance(orderedEvidence.at(-1)) : appearanceForItem(item, true),
    evidenceIds: evidence.map((ref) => ref.id), confidence: item.confidence,
    sourceConflicts: [], immutableGenerationTraits: ["同脸", "同龄", "同体型", "身份识别点稳定"],
    mutableGenerationTraits: ["剧情阶段服装", "任务性妆发", "有证据的伤病或疤痕状态"],
    status: "draft", createdAt: now, updatedAt: now,
  } satisfies CharacterAssetBiography;
}

function wardrobePhasesForItem(run: ProjectAssetWorkflowRun, project: Project, item: ProjectAssetExtractionDraftItem, biography: CharacterAssetBiography, evidence: AssetEvidenceRef[]) {
  const variants = item.variants.filter((variant) => variant.variantType === "look" || variant.variantType === "age_phase" || variant.variantType === "state");
  return variants.map((variant, index) => {
    const occurrences = item.occurrences.filter((occurrence) => occurrence.variantKey === variant.key);
    const episodes = occurrences.map((occurrence) => occurrence.episodeNumber).filter(Number.isFinite).sort((a, b) => a - b);
    const label = variant.label.replace(/^.*?·\s*/, "").trim() || `剧情阶段${index + 1}`;
    const historical = ["tang", "song", "ming"].includes(project.visualStyle);
    const projectPalette = historical
      ? ["艾草绿", "麦穗金", "姜黄", "豆青", "靛蓝", "原麻白"]
      : ["钴蓝", "焦橙", "祖母绿", "茄紫", "赭黄", "胭脂红", "孔雀蓝绿", "灰玫瑰"];
    const childPalette = ["柔粉", "杏粉", "藕粉"];
    const palette = biography.age.value !== null && biography.age.value <= 6
      ? [childPalette[index % childPalette.length]]
      : [projectPalette[index % projectPalette.length]];
    return {
      id: randomUUID(), projectId: run.projectId, workflowRunId: run.id,
      characterId: biography.stableCharacterId, version: 1, phaseKey: variant.key, label,
      trigger: occurrences[0]?.narrativePhase || variant.description || "首次进入该剧情状态",
      chapterRange: { start: null, end: null }, episodeRange: { start: episodes[0] ?? null, end: episodes.at(-1) ?? null },
      resourceLevel: /贫|穷|冰雪|初遇/u.test(`${label}${variant.description}`) ? "困顿但整洁" : /富|改善|兴家|宴/u.test(`${label}${variant.description}`) ? "家境改善" : "按剧情证据",
      actionContext: [label], garmentStructure: [], materials: ["天然面料"],
      palette, colorBlockingRatio: "主色60% / 辅色30% / 点缀10%",
      hairMakeupAccessories: [], wearScale: /贫|穷|冰雪|初遇/u.test(`${label}${variant.description}`) ? "light_wear" : "clean",
      evidenceIds: evidence.filter((ref) => occurrences.some((occurrence) => ref.episodeNumber === occurrence.episodeNumber)).map((ref) => ref.id),
      sourceVariantId: null, status: "draft", createdAt: timestamp(), updatedAt: timestamp(),
    } satisfies WardrobePhase;
  });
}

function detectConflicts(biographies: CharacterAssetBiography[], evidence: AssetEvidenceRef[]) {
  const conflicts: ProjectAssetSourceConflict[] = [];
  for (const biography of biographies) {
    const refs = evidence.filter((ref) => biography.evidenceIds.includes(ref.id));
    const ages = new Map<"novel" | "script", Set<number>>([["novel", new Set()], ["script", new Set()]]);
    for (const ref of refs) for (const match of ref.excerpt.matchAll(/(\d{1,2})\s*岁/gu)) ages.get(ref.sourceKind === "script" ? "script" : "novel")?.add(Number(match[1]));
    const novelAges = [...ages.get("novel")!];
    const scriptAges = [...ages.get("script")!];
    if (novelAges.length && scriptAges.length && !novelAges.some((age) => scriptAges.includes(age))) {
      const conflict = {
        id: randomUUID(), entityType: "character" as const, entityId: biography.stableCharacterId,
        field: "age", novelEvidenceIds: refs.filter((ref) => ref.sourceKind === "novel").map((ref) => ref.id),
        scriptEvidenceIds: refs.filter((ref) => ref.sourceKind === "script").map((ref) => ref.id),
        description: `原著年龄 ${novelAges.join("/")} 与正式剧本年龄 ${scriptAges.join("/")} 不一致`,
        blocking: true, resolution: null,
      };
      conflicts.push(conflict);
      biography.sourceConflicts.push(conflict.id);
      biography.status = "conflict";
    }
    const scarState = (text: string) => /(?:无疤|祛疤|疤痕[^，。；\n]{0,16}(?:消退|褪去|淡去|祛除|治好|痊愈|不见|消失))/u.test(text)
      ? "scarless"
      : /(?:疤痕|伤疤|刀疤|疤脸)/u.test(text) ? "scarred" : null;
    const novelScar = new Set(refs.filter((ref) => ref.sourceKind === "novel").map((ref) => scarState(ref.excerpt)).filter(Boolean));
    const scriptScar = new Set(refs.filter((ref) => ref.sourceKind === "script").map((ref) => scarState(ref.excerpt)).filter(Boolean));
    const stateResolvedInPlan = biography.keyStateChanges.some((value) => /有疤/u.test(value)) && biography.keyStateChanges.some((value) => /无疤|消退/u.test(value));
    if (novelScar.size && scriptScar.size && ![...novelScar].some((value) => scriptScar.has(value)) && !stateResolvedInPlan) {
      const conflict = {
        id: randomUUID(), entityType: "character" as const, entityId: biography.stableCharacterId,
        field: "scar_or_injury_state", novelEvidenceIds: refs.filter((ref) => ref.sourceKind === "novel" && scarState(ref.excerpt)).map((ref) => ref.id),
        scriptEvidenceIds: refs.filter((ref) => ref.sourceKind === "script" && scarState(ref.excerpt)).map((ref) => ref.id),
        description: "原著与正式剧本对疤痕/伤残状态的描述不一致，需确认是剧情状态变化还是身份冲突",
        blocking: true, resolution: null,
      };
      conflicts.push(conflict);
      biography.sourceConflicts.push(conflict.id);
      biography.status = "conflict";
    }
  }
  for (let left = 0; left < biographies.length; left += 1) {
    for (let right = left + 1; right < biographies.length; right += 1) {
      const shared = biographies[left].aliases.map((item) => item.normalize("NFKC").trim().toLowerCase())
        .filter((alias) => biographies[right].aliases.some((item) => item.normalize("NFKC").trim().toLowerCase() === alias));
      if (!shared.length) continue;
      const conflict = {
        id: randomUUID(), entityType: "character" as const, entityId: null,
        field: "same_name_identity", novelEvidenceIds: biographies[left].evidenceIds,
        scriptEvidenceIds: biographies[right].evidenceIds,
        description: `“${biographies[left].canonicalName}”与“${biographies[right].canonicalName}”共享别名“${shared[0]}”，需确认是否同名异人`,
        blocking: true, resolution: null,
      };
      conflicts.push(conflict);
      biographies[left].sourceConflicts.push(conflict.id);
      biographies[right].sourceConflicts.push(conflict.id);
      biographies[left].status = "conflict";
      biographies[right].status = "conflict";
    }
  }
  return conflicts;
}

function codexPrompt(plan: ProjectAssetWorkflowPlan) {
  return [
    "你是片场引擎的整剧人物资产分析器。只根据下面的确定性抽取证据补全人物小传，不改写剧情，不添加证据外事实。",
    "正式剧本决定实际出场与已演状态，原著只补充底盘；冲突必须保留。只返回严格JSON。",
    "返回格式：{\"biographies\":[{\"canonicalName\":string,\"storyRole\":string,\"personality\":string[],\"desires\":string[],\"abilities\":string[],\"relationships\":[{\"characterName\":string,\"relationship\":string}],\"growthArc\":string,\"faceShape\":string,\"facialFeatures\":string[],\"bodyType\":string,\"hairstyle\":string,\"scarsAndMarkers\":string[]}]}。",
    JSON.stringify(plan.biographies.map((item) => ({
      canonicalName: item.canonicalName,
      age: item.age,
      gender: item.gender,
      storyRole: item.storyRole,
      evidence: plan.evidence.filter((ref) => item.evidenceIds.includes(ref.id)).map((ref) => ({ sourceKind: ref.sourceKind, authority: ref.authority, excerpt: ref.excerpt })),
    }))),
  ].join("\n\n");
}

function visualContractPromptBlock(plan: ProjectAssetWorkflowPlan, item: ProjectAssetExtractionDraftItem, variantKey: string) {
  const contract = plan.visualContract;
  const biography = plan.biographies.find((candidate) => candidate.canonicalName === item.canonicalName);
  const phase = plan.wardrobePhases.find((candidate) => candidate.phaseKey === variantKey);
  const identity = biography ? `
【人物小传硬锁】正式姓名：${biography.canonicalName}；年龄：${biography.age.label}${biography.age.provisional ? "（暂定）" : ""}；性别：${biography.gender}；剧情定位：${biography.storyRole}；身份识别点：${[biography.faceShape, ...biography.facialFeatures, biography.bodyType, biography.hairstyle, ...biography.scarsAndMarkers].filter(Boolean).join("、")}；不可变项：${biography.immutableGenerationTraits.join("、")}。` : "";
  const wardrobe = phase ? `
【换装阶段硬锁】${phase.label}；触发：${phase.trigger}；资源水平：${phase.resourceLevel}；结构：${phase.garmentStructure.join("、") || "按证据"}；材质：${phase.materials.join("、")}；主辅配色：${phase.palette.join("、")}，${phase.colorBlockingRatio}；妆发配饰：${phase.hairMakeupAccessories.join("、") || "按身份与任务"}；磨损尺度：${phase.wearScale}。` : "";
  return `【项目视觉合同 v${contract.version}｜${contract.sourceChecksum.slice(0, 12)}】
媒介：${contract.medium}；受众倾向：${contract.audienceStyle}；时代：${contract.era}；地域：${contract.region}。
阶层与资源梯度：${contract.classResourceGradient}
服装材料：${contract.wardrobeMaterials.join("、")}；建筑材料：${contract.architectureMaterials.join("、")}；工艺技术上限：${contract.craftTechnologyCeiling.join("、")}。
洁净磨损：${contract.cleanlinessWearRules.join("；")}。
灯光：${contract.lightingRules.join("；")}。
负面约束：${contract.negativeConstraints.join("；")}。
${identity}${wardrobe}
【证据优先】正式剧本决定已演状态、场景与换装；原著只补充人物底盘。不得用其他项目人名、固定英文角色模板或旧版美式年鉴合同覆盖本视觉合同。`;
}

async function runCodexEnrichment(project: Project, prompt: string) {
  return await new Promise<Record<string, unknown>>((resolvePromise, reject) => {
    const child = spawn(codexExecutable(), buildCodexExecArgs(project.rootPath, { reasoningEffort: "medium" }), {
      cwd: project.rootPath, stdio: ["pipe", "pipe", "pipe"], env: process.env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60_000);
    child.stdout.on("data", (chunk) => { if (stdout.length < 8_000_000) stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { if (stderr.length < 200_000) stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `Codex人物分析退出码${code}`));
      const fenced = stdout.match(/```json\s*([\s\S]*?)```/i)?.[1];
      try { resolvePromise(JSON.parse((fenced ?? stdout).trim())); }
      catch { reject(new Error("Codex人物分析没有返回合法JSON")); }
    });
    child.stdin.end(prompt);
  });
}

function applyCodexEnrichment(plan: ProjectAssetWorkflowPlan, payload: Record<string, unknown>) {
  if (!Array.isArray(payload.biographies)) return;
  for (const raw of payload.biographies) {
    if (!raw || typeof raw !== "object") continue;
    const value = raw as Record<string, unknown>;
    const biography = plan.biographies.find((item) => item.canonicalName === value.canonicalName);
    if (!biography) continue;
    for (const field of ["storyRole", "growthArc", "faceShape", "bodyType", "hairstyle"] as const) {
      if (typeof value[field] === "string" && value[field].trim()) biography[field] = value[field].trim();
    }
    for (const field of ["personality", "desires", "abilities", "facialFeatures", "scarsAndMarkers"] as const) {
      if (Array.isArray(value[field])) biography[field] = value[field].filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()).slice(0, 20);
    }
    if (Array.isArray(value.relationships)) biography.relationships = value.relationships.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const relation = item as Record<string, unknown>;
      return typeof relation.characterName === "string" && typeof relation.relationship === "string"
        ? [{ characterName: relation.characterName, relationship: relation.relationship }]
        : [];
    }).slice(0, 30);
    biography.updatedAt = timestamp();
  }
}

export class ProjectAssetWorkflowService {
  constructor(
    private readonly database: DramaDatabase,
    private readonly writing: WritingService,
    private readonly options: { enableCodex?: boolean } = {},
  ) {}

  start(projectId: string, input: { novelPath?: string; scriptPath?: string } = {}) {
    const project = this.database.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    let novelDocumentId: string | null = null;
    let scriptDocumentIds: string[] = [];
    if (input.novelPath?.trim()) novelDocumentId = this.writing.importNovel(projectId, input.novelPath.trim()).document.id;
    if (input.scriptPath?.trim()) scriptDocumentIds = this.writing.importScripts(projectId, input.scriptPath.trim(), { extractProjectAssets: false }).documents.map((document) => document.id);
    const allDocuments = this.database.listSourceDocuments(projectId);
    novelDocumentId ??= allDocuments.find((document) => document.kind === "novel")?.id ?? null;
    if (!scriptDocumentIds.length) {
      const latest = new Map<number, string>();
      for (const document of allDocuments) {
        if (document.kind !== "reference_script" || document.metadata.directScriptImport !== true) continue;
        const episode = Number(document.metadata.episodeNumber);
        if (Number.isInteger(episode) && episode > 0 && !latest.has(episode)) latest.set(episode, document.id);
      }
      scriptDocumentIds = [...latest.entries()].sort(([left], [right]) => left - right).map(([, id]) => id);
    }
    if (!novelDocumentId && !scriptDocumentIds.length) throw new Error("请至少导入原著/网文或正式剧本中的一种");
    const documents = [novelDocumentId, ...scriptDocumentIds].filter((id): id is string => Boolean(id)).map((id) => this.database.getSourceDocument(id)!).filter(Boolean);
    const fingerprint = sha256(JSON.stringify({ revision: WORKFLOW_ANALYZER_REVISION, sources: documents.map((document) => [document.id, document.checksum]) }));
    const existing = this.database.listProjectAssetWorkflowRuns(projectId).find((run) =>
      run.sourceFingerprint === fingerprint && !["failed", "completed"].includes(run.status));
    if (existing) return existing;
    const run = this.database.createProjectAssetWorkflowRun({ projectId, novelDocumentId, scriptDocumentIds, sourceFingerprint: fingerprint });
    queueMicrotask(() => void this.analyze(run.id));
    return run;
  }

  private async analyze(runId: string) {
    const run = this.database.getProjectAssetWorkflowRun(runId);
    if (!run) return;
    const project = this.database.getProject(run.projectId);
    if (!project) return;
    try {
      const documents = [run.novelDocumentId, ...run.scriptDocumentIds].filter((id): id is string => Boolean(id)).map((id) => this.database.getSourceDocument(id)!).filter(Boolean);
      for (const document of documents) {
        if (!existsSync(document.snapshotPath) || sha256(readFileSync(document.snapshotPath)) !== document.checksum) throw new Error(`来源快照缺失或校验失败：${document.name}`);
      }
      const episodes = sourceEpisodes(documents, this.database);
      if (!episodes.length) throw new Error("来源中没有可分析的章节或剧集");
      this.database.updateProjectAssetWorkflowRun(runId, { progress: { ...run.progress, analysisTotal: episodes.length } });
      const extraction = this.database.createProjectAssetExtractionRun({
        projectId: run.projectId, sourceFingerprint: run.sourceFingerprint,
        categories: ["character", "wardrobe", "animal", "scene", "prop"], progressTotal: episodes.length,
      });
      this.database.updateProjectAssetWorkflowRun(runId, { extractionRunId: extraction.id });
      const processed = this.writing.processProjectAssetExtractionRun(extraction.id, project, episodes);
      if (!processed.preview) throw new Error("整剧资产抽取没有生成计划");
      processed.preview.sourceFingerprint = run.sourceFingerprint;
      this.database.updateProjectAssetExtractionRun(extraction.id, { preview: processed.preview });
      const currentRun = this.database.getProjectAssetWorkflowRun(runId)!;
      const novel = documents.find((document) => document.kind === "novel");
      const novelText = novel ? documentTextFromBytes(novel.name, readFileSync(novel.snapshotPath)) : "";
      const evidence = processed.preview.items.flatMap((item) => compileEvidence(currentRun, item, documents, novelText));
      const biographies = processed.preview.items.filter((item) => item.kind === "character_individual")
        .map((item) => biographyForItem(currentRun, item, evidence.filter((ref) => ref.entityId === item.key)));
      const previousBiographies = this.database.listCharacterAssetBiographies(project.id);
      for (const biography of biographies) biography.version = Math.max(0, ...previousBiographies.filter((item) => item.stableCharacterId === biography.stableCharacterId).map((item) => item.version)) + 1;
      const biographyByName = new Map(biographies.map((item) => [item.canonicalName, item]));
      const wardrobePhases = processed.preview.items.filter((item) => item.kind === "character_individual").flatMap((item) => {
        const biography = biographyByName.get(item.canonicalName);
        return biography ? wardrobePhasesForItem(currentRun, project, item, biography, evidence.filter((ref) => ref.entityId === item.key)) : [];
      });
      const previousPhases = this.database.listWardrobePhases(project.id);
      for (const phase of wardrobePhases) phase.version = Math.max(0, ...previousPhases.filter((item) => item.characterId === phase.characterId && item.phaseKey === phase.phaseKey).map((item) => item.version)) + 1;
      const contractVersion = (this.database.listProjectVisualContractVersions(project.id)[0]?.version ?? 0) + 1;
      const contract = visualContract(project, runId, run.sourceFingerprint, contractVersion);
      const plan: ProjectAssetWorkflowPlan = {
        extractionPreview: processed.preview, visualContract: contract, biographies,
        wardrobePhases, evidence, sourceConflicts: [],
        selectedSceneAnchorVariantKeys: processed.preview.items.filter((item) => item.kind === "scene" && item.selected)
          .slice(0, 3)
          .flatMap((item) => {
            const front = item.variants.find((variant) => variant.selected && variant.sceneProfile?.viewRole === "front" && variant.sceneProfile.parentVariantKey === null);
            return front?.sceneProfile
              ? item.variants.filter((variant) => variant.selected && variant.sceneProfile?.lightPeriod === front.sceneProfile!.lightPeriod && ["front", "reverse"].includes(variant.sceneProfile.viewRole)).map((variant) => variant.key)
              : [];
          })
          .slice(0, 6),
        selectedAssetKeys: processed.preview.items.filter((item) => item.selected).map((item) => item.key),
        warnings: [...processed.preview.warnings],
      };
      plan.sourceConflicts = detectConflicts(biographies, evidence);
      const recordRoot = join(project.rootPath, "资料库", "工作记录", runId);
      mkdirSync(recordRoot, { recursive: true });
      const prompt = codexPrompt(plan);
      writeFileSync(join(recordRoot, "人物小传分析任务.md"), prompt, "utf8");
      writeFileSync(join(recordRoot, "确定性抽取基线.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
      const enableCodex = this.options.enableCodex ?? (!process.env.NODE_TEST_CONTEXT && process.env.DRAMAFLOW_DISABLE_ASSET_CODEX !== "1");
      if (enableCodex) {
        try {
          const enrichment = await runCodexEnrichment(project, prompt);
          applyCodexEnrichment(plan, enrichment);
          writeFileSync(join(recordRoot, "Codex人物小传补全.json"), `${JSON.stringify(enrichment, null, 2)}\n`, "utf8");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          plan.warnings.push(`Codex人物小传补全未完成，保留确定性证据版：${message}`);
          writeFileSync(join(recordRoot, "Codex人物小传补全失败.txt"), `${message}\n`, "utf8");
        }
      }
      this.database.saveProjectAssetWorkflowPlan(runId, plan);
      this.database.updateProjectAssetWorkflowRun(runId, {
        status: "awaiting_plan_confirmation", plan, errorMessage: null,
        progress: { ...currentRun.progress, analysisCurrent: episodes.length, analysisTotal: episodes.length },
      });
    } catch (error) {
      this.database.updateProjectAssetWorkflowRun(runId, { status: "failed", errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }

  get(projectId: string, runId: string) {
    const run = this.database.getProjectAssetWorkflowRun(runId);
    if (!run || run.projectId !== projectId) throw new Error("整剧资产工作流不存在");
    return run;
  }

  retry(projectId: string, runId: string) {
    const run = this.get(projectId, runId);
    if (run.status !== "failed") throw new Error("只有分析失败的工作流可以重新分析");
    const updated = this.database.updateProjectAssetWorkflowRun(runId, {
      status: "analyzing",
      extractionRunId: null,
      plan: null,
      errorMessage: null,
      progress: { ...run.progress, analysisCurrent: 0, analysisTotal: 0 },
    })!;
    queueMicrotask(() => void this.analyze(runId));
    return updated;
  }

  updatePlan(projectId: string, runId: string, plan: ProjectAssetWorkflowPlan) {
    const run = this.get(projectId, runId);
    if (run.status !== "awaiting_plan_confirmation") throw new Error("当前阶段不能修改资料与方案");
    if (plan.extractionPreview.sourceFingerprint !== run.sourceFingerprint) throw new Error("方案来源指纹与工作流不一致");
    if (plan.biographies.length > 2000 || plan.wardrobePhases.length > 10_000) throw new Error("方案数量异常");
    this.writing.updateProjectAssetExtractionPreview(projectId, run.extractionRunId!, plan.extractionPreview);
    return this.database.saveProjectAssetWorkflowPlan(runId, plan);
  }

  confirmPlan(projectId: string, runId: string) {
    const run = this.get(projectId, runId);
    if (run.status !== "awaiting_plan_confirmation" || !run.plan || !run.extractionRunId) throw new Error("资料与方案尚未准备完成");
    const unresolved = run.plan.sourceConflicts.filter((conflict) => conflict.blocking && !conflict.resolution);
    if (unresolved.length) throw new Error(`仍有${unresolved.length}项来源冲突未解决`);
    const selectedSceneItems = run.plan.extractionPreview.items.filter((item) => item.kind === "scene" && item.selected);
    const anchorVariants = run.plan.extractionPreview.items.flatMap((item) => item.variants)
      .filter((variant) => run.plan!.selectedSceneAnchorVariantKeys.includes(variant.key) && variant.sceneProfile);
    if (selectedSceneItems.length && (anchorVariants.length < 2 || anchorVariants.length > 6)) throw new Error("请选择2–6张代表场景正反面锚点");
    const anchorsByFamily = new Map<string, Set<string>>();
    for (const anchor of anchorVariants) {
      const profile = anchor.sceneProfile!;
      const familyLight = `${profile.sceneFamilyId}:${profile.lightPeriod}`;
      const roles = anchorsByFamily.get(familyLight) ?? new Set<string>();
      roles.add(profile.viewRole);
      anchorsByFamily.set(familyLight, roles);
    }
    if ([...anchorsByFamily.values()].some((roles) => !roles.has("front") || !roles.has("reverse"))) throw new Error("场景风格锚点必须按同一场景、同一时段的正面与严格180度反面成对选择");
    const selectedNames = new Set(run.plan.biographies.map((item) => item.canonicalName));
    for (const item of run.plan.extractionPreview.items) {
      if (item.kind === "character_individual" && selectedNames.has(item.canonicalName)) {
        item.selected = true;
        const identity = item.variants.find((variant) => variant.variantType === "identity");
        if (identity) identity.selected = true;
      }
      for (const variant of item.variants) {
        variant.generationPrompt = `${visualContractPromptBlock(run.plan, item, variant.key)}\n\n${variant.generationPrompt.replace(/^【项目视觉合同[\s\S]*?【证据优先】[^\n]*\n\n/u, "")}`;
      }
    }
    this.writing.updateProjectAssetExtractionPreview(projectId, run.extractionRunId, run.plan.extractionPreview);
    this.writing.confirmProjectAssetExtraction(projectId, run.extractionRunId, { preserveUnmatched: true });
    const definitions = this.database.listProjectAssetDefinitions(projectId);
    const variants = this.database.listProjectAssetVariants(projectId);
    const identityVariantIds = run.plan.biographies.flatMap((biography) => {
      const definition = definitions.find((item) => item.kind === "character_individual" && item.canonicalName === biography.canonicalName);
      return definition ? variants.filter((variant) => variant.assetId === definition.id && variant.variantType === "identity").map((variant) => variant.id) : [];
    });
    const sceneAnchorVariantIds = run.plan.selectedSceneAnchorVariantKeys.flatMap((key) => {
      const variant = variants.find((item) => item.variantKey === key);
      return variant ? [variant.id] : [];
    });
    this.database.updateSceneAssetContract(projectId, {
      status: "awaiting_anchor_confirmation", provider: "codex", model: "imagegen",
      promptContractHash: run.plan.visualContract.sourceChecksum,
      anchorVariantIds: sceneAnchorVariantIds, approvedAnchorAttemptIds: [],
    });
    const confirmedPlan = {
      ...run.plan,
      biographies: run.plan.biographies.map((item) => ({ ...item, status: "confirmed" as const, updatedAt: timestamp() })),
      wardrobePhases: run.plan.wardrobePhases.map((item) => ({
        ...item,
        sourceVariantId: variants.find((variant) => variant.variantKey === item.phaseKey)?.id ?? item.sourceVariantId,
        status: "confirmed" as const,
        updatedAt: timestamp(),
      })),
    };
    this.database.saveProjectAssetWorkflowPlan(runId, confirmedPlan);
    const updated = this.database.updateProjectAssetWorkflowRun(runId, {
      status: "generating_gate_assets", planConfirmedAt: timestamp(), plan: confirmedPlan,
      progress: { ...run.progress, identityTotal: identityVariantIds.length, sceneAnchorTotal: sceneAnchorVariantIds.length },
    })!;
    return { run: updated, identityVariantIds, sceneAnchorVariantIds };
  }

  refreshGate(projectId: string, runId: string) {
    const run = this.get(projectId, runId);
    if (!run.plan) return run;
    const definitions = this.database.listProjectAssetDefinitions(projectId);
    const definitionIds = new Set(definitions.filter((item) => item.kind === "character_individual" && run.plan!.biographies.some((bio) => bio.canonicalName === item.canonicalName)).map((item) => item.id));
    const variants = this.database.listProjectAssetVariants(projectId);
    const identities = variants.filter((variant) => definitionIds.has(variant.assetId) && variant.variantType === "identity");
    const contract = this.database.getSceneAssetContract(projectId);
    const anchors = (contract?.anchorVariantIds ?? []).map((id) => variants.find((variant) => variant.id === id)).filter(Boolean);
    const progress = {
      ...run.progress,
      identityReady: identities.filter((item) => item!.status === "ready" && Boolean(item!.imagePath || item!.referencePath)).length,
      identityTotal: identities.length,
      sceneAnchorReady: anchors.filter((item) => item!.status === "ready" && item!.review?.decision === "pass").length,
      sceneAnchorTotal: anchors.length,
    };
    const ready = progress.identityReady === progress.identityTotal && progress.sceneAnchorReady === progress.sceneAnchorTotal;
    const status = run.status === "generating_gate_assets" && ready ? "awaiting_gate_confirmation" : run.status;
    return this.database.updateProjectAssetWorkflowRun(runId, { progress, status })!;
  }

  confirmGate(projectId: string, runId: string) {
    const run = this.refreshGate(projectId, runId);
    if (run.status !== "awaiting_gate_confirmation") throw new Error("身份角色卡或场景锚点尚未全部通过");
    const contract = this.database.getSceneAssetContract(projectId);
    if (!contract) throw new Error("场景锚点合同不存在");
    const attempts = this.database.listProjectAssetGenerationAttempts(projectId).filter((attempt) => contract.anchorVariantIds.includes(attempt.variantId) && attempt.isCurrent && attempt.status === "passed");
    this.database.updateSceneAssetContract(projectId, { status: "approved", approvedAnchorAttemptIds: attempts.map((attempt) => attempt.id) });
    const variants = this.database.listProjectAssetVariants(projectId).filter((variant) => variant.status !== "archived");
    const library = variants.filter((variant) => variant.variantType !== "identity" && !contract.anchorVariantIds.includes(variant.id));
    const updated = this.database.updateProjectAssetWorkflowRun(runId, {
      status: "generating_library", gateConfirmedAt: timestamp(),
      progress: { ...run.progress, libraryReady: library.filter((item) => item.status === "ready").length, libraryTotal: library.length },
    })!;
    return { run: updated, libraryVariantIds: library.filter((variant) => variant.status !== "ready").map((variant) => variant.id) };
  }

  refreshLibrary(projectId: string, runId: string) {
    const run = this.get(projectId, runId);
    if (run.status !== "generating_library" && run.status !== "needs_attention") return run;
    const contract = this.database.getSceneAssetContract(projectId);
    const variants = this.database.listProjectAssetVariants(projectId).filter((variant) => variant.status !== "archived" && variant.variantType !== "identity" && !(contract?.anchorVariantIds ?? []).includes(variant.id));
    const ready = variants.filter((variant) => variant.status === "ready").length;
    const attention = variants.some((variant) => ["validation_failed", "needs_review"].includes(variant.status));
    const status = ready === variants.length ? "completed" : attention ? "needs_attention" : "generating_library";
    return this.database.updateProjectAssetWorkflowRun(runId, { status, progress: { ...run.progress, libraryReady: ready, libraryTotal: variants.length } })!;
  }
}

function pngDimensions(path: string) {
  if (extname(path).toLowerCase() !== ".png") return { width: null, height: null };
  const bytes = readFileSync(path);
  if (bytes.length < 24 || bytes.toString("ascii", 1, 4) !== "PNG") return { width: null, height: null };
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function categoryForRelative(relativePath: string): ProjectAssetLibraryImportPreview["files"][number]["category"] {
  if (/(?:^|[\\/])(?:记录|工作记录|历史图片)(?:[\\/]|$)/u.test(relativePath)) return "record";
  if (relativePath.includes("人物库")) return relativePath.includes("换装") ? "wardrobe" : "character";
  if (relativePath.includes("动物库")) return "animal";
  if (relativePath.includes("场景库")) return "scene";
  if (relativePath.includes("道具库")) return "prop";
  return "record";
}

function destinationFor(project: Project, sourceRoot: string, sourcePath: string, category: ProjectAssetLibraryImportPreview["files"][number]["category"]) {
  const library = join(project.rootPath, "资料库");
  const rel = relative(sourceRoot, sourcePath);
  if (resolve(sourcePath).startsWith(`${resolve(library)}${sep}`)) return sourcePath;
  const folder = category === "character" ? "人物库" : category === "wardrobe" ? join("人物库", "换装库", "导入") : category === "animal" ? "动物库" : category === "scene" ? "场景库" : category === "prop" ? "道具库" : join("工作记录", "导入");
  return versionedPath(join(library, folder, basename(rel)));
}

export function previewProjectAssetLibraryImport(database: DramaDatabase, projectId: string, sourceRoot: string): ProjectAssetLibraryImportPreview {
  const project = database.getProject(projectId);
  if (!project) throw new Error("项目不存在");
  const root = resolve(sourceRoot);
  if (!existsSync(root)) throw new Error("资料库导入路径不存在");
  const paths: string[] = [];
  const visit = (path: string) => {
    const info = statSync(path);
    if (info.isDirectory()) {
      for (const child of readdirSync(path)) if (!child.startsWith(".")) visit(join(path, child));
    } else if (IMAGE_EXTENSIONS.has(extname(path).toLowerCase())) {
      paths.push(path);
    }
  };
  visit(root);
  const libraryRoot = resolve(join(project.rootPath, "资料库"));
  const existingByChecksum = new Map<string, string>();
  const visitExisting = (path: string) => {
    if (!existsSync(path)) return;
    const info = statSync(path);
    if (info.isDirectory()) {
      for (const child of readdirSync(path)) if (!child.startsWith(".")) visitExisting(join(path, child));
    } else if (IMAGE_EXTENSIONS.has(extname(path).toLowerCase())) {
      const checksum = sha256(readFileSync(path));
      if (!existingByChecksum.has(checksum)) existingByChecksum.set(checksum, path);
    }
  };
  visitExisting(libraryRoot);
  const files = paths.map((sourcePath) => {
    const rel = `${basename(root)}${sep}${relative(root, sourcePath)}`;
    const category = categoryForRelative(rel);
    const destinationPath = destinationFor(project, root, sourcePath, category);
    const checksum = sha256(readFileSync(sourcePath));
    const inProjectLibrary = resolve(sourcePath).startsWith(`${libraryRoot}${sep}`) || resolve(sourcePath) === libraryRoot;
    const existingDuplicatePath = inProjectLibrary ? null : existingByChecksum.get(checksum) ?? null;
    const { width, height } = pngDimensions(sourcePath);
    const stem = basename(sourcePath, extname(sourcePath)).replace(/_v\d+$/i, "");
    const [canonicalName, ...phaseParts] = stem.split("_");
    return {
      sourcePath, category, canonicalName,
      variantLabel: phaseParts.join("_") || "身份母版", checksum, width, height,
      destinationPath: existingDuplicatePath ?? destinationPath,
      action: inProjectLibrary ? "register_in_place" as const : existingDuplicatePath ? "skip_duplicate" as const : "link" as const,
    };
  });
  const summary = { character: 0, wardrobe: 0, animal: 0, scene: 0, prop: 0, record: 0 };
  for (const file of files) summary[file.category] += 1;
  return { projectId, sourceRoot: root, files, summary, warnings: files.length ? [] : ["没有找到可导入的图片"] };
}

export function applyProjectAssetLibraryImport(database: DramaDatabase, preview: ProjectAssetLibraryImportPreview) {
  const project = database.getProject(preview.projectId);
  if (!project) throw new Error("项目不存在");
  // Validate every source before touching registry pointers. Histories are never
  // candidates for current cards, even when they are nested in 人物库.
  const selected = preview.files.filter((file) => file.category !== "record");
  for (const file of selected) {
    if (!existsSync(file.sourcePath) || sha256(readFileSync(file.sourcePath)) !== file.checksum) throw new Error(`来源文件已变化：${file.sourcePath}`);
    if (["register_in_place", "skip_duplicate"].includes(file.action) && (!existsSync(file.destinationPath) || sha256(readFileSync(file.destinationPath)) !== file.checksum)) throw new Error(`目标文件已变化：${file.destinationPath}`);
  }
  const applied = selected.sort((a, b) => Number(a.category === "wardrobe" || /无疤/.test(a.variantLabel)) - Number(b.category === "wardrobe" || /无疤/.test(b.variantLabel))).map((file) => {
    let destination = file.destinationPath;
    if (!["register_in_place", "skip_duplicate"].includes(file.action)) {
      destination = versionedPath(destination);
      mkdirSync(dirname(destination), { recursive: true });
      try { linkSync(file.sourcePath, destination); }
      catch { copyFileSync(file.sourcePath, destination); }
      if (sha256(readFileSync(destination)) !== file.checksum) throw new Error(`资产复制校验失败：${file.sourcePath}`);
    }
    if (file.category === "character" || file.category === "wardrobe") {
      const variantType = file.category === "wardrobe" ? "look" : file.variantLabel === "身份母版" || file.variantLabel === "有疤" ? "identity" : "state";
      const promptPath = file.sourcePath.replace(/\.[^.]+$/, ".txt");
      const registration = database.registerCharacterLibraryCard(preview.projectId, {
        canonicalName: file.canonicalName, variantType,
        label: variantType === "identity" && file.variantLabel === "有疤" ? "有疤 · 身份母版" : file.variantLabel,
        imagePath: destination, checksum: file.checksum,
        promptPath: existsSync(promptPath) ? promptPath : null,
      });
      return { ...file, destinationPath: destination, variantId: registration.variant.id, changed: registration.changed };
    }
    const definition = database.listProjectAssetDefinitions(preview.projectId).find((item) => item.canonicalName === file.canonicalName);
    if (definition) {
      const variants = database.listProjectAssetVariants(preview.projectId).filter((item) => item.assetId === definition.id);
      const variant = variants.find((item) => item.label.includes(file.variantLabel) || item.variantCode === file.variantLabel);
      if (variant?.sourceSlotId) database.updateStoryboardAssetSlot(variant.sourceSlotId, { imagePath: destination, state: "uploaded", generationError: null, generationProgress: 100 });
      else if (variant?.variantType === "identity") database.setProjectAssetReference(variant.id, destination);
    }
    return { ...file, destinationPath: destination };
  });
  const libraryRoot = join(project.rootPath, "资料库");
  mkdirSync(libraryRoot, { recursive: true });
  const manifestPath = versionedPath(join(libraryRoot, "资料库清单.json"));
  writeFileSync(manifestPath, `${JSON.stringify({ version: 1, projectId: project.id, importedAt: timestamp(), files: applied }, null, 2)}\n`, "utf8");
  const characterRows = applied.filter((file) => file.category === "character" || file.category === "wardrobe");
  const indexPath = versionedPath(join(libraryRoot, "角色资料库索引.md"));
  writeFileSync(indexPath, `# 角色资料库索引\n\n${characterRows.map((file) => `- ${file.canonicalName}｜${file.variantLabel}｜${relative(libraryRoot, file.destinationPath)}｜SHA-256 ${file.checksum}`).join("\n")}\n`, "utf8");
  return { applied, manifestPath, indexPath };
}
