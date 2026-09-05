import { isAbsolute, resolve } from "node:path";

// Draft source ranges are serialized in integer microseconds. "Join only" means
// exactly 0 -> media EOF; a frame-sized tolerance would silently allow trimming.
const SOURCE_RANGE_TOLERANCE_SEC = 0.000001;
const TIMELINE_TOLERANCE_SEC = 0.000001;

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function near(left, right, tolerance) {
  return Math.abs(Number(left) - Number(right)) <= tolerance;
}

function positiveSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonnegativeSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function validateFullClipManifest(manifest) {
  const issues = [];
  if (!manifest || typeof manifest !== "object") return ["写入清单不是对象"];
  if (manifest.schemaVersion !== "dramaflow-rough-cut/v7") {
    issues.push("自动草稿写入只接受 dramaflow-rough-cut/v7 内容绑定清单");
  }
  const episodeNumber = positiveSafeInteger(manifest.episodeNumber) ? manifest.episodeNumber : null;
  if (episodeNumber === null) issues.push("v7 自动草稿必须且只能绑定一个正整数 episodeNumber");
  const requiredDraftPrefix = episodeNumber === null ? null : `EP${String(episodeNumber).padStart(3, "0")}`;
  if (!requiredDraftPrefix || !new RegExp(`^${requiredDraftPrefix}(?:$|[_\\-\\s])`, "iu")
    .test(String(manifest.draftName ?? ""))) {
    issues.push(`草稿名称必须以 ${requiredDraftPrefix ?? "对应 EPxxx"} 开头并对应本集`);
  }
  if (/^EP\d{3}-\d{3}(?:$|[_\-\s])/iu.test(String(manifest.draftName ?? ""))) {
    issues.push("自动草稿名称不得编码多集范围");
  }
  if (manifest.assemblyMode !== "concat_full_clips") {
    issues.push("assemblyMode 必须为 concat_full_clips");
  }
  const items = Array.isArray(manifest.items) ? manifest.items : [];
  const exactEofManifest = true;
  const contentBoundManifest = true;
  if (!items.length) issues.push("完整拼接清单没有视频片段");
  let expectedTimelineStartSec = 0;
  let priorShotNumber = 0;
  const approvedSourcePaths = new Set();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] ?? {};
    const label = `片段 ${index + 1}`;
    const sourcePath = String(item.sourcePath ?? "").trim();
    const sourceDurationSec = finitePositive(item.sourceDurationSec);
    const sourceDurationUs = item.sourceDurationUs;
    if (episodeNumber !== null && item.episodeNumber !== episodeNumber) {
      issues.push(`${label}集号不等于清单 episodeNumber`);
    }
    if (!positiveSafeInteger(item.shotNumber) || item.shotNumber <= priorShotNumber) {
      issues.push(`${label} Shot 必须为正整数、唯一且严格递增`);
    } else {
      priorShotNumber = item.shotNumber;
    }
    if (!sourcePath || !isAbsolute(sourcePath)) issues.push(`${label}必须使用批准素材绝对路径`);
    const canonicalSourcePath = sourcePath && isAbsolute(sourcePath) ? resolve(sourcePath) : sourcePath;
    if (approvedSourcePaths.has(canonicalSourcePath)) issues.push(`${label}重复使用同一批准素材`);
    else if (canonicalSourcePath) approvedSourcePaths.add(canonicalSourcePath);
    if (sourceDurationSec === null) issues.push(`${label}缺少有效源媒体时长`);
    if (exactEofManifest && !positiveSafeInteger(sourceDurationUs)) {
      issues.push(`${label}缺少正安全整数 sourceDurationUs`);
    }
    if (contentBoundManifest && !/^[a-f0-9]{64}$/u.test(String(item.sourceChecksum ?? ""))) {
      issues.push(`${label}缺少素材阶段冻结的 lowercase SHA-256 sourceChecksum`);
    }
    if (exactEofManifest && positiveSafeInteger(sourceDurationUs) &&
      Math.round(Number(item.sourceDurationSec) * 1_000_000) !== sourceDurationUs) {
      issues.push(`${label}sourceDurationSec 未精确编码 sourceDurationUs`);
    }
    if (!near(item.keepStartSec, 0, SOURCE_RANGE_TOLERANCE_SEC)) issues.push(`${label}发生裁头`);
    if (sourceDurationSec !== null && !near(item.keepEndSec, sourceDurationSec, SOURCE_RANGE_TOLERANCE_SEC)) {
      issues.push(`${label}发生裁尾或越过媒体末尾`);
    }
    if (!near(item.speed, 1, 0.000001)) issues.push(`${label}速度不是 1×`);
    const editSegments = Array.isArray(item.editSegments) ? item.editSegments : [];
    if (editSegments.length !== 1) {
      issues.push(`${label}必须且只能生成一个完整时间线片段`);
    } else {
      const segment = editSegments[0] ?? {};
      if (exactEofManifest && (!nonnegativeSafeInteger(segment.sourceStartUs) || segment.sourceStartUs !== 0)) {
        issues.push(`${label}子片段缺少精确 sourceStartUs=0`);
      }
      if (exactEofManifest && (!positiveSafeInteger(segment.sourceEndUs) ||
        segment.sourceEndUs !== sourceDurationUs)) {
        issues.push(`${label}子片段 sourceEndUs 不等于 sourceDurationUs`);
      }
      if (exactEofManifest && nonnegativeSafeInteger(segment.sourceStartUs) &&
        Math.round(Number(segment.sourceStartSec) * 1_000_000) !== segment.sourceStartUs) {
        issues.push(`${label}子片段 sourceStartSec 未精确编码 sourceStartUs`);
      }
      if (exactEofManifest && positiveSafeInteger(segment.sourceEndUs) &&
        Math.round(Number(segment.sourceEndSec) * 1_000_000) !== segment.sourceEndUs) {
        issues.push(`${label}子片段 sourceEndSec 未精确编码 sourceEndUs`);
      }
      if (!near(segment.sourceStartSec, 0, SOURCE_RANGE_TOLERANCE_SEC)) issues.push(`${label}子片段发生裁头`);
      if (sourceDurationSec !== null && !near(segment.sourceEndSec, sourceDurationSec, SOURCE_RANGE_TOLERANCE_SEC)) {
        issues.push(`${label}子片段发生裁尾或越过媒体末尾`);
      }
      if (!near(segment.speed, 1, 0.000001)) issues.push(`${label}子片段速度不是 1×`);
      if (segment.mirrorHorizontal === true || segment.mirrorVertical === true) {
        issues.push(`${label}子片段发生镜像`);
      }
    }
    if (item.timelineStartSec !== undefined || item.timelineEndSec !== undefined) {
      if (!near(item.timelineStartSec, expectedTimelineStartSec, TIMELINE_TOLERANCE_SEC)) {
        issues.push(`${label}没有按清单顺序首尾连续拼接`);
      }
      if (sourceDurationSec !== null && !near(item.timelineEndSec,
        expectedTimelineStartSec + sourceDurationSec, TIMELINE_TOLERANCE_SEC)) {
        issues.push(`${label}时间线结束点不等于完整源片段结束点`);
      }
    }
    expectedTimelineStartSec += sourceDurationSec ?? 0;
  }
  return [...new Set(issues)];
}

export function assertFullClipManifest(manifest) {
  const issues = validateFullClipManifest(manifest);
  if (issues.length) throw new Error(`完整片段纯拼接清单无效：${issues.join("；")}`);
  return {
    items: manifest.items,
    orderedVideoPaths: manifest.items.map((item) => resolve(item.sourcePath)),
    durationSec: manifest.items.reduce((sum, item) => sum +
      Number(item.sourceDurationUs) / 1_000_000, 0),
  };
}
