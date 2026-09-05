import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const argument = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};

const databasePath = process.env.DRAMAFLOW_DATABASE_PATH
  ?? join(homedir(), "Library", "Application Support", "DramaFlow", "dramaflow.sqlite");
const requestedProjectId = argument("--project-id");
const requestedRoot = argument("--root");
const requestedOutput = argument("--output");

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v"]);
const AUDIO_EXTENSIONS = new Set([".aac", ".flac", ".m4a", ".mp3", ".ogg", ".wav"]);
const SUBTITLE_EXTENSIONS = new Set([".ass", ".srt", ".vtt"]);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function addEpisodeRange(output, startValue, endValue = startValue) {
  const start = Number(startValue);
  const end = Number(endValue);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > 999) return;
  for (let episode = start; episode <= end; episode += 1) output.add(episode);
}

function episodeNumbersFromText(text) {
  const output = new Set();
  for (const matched of text.matchAll(/EP\s*0*(\d{1,3})\s*[-\u2013\u2014]\s*(?:EP\s*)?0*(\d{1,3})/gi)) {
    addEpisodeRange(output, matched[1], matched[2]);
  }
  for (const matched of text.matchAll(/EP\s*0*(\d{1,3})(?!\d)/gi)) addEpisodeRange(output, matched[1]);
  for (const matched of text.matchAll(/第\s*0*(\d{1,3})\s*集/g)) addEpisodeRange(output, matched[1]);
  return [...output].sort((left, right) => left - right);
}

function sceneKeysFromText(text) {
  const output = new Set();
  for (const matched of text.matchAll(/^###\s+(\d{1,3}-\d{1,3})(?:\s|$)/gm)) output.add(matched[1]);
  for (const matched of text.matchAll(/^场景\s*(\d{1,3}-\d{1,3})\s+shot\b/gim)) output.add(matched[1]);
  return [...output].sort((left, right) => {
    const [leftEpisode, leftScene] = left.split("-").map(Number);
    const [rightEpisode, rightScene] = right.split("-").map(Number);
    return leftEpisode - rightEpisode || leftScene - rightScene;
  });
}

function isScriptMaterial(path) {
  return /[/\\](?:scripts_zh|\.dramaflow[/\\]writing[/\\]sources|拆镜提示词)[/\\]/.test(path)
    || /[/\\](?:00_consistency_bible|01_series_development)\.md$/i.test(path);
}

function classify(path) {
  const extension = extname(path).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return "visual";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  if (AUDIO_EXTENSIONS.has(extension)) return "audio";
  if (SUBTITLE_EXTENSIONS.has(extension)) return "subtitle";
  if (isScriptMaterial(path) && [".md", ".txt", ".json"].includes(extension)) return "script";
  return null;
}

async function walk(directory) {
  const output = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if ([".DS_Store", "material_manifest.json"].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) output.push(...await walk(path));
    else if (entry.isFile() && classify(path)) output.push(path);
  }
  return output;
}

async function walkMatching(directory, predicate) {
  const output = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) output.push(...await walkMatching(path, predicate));
    else if (entry.isFile() && predicate(path)) output.push(path);
  }
  return output;
}

function lastUuid(text) {
  return [...text.matchAll(/本资产的稳定标识为\s+([0-9a-f-]{36})/gi)].at(-1)?.[1] ?? null;
}

function lastQcResult(text) {
  const matches = [...text.matchAll(/\{"pass":(?:true|false)[^\r\n]*\}/g)];
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(matches[index][0]);
      if (typeof parsed.pass === "boolean") return parsed;
    } catch {
      // Continue to an earlier, parseable result.
    }
  }
  return null;
}

async function loadValidationResults(projectRoot) {
  const paths = await walkMatching(projectRoot, (path) => path.endsWith(".validation.log"));
  const byVariantId = new Map();
  const unmatched = [];
  for (const path of paths) {
    const text = await readFile(path, "utf8");
    const projectAssetVariantId = lastUuid(text);
    const result = lastQcResult(text);
    const fileStat = await stat(path);
    const item = {
      projectAssetVariantId,
      logPath: path,
      validatedAt: fileStat.mtime.toISOString(),
      status: result ? (result.pass ? "passed" : "failed") : "unknown",
      pass: result?.pass ?? null,
      reasons: Array.isArray(result?.reasons) ? result.reasons.map(String) : [],
      checks: result ? Object.fromEntries(Object.entries(result).filter(([key]) => !["pass", "reasons"].includes(key))) : {},
    };
    if (!projectAssetVariantId) {
      unmatched.push(item);
      continue;
    }
    const previous = byVariantId.get(projectAssetVariantId);
    if (!previous || previous.validatedAt < item.validatedAt) byVariantId.set(projectAssetVariantId, item);
  }
  return { byVariantId, unmatched, total: paths.length };
}

async function loadGenerationAttempts(projectRoot) {
  const paths = await walkMatching(projectRoot, (path) => path.endsWith(".log") && !path.endsWith(".validation.log"));
  const byTargetPath = new Map();
  for (const path of paths) {
    const text = await readFile(path, "utf8");
    const target = text.match(/复制到这个精确路径：\s*\r?\n([^\r\n]+_generated_v\d+\.png)/)?.[1];
    if (!target) continue;
    const fileStat = await stat(path);
    const item = {
      projectAssetVariantId: lastUuid(text),
      logPath: path,
      targetPath: resolve(target),
      logModifiedAt: fileStat.mtime.toISOString(),
      outputExists: existsSync(target),
    };
    const previous = byTargetPath.get(item.targetPath);
    if (!previous || previous.logModifiedAt < item.logModifiedAt) byTargetPath.set(item.targetPath, item);
  }
  return { byTargetPath, total: paths.length };
}

function pngMetrics(bytes) {
  if (bytes.length < 24 || bytes.subarray(1, 4).toString("ascii") !== "PNG") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), format: "png" };
}

function ffprobe(path) {
  const result = spawnSync("ffprobe", [
    "-v", "error", "-show_entries",
    "format=duration,size,format_name:stream=index,codec_type,codec_name,width,height,avg_frame_rate,sample_rate,channels,duration",
    "-of", "json", path,
  ], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  if (result.status !== 0) return { error: result.stderr?.trim() || `ffprobe exited ${result.status}` };
  try { return JSON.parse(result.stdout); } catch { return { error: "ffprobe returned invalid JSON" }; }
}

function mapRows(rows) {
  return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value])));
}

if (!existsSync(databasePath)) throw new Error(`DramaFlow数据库不存在：${databasePath}`);
const database = new DatabaseSync(databasePath, { readOnly: true });
const project = requestedProjectId
  ? database.prepare("SELECT * FROM projects WHERE id = ?").get(requestedProjectId)
  : requestedRoot
    ? database.prepare("SELECT * FROM projects WHERE root_path = ?").get(resolve(requestedRoot))
    : null;
if (!project) throw new Error("请用 --project-id 或 --root 指定已登记的DramaFlow项目");

const projectId = String(project.id);
const projectRoot = String(project.root_path);
const outputPath = requestedOutput ? resolve(requestedOutput) : join(projectRoot, ".dramaflow", "material_manifest.json");
const variants = mapRows(database.prepare(
  `SELECT v.*, d.canonical_name, d.kind AS definition_kind, d.status AS definition_status
   FROM project_asset_variants v
   JOIN project_asset_definitions d ON d.id = v.asset_id
   WHERE v.project_id = ?`,
).all(projectId));
const occurrences = mapRows(database.prepare(
  "SELECT * FROM project_asset_occurrences WHERE project_id = ? ORDER BY episode_number, scene_key",
).all(projectId));
const slots = mapRows(database.prepare(
  `SELECT s.*, e.number AS episode_number
   FROM storyboard_asset_slots s
   JOIN episodes e ON e.id = s.episode_id
   WHERE s.project_id = ?
   ORDER BY e.number, s.created_at`,
).all(projectId));
const tasks = mapRows(database.prepare(
  "SELECT id, episode_id, shot_number, status, output_path FROM tasks WHERE project_id = ?",
).all(projectId));
const assetPlan = database.prepare(
  "SELECT status, planning_version, summary_json, created_at, updated_at FROM project_asset_plans WHERE project_id = ?",
).get(projectId);
database.close();

const variantById = new Map(variants.map((variant) => [String(variant.id), variant]));
const variantByPath = new Map(variants.flatMap((variant) =>
  variant.image_path ? [[resolve(String(variant.image_path)), variant]] : [],
));
const activeVariants = variants.filter((item) => item.status !== "archived");
const archivedVariants = variants.filter((item) => item.status === "archived");
const slotByVariant = new Map();
for (const slot of slots) {
  if (slot.project_asset_variant_id) slotByVariant.set(String(slot.project_asset_variant_id), slot);
  if (slot.bound_project_asset_variant_id) slotByVariant.set(String(slot.bound_project_asset_variant_id), slot);
}
const occurrencesByVariant = new Map();
for (const occurrence of occurrences) {
  const id = String(occurrence.variant_id);
  const list = occurrencesByVariant.get(id) ?? [];
  list.push(occurrence);
  occurrencesByVariant.set(id, list);
}

const archiveManifestPath = join(projectRoot, "_operations", "openclaw", "archive-manifest.json");
const archiveManifest = await readFile(archiveManifestPath, "utf8").then(JSON.parse).catch(() => ({ files: [] }));
const archivePaths = new Set((archiveManifest.files ?? []).map((item) => resolve(String(item.path))));
const materialPaths = (await walk(projectRoot)).sort();
const [validationResults, generationAttempts] = await Promise.all([
  loadValidationResults(projectRoot),
  loadGenerationAttempts(projectRoot),
]);
const entries = [];
for (const path of materialPaths) {
  const kind = classify(path);
  const bytes = await readFile(path);
  const fileStat = await stat(path);
  const checksum = sha256(bytes);
  const registeredVariant = variantByPath.get(resolve(path));
  const generationAttempt = generationAttempts.byTargetPath.get(resolve(path)) ?? null;
  const attemptedVariant = generationAttempt?.projectAssetVariantId
    ? variantById.get(String(generationAttempt.projectAssetVariantId)) ?? null
    : null;
  const variant = registeredVariant ?? attemptedVariant;
  const variantOccurrences = variant ? occurrencesByVariant.get(String(variant.id)) ?? [] : [];
  const slot = variant ? slotByVariant.get(String(variant.id)) : null;
  const quality = variant ? validationResults.byVariantId.get(String(variant.id)) ?? null : null;
  const issues = [];
  const orphanOutput = kind === "visual" && /[/\\]assets[/\\]/.test(path) && !registeredVariant;
  const lateOrphanOutput = orphanOutput && Boolean(attemptedVariant) && Boolean(generationAttempt?.outputExists);
  if (orphanOutput) issues.push("ORPHAN_OUTPUT");
  if (lateOrphanOutput) issues.push("LATE_ORPHAN_OUTPUT");
  if (variant?.status === "validation_failed") issues.push("ENGINE_VALIDATION_FAILED");
  if (quality?.status === "failed") issues.push("QC_FAILED");
  if (variant && variant.status !== "archived" && !archivePaths.has(resolve(path))) issues.push("NOT_IN_ARCHIVE_MANIFEST");
  let media = null;
  if (kind === "visual") {
    media = pngMetrics(bytes) ?? { format: extname(path).slice(1).toLowerCase() };
    if (!media.width || !media.height) issues.push("IMAGE_HEADER_UNREADABLE");
    else {
      media.exact16By9 = media.width * 9 === media.height * 16;
      if (!media.exact16By9) issues.push("NON_16_9_VISUAL");
    }
  } else if (kind === "video" || kind === "audio") {
    media = ffprobe(path);
    if (media.error) issues.push("MEDIA_UNDECODABLE");
  }
  const text = kind === "script" ? bytes.toString("utf8") : "";
  const scriptEpisodes = kind === "script"
    ? [...new Set([...episodeNumbersFromText(path), ...episodeNumbersFromText(text)])].sort((left, right) => left - right)
    : [];
  const taggedEpisodes = [...new Set([
    ...variantOccurrences.map((item) => Number(item.episode_number)),
    ...scriptEpisodes,
  ])].sort((left, right) => left - right);
  const taggedScenes = [...new Set([
    ...variantOccurrences.map((item) => String(item.scene_key)).filter(Boolean),
    ...(kind === "script" ? sceneKeysFromText(text) : []),
  ])];
  const pathEpisodes = episodeNumbersFromText(path);
  entries.push({
    stableId: variant ? `dramaflow:${variant.id}` : `file:sha256:${checksum}`,
    contentId: `sha256:${checksum}`,
    path,
    kind,
    episodeNumber: pathEpisodes.length === 1 ? pathEpisodes[0] : taggedEpisodes.length === 1 ? taggedEpisodes[0] : null,
    bytes: fileStat.size,
    modifiedAt: fileStat.mtime.toISOString(),
    sha256: checksum,
    sourceTask: variant?.source_slot_id ? String(variant.source_slot_id) : null,
    engine: variant ? {
      projectAssetVariantId: String(variant.id),
      assetDefinitionId: String(variant.asset_id),
      entityName: String(variant.canonical_name),
      definitionKind: String(variant.definition_kind),
      variantCode: String(variant.variant_code),
      variantType: String(variant.variant_type),
      lifecycle: variant.status === "archived" ? "archived" : "active",
      status: String(variant.status),
      databaseStatus: String(variant.status),
      effectiveStatus: quality?.status === "failed"
        ? "qc_failed"
        : lateOrphanOutput
          ? "late_orphan_output"
          : String(variant.status),
      slotState: slot?.state ? String(slot.state) : null,
      provider: slot?.generation_provider ? String(slot.generation_provider) : null,
      providerTaskId: slot?.provider_task_id ? String(slot.provider_task_id) : null,
      generationError: slot?.generation_error ? String(slot.generation_error) : null,
    } : null,
    generationAttempt: generationAttempt ? {
      logPath: generationAttempt.logPath,
      logModifiedAt: generationAttempt.logModifiedAt,
      projectAssetVariantId: generationAttempt.projectAssetVariantId,
      outputRegistered: Boolean(registeredVariant),
    } : null,
    quality: quality ? {
      status: quality.status,
      pass: quality.pass,
      reasons: quality.reasons,
      checks: quality.checks,
      validationLogPath: quality.logPath,
      validatedAt: quality.validatedAt,
    } : null,
    dramaTags: {
      episodes: taggedEpisodes,
      scenes: taggedScenes,
    },
    usableRange: kind === "video" || kind === "audio" ? { startSeconds: 0, endSeconds: Number(media?.format?.duration ?? 0) || null } : null,
    media,
    issues,
  });
}

const entriesByChecksumAll = new Map();
for (const entry of entries) {
  const list = entriesByChecksumAll.get(entry.sha256) ?? [];
  list.push(entry);
  entriesByChecksumAll.set(entry.sha256, list);
}
const entriesByChecksum = new Map();
for (const entry of entries.filter((item) => item.kind === "visual")) {
  const list = entriesByChecksum.get(entry.sha256) ?? [];
  list.push(entry);
  entriesByChecksum.set(entry.sha256, list);
}
const duplicateGroups = [];
for (const [checksum, group] of entriesByChecksum) {
  if (group.length < 2) continue;
  const entities = [...new Set(group.map((item) => item.engine?.entityName).filter(Boolean))];
  const activeEntities = [...new Set(group
    .filter((item) => item.engine?.lifecycle !== "archived")
    .map((item) => item.engine?.entityName)
    .filter(Boolean))];
  const semanticCollision = entities.length > 1;
  const activeSemanticCollision = activeEntities.length > 1;
  if (semanticCollision) for (const entry of group) entry.issues.push("CONTENT_IDENTITY_COLLISION");
  duplicateGroups.push({
    checksum,
    semanticCollision,
    activeSemanticCollision,
    entities,
    activeEntities,
    paths: group.map((item) => item.path),
  });
}
const replicaGroups = [];
for (const [checksum, unsortedGroup] of entriesByChecksumAll) {
  if (unsortedGroup.length < 2) continue;
  const group = [...unsortedGroup].sort((left, right) => left.path.localeCompare(right.path));
  const visualEntities = [...new Set(group.filter((item) => item.kind === "visual").map((item) => item.engine?.entityName).filter(Boolean))];
  if (visualEntities.length > 1) continue;
  const groupId = `replica:sha256:${checksum}`;
  for (const [index, entry] of group.entries()) {
    entry.replica = {
      groupId,
      ordinal: index + 1,
      count: group.length,
      primary: index === 0,
      primaryPath: group[0].path,
    };
    if (!entry.issues.includes("DUPLICATE_REPLICA")) entry.issues.push("DUPLICATE_REPLICA");
  }
  replicaGroups.push({
    groupId,
    checksum,
    kinds: [...new Set(group.map((item) => item.kind))],
    primaryPath: group[0].path,
    paths: group.map((item) => item.path),
  });
}

const registeredPaths = new Set(entries.map((item) => resolve(item.path)));
const collectOfflineAssets = (sourceVariants) => sourceVariants.flatMap((variant) => {
  if (!variant.image_path || registeredPaths.has(resolve(String(variant.image_path)))) return [];
  return [{
    stableId: `dramaflow:${variant.id}`,
    path: String(variant.image_path),
    entityName: String(variant.canonical_name),
    status: String(variant.status),
    lifecycle: variant.status === "archived" ? "archived" : "active",
    issue: "FILE_MISSING",
  }];
});
const offlineAssets = collectOfflineAssets(activeVariants);
const archivedOfflineAssets = collectOfflineAssets(archivedVariants);
const activeVariantById = new Map(variants.filter((item) => item.status !== "archived").map((item) => [String(item.id), item]));
const coverageByEpisode = new Map();
for (const occurrence of occurrences) {
  const variant = activeVariantById.get(String(occurrence.variant_id));
  if (!variant) continue;
  const ready = variant.status === "ready" && variant.image_path && existsSync(String(variant.image_path));
  if (ready) continue;
  const episode = Number(occurrence.episode_number);
  const list = coverageByEpisode.get(episode) ?? new Map();
  list.set(String(variant.id), {
    assetId: `dramaflow:${variant.id}`,
    entityName: String(variant.canonical_name),
    variantCode: String(variant.variant_code),
    status: String(variant.status),
  });
  coverageByEpisode.set(episode, list);
}
const coverageGaps = [...coverageByEpisode.entries()].sort(([left], [right]) => left - right).map(([episodeNumber, assets]) => ({
  episodeNumber,
  missingAssetCount: assets.size,
  assets: [...assets.values()],
}));
const variantStatusCounts = Object.fromEntries([...new Set(variants.map((item) => String(item.status)))].sort().map((status) => [
  status,
  variants.filter((item) => String(item.status) === status).length,
]));
const activeVariantStatusCounts = Object.fromEntries([...new Set(activeVariants.map((item) => String(item.status)))].sort().map((status) => [
  status,
  activeVariants.filter((item) => String(item.status) === status).length,
]));
const entryPathsByVariantId = new Map();
for (const entry of entries) {
  const variantId = entry.engine?.projectAssetVariantId;
  if (!variantId) continue;
  const paths = entryPathsByVariantId.get(variantId) ?? [];
  paths.push(entry.path);
  entryPathsByVariantId.set(variantId, paths);
}
const qualityResults = [...validationResults.byVariantId.entries()].map(([variantId, quality]) => {
  const currentVariant = variantById.get(variantId) ?? null;
  return {
    projectAssetVariantId: variantId,
    assetDefinitionId: currentVariant?.asset_id ? String(currentVariant.asset_id) : null,
    entityName: currentVariant?.canonical_name ? String(currentVariant.canonical_name) : null,
    lifecycle: currentVariant?.status === "archived" ? "archived" : currentVariant ? "active" : "unregistered",
    databaseStatus: currentVariant?.status ? String(currentVariant.status) : null,
    status: quality.status,
    pass: quality.pass,
    reasons: quality.reasons,
    checks: quality.checks,
    validationLogPath: quality.logPath,
    validatedAt: quality.validatedAt,
    materialPaths: entryPathsByVariantId.get(variantId) ?? [],
  };
}).sort((left, right) => left.validatedAt.localeCompare(right.validatedAt));
const activeQualityFailures = qualityResults.filter((item) => item.status === "failed" && item.lifecycle !== "archived");
const archivedQualityFailures = qualityResults.filter((item) => item.status === "failed" && item.lifecycle === "archived");
const lateOrphanVariantIds = new Set(entries.flatMap((entry) =>
  entry.issues.includes("LATE_ORPHAN_OUTPUT") && entry.engine?.projectAssetVariantId
    ? [entry.engine.projectAssetVariantId]
    : [],
));
const activeEffectiveStatuses = activeVariants.map((variant) => {
  const variantId = String(variant.id);
  const quality = validationResults.byVariantId.get(variantId);
  if (quality?.status === "failed") return "qc_failed";
  if (lateOrphanVariantIds.has(variantId)) return "late_orphan_output";
  return String(variant.status);
});
const activeEffectiveStatusCounts = Object.fromEntries([...new Set(activeEffectiveStatuses)].sort().map((status) => [
  status,
  activeEffectiveStatuses.filter((item) => item === status).length,
]));
let parsedPlanSummary = null;
try {
  parsedPlanSummary = assetPlan?.summary_json ? JSON.parse(String(assetPlan.summary_json)) : null;
} catch {
  parsedPlanSummary = null;
}

const manifest = {
  schema: "dramaflow-material-manifest/v1",
  generatedAt: new Date().toISOString(),
  watermark: {
    latestFileModifiedAt: entries.map((item) => item.modifiedAt).sort().at(-1) ?? null,
    sourceFileCount: materialPaths.length,
  },
  sourceOfTruth: {
    databasePath,
    projectId,
    projectRoot,
    archiveManifestPath: existsSync(archiveManifestPath) ? archiveManifestPath : null,
  },
  project: { id: projectId, name: String(project.name), rootPath: projectRoot },
  engineState: {
    capturedAt: new Date().toISOString(),
    plan: assetPlan ? {
      status: String(assetPlan.status),
      planningVersion: String(assetPlan.planning_version),
      summary: parsedPlanSummary,
      createdAt: String(assetPlan.created_at),
      updatedAt: String(assetPlan.updated_at),
    } : null,
    variants: {
      total: variants.length,
      active: activeVariants.length,
      archived: archivedVariants.length,
      byStatus: variantStatusCounts,
      activeByStatus: activeVariantStatusCounts,
      activeEffectiveByStatus: activeEffectiveStatusCounts,
    },
  },
  summary: {
    entries: entries.length,
    visual: entries.filter((item) => item.kind === "visual").length,
    video: entries.filter((item) => item.kind === "video").length,
    audio: entries.filter((item) => item.kind === "audio").length,
    subtitle: entries.filter((item) => item.kind === "subtitle").length,
    script: entries.filter((item) => item.kind === "script").length,
    engineVariants: activeVariants.length,
    activeEngineVariants: activeVariants.length,
    archivedEngineVariants: archivedVariants.length,
    engineVariantsTotal: variants.length,
    engineVariantStatusCounts: activeVariantStatusCounts,
    engineEffectiveStatusCounts: activeEffectiveStatusCounts,
    archiveRegistered: archivePaths.size,
    orphanOutputs: entries.filter((item) => item.issues.includes("ORPHAN_OUTPUT")).length,
    lateOrphanOutputs: entries.filter((item) => item.issues.includes("LATE_ORPHAN_OUTPUT")).length,
    offlineAssets: offlineAssets.length,
    archivedOfflineAssets: archivedOfflineAssets.length,
    semanticCollisions: duplicateGroups.filter((item) => item.activeSemanticCollision).length,
    semanticCollisionsTotal: duplicateGroups.filter((item) => item.semanticCollision).length,
    duplicateReplicaGroups: replicaGroups.length,
    structuredQcFailed: activeQualityFailures.length,
    archivedStructuredQcFailed: archivedQualityFailures.length,
    structuredQcFailedEntries: entries.filter((item) => item.issues.includes("QC_FAILED")).length,
    non16By9Visuals: entries.filter((item) => item.issues.includes("NON_16_9_VISUAL")).length,
    coverageGapEpisodes: coverageGaps.length,
    videoTasks: tasks.length,
    hardBlocked: offlineAssets.length > 0
      || duplicateGroups.some((item) => item.activeSemanticCollision)
      || coverageGaps.length > 0
      || activeQualityFailures.length > 0
      || entries.some((item) => item.issues.includes("NON_16_9_VISUAL"))
      || entries.some((item) => item.issues.includes("LATE_ORPHAN_OUTPUT"))
      || entries.some((item) => item.issues.includes("MEDIA_UNDECODABLE")),
  },
  entries,
  offlineAssets,
  archivedOfflineAssets,
  duplicateGroups,
  replicaGroups,
  qualityControl: {
    validationLogs: validationResults.total,
    matchedVariants: validationResults.byVariantId.size,
    activeFailures: activeQualityFailures.length,
    archivedFailures: archivedQualityFailures.length,
    results: qualityResults,
    unmatched: validationResults.unmatched,
  },
  generationAttempts: {
    logs: generationAttempts.total,
    matchedTargets: generationAttempts.byTargetPath.size,
  },
  coverageGaps,
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ outputPath, summary: manifest.summary }, null, 2)}\n`);
