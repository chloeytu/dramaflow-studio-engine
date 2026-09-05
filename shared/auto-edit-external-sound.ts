import {
  normalizeAutoEditRightsExpiry,
  type AutoEditLibraryLicenseScope,
  type AutoEditRightsTerm,
} from "./auto-edit-rights.js";

export const AUTO_EDIT_EXTERNAL_SOUND_KINDS = ["audio", "music", "sfx"] as const;
export const AUTO_EDIT_EXTERNAL_SOUND_RIGHTS_STATUSES = [
  "owned", "licensed", "platform_library", "generated", "unknown",
] as const;

export type AutoEditExternalSoundKind = (typeof AUTO_EDIT_EXTERNAL_SOUND_KINDS)[number];
export type AutoEditExternalSoundRightsStatus =
  (typeof AUTO_EDIT_EXTERNAL_SOUND_RIGHTS_STATUSES)[number];

export interface AutoEditExternalSoundDraft {
  id: string;
  kind: AutoEditExternalSoundKind;
  path: string;
  timelineStartSec: string;
  timelineEndSec: string;
  volume: string;
  fadeInSec: string;
  fadeOutSec: string;
  rightsStatus: AutoEditExternalSoundRightsStatus;
  rightsTerm: AutoEditRightsTerm;
  rightsOwner: string;
  rightsEvidencePath: string;
  rightsExpiresAt: string;
  rightsLibraryAssetId: string;
  rightsLibraryAssetName: string;
  rightsLibraryLicenseScope: AutoEditLibraryLicenseScope;
  rightsLibraryCapturedAt: string;
  rightsLibraryCommercialUseMarked: boolean;
  rightsLibraryAvailable: boolean;
}

export interface AutoEditSerializedExternalSoundAsset {
  path: string;
  kind: AutoEditExternalSoundKind;
  label: string;
  episodeNumber: number;
  timelineStartSec: number;
  timelineEndSec: number | null;
  volume: number;
  fadeInSec: number;
  fadeOutSec: number;
  rightsStatus: AutoEditExternalSoundRightsStatus;
  rightsTerm: AutoEditRightsTerm;
  rightsExpiresAt: string | null;
  rightsOwner: string | null;
  rightsEvidencePath: string | null;
  rightsAllowedPlatforms: string[];
  rightsLibraryProvider: "jianying" | null;
  rightsLibraryAssetId: string | null;
  rightsLibraryAssetName: string | null;
  rightsLibraryCommercialUseMarked: boolean;
  rightsLibraryLicenseScope: AutoEditLibraryLicenseScope | null;
  rightsLibraryCapturedAt: string | null;
  rightsLibraryTerritory: "CN_mainland" | null;
  rightsLibraryAvailable: boolean | null;
}

const KIND_LABELS: Record<AutoEditExternalSoundKind, string> = {
  audio: "配音",
  music: "音乐",
  sfx: "音效",
};

const KIND_DEFAULTS: Record<AutoEditExternalSoundKind,
  { volume: string; fadeInSec: string; fadeOutSec: string }> = {
  audio: { volume: "1", fadeInSec: "0", fadeOutSec: "0" },
  music: { volume: "0.18", fadeInSec: "0.35", fadeOutSec: "0.35" },
  sfx: { volume: "0.8", fadeInSec: "0", fadeOutSec: "0" },
};

export function createAutoEditExternalSoundDraft(
  kind: AutoEditExternalSoundKind,
  id: string,
): AutoEditExternalSoundDraft {
  return {
    id,
    kind,
    path: "",
    timelineStartSec: "0",
    timelineEndSec: "",
    ...KIND_DEFAULTS[kind],
    rightsStatus: "unknown",
    rightsTerm: "unknown",
    rightsOwner: "",
    rightsEvidencePath: "",
    rightsExpiresAt: "",
    rightsLibraryAssetId: "",
    rightsLibraryAssetName: "",
    rightsLibraryLicenseScope: "jianying_douyin",
    rightsLibraryCapturedAt: "",
    rightsLibraryCommercialUseMarked: false,
    rightsLibraryAvailable: false,
  };
}

function parseSoundNumber(value: string, label: string, options: { nullable: true; max: number }): number | null;
function parseSoundNumber(value: string, label: string, options: { nullable?: false; max: number }): number;
function parseSoundNumber(value: string, label: string, options: { nullable?: boolean; max: number }) {
  const trimmed = value.trim();
  if (!trimmed && options.nullable) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > options.max) {
    throw new Error(`${label}必须是 0–${options.max} 之间的数字`);
  }
  return parsed;
}

function draftHasConfigurationIntent(asset: AutoEditExternalSoundDraft) {
  const defaults = KIND_DEFAULTS[asset.kind];
  return (asset.timelineStartSec.trim() !== "" && asset.timelineStartSec.trim() !== "0") ||
    Boolean(asset.timelineEndSec.trim()) || asset.volume.trim() !== defaults.volume ||
    asset.fadeInSec.trim() !== defaults.fadeInSec || asset.fadeOutSec.trim() !== defaults.fadeOutSec ||
    asset.rightsStatus !== "unknown" || Boolean(asset.rightsOwner.trim()) ||
    Boolean(asset.rightsEvidencePath.trim()) || asset.rightsTerm !== "unknown" ||
    Boolean(asset.rightsExpiresAt.trim()) || Boolean(asset.rightsLibraryAssetId.trim()) ||
    Boolean(asset.rightsLibraryAssetName.trim()) || Boolean(asset.rightsLibraryCapturedAt.trim()) ||
    asset.rightsLibraryCommercialUseMarked || asset.rightsLibraryAvailable;
}

export function serializeAutoEditExternalSoundDrafts(input: {
  drafts: AutoEditExternalSoundDraft[];
  episodeNumber: number;
  publishPlatform: string;
}): AutoEditSerializedExternalSoundAsset[] {
  if (!Number.isInteger(input.episodeNumber) || input.episodeNumber <= 0) {
    throw new Error("外部声音必须绑定一个正整数集数");
  }
  const missingPath = input.drafts.find((asset) => !asset.path.trim() && draftHasConfigurationIntent(asset));
  if (missingPath) {
    const label = KIND_LABELS[missingPath.kind];
    if (missingPath.rightsStatus === "platform_library") {
      throw new Error(`${label}只有剪映曲库身份、没有可读取的实际音频路径；请先在剪映人工选曲，当前只读 MCP 不能伪装自动插入`);
    }
    throw new Error(`${label}已填写时间或权利信息，但缺少可读取的实际音频路径`);
  }

  const indexes: Record<AutoEditExternalSoundKind, number> = { audio: 0, music: 0, sfx: 0 };
  return input.drafts.filter((asset) => asset.path.trim()).map((asset) => {
    indexes[asset.kind] += 1;
    const label = `${KIND_LABELS[asset.kind]} ${indexes[asset.kind]}`;
    const timelineStartSec = parseSoundNumber(asset.timelineStartSec, `${label}开始秒`, { max: 3600 });
    const timelineEndSec = parseSoundNumber(asset.timelineEndSec, `${label}结束秒`,
      { nullable: true, max: 3600 });
    if (timelineEndSec !== null && (timelineEndSec <= 0 || timelineEndSec <= timelineStartSec)) {
      throw new Error(`${label}的结束秒必须大于开始秒`);
    }
    const platformLibrary = asset.rightsStatus === "platform_library";
    if (platformLibrary && asset.kind === "audio") {
      throw new Error(`${label}不能声明为剪映音乐/音效曲库素材；配音必须提供独立授权`);
    }
    const rightsTerm = platformLibrary ? "platform_current" : asset.rightsTerm;
    const rawLibraryCapturedAt = asset.rightsLibraryCapturedAt.trim();
    const parsedLibraryCapturedAt = rawLibraryCapturedAt ? new Date(rawLibraryCapturedAt) : null;
    if (parsedLibraryCapturedAt && !Number.isFinite(parsedLibraryCapturedAt.getTime())) {
      throw new Error(`${label}的剪映曲库取证时间格式无效`);
    }
    return {
      path: asset.path.trim(),
      kind: asset.kind,
      label,
      episodeNumber: input.episodeNumber,
      timelineStartSec,
      timelineEndSec,
      volume: parseSoundNumber(asset.volume, `${label}音量`, { max: 2 }),
      fadeInSec: parseSoundNumber(asset.fadeInSec, `${label}淡入`, { max: 30 }),
      fadeOutSec: parseSoundNumber(asset.fadeOutSec, `${label}淡出`, { max: 30 }),
      rightsStatus: asset.rightsStatus,
      rightsTerm,
      rightsExpiresAt: normalizeAutoEditRightsExpiry(rightsTerm, asset.rightsExpiresAt),
      rightsOwner: asset.rightsOwner.trim() || (platformLibrary ? "剪映素材库" : null),
      rightsEvidencePath: asset.rightsEvidencePath.trim() || null,
      rightsAllowedPlatforms: platformLibrary && asset.rightsLibraryLicenseScope === "jianying_douyin"
        ? ["douyin"] : [input.publishPlatform],
      rightsLibraryProvider: platformLibrary ? "jianying" : null,
      rightsLibraryAssetId: platformLibrary ? asset.rightsLibraryAssetId.trim() || null : null,
      rightsLibraryAssetName: platformLibrary ? asset.rightsLibraryAssetName.trim() || null : null,
      rightsLibraryCommercialUseMarked: platformLibrary && asset.rightsLibraryCommercialUseMarked,
      rightsLibraryLicenseScope: platformLibrary ? asset.rightsLibraryLicenseScope : null,
      rightsLibraryCapturedAt: platformLibrary && parsedLibraryCapturedAt
        ? parsedLibraryCapturedAt.toISOString() : null,
      rightsLibraryTerritory: platformLibrary ? "CN_mainland" : null,
      rightsLibraryAvailable: platformLibrary ? asset.rightsLibraryAvailable : null,
    };
  });
}

export function firstAutoEditExternalSoundPath(
  assets: AutoEditSerializedExternalSoundAsset[],
  kind: AutoEditExternalSoundKind,
) {
  return assets.find((asset) => asset.kind === kind)?.path ?? null;
}
