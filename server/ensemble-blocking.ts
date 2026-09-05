import { createHash } from "node:crypto";
import { buildStagingScenePlans } from "./grsai-storyboard-generator.js";
import type {
  BlockingCharacter,
  BlockingManifest,
  EnsembleBlockingAnalysis,
  EnsembleBlockingUnit,
  ShotSpatialProjection,
  StoryboardShot,
} from "../shared/types.js";

export const ENSEMBLE_BLOCKING_MIN_CAST = 3;
export const BLOCKING_PLANNER_VERSION = "ensemble-blocking-v3-declared-cast";
const COLORS = ["#E5484D", "#F59E0B", "#22C55E", "#3B82F6", "#A855F7", "#EC4899", "#14B8A6", "#64748B"];

interface BlockingTimelineEvidence {
  time: string;
  composition: string;
  action: string;
  dialogue: string;
}

export interface DetectedBlockingScene {
  shotId: string;
  shotNumber: number;
  sceneKey: string;
  sceneIndex: number;
  sceneName: string;
  timeRange: string;
  characterNames: string[];
  propNames: string[];
  sceneDescription: string;
  openingPositionText: string;
  scriptText: string;
  entries: BlockingTimelineEvidence[];
  keyframe: BlockingTimelineEvidence | null;
  sourceChecksum: string;
}

const normalizedName = (value: string) => value.normalize("NFKC").trim();
const normalizedCharacterName = (value: string) => normalizedName(value).replace(/^C\d+\s*:\s*/iu, "").trim();
const sceneSlug = (value: string) => normalizedName(value).replace(/[\s\u00b7_\-/]+/g, "-").toLowerCase();
export const blockingChecksum = (value: string) => createHash("sha256").update(value).digest("hex");

function sourceSection(sourceText: string, name: string) {
  return new RegExp(`【${name}】\\s*([\\s\\S]*?)(?=\\n【[^】]+】|$)`).exec(sourceText)?.[1]?.trim() ?? "";
}

function parseDeclaredCast(value: string) {
  return [...new Set(value
    .split(/[、，,；;\n]/u)
    .map((item) => item
      .replace(/^\s*C\d+\s*[：:]?\s*/iu, "")
      .replace(/[（(][^）)]*[）)]\s*$/u, "")
      .trim())
    .filter((item) => item.length > 0 && item.length <= 30))];
}

function declaredShotCast(sourceText: string) {
  return parseDeclaredCast(sourceSection(sourceText, "出场人物"));
}

function declaredSceneCast(scriptText: string) {
  return [...new Set([...scriptText.matchAll(/^\s*人物\s*[：:]\s*([^\n]+)/gmu)]
    .flatMap((match) => parseDeclaredCast(match[1] ?? "")))];
}

function scriptForScene(sourceText: string, sceneName: string) {
  const script = sourceSection(sourceText, "剧本");
  const headings = [...script.matchAll(/^\s*\d+-\d+[^\n]*$/gmu)];
  const identity = (value: string) => value.normalize("NFKC").replace(/[\s·_—\-/，,。]/gu, "").toLowerCase();
  const requested = identity(sceneName);
  const matching = headings.findIndex((item) => {
    const heading = identity(item[0]);
    return heading.includes(requested) || requested.includes(heading.replace(/^\d+-\d+(?:日|夜|凌晨|清晨|上午|中午|下午|傍晚|黄昏)?(?:内|外)?/u, ""));
  });
  if (matching < 0) return script;
  const start = headings[matching].index ?? 0;
  const end = headings[matching + 1]?.index ?? script.length;
  return script.slice(start, end).trim();
}

export function detectEnsembleBlockingScenes(shots: StoryboardShot[], minimumCast = ENSEMBLE_BLOCKING_MIN_CAST): DetectedBlockingScene[] {
  return shots.flatMap((shot) => {
    const plans = buildStagingScenePlans(shot);
    const fullScript = sourceSection(shot.sourceText, "剧本");
    const shotCast = plans.length === 1 ? declaredShotCast(shot.sourceText) : [];
    return plans
    .map((scene) => {
      const scriptText = scriptForScene(shot.sourceText, scene.sceneName);
      // 单场景 shot 的【出场人物】就是该物理场景的完整群像名单；不能只靠
      // 3 秒格内被显式点名的人物，否则会漏掉同场但暂时没有动作的角色。
      // 多场景 shot 只读取成功切出的本场“人物：”行，避免把整段总名单
      // 错灌进每一个物理场景。
      const sceneCast = plans.length > 1 && scriptText !== fullScript
        ? declaredSceneCast(scriptText)
        : [];
      const characterNames = [...new Set([
        ...scene.characterNames,
        ...shotCast,
        ...sceneCast,
      ].map(normalizedCharacterName).filter(Boolean))];
      const sceneKey = `${shot.id}:${scene.sceneIndex}:${sceneSlug(scene.sceneName)}`;
      return {
        shotId: shot.id,
        shotNumber: shot.shotNumber,
        sceneKey,
        sceneIndex: scene.sceneIndex,
        sceneName: scene.sceneName,
        timeRange: scene.timeRange,
        characterNames,
        propNames: [...new Set(scene.propNames.map(normalizedName))],
        sceneDescription: scene.sceneDescription,
        // 【人物位置】是 shot 首帧快照：多场景 shot 的后续场景不得继承它。
        openingPositionText: scene.sceneIndex === 0
          ? sourceSection(shot.sourceText, "人物位置").replace(/\n?故事分镜参考图：[\s\S]*$/u, "").trim()
          : "",
        scriptText,
        entries: scene.entries.map((entry) => ({ ...entry })),
        keyframe: scene.keyframe ? { ...scene.keyframe } : null,
        sourceChecksum: blockingChecksum(JSON.stringify({
          plannerVersion: BLOCKING_PLANNER_VERSION,
          sourceText: shot.sourceText,
          sceneIndex: scene.sceneIndex,
          sceneName: scene.sceneName,
          characterNames,
          propNames: scene.propNames,
          keyframe: scene.keyframe,
        })),
      };
    })
    .filter((scene) => scene.characterNames.length >= minimumCast);
  });
}

type SpatialDepth = "foreground" | "midground" | "background";

interface SpatialCandidate {
  x: number;
  z: number;
  depth: SpatialDepth;
  evidence: string;
  source: "keyframe_composition" | "opening_position";
  timeRange: string | null;
}

function compactEvidence(value: string, maximum = 150) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > maximum ? `${text.slice(0, maximum - 1)}…` : text;
}

function layeredSegments(text: string) {
  const matches = [...text.matchAll(/(?:^|[\n；;])\s*((?:画面)?前景|(?:画面)?中景|(?:画面)?后景|主体(?:（位置）)?)[：:]/gu)];
  return matches.map((match, index) => {
    const label = match[1];
    const start = (match.index ?? 0) + match[0].length;
    const end = matches[index + 1]?.index ?? text.length;
    const depth: SpatialDepth = label.includes("前景") ? "foreground" : label.includes("后景") ? "background" : "midground";
    return { depth, text: text.slice(start, end).trim().replace(/^[；;]+|[；;]+$/g, "") };
  });
}

function clauseForCharacter(text: string, canonicalName: string) {
  const clauses = text.split(/[；;\n]/u).map((item) => item.trim()).filter(Boolean);
  return clauses.find((item) => item.startsWith(canonicalName))
    ?? clauses.find((item) => item.includes(canonicalName))
    ?? "";
}

function horizontalCoordinate(text: string) {
  const match = /(?:画面)?(左前方|左后方|左侧|左中|正中央|中央前方|中央后方|中央|中间|右前方|右后方|右侧|右中)/u.exec(text)?.[1] ?? null;
  if (!match) return null;
  if (match.startsWith("左")) return -2.25;
  if (match.startsWith("右")) return 2.25;
  return 0;
}

function depthCoordinate(depth: SpatialDepth, text: string) {
  if (/前方|前侧/u.test(text)) return -1.45;
  if (/后方|后侧/u.test(text)) return 1.55;
  return depth === "foreground" ? -1.8 : depth === "background" ? 1.8 : 0;
}

function spatialCandidate(
  canonicalName: string,
  text: string,
  source: SpatialCandidate["source"],
  timeRange: string | null,
) {
  for (const segment of layeredSegments(text)) {
    const clause = clauseForCharacter(segment.text, canonicalName);
    if (!clause) continue;
    const x = horizontalCoordinate(clause);
    if (x === null) continue;
    return {
      x,
      z: depthCoordinate(segment.depth, clause),
      depth: segment.depth,
      evidence: compactEvidence(clause),
      source,
      timeRange,
    } satisfies SpatialCandidate;
  }
  return null;
}

function nearbyContext(text: string, canonicalName: string, radius = 100) {
  const matches = [...text.matchAll(new RegExp(canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gu"))];
  return matches.map((match) => {
    const index = match.index ?? 0;
    return text.slice(Math.max(0, index - radius), Math.min(text.length, index + canonicalName.length + radius));
  }).join("；");
}

function keyframeScriptWindow(scene: DetectedBlockingScene) {
  const clauses = (scene.keyframe?.action ?? "").split(/[。；;\n]/u)
    .map((item) => item.trim())
    .filter((item) => item.length >= 6)
    .sort((left, right) => right.length - left.length);
  for (const clause of clauses) {
    const exact = scene.scriptText.indexOf(clause);
    const prefix = exact >= 0 ? exact : scene.scriptText.indexOf(clause.slice(0, Math.min(12, clause.length)));
    if (prefix >= 0) return scene.scriptText.slice(Math.max(0, prefix - 180), Math.min(scene.scriptText.length, prefix + clause.length + 220));
  }
  return "";
}

function supportForCharacter(text: string, canonicalName: string, names: string[]) {
  const escaped = canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const spanPattern = new RegExp(`${escaped}([^\u3002；]{0,70}?)(?:坐在|跪在|蹲在|躺在|卧在|贴在|靠在|趴在|围在|跳上|落在|窜到|爬到|移到)([^\uff0c。；]{1,18})`, "gu");
  for (const match of text.matchAll(spanPattern)) {
    if (names.some((name) => name !== canonicalName && match[1].includes(name))) continue;
    let resolved = match[2].replace(/(?:转身|下山|看向|继续|再|又).*$/u, "").trim();
    if (/^[她他]的?/u.test(resolved)) {
      const before = text.slice(0, match.index ?? 0);
      const referent = names.filter((name) => name !== canonicalName)
        .map((name) => ({ name, index: before.lastIndexOf(name) }))
        .sort((left, right) => right.index - left.index)[0];
      if (referent?.index >= 0) resolved = resolved.replace(/^[她他]的?/u, referent.name);
    }
    return resolved;
  }
  const subjectClauses = text.split(/[，,。；;\n]/u).map((item) => item.trim().replace(/^[△▲\s]+/u, ""));
  for (const clause of subjectClauses.filter((item) => item.startsWith(canonicalName))) {
    const direct = new RegExp(`^${escaped}[^\u3002；]{0,22}(?:坐在|跪在|蹲在|躺在|卧在|贴在|靠在|趴在|围在|跳上|落在|窜到|爬到|移到)([^\uff0c。；]{1,18})`, "u").exec(clause)?.[1]?.trim();
    if (direct) {
      let resolved = direct.replace(/(?:转身|下山|看向|继续|再|又).*$/u, "").trim();
      if (/^[她他]的?/u.test(resolved)) {
        const clauseIndex = text.indexOf(clause);
        const before = text.slice(0, Math.max(0, clauseIndex));
        const referent = names.filter((name) => name !== canonicalName)
          .map((name) => ({ name, index: before.lastIndexOf(name) }))
          .sort((left, right) => right.index - left.index)[0];
        if (referent?.index >= 0) resolved = resolved.replace(/^[她他]的?/u, referent.name);
      }
      return resolved;
    }
  }
  const placed = new RegExp(`(?:把|将)${escaped}(?:放|安置|塞)在([^\uff0c。；]{1,18})`, "u").exec(text)?.[1]?.trim();
  if (placed) return placed;
  for (const carrier of names.filter((name) => name !== canonicalName)) {
    const escapedCarrier = carrier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`${escapedCarrier}[^\u3002；]{0,18}(?:抱着|抱稳|抱起|背着|背起|扛起)[^\u3002；]{0,8}${escaped}`, "u").test(text)) return carrier;
  }
  return null;
}

function inferredPose(text: string, canonicalName: string, entityKind: "character" | "animal", supportObject: string | null): BlockingCharacter["pose"] {
  const escaped = canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const direct = new RegExp(`${escaped}[^\u3002；]{0,50}(跪下|跪|蹲在|蹲|趴在|趴|躺在|躺|卧在|卧|坐在|坐下|一屁股坐|站起|站在|站着)`, "u").exec(text)?.[1] ?? "";
  if (/跪/u.test(direct)) return "kneeling";
  if (/蹲|趴/u.test(direct)) return "crouching";
  if (/躺|卧/u.test(direct)) return "lying";
  if (/坐/u.test(direct)) return "sitting";
  if (new RegExp(`(?:雪下[^\u3002；]{0,40}${escaped}|${escaped}[^\u3002；]{0,40}雪下)`, "u").test(text)) return "lying";
  if (supportObject && /炕/u.test(supportObject) && new RegExp(`${escaped}[^\u3002；]{0,45}(?:睡|裹紧棉被)`, "u").test(text)) return "lying";
  if (supportObject && entityKind === "animal") return "crouching";
  if (supportObject) return "sitting";
  return entityKind === "animal" ? "crouching" : "standing";
}

function gazeTargetFrom(text: string, canonicalName: string, names: string[]) {
  const escapedSubject = canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const name of names.filter((item) => item !== canonicalName)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`${escapedSubject}[^\u3002；]{0,90}(?:视线看向|注意锁定|头部朝向|身体朝向|看向|盯着|望向|围住)[^\u3002；]{0,12}${escaped}`, "u").test(text)) return name;
  }
  return null;
}

function sceneAnchors(scene: DetectedBlockingScene) {
  const evidence = `${scene.sceneDescription}\n${scene.keyframe?.action ?? ""}`;
  const candidates = ["雪窝", "山路", "雪坡", "崖壁", "崖下", "松枝", "石头", "炕", "灶台", "粮缸", "门口", "出口"];
  return candidates.filter((name) => evidence.includes(name)).slice(0, 6).map((name, index, all) => ({
    name,
    x: Number((((index + 1) / (all.length + 1)) * 6.8 - 3.4).toFixed(2)),
    z: index % 2 === 0 ? 2.65 : -2.45,
    evidence: compactEvidence(evidence.match(new RegExp(`[^\u3002；]{0,35}${name}[^\u3002；]{0,35}`, "u"))?.[0] ?? scene.sceneDescription),
  }));
}

export function buildBlockingManifest(
  scene: DetectedBlockingScene,
  assetSlotIds: Record<string, string | null> = {},
  sourceText = "",
  assetKinds: Record<string, "character" | "animal"> = {},
): BlockingManifest {
  const keyframeText = `${scene.keyframe?.composition ?? ""}\n${scene.keyframe?.action ?? ""}`;
  const actionEvidence = [scene.keyframe?.action ?? "", keyframeScriptWindow(scene)].filter(Boolean).join("\n") || scene.scriptText;
  const provisional = scene.characterNames.map((canonicalName, index) => {
    const fromKeyframe = scene.keyframe
      ? spatialCandidate(canonicalName, scene.keyframe.composition, "keyframe_composition", scene.keyframe.time)
      : null;
    const fromOpening = scene.openingPositionText
      ? spatialCandidate(canonicalName, scene.openingPositionText, "opening_position", null)
      : null;
    const candidate = fromKeyframe ?? fromOpening;
    const fallbackAngle = (-135 + index * (270 / Math.max(1, scene.characterNames.length - 1))) * Math.PI / 180;
    const entityKind = assetKinds[canonicalName] ?? "character";
    const escapedName = canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hasScriptDependentRelation = new RegExp(`(?:抱着|抱稳|抱起|背着|背起|扛起)[^\u3002；]{0,10}${escapedName}|(?:把|将)${escapedName}(?:放|安置|塞)在`, "u").test(scene.scriptText);
    const detectedSupport = supportForCharacter(actionEvidence, canonicalName, scene.characterNames)
      ?? ((entityKind === "animal" || hasScriptDependentRelation)
        ? supportForCharacter(scene.scriptText, canonicalName, scene.characterNames)
        : null);
    let pose = inferredPose(actionEvidence, canonicalName, entityKind, detectedSupport);
    if (new RegExp(`(?:刨出|扒出)[^\u3002；]{0,18}${escapedName}`, "u").test(scene.scriptText) && /雪|扒|刨/u.test(actionEvidence)) pose = "lying";
    if (detectedSupport && /炕/u.test(detectedSupport) && new RegExp(`${escapedName}[^\u3002；]{0,45}睡`, "u").test(scene.scriptText)) pose = "lying";
    const supportObject = detectedSupport ?? (pose === "sitting"
      ? (["炕", "石头", "雪地", "地面"].find((name) => `${scene.sceneDescription}\n${actionEvidence}`.includes(name)) ?? null)
      : null);
    const evidence = [candidate?.evidence, compactEvidence(nearbyContext(actionEvidence, canonicalName, 55))].filter((item): item is string => Boolean(item));
    return {
      canonicalName,
      assetSlotId: assetSlotIds[canonicalName] ?? null,
      entityKind,
      x: Number((candidate?.x ?? Math.cos(fallbackAngle) * 2.45).toFixed(2)),
      y: 0,
      z: Number((candidate?.z ?? Math.sin(fallbackAngle) * 1.9).toFixed(2)),
      gazeTarget: gazeTargetFrom(`${candidate?.evidence ?? ""}\n${keyframeText}\n${scene.openingPositionText}`, canonicalName, scene.characterNames),
      pose,
      supportObject,
      identityColor: COLORS[index % COLORS.length],
      sourceTimeRange: candidate?.timeRange ?? null,
      placementSource: candidate?.source ?? "director_confirmation_required",
      placementConfidence: candidate ? (fromKeyframe ? "prompt_exact" : "prompt_derived") : "director_confirmation_required",
      evidence,
      needsDirectorConfirmation: !candidate,
    } satisfies Omit<BlockingCharacter, "zone" | "yaw" | "keyDistances">;
  });

  const warnings: string[] = [];
  // 同一粗粒度坐标不能重叠；只做最小展开，并显式要求自动空间复核。
  for (let i = 0; i < provisional.length; i += 1) {
    const group = provisional.filter((item) => Math.hypot(item.x - provisional[i].x, item.z - provisional[i].z) < 0.2);
    if (group.length < 2 || group[0].canonicalName !== provisional[i].canonicalName) continue;
    group.forEach((item, groupIndex) => {
      item.x = Number((item.x + (groupIndex - (group.length - 1) / 2) * 0.62).toFixed(2));
      item.needsDirectorConfirmation = true;
      if (item.placementConfidence === "prompt_exact") item.placementConfidence = "prompt_derived";
    });
    warnings.push(`${group.map((item) => item.canonicalName).join("、")}在拆镜中共用同一粗粒度位置，蓝图仅作最小防重叠展开，生成场景俯视图后必须复核先后与距离。`);
  }

  const fallbackNames = provisional.filter((item) => item.placementSource === "director_confirmation_required").map((item) => item.canonicalName);
  if (fallbackNames.length) warnings.push(`${fallbackNames.join("、")}在所选拆镜格内没有可解析的画面位置，已放入待确认区，不得当作最终站位。`);
  if (!scene.keyframe) warnings.push("未找到可用的3秒构图格，本蓝图只依据shot首帧【人物位置】。");

  const defaultFocus = provisional.find((item) => item.gazeTarget)?.gazeTarget
    ?? provisional.find((item) => item.placementConfidence !== "director_confirmation_required")?.canonicalName
    ?? provisional[0]?.canonicalName
    ?? null;
  for (const character of provisional) if (!character.gazeTarget) {
    character.gazeTarget = defaultFocus !== character.canonicalName
      ? defaultFocus
      : provisional.find((item) => item.canonicalName !== character.canonicalName)?.canonicalName ?? null;
    character.needsDirectorConfirmation = true;
    character.evidence.push("拆镜未写明视线落点，暂指向本格主关系对象。");
  }

  const characters: BlockingCharacter[] = provisional.map((character) => {
    const target = provisional.find((item) => item.canonicalName === character.gazeTarget);
    const yaw = target ? Math.atan2(target.x - character.x, target.z - character.z) * 180 / Math.PI : 0;
    return {
      ...character,
      zone: character.x < -0.55 ? "left" : character.x > 0.55 ? "right" : "center",
      yaw: Number(yaw.toFixed(1)),
      keyDistances: Object.fromEntries(provisional.filter((item) => item !== character).map((item) => [
        item.canonicalName,
        Number(Math.hypot(character.x - item.x, character.z - item.z).toFixed(2)),
      ])),
    };
  });
  return {
    version: 2,
    sceneKey: scene.sceneKey,
    sceneName: scene.sceneName,
    plannerVersion: BLOCKING_PLANNER_VERSION,
    sourcePromptChecksum: sourceText ? blockingChecksum(sourceText) : scene.sourceChecksum,
    sourceTimeRange: scene.keyframe?.time ?? null,
    sourceSections: [
      ...(scene.openingPositionText ? [{ module: "人物位置" as const, timeRange: null, excerpt: compactEvidence(scene.openingPositionText, 300) }] : []),
      ...(scene.keyframe?.composition ? [{ module: "构图" as const, timeRange: scene.keyframe.time, excerpt: compactEvidence(scene.keyframe.composition, 300) }] : []),
      ...(scene.keyframe?.action ? [{ module: "人物动作" as const, timeRange: scene.keyframe.time, excerpt: compactEvidence(scene.keyframe.action, 300) }] : []),
      ...(scene.scriptText ? [{ module: "剧本" as const, timeRange: null, excerpt: compactEvidence(scene.scriptText, 300) }] : []),
    ],
    sceneDescription: scene.sceneDescription,
    anchors: sceneAnchors(scene),
    warnings: [...new Set(warnings)],
    characters,
    camera: { x: 0, y: 1.65, z: -7.2, yaw: 0, pitch: -4, focalLengthMm: 35, aspectRatio: "9:16", framing: "wide" },
  };
}

export function validateBlockingManifest(manifest: BlockingManifest, expectedNames: string[]) {
  const errors: string[] = [];
  const actual = manifest.characters.map((item) => normalizedName(item.canonicalName));
  const expected = expectedNames.map(normalizedName);
  const duplicates = actual.filter((name, index) => actual.indexOf(name) !== index);
  if (duplicates.length) errors.push(`角色重复：${[...new Set(duplicates)].join("、")}`);
  for (const name of expected) if (!actual.includes(name)) errors.push(`缺少角色：${name}`);
  for (const name of actual) if (!expected.includes(name)) errors.push(`出现未登记角色：${name}`);
  for (const character of manifest.characters) {
    if (![character.x, character.y, character.z, character.yaw].every(Number.isFinite)) errors.push(`${character.canonicalName}坐标或朝向无效`);
    if (character.pose === "sitting" && !character.supportObject) errors.push(`${character.canonicalName}为坐姿但未绑定座椅或支撑物`);
    if (!character.gazeTarget) errors.push(`${character.canonicalName}缺少视线目标`);
  }
  for (let i = 0; i < manifest.characters.length; i += 1) {
    for (let j = i + 1; j < manifest.characters.length; j += 1) {
      const a = manifest.characters[i]; const b = manifest.characters[j];
      if (Math.hypot(a.x - b.x, a.z - b.z) < 0.35) errors.push(`${a.canonicalName}与${b.canonicalName}位置重叠`);
    }
  }
  return errors;
}

export function projectBlockingManifest(
  manifest: BlockingManifest,
  timeRange: string,
  cameraYaw = manifest.camera.yaw,
  cameraLabel = "群像固定世界空间机位",
): ShotSpatialProjection {
  const rad = (cameraYaw * Math.PI) / 180;
  const projected = manifest.characters.map((character) => {
    const dx = character.x - manifest.camera.x;
    const dz = character.z - manifest.camera.z;
    const screenX = dx * Math.cos(rad) - dz * Math.sin(rad);
    const depthValue = dx * Math.sin(rad) + dz * Math.cos(rad);
    return { character, screenX, depthValue };
  });
  const minDepth = Math.min(...projected.map((item) => item.depthValue));
  const maxDepth = Math.max(...projected.map((item) => item.depthValue));
  return {
    timeRange,
    sceneKey: manifest.sceneKey,
    cameraLabel,
    characters: projected.map(({ character, screenX, depthValue }) => ({
      canonicalName: character.canonicalName,
      horizontal: screenX < -0.55 ? "left" : screenX > 0.55 ? "right" : "center",
      depth: maxDepth - minDepth < 0.5 ? "midground" : depthValue < minDepth + (maxDepth - minDepth) / 3 ? "foreground" : depthValue > maxDepth - (maxDepth - minDepth) / 3 ? "background" : "midground",
      visibility: "visible",
      occludedBy: null,
      gazeDirection: character.gazeTarget ? `看向${character.gazeTarget}` : "视线保持当前方向",
    })),
    worldLightScreenSide: cameraYaw > 90 || cameraYaw < -90 ? "right" : "left",
  };
}

const horizontalZh = { left: "画面左侧", center: "画面中央", right: "画面右侧" } as const;
const depthZh = { foreground: "前景", midground: "中景", background: "后景" } as const;

export function analyzeBlockingManifest(manifest: BlockingManifest, expectedNames: string[]): EnsembleBlockingAnalysis {
  const errors = validateBlockingManifest(manifest, expectedNames);
  const projection = projectBlockingManifest(manifest, "全场景");
  const fixedRelations = projection.characters.map((item) => `${item.canonicalName}位于${horizontalZh[item.horizontal]}${depthZh[item.depth]}，${item.gazeDirection}`);
  return {
    globalStructure: `${manifest.sceneName}采用9:16固定群像全景；${fixedRelations.join("；")}。`,
    fixedRelations,
    confusingCharacters: expectedNames.filter((name, index) => expectedNames.some((other, otherIndex) => otherIndex !== index && (other.includes(name) || name.includes(other)))),
    conversionRules: ["俯视标注坐标只作为世界空间依据，不直接复制到视频提示词", "每次换机位必须重新计算画面左右、远近、遮挡与画外方向", "反打只改变画面坐标，不改变人物世界位置"],
    validationErrors: errors,
  };
}

export function blockingBlueprintSvg(manifest: BlockingManifest) {
  const anchors = (manifest.anchors ?? []).map((anchor) => {
    const x = 540 + anchor.x * 115;
    const y = 370 - anchor.z * 82;
    return `<g opacity="0.72"><rect x="${x - 38}" y="${y - 14}" width="76" height="28" rx="7" fill="#cbd5e1" stroke="#64748b"/><text x="${x}" y="${y + 6}" text-anchor="middle" font-size="14" font-family="sans-serif" fill="#334155">${escapeXml(anchor.name)}</text></g>`;
  }).join("");
  const points = manifest.characters.map((character) => {
    const cx = 540 + character.x * 115;
    const cy = 370 - character.z * 82;
    const angle = ((character.yaw - 90) * Math.PI) / 180;
    const tx = cx + Math.cos(angle) * 38;
    const ty = cy + Math.sin(angle) * 38;
    const dash = character.needsDirectorConfirmation ? ` stroke-dasharray="7 5"` : "";
    const support = character.supportObject ? `支撑:${character.supportObject}` : "";
    const kindMark = character.entityKind === "animal" ? "动物·" : "";
    return `<g><circle cx="${cx}" cy="${cy}" r="31" fill="${character.identityColor}" stroke="#fff" stroke-width="4"${dash}/><circle cx="${cx}" cy="${cy}" r="35" fill="none" stroke="#334155" stroke-width="2"${dash}/><line x1="${cx}" y1="${cy}" x2="${tx}" y2="${ty}" stroke="#111827" stroke-width="5" marker-end="url(#arrow)"/><text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="13" font-family="sans-serif" font-weight="700" fill="#fff">${escapeXml(character.canonicalName)}</text><text x="${cx}" y="${cy + 14}" text-anchor="middle" font-size="10" font-family="sans-serif" fill="#fff">${escapeXml(`${kindMark}${poseZh(character.pose)}`)}</text>${support ? `<text x="${cx}" y="${cy + 52}" text-anchor="middle" font-size="11" font-family="sans-serif" fill="#475569">${escapeXml(support)}</text>` : ""}</g>`;
  }).join("");
  const sourceLabel = manifest.sourceTimeRange
    ? `拆镜依据：${manifest.sourceTimeRange}【构图】+【人物动作】${manifest.sourceSections?.some((item) => item.module === "人物位置") ? "+shot首帧【人物位置】" : ""}`
    : "拆镜依据：shot首帧【人物位置】";
  const warning = manifest.warnings?.[0] ? `待空间复核：${manifest.warnings[0]}` : "实线=拆镜可解析位置；虚线=生成俯视图后需复核";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="820" viewBox="0 0 1080 820"><defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="5" refY="3" orient="auto"><path d="M0,0 L0,6 L6,3 z" fill="#111827"/></marker></defs><rect width="1080" height="820" fill="#f8fafc"/><text x="40" y="48" font-size="28" font-family="sans-serif" font-weight="700">${escapeXml(manifest.sceneName)}·群像俯视站位蓝图</text><text x="40" y="78" font-size="17" font-family="sans-serif" fill="#0f766e">${escapeXml(sourceLabel)}</text><rect x="80" y="115" width="920" height="540" rx="18" fill="#e2e8f0" stroke="#64748b" stroke-width="3"/>${anchors}${points}<path d="M490 735 L540 680 L590 735" fill="#111827"/><text x="540" y="765" text-anchor="middle" font-size="18" font-family="sans-serif">9:16摄影机·与依据格同侧</text><text x="40" y="802" font-size="14" font-family="sans-serif" fill="#b45309">${escapeXml(compactEvidence(warning, 125))}</text></svg>`;
}

function escapeXml(value: string) { return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" }[char]!)); }
function poseZh(value: BlockingCharacter["pose"]) { return ({ standing: "站", sitting: "坐", crouching: "蹲", kneeling: "跪", lying: "卧" } as const)[value]; }

export function compilePromptWithBlocking(sourceText: string, units: EnsembleBlockingUnit[]) {
  const approved = units.filter((unit) => unit.status === "approved" && unit.analysis && unit.projections.length);
  if (!approved.length) return sourceText;
  let compiled = sourceText;
  const openingUnit = approved.find((unit) => unit.sceneIndex === 0) ?? approved[0];
  const openingProjection = openingUnit.projections[0];
  if (openingProjection && openingUnit.manifest) {
    const originalPosition = /(【人物位置】\s*)([\s\S]*?)(?=\n(?:故事分镜参考图：|【[^】]+】|\d{2}:\d{2})|$)/.exec(compiled)?.[2] ?? "";
    const preserved = preservedLayerElements(originalPosition, openingUnit.characterNames);
    const rows = (["foreground", "midground", "background"] as const).map((depth) => {
      const label = depth === "foreground" ? "画面前景" : depth === "midground" ? "画面中景" : "画面后景";
      const people = openingProjection.characters.filter((item) => item.depth === depth).map((item) => blockingCharacterPromptClause(item, openingUnit.manifest!));
      const elements = [...(preserved[depth] ?? []), ...people];
      if (!elements.length && depth === "background") elements.push(`${openingUnit.sceneName}的固定空间与行动纵深`);
      return `${label}：${elements.join("；") || ""}`;
    }).join("\n");
    compiled = compiled.replace(/(【人物位置】\s*)[\s\S]*?(?=\n(?:故事分镜参考图：|【[^】]+】|\d{2}:\d{2})|$)/, `$1${rows}\n`);
  }
  for (const unit of approved) {
    if (!unit.manifest) continue;
    for (const projection of unit.projections) compiled = rewriteTimedComposition(compiled, projection, unit.manifest);
  }
  const codes = new Map<string, string>();
  for (const unit of approved) for (const [name, code] of Object.entries(unit.characterCodes ?? {})) codes.set(name, code);
  const castMatch = /(【出场人物】\s*)([\s\S]*?)(?=\n【[^】]+】|$)/u.exec(compiled);
  if (castMatch && codes.size) {
    let body = castMatch[2];
    for (const [name, code] of [...codes].sort(([left], [right]) => right.length - left.length)) {
      body = body.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, "gu"), `${code}：${name}`);
    }
    compiled = `${compiled.slice(0, castMatch.index)}${castMatch[1]}${body}${compiled.slice(castMatch.index + castMatch[0].length)}`;
  }
  return compiled;
}

function escapeRegExp(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function preservedLayerElements(positionText: string, characterNames: string[]) {
  const result: Record<SpatialDepth, string[]> = { foreground: [], midground: [], background: [] };
  for (const segment of layeredSegments(positionText)) {
    result[segment.depth].push(...segment.text.split(/[；;]/u)
      .map((item) => item.trim().replace(/[。；;]+$/u, ""))
      .filter((item) => item && !characterNames.some((name) => item.includes(name))));
  }
  return result;
}

function relativePromptCoordinate(character: BlockingCharacter, target: BlockingCharacter | undefined) {
  if (!target) return "与其视线对象保持俯视标注图中的固定距离";
  const radians = target.yaw * Math.PI / 180;
  const rightX = Math.cos(radians); const rightZ = -Math.sin(radians);
  const side = (character.x - target.x) * rightX + (character.z - target.z) * rightZ;
  if (Math.abs(side) < 0.28) return `在${target.canonicalName}的身体前后轴附近`;
  return `也就是${target.canonicalName}的${side > 0 ? "右" : "左"}手边`;
}

function blockingCharacterPromptClause(
  projected: ShotSpatialProjection["characters"][number],
  manifest: BlockingManifest,
) {
  const character = manifest.characters.find((item) => item.canonicalName === projected.canonicalName);
  if (!character) return `${projected.canonicalName}在${horizontalZh[projected.horizontal]}${depthZh[projected.depth]}`;
  const target = manifest.characters.find((item) => item.canonicalName === character.gazeTarget);
  const pose = poseZh(character.pose);
  const facing = character.entityKind === "animal" ? "身体轴与头部" : "身体";
  return `${character.canonicalName}在${horizontalZh[projected.horizontal]}${depthZh[projected.depth]}，${relativePromptCoordinate(character, target)}，${pose}姿，${facing}朝向${character.gazeTarget ?? "画内主关系对象"}，${projected.gazeDirection}`;
}

function rewriteTimedComposition(sourceText: string, projection: ShotSpatialProjection, manifest: BlockingManifest) {
  const timePattern = escapeRegExp(projection.timeRange);
  const blockPattern = new RegExp(`(^|\\n)(${timePattern})([\\s\\S]*?)(?=\\n\\d{2}:\\d{2}(?:\\.\\d+)?-\\d{2}:\\d{2}(?:\\.\\d+)?|$)`, "m");
  const match = blockPattern.exec(sourceText);
  if (!match) return sourceText;
  const block = match[3];
  const compositionMatch = /【构图】([\s\S]*?)(?=【镜头状态】)/u.exec(block);
  if (!compositionMatch) return sourceText;
  const originalComposition = compositionMatch[1];
  const visibleNames = manifest.characters
    .map((item) => item.canonicalName)
    .filter((name) => originalComposition.includes(name));
  if (!visibleNames.length) return sourceText;
  const preserved = preservedLayerElements(originalComposition, visibleNames);
  const fields = (["foreground", "midground", "background"] as const).map((depth) => {
    const label = depth === "foreground" ? "前景" : depth === "midground" ? "主体（位置）" : "背景";
    const characterClauses = projection.characters
      .filter((item) => item.depth === depth && visibleNames.includes(item.canonicalName))
      .map((item) => blockingCharacterPromptClause(item, manifest));
    const values = [...(preserved[depth] ?? []), ...characterClauses];
    if (depth === "background" && !values.length) values.push(`${manifest.sceneName}在当前摄影机方向的真实空间面`);
    return `${label}：${values.join("；")}`;
  }).join("；");
  const rewrittenBlock = block.replace(compositionMatch[0], `【构图】${fields}；`);
  return `${sourceText.slice(0, match.index)}${match[1]}${match[2]}${rewrittenBlock}${sourceText.slice(match.index + match[0].length)}`;
}
