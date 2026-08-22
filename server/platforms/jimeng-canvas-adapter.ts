import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import type { Locator, Page } from "playwright-core";
import {
  JIMENG_PROMPT_PREFIX,
  JIMENG_SEEDANCE25_FIXED_REFERENCE,
  type Asset,
  type GenerationTask,
  type JimengAccountId,
  type PlatformAssetRegistryStatus,
  type PlatformSession,
  type SubmissionAuditCheck,
} from "../../shared/types.js";
import { APP_DATA_DIR } from "../config.js";
import { DramaDatabase } from "../database.js";
import { auditTaskPackage } from "../submission-audit.js";
import { BrowserManager } from "./browser.js";
import type {
  PlatformAdapter,
  PollResult,
  SubmitResult,
} from "./types.js";
import { PlatformError } from "./types.js";
import { resolveJimengFixedReferencePath } from "./jimeng-fixed-reference.js";

const HOME_URL = "https://jimeng.jianying.com/";
const PENDING_TEXT =
  /视频正在生成中|视频生成中|正在生成视频|等待生成|等待中|排队(?:加速)?中|处理中|生成中|造梦中/;
const VIDEO_CARD_SELECTOR = [
  '[data-node-type*="video" i]',
  '[data-testid*="video-card" i]',
  '[data-type*="video" i][data-status]',
  '[class*="video"][class*="card"]',
  '[class*="video"][class*="placeholder"]',
  '[class*="video"][class*="generat"]',
].join(",");
const CANVAS_NODE_SELECTOR = [
  "[data-node-id]",
  "[data-node-type]",
  '[class*="canvas"][class*="node"]',
  '[class*="node"][class*="wrapper"]',
].join(",");

interface TaskMarker {
  submittedAt: number;
  cardSelector: string | null;
  cardIndex: number;
}

interface PreparedJimengComposer {
  page: Page;
  prompt: Locator;
  document: JimengPromptDocument;
  labels: string[];
  html: string;
  placements: Array<{
    name: string;
    kind: JimengMention["kind"];
    heading: string | null;
    semanticMatched: boolean;
  }>;
  preferences: { passed: boolean; message: string };
  assetSync: JimengAssetSyncEntry[];
  storyboardAttached: boolean;
  fixedVideoAttached: boolean;
  profile: JimengGenerationProfile;
}

export const STORYBOARD_REFERENCE_LABEL = "故事分镜参考图：";
export const CHARACTER_STAGING_REFERENCE_LABEL = "角色站位参考图：";
export const WHITE_MODEL_REFERENCE_LABEL = "白膜故事板：";
export const LINE_ART_REFERENCE_LABEL = "线稿故事板：";
const MENTION_PLACEHOLDER_PREFIX = "[[JIMENG_ASSET:";

export interface JimengMention {
  assetId: string;
  entityName: string;
  characterLookId?: string | null;
  assetName: string;
  kind: Asset["kind"];
  referenceMode: "audio_subject" | "image";
  path: string;
  placeholder: string;
  checksum?: string;
  allowUpload?: boolean;
  remoteOnly?: boolean;
}

export interface JimengPromptDocument {
  text: string;
  mentions: JimengMention[];
  omittedReferences: Array<{
    entityName: string;
    kind: Asset["kind"];
  }>;
  storyboard: {
    assetId: string;
    entityName: string;
    path: string;
  } | null;
}

const JIMENG_VISUAL_REFERENCE_LIMIT = 9;
const JIMENG_SEEDANCE25_REFERENCE_LIMIT = 50;
export type JimengGenerationProfile =
  | "agent_2_0_15s"
  | "video_2_5_30s";

export function jimengGenerationProfile(
  task: Pick<GenerationTask, "params">,
): JimengGenerationProfile {
  return task.params.workflow === "video_2_5_30s" ||
    /seedance\s*2\.5/i.test(task.params.model ?? "") ||
    task.params.duration === 30
    ? "video_2_5_30s"
    : "agent_2_0_15s";
}

export function buildJimengTaskPrompt(
  prompt: string,
  profile: JimengGenerationProfile,
) {
  if (profile === "video_2_5_30s") {
    return prompt
      .trim()
      .replace(
        /故事分镜参考图：/g,
        CHARACTER_STAGING_REFERENCE_LABEL,
      );
  }
  return buildJimengPrompt(prompt);
}

export function jimengVisualReferenceLabel(
  profile: JimengGenerationProfile,
) {
  return profile === "video_2_5_30s"
    ? CHARACTER_STAGING_REFERENCE_LABEL
    : STORYBOARD_REFERENCE_LABEL;
}

function referenceNameVariants(entityName: string) {
  const variants = new Set([entityName]);
  const withoutMaterialPrefix = entityName.replace(
    /^(藤编|竹编|木制|金属|塑料|皮质)/u,
    "",
  );
  if ([...withoutMaterialPrefix].length >= 2) {
    variants.add(withoutMaterialPrefix);
  }
  return [...variants];
}

function referenceOccurrenceCount(text: string, entityName: string) {
  return Math.max(
    ...referenceNameVariants(entityName).map(
      (variant) => text.split(variant).length - 1,
    ),
  );
}

function deterministicTieBreak(seed: string, entityName: string) {
  return createHash("sha256")
    .update(`${seed}:${entityName}`)
    .digest("hex");
}

export interface JimengAssetSyncEntry {
  assetName: string;
  entityName: string;
  kind: Asset["kind"];
  action: "reused" | "uploaded";
}

function trimAssetName(value: string, suffix = "") {
  const limit = Math.max(1, 20 - [...suffix].length);
  return `${[...value].slice(0, limit).join("")}${suffix}`;
}

export function jimengAssetLibraryBaseName(
  entityName: string,
  kind: Asset["kind"],
  referenceMode: JimengMention["referenceMode"],
) {
  const normalized = entityName
    .trim()
    .replace(/[\\/:*?"<>|#@]+/g, "·")
    .replace(/\s+/g, "");
  const suffix =
    kind === "character" && referenceMode === "image"
      ? "_图片"
      : "";
  return trimAssetName(normalized || "未命名资产", suffix);
}

export function jimengVersionedAssetName(
  baseName: string,
  version: number,
) {
  if (version <= 1) return trimAssetName(baseName);
  const suffix = `_v${String(version).padStart(2, "0")}`;
  return trimAssetName(baseName, suffix);
}

export function insertStoryboardReferenceLabel(
  prompt: string,
  label = STORYBOARD_REFERENCE_LABEL,
) {
  const normalized = prompt.trim();
  if (normalized.includes(label)) return normalized;
  const positionSection =
    /(【人物位置】\s*[\s\S]*?)(?=\n【[^】]+】|$)/.exec(normalized);
  if (!positionSection || positionSection.index == null) {
    return `${normalized}\n\n${label}`;
  }
  const end = positionSection.index + positionSection[1].length;
  return (
    normalized.slice(0, end).trimEnd() +
    `\n${label}\n` +
    normalized.slice(end).trimStart()
  );
}

export function buildJimengPrompt(prompt: string) {
  const normalized = insertStoryboardReferenceLabel(prompt);
  return normalized.startsWith(JIMENG_PROMPT_PREFIX)
    ? normalized
    : `${JIMENG_PROMPT_PREFIX}\n${normalized}`;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function withoutLiteralMentions(
  prompt: string,
  mentions: JimengMention[],
) {
  let normalized = prompt;
  for (const mention of mentions) {
    if (mention.kind === "primary") {
      normalized = normalized.replace(
        new RegExp(
          `((?:故事分镜|角色站位)参考图：\\s*)@[^\\s、，,]+`,
        ),
        "$1",
      );
      continue;
    }
    normalized = normalized.replace(
      new RegExp(
        `${escapeRegExp(mention.entityName)}\\s+@[^\\s、，,]+`,
        "g",
      ),
      mention.entityName,
    );
  }
  return normalized.replace(/@(?=[\p{L}\p{N}_])/gu, "");
}

function sectionText(prompt: string, heading: string) {
  const match = new RegExp(
    `【${escapeRegExp(heading)}】\\s*([\\s\\S]*?)(?=\\n【[^】]+】|$)`,
  ).exec(prompt);
  return match?.[1]?.trim() ?? "";
}

function characterOrderFromPrompt(
  prompt: string,
  characterNames: string[],
) {
  const cast = sectionText(prompt, "出场人物");
  return [...characterNames].sort((left, right) => {
    const leftPosition = cast.indexOf(left);
    const rightPosition = cast.indexOf(right);
    if (leftPosition < 0 && rightPosition < 0) return 0;
    if (leftPosition < 0) return 1;
    if (rightPosition < 0) return -1;
    return leftPosition - rightPosition;
  });
}

function characterHasDialogue(prompt: string, name: string) {
  const escaped = escapeRegExp(name);
  return (
    new RegExp(`(?:^|\\n)\\s*${escaped}\\s*[：:]`, "m").test(prompt) ||
    new RegExp(`对白\\s*[：:]\\s*${escaped}\\s*[：:]`).test(prompt)
  );
}

/**
 * 即梦人物主体会占用音频位，单个 shot 最多 3 个。
 * 三人及以下保留全部人物主体；超过三人时只保留有台词者，并以
 * 【出场人物】的顺序作为“男女主 → 重要配角 → 其他角色”的优先级。
 */
export function selectJimengAudioCharacters(
  prompt: string,
  characterNames: string[],
  maximum = 3,
) {
  const ordered = characterOrderFromPrompt(prompt, characterNames);
  if (ordered.length <= maximum) return ordered;
  return ordered
    .filter((name) => characterHasDialogue(prompt, name))
    .slice(0, maximum);
}

function replaceFirstInSection(
  prompt: string,
  start: RegExp,
  end: RegExp,
  value: string,
  replacement: string,
  exactEntityToken = false,
) {
  const startMatch = start.exec(prompt);
  if (!startMatch || startMatch.index == null) return null;
  const sectionStart = startMatch.index;
  const afterStart = sectionStart + startMatch[0].length;
  const endMatch = end.exec(prompt.slice(afterStart));
  const sectionEnd =
    endMatch?.index == null ? prompt.length : afterStart + endMatch.index;
  const section = prompt.slice(sectionStart, sectionEnd);
  const valuePattern = exactEntityToken
    ? new RegExp(
        `(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}(?![\\p{L}\\p{N}_])`,
        "u",
      )
    : new RegExp(escapeRegExp(value));
  if (!valuePattern.test(section)) return null;
  return (
    prompt.slice(0, sectionStart) +
    section.replace(valuePattern, replacement) +
    prompt.slice(sectionEnd)
  );
}

function placeSceneReference(
  prompt: string,
  entityName: string,
  replacement: string,
) {
  const sceneHeading = /【场景描述】/.exec(prompt);
  const castHeading = /【出场人物】/.exec(prompt);
  const baseName = entityName
    .replace(
      /[·._\-\s]*(?:正面|反面|背面|左侧|右侧|侧面|近景|远景|全景)$/u,
      "",
    )
    .trim();
  const sceneArea =
    sceneHeading?.index != null && castHeading?.index != null
      ? prompt.slice(
          sceneHeading.index + sceneHeading[0].length,
          castHeading.index,
        )
      : "";
  const shotHeading =
    sceneHeading?.index == null ? "" : prompt.slice(0, sceneHeading.index);
  const hasSceneIdentity =
    sceneArea.includes(entityName) ||
    shotHeading.includes(entityName) ||
    Boolean(
      baseName &&
        (sceneArea.includes(baseName) || shotHeading.includes(baseName)),
    );
  if (
    !sceneHeading ||
    sceneHeading.index == null ||
    !castHeading ||
    castHeading.index == null ||
    castHeading.index <= sceneHeading.index ||
    !hasSceneIdentity
  ) {
    return null;
  }

  // Keep exact scene names inline when possible. Once another camera-view
  // asset has already been inserted, do not replace a shorter base name
  // inside that asset label (for example replacing "湾鳄海岸坡口" inside
  // "湾鳄海岸坡口·反面"). Put every additional view at the beginning of
  // 【场景描述】 instead, where the semantic binding remains unambiguous.
  if (!sceneArea.includes(MENTION_PLACEHOLDER_PREFIX)) {
    const replaced = replaceFirstInSection(
      prompt,
      /【场景描述】/,
      /【出场人物】/,
      entityName,
      replacement,
    );
    if (replaced) return replaced;
  }
  const insertion = sceneHeading.index + sceneHeading[0].length;
  return (
    prompt.slice(0, insertion) +
    `\n${replacement}。` +
    prompt.slice(insertion)
  );
}

export function buildJimengPromptDocument(
  prompt: string,
  assets: Asset[],
  omittedReferenceNames: string[] = [],
  surroundingPrompts: string[] = [],
  stableSeed = "",
  options: {
    profile?: JimengGenerationProfile;
    fixedReferenceAssetName?: string;
  } = {},
): JimengPromptDocument {
  const profile = options.profile ?? "agent_2_0_15s";
  const visualReferenceLabel = jimengVisualReferenceLabel(profile);
  const referenceLimit =
    profile === "video_2_5_30s"
      ? JIMENG_SEEDANCE25_REFERENCE_LIMIT
      : JIMENG_VISUAL_REFERENCE_LIMIT;
  const usable = assets.filter(
    (asset): asset is Asset & { entityName: string } =>
      Boolean(asset.entityName?.trim()) && existsSync(asset.path),
  );
  const primary = usable.find((asset) => asset.kind === "primary") ?? null;
  const characterNames = usable
    .filter((asset) => asset.kind === "character")
    .map((asset) => asset.entityName.trim());
  const audioCharacters = new Set(
    profile === "video_2_5_30s"
      ? characterNames
      : selectJimengAudioCharacters(prompt, characterNames),
  );
  const reusable = usable.filter((asset) => asset.kind !== "primary");
  const mandatory = reusable.filter(
    (asset) => asset.kind === "character" || asset.kind === "animal" || asset.kind === "scene",
  );
  const storyboardReferenceCount = primary ? 1 : 0;
  const fixedReferenceCount = profile === "video_2_5_30s" ? 1 : 0;
  if (
    mandatory.length + storyboardReferenceCount + fixedReferenceCount >
    referenceLimit
  ) {
    throw new PlatformError(
      "PARAMETER",
      `本 shot 的人物、场景和八宫格共 ${
        mandatory.length + storyboardReferenceCount + fixedReferenceCount
      } 张，已超过即梦 ${referenceLimit} 张视觉参考图上限`,
    );
  }
  const explicitOmittedSet = new Set(
    profile === "video_2_5_30s"
      ? []
      : omittedReferenceNames.map((name) => name.trim()).filter(Boolean),
  );
  const invalidOmissions = reusable.filter(
    (asset) =>
      explicitOmittedSet.has(asset.entityName.trim()) &&
      asset.kind !== "prop",
  );
  if (invalidOmissions.length) {
    throw new PlatformError(
      "PARAMETER",
      `人物和场景不可省略参考图：${invalidOmissions
        .map((asset) => asset.entityName)
        .join("、")}`,
    );
  }
  const requiredOmissions =
    profile === "video_2_5_30s"
      ? 0
      : Math.max(
          0,
          reusable.length + storyboardReferenceCount + fixedReferenceCount - referenceLimit,
        );
  const omittedSet = new Set(explicitOmittedSet);
  if (omittedSet.size < requiredOmissions) {
    const props = reusable
      .filter(
        (asset) =>
          asset.kind === "prop" &&
          !omittedSet.has(asset.entityName.trim()),
      )
      .map((asset) => {
        const entityName = asset.entityName.trim();
        return {
          entityName,
          currentCount: referenceOccurrenceCount(prompt, entityName),
          continuityCount: surroundingPrompts.filter(
            (context) =>
              referenceOccurrenceCount(context, entityName) > 0,
          ).length,
          tie: deterministicTieBreak(stableSeed, entityName),
        };
      });
    const absentFromSurrounding = props
      .filter((item) => item.continuityCount === 0)
      .sort(
        (left, right) =>
          left.currentCount - right.currentCount ||
          right.tie.localeCompare(left.tie),
      );
    const continued = props
      .filter((item) => item.continuityCount > 0)
      .sort(
        (left, right) =>
          left.currentCount - right.currentCount ||
          right.tie.localeCompare(left.tie),
      );
    for (const candidate of [
      ...absentFromSurrounding,
      ...continued,
    ]) {
      if (omittedSet.size >= requiredOmissions) break;
      omittedSet.add(candidate.entityName);
    }
  }
  const selectedReusable = reusable.filter(
    (asset) => !omittedSet.has(asset.entityName.trim()),
  );
  const omittedReferences = reusable
    .filter(
      (asset) =>
        asset.kind === "prop" && omittedSet.has(asset.entityName.trim()),
    )
    .map((asset) => ({
      entityName: asset.entityName.trim(),
      kind: asset.kind,
    }));
  if (
    selectedReusable.length + storyboardReferenceCount + fixedReferenceCount >
    referenceLimit
  ) {
    throw new PlatformError(
      "PARAMETER",
      `本 shot 需要 ${
        selectedReusable.length + storyboardReferenceCount + fixedReferenceCount
      } 张视觉参考图，超过即梦 ${referenceLimit} 张上限，且没有足够的道具参考图可省略`,
    );
  }

  const mentions: JimengMention[] = selectedReusable
    .filter((asset) => asset.kind !== "primary")
    .map((asset) => {
    const entityName = asset.entityName.trim();
    const referenceMode =
      asset.kind === "character" && audioCharacters.has(entityName)
        ? "audio_subject"
        : "image";
    return {
      assetId: asset.id,
      entityName,
      characterLookId: asset.characterLookId,
      assetName: asset.assetName?.trim() || entityName,
      kind: asset.kind,
      referenceMode,
      path: asset.path,
      placeholder: `${MENTION_PLACEHOLDER_PREFIX}${asset.id}]]`,
    } satisfies JimengMention;
  });
  const duplicateReferenceName = mentions.find(
    (mention, index) =>
      mentions.findIndex(
        (candidate) => candidate.assetName === mention.assetName,
      ) !== index,
  );
  if (duplicateReferenceName) {
    throw new PlatformError(
      "PARAMETER",
      `即梦参考素材名称重复：“${duplicateReferenceName.assetName}”，请先修改文件名`,
    );
  }
  const primaryMention = primary
    ? ({
        assetId: primary.id,
        entityName: primary.entityName.trim(),
        assetName: primary.entityName.trim(),
        kind: primary.kind,
        referenceMode: "image",
        path: primary.path,
        placeholder: `${MENTION_PLACEHOLDER_PREFIX}${primary.id}]]`,
      } satisfies JimengMention)
    : null;
  let text = buildJimengTaskPrompt(
    withoutLiteralMentions(
      prompt,
      primaryMention ? [...mentions, primaryMention] : mentions,
    ),
    profile,
  );

  if (profile === "video_2_5_30s") {
    const fixedReferenceAssetName =
      options.fixedReferenceAssetName?.trim() ||
      JIMENG_SEEDANCE25_FIXED_REFERENCE;
    const fixedReference: JimengMention = {
      assetId: "jimeng-seedance25-fixed-reference",
      entityName: fixedReferenceAssetName,
      assetName: fixedReferenceAssetName,
      kind: "primary",
      referenceMode: "image",
      path: "",
      placeholder: `${MENTION_PLACEHOLDER_PREFIX}jimeng-seedance25-fixed-reference]]`,
      remoteOnly: true,
      allowUpload: false,
    };
    mentions.push(fixedReference);
    text = `${text} 固定视频参考：${fixedReference.placeholder}`.trim();
  }

  // Bind longer entity names first. A short asset name can be contained in a
  // different entity (for example “鹿肉” inside “温鹿肉汤”). Replacing the
  // short name first would split the longer label and attach both subjects to
  // the wrong semantic position.
  const placementOrder = (kind: JimengMention["kind"]) =>
    mentions
      .filter((candidate) => candidate.kind === kind)
      .sort(
        (left, right) =>
          right.entityName.length - left.entityName.length,
      );
  for (const mention of placementOrder("scene")) {
    const next = placeSceneReference(
      text,
      mention.entityName,
      `${mention.entityName} ${mention.placeholder}`,
    );
    if (!next) {
      throw new PlatformError(
        "PARAMETER",
        `“${mention.entityName}”未出现在【场景描述】中，已阻止错绑场景素材`,
      );
    }
    text = next;
  }
  for (const mention of placementOrder("character")) {
    const next = replaceFirstInSection(
      text,
      /【出场人物】/,
      /【出场道具】|【人物位置】/,
      mention.entityName,
      `${mention.entityName} ${mention.placeholder}`,
      true,
    );
    if (!next) {
      throw new PlatformError(
        "PARAMETER",
        `“${mention.entityName}”未出现在【出场人物】中，已阻止人物参考图发错`,
      );
    }
    text = next;
  }
  for (const mention of placementOrder("prop")) {
    const next = replaceFirstInSection(
      text,
      /【出场道具】/,
      /【人物位置】/,
      mention.entityName,
      `${mention.entityName} ${mention.placeholder}`,
      true,
    );
    if (!next) {
      throw new PlatformError(
        "PARAMETER",
        `“${mention.entityName}”未出现在【出场道具】中，已阻止道具参考图发错`,
      );
    }
    text = next;
  }
  // The storyboard is unique to this shot. It is uploaded directly into the
  // current composer instead of being registered as a reusable @ subject.
  // Keep only the semantic label in the prompt text.
  if (primaryMention) {
    text = text.replace(
      new RegExp(
        `${escapeRegExp(visualReferenceLabel)}\\s*${escapeRegExp(primaryMention.placeholder)}`,
      ),
      visualReferenceLabel,
    );
  }
  // Preserve the authored prompt structure exactly. References are inserted
  // beside their entity inside the existing 【场景描述】、【出场人物】和
  // 【出场道具】 sections; never move whole sections to accommodate the
  // platform's picker behavior.
  const orderedMentions = mentions
    .map((mention) => ({ mention, position: text.indexOf(mention.placeholder) }))
    .sort((left, right) => left.position - right.position);
  const missing = orderedMentions.find((item) => item.position < 0);
  if (missing) {
    throw new PlatformError(
      "PARAMETER",
      `未能为“${missing.mention.entityName}”找到正确的提示词位置`,
    );
  }
  text = text
    .replace(/\s*\r?\n+\s*/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  const flattenedMentions = mentions
    .map((mention) => ({
      mention,
      position: text.indexOf(mention.placeholder),
    }))
    .sort((left, right) => left.position - right.position);
  return {
    text,
    mentions: flattenedMentions.map((item) => item.mention),
    omittedReferences,
    storyboard: primary
      ? {
          assetId: primary.id,
          entityName: primary.entityName.trim(),
          path: primary.path,
        }
      : null,
  };
}

async function firstVisible(locators: Locator[]) {
  for (const locator of locators) {
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return null;
}

async function visibleCount(locator: Locator) {
  let count = 0;
  for (let index = 0; index < (await locator.count()); index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) count += 1;
  }
  return count;
}

async function firstInViewport(locator: Locator) {
  for (let index = 0; index < (await locator.count()); index += 1) {
    const candidate = locator.nth(index);
    const insideViewport = await candidate
      .evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.right > 0 &&
          rect.bottom > 0 &&
          rect.left < window.innerWidth &&
          rect.top < window.innerHeight
        );
      })
      .catch(() => false);
    if (insideViewport) return candidate;
  }
  return null;
}

export class JimengCanvasAdapter implements PlatformAdapter {
  readonly platform = "jimeng" as const;
  private readonly markers = new Map<string, TaskMarker>();
  private readonly auditedComposers = new Map<
    string,
    {
      prepared: PreparedJimengComposer;
      auditedAt: number;
      auditedComposerText: string;
    }
  >();

  constructor(
    private readonly browsers: BrowserManager,
    private readonly maxConcurrency: () => number,
    private readonly canvasUrl: (
      projectId?: string,
      accountId?: JimengAccountId,
    ) => string,
    private readonly database: DramaDatabase,
    private readonly profileKey: (accountId: JimengAccountId) => string = () =>
      "default",
  ) {}

  private accountId(value?: JimengAccountId): JimengAccountId {
    return value === "account2" ? "account2" : "account1";
  }

  private browserProfile(value?: JimengAccountId) {
    return this.profileKey(this.accountId(value));
  }

  private promptDocumentForTask(task: GenerationTask) {
    const wardrobeBindings = task.params.wardrobeBindings ?? [];
    const characterAssets = task.assets.filter(
      (asset) => asset.kind === "character",
    );
    const lookAwareCharacterAssets = characterAssets.filter(
      (asset) => Boolean(asset.characterLookId),
    );
    // Preserve legacy/manual tasks that have no wardrobe metadata at all, but
    // fail closed as soon as a task participates in the look-aware pipeline.
    if (
      wardrobeBindings.length ||
      lookAwareCharacterAssets.length
    ) {
      if (lookAwareCharacterAssets.length !== wardrobeBindings.length) {
        throw new PlatformError(
          "PARAMETER",
          "视频任务人物资产与已固化造型清单数量不一致",
        );
      }
      for (const asset of lookAwareCharacterAssets) {
        const binding = wardrobeBindings.find(
          (item) =>
            item.characterLookId === asset.characterLookId &&
            item.characterName === asset.entityName,
        );
        if (!binding || !existsSync(asset.path)) {
          throw new PlatformError(
            "PARAMETER",
            `“${asset.entityName ?? "未命名角色"}”没有唯一且有效的 look_id 绑定`,
          );
        }
        const checksum = createHash("sha256")
          .update(readFileSync(asset.path))
          .digest("hex");
        if (checksum !== binding.checksum || asset.path !== binding.imagePath) {
          throw new PlatformError(
            "PARAMETER",
            `“${binding.characterName} · ${binding.lookCode}”图片或校验和已变化，已阻止即梦发送`,
          );
        }
      }
    }
    const profile = jimengGenerationProfile(task);
    const surroundingPrompts = this.database
      .listStoryboardShots(task.projectId, task.episodeNumber, task.scopeId)
      .filter(
        (shot) =>
          Math.abs(shot.shotNumber - task.shotNumber) === 1,
      )
      .map((shot) => shot.sourceText);
    return buildJimengPromptDocument(
      task.prompt,
      task.assets,
      task.params.omittedReferenceNames ?? [],
      surroundingPrompts,
      `${task.episodeNumber}-${task.shotNumber}`,
      {
        profile,
        fixedReferenceAssetName:
          task.params.fixedReferenceAssetName,
      },
    );
  }

  private prepareAssetLibraryNames(
    projectId: string,
    mentions: JimengMention[],
    accountId: JimengAccountId,
  ) {
    const allRegistered = this.database.listPlatformAssets(
      projectId,
      "jimeng",
      accountId,
    );
    for (const mention of mentions) {
      if (!existsSync(mention.path)) {
        throw new PlatformError(
          "PARAMETER",
          `参考素材文件不存在：${mention.path}`,
        );
      }
      const checksum = createHash("sha256")
        .update(readFileSync(mention.path))
        .digest("hex");
      mention.checksum = checksum;
      const registered = this.database.findPlatformAsset({
        projectId,
        platform: "jimeng",
        accountId,
        kind: mention.kind,
        entityName: mention.entityName,
        characterLookId: mention.characterLookId,
        referenceMode: mention.referenceMode,
        checksum,
      });
      if (registered) {
        mention.assetName = registered.remoteName;
        // A pending registry row only means that we reserved the remote name.
        // It is not proof that Jimeng finished creating the subject. This can
        // happen when the service is interrupted between reserving the name
        // and confirming it in the @ picker, so allow that row to be repaired.
        mention.allowUpload = registered.status === "pending";
        continue;
      }

      const baseName = jimengAssetLibraryBaseName(
        mention.assetName,
        mention.kind,
        mention.referenceMode,
      );
      const versions = allRegistered.filter(
        (item) =>
          item.kind === mention.kind &&
          item.entityName === mention.entityName &&
          item.characterLookId === (mention.characterLookId ?? null) &&
          item.referenceMode === mention.referenceMode,
      );
      const names = new Set(
        allRegistered.map((item) => item.remoteName),
      );
      let version = Math.max(1, versions.length + 1);
      let remoteName = jimengVersionedAssetName(baseName, version);
      while (names.has(remoteName)) {
        version += 1;
        remoteName = jimengVersionedAssetName(baseName, version);
      }
      this.database.savePlatformAsset({
        projectId,
        platform: "jimeng",
        accountId,
        kind: mention.kind,
        entityName: mention.entityName,
        characterLookId: mention.characterLookId,
        referenceMode: mention.referenceMode,
        checksum,
        localPath: mention.path,
        remoteName,
        status: "pending",
      });
      allRegistered.push(
        this.database.findPlatformAsset({
          projectId,
          platform: "jimeng",
          accountId,
          kind: mention.kind,
          entityName: mention.entityName,
          characterLookId: mention.characterLookId,
          referenceMode: mention.referenceMode,
          checksum,
        })!,
      );
      mention.assetName = remoteName;
      mention.allowUpload = true;
    }
  }

  private markAssetLibraryStatus(
    projectId: string,
    mention: JimengMention,
    status: PlatformAssetRegistryStatus,
    accountId: JimengAccountId,
  ) {
    if (!mention.checksum) {
      throw new PlatformError(
        "PARAMETER",
        `“${mention.entityName}”没有本地图片指纹`,
      );
    }
    this.database.savePlatformAsset({
      projectId,
      platform: "jimeng",
      accountId,
      kind: mention.kind,
      entityName: mention.entityName,
      characterLookId: mention.characterLookId,
      referenceMode: mention.referenceMode,
      checksum: mention.checksum,
      localPath: mention.path,
      remoteName: mention.assetName,
      status,
    });
  }

  async openLogin(projectId?: string, accountId?: JimengAccountId) {
    const resolvedAccountId = this.accountId(accountId);
    const page = await this.browsers.page(
      this.platform,
      this.browserProfile(resolvedAccountId),
    );
    const target = this.canvasUrl(projectId, resolvedAccountId) || HOME_URL;
    if (!page.url().startsWith("https://jimeng.jianying.com/")) {
      await page.goto(target, {
        waitUntil: "commit",
        timeout: 15_000,
      });
    }
    await this.browsers.activate(page);
  }

  private async appearsLoggedOut(page: Page) {
    if (/login|passport/i.test(page.url())) return true;
    const login = page.getByText("登录", { exact: true });
    return (
      (await login.count()) > 0 &&
      (await login.first().isVisible().catch(() => false))
    );
  }

  private async installSubmissionGuard(page: Page) {
    // Keep this as a raw browser script. The dev runner instruments nested
    // functions with its private `__name` helper, which does not exist in the
    // page context and used to make every preflight fail before submission.
    await page.evaluate(`(() => {
      const guardedWindow = window;
      const state = guardedWindow.__dramaflowSubmissionGuard || {
        armed: false,
        selectingMention: false,
      };
      state.armed = false;
      state.selectingMention = false;
      guardedWindow.__dramaflowSubmissionGuard = state;
      if (guardedWindow.__dramaflowSubmissionGuardInstalled) return;
      guardedWindow.__dramaflowSubmissionGuardInstalled = true;

      const isComposerEditor = (target) =>
        target instanceof Element &&
        Boolean(
          target.closest(
            'div[contenteditable="true"][role="textbox"].tiptap.ProseMirror',
          ),
        );
      document.addEventListener(
        "keydown",
        (event) => {
          if (
            !state.armed &&
            event.key === "Enter" &&
            isComposerEditor(event.target)
          ) {
            const visibleOption = Array.from(
              document.querySelectorAll('[role="option"]'),
            ).some((option) => {
              const rect = option.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
            if (state.selectingMention && visibleOption) return;
            // Enter is otherwise never released inside the composer. Only an
            // explicitly guarded exact mention selection may use it.
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true,
      );
      document.addEventListener(
        "beforeinput",
        (event) => {
          if (
            !state.armed &&
            ["insertParagraph", "insertLineBreak"].includes(
            event.inputType,
            ) &&
            isComposerEditor(event.target)
          ) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true,
      );
      document.addEventListener(
        "submit",
        (event) => {
          const form = event.target;
          if (
            !state.armed &&
            form instanceof HTMLFormElement &&
            form.querySelector(
              'div[contenteditable="true"][role="textbox"].tiptap.ProseMirror',
            )
          ) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true,
      );
      document.addEventListener(
        "click",
        (event) => {
          if (state.armed || !(event.target instanceof Element)) return;
          const button = event.target.closest("button");
          if (
            button &&
            (button.type === "submit" ||
              /submit-button|send-button|input-send/i.test(button.className))
          ) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true,
      );
    })()`);
  }

  private async setSubmissionGuard(page: Page, armed: boolean) {
    await page.evaluate((next) => {
      const guardedWindow = window as Window & {
        __dramaflowSubmissionGuard?: {
          armed: boolean;
          selectingMention: boolean;
        };
      };
      if (!guardedWindow.__dramaflowSubmissionGuard) {
        throw new Error("DramaFlow 发送锁尚未安装");
      }
      guardedWindow.__dramaflowSubmissionGuard.armed = next;
    }, armed);
  }

  private async setMentionSelectionGuard(page: Page, enabled: boolean) {
    await page.evaluate((next) => {
      const guardedWindow = window as Window & {
        __dramaflowSubmissionGuard?: {
          armed: boolean;
          selectingMention: boolean;
        };
      };
      if (!guardedWindow.__dramaflowSubmissionGuard) {
        throw new Error("DramaFlow 发送锁尚未安装");
      }
      guardedWindow.__dramaflowSubmissionGuard.selectingMention = next;
    }, enabled);
  }

  private async canvasPage(
    projectId?: string,
    accountId?: JimengAccountId,
  ) {
    const resolvedAccountId = this.accountId(accountId);
    const url = this.canvasUrl(projectId, resolvedAccountId).trim();
    if (!url) {
      throw new PlatformError(
        "PARAMETER",
        "请先在系统设置中填写即梦指定画布链接",
      );
    }
    const page = await this.browsers.page(
      this.platform,
      this.browserProfile(resolvedAccountId),
    );
    const current = page.url().replace(/\/$/, "");
    const target = url.replace(/\/$/, "");
    if (current !== target) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
    }
    if (await this.appearsLoggedOut(page)) {
      throw new PlatformError("LOGIN_REQUIRED", "即梦账号登录已失效");
    }
    return page;
  }

  private async pendingCount(page: Page) {
    const textCount = await visibleCount(
      page.locator(CANVAS_NODE_SELECTOR).filter({ hasText: PENDING_TEXT }),
    );
    const chatTurnCount = await visibleCount(
      page.locator('[class*="chat-turn"]').filter({ hasText: PENDING_TEXT }),
    );
    const cardCount = await visibleCount(
      page.locator(
        [
          '[data-status="pending"]',
          '[data-status="generating"]',
          '[data-status="processing"]',
          '[class*="video"][class*="placeholder"]',
          '[class*="video"][class*="generat"]',
        ].join(","),
      ),
    );
    return Math.max(textCount, chatTurnCount, cardCount);
  }

  async inspectCapacity(
    localActive: number,
    projectId?: string,
    accountId?: JimengAccountId,
  ): Promise<PlatformSession> {
    const checkedAt = new Date().toISOString();
    if (!this.canvasUrl(projectId, this.accountId(accountId)).trim()) {
      return {
        platform: this.platform,
        status: "blocked",
        maxConcurrency: this.maxConcurrency(),
        activeCount: localActive,
        lastCheckedAt: checkedAt,
        message: "请先设置即梦指定画布链接",
      };
    }
    try {
      const page = await this.canvasPage(projectId, accountId);
      const body = await page.locator("body").innerText().catch(() => "");
      if (/验证码|安全验证|拖动滑块/.test(body)) {
        return {
          platform: this.platform,
          status: "blocked",
          maxConcurrency: this.maxConcurrency(),
          activeCount: localActive,
          lastCheckedAt: checkedAt,
          message: "即梦要求人工完成安全验证",
        };
      }
      const activeCount = Math.max(localActive, await this.pendingCount(page));
      return {
        platform: this.platform,
        status:
          activeCount >= this.maxConcurrency() ? "busy" : "ready",
        maxConcurrency: this.maxConcurrency(),
        activeCount,
        lastCheckedAt: checkedAt,
        message: "固定画布 · Agent 模式 · 等待框确认后补位",
      };
    } catch (error) {
      const platformError =
        error instanceof PlatformError ? error : null;
      return {
        platform: this.platform,
        status:
          platformError?.code === "LOGIN_REQUIRED"
            ? "needs_login"
            : platformError?.code === "PARAMETER"
              ? "blocked"
              : "offline",
        maxConcurrency: this.maxConcurrency(),
        activeCount: localActive,
        lastCheckedAt: checkedAt,
        message:
          error instanceof Error ? error.message : "无法打开即梦指定画布",
      };
    }
  }

  private async ensureAgentMode(page: Page) {
    const agentMode = await firstVisible([
      page.getByText("Agent 模式", { exact: true }),
      page.getByRole("button", { name: /Agent\s*模式/i }),
    ]);
    if (!agentMode) return;
    const selected =
      (await agentMode.getAttribute("aria-pressed")) === "true" ||
      (await agentMode.getAttribute("data-state")) === "active" ||
      /active|selected|checked/i.test(
        (await agentMode.getAttribute("class")) ?? "",
      );
    if (!selected) {
      await agentMode.click();
      await page.waitForTimeout(500);
    }
  }

  private async ensureVideoGenerationMode(page: Page) {
    // Jimeng collapses the composer toolbar after a reload or server
    // reconnect. Focus the actionable canvas editor first so the creation
    // type control is mounted before we inspect or switch it.
    const collapsedPrompt = await this.promptInput(page);
    if (collapsedPrompt) {
      await collapsedPrompt
        .evaluate((element) => (element as HTMLElement).focus())
        .catch(() => undefined);
      const promptBox = await collapsedPrompt.boundingBox().catch(() => null);
      if (promptBox) {
        await page.mouse.click(
          promptBox.x + Math.min(32, promptBox.width / 2),
          promptBox.y + Math.min(24, promptBox.height / 2),
        );
      }
      await page.waitForTimeout(250);
    }
    const videoComposerVisible = await firstVisible([
      page.locator('[role="combobox"]').filter({ hasText: /Seedance\s*\d/i }),
      page.getByText(/上传最多\s*50\s*个参考素材/i),
    ]);
    if (videoComposerVisible) return;
    const current = await firstVisible([
      page.getByRole("combobox").filter({
        hasText: /^(Agent\s*模式|图片生成|视频生成)$/i,
      }),
      page.getByRole("button", {
        name: /^(Agent\s*模式|图片生成|视频生成)$/i,
      }),
      page.locator("button").filter({
        hasText: /^(Agent\s*模式|图片生成|视频生成)$/i,
      }),
    ]);
    const currentText = (await current?.innerText().catch(() => ""))
      ?.replace(/\s+/g, " ")
      .trim();
    if (currentText === "视频生成") return;
    if (!current) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到即梦创作类型选择器",
      );
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Keep opening and selecting inside one browser task. Jimeng's menu is
      // virtualized and can disappear between two Playwright protocol calls;
      // a hover tooltip also covers the video's screen coordinates. Native
      // DOM clicks still drive the React select handler and avoid both races.
      const switched = await page
        .evaluate(async () => {
          const controls = Array.from(
            document.querySelectorAll<HTMLElement>('[role="combobox"]'),
          );
          const videoControl = controls.find((element) => {
            const rect = element.getBoundingClientRect();
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              /^\s*视频生成\s*$/.test(element.textContent ?? "")
            );
          });
          if (videoControl) return true;
          const modeControl = controls.find((element) => {
            const rect = element.getBoundingClientRect();
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              /^(?:Agent\s*模式|图片生成|视频生成)$/.test(
                (element.textContent ?? "").trim(),
              )
            );
          });
          if (!modeControl) return false;
          modeControl.click();
          await new Promise((resolve) => setTimeout(resolve, 80));
          const option = Array.from(
            document.querySelectorAll<HTMLElement>('[role="option"]'),
          ).find((element) => {
            const rect = element.getBoundingClientRect();
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              /^\s*视频生成\s*$/.test(element.textContent ?? "")
            );
          });
          if (!option) return false;
          option.click();
          await new Promise((resolve) => setTimeout(resolve, 500));
          return Array.from(
            document.querySelectorAll<HTMLElement>('[role="combobox"]'),
          ).some((element) => {
            const rect = element.getBoundingClientRect();
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              (/^\s*视频生成\s*$/.test(element.textContent ?? "") ||
                /Seedance\s*\d/i.test(element.textContent ?? ""))
            );
          });
        })
        .catch(() => false);
      if (switched) return;
      await page.waitForTimeout(250 * (attempt + 1));
    }
    throw new PlatformError(
      "SITE_CHANGED",
      "已点击“视频生成”，但即梦没有切换到视频生成输入框",
    );
  }

  private async seedance25Composer(page: Page) {
    const prompt = await this.promptInput(page);
    if (!prompt) return null;
    return (
      (await firstVisible([
        prompt.locator(
          "xpath=ancestor::div[contains(@class,'dimension-layout')][1]",
        ),
        prompt.locator("xpath=ancestor::div[.//button][1]"),
      ])) ?? prompt
    );
  }

  private async selectSeedance25ToolbarOption(
    page: Page,
    composer: Locator,
    currentPattern: RegExp,
    optionText: string | RegExp,
  ) {
    const control = await firstVisible([
      composer.getByRole("combobox").filter({ hasText: currentPattern }),
      page.getByRole("combobox").filter({ hasText: currentPattern }),
      composer.getByRole("button", { name: currentPattern }),
      page.getByRole("button", { name: currentPattern }),
      composer.locator("button").filter({ hasText: currentPattern }),
      page.locator("button").filter({ hasText: currentPattern }),
    ]);
    if (!control) return false;
    const currentText = (await control.innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    const wanted =
      typeof optionText === "string"
        ? currentText.includes(optionText)
        : optionText.test(currentText);
    if (wanted) return true;
    const visibleOption = async () =>
      typeof optionText === "string"
        ? await firstVisible([
            page.getByRole("option", { name: optionText, exact: true }),
            page.getByRole("menuitem", { name: optionText, exact: true }),
            page.getByText(optionText, { exact: true }),
          ])
        : await firstVisible([
            page.getByRole("option", { name: optionText }),
            page.getByRole("menuitem", { name: optionText }),
            page.getByText(optionText),
          ]);
    const alreadyOpenOption = await visibleOption();
    if (alreadyOpenOption) {
      await alreadyOpenOption.click({ force: true });
      await page.waitForTimeout(350);
      return true;
    }
    if ((await control.getAttribute("aria-expanded")) !== "true") {
      await control.click({ force: true });
      await page.waitForTimeout(120);
    }
    if ((await control.getAttribute("aria-expanded")) !== "true") {
      const selectView = control.locator(".lv-select-view-selector");
      if (await selectView.count()) await selectView.click({ force: true });
    }
    await page.waitForTimeout(500);
    const option = await visibleOption();
    if (!option) return false;
    await option.click();
    await page.waitForTimeout(350);
    return true;
  }

  private async seedance25PreferencesState(page: Page) {
    const composer = await this.seedance25Composer(page);
    if (!composer) {
      return { passed: false, message: "未找到视频生成输入框" };
    }
    const text = (await composer.innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    const bodyText = (await page.locator("body").innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    const checks = {
      model: /即梦\s*Seedance\s*2\.5/i.test(text),
      referenceMode: /全能参考/.test(text),
      portrait: /9:16/.test(text),
      resolution: /480P/i.test(text),
      duration: /30s|30秒/i.test(text),
      count: /9:16\s*[|｜·]?\s*480P[^\n]*\b1\b/i.test(text),
      videoGeneration: /视频生成/.test(text) || /视频生成/.test(bodyText),
    };
    const failures = [
      !checks.videoGeneration ? "未选择视频生成" : "",
      !checks.model ? "未选择即梦 Seedance 2.5" : "",
      !checks.referenceMode ? "未选择全能参考" : "",
      !checks.portrait ? "未选择9:16" : "",
      !checks.resolution ? "未选择480P" : "",
      !checks.duration ? "未选择30s" : "",
      !checks.count ? "生成数量不是1" : "",
    ].filter(Boolean);
    return {
      passed: failures.length === 0,
      message:
        failures.length === 0
          ? "视频生成 · 即梦 Seedance 2.5 · 全能参考 · 9:16 · 480P · 1条 · 30s"
          : failures.join("、"),
    };
  }

  private async setSeedance25Preferences(page: Page) {
    await this.ensureVideoGenerationMode(page);
    const composer = await this.seedance25Composer(page);
    if (!composer) {
      throw new PlatformError(
        "SITE_CHANGED",
        "切换视频生成后未找到即梦输入框",
      );
    }
    const selected: boolean[] = [];
    selected.push(
      await this.selectSeedance25ToolbarOption(
        page,
        composer,
        /Seedance\s*\d/i,
        /^即梦\s*Seedance\s*2\.5(?:\s|$)/i,
      ),
    );
    const settingsControl = await firstVisible([
      composer.getByRole("button", { name: /9:16|480P/i }),
      page.getByRole("button", { name: /9:16|480P/i }),
      composer.locator("button").filter({ hasText: /9:16|480P/i }),
      page.locator("button").filter({ hasText: /9:16|480P/i }),
    ]);
    if (settingsControl) {
      const settingsText = (await settingsControl.innerText().catch(() => ""))
        .replace(/\s+/g, " ")
        .trim();
      if (!/\b1\b/.test(settingsText.replace("9:16", ""))) {
        await settingsControl.click();
        await page.waitForTimeout(250);
        const one = await firstVisible([
          page.getByRole("option", { name: "1", exact: true }),
          page.getByRole("radio", { name: "1", exact: true }),
          page.getByText("1", { exact: true }),
        ]);
        if (!one) selected.push(false);
        else {
          await one.click();
          await page.waitForTimeout(250);
          selected.push(true);
        }
      } else {
        selected.push(true);
      }
    } else {
      selected.push(false);
    }
    selected.push(
      await this.selectSeedance25ToolbarOption(
        page,
        composer,
        /参考/,
        "全能参考",
      ),
    );
    selected.push(
      await this.selectSeedance25ToolbarOption(
        page,
        composer,
        /\d+[:：]\d+|\d+P/i,
        "9:16",
      ),
    );
    selected.push(
      await this.selectSeedance25ToolbarOption(
        page,
        composer,
        /\d+[:：]\d+|\d+P/i,
        "480P",
      ),
    );
    const durationControl = await firstVisible([
      composer.getByRole("button", { name: /\d+\s*(?:s|秒)/i }),
      page.getByRole("button", { name: /\d+\s*(?:s|秒)/i }),
    ]);
    if (!durationControl) {
      selected.push(false);
    } else if (/30\s*(?:s|秒)/i.test(await durationControl.innerText())) {
      selected.push(true);
    } else {
      await durationControl.click({ force: true });
      const durationInput = page.locator(
        'input[role="spinbutton"][aria-valuemax="30"]',
      );
      const input =
        (await firstVisible([durationInput, page.getByRole("spinbutton")])) ??
        null;
      if (!input) {
        selected.push(false);
      } else {
        await input.fill("30");
        await input.press("Enter");
        await page.waitForTimeout(350);
        selected.push(
          /30\s*(?:s|秒)/i.test(
            await durationControl.innerText().catch(() => ""),
          ),
        );
      }
    }
    if (selected.some((value) => !value)) {
      throw new PlatformError(
        "SITE_CHANGED",
        "即梦 Seedance 2.5 工具栏选项不完整",
      );
    }
    const state = await this.seedance25PreferencesState(page);
    if (!state.passed) {
      throw new PlatformError(
        "PARAMETER",
        `即梦 Seedance 2.5 固定参数校验失败：${state.message}`,
      );
    }
    return state;
  }

  private async chooseVisibleText(page: Page, text: string) {
    const choice = await firstVisible([
      page.getByText(text, { exact: true }),
      page.getByRole("button", { name: text, exact: true }),
    ]);
    if (choice) {
      await choice.click();
      await page.waitForTimeout(250);
      return true;
    }
    return false;
  }

  private async setFixedPreferences(page: Page) {
    // A prior interrupted @ audit can leave synchronized subject popups over
    // the preference panel. Close those transient layers before opening the
    // fixed settings; no prompt is sent by Escape.
    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(80);
    }
    if (!(await this.preferencesAreOpen(page))) {
      await this.openPreferences(page);
    }
    const panel = await this.preferencesPanel(page);
    if (!panel) {
      throw new PlatformError(
        "SITE_CHANGED",
        "即梦生成偏好面板打开后无法读取",
      );
    }
    const video = await firstVisible([
      panel.getByRole("radio", { name: "视频", exact: true }),
      panel.getByText("视频", { exact: true }),
    ]);
    const optionIsSelected = async (option: Locator | null) => {
      if (!option) return false;
      return option
        .evaluate((element) => {
          let current: Element | null = element;
          for (let depth = 0; current && depth < 5; depth += 1) {
            if (
              current.getAttribute("aria-checked") === "true" ||
              current.getAttribute("data-state") === "checked" ||
              /checked|active|selected/i.test(
                current.getAttribute("class") ?? "",
              )
            ) {
              return true;
            }
            current = current.parentElement;
          }
          return false;
        })
        .catch(() => false);
    };
    if (video && !(await optionIsSelected(video))) {
      await video.evaluate((element) => (element as HTMLElement).click());
      await page.waitForTimeout(250);
    }
    const portrait = await firstVisible([
      panel.getByRole("radio", { name: "9:16", exact: true }),
      panel.getByText("9:16", { exact: true }),
    ]);
    if (portrait && !(await optionIsSelected(portrait))) {
      await portrait.evaluate((element) =>
        (element as HTMLElement).click(),
      );
      await page.waitForTimeout(250);
    }

    const modelDropdown = await firstVisible([
      panel.getByRole("button", { name: /Seedance\s*2\.0/i }),
      panel.locator('button:has-text("Seedance 2.0")'),
      panel.locator('button[class*="model-select"]'),
      panel.locator('[aria-label*="模型"], [title*="模型"]'),
    ]);
    const currentModel = modelDropdown
      ? (await modelDropdown.innerText().catch(() => "")).trim()
      : "";
    if (!/Seedance\s*2\.0\s*VIP/i.test(currentModel)) {
      if (modelDropdown) {
        await modelDropdown.click();
        await page.waitForTimeout(250);
      }
      const fixedModel = await firstVisible([
        page.getByText(/^即梦\s*Seedance\s*2\.0\s*VIP$/i),
        page.getByRole("option", {
          name: /^即梦\s*Seedance\s*2\.0\s*VIP\b/i,
        }),
        page.getByRole("button", {
          name: /^即梦\s*Seedance\s*2\.0\s*VIP$/i,
        }),
      ]);
      if (!fixedModel) {
        throw new PlatformError(
          "PARAMETER",
          "即梦生成偏好中未找到固定模型“即梦 Seedance 2.0 VIP”",
        );
      }
      await fixedModel.click();
      await page.waitForTimeout(250);
    }

    const resolution = await firstVisible([
      panel.getByRole("combobox"),
      panel.getByRole("button", { name: /^(720P|1080P)/i }),
      panel.locator('button:has-text("720P"), button:has-text("1080P")'),
    ]);
    if (
      resolution &&
      !/^720P/i.test((await resolution.innerText()).trim())
    ) {
      await resolution.click();
      await page.waitForTimeout(250);
      await this.chooseVisibleText(page, "720P");
    }

    const autoToggle = await firstVisible([
      panel.getByRole("switch"),
    ]);
    if (
      autoToggle &&
      (await autoToggle.getAttribute("aria-checked")) === "true"
    ) {
      await autoToggle.click();
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(750);
    const fixed = await this.fixedPreferencesState(page);
    if (!fixed.passed) {
      throw new PlatformError(
        "PARAMETER",
        `即梦固定生成偏好校验失败：${fixed.message}`,
      );
    }
    return fixed;
  }

  private async preferencesPanel(page: Page) {
    const structured = await firstVisible([
      page
        .locator('[role="tooltip"]')
        .filter({ hasText: "生成偏好" })
        .filter({ hasText: "选择比例" }),
      page
        .locator('[class*="popover"], [class*="tooltip"]')
        .filter({ hasText: "生成偏好" })
        .filter({ hasText: "选择比例" }),
    ]);
    if (structured) return structured;
    const modelControl = await firstVisible([
      page.getByRole("button", { name: /Seedance\s*2\.0/i }),
      page.locator('button[class*="model-select"]'),
    ]);
    if (modelControl) {
      const anchored = await firstVisible([
        modelControl.locator(
          "xpath=ancestor::*[contains(normalize-space(.),'选择比例') and contains(normalize-space(.),'生成偏好')][1]",
        ),
      ]);
      if (anchored) return anchored;
    }
    const title = await firstVisible([
      page.getByText("生成偏好", { exact: true }),
    ]);
    if (!title) return null;
    return firstVisible([
      title.locator(
        "xpath=ancestor::*[contains(normalize-space(.),'选择比例')][1]",
      ),
    ]);
  }

  private async preferencesAreOpen(page: Page) {
    return (await this.preferencesPanel(page)) != null;
  }

  private async fixedPreferencesState(page: Page) {
    const panel = await this.preferencesPanel(page);
    if (!panel) {
      return { passed: false, message: "生成偏好面板未打开" };
    }
    const state = await panel
      .evaluate((element) => {
        const selection: Record<string, boolean> = {
          视频: false,
          "9:16": false,
        };
        const radios = element.querySelectorAll(
          'input[type="radio"], [role="radio"]',
        );
        for (let index = 0; index < radios.length; index += 1) {
          const radio = radios.item(index);
          if (!radio) continue;
          const label =
            radio.getAttribute("aria-label") ?? radio.textContent ?? "";
          const value = radio.getAttribute("value") ?? "";
          const checked =
            radio.getAttribute("aria-checked") === "true" ||
            radio.getAttribute("data-state") === "checked" ||
            radio.hasAttribute("checked") ||
            /checked|active|selected/i.test(
              radio.getAttribute("class") ?? "",
            ) ||
            (radio instanceof HTMLInputElement && radio.checked);
          if ((label === "视频" || value === "video") && checked) {
            selection.视频 = true;
          }
          if ((label === "9:16" || value === "9:16") && checked) {
            selection["9:16"] = true;
          }
        }
        const text = element.textContent?.replace(/\s+/g, " ").trim() ?? "";
        const auto = element.querySelector('[role="switch"]');
        return {
          video: selection.视频,
          portrait: selection["9:16"],
          model: /即梦\s*Seedance\s*2\.0\s*VIP/i.test(text),
          resolution: /\b720P\b/i.test(text),
          automatic:
            auto?.getAttribute("aria-checked") === "true" ||
            auto?.getAttribute("data-state") === "checked",
        };
      })
      .catch(() => null);
    if (!state) {
      return { passed: false, message: "无法读取生成偏好状态" };
    }
    const visualOptionSelected = async (label: string) => {
      const option = await firstVisible([
        panel.getByText(label, { exact: true }),
      ]);
      if (!option) return false;
      return option
        .evaluate((element) => {
          let current: Element | null = element;
          for (let depth = 0; current && depth < 5; depth += 1) {
            if (
              current.getAttribute("aria-checked") === "true" ||
              current.getAttribute("data-state") === "checked" ||
              /checked|active|selected/i.test(
                current.getAttribute("class") ?? "",
              )
            ) {
              return true;
            }
            current = current.parentElement;
          }
          return false;
        })
        .catch(() => false);
    };
    state.video = state.video || (await visualOptionSelected("视频"));
    state.portrait =
      state.portrait || (await visualOptionSelected("9:16"));
    const visible720 =
      (await firstVisible([
        panel.getByText("720P", { exact: true }),
        panel.locator('[role="combobox"]').filter({ hasText: "720P" }),
      ])) != null;
    state.resolution = state.resolution || visible720;
    const failures = [
      !state.video ? "未选择视频" : "",
      !state.portrait ? "未选择9:16" : "",
      !state.model ? "未选择Seedance 2.0 VIP" : "",
      !state.resolution ? "未选择720P" : "",
      state.automatic ? "自动偏好仍开启" : "",
    ].filter(Boolean);
    return {
      passed: failures.length === 0,
      message:
        failures.length === 0
          ? "视频 · 9:16 · Seedance 2.0 VIP · 720P · 自动关闭"
          : failures.join("、"),
    };
  }

  private async openPreferences(page: Page) {
    const prompt = await this.promptInput(page);
    const composer = prompt?.locator(
      "xpath=ancestor::div[contains(@class,'dimension-layout')][1]",
    );
    const toolbarButton = composer
      ? await firstVisible([
          composer.locator(
            'button[class*="toolbar-button"]:has(path[d^="M18.047 4.1"])',
          ),
          composer.locator(
            'button[class*="toolbar-button"]:not([class*="switch-button"]):not([class*="branded"])',
          ),
        ])
      : null;
    if (!toolbarButton) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到即梦画布的生成偏好按钮",
      );
    }
    // The first click can expand the composer; the second opens the popover.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await toolbarButton.evaluate((element) => {
        (element as HTMLButtonElement).click();
      });
      await page.waitForTimeout(750);
      if (await this.preferencesAreOpen(page)) return;
    }
    throw new PlatformError(
      "SITE_CHANGED",
      "即梦生成偏好面板未能打开",
    );
  }

  private async subjectOption(
    page: Page,
    assetName: string,
    timeout = 6_000,
  ) {
    const deadline = Date.now() + timeout;
    do {
      const candidates = [
        page.getByRole("option", { name: assetName, exact: true }),
        page.getByRole("menuitem", { name: assetName, exact: true }),
        page
          .locator(
            '[role="listbox"], [role="menu"], [class*="popover"], [class*="dropdown"], [class*="mention"], [class*="subject"]',
          )
          .getByText(assetName, { exact: true }),
      ];
      for (const locator of candidates) {
        for (let index = 0; index < (await locator.count()); index += 1) {
          const option = locator.nth(index);
          const selectable = await option
            .evaluate((element, expected) => {
              const text = element.textContent?.replace(/\s+/g, " ").trim();
              const rect = element.getBoundingClientRect();
              return (
                text === expected &&
                !element.closest('[contenteditable="true"]') &&
                rect.width > 0 &&
                rect.height > 0 &&
                rect.right > 0 &&
                rect.bottom > 0 &&
                rect.left < window.innerWidth &&
                rect.top < window.innerHeight
              );
            }, assetName)
            .catch(() => false);
          if (selectable) return option;
        }
      }
      await page.waitForTimeout(250);
    } while (Date.now() < deadline);
    return null;
  }

  private async subjectOptionForMention(
    page: Page,
    mention: JimengMention,
    timeout = 6_000,
  ) {
    const matchesAssetName = (candidateName: string) => {
      if (candidateName === mention.assetName) return true;
      // Jimeng currently renders some audio-subject rows as
      // `角色名 + 角色名 + 我的音色1`. After removing the voice suffix the
      // visible label is still duplicated, although it is the same asset.
      // Ordinary stills are deliberately named `${角色名}_图片`, so exclude
      // that suffix while accepting the duplicated audio row.
      if (mention.referenceMode === "audio_subject") {
        return candidateName === `${mention.assetName}${mention.assetName}`;
      }
      return false;
    };
    const deadline = Date.now() + timeout;
    let wrappedToTop = false;
    let bottomPasses = 0;
    do {
      const ambiguousList = await page
        .locator('[role="listbox"]')
        .evaluateAll(
          (lists, expected) =>
            lists
              .map((list, index) => {
                const rect = list.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return null;
                const matches = Array.from(
                  list.querySelectorAll('[role="option"]'),
                ).filter((node) => {
                  const raw = (node.textContent ?? "")
                    .replace(/\s+/gu, "")
                    .trim();
                  const name = raw.replace(/我的音色\d*$/u, "").trim();
                  return expected.referenceMode === "audio_subject"
                    ? name === expected.assetName ||
                        name === `${expected.assetName}${expected.assetName}`
                    : name === expected.assetName && !/音色|voice/iu.test(raw);
                });
                return matches.length > 1 ? { index, count: matches.length } : null;
              })
              .find(Boolean) ?? null,
          {
            assetName: mention.assetName,
            referenceMode: mention.referenceMode,
          },
        )
        .catch(() => null);
      if (ambiguousList) {
        throw new PlatformError(
          "PARAMETER",
          `即梦素材库中“${mention.assetName}”存在多个精确同名结果，已阻止自动选择`,
        );
      }
      // The selected canvas composer is mirrored in Jimeng's right-side
      // conversation panel, so two synchronized @ popups may be visible at
      // once. The stable contract is the exact rendered option label. Audio
      // subjects keep the bare role name while ordinary stills are normalized
      // to `${name}_图片`; select the exact row before applying virtualization
      // and legacy voice-badge heuristics.
      const exactOptions = page.locator('[role="option"]');
      for (
        let exactIndex = 0;
        exactIndex < (await exactOptions.count());
        exactIndex += 1
      ) {
        const exactOption = exactOptions.nth(exactIndex);
        if (!(await exactOption.isVisible().catch(() => false))) continue;
        const exactText = (
          (await exactOption.innerText().catch(() => "")) || ""
        )
          .replace(/\s+/g, "")
          .trim();
        if (exactText !== mention.assetName) continue;
        await exactOption
          .evaluate((element) =>
            element.scrollIntoView({ block: "center" }),
          )
          .catch(() => undefined);
        const insideVisiblePopup = await exactOption
          .evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const list = element.closest('[role="listbox"]');
            const clip = list?.getBoundingClientRect();
            if (!clip) return false;
            const centerX = rect.left + rect.width / 2;
            const centerY = rect.top + rect.height / 2;
            return (
              centerX >= Math.max(0, clip.left) &&
              centerX <= Math.min(window.innerWidth, clip.right) &&
              centerY >= Math.max(0, clip.top) &&
              centerY <= Math.min(window.innerHeight, clip.bottom)
            );
          })
          .catch(() => false);
        if (insideVisiblePopup) return exactOption;
      }
      // The complete @ menu renders every row inside this scrollbox, including
      // rows below the fold. Resolve the exact row first, then scroll it into
      // view; do not mistake an off-screen row for a missing asset.
      const listboxes = page.locator(
        '.lv-select-popup-inner[role="listbox"]',
      );
      for (
        let listIndex = 0;
        listIndex < (await listboxes.count());
        listIndex += 1
      ) {
        const listbox = listboxes.nth(listIndex);
        if (!(await listbox.isVisible().catch(() => false))) continue;
        const rows = listbox.locator('[role="option"]');
        let audioFallback: Locator | null = null;
        for (let rowIndex = 0; rowIndex < (await rows.count()); rowIndex += 1) {
          const row = rows.nth(rowIndex);
          const candidate = await row
            .evaluate((element) => {
              const rawText = (
                (element as HTMLElement).innerText ??
                element.textContent ??
                ""
              )
                .replace(/\s+/g, "")
                .trim();
              return {
                name: rawText.replace(/我的音色\d*$/u, "").trim(),
                hasVoice:
                  /音色|voice/i.test(rawText) ||
                  Boolean(
                    element.querySelector(
                      '[class*="voice"], [data-type*="voice"]',
                    ),
                  ),
              };
            })
            .catch(() => null);
          if (!candidate || !matchesAssetName(candidate.name)) continue;
          if (mention.referenceMode === "audio_subject") {
            if (candidate.hasVoice) {
              await row
                .evaluate((element) =>
                  element.scrollIntoView({ block: "center" }),
                )
                .catch(() => undefined);
              return row;
            }
            audioFallback ??= row;
          } else if (!candidate.hasVoice) {
            await row
              .evaluate((element) =>
                element.scrollIntoView({ block: "center" }),
              )
              .catch(() => undefined);
            return row;
          }
        }
        if (audioFallback) {
          await audioFallback
            .evaluate((element) =>
              element.scrollIntoView({ block: "center" }),
            )
            .catch(() => undefined);
          return audioFallback;
        }
      }
      const options = page.locator('[role="option"]');
      let audioFallback: Locator | null = null;
      for (let index = 0; index < (await options.count()); index += 1) {
        const option = options.nth(index);
        const candidate = await option
          .evaluate(
            (
              element,
              expected: {
                name: string;
                referenceMode: JimengMention["referenceMode"];
              },
            ) => {
              const rect = element.getBoundingClientRect();
              if (
                rect.width <= 0 ||
                rect.height <= 0 ||
                rect.right <= 0 ||
                rect.bottom <= 0 ||
                rect.left >= window.innerWidth ||
                rect.top >= window.innerHeight
              ) {
                return null;
              }
              const topmost = globalThis.document.elementFromPoint(
                rect.left + Math.min(rect.width / 2, 24),
                rect.top + Math.min(rect.height / 2, 24),
              );
              if (
                topmost &&
                !element.contains(topmost) &&
                !topmost.contains(element)
              ) {
                return null;
              }
              const rawText = (
                (element as HTMLElement).innerText ??
                element.textContent ??
                ""
              )
                .replace(/\s+/g, "")
                .trim();
              // Jimeng's hashed CSS class names can accidentally contain
              // “name”, so querying `[class*=name]` may read an unrelated
              // nested node. The option's rendered label is the stable source.
              const name = rawText.replace(/我的音色\d*$/u, "").trim();
              const hasVoice =
                /音色|voice/i.test(element.textContent ?? "") ||
                Boolean(
                  element.querySelector(
                    '[class*="voice"], [data-type*="voice"]',
                  ),
                );
              return { name, hasVoice };
            },
            {
              name: mention.assetName,
              referenceMode: mention.referenceMode,
            },
          )
          .catch(() => null);
        if (!candidate || !matchesAssetName(candidate.name)) continue;
        if (mention.referenceMode === "audio_subject") {
          if (candidate.hasVoice) return option;
          audioFallback ??= option;
        } else if (!candidate.hasVoice) {
          return option;
        }
      }
      // Some Jimeng builds no longer display “我的音色” in the option label.
      // The ordinary still image is deliberately named `${name}_图片`, so the
      // exact same-name option is the safe audio fallback.
      if (audioFallback) return audioFallback;
      // Jimeng virtualizes the @ asset list. Options below the fold do not
      // exist as selectable DOM nodes until the popup itself is scrolled.
      // Some canvas builds only append the next asset page for a trusted
      // wheel event; assigning scrollTop and dispatching a synthetic scroll
      // leaves the visual list moving but never loads the role the user can
      // reach by manually scrolling. Drive one real wheel step first.
      const wheelListboxes = page.locator(
        '.lv-select-popup-inner[role="listbox"]',
      );
      for (
        let wheelIndex = 0;
        wheelIndex < (await wheelListboxes.count());
        wheelIndex += 1
      ) {
        const wheelListbox = wheelListboxes.nth(wheelIndex);
        if (!(await wheelListbox.isVisible().catch(() => false))) continue;
        const box = await wheelListbox.boundingBox().catch(() => null);
        if (!box) continue;
        await page.mouse.move(
          box.x + box.width / 2,
          box.y + Math.min(box.height - 12, box.height / 2),
        );
        await page.mouse.wheel(0, Math.max(320, box.height * 0.85));
        await page.waitForTimeout(280);
        break;
      }
      let scrollState = await options
        .evaluateAll((nodes) => {
          const containers = new Set<HTMLElement>();
          for (const node of nodes) {
            const rect = node.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            let container = node.parentElement;
            while (container) {
              const style = globalThis.getComputedStyle(container);
              if (
                /(auto|scroll)/u.test(style.overflowY) &&
                container.scrollHeight > container.clientHeight + 8
              ) {
                containers.add(container);
                break;
              }
              container = container.parentElement;
            }
          }
          if (!containers.size) return "missing";
          let advanced = false;
          for (const container of containers) {
            const bottom =
              container.scrollTop + container.clientHeight >=
              container.scrollHeight - 4;
            if (bottom) {
              // Jimeng appends the next asset page only after receiving a
              // scroll event while already at the bottom.
              container.scrollTop = container.scrollHeight;
              container.dispatchEvent(new Event("scroll", { bubbles: true }));
              continue;
            }
            container.scrollTop = Math.min(
              container.scrollHeight,
              container.scrollTop + Math.max(160, container.clientHeight * 0.7),
            );
            container.dispatchEvent(new Event("scroll", { bubbles: true }));
            advanced = true;
          }
          return advanced ? "advanced" : "bottom";
        })
        .catch(() => "missing");
      if (scrollState === "missing") {
        const createRows = page.getByText("创建主体", { exact: true });
        scrollState = await createRows
          .evaluateAll((nodes) => {
            const containers = new Set<HTMLElement>();
            for (const node of nodes) {
              const rect = node.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              let container = node.parentElement;
              while (container) {
                if (container.scrollHeight > container.clientHeight + 8) {
                  containers.add(container);
                  break;
                }
                container = container.parentElement;
              }
            }
            if (!containers.size) return "missing";
            let advanced = false;
            for (const container of containers) {
              const bottom =
                container.scrollTop + container.clientHeight >=
                container.scrollHeight - 4;
              if (bottom) continue;
              container.scrollTop = Math.min(
                container.scrollHeight,
                container.scrollTop + Math.max(160, container.clientHeight * 0.7),
              );
              container.dispatchEvent(new Event("scroll", { bubbles: true }));
              advanced = true;
            }
            return advanced ? "advanced" : "bottom";
          })
          .catch(() => "missing");
      }
      if (scrollState === "advanced") bottomPasses = 0;
      if (scrollState === "bottom" && bottomPasses < 6) {
        bottomPasses += 1;
        await page.waitForTimeout(350);
        continue;
      }
      if (scrollState === "bottom" && !wrappedToTop) {
        wrappedToTop = await options
          .evaluateAll((nodes) => {
            const visible = nodes.find((node) => {
              const rect = node.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
            if (!visible) return false;
            let container = visible.parentElement;
            while (container) {
              const style = globalThis.getComputedStyle(container);
              if (
                /(auto|scroll)/u.test(style.overflowY) &&
                container.scrollHeight > container.clientHeight + 8
              ) {
                container.scrollTop = 0;
                container.dispatchEvent(new Event("scroll", { bubbles: true }));
                return true;
              }
              container = container.parentElement;
            }
            return false;
          })
          .catch(() => false);
        if (!wrappedToTop) {
          const createRows = page.getByText("创建主体", { exact: true });
          wrappedToTop = await createRows
            .evaluateAll((nodes) => {
              const visible = nodes.find((node) => {
                const rect = node.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
              });
              if (!visible) return false;
              let container = visible.parentElement;
              while (container) {
                if (container.scrollHeight > container.clientHeight + 8) {
                  container.scrollTop = 0;
                  container.dispatchEvent(
                    new Event("scroll", { bubbles: true }),
                  );
                  return true;
                }
                container = container.parentElement;
              }
              return false;
            })
            .catch(() => false);
        }
      }
      // Current Jimeng versions do not consistently expose `role=option` for
      // subject rows. Fall back to the exact rendered label inside the popup.
      // Ordinary character images are normalized to `${name}_图片`, so an
      // exact `张煜` match remains safe for the audio subject.
      const fallback = await this.subjectOption(
        page,
        mention.assetName,
        250,
      );
      if (fallback) return fallback;
      await page.waitForTimeout(250);
    } while (Date.now() < deadline);
    return null;
  }

  private async searchSubject(
    page: Page,
    prompt: Locator,
    mention: JimengMention,
  ) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await prompt.fill(" ");
      await prompt.pressSequentially("@");
      await page.waitForTimeout(120);
      // Insert the complete name atomically so `_图片` cannot be reordered by
      // ProseMirror, then retype the final character to trigger Jimeng's async
      // @ search exactly as a real user keystroke would.
      await page.keyboard.insertText(mention.assetName);
      const finalCharacter = [...mention.assetName].at(-1);
      if (finalCharacter) {
        await page.keyboard.press("Backspace");
        await prompt.pressSequentially(finalCharacter, { delay: 60 });
      }
      await page.waitForTimeout(350);
      const searched = await this.subjectOptionForMention(
        page,
        mention,
        2_500,
      );
      if (searched) return searched;
      // Older builds do not filter reliably. Reopen a bare @ list and scroll
      // it only as a fallback after the fast exact-name query fails.
      await page.keyboard.press("Escape").catch(() => undefined);
      await prompt.fill(" ");
      await prompt.pressSequentially("@");
      await page.waitForTimeout(250);
      const listed = await this.subjectOptionForMention(page, mention, 6_000);
      if (listed) return listed;
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(300 * 2 ** attempt);
    }
    return null;
  }

  private async createSubject(
    page: Page,
    prompt: Locator,
    mention: JimengMention,
  ) {
    if (mention.assetName.length > 20) {
      throw new PlatformError(
        "PARAMETER",
        `即梦主体名称最多 20 个字符：“${mention.assetName}”`,
      );
    }
    // When an @ search has no matches, Jimeng closes the popup. Deleting the
    // query back to "@" does not reopen it, so rebuild the trigger explicitly.
    await prompt.fill(" ");
    await prompt.pressSequentially("@");
    await page.waitForTimeout(250);
    const create = await firstVisible([
      page.getByRole("button", { name: "创建主体", exact: true }),
      page.getByRole("button", { name: "新建主体", exact: true }),
    ]);
    if (!create) {
      throw new PlatformError(
        "SITE_CHANGED",
        `即梦中没有“${mention.assetName}”，但未找到“创建主体”入口`,
      );
    }
    // Jimeng's current option row contains a child label that intercepts
    // Playwright's pointer hit-test even though the parent is the actual
    // role=button target. A native click on the resolved row follows the
    // site's own handler and avoids waiting 30 seconds for an impossible
    // unobscured pointer position.
    await create.evaluate((element) => {
      (element as HTMLElement).click();
    });
    await page.waitForTimeout(200);
    const fromLocal = await firstVisible([
      page.getByRole("button", { name: "从本地添加", exact: true }),
    ]);
    if (!fromLocal) {
      throw new PlatformError(
        "SITE_CHANGED",
        "即梦“创建主体”菜单中未找到“从本地添加”",
      );
    }
    const chooserPromise = page.waitForEvent("filechooser", {
      timeout: 10_000,
    });
    await fromLocal.click();
    const chooser = await chooserPromise;
    await chooser.setFiles(mention.path);

    const dialog = page
      .getByRole("dialog")
      .filter({ hasText: "设置主体" });
    await dialog.waitFor({ state: "visible", timeout: 30_000 });
    const nameInput = dialog.getByPlaceholder("请输入名称");
    await nameInput.fill(mention.assetName);
    const save = dialog.getByRole("button", {
      name: "保存",
      exact: true,
    });
    const deadline = Date.now() + 90_000;
    while (!(await save.isEnabled()) && Date.now() < deadline) {
      await page.waitForTimeout(300);
    }
    if (!(await save.isEnabled())) {
      throw new PlatformError(
        "PARAMETER",
        `即梦未能完成“${mention.assetName}”参考图上传`,
      );
    }
    await save.click();
    await dialog.waitFor({ state: "hidden", timeout: 30_000 });
    await page.waitForTimeout(1_500);
    await prompt.fill("");
  }

  private async ensureSubjects(
    page: Page,
    prompt: Locator,
    mentions: JimengMention[],
    projectId: string,
    accountId: JimengAccountId,
  ) {
    const sync: JimengAssetSyncEntry[] = [];
    const unfinishedDialog = page
      .getByRole("dialog")
      .filter({ hasText: "设置主体" });
    if (await unfinishedDialog.isVisible().catch(() => false)) {
      const save = unfinishedDialog.getByRole("button", {
        name: "保存",
        exact: true,
      });
      const deadline = Date.now() + 90_000;
      while (!(await save.isEnabled()) && Date.now() < deadline) {
        await page.waitForTimeout(500);
      }
      if (await save.isEnabled()) {
        await save.click();
        await unfinishedDialog.waitFor({
          state: "hidden",
          timeout: 30_000,
        });
        await page.waitForTimeout(1_500);
      } else {
        const close = unfinishedDialog.getByRole("button", {
          name: "关闭弹窗",
          exact: true,
        });
        await close.click();
      }
    }
    for (const mention of mentions) {
      if (!existsSync(mention.path)) {
        throw new PlatformError(
          "PARAMETER",
          `参考素材文件不存在：${mention.path}`,
        );
      }
      const existing = await this.searchSubject(
        page,
        prompt,
        mention,
      );
      if (existing) {
        await prompt.fill("");
        this.markAssetLibraryStatus(projectId, mention, "reused", accountId);
        sync.push({
          assetName: mention.assetName,
          entityName: mention.entityName,
          kind: mention.kind,
          action: "reused",
        });
        continue;
      }
      // Character preference is resolved against the live Jimeng library:
      // use the same-name role/voice subject when it exists, otherwise use
      // (or create) the ordinary `${name}_图片` subject. A missing voice role
      // must never block the shot or cause us to create an unnecessary one.
      const imageFallback: JimengMention = {
        ...mention,
        assetName: mention.entityName,
        referenceMode: "image",
        checksum: undefined,
        allowUpload: undefined,
      };
      this.prepareAssetLibraryNames(projectId, [imageFallback], accountId);
      let imageSubject = await this.searchSubject(
        page,
        prompt,
        imageFallback,
      );
      let action: JimengAssetSyncEntry["action"] = "reused";
      if (!imageSubject) {
        if (!imageFallback.allowUpload) {
          throw new PlatformError(
            "SITE_CHANGED",
            `即梦资产库中已登记“${imageFallback.assetName}”，但本次搜索暂未显示；已阻止重复上传，请稍后重试`,
            true,
          );
        }
        await this.createSubject(page, prompt, imageFallback);
        for (let attempt = 0; attempt < 4 && !imageSubject; attempt += 1) {
          if (attempt > 0) {
            await page.waitForTimeout(750 * 2 ** (attempt - 1));
          }
          imageSubject = await this.searchSubject(
            page,
            prompt,
            imageFallback,
          );
        }
        if (!imageSubject) {
          throw new PlatformError(
            "SITE_CHANGED",
            `“${imageFallback.assetName}”已上传，但没有出现在即梦 @ 素材列表`,
          );
        }
        action = "uploaded";
      }
      Object.assign(mention, imageFallback);
      await prompt.fill("");
      this.markAssetLibraryStatus(projectId, mention, action, accountId);
      sync.push({
        assetName: mention.assetName,
        entityName: mention.entityName,
        kind: mention.kind,
        action,
      });
    }
    return sync;
  }

  private async ensureImageReferences(
    page: Page,
    prompt: Locator,
    mentions: JimengMention[],
    projectId: string,
    accountId: JimengAccountId,
  ) {
    let activePrompt = prompt;
    const sync: JimengAssetSyncEntry[] = [];
    for (const mention of mentions) {
      if (!existsSync(mention.path)) {
        throw new PlatformError(
          "PARAMETER",
          `参考素材文件不存在：${mention.path}`,
        );
      }
    }
    if (!mentions.length) return { prompt: activePrompt, sync };

    const missing: JimengMention[] = [];
    for (const mention of mentions) {
      const existing = await this.searchSubject(
        page,
        activePrompt,
        mention,
      );
      await activePrompt.fill("");
      if (existing) {
        this.markAssetLibraryStatus(projectId, mention, "reused", accountId);
        sync.push({
          assetName: mention.assetName,
          entityName: mention.entityName,
          kind: mention.kind,
          action: "reused",
        });
      } else {
        if (!mention.allowUpload) {
          throw new PlatformError(
            "SITE_CHANGED",
            `即梦资产库中已登记“${mention.assetName}”，但本次搜索暂未显示；已阻止重复上传，请稍后重试`,
            true,
          );
        }
        missing.push(mention);
      }
    }

    // 普通画布上传只会产生一次性附件，不会稳定进入 @ 资产列表。
    // 缺失项必须通过“创建主体 → 从本地添加 → 设置名称”登记到资产库；
    // 人物图片使用“角色名_图片”，与最多 3 个音频人物主体分开。
    for (const mention of missing) {
      await this.createSubject(page, activePrompt, mention);
      let uploaded: Locator | null = null;
      for (let attempt = 0; attempt < 4 && !uploaded; attempt += 1) {
        if (attempt > 0) {
          await page.waitForTimeout(750 * 2 ** (attempt - 1));
        }
        activePrompt = (await this.promptInput(page)) ?? activePrompt;
        uploaded = await this.searchSubject(
          page,
          activePrompt,
          mention,
        );
      }
      if (!uploaded) {
        throw new PlatformError(
          "SITE_CHANGED",
          `“${mention.assetName}”已登记到即梦资产库，但没有出现在 @ 素材列表`,
        );
      }
      await activePrompt.fill("");
      this.markAssetLibraryStatus(projectId, mention, "uploaded", accountId);
      sync.push({
        assetName: mention.assetName,
        entityName: mention.entityName,
        kind: mention.kind,
        action: "uploaded",
      });
    }
    return { prompt: activePrompt, sync };
  }

  private async openMentionMenu(page: Page, prompt: Locator) {
    // Typing the trigger into the focused ProseMirror is the only path that
    // reliably binds the popup to the active canvas composer. Clicking the @
    // toolbar button can target Jimeng's synchronized right-side mirror and
    // leave the main composer without selectable options.
    await prompt.evaluate((element) => {
      (element as HTMLElement).focus();
      const range = globalThis.document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowRight");
    await prompt.pressSequentially("@", { delay: 80 });
    await page.waitForTimeout(350);
    if (
      await firstVisible([
        page.locator('[role="option"]'),
        page.getByText("创建主体", { exact: true }),
      ])
    ) {
      return;
    }
    const composer = prompt.locator(
      "xpath=ancestor::div[contains(@class,'dimension-layout')][1]",
    );
    const mentionButton = await firstVisible([
      composer.locator(
        'button[class*="toolbar-button"]:has(path[d^="M12.81 2.1"])',
      ),
    ]);
    if (mentionButton) {
      await mentionButton.evaluate((element) => {
        (element as HTMLButtonElement).click();
      });
      await page.waitForTimeout(250);
      return;
    }
    await prompt.pressSequentially("@", { delay: 80 });
    await page.waitForTimeout(250);
  }

  private async attachStoryboardToComposer(
    page: Page,
    prompt: Locator,
    document: JimengPromptDocument,
  ) {
    const storyboard = document.storyboard;
    if (!storyboard) return false;
    if (!existsSync(storyboard.path)) {
      throw new PlatformError(
        "PARAMETER",
        `故事分镜参考图文件不存在：${storyboard.path}`,
      );
    }

    const marker = `storyboard-${storyboard.assetId}`;
    const marked = await prompt
      .evaluate((element, value) => {
        const root = element.closest(
          'div[class*="dimension-layout"]',
        );
        const input = root?.querySelector<HTMLInputElement>(
          'input[type="file"][accept*="image"]',
        );
        if (!input) return false;
        input.setAttribute("data-dramaflow-storyboard-input", value);
        return true;
      }, marker)
      .catch(() => false);
    if (!marked) {
      throw new PlatformError(
        "SITE_CHANGED",
        "即梦当前对话框中未找到本地图片上传入口",
      );
    }

    const input = page.locator(
      `input[data-dramaflow-storyboard-input=${JSON.stringify(marker)}]`,
    );
    if ((await input.count()) !== 1) {
      throw new PlatformError(
        "SITE_CHANGED",
        "即梦当前对话框的图片上传入口不唯一",
      );
    }
    const composer = prompt.locator(
      "xpath=ancestor::div[contains(@class,'dimension-layout')][1]",
    );
    const localStoryboardHash = createHash("sha256")
      .update(readFileSync(storyboard.path))
      .digest("hex");
    const hasExactStoryboardAttachment = async () => {
      const hashes = await composer
        .locator('img[src^="blob:"]')
        .evaluateAll(async (images) => {
          const results: string[] = [];
          for (const image of images) {
            try {
              const source = (image as HTMLImageElement).src;
              const bytes = await (await fetch(source)).arrayBuffer();
              const digest = await crypto.subtle.digest("SHA-256", bytes);
              results.push(
                [...new Uint8Array(digest)]
                  .map((value) => value.toString(16).padStart(2, "0"))
                  .join(""),
              );
            } catch {
              // Ignore stale blob URLs and continue checking other attachments.
            }
          }
          return results;
        })
        .catch(() => [] as string[]);
      return hashes.includes(localStoryboardHash);
    };
    // A previous transient audit can leave the correct local attachment in the
    // composer even though the file input has already been consumed and reset.
    // Verify the blob content instead of uploading a duplicate.
    if (await hasExactStoryboardAttachment()) {
      await input
        .evaluate((element) =>
          element.removeAttribute("data-dramaflow-storyboard-input"),
        )
        .catch(() => undefined);
      return true;
    }
    const composerFingerprint = async () =>
      composer.evaluate((element) => {
        const descendants = Array.from(element.querySelectorAll("*"));
        return {
          descendantCount: descendants.length,
          imageCount: element.querySelectorAll("img").length,
          backgroundImageCount: descendants.filter((node) => {
            const style = globalThis.getComputedStyle(node);
            return style.backgroundImage !== "none";
          }).length,
          htmlLength: element.innerHTML.length,
        };
      });
    const before = await composerFingerprint();

    // Clicking the plus card initializes Jimeng's per-composer upload state.
    // Setting the hidden input directly skips that initialization and the file
    // can be silently discarded, so drive the real chooser and then provide
    // the local storyboard path.
    const chooserPromise = page.waitForEvent("filechooser", {
      timeout: 10_000,
    });
    await input.evaluate((element) => {
      (element as HTMLInputElement).click();
    });
    const chooser = await chooserPromise;
    await chooser.setFiles(storyboard.path);

    const fileName = basename(storyboard.path);
    const deadline = Date.now() + 90_000;
    let changedFingerprintCount = 0;
    while (Date.now() < deadline) {
      const [fingerprint, composerText, selectedFile] = await Promise.all([
        composerFingerprint().catch(() => before),
        composer.innerText().catch(() => ""),
        input
          .evaluate(
            (element, expected) =>
              (element as HTMLInputElement).files?.[0]?.name === expected,
            fileName,
          )
          .catch(() => false),
      ]);
      const fingerprintChanged =
        fingerprint.imageCount > before.imageCount ||
        fingerprint.backgroundImageCount > before.backgroundImageCount ||
        fingerprint.descendantCount > before.descendantCount + 2 ||
        fingerprint.htmlLength > before.htmlLength + 120;
      changedFingerprintCount = fingerprintChanged
        ? changedFingerprintCount + 1
        : 0;
      if (
        (await hasExactStoryboardAttachment()) ||
        changedFingerprintCount >= 2 ||
        composerText.includes(fileName) ||
        composerText.includes(storyboard.entityName)
      ) {
        await input
          .evaluate((element) =>
            element.removeAttribute("data-dramaflow-storyboard-input"),
          )
          .catch(() => undefined);
        return true;
      }
      // Some builds consume the file into a canvas thumbnail without exposing
      // a filename or an <img>. Once the file chooser value has remained
      // accepted and the send control becomes enabled, the attachment is
      // ready for submission.
      const send = await this.sendButton(page, prompt);
      if (
        selectedFile &&
        send &&
        (await send.isEnabled().catch(() => false))
      ) {
        await input
          .evaluate((element) =>
            element.removeAttribute("data-dramaflow-storyboard-input"),
          )
          .catch(() => undefined);
        return true;
      }
      await page.waitForTimeout(300);
    }
    throw new PlatformError(
      "SITE_CHANGED",
      `即梦未确认故事分镜参考图已上传：${fileName}`,
    );
  }

  private async attachFixedVideoToComposer(
    page: Page,
    prompt: Locator,
    assetName: string,
  ) {
    const fixedVideoPath = resolveJimengFixedReferencePath();
    if (!fixedVideoPath) {
      throw new PlatformError(
        "PARAMETER",
        `未找到固定视频素材“${assetName}”；请确认下载/2秒黑屏/2-1.mp4 存在`,
      );
    }
    const marker = `fixed-video-${Date.now()}`;
    const marked = await prompt
      .evaluate((element, value) => {
        const root = element.closest('div[class*="dimension-layout"]');
        const input = root?.querySelector<HTMLInputElement>(
          'input[type="file"][accept*="video"]',
        );
        if (!input) return false;
        input.setAttribute("data-dramaflow-fixed-video-input", value);
        return true;
      }, marker)
      .catch(() => false);
    if (!marked) {
      throw new PlatformError(
        "SITE_CHANGED",
        "即梦当前对话框中未找到固定视频上传入口",
      );
    }
    const input = page.locator(
      `input[data-dramaflow-fixed-video-input=${JSON.stringify(marker)}]`,
    );
    if ((await input.count()) !== 1) {
      throw new PlatformError(
        "SITE_CHANGED",
        "即梦当前对话框的固定视频上传入口不唯一",
      );
    }
    const composer = prompt.locator(
      "xpath=ancestor::div[contains(@class,'dimension-layout')][1]",
    );
    const localVideoHash = createHash("sha256")
      .update(readFileSync(fixedVideoPath))
      .digest("hex");
    const hasExactVideoAttachment = async () => {
      const hashes = await composer
        .locator('video[src^="blob:"], video source[src^="blob:"]')
        .evaluateAll(async (media) => {
          const results: string[] = [];
          for (const element of media) {
            try {
              const source =
                element instanceof HTMLVideoElement
                  ? element.currentSrc || element.src
                  : (element as HTMLSourceElement).src;
              if (!source) continue;
              const bytes = await (await fetch(source)).arrayBuffer();
              const digest = await crypto.subtle.digest("SHA-256", bytes);
              results.push(
                [...new Uint8Array(digest)]
                  .map((value) => value.toString(16).padStart(2, "0"))
                  .join(""),
              );
            } catch {
              // Ignore expired object URLs and inspect the remaining media.
            }
          }
          return results;
        })
        .catch(() => [] as string[]);
      return hashes.includes(localVideoHash);
    };
    if (await hasExactVideoAttachment()) {
      await input
        .evaluate((element) =>
          element.removeAttribute("data-dramaflow-fixed-video-input"),
        )
        .catch(() => undefined);
      return true;
    }
    const fingerprint = async () =>
      composer.evaluate((element) => {
        const descendants = Array.from(element.querySelectorAll("*"));
        return {
          descendantCount: descendants.length,
          imageCount: element.querySelectorAll("img").length,
          videoCount: element.querySelectorAll("video").length,
          backgroundImageCount: descendants.filter(
            (node) => globalThis.getComputedStyle(node).backgroundImage !== "none",
          ).length,
          htmlLength: element.innerHTML.length,
        };
      });
    const before = await fingerprint();
    const chooserPromise = page.waitForEvent("filechooser", {
      timeout: 10_000,
    });
    await input.evaluate((element) => {
      (element as HTMLInputElement).click();
    });
    const chooser = await chooserPromise;
    await chooser.setFiles(fixedVideoPath);

    const fileName = basename(fixedVideoPath);
    const deadline = Date.now() + 90_000;
    let changedCount = 0;
    while (Date.now() < deadline) {
      const [next, composerText, selectedFile] = await Promise.all([
        fingerprint().catch(() => before),
        composer.innerText().catch(() => ""),
        input
          .evaluate(
            (element, expected) =>
              (element as HTMLInputElement).files?.[0]?.name === expected,
            fileName,
          )
          .catch(() => false),
      ]);
      const changed =
        next.videoCount > before.videoCount ||
        next.imageCount > before.imageCount ||
        next.backgroundImageCount > before.backgroundImageCount ||
        next.descendantCount > before.descendantCount + 2 ||
        next.htmlLength > before.htmlLength + 120;
      changedCount = changed ? changedCount + 1 : 0;
      const send = await this.sendButton(page, prompt);
      if (
        (await hasExactVideoAttachment()) ||
        changedCount >= 2 ||
        composerText.includes(fileName) ||
        (selectedFile && send && (await send.isEnabled().catch(() => false)))
      ) {
        await input
          .evaluate((element) =>
            element.removeAttribute("data-dramaflow-fixed-video-input"),
          )
          .catch(() => undefined);
        return true;
      }
      await page.waitForTimeout(300);
    }
    throw new PlatformError(
      "SITE_CHANGED",
      `即梦未确认固定视频已上传：${fileName}`,
    );
  }

  private async insertMentionTokensOnce(
    page: Page,
    prompt: Locator,
    document: JimengPromptDocument,
  ) {
    let activePrompt = prompt;
    const mentionTagSelector = [
      ".node-subject-mention-tag",
      '[data-type*="subject"]',
      "[data-mention-id]",
      "[data-subject-id]",
      'span[contenteditable="false"]',
    ].join(",");
    const keepActivePrompt = async () => {
      if (await activePrompt.isVisible().catch(() => false)) {
        return activePrompt;
      }
      return this.promptInput(page);
    };
    const removeTrailingMentionQuery = async (name: string) => {
      await page.keyboard.press("Escape").catch(() => undefined);
      const selected = await activePrompt.evaluate((element, expected) => {
        const walker = globalThis.document.createTreeWalker(
          element,
          NodeFilter.SHOW_TEXT,
        );
        const textNodes: Node[] = [];
        let node = walker.nextNode();
        while (node) {
          textNodes.push(node);
          node = walker.nextNode();
        }
        for (let index = textNodes.length - 1; index >= 0; index -= 1) {
          const textNode = textNodes[index]!;
          const value = textNode.textContent ?? "";
          const exact = value.lastIndexOf(`@${expected}`);
          const queryStart = exact >= 0 ? exact : value.lastIndexOf("@");
          if (queryStart < 0) continue;
          (element as HTMLElement).focus();
          const range = globalThis.document.createRange();
          range.setStart(textNode, queryStart);
          range.setEnd(textNode, value.length);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          return true;
        }
        return false;
      }, name);
      if (selected) {
        // Backspace against a DOM Range is not reliable in ProseMirror: it can
        // leave the last one or two query characters behind (for example
        // `@柳叶`). Replace the selected query with a real whitespace
        // transaction instead. The following prompt segment already owns its
        // punctuation, so one harmless separator is the cleanest skip state.
        await page.keyboard.insertText(" ");
      }
      await activePrompt.evaluate((element) => {
        (element as HTMLElement).focus();
        const range = globalThis.document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
    };
    if (/[\r\n]/.test(document.text)) {
      throw new PlatformError(
        "PARAMETER",
        "即梦提示词仍含换行，已阻止回车误触发送",
      );
    }
    const segments: string[] = [];
    let textCursor = 0;
    for (const mention of document.mentions) {
      const placeholderIndex = document.text.indexOf(
        mention.placeholder,
        textCursor,
      );
      if (placeholderIndex < 0) {
        throw new PlatformError(
          "PARAMETER",
          `提示词中找不到“${mention.assetName}”的素材占位位置`,
        );
      }
      segments.push(document.text.slice(textCursor, placeholderIndex));
      textCursor = placeholderIndex + mention.placeholder.length;
    }
    segments.push(document.text.slice(textCursor));
    const skippedMentionIds = new Set<string>();
    // Asset-library preflight searches leave detached mention popovers alive
    // even after the editor is cleared. If those stale lists survive into
    // assembly, Jimeng can apply a click to the hidden composer and replace a
    // previously inserted tag. Close every preflight layer first so each
    // token is selected from the one popup owned by the active composer.
    for (let index = 0; index < 4; index += 1) {
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(80);
    }
    await activePrompt.fill(segments[0] ?? "");
    // Build left to right and keep ProseMirror's own model-side selection at
    // the end of the single paragraph. The @ query has no text after it, which
    // is required for Jimeng to keep its candidate menu open.
    for (
      let mentionIndex = 0;
      mentionIndex < document.mentions.length;
      mentionIndex += 1
    ) {
      const mention = document.mentions[mentionIndex]!;
      await activePrompt.evaluate((element) => {
        (element as HTMLElement).focus();
        const range = globalThis.document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      if (mentionIndex > 0) {
        // ProseMirror represents an inserted subject as an atomic node. Its
        // DOM range may visually be at the end while the model selection is
        // still on the left edge of that atom. Move through the model boundary
        // before creating the next query so `@角色名` cannot become `角色名@`.
        await page.keyboard.press("End");
        await page.keyboard.press("ArrowRight");
      }
      await page.keyboard.press("Escape").catch(() => undefined);
      // Capture the editor baseline before opening/scanning Jimeng's
      // virtualized subject list. Reading the editor after locating a row can
      // give the list enough time to unmount that row before the click.
      const beforeTagCount = await activePrompt
        .locator(mentionTagSelector)
        .evaluateAll(
          (nodes, expected) =>
            nodes.filter((node) => {
              const text = node.textContent?.replace(/\s+/g, "").trim();
              if (!text) return false;
              return expected.referenceMode === "audio_subject"
                ? text === expected.assetName
                : text === expected.assetName;
            }).length,
          {
            assetName: mention.assetName,
            entityName: mention.entityName,
            referenceMode: mention.referenceMode,
          },
        )
        .catch(() => 0);
      const beforeTotalTagCount = await activePrompt
        .locator(mentionTagSelector)
        .count()
        .catch(() => 0);
      // Open through the focused editor first and fall back to the composer's
      // own @ toolbar button when typing alone does not mount the popup. Do not
      // reset the range after this call; the query must continue from the
      // popup's live ProseMirror selection.
      await activePrompt.pressSequentially(" ", { delay: 80 });
      await this.openMentionMenu(page, activePrompt);
      // Jimeng's current composer filters subjects as the user types
      // `@名称`. Query the exact target first instead of walking the full
      // virtualized library (which can contain hundreds of assets). Scrolling
      // remains inside subjectOptionForMention as a fallback for older builds.
      await page.keyboard.insertText(mention.assetName);
      const typedFinalCharacter = [...mention.assetName].at(-1);
      if (typedFinalCharacter) {
        await page.keyboard.press("Backspace");
        await activePrompt.pressSequentially(typedFinalCharacter, {
          delay: 60,
        });
      }
      await page.waitForTimeout(180);
      let option: Locator | null = await this.subjectOptionForMention(
        page,
        mention,
        4_000,
      );
      if (!option) {
        await page.waitForTimeout(500);
        option = await this.subjectOptionForMention(page, mention, 8_000);
      }
      if (!option) {
        // Jimeng's fuzzy filter occasionally hides an exact full-name match
        // but reveals it as soon as the user deletes the final 1–3 characters.
        // Reproduce that proven interaction before rebuilding the query.
        const nameCharacters = [...mention.assetName];
        let removedSuffix = "";
        for (
          let backoff = 1;
          backoff <= Math.min(3, Math.max(0, nameCharacters.length - 1)) &&
          !option;
          backoff += 1
        ) {
          const removed = nameCharacters[nameCharacters.length - backoff];
          if (!removed) break;
          removedSuffix = `${removed}${removedSuffix}`;
          await page.keyboard.press("Backspace");
          await page.waitForTimeout(180);
          option = await this.subjectOptionForMention(
            page,
            mention,
            1_500,
          );
        }
        if (!option && removedSuffix) {
          // Restore the exact query before the normal local retry selects and
          // replaces it. Retype the final character to wake the async filter.
          await page.keyboard.insertText(removedSuffix);
          const restoredFinal = [...removedSuffix].at(-1);
          if (restoredFinal) {
            await page.keyboard.press("Backspace");
            await activePrompt.pressSequentially(restoredFinal, {
              delay: 60,
            });
          }
          await page.waitForTimeout(180);
        }
      }
      if (!option) {
        // Jimeng occasionally closes the subject popup while leaving the
        // literal `@素材名` in ProseMirror. Rebuild only that trailing query
        // and search again. This applies equally to roles, scenes and images.
        // For character images with versioned library names (for example
        // `小肥_图片_v02`), first use the shorter semantic name to wake the
        // picker. The option matcher still selects the exact full asset name,
        // so this cannot accidentally choose the same-name audio role.
        if (
          mention.kind === "character" &&
          mention.entityName !== mention.assetName
        ) {
          const selectedFullQuery = await activePrompt.evaluate(
            (element) => {
              const walker = globalThis.document.createTreeWalker(
                element,
                NodeFilter.SHOW_TEXT,
              );
              const matches: Array<{
                node: Node;
                index: number;
                length: number;
              }> = [];
              let node = walker.nextNode();
              while (node) {
                const value = node.textContent ?? "";
                const match = value.match(/@[^@\s，、。；：]*\s*$/u);
                if (match?.index != null) {
                  matches.push({
                    node,
                    index: match.index,
                    length: match[0].length,
                  });
                }
                node = walker.nextNode();
              }
              const match = matches.at(-1);
              if (!match) return false;
              (element as HTMLElement).focus();
              const range = globalThis.document.createRange();
              range.setStart(match.node, match.index);
              range.setEnd(match.node, match.index + match.length);
              const selection = window.getSelection();
              selection?.removeAllRanges();
              selection?.addRange(range);
              return true;
            },
          );
          if (selectedFullQuery) {
            // A DOM-selected query followed by Backspace can leave the final
            // version digit in ProseMirror (`...小肥 2<tag>`). Replacing it
            // with visible whitespace commits the whole Range atomically.
            await page.keyboard.insertText(" ");
            await this.openMentionMenu(page, activePrompt);
            await page.keyboard.insertText(mention.entityName);
            const semanticFinal = [...mention.entityName].at(-1);
            if (semanticFinal) {
              await page.keyboard.press("Backspace");
              await activePrompt.pressSequentially(semanticFinal, {
                delay: 80,
              });
            }
            await page.waitForTimeout(350);
            option = await this.subjectOptionForMention(
              page,
              mention,
              5_000,
            );
          }
        }
        const localRetries = mention.kind === "character" ? 8 : 2;
        for (let retry = 0; retry < localRetries && !option; retry += 1) {
          const selectedLiteralQuery = await activePrompt.evaluate(
            (element, name) => {
              const query = `@${name}`;
              const walker = globalThis.document.createTreeWalker(
                element,
                NodeFilter.SHOW_TEXT,
              );
              const matches: Array<{
                node: Node;
                index: number;
                length: number;
              }> = [];
              let node = walker.nextNode();
              while (node) {
                const value = node.textContent ?? "";
                const exactIndex = value.lastIndexOf(query);
                const trailing = value.match(/@[^@\s，、。；：]*\s*$/u);
                if (exactIndex >= 0) {
                  matches.push({
                    node,
                    index: exactIndex,
                    length: query.length,
                  });
                } else if (trailing?.index != null) {
                  matches.push({
                    node,
                    index: trailing.index,
                    length: trailing[0].length,
                  });
                }
                node = walker.nextNode();
              }
              const match = matches.at(-1);
              if (!match) return false;
              (element as HTMLElement).focus();
              const range = globalThis.document.createRange();
              range.setStart(match.node, match.index);
              range.setEnd(match.node, match.index + match.length);
              const selection = window.getSelection();
              selection?.removeAllRanges();
              selection?.addRange(range);
              return true;
            },
            mention.assetName,
          );
          if (!selectedLiteralQuery) break;
          // Replace the selected stale query atomically. Backspace can remove
          // all but the final character when ProseMirror remaps a DOM Range.
          await page.keyboard.insertText(" ");
          await activePrompt.evaluate((element) => {
            (element as HTMLElement).focus();
            const range = globalThis.document.createRange();
            range.selectNodeContents(element);
            range.collapse(false);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
          });
          await activePrompt.pressSequentially("@", { delay: 80 });
          await page.waitForTimeout(120 + retry * 100);
          await page.keyboard.insertText(mention.assetName);
          const finalCharacter = [...mention.assetName].at(-1);
          if (finalCharacter) {
            await page.keyboard.press("Backspace");
            await activePrompt.pressSequentially(finalCharacter, {
              delay: 60,
            });
          }
          await page.waitForTimeout(220 + retry * 120);
          option = await this.subjectOptionForMention(
            page,
            mention,
            2_500,
          );
        }
      }
      if (!option && mention.kind === "character") {
        const selectedBrokenQuery = await activePrompt.evaluate(
          (element, name) => {
            const walker = globalThis.document.createTreeWalker(
              element,
              NodeFilter.SHOW_TEXT,
            );
            const matches: Array<{
              node: Node;
              index: number;
              length: number;
            }> = [];
            let node = walker.nextNode();
            while (node) {
              const value = node.textContent ?? "";
              for (const broken of [`${name} @`, `${name}@`]) {
                const index = value.lastIndexOf(broken);
                if (index >= 0) {
                  matches.push({
                    node,
                    index,
                    length: broken.length,
                  });
                }
              }
              node = walker.nextNode();
            }
            const match = matches.at(-1);
            if (!match) return false;
            (element as HTMLElement).focus();
            const range = globalThis.document.createRange();
            range.setStart(match.node, match.index);
            range.setEnd(match.node, match.index + match.length);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            return true;
          },
          mention.assetName,
        );
        if (selectedBrokenQuery) {
          await page.keyboard.insertText(` @${mention.assetName}`);
          const finalCharacter = [...mention.assetName].at(-1);
          if (finalCharacter) {
            await page.keyboard.press("Backspace");
            await activePrompt.pressSequentially(finalCharacter, {
              delay: 80,
            });
          }
          await page.waitForTimeout(1_200);
          option = await this.subjectOptionForMention(
            page,
            mention,
            8_000,
          );
        }
      }
      if (!option) {
        if (mention.kind !== "character") {
          await removeTrailingMentionQuery(mention.assetName);
          skippedMentionIds.add(mention.assetId);
          document.omittedReferences.push({
            entityName: mention.entityName,
            kind: mention.kind,
          });
          await page.keyboard.insertText(segments[mentionIndex + 1] ?? "");
          continue;
        }
        throw new PlatformError(
          "SITE_CHANGED",
          `即梦 @ 素材列表中未找到刚刚确认的“${mention.assetName}”`,
        );
      }
      // Filter the active composer's own popup before selection. Keyboard
      // confirmation is then bound to this ProseMirror selection and cannot
      // accidentally click the synchronized mirror popup.
      const closestExactOption = async (candidateIndex = 0) => {
        const promptBox = await activePrompt.boundingBox().catch(() => null);
        if (!promptBox) return null;
        const rows = page.locator('[role="option"]');
        const matches: Array<{ locator: Locator; distance: number }> = [];
        for (let rowIndex = 0; rowIndex < (await rows.count()); rowIndex += 1) {
          const row = rows.nth(rowIndex);
          if (!(await row.isVisible().catch(() => false))) continue;
          const text = ((await row.innerText().catch(() => "")) || "")
            .replace(/\s+/g, "")
            .trim();
          const name = text.replace(/我的音色\d*$/u, "").trim();
          const rowMatches =
            mention.referenceMode === "audio_subject"
              ? name === mention.assetName ||
                name === `${mention.assetName}${mention.assetName}`
              : name === mention.assetName &&
                !/音色|voice/i.test(text);
          if (!rowMatches) continue;
          const box = await row.boundingBox().catch(() => null);
          if (!box) continue;
          const insideVisiblePopup = await row
            .evaluate((element) => {
              const rect = element.getBoundingClientRect();
              const list = element.closest('[role="listbox"]');
              const clip = list?.getBoundingClientRect();
              if (!clip) return false;
              const centerX = rect.left + rect.width / 2;
              const centerY = rect.top + rect.height / 2;
              return (
                centerX >= Math.max(0, clip.left) &&
                centerX <= Math.min(window.innerWidth, clip.right) &&
                centerY >= Math.max(0, clip.top) &&
                centerY <= Math.min(window.innerHeight, clip.bottom)
              );
            })
            .catch(() => false);
          if (!insideVisiblePopup) continue;
          const distance =
            Math.abs(box.x - promptBox.x) +
            Math.abs(box.y + box.height - promptBox.y) * 0.1;
          matches.push({ locator: row, distance });
        }
        matches.sort((left, right) => left.distance - right.distance);
        return matches.length
          ? matches[candidateIndex % matches.length]!.locator
          : null;
      };
      let selected = false;
      const clickDiagnostics: Array<Record<string, unknown>> = [];
      const clickFreshExactOptionDom = async () => {
        const promptBox = await activePrompt.boundingBox().catch(() => null);
        if (!promptBox) return false;
        // The filtered subject list is virtualized and refreshes on a short
        // cadence. Locate and click the currently rendered exact-name row in
        // one page-context turn so no protocol wait can leave us holding a
        // recycled option node.
        const clicked = await page
          .locator('[role="option"]')
          .evaluateAll(
            (
              nodes,
              expected: {
                name: string;
                referenceMode: JimengMention["referenceMode"];
                promptBox: { x: number; y: number; width: number; height: number };
              },
            ) => {
              const candidates = nodes
                .map((node) => {
                  const rawText = (
                    (node as HTMLElement).innerText ??
                    node.textContent ??
                    ""
                  )
                    .replace(/\s+/gu, "")
                    .trim();
                  const name = rawText.replace(/我的音色\d*$/u, "").trim();
                  const rect = node.getBoundingClientRect();
                  const list = node.closest('[role="listbox"]');
                  const clip = list?.getBoundingClientRect();
                  const matches =
                    expected.referenceMode === "audio_subject"
                      ? name === expected.name ||
                        name === `${expected.name}${expected.name}`
                      : name === expected.name &&
                        !/音色|voice/iu.test(rawText);
                  if (!matches || !clip || rect.width <= 0 || rect.height <= 0) {
                    return null;
                  }
                  const x = rect.left + rect.width / 2;
                  const y = rect.top + rect.height / 2;
                  if (
                    x < Math.max(0, clip.left) ||
                    x > Math.min(window.innerWidth, clip.right) ||
                    y < Math.max(0, clip.top) ||
                    y > Math.min(window.innerHeight, clip.bottom)
                  ) {
                    return null;
                  }
                  return {
                    node: node as HTMLElement,
                    rawText,
                    exact: name === expected.name,
                    distance:
                      Math.abs(
                        x -
                          (expected.promptBox.x + expected.promptBox.width / 2),
                      ) + Math.abs(y - expected.promptBox.y) * 0.1,
                  };
                })
                .filter(
                  (item): item is NonNullable<typeof item> => Boolean(item),
                )
                .sort(
                  (left, right) =>
                    Number(right.exact) - Number(left.exact) ||
                    left.distance - right.distance,
                );
              const candidate = candidates[0];
              if (!candidate) return null;
              candidate.node.click();
              return candidate.rawText;
            },
            {
              name: mention.assetName,
              referenceMode: mention.referenceMode,
              promptBox,
            },
          )
          .catch(() => null);
        if (!clicked) return false;
        clickDiagnostics.push({
          attempt: "fresh-exact-dom",
          text: clicked,
        });
        return true;
      };
      const clickFreshExactOption = async () => {
        const promptBox = await activePrompt.boundingBox().catch(() => null);
        if (!promptBox) return false;
        // Jimeng recycles option DOM nodes after the list scrolls. Resolve the
        // currently visible row and its screen coordinates in one browser
        // evaluation, then click those coordinates immediately. Returning a
        // Locator here is unsafe: by the next protocol round-trip the same DOM
        // node may already represent `${name}_图片` or another asset.
        const candidates = await page
          .locator('[role="option"]')
          .evaluateAll(
            (
              nodes,
              expected: {
                name: string;
                referenceMode: JimengMention["referenceMode"];
                promptBox: { x: number; y: number; width: number; height: number };
              },
            ) =>
              nodes
                .map((node) => {
                  const rawText = (
                    (node as HTMLElement).innerText ??
                    node.textContent ??
                    ""
                  )
                    .replace(/\s+/gu, "")
                    .trim();
                  const name = rawText.replace(/我的音色\d*$/u, "").trim();
                  const rect = node.getBoundingClientRect();
                  const list = node.closest('[role="listbox"]');
                  const clip = list?.getBoundingClientRect();
                  const matches =
                    expected.referenceMode === "audio_subject"
                      ? name === expected.name ||
                        name === `${expected.name}${expected.name}`
                      : name === expected.name &&
                        !/音色|voice/iu.test(rawText);
                  if (!matches || !clip || rect.width <= 0 || rect.height <= 0) {
                    return null;
                  }
                  const x = rect.left + rect.width / 2;
                  const y = rect.top + rect.height / 2;
                  if (
                    x < Math.max(0, clip.left) ||
                    x > Math.min(window.innerWidth, clip.right) ||
                    y < Math.max(0, clip.top) ||
                    y > Math.min(window.innerHeight, clip.bottom)
                  ) {
                    return null;
                  }
                  return {
                    x,
                    y,
                    rawText,
                    exact: name === expected.name,
                    distance:
                      Math.abs(x - (expected.promptBox.x + expected.promptBox.width / 2)) +
                      Math.abs(y - expected.promptBox.y) * 0.1,
                  };
                })
                .filter(
                  (item): item is NonNullable<typeof item> => Boolean(item),
                )
                .sort(
                  (left, right) =>
                    Number(right.exact) - Number(left.exact) ||
                    left.distance - right.distance,
                ),
            {
              name: mention.assetName,
              referenceMode: mention.referenceMode,
              promptBox,
            },
          )
          .catch(() => [] as Array<{ x: number; y: number; rawText: string }>);
        const candidate = candidates[0];
        if (!candidate) return false;
        clickDiagnostics.push({
          attempt: "fresh-exact-coordinate",
          text: candidate.rawText,
          x: candidate.x,
          y: candidate.y,
        });
        await page.mouse.click(candidate.x, candidate.y);
        return true;
      };
      const clickAttempts = mention.kind === "character" ? 6 : 3;
      for (let attempt = 0; attempt < clickAttempts && !selected; attempt += 1) {
        const current =
          attempt === 0
            ? option
            : ((await closestExactOption(attempt)) ??
              (await this.subjectOptionForMention(page, mention, 1_500)));
        if (!current) continue;
        try {
          // Jimeng's option handler depends on a real pointer sequence. A DOM
          // click (and, in some builds, Locator.click) can close the virtual
          // list without committing the mention. Click the visible row's
          // screen centre with Playwright's mouse, matching the user's proven
          // manual interaction. Never use Enter here: if the popup refreshes
          // between lookup and keydown, Jimeng sends the half-assembled prompt.
          if (attempt === 0) {
            // Commit during the current refresh frame. Waiting here used to
            // let Jimeng recycle `张煜` into another option before the click.
            // Keep the coordinate path only as a fallback for older builds.
            if (
              !(await clickFreshExactOptionDom()) &&
              !(await clickFreshExactOption())
            ) {
              throw new Error("没有可见的精确素材候选行");
            }
          } else {
            await current.scrollIntoViewIfNeeded({ timeout: 3_000 });
            clickDiagnostics.push(
              await current
                .evaluate((element, currentAttempt) => {
                  const rect = element.getBoundingClientRect();
                  const list = element.closest('[role="listbox"]');
                  const listRect = list?.getBoundingClientRect();
                  return {
                    attempt: currentAttempt,
                    text: element.textContent?.replace(/\s+/gu, " ").trim(),
                    className: element.className,
                    rect: {
                      x: rect.x,
                      y: rect.y,
                      width: rect.width,
                      height: rect.height,
                    },
                    listRect: listRect
                      ? {
                          x: listRect.x,
                          y: listRect.y,
                          width: listRect.width,
                          height: listRect.height,
                        }
                      : null,
                  };
                }, attempt)
                .catch(() => ({ attempt, detached: true })),
            );
            const clickBox = await current.boundingBox();
            if (!clickBox) throw new Error("候选素材没有可点击区域");
            await page.mouse.click(
              clickBox.x + clickBox.width / 2,
              clickBox.y + clickBox.height / 2,
            );
          }
        } catch {
          // A final DOM-event fallback covers builds whose option is visible
          // but overlaid by the virtual list's transient scroll layer.
          await current
            .evaluate((element) => {
              for (const type of [
                "pointerdown",
                "mousedown",
                "pointerup",
                "mouseup",
                "click",
              ]) {
                element.dispatchEvent(
                  new MouseEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    view: window,
                  }),
                );
              }
            })
            .catch(() => undefined);
        } finally {
          await this.setMentionSelectionGuard(page, false).catch(
            () => undefined,
          );
        }
        await page.waitForTimeout(200);
        const editor = await keepActivePrompt();
        if (editor) {
          selected = await editor
            .locator(mentionTagSelector)
            .evaluateAll(
              (nodes, expected) => {
                const matchingCount = nodes.filter((node) => {
                  const text = node.textContent?.replace(/\s+/g, "").trim();
                  if (!text) return false;
                  return expected.referenceMode === "audio_subject"
                    ? text === expected.assetName
                    : text === expected.assetName;
                }).length;
                return (
                  matchingCount > expected.before &&
                  nodes.length > expected.beforeTotal
                );
              },
              {
                assetName: mention.assetName,
                entityName: mention.entityName,
                referenceMode: mention.referenceMode,
                before: beforeTagCount,
                beforeTotal: beforeTotalTagCount,
              },
            );
        }
        if (!selected) {
          await page.waitForTimeout(150 * (attempt + 1));
        }
      }
      if (!selected) {
        if (mention.kind !== "character") {
          await removeTrailingMentionQuery(mention.assetName);
          skippedMentionIds.add(mention.assetId);
          document.omittedReferences.push({
            entityName: mention.entityName,
            kind: mention.kind,
          });
          await page.keyboard.insertText(segments[mentionIndex + 1] ?? "");
          continue;
        }
        const visibleOptions = await page
          .locator('[role="option"]')
          .evaluateAll((nodes) =>
            nodes
              .map((node) => {
                const rect = node.getBoundingClientRect();
                return {
                  text: node.textContent?.replace(/\s+/gu, " ").trim(),
                  x: rect.x,
                  y: rect.y,
                  width: rect.width,
                  height: rect.height,
                };
              })
              .filter(
                (item) =>
                  item.width > 0 &&
                  item.height > 0 &&
                  item.x < window.innerWidth &&
                  item.y < window.innerHeight,
              )
              .slice(0, 80),
          )
          .catch(() => []);
        const diagnostic = await activePrompt
          .evaluate((element) => ({
            text: element.textContent,
            html: element.innerHTML,
          }))
          .catch(() => null);
        console.error(
          "[jimeng mention commit failed]",
          JSON.stringify({
            assetName: mention.assetName,
            referenceMode: mention.referenceMode,
            diagnostic,
            visibleOptions,
            clickDiagnostics,
          }),
        );
        throw new PlatformError(
          "SITE_CHANGED",
          `即梦 @ 素材“${mention.assetName}”在列表刷新时反复失效`,
        );
      }
      // Selecting from Jimeng's complete bare-@ list sometimes inserts the
      // subject tag but leaves the trigger character immediately before it
      // (`角色名 @<subject-tag>`). Besides being visible prompt noise, that
      // makes the semantic-placement audit correctly reject the token. Remove
      // exactly that orphan trigger through a real editor deletion so the
      // ProseMirror model and DOM stay in sync; never touch an @ elsewhere.
      const selectedOrphanTrigger = await activePrompt
        .evaluate(
          (element, expected) => {
            const tags = Array.from(
              element.querySelectorAll(".node-subject-mention-tag"),
            ).filter(
              (tag) =>
                tag.textContent?.replace(/\s+/gu, "").trim() ===
                expected.assetName,
            );
            const tag = tags.at(-1);
            const previous = tag?.previousSibling;
            if (!tag || !previous || previous.nodeType !== Node.TEXT_NODE) {
              return false;
            }
            const value = previous.textContent ?? "";
            const semanticLabel = expected.remoteOnly
              ? "固定视频参考："
              : expected.kind === "primary"
                ? "故事分镜参考图："
                : expected.entityName;
            // Jimeng may commit the subject atom while retaining either only
            // the trigger (`@`) or the whole typed query (`@assetName`) in the
            // preceding text node. The latter makes the tag look present but
            // no longer immediately follows the semantic entity name.
            const literalQueries = [
              `@${expected.assetName}`,
              `@${expected.entityName}`,
            ].sort((left, right) => right.length - left.length);
            const literalMatch = literalQueries
              .map((query) => ({ query, index: value.lastIndexOf(query) }))
              .filter((item) => item.index >= 0)
              .sort((left, right) => right.index - left.index)[0];
            const literalTail = literalMatch
              ? value.slice(literalMatch.index + literalMatch.query.length)
              : null;
            // A recycled popup can commit after only part of the query has
            // reached ProseMirror (for example `@沈` before the 沈酥月 tag).
            // Remove any trailing mention-query fragment directly adjacent
            // to the committed atom, not only an exact full-name literal.
            const match = value.match(/@[^@\s，、。；：]*\s*$/u);
            let start =
              literalMatch && literalTail?.trim() === ""
                ? literalMatch.index
                : match?.index;
            // A successful mention commit can consume the @ query while
            // leaving a short suffix such as the final version digit. The tag
            // belongs immediately after its semantic label, so trim any
            // residue between that last label and the atom as a local repair.
            const semanticIndex = value.lastIndexOf(semanticLabel);
            if (semanticIndex >= 0) {
              const semanticEnd = semanticIndex + semanticLabel.length;
              const residue = value.slice(semanticEnd);
              if (residue.trim()) start = semanticEnd;
            }
            if (start == null) return false;
            (element as HTMLElement).focus();
            const range = globalThis.document.createRange();
            range.setStart(previous, start);
            range.setEnd(previous, value.length);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            return true;
          },
          {
            assetName: mention.assetName,
            entityName: mention.entityName,
            kind: mention.kind,
            remoteOnly: Boolean(mention.remoteOnly),
          },
        )
        .catch(() => false);
      if (selectedOrphanTrigger) {
        // Backspace next to a ProseMirror atom can turn the DOM range into a
        // node selection and delete the newly inserted subject instead of the
        // stale trigger/query. Replacing the selected text with whitespace
        // produces a normal transaction and cannot remove the adjacent tag.
        await page.keyboard.insertText(" ");
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(150);
      const refreshed = await keepActivePrompt();
      if (!refreshed) {
        throw new PlatformError(
          "SITE_CHANGED",
          "插入 @ 素材后即梦提示词编辑器消失",
        );
      }
      activePrompt = refreshed;
      await activePrompt.evaluate((element) => {
        (element as HTMLElement).focus();
        const range = globalThis.document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      await page.keyboard.insertText(segments[mentionIndex + 1] ?? "");
    }
    if (skippedMentionIds.size) {
      document.mentions = document.mentions.filter(
        (mention) => !skippedMentionIds.has(mention.assetId),
      );
    }
    const result = await activePrompt.evaluate(
      (
        element,
        expected: Array<{
          name: string;
          semanticName: string;
          kind: JimengMention["kind"];
          remoteOnly: boolean;
        }>,
      ) => {
        const tags = Array.from(
          element.querySelectorAll(".node-subject-mention-tag"),
        );
        const labels = tags.map((node) => node.textContent?.trim() ?? "");
        const unused = [...tags];
        const placements = expected.map(
          ({ name, semanticName, kind, remoteOnly }) => {
          const tagIndex = unused.findIndex(
            (tag) => tag.textContent?.trim() === name,
          );
          if (tagIndex < 0) {
            return {
              name,
              kind,
              heading: null,
              semanticMatched: false,
            };
          }
          const [tag] = unused.splice(tagIndex, 1);
          // Keep this normalization inline. Helper functions declared inside
          // Playwright evaluate callbacks are instrumented by tsx/esbuild as
          // `__name(...)`, but that helper does not exist in the browser.
          const preceding = (tag.previousSibling?.textContent ?? "")
            .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "")
            .replace(/\u00A0/gu, " ")
            .replace(/\s+/gu, " ")
            .trimEnd();
          const semanticLabel = remoteOnly
            ? "固定视频参考："
            : kind === "primary"
              ? "故事分镜参考图："
              : semanticName;
          const paragraph = tag.closest("p");
          let localTextBefore = "";
          if (paragraph) {
            const localRange = globalThis.document.createRange();
            localRange.setStart(paragraph, 0);
            localRange.setEndBefore(tag);
            localTextBefore = localRange
              .toString()
              .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "")
              .replace(/\u00A0/gu, " ")
              .replace(/\s+/gu, " ")
              .trimEnd();
          }
          const previousBlockText =
            paragraph && !localTextBefore.trim()
              ? (paragraph.previousElementSibling?.textContent ?? "")
                  .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "")
                  .replace(/\u00A0/gu, " ")
                  .replace(/\s+/gu, " ")
                  .trimEnd()
              : "";
          const range = globalThis.document.createRange();
          range.setStart(element, 0);
          range.setEndBefore(tag);
          const textBefore = range
            .toString()
            .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "")
            .replace(/\u00A0/gu, " ")
            .replace(/\s+/gu, " ")
            .trimEnd();
          const semanticContext =
            previousBlockText || localTextBefore || textBefore;
          const headings = Array.from(
            semanticContext.matchAll(/【([^】]+)】/g),
          );
          const heading = headings.at(-1)?.[1] ?? null;
          const expectedHeading =
            kind === "scene"
              ? "场景描述"
              : kind === "character"
                ? "出场人物"
                : kind === "prop"
                  ? "出场道具"
                  : null;
          return {
            name,
            kind,
            heading,
            semanticMatched:
              (preceding.endsWith(semanticLabel) ||
                localTextBefore.endsWith(semanticLabel) ||
                previousBlockText.endsWith(semanticLabel) ||
                textBefore.endsWith(semanticLabel)) &&
              (kind === "primary" || heading === expectedHeading),
          };
          },
        );
        const misplaced = placements
          .filter((item) => !item.semanticMatched)
          .map((item) => item.name);
        return {
          labels,
          text: element.textContent ?? "",
          html: element.innerHTML,
          placements,
          missing: expected
            .map((item) => item.name)
            .filter(
              (name) => !labels.some((label) => label === name),
            ),
          misplaced,
        };
      },
      document.mentions.map((mention) => ({
        name: mention.assetName,
        semanticName: mention.entityName,
        kind: mention.kind,
        remoteOnly: Boolean(mention.remoteOnly),
      })),
    );
    if (
      result.missing.length ||
      result.misplaced.length ||
      result.text.includes(MENTION_PLACEHOLDER_PREFIX)
    ) {
      console.error(
        "[jimeng mention placement failed]",
        JSON.stringify({
          missing: result.missing,
          misplaced: result.misplaced,
          placements: result.placements,
          text: result.text,
          html: result.html,
        }),
      );
      const detail = result.missing.length
        ? `缺少：${result.missing.join("、")}`
        : result.misplaced.length
          ? `未紧跟对应实体文字：${result.misplaced.join("、")}`
          : "仍有占位符";
      throw new PlatformError(
        "SITE_CHANGED",
        `即梦富文本素材绑定校验失败：${detail}`,
      );
    }
    return { ...result, prompt: activePrompt };
  }

  private async insertMentionTokens(
    page: Page,
    prompt: Locator,
    document: JimengPromptDocument,
  ) {
    // Each mention now repairs its own trailing `@素材名` query in place.
    // Never clear and rebuild the complete prompt because one picker refresh
    // failed: that discards already committed tags and repeats every upload.
    return this.insertMentionTokensOnce(page, prompt, document);
  }

  private async syncDocumentAssets(
    page: Page,
    prompt: Locator,
    document: JimengPromptDocument,
    projectId: string,
    accountId: JimengAccountId,
  ) {
    const reusableMentions = document.mentions.filter(
      (mention) => !mention.remoteOnly,
    );
    this.prepareAssetLibraryNames(projectId, reusableMentions, accountId);
    const audioSubjects = reusableMentions.filter(
      (mention) => mention.referenceMode === "audio_subject",
    );
    const imageReferences = reusableMentions.filter(
      (mention) => mention.referenceMode === "image",
    );
    const subjectSync = await this.ensureSubjects(
      page,
      prompt,
      audioSubjects,
      projectId,
      accountId,
    );
    const imageSync = await this.ensureImageReferences(
      page,
      (await this.promptInput(page)) ?? prompt,
      imageReferences,
      projectId,
      accountId,
    );
    return {
      prompt: imageSync.prompt,
      sync: [...subjectSync, ...imageSync.sync],
    };
  }

  async syncAssetLibrary(task: GenerationTask) {
    const page = await this.canvasPage(task.projectId, task.jimengAccountId);
    this.browsers.bindTaskPage(task.id, page);
    await this.browsers.activate(page);
    await this.ensureAgentMode(page);
    const prompt = await this.promptInput(page);
    if (!prompt) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到即梦画布 Agent 模式提示词输入框",
      );
    }
    await this.installSubmissionGuard(page);
    const document = this.promptDocumentForTask(task);
    const result = await this.syncDocumentAssets(
      page,
      prompt,
      document,
      task.projectId,
      task.jimengAccountId,
    );
    await result.prompt.fill("");
    return {
      reused: result.sync
        .filter((item) => item.action === "reused")
        .map((item) => item.assetName),
      uploaded: result.sync
        .filter((item) => item.action === "uploaded")
        .map((item) => item.assetName),
      assets: result.sync,
    };
  }

  async prepareComposer(
    task: GenerationTask,
    options: { applyPreferences?: boolean } = {},
  ) {
    const profile = jimengGenerationProfile(task);
    const page = await this.canvasPage(task.projectId, task.jimengAccountId);
    this.browsers.bindTaskPage(task.id, page);
    await this.browsers.activate(page);
    if (profile === "video_2_5_30s") {
      await this.ensureVideoGenerationMode(page);
    } else {
      await this.ensureAgentMode(page);
    }
    let prompt = await this.promptInput(page);
    if (!prompt) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到即梦画布 Agent 模式提示词输入框",
      );
    }
    await this.installSubmissionGuard(page);
    const preferences =
      options.applyPreferences !== false
        ? profile === "video_2_5_30s"
          ? await this.setSeedance25Preferences(page)
          : await this.setFixedPreferences(page)
        : {
            passed: true,
            message: "本次明确跳过偏好设置",
          };
    const document = this.promptDocumentForTask(task);
    const assetSync = await this.syncDocumentAssets(
      page,
      prompt,
      document,
      task.projectId,
      task.jimengAccountId,
    );
    prompt = assetSync.prompt;
    const fixedReference = document.mentions.find(
      (mention) => mention.remoteOnly,
    );
    const tokenDocument = fixedReference
      ? {
          ...document,
          // The 2-second black video lives only in the reference-material
          // attachment strip. It must not appear as text and must not be an
          // @ mention inside the prompt.
          text: document.text.replace(
            new RegExp(
              `\\s*固定视频参考：\\s*${escapeRegExp(
                fixedReference.placeholder,
              )}`,
            ),
            "",
          ),
          mentions: document.mentions.filter(
            (mention) => !mention.remoteOnly,
          ),
        }
      : document;
    const result = await this.insertMentionTokens(
      page,
      prompt,
      tokenDocument,
    );
    if (fixedReference) {
      // `tokenDocument` may omit a non-character reference that failed three
      // local picker attempts. Mirror that runtime decision back to the audit
      // document while retaining the fixed video attachment record.
      document.mentions = [...tokenDocument.mentions, fixedReference];
    }
    const activeReusableNames = new Set(
      document.mentions
        .filter((mention) => !mention.remoteOnly)
        .map((mention) => mention.assetName),
    );
    const storyboardAttached = document.storyboard
      ? await this.attachStoryboardToComposer(
          page,
          result.prompt,
          document,
        )
      : false;
    const fixedVideoAttached = fixedReference
      ? await this.attachFixedVideoToComposer(
          page,
          result.prompt,
          fixedReference.assetName,
        )
      : false;
    return {
      page,
      prompt: result.prompt,
      document,
      labels: fixedReference
        ? [...result.labels, fixedReference.assetName]
        : result.labels,
      html: result.html,
      placements: result.placements,
      preferences,
      assetSync: assetSync.sync.filter((item) =>
        activeReusableNames.has(item.assetName),
      ),
      storyboardAttached,
      fixedVideoAttached,
      profile,
    };
  }

  async auditSubmission(task: GenerationTask) {
    const packageAudit = auditTaskPackage(task);
    if (!packageAudit.passed) return packageAudit;
    const checks: SubmissionAuditCheck[] = [...packageAudit.checks];
    try {
      const prepared = await this.prepareComposer(task);
      const composerText = await prepared.prompt.innerText().catch(() => "");
      const audioCharacters = prepared.document.mentions.filter(
        (mention) => mention.referenceMode === "audio_subject",
      );
      const imageReferences = prepared.document.mentions.filter(
        (mention) => mention.referenceMode === "image",
      );
      const reusableMentions = prepared.document.mentions.filter(
        (mention) => !mention.remoteOnly,
      );
      const fixedReference = prepared.document.mentions.find(
        (mention) => mention.remoteOnly,
      );
      const sceneMentions = prepared.document.mentions.filter(
        (mention) => mention.kind === "scene",
      );
      const paragraphCount =
        prepared.html.match(/<p(?:\s|>)/gi)?.length ?? 0;
      const hasExplicitLineBreak = /<br\b/i.test(prepared.html);
      const visualReferenceLabel = jimengVisualReferenceLabel(
        prepared.profile,
      );
      checks.push(
        {
          id: "jimeng_asset_library",
          label: "即梦资产库已去重并完成复用",
          passed:
            prepared.assetSync.length ===
            reusableMentions.length,
          message: `复用 ${
            prepared.assetSync.filter((item) => item.action === "reused")
              .length
          } 个，仅新上传 ${
            prepared.assetSync.filter((item) => item.action === "uploaded")
              .length
          } 个`,
        },
        {
          id: "jimeng_preferences",
          label: "即梦固定生成偏好正确",
          passed: prepared.preferences.passed,
          message: prepared.preferences.message,
        },
        {
          id: "jimeng_prompt",
          label: "即梦完整提示词已装配",
          passed:
            (prepared.profile === "video_2_5_30s"
              ? !composerText
                  .trimStart()
                  .startsWith(JIMENG_PROMPT_PREFIX)
              : composerText
                  .trimStart()
                  .startsWith(JIMENG_PROMPT_PREFIX)) &&
            (!prepared.document.storyboard ||
              composerText.includes(visualReferenceLabel)) &&
            paragraphCount >= 1 &&
            paragraphCount <= 3,
          message: `${composerText.length} 字符，${paragraphCount} 个安全段落；${
            prepared.profile === "video_2_5_30s"
              ? "2.5 直送提示词（无2.0前置句）"
              : composerText.trimStart().startsWith(JIMENG_PROMPT_PREFIX)
                ? "2.0固定开头正确"
                : "2.0固定开头缺失"
          }，${visualReferenceLabel.replace(/：$/, "")}标签${
            !prepared.document.storyboard ||
            composerText.includes(visualReferenceLabel)
              ? "正确"
              : "缺失"
          }，富文本占位${hasExplicitLineBreak ? "由即梦生成" : "无"}`,
        },
        {
          id: "jimeng_fixed_reference",
          label:
            prepared.profile === "video_2_5_30s"
              ? "2秒黑屏固定视频已插入"
              : "2.0任务无需2.5固定视频",
          passed:
            prepared.profile !== "video_2_5_30s" ||
            Boolean(
              fixedReference &&
                prepared.fixedVideoAttached &&
                prepared.labels.includes(fixedReference.assetName),
            ),
          message:
            prepared.profile === "video_2_5_30s"
              ? fixedReference?.assetName ?? "未配置固定视频"
              : "沿用Agent 2.0流程",
        },
        {
          id: "jimeng_mentions",
          label: "全部素材已在正确语义位置引用",
          passed:
            prepared.labels.length === prepared.document.mentions.length &&
            new Set(prepared.labels).size ===
              prepared.document.mentions.length,
          message: `${prepared.labels.length}/${prepared.document.mentions.length} 个可复用资产引用`,
        },
        {
          id: "jimeng_scene_mentions",
          label: "场景图已在【场景描述】位置引用",
          passed: sceneMentions.every((mention) =>
            prepared.placements.some(
              (placement) =>
                placement.name === mention.assetName &&
                placement.kind === "scene" &&
                placement.heading === "场景描述" &&
                placement.semanticMatched,
            ),
          ),
          message: sceneMentions.length
            ? `${sceneMentions.length} 个场景素材均须紧跟场景实体`
            : "本 shot 没有场景参考图",
        },
        {
          id: "jimeng_storyboard",
          label: prepared.document.storyboard
            ? "八宫格已从本地上传到当前对话框"
            : "本 shot 未提供八宫格，按规则跳过",
          passed:
            !prepared.document.storyboard ||
            prepared.storyboardAttached,
          message:
            prepared.document.storyboard?.entityName ??
            "继续使用人物、场景与提示词生成",
        },
        {
          id: "jimeng_audio_limit",
          label: "人物音频主体不超过3个",
          passed: audioCharacters.length <= 3,
          message: audioCharacters.length
            ? audioCharacters.map((mention) => mention.entityName).join("、")
            : "没有占用音频主体",
        },
        {
          id: "jimeng_image_references",
          label: "超额人物、场景、道具均使用普通图片",
          passed:
            imageReferences.length + audioCharacters.length ===
            prepared.document.mentions.length,
          message: `${imageReferences.length} 个普通图片参考`,
        },
        {
          id: "jimeng_visual_reference_limit",
          label:
            prepared.profile === "video_2_5_30s"
              ? "Seedance 2.5参考素材不超过50个"
              : "视觉参考图不超过9张",
          passed:
            prepared.document.mentions.length +
              (prepared.document.storyboard ? 1 : 0) <=
            (prepared.profile === "video_2_5_30s"
              ? JIMENG_SEEDANCE25_REFERENCE_LIMIT
              : JIMENG_VISUAL_REFERENCE_LIMIT),
          message: prepared.document.omittedReferences.length
            ? `共 ${
                prepared.document.mentions.length +
                (prepared.document.storyboard ? 1 : 0)
              } 张；按优先级省略道具：${prepared.document.omittedReferences
                .map((item) => item.entityName)
                .join("、")}`
            : `共 ${
              prepared.document.mentions.length +
                (prepared.document.storyboard ? 1 : 0)
              } 个，${
                prepared.profile === "video_2_5_30s"
                  ? "保留全部有效素材"
                  : "无需省略"
              }`,
        },
      );
      const send = await this.sendButton(prepared.page, prepared.prompt);
      checks.push({
        id: "jimeng_send_guard",
        label: "发送锁已安装且未解锁",
        passed: Boolean(send),
        message: send ? "审核通过前回车、表单和发送按钮均被拦截" : "未找到发送按钮",
      });
      const screenshotPath = join(
        APP_DATA_DIR,
        "audits",
        `${task.id}-${Date.now()}.png`,
      );
      mkdirSync(join(APP_DATA_DIR, "audits"), { recursive: true });
      await prepared.page.screenshot({
        path: screenshotPath,
        fullPage: false,
      });
      const passed = checks.every((item) => item.passed);
      if (passed) {
        this.auditedComposers.set(task.id, {
          prepared,
          auditedAt: Date.now(),
          auditedComposerText: composerText,
        });
      }
      return {
        passed,
        checks,
        promptHash: packageAudit.promptHash,
        screenshotPath,
      };
    } catch (error) {
      checks.push({
        id: "jimeng_runtime",
        label: "即梦页面装配审核",
        passed: false,
        message: error instanceof Error ? error.message : String(error),
      });
      return {
        passed: false,
        checks,
        promptHash: packageAudit.promptHash,
        screenshotPath: null,
      };
    }
  }

  async prepareSubmission(task: GenerationTask) {
    const audit = await this.auditSubmission(task);
    const cached = this.auditedComposers.get(task.id);
    this.auditedComposers.delete(task.id);
    if (!audit.passed || !cached) {
      throw new PlatformError(
        "PARAMETER",
        `发送前审核未通过：${audit.checks
          .filter((item) => !item.passed)
          .map((item) => item.message)
          .join("；")}`,
      );
    }
    const prepared = cached.prepared;
    return {
      url: prepared.page.url(),
      assetLabels: [
        ...prepared.labels,
        ...(prepared.document.storyboard
          ? [prepared.document.storyboard.entityName]
          : []),
      ],
      tokenCount:
        prepared.labels.length +
        (prepared.document.storyboard ? 1 : 0),
      audioCharacterLabels: prepared.document.mentions
        .filter((mention) => mention.referenceMode === "audio_subject")
        .map((mention) => mention.entityName),
      imageReferenceLabels: prepared.document.mentions
        .filter((mention) => mention.referenceMode === "image")
        .map((mention) => mention.assetName),
      assetLibraryReused: prepared.assetSync
        .filter((item) => item.action === "reused")
        .map((item) => item.assetName),
      assetLibraryUploaded: prepared.assetSync
        .filter((item) => item.action === "uploaded")
        .map((item) => item.assetName),
      audit,
    };
  }

  private async promptInput(page: Page) {
    // Jimeng mirrors the selected canvas node in a right-side conversation
    // panel. That mirror can be Playwright-visible while not owning the main
    // canvas @ popup. Always resolve the currently actionable canvas composer
    // by viewport placement instead of prioritizing the aside copy.
    const candidates = page.locator(
      'div[contenteditable="true"][role="textbox"].tiptap.ProseMirror',
    );
    let composer:
      | { locator: Locator; x: number; y: number }
      | null = null;
    for (let index = 0; index < (await candidates.count()); index += 1) {
      const candidate = candidates.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      const placement = await candidate
        .evaluate((element) => {
          const box = element.getBoundingClientRect();
          return {
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          };
        })
        .catch(() => null);
      if (
        !placement ||
        placement.x + placement.width <= 0 ||
        placement.y + placement.height <= 0 ||
        placement.x >= placement.viewportWidth ||
        placement.y >= placement.viewportHeight
      ) {
        continue;
      }
      if (
        !composer ||
        placement.y > composer.y ||
        (placement.y === composer.y && placement.x > composer.x)
      ) {
        composer = {
          locator: candidate,
          x: placement.x,
          y: placement.y,
        };
      }
    }
    return composer?.locator ?? null;
  }

  private async sendButton(page: Page, prompt: Locator) {
    const form = prompt.locator("xpath=ancestor::form[1]");
    const composer = prompt.locator(
      "xpath=ancestor::div[contains(@class,'dimension-layout')][1]",
    );
    return firstVisible([
      form.locator('button[type="submit"]'),
      // Jimeng renders a second overlapping `collapsed-submit-button` in the
      // same composer. Clicking that placeholder clears/collapses the editor
      // without creating a chat turn. Bind the real arrow to the active
      // composer and explicitly exclude the collapsed duplicate.
      composer.locator(
        'button[class*="submit-button"]:not([class*="collapsed-submit-button"])',
      ),
      composer.getByRole("button", {
        name: /发送|提交|开始生成|立即生成/,
      }),
      composer.locator(
        'button[type="submit"], [data-testid*="send"], [aria-label*="发送"], [title*="发送"]',
      ),
    ]);
  }

  private async markerForNewWaitingBox(page: Page): Promise<TaskMarker> {
    const pending = page.locator(
      `${CANVAS_NODE_SELECTOR}, [class*="chat-turn"]`,
    ).filter({ hasText: PENDING_TEXT });
    let newest: Locator | null = null;
    for (let index = (await pending.count()) - 1; index >= 0; index -= 1) {
      if (await pending.nth(index).isVisible().catch(() => false)) {
        newest = pending.nth(index);
        break;
      }
    }
    const stable = newest
      ? await newest
          .evaluate((element) => {
            const attributes = [
              "data-node-id",
              "data-id",
              "data-testid",
              "id",
            ];
            let current: Element | null = element;
            for (let depth = 0; current && depth < 8; depth += 1) {
              for (const attribute of attributes) {
                const value = current.getAttribute(attribute);
                if (
                  value &&
                  document.querySelectorAll(
                    `[${attribute}="${CSS.escape(value)}"]`,
                  ).length === 1
                ) {
                  return { attribute, value };
                }
              }
              current = current.parentElement;
            }
            return null;
          })
          .catch(() => null)
      : null;
    const cards = page.locator(VIDEO_CARD_SELECTOR);
    return {
      submittedAt: Date.now(),
      cardSelector: stable
        ? `[${stable.attribute}=${JSON.stringify(stable.value)}]`
        : null,
      cardIndex: (await cards.count()) - 1,
    };
  }

  private taskTitleIdentity(task: GenerationTask) {
    const shotPattern = new RegExp(
      `shot\\s*0*${task.shotNumber}(?=\\s|$)`,
      "i",
    );
    const titleLine =
      task.prompt
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => shotPattern.test(line)) ?? "";
    return (
      titleLine.match(
        new RegExp(
          `^.*?shot\\s*0*${task.shotNumber}(?=\\s|$)`,
          "i",
        ),
      )?.[0] ?? ""
    );
  }

  private async markerForExistingResult(
    page: Page,
    task: GenerationTask,
  ): Promise<TaskMarker | null> {
    const titleIdentity = this.taskTitleIdentity(task);
    const storyboardIdentity =
      task.assets.find((asset) => asset.kind === "primary")?.entityName ??
      "";
    if (!titleIdentity) return null;

    const turns = page.locator('[class*="chat-turn"]');
    for (let index = (await turns.count()) - 1; index >= 0; index -= 1) {
      const turn = turns.nth(index);
      const text = (await turn.innerText().catch(() => ""))
        .replace(/\s+/g, " ")
        .trim();
      const hasImage = (await turn.locator("img").count()) > 0;
      if (
        !text.includes(titleIdentity.replace(/\s+/g, " ").trim()) ||
        (storyboardIdentity &&
          !text.includes(storyboardIdentity) &&
          !hasImage)
      ) {
        continue;
      }
      const card = turn
        .locator(
          [
            '[class*="agentic-image-item"]:has([class*="play-icon"])',
            '[class*="video-nodes-container"]:has([class*="play-icon"])',
            '[class*="video-card-wrapper"]:has([class*="video-skeleton"])',
            '[class*="video-card-container"]:has([class*="video-skeleton"])',
            '[class*="video-card-wrapper"]:has(video)',
            '[class*="video-card-container"]:has(video)',
          ].join(","),
        )
        .last();
      if (!(await card.count())) continue;
      await card.evaluate((element, taskId) => {
        element.setAttribute("data-dramaflow-task-id", taskId);
      }, task.id);
      return {
        submittedAt: Date.now(),
        cardSelector: `[data-dramaflow-task-id=${JSON.stringify(task.id)}]`,
        cardIndex: -1,
      };
    }
    return null;
  }

  async submit(task: GenerationTask): Promise<SubmitResult> {
    let cached = this.auditedComposers.get(task.id);
    if (!cached || Date.now() - cached.auditedAt > 60_000) {
      this.auditedComposers.delete(task.id);
      const audit = await this.auditSubmission(task);
      cached = this.auditedComposers.get(task.id);
      if (!audit.passed || !cached) {
        throw new PlatformError(
          "PARAMETER",
          "即梦发送前审核未通过，已阻止发送",
        );
      }
    }
    this.auditedComposers.delete(task.id);
    const { page, prompt, labels } = cached.prepared;
    const composerText = await prompt.innerText().catch(() => "");
    const isSeedance25 =
      cached.prepared.profile === "video_2_5_30s";
    const visualReferenceLabel = jimengVisualReferenceLabel(
      cached.prepared.profile,
    );
    if (
      (isSeedance25
        ? composerText.trimStart().startsWith(JIMENG_PROMPT_PREFIX)
        : !composerText.trimStart().startsWith(JIMENG_PROMPT_PREFIX)) ||
      labels.length !== cached.prepared.document.mentions.length ||
      (cached.prepared.document.storyboard &&
        !composerText.includes(visualReferenceLabel))
    ) {
      throw new PlatformError(
        "SITE_CHANGED",
        `即梦${isSeedance25 ? " Seedance 2.5" : " Agent 2.0"}提示词或参考素材数量校验失败，已阻止发送`,
      );
    }
    if (
      composerText.replace(/\s+/g, " ").trim() !==
      cached.auditedComposerText.replace(/\s+/g, " ").trim()
    ) {
      throw new PlatformError(
        "SITE_CHANGED",
        "审核后即梦提示词发生变化，已阻止发送",
      );
    }

    const before = await this.pendingCount(page);
    const submit = await this.sendButton(page, prompt);
    if (!submit) {
      throw new PlatformError(
        "SITE_CHANGED",
        `未找到即梦画布${isSeedance25 ? "视频生成" : "Agent 模式"}发送按钮`,
      );
    }
    const uploadDeadline = Date.now() + 20_000;
    while (!(await submit.isEnabled()) && Date.now() < uploadDeadline) {
      await page.waitForTimeout(500);
    }
    if (!(await submit.isEnabled())) {
      throw new PlatformError(
        "PARAMETER",
        "即梦参考素材绑定后发送按钮仍不可用，请检查素材或提示词",
      );
    }
    // The visible arrow becomes enabled before Jimeng has finished committing
    // the attachment group and expanded-composer transition. Clicking in that
    // short window only collapses the editor. Let the UI store settle, then
    // resolve the live arrow again instead of using the pre-audit locator.
    await page.waitForTimeout(8_000);
    const settledSubmit = (await this.sendButton(page, prompt)) ?? submit;
    if (!(await settledSubmit.isEnabled().catch(() => false))) {
      throw new PlatformError(
        "PARAMETER",
        "即梦发送箭头在素材稳定后不可用",
      );
    }
    // Jimeng can replace the page realm while finalizing the previous turn.
    // Reinstall the capture guard immediately before arming it so a stale
    // preflight realm cannot make the next shot fail with "发送锁尚未安装".
    await this.installSubmissionGuard(page);
    await this.setSubmissionGuard(page, true);
    try {
      // Jimeng's Seedance composer ignores Playwright's Locator.click in this
      // state: the synthetic activation only collapses the composer and never
      // calls `aigc_draft/generate`. A real pointer sequence at the visible
      // arrow's centre creates the conversation turn and generation request.
      const submitBox = await settledSubmit.boundingBox();
      if (!submitBox) {
        throw new PlatformError(
          "SITE_CHANGED",
          "即梦发送箭头没有可点击区域",
        );
      }
      await this.browsers.activate(page);
      const submitX = submitBox.x + submitBox.width / 2;
      const submitY = submitBox.y + submitBox.height / 2;
      await this.browsers.physicalClick(
        page,
        this.browserProfile(task.jimengAccountId),
        submitX,
        submitY,
        'button[class*="submit-button"]:not([class*="collapsed-submit-button"])',
      );
      // Jimeng clears the editor in the synchronous click handler, then
      // dispatches the real form submission asynchronously. Re-locking here
      // immediately used to let our own capture-phase guard cancel that
      // delayed submit: the prompt disappeared but no generation API request
      // was sent. Keep the one-shot release armed until the new result is
      // observed or reconciliation definitively times out.
      const deadline = Date.now() + 90_000;
      let nextIdentityCheckAt = Date.now() + 1_500;
      while (Date.now() < deadline) {
        await page.waitForTimeout(500);
        const body = await page.locator("body").innerText().catch(() => "");
        if (/额度不足|积分不足|次数已用完/.test(body)) {
          throw new PlatformError("QUOTA", "即梦额度或积分不足");
        }
        if (/验证码|安全验证|拖动滑块/.test(body)) {
          throw new PlatformError("CAPTCHA", "即梦要求人工完成安全验证");
        }
        if ((await this.pendingCount(page)) > before) {
          this.markers.set(task.id, await this.markerForNewWaitingBox(page));
          return {
            remoteId: `jimeng-canvas-${task.id}-${Date.now()}`,
            remoteUrl: page.url(),
          };
        }
        if (Date.now() >= nextIdentityCheckAt) {
          const reconciled = await this.reconcile(task).catch(() => null);
          if (reconciled) return reconciled;
          nextIdentityCheckAt = Date.now() + 1_500;
        }
      }
      const reconciled = await this.reconcile(task).catch(() => null);
      if (reconciled) return reconciled;
      throw new PlatformError(
        "UNKNOWN_SUBMISSION",
        "提示词已发送，但 90 秒内未确认画布出现新的视频等待框；已停止继续补位以避免重复提交",
      );
    } finally {
      await this.setSubmissionGuard(page, false).catch(() => undefined);
    }
  }

  async reconcile(task: GenerationTask): Promise<SubmitResult | null> {
    const page = await this.canvasPage(task.projectId, task.jimengAccountId);
    this.browsers.bindTaskPage(task.id, page);
    const completedMarker = await this.markerForExistingResult(page, task);
    if (completedMarker) {
      this.markers.set(task.id, completedMarker);
      return {
        remoteId: `jimeng-canvas-${task.id}-recovered-${Date.now()}`,
        remoteUrl: page.url(),
      };
    }
    const body = await page.locator("body").innerText().catch(() => "");
    const normalizedBody = body.replace(/\s+/g, " ").trim();
    const titleIdentity = this.taskTitleIdentity(task);
    const storyboardIdentity =
      task.assets.find((asset) => asset.kind === "primary")?.entityName ??
      "";
    if (titleIdentity) {
      const matchingTurns = page
        .locator('[class*="chat-turn"]')
        .filter({ hasText: titleIdentity });
      for (
        let index = (await matchingTurns.count()) - 1;
        index >= 0;
        index -= 1
      ) {
        const turn = matchingTurns.nth(index);
        const [turnText, imageCount] = await Promise.all([
          turn.innerText().catch(() => ""),
          turn.locator("img").count().catch(() => 0),
        ]);
        if (
          PENDING_TEXT.test(turnText) &&
          (!storyboardIdentity ||
            turnText.includes(storyboardIdentity) ||
            imageCount > 0)
        ) {
          this.markers.set(
            task.id,
            await this.markerForNewWaitingBox(page),
          );
          return {
            remoteId: `jimeng-canvas-${task.id}-reconciled-${Date.now()}`,
            remoteUrl: page.url(),
          };
        }
      }
    }
    const normalizedTitle = titleIdentity.replace(/\s+/g, " ").trim();
    const titlePosition = normalizedBody.lastIndexOf(normalizedTitle);
    const storyboardPosition = storyboardIdentity
      ? normalizedBody.lastIndexOf(storyboardIdentity)
      : titlePosition;
    const pendingMatches = Array.from(
      normalizedBody.matchAll(new RegExp(PENDING_TEXT.source, "g")),
    );
    const pendingPosition = pendingMatches.at(-1)?.index ?? -1;
    // Jimeng renders a locally attached storyboard as an image chip and often
    // omits its filename from body text. The unique EP/SH/scene identity plus
    // a following pending state is sufficient to reconcile without resending;
    // use the storyboard filename only when the page exposes it.
    const identityPosition = Math.max(
      titlePosition,
      storyboardPosition >= 0 ? storyboardPosition : titlePosition,
    );
    if (
      !titleIdentity ||
      titlePosition < 0 ||
      pendingPosition <= identityPosition ||
      pendingPosition - identityPosition > 50_000
    ) {
      return null;
    }
    this.markers.set(task.id, await this.markerForNewWaitingBox(page));
    return {
      remoteId: `jimeng-canvas-${task.id}-reconciled-${Date.now()}`,
      remoteUrl: page.url(),
    };
  }

  private taskCard(page: Page, marker: TaskMarker) {
    if (marker.cardSelector) return page.locator(marker.cardSelector);
    if (marker.cardIndex >= 0) {
      return page.locator(VIDEO_CARD_SELECTOR).nth(marker.cardIndex);
    }
    return null;
  }

  private async hasPlayableVideo(card: Locator) {
    return card.locator("video").evaluateAll((videos) =>
      videos.some((video) => {
        const element = video as HTMLVideoElement;
        const source =
          element.currentSrc ||
          element.getAttribute("src") ||
          element.querySelector("source")?.getAttribute("src") ||
          "";
        return Boolean(
          source &&
            !source.includes("loading-animation") &&
            !element.closest('[class*="loading"]') &&
            (/^https?:/i.test(source) ||
              source.startsWith("blob:") ||
              source.startsWith("data:")),
        );
      }),
    );
  }

  async retryGeneration(task: GenerationTask) {
    const page = this.browsers.existingTaskPage(task.id);
    const marker = this.markers.get(task.id);
    if (!page || !marker) return false;
    const card = this.taskCard(page, marker);
    if (!card || !(await card.isVisible().catch(() => false))) return false;
    const buttons = card.getByRole("button", { name: /重新生成|再次生成/ });
    let retryButton: Locator | null = null;
    for (let index = (await buttons.count()) - 1; index >= 0; index -= 1) {
      const candidate = buttons.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        retryButton = candidate;
        break;
      }
    }
    if (!retryButton) return false;
    const before = await this.pendingCount(page);
    await retryButton.click();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(500);
      if ((await this.pendingCount(page)) > before) {
        this.markers.set(task.id, await this.markerForNewWaitingBox(page));
        return true;
      }
    }
    return PENDING_TEXT.test(await card.innerText().catch(() => ""));
  }

  async poll(task: GenerationTask): Promise<PollResult> {
    const page = this.browsers.existingTaskPage(task.id);
    const marker = this.markers.get(task.id);
    if (!page || !marker) {
      return {
        state: "blocked",
        errorCode: "UNKNOWN_SUBMISSION",
        message: "重启后无法确认即梦画布中的对应等待框，请人工对账",
      };
    }
    const card = this.taskCard(page, marker);
    if (!card || !(await card.isVisible().catch(() => false))) {
      if (Date.now() - marker.submittedAt > 2 * 60 * 60 * 1000) {
        return {
          state: "blocked",
          errorCode: "UNKNOWN_SUBMISSION",
          message: "即梦画布中的对应视频框已无法定位，请人工对账",
        };
      }
      return { state: "generating" };
    }
    const text = await card.innerText().catch(() => "");
    if (/审核未通过|未通过审核|内容不合规|无法生成/.test(text)) {
      return {
        state: "failed",
        errorCode: "REJECTED",
        message: "即梦内容审核未通过",
      };
    }
    if (/生成失败|生成异常|网络错误|请重试|请再试|生成遇到问题/.test(text)) {
      return {
        state: "failed",
        errorCode: "NETWORK",
        message: "即梦画布报告生成失败",
      };
    }
    const download = await firstVisible([
      card.getByText("下载", { exact: true }),
      card.locator('a[download], button:has-text("下载")'),
    ]);
    if (download || (await this.hasPlayableVideo(card))) {
      return { state: "ready" };
    }
    return { state: "generating" };
  }

  async download(task: GenerationTask, targetPath: string) {
    const page = this.browsers.existingTaskPage(task.id);
    const marker = this.markers.get(task.id);
    if (!page || !marker) {
      throw new PlatformError(
        "UNKNOWN_SUBMISSION",
        "找不到任务对应的即梦画布视频框",
      );
    }
    const card = this.taskCard(page, marker);
    if (!card || !(await card.count().catch(() => 0))) {
      throw new PlatformError(
        "UNKNOWN_SUBMISSION",
        "即梦画布中的对应视频框已无法定位",
      );
    }
    await card
      .evaluate((element) => {
        (element as HTMLElement).click();
      })
      .catch(() => undefined);
    await page.waitForTimeout(1_500);
    const downloadButton = await firstVisible([
      card.getByText("下载", { exact: true }),
      card.locator('a[download], button:has-text("下载")'),
      page.getByText("下载", { exact: true }),
      page.getByRole("button", { name: /下载|保存到本地/ }),
      page.locator(
        '[aria-label*="下载"], [title*="下载"], [data-testid*="download" i], [class*="download" i]',
      ),
    ]);
    if (downloadButton) {
      try {
        const downloadPromise = page.waitForEvent("download", {
          timeout: 15_000,
        });
        await downloadButton.click();
        const download = await downloadPromise;
        await download.saveAs(targetPath);
        this.markers.delete(task.id);
        return;
      } catch {
        // Some Jimeng builds use the same icon to open a preview instead of
        // emitting a browser download. Continue with the rendered media URL.
      }
    }

    // Completed Agent cards open a preview modal but do not always expose a
    // text-labelled download button. The modal's video src is the exact media
    // resource rendered to the user, so retrieve that browser-authorized file
    // and feed it through the same MP4 validation and atomic archive path.
    const source = await page
      .locator(
        [
          '[role="dialog"] video',
          '[class*="preview" i] video',
          `${marker.cardSelector ?? VIDEO_CARD_SELECTOR} video`,
          "video",
        ].join(","),
      )
      .evaluateAll((videos) => {
        for (let index = videos.length - 1; index >= 0; index -= 1) {
          const video = videos[index] as HTMLVideoElement;
          const nestedSource =
            video.querySelector("source")?.getAttribute("src") ?? "";
          const source =
            video.currentSrc ||
            video.getAttribute("src") ||
            nestedSource;
          if (source && !source.includes("loading-animation")) return source;
        }
        return null;
      })
      .catch(() => null);
    if (!source) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到即梦视频下载按钮或成片预览源",
      );
    }
    if (source.startsWith("blob:") || source.startsWith("data:")) {
      const dataUrl = await page.evaluate(async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        return await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
      }, source);
      const encoded = dataUrl.slice(dataUrl.indexOf(",") + 1);
      writeFileSync(targetPath, Buffer.from(encoded, "base64"));
      this.markers.delete(task.id);
      return;
    }
    const response = await page.context().request.get(source);
    if (!response.ok()) {
      throw new PlatformError(
        "NETWORK",
        `即梦成片下载失败：HTTP ${response.status()}`,
        true,
      );
    }
    writeFileSync(targetPath, await response.body());
    this.markers.delete(task.id);
  }

  async captureFailure(task: GenerationTask, path: string) {
    const page =
      this.browsers.existingTaskPage(task.id) ??
      (await this.browsers.page(
        this.platform,
        this.browserProfile(task.jimengAccountId),
      ));
    await page.screenshot({ path, fullPage: false }).catch(() => undefined);
  }

  async inspectUi(
    projectId?: string,
    view?: string,
    accountId?: JimengAccountId,
  ) {
    const resolvedAccountId = this.accountId(accountId);
    const page = this.canvasUrl(projectId, resolvedAccountId)
      ? await this.canvasPage(projectId, resolvedAccountId)
      : await this.browsers.page(
          this.platform,
          this.browserProfile(resolvedAccountId),
        );
    if (page.url() === "about:blank") {
      await page.goto(HOME_URL, { waitUntil: "domcontentloaded" });
    }
    await page.waitForTimeout(1_000);
    if (view === "preferences" || view === "video-preferences") {
      if (!(await this.preferencesAreOpen(page))) {
        await this.openPreferences(page);
      }
      if (view === "video-preferences") {
        await this.chooseVisibleText(page, "视频");
      }
    }
    if (view === "apply-preferences") {
      await this.setFixedPreferences(page);
    }
    if (view === "model-options") {
      if (!(await this.preferencesAreOpen(page))) {
        await this.openPreferences(page);
      }
      const panel = await this.preferencesPanel(page);
      const model = panel
        ? await firstVisible([
            panel.locator('button[class*="model-select"]'),
          ])
        : null;
      await model?.evaluate((element) => {
        (element as HTMLButtonElement).click();
      });
      await page.waitForTimeout(500);
    }
    if (view === "references") {
      const prompt = await this.promptInput(page);
      await prompt?.fill("");
      const referenceButton = prompt
        ? await firstVisible([
            prompt.locator('button[class*="branded"]'),
            page.locator('button[class*="branded"]'),
          ])
        : null;
      if (referenceButton) {
        await referenceButton.evaluate((element) => {
          (element as HTMLElement).click();
        });
        await page.waitForTimeout(500);
      }
    }
    if (
      view === "mention-menu" ||
      view === "mention-search-zhang" ||
      view === "mention-search-shen" ||
      view === "mention-search-storyboard"
    ) {
      const prompt = await this.promptInput(page);
      if (prompt) {
        await prompt.fill(" ");
        await prompt.pressSequentially("@");
        if (view === "mention-search-zhang") {
          await page.keyboard.insertText("张煜");
        }
        if (view === "mention-search-shen") {
          await page.keyboard.insertText("沈酥月");
        }
        if (view === "mention-search-storyboard") {
          await page.keyboard.insertText("EP032_SH002_故事分镜参考图");
        }
        await page.waitForTimeout(750);
      }
    }
    return this.browsers.inspect(page, this.platform);
  }
}
