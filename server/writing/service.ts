function assertGenericEntryRequired(stage: string) {
  if (stage !== "shot_breakdown") throw new Error("旧项目专属生成入口已退役，请使用通用构建剧本工作区；历史稿仍可查看和导出");
}
import { assertProjectWritable } from "../project-folders.js";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AdaptationDecisionV2,
  AdaptationConfig,
  EntityStateSnapshot,
  EpisodeEventAllocation,
  SourceSpan,
  StoryEvent,
  StoryEventEdge,
  StoryThread,
  WritingArtifact,
  WritingArtifactKind,
  WritingBudget,
  WritingRun,
  WritingStage,
  StoryKeyEvent,
  StoryboardShotCountPolicy,
  AnimalFunctionTransfer,
  ProjectAssetExtractionCategory,
  ProjectAssetExtractionPreview,
  Project,
} from "../../shared/types.js";
import type { DramaDatabase } from "../database.js";
import {
  collectScripts,
  chineseInteger,
  decodeText,
  documentTextFromBytes,
  analyzeShortDramaScript,
  estimateScriptDuration,
  episodeNumberForArtifactTextFile,
  immutableSnapshot,
  immutableSnapshotBytes,
  parseNovelChapters,
  scanVideoRuntimes,
  selectLatestScriptVersions,
  sha256,
  writingRoot,
} from "./parser.js";
import {
  artifactKindForStage,
  contractArtifactType,
  validateWritingOutput,
} from "./schemas.js";
import {
  parseStoryboardDocument,
  validateShotBreakdownDialogueFidelity,
  validateShotBreakdownDocument,
  writeAssetGenerationQueue,
} from "../storyboards.js";
import {
  codexExecutionTelemetry,
  summarizeAiUsage,
  type AiCallTelemetry,
} from "../ai-usage.js";
import { parseDevelopmentAssetPlan } from "../development-assets.js";
import { validateExecutionScriptAlignment } from "../execution-script-alignment.js";
import {
  animalPrompt,
  characterIdentityPrompt,
  characterLookPrompt,
  extractProjectAssetPreview,
  groupPrompt,
  mergeProjectAssetPreviews,
  PROJECT_ASSET_EXTRACTOR_REVISION,
  propPrompt,
  refreshExtractionPreviewSummary,
  scenePrompt,
  type ProjectAssetSourceEpisode,
} from "../project-asset-extraction.js";
import type { LocationRegistry } from "../../shared/builder-locations.js";
import { readBuilderVersion } from "./builder-store.js";
import { locationScopes } from "./builder-locations.js";
import {
  explicitRevisionEpisodeTargets,
} from "./legacy-writing-contracts.js";
import {
  startShotBreakdownRun,
  type ShotBreakdownMode,
} from "./shot-breakdown-run.js";

export {
  auditChapterDensity,
  auditEpisodeDramaticLoad,
  buildSourceDialoguePacket,
  explicitRevisionEpisodeTargets,
  normalizeEpisodeRuntimeForWriting,
  repeatedEpisodeFingerprintWindows,
} from "./legacy-writing-contracts.js";

export const WRITING_CONTRACT_REVISION = "toonflow-hybrid-v3";
export const WRITING_CONTRACT_REVISION_V4 = "dramaflow-season-v4";
export const WRITING_QUALITY_RUBRIC_REVISION = "conflict-emotion-market-v4";
const V3_REVIEW_KINDS = ["review_story", "review_continuity", "review_production", "review_market"] as const;
const V3_REVIEW_ROLES = ["story", "continuity", "production", "market"] as const;
export function humanApprovalBlockingScriptErrors(errors: string[]) {
  // A scene number is a physical production unit, not an editorial cross-cut
  // container.  Human approval must not waive a heading that merges unrelated
  // locations: downstream shot breakdown and scene-asset generation both need
  // a one-to-one scene-number/location mapping.
  return [...errors];
}

export function approvedUploadedScriptContainsScene(sceneName: string, approvedText: string) {
  const baseName = sceneName.replace(/(?:·(?:内部|外部|反面))+$/g, "");
  if (approvedText.includes(sceneName) || approvedText.includes(baseName)) return true;

  // A direct-import screenplay may describe a playable sub-area in action
  // instead of promoting it to a separate scene heading. For example, a
  // heading can say `苏家老宅堂屋` while the action explicitly stages a beat
  // at `院门口`; a breakdown may then name that exact composed area
  // `苏家老宅院门口`. Keep this source-bounded: the candidate must share a
  // substantial, exact Chinese place root with one of this episode's headings,
  // and its complete remaining qualifier must also occur verbatim in the same
  // approved episode. This admits source-proven subdivisions without fuzzy
  // matching unrelated locations.
  const headings = approvedText.split("\n").flatMap((line) => {
    const locationFirst = line.match(
      /^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/,
    );
    if (locationFirst) return [locationFirst[1].trim()];
    const timingFirst = line.match(
      /^\d+-\d+\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s+(?:内|外)\s+(.+?)\s*$/,
    );
    return timingFirst ? [timingFirst[1].trim()] : [];
  });
  return headings.some((heading) => {
    let shared = 0;
    const maximum = Math.min(baseName.length, heading.length);
    while (shared < maximum && baseName[shared] === heading[shared]) shared += 1;
    if (shared < 4) return false;
    const qualifier = baseName.slice(shared).trim();
    return qualifier.length >= 2 && approvedText.includes(qualifier);
  });
}

export function approvedUploadedScriptContainsEntity(entityName: string, approvedText: string) {
  return approvedText.includes(entityName);
}

function normalizeEditableScript(value: string) {
  return value.replace(/\r\n/g, "\n").trimEnd();
}

const MARKDOWN_HEADINGS: Record<string, string[]> = {
  "shot-breakdown": ["批次摘要", "拆镜文件", "连续性检查", "故事板联动"],
};


function ensureInside(path: string, root: string) {
  const absolute = resolve(path);
  const allowed = resolve(root);
  if (absolute !== allowed && !absolute.startsWith(`${allowed}${sep}`)) {
    throw new Error("路径越出当前写作任务目录");
  }
  return absolute;
}

function memoryTerms(text: string, limit = 160) {
  const terms = new Set(text.toLowerCase().match(/[a-z\d_]{2,}/g) ?? []);
  for (const run of text.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let size = 2; size <= Math.min(4, run.length); size += 1) {
      for (let index = 0; index <= run.length - size; index += 1) terms.add(run.slice(index, index + size));
    }
  }
  return [...terms].slice(0, limit);
}

export class WritingService {
  constructor(private readonly database: DramaDatabase) {}

  private validateCurrentGraphArtifact(artifact: WritingArtifact) {
    if (artifact.kind !== "event_graph" || !existsSync(artifact.path)) return false;
    try {
      if (sha256(readFileSync(artifact.path)) !== artifact.checksum) return false;
      const parsed = validateWritingOutput("source_index", JSON.parse(readFileSync(artifact.path, "utf8")));
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4) {
        const config = this.database.getAdaptationConfig(artifact.projectId);
        const data = parsed.data as {
          contractRevision?: string;
          sourceRange?: { start?: number; end?: number };
          events?: Array<{ chapterStart: number; chapterEnd: number; evidence: Array<{ chapter: number; quote: string }> }>;
        };
        if (!config || data.contractRevision !== WRITING_CONTRACT_REVISION_V4 ||
            data.sourceRange?.start !== config.sourceChapterStart ||
            data.sourceRange?.end !== config.sourceChapterEnd) return false;
        const novel = this.database.listSourceDocuments(artifact.projectId).find((item) => item.kind === "novel");
        if (!novel || !existsSync(novel.snapshotPath) || sha256(readFileSync(novel.snapshotPath)) !== novel.checksum) return false;
        const chapters = new Map(parseNovelChapters(
          novel.id,
          novel.checksum,
          decodeText(readFileSync(novel.snapshotPath)),
          config.sourceChapterStart,
          config.sourceChapterEnd,
        ).map((chapter) => [chapter.chapterNumber, chapter.beats.map((beat) => beat.sourceText).join("\n")])) as Map<number, string>;
        return (data.events ?? []).every((event) =>
          event.chapterStart >= config.sourceChapterStart &&
          event.chapterEnd <= config.sourceChapterEnd &&
          event.evidence.length > 0 &&
          event.evidence.every((evidence) => {
            const source = chapters.get(evidence.chapter);
            const comparable = (value: string) => value.replace(/[^\p{L}\p{N}]/gu, "");
            const normalizedQuote = comparable(evidence.quote);
            return Boolean(source && evidence.quote.length >= 2 && normalizedQuote.length >= 1 && comparable(source).includes(normalizedQuote));
          }),
        );
      }
      const data = parsed.data as { semanticRevision?: string };
      if (!["2.1", "2.2"].includes(String(data.semanticRevision))) return false;
      this.validateGraphSourceEvidence(artifact.projectId, parsed);
      return true;
    } catch {
      return false;
    }
  }

  private graphSemanticRevision(artifact: WritingArtifact) {
    if (artifact.kind !== "event_graph" || !existsSync(artifact.path)) return null;
    try {
      const value = JSON.parse(readFileSync(artifact.path, "utf8")) as { data?: { semanticRevision?: unknown } };
      return String(value.data?.semanticRevision ?? "");
    } catch {
      return null;
    }
  }

  private validateCurrentCreativeArtifact(artifact: WritingArtifact) {
    const stages: Partial<Record<WritingArtifactKind, WritingStage>> = {
      source_scope_proposal: "source_scope_scan",
      event_graph: "source_index",
      canon: "story_bible",
      adaptation_strategy: "adaptation_strategy",
      story_kernel: "story_kernel",
      conflict_architecture: "conflict_architecture",
      season_plan: "season_architecture",
      review_architecture: "architecture_review",
      unit_outline: "unit_outline",
      cross_unit_review: "cross_unit_review",
      episode_scene_plan: "episode_scene_plan",
      episode_outline: "episode_outline",
      episode_batch: "five_episode_write",
    };
    const stage = stages[artifact.kind];
    if (!stage || !existsSync(artifact.path)) return false;
    try {
      if (sha256(readFileSync(artifact.path)) !== artifact.checksum) return false;
      const raw = JSON.parse(readFileSync(artifact.path, "utf8"));
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4) {
        validateWritingOutput(stage, raw);
        return raw?.data?.contractRevision === WRITING_CONTRACT_REVISION_V4;
      }
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION) {
        if (artifact.kind === "season_plan") {
          validateWritingOutput("season_architecture", raw);
          return raw?.data?.contractRevision === WRITING_CONTRACT_REVISION;
        }
        if (artifact.kind === "episode_batch") {
          const output = validateWritingOutput("five_episode_write", raw) as {
            data: {
              contractRevision?: string;
              scripts?: Array<{ episode: number; cleanTextPath: string; cleanTextSha256: string }>;
            };
          };
          if (output.data.contractRevision !== WRITING_CONTRACT_REVISION || output.data.scripts?.length !== 5) return false;
          const declaredFiles = ((artifact.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
            .filter((item): item is { path: string; sha256: string } => Boolean(item.path && item.sha256));
          if (declaredFiles.length !== 5 || new Set(declaredFiles.map((item) => resolve(item.path))).size !== 5) return false;
          const filesByEpisode = new Map(declaredFiles.map((item) => [
            Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0),
            item,
          ]));
          if (filesByEpisode.size !== 5 || filesByEpisode.has(0)) return false;
          for (const script of output.data.scripts) {
            const declared = filesByEpisode.get(script.episode);
            if (!declared || declared.sha256 !== script.cleanTextSha256) return false;
            const archivedPath = resolve(declared.path);
            if (!existsSync(archivedPath) || sha256(readFileSync(archivedPath)) !== declared.sha256) return false;
          }
          return true;
        }
        // V2 no longer produces the legacy episode_outline kind. A V2 marker on
        // either legacy-only kind is therefore malformed instead of a bridge.
        return false;
      }
      if (["canon", "season_plan"].includes(artifact.kind)) {
        validateWritingOutput(stage, raw);
      } else if (raw?.data?.creativeContractVersion !== 3 || raw?.data?.adaptationReasoningVersion !== 2) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private hasValidCodexVerificationProof(artifact: WritingArtifact) {
    const proof = artifact.metadata.codexVerified as Record<string, unknown> | undefined;
    if (!proof || proof.verificationVersion !== 2 || proof.verifiedArtifactChecksum !== artifact.checksum) return false;
    if (proof.authority !== "provisional-chain-only" || proof.humanApprovalReplaced !== false) return false;
    return artifact.kind !== "event_graph" || (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4
      ? proof.semanticRevision === "v4" && this.validateCurrentGraphArtifact(artifact)
      : proof.semanticRevision === "2.2" && this.graphSemanticRevision(artifact) === "2.2" && this.validateCurrentGraphArtifact(artifact));
  }

  private isCodexVerifiedArtifact(artifact: WritingArtifact) {
    return artifact.status === "awaiting_human" && this.hasValidCodexVerificationProof(artifact);
  }

  private isUsableUpstreamArtifact(artifact: WritingArtifact) {
    if (["stale", "legacy"].includes(artifact.status)) return false;
    if (artifact.status === "approved") {
      return artifact.kind !== "event_graph" || (artifact.contractRevision === WRITING_CONTRACT_REVISION_V4
        ? this.validateCurrentGraphArtifact(artifact)
        : this.graphSemanticRevision(artifact) === "2.2" && this.validateCurrentGraphArtifact(artifact));
    }
    return this.isCodexVerifiedArtifact(artifact);
  }

  private invalidateDownstreamForChangesRequested(projectId: string, source: WritingArtifact) {
    const artifacts = this.database.listWritingArtifacts(projectId);
    const invalidIds = new Set([source.id]);
    const invalidatedArtifactIds: string[] = [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const artifact of artifacts) {
        if (invalidIds.has(artifact.id) || ["legacy", "stale"].includes(artifact.status)) continue;
        if (!this.database.writingArtifactInputIds(artifact.id).some((id) => invalidIds.has(id))) continue;
        // Human-approved episode text is immutable history. A planning repair
        // must re-plan from its resulting state, not silently retire the text.
        if (artifact.kind === "episode_batch" && artifact.status === "approved") continue;
        invalidIds.add(artifact.id);
        invalidatedArtifactIds.push(artifact.id);
        changed = true;
      }
    }
    for (const id of invalidatedArtifactIds) {
      const artifact = this.database.getWritingArtifact(id);
      if (!artifact || ["legacy", "stale"].includes(artifact.status)) continue;
      this.database.updateWritingArtifactMetadata(id, {
        ...artifact.metadata,
        staleReason: `${source.kind} v${source.version} 已被人工退修；依赖该版本的下游产物必须重建`,
        staleSourceArtifactId: source.id,
      });
      this.database.updateWritingArtifactStatus(id, "stale");
    }
    const failedRunIds: string[] = [];
    for (const run of this.database.listWritingRuns(projectId)) {
      if (!["queued", "running", "validating"].includes(run.status)) continue;
      let inputIds: string[];
      try {
        inputIds = this.readManifestInputIds(run.manifestPath);
      } catch {
        continue;
      }
      if (!inputIds.some((id) => invalidIds.has(id))) continue;
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: `上游产物已退修：${source.kind} v${source.version}；禁止旧任务继续回填`,
        progressMessage: "上游已退修，当前任务已自动熔断",
      });
      failedRunIds.push(run.id);
    }
    return { invalidatedArtifactIds, failedRunIds };
  }

  private hasPendingGraphV2Cutover(projectId: string) {
    return this.database
      .listWritingArtifacts(projectId, "canon_override")
      .filter((item) => item.status === "approved")
      .some((item) => {
        try {
          const value = JSON.parse(readFileSync(item.path, "utf8")) as {
            decisions?: Array<{ conflictId?: string }>;
          };
          return value.decisions?.some((decision) => ["CUTOVER-EP41-SOURCE", "CUTOVER-EP61-CONFLICT-V3"].includes(String(decision.conflictId))) ?? false;
        } catch {
          return false;
        }
      });
  }

  private context(projectId: string) {
    const project = assertProjectWritable(this.database, projectId);
    const config = this.database.getAdaptationConfig(projectId);
    if (!config) throw new Error("项目要求待设置，请先在构建剧本中确认本项目需求");
    return { project, config, root: writingRoot(project.rootPath) };
  }

  private canonicalEntityRegistry(projectId: string) {
    const characters = new Set<string>();
    const locations = new Set<string>();
    const props = new Set<string>();
    const aliases = new Map<string, string>();
    const add = (target: Set<string>, value: unknown) => {
      if (typeof value !== "string") return;
      const name = value.trim();
      if (!name || name.includes("@")) return;
      target.add(name);
    };
    for (const slot of this.database.listStoryboardAssetSlots(projectId)) {
      if (!slot.imagePath || slot.entityName.includes("@")) continue;
      add(slot.kind === "character" ? characters : slot.kind === "scene" ? locations : props, slot.entityName);
      if (slot.kind === "character") {
        for (const component of slot.entityName.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean)) {
          add(characters, component);
        }
      }
    }
    // The current human-approved episode text is the final authority for
    // downstream breakdown entities. A manual edit may legitimately replace
    // a location or cast member after the older Canon/outline was compiled.
    // Only active approved batches participate: superseded (`stale`) drafts
    // must never leak deleted names back into prompts or the asset library.
    for (const batch of this.database
      .listWritingArtifacts(projectId, "episode_batch")
      .filter((item) => item.status === "approved")) {
      for (const file of (batch.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
        if (!file.path || !existsSync(file.path)) continue;
        const text = readFileSync(file.path, "utf8").replace(/\r\n?/g, "\n");
        for (const match of text.matchAll(/^人物\s*[：:]\s*(.+)$/gm)) {
          for (const name of match[1].split(/[、,，;；]+/).map((item) => item.trim()).filter(Boolean)) {
            add(characters, name.replace(/[（(][^）)]*[）)]\s*$/, ""));
          }
        }
        for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) {
          add(locations, match[1]);
        }
      }
    }
    const canon = this.database.listWritingArtifacts(projectId, "canon")
      .find((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item));
    if (canon && existsSync(canon.path)) {
      const data = (JSON.parse(readFileSync(canon.path, "utf8")) as {
        data?: { characters?: Array<{ name?: string }>; locations?: Array<{ name?: string }>; resources?: Array<{ name?: string; value?: unknown }> };
      }).data;
      for (const item of data?.characters ?? []) {
        add(characters, item.name);
        // Canon may retain a grouped cast label for relationship/state
        // tracking. Register each concrete on-screen participant as well.
        for (const component of item.name?.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean) ?? []) {
          add(characters, component);
        }
      }
      for (const item of data?.locations ?? []) add(locations, item.name);
      for (const item of data?.resources ?? []) {
        for (const value of Array.isArray(item.value) ? item.value : []) {
          add(props, value);
        }
      }
    }
    // The approved Event Graph is the complete source-fact layer. Named
    // participants may legitimately appear for only one source-faithful
    // scene and therefore be absent from the smaller persistent Canon cast.
    // Register them as valid on-screen entities without promoting them to
    // permanent companions or changing any story state.
    const eventGraph = this.database.listWritingArtifacts(projectId, "event_graph")
      .find((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item));
    if (eventGraph && existsSync(eventGraph.path)) {
      const events = (JSON.parse(readFileSync(eventGraph.path, "utf8")) as {
        data?: { events?: Array<{ participants?: string[] }> };
      }).data?.events ?? [];
      for (const event of events) {
        for (const participant of event.participants ?? []) {
          add(characters, participant);
          for (const component of participant.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean)) {
            add(characters, component);
          }
        }
      }
    }
    const outline = this.database.listWritingArtifacts(projectId, "episode_outline")
      .find((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item));
    if (outline && existsSync(outline.path)) {
      const episodes = (JSON.parse(readFileSync(outline.path, "utf8")) as {
        data?: { episodes?: Array<{ characters?: string[]; locations?: string[] }> };
      }).data?.episodes ?? [];
      for (const episode of episodes) {
        for (const name of episode.characters ?? []) add(characters, name);
        for (const name of episode.locations ?? []) add(locations, name);
      }
    }
    // V2 no longer has one global episode_outline artifact.  Its approved
    // unit outlines are the authority for stage opponents, effective support
    // roles and each episode's speaking cast.
    for (const artifact of this.database
      .listWritingArtifacts(projectId, "unit_outline")
      .filter((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item))) {
      if (!existsSync(artifact.path)) continue;
      const data = (JSON.parse(readFileSync(artifact.path, "utf8")) as {
        data?: {
          opponent?: { name?: string };
          supportingCharacters?: Array<{ name?: string }>;
          episodes?: Array<{ speakingCharacters?: string[]; locations?: string[] }>;
        };
      }).data;
      add(characters, data?.opponent?.name);
      // Conflict/outline records may use a grouped human-readable label such
      // as “守巢湾鳄群与湾鳄首领”.  The shooting script must still be allowed
      // to name either concrete participant naturally.
      for (const component of data?.opponent?.name?.split(/[、,，;；]|与/).map((item) => item.trim()).filter(Boolean) ?? []) {
        add(characters, component);
      }
      // Unit outlines sometimes use a human-readable role label (for example
      // “白化驼鹿仙人掌” or “受伤雌鹿与雄鹿”) while the clean
      // shooting script must use the short on-screen name.  Keep these stage
      // animals separate from the permanent-pet Canon, but register the exact
      // names that the approved unit has already authorized.
      for (const item of data?.supportingCharacters ?? []) {
        add(characters, item.name);
        for (const component of item.name?.split(/[、,，;；]|与/).map((name) => name.trim()).filter(Boolean) ?? []) {
          add(characters, component);
        }

      }
      for (const episode of data?.episodes ?? []) {
        for (const name of episode.speakingCharacters ?? []) add(characters, name);
        for (const name of episode.locations ?? []) {
          add(locations, name);
          if (typeof name === "string" && name.includes("·")) add(locations, name.split("·", 1)[0]);
          // A unit card may deliberately group a travel/montage location as
          // “A与B”.  Register the concrete components too so the shooting
          // script can use a precise scene heading instead of copying the
          // machine-facing grouped label verbatim.
          if (typeof name === "string" && name.includes("与")) {
            for (const component of name.split("与").map((item) => item.trim()).filter(Boolean)) {
              add(locations, component);
            }
          }
        }
      }
    }
    // Human-approved scene text is the continuity authority for later batches.
    // A location or speaking character already accepted on screen must not be
    // rejected merely because an older Canon/outline used a broader label.
    for (const artifact of this.database
      .listWritingArtifacts(projectId, "episode_batch")
      .filter((item) => item.status === "approved")) {
      const textFiles = (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [];
      for (const file of textFiles) {
        if (!file.path || !existsSync(file.path)) continue;
        const text = readFileSync(file.path, "utf8").replace(/\r\n?/g, "\n");
        for (const match of text.matchAll(/^人物\s*[：:]\s*(.+)$/gm)) {
          for (const name of match[1].split(/[、,，;；]+/).map((item) => item.trim()).filter(Boolean)) {
            add(characters, name);
          }
        }
        for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) {
          add(locations, match[1]);
        }
      }
    }
    // Deterministic five-episode assembly must not reject a scene heading
    // that already passed the isolated episode gate and human approval. Read
    // only locations from approved single-episode TXT here; characters stay
    // strict so misspellings such as “隙妈” cannot silently become Canon.
    for (const artifact of this.database
      .listWritingArtifacts(projectId, "episode_script")
      // A chain-only episode may become stale solely because an earlier batch
      // changed. Its immutable checksum proof still authorizes names already
      // present in that exact TXT; it must not authorize the stale artifact as
      // a continuity input, only its previously validated entity vocabulary.
      .filter((item) => item.status === "approved" || this.isCodexVerifiedArtifact(item) ||
        (item.status === "stale" && this.hasValidCodexVerificationProof(item)))) {
      if (!existsSync(artifact.path)) continue;
      const envelope = JSON.parse(readFileSync(artifact.path, "utf8")) as {
        data?: { cleanTextPath?: string; cleanTextSha256?: string };
      };
      const path = envelope.data?.cleanTextPath;
      if (!path || !existsSync(path) || (envelope.data?.cleanTextSha256 && sha256(readFileSync(path)) !== envelope.data.cleanTextSha256)) continue;
      const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
      for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) {
        add(locations, match[1]);
      }
    }
    for (const slot of this.database.listStoryboardAssetSlots(projectId)) {
      const match = slot.entityName.match(/^(.+?)\s*@.+$/);
      if (match) aliases.set(slot.entityName, match[1].trim());
      const stateVariant = slot.entityName.match(/^(.+?)[（(](?:屋内|屋外|屏幕画面|回忆|远景)[）)]$/);
      if (stateVariant) aliases.set(slot.entityName, stateVariant[1].trim());
    }
    return {
      characters: [...characters].sort(),
      locations: [...locations].sort(),
      props: [...props].sort(),
      aliases: Object.fromEntries([...aliases].sort(([left], [right]) => left.localeCompare(right))),
    };
  }

  private validateScriptEntityNames(projectId: string, path: string) {
    const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
    if (text.includes("@")) throw new Error(`${basename(path)} 出现素材标记 @，剧本只能使用标准名称`);
    const registry = this.canonicalEntityRegistry(projectId);
    const characterSet = new Set(registry.characters);
    const locationSet = new Set(registry.locations);
    const aliases = new Map(Object.entries(registry.aliases));
    const check = (name: string, kind: "角色" | "场景") => {
      const value = name
        .trim()
        .replace(/[（(]\s*(?:无台词|画外音|旁白|广播音?|电话音|系统音|O\.?S\.?|V\.?O\.?)\s*[）)]$/i, "")
        .trim();
      if (kind === "角色" && /^(?:一名|两名|三名|几名)?(?:陌生)?(?:参赛者|窥路者|路人|工作人员|操作员|选手|队员|黑衣人)(?:甲|乙|丙)?$/.test(value)) return;
      const standard = aliases.get(value);
      if (standard && standard !== value) throw new Error(`${basename(path)} 的${kind}“${value}”应统一为标准名称“${standard}”`);
      const allowed = kind === "角色" ? characterSet : locationSet;
      if (kind === "场景" && value.includes("·")) {
        const base = value.split("·", 1)[0].trim();
        const canonicalBase = aliases.get(base) ?? base;
        if (allowed.has(base) || allowed.has(canonicalBase)) return;
      }
      // Some approved scripts attach a visible action directly to the speaker
      // before the colon. Validate the leading canonical speaker instead of
      // treating the whole performance phrase as a new character name.
      // Validate its leading canonical speaker instead of treating the whole
      // performance phrase as a newly invented character name.
      if (kind === "角色" && [...allowed].some((name) => value.startsWith(name))) return;
      if (!allowed.has(value)) throw new Error(`${basename(path)} 使用了未登记的${kind}名称“${value}”，请先在 Canon/集纲中确定标准名称`);
    };
    for (const match of text.matchAll(/^人物\s*[：:]\s*(.+)$/gm)) {
      for (const name of match[1].split(/[、,，;；]+/).map((item) => item.trim()).filter(Boolean)) check(name, "角色");
    }
    for (const match of text.matchAll(/^(?!人物\s*[：:]|视听基调\s*[：:])([^△#【\d\s][^：:\n]{0,30})[：:]/gm)) {
      check(match[1].replace(/[（(][^）)]*[）)]\s*$/, ""), "角色");
    }
    for (const match of text.matchAll(/^\d+-\d+\s+(.+?)\s+(?:日|夜|晨|午|暮|黄昏|傍晚|凌晨)\s*\/\s*(?:内|外)/gm)) check(match[1], "场景");
  }

  private validateStoryboardEntityNames(
    projectId: string,
    path: string,
    expectedShotCount = 6,
    secondsPerShot: 15 | 30 = 15,
    shotCountPolicy: StoryboardShotCountPolicy = "adaptive",
    enforceLegacyHeuristics = true,
  ) {
    const parsed = validateShotBreakdownDocument(
      readFileSync(path, "utf8"),
      Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0),
      expectedShotCount,
      secondsPerShot,
      shotCountPolicy,
      enforceLegacyHeuristics,
    );
    const registry = this.canonicalEntityRegistry(projectId);
    const knownCharacters = new Set(registry.characters);
    const knownLocations = new Set(registry.locations);
    const aliases = new Map(Object.entries(registry.aliases));
    const episode = Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0);
    const approvedArtifactId = this.database.getEpisodeWritingState(projectId, episode)?.approvedArtifactId;
    const approvedBatch = approvedArtifactId ? this.database.getWritingArtifact(approvedArtifactId) : null;
    const approvedEpisodeNumbers = (approvedBatch?.metadata.episodeNumbers as unknown[] | undefined) ?? [];
    const approvedScript = approvedBatch?.kind === "episode_batch"
      ? ((approvedBatch.metadata.textFiles as Array<{ path?: string; episodeNumber?: number }> | undefined) ?? [])
          .find((item, index) => item.path && episodeNumberForArtifactTextFile(item, index, approvedEpisodeNumbers) === episode)?.path
      : null;
    const approvedText = approvedScript && existsSync(approvedScript)
      ? readFileSync(approvedScript, "utf8")
      : "";
    const approvedDirectImport = approvedBatch?.metadata.directScriptImport === true;
    for (const shot of parsed) {
      for (const [kind, names] of [["角色", shot.characters], ["场景", shot.scenes], ["道具", shot.props]] as const) {
        for (const name of names) {
          const standard = aliases.get(name);
          if (
            standard &&
            standard !== name &&
            !(approvedDirectImport && approvedUploadedScriptContainsEntity(name, approvedText))
          ) {
            throw new Error(`${basename(path)} 的${kind}“${name}”应统一为标准名称“${standard}”`);
          }
          if (kind === "角色" && !knownCharacters.has(name) && !approvedText.includes(name)) {
            throw new Error(`${basename(path)} 出现既未登记、也未在当前上传剧本中出现的角色“${name}”`);
          }
          if (kind === "场景" && !knownLocations.has(name)) {
            // “·内部/·外部/·反面”是资产库为同一 Canon 场景派生的视角，
            // 不是拆镜新增的场景实体。校验母场景名称，仍然拒绝真正的未登记地点。
            const baseName = name.replace(/(?:·(?:内部|外部|反面))+$/g, "");
            const baseStandard = aliases.get(baseName);
            if (baseStandard && baseStandard !== baseName) {
              throw new Error(`${basename(path)} 的场景“${name}”应统一为标准名称“${baseStandard}${name.slice(baseName.length)}”`);
            }
            const isApprovedSubdivision = [...knownLocations].some((location) => name.startsWith(`${location}·`));
            // The storyboard parser may turn an uploaded `夜/内外` heading into
            // the render-side variants `·内部` and `·外部`. The source script
            // quite correctly contains only the base scene name, so authorize
            // the derived view when that base appears in the currently approved
            // uploaded episode. This remains strict to the current script and
            // does not admit unrelated locations.
            const isExplicitlyInCurrentScript = approvedUploadedScriptContainsScene(name, approvedText);
            if (!knownLocations.has(baseName) && !isApprovedSubdivision && !isExplicitlyInCurrentScript) {
              throw new Error(`${basename(path)} 出现未登记场景“${name}”`);
            }
          }
        }
      }
    }
  }

  saveConfig(
    projectId: string,
    values: Partial<Omit<AdaptationConfig, "projectId" | "createdAt" | "updatedAt">>,
    expectedUpdatedAt?: string,
  ) {
    assertProjectWritable(this.database, projectId);
    if (values.batchSize != null && values.batchSize !== 5) {
      throw new Error("冲突驱动改编 V3 固定为每批 5 集");
    }
    const current = this.database.getAdaptationConfig(projectId);
    if (expectedUpdatedAt && expectedUpdatedAt !== current?.updatedAt) {
      throw new Error("项目约定已被其他操作更新，请重新核验后保存，避免覆盖新版本");
    }
    const minimum = values.minNewEpisodeSec ?? current?.minNewEpisodeSec ?? 0;
    const maximum = values.maxNewEpisodeSec ?? current?.maxNewEpisodeSec ?? Number.POSITIVE_INFINITY;
    if (minimum > maximum) throw new Error("单集最长时长不能小于最短时长");
    const target = values.targetEpisodeSec ?? current?.targetEpisodeSec;
    if (target != null && (target < minimum || target > maximum)) {
      throw new Error("单集目标时长必须位于最短和最长时长之间");
    }
    const targetChaptersPerEpisode = values.targetChaptersPerEpisode ?? current?.targetChaptersPerEpisode ?? 1;
    const maxChaptersPerEpisode = values.maxChaptersPerEpisode ?? current?.maxChaptersPerEpisode ?? 4;
    if (targetChaptersPerEpisode < 1 || targetChaptersPerEpisode > 4 ||
        maxChaptersPerEpisode < 1 || maxChaptersPerEpisode > 4 ||
        targetChaptersPerEpisode > maxChaptersPerEpisode) {
      throw new Error("章节密度必须满足：目标1–4章/集、上限1–4章/集，且目标不得高于上限");
    }
    const config = this.database.saveAdaptationConfig(projectId, values);
    return config;
  }

  importNovel(projectId: string, sourcePath: string) {
    const project = assertProjectWritable(this.database, projectId);
    const config = this.database.getAdaptationConfig(projectId);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      throw new Error("原著必须是存在的 TXT、MD 或 DOCX 文件");
    }
    if (![".txt", ".md", ".markdown", ".docx"].includes(extname(sourcePath).toLowerCase())) {
      throw new Error("原著只支持 TXT、MD 或 DOCX 文件");
    }
    const snapshot = immutableSnapshot(sourcePath, project.rootPath);
    const bytes = readFileSync(snapshot.destination);
    if (sha256(bytes) !== snapshot.checksum) throw new Error("原著快照摘要不符，不能继续导入");
    // Parse before registering a source. A malformed novel must not become
    // the newest authority with an empty chapter index.
    const parsed = parseNovelChapters(
      "pending", snapshot.checksum, documentTextFromBytes(sourcePath, bytes),
      config?.sourceChapterStart, config?.sourceChapterEnd,
    );
    const document = this.database.addSourceDocument({
      projectId,
      kind: "novel",
      name: basename(sourcePath),
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: { immutable: true, size: snapshot.size },
    });
    const existing = this.database.listSourceChapters(document.id);
    const reparsed = parsed.map((chapter) => ({
      ...chapter, documentId: document.id, id: `${document.id}-chapter-${chapter.chapterNumber}`,
    }));
    const structureChanged = !!existing.length && (existing.length !== reparsed.length || reparsed.some((chapter, index) => {
      const old = existing[index];
      return !old || old.chapterNumber !== chapter.chapterNumber || old.title !== chapter.title
        || old.startOffset !== chapter.startOffset || old.endOffset !== chapter.endOffset || old.checksum !== chapter.checksum;
    }));
    let chapters = existing.length ? existing : reparsed;
    if (!existing.length) {
      this.database.replaceSourceChapters(document.id, reparsed);
    } else if (structureChanged) {
      if (this.database.listWritingRuns(projectId).some(run => ["queued", "running", "validating"].includes(run.status))) {
        throw new Error("原著章节索引需要修复，但本项目仍有写作任务运行；请等待任务结束后重新登记原著");
      }
      // A parser repair may split text that was previously merged into an
      // adjacent chapter. Carry only exact paragraph annotations to their new
      // coordinates; never copy generated prose or infer missing content.
      const oldBeats = existing.flatMap(chapter => chapter.beats.map(beat => ({ chapterNumber: chapter.chapterNumber, beat })));
      const used = new Set<number>();
      const findCandidate = (sourceText: string, chapterNumber: number) => {
        let index = oldBeats.findIndex((candidate, candidateIndex) => !used.has(candidateIndex)
          && candidate.chapterNumber === chapterNumber && candidate.beat.sourceText === sourceText);
        if (index < 0) index = oldBeats.findIndex((candidate, candidateIndex) => !used.has(candidateIndex)
          && Math.abs(candidate.chapterNumber - chapterNumber) <= 1 && candidate.beat.sourceText === sourceText);
        return index;
      };
      chapters = reparsed.map(chapter => ({ ...chapter, beats: chapter.beats.map(beat => {
        const candidateIndex = findCandidate(beat.sourceText, chapter.chapterNumber);
        if (candidateIndex < 0) return beat;
        used.add(candidateIndex);
        const candidate = oldBeats[candidateIndex].beat;
        return { ...candidate, sourceBeatId: beat.sourceBeatId, paragraphIndex: beat.paragraphIndex, sourceText: beat.sourceText };
      }) }));
      this.database.replaceSourceChapters(document.id, chapters);
      for (const artifact of this.database.listWritingArtifacts(projectId, "builder_document")) {
        if (artifact.scopeKey.startsWith("execution:")) continue;
        this.database.updateWritingArtifactStatus(artifact.id, "stale");
        this.database.updateWritingArtifactMetadata(artifact.id, { ...artifact.metadata,
          sourceIndexRepaired: document.id, sourceIndexChecksum: document.checksum, sourceIndexRepairedAt: new Date().toISOString() });
      }
    }
    const chapterNumbers = new Set(chapters.map((chapter) => chapter.chapterNumber));
    const missingChapters = Array.from(
      { length: Math.max(0, chapters.at(-1)?.chapterNumber ?? 0) },
      (_, index) => index + 1,
    ).filter((number) => !chapterNumbers.has(number));
    return {
      document,
      totalChapters: chapters.length,
      seasonChapters: chapters.filter((chapter) => chapter.inSeasonRange).length,
      firstChapter: chapters[0]?.chapterNumber ?? null,
      lastChapter: chapters.at(-1)?.chapterNumber ?? null,
      missingChapters,
      reindexed: structureChanged,
    };
  }

  importScripts(
    projectId: string,
    sourcePath: string,
    options: {
      extractProjectAssets?: boolean;
      assetCategories?: ProjectAssetExtractionCategory[];
    } = {},
  ) {
    const project = assertProjectWritable(this.database, projectId);
    const config = this.database.getAdaptationConfig(projectId);
    const candidates = collectScripts(sourcePath)
      .flatMap((script) => {
        // Markdown script bundles commonly use headings such as
        // `## 第一集《标题》`. Keep the match line-bound so a bundle title like
        // `第1—5集` cannot be mistaken for a single episode heading.
        const headings = [...script.text.matchAll(
          /^[\t ]*(?:#{1,6}[\t ]*)?(?:第[\t ]*([零〇一二两三四五六七八九十百千\d]+)[\t ]*集|EP(?:ISODE)?[\t ]*[-_：:]?[\t ]*(\d{1,3})).*$/gim,
        )];
        if (headings.length <= 1 && script.episodeNumber !== null) return [script];
        if (!headings.length) return [];
        return headings.map((heading, index) => {
          const episodeNumber = heading[1]
            ? chineseInteger(heading[1])
            : Number(heading[2]);
          const start = heading.index ?? 0;
          const end = headings[index + 1]?.index ?? script.text.length;
          const text = script.text.slice(start, end).trim();
          return {
            ...script,
            episodeNumber,
            episodeLabel: String(episodeNumber),
            name: `EP${String(episodeNumber).padStart(3, "0")}.txt`,
            sourcePath: `${script.sourcePath}#EP${String(episodeNumber).padStart(3, "0")}`,
            bytes: new TextEncoder().encode(text),
            text,
            kind: "reference_script" as const,
            estimatedDurationSec: estimateScriptDuration(text),
          };
        });
      })
      .filter((script) => script.kind === "reference_script" && script.episodeNumber !== null)
      .sort((left, right) => left.episodeNumber! - right.episodeNumber! || left.name.localeCompare(right.name));
    if (!candidates.length) throw new Error("目录或 ZIP 中没有识别到带集号的 TXT、MD 或 DOCX 剧本");
    const { selected: scripts, skipped: skippedVersions } =
      selectLatestScriptVersions(candidates);
    const imported = scripts.map((script) => {
      const snapshot = immutableSnapshotBytes(
        script.bytes,
        project.rootPath,
        script.name,
      );
      const document = this.database.addSourceDocument({
        projectId,
        kind: "reference_script",
        name: script.name,
        originalPath: script.sourcePath,
        snapshotPath: snapshot.destination,
        checksum: snapshot.checksum,
        metadata: {
          immutable: true,
          directScriptImport: true,
          importRoot: resolve(sourcePath),
          episodeNumber: script.episodeNumber,
          episodeLabel: script.episodeLabel,
          estimatedDurationSec: script.estimatedDurationSec,
          selectedVersion: script.versionParts,
          selectedSourcePath: script.sourcePath,
        },
      });
      return { script, snapshot, document };
    });
    // An upload is an intake boundary, not a five-episode writing boundary.
    // Make every recognized contiguous group immediately available to the
    // breakdown workbench, while keeping each worker run small (at most five
    // episodes). This lets a creator upload EP001 today, EP002 tomorrow, or a
    // whole season folder without waiting for an arbitrary five-episode block.
    const uploadGroups: Array<typeof imported> = [];
    let currentGroup: typeof imported = [];
    for (const item of imported) {
      const episode = item.script.episodeNumber!;
      const previousEpisode = currentGroup.at(-1)?.script.episodeNumber;
      if (currentGroup.length > 0 && (currentGroup.length === 5 || episode !== previousEpisode! + 1)) {
        uploadGroups.push(currentGroup);
        currentGroup = [];
      }
      currentGroup.push(item);
    }
    if (currentGroup.length) uploadGroups.push(currentGroup);
    const artifacts: WritingArtifact[] = [];
    const incompleteBatches: Array<{ scopeKey: string; episodes: number[]; missingEpisodes: number[] }> = [];
    for (const items of uploadGroups) {
      const episodeNumbers = items.map((item) => item.script.episodeNumber!).sort((left, right) => left - right);
      const batchStart = episodeNumbers[0];
      const batchEnd = episodeNumbers.at(-1)!;
      const scopeKey = batchStart === batchEnd
        ? `EP${String(batchStart).padStart(3, "0")}`
        : `EP${String(batchStart).padStart(3, "0")}-${String(batchEnd).padStart(3, "0")}`;
      const ordered = episodeNumbers.map((episode) => items.find((item) => item.script.episodeNumber === episode)!);
      const fingerprint = sha256(JSON.stringify(ordered.map((item) => [item.script.episodeNumber, item.snapshot.checksum])));
      const existing = this.database.listWritingArtifacts(projectId, "episode_batch", scopeKey)
        .find((artifact) => artifact.status === "approved" && artifact.metadata.directImportFingerprint === fingerprint);
      let artifact = existing;
      if (!artifact) {
        const root = writingRoot(project.rootPath);
        const artifactFolder = join(root, "artifacts", "episode_batch", scopeKey);
        mkdirSync(artifactFolder, { recursive: true });
        const envelope = {
          schemaVersion: "1.0",
          artifactId: `script-import-${scopeKey}-${fingerprint.slice(0, 12)}`,
          artifactType: "episode_batch",
          version: 1,
          projectId,
          status: "approved",
          data: {
            importMode: "direct-script",
            batchStart,
            batchEnd,
            scripts: ordered.map((item) => ({
              episode: item.script.episodeNumber,
              targetSeconds: item.script.estimatedDurationSec ?? config?.targetEpisodeSec ?? null,
              cleanTextPath: item.snapshot.destination,
              cleanTextSha256: item.snapshot.checksum,
            })),
          },
        };
        const bytes = `${JSON.stringify(envelope, null, 2)}\n`;
        const checksum = sha256(bytes);
        const artifactPath = join(artifactFolder, `${checksum}.json`);
        const markdownPath = join(artifactFolder, `${checksum}.md`);
        if (!existsSync(artifactPath)) writeFileSync(artifactPath, bytes, { flag: "wx" });
        if (!existsSync(markdownPath)) {
          writeFileSync(markdownPath, `# ${scopeKey} 上传剧本\n\n已按本次识别到的 ${episodeNumbers.length} 集归档，可直接生成 15 秒或 30 秒分镜提示词。\n`, { flag: "wx" });
        }
        const created = this.database.createWritingArtifact({
          projectId,
          kind: "episode_batch",
          scopeKey,
          path: artifactPath,
          checksum,
          contractRevision: config?.contractRevision ?? "direct-script-import-v1",
          metadata: {
            directScriptImport: true,
            directImportFingerprint: fingerprint,
            episodeNumbers,
            textFiles: ordered.map((item) => ({
              episodeNumber: item.script.episodeNumber,
              path: item.snapshot.destination,
              sha256: item.snapshot.checksum,
            })),
            markdownPath,
            markdownChecksum: sha256(readFileSync(markdownPath)),
          },
        });
        artifact = this.database.promoteWritingArtifact(created.id)!;
      }
      artifacts.push(artifact);
      for (const item of ordered) {
        this.database.upsertEpisodeWritingState(projectId, item.script.episodeNumber!, {
          estimatedDurationSec: item.script.estimatedDurationSec,
          targetDurationSec: item.script.estimatedDurationSec ?? config?.targetEpisodeSec ?? null,
          status: "approved",
          approvedArtifactId: artifact.id,
        });
      }
    }
    const extractionRun = options.extractProjectAssets === false
      ? null
      : this.startProjectAssetExtraction(
          projectId,
          options.assetCategories ?? ["character", "wardrobe", "animal", "scene", "prop"],
        );
    return {
      count: imported.length,
      recognizedEpisodes: imported.map((item) => item.script.episodeNumber!),
      documents: imported.map((item) => item.document),
      artifacts,
      completeBatches: artifacts.map((artifact) => ({ scopeKey: artifact.scopeKey, artifactId: artifact.id, episodes: artifact.metadata.episodeNumbers })),
      incompleteBatches,
      skippedVersions: skippedVersions.map((script) => ({
        episodeNumber: script.episodeNumber,
        name: script.name,
        sourcePath: script.sourcePath,
        version: script.versionParts,
      })),
      assetExtractionRunId: extractionRun?.id ?? null,
    };
  }

  private latestImportedAssetSourceEpisodes(projectId: string): ProjectAssetSourceEpisode[] {
    const latest = new Map<number, ReturnType<DramaDatabase["listSourceDocuments"]>[number]>();
    for (const document of this.database.listSourceDocuments(projectId)) {
      if (document.kind !== "reference_script" || document.metadata.directScriptImport !== true) continue;
      const episodeNumber = Number(document.metadata.episodeNumber);
      if (!Number.isInteger(episodeNumber) || episodeNumber <= 0 || latest.has(episodeNumber)) continue;
      if (!existsSync(document.snapshotPath)) continue;
      latest.set(episodeNumber, document);
    }
    return [...latest.entries()].sort(([left], [right]) => left - right).map(([number, document]) => ({
      number,
      title: `第${number}集`,
      text: decodeText(readFileSync(document.snapshotPath)),
      checksum: document.checksum,
    }));
  }

  refreshProjectAssetVariantPrompts(projectId: string, variantIds?: string[]) {
    const project = assertProjectWritable(this.database, projectId);
    const episodes = this.latestImportedAssetSourceEpisodes(projectId);
    if (!episodes.length) throw new Error("项目中没有已导入的正式剧本，无法重写资产提示词");
    const requestedIds = variantIds ? new Set(variantIds) : null;
    const variants = this.database.listProjectAssetVariants(projectId)
      .filter((variant) => variant.status !== "archived" &&
        variant.status !== "generating" &&
        (!requestedIds || requestedIds.has(variant.id)));
    const definitions = this.database.listProjectAssetDefinitions(projectId)
      .filter((definition) => definition.status !== "archived");
    const definitionById = new Map(definitions.map((definition) => [definition.id, definition]));
    const registry = readBuilderVersion<LocationRegistry>(this.database, projectId, locationScopes.confirmed);
    const preview = extractProjectAssetPreview({
      project,
      episodes,
      categories: ["character", "wardrobe", "animal", "scene", "prop"],
      sceneRegistry: registry?.artifact.status === "approved" ? registry.data : undefined,
    });
    const itemByAssetKey = new Map(preview.items.map((item) => [item.key, item]));
    const itemByIdentity = new Map(preview.items.map((item) => [
      `${item.kind}:${item.canonicalName.trim().toLocaleLowerCase()}`,
      item,
    ]));
    const occurrences = this.database.listProjectAssetOccurrences(projectId);
    const occurrencesByVariant = new Map<string, typeof occurrences>();
    for (const occurrence of occurrences) {
      const values = occurrencesByVariant.get(occurrence.variantId) ?? [];
      values.push(occurrence);
      occurrencesByVariant.set(occurrence.variantId, values);
    }
    const characterDefinitions = definitions.filter((definition) => definition.kind === "character_individual");
    const characterByAssetId = new Map(characterDefinitions.map((definition) => [definition.id, definition.canonicalName]));
    const characterScenes = new Map<string, Set<string>>();
    for (const occurrence of occurrences) {
      const name = characterByAssetId.get(occurrence.assetId);
      if (!name) continue;
      const key = `${occurrence.episodeNumber}:${occurrence.sceneKey}`;
      const names = characterScenes.get(key) ?? new Set<string>();
      names.add(name);
      characterScenes.set(key, names);
    }
    const updates: Array<{ variantId: string; generationPrompt: string }> = [];
    for (const variant of variants) {
      const definition = definitionById.get(variant.assetId);
      if (!definition) continue;
      const item = (definition.assetKey ? itemByAssetKey.get(definition.assetKey) : undefined) ??
        itemByIdentity.get(`${definition.kind}:${definition.canonicalName.trim().toLocaleLowerCase()}`);
      const compiled = item?.variants.find((candidate) => candidate.variantCode === variant.variantCode);
      let generationPrompt = compiled?.generationPrompt.trim() ?? "";
      if (!generationPrompt) {
        const variantOccurrences = occurrencesByVariant.get(variant.id) ?? [];
        const evidence = [...new Set([
          ...definition.evidence,
          ...variantOccurrences.map((occurrence) => occurrence.evidence),
        ].map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean))]
          .join("；")
          .slice(0, 900) || definition.description;
        if (definition.kind === "character_individual") {
          const peers = [...new Set(variantOccurrences.flatMap((occurrence) =>
            [...characterScenes.get(`${occurrence.episodeNumber}:${occurrence.sceneKey}`) ?? []]))]
            .filter((name) => name !== definition.canonicalName)
            .sort();
          const phase = variantOccurrences.find((occurrence) => occurrence.narrativePhase)?.narrativePhase
            ?.split("·")[0] ?? "默认年龄阶段";
          generationPrompt = variant.variantType === "identity"
            ? characterIdentityPrompt(project, definition.canonicalName, phase, evidence, null, peers)
            : characterLookPrompt(project, definition.canonicalName, phase, variant.label, evidence, null, peers);
        } else if (definition.kind === "character_ensemble" || definition.kind === "crowd") {
          generationPrompt = groupPrompt(project, definition.canonicalName, evidence);
        } else if (definition.kind === "animal") {
          generationPrompt = animalPrompt(project, definition.canonicalName, evidence, variant.label);
        } else if (definition.kind === "scene") {
          generationPrompt = scenePrompt(project, definition.canonicalName, variant.label, evidence);
        } else if (definition.kind === "prop") {
          generationPrompt = propPrompt(project, definition.canonicalName, evidence, variant.label);
        }
      }
      if (generationPrompt) updates.push({ variantId: variant.id, generationPrompt });
    }
    const refreshedCount = this.database.updateProjectAssetGenerationPrompts(projectId, updates);
    return {
      requestedCount: variants.length,
      refreshedCount,
      unchangedCount: variants.length - refreshedCount,
      planningVersion: preview.planningVersion,
    };
  }

  startProjectAssetExtraction(
    projectId: string,
    categories: ProjectAssetExtractionCategory[] = ["character", "wardrobe", "animal", "scene", "prop"],
  ) {
    const project = assertProjectWritable(this.database, projectId);
    const episodes = this.latestImportedAssetSourceEpisodes(projectId);
    if (!episodes.length) throw new Error("项目中没有已导入的正式剧本，无法抽取整剧资产");
    const normalizedCategories = [...new Set(categories)];
    if (normalizedCategories.includes("wardrobe") && !normalizedCategories.includes("character")) {
      normalizedCategories.unshift("character");
    }
    const episodeChecksums = Object.fromEntries(episodes.map((episode) => [String(episode.number), episode.checksum]));
    const sourceFingerprint = sha256(JSON.stringify({
      extractorRevision: PROJECT_ASSET_EXTRACTOR_REVISION,
      episodeChecksums,
    }));
    const existing = this.database.listProjectAssetExtractionRuns(projectId)
      .find((run) => run.sourceFingerprint === sourceFingerprint &&
        JSON.stringify(run.categories) === JSON.stringify(normalizedCategories) &&
        ["queued", "extracting", "awaiting_confirmation"].includes(run.status));
    if (existing) return existing;
    const run = this.database.createProjectAssetExtractionRun({
      projectId,
      sourceFingerprint,
      categories: normalizedCategories,
      progressTotal: episodes.length,
    });
    queueMicrotask(() => {
      try {
        this.processProjectAssetExtractionRun(run.id, project, episodes);
      } catch (error) {
        this.database.updateProjectAssetExtractionRun(run.id, {
          status: "failed",
          errorMessage: error instanceof Error ? error.message : "整剧资产抽取失败",
        });
      }
    });
    return run;
  }

  processProjectAssetExtractionRun(
    runId: string,
    projectOverride?: Project | null,
    episodeOverride?: ProjectAssetSourceEpisode[],
  ) {
    const run = this.database.getProjectAssetExtractionRun(runId);
    if (!run) throw new Error("整剧资产抽取任务不存在");
    const project = projectOverride ?? this.database.getProject(run.projectId);
    if (!project) throw new Error("项目不存在");
    const episodes = episodeOverride ?? this.latestImportedAssetSourceEpisodes(run.projectId);
    if (!episodes.length) throw new Error("没有可抽取的正式剧本");
    this.database.updateProjectAssetExtractionRun(runId, {
      status: "extracting",
      progressCurrent: 0,
      progressTotal: episodes.length,
      errorMessage: null,
    });
    const allCategories: ProjectAssetExtractionCategory[] = ["character", "wardrobe", "animal", "scene", "prop"];
    const registry = readBuilderVersion<LocationRegistry>(this.database, project.id, locationScopes.confirmed);
    const sceneRegistry = registry?.artifact.status === "approved" ? registry.data : undefined;
    const previews: ProjectAssetExtractionPreview[] = [];
    for (const [index, episode] of episodes.entries()) {
      const cacheChecksum = sha256(JSON.stringify({
        extractorRevision: PROJECT_ASSET_EXTRACTOR_REVISION,
        sourceChecksum: episode.checksum,
        locationRegistryChecksum: registry?.artifact.status === "approved" ? registry.artifact.checksum : null,
      }));
      let preview = this.database.getProjectAssetEpisodeCache(project.id, episode.number, cacheChecksum);
      if (!preview) {
        preview = extractProjectAssetPreview({ project, episodes: [episode], categories: allCategories, sceneRegistry });
        this.database.putProjectAssetEpisodeCache(project.id, episode.number, cacheChecksum, preview);
      }
      previews.push(preview);
      this.database.updateProjectAssetExtractionRun(runId, { progressCurrent: index + 1 });
    }
    const episodeChecksums = Object.fromEntries(episodes.map((episode) => [String(episode.number), episode.checksum]));
    const preview = mergeProjectAssetPreviews({ previews, episodeChecksums, categories: run.categories });
    this.database.updateProjectAssetExtractionRun(runId, {
      status: "awaiting_confirmation",
      progressCurrent: episodes.length,
      preview,
      errorMessage: null,
    });
    return this.database.getProjectAssetExtractionRun(runId)!;
  }

  updateProjectAssetExtractionPreview(
    projectId: string,
    runId: string,
    preview: ProjectAssetExtractionPreview,
  ) {
    const run = this.database.getProjectAssetExtractionRun(runId);
    if (!run || run.projectId !== projectId) throw new Error("整剧资产抽取任务不存在");
    if (run.status !== "awaiting_confirmation") throw new Error("当前资产清单不能编辑");
    if (preview.sourceFingerprint !== run.sourceFingerprint || preview.items.length > 2000) {
      throw new Error("资产清单来源不匹配或数量异常");
    }
    if (preview.items.some((item) => item.kind === "scene"
      && item.locationMappingStatus && item.locationMappingStatus !== "resolved" && item.selected)) {
      throw new Error("待确认场景映射不能进入资产生成，请先在场景名称总表完成映射");
    }
    return this.database.updateProjectAssetExtractionRun(runId, {
      preview: refreshExtractionPreviewSummary(preview),
    })!;
  }

  confirmProjectAssetExtraction(
    projectId: string,
    runId: string,
    options: { preserveUnmatched?: boolean } = {},
  ) {
    const run = this.database.getProjectAssetExtractionRun(runId);
    if (!run || run.projectId !== projectId || !run.preview) throw new Error("待确认资产清单不存在");
    if (run.status !== "awaiting_confirmation") throw new Error("资产清单已经应用或仍在抽取");
    if (run.preview.items.some((item) => item.kind === "scene"
      && item.locationMappingStatus && item.locationMappingStatus !== "resolved" && item.selected)) {
      throw new Error("待确认场景映射不能进入资产生成，请先在场景名称总表完成映射");
    }
    const sourceDocuments = this.database.listSourceDocuments(projectId);
    const source = sourceDocuments
      .find((document) => document.kind === "reference_script" && document.metadata.directScriptImport === true)
      ?? sourceDocuments.find((document) => document.kind === "novel");
    if (!source) throw new Error("资产清单缺少原著或正式剧本来源");
    const selectedItems = run.preview.items.filter((item) => item.selected);
    const selectedVariantKeys = new Set(selectedItems.flatMap((item) =>
      item.variants.filter((variant) => variant.selected).map((variant) => variant.key)));
    const converted = {
      sourceChecksum: source.checksum,
      planningVersion: run.preview.planningVersion,
      episodes: Object.keys(run.preview.episodeChecksums).map(Number).sort((a, b) => a - b)
        .map((number) => ({ number, title: `第${number}集`, text: "" })),
      definitions: selectedItems.map((item) => ({
        key: item.key,
        kind: item.kind,
        canonicalName: item.canonicalName,
        aliases: item.aliases,
        tier: item.tier,
        description: item.description,
        evidence: item.evidence,
        groupProfile: item.groupProfile,
        sceneProfile: item.sceneProfile,
      })),
      variants: selectedItems.flatMap((item) => item.variants
        .filter((variant) => variant.selected)
        .map((variant) => ({
          key: variant.key,
          assetKey: item.key,
          variantCode: variant.variantCode,
          variantType: variant.variantType,
          label: variant.label,
          description: variant.description,
          generationPrompt: variant.generationPrompt,
          sceneProfile: variant.sceneProfile,
        }))),
      occurrences: selectedItems.flatMap((item) => item.occurrences
        .filter((occurrence) => selectedVariantKeys.has(occurrence.variantKey))
        .map((occurrence) => ({
          assetKey: item.key,
          variantKey: occurrence.variantKey,
          episodeNumber: occurrence.episodeNumber,
          sceneKey: occurrence.sceneKey,
          evidence: occurrence.evidence,
          narrativePhase: occurrence.narrativePhase,
          continuityState: occurrence.continuityState,
          sourceAuthority: occurrence.sourceAuthority ?? "approved_script",
        }))),
      warnings: run.preview.warnings,
      summary: {
        episodeCount: Object.keys(run.preview.episodeChecksums).length,
        assetCount: selectedItems.length,
        variantCount: selectedVariantKeys.size,
        individualCount: selectedItems.filter((item) => item.kind === "character_individual").length,
        ensembleCount: selectedItems.filter((item) => item.kind === "character_ensemble").length,
        crowdCount: selectedItems.filter((item) => item.kind === "crowd").length,
        sceneCount: selectedItems.filter((item) => item.kind === "scene").length,
        propCount: selectedItems.filter((item) => item.kind === "prop").length,
        requiredReferenceCount: 0,
      },
    };
    const applied = this.database.applyDevelopmentAssetPlan(projectId, source.id, converted);
    if (!options.preserveUnmatched) {
      this.database.archiveProjectAssetsMissingFrom(projectId, selectedItems.map((item) => item.key));
      this.database.archiveProjectAssetVariantsMissingFrom(projectId, [...selectedVariantKeys]);
    }
    this.database.updateProjectAssetPlanSource(projectId, run.sourceFingerprint, run.preview.planningVersion);
    this.database.syncProjectCharacterAssets(projectId);
    this.database.updateProjectAssetExtractionRun(runId, { status: "applied" });
    return {
      ...applied,
      preservedUnmatched: Boolean(options.preserveUnmatched),
      run: this.database.getProjectAssetExtractionRun(runId),
    };
  }

  previewDevelopmentAssets(projectId: string, sourcePath: string) {
    assertProjectWritable(this.database, projectId);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      throw new Error("中文开发稿必须是存在的文件");
    }
    if (!/\.(?:md|markdown|txt)$/i.test(sourcePath)) {
      throw new Error("中文开发稿只支持 MD、MARKDOWN 或 TXT 文件");
    }
    const text = readFileSync(sourcePath, "utf8");
    const preview = parseDevelopmentAssetPlan(text, assertProjectWritable(this.database, projectId));
    if (preview.episodes.length > 5) {
      throw new Error("一次资产预生产最多导入5集开发稿");
    }
    return { sourcePath: resolve(sourcePath), ...preview };
  }

  importDevelopmentAssets(projectId: string, sourcePath: string) {
    const project = assertProjectWritable(this.database, projectId);
    const preview = this.previewDevelopmentAssets(projectId, sourcePath);
    const snapshot = immutableSnapshot(sourcePath, project.rootPath);
    if (snapshot.checksum !== preview.sourceChecksum) {
      throw new Error("中文开发稿在预览和快照之间发生变化，请重新预览");
    }
    const document = this.database.addSourceDocument({
      projectId,
      kind: "development_script",
      name: basename(sourcePath),
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: {
        immutable: true,
        assetPreproduction: true,
        episodeNumbers: preview.episodes.map((episode) => episode.number),
        planningVersion: preview.planningVersion,
      },
    });
    const applied = this.database.applyDevelopmentAssetPlan(projectId, document.id, preview);
    return { document, preview, ...applied };
  }

  previewExecutionScriptAlignment(projectId: string, sourcePath: string) {
    assertProjectWritable(this.database, projectId);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      throw new Error("英文执行稿必须是存在的文件");
    }
    if (!/\.(?:md|markdown|txt)$/i.test(sourcePath)) {
      throw new Error("英文执行稿只支持 MD、MARKDOWN 或 TXT 文件");
    }
    const development = this.database.listSourceDocuments(projectId)
      .find((item) => item.kind === "development_script");
    if (!development || !existsSync(development.snapshotPath)) {
      throw new Error("请先应用中文开发稿资产计划");
    }
    const developmentText = readFileSync(development.snapshotPath, "utf8");
    const executionText = readFileSync(sourcePath, "utf8");
    return {
      sourcePath: resolve(sourcePath),
      developmentDocumentId: development.id,
      ...validateExecutionScriptAlignment(developmentText, executionText),
    };
  }

  importExecutionScript(projectId: string, sourcePath: string) {
    const project = assertProjectWritable(this.database, projectId);
    const plan = this.database.listProjectAssetPlans(projectId)[0];
    if (!plan || plan.status !== "asset_library_ready") {
      throw new Error("项目资产库尚未全部就绪，英文执行稿不能进入拆镜阶段");
    }
    const alignment = this.previewExecutionScriptAlignment(projectId, sourcePath);
    if (!alignment.passed) {
      throw new Error(`英文执行稿不满足“仅修改台词正文”：发现${alignment.errors.length}处结构差异`);
    }
    if (alignment.dialogueLanguage !== "en-US") {
      throw new Error("执行稿台词未识别为英文；请检查是否仍为中文开发台词");
    }
    const snapshot = immutableSnapshot(sourcePath, project.rootPath);
    if (snapshot.checksum !== alignment.executionChecksum) {
      throw new Error("英文执行稿在对齐和快照之间发生变化，请重新检查");
    }
    const document = this.database.addSourceDocument({
      projectId,
      kind: "execution_script",
      name: basename(sourcePath),
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: {
        immutable: true,
        alignedDevelopmentDocumentId: alignment.developmentDocumentId,
        developmentChecksum: alignment.developmentChecksum,
        dialogueLanguage: alignment.dialogueLanguage,
        dialogueLineCount: alignment.dialogueLines.length,
        dialogueKeys: alignment.dialogueLines.map((item) => item.key),
        timingPolicy: "english-words-per-minute",
      },
    });
    return { document, alignment };
  }

  scanRuntimes(projectId: string, sourcePath: string) {
    const { project, config } = this.context(projectId);
    const scanned = scanVideoRuntimes(sourcePath).filter(
      (item) => item.episodeNumber <= config.frozenThroughEpisode,
    );
    // A delivery folder may contain a numbered file and an ep-* alias. Count one per EP.
    const best = new Map<number, (typeof scanned)[number]>();
    const score = (item: (typeof scanned)[number]) =>
      (/^ep[-_\s]/i.test(basename(item.path)) ? 100 : 0) +
      statSync(item.path).mtimeMs / 1e15;
    for (const item of scanned) {
      const prior = best.get(item.episodeNumber);
      if (!prior || score(item) > score(prior)) best.set(item.episodeNumber, item);
    }
    for (const item of best.values()) {
      this.database.upsertEpisodeWritingState(projectId, item.episodeNumber, {
        actualRuntimeSec: item.durationSec,
        runtimeSource: "video",
      });
    }
    const manifest = {
      scannedAt: new Date().toISOString(),
      sourcePath: resolve(sourcePath),
      episodes: [...best.values()].sort((a, b) => a.episodeNumber - b.episodeNumber),
    };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2));
    const snapshot = immutableSnapshotBytes(bytes, project.rootPath, "runtime-scan.json");
    const document = this.database.addSourceDocument({
      projectId,
      kind: "runtime_scan",
      name: "runtime-scan.json",
      originalPath: resolve(sourcePath),
      snapshotPath: snapshot.destination,
      checksum: snapshot.checksum,
      metadata: {
        episodeCount: best.size,
        importRoot: resolve(sourcePath),
        sourcePath: resolve(sourcePath),
      },
    });
    return { document, episodes: manifest.episodes, budget: this.applyBudget(projectId) };
  }

  setRuntime(projectId: string, episodeNumber: number, actualRuntimeSec: number) {
    const { config } = this.context(projectId);
    if (episodeNumber > config.frozenThroughEpisode) {
      throw new Error("手工成片时长只用于已完成的冻结集");
    }
    const episode = this.database.upsertEpisodeWritingState(projectId, episodeNumber, {
      actualRuntimeSec,
      runtimeSource: "manual",
    });
    return { episode, budget: this.applyBudget(projectId) };
  }

  budget(projectId: string): WritingBudget {
    const config = this.database.getAdaptationConfig(projectId);
    if (!config) throw new Error("项目要求待设置");
    const episodes = this.database.listEpisodeWritingStates(projectId);
    const measuredRuntimeSec = episodes
      .filter((episode) => episode.episodeNumber <= config.frozenThroughEpisode)
      .reduce(
        (sum, episode) =>
          sum + (episode.actualRuntimeSec ?? episode.estimatedDurationSec ?? 0),
        0,
      );
    const remainingEpisodeCount = Math.max(
      0,
      config.seasonEpisodeCount - config.frozenThroughEpisode,
    );
    // Planning budgets are whole seconds so EP36–100 can sum exactly to the cap.
    const knownRuntimeSec = Math.round(measuredRuntimeSec);
    const fixedNewEpisodeSec =
      config.minNewEpisodeSec === config.maxNewEpisodeSec
        ? config.minNewEpisodeSec
        : null;
    const remainingSec = fixedNewEpisodeSec == null
      ? Math.max(0, config.seasonTotalSec - knownRuntimeSec)
      : fixedNewEpisodeSec * remainingEpisodeCount;
    const effectiveSeasonTotalSec =
      fixedNewEpisodeSec == null
        ? config.seasonTotalSec
        : knownRuntimeSec + remainingSec;
    const averageRemainingSec =
      remainingEpisodeCount > 0 ? remainingSec / remainingEpisodeCount : 0;
    const missingFrozen = episodes.filter(
      (episode) =>
        episode.episodeNumber <= config.frozenThroughEpisode &&
        episode.actualRuntimeSec == null &&
        episode.estimatedDurationSec == null,
    ).length;
    const outside =
      averageRemainingSec < config.minNewEpisodeSec ||
      averageRemainingSec > config.maxNewEpisodeSec;
    return {
      seasonTotalSec: effectiveSeasonTotalSec,
      knownRuntimeSec,
      remainingSec,
      remainingEpisodeCount,
      averageRemainingSec: Math.round(averageRemainingSec * 100) / 100,
      blocked: missingFrozen > 0 || outside,
      reason:
        missingFrozen > 0
          ? `前${config.frozenThroughEpisode}集中还有${missingFrozen}集缺少成片时长或剧本估时`
          : outside
            ? `剩余单集平均${averageRemainingSec.toFixed(1)}秒，不在${config.minNewEpisodeSec}–${config.maxNewEpisodeSec}秒范围内`
            : null,
    };
  }

  private applyBudget(projectId: string) {
    const { config } = this.context(projectId);
    const budget = this.budget(projectId);
    if (budget.blocked || budget.remainingEpisodeCount === 0) return budget;
    const totalInteger = Math.round(budget.remainingSec);
    const base = Math.floor(totalInteger / budget.remainingEpisodeCount);
    let extra = totalInteger - base * budget.remainingEpisodeCount;
    for (
      let episode = config.frozenThroughEpisode + 1;
      episode <= config.seasonEpisodeCount;
      episode += 1
    ) {
      const targetDurationSec = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      const state = this.database.getEpisodeWritingState(projectId, episode);
      if (state?.status !== "approved") {
        this.database.upsertEpisodeWritingState(projectId, episode, {
          targetDurationSec,
        });
      }
    }
    return this.budget(projectId);
  }

  private currentStoryGraphSummary(projectId: string, artifacts: WritingArtifact[]) {
    const persisted = this.database.storyGraphSummary(projectId);
    const artifact = artifacts.find(
      (item) => item.kind === "event_graph" && this.isUsableUpstreamArtifact(item),
    );
    if (!artifact) {
      return {
        ...persisted,
        artifactId: null,
        status: persisted.eventCount > 0 ? "approved" : "missing",
        authority: "activated-structured-state" as const,
      };
    }
    try {
      const raw = JSON.parse(readFileSync(artifact.path, "utf8")) as Record<string, unknown>;
      const data = (raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown>;
      const count = (key: string) => Array.isArray(data[key]) ? data[key].length : 0;
      const graphVersion = Number(data.graphVersion ?? raw.graphVersion ?? 0);
      return {
        graphVersion,
        semanticRevision: String(data.semanticRevision ?? raw.semanticRevision ?? ""),
        sourceSpanCount: count("sourceSpans"),
        eventCount: count("events"),
        edgeCount: count("edges"),
        threadCount: count("threads"),
        keyEventCount: count("keyEventSelection"),
        macroEventCount: count("macroEventCatalog"),
        selectedMacroEventCount: count("macroEventSelection"),
        causalLinkCount: count("causalLinks"),
        seedAssetCount: count("seedInventory"),
        animalTransferCount: count("animalFunctionTransfers"),
        decisionCount: count("mainlineDecisions"),
        allocationCount: count("allocations"),
        artifactId: artifact.id,
        status: artifact.status,
        authority: artifact.status === "approved" ? "approved-artifact" as const : "provisional-artifact" as const,
        // Kept only for diagnostics. It is not an input to the active creative chain.
        persistedLegacy: persisted,
      };
    } catch {
      // isUsableUpstreamArtifact already validates graph artifacts. This fallback
      // only protects the dashboard from a file disappearing between both reads.
      return {
        ...persisted,
        artifactId: null,
        status: persisted.eventCount > 0 ? "approved" : "missing",
        authority: "activated-structured-state" as const,
      };
    }
  }

  summary(projectId: string) {
    const config = this.database.getAdaptationConfig(projectId);
    if (!config) throw new Error("项目要求待设置，请打开构建剧本；未创建执行配置");
    const sourceDocuments = this.database.listSourceDocuments(projectId);
    const artifacts = this.database.listWritingArtifacts(projectId);
    const runs = this.database.listWritingRuns(projectId).map((run) => ({
      ...run,
      // The project workbench must distinguish a failed run for an older
      // imported script batch from a run for the currently approved batch.
      // Keep this lineage in the summary so the browser never retries a stale
      // manifest after the user imports a replacement script.
      inputArtifactIds: (() => {
        try {
          return this.readManifestInputIds(run.manifestPath);
        } catch {
          // A missing archived manifest must not hide the rest of the project
          // workbench. Such a run has no provable lineage and is therefore not
          // eligible for retry from a current batch card.
          return [];
        }
      })(),
      estimatedShotCount: (() => {
        try {
          const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
            parameters?: { adaptiveCapacityEstimates?: Array<{ baselineShotCount?: unknown }> };
          };
          const counts = manifest.parameters?.adaptiveCapacityEstimates ?? [];
          return counts.length
            ? counts.reduce((total, item) => total + Math.max(0, Number(item.baselineShotCount) || 0), 0)
            : null;
        } catch {
          return null;
        }
      })(),
    }));
    const reviews = this.database.listWritingReviews(projectId);
    const episodeStates = this.database.listEpisodeWritingStates(projectId);
    const outlineArtifact = artifacts.find(
      (item) =>
        item.kind === "episode_outline" &&
        (item.status === "approved" || item.status === "awaiting_human"),
    );
    let outlineEpisodes: Array<Record<string, unknown>> = [];
    if (outlineArtifact && existsSync(outlineArtifact.path)) {
      try {
        const parsed = JSON.parse(readFileSync(outlineArtifact.path, "utf8")) as {
          data?: { episodes?: Array<Record<string, unknown>> };
        };
        outlineEpisodes = parsed.data?.episodes ?? [];
      } catch {
        // The artifact checksum/content endpoint remains the source of truth for
        // malformed files; a summary failure must not hide the whole workspace.
      }
    }
    const outlineByEpisode = new Map(
      outlineEpisodes.map((episode) => [Number(episode.episode), episode]),
    );
    const batchByEpisode = new Map<number, {
      script: Record<string, unknown>;
      title?: string;
      hook?: string;
    }>();
    for (const artifact of artifacts.filter(
      (item) =>
        item.kind === "episode_batch" &&
        (item.status === "approved" || (
          item.status === "awaiting_human" &&
          item.metadata.qualityRubricRevision === WRITING_QUALITY_RUBRIC_REVISION
        )),
    )) {
      if (!existsSync(artifact.path)) continue;
      try {
        const parsed = JSON.parse(readFileSync(artifact.path, "utf8")) as {
          data?: { scripts?: Array<Record<string, unknown>> };
        };
        const textFiles = (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [];
        for (const script of parsed.data?.scripts ?? []) {
          const episodeNumber = Number(script.episode);
          if (!Number.isInteger(episodeNumber) || batchByEpisode.has(episodeNumber)) continue;
          const textPath = textFiles.find((item) =>
            item.path?.endsWith(`EP${String(episodeNumber).padStart(3, "0")}.txt`),
          )?.path;
          let title: string | undefined;
          let hook: string | undefined;
          if (textPath && existsSync(textPath)) {
            const text = readFileSync(textPath, "utf8");
            title = text.match(/^#\s*EP\d+\s*[：:]\s*(.+)$/m)?.[1]?.trim();
            const lines = text
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line && line !== "【切黑】" && !line.startsWith("#"));
            if (lines.length) hook = `当前修订稿结尾：${lines.at(-1)}`;
          }
          batchByEpisode.set(episodeNumber, { script, title, hook });
        }
      } catch {
        // A malformed artifact is exposed by the content endpoint; summary falls back to the outline.
      }
    }
    const latestNovel = sourceDocuments.find((item) => item.kind === "novel");
    const sourceBeatById = new Map(
      latestNovel
        ? this.database
            .listSourceChapters(latestNovel.id, true)
            .flatMap((chapter) =>
              chapter.beats.map((beat) => [
                beat.sourceBeatId,
                {
                  sourceBeatId: beat.sourceBeatId,
                  chapterNumber: chapter.chapterNumber,
                  chapterTitle: chapter.title,
                  sourceText: beat.sourceText,
                },
              ] as const),
            )
        : [],
    );
    const episodes = episodeStates.map((state) => {
      const outline = outlineByEpisode.get(state.episodeNumber);
      const batch = batchByEpisode.get(state.episodeNumber);
      if (!outline && !batch) return state;
      const sourceBeatIds = batch?.script.sourceBeatIds ?? outline?.sourceBeatIds;
      return {
        ...state,
        title: batch?.title ?? outline?.title,
        sourceBeatIds,
        sourceBeatDetails: Array.isArray(sourceBeatIds)
          ? sourceBeatIds
              .map((id) => sourceBeatById.get(String(id)))
              .filter(Boolean)
          : [],
        adaptationActions: batch
          ? [{ action: "rewrite", sourceBeatIds, reason: "当前待审剧本修订稿" }]
          : outline?.adaptationActions,
        corePromise: batch ? batch.title : outline?.corePromise,
        coreEvent: batch?.script.coreEvent ?? outline?.coreEvent,
        emotionalExplosion: batch?.script.emotionalExplosion ?? outline?.emotionalExplosion,
        endHook: batch?.script.endHook ?? outline?.endHook,
        hook: batch?.hook ?? (typeof outline?.endHook === "string" ? outline.endHook : undefined),
        scenes: batch?.script.scenes ?? outline?.scenes,
      };
    });
    const graph = this.currentStoryGraphSummary(projectId, artifacts);
    const memory = this.database.writingMemorySummary(projectId);
    const issues = this.database.listWritingIssues(projectId);
    const aiUsage = summarizeAiUsage({
      calls: this.database.listAiRunCalls(projectId),
      runs,
      artifacts,
      reviews,
      episodeStates,
    });
    return {
      config,
      // Documents only contain metadata here; chapter bodies and beats are separate.
      sourceDocuments,
      artifacts,
      runs,
      reviews,
      issues,
      aiUsage,
      graph,
      memory,
      episodes,
      budget: this.budget(projectId),
      progress: {
        sourceDocumentCount: sourceDocuments.length,
        artifactCount: artifacts.length,
        approvedArtifactCount: artifacts.filter((item) => item.status === "approved").length,
        staleArtifactCount: artifacts.filter((item) => item.status === "stale").length,
        legacyArtifactCount: artifacts.filter((item) => item.status === "legacy").length,
        awaitingHumanCount: artifacts.filter((item) => item.status === "awaiting_human").length,
        approvedEpisodeCount: episodeStates.filter((item) => item.status === "approved").length,
        unlockedEpisodeCount: episodeStates.filter((item) => item.status !== "locked").length,
        eventGraphNodeCount: graph.eventCount,
        eventGraphEdgeCount: graph.edgeCount,
        openWritingIssueCount: issues.filter((item) => ["open", "reopened"].includes(item.status)).length,
      },
    };
  }

  aiUsage(projectId: string) {
    const runs = this.database.listWritingRuns(projectId);
    const artifacts = this.database.listWritingArtifacts(projectId);
    const reviews = this.database.listWritingReviews(projectId);
    const episodeStates = this.database.listEpisodeWritingStates(projectId);
    const calls = this.database.listAiRunCalls(projectId);
    return {
      summary: summarizeAiUsage({ calls, runs, artifacts, reviews, episodeStates }),
      calls,
    };
  }

  startRun(projectId: string, values: {
    stage: WritingStage;
    scopeKey?: string;
    inputArtifactIds?: string[];
    idempotencyKey?: string;
    reviewProfile?: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability";
    executor?: "codex" | "chatgpt";
    previewOnly?: boolean;
    reviewAhead?: boolean;
    breakdownMode?: ShotBreakdownMode;
    shotCountPolicy?: StoryboardShotCountPolicy;
    sourceBreakdownArtifactId?: string;
    shotCountTargets?: Array<{ episode: number; shotCount: number }>;
    remakeEpisodeNumbers?: number[];
    remakeInstruction?: string;
    retryRootId?: string;
    retryAttempt?: number;
    retryStrategyChange?: string;
  }) {
    assertProjectWritable(this.database, projectId);
    assertGenericEntryRequired(values.stage);
    return startShotBreakdownRun(this.database, projectId, values);
  }

  updateRunProgress(
    runId: string,
    values: { current: number; total: number; message?: string },
    callbackToken: string,
  ) {
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    if (run.stage !== "shot_breakdown") {
      throw new Error("旧创作任务进度入口已退役；历史运行只读保留");
    }
    if (!callbackToken || !this.database.writingRunCallbackMatches(runId, sha256(callbackToken))) {
      throw new Error("进度回报凭证无效");
    }
    if (run.status === "failed") throw new Error("已失败或被替代的任务不能恢复进度；请启动正式重试任务");
    if (run.outputArtifactId) return run;
    if (values.current > values.total) throw new Error("已完成集数不能大于总集数");
    return this.database.updateWritingRun(runId, {
      status: "running",
      progressCurrent: values.current,
      progressTotal: values.total,
      progressMessage: values.message?.trim() || `已完成 ${values.current}/${values.total} 个步骤`,
      heartbeatAt: new Date().toISOString(),
      errorMessage: null,
    });
  }

  getRunOrchestration(runId: string) {
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    const runManifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as { parameters?: { stageRetryPolicy?: { rootRunId?: string } } };
    const rootRunId = runManifest.parameters?.stageRetryPolicy?.rootRunId ?? run.id;
    const latestDiagnosis = this.database
      .listWritingArtifacts(run.projectId, "root_cause_diagnosis", run.scopeKey)
      .find((artifact) => artifact.contractRevision === run.contractRevision && artifact.status === "approved" && artifact.metadata.rootRunId === rootRunId) ?? null;
    return {
      run,
      contractRevision: run.contractRevision,
      steps: this.database.listWritingRunSteps(runId),
      nextStep: this.database.listWritingRunSteps(runId).find((step) => step.status !== "completed") ?? null,
      retryGuidance: latestDiagnosis ? {
        artifactId: latestDiagnosis.id,
        path: latestDiagnosis.path,
        checksum: latestDiagnosis.checksum,
        diagnosis: JSON.parse(readFileSync(latestDiagnosis.path, "utf8")),
      } : null,
    };
  }

  outlineCatalog(projectId: string) {
    this.context(projectId);
    const expectedUnits = Array.from({ length: 8 }, (_, index) => ({
      unitId: `U${String(index + 6).padStart(2, "0")}`,
      batchStart: 61 + index * 5,
      batchEnd: 65 + index * 5,
    }));
    const approvedByUnit = new Map<string, WritingArtifact>();
    for (const artifact of this.database.listWritingArtifacts(projectId, "unit_outline")) {
      if (artifact.contractRevision !== WRITING_CONTRACT_REVISION || artifact.status !== "approved") continue;
      if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
        throw new Error(`已批准单元 ${artifact.scopeKey} 缺失或校验和不匹配`);
      }
      const parsed = JSON.parse(readFileSync(artifact.path, "utf8"));
      const output = validateWritingOutput("unit_outline", parsed);
      const data = output.data as { unitId: string; batchStart: number; batchEnd: number };
      if (!approvedByUnit.has(data.unitId)) approvedByUnit.set(data.unitId, artifact);
    }
    const units = expectedUnits.flatMap((expected) => {
      const artifact = approvedByUnit.get(expected.unitId);
      if (!artifact) return [];
      const data = validateWritingOutput("unit_outline", JSON.parse(readFileSync(artifact.path, "utf8"))).data as Record<string, unknown>;
      if (Number(data.batchStart) !== expected.batchStart || Number(data.batchEnd) !== expected.batchEnd) return [];
      return [{
          artifactId: artifact.id,
          checksum: artifact.checksum,
          unitId: data.unitId, batchStart: data.batchStart, batchEnd: data.batchEnd,
          storyCore: data.storyCore, coreConflict: data.coreConflict, emotionalHook: data.emotionalHook,
          unitStory: data.unitStory, entryState: data.entryState, exitState: data.exitState,
          nextUnitObligation: data.nextUnitObligation,
          episodes: (data.episodes as Array<Record<string, unknown>>).map((episode) => ({
            episode: episode.episode, outline: episode.outline, coreEvent: episode.coreEvent,
            emotionalExplosion: episode.emotionalExplosion, endingHook: episode.endingHook,
          })),
      }];
    });
    const supervisedUnitIds = new Set<string>();
    for (const artifact of this.database.listWritingArtifacts(projectId, "cross_unit_review")) {
      if (artifact.contractRevision !== WRITING_CONTRACT_REVISION || artifact.status !== "approved") continue;
      if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
        throw new Error(`已批准监督报告 ${artifact.scopeKey} 缺失或校验和不匹配`);
      }
      const output = validateWritingOutput("cross_unit_review", JSON.parse(readFileSync(artifact.path, "utf8")));
      const data = output.data as { reviewedUnitIds: string[]; verdict: string };
      const inputIds = new Set(this.database.writingArtifactInputIds(artifact.id));
      const evidenceBound = data.reviewedUnitIds.every((unitId) => {
        const current = approvedByUnit.get(unitId);
        return Boolean(current && inputIds.has(current.id));
      });
      if (data.verdict === "pass" && evidenceBound) data.reviewedUnitIds.forEach((unitId) => supervisedUnitIds.add(unitId));
    }
    // A mid-season architecture cutover must not force already approved
    // scripts back through outline generation. When a unit has no current
    // outline, an exact approved five-episode batch is its immutable history
    // boundary. Future/unwritten units still require both a current outline
    // and evidence-bound cross-unit supervision.
    const historicalApprovedUnits = expectedUnits.flatMap((expected) => {
      if (approvedByUnit.has(expected.unitId)) return [];
      const expectedEpisodes = Array.from(
        { length: expected.batchEnd - expected.batchStart + 1 },
        (_, index) => expected.batchStart + index,
      );
      const batch = this.database.listWritingArtifacts(projectId, "episode_batch")
        .find((artifact) => artifact.contractRevision === WRITING_CONTRACT_REVISION &&
          artifact.status === "approved" &&
          JSON.stringify(((artifact.metadata.episodeNumbers as number[] | undefined) ?? []).map(Number).sort((a, b) => a - b)) ===
            JSON.stringify(expectedEpisodes));
      if (!batch) return [];
      if (!existsSync(batch.path) || sha256(readFileSync(batch.path)) !== batch.checksum) {
        throw new Error(`已批准历史剧本 ${batch.scopeKey} 缺失或校验和不匹配`);
      }
      return [{
        unitId: expected.unitId,
        batchStart: expected.batchStart,
        batchEnd: expected.batchEnd,
        artifactId: batch.id,
        checksum: batch.checksum,
        scopeKey: batch.scopeKey,
        status: "approved_history" as const,
      }];
    });
    const historicalUnitIds = new Set(historicalApprovedUnits.map((item) => item.unitId));
    const exactEpisodeCoverage = expectedUnits.flatMap((expected) => {
      if (historicalUnitIds.has(expected.unitId)) {
        return Array.from({ length: 5 }, (_, index) => expected.batchStart + index);
      }
      const unit = units.find((item) => item.unitId === expected.unitId);
      return unit ? unit.episodes.map((episode) => Number(episode.episode)) : [];
    });
    const supervisedUnitList = [...supervisedUnitIds].sort();
    const catalogChecksum = sha256(JSON.stringify({
      contractRevision: WRITING_CONTRACT_REVISION,
      expectedUnits: 8,
      supervisedUnitIds: supervisedUnitList,
      historicalApprovedUnits,
      units,
    }));
    return {
      contractRevision: WRITING_CONTRACT_REVISION,
      expectedUnits: 8,
      complete: units.length + historicalApprovedUnits.length === 8 &&
        exactEpisodeCoverage.length === 40 &&
        exactEpisodeCoverage.every((episode, index) => episode === 61 + index) &&
        expectedUnits.every((item) => historicalUnitIds.has(item.unitId) || supervisedUnitIds.has(item.unitId)),
      catalogChecksum,
      supervisedUnitIds: supervisedUnitList,
      historicalApprovedUnits,
      units,
    };
  }

  callback(
    runId: string,
    values: {
      schemaVersion: "1.0";
      runId: string;
      manifestId: string;
      projectId: string;
      artifactType: string;
      artifactId: string;
      version: number;
      status: "awaiting_human";
      jsonPath: string;
      markdownPath: string;
      jsonSha256: string;
      markdownSha256: string;
      textFiles?: Array<{ path: string; sha256: string }>;
      telemetry?: {
        provider?: string;
        pricingProfile?: string;
        calls: AiCallTelemetry[];
      };
    },
    callbackToken: string,
  ) {
    const run = this.database.getWritingRun(runId);
    if (!run) throw new Error("写作任务不存在");
    if (run.stage !== "shot_breakdown") {
      throw new Error("旧创作任务回填入口已退役；历史运行只读保留");
    }
    if (!callbackToken || !this.database.writingRunCallbackMatches(runId, sha256(callbackToken))) {
      throw new Error("回填凭证无效");
    }
    const failedDuringCallbackValidation =
      run.status === "failed" &&
      !run.outputArtifactId &&
      (run.progressMessage === "拆镜回填校验失败" ||
        run.progressMessage === "后台执行未完成回填" ||
        run.progressMessage === "后台执行已中断，可重试" ||
        run.progressMessage === "生成完成，但本机回填校验失败" ||
        run.progressMessage?.startsWith("校验失败："));
    if (run.status === "failed" && !failedDuringCallbackValidation) {
      throw new Error("已失败或被替代的任务不能继续回填；请使用重试任务的新凭证");
    }
    const { root } = this.context(run.projectId);
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      manifestId: string;
      projectId: string;
      outputDir: string;
      expectedOutputs: Array<{
        kind: string;
        jsonPath: string;
        markdownPath: string;
        textPaths?: string[];
      }>;
      parameters?: {
        profile?: string;
        previewOnly?: boolean;
        reviewAhead?: boolean;
        qualityRubricRevision?: string;
        breakdownMode?: ShotBreakdownMode;
        secondsPerShot?: 15 | 30;
        shotCountPolicy?: "exactly-6-per-episode" | StoryboardShotCountPolicy;
        adaptiveCapacityEstimates?: Array<{
          episode: number;
          dialogueSeconds: number;
          estimatedSeconds: number;
          dialogueFloorShots: number;
          baselineShotCount: number;
          maximumWithoutBoundaryEvidence: number;
        }>;
        sourceBreakdownArtifactId?: string;
        shotCountTargets?: Array<{ episode: number; shotCount: number }>;
        remakeEpisodeNumbers?: number[];
        remakeInstruction?: string | null;
        codexModelRoute?: { model?: string; reasoningEffort?: string };
      };
      inputFiles: Array<{
        kind?: string;
        path: string;
        sha256: string;
        episodeNumber?: number;
      }>;
    };
    const originalManifestHash = run.expectedSchema.manifestSha256;
    if (
      typeof originalManifestHash !== "string" ||
      sha256(readFileSync(run.manifestPath)) !== originalManifestHash
    ) {
      throw new Error("任务 manifest 已被外部修改");
    }
    if (
      values.runId !== run.id ||
      values.manifestId !== manifest.manifestId ||
      values.projectId !== run.projectId ||
      values.artifactType !== contractArtifactType(run.stage)
    ) {
      throw new Error("回填封套与任务 manifest 不匹配");
    }
    if (values.telemetry) {
      this.database.recordAiRunTelemetry(runId, values.telemetry);
    }
    if (run.outputArtifactId) {
      const artifact = this.database.getWritingArtifact(run.outputArtifactId);
      if (!artifact) throw new Error("任务已有回填记录，但产物丢失");
      if (artifact.checksum !== values.jsonSha256) throw new Error("任务已经回填，不能覆盖为另一份产物");
      return { run, artifact };
    }
    const declaration = manifest.expectedOutputs.find(
      (item) => item.kind === values.artifactType,
    );
    if (!declaration) throw new Error("manifest 未声明该产物类型");
    for (const input of manifest.inputFiles) {
      if (
        !existsSync(input.path) ||
        !/^[a-f\d]{64}$/.test(input.sha256) ||
        sha256(readFileSync(input.path)) !== input.sha256
      ) {
        throw new Error(`不可变输入缺失或摘要不符：${basename(input.path)}`);
      }
    }
    const outputRoot = ensureInside(manifest.outputDir, join(root, "runs"));
    const supplied = ensureInside(values.jsonPath, outputRoot);
    const markdown = ensureInside(values.markdownPath, outputRoot);
    if (
      supplied !== resolve(declaration.jsonPath) ||
      markdown !== resolve(declaration.markdownPath)
    ) {
      throw new Error("回填路径与 manifest 声明不一致");
    }
    if (!existsSync(supplied) || !statSync(supplied).isFile()) throw new Error("回填 JSON 不存在");
    if (!existsSync(markdown) || !statSync(markdown).isFile()) throw new Error("回填 Markdown 不存在");
    const callbackProgressTotal = run.progressTotal > 0
      ? run.progressTotal
      : (values.textFiles?.length ?? 0) > 0
        ? values.textFiles!.length
        : 4;
    this.database.updateWritingRun(runId, {
      status: "validating",
      errorMessage: null,
      progressMessage: "拆镜 TXT 已回填，正在登记并导入故事板",
      progressCurrent: Math.max(run.progressCurrent, Math.max(0, callbackProgressTotal - 1)),
      progressTotal: callbackProgressTotal,
      heartbeatAt: new Date().toISOString(),
    });
    try {
      const bytes = readFileSync(supplied);
      const checksum = sha256(bytes);
      const markdownBytes = readFileSync(markdown);
      const markdownChecksum = sha256(markdownBytes);
      if (checksum !== values.jsonSha256) throw new Error("回填 JSON SHA-256 不匹配");
      if (markdownChecksum !== values.markdownSha256) throw new Error("回填 Markdown SHA-256 不匹配");
      const markdownText = decodeText(markdownBytes);
      if (!markdownText.startsWith("# ")) throw new Error("回填 Markdown 必须以一级标题开始");
      const parsed = JSON.parse(decodeText(bytes));
      const requiredHeadings = MARKDOWN_HEADINGS["shot-breakdown"] ?? [];
      const markdownHeadings = new Set(
        markdownText
          .split(/\r?\n/)
          .filter((line) => line.startsWith("## "))
          .map((line) => line.slice(3).trim()),
      );
      for (const heading of requiredHeadings) {
        if (!markdownHeadings.has(heading)) {
          throw new Error(`回填 Markdown 缺少二级标题：${heading}`);
        }
      }
      const output = validateWritingOutput(run.stage, parsed);
      if (
        output.projectId !== run.projectId ||
        output.sourceManifestSha256 !== sha256(readFileSync(run.manifestPath)) ||
        output.markdownSha256 !== markdownChecksum
      ) {
        throw new Error("产物封套的项目、manifest 或 Markdown 摘要不匹配");
      }
      const shotBreakdownData = output.data as {
        breakdownMode: ShotBreakdownMode;
        secondsPerShot: 15 | 30;
        episodes: Array<{ episode: number; shotCount: number; cleanTextPath: string }>;
      };
      const expectedMode = manifest.parameters?.breakdownMode ?? "15s";
      const expectedSeconds = manifest.parameters?.secondsPerShot ?? (expectedMode === "30s" ? 30 : 15);
      const exactShotCountTargets = manifest.parameters?.shotCountTargets ?? [];
      const remakeEpisodeNumbers = new Set(manifest.parameters?.remakeEpisodeNumbers ?? []);
      if (
        shotBreakdownData.breakdownMode !== expectedMode ||
        shotBreakdownData.secondsPerShot !== expectedSeconds
      ) {
        throw new Error(`拆镜产物模式与任务合同不一致：任务要求 ${expectedMode}`);
      }
      if (exactShotCountTargets.length) {
        const actualByEpisode = new Map(shotBreakdownData.episodes.map((episode) => [episode.episode, episode.shotCount]));
        if (exactShotCountTargets.some((target) => actualByEpisode.get(target.episode) !== target.shotCount)) {
          throw new Error(`重制拆镜未达到用户指定条数：${exactShotCountTargets.map((target) => `EP${String(target.episode).padStart(3, "0")}必须${target.shotCount}条`).join("、")}`);
        }
      }
      const inputArtifactIds = this.readManifestInputIds(run.manifestPath);
      this.validateTextOutputs(run.projectId, run.stage, output, declaration.textPaths, values.textFiles, outputRoot);
      this.validateDurations(run.projectId, run.stage, output, manifest.parameters?.previewOnly !== true);
      if (run.stage === "shot_breakdown") {
        const episodeSpecs = new Map(
          (shotBreakdownData?.episodes ?? []).map((episode) => [episode.episode, episode]),
        );
        for (const file of values.textFiles ?? []) {
          const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
          const spec = episodeSpecs.get(episode);
          if (!spec) throw new Error(`EP${episode} 缺少拆镜条数声明`);
          const breakdownText = readFileSync(file.path, "utf8");
          if (remakeEpisodeNumbers.size && !remakeEpisodeNumbers.has(episode)) {
            const sourceFile = manifest.inputFiles.find((input) =>
              input.kind === "source-shot-breakdown-text" && input.episodeNumber === episode,
            );
            if (!sourceFile || sha256(Buffer.from(breakdownText)) !== sourceFile.sha256) {
              throw new Error(`EP${String(episode).padStart(3, "0")} 不是本次修改对象，必须与旧拆镜逐字一致`);
            }
            // A targeted remake treats every non-target episode as an immutable
            // carry-forward from the bound source artifact. Its exact digest is
            // the acceptance proof; re-running today's stricter content rules on
            // that historical text can wrongly reject an otherwise valid target
            // edit (and would make untouched episodes part of this run's scope).
            continue;
          }
          const parsedShots = parseStoryboardDocument(breakdownText);
          if (parsedShots.length !== spec.shotCount || parsedShots.length === 0) {
            throw new Error(`EP${String(episode).padStart(3, "0")} 的 shot 文件与登记条数不一致`);
          }
          for (const [index, shot] of parsedShots.entries()) {
            if (shot.shotNumber !== index + 1 ||
                !new RegExp(`场景${episode}-\\d+\\s+shot\\s*0*${index + 1}\\b`, "i").test(shot.title)) {
              throw new Error(`EP${String(episode).padStart(3, "0")} 的 shot 标题或编号不可读取`);
            }
          }
        }
      }
      const kind = artifactKindForStage(run.stage, output);
      const artifactFolder = join(root, "artifacts", kind, run.scopeKey);
      mkdirSync(artifactFolder, { recursive: true });
      const immutablePath = join(artifactFolder, `${checksum}.json`);
      if (!existsSync(immutablePath)) writeFileSync(immutablePath, bytes, { flag: "wx" });
      const immutableMarkdownPath = join(artifactFolder, `${checksum}.md`);
      if (!existsSync(immutableMarkdownPath)) writeFileSync(immutableMarkdownPath, markdownBytes, { flag: "wx" });
      const generatedMetadata = this.artifactMetadata(run.stage, output);
      const latestBreakdownForRebase = remakeEpisodeNumbers.size
        ? this.database.listWritingArtifacts(run.projectId, "shot_breakdown", run.scopeKey)
            .find((candidate) =>
              !["legacy", "stale"].includes(candidate.status) &&
              candidate.metadata.breakdownMode === shotBreakdownData.breakdownMode,
            ) ?? null
        : null;
      const currentTextFilesByEpisode = new Map(
        (((latestBreakdownForRebase?.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? []))
          .flatMap((item) => {
            if (!item.path || !item.sha256) return [];
            const episode = Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0);
            return episode > 0 ? [[episode, { path: item.path, sha256: item.sha256 }] as const] : [];
          }),
      );
      const effectiveTextFiles = (values.textFiles ?? []).map((item) => {
        const episode = Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0);
        if (!remakeEpisodeNumbers.size || remakeEpisodeNumbers.has(episode)) return item;
        const current = currentTextFilesByEpisode.get(episode);
        if (!current || !existsSync(current.path) || sha256(readFileSync(current.path)) !== current.sha256) return item;
        return current;
      });
      const archivedTextFiles = effectiveTextFiles.map((item) => {
        const source = ensureInside(item.path, root);
        if (sha256(readFileSync(source)) !== item.sha256) {
          throw new Error(`合并当前单集拆镜时摘要不一致：${basename(source)}`);
        }
        const destination = join(
          artifactFolder,
          `${checksum}-${item.sha256}-${basename(source)}`,
        );
        if (!existsSync(destination)) copyFileSync(source, destination);
        return { path: destination, sha256: item.sha256 };
      });
      const generatedShotCounts = (generatedMetadata.shotCounts as Record<string, number> | undefined) ?? {};
      const currentShotCounts = (latestBreakdownForRebase?.metadata.shotCounts as Record<string, number> | undefined) ?? {};
      const effectiveShotCounts = remakeEpisodeNumbers.size
        ? {
            ...currentShotCounts,
            ...Object.fromEntries([...remakeEpisodeNumbers].map((episode) => [String(episode), generatedShotCounts[String(episode)]])),
          }
        : generatedShotCounts;
      const artifactInputIds = latestBreakdownForRebase && !inputArtifactIds.includes(latestBreakdownForRebase.id)
        ? [...inputArtifactIds, latestBreakdownForRebase.id]
        : inputArtifactIds;
      let artifact = this.database.createWritingArtifact({
        projectId: run.projectId,
        kind,
        scopeKey: run.scopeKey,
        path: immutablePath,
        checksum,
        contractRevision: run.contractRevision,
        metadata: {
          ...generatedMetadata,
          shotCounts: effectiveShotCounts,
          markdownPath: immutableMarkdownPath,
          markdownChecksum,
          textFiles: archivedTextFiles,
          contractArtifactId: output.artifactId,
          ...(latestBreakdownForRebase ? { rebasedFromBreakdownArtifactId: latestBreakdownForRebase.id } : {}),
          ...(manifest.parameters?.previewOnly ? { previewOnly: true } : {}),
          ...(manifest.parameters?.reviewAhead ? { reviewAhead: true } : {}),
          ...(manifest.parameters?.qualityRubricRevision
            ? { qualityRubricRevision: manifest.parameters.qualityRubricRevision }
            : {}),
          ...(manifest.parameters?.adaptiveCapacityEstimates
            ? { adaptiveCapacityEstimates: manifest.parameters.adaptiveCapacityEstimates }
            : {}),
        },
        inputArtifactIds: artifactInputIds,
      });
      // Creating a newer immutable candidate retires prior candidates and their
      // transitive consumers. Any still-running worker that was compiled from
      // one of those retired inputs must be failed immediately, otherwise the
      // executor, database and UI can disagree and a late callback can revive
      // an obsolete writing chain.
      this.failRunsWithRetiredInputs(run.projectId, runId);
      // Worker callbacks create immutable candidates only; approval promotes
      // structured state in one controlled step.
      if (run.stage === "shot_breakdown") {
        const project = this.database.getProject(run.projectId)!;
        const sourceBatch = inputArtifactIds
          .map((id) => this.database.getWritingArtifact(id))
          .find((item): item is WritingArtifact => item?.kind === "episode_batch");
        if (!sourceBatch || sourceBatch.status !== "approved") {
          throw new Error("拆镜回填时绑定的剧本已不是当前批准版；禁止导入旧拆镜和提取资产");
        }
        const episodeSpecs = new Map(
          (shotBreakdownData?.episodes ?? []).map((episode) => [episode.episode, episode]),
        );
        const files = (values.textFiles ?? []).slice().sort((a, b) => a.path.localeCompare(b.path));
        for (const file of files) {
          const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
          if (remakeEpisodeNumbers.size && !remakeEpisodeNumbers.has(episode)) {
            // Non-target files are immutable proof carried in the candidate
            // envelope. Keep their already-imported storyboard state intact;
            // a one-episode edit must never re-import or archive another
            // episode's current scope.
            continue;
          }
          const text = readFileSync(file.path, "utf8");
          const spec = episodeSpecs.get(episode);
          if (!spec) throw new Error(`EP${episode} 缺少拆镜条数声明`);
          const approvedArtifactId = this.database.getEpisodeWritingState(
            run.projectId,
            episode,
          )?.approvedArtifactId;
          if (approvedArtifactId !== sourceBatch.id) {
            throw new Error(
              `EP${episode} 当前批准剧本已经变化；禁止旧拆镜回填和资产提取`,
            );
          }
          const sourceEpisodeNumbers = (sourceBatch.metadata.episodeNumbers as unknown[] | undefined) ?? [];
          const sourceScript = ((sourceBatch.metadata.textFiles as Array<{
            path?: string;
            sha256?: string;
            episodeNumber?: number;
          }> | undefined) ?? []).find((item, index) =>
            item.path && episodeNumberForArtifactTextFile(item, index, sourceEpisodeNumbers) === episode,
          );
          if (
            !sourceScript?.path ||
            !sourceScript.sha256 ||
            !existsSync(sourceScript.path) ||
            sha256(readFileSync(sourceScript.path)) !== sourceScript.sha256
          ) {
            throw new Error(`EP${episode} 当前批准版单集 TXT 缺失或已被外部修改`);
          }
          const parsedShots = parseStoryboardDocument(text);
          if (parsedShots.length !== spec.shotCount || parsedShots.length === 0) {
            throw new Error(`EP${String(episode).padStart(3, "0")} 的 shot 文件与登记条数不一致`);
          }
          const importedShots = this.database.importStoryboardDocument(run.projectId, episode, parsedShots, {
            status: "verified",
            sourceArtifactId: sourceBatch.id,
            sourceArtifactVersion: sourceBatch.version,
            sourceArtifactChecksum: sourceBatch.checksum,
            sourceScriptPath: sourceScript.path,
            sourceScriptSha256: sourceScript.sha256,
            breakdownArtifactId: artifact.id,
            breakdownArtifactVersion: artifact.version,
            breakdownArtifactChecksum: artifact.checksum,
          });
          const currentScopeId = importedShots[0]?.scopeId;
          if (currentScopeId) {
            this.database.archiveOtherStoryboardScopes(run.projectId, episode, currentScopeId);
          }
          writeAssetGenerationQueue(
            project,
            episode,
            this.database.listStoryboardAssetSlots(run.projectId, episode),
            this.database.listStoryboardShots(run.projectId, episode),
          );
        }
        const scopeIdsByEpisode = Object.fromEntries(
          shotBreakdownData!.episodes.flatMap(({ episode }) => {
            const currentScope = this.database.getCurrentStoryboardScope(run.projectId, episode);
            return currentScope ? [[String(episode), currentScope.id]] : [];
          }),
        );
        artifact = this.database.updateWritingArtifactMetadata(artifact.id, { scopeIdsByEpisode }) ?? artifact;
      }
      const downstreamRuns: WritingRun[] = [];
      const executor = run.expectedSchema.executor === "chatgpt" ? "chatgpt" as const : "codex" as const;
      this.database.updateWritingRun(runId, {
        status: "awaiting_human",
        outputArtifactId: artifact.id,
        errorMessage: null,
        progressMessage: "拆镜已生成并导入故事板",
        progressCurrent: values.textFiles?.length ?? callbackProgressTotal,
        progressTotal: values.textFiles?.length ?? callbackProgressTotal,
        heartbeatAt: new Date().toISOString(),
      });
      if (!values.telemetry && executor === "codex") {
        const route = manifest.parameters?.codexModelRoute;
        this.database.recordAiRunTelemetry(runId, codexExecutionTelemetry({
          run,
          responseId: `codex-run:${run.id}:${checksum.slice(0, 16)}`,
          requestedModel: route?.model ?? "unknown-codex-route",
          reasoningEffort: route?.reasoningEffort ?? "unknown",
          requestHash: originalManifestHash,
          outputHash: checksum,
        }));
      }
      return { run: this.database.getWritingRun(runId), artifact, downstreamRuns };
    } catch (error) {
      this.database.updateWritingRun(runId, {
        status: "failed",
        errorMessage: error instanceof Error ? error.message : "回填验证失败",
        progressMessage: "拆镜回填校验失败",
        progressTotal: callbackProgressTotal,
        heartbeatAt: new Date().toISOString(),
      });
      throw error;
    }
  }

  private startEpisodeBatchReviews(projectId: string, artifact: WritingArtifact, executor: "codex" | "chatgpt" = "codex") {
    return (["story-rhythm", "source-continuity", "production-facts", "market-adaptability"] as const).map((reviewProfile) =>
      this.startRun(projectId, {
        stage: "adaptation_review",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [artifact.id],
        reviewProfile,
        executor,
      }),
    );
  }

  private advanceEpisodeBatchReviewGate(projectId: string, artifact: WritingArtifact, executor: "codex" | "chatgpt" = "codex") {
    const latestByRole = new Map<string, string>();
    for (const review of this.database.listWritingReviews(projectId, artifact.id)) {
      if ((V3_REVIEW_ROLES as readonly string[]).includes(review.role) && !latestByRole.has(review.role)) {
        latestByRole.set(review.role, review.verdict);
      }
    }
    if (V3_REVIEW_ROLES.some((role) => !latestByRole.has(role))) return undefined;
    if ([...latestByRole.values()].every((verdict) => verdict === "pass")) {
      const value = JSON.parse(readFileSync(artifact.path, "utf8")) as {
        data?: {
          revisionOrder?: { sourceArtifactId?: string; fixedIssueIds?: string[] };
          scripts?: Array<{ revisionAudit?: { sourceArtifactId: string; fixedIssueIds: string[] } }>;
        };
      };
      const order = value.data?.revisionOrder;
      if (order?.sourceArtifactId && order.fixedIssueIds?.length) {
        for (const issueId of order.fixedIssueIds) {
          const issue = this.database.getWritingIssue(issueId);
          if (!issue || issue.artifactId !== order.sourceArtifactId) {
            throw new Error(`修订声明引用了无效问题：${issueId}`);
          }
          this.database.resolveWritingIssue(issueId, artifact.id, "four-review-gate");
        }
      }
      for (const audit of (value.data?.scripts ?? []).flatMap((script) => script.revisionAudit ? [script.revisionAudit] : [])) {
        for (const issueId of audit.fixedIssueIds) {
          const issue = this.database.getWritingIssue(issueId);
          if (!issue || issue.artifactId !== audit.sourceArtifactId) throw new Error(`V3修订声明引用了无效问题：${issueId}`);
          if (issue.status !== "fixed") this.database.resolveWritingIssue(issueId, artifact.id, "v3-four-review-gate");
        }
      }
      return undefined;
    }
    this.database.updateWritingArtifactStatus(artifact.id, "changes_requested");
    if (artifact.metadata.previewOnly !== true && artifact.metadata.previewLineage !== true) {
      for (const episodeNumber of (artifact.metadata.episodeNumbers as number[] | undefined) ?? []) {
        this.database.upsertEpisodeWritingState(projectId, episodeNumber, { status: "changes_requested" });
      }
    }
    const producerRun = this.database.listWritingRuns(projectId).find((item) => item.outputArtifactId === artifact.id);
    let retryRootId = producerRun?.id;
    let retryAttempt = 1;
    let retryStrategyChange: string | undefined;
    let revisionInputIds = [artifact.id];
    if (producerRun) {
      const producerManifest = JSON.parse(readFileSync(producerRun.manifestPath, "utf8")) as {
        parameters?: { stageRetryPolicy?: { rootRunId?: string; attempt?: number } };
      };
      retryRootId = producerManifest.parameters?.stageRetryPolicy?.rootRunId ?? producerRun.id;
      retryAttempt = Number(producerManifest.parameters?.stageRetryPolicy?.attempt ?? 0) + 1;
      if (retryAttempt >= 2) {
        const diagnosis = this.rootCauseForRetry(projectId, producerRun, retryRootId, retryAttempt, revisionInputIds);
        retryStrategyChange = diagnosis.strategyChange;
        revisionInputIds = [...revisionInputIds, diagnosis.artifact.id];
      }
    }
    if (artifact.contractRevision === WRITING_CONTRACT_REVISION) {
      const reviewIds = (V3_REVIEW_KINDS as readonly WritingArtifactKind[])
        .flatMap((kind) => {
          const latest = this.database.listWritingArtifacts(projectId, kind, artifact.scopeKey)
            .find((reviewArtifact) => reviewArtifact.contractRevision === WRITING_CONTRACT_REVISION &&
              !["stale", "legacy"].includes(reviewArtifact.status) &&
              this.database.writingArtifactInputIds(reviewArtifact.id).includes(artifact.id));
          return latest ? [latest.id] : [];
        });
      return this.startRun(projectId, {
        stage: "five_episode_write",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [...revisionInputIds, ...reviewIds],
        executor,
        retryRootId,
        retryAttempt,
        retryStrategyChange: retryStrategyChange ?? "只重写存在blocking/major证据的单集与场景；无问题单集逐字沿用上一版TXT",
        idempotencyKey: `${artifact.id}:v3-evidence-revision:${randomUUID()}`,
      });
    }
    return this.startRun(projectId, {
      stage: "revision",
      scopeKey: artifact.scopeKey,
      inputArtifactIds: revisionInputIds,
      executor,
      retryRootId,
      retryAttempt,
      retryStrategyChange,
    });
  }

  private readManifestInputIds(path: string) {
    const value = JSON.parse(readFileSync(path, "utf8")) as {
      parameters?: { inputArtifactIds?: string[] };
    };
    return value.parameters?.inputArtifactIds ?? [];
  }

  private failRunsWithRetiredInputs(projectId: string, excludeRunId?: string) {
    for (const run of this.database.listWritingRuns(projectId)) {
      if (run.id === excludeRunId) continue;
      if (!["queued", "running", "validating"].includes(run.status)) continue;
      let inputIds: string[];
      try {
        inputIds = this.readManifestInputIds(run.manifestPath);
      } catch {
        continue;
      }
      const retired = inputIds
        .map((id) => this.database.getWritingArtifact(id))
        .filter((artifact) => artifact && ["stale", "legacy"].includes(artifact.status));
      if (!retired.length) continue;
      this.database.updateWritingRun(run.id, {
        status: "failed",
        errorMessage: `上游产物已被新版取代：${retired.map((artifact) => `${artifact!.kind} v${artifact!.version}`).join("、")}；禁止旧任务继续回填`,
      });
    }
  }

  private artifactMetadata(stage: WritingStage, value: unknown) {
    if (stage === "source_scope_scan") {
      const data = (value as { data: { endpointCandidates: unknown[]; recommendationId: string; discoveryRange: { start: number; end: number } } }).data;
      return { endpointCandidates: data.endpointCandidates, recommendationId: data.recommendationId, discoveryRange: data.discoveryRange, requiresEndpointSelection: true };
    }
    if (stage === "season_architecture") {
      const data = (value as { data: { productionBatches?: Array<{ episodeStart: number; episodeEnd: number }>; fiveEpisodeUnits?: Array<{ episodeStart: number; episodeEnd: number }>; unitBriefs?: Array<{ episodeStart: number; episodeEnd: number }> } }).data;
      const units = data.productionBatches ?? data.unitBriefs ?? data.fiveEpisodeUnits ?? [];
      const episodeHashes: Record<string, string> = {};
      for (const unit of units) {
        const unitHash = sha256(JSON.stringify(unit));
        for (let episode = unit.episodeStart; episode <= unit.episodeEnd; episode += 1) {
          episodeHashes[String(episode)] = unitHash;
        }
      }
      return {
        episodeNumbers: Object.keys(episodeHashes).map(Number).sort((a, b) => a - b),
        episodeHashes,
      };
    }
    if (stage === "episode_outline") {
      const episodes = (value as { data: { episodes: Array<{ episode: number }> } }).data.episodes;
      return {
        episodeNumbers: episodes.map((item) => item.episode),
        episodeHashes: Object.fromEntries(
          episodes.map((item) => [String(item.episode), sha256(JSON.stringify(item))]),
        ),
      };
    }
    if (stage === "unit_outline") {
      const data = (value as { data: { episodes: Array<{ episode: number }> } }).data;
      return {
        episodeNumbers: data.episodes.map((item) => item.episode),
        episodeHashes: Object.fromEntries(data.episodes.map((item) => [String(item.episode), sha256(JSON.stringify(item))])),
      };
    }
    if (stage === "episode_scene_plan" || stage === "single_episode_write") {
      const data = (value as { data: { episode: number } }).data;
      return { episodeNumbers: [data.episode] };
    }
    if (stage === "five_episode_write" || stage === "revision") {
      return { episodeNumbers: (value as { data: { scripts: Array<{ episode: number }> } }).data.scripts.map((item) => item.episode) };
    }
    if (stage === "shot_breakdown") {
      const data = (value as {
        data: {
          breakdownMode: ShotBreakdownMode;
          secondsPerShot: 15 | 30;
          episodes: Array<{ episode: number; shotCount: number }>;
        };
      }).data;
      return {
        episodeNumbers: data.episodes.map((item) => item.episode),
        breakdownMode: data.breakdownMode,
        secondsPerShot: data.secondsPerShot,
        shotCounts: Object.fromEntries(data.episodes.map((item) => [String(item.episode), item.shotCount])),
        downstream: ["storyboards", "assets", "grsai", "eight-panel", "video"],
      };
    }
    return { stage };
  }

  private persistStructuredArtifact(stage: WritingStage, artifact: WritingArtifact, value: unknown) {
    const envelope = value as { projectId: string; data: Record<string, unknown> };
    if (envelope.data.contractRevision === WRITING_CONTRACT_REVISION_V4) return;
    if (stage === "source_index") {
      const data = envelope.data as unknown as {
        graphVersion: number;
        semanticRevision: "2.1" | "2.2";
        sourceDocumentId: string;
        sourceDocumentSha256: string;
        sourceSpans: SourceSpan[];
        events: StoryEvent[];
        edges: StoryEventEdge[];
        threads: StoryThread[];
        keyEventSelection: StoryKeyEvent[];
        animalFunctionTransfers: AnimalFunctionTransfer[];
      };
      const source = this.database.listSourceDocuments(artifact.projectId).find((item) => item.id === data.sourceDocumentId && item.kind === "novel");
      if (!source || source.checksum !== data.sourceDocumentSha256) {
        throw new Error("事件图引用的原著快照或校验和不匹配");
      }
      this.database.replaceStoryGraph({
        projectId: artifact.projectId,
        graphVersion: data.graphVersion,
        semanticRevision: data.semanticRevision,
        sourceArtifactId: artifact.id,
        serverVerification: {
          contract: `Graph-V${data.semanticRevision}`,
          sourceArtifactChecksum: artifact.checksum,
          independentlyRecomputed: true,
          checks: ["immutable-source-sha256", "chapter-substring", "span-sha256", "quote-membership"],
        },
        sourceSpans: data.sourceSpans,
        events: data.events,
        edges: data.edges,
        threads: data.threads,
        keyEvents: data.keyEventSelection,
        animalFunctionTransfers: data.animalFunctionTransfers,
      });
      for (const span of data.sourceSpans) {
        this.database.upsertWritingMemory({
          id: `MEM-${span.id}`,
          projectId: artifact.projectId,
          isolationKey: `${artifact.projectId}:source-evidence`,
          kind: "source_evidence",
          content: span.sourceText,
          summary: `第${span.chapterNumber}章 原文跨度 ${span.paragraphStart}-${span.paragraphEnd}`,
          terms: memoryTerms(span.sourceText, 120),
          sourceArtifactId: artifact.id,
          sourceDocumentId: span.sourceDocumentId,
          episodeNumber: null,
          approved: false,
        });
      }
      return;
    }
    if (stage === "script_calibration") {
      const snapshot = (envelope.data as { ep35TransitionSnapshot: EntityStateSnapshot }).ep35TransitionSnapshot;
      this.database.saveEntityStateSnapshot({ ...snapshot, sourceArtifactId: artifact.id });
      return;
    }
    if (stage === "story_bible") {
      const data = envelope.data as unknown as { graphVersion: number; mainlineDecisions: AdaptationDecisionV2[] };
      this.database.replaceAdaptationDecisions(artifact.projectId, data.graphVersion, data.mainlineDecisions);
      return;
    }
    if (stage === "episode_outline") {
      const data = envelope.data as unknown as { graphVersion: number; allocations: EpisodeEventAllocation[] };
      this.database.replaceEpisodeEventAllocations(artifact.projectId, data.graphVersion, data.allocations);
    }
  }

  private validateGraphSourceEvidence(projectId: string, value: unknown) {
    const data = (value as { data: {
      sourceDocumentId: string;
      sourceDocumentSha256: string;
      sourceSpans: SourceSpan[];
      events: StoryEvent[];
    } }).data;
    const source = this.database.listSourceDocuments(projectId).find((item) => item.id === data.sourceDocumentId && item.kind === "novel");
    if (!source || source.checksum !== data.sourceDocumentSha256 || sha256(readFileSync(source.snapshotPath)) !== source.checksum) {
      throw new Error("事件图原著快照或摘要不匹配");
    }
    const normalized = decodeText(readFileSync(source.snapshotPath)).replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
    const chapters = new Map(parseNovelChapters(source.id, source.checksum, normalized, 1, 959).map((chapter) => [chapter.chapterNumber, normalized.slice(chapter.startOffset, chapter.endOffset)]));
    const spans = new Map(data.sourceSpans.map((span) => [span.id, span]));
    for (const span of data.sourceSpans) {
      const chapterText = chapters.get(span.chapterNumber);
      const paragraphSlice = chapterText?.split("\n").slice(span.paragraphStart, span.paragraphEnd + 1).join("\n");
      if (sha256(span.sourceText) !== span.checksum || !chapterText?.includes(span.sourceText) || paragraphSlice !== span.sourceText) {
        throw new Error(`原文跨度不是声明章节的逐字子串或校验和错误：${span.id}`);
      }
      if (span.sourceBeatIds.length === 0) throw new Error(`原文跨度缺少稳定 sourceBeatId：${span.id}`);
    }
    for (const event of data.events) {
      const sourceText = event.sourceSpanIds.map((id) => spans.get(id)?.sourceText ?? "").join("\n");
      if (!sourceText.includes(event.evidenceQuote)) throw new Error(`事件逐字证据不在原文跨度内：${event.id}`);
    }
  }

  private validateDurations(projectId: string, stage: WritingStage, value: unknown, mutateEpisodeState = true) {
    if (stage === "season_architecture") {
      const revision = (value as { data?: { contractRevision?: string } }).data?.contractRevision;
      if (revision === WRITING_CONTRACT_REVISION || revision === WRITING_CONTRACT_REVISION_V4) return;
      const budget = this.budget(projectId);
      const data = (value as {
        data: {
          first35DurationSeconds: number;
          remainingDurationSeconds: number;
        };
      }).data;
      if (
        data.first35DurationSeconds !== budget.knownRuntimeSec ||
        data.remainingDurationSeconds !== budget.remainingSec
      ) {
        throw new Error("季规划时长与当前实际成片/剧本预算不一致");
      }
      return;
    }
    if (stage === "episode_outline" || stage === "unit_outline") {
      const episodes = (value as {
        data: { episodes: Array<{ episode: number; targetSeconds: number }> };
      }).data.episodes;
      for (const episode of episodes) {
        const expected = this.database.getEpisodeWritingState(
          projectId,
          episode.episode,
        )?.targetDurationSec;
        if (expected == null || episode.targetSeconds !== expected) {
          throw new Error(`EP${episode.episode} 集纲目标时长与当前预算不一致`);
        }
      }
      return;
    }
    if (stage !== "five_episode_write" && stage !== "revision" && stage !== "single_episode_write") return;
    const data = (value as { data: { scripts?: Array<{ episode: number; estimatedSeconds: number; targetSeconds: number }>; episode?: number; estimatedSeconds?: number; targetSeconds?: number } }).data;
    if ((data as { contractRevision?: string }).contractRevision === WRITING_CONTRACT_REVISION_V4) return;
    const episodes = data.scripts ?? [{ episode: Number(data.episode), estimatedSeconds: Number(data.estimatedSeconds), targetSeconds: Number(data.targetSeconds) }];
    for (const episode of episodes) {
      const state = this.database.getEpisodeWritingState(projectId, episode.episode);
      if (episode.estimatedSeconds < 55 || episode.estimatedSeconds > 145) {
        throw new Error(`EP${episode.episode} 估时 ${episode.estimatedSeconds} 秒，超出自动候选明显异常范围 55–145 秒`);
      }
      if (state?.targetDurationSec != null && Math.abs(episode.targetSeconds - state.targetDurationSec) > 0.01) {
        throw new Error(`EP${episode.episode} 目标时长与批准集纲不一致`);
      }
      if (mutateEpisodeState) {
        this.database.upsertEpisodeWritingState(projectId, episode.episode, {
          estimatedDurationSec: episode.estimatedSeconds,
          status: "awaiting_human",
        });
      }
    }
  }

  private validateReviewEvidence(
    value: unknown,
    inputs: Array<{ kind?: string; path: string; sha256: string }>,
  ) {
    const data = (value as {
      data: {
        reviewedTextFiles: Array<{ episode: number; path: string; sha256: string }>;
        issues: Array<{ episode: number; textPath: string; evidence: string; evidenceSha256: string }>;
        independentSceneChainAudit?: Array<{
          episode: number;
          evidencePoints: Array<{ evidence: string; evidenceSha256: string }>;
        }>;
      };
    }).data;
    const immutableTexts = new Map(
      inputs
        .filter((item) => item.kind?.endsWith("-script-text"))
        .map((item) => [resolve(item.path), item.sha256]),
    );
    const reviewedPaths = data.reviewedTextFiles.map((file) => resolve(file.path));
    if (immutableTexts.size !== 5 || new Set(reviewedPaths).size !== 5 ||
        reviewedPaths.some((path) => !immutableTexts.has(path)) ||
        [...immutableTexts.keys()].some((path) => !reviewedPaths.includes(path))) {
      throw new Error("审稿必须完整且唯一地映射 manifest 声明的五集 TXT");
    }
    for (const file of data.reviewedTextFiles) {
      const path = resolve(file.path);
      const filenameEpisode = Number(basename(path).match(/EP(\d{3})\.txt$/i)?.[1] ?? 0);
      if (filenameEpisode !== file.episode) throw new Error(`EP${file.episode} 的审稿 TXT 文件名不匹配`);
      if (immutableTexts.get(path) !== file.sha256 || !existsSync(path) || sha256(readFileSync(path)) !== file.sha256) {
        throw new Error(`审稿没有引用 manifest 内的真实 TXT：EP${file.episode}`);
      }
    }
    for (const issue of data.issues) {
      const path = resolve(issue.textPath);
      const declared = data.reviewedTextFiles.find((file) => file.episode === issue.episode && resolve(file.path) === path);
      if (!declared) throw new Error(`问题 ${issue.episode} 的正文路径不属于本次审稿`);
      const text = readFileSync(path, "utf8");
      if (!text.includes(issue.evidence) || sha256(issue.evidence) !== issue.evidenceSha256) {
        throw new Error(`EP${issue.episode} 的审稿证据无法在真实 TXT 中定位`);
      }
    }
    for (const audit of data.independentSceneChainAudit ?? []) {
      const declared = data.reviewedTextFiles.find((file) => file.episode === audit.episode);
      if (!declared) throw new Error(`EP${audit.episode} 的独立场景链审计没有对应真实TXT`);
      const text = readFileSync(resolve(declared.path), "utf8");
      if (audit.evidencePoints.length < 5) throw new Error(`EP${audit.episode} 独立场景链证据不足五处`);
      for (const point of audit.evidencePoints) {
        if (!text.includes(point.evidence) || sha256(point.evidence) !== point.evidenceSha256) {
          throw new Error(`EP${audit.episode} 的独立场景链证据无法在真实TXT中定位`);
        }
      }
    }
  }

  private validateAdaptationDecisionFlow(stage: WritingStage, value: unknown, inputArtifactIds: string[]) {
    const readInputData = (kind: WritingArtifactKind) => {
      const artifact = inputArtifactIds
        .map((id) => this.database.getWritingArtifact(id))
        .find((item) => item?.kind === kind);
      if (!artifact || !existsSync(artifact.path)) return null;
      return (JSON.parse(readFileSync(artifact.path, "utf8")) as { data?: Record<string, unknown> }).data ?? null;
    };
    const output = (value as { data: Record<string, unknown> }).data;

    if (stage === "unit_outline") {
      type Decision = {
        decisionId: string;
        operation: string;
        sourceEventIds: string[];
        targetEpisodes: number[];
        exactChange: string;
      };
      const strategy = readInputData("adaptation_strategy") as { structuralDecisions?: Decision[] } | null;
      const unitDecisions = (output.structuralDecisions as Decision[] | undefined) ?? [];
      const episodes = (output.episodes as Array<{ episode: number; approvedStructuralDecisionIds?: string[] }> | undefined) ?? [];
      const strategyById = new Map((strategy?.structuralDecisions ?? []).map((decision) => [decision.decisionId, decision]));
      const unitById = new Map<string, Decision>();
      const identity = (decision: Decision) => JSON.stringify({
        operation: decision.operation,
        sourceEventIds: [...decision.sourceEventIds].sort(),
        targetEpisodes: [...decision.targetEpisodes].sort((left, right) => left - right),
        exactChange: decision.exactChange.trim(),
      });
      for (const decision of unitDecisions) {
        if (unitById.has(decision.decisionId)) throw new Error(`五集单元重复声明结构性改编决策 ${decision.decisionId}`);
        unitById.set(decision.decisionId, decision);
        const approved = strategyById.get(decision.decisionId);
        if (approved && identity(approved) !== identity(decision)) {
          throw new Error(`结构性改编决策 ${decision.decisionId} 内容漂移：同一编号不能换成另一件事`);
        }
      }
      const consumed = new Map<string, number[]>();
      for (const episode of episodes) {
        for (const decisionId of episode.approvedStructuralDecisionIds ?? []) {
          if (!unitById.has(decisionId)) throw new Error(`EP${episode.episode} 引用了单元未声明的结构性改编决策 ${decisionId}`);
          consumed.set(decisionId, [...(consumed.get(decisionId) ?? []), episode.episode]);
        }
      }
      for (const decision of unitDecisions) {
        // A project-level structural decision may intentionally span more
        // than one five-episode unit (for example EP051-060). Each unit must
        // consume exactly its own intersection, never pretend to consume
        // future episodes and never drop the decision locally.
        const episodeNumbers = episodes.map((episode) => episode.episode);
        const unitStart = Math.min(...episodeNumbers);
        const unitEnd = Math.max(...episodeNumbers);
        const expected = [...decision.targetEpisodes]
          .filter((episode) => episode >= unitStart && episode <= unitEnd)
          .sort((left, right) => left - right);
        const actual = [...(consumed.get(decision.decisionId) ?? [])].sort((left, right) => left - right);
        if (expected.length !== actual.length || expected.some((episode, index) => episode !== actual[index])) {
          throw new Error(`${decision.decisionId} 没有被Episode Cards在目标集数中逐项消费`);
        }
      }
      return;
    }

    if (stage === "episode_outline") {
      const season = readInputData("season_plan") as {
        fiveEpisodeUnits?: Array<{
          structuralAdaptations?: Array<{ decisionId: string; targetEpisodes: number[] }>;
        }>;
      } | null;
      const expected = new Map<string, number[]>();
      for (const unit of season?.fiveEpisodeUnits ?? []) {
        for (const decision of unit.structuralAdaptations ?? []) expected.set(decision.decisionId, decision.targetEpisodes);
      }
      const episodes = (output.episodes as Array<{ episode: number; appliedAdaptationDecisionIds: string[] }>) ?? [];
      const consumed = new Map<string, number[]>();
      for (const episode of episodes) {
        for (const id of episode.appliedAdaptationDecisionIds) {
          if (!expected.has(id)) throw new Error(`EP${episode.episode} 引用了季规划不存在的结构性改编决策 ${id}`);
          consumed.set(id, [...(consumed.get(id) ?? []), episode.episode]);
        }
      }
      for (const [id, targets] of expected) {
        const actual = consumed.get(id) ?? [];
        if (targets.length !== actual.length || targets.some((episode) => !actual.includes(episode))) {
          throw new Error(`${id} 没有被集纲在批准集数中完整消费`);
        }
      }
      return;
    }

    if (stage === "five_episode_write" || stage === "revision") {
      if (output.contractRevision === WRITING_CONTRACT_REVISION) {
        const unitOutline = readInputData("unit_outline") as {
          episodes?: Array<{ episode: number; approvedStructuralDecisionIds?: string[] }>;
        } | null;
        const expectedByEpisode = new Map((unitOutline?.episodes ?? []).map((episode) => [
          episode.episode,
          episode.approvedStructuralDecisionIds ?? [],
        ]));
        const scripts = (output.scripts as Array<{ episode: number; adaptationDecisionIds?: string[] }>) ?? [];
        for (const script of scripts) {
          const expected = expectedByEpisode.get(script.episode) ?? [];
          const actual = script.adaptationDecisionIds ?? [];
          if (expected.length !== actual.length || expected.some((id) => !actual.includes(id))) {
            throw new Error(`EP${script.episode} V2剧本没有按单元集纲传递结构性改编决策`);
          }
        }
        return;
      }
      const outline = readInputData("episode_outline") as {
        episodes?: Array<{ episode: number; appliedAdaptationDecisionIds?: string[] }>;
      } | null;
      const expectedByEpisode = new Map((outline?.episodes ?? []).map((episode) => [episode.episode, episode.appliedAdaptationDecisionIds ?? []]));
      const scripts = (output.scripts as Array<{ episode: number; appliedAdaptationDecisionIds?: string[] }>) ?? [];
      for (const script of scripts) {
        const expected = expectedByEpisode.get(script.episode) ?? [];
        const actual = script.appliedAdaptationDecisionIds ?? [];
        if (expected.length !== actual.length || expected.some((id) => !actual.includes(id))) {
          throw new Error(`EP${script.episode} 剧本没有按集纲传递结构性改编决策`);
        }
      }
      return;
    }

    if (stage === "adaptation_review" && output.profile === "source-continuity") {
      const batch = readInputData("episode_batch") as {
        contractRevision?: string;
        scripts?: Array<{
          adaptationDecisionIds?: string[];
          appliedAdaptationDecisionIds?: string[];
        }>;
      } | null;
      const expected = new Set((batch?.scripts ?? []).flatMap((script) =>
        batch?.contractRevision === WRITING_CONTRACT_REVISION
          ? script.adaptationDecisionIds ?? []
          : script.appliedAdaptationDecisionIds ?? [],
      ));
      const checks = (output.adaptationDecisionChecks as Array<{ decisionId: string }> | undefined) ?? [];
      const actual = new Set(checks.map((check) => check.decisionId));
      if (expected.size !== actual.size || [...expected].some((id) => !actual.has(id))) {
        throw new Error("原著/连续性审稿没有逐项核验本批次结构性改编决策");
      }
    }
  }

  private validateTextOutputs(
    projectId: string,
    stage: WritingStage,
    value: unknown,
    declaredPaths: string[] | undefined,
    reported: Array<{ path: string; sha256: string }> | undefined,
    outputRoot: string,
  ) {
    if (stage !== "five_episode_write" && stage !== "revision" && stage !== "shot_breakdown") return;
    const scripts = stage === "shot_breakdown"
      ? (value as { data: { episodes: Array<{ cleanTextPath: string }> } }).data.episodes
      : (value as { data: { scripts: Array<{ cleanTextPath: string }> } }).data.scripts;
    const expectedCount = stage === "shot_breakdown" ? scripts.length : 5;
    if (
      expectedCount < 1 || expectedCount > 5 ||
      !declaredPaths || declaredPaths.length !== expectedCount ||
      !reported || reported.length !== expectedCount
    ) {
      throw new Error(stage === "shot_breakdown"
        ? "拆镜任务必须按本次输入完整声明并回填1–5个逐集 TXT"
        : "五集剧本必须声明并回填 5 个干净 TXT");
    }
    const reports = new Map(reported.map((item) => [resolve(item.path), item.sha256]));
    for (const [index, declared] of declaredPaths.entries()) {
      const expected = ensureInside(declared, outputRoot);
      const scriptPath = ensureInside(scripts[index].cleanTextPath, outputRoot);
      if (scriptPath !== expected) throw new Error("剧本 TXT 路径与 manifest 声明不一致");
      const reportedHash = reports.get(expected);
      if (!reportedHash || !/^[a-f\d]{64}$/.test(reportedHash)) throw new Error("剧本 TXT 缺少有效 SHA-256");
      if (!existsSync(expected) || sha256(readFileSync(expected)) !== reportedHash) {
        throw new Error(`剧本 TXT 摘要不匹配：${basename(expected)}`);
      }
      if (stage === "five_episode_write" || stage === "revision") {
        this.validateScriptEntityNames(projectId, expected);
        const episodeNumber = Number(basename(expected).match(/EP(\d{3})/i)?.[1] ?? index + 1);
        const targetSeconds = this.database.getEpisodeWritingState(projectId, episodeNumber)?.targetDurationSec ?? undefined;
        const analysis = analyzeShortDramaScript(readFileSync(expected, "utf8"), targetSeconds);
        if (analysis.errors.length) {
          const episode = basename(expected).match(/EP(\d{3})/i)?.[1] ?? String(index + 1);
          throw new Error(`EP${episode} 未达到 ${targetSeconds ?? "本集"} 秒预算的剧本门槛：${analysis.errors.join("；")}`);
        }
      }
    }
  }

  manualReviseEpisodeBatch(
    projectId: string,
    artifactId: string,
    scripts: Array<{
      episode: number;
      text: string;
      baseSha256?: string;
      title?: string;
      sourceBeatIds?: string[];
      sourceEventIds?: string[];
      sourceSpanIds?: string[];
      appliedAdaptationDecisionIds?: string[];
      previousHookPayoff?: { hookId: string; payoff: string };
      coreEvent?: string;
      emotionalExplosion?: string;
      endHook?: { hookId: string; visibleObjectOrAction: string; question: string };
      nextEpisodeObligation?: string;
    }>,
    note?: string,
    options?: {
      batch?: {
        batchStoryCore: string;
        coreConflict: string;
        emotionalHook: string;
        ledgerDelta: unknown[];
        continuityDelta: unknown[];
        hookPayoffAudit?: unknown[];
        personaVoiceAudit?: unknown[];
        causalityAudit?: unknown[];
        adaptationExecutionAudit?: unknown[];
      };
      inputArtifactIds?: string[];
      startReviews?: boolean;
      reviewMarkdown?: string;
      humanApproval?: boolean;
    },
  ) {
    const source = this.database.getWritingArtifact(artifactId);
    if (!source || source.projectId !== projectId || source.kind !== "episode_batch") {
      throw new Error("只能人工修改五集剧本产物");
    }
    if (["legacy", "stale"].includes(source.status)) throw new Error("封存或过期剧本不能继续修改");
    const expected = ((source.metadata.episodeNumbers as number[] | undefined) ?? []).slice().sort((a, b) => a - b);
    const received = scripts.map((item) => item.episode).sort((a, b) => a - b);
    if (expected.length !== 5 || JSON.stringify(expected) !== JSON.stringify(received)) {
      throw new Error("人工修改必须完整提交同一批次的 5 集剧本");
    }
    if (scripts.some((item) => !item.text.trim() || item.text.length > 100_000)) {
      throw new Error("每集剧本必须有正文且不能超过 10 万字");
    }
    const sourceShaByEpisode = new Map(
      ((source.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? []).map((file) => [
        Number(basename(file.path ?? "").match(/EP(\d{3})/i)?.[1] ?? 0),
        file.sha256,
      ]),
    );
    if (scripts.some((item) => item.baseSha256 && sourceShaByEpisode.get(item.episode) !== item.baseSha256)) {
      throw new Error("页面中的五集正文来自另一个剧本版本；已拒绝覆盖，请重新载入当前版本后再提交");
    }
    // 人工改稿必须始终可保存。严重估时、血腥或制作问题交给随后四路
    // 真实 TXT 审稿提示；自动候选只阻断明显异常的 55–145 秒，
    // 不能让估时器反向删掉完整戏剧链。
    const inputArtifactIds = options?.inputArtifactIds ?? this.database.writingArtifactInputIds(source.id);
    for (const inputId of inputArtifactIds) {
      const input = this.database.getWritingArtifact(inputId);
      if (!input || input.projectId !== projectId || (!options?.humanApproval && !this.isUsableUpstreamArtifact(input))) {
        throw new Error(`人工修订的新上游必须已批准或通过当前 Codex 临时链核验：${inputId}`);
      }
    }
    const { root, config } = this.context(projectId);
    const revisionId = randomUUID();
    const revisionDir = join(root, "manual-revisions", source.scopeKey, revisionId);
    mkdirSync(revisionDir, { recursive: true });
    const textFiles = scripts
      .slice()
      .sort((a, b) => a.episode - b.episode)
      .map((item) => {
        const path = join(revisionDir, `EP${String(item.episode).padStart(3, "0")}.txt`);
        writeFileSync(path, item.text, { flag: "wx" });
        return { path, sha256: sha256(readFileSync(path)) };
      });
    const original = JSON.parse(readFileSync(source.path, "utf8")) as {
      artifactId: string;
      version: number;
      generatedAt: string;
      status: string;
      data: { scripts: Array<Record<string, unknown>> };
      [key: string]: unknown;
    };
    const scriptByEpisode = new Map(scripts.map((item) => [item.episode, item]));
    const textFileByEpisode = new Map(textFiles.map((item) => [
      Number(basename(item.path).match(/EP(\d{3})/i)?.[1] ?? 0),
      item,
    ]));
    const originalScriptByEpisode = new Map(original.data.scripts.map((item) => [Number(item.episode), item]));
    const firstEpisode = expected[0];
    let firstPreviousEpisodeSha256 = originalScriptByEpisode.get(firstEpisode)?.previousEpisodeSha256 ?? null;
    if (firstEpisode > config.frozenThroughEpisode + 1) {
      const previousEpisode = firstEpisode - 1;
      const previousBatch = this.database.listWritingArtifacts(projectId, "episode_batch")
        .find((item) =>
          item.id !== source.id &&
          item.contractRevision === source.contractRevision &&
          !["legacy", "stale"].includes(item.status) &&
          ((item.metadata.episodeNumbers as number[] | undefined) ?? []).includes(previousEpisode),
        );
      const previousFile = ((previousBatch?.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
        .find((item) => Number(basename(item.path ?? "").match(/EP(\d{3})/i)?.[1] ?? 0) === previousEpisode);
      if (!previousFile?.path || !previousFile.sha256 || !existsSync(previousFile.path) ||
        sha256(readFileSync(previousFile.path)) !== previousFile.sha256) {
        throw new Error(`人工修订 EP${String(firstEpisode).padStart(3, "0")} 前缺少当前 EP${String(previousEpisode).padStart(3, "0")} TXT 校验链`);
      }
      firstPreviousEpisodeSha256 = previousFile.sha256;
    }
    original.artifactId = `${original.artifactId}-human-${revisionId.slice(0, 8)}`;
    original.version = source.version + 1;
    original.generatedAt = new Date().toISOString();
    original.status = "awaiting_human";
    original.data.scripts = original.data.scripts.map((script) => {
      const episode = Number(script.episode);
      const revision = scriptByEpisode.get(episode);
      const text = revision?.text ?? "";
      const targetSeconds = this.database.getEpisodeWritingState(projectId, episode)?.targetDurationSec ?? undefined;
      const analysis = analyzeShortDramaScript(text, targetSeconds);
      const textFile = textFileByEpisode.get(episode);
      const previousEpisodeSha256 = episode === firstEpisode
        ? firstPreviousEpisodeSha256
        : (textFileByEpisode.get(episode - 1)?.sha256 ?? null);
      return {
        ...script,
        ...(revision?.title ? { title: revision.title } : {}),
        ...(revision?.sourceBeatIds ? { sourceBeatIds: revision.sourceBeatIds } : {}),
        ...(revision?.sourceEventIds ? { sourceEventIds: revision.sourceEventIds } : {}),
        ...(revision?.sourceSpanIds ? { sourceSpanIds: revision.sourceSpanIds } : {}),
        ...(revision?.appliedAdaptationDecisionIds
          ? { appliedAdaptationDecisionIds: revision.appliedAdaptationDecisionIds }
          : {}),
        ...(revision?.previousHookPayoff ? { previousHookPayoff: revision.previousHookPayoff } : {}),
        ...(revision?.coreEvent ? { coreEvent: revision.coreEvent } : {}),
        ...(revision?.emotionalExplosion ? { emotionalExplosion: revision.emotionalExplosion } : {}),
        ...(revision?.endHook ? { endHook: revision.endHook } : {}),
        ...(revision?.nextEpisodeObligation ? { nextEpisodeObligation: revision.nextEpisodeObligation } : {}),
        cleanTextPath: textFile?.path,
        ...(source.contractRevision === WRITING_CONTRACT_REVISION ? {
          cleanTextSha256: textFile?.sha256,
          previousEpisodeSha256,
        } : {}),
        scriptText: text,
        dialogueCharacters: analysis.dialogueCharacters,
        dialogueLines: analysis.dialogueLines,
        effectiveDialogueCharacters: analysis.effectiveDialogueCharacters,
        effectiveDialogueLines: analysis.effectiveDialogueLines,
        minimumDialogueCharacters: analysis.minimumDialogueCharacters,
        minimumDialogueLines: analysis.minimumDialogueLines,
        actionNodes: analysis.actionNodes,
        estimatedSeconds: analysis.estimatedContentSeconds,
      };
    });
    if (options?.batch) Object.assign(original.data, options.batch);
    const bytes = Buffer.from(JSON.stringify(original, null, 2));
    const checksum = sha256(bytes);
    const artifactDir = join(root, "artifacts", "episode_batch", source.scopeKey);
    mkdirSync(artifactDir, { recursive: true });
    const jsonPath = join(artifactDir, `${checksum}.json`);
    writeFileSync(jsonPath, bytes, { flag: "wx" });
    const markdownText = options?.reviewMarkdown ?? `# ${source.scopeKey} 人工修订稿\n\n## 批次摘要\n${options?.batch?.batchStoryCore ?? "人工修改后的五集剧本。"}\n\n## 五集剧本\n${scripts.map((item) => `### EP${String(item.episode).padStart(3, "0")} ${item.title ?? ""}\n\n${item.text}`).join("\n\n")}\n\n## 改编台账增量\n${JSON.stringify(options?.batch?.ledgerDelta ?? [], null, 2)}\n\n## 连续性增量\n${JSON.stringify(options?.batch?.continuityDelta ?? [], null, 2)}\n\n## 待审事项\n${options?.humanApproval ? "人工已确认当前正文，可直接批准。" : "人工修改内容须重新通过四路专项审稿。"}\n`;
    const markdownPath = join(artifactDir, `${checksum}.md`);
    writeFileSync(markdownPath, markdownText, { flag: "wx" });
    const artifact = this.database.createWritingArtifact({
      projectId,
      kind: "episode_batch",
      scopeKey: source.scopeKey,
      path: jsonPath,
      checksum,
      contractRevision: source.contractRevision,
      metadata: {
        episodeNumbers: expected,
        markdownPath,
        markdownChecksum: sha256(readFileSync(markdownPath)),
        textFiles,
        manuallyRevisedFrom: source.id,
        ...(source.metadata.qualityRubricRevision
          ? { qualityRubricRevision: source.metadata.qualityRubricRevision }
          : {}),
        ...(options?.humanApproval ? { humanApprovalDirect: true } : {}),
        ...((source.metadata.previewOnly === true || source.metadata.previewLineage === true)
          ? { previewOnly: true, previewLineage: true }
          : {}),
        ...(options?.batch ? { bridgeCutover: true } : {}),
        ...(options?.reviewMarkdown ? { reviewContractVersion: 2 } : {}),
      },
      inputArtifactIds,
    });
    if (!options?.humanApproval) {
      this.database.addWritingReview({
        projectId,
        artifactId: artifact.id,
        role: "human",
        verdict: "changes_requested",
        issues: [],
        note: note ?? "人工编辑剧本，等待四路重新审稿",
      });
    }
    if (source.metadata.previewOnly !== true && source.metadata.previewLineage !== true) {
      for (const episode of expected) {
        this.database.upsertEpisodeWritingState(projectId, episode, { status: "awaiting_human" });
      }
    }
    const reviewRuns = options?.humanApproval || options?.startReviews === false
      ? []
      : this.startEpisodeBatchReviews(projectId, artifact, "codex");
    return { artifact, reviewRuns };
  }

  approveManuallyEditedEpisodeBatch(
    projectId: string,
    artifactId: string,
    scripts: Array<{ episode: number; text: string; baseSha256?: string }>,
    note?: string,
    breakdownMode?: ShotBreakdownMode,
  ) {
    const source = this.database.getWritingArtifact(artifactId);
    const sourceFiles = source?.kind === "episode_batch"
      ? ((source.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [])
      : [];
    const sourceShaByEpisode = new Map(sourceFiles.map((file) => [
      Number(basename(file.path ?? "").match(/EP(\d{3})/i)?.[1] ?? 0),
      file.sha256,
    ]));
    if (scripts.some((script) => script.baseSha256 && sourceShaByEpisode.get(script.episode) !== script.baseSha256)) {
      throw new Error("页面中的五集正文来自另一个剧本版本；已拒绝批准，请重新载入当前版本后再提交");
    }
    const submittedByEpisode = new Map(scripts.map((script) => [script.episode, normalizeEditableScript(script.text)]));
    const sourceUnchanged = sourceFiles.length === scripts.length && sourceFiles.every((file) => {
      if (!file.path || !existsSync(file.path)) return false;
      const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
      return submittedByEpisode.get(episode) === normalizeEditableScript(readFileSync(file.path, "utf8"));
    });
    if (sourceUnchanged) {
      const savedHumanRevision = typeof source?.metadata.manuallyRevisedFrom === "string";
      return this.approve(projectId, artifactId, note, {
        humanOverride: savedHumanRevision,
        breakdownMode,
      });
    }
    const revised = this.manualReviseEpisodeBatch(projectId, artifactId, scripts, note, {
      startReviews: false,
      humanApproval: true,
    });
    return this.approve(projectId, revised.artifact.id, note, { humanOverride: true, breakdownMode });
  }

  approve(
    projectId: string,
    artifactId: string,
    note?: string,
    options?: { humanOverride?: boolean; breakdownMode?: ShotBreakdownMode },
  ) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId) throw new Error("写作产物不存在");
    if (artifact.kind === "source_scope_proposal") throw new Error("取材范围必须在三个候选中明确选择终点，不能使用普通批准");
    if (["legacy", "stale"].includes(artifact.status)) throw new Error("封存或过期产物不能批准");
    if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
      throw new Error("写作产物缺失或已被外部修改");
    }
    if (artifact.kind === "event_graph" && artifact.contractRevision !== WRITING_CONTRACT_REVISION_V4 && (this.graphSemanticRevision(artifact) !== "2.2" || !this.validateCurrentGraphArtifact(artifact))) {
      throw new Error("只有完成完整事件、反事实因果、伏笔回扣与双轨节奏审计的 Graph V2.2 才能批准并驱动新剧本");
    }
    if (artifact.kind === "review_architecture") {
      const review = validateWritingOutput("architecture_review", JSON.parse(readFileSync(artifact.path, "utf8"))).data as {
        verdict: "pass" | "revise" | "block";
        issues: unknown[];
        downstreamGate: { unitOutliningAllowed: boolean };
      };
      if (review.verdict !== "pass" || review.issues.length > 0 || !review.downstreamGate.unitOutliningAllowed) {
        throw new Error("骨架专项审稿未通过；必须先返修贴文策略、故事核、冲突架构或整季骨架，禁止进入五集单元");
      }
    }
    const humanOverride = options?.humanOverride === true &&
      artifact.kind === "episode_batch" &&
      (artifact.metadata.humanApprovalDirect === true || typeof artifact.metadata.manuallyRevisedFrom === "string");
    if (!humanOverride && artifact.kind !== "episode_batch" && ![...V3_REVIEW_KINDS, "continuity_ledger", "shot_breakdown"].includes(artifact.kind as typeof V3_REVIEW_KINDS[number] | "continuity_ledger" | "shot_breakdown")) {
      const pendingInputs = this.database.writingArtifactInputIds(artifact.id)
        .map((id) => this.database.getWritingArtifact(id))
        .filter((input) => input && !input.kind.startsWith("review_") && input.status !== "approved");
      if (pendingInputs.length) {
        throw new Error(`请先批准上游产物：${pendingInputs.map((input) => `${input!.kind} v${input!.version}`).join("、")}`);
      }
    }
    if (artifact.kind === "episode_batch") {
      if (!humanOverride && artifact.contractRevision === WRITING_CONTRACT_REVISION &&
        artifact.metadata.qualityRubricRevision !== WRITING_QUALITY_RUBRIC_REVISION) {
        throw new Error("该剧本批次使用已废止的质量标尺和审稿结论，不能批准；请按当前原著台词保真合同重新生成");
      }
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION && !this.validateCurrentCreativeArtifact(artifact)) {
        throw new Error("V2五集剧本的机器JSON、五份TXT或跨集校验和已变化，不能批准");
      }
      if (artifact.metadata.previewOnly === true || artifact.metadata.previewLineage === true) {
        throw new Error("预览支线及其所有修订后代只能供比较，不能正式批准");
      }
      for (const file of (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
        if (!file.path || !existsSync(file.path)) throw new Error("五集剧本缺少可复核的单集 TXT");
        const episodeNumber = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
        const targetSeconds = this.database.getEpisodeWritingState(projectId, episodeNumber)?.targetDurationSec ?? undefined;
        const episodeText = readFileSync(file.path, "utf8");
        const analysis = analyzeShortDramaScript(episodeText, targetSeconds);
        const blockingErrors = humanApprovalBlockingScriptErrors(analysis.errors);
        if (!humanOverride && blockingErrors.length) {
          throw new Error(`EP${String(episodeNumber).padStart(3, "0")} 未通过当前剧本硬门，不能批准：${blockingErrors.join("；")}`);
        }
      }
      if (!humanOverride) {
        const latestByRole = new Map<string, string>();
        for (const review of this.database.listWritingReviews(projectId, artifact.id)) {
          if (!latestByRole.has(review.role)) latestByRole.set(review.role, review.verdict);
        }
        for (const role of ["story", "continuity", "production"]) {
          if (latestByRole.get(role) !== "pass") throw new Error(`缺少通过的${role}专项审稿`);
        }
        const unresolved = this.database
          .listWritingIssues(projectId, artifact.id)
          .filter((issue) => ["open", "reopened"].includes(issue.status) && issue.severity !== "minor");
        if (unresolved.length) {
          throw new Error(`仍有 ${unresolved.length} 个未关闭的阻断/重大问题，不能批准`);
        }
      }
      for (const episodeNumber of artifact.metadata.episodeNumbers as number[] ?? []) {
        this.database.upsertEpisodeWritingState(projectId, episodeNumber, {
          status: "approved",
          approvedArtifactId: artifact.id,
        });
      }
    }
    if (artifact.kind === "continuity_ledger") {
      this.unlockNextBatch(projectId, artifact, false);
    }
    if (artifact.kind === "episode_outline") this.applyOutlineTargets(artifact);
    const structuredStage = ({
      event_graph: "source_index",
      calibration: "script_calibration",
      canon: "story_bible",
      episode_outline: "episode_outline",
    } as Partial<Record<WritingArtifactKind, WritingStage>>)[artifact.kind];
    if (structuredStage) {
      const parsed = validateWritingOutput(structuredStage, JSON.parse(readFileSync(artifact.path, "utf8")));
      if (structuredStage === "source_index") this.validateGraphSourceEvidence(projectId, parsed);
      this.persistStructuredArtifact(structuredStage, artifact, parsed);
    }
    if (humanOverride && artifact.metadata.humanApprovalDirect !== true) {
      this.database.updateWritingArtifactMetadata(artifact.id, { humanApprovalDirect: true });
    }
    const approved = this.database.promoteWritingArtifact(artifact.id)!;
    const producerRun = this.database.listWritingRuns(projectId).find((run) => run.outputArtifactId === artifact.id);
    if (producerRun) {
      const total = producerRun.progressTotal > 0 ? producerRun.progressTotal : 4;
      this.database.updateWritingRun(producerRun.id, {
        status: "approved",
        progressCurrent: total,
        progressTotal: total,
        progressMessage: "产物已批准，运行与数据库状态已同步",
        heartbeatAt: new Date().toISOString(),
        errorMessage: null,
      });
    }
    this.database.setWritingMemoriesApprovedByArtifact(artifact.id, true);
    if (artifact.kind === "episode_batch") {
      for (const file of (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
        if (!file.path || !existsSync(file.path)) continue;
        const episode = Number(basename(file.path).match(/EP(\d{3})/i)?.[1] ?? 0);
        const content = readFileSync(file.path, "utf8");
        this.database.upsertWritingMemory({
          id: `MEM-EP${String(episode).padStart(3, "0")}-${artifact.checksum.slice(0, 12)}`,
          projectId,
          isolationKey: `${projectId}:approved-writing`,
          kind: "approved_episode",
          content,
          summary: `EP${episode} 批准版剧本，产物 v${artifact.version}`,
          terms: memoryTerms(content, 160),
          sourceArtifactId: artifact.id,
          sourceDocumentId: null,
          episodeNumber: episode,
          approved: true,
        });
      }
    }
    this.database.addWritingReview({
      projectId,
      artifactId,
      role: "human",
      verdict: "pass",
      issues: [],
      note: note ?? null,
    });
    if (artifact.kind === "episode_batch") {
      const episodeNumbers = ((artifact.metadata.episodeNumbers as number[] | undefined) ?? [])
        .filter((episode) => Number.isInteger(episode) && episode > 0);
      const textFiles = (artifact.metadata.textFiles as Array<{ path?: string; sha256?: string }> | undefined) ?? [];
      const hasImmutableScripts = episodeNumbers.length > 0 && textFiles.length === episodeNumbers.length &&
        textFiles.every((file) => Boolean(file.path && file.sha256));
      // Older approved batches remain readable and approvable, but an empty or
      // non-immutable historical record must not create a content-free
      // storyboard task as a side effect of approval.
      if (!hasImmutableScripts) return approved;
      const shotBreakdownRun = this.startRun(projectId, {
        stage: "shot_breakdown",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [artifact.id],
        executor: "codex",
        breakdownMode: options?.breakdownMode,
      });
      return Object.assign(approved, { downstreamRuns: [shotBreakdownRun] });
    }
    if (artifact.kind === "continuity_ledger") this.unlockNextBatch(projectId, artifact);
    return approved;
  }

  private applyOutlineTargets(artifact: WritingArtifact) {
    const value = JSON.parse(readFileSync(artifact.path, "utf8")) as {
      data: { episodes: Array<{ episode: number; targetSeconds: number }> };
    };
    for (const episode of value.data.episodes) {
      this.database.upsertEpisodeWritingState(artifact.projectId, episode.episode, {
        targetDurationSec: episode.targetSeconds,
      });
    }
  }

  private unlockNextBatch(
    projectId: string,
    continuity: WritingArtifact,
    apply = true,
  ) {
    const inputIds = this.database.writingArtifactInputIds(continuity.id);
    const batch = inputIds
      .map((id) => this.database.getWritingArtifact(id))
      .find((item) => item?.kind === "episode_batch");
    if (!batch || batch.status !== "approved") throw new Error("连续性账本必须引用已批准的五集剧本");
    const numbers = (batch.metadata.episodeNumbers as number[] | undefined) ?? [];
    if (!numbers.length || numbers.some((number) => this.database.getEpisodeWritingState(projectId, number)?.status !== "approved")) {
      throw new Error("当前五集批次尚未全部批准");
    }
    const config = this.database.getAdaptationConfig(projectId)!;
    const nextStart = Math.max(...numbers) + 1;
    if (!apply) return;
    for (let number = nextStart; number < nextStart + config.batchSize && number <= config.seasonEpisodeCount; number += 1) {
      const state = this.database.getEpisodeWritingState(projectId, number);
      if (state?.status === "locked") this.database.upsertEpisodeWritingState(projectId, number, {
        status: "queued",
        unlockedByContinuityArtifactId: continuity.id,
      });
    }
  }

  requestChanges(projectId: string, artifactId: string, note: string) {
    const artifact = this.database.getWritingArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId) throw new Error("写作产物不存在");
    if (["legacy", "stale"].includes(artifact.status)) throw new Error("封存或过期产物不能退修");
    const batchEpisodes = (artifact.metadata.episodeNumbers as number[] | undefined) ?? [];
    const humanTargetEpisodes = artifact.kind === "episode_batch" && artifact.contractRevision === WRITING_CONTRACT_REVISION
      ? explicitRevisionEpisodeTargets(note, batchEpisodes)
      : [];
    if (artifact.kind === "episode_batch" && artifact.contractRevision === WRITING_CONTRACT_REVISION && !humanTargetEpisodes.length) {
      throw new Error("V2退修意见必须写明具体集号，例如“EP042 42-2场：修改要求”；禁止把模糊意见扩散到五集");
    }
    const updated = this.database.updateWritingArtifactStatus(artifactId, "changes_requested")!;
    const invalidation = this.invalidateDownstreamForChangesRequested(projectId, updated);
    const review = this.database.addWritingReview({
      projectId,
      artifactId,
      role: "human",
      verdict: "changes_requested",
      issues: [],
      note,
    });
    for (const episodeNumber of humanTargetEpisodes.length ? humanTargetEpisodes : [null]) {
      this.database.createWritingIssue({
        id: `ISS-HUMAN-${randomUUID().toUpperCase()}`,
        projectId,
        artifactId,
        reviewId: review.id,
        role: "human",
        severity: "major",
        status: "open",
        episodeNumber,
        eventId: null,
        sceneRef: episodeNumber ? `EP${String(episodeNumber).padStart(3, "0")}人工审核` : "人工审核",
        evidence: note,
        rule: "用户退修意见必须逐项响应",
        proposedFix: note,
        resolvedInArtifactId: null,
        verifier: null,
      });
    }
    if (artifact.metadata.previewOnly !== true && artifact.metadata.previewLineage !== true) {
      for (const episodeNumber of (artifact.metadata.episodeNumbers as number[] | undefined) ?? []) {
        this.database.upsertEpisodeWritingState(projectId, episodeNumber, { status: "changes_requested" });
      }
    }
    if (artifact.kind === "episode_batch") {
      if (artifact.contractRevision === WRITING_CONTRACT_REVISION) {
        const producerRun = this.database.listWritingRuns(projectId).find((run) => run.outputArtifactId === artifact.id);
        const revisionRun = this.startRun(projectId, {
          stage: "five_episode_write",
          scopeKey: artifact.scopeKey,
          inputArtifactIds: [artifact.id],
          executor: "codex",
          retryRootId: producerRun?.id ?? artifact.id,
          retryAttempt: 1,
          retryStrategyChange: "按人工问题证据只修命中单集与场景，保留其余已通过正文",
          idempotencyKey: `${artifact.id}:human-v2-revision:${randomUUID()}`,
        });
        return Object.assign(updated, { downstreamRuns: [revisionRun], invalidation });
      }
      const revisionRun = this.startRun(projectId, {
        stage: "revision",
        scopeKey: artifact.scopeKey,
        inputArtifactIds: [artifact.id],
        executor: "codex",
      });
      return Object.assign(updated, { downstreamRuns: [revisionRun], invalidation });
    }
    return Object.assign(updated, { invalidation });
  }

  private rootCauseForRetry(
    projectId: string,
    run: WritingRun,
    rootRunId: string,
    nextAttempt: number,
    inputArtifactIds: string[],
  ) {
    const related = this.database.listWritingRuns(projectId)
      .filter((item) => item.id === rootRunId || (() => {
        try {
          const itemManifest = JSON.parse(readFileSync(item.manifestPath, "utf8")) as { parameters?: { stageRetryPolicy?: { rootRunId?: string } } };
          return itemManifest.parameters?.stageRetryPolicy?.rootRunId === rootRunId;
        } catch { return false; }
      })())
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const evidence = [
      ...related.map((item) => item.errorMessage).filter(Boolean) as string[],
      ...related.flatMap((item) => this.database.listWritingRunSteps(item.id)
        .map((step) => step.errorMessage)
        .filter(Boolean) as string[]),
    ];
    const issueEvidence = inputArtifactIds.flatMap((artifactId) =>
      this.database.listWritingIssues(projectId, artifactId)
        .filter((issue) => ["open", "reopened"].includes(issue.status))
        .flatMap((issue) => [issue.evidence, issue.rule, issue.proposedFix]),
    );
    const repeatedSchema = evidence.filter((message) => /schema|字段|合同|Markdown|标题/.test(message)).length >= 2;
    const repeatedDuration = evidence.filter((message) => /秒|时长|估时|台词/.test(message)).length >= 2;
    const choiceTimingFailure = issueEvidence.some((message) =>
      /visible-choice|选择|取舍|成功前|兑现前|代价.*前|先.*再/.test(message),
    );
    const resourceStatePropagation = issueEvidence.some((message) =>
      /数量|余下|剩余|库存|物资|前后|连续|状态|根竹筒|升水/.test(message),
    );
    const strategyChange = choiceTimingFailure
      ? "把人物选择和代价移到结果兑现之前：先用同场可见物件建立不可兼得，再让角色当场决定并立刻损失；结果场只呈现代价，不用台词事后补报，也不改已通过情节"
      : resourceStatePropagation
      ? "先修证据命中句，再扫描同一物资或实体在本场与整集的所有出现，逐项核对进入量、损耗量、余量和下集出口；只修状态传播尾巴，不重写已通过场景"
      : repeatedSchema
      ? "先用本地预校验构造最小合法封套，再创作正文；失败字段单独修复，不重写已通过内容"
      : repeatedDuration
        ? "保留故事和对白，只对超界场景做动作/停顿实估与局部增删；台词回合和字数不作为重写目标"
        : "缩小到失败集或失败单元，分离事实定位与创意执行，只修改证据命中的因果块";
    const currentManifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      parameters?: { stageRetryPolicy?: { strategyChange?: string | null } };
    };
    if (nextAttempt > 3 && currentManifest.parameters?.stageRetryPolicy?.strategyChange === strategyChange) {
      throw new Error("第三次归因后仍提交相同重写方法，已拒绝；必须改变失败范围、证据定位或修订策略");
    }
    const { root } = this.context(projectId);
    const diagnosis = {
      contractRevision: run.contractRevision, rootRunId, failedRunIds: related.map((item) => item.id),
      failurePattern: [...evidence, ...issueEvidence], rootCauseClass: choiceTimingFailure ? "choice-after-payoff" : resourceStatePropagation ? "entity-state-propagation" : repeatedSchema ? "contract-overload" : repeatedDuration ? "validator-or-duration" : "scope-or-method",
      correctiveChange: strategyChange,
      qualityInvariant: "不得牺牲已通过的主线因果、人物声音、原著事实、可拍动作和人工修改正文",
      createdAt: new Date().toISOString(),
    };
    const bytes = Buffer.from(JSON.stringify(diagnosis, null, 2));
    const checksum = sha256(bytes);
    const folder = join(root, "artifacts", "root_cause_diagnosis", run.scopeKey);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `${checksum}.json`);
    if (!existsSync(path)) writeFileSync(path, bytes, { flag: "wx" });
    const artifact = this.database.createWritingArtifact({
      projectId, kind: "root_cause_diagnosis", scopeKey: run.scopeKey, path, checksum,
      contractRevision: run.contractRevision, metadata: { rootRunId, nextAttempt }, inputArtifactIds,
    });
    this.database.updateWritingArtifactStatus(artifact.id, "approved");
    return { artifact, strategyChange };
  }

  retryRun(projectId: string, runId: string) {
    const run = this.database.getWritingRun(runId);
    if (!run || run.projectId !== projectId) throw new Error("写作任务不存在");
    const manifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
      parameters?: {
        profile?: "story-rhythm" | "source-continuity" | "production-facts" | "market-adaptability";
        breakdownMode?: ShotBreakdownMode;
        shotCountPolicy?: StoryboardShotCountPolicy;
        sourceBreakdownArtifactId?: string;
        shotCountTargets?: Array<{ episode: number; shotCount: number }>;
        remakeEpisodeNumbers?: number[];
        remakeInstruction?: string | null;
        stageRetryPolicy?: { rootRunId?: string; attempt?: number; strategyChange?: string | null };
      };
    };
    const previousAttempt = Number(manifest.parameters?.stageRetryPolicy?.attempt ?? 0);
    const nextAttempt = previousAttempt + 1;
    const rootRunId = manifest.parameters?.stageRetryPolicy?.rootRunId ?? run.id;
    let inputArtifactIds = this.readManifestInputIds(run.manifestPath);
    const retryTarget = run.outputArtifactId ? this.database.getWritingArtifact(run.outputArtifactId) : null;
    if (retryTarget?.status === "changes_requested" &&
        retryTarget.contractRevision === WRITING_CONTRACT_REVISION &&
        !inputArtifactIds.includes(retryTarget.id)) {
      inputArtifactIds = [...inputArtifactIds, retryTarget.id];
    }
    let retryStrategyChange: string | undefined;
    if (nextAttempt >= 2 && run.stage !== "shot_breakdown") {
      const diagnosis = this.rootCauseForRetry(projectId, run, rootRunId, nextAttempt, inputArtifactIds);
      retryStrategyChange = diagnosis.strategyChange;
      inputArtifactIds = [...inputArtifactIds, diagnosis.artifact.id];
    }
    const replacement = this.startRun(projectId, {
      stage: run.stage,
      scopeKey: run.scopeKey,
      inputArtifactIds,
      reviewProfile: manifest.parameters?.profile,
      breakdownMode: manifest.parameters?.breakdownMode,
      shotCountPolicy: manifest.parameters?.shotCountPolicy,
      sourceBreakdownArtifactId: manifest.parameters?.sourceBreakdownArtifactId,
      shotCountTargets: manifest.parameters?.shotCountTargets,
      remakeEpisodeNumbers: manifest.parameters?.remakeEpisodeNumbers,
      remakeInstruction: manifest.parameters?.remakeInstruction ?? undefined,
      idempotencyKey: `${run.id}:retry:${randomUUID()}`,
      retryRootId: rootRunId,
      retryAttempt: nextAttempt,
      retryStrategyChange,
    });
    if (run.stage === "shot_breakdown") {
      // A crashed/restarted coordinator may leave complete per-episode drafts
      // even though the batch envelope was never written. Preserve those
      // drafts in the formal retry; the worker validates each one and only
      // regenerates missing or hard-contract-invalid episodes.
      try {
        const previousManifest = JSON.parse(readFileSync(run.manifestPath, "utf8")) as {
          expectedOutputs?: Array<{ textPaths?: string[] }>;
        };
        const replacementManifest = JSON.parse(readFileSync(replacement.manifestPath, "utf8")) as {
          expectedOutputs?: Array<{ textPaths?: string[] }>;
        };
        const previousByEpisode = new Map(
          (previousManifest.expectedOutputs?.[0]?.textPaths ?? []).map((path) => [
            Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0), path,
          ]),
        );
        for (const destination of replacementManifest.expectedOutputs?.[0]?.textPaths ?? []) {
          const episode = Number(basename(destination).match(/EP(\d{3})/i)?.[1] ?? 0);
          const source = previousByEpisode.get(episode);
          if (source && existsSync(source) && !existsSync(destination)) copyFileSync(source, destination);
        }
      } catch {
        // Reuse is an optimization only. The immutable new manifest remains a
        // complete clean retry when an old draft or archived manifest is gone.
      }
    }
    return replacement;
  }


}
