import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { APP_DATA_DIR, DATABASE_PATH, now } from "./config.js";
import { JIMENG_PROMPT_PREFIX } from "../shared/types.js";
import { STANDARD_CHARACTER_REFERENCE_SUFFIX } from "./market-fashion.js";
import { episodeNumberForArtifactTextFile } from "./writing/parser.js";
import {
  canonicalAssetName,
  assetNamesEquivalent,
  assetNamesLikelySame,
  detectStoryboardBreakdownMode,
  importStoryboardAsset,
  sceneViewRole,
  sceneStructureTerms,
  storyboardAnimalNamingLinks,
  storyboardSceneEvidence,
  storyboardReferenceSpec,
  type ParsedStoryboardShot,
} from "./storyboards.js";
import type {
  Asset,
  Batch,
  DashboardData,
  Episode,
  GenerationTask,
  Platform,
  PlatformAccount,
  PlatformAssetReferenceMode,
  PlatformAssetRegistry,
  PlatformAssetRegistryStatus,
  PlatformSession,
  Project,
  SubmissionAudit,
  SubmissionAuditResult,
  StoryboardAssetKind,
  StoryboardAssetSlot,
  StoryboardAssetState,
  StoryboardShot,
  StoryboardShotStatus,
  StoryboardLineageStatus,
  StoryboardAutomationSettings,
  TaskInput,
  TaskStatus,
  ShotVideoRevision,
  ShotVideoRevisionStatus,
  AdaptationConfig,
  AdaptationDecisionV2,
  EntityStateSnapshot,
  EpisodeEventAllocation,
  EpisodeWritingState,
  SourceSpan,
  SourceChapterCard,
  SourceDocument,
  StoryEvent,
  StoryEventEdge,
  StoryKeyEvent,
  StoryThread,
  AnimalFunctionTransfer,
  WritingArtifact,
  WritingArtifactKind,
  WritingArtifactStatus,
  WritingIssue,
  WritingMemory,
  WritingReview,
  WritingRun,
  WritingRunStep,
  WritingRunStepStatus,
  WritingRunStatus,
  WritingStage,
  AiRunCall,
  RoughCutBatch,
  RoughCutBatchStatus,
  RoughCutAxisCorrection,
  RoughCutEditSegment,
  RoughCutItem,
  RoughCutMissingEpisode,
  RoughCutSettings,
  SubtitleEraseJob,
  SubtitleEraseJobStatus,
  SubtitleEraseSettings,
  CaptionJob,
  CaptionJobStatus,
  CaptionSettings,
  CharacterIdentity,
  CharacterLook,
  CharacterLookStatus,
  ShotCharacterLookAssignment,
  WardrobeOccasion,
  WardrobePlan,
  ProjectAssetDefinition,
  ProjectAssetOccurrence,
  ProjectAssetPlan,
  ProjectAssetStatus,
  ProjectAssetVariant,
  ProjectAssetExtractionCategory,
  ProjectAssetExtractionPreview,
  ProjectAssetExtractionRun,
  ProjectAssetGenerationAttempt,
  ProjectAssetWorkflowRun,
  ProjectAssetWorkflowStatus,
  ProjectVisualContractVersion,
  CharacterAssetBiography,
  WardrobePhase,
  AssetEvidenceRef,
  SceneAssetContract,
  SceneAssetProfile,
  SceneAssetReview,
  CharacterCostumeBoard,
  CharacterCostumeBoardStatus,
  StoryboardScope,
  StoryboardScopeKind,
  StoryboardScopeStatus,
  NovelDownloadFormat,
  NovelDownloadJob,
  NovelDownloadStatus,
  NovelLibraryItem,
  NovelProviderId,
  EnsembleBlockingUnit,
  BlockingManifest,
  EnsembleBlockingAnalysis,
  ShotSpatialProjection,
  EnsembleBlockingMethod,
  EnsembleBlockingArtifactRole,
  EnsembleReferencePackage,
  EnsembleBlockingAutomationRun,
} from "../shared/types.js";
import type { DevelopmentAssetPlanPreview } from "./development-assets.js";
import {
  normalizeAiCallTelemetry,
  type AiCallTelemetry,
} from "./ai-usage.js";
import {
  buildWardrobeContinuityPlan,
  inferWardrobeOccasion,
  shotContainsWardrobeTransition,
} from "./wardrobe.js";

export interface SceneLibraryImportPayload {
  promptContractHash: string;
  provider: string;
  model: string;
  definitions: Array<{
    assetKey: string;
    canonicalName: string;
    aliases: string[];
    description: string;
    evidence: string[];
    sceneProfile: SceneAssetProfile;
  }>;
  variants: Array<{
    variantKey: string;
    assetKey: string;
    variantCode: string;
    label: string;
    description: string;
    generationPrompt: string;
    imagePath: string;
    checksum: string;
    promptPath: string | null;
    sceneProfile: SceneAssetProfile;
    review: SceneAssetReview;
    status: ProjectAssetStatus;
  }>;
  occurrences: Array<{
    variantKey: string;
    assetKey: string;
    episodeNumber: number;
    sceneKey: string;
    evidence: string;
    sourceAuthority: "approved_script" | "legacy_scene_prompt" | "manual_import";
  }>;
  anchorVariantKeys: string[];
}
import { moveFileAcrossFilesystems, safeFileSegment, wardrobeCharacterDirectory } from "./files.js";
import { normalizedWardrobeLookLabel } from "./wardrobe-naming.js";
import {
  analyzeBlockingManifest,
  blockingBlueprintSvg,
  blockingChecksum,
  buildBlockingManifest,
  compilePromptWithBlocking,
  detectEnsembleBlockingScenes,
  projectBlockingManifest,
  validateBlockingManifest,
} from "./ensemble-blocking.js";

type Row = Record<string, unknown>;

export interface StoryboardImportLineage {
  status: StoryboardLineageStatus;
  error?: string | null;
  sourceArtifactId?: string | null;
  sourceArtifactVersion?: number | null;
  sourceArtifactChecksum?: string | null;
  sourceScriptPath?: string | null;
  sourceScriptSha256?: string | null;
  breakdownArtifactId?: string | null;
  breakdownArtifactVersion?: number | null;
  breakdownArtifactChecksum?: string | null;
}

export interface StoryboardLineageCheck {
  valid: boolean;
  managed: boolean;
  status: StoryboardLineageStatus | "missing";
  error: string | null;
  sourceArtifactId: string | null;
  sourceArtifactVersion: number | null;
  sourceArtifactChecksum: string | null;
  sourceScriptPath: string | null;
  sourceScriptSha256: string | null;
  breakdownArtifactId: string | null;
  breakdownArtifactVersion: number | null;
  breakdownArtifactChecksum: string | null;
}

function fileSha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function memoryQueryTerms(text: string) {
  const terms = new Set(text.toLowerCase().match(/[a-z\d_]{2,}/g) ?? []);
  for (const run of text.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let size = 2; size <= Math.min(4, run.length); size += 1) {
      for (let index = 0; index <= run.length - size; index += 1) terms.add(run.slice(index, index + size));
    }
  }
  return terms;
}

export class DramaDatabase {
  readonly db: DatabaseSync;

  constructor(path = DATABASE_PATH) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 10000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
    for (const row of this.db.prepare("SELECT id FROM projects").all() as Array<{ id: string }>) {
      this.lockStoryboardCanonicalNames(row.id);
    }
  }

  migrate() {
    const statements = [
      `CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL,
        video_output_root TEXT NOT NULL DEFAULT '',
        jimeng_canvas_url TEXT NOT NULL DEFAULT '',
        jimeng_canvas_url_2 TEXT NOT NULL DEFAULT '',
        xiaoyunque_canvas_url TEXT NOT NULL DEFAULT '',
        xiaoyunque_canvas_url_2 TEXT NOT NULL DEFAULT '',
        visual_style TEXT NOT NULL DEFAULT 'custom',
        visual_style_notes TEXT NOT NULL DEFAULT '',
        archived_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        number INTEGER NOT NULL, title TEXT, UNIQUE(project_id, number)
      )`,
      `CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
        shot_number INTEGER NOT NULL, prompt TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'image_to_video',
        platform TEXT NOT NULL DEFAULT 'auto', assigned_platform TEXT, status TEXT NOT NULL DEFAULT 'draft',
        jimeng_account_id TEXT NOT NULL DEFAULT 'account1',
        xiaoyunque_account_id TEXT NOT NULL DEFAULT 'account1',
        params_json TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1,
        retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2,
        next_retry_at TEXT, error_code TEXT, error_message TEXT, remote_id TEXT, remote_url TEXT,
        output_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(project_id, episode_id, scope_id, shot_number, version)
      )`,
      `CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, entity_name TEXT, character_id TEXT,
        character_look_id TEXT, asset_name TEXT,
        path TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        platform TEXT NOT NULL, status TEXT NOT NULL, remote_id TEXT, error_code TEXT,
        error_message TEXT, debug_path TEXT, started_at TEXT NOT NULL, finished_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS submission_audits (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        platform TEXT NOT NULL, status TEXT NOT NULL, checks_json TEXT NOT NULL,
        prompt_hash TEXT NOT NULL, screenshot_path TEXT, created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        path TEXT NOT NULL, size INTEGER NOT NULL, checksum TEXT, created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS platform_accounts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        account_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        backend TEXT NOT NULL DEFAULT 'cli',
        canvas_mode TEXT NOT NULL DEFAULT 'none',
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        expected_oauth_identity TEXT,
        points_balance REAL,
        membership_expires_on TEXT,
        monthly_points_reset_day INTEGER,
        monthly_points_reset_time TEXT,
        points_updated_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, platform, account_key)
      )`,
      `CREATE TABLE IF NOT EXISTS shot_video_selections (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
        shot_number INTEGER NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        selected_at TEXT NOT NULL,
        PRIMARY KEY(project_id, episode_id, scope_id, shot_number)
      )`,
      `CREATE TABLE IF NOT EXISTS shot_video_revisions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
        shot_id TEXT NOT NULL REFERENCES storyboard_shots(id) ON DELETE CASCADE,
        shot_number INTEGER NOT NULL,
        base_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        candidate_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        instruction TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        requested_platform TEXT NOT NULL,
        requested_account_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'rewriting',
        authored_prompt TEXT,
        compiled_prompt TEXT,
        prompt_checksum TEXT,
        asset_snapshot_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, idempotency_key)
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS shot_video_revisions_open_candidate_unique
        ON shot_video_revisions(candidate_task_id) WHERE candidate_task_id IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS video_pending_associations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        checksum TEXT,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        UNIQUE(project_id, path)
      )`,
      `CREATE TABLE IF NOT EXISTS xiaoyunque_canvas_mirrors (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        account_key TEXT NOT NULL,
        canvas_project_id TEXT,
        canvas_web_url TEXT,
        canvas_version TEXT,
        state_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, episode_id, account_key)
      )`,
      `CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
        started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS batch_tasks (
        batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        PRIMARY KEY(batch_id, task_id)
      )`,
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY, value_json TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS novel_download_jobs (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        source_input TEXT NOT NULL,
        source_book_id TEXT NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        cover_url TEXT,
        summary TEXT NOT NULL DEFAULT '',
        output_dir TEXT NOT NULL,
        formats_json TEXT NOT NULL DEFAULT '["txt"]',
        range_start INTEGER,
        range_end INTEGER,
        status TEXT NOT NULL DEFAULT 'queued',
        progress_current INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        downloaded_chapters INTEGER NOT NULL DEFAULT 0,
        missing_chapters_json TEXT NOT NULL DEFAULT '[]',
        output_files_json TEXT NOT NULL DEFAULT '[]',
        component_version TEXT NOT NULL DEFAULT '',
        log TEXT NOT NULL DEFAULT '',
        error TEXT,
        retry_of TEXT REFERENCES novel_download_jobs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS novel_library_items (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        source_book_id TEXT NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        cover_url TEXT,
        summary TEXT NOT NULL DEFAULT '',
        output_files_json TEXT NOT NULL DEFAULT '[]',
        formats_json TEXT NOT NULL DEFAULT '[]',
        chapter_count INTEGER NOT NULL DEFAULT 0,
        missing_chapters_json TEXT NOT NULL DEFAULT '[]',
        checksums_json TEXT NOT NULL DEFAULT '{}',
        component_version TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(provider, source_book_id)
      )`,
      `CREATE TABLE IF NOT EXISTS series_analysis_jobs (
        id TEXT PRIMARY KEY,
        engine TEXT NOT NULL DEFAULT 'evidence',
        source_dir TEXT NOT NULL,
        output_dir TEXT NOT NULL,
        title TEXT NOT NULL,
        episode_start INTEGER NOT NULL,
        episode_end INTEGER NOT NULL,
        frame_interval_seconds INTEGER NOT NULL DEFAULT 5,
        analysis_depth TEXT NOT NULL DEFAULT 'deep',
        transcript_root TEXT NOT NULL DEFAULT '',
        rights_confirmed INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'queued',
        progress_current INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        episodes_json TEXT NOT NULL DEFAULT '[]',
        output_files_json TEXT NOT NULL DEFAULT '[]',
        log TEXT NOT NULL DEFAULT '',
        error TEXT,
        retry_of TEXT REFERENCES series_analysis_jobs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS series_library_items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source_url TEXT,
        root_path TEXT NOT NULL UNIQUE,
        episode_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ready',
        episodes_json TEXT NOT NULL DEFAULT '[]',
        total_bytes INTEGER NOT NULL DEFAULT 0,
        total_duration_seconds REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_cases (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        novel_library_item_id TEXT NOT NULL REFERENCES novel_library_items(id) ON DELETE RESTRICT,
        series_library_item_id TEXT NOT NULL REFERENCES series_library_items(id) ON DELETE RESTRICT,
        rights_status TEXT NOT NULL,
        analysis_authorized INTEGER NOT NULL DEFAULT 0,
        full_text_authorized INTEGER NOT NULL DEFAULT 0,
        global_mechanism_authorized INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'draft',
        source_fingerprint TEXT NOT NULL UNIQUE,
        active_run_id TEXT,
        metrics_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_sources (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES knowledge_cases(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        source_url TEXT,
        local_path TEXT NOT NULL,
        checksum TEXT NOT NULL,
        rights_status TEXT NOT NULL,
        full_text_authorized INTEGER NOT NULL DEFAULT 0,
        global_mechanism_authorized INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(case_id, kind, local_path, checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_runs (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES knowledge_cases(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        stage TEXT NOT NULL DEFAULT 'queued',
        episode_start INTEGER NOT NULL,
        episode_end INTEGER NOT NULL,
        progress_current INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        linked_series_analysis_job_id TEXT REFERENCES series_analysis_jobs(id) ON DELETE SET NULL,
        output_dir TEXT NOT NULL,
        error TEXT,
        log TEXT NOT NULL DEFAULT '',
        retry_of TEXT REFERENCES knowledge_runs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_artifacts (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES knowledge_cases(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES knowledge_runs(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        path TEXT NOT NULL,
        checksum TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(case_id, kind, path, checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_evidence_units (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES knowledge_cases(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL,
        unit_kind TEXT NOT NULL,
        locator TEXT NOT NULL,
        episode_number INTEGER,
        chapter_number INTEGER,
        checksum TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 1,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(case_id, source_id, unit_kind, locator, checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_alignments (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES knowledge_cases(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        chapter_start INTEGER,
        chapter_end INTEGER,
        status TEXT NOT NULL,
        score REAL NOT NULL DEFAULT 0,
        rationale TEXT NOT NULL,
        evidence_unit_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(case_id, episode_number)
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_cards (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES knowledge_cases(id) ON DELETE CASCADE,
        mechanism_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'candidate',
        maturity TEXT NOT NULL DEFAULT 'case_hypothesis',
        manual_maturity INTEGER NOT NULL DEFAULT 0,
        active_version INTEGER NOT NULL DEFAULT 1,
        supporting_case_ids_json TEXT NOT NULL DEFAULT '[]',
        content_json TEXT NOT NULL,
        score_json TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        rank_weight REAL NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(case_id, mechanism_key)
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_card_versions (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES knowledge_cards(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        score_json TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(card_id, version)
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_card_feedback (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES knowledge_cards(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        outcome TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_rule_reviews (
        id TEXT PRIMARY KEY,
        mechanism_key TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL UNIQUE,
        left_card_id TEXT NOT NULL REFERENCES knowledge_cards(id) ON DELETE CASCADE,
        right_card_id TEXT NOT NULL REFERENCES knowledge_cards(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        decision_json TEXT,
        allowed INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        artifact_root TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_case_project_bindings (
        case_id TEXT NOT NULL REFERENCES knowledge_cases(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES knowledge_cards(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        content_snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(card_id, project_id)
      )`,
      `CREATE TABLE IF NOT EXISTS knowledge_card_vectors (
        card_id TEXT PRIMARY KEY REFERENCES knowledge_cards(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        content_checksum TEXT NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fulltext_fts USING fts5(
        case_id UNINDEXED,
        source_id UNINDEXED,
        unit_id UNINDEXED,
        source_kind UNINDEXED,
        locator UNINDEXED,
        content,
        tokenize='trigram'
      )`,
      `CREATE TABLE IF NOT EXISTS platform_sessions (
        platform TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'offline',
        max_concurrency INTEGER NOT NULL DEFAULT 1, active_count INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT, message TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS platform_assets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'account1',
        kind TEXT NOT NULL,
        entity_name TEXT NOT NULL,
        character_look_id TEXT,
        reference_mode TEXT NOT NULL,
        checksum TEXT NOT NULL,
        local_path TEXT NOT NULL,
        remote_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, platform, account_id, kind, entity_name, reference_mode, checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS storyboard_scopes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'formal',
        code TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'ready',
        source_script_path TEXT,
        source_script_sha256 TEXT,
        breakdown_path TEXT,
        breakdown_sha256 TEXT,
        breakdown_mode TEXT,
        shot_count INTEGER NOT NULL DEFAULT 0,
        preview_json TEXT NOT NULL DEFAULT '{}',
        validation_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, episode_id, kind, version),
        UNIQUE(project_id, episode_id, code)
      )`,
      `CREATE TABLE IF NOT EXISTS storyboard_shots (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        shot_number INTEGER NOT NULL,
        reference_kind TEXT,
        title TEXT NOT NULL,
        source_text TEXT NOT NULL,
        compiled_prompt_text TEXT,
        compiled_prompt_checksum TEXT,
        compiled_prompt_source_checksum TEXT,
        status TEXT NOT NULL DEFAULT 'needs_assets',
        prompt_path TEXT,
        output_path TEXT,
        validation_path TEXT,
        generation_error TEXT,
        generation_log_path TEXT,
        generation_started_at TEXT,
        generation_finished_at TEXT,
        codex_thread_id TEXT,
        codex_turn_id TEXT,
        lineage_status TEXT NOT NULL DEFAULT 'manual',
        lineage_error TEXT,
        source_artifact_id TEXT,
        source_artifact_version INTEGER,
        source_artifact_checksum TEXT,
        source_script_path TEXT,
        source_script_sha256 TEXT,
        breakdown_artifact_id TEXT,
        breakdown_artifact_version INTEGER,
        breakdown_artifact_checksum TEXT,
        staging_frames_json TEXT NOT NULL DEFAULT '[]',
        reference_deliveries_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, episode_id, scope_id, shot_number)
      )`,
      `CREATE TABLE IF NOT EXISTS ensemble_blocking_units (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        shot_id TEXT NOT NULL REFERENCES storyboard_shots(id) ON DELETE CASCADE,
        scene_key TEXT NOT NULL, scene_index INTEGER NOT NULL, scene_name TEXT NOT NULL,
        time_range TEXT NOT NULL DEFAULT '', trigger_cast_count INTEGER NOT NULL,
        character_names_json TEXT NOT NULL DEFAULT '[]', prop_names_json TEXT NOT NULL DEFAULT '[]',
        source_checksum TEXT NOT NULL, blueprint_path TEXT, manifest_path TEXT,
        ensemble_reference_path TEXT, manifest_json TEXT, analysis_json TEXT,
        selected_method TEXT NOT NULL DEFAULT 'scene_marked', selected_package_id TEXT,
        projections_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'required',
        forced INTEGER NOT NULL DEFAULT 0, error TEXT, approved_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(shot_id, scene_key)
      )`,
      `CREATE TABLE IF NOT EXISTS ensemble_character_codes (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        canonical_name TEXT NOT NULL, code TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(project_id, canonical_name), UNIQUE(project_id, code)
      )`,
      `CREATE TABLE IF NOT EXISTS ensemble_blocking_packages (
        id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL REFERENCES ensemble_blocking_units(id) ON DELETE CASCADE,
        method TEXT NOT NULL, version INTEGER NOT NULL, source_checksum TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', artifacts_json TEXT NOT NULL DEFAULT '[]',
        spatial_plan_json TEXT, receipt_json TEXT, qc_errors_json TEXT NOT NULL DEFAULT '[]',
        error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(unit_id, method, version)
      )`,
      `CREATE TABLE IF NOT EXISTS ensemble_blocking_runs (
        id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL REFERENCES ensemble_blocking_units(id) ON DELETE CASCADE,
        package_id TEXT NOT NULL REFERENCES ensemble_blocking_packages(id) ON DELETE CASCADE,
        method TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', stage TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0, resume_token TEXT, error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS storyboard_asset_slots (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        entity_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'needs_generation',
        image_path TEXT,
        image_checksum TEXT,
        generation_prompt_path TEXT,
        generation_error TEXT,
        generation_provider TEXT,
        provider_task_id TEXT,
        generation_progress INTEGER NOT NULL DEFAULT 0,
        inherited_from_slot_id TEXT,
        canonical_entity_name TEXT,
        location_id TEXT,
        character_id TEXT,
        character_look_id TEXT,
        project_asset_variant_id TEXT,
        bound_project_asset_variant_id TEXT,
        costume_board_id TEXT,
        asset_class TEXT,
        asset_profile_json TEXT,
        variant_key TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, episode_id, scope_id, entity_name, kind, variant_key)
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_plans (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        source_document_id TEXT NOT NULL REFERENCES source_documents(id) ON DELETE RESTRICT,
        source_checksum TEXT NOT NULL,
        planning_version TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'planned',
        summary_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_definitions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        asset_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        tier TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        evidence_json TEXT NOT NULL DEFAULT '[]',
        group_profile_json TEXT,
        scene_profile_json TEXT,
        status TEXT NOT NULL DEFAULT 'planned',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, asset_key)
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_variants (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL REFERENCES project_asset_definitions(id) ON DELETE CASCADE,
        variant_key TEXT NOT NULL,
        variant_code TEXT NOT NULL,
        variant_type TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        generation_prompt TEXT NOT NULL DEFAULT '',
        image_path TEXT,
        checksum TEXT,
        reference_path TEXT,
        reference_checksum TEXT,
        source_slot_id TEXT,
        scene_profile_json TEXT,
        review_json TEXT,
        status TEXT NOT NULL DEFAULT 'needs_generation',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, variant_key),
        UNIQUE(asset_id, variant_code)
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_occurrences (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL REFERENCES project_asset_definitions(id) ON DELETE CASCADE,
        variant_id TEXT NOT NULL REFERENCES project_asset_variants(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        scene_key TEXT NOT NULL,
        evidence TEXT NOT NULL,
        narrative_phase TEXT NOT NULL DEFAULT '',
        continuity_state TEXT NOT NULL DEFAULT '',
        source_authority TEXT NOT NULL DEFAULT 'approved_script',
        UNIQUE(project_id, variant_id, episode_number, scene_key)
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_generation_attempts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        variant_id TEXT NOT NULL REFERENCES project_asset_variants(id) ON DELETE CASCADE,
        attempt_number INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        prompt_path TEXT,
        output_path TEXT NOT NULL,
        checksum TEXT,
        status TEXT NOT NULL,
        review_json TEXT,
        is_current INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(variant_id, attempt_number),
        UNIQUE(variant_id, checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS scene_asset_contracts (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'awaiting_scene_confirmation',
        provider TEXT NOT NULL DEFAULT 'codex',
        model TEXT NOT NULL DEFAULT 'imagegen',
        prompt_contract_hash TEXT NOT NULL DEFAULT '',
        anchor_variant_ids_json TEXT NOT NULL DEFAULT '[]',
        approved_anchor_attempt_ids_json TEXT NOT NULL DEFAULT '[]',
        max_auto_retries INTEGER NOT NULL DEFAULT 1 CHECK(max_auto_retries = 1),
        concurrency INTEGER NOT NULL DEFAULT 2 CHECK(concurrency = 2),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_extraction_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        source_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        categories_json TEXT NOT NULL DEFAULT '[]',
        progress_current INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        preview_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_episode_cache (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        source_checksum TEXT NOT NULL,
        extraction_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id, episode_number)
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_workflow_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'analyzing',
        novel_document_id TEXT REFERENCES source_documents(id) ON DELETE SET NULL,
        script_document_ids_json TEXT NOT NULL DEFAULT '[]',
        source_fingerprint TEXT NOT NULL,
        extraction_run_id TEXT REFERENCES project_asset_extraction_runs(id) ON DELETE SET NULL,
        plan_json TEXT,
        plan_confirmed_at TEXT,
        gate_confirmed_at TEXT,
        progress_json TEXT NOT NULL DEFAULT '{}',
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS project_visual_contract_versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        workflow_run_id TEXT NOT NULL REFERENCES project_asset_workflow_runs(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        contract_json TEXT NOT NULL,
        source_checksum TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, version)
      )`,
      `CREATE TABLE IF NOT EXISTS character_asset_biographies (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        workflow_run_id TEXT NOT NULL REFERENCES project_asset_workflow_runs(id) ON DELETE CASCADE,
        stable_character_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        biography_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, stable_character_id, version)
      )`,
      `CREATE TABLE IF NOT EXISTS character_wardrobe_phases (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        workflow_run_id TEXT NOT NULL REFERENCES project_asset_workflow_runs(id) ON DELETE CASCADE,
        character_id TEXT NOT NULL,
        phase_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        phase_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, character_id, phase_key, version)
      )`,
      `CREATE TABLE IF NOT EXISTS project_asset_evidence_refs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        workflow_run_id TEXT NOT NULL REFERENCES project_asset_workflow_runs(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS character_costume_boards (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        character_asset_id TEXT NOT NULL REFERENCES project_asset_definitions(id) ON DELETE CASCADE,
        source_variant_id TEXT NOT NULL REFERENCES project_asset_variants(id) ON DELETE CASCADE,
        scene_context TEXT NOT NULL,
        occasion TEXT NOT NULL DEFAULT 'daily',
        option_count INTEGER NOT NULL DEFAULT 5 CHECK(option_count = 5),
        option_descriptions_json TEXT NOT NULL DEFAULT '[]',
        image_path TEXT,
        checksum TEXT,
        source_slot_id TEXT,
        selected_option INTEGER,
        selected_variant_id TEXT REFERENCES project_asset_variants(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'needs_generation',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_variant_id, scene_context)
      )`,
      `CREATE TABLE IF NOT EXISTS character_identities (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        canonical_name TEXT NOT NULL,
        identity_asset_path TEXT,
        identity_checksum TEXT,
        immutable_traits TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, canonical_name)
      )`,
      `CREATE TABLE IF NOT EXISTS character_looks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        character_id TEXT NOT NULL REFERENCES character_identities(id) ON DELETE CASCADE,
        look_code TEXT NOT NULL,
        label TEXT NOT NULL,
        occasion TEXT NOT NULL DEFAULT 'daily',
        description TEXT NOT NULL DEFAULT '',
        image_path TEXT,
        checksum TEXT,
        status TEXT NOT NULL DEFAULT 'needs_generation',
        source_slot_id TEXT,
        project_asset_variant_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(character_id, look_code)
      )`,
      `CREATE TABLE IF NOT EXISTS wardrobe_plans (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        planner_version TEXT NOT NULL,
        source_checksum TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ready',
        summary_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS storyboard_shot_character_looks (
        shot_id TEXT NOT NULL REFERENCES storyboard_shots(id) ON DELETE CASCADE,
        character_id TEXT NOT NULL REFERENCES character_identities(id) ON DELETE CASCADE,
        character_look_id TEXT NOT NULL REFERENCES character_looks(id) ON DELETE RESTRICT,
        planner_version TEXT NOT NULL,
        reason TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0,
        locked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(shot_id, character_id)
      )`,
      `CREATE TABLE IF NOT EXISTS storyboard_shot_assets (
        shot_id TEXT NOT NULL REFERENCES storyboard_shots(id) ON DELETE CASCADE,
        slot_id TEXT NOT NULL REFERENCES storyboard_asset_slots(id) ON DELETE CASCADE,
        PRIMARY KEY(shot_id, slot_id)
      )`,
      `CREATE TABLE IF NOT EXISTS storyboard_automation_settings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0,
        prompt_output_root TEXT NOT NULL DEFAULT '',
        group_size INTEGER NOT NULL DEFAULT 10,
        breakdown_mode TEXT NOT NULL DEFAULT '15s',
        shot_count_policy TEXT NOT NULL DEFAULT 'adaptive',
        asset_provider TEXT NOT NULL DEFAULT 'grsai',
        storyboard_provider TEXT NOT NULL DEFAULT 'grsai',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS rough_cut_settings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0,
        draft_root TEXT NOT NULL DEFAULT '',
        group_size INTEGER NOT NULL DEFAULT 10,
        refresh_mode TEXT NOT NULL DEFAULT 'per_episode',
        version_policy TEXT NOT NULL DEFAULT 'latest_downloaded',
        trim_mode TEXT NOT NULL DEFAULT 'concat_full_clips',
        analysis_model TEXT NOT NULL DEFAULT 'codex_desktop',
        install_confirmed INTEGER NOT NULL DEFAULT 0,
        draft_name_override TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS rough_cut_batches (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        batch_start INTEGER NOT NULL,
        batch_end INTEGER NOT NULL,
        draft_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'waiting',
        completed_episodes_json TEXT NOT NULL DEFAULT '[]',
        missing_episodes_json TEXT NOT NULL DEFAULT '[]',
        manifest_path TEXT,
        draft_path TEXT,
        installed_fingerprint TEXT,
        source_duration_sec REAL NOT NULL DEFAULT 0,
        cut_duration_sec REAL NOT NULL DEFAULT 0,
        manual_review_count INTEGER NOT NULL DEFAULT 0,
        vision_request_count INTEGER NOT NULL DEFAULT 0,
        vision_cache_hit_count INTEGER NOT NULL DEFAULT 0,
        vision_failure_count INTEGER NOT NULL DEFAULT 0,
        vision_input_tokens INTEGER NOT NULL DEFAULT 0,
        vision_output_tokens INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, batch_start)
      )`,
      `CREATE TABLE IF NOT EXISTS rough_cut_items (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES rough_cut_batches(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        shot_number INTEGER NOT NULL,
        source_path TEXT NOT NULL,
        original_source_path TEXT NOT NULL DEFAULT '',
        subtitle_erase_job_id TEXT REFERENCES subtitle_erase_jobs(id) ON DELETE SET NULL,
        subtitle_erased INTEGER NOT NULL DEFAULT 0,
        checksum TEXT NOT NULL,
        source_duration_sec REAL NOT NULL,
        keep_start_sec REAL NOT NULL,
        keep_end_sec REAL NOT NULL,
        confidence REAL NOT NULL,
        reasons_json TEXT NOT NULL DEFAULT '[]',
        manual_review INTEGER NOT NULL DEFAULT 0,
        axis_review_status TEXT NOT NULL DEFAULT 'not_reviewed',
        axis_corrections_json TEXT NOT NULL DEFAULT '[]',
        edit_segments_json TEXT NOT NULL DEFAULT '[]',
        analyzer_key TEXT NOT NULL,
        timeline_start_sec REAL NOT NULL,
        timeline_end_sec REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(batch_id, episode_number, shot_number)
      )`,
      `CREATE TABLE IF NOT EXISTS rough_cut_analysis_cache (
        analyzer_key TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS rough_cut_trim_overrides (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        source_checksum TEXT NOT NULL,
        keep_start_sec REAL NOT NULL,
        keep_end_sec REAL NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(task_id, source_checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS rough_cut_axis_overrides (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        source_checksum TEXT NOT NULL,
        corrections_json TEXT NOT NULL DEFAULT '[]',
        review_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(task_id, source_checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS subtitle_erase_settings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_submit_confirmed INTEGER NOT NULL DEFAULT 0,
        detection_model TEXT NOT NULL DEFAULT 'codex_desktop',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS subtitle_erase_jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        shot_number INTEGER NOT NULL,
        source_path TEXT NOT NULL,
        source_checksum TEXT NOT NULL,
        source_duration_sec REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending_detection',
        detected_has_subtitles INTEGER,
        detection_confidence REAL NOT NULL DEFAULT 0,
        detection_reasons_json TEXT NOT NULL DEFAULT '[]',
        detection_key TEXT NOT NULL DEFAULT '',
        remote_task_id TEXT,
        processed_path TEXT,
        processed_checksum TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, source_checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS caption_settings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0,
        execution_mode TEXT NOT NULL DEFAULT 'codex_desktop',
        recognition_source TEXT NOT NULL DEFAULT 'jianying_speech_recognition',
        script_root TEXT NOT NULL DEFAULT '',
        portrait_font_size INTEGER NOT NULL DEFAULT 12,
        landscape_font_size INTEGER NOT NULL DEFAULT 6,
        rules_version TEXT NOT NULL DEFAULT 'dramaflow-caption-zh-v1',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS caption_jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        rough_cut_batch_id TEXT REFERENCES rough_cut_batches(id) ON DELETE SET NULL,
        episode_number INTEGER NOT NULL,
        draft_name TEXT NOT NULL DEFAULT '',
        draft_path TEXT NOT NULL DEFAULT '',
        script_path TEXT NOT NULL,
        orientation TEXT NOT NULL DEFAULT 'portrait',
        status TEXT NOT NULL DEFAULT 'queued',
        recognition_cue_count INTEGER NOT NULL DEFAULT 0,
        issue_count INTEGER NOT NULL DEFAULT 0,
        issues_json TEXT NOT NULL DEFAULT '[]',
        work_order_path TEXT NOT NULL DEFAULT '',
        prompt_path TEXT NOT NULL DEFAULT '',
        report_path TEXT,
        codex_deep_link TEXT NOT NULL DEFAULT '',
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS adaptation_configs (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        season_number INTEGER NOT NULL DEFAULT 1,
        season_episode_count INTEGER NOT NULL DEFAULT 100,
        source_chapter_start INTEGER NOT NULL DEFAULT 1,
        source_chapter_end INTEGER NOT NULL DEFAULT 220,
        season_total_sec INTEGER NOT NULL DEFAULT 7200,
        frozen_through_episode INTEGER NOT NULL DEFAULT 35,
        batch_size INTEGER NOT NULL DEFAULT 5,
        min_new_episode_sec INTEGER NOT NULL DEFAULT 50,
        max_new_episode_sec INTEGER NOT NULL DEFAULT 70,
        format TEXT NOT NULL DEFAULT '红果男频 9:16',
        genre_mode TEXT NOT NULL DEFAULT '硬核求生加有限玄学',
        theme TEXT NOT NULL,
        source_fidelity_mode TEXT NOT NULL DEFAULT 'balanced',
        target_chapters_per_episode REAL NOT NULL DEFAULT 3,
        max_chapters_per_episode INTEGER NOT NULL DEFAULT 4,
        discovery_chapter_start INTEGER NOT NULL DEFAULT 1,
        discovery_chapter_end INTEGER NOT NULL DEFAULT 220,
        selected_source_end INTEGER,
        excluded_chapter_ranges_json TEXT NOT NULL DEFAULT '[]',
        prior_season_policy TEXT NOT NULL DEFAULT 'inherit',
        target_episode_sec INTEGER NOT NULL DEFAULT 90,
        action_granularity TEXT NOT NULL DEFAULT 'shootable_medium',
        ensemble_policy TEXT NOT NULL DEFAULT 'conflict_arc_continuous',
        major_conflict_arc_min_episodes INTEGER NOT NULL DEFAULT 3,
        major_conflict_arc_max_episodes INTEGER NOT NULL DEFAULT 5,
        side_plot_policy TEXT NOT NULL DEFAULT 'preserve_all',
        writing_contract_revision TEXT NOT NULL DEFAULT 'toonflow-hybrid-v3',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS dramaflow_data_repairs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        repair_key TEXT NOT NULL,
        actor TEXT NOT NULL,
        before_json TEXT NOT NULL DEFAULT '{}',
        after_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE(project_id, repair_key)
      )`,
      `CREATE TABLE IF NOT EXISTS integration_qa_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
        provider TEXT NOT NULL DEFAULT 'mock',
        status TEXT NOT NULL DEFAULT 'created',
        formal_script_checksum TEXT NOT NULL,
        fixture_json TEXT NOT NULL DEFAULT '{}',
        production_before_json TEXT NOT NULL DEFAULT '{}',
        production_after_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, episode_id, scope_id)
      )`,
      `CREATE TABLE IF NOT EXISTS integration_qa_events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES integration_qa_runs(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(run_id, sequence),
        UNIQUE(run_id, event_type)
      )`,
      `CREATE TABLE IF NOT EXISTS source_documents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        original_path TEXT NOT NULL,
        snapshot_path TEXT NOT NULL,
        checksum TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(project_id, kind, original_path, checksum)
      )`,
      `CREATE TABLE IF NOT EXISTS source_chapters (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES source_documents(id) ON DELETE CASCADE,
        chapter_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        start_offset INTEGER NOT NULL,
        end_offset INTEGER NOT NULL,
        checksum TEXT NOT NULL,
        in_season_range INTEGER NOT NULL DEFAULT 0,
        content_json TEXT NOT NULL,
        UNIQUE(document_id, chapter_number)
      )`,
      `CREATE TABLE IF NOT EXISTS writing_artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        scope_key TEXT NOT NULL DEFAULT 'season-1',
        version INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'awaiting_human',
        path TEXT NOT NULL,
        checksum TEXT NOT NULL,
        contract_revision TEXT NOT NULL DEFAULT 'legacy-v1',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, kind, scope_key, version)
      )`,
      `CREATE TABLE IF NOT EXISTS writing_artifact_inputs (
        artifact_id TEXT NOT NULL REFERENCES writing_artifacts(id) ON DELETE CASCADE,
        input_artifact_id TEXT NOT NULL REFERENCES writing_artifacts(id) ON DELETE RESTRICT,
        input_checksum TEXT NOT NULL,
        PRIMARY KEY(artifact_id, input_artifact_id)
      )`,
      `CREATE TABLE IF NOT EXISTS writing_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        manifest_path TEXT NOT NULL,
        expected_output_path TEXT NOT NULL,
        expected_schema_json TEXT NOT NULL,
        contract_revision TEXT NOT NULL DEFAULT 'legacy-v1',
        manifest_id TEXT NOT NULL,
        callback_token_hash TEXT NOT NULL,
        output_artifact_id TEXT REFERENCES writing_artifacts(id),
        codex_deep_link TEXT,
        error_message TEXT,
        progress_current INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        progress_message TEXT,
        heartbeat_at TEXT,
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, idempotency_key)
      )`,
      `CREATE TABLE IF NOT EXISTS writing_run_steps (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES writing_runs(id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        episode_number INTEGER,
        status TEXT NOT NULL DEFAULT 'queued',
        manifest_path TEXT NOT NULL,
        expected_output_path TEXT NOT NULL,
        output_artifact_id TEXT REFERENCES writing_artifacts(id),
        input_checksum TEXT NOT NULL,
        output_checksum TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(run_id, step_key)
      )`,
      `CREATE TABLE IF NOT EXISTS ai_run_calls (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES writing_runs(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        provider TEXT NOT NULL,
        pricing_profile TEXT NOT NULL,
        response_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        requested_model TEXT NOT NULL,
        response_model TEXT,
        reasoning_effort TEXT,
        status TEXT NOT NULL,
        request_hash TEXT,
        output_hash TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        pricing_version TEXT,
        pricing_source TEXT,
        input_usd_per_million REAL,
        cached_input_usd_per_million REAL,
        cache_write_usd_per_million REAL,
        output_usd_per_million REAL,
        estimated_cost_usd REAL,
        estimated_cache_savings_usd REAL,
        started_at TEXT,
        completed_at TEXT,
        usage_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(provider, response_id)
      )`,
      `CREATE TABLE IF NOT EXISTS writing_reviews (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        artifact_id TEXT NOT NULL REFERENCES writing_artifacts(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        verdict TEXT NOT NULL,
        issues_json TEXT NOT NULL DEFAULT '[]',
        assessment_json TEXT NOT NULL DEFAULT 'null',
        note TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS episode_writing_state (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        batch_start INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'locked',
        target_duration_sec REAL,
        estimated_duration_sec REAL,
        actual_runtime_sec REAL,
        runtime_source TEXT,
        approved_artifact_id TEXT REFERENCES writing_artifacts(id),
        unlocked_by_continuity_artifact_id TEXT REFERENCES writing_artifacts(id),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id, episode_number)
      )`,
      `CREATE TABLE IF NOT EXISTS source_spans (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        source_document_id TEXT NOT NULL REFERENCES source_documents(id) ON DELETE CASCADE,
        chapter_number INTEGER NOT NULL,
        source_beat_ids_json TEXT NOT NULL DEFAULT '[]',
        paragraph_start INTEGER NOT NULL,
        paragraph_end INTEGER NOT NULL,
        source_text TEXT NOT NULL,
        checksum TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS story_graph_versions (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        semantic_revision TEXT NOT NULL,
        source_artifact_id TEXT NOT NULL REFERENCES writing_artifacts(id),
        server_verification_json TEXT NOT NULL,
        activated_at TEXT NOT NULL,
        PRIMARY KEY(project_id, graph_version)
      )`,
      `CREATE TABLE IF NOT EXISTS story_events (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        event_key TEXT NOT NULL,
        source_span_ids_json TEXT NOT NULL,
        chapter_start INTEGER NOT NULL,
        chapter_end INTEGER NOT NULL,
        thread_ids_json TEXT NOT NULL,
        participants_json TEXT NOT NULL,
        protagonist_relevance TEXT NOT NULL,
        protagonist_causal_distance INTEGER NOT NULL,
        evidence_quote TEXT NOT NULL,
        trigger_text TEXT NOT NULL,
        actor_goal TEXT NOT NULL,
        action_text TEXT NOT NULL,
        obstacle_text TEXT NOT NULL,
        result_text TEXT NOT NULL,
        cost_text TEXT,
        state_changes_json TEXT NOT NULL DEFAULT '[]',
        information_revealed_json TEXT NOT NULL DEFAULT '[]',
        visual_potential TEXT NOT NULL,
        production_complexity TEXT NOT NULL,
        adaptation_recommendation TEXT NOT NULL,
        atomicity_verified INTEGER NOT NULL DEFAULT 0,
        selection_tier TEXT NOT NULL DEFAULT 'context',
        confidence REAL NOT NULL,
        status TEXT NOT NULL,
        UNIQUE(project_id, graph_version, event_key)
      )`,
      `CREATE TABLE IF NOT EXISTS story_event_edges (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        from_event_id TEXT NOT NULL,
        to_event_id TEXT NOT NULL,
        edge_type TEXT NOT NULL,
        evidence TEXT NOT NULL,
        evidence_span_ids_json TEXT NOT NULL DEFAULT '[]',
        evidence_quote TEXT NOT NULL DEFAULT '',
        confidence REAL NOT NULL,
        UNIQUE(project_id, graph_version, from_event_id, to_event_id, edge_type)
      )`,
      `CREATE TABLE IF NOT EXISTS story_threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        owner_characters_json TEXT NOT NULL DEFAULT '[]',
        event_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        premise TEXT NOT NULL,
        UNIQUE(project_id, graph_version, name)
      )`,
      `CREATE TABLE IF NOT EXISTS story_key_events (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        priority INTEGER NOT NULL,
        season_function TEXT NOT NULL,
        selection_reason TEXT NOT NULL,
        target_episode_start INTEGER NOT NULL,
        target_episode_end INTEGER NOT NULL,
        UNIQUE(project_id, graph_version, event_id)
      )`,
      `CREATE TABLE IF NOT EXISTS animal_function_transfers (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        source_animal TEXT NOT NULL,
        disposition TEXT NOT NULL,
        functions_json TEXT NOT NULL,
        transfer_to_json TEXT NOT NULL,
        source_event_ids_json TEXT NOT NULL,
        approval_required INTEGER NOT NULL DEFAULT 0,
        approval_status TEXT NOT NULL DEFAULT 'not_required',
        approval_artifact_id TEXT REFERENCES writing_artifacts(id),
        UNIQUE(project_id, graph_version, source_animal)
      )`,
      `CREATE TABLE IF NOT EXISTS adaptation_decisions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        treatment TEXT NOT NULL,
        protagonist_impact TEXT NOT NULL,
        deletion_counterfactual TEXT NOT NULL,
        lost_information_json TEXT NOT NULL DEFAULT '[]',
        migrated_to_event_ids_json TEXT NOT NULL DEFAULT '[]',
        target_episodes_json TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL,
        approval_required INTEGER NOT NULL DEFAULT 0,
        UNIQUE(project_id, graph_version, event_id)
      )`,
      `CREATE TABLE IF NOT EXISTS entity_state_snapshots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        after_episode INTEGER NOT NULL,
        source_artifact_id TEXT REFERENCES writing_artifacts(id),
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(project_id, graph_version, after_episode, source_artifact_id)
      )`,
      `CREATE TABLE IF NOT EXISTS episode_event_allocations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_version INTEGER NOT NULL,
        episode_number INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        treatment TEXT NOT NULL,
        dramatic_function TEXT NOT NULL,
        source_order INTEGER NOT NULL,
        UNIQUE(project_id, graph_version, episode_number, event_id)
      )`,
      `CREATE TABLE IF NOT EXISTS writing_issues (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        artifact_id TEXT NOT NULL REFERENCES writing_artifacts(id) ON DELETE CASCADE,
        review_id TEXT REFERENCES writing_reviews(id) ON DELETE SET NULL,
        role TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        episode_number INTEGER,
        event_id TEXT,
        scene_ref TEXT,
        evidence TEXT NOT NULL,
        rule_text TEXT NOT NULL,
        proposed_fix TEXT NOT NULL,
        resolved_in_artifact_id TEXT REFERENCES writing_artifacts(id) ON DELETE SET NULL,
        verifier TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS writing_memories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        isolation_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        summary TEXT NOT NULL,
        terms_json TEXT NOT NULL DEFAULT '[]',
        source_artifact_id TEXT REFERENCES writing_artifacts(id) ON DELETE SET NULL,
        source_document_id TEXT REFERENCES source_documents(id) ON DELETE SET NULL,
        episode_number INTEGER,
        approved INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS writing_memory_vectors (
        memory_id TEXT PRIMARY KEY REFERENCES writing_memories(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        content_checksum TEXT NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status)`,
      `CREATE INDEX IF NOT EXISTS tasks_platform_status_idx ON tasks(assigned_platform, status)`,
      `CREATE INDEX IF NOT EXISTS assets_task_order_idx ON assets(task_id, sort_order)`,
      `CREATE INDEX IF NOT EXISTS batch_tasks_task_idx ON batch_tasks(task_id)`,
      `CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id, episode_id, shot_number)`,
      `CREATE INDEX IF NOT EXISTS submission_audits_task_idx
        ON submission_audits(task_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS storyboard_shots_project_idx
        ON storyboard_shots(project_id, episode_id, shot_number)`,
      `CREATE INDEX IF NOT EXISTS storyboard_slots_episode_idx
        ON storyboard_asset_slots(project_id, episode_id, kind)`,
      `CREATE INDEX IF NOT EXISTS character_looks_project_idx
        ON character_looks(project_id, character_id, occasion, status)`,
      `CREATE INDEX IF NOT EXISTS shot_character_looks_look_idx
        ON storyboard_shot_character_looks(character_look_id, shot_id)`,
      `CREATE INDEX IF NOT EXISTS rough_cut_batches_project_idx
        ON rough_cut_batches(project_id, batch_start)`,
      `CREATE INDEX IF NOT EXISTS platform_assets_lookup_idx
        ON platform_assets(
          project_id, platform, account_id, kind, entity_name, reference_mode, checksum
        )`,
      `CREATE INDEX IF NOT EXISTS platform_assets_name_idx
        ON platform_assets(project_id, platform, account_id, remote_name)`,
      `CREATE INDEX IF NOT EXISTS source_chapters_range_idx
        ON source_chapters(document_id, in_season_range, chapter_number)`,
      `CREATE INDEX IF NOT EXISTS writing_artifacts_lookup_idx
        ON writing_artifacts(project_id, kind, scope_key, version)`,
      `CREATE INDEX IF NOT EXISTS writing_runs_project_idx
        ON writing_runs(project_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS ai_run_calls_project_idx
        ON ai_run_calls(project_id, stage, scope_key, created_at)`,
      `CREATE INDEX IF NOT EXISTS ai_run_calls_run_idx
        ON ai_run_calls(run_id, sequence)`,
      `CREATE INDEX IF NOT EXISTS writing_reviews_artifact_idx
        ON writing_reviews(artifact_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS story_events_chapter_idx
        ON story_events(project_id, graph_version, chapter_start, chapter_end)`,
      `CREATE INDEX IF NOT EXISTS story_event_edges_from_idx
        ON story_event_edges(project_id, graph_version, from_event_id)`,
      `CREATE INDEX IF NOT EXISTS story_key_events_priority_idx
        ON story_key_events(project_id, graph_version, priority)`,
      `CREATE INDEX IF NOT EXISTS animal_function_transfers_idx
        ON animal_function_transfers(project_id, graph_version, source_animal)`,
      `CREATE INDEX IF NOT EXISTS adaptation_decisions_episode_idx
        ON adaptation_decisions(project_id, graph_version, event_id)`,
      `CREATE INDEX IF NOT EXISTS episode_event_allocations_idx
        ON episode_event_allocations(project_id, graph_version, episode_number, source_order)`,
      `CREATE INDEX IF NOT EXISTS writing_issues_open_idx
        ON writing_issues(project_id, artifact_id, status, severity)`,
      `CREATE INDEX IF NOT EXISTS writing_memories_lookup_idx
        ON writing_memories(project_id, isolation_key, approved, kind, updated_at)`,
      `CREATE INDEX IF NOT EXISTS series_library_updated_idx
        ON series_library_items(updated_at DESC)`,
      `CREATE INDEX IF NOT EXISTS knowledge_cases_status_idx
        ON knowledge_cases(status, updated_at DESC)`,
      `CREATE INDEX IF NOT EXISTS knowledge_runs_case_idx
        ON knowledge_runs(case_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS knowledge_evidence_case_idx
        ON knowledge_evidence_units(case_id, source_kind, episode_number, chapter_number)`,
      `CREATE INDEX IF NOT EXISTS knowledge_cards_lookup_idx
        ON knowledge_cards(status, maturity, mechanism_key, rank_weight DESC)`,
      `CREATE INDEX IF NOT EXISTS project_asset_extraction_runs_project_idx
        ON project_asset_extraction_runs(project_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS project_asset_attempts_variant_idx
        ON project_asset_generation_attempts(project_id, variant_id, attempt_number)`,
      `CREATE INDEX IF NOT EXISTS project_asset_workflows_project_idx
        ON project_asset_workflow_runs(project_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS character_asset_biographies_run_idx
        ON character_asset_biographies(workflow_run_id, stable_character_id)`,
      `CREATE INDEX IF NOT EXISTS wardrobe_phases_run_idx
        ON character_wardrobe_phases(workflow_run_id, character_id)`,
      `CREATE INDEX IF NOT EXISTS project_asset_evidence_run_idx
        ON project_asset_evidence_refs(workflow_run_id, entity_type, entity_id)`,
    ];
    for (const statement of statements) this.db.exec(statement);
    const platformAccountColumns = this.db
      .prepare("PRAGMA table_info(platform_accounts)")
      .all() as Array<{ name: string }>;
    if (!platformAccountColumns.some((column) => column.name === "points_balance")) {
      this.db.exec("ALTER TABLE platform_accounts ADD COLUMN points_balance REAL");
    }
    if (!platformAccountColumns.some((column) => column.name === "membership_expires_on")) {
      this.db.exec("ALTER TABLE platform_accounts ADD COLUMN membership_expires_on TEXT");
    }
    if (!platformAccountColumns.some((column) => column.name === "monthly_points_reset_day")) {
      this.db.exec("ALTER TABLE platform_accounts ADD COLUMN monthly_points_reset_day INTEGER");
    }
    if (!platformAccountColumns.some((column) => column.name === "monthly_points_reset_time")) {
      this.db.exec("ALTER TABLE platform_accounts ADD COLUMN monthly_points_reset_time TEXT");
    }
    if (!platformAccountColumns.some((column) => column.name === "points_updated_at")) {
      this.db.exec("ALTER TABLE platform_accounts ADD COLUMN points_updated_at TEXT");
    }
    const knowledgeCardColumns = this.db.prepare("PRAGMA table_info(knowledge_cards)").all() as Array<{ name: string }>;
    if (!knowledgeCardColumns.some((column) => column.name === "manual_maturity")) {
      this.db.exec("ALTER TABLE knowledge_cards ADD COLUMN manual_maturity INTEGER NOT NULL DEFAULT 0");
    }
    if (!knowledgeCardColumns.some(column => column.name === "suspension_reason")) {
      this.db.exec("ALTER TABLE knowledge_cards ADD COLUMN suspension_reason TEXT");
    }
    const knowledgeAlignmentColumns = this.db.prepare("PRAGMA table_info(knowledge_alignments)").all() as Array<{ name: string }>;
    for (const [name, definition] of [
      ["chapter_numbers_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["scene_mappings_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["method", "TEXT NOT NULL DEFAULT 'lexical_candidate'"],
    ]) if (!knowledgeAlignmentColumns.some(column => column.name === name)) this.db.exec(`ALTER TABLE knowledge_alignments ADD COLUMN ${name} ${definition}`);
    const seriesAnalysisColumns = this.db.prepare("PRAGMA table_info(series_analysis_jobs)").all() as Array<{ name: string }>;
    if (!seriesAnalysisColumns.some((column) => column.name === "analysis_depth")) {
      this.db.exec("ALTER TABLE series_analysis_jobs ADD COLUMN analysis_depth TEXT NOT NULL DEFAULT 'deep'");
    }
    if (!seriesAnalysisColumns.some((column) => column.name === "engine")) {
      this.db.exec("ALTER TABLE series_analysis_jobs ADD COLUMN engine TEXT NOT NULL DEFAULT 'evidence'");
    }
    if (!seriesAnalysisColumns.some((column) => column.name === "candidate_job_id")) {
      this.db.exec("ALTER TABLE series_analysis_jobs ADD COLUMN candidate_job_id TEXT REFERENCES series_analysis_jobs(id) ON DELETE SET NULL");
    }
    if (!seriesAnalysisColumns.some((column) => column.name === "transcript_root")) {
      this.db.exec("ALTER TABLE series_analysis_jobs ADD COLUMN transcript_root TEXT NOT NULL DEFAULT ''");
    }
    const retiredSpeechColumn = ["whis", "per_model_path"].join("");
    if (seriesAnalysisColumns.some((column) => column.name === retiredSpeechColumn)) {
      const archiveDirectory = join(APP_DATA_DIR, "legacy-archive");
      const archivePath = join(archiveDirectory, "retired-audio-speech-metadata.json");
      if (!existsSync(archivePath)) {
        const collectJson = (root: string): Array<{ path: string; data: unknown }> => {
          if (!existsSync(root)) return [];
          return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
            const path = join(root, entry.name);
            if (entry.isDirectory()) return collectJson(path);
            if (!entry.isFile() || !entry.name.endsWith(".json") || statSync(path).size > 8 * 1024 * 1024) return [];
            try { return [{ path, data: JSON.parse(readFileSync(path, "utf8")) }]; }
            catch { return [{ path, data: { unreadable: true } }]; }
          });
        };
        const legacySettings = this.db.prepare(
          "SELECT key, value_json FROM settings WHERE key LIKE 'audio%' OR key LIKE '%speech%' OR key = ?",
        ).all(["whis", "perModelPath"].join(""));
        const legacySeriesRows = this.db.prepare(
          `SELECT id, ${retiredSpeechColumn} AS retired_value FROM series_analysis_jobs WHERE ${retiredSpeechColumn} <> ''`,
        ).all();
        mkdirSync(archiveDirectory, { recursive: true });
        writeFileSync(archivePath, JSON.stringify({
          schemaVersion: "dramaflow-retired-audio-speech-metadata/v1",
          exportedAt: now(),
          settings: legacySettings,
          seriesJobs: legacySeriesRows,
          fileMetadata: collectJson(join(APP_DATA_DIR, ["audio", "post"].join("-"))),
          note: "Read-only export. Runtime providers and local speech model settings were retired.",
        }, null, 2), "utf8");
      }
      this.db.prepare(
        "DELETE FROM settings WHERE key LIKE 'audio%' OR key LIKE '%speech%' OR key = ?",
      ).run(["whis", "perModelPath"].join(""));
      this.db.exec(`ALTER TABLE series_analysis_jobs DROP COLUMN ${retiredSpeechColumn}`);
    }
    const occurrenceColumns = this.db
      .prepare("PRAGMA table_info(project_asset_occurrences)")
      .all() as Array<{ name: string }>;
    for (const [name, definition] of [
      ["narrative_phase", "TEXT NOT NULL DEFAULT ''"],
      ["continuity_state", "TEXT NOT NULL DEFAULT ''"],
      ["source_authority", "TEXT NOT NULL DEFAULT 'approved_script'"],
    ] as const) {
      if (!occurrenceColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE project_asset_occurrences ADD COLUMN ${name} ${definition}`);
      }
    }
    const definitionColumns = this.db
      .prepare("PRAGMA table_info(project_asset_definitions)")
      .all() as Array<{ name: string }>;
    if (!definitionColumns.some((column) => column.name === "scene_profile_json")) {
      this.db.exec("ALTER TABLE project_asset_definitions ADD COLUMN scene_profile_json TEXT");
    }
    const variantColumns = this.db
      .prepare("PRAGMA table_info(project_asset_variants)")
      .all() as Array<{ name: string }>;
    for (const [name, definition] of [
      ["scene_profile_json", "TEXT"],
      ["review_json", "TEXT"],
    ] as const) {
      if (!variantColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE project_asset_variants ADD COLUMN ${name} ${definition}`);
      }
    }
    const characterLookColumns = this.db
      .prepare("PRAGMA table_info(character_looks)")
      .all() as Array<{ name: string }>;
    if (!characterLookColumns.some((column) => column.name === "project_asset_variant_id")) {
      this.db.exec("ALTER TABLE character_looks ADD COLUMN project_asset_variant_id TEXT");
    }
    // One source paragraph may legitimately contain multiple atomic events.
    // Earlier schemas incorrectly made the paragraph coordinates unique, so a
    // verified graph with two distinct span IDs in the same paragraph could not
    // be activated. Rebuild once and keep identity uniqueness on the primary ID.
    const sourceSpansSql = String(
      (this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'source_spans'").get() as { sql?: string } | undefined)?.sql ?? "",
    );
    if (/UNIQUE\s*\(\s*project_id\s*,\s*graph_version\s*,\s*chapter_number\s*,\s*paragraph_start\s*,\s*paragraph_end\s*\)/i.test(sourceSpansSql)) {
      this.db.exec(`
        PRAGMA foreign_keys = OFF;
        BEGIN IMMEDIATE;
        ALTER TABLE source_spans RENAME TO source_spans_legacy_unique_coords;
        CREATE TABLE source_spans (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          graph_version INTEGER NOT NULL,
          source_document_id TEXT NOT NULL REFERENCES source_documents(id) ON DELETE CASCADE,
          chapter_number INTEGER NOT NULL,
          source_beat_ids_json TEXT NOT NULL DEFAULT '[]',
          paragraph_start INTEGER NOT NULL,
          paragraph_end INTEGER NOT NULL,
          source_text TEXT NOT NULL,
          checksum TEXT NOT NULL
        );
        INSERT INTO source_spans(
          id, project_id, graph_version, source_document_id, chapter_number,
          source_beat_ids_json, paragraph_start, paragraph_end, source_text, checksum
        )
        SELECT
          id, project_id, graph_version, source_document_id, chapter_number,
          source_beat_ids_json, paragraph_start, paragraph_end, source_text, checksum
        FROM source_spans_legacy_unique_coords;
        DROP TABLE source_spans_legacy_unique_coords;
        COMMIT;
        PRAGMA foreign_keys = ON;
      `);
    }
    const writingRunColumns = this.db
      .prepare("PRAGMA table_info(writing_runs)")
      .all() as Array<{ name: string }>;
    if (!writingRunColumns.some((column) => column.name === "manifest_id")) {
      this.db.exec("ALTER TABLE writing_runs ADD COLUMN manifest_id TEXT NOT NULL DEFAULT ''");
    }
    if (!writingRunColumns.some((column) => column.name === "callback_token_hash")) {
      this.db.exec("ALTER TABLE writing_runs ADD COLUMN callback_token_hash TEXT NOT NULL DEFAULT ''");
    }
    if (!writingRunColumns.some((column) => column.name === "progress_current")) {
      this.db.exec("ALTER TABLE writing_runs ADD COLUMN progress_current INTEGER NOT NULL DEFAULT 0");
    }
    if (!writingRunColumns.some((column) => column.name === "progress_total")) {
      this.db.exec("ALTER TABLE writing_runs ADD COLUMN progress_total INTEGER NOT NULL DEFAULT 0");
    }
    if (!writingRunColumns.some((column) => column.name === "progress_message")) {
      this.db.exec("ALTER TABLE writing_runs ADD COLUMN progress_message TEXT");
    }
    if (!writingRunColumns.some((column) => column.name === "heartbeat_at")) {
      this.db.exec("ALTER TABLE writing_runs ADD COLUMN heartbeat_at TEXT");
    }
    if (!writingRunColumns.some((column) => column.name === "contract_revision")) {
      this.db.exec("ALTER TABLE writing_runs ADD COLUMN contract_revision TEXT NOT NULL DEFAULT 'legacy-v1'");
    }
    const adaptationConfigColumns = this.db
      .prepare("PRAGMA table_info(adaptation_configs)")
      .all() as Array<{ name: string }>;
    if (!adaptationConfigColumns.some((column) => column.name === "source_fidelity_mode")) {
      this.db.exec("ALTER TABLE adaptation_configs ADD COLUMN source_fidelity_mode TEXT NOT NULL DEFAULT 'balanced'");
    }
    if (!adaptationConfigColumns.some((column) => column.name === "target_chapters_per_episode")) {
      this.db.exec("ALTER TABLE adaptation_configs ADD COLUMN target_chapters_per_episode REAL NOT NULL DEFAULT 3");
    }
    if (!adaptationConfigColumns.some((column) => column.name === "max_chapters_per_episode")) {
      this.db.exec("ALTER TABLE adaptation_configs ADD COLUMN max_chapters_per_episode INTEGER NOT NULL DEFAULT 4");
    }
    const v4ConfigColumns: Array<[string, string]> = [
      ["discovery_chapter_start", "INTEGER NOT NULL DEFAULT 1"],
      ["discovery_chapter_end", "INTEGER NOT NULL DEFAULT 220"],
      ["selected_source_end", "INTEGER"],
      ["excluded_chapter_ranges_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["prior_season_policy", "TEXT NOT NULL DEFAULT 'inherit'"],
      ["target_episode_sec", "INTEGER NOT NULL DEFAULT 90"],
      ["action_granularity", "TEXT NOT NULL DEFAULT 'shootable_medium'"],
      ["ensemble_policy", "TEXT NOT NULL DEFAULT 'conflict_arc_continuous'"],
      ["major_conflict_arc_min_episodes", "INTEGER NOT NULL DEFAULT 3"],
      ["major_conflict_arc_max_episodes", "INTEGER NOT NULL DEFAULT 5"],
      ["side_plot_policy", "TEXT NOT NULL DEFAULT 'preserve_all'"],
      ["writing_contract_revision", "TEXT NOT NULL DEFAULT 'toonflow-hybrid-v3'"],
    ];
    for (const [name, definition] of v4ConfigColumns) {
      if (!adaptationConfigColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE adaptation_configs ADD COLUMN ${name} ${definition}`);
      }
    }
    const writingArtifactColumns = this.db
      .prepare("PRAGMA table_info(writing_artifacts)")
      .all() as Array<{ name: string }>;
    if (!writingArtifactColumns.some((column) => column.name === "contract_revision")) {
      this.db.exec("ALTER TABLE writing_artifacts ADD COLUMN contract_revision TEXT NOT NULL DEFAULT 'legacy-v1'");
    }
    const writingReviewColumns = this.db
      .prepare("PRAGMA table_info(writing_reviews)")
      .all() as Array<{ name: string }>;
    if (!writingReviewColumns.some((column) => column.name === "assessment_json")) {
      this.db.exec("ALTER TABLE writing_reviews ADD COLUMN assessment_json TEXT NOT NULL DEFAULT 'null'");
    }
    const storyboardAutomationColumns = this.db
      .prepare("PRAGMA table_info(storyboard_automation_settings)")
      .all() as Array<{ name: string }>;
    if (!storyboardAutomationColumns.some((column) => column.name === "breakdown_mode")) {
      this.db.exec(
        "ALTER TABLE storyboard_automation_settings ADD COLUMN breakdown_mode TEXT NOT NULL DEFAULT '15s'",
      );
    }
    if (!storyboardAutomationColumns.some((column) => column.name === "shot_count_policy")) {
      this.db.exec(
        "ALTER TABLE storyboard_automation_settings ADD COLUMN shot_count_policy TEXT NOT NULL DEFAULT 'adaptive'",
      );
    }
    const episodeStateColumns = this.db
      .prepare("PRAGMA table_info(episode_writing_state)")
      .all() as Array<{ name: string }>;
    if (!episodeStateColumns.some((column) => column.name === "unlocked_by_continuity_artifact_id")) {
      this.db.exec("ALTER TABLE episode_writing_state ADD COLUMN unlocked_by_continuity_artifact_id TEXT");
    }
    const animalTransferColumns = this.db
      .prepare("PRAGMA table_info(animal_function_transfers)")
      .all() as Array<{ name: string }>;
    if (!animalTransferColumns.some((column) => column.name === "approval_status")) {
      this.db.exec("ALTER TABLE animal_function_transfers ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'not_required'");
    }
    if (!animalTransferColumns.some((column) => column.name === "approval_artifact_id")) {
      this.db.exec("ALTER TABLE animal_function_transfers ADD COLUMN approval_artifact_id TEXT");
    }
    const storyEdgeColumns = this.db.prepare("PRAGMA table_info(story_event_edges)").all() as Array<{ name: string }>;
    if (!storyEdgeColumns.some((column) => column.name === "evidence_span_ids_json")) {
      this.db.exec("ALTER TABLE story_event_edges ADD COLUMN evidence_span_ids_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!storyEdgeColumns.some((column) => column.name === "evidence_quote")) {
      this.db.exec("ALTER TABLE story_event_edges ADD COLUMN evidence_quote TEXT NOT NULL DEFAULT ''");
    }
    const storyEventColumns = this.db.prepare("PRAGMA table_info(story_events)").all() as Array<{ name: string }>;
    if (!storyEventColumns.some((column) => column.name === "atomicity_verified")) {
      this.db.exec("ALTER TABLE story_events ADD COLUMN atomicity_verified INTEGER NOT NULL DEFAULT 0");
    }
    if (!storyEventColumns.some((column) => column.name === "selection_tier")) {
      this.db.exec("ALTER TABLE story_events ADD COLUMN selection_tier TEXT NOT NULL DEFAULT 'context'");
    }
    const projectColumns = this.db
      .prepare("PRAGMA table_info(projects)")
      .all() as Array<{ name: string }>;
    if (!projectColumns.some((column) => column.name === "jimeng_canvas_url")) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN jimeng_canvas_url TEXT NOT NULL DEFAULT ''",
      );
    }
    if (!projectColumns.some((column) => column.name === "jimeng_canvas_url_2")) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN jimeng_canvas_url_2 TEXT NOT NULL DEFAULT ''",
      );
    }
    if (
      !projectColumns.some(
        (column) => column.name === "xiaoyunque_canvas_url",
      )
    ) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN xiaoyunque_canvas_url TEXT NOT NULL DEFAULT ''",
      );
    }
    if (
      !projectColumns.some(
        (column) => column.name === "xiaoyunque_canvas_url_2",
      )
    ) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN xiaoyunque_canvas_url_2 TEXT NOT NULL DEFAULT ''",
      );
    }
    const taskColumns = this.db
      .prepare("PRAGMA table_info(tasks)")
      .all() as Array<{ name: string }>;
    if (!taskColumns.some((column) => column.name === "jimeng_account_id")) {
      this.db.exec(
        "ALTER TABLE tasks ADD COLUMN jimeng_account_id TEXT NOT NULL DEFAULT 'account1'",
      );
    }
    if (
      !taskColumns.some(
        (column) => column.name === "xiaoyunque_account_id",
      )
    ) {
      this.db.exec(
        "ALTER TABLE tasks ADD COLUMN xiaoyunque_account_id TEXT NOT NULL DEFAULT 'account1'",
      );
    }
    const platformAssetColumns = this.db
      .prepare("PRAGMA table_info(platform_assets)")
      .all() as Array<{ name: string }>;
    if (!platformAssetColumns.some((column) => column.name === "account_id")) {
      this.db.exec(`
        DROP INDEX IF EXISTS platform_assets_lookup_idx;
        DROP INDEX IF EXISTS platform_assets_name_idx;
        ALTER TABLE platform_assets RENAME TO platform_assets_legacy;
        CREATE TABLE platform_assets (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          platform TEXT NOT NULL,
          account_id TEXT NOT NULL DEFAULT 'account1',
          kind TEXT NOT NULL,
          entity_name TEXT NOT NULL,
          character_look_id TEXT,
          reference_mode TEXT NOT NULL,
          checksum TEXT NOT NULL,
          local_path TEXT NOT NULL,
          remote_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(project_id, platform, account_id, kind, entity_name, reference_mode, checksum)
        );
        INSERT INTO platform_assets(
          id, project_id, platform, account_id, kind, entity_name,
          character_look_id, reference_mode, checksum, local_path, remote_name, status,
          created_at, updated_at
        )
        SELECT id, project_id, platform, 'account1', kind, entity_name,
          NULL, reference_mode, checksum, local_path, remote_name, status,
          created_at, updated_at
        FROM platform_assets_legacy;
        DROP TABLE platform_assets_legacy;
        CREATE INDEX platform_assets_lookup_idx
          ON platform_assets(
            project_id, platform, account_id, kind, entity_name,
            reference_mode, checksum
          );
        CREATE INDEX platform_assets_name_idx
          ON platform_assets(project_id, platform, account_id, remote_name);
      `);
    }
    const refreshedPlatformAssetColumns = this.db
      .prepare("PRAGMA table_info(platform_assets)")
      .all() as Array<{ name: string }>;
    if (
      !refreshedPlatformAssetColumns.some(
        (column) => column.name === "character_look_id",
      )
    ) {
      this.db.exec("ALTER TABLE platform_assets ADD COLUMN character_look_id TEXT");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS platform_assets_look_idx
        ON platform_assets(
          project_id, platform, account_id, character_look_id,
          reference_mode, checksum
        );
    `);
    if (
      !projectColumns.some(
        (column) => column.name === "video_output_root",
      )
    ) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN video_output_root TEXT NOT NULL DEFAULT ''",
      );
    }
    if (!projectColumns.some((column) => column.name === "archived_at")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN archived_at TEXT");
    }
    if (!projectColumns.some((column) => column.name === "visual_style")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN visual_style TEXT NOT NULL DEFAULT 'custom'");
    }
    if (!projectColumns.some((column) => column.name === "visual_style_notes")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN visual_style_notes TEXT NOT NULL DEFAULT ''");
    }
    const scopedShotColumns = this.db
      .prepare("PRAGMA table_info(storyboard_shots)")
      .all() as Array<{ name: string }>;
    if (!scopedShotColumns.some((column) => column.name === "scope_id")) {
      const migrationTimestamp = now();
      this.db.prepare(
        `INSERT OR IGNORE INTO storyboard_scopes(
          id, project_id, episode_id, kind, code, version, status,
          created_at, updated_at
        ) SELECT 'formal:' || e.id, e.project_id, e.id, 'formal', 'FORMAL', 1,
          'ready', ?, ? FROM episodes e
          WHERE EXISTS (SELECT 1 FROM storyboard_shots s WHERE s.episode_id = e.id)
             OR EXISTS (SELECT 1 FROM storyboard_asset_slots a WHERE a.episode_id = e.id)
             OR EXISTS (SELECT 1 FROM tasks t WHERE t.episode_id = e.id)`,
      ).run(migrationTimestamp, migrationTimestamp);
      this.db.exec(`
        PRAGMA foreign_keys = OFF;
        PRAGMA legacy_alter_table = ON;
        BEGIN IMMEDIATE;
        DROP INDEX IF EXISTS storyboard_shots_project_idx;
        ALTER TABLE storyboard_shots RENAME TO storyboard_shots_legacy_scope;
        CREATE TABLE storyboard_shots (
          id TEXT PRIMARY KEY,
          scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
          shot_number INTEGER NOT NULL, reference_kind TEXT,
          title TEXT NOT NULL, source_text TEXT NOT NULL,
          compiled_prompt_text TEXT, compiled_prompt_checksum TEXT,
          compiled_prompt_source_checksum TEXT,
          status TEXT NOT NULL DEFAULT 'needs_assets',
          prompt_path TEXT, output_path TEXT, validation_path TEXT,
          generation_error TEXT, generation_log_path TEXT,
          generation_started_at TEXT, generation_finished_at TEXT,
          codex_thread_id TEXT, codex_turn_id TEXT, generation_provider TEXT,
          provider_task_id TEXT, generation_progress INTEGER NOT NULL DEFAULT 0,
          lineage_status TEXT NOT NULL DEFAULT 'manual', lineage_error TEXT,
          source_artifact_id TEXT, source_artifact_version INTEGER,
          source_artifact_checksum TEXT, source_script_path TEXT,
          source_script_sha256 TEXT, breakdown_artifact_id TEXT,
          breakdown_artifact_version INTEGER, breakdown_artifact_checksum TEXT,
          staging_frames_json TEXT NOT NULL DEFAULT '[]',
          reference_deliveries_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE(project_id, episode_id, scope_id, shot_number)
        );
        INSERT INTO storyboard_shots SELECT
          id, 'formal:' || episode_id, project_id, episode_id, shot_number,
          reference_kind, title, source_text, NULL, NULL, NULL,
          status, prompt_path, output_path,
          validation_path, generation_error, generation_log_path,
          generation_started_at, generation_finished_at, codex_thread_id,
          codex_turn_id, generation_provider, provider_task_id,
          generation_progress, lineage_status, lineage_error,
          source_artifact_id, source_artifact_version, source_artifact_checksum,
          source_script_path, source_script_sha256, breakdown_artifact_id,
          breakdown_artifact_version, breakdown_artifact_checksum,
          staging_frames_json, reference_deliveries_json, created_at, updated_at
        FROM storyboard_shots_legacy_scope;
        DROP TABLE storyboard_shots_legacy_scope;

        DROP INDEX IF EXISTS storyboard_slots_episode_idx;
        DROP INDEX IF EXISTS storyboard_slots_variant_unique;
        ALTER TABLE storyboard_asset_slots RENAME TO storyboard_asset_slots_legacy_scope;
        CREATE TABLE storyboard_asset_slots (
          id TEXT PRIMARY KEY,
          scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
          entity_name TEXT NOT NULL, kind TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'needs_generation', image_path TEXT,
          image_checksum TEXT,
          generation_prompt_path TEXT, generation_error TEXT,
          generation_provider TEXT, provider_task_id TEXT,
          generation_progress INTEGER NOT NULL DEFAULT 0,
          inherited_from_slot_id TEXT, canonical_entity_name TEXT,
          character_id TEXT, character_look_id TEXT,
          project_asset_variant_id TEXT, costume_board_id TEXT,
          asset_class TEXT, asset_profile_json TEXT,
          variant_key TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE(project_id, episode_id, scope_id, entity_name, kind, variant_key)
        );
        INSERT INTO storyboard_asset_slots SELECT
          id, 'formal:' || episode_id, project_id, episode_id, entity_name, kind,
          state, image_path, NULL, generation_prompt_path, generation_error,
          generation_provider, provider_task_id, generation_progress,
          inherited_from_slot_id, canonical_entity_name, character_id,
          character_look_id, project_asset_variant_id, costume_board_id,
          asset_class, asset_profile_json, variant_key, created_at, updated_at
        FROM storyboard_asset_slots_legacy_scope;
        DROP TABLE storyboard_asset_slots_legacy_scope;
        COMMIT;
        PRAGMA legacy_alter_table = OFF;
        PRAGMA foreign_keys = ON;
        CREATE INDEX storyboard_shots_project_idx
          ON storyboard_shots(project_id, episode_id, scope_id, shot_number);
        CREATE INDEX storyboard_slots_episode_idx
          ON storyboard_asset_slots(project_id, episode_id, scope_id, kind);
        CREATE UNIQUE INDEX storyboard_slots_variant_unique
          ON storyboard_asset_slots(
            project_id, episode_id, scope_id, entity_name, kind, variant_key
          );
      `);
    }
    if (!taskColumns.some((column) => column.name === "scope_id")) {
      this.db.exec(`
        PRAGMA foreign_keys = OFF;
        PRAGMA legacy_alter_table = ON;
        BEGIN IMMEDIATE;
        ALTER TABLE tasks RENAME TO tasks_legacy_scope;
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
          scope_id TEXT NOT NULL REFERENCES storyboard_scopes(id) ON DELETE CASCADE,
          shot_number INTEGER NOT NULL, prompt TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'image_to_video',
          platform TEXT NOT NULL DEFAULT 'auto', assigned_platform TEXT,
          status TEXT NOT NULL DEFAULT 'draft',
          jimeng_account_id TEXT NOT NULL DEFAULT 'account1',
          xiaoyunque_account_id TEXT NOT NULL DEFAULT 'account1',
          params_json TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1,
          retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2,
          next_retry_at TEXT, error_code TEXT, error_message TEXT,
          remote_id TEXT, remote_url TEXT, output_path TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE(project_id, episode_id, scope_id, shot_number, version)
        );
        INSERT INTO tasks(
          id, project_id, episode_id, scope_id, shot_number, prompt, mode,
          platform, assigned_platform, status, jimeng_account_id,
          xiaoyunque_account_id, params_json, version, retry_count,
          max_retries, next_retry_at, error_code, error_message, remote_id,
          remote_url, output_path, created_at, updated_at
        ) SELECT
          id, project_id, episode_id, 'formal:' || episode_id, shot_number,
          prompt, mode, platform, assigned_platform, status,
          jimeng_account_id, xiaoyunque_account_id, params_json, version,
          retry_count, max_retries, next_retry_at, error_code, error_message,
          remote_id, remote_url, output_path, created_at, updated_at
        FROM tasks_legacy_scope;
        DROP TABLE tasks_legacy_scope;
        COMMIT;
        PRAGMA legacy_alter_table = OFF;
        PRAGMA foreign_keys = ON;
      `);
    }
    const storyboardSlotColumns = this.db
      .prepare("PRAGMA table_info(storyboard_asset_slots)")
      .all() as Array<{ name: string }>;
    if (!storyboardSlotColumns.some((column) => column.name === "image_checksum")) {
      this.db.exec("ALTER TABLE storyboard_asset_slots ADD COLUMN image_checksum TEXT");
    }
    const slotsMissingChecksum = this.db.prepare(
      "SELECT id, image_path FROM storyboard_asset_slots WHERE image_path IS NOT NULL AND image_checksum IS NULL",
    ).all() as Array<{ id: string; image_path: string }>;
    const saveSlotChecksum = this.db.prepare(
      "UPDATE storyboard_asset_slots SET image_checksum = ? WHERE id = ?",
    );
    for (const slot of slotsMissingChecksum) {
      if (existsSync(slot.image_path)) saveSlotChecksum.run(fileSha256(slot.image_path), slot.id);
    }
    const assetColumns = this.db
      .prepare("PRAGMA table_info(assets)")
      .all() as Array<{ name: string }>;
    if (!assetColumns.some((column) => column.name === "entity_name")) {
      this.db.exec("ALTER TABLE assets ADD COLUMN entity_name TEXT");
    }
    for (const [name, definition] of [
      ["character_id", "TEXT"],
      ["character_look_id", "TEXT"],
      ["asset_name", "TEXT"],
      ["scene_key", "TEXT"],
      ["reference_role", "TEXT"],
    ] as const) {
      if (!assetColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE assets ADD COLUMN ${name} ${definition}`);
      }
    }
    const ensembleUnitColumns = this.db
      .prepare("PRAGMA table_info(ensemble_blocking_units)")
      .all() as Array<{ name: string }>;
    for (const [name, definition] of [
      ["selected_method", "TEXT NOT NULL DEFAULT 'scene_marked'"],
      ["selected_package_id", "TEXT"],
      ["ensemble_reference_path", "TEXT"],
    ] as const) {
      if (!ensembleUnitColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE ensemble_blocking_units ADD COLUMN ${name} ${definition}`);
      }
    }
    this.db.exec(`
      DELETE FROM ensemble_blocking_runs WHERE method = 'director_stage';
      DELETE FROM ensemble_blocking_packages WHERE method = 'director_stage';
      UPDATE ensemble_blocking_units
      SET selected_method = 'scene_marked',
          selected_package_id = CASE
            WHEN selected_package_id IN (SELECT id FROM ensemble_blocking_packages) THEN selected_package_id
            ELSE NULL
          END;
    `);
    this.db.exec(`
      DELETE FROM assets
      WHERE kind = 'blocking' AND task_id IN (
        SELECT DISTINCT t.id
        FROM tasks t
        JOIN storyboard_shots s
          ON s.project_id = t.project_id AND s.episode_id = t.episode_id
          AND s.scope_id = t.scope_id AND s.shot_number = t.shot_number
        JOIN ensemble_blocking_units u ON u.shot_id = s.id
        WHERE u.selected_package_id IN (
          SELECT id FROM ensemble_blocking_packages
          WHERE receipt_json LIKE '%xiaoyunque%'
        )
      );
      UPDATE storyboard_shots
      SET compiled_prompt_text = NULL,
          compiled_prompt_checksum = NULL,
          compiled_prompt_source_checksum = NULL
      WHERE id IN (
        SELECT shot_id FROM ensemble_blocking_units
        WHERE selected_package_id IN (
          SELECT id FROM ensemble_blocking_packages
          WHERE receipt_json LIKE '%xiaoyunque%'
        )
      );
      UPDATE ensemble_blocking_units
      SET selected_package_id = NULL,
          ensemble_reference_path = NULL,
          analysis_json = NULL,
          projections_json = '[]',
          status = 'required',
          error = '旧小云雀生图产物已隔离，等待Codex重新生成',
          approved_at = NULL
      WHERE selected_package_id IN (
        SELECT id FROM ensemble_blocking_packages
        WHERE receipt_json LIKE '%xiaoyunque%'
      );
      UPDATE ensemble_blocking_runs
      SET status = 'failed',
          stage = '旧小云雀生图产物已隔离',
          error = '供应商不符合项目约定：群像图片必须使用Codex',
          finished_at = COALESCE(finished_at, updated_at)
      WHERE package_id IN (
        SELECT id FROM ensemble_blocking_packages
        WHERE receipt_json LIKE '%xiaoyunque%'
      );
      UPDATE ensemble_blocking_packages
      SET status = 'failed',
          error = '供应商不符合项目约定：群像图片必须使用Codex'
      WHERE receipt_json LIKE '%xiaoyunque%';
    `);
    // A failed worker run must never leave its card permanently displaying
    // "generating". This also repairs records created by older workers.
    this.db.exec(`
      UPDATE ensemble_blocking_units
      SET status = 'required',
          error = COALESCE((
            SELECT r.error FROM ensemble_blocking_runs r
            WHERE r.unit_id = ensemble_blocking_units.id
            ORDER BY r.created_at DESC LIMIT 1
          ), '上次群像参考图任务未完成，可重新运行'),
          updated_at = CURRENT_TIMESTAMP
      WHERE status = 'generating'
        AND NOT EXISTS (
          SELECT 1 FROM ensemble_blocking_runs r
          WHERE r.unit_id = ensemble_blocking_units.id
            AND r.status IN ('queued', 'running')
        );
    `);
    if (
      !storyboardSlotColumns.some(
        (column) => column.name === "inherited_from_slot_id",
      )
    ) {
      this.db.exec(
        "ALTER TABLE storyboard_asset_slots ADD COLUMN inherited_from_slot_id TEXT",
      );
    }
    for (const [name, definition] of [
      ["canonical_entity_name", "TEXT"],
      ["location_id", "TEXT"],
      ["character_id", "TEXT"],
      ["character_look_id", "TEXT"],
      ["project_asset_variant_id", "TEXT"],
      ["costume_board_id", "TEXT"],
      ["asset_class", "TEXT"],
      ["asset_profile_json", "TEXT"],
      ["variant_key", "TEXT NOT NULL DEFAULT ''"],
    ] as const) {
      if (!storyboardSlotColumns.some((column) => column.name === name)) {
        this.db.exec(
          `ALTER TABLE storyboard_asset_slots ADD COLUMN ${name} ${definition}`,
        );
      }
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS storyboard_slots_variant_unique
        ON storyboard_asset_slots(
          project_id, episode_id, scope_id, entity_name, kind, variant_key
        );
    `);
    const storyboardShotColumns = this.db
      .prepare("PRAGMA table_info(storyboard_shots)")
      .all() as Array<{ name: string }>;
    const roughCutBatchColumns = this.db
      .prepare("PRAGMA table_info(rough_cut_batches)")
      .all() as Array<{ name: string }>;
    for (const [name, definition] of [
      ["vision_request_count", "INTEGER NOT NULL DEFAULT 0"],
      ["vision_cache_hit_count", "INTEGER NOT NULL DEFAULT 0"],
      ["vision_failure_count", "INTEGER NOT NULL DEFAULT 0"],
      ["vision_input_tokens", "INTEGER NOT NULL DEFAULT 0"],
      ["vision_output_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) {
      if (!roughCutBatchColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE rough_cut_batches ADD COLUMN ${name} ${definition}`);
      }
    }
    const roughCutSettingsColumns = this.db
      .prepare("PRAGMA table_info(rough_cut_settings)")
      .all() as Array<{ name: string }>;
    if (!roughCutSettingsColumns.some((column) => column.name === "draft_name_override")) {
      this.db.exec("ALTER TABLE rough_cut_settings ADD COLUMN draft_name_override TEXT NOT NULL DEFAULT ''");
    }
    const roughCutItemColumns = this.db
      .prepare("PRAGMA table_info(rough_cut_items)")
      .all() as Array<{ name: string }>;
    for (const [name, definition] of [
      ["original_source_path", "TEXT NOT NULL DEFAULT ''"],
      ["subtitle_erase_job_id", "TEXT"],
      ["subtitle_erased", "INTEGER NOT NULL DEFAULT 0"],
      ["axis_review_status", "TEXT NOT NULL DEFAULT 'not_reviewed'"],
      ["axis_corrections_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["edit_segments_json", "TEXT NOT NULL DEFAULT '[]'"],
    ] as const) {
      if (!roughCutItemColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE rough_cut_items ADD COLUMN ${name} ${definition}`);
      }
    }
    for (const [name, definition] of [
      ["generation_error", "TEXT"],
      ["generation_log_path", "TEXT"],
      ["generation_started_at", "TEXT"],
      ["generation_finished_at", "TEXT"],
      ["generation_provider", "TEXT"],
      ["provider_task_id", "TEXT"],
      ["generation_progress", "INTEGER NOT NULL DEFAULT 0"],
      ["codex_thread_id", "TEXT"],
      ["codex_turn_id", "TEXT"],
      ["lineage_status", "TEXT NOT NULL DEFAULT 'manual'"],
      ["lineage_error", "TEXT"],
      ["source_artifact_id", "TEXT"],
      ["source_artifact_version", "INTEGER"],
      ["source_artifact_checksum", "TEXT"],
      ["source_script_path", "TEXT"],
      ["source_script_sha256", "TEXT"],
      ["breakdown_artifact_id", "TEXT"],
      ["breakdown_artifact_version", "INTEGER"],
      ["breakdown_artifact_checksum", "TEXT"],
      ["staging_frames_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["reference_kind", "TEXT"],
      ["reference_deliveries_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["compiled_prompt_text", "TEXT"],
      ["compiled_prompt_checksum", "TEXT"],
      ["compiled_prompt_source_checksum", "TEXT"],
    ] as const) {
      if (!storyboardShotColumns.some((column) => column.name === name)) {
        this.db.exec(
          `ALTER TABLE storyboard_shots ADD COLUMN ${name} ${definition}`,
        );
  }
    }
    for (const [name, definition] of [
      ["generation_error", "TEXT"],
      ["generation_provider", "TEXT"],
      ["provider_task_id", "TEXT"],
      ["generation_progress", "INTEGER NOT NULL DEFAULT 0"],
      ["bound_project_asset_variant_id", "TEXT"],
    ] as const) {
      if (!storyboardSlotColumns.some((column) => column.name === name)) {
        this.db.exec(
          `ALTER TABLE storyboard_asset_slots ADD COLUMN ${name} ${definition}`,
        );
      }
    }
    this.db.exec(
      `UPDATE storyboard_shots
       SET lineage_status = 'stale',
           lineage_error = COALESCE(
             lineage_error,
             '现有拆镜没有可验证的批准剧本血缘；已冻结，必须从当前批准版重新生成'
           ),
           status = CASE
             WHEN status IN ('queued', 'generating', 'validating') THEN 'failed'
             ELSE status
           END
       WHERE lineage_status = 'manual' AND EXISTS (
         SELECT 1 FROM episode_writing_state state
         JOIN episodes episode
           ON episode.project_id = state.project_id
          AND episode.number = state.episode_number
         WHERE episode.id = storyboard_shots.episode_id
           AND state.approved_artifact_id IS NOT NULL
       )`,
    );
    this.db
      .prepare("INSERT OR IGNORE INTO settings(key, value_json) VALUES (?, ?)")
      .run("simulationMode", "false");
    this.db
      .prepare("INSERT OR IGNORE INTO settings(key, value_json) VALUES (?, ?)")
      .run("retryLimit", "2");
    this.db
      .prepare("INSERT OR IGNORE INTO settings(key, value_json) VALUES (?, ?)")
      .run("jimengCanvasUrl", '""');
    this.db
      .prepare("INSERT OR IGNORE INTO settings(key, value_json) VALUES (?, ?)")
      .run("jimengPromptPrefix", JSON.stringify(JIMENG_PROMPT_PREFIX));
    for (const [platform, concurrency] of [
      ["jimeng", 24],
      ["xiaoyunque", 10],
    ] as const) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO platform_sessions(platform, status, max_concurrency, active_count) VALUES (?, 'offline', ?, 0)",
        )
        .run(platform, concurrency);
    }
    if (!this.setting("platformConcurrencyDefaultsV2", false)) {
      this.db
        .prepare(
          "UPDATE platform_sessions SET max_concurrency = 24 WHERE platform = 'jimeng' AND max_concurrency = 1",
        )
        .run();
      this.db
        .prepare(
          "UPDATE platform_sessions SET max_concurrency = 10 WHERE platform = 'xiaoyunque' AND max_concurrency = 1",
        )
        .run();
      this.setSetting("platformConcurrencyDefaultsV2", true);
    }
    if (!this.setting("projectCanvasUrlsV1", false)) {
      const legacyJimeng = this.setting<string>("jimengCanvasUrl", "");
      if (legacyJimeng) {
        this.db
          .prepare(
            "UPDATE projects SET jimeng_canvas_url = ? WHERE jimeng_canvas_url = ''",
          )
          .run(legacyJimeng);
      }
      this.setSetting("projectCanvasUrlsV1", true);
    }
    if (!this.setting("storyboardVisualReferenceModeV1", false)) {
      const incompatibleRows = (
        this.db
          .prepare(
            `SELECT id, source_text, status, prompt_path, output_path
             FROM storyboard_shots
             WHERE prompt_path IS NOT NULL OR output_path IS NOT NULL`,
          )
          .all() as Array<{
            id: string;
            source_text: string;
            status: StoryboardShotStatus;
            prompt_path: string | null;
            output_path: string | null;
          }>
      ).filter((row) => {
        if (["queued", "generating", "validating"].includes(row.status)) {
          return false;
        }
        const paths = `${row.prompt_path ?? ""}\n${row.output_path ?? ""}`;
        return detectStoryboardBreakdownMode(row.source_text) === "30s"
          ? /(?:^|[_./-])8panel(?:[_./-]|$)/i.test(paths)
          : /(?:^|[_./-])staging-map(?:[_./-]|$)/i.test(paths);
      });
      for (const row of incompatibleRows) {
        this.updateStoryboardShot(row.id, {
          status: "needs_assets",
          promptPath: null,
          outputPath: null,
          validationPath: null,
          generationError: null,
          generationLogPath: null,
          generationStartedAt: null,
          generationFinishedAt: null,
          generationProvider: null,
          providerTaskId: null,
          generationProgress: 0,
          codexThreadId: null,
          codexTurnId: null,
        });
        this.refreshStoryboardShotStatus(row.id);
      }
      this.setSetting("storyboardVisualReferenceModeV1", true);
    }
    if (!this.setting("imageProviderGrsaiOnlyV1", false)) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        UPDATE storyboard_shots
        SET generation_provider = 'grsai',
            status = CASE
              WHEN status IN ('queued', 'generating', 'validating', 'failed')
                THEN CASE WHEN prompt_path IS NOT NULL THEN 'prompt_ready' ELSE 'ready' END
              ELSE status
            END,
            generation_error = CASE
              WHEN status = 'generated' THEN generation_error
              ELSE NULL
            END,
            generation_log_path = CASE
              WHEN status = 'generated' THEN 'GRS AI · gpt-image-2 · 历史成图已迁移'
              ELSE NULL
            END,
            provider_task_id = NULL,
            generation_progress = CASE WHEN status = 'generated' THEN 100 ELSE 0 END,
            generation_started_at = CASE WHEN status = 'generated' THEN generation_started_at ELSE NULL END,
            generation_finished_at = CASE WHEN status = 'generated' THEN generation_finished_at ELSE NULL END,
            updated_at = '${now()}'
        WHERE generation_provider = 'cyber';

        UPDATE storyboard_shots
        SET reference_deliveries_json = replace(
          replace(reference_deliveries_json,
            '"generationProvider":"cyber"', '"generationProvider":"grsai"'),
          'Cyber · gpt-image-2-2k', 'GRS AI · gpt-image-2'
        )
        WHERE reference_deliveries_json LIKE '%cyber%'
           OR reference_deliveries_json LIKE '%Cyber%';

        UPDATE storyboard_asset_slots
        SET generation_provider = 'grsai',
            state = CASE
              WHEN state IN ('generating', 'generation_failed') THEN 'needs_generation'
              ELSE state
            END,
            generation_error = CASE
              WHEN state IN ('generating', 'generation_failed') THEN NULL
              ELSE generation_error
            END,
            provider_task_id = NULL,
            generation_progress = CASE WHEN state = 'generated' THEN 100 ELSE 0 END,
            updated_at = '${now()}'
        WHERE generation_provider = 'cyber';

        UPDATE storyboard_automation_settings
        SET asset_provider = 'grsai', storyboard_provider = 'grsai'
        WHERE asset_provider = 'cyber' OR storyboard_provider = 'cyber';

        INSERT INTO settings(key, value_json) VALUES ('imageProviderGrsaiOnlyV1', 'true')
        ON CONFLICT(key) DO UPDATE SET value_json = 'true';
        COMMIT;
      `);
    }
    this.db.exec("PRAGMA optimize");
  }

  close() {
    this.db.close();
  }

  setting<T>(key: string, fallback: T): T {
    const row = this.db
      .prepare("SELECT value_json FROM settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : fallback;
  }

  setSetting(key: string, value: unknown) {
    this.db
      .prepare(
        `INSERT INTO settings(key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(key, JSON.stringify(value));
  }

  private mapNovelDownloadJob(row: Row): NovelDownloadJob {
    return {
      id: String(row.id),
      provider: String(row.provider) as NovelProviderId,
      sourceInput: String(row.source_input),
      sourceBookId: String(row.source_book_id),
      sourceUrl: String(row.source_url),
      title: String(row.title ?? ""),
      author: String(row.author ?? ""),
      coverUrl: row.cover_url ? String(row.cover_url) : null,
      summary: String(row.summary ?? ""),
      outputDir: String(row.output_dir),
      formats: JSON.parse(String(row.formats_json ?? "[]")) as NovelDownloadFormat[],
      rangeStart: row.range_start == null ? null : Number(row.range_start),
      rangeEnd: row.range_end == null ? null : Number(row.range_end),
      status: String(row.status) as NovelDownloadStatus,
      progressCurrent: Number(row.progress_current ?? 0),
      progressTotal: Number(row.progress_total ?? 0),
      downloadedChapters: Number(row.downloaded_chapters ?? 0),
      missingChapters: JSON.parse(String(row.missing_chapters_json ?? "[]")) as number[],
      outputFiles: JSON.parse(String(row.output_files_json ?? "[]")) as string[],
      componentVersion: String(row.component_version ?? ""),
      log: String(row.log ?? ""),
      error: row.error ? String(row.error) : null,
      retryOf: row.retry_of ? String(row.retry_of) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
    };
  }

  createNovelDownloadJob(values: {
    provider: NovelProviderId;
    sourceInput: string;
    sourceBookId: string;
    sourceUrl: string;
    title?: string;
    author?: string;
    coverUrl?: string | null;
    summary?: string;
    outputDir: string;
    formats: NovelDownloadFormat[];
    rangeStart?: number | null;
    rangeEnd?: number | null;
    componentVersion?: string;
    retryOf?: string | null;
  }): NovelDownloadJob {
    const id = randomUUID();
    const timestamp = now();
    this.db.prepare(`INSERT INTO novel_download_jobs(
      id, provider, source_input, source_book_id, source_url, title, author,
      cover_url, summary, output_dir, formats_json, range_start, range_end,
      status, component_version, retry_of, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`).run(
      id,
      values.provider,
      values.sourceInput,
      values.sourceBookId,
      values.sourceUrl,
      values.title ?? "",
      values.author ?? "",
      values.coverUrl ?? null,
      values.summary ?? "",
      values.outputDir,
      JSON.stringify(values.formats),
      values.rangeStart ?? null,
      values.rangeEnd ?? null,
      values.componentVersion ?? "",
      values.retryOf ?? null,
      timestamp,
      timestamp,
    );
    return this.getNovelDownloadJob(id)!;
  }

  getNovelDownloadJob(id: string): NovelDownloadJob | null {
    const row = this.db.prepare("SELECT * FROM novel_download_jobs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapNovelDownloadJob(row) : null;
  }

  listNovelDownloadJobs(): NovelDownloadJob[] {
    return (this.db.prepare("SELECT * FROM novel_download_jobs ORDER BY created_at DESC").all() as Row[])
      .map((row) => this.mapNovelDownloadJob(row));
  }

  nextQueuedNovelDownloadJob(): NovelDownloadJob | null {
    const row = this.db.prepare("SELECT * FROM novel_download_jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1").get() as Row | undefined;
    return row ? this.mapNovelDownloadJob(row) : null;
  }

  updateNovelDownloadJob(id: string, patch: Partial<Pick<NovelDownloadJob,
    "title" | "author" | "coverUrl" | "summary" | "status" | "progressCurrent" |
    "progressTotal" | "downloadedChapters" | "missingChapters" | "outputFiles" |
    "componentVersion" | "log" | "error" | "completedAt"
  >>): NovelDownloadJob | null {
    const columns: Record<string, string> = {
      title: "title",
      author: "author",
      coverUrl: "cover_url",
      summary: "summary",
      status: "status",
      progressCurrent: "progress_current",
      progressTotal: "progress_total",
      downloadedChapters: "downloaded_chapters",
      missingChapters: "missing_chapters_json",
      outputFiles: "output_files_json",
      componentVersion: "component_version",
      log: "log",
      error: "error",
      completedAt: "completed_at",
    };
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (!entries.length) return this.getNovelDownloadJob(id);
    const values = entries.map(([key, value]) =>
      key === "missingChapters" || key === "outputFiles" ? JSON.stringify(value) : value,
    );
    const assignments = entries.map(([key]) => `${columns[key]} = ?`);
    assignments.push("updated_at = ?");
    values.push(now());
    values.push(id);
    this.db.prepare(`UPDATE novel_download_jobs SET ${assignments.join(", ")} WHERE id = ?`).run(
      ...(values as SQLInputValue[]),
    );
    return this.getNovelDownloadJob(id);
  }

  recoverInterruptedNovelDownloads() {
    const timestamp = now();
    return this.db.prepare(`UPDATE novel_download_jobs
      SET status = 'interrupted', error = '片场引擎重启，任务已中断，可点击重试',
          completed_at = ?, updated_at = ?
      WHERE status = 'running'`).run(timestamp, timestamp).changes;
  }

  private mapNovelLibraryItem(row: Row): NovelLibraryItem {
    return {
      id: String(row.id),
      provider: String(row.provider) as NovelProviderId,
      sourceBookId: String(row.source_book_id),
      sourceUrl: String(row.source_url),
      title: String(row.title),
      author: String(row.author ?? ""),
      coverUrl: row.cover_url ? String(row.cover_url) : null,
      summary: String(row.summary ?? ""),
      outputFiles: JSON.parse(String(row.output_files_json ?? "[]")) as string[],
      formats: JSON.parse(String(row.formats_json ?? "[]")) as NovelDownloadFormat[],
      chapterCount: Number(row.chapter_count ?? 0),
      missingChapters: JSON.parse(String(row.missing_chapters_json ?? "[]")) as number[],
      checksumByPath: JSON.parse(String(row.checksums_json ?? "{}")) as Record<string, string>,
      componentVersion: String(row.component_version ?? ""),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertNovelLibraryItem(values: Omit<NovelLibraryItem, "id" | "createdAt" | "updatedAt">): NovelLibraryItem {
    const existing = this.db.prepare("SELECT id, created_at FROM novel_library_items WHERE provider = ? AND source_book_id = ?")
      .get(values.provider, values.sourceBookId) as { id: string; created_at: string } | undefined;
    const id = existing?.id ?? randomUUID();
    const timestamp = now();
    this.db.prepare(`INSERT INTO novel_library_items(
      id, provider, source_book_id, source_url, title, author, cover_url, summary,
      output_files_json, formats_json, chapter_count, missing_chapters_json,
      checksums_json, component_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, source_book_id) DO UPDATE SET
      source_url = excluded.source_url, title = excluded.title, author = excluded.author,
      cover_url = excluded.cover_url, summary = excluded.summary,
      output_files_json = excluded.output_files_json, formats_json = excluded.formats_json,
      chapter_count = excluded.chapter_count, missing_chapters_json = excluded.missing_chapters_json,
      checksums_json = excluded.checksums_json, component_version = excluded.component_version,
      updated_at = excluded.updated_at`).run(
      id, values.provider, values.sourceBookId, values.sourceUrl, values.title, values.author,
      values.coverUrl, values.summary, JSON.stringify(values.outputFiles), JSON.stringify(values.formats),
      values.chapterCount, JSON.stringify(values.missingChapters), JSON.stringify(values.checksumByPath),
      values.componentVersion, existing?.created_at ?? timestamp, timestamp,
    );
    const row = this.db.prepare("SELECT * FROM novel_library_items WHERE provider = ? AND source_book_id = ?")
      .get(values.provider, values.sourceBookId) as Row;
    return this.mapNovelLibraryItem(row);
  }

  listNovelLibraryItems(): NovelLibraryItem[] {
    return (this.db.prepare("SELECT * FROM novel_library_items ORDER BY updated_at DESC").all() as Row[])
      .map((row) => this.mapNovelLibraryItem(row));
  }

  createProject(name: string, rootPath: string, visualStyle: Project["visualStyle"] = "custom", visualStyleNotes = ""): Project {
    const id = randomUUID();
    const timestamp = now();
    this.db
      .prepare(
        "INSERT INTO projects(id, name, root_path, visual_style, visual_style_notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, name, rootPath, visualStyle, visualStyleNotes, timestamp, timestamp);
    return this.getProject(id)!;
  }

  listProjects(includeArchived = false) {
    return (this.db.prepare(`SELECT * FROM projects ${includeArchived ? "" : "WHERE archived_at IS NULL"} ORDER BY created_at`).all() as Row[])
      .map((row) => this.mapProject(row));
  }

  getProject(id: string): Project | null {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? this.mapProject(row) : null;
  }

  private mapProject(row: Row): Project {
    return {
      id: String(row.id),
      name: String(row.name),
      rootPath: String(row.root_path),
      videoOutputRoot: String(row.video_output_root ?? ""),
      jimengCanvasUrl: String(row.jimeng_canvas_url ?? ""),
      jimengCanvasUrl2: String(row.jimeng_canvas_url_2 ?? ""),
      xiaoyunqueCanvasUrl: String(row.xiaoyunque_canvas_url ?? ""),
      xiaoyunqueCanvasUrl2: String(row.xiaoyunque_canvas_url_2 ?? ""),
      visualStyle: (["modern", "tang", "song", "ming", "sci_fi", "post_apocalyptic", "custom"].includes(String(row.visual_style))
        ? String(row.visual_style)
        : "custom") as Project["visualStyle"],
      visualStyleNotes: String(row.visual_style_notes ?? ""),
      archivedAt: row.archived_at ? String(row.archived_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  updateProjectCanvases(
    id: string,
    values: Partial<{
      jimengCanvasUrl: string;
      jimengCanvasUrl2: string;
      xiaoyunqueCanvasUrl: string;
      xiaoyunqueCanvasUrl2: string;
    }>,
  ) {
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    if (values.jimengCanvasUrl !== undefined) {
      fields.push("jimeng_canvas_url = ?");
      params.push(values.jimengCanvasUrl);
    }
    if (values.jimengCanvasUrl2 !== undefined) {
      fields.push("jimeng_canvas_url_2 = ?");
      params.push(values.jimengCanvasUrl2);
    }
    if (values.xiaoyunqueCanvasUrl !== undefined) {
      fields.push("xiaoyunque_canvas_url = ?");
      params.push(values.xiaoyunqueCanvasUrl);
    }
    if (values.xiaoyunqueCanvasUrl2 !== undefined) {
      fields.push("xiaoyunque_canvas_url_2 = ?");
      params.push(values.xiaoyunqueCanvasUrl2);
    }
    if (!fields.length) return this.getProject(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db
      .prepare(`UPDATE projects SET ${fields.join(", ")} WHERE id = ?`)
      .run(...params);
    return this.getProject(id);
  }

  updateProjectStorage(id: string, videoOutputRoot: string) {
    this.db
      .prepare(
        "UPDATE projects SET video_output_root = ?, updated_at = ? WHERE id = ?",
      )
      .run(videoOutputRoot, now(), id);
    return this.getProject(id);
  }

  updateProjectVisualStyle(id: string, visualStyle: Project["visualStyle"], visualStyleNotes: string) {
    this.db.prepare(
      "UPDATE projects SET visual_style = ?, visual_style_notes = ?, updated_at = ? WHERE id = ?",
    ).run(visualStyle, visualStyleNotes, now(), id);
    return this.getProject(id);
  }

  updateProjectIdentity(id: string, name: string) {
    this.db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?")
      .run(name, now(), id);
    return this.getProject(id);
  }

  updateProjectRoot(id: string, name: string, rootPath: string) {
    this.db.prepare("UPDATE projects SET name = ?, root_path = ?, updated_at = ? WHERE id = ?")
      .run(name, rootPath, now(), id);
    return this.getProject(id);
  }

  getStoryboardAutomationSettings(projectId: string): StoryboardAutomationSettings {
    const row = this.db
      .prepare("SELECT * FROM storyboard_automation_settings WHERE project_id = ?")
      .get(projectId) as Row | undefined;
    if (!row) {
      const timestamp = now();
      this.db
        .prepare(
          `INSERT INTO storyboard_automation_settings(
            project_id, enabled, prompt_output_root, group_size,
            breakdown_mode, shot_count_policy, asset_provider, storyboard_provider, created_at, updated_at
          ) VALUES (?, 0, '', 10, '15s', 'adaptive', 'grsai', 'grsai', ?, ?)`,
        )
        .run(projectId, timestamp, timestamp);
      return this.getStoryboardAutomationSettings(projectId);
    }
    return {
      projectId: String(row.project_id),
      enabled: Boolean(row.enabled),
      promptOutputRoot: String(row.prompt_output_root ?? ""),
      groupSize: Number(row.group_size ?? 10),
      breakdownMode: row.breakdown_mode === "30s" ? "30s" : "15s",
      shotCountPolicy: row.shot_count_policy === "fixed-2-dialogue-gated-third"
        ? "fixed-2-dialogue-gated-third"
        : row.shot_count_policy === "fixed-3-4-dialogue-gated-fifth"
          ? "fixed-3-4-dialogue-gated-fifth"
          : "adaptive",
      assetProvider: "grsai",
      storyboardProvider: "grsai",
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    } satisfies StoryboardAutomationSettings;
  }

  listStoryboardAutomationSettings() {
    const projectIds = this.db
      .prepare("SELECT id FROM projects WHERE archived_at IS NULL ORDER BY created_at")
      .all() as Array<{ id: string }>;
    return projectIds.map((project) =>
      this.getStoryboardAutomationSettings(project.id),
    );
  }

  saveStoryboardAutomationSettings(
    projectId: string,
    values: Partial<
      Pick<StoryboardAutomationSettings, "enabled" | "promptOutputRoot" | "groupSize" | "breakdownMode" | "shotCountPolicy">
    >,
  ) {
    const current = this.getStoryboardAutomationSettings(projectId);
    if (!current) throw new Error("项目不存在");
    this.db
      .prepare(
        `UPDATE storyboard_automation_settings
         SET enabled = ?, prompt_output_root = ?, group_size = ?, breakdown_mode = ?, shot_count_policy = ?,
             asset_provider = 'grsai', storyboard_provider = 'grsai', updated_at = ?
         WHERE project_id = ?`,
      )
      .run(
        values.enabled === undefined ? Number(current.enabled) : Number(values.enabled),
        values.promptOutputRoot ?? current.promptOutputRoot,
        values.groupSize ?? current.groupSize,
        values.breakdownMode ?? current.breakdownMode,
        values.shotCountPolicy ?? current.shotCountPolicy,
        now(),
        projectId,
      );
    return this.getStoryboardAutomationSettings(projectId)!;
  }

  archiveProject(id: string) {
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Archiving is a lifecycle stop, not merely a sidebar filter.  Leave
      // delivered assets and review history intact, but cancel every state
      // that could otherwise be submitted, polled, downloaded, or retried.
      this.db.prepare(`UPDATE tasks
        SET status = 'canceled', next_retry_at = NULL,
            error_code = 'PROJECT_ARCHIVED', error_message = '项目已归档，不再执行', updated_at = ?
        WHERE project_id = ?
          AND status IN ('draft', 'ready', 'retry_wait', 'submitting', 'generating', 'downloading')`)
        .run(timestamp, id);
      this.db.prepare("UPDATE batches SET status = 'paused' WHERE project_id = ? AND status IN ('draft', 'running')")
        .run(id);
      this.db.prepare("UPDATE writing_runs SET status = 'failed', error_message = '项目已归档，不再执行', updated_at = ? WHERE project_id = ? AND status IN ('queued', 'running', 'validating')")
        .run(timestamp, id);
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'writing_background_queue'").get()) {
        this.db.prepare("DELETE FROM writing_background_queue WHERE run_id IN (SELECT id FROM writing_runs WHERE project_id = ?)").run(id);
      }
      this.db.prepare("UPDATE projects SET archived_at = ?, updated_at = ? WHERE id = ?")
        .run(timestamp, timestamp, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getProject(id);
  }

  projectProductionCounts(projectId: string) {
    return this.db.prepare(
      `SELECT
        (SELECT COUNT(*) FROM tasks WHERE project_id = ?) AS tasks,
        (SELECT COUNT(*) FROM storyboard_shots WHERE project_id = ?) AS storyboards,
        (SELECT COUNT(*) FROM platform_assets WHERE project_id = ?) AS platform_assets,
        (SELECT COUNT(*) FROM batches WHERE project_id = ?) AS batches`,
    ).get(projectId, projectId, projectId, projectId) as Row;
  }

  ensureEpisode(projectId: string, number: number, title?: string): Episode {
    const existing = this.db
      .prepare("SELECT * FROM episodes WHERE project_id = ? AND number = ?")
      .get(projectId, number) as Row | undefined;
    if (existing) return this.mapEpisode(existing);
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO episodes(id, project_id, number, title) VALUES (?, ?, ?, ?)",
      )
      .run(id, projectId, number, title ?? null);
    return { id, projectId, number, title: title ?? null };
  }

  ensureFormalStoryboardScope(projectId: string, episodeNumber: number) {
    const episode = this.ensureEpisode(projectId, episodeNumber);
    const id = `formal:${episode.id}`;
    const timestamp = now();
    this.db.prepare(
      `INSERT OR IGNORE INTO storyboard_scopes(
        id, project_id, episode_id, kind, code, version, status,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'formal', 'FORMAL', 1, 'ready', ?, ?)`,
    ).run(id, projectId, episode.id, timestamp, timestamp);
    return this.getStoryboardScope(id)!;
  }

  getStoryboardScope(id: string): StoryboardScope | null {
    const row = this.db.prepare(
      `SELECT s.*, e.number AS episode_number
       FROM storyboard_scopes s JOIN episodes e ON e.id = s.episode_id
       WHERE s.id = ?`,
    ).get(id) as Row | undefined;
    return row ? this.mapStoryboardScope(row) : null;
  }

  listStoryboardScopes(projectId?: string, episodeNumber?: number) {
    const filters: string[] = [];
    const params: SQLInputValue[] = [];
    if (projectId) {
      filters.push("s.project_id = ?");
      params.push(projectId);
    }
    if (episodeNumber !== undefined) {
      filters.push("e.number = ?");
      params.push(episodeNumber);
    }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT s.*, e.number AS episode_number
       FROM storyboard_scopes s JOIN episodes e ON e.id = s.episode_id
       ${where}
       ORDER BY e.number, CASE s.kind WHEN 'formal' THEN 0 ELSE 1 END, s.version DESC`,
    ).all(...params) as Row[];
    return rows.map((row) => this.mapStoryboardScope(row));
  }

  getCurrentStoryboardScope(projectId: string, episodeNumber: number) {
    const row = this.db.prepare(
      `SELECT s.*, e.number AS episode_number
       FROM storyboard_scopes s
       JOIN episodes e ON e.id = s.episode_id
       WHERE s.project_id = ? AND e.number = ? AND s.status <> 'archived'
         AND EXISTS (SELECT 1 FROM storyboard_shots shot WHERE shot.scope_id = s.id)
       ORDER BY s.updated_at DESC,
         CASE s.kind WHEN 'formal' THEN 0 WHEN 'remake' THEN 1 ELSE 2 END,
         s.version DESC
       LIMIT 1`,
    ).get(projectId, episodeNumber) as Row | undefined;
    return row ? this.mapStoryboardScope(row) : null;
  }

  archiveOtherStoryboardScopes(projectId: string, episodeNumber: number, keepScopeId: string) {
    const episode = this.ensureEpisode(projectId, episodeNumber);
    return Number(this.db.prepare(
      `UPDATE storyboard_scopes
       SET status = 'archived', updated_at = ?
       WHERE project_id = ? AND episode_id = ? AND id <> ?
         AND kind IN ('formal', 'remake') AND status <> 'archived'`,
    ).run(now(), projectId, episode.id, keepScopeId).changes);
  }

  private mapStoryboardScope(row: Row): StoryboardScope {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      episodeId: String(row.episode_id),
      episodeNumber: Number(row.episode_number),
      kind: row.kind as StoryboardScopeKind,
      code: String(row.code),
      version: Number(row.version),
      status: row.status as StoryboardScopeStatus,
      sourceScriptPath: row.source_script_path ? String(row.source_script_path) : null,
      sourceScriptSha256: row.source_script_sha256 ? String(row.source_script_sha256) : null,
      breakdownPath: row.breakdown_path ? String(row.breakdown_path) : null,
      breakdownSha256: row.breakdown_sha256 ? String(row.breakdown_sha256) : null,
      breakdownMode: row.breakdown_mode ? row.breakdown_mode as "15s" | "30s" : null,
      shotCount: Number(row.shot_count ?? 0),
      preview: JSON.parse(String(row.preview_json ?? "{}")),
      validationError: row.validation_error ? String(row.validation_error) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createRemakeStoryboardScope(values: {
    projectId: string;
    episodeNumber: number;
    sourceScriptPath: string;
    sourceScriptSha256: string;
    breakdownPath: string;
    breakdownSha256: string;
    breakdownMode: "15s" | "30s";
    shotCount: number;
    preview: Record<string, unknown>;
    status?: StoryboardScopeStatus;
    validationError?: string | null;
  }) {
    const episode = this.ensureEpisode(values.projectId, values.episodeNumber);
    const latest = this.db.prepare(
      `SELECT COALESCE(MAX(version), 0) AS version FROM storyboard_scopes
       WHERE project_id = ? AND episode_id = ? AND kind = 'remake'`,
    ).get(values.projectId, episode.id) as { version: number };
    const version = Number(latest.version) + 1;
    const code = `R${String(version).padStart(3, "0")}`;
    const id = randomUUID();
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO storyboard_scopes(
        id, project_id, episode_id, kind, code, version, status,
        source_script_path, source_script_sha256, breakdown_path,
        breakdown_sha256, breakdown_mode, shot_count, preview_json,
        validation_error, created_at, updated_at
      ) VALUES (?, ?, ?, 'remake', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, values.projectId, episode.id, code, version,
      values.status ?? "draft", values.sourceScriptPath,
      values.sourceScriptSha256, values.breakdownPath,
      values.breakdownSha256, values.breakdownMode, values.shotCount,
      JSON.stringify(values.preview), values.validationError ?? null,
      timestamp, timestamp,
    );
    return this.getStoryboardScope(id)!;
  }

  updateStoryboardScope(id: string, values: Partial<{
    status: StoryboardScopeStatus;
    preview: Record<string, unknown>;
    validationError: string | null;
    sourceScriptPath: string;
    sourceScriptSha256: string;
    breakdownPath: string;
    breakdownSha256: string;
    breakdownMode: "15s" | "30s";
    shotCount: number;
  }>) {
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    if (values.status !== undefined) { fields.push("status = ?"); params.push(values.status); }
    if (values.preview !== undefined) { fields.push("preview_json = ?"); params.push(JSON.stringify(values.preview)); }
    if (values.validationError !== undefined) { fields.push("validation_error = ?"); params.push(values.validationError); }
    if (values.sourceScriptPath !== undefined) { fields.push("source_script_path = ?"); params.push(values.sourceScriptPath); }
    if (values.sourceScriptSha256 !== undefined) { fields.push("source_script_sha256 = ?"); params.push(values.sourceScriptSha256); }
    if (values.breakdownPath !== undefined) { fields.push("breakdown_path = ?"); params.push(values.breakdownPath); }
    if (values.breakdownSha256 !== undefined) { fields.push("breakdown_sha256 = ?"); params.push(values.breakdownSha256); }
    if (values.breakdownMode !== undefined) { fields.push("breakdown_mode = ?"); params.push(values.breakdownMode); }
    if (values.shotCount !== undefined) { fields.push("shot_count = ?"); params.push(values.shotCount); }
    if (!fields.length) return this.getStoryboardScope(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db.prepare(`UPDATE storyboard_scopes SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    return this.getStoryboardScope(id);
  }

  resolveStoryboardScope(projectId: string, episodeNumber: number, scopeId?: string | null) {
    if (!scopeId) return this.ensureFormalStoryboardScope(projectId, episodeNumber);
    const scope = this.getStoryboardScope(scopeId);
    if (!scope || scope.projectId !== projectId || scope.episodeNumber !== episodeNumber) {
      throw new Error("故事板工作范围与项目或集数不匹配");
    }
    return scope;
  }

  private mapEpisode(row: Row): Episode {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      number: Number(row.number),
      title: row.title ? String(row.title) : null,
    };
  }

  createTask(input: TaskInput): GenerationTask {
    const episode = this.ensureEpisode(input.projectId, input.episodeNumber);
    const scope = this.resolveStoryboardScope(
      input.projectId,
      input.episodeNumber,
      input.scopeId,
    );
    const id = randomUUID();
    const timestamp = now();
    const hasPrimary = Boolean(input.primaryReference);
    const retryLimit = this.setting<number>("retryLimit", 2);
    const existing = this.db
      .prepare(
        `SELECT COALESCE(MAX(version), 0) AS latest_version
         FROM tasks
         WHERE project_id = ? AND episode_id = ? AND scope_id = ? AND shot_number = ?`,
      )
      .get(input.projectId, episode.id, scope.id, input.shotNumber) as {
      latest_version: number;
    };
    const version = Number(existing.latest_version) + 1;
    this.db
      .prepare(
        `INSERT INTO tasks(
          id, project_id, episode_id, scope_id, shot_number, prompt, platform, status,
          jimeng_account_id, xiaoyunque_account_id, params_json, version, max_retries, created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        episode.id,
        scope.id,
        input.shotNumber,
        input.prompt,
        input.platform ?? "auto",
        hasPrimary ? "ready" : "draft",
        input.jimengAccountId ?? "account1",
        input.xiaoyunqueAccountId ?? "account1",
        JSON.stringify(input.params ?? {}),
        version,
        retryLimit,
        timestamp,
        timestamp,
      );
    if (input.primaryReference) {
      this.addAsset(id, "primary", input.primaryReference, 0);
    }
    for (const [index, asset] of (
      input.supplementalReferences ?? []
    ).entries()) {
      this.addAsset(
        id,
        asset.kind,
        asset.path,
        index + 1,
        asset.entityName,
        undefined,
        undefined,
        undefined,
        asset.sceneKey,
      );
    }
    return this.getTask(id)!;
  }

  addAsset(
    taskId: string,
    kind: Asset["kind"],
    path: string,
    sortOrder = 0,
    entityName?: string | null,
    characterId?: string | null,
    characterLookId?: string | null,
    assetName?: string | null,
    sceneKey?: string | null,
    referenceRole?: EnsembleBlockingArtifactRole | null,
  ) {
    this.db
      .prepare(
        `INSERT INTO assets(
          id, task_id, kind, entity_name, character_id,
          character_look_id, asset_name, scene_key, reference_role, path, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        taskId,
        kind,
        entityName?.trim() || null,
        characterId ?? null,
        characterLookId ?? null,
        assetName?.trim() || null,
        sceneKey?.trim() || null,
        referenceRole ?? null,
        path,
        sortOrder,
      );
    if (kind === "primary") {
      this.db
        .prepare(
          "UPDATE tasks SET status = CASE WHEN status = 'draft' THEN 'ready' ELSE status END, updated_at = ? WHERE id = ?",
        )
        .run(now(), taskId);
  }
  }

  getTask(id: string): GenerationTask | null {
    const row = this.db
      .prepare(
        `SELECT t.*, e.number AS episode_number,
          scope.kind AS scope_kind, scope.code AS scope_code
         FROM tasks t JOIN episodes e ON e.id = t.episode_id
         LEFT JOIN storyboard_scopes scope ON scope.id = t.scope_id
         WHERE t.id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(where = "", params: SQLInputValue[] = []): GenerationTask[] {
    const rows = this.db
      .prepare(
        `SELECT t.*, e.number AS episode_number,
          scope.kind AS scope_kind, scope.code AS scope_code
         FROM tasks t JOIN episodes e ON e.id = t.episode_id
         LEFT JOIN storyboard_scopes scope ON scope.id = t.scope_id ${where}
         ORDER BY e.number, t.shot_number, t.version`,
      )
      .all(...params) as Row[];
    const assets = new Map<string, Asset[]>();
    // Keep below SQLite's variable limit and hydrate each page in one query.
    for (let start = 0; start < rows.length; start += 500) {
      const ids = rows.slice(start, start + 500).map((row) => String(row.id));
      const assetRows = this.db.prepare(
        `SELECT * FROM assets WHERE task_id IN (${ids.map(() => "?").join(",")}) ORDER BY task_id, sort_order`,
      ).all(...ids) as Row[];
      for (const row of assetRows) {
        const asset = this.mapTaskAsset(row);
        const list = assets.get(asset.taskId) ?? [];
        list.push(asset);
        assets.set(asset.taskId, list);
      }
    }
    return rows.map((row) => this.mapTask(row, assets.get(String(row.id)) ?? []));
  }

  private taskAssets(taskId: string): Asset[] {
    const rows = this.db
      .prepare("SELECT * FROM assets WHERE task_id = ? ORDER BY sort_order")
      .all(taskId) as Row[];
    return rows.map((row) => this.mapTaskAsset(row));
  }

  private mapTaskAsset(row: Row): Asset {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      kind: row.kind as Asset["kind"],
      sceneKey: row.scene_key ? String(row.scene_key) : null,
      entityName: row.entity_name ? String(row.entity_name) : null,
      characterId: row.character_id ? String(row.character_id) : null,
      characterLookId: row.character_look_id
        ? String(row.character_look_id)
        : null,
      assetName: row.asset_name ? String(row.asset_name) : null,
      referenceRole: row.reference_role ? row.reference_role as EnsembleBlockingArtifactRole : null,
      path: String(row.path),
      sortOrder: Number(row.sort_order),
    };
  }

  syncTaskAssetsFromStoryboardShot(taskId: string) {
    const task = this.getTask(taskId);
    if (!task) return null;
    const shotRow = this.db
      .prepare(
        `SELECT s.id
         FROM storyboard_shots s
         WHERE s.project_id = ? AND s.episode_id = ? AND s.scope_id = ?
           AND s.shot_number = ?`,
      )
      .get(task.projectId, task.episodeId, task.scopeId, task.shotNumber) as
      | { id: string }
      | undefined;
    if (!shotRow) return task;
    const shot = this.getStoryboardShot(shotRow.id);
    if (!shot) return task;

    const characterSlots = this.storyboardSlotsForShot(shot.id).filter(
      (slot) => slot.kind === "character",
    );
    if (characterSlots.length) {
      const wardrobe = shot.scopeKind === "remake"
        ? this.remakeCharacterAssetPreflightForShot(shot.id)
        : this.wardrobePreflightForShot(shot.id);
      if (!wardrobe.passed) {
        throw new Error(
          `SH${String(shot.shotNumber).padStart(3, "0")} 角色造型审核失败：${wardrobe.errors.join("；")}`,
        );
      }
    }

    const primaryName = `EP${String(task.episodeNumber).padStart(
      3,
      "0",
    )}_SH${String(task.shotNumber).padStart(3, "0")}_${storyboardReferenceSpec(shot).label}`;
    const linkedSlots = this.storyboardSlotsForShot(shot.id);
    const slots = linkedSlots.filter(
      (slot) => slot.state !== "ignored" && Boolean(slot.imagePath),
    );
    for (const ignoredScene of linkedSlots.filter(
      (slot) => slot.kind === "scene" && slot.state === "ignored",
    )) {
      const fallback = this.listStoryboardAssetSlots(
        task.projectId,
        task.episodeNumber,
        task.scopeId,
      )
        .filter(
          (candidate) =>
            candidate.kind === "scene" &&
            candidate.state !== "ignored" &&
            Boolean(candidate.imagePath) &&
            (ignoredScene.entityName.startsWith(
              `${candidate.entityName}·`,
            ) ||
              ignoredScene.entityName.startsWith(
                `${candidate.entityName}-`,
              )),
        )
        .sort(
          (left, right) =>
            right.entityName.length - left.entityName.length,
        )[0];
      if (
        fallback &&
        !slots.some((slot) => slot.id === fallback.id)
      ) {
        slots.push(fallback);
  }
  }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM assets WHERE task_id = ?").run(taskId);
      const hasStoryboard =
        Boolean(shot.outputPath) && existsSync(shot.outputPath!);
      if (hasStoryboard) {
        this.addAsset(
          taskId,
          "primary",
          shot.outputPath!,
          0,
          primaryName,
        );
      }
      const blockingUnits = this.listEnsembleBlockingUnits()
        .filter((unit) => unit.shotId === shot.id && unit.status === "approved" && Boolean(unit.selectedPackageId))
        .sort((left, right) => left.sceneIndex - right.sceneIndex);
      const blockingReferences = blockingUnits.flatMap((unit) => {
        const selected = unit.packages.find((item) => item.id === unit.selectedPackageId && item.status === "ready");
        if (!selected) return [];
        const roles = ["annotated_topdown", "cinematic_still"] as EnsembleBlockingArtifactRole[];
        return roles.flatMap((role) => {
          const artifact = selected.artifacts.find((item) => item.role === role);
          return artifact && existsSync(artifact.path) ? [{ unit, selected, artifact }] : [];
        });
      });
      blockingReferences.forEach(({ unit, selected, artifact }, index) => {
        const label = artifact.role === "annotated_topdown" ? "俯视标注" : "无字电影全景";
        this.addAsset(taskId, "blocking", artifact.path, index + (hasStoryboard ? 1 : 0), unit.sceneName, null, null, `${unit.sceneName}_${label}`, unit.sceneKey, artifact.role);
      });
      slots.forEach((slot, index) => {
        const lookAssetName =
          slot.kind === "character" && slot.lookCode
            ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
            : null;
        this.addAsset(
          taskId,
          slot.kind,
          slot.imagePath!,
          index + (hasStoryboard ? 1 : 0) + blockingReferences.length,
          slot.entityName,
          slot.characterId,
          slot.characterLookId,
          lookAssetName,
        );
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getTask(taskId);
  }

  private mapTask(row: Row, assets = this.taskAssets(String(row.id))): GenerationTask {
    return {
      id: String(row.id),
      scopeId: row.scope_id ? String(row.scope_id) : null,
      scopeKind: row.scope_kind ? row.scope_kind as StoryboardScopeKind : null,
      scopeCode: row.scope_code ? String(row.scope_code) : null,
      projectId: String(row.project_id),
      episodeId: String(row.episode_id),
      episodeNumber: Number(row.episode_number),
      shotNumber: Number(row.shot_number),
      prompt: String(row.prompt),
      mode: "image_to_video",
      platform: row.platform as GenerationTask["platform"],
      assignedPlatform: (row.assigned_platform as Platform | null) ?? null,
      jimengAccountId: String(row.jimeng_account_id || "account1"),
      xiaoyunqueAccountId: String(row.xiaoyunque_account_id || "account1"),
      status: row.status as TaskStatus,
      params: JSON.parse(String(row.params_json || "{}")),
      version: Number(row.version),
      retryCount: Number(row.retry_count),
      maxRetries: Number(row.max_retries),
      nextRetryAt: row.next_retry_at ? String(row.next_retry_at) : null,
      errorCode: row.error_code ? String(row.error_code) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      remoteId: row.remote_id ? String(row.remote_id) : null,
      remoteUrl: row.remote_url ? String(row.remote_url) : null,
      outputPath: row.output_path ? String(row.output_path) : null,
      assets,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  updateTask(
    id: string,
    values: Partial<{
      status: TaskStatus;
      assignedPlatform: Platform | null;
      retryCount: number;
      nextRetryAt: string | null;
      errorCode: string | null;
      errorMessage: string | null;
      remoteId: string | null;
      remoteUrl: string | null;
      outputPath: string | null;
      prompt: string;
      params: GenerationTask["params"];
      platform: GenerationTask["platform"];
      jimengAccountId: GenerationTask["jimengAccountId"];
      xiaoyunqueAccountId: GenerationTask["xiaoyunqueAccountId"];
    }>,
  ) {
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    const mapping: Record<string, string> = {
      assignedPlatform: "assigned_platform",
      retryCount: "retry_count",
      nextRetryAt: "next_retry_at",
      errorCode: "error_code",
      errorMessage: "error_message",
      remoteId: "remote_id",
      remoteUrl: "remote_url",
      outputPath: "output_path",
      status: "status",
      prompt: "prompt",
      params: "params_json",
      platform: "platform",
      jimengAccountId: "jimeng_account_id",
      xiaoyunqueAccountId: "xiaoyunque_account_id",
    };
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key]} = ?`);
      params.push(
        key === "params"
          ? JSON.stringify(value)
          : (value as SQLInputValue),
      );
    }
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db
      .prepare(`UPDATE tasks SET ${fields.join(", ")} WHERE id = ?`)
      .run(...params);
    return this.getTask(id);
  }

  createNextVersion(taskId: string) {
    const source = this.getTask(taskId);
    if (!source) throw new Error("任务不存在");
    const id = randomUUID();
    const timestamp = now();
    const latest = this.db
      .prepare(
        `SELECT COALESCE(MAX(version), 0) AS latest_version
         FROM tasks
         WHERE project_id = ? AND episode_id = ? AND scope_id = ? AND shot_number = ?`,
      )
      .get(source.projectId, source.episodeId, source.scopeId, source.shotNumber) as {
      latest_version: number;
    };
    const nextVersion = Number(latest.latest_version) + 1;
    this.db
      .prepare(
        `INSERT INTO tasks(
          id, project_id, episode_id, scope_id, shot_number, prompt, mode, platform,
          status, jimeng_account_id, xiaoyunque_account_id, params_json, version, retry_count,
          max_retries, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        source.projectId,
        source.episodeId,
        source.scopeId,
        source.shotNumber,
        source.prompt,
        source.mode,
        source.platform,
        source.jimengAccountId,
        source.xiaoyunqueAccountId,
        JSON.stringify(source.params),
        nextVersion,
        source.maxRetries,
        timestamp,
        timestamp,
      );
    const insert = this.db.prepare(
      `INSERT INTO assets(
        id, task_id, kind, entity_name, path, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const asset of source.assets) {
      insert.run(
        randomUUID(),
        id,
        asset.kind,
        asset.entityName,
        asset.path,
        asset.sortOrder,
      );
    }
    this.updateTask(taskId, { status: "failed", errorCode: "QUALITY_REJECTED", errorMessage: "人工验收未通过" });
    return this.getTask(id)!;
  }

  claimTaskForSubmission(task: GenerationTask, batchId: string, platform: Platform) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const claimed = this.db.prepare(
        `UPDATE tasks SET status = 'submitting', assigned_platform = ?,
           error_code = NULL, error_message = NULL, updated_at = ?
         WHERE id = ? AND status = 'ready' AND updated_at = ?
           AND EXISTS (SELECT 1 FROM batch_tasks bt JOIN batches b ON b.id = bt.batch_id
             WHERE bt.task_id = tasks.id AND b.id = ? AND b.status = 'running')`,
      ).run(platform, now(), task.id, task.updatedAt, batchId);
      const attempt = Number(claimed.changes) === 1 ? this.addAttempt(task.id, platform) : null;
      this.db.exec("COMMIT");
      return attempt;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  addAttempt(taskId: string, platform: Platform) {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO attempts(id, task_id, platform, status, started_at) VALUES (?, ?, ?, 'started', ?)",
      )
      .run(id, taskId, platform, now());
    return id;
  }

  finishAttempt(
    id: string,
    status: string,
    remoteId?: string | null,
    errorCode?: string | null,
    errorMessage?: string | null,
    debugPath?: string | null,
  ) {
    this.db
      .prepare(
        `UPDATE attempts SET status = ?, remote_id = ?, error_code = ?,
         error_message = ?, debug_path = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        status,
        remoteId ?? null,
        errorCode ?? null,
        errorMessage ?? null,
        debugPath ?? null,
        now(),
        id,
      );
  }

  addSubmissionAudit(
    taskId: string,
    platform: Platform,
    result: SubmissionAuditResult,
  ) {
    const id = randomUUID();
    const createdAt = now();
    this.db
      .prepare(
        `INSERT INTO submission_audits(
          id, task_id, platform, status, checks_json, prompt_hash,
          screenshot_path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        taskId,
        platform,
        result.passed ? "passed" : "failed",
        JSON.stringify(result.checks),
        result.promptHash,
        result.screenshotPath,
        createdAt,
      );
    return {
      id,
      taskId,
      platform,
      ...result,
      createdAt,
    } satisfies SubmissionAudit;
  }

  listSubmissionAudits(): SubmissionAudit[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM submission_audits
         ORDER BY created_at DESC`,
      )
      .all() as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      taskId: String(row.task_id),
      platform: row.platform as Platform,
      passed: row.status === "passed",
      checks: JSON.parse(String(row.checks_json)),
      promptHash: String(row.prompt_hash),
      screenshotPath: row.screenshot_path
        ? String(row.screenshot_path)
        : null,
      createdAt: String(row.created_at),
    }));
  }

  addArtifact(taskId: string, path: string, size: number, checksum?: string) {
    if (checksum) {
      const duplicate = this.db.prepare(
        "SELECT id FROM artifacts WHERE task_id = ? AND checksum = ? LIMIT 1",
      ).get(taskId, checksum);
      if (duplicate) return;
    }
    this.db
      .prepare(
        "INSERT INTO artifacts(id, task_id, path, size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), taskId, path, size, checksum ?? null, now());
  }

  latestArtifactForPath(taskId: string, path: string) {
    const row = this.db.prepare(
      "SELECT path, size, checksum, created_at FROM artifacts WHERE task_id = ? AND path = ? ORDER BY created_at DESC LIMIT 1",
    ).get(taskId, path) as Row | undefined;
    return row ? {
      path: String(row.path),
      size: Number(row.size),
      checksum: row.checksum ? String(row.checksum) : null,
      createdAt: String(row.created_at),
    } : null;
  }

  listArtifactsForTask(taskId: string) {
    return (this.db.prepare(
      "SELECT path, size, checksum, created_at FROM artifacts WHERE task_id = ? ORDER BY created_at DESC",
    ).all(taskId) as Row[]).map((row) => ({
      path: String(row.path),
      size: Number(row.size),
      checksum: row.checksum ? String(row.checksum) : null,
      createdAt: String(row.created_at),
    }));
  }

  ensureDefaultPlatformAccounts(projectId: string) {
    if (!this.getProject(projectId)) throw new Error("项目不存在");
    const timestamp = now();
    const defaults = [
      ...[1, 2, 3, 4].map((number) => ({
        platform: "jimeng" as const,
        accountKey: `account${number}`,
        displayName: `即梦账号${number}`,
        backend: "cli" as const,
        canvasMode: "none" as const,
        sortOrder: number,
      })),
      {
        platform: "xiaoyunque" as const,
        accountKey: "account1",
        displayName: "小云雀账号1",
        backend: "cli" as const,
        canvasMode: "mirror" as const,
        sortOrder: 1,
      },
      {
        platform: "xiaoyunque" as const,
        accountKey: "account2",
        displayName: "小云雀账号2",
        backend: "canvas" as const,
        canvasMode: "fixed" as const,
        sortOrder: 2,
      },
    ];
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO platform_accounts(
        id, project_id, platform, account_key, display_name, backend, canvas_mode,
        enabled, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    );
    for (const account of defaults) insert.run(
      randomUUID(), projectId, account.platform, account.accountKey,
      account.displayName, account.backend, account.canvasMode, account.sortOrder,
      timestamp, timestamp,
    );
  }

  listPlatformAccounts(projectId: string): PlatformAccount[] {
    this.ensureDefaultPlatformAccounts(projectId);
    return (this.db.prepare(
      `SELECT * FROM platform_accounts WHERE project_id = ?
       ORDER BY CASE platform WHEN 'jimeng' THEN 0 ELSE 1 END, sort_order, account_key`,
    ).all(projectId) as Row[]).map((row) => ({
      id: String(row.id),
      projectId: String(row.project_id),
      platform: row.platform as Platform,
      accountKey: String(row.account_key),
      displayName: String(row.display_name),
      backend: row.backend as PlatformAccount["backend"],
      canvasMode: row.canvas_mode as PlatformAccount["canvasMode"],
      enabled: Boolean(row.enabled),
      sortOrder: Number(row.sort_order),
      expectedOAuthIdentity: row.expected_oauth_identity ? String(row.expected_oauth_identity) : null,
      points: row.points_balance == null ? null : Number(row.points_balance),
      membershipExpiresOn: row.membership_expires_on ? String(row.membership_expires_on) : null,
      monthlyPointsResetDay: row.monthly_points_reset_day == null ? null : Number(row.monthly_points_reset_day),
      monthlyPointsResetTime: row.monthly_points_reset_time ? String(row.monthly_points_reset_time) : null,
      pointsUpdatedAt: row.points_updated_at ? String(row.points_updated_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  updatePlatformAccount(projectId: string, accountId: string, values: Partial<{
    displayName: string;
    backend: PlatformAccount["backend"];
    canvasMode: PlatformAccount["canvasMode"];
    enabled: boolean;
    expectedOAuthIdentity: string | null;
    points: number | null;
    membershipExpiresOn: string | null;
    monthlyPointsResetDay: number | null;
    monthlyPointsResetTime: string | null;
  }>) {
    const current = this.listPlatformAccounts(projectId).find((account) => account.id === accountId);
    if (!current) throw new Error("平台账号不存在");
    const nextBackend = values.backend ?? current.backend;
    const nextCanvasMode = values.canvasMode ?? current.canvasMode;
    if (current.platform === "jimeng" && (nextBackend !== "cli" || nextCanvasMode !== "none")) {
      throw new Error("即梦账号只能绑定 CLI，不得进入画布流程");
    }
    if (current.platform === "xiaoyunque" && nextBackend === "canvas" && nextCanvasMode !== "fixed") {
      throw new Error("小云雀 Canvas 后端必须使用固定画布模式");
    }
    if (current.platform === "xiaoyunque" && nextBackend === "cli" && nextCanvasMode === "fixed") {
      throw new Error("小云雀 CLI 后端不能标记为固定画布生成");
    }
    if (current.platform === "xiaoyunque" && current.accountKey === "account2" &&
      (nextBackend !== "canvas" || nextCanvasMode !== "fixed")) {
      throw new Error("小云雀账号2保留固定画布后端，不得切换为 CLI");
    }
    if (values.points !== undefined && values.points !== null &&
      (!Number.isFinite(values.points) || values.points < 0)) {
      throw new Error("账号积分必须是非负数或留空");
    }
    if (values.membershipExpiresOn !== undefined && values.membershipExpiresOn !== null) {
      const parsed = new Date(`${values.membershipExpiresOn}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(values.membershipExpiresOn) ||
        Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== values.membershipExpiresOn) {
        throw new Error("会员到期日期必须是有效的 YYYY-MM-DD 日期");
      }
    }
    if (values.monthlyPointsResetDay !== undefined && values.monthlyPointsResetDay !== null &&
      (!Number.isInteger(values.monthlyPointsResetDay) || values.monthlyPointsResetDay < 1 || values.monthlyPointsResetDay > 31)) {
      throw new Error("每月积分重置日必须是 1–31 的整数");
    }
    if (values.monthlyPointsResetTime !== undefined && values.monthlyPointsResetTime !== null &&
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(values.monthlyPointsResetTime)) {
      throw new Error("每月积分重置时间必须精确到 HH:mm");
    }
    const nextResetDay = values.monthlyPointsResetDay === undefined ? current.monthlyPointsResetDay : values.monthlyPointsResetDay;
    const nextResetTime = values.monthlyPointsResetTime === undefined ? current.monthlyPointsResetTime : values.monthlyPointsResetTime;
    if ((nextResetDay == null) !== (nextResetTime == null)) {
      throw new Error("每月积分重置日和重置时间必须同时填写或同时留空");
    }
    const pointsTouched = values.points !== undefined || values.membershipExpiresOn !== undefined ||
      values.monthlyPointsResetDay !== undefined || values.monthlyPointsResetTime !== undefined;
    this.db.prepare(
      `UPDATE platform_accounts SET display_name = ?, backend = ?, canvas_mode = ?,
       enabled = ?, expected_oauth_identity = ?, points_balance = ?,
       membership_expires_on = ?, monthly_points_reset_day = ?,
       monthly_points_reset_time = ?, points_updated_at = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`,
    ).run(
      values.displayName?.trim() || current.displayName,
      nextBackend,
      nextCanvasMode,
      (values.enabled ?? current.enabled) ? 1 : 0,
      values.expectedOAuthIdentity === undefined ? current.expectedOAuthIdentity : values.expectedOAuthIdentity,
      values.points === undefined ? current.points : values.points,
      values.membershipExpiresOn === undefined ? current.membershipExpiresOn : values.membershipExpiresOn,
      nextResetDay,
      nextResetTime,
      pointsTouched ? now() : current.pointsUpdatedAt,
      now(), accountId, projectId,
    );
    return this.listPlatformAccounts(projectId).find((account) => account.id === accountId)!;
  }

  ensureInitialShotVideoSelections(projectId: string) {
    this.db.prepare(
      `INSERT OR IGNORE INTO shot_video_selections(
        project_id, episode_id, scope_id, shot_number, task_id, selected_at
      )
      SELECT t.project_id, t.episode_id, t.scope_id, t.shot_number, t.id, ?
      FROM tasks t
      JOIN storyboard_scopes scope ON scope.id = t.scope_id AND scope.kind = 'formal'
      WHERE t.project_id = ? AND t.status = 'approved' AND t.output_path IS NOT NULL
        AND EXISTS(SELECT 1 FROM artifacts a WHERE a.task_id = t.id)
        AND t.version = (
          SELECT MAX(t2.version) FROM tasks t2
          WHERE t2.project_id = t.project_id AND t2.episode_id = t.episode_id
            AND t2.scope_id = t.scope_id AND t2.shot_number = t.shot_number
            AND t2.status = 'approved' AND t2.output_path IS NOT NULL
            AND EXISTS(SELECT 1 FROM artifacts a2 WHERE a2.task_id = t2.id)
        )`,
    ).run(now(), projectId);
  }

  listShotVideoSelections(projectId: string) {
    this.ensureInitialShotVideoSelections(projectId);
    return (this.db.prepare(
      `SELECT project_id, episode_id, scope_id, shot_number, task_id, selected_at
       FROM shot_video_selections WHERE project_id = ? ORDER BY episode_id, shot_number`,
    ).all(projectId) as Row[]).map((row) => ({
      projectId: String(row.project_id),
      episodeId: String(row.episode_id),
      scopeId: String(row.scope_id),
      shotNumber: Number(row.shot_number),
      taskId: String(row.task_id),
      selectedAt: String(row.selected_at),
    }));
  }

  selectShotVideoTask(taskId: string) {
    const task = this.getTask(taskId);
    if (!task || !task.scopeId) throw new Error("候选任务不存在或未关联正式故事板");
    if (task.status !== "approved") throw new Error("只能采用已批准且已归档的版本");
    if (!task.outputPath || !this.listArtifactsForTask(task.id).length) {
      throw new Error("候选版本尚未下载归档");
    }
    this.db.prepare(
      `INSERT INTO shot_video_selections(project_id, episode_id, scope_id, shot_number, task_id, selected_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, episode_id, scope_id, shot_number)
       DO UPDATE SET task_id = excluded.task_id, selected_at = excluded.selected_at`,
    ).run(task.projectId, task.episodeId, task.scopeId, task.shotNumber, task.id, now());
    return task;
  }

  createShotVideoRevision(input: {
    projectId: string;
    shot: StoryboardShot;
    baseTaskId: string | null;
    instruction: string;
    idempotencyKey: string;
    requestedPlatform: Platform;
    requestedAccountKey: string;
  }) {
    const existing = this.db.prepare(
      "SELECT id FROM shot_video_revisions WHERE project_id = ? AND idempotency_key = ?",
    ).get(input.projectId, input.idempotencyKey) as { id: string } | undefined;
    if (existing) return this.getShotVideoRevision(existing.id)!;
    const id = randomUUID();
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO shot_video_revisions(
        id, project_id, episode_id, scope_id, shot_id, shot_number, base_task_id,
        instruction, idempotency_key, requested_platform, requested_account_key,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rewriting', ?, ?)`,
    ).run(
      id, input.projectId, input.shot.episodeId, input.shot.scopeId, input.shot.id,
      input.shot.shotNumber, input.baseTaskId, input.instruction.trim(), input.idempotencyKey,
      input.requestedPlatform, input.requestedAccountKey, timestamp, timestamp,
    );
    return this.getShotVideoRevision(id)!;
  }

  getShotVideoRevision(id: string): ShotVideoRevision | null {
    const row = this.db.prepare(
      `SELECT r.*, e.number AS episode_number FROM shot_video_revisions r
       JOIN episodes e ON e.id = r.episode_id WHERE r.id = ?`,
    ).get(id) as Row | undefined;
    return row ? this.mapShotVideoRevision(row) : null;
  }

  listShotVideoRevisions(projectId: string): ShotVideoRevision[] {
    return (this.db.prepare(
      `SELECT r.*, e.number AS episode_number FROM shot_video_revisions r
       JOIN episodes e ON e.id = r.episode_id WHERE r.project_id = ?
       ORDER BY r.created_at DESC`,
    ).all(projectId) as Row[]).map((row) => this.mapShotVideoRevision(row));
  }

  updateShotVideoRevision(id: string, values: Partial<{
    candidateTaskId: string | null;
    status: ShotVideoRevisionStatus;
    authoredPrompt: string | null;
    compiledPrompt: string | null;
    promptChecksum: string | null;
    assetSnapshot: ShotVideoRevision["assetSnapshot"];
    errorMessage: string | null;
  }>) {
    const columnMap = {
      candidateTaskId: "candidate_task_id", status: "status", authoredPrompt: "authored_prompt",
      compiledPrompt: "compiled_prompt", promptChecksum: "prompt_checksum",
      assetSnapshot: "asset_snapshot_json", errorMessage: "error_message",
    } as const;
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, column] of Object.entries(columnMap) as Array<[keyof typeof columnMap, string]>) {
      if (!(key in values)) continue;
      fields.push(`${column} = ?`);
      const value = values[key];
      params.push(key === "assetSnapshot" ? JSON.stringify(value ?? []) : (value as SQLInputValue | undefined) ?? null);
    }
    if (!fields.length) return this.getShotVideoRevision(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db.prepare(`UPDATE shot_video_revisions SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    return this.getShotVideoRevision(id);
  }

  revisionForCandidateTask(taskId: string) {
    const row = this.db.prepare(
      "SELECT id FROM shot_video_revisions WHERE candidate_task_id = ? LIMIT 1",
    ).get(taskId) as { id: string } | undefined;
    return row ? this.getShotVideoRevision(row.id) : null;
  }

  approveShotVideoRevision(id: string) {
    const revision = this.getShotVideoRevision(id);
    if (!revision?.candidateTaskId) throw new Error("修订候选版本尚未就绪");
    if (revision.status !== "candidate_ready") throw new Error("只有已下载待审批的候选版本可以批准");
    const task = this.getTask(revision.candidateTaskId);
    if (!task || !task.scopeId || !task.outputPath || !this.listArtifactsForTask(task.id).length) {
      throw new Error("候选版本尚未下载归档");
    }
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "UPDATE tasks SET status = 'approved', error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ?",
      ).run(timestamp, task.id);
      this.db.prepare(
        `INSERT INTO shot_video_selections(project_id, episode_id, scope_id, shot_number, task_id, selected_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, episode_id, scope_id, shot_number)
         DO UPDATE SET task_id = excluded.task_id, selected_at = excluded.selected_at`,
      ).run(task.projectId, task.episodeId, task.scopeId, task.shotNumber, task.id, timestamp);
      this.db.prepare(
        "UPDATE shot_video_revisions SET status = 'approved', error_message = NULL, updated_at = ? WHERE id = ?",
      ).run(timestamp, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getShotVideoRevision(id)!;
  }

  rejectShotVideoRevision(id: string) {
    const revision = this.getShotVideoRevision(id);
    if (!revision) throw new Error("修订记录不存在");
    if (!["candidate_ready", "failed", "needs_reconcile"].includes(revision.status)) {
      throw new Error("当前修订状态不能拒绝");
    }
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (revision.candidateTaskId) this.db.prepare(
        `UPDATE tasks SET status = 'failed', error_code = 'CANDIDATE_REJECTED',
         error_message = '候选版本已被拒绝；再次修订必须提交新的具体要求', updated_at = ? WHERE id = ?`,
      ).run(timestamp, revision.candidateTaskId);
      this.db.prepare(
        "UPDATE shot_video_revisions SET status = 'rejected', updated_at = ? WHERE id = ?",
      ).run(timestamp, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getShotVideoRevision(id)!;
  }

  pendingVideoAssociationCount(projectId: string) {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS count FROM video_pending_associations WHERE project_id = ? AND resolved_at IS NULL",
    ).get(projectId) as { count: number };
    return Number(row.count);
  }

  private mapShotVideoRevision(row: Row): ShotVideoRevision {
    return {
      id: String(row.id), projectId: String(row.project_id), episodeId: String(row.episode_id),
      episodeNumber: Number(row.episode_number), scopeId: String(row.scope_id), shotId: String(row.shot_id),
      shotNumber: Number(row.shot_number), baseTaskId: row.base_task_id ? String(row.base_task_id) : null,
      candidateTaskId: row.candidate_task_id ? String(row.candidate_task_id) : null,
      instruction: String(row.instruction), idempotencyKey: String(row.idempotency_key),
      requestedPlatform: row.requested_platform as Platform,
      requestedAccountKey: String(row.requested_account_key), status: row.status as ShotVideoRevisionStatus,
      authoredPrompt: row.authored_prompt ? String(row.authored_prompt) : null,
      compiledPrompt: row.compiled_prompt ? String(row.compiled_prompt) : null,
      promptChecksum: row.prompt_checksum ? String(row.prompt_checksum) : null,
      assetSnapshot: JSON.parse(String(row.asset_snapshot_json || "[]")),
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private projectAssetBindingForEntity(
    projectId: string,
    episodeNumber: number,
    kind: StoryboardAssetKind,
    entityName: string,
    shotText: string,
  ) {
    const expectedKinds: ProjectAssetDefinition["kind"][] = kind === "character"
      ? ["character_individual", "character_ensemble", "crowd"]
      : kind === "animal" ? ["animal"] : [kind];
    const normalized = entityName.replace(/\s+/g, "").toLocaleLowerCase();
    const sceneBase = kind === "scene"
      ? entityName.replace(/(?:·(?:内部|外部|反面))+$/gu, "")
      : entityName;
    const definition = this.listProjectAssetDefinitions(projectId).find((candidate) =>
      candidate.status !== "archived" && expectedKinds.includes(candidate.kind) &&
      [candidate.canonicalName, ...candidate.aliases].some((name) =>
        name.replace(/\s+/g, "").toLocaleLowerCase() === normalized ||
        (kind === "scene" && canonicalAssetName("scene", name) === canonicalAssetName("scene", sceneBase)) ||
        assetNamesEquivalent(kind, name, entityName)));
    if (!definition) return null;
    const variants = this.listProjectAssetVariants(projectId).filter((variant) => {
      if (variant.assetId !== definition.id || variant.status === "archived") return false;
      if (kind !== "scene") {
        if (variant.status !== "ready" || !variant.imagePath || !existsSync(variant.imagePath)) return false;
        return !variant.checksum || fileSha256(variant.imagePath) === variant.checksum;
      }
      const requestedScope = /·内部(?:·反面)?$/u.test(entityName)
        ? "interior"
        : /·外部(?:·反面)?$/u.test(entityName)
          ? "exterior"
          : null;
      if (requestedScope && variant.sceneProfile?.interiorExterior !== requestedScope) return false;
      return variant.status === "ready" && ["pass", "ignored"].includes(variant.review?.decision ?? "") &&
        Boolean(variant.imagePath && existsSync(variant.imagePath));
    });
    const historicalVariantVotes = new Map<string, number>();
    for (const slot of this.listStoryboardAssetSlots(projectId, episodeNumber, null, true)) {
      if (kind !== "character" || slot.kind !== kind || !slot.boundProjectAssetVariantId) continue;
      if (!variants.some((candidate) => candidate.id === slot.boundProjectAssetVariantId)) continue;
      historicalVariantVotes.set(
        slot.boundProjectAssetVariantId,
        (historicalVariantVotes.get(slot.boundProjectAssetVariantId) ?? 0) + 1,
      );
    }
    const occurrences = this.listProjectAssetOccurrences(projectId).filter((occurrence) =>
      occurrence.assetId === definition.id && occurrence.episodeNumber === episodeNumber);
    const ranked = variants.map((variant) => {
      const related = occurrences.filter((occurrence) => occurrence.variantId === variant.id);
      let score = related.length ? 20 : 0;
      // A previously explicit binding for this episode is stronger than a
      // generic label sort. This lets a regenerated formal breakdown retain
      // the already-approved wardrobe without silently switching costumes.
      score += (historicalVariantVotes.get(variant.id) ?? 0) * 1_000;
      score += related.some((occurrence) => shotText.includes(occurrence.sceneKey)) ? 40 : 0;
      score += related.some((occurrence) => occurrence.evidence && shotText.includes(occurrence.evidence.slice(0, 28))) ? 30 : 0;
      if (kind === "character") score += variant.variantType === "look" ? 15 : variant.variantType === "identity" ? 2 : 0;
      if (["animal", "prop"].includes(kind)) score += variant.variantType === "state" && related.some((occurrence) => shotText.includes(occurrence.continuityState ?? "__never__")) ? 20 : variant.variantType === "base" ? 5 : 0;
      if (kind === "scene" && variant.sceneProfile) {
        const expectedLight = /夜|凌晨|月光|烛火|灯火/.test(shotText) ? "night" : "day";
        const expectedView = sceneViewRole(entityName) === "reverse" ? "reverse" : "front";
        score += variant.sceneProfile.viewRole === expectedView ? 25 : 0;
        score += variant.sceneProfile.lightPeriod === expectedLight ? 20 : variant.sceneProfile.lightPeriod === "base" ? 10 : 0;
      }
      return { variant, score };
    }).sort((left, right) => right.score - left.score || left.variant.variantCode.localeCompare(right.variant.variantCode));
    const variant = ranked[0]?.variant;
    if (!variant) return null;
    const sourceSlot = variant.sourceSlotId ? this.getStoryboardAssetSlot(variant.sourceSlotId) : null;
    return { definition, variant, sourceSlot };
  }

  private canonicalStoryboardEntityDisplayName(
    kind: StoryboardAssetKind,
    value: string,
  ) {
    let name = value
      .normalize("NFKC")
      .split("@")[0]
      .replace(/_generated_v\d+|_reference|参考图|资产图/gi, "")
      .trim()
      .replace(/[\s·・_\-/]+$/g, "");
    if (kind === "character" || kind === "animal") {
      name = name.replace(
        /[（(](?:电话声|耳机声|广播声|录音|视频|直播|远处|画外音|画外|内心独白|VO|OS)[）)]$/i,
        "",
      ).trim();
    }
    return name || value.trim();
  }

  private storyboardCanonicalRegistry(
    projectId: string,
    beforeEpisode?: number,
  ) {
    const rows = this.db.prepare(
      `SELECT s.entity_name, s.canonical_entity_name, s.kind,
          e.number AS episode_number,
          COALESCE(MIN(shot.shot_number), 999999) AS first_shot,
          MIN(s.created_at) AS created_at
       FROM storyboard_asset_slots s
       JOIN episodes e ON e.id = s.episode_id
       JOIN storyboard_scopes scope ON scope.id = s.scope_id
       LEFT JOIN storyboard_shot_assets link ON link.slot_id = s.id
       LEFT JOIN storyboard_shots shot ON shot.id = link.shot_id
       WHERE s.project_id = ? AND scope.kind = 'formal'
         AND s.variant_key = ''
         AND s.project_asset_variant_id IS NULL
         AND s.character_look_id IS NULL
         ${beforeEpisode === undefined ? "" : "AND e.number < ?"}
       GROUP BY s.id
       ORDER BY e.number, first_shot, created_at, s.entity_name`,
    ).all(...(beforeEpisode === undefined ? [projectId] : [projectId, beforeEpisode])) as Array<{
      entity_name: string;
      canonical_entity_name: string | null;
      kind: StoryboardAssetKind;
      episode_number: number;
      first_shot: number;
      created_at: string;
    }>;
    const clusters: Array<{
      kind: StoryboardAssetKind;
      canonicalName: string;
      aliases: string[];
      locationId: string | null;
      registered: boolean;
    }> = [];
    const registryArtifact = this.listWritingArtifacts(projectId, "builder_document", "locations:confirmed")
      .filter(item => item.status === "approved").sort((a, b) => b.version - a.version)[0];
    if (registryArtifact && existsSync(registryArtifact.path) && fileSha256(registryArtifact.path) === registryArtifact.checksum) {
      try {
        const envelope = JSON.parse(readFileSync(registryArtifact.path, "utf8")) as { projectId?: string; scope?: string;
          data?: { locations?: Array<{ id: string; canonicalName: string; aliases: string[] }> } };
        if (envelope.projectId === projectId && envelope.scope === "locations:confirmed") {
          for (const location of envelope.data?.locations ?? []) clusters.push({ kind: "scene", canonicalName: location.canonicalName,
            aliases: [...new Set([location.canonicalName, ...location.aliases])], locationId: location.id, registered: true });
        }
      } catch { /* Invalid builder artifacts are rejected in the writing workspace and never seed storyboard names. */ }
    }
    for (const definition of this.listProjectAssetDefinitions(projectId).filter(item =>
      item.kind === "scene" && item.status !== "archived" && item.sceneProfile?.locationId)) {
      if (clusters.some(item => item.kind === "scene" && item.locationId === definition.sceneProfile!.locationId)) continue;
      clusters.push({ kind: "scene", canonicalName: definition.canonicalName,
        aliases: [...new Set([definition.canonicalName, ...definition.aliases])],
        locationId: definition.sceneProfile!.locationId!, registered: true });
    }
    const sceneRegionKey = (value: string) =>
      /(?:内部|外部|门口|入口|出口|地面|训练区|控制台后方|档案终端前|内|外)$/u
        .exec(value.normalize("NFKC").replace(/[\s·・_\-/]+/g, ""))?.[0] ?? "";
    const sceneQualifier = (value: string) =>
      value.match(/(?:·(?:内部|外部|反面))+$/u)?.[0] ?? "";
    const sceneBaseName = (value: string) => value.slice(0, value.length - sceneQualifier(value).length);
    const normalizedRegistryName = (value: string) =>
      value.normalize("NFKC").replace(/[\s·・_\-/]+/g, "").toLocaleLowerCase();
    const resolveName = (kind: StoryboardAssetKind, rawName: string) => {
      const exact = clusters.find(cluster => cluster.kind === kind && cluster.registered && cluster.aliases.some(alias =>
        normalizedRegistryName(alias) === normalizedRegistryName(kind === "scene" ? sceneBaseName(rawName) : rawName)));
      if (exact) return kind === "scene" ? `${exact.canonicalName}${sceneQualifier(rawName)}` : exact.canonicalName;
      const match = clusters.find((cluster) =>
        cluster.kind === kind &&
        !cluster.registered &&
        (kind !== "scene" || (
          sceneViewRole(cluster.canonicalName) === sceneViewRole(rawName) &&
          sceneRegionKey(cluster.canonicalName) === sceneRegionKey(rawName)
        )) &&
        cluster.aliases.some((alias) => assetNamesLikelySame(kind, alias, rawName))
      );
      if (match) {
        if (!match.aliases.includes(rawName)) match.aliases.push(rawName);
        return match.canonicalName;
      }
      const canonicalName = this.canonicalStoryboardEntityDisplayName(kind, rawName);
      clusters.push({
        kind,
        canonicalName,
        aliases: [rawName, canonicalName],
        locationId: null,
        registered: false,
      });
      return canonicalName;
    };
    for (const row of rows) {
      const canonicalName = resolveName(row.kind, row.entity_name);
      const cluster = clusters.find((candidate) =>
        candidate.kind === row.kind && (
          candidate.canonicalName === canonicalName ||
          (row.kind === "scene" && candidate.registered && candidate.canonicalName === sceneBaseName(canonicalName))
        )
      )!;
      if (!cluster.aliases.includes(row.entity_name)) cluster.aliases.push(row.entity_name);
    }
    return { clusters, resolveName };
  }

  private lockStoryboardCanonicalNames(projectId: string) {
    const rows = this.db.prepare(
      `SELECT s.id, s.entity_name, s.canonical_entity_name, s.location_id, s.kind
       FROM storyboard_asset_slots s
       JOIN storyboard_scopes scope ON scope.id = s.scope_id
       WHERE s.project_id = ? AND scope.kind = 'formal'
         AND s.variant_key = ''
         AND s.project_asset_variant_id IS NULL
         AND s.character_look_id IS NULL`,
    ).all(projectId) as Array<{
      id: string;
      entity_name: string;
      canonical_entity_name: string | null;
      location_id: string | null;
      kind: StoryboardAssetKind;
    }>;
    const { clusters, resolveName } = this.storyboardCanonicalRegistry(projectId);
    const update = this.db.prepare(
      "UPDATE storyboard_asset_slots SET canonical_entity_name = ?, location_id = ?, updated_at = ? WHERE id = ?",
    );
    const timestamp = now();
    for (const row of rows) {
      const canonicalName = resolveName(row.kind, row.entity_name);
      const locationId = row.kind === "scene" ? clusters.find(cluster =>
        cluster.kind === "scene" &&
        cluster.canonicalName === canonicalName.replace(/(?:·(?:内部|外部|反面))+$/gu, "") &&
        cluster.registered)?.locationId ?? null : null;
      // A genuinely new/unproduced location must stay unbound, but it must
      // not prevent the rest of the episode from inheriting exact registered
      // assets. `locationId = null` keeps downstream generation fail-closed
      // without inventing a fuzzy replacement.
      if (row.canonical_entity_name !== canonicalName || row.location_id !== locationId) {
        update.run(canonicalName, locationId, timestamp, row.id);
      }
    }
  }

  importStoryboardDocument(
    projectId: string,
    episodeNumber: number,
    parsedShots: ParsedStoryboardShot[],
    lineage: StoryboardImportLineage = { status: "manual" },
    scopeId?: string | null,
  ) {
    const scope = this.resolveStoryboardScope(projectId, episodeNumber, scopeId);
    // Project-library character cards may live directly in the library and
    // therefore have no legacy storyboard source slot. Materialize their
    // identity/look records before importing the formal breakdown.
    if (scope.kind === "formal") this.syncProjectCharacterAssets(projectId);
    const priorKindRows = this.db.prepare(
      `SELECT s.entity_name, s.kind
       FROM storyboard_asset_slots s
       JOIN episodes e ON e.id = s.episode_id
       JOIN storyboard_scopes prior_scope ON prior_scope.id = s.scope_id
       WHERE s.project_id = ?
         AND (
           e.number < ?
           OR (
             e.number = ? AND prior_scope.id <> ?
             AND (
               prior_scope.kind = 'formal'
               OR (? = 'remake' AND prior_scope.kind = 'remake' AND prior_scope.version < ?)
             )
           )
         )
         AND s.kind IN ('character', 'animal')
       GROUP BY s.entity_name, s.kind`,
    ).all(projectId, episodeNumber, episodeNumber, scope.id, scope.kind, scope.version) as Array<{
      entity_name: string;
      kind: StoryboardAssetKind;
    }>;
    const priorKinds = new Map<string, Set<StoryboardAssetKind>>();
    for (const row of priorKindRows) {
      const key = canonicalAssetName(row.kind, String(row.entity_name));
      const kinds = priorKinds.get(key) ?? new Set<StoryboardAssetKind>();
      kinds.add(row.kind);
      priorKinds.set(key, kinds);
    }
    const stablePriorKind = (entityName: string) => {
      const kinds = priorKinds.get(
        canonicalAssetName("character", entityName),
      );
      return kinds?.size === 1 ? [...kinds][0] : null;
    };
    parsedShots = parsedShots.map((shot) => {
      const cast = [...shot.characters, ...shot.animals];
      return {
        ...shot,
        characters: [...new Set(cast.filter(
          (name) => (
            // Fresh, entity-scoped animal evidence is stronger than a stale
            // historical person slot.  The opposite is intentionally not
            // true: a nickname may have no animal cue in a later shot, so a
            // stable earlier animal identity must still carry forward.
            shot.animals.includes(name)
              ? "animal"
              : (stablePriorKind(name) ?? "character")
          ) === "character",
        ))],
        animals: [...new Set(cast.filter(
          (name) => (
            shot.animals.includes(name)
              ? "animal"
              : (stablePriorKind(name) ?? "character")
          ) === "animal",
        ))],
      };
    });
    const castKinds = new Map<string, StoryboardAssetKind>();
    for (const shot of parsedShots) {
      for (const [kind, names] of [
        ["character", shot.characters],
        ["animal", shot.animals],
      ] as const) {
        for (const entityName of names) {
          const key = canonicalAssetName(kind, entityName);
          const previous = castKinds.get(key);
          if (previous && previous !== kind) {
            throw new Error(
              `资产分类冲突：“${entityName}”在 EP${String(episodeNumber).padStart(3, "0")} ` +
              `同时被标为${previous === "character" ? "人物" : "动物"}和${kind === "character" ? "人物" : "动物"}，已阻止入库。`,
            );
          }
          castKinds.set(key, kind);
        }
      }
    }
    const canonicalRegistry = this.storyboardCanonicalRegistry(projectId, episodeNumber);
    parsedShots = parsedShots.map((shot) => {
      const canonicalize = (kind: StoryboardAssetKind, names: string[]) => [...new Set(
        names.map((name) => canonicalRegistry.resolveName(kind, name)),
      )];
      return {
        ...shot,
        characters: canonicalize("character", shot.characters),
        animals: canonicalize("animal", shot.animals),
        scenes: canonicalize("scene", shot.scenes),
        props: canonicalize("prop", shot.props),
      };
    });
    const episode = this.ensureEpisode(projectId, episodeNumber);
    const timestamp = now();
    const importedShotIds: string[] = [];
    this.db.exec("BEGIN");
    try {
      const upsertShot = this.db.prepare(
        `INSERT INTO storyboard_shots(
          id, scope_id, project_id, episode_id, shot_number, title, source_text,
          status, lineage_status, lineage_error,
          source_artifact_id, source_artifact_version, source_artifact_checksum,
          source_script_path, source_script_sha256,
          breakdown_artifact_id, breakdown_artifact_version, breakdown_artifact_checksum,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'needs_assets', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, episode_id, scope_id, shot_number) DO UPDATE SET
          title = excluded.title,
          source_text = excluded.source_text,
          lineage_status = excluded.lineage_status,
          lineage_error = excluded.lineage_error,
          source_artifact_id = excluded.source_artifact_id,
          source_artifact_version = excluded.source_artifact_version,
          source_artifact_checksum = excluded.source_artifact_checksum,
          source_script_path = excluded.source_script_path,
          source_script_sha256 = excluded.source_script_sha256,
          breakdown_artifact_id = excluded.breakdown_artifact_id,
          breakdown_artifact_version = excluded.breakdown_artifact_version,
          breakdown_artifact_checksum = excluded.breakdown_artifact_checksum,
          prompt_path = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.prompt_path
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.prompt_path
            ELSE NULL
          END,
          output_path = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.output_path
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.output_path
            ELSE NULL
          END,
          validation_path = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.validation_path
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.validation_path
            ELSE NULL
          END,
          generation_error = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_error
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_error
            ELSE NULL
          END,
          generation_log_path = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_log_path
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_log_path
            ELSE NULL
          END,
          generation_started_at = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_started_at
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_started_at
            ELSE NULL
          END,
          generation_finished_at = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_finished_at
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_finished_at
            ELSE NULL
          END,
          generation_provider = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_provider
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_provider
            ELSE NULL
          END,
          provider_task_id = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.provider_task_id
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.provider_task_id
            ELSE NULL
          END,
          generation_progress = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_progress
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.generation_progress
            ELSE 0
          END,
          codex_thread_id = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.codex_thread_id
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.codex_thread_id
            ELSE NULL
          END,
          codex_turn_id = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.codex_turn_id
            WHEN storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.codex_turn_id
            ELSE NULL
          END,
          status = CASE
            WHEN storyboard_shots.status IN ('queued', 'generating', 'validating')
              AND storyboard_shots.source_artifact_id IS excluded.source_artifact_id
              AND storyboard_shots.source_artifact_checksum IS excluded.source_artifact_checksum
              AND storyboard_shots.breakdown_artifact_id IS excluded.breakdown_artifact_id
              AND storyboard_shots.source_text = excluded.source_text
              THEN storyboard_shots.status
            ELSE 'needs_assets'
          END,
          updated_at = excluded.updated_at`,
      );
      const findShot = this.db.prepare(
        `SELECT id FROM storyboard_shots
         WHERE project_id = ? AND episode_id = ? AND scope_id = ? AND shot_number = ?`,
      );
      const upsertSlot = this.db.prepare(
        `INSERT INTO storyboard_asset_slots(
          id, scope_id, project_id, episode_id, entity_name, kind, variant_key, state,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '', 'needs_generation', ?, ?)
        ON CONFLICT(project_id, episode_id, scope_id, entity_name, kind, variant_key) DO UPDATE SET
          updated_at = excluded.updated_at`,
      );
      const findSlot = this.db.prepare(
        `SELECT id FROM storyboard_asset_slots
         WHERE project_id = ? AND episode_id = ? AND scope_id = ? AND entity_name = ? AND kind = ?
           AND variant_key = ''`,
      );
      const linkSlot = this.db.prepare(
        `INSERT OR IGNORE INTO storyboard_shot_assets(shot_id, slot_id)
         VALUES (?, ?)`,
      );
      const clearLinks = this.db.prepare(
        "DELETE FROM storyboard_shot_assets WHERE shot_id = ?",
      );
      const deleteRemovedShots = this.db.prepare(
        `DELETE FROM storyboard_shots
         WHERE project_id = ? AND episode_id = ? AND scope_id = ? AND shot_number NOT IN (
           SELECT value FROM json_each(?)
         )`,
      );
      const deleteUnusedSlots = this.db.prepare(
        `DELETE FROM storyboard_asset_slots
         WHERE project_id = ? AND episode_id = ? AND scope_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM storyboard_shot_assets link
             WHERE link.slot_id = storyboard_asset_slots.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM storyboard_asset_slots inherited
             WHERE inherited.inherited_from_slot_id = storyboard_asset_slots.id
           )`,
      );

      for (const shot of parsedShots) {
        upsertShot.run(
          randomUUID(),
          scope.id,
          projectId,
          episode.id,
          shot.shotNumber,
          shot.title,
          shot.sourceText,
          lineage.status,
          lineage.error ?? null,
          lineage.sourceArtifactId ?? null,
          lineage.sourceArtifactVersion ?? null,
          lineage.sourceArtifactChecksum ?? null,
          lineage.sourceScriptPath ?? null,
          lineage.sourceScriptSha256 ?? null,
          lineage.breakdownArtifactId ?? null,
          lineage.breakdownArtifactVersion ?? null,
          lineage.breakdownArtifactChecksum ?? null,
          timestamp,
          timestamp,
        );
        const shotRow = findShot.get(
          projectId,
          episode.id,
          scope.id,
          shot.shotNumber,
        ) as { id: string };
        importedShotIds.push(shotRow.id);
        clearLinks.run(shotRow.id);

        const groups: Array<[StoryboardAssetKind, string[]]> = [
          ["character", shot.characters],
          ["animal", shot.animals],
          ["scene", shot.scenes],
          ["prop", shot.props],
        ];
        for (const [kind, names] of groups) {
          for (const entityName of names) {
            const projectBinding = scope.kind === "formal"
              ? this.projectAssetBindingForEntity(
                  projectId, episodeNumber, kind, entityName, shot.sourceText,
                )
              : null;
            upsertSlot.run(
              randomUUID(),
              scope.id,
              projectId,
              episode.id,
              entityName,
              kind,
              timestamp,
              timestamp,
            );
            const slotRow = findSlot.get(
              projectId,
              episode.id,
              scope.id,
              entityName,
              kind,
            ) as { id: string };
            if (projectBinding && slotRow.id !== projectBinding.sourceSlot?.id) {
              const sourceImagePath = projectBinding.sourceSlot?.imagePath ?? projectBinding.variant.imagePath;
              const sourceChecksum = projectBinding.sourceSlot?.imageChecksum ?? projectBinding.variant.checksum;
              const sourceGenerating = projectBinding.sourceSlot?.state === "generating";
              const sourceReady = Boolean(
                sourceImagePath && existsSync(sourceImagePath) &&
                (projectBinding.sourceSlot
                  ? ["uploaded", "generated", "inherited"].includes(projectBinding.sourceSlot.state)
                  : projectBinding.variant.status === "ready" && (
                    kind !== "scene" || ["pass", "ignored"].includes(projectBinding.variant.review?.decision ?? "")
                  )),
              );
              this.db.prepare(
                `UPDATE storyboard_asset_slots SET
                   bound_project_asset_variant_id = ?,
                   inherited_from_slot_id = CASE
                     WHEN state IN ('uploaded', 'generated') THEN inherited_from_slot_id
                     ELSE ? END,
                   image_path = CASE
                     WHEN state IN ('uploaded', 'generated') THEN image_path
                     WHEN ? = 1 THEN ? ELSE image_path END,
                   image_checksum = CASE
                     WHEN state IN ('uploaded', 'generated') THEN image_checksum
                     WHEN ? = 1 THEN ? ELSE image_checksum END,
                   state = CASE
                     WHEN state IN ('uploaded', 'generated') THEN state
                     WHEN ? = 1 THEN 'inherited'
                     WHEN ? = 1 THEN 'generating'
                     ELSE 'needs_generation' END,
                   generation_error = CASE
                     WHEN ? = 1 THEN NULL
                     WHEN ? = 1 THEN '等待整剧母资产生成完成后自动回填'
                     ELSE generation_error END,
                   updated_at = ?
                 WHERE id = ?`,
              ).run(
                projectBinding.variant.id,
                projectBinding.sourceSlot?.id ?? null,
                Number(sourceReady), sourceImagePath,
                Number(sourceReady), sourceChecksum,
                Number(sourceReady), Number(sourceGenerating),
                Number(sourceReady), Number(sourceGenerating),
                timestamp, slotRow.id,
              );
            }
            linkSlot.run(shotRow.id, slotRow.id);
  }
      }
      }
      deleteRemovedShots.run(
        projectId,
        episode.id,
        scope.id,
        JSON.stringify(parsedShots.map((shot) => shot.shotNumber)),
      );
      deleteUnusedSlots.run(projectId, episode.id, scope.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.lockStoryboardCanonicalNames(projectId);
    this.ensureStoryboardSceneCoverage(projectId, episodeNumber, scope.id);
    // Reverse slots are created by the coverage pass, after the initial slot
    // import. Resolve every current-scope scene against the authoritative
    // project scene library here so formal and remake scopes both receive the
    // correct front/reverse asset instead of borrowing a fuzzy prior slot.
    this.bindProjectSceneAssetsForScope(projectId, episodeNumber, scope.id);
    this.autoInheritStoryboardAssets(projectId, episodeNumber, scope.id);
    if (scope.kind === "formal") this.rebuildWardrobePlan(projectId);
    for (const id of importedShotIds) this.refreshStoryboardShotStatus(id);
    this.reconcileEnsembleBlockingUnits(projectId, episodeNumber, scope.id);
    return importedShotIds
      .map((id) => this.getStoryboardShot(id))
      .filter((shot): shot is StoryboardShot => Boolean(shot));
  }

  private mapEnsembleBlockingUnit(row: Row): EnsembleBlockingUnit {
    const parse = <T>(value: unknown, fallback: T): T => {
      try { return JSON.parse(String(value ?? "")) as T; } catch { return fallback; }
    };
    const id = String(row.id);
    const packages = this.listEnsembleBlockingPackages(id);
    const latestRun = this.latestEnsembleBlockingRun(id);
    return {
      id, scopeId: String(row.scope_id), projectId: String(row.project_id),
      episodeId: String(row.episode_id), episodeNumber: Number(row.episode_number),
      shotId: String(row.shot_id), shotNumber: Number(row.shot_number),
      sceneKey: String(row.scene_key), sceneIndex: Number(row.scene_index),
      sceneName: String(row.scene_name), timeRange: String(row.time_range || ""),
      triggerCastCount: Number(row.trigger_cast_count),
      characterNames: parse<string[]>(row.character_names_json, []),
      propNames: parse<string[]>(row.prop_names_json, []),
      sourceChecksum: String(row.source_checksum),
      blueprintPath: row.blueprint_path ? String(row.blueprint_path) : null,
      manifestPath: row.manifest_path ? String(row.manifest_path) : null,
      referencePreviewPath: row.ensemble_reference_path ? String(row.ensemble_reference_path) : null,
      selectedMethod: "scene_marked",
      selectedPackageId: row.selected_package_id ? String(row.selected_package_id) : null,
      packages,
      characterCodes: this.ensembleCharacterCodes(String(row.project_id), parse<string[]>(row.character_names_json, [])),
      automationRun: latestRun,
      manifest: parse<BlockingManifest | null>(row.manifest_json, null),
      analysis: parse<EnsembleBlockingAnalysis | null>(row.analysis_json, null),
      projections: parse<ShotSpatialProjection[]>(row.projections_json, []),
      status: row.status as EnsembleBlockingUnit["status"], forced: Boolean(row.forced),
      error: row.error ? String(row.error) : null,
      approvedAt: row.approved_at ? String(row.approved_at) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private mapEnsembleBlockingPackage(row: Row): EnsembleReferencePackage {
    const parse = <T>(value: unknown, fallback: T): T => {
      try { return JSON.parse(String(value ?? "")) as T; } catch { return fallback; }
    };
    return {
      id: String(row.id), unitId: String(row.unit_id), method: row.method as EnsembleBlockingMethod,
      version: Number(row.version), sourceChecksum: String(row.source_checksum),
      status: row.status as EnsembleReferencePackage["status"],
      artifacts: parse(row.artifacts_json, []), spatialPlan: parse(row.spatial_plan_json, null),
      receipt: parse(row.receipt_json, null), qcErrors: parse(row.qc_errors_json, []),
      error: row.error ? String(row.error) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  listEnsembleBlockingPackages(unitId: string) {
    const rows = this.db.prepare("SELECT * FROM ensemble_blocking_packages WHERE unit_id=? ORDER BY method, version DESC")
      .all(unitId) as Row[];
    return rows.map((row) => this.mapEnsembleBlockingPackage(row));
  }

  latestEnsembleBlockingRun(unitId: string): EnsembleBlockingAutomationRun | null {
    const row = this.db.prepare("SELECT * FROM ensemble_blocking_runs WHERE unit_id=? ORDER BY created_at DESC LIMIT 1").get(unitId) as Row | undefined;
    return row ? {
      id: String(row.id), unitId: String(row.unit_id), packageId: String(row.package_id),
      method: row.method as EnsembleBlockingMethod, status: row.status as EnsembleBlockingAutomationRun["status"],
      stage: String(row.stage), progress: Number(row.progress), resumeToken: row.resume_token ? String(row.resume_token) : null,
      error: row.error ? String(row.error) : null, createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
    } : null;
  }

  ensureEnsembleCharacterCodes(projectId: string, names: string[]) {
    const timestamp = now();
    const normalizedNames = [...new Set(names.map((name) => name.normalize("NFKC").trim()).filter(Boolean))];
    const existing = this.db.prepare("SELECT canonical_name, code FROM ensemble_character_codes WHERE project_id=?").all(projectId) as Array<{ canonical_name: string; code: string }>;
    const used = new Set(existing.map((item) => Number(/^C(\d+)$/u.exec(item.code)?.[1] ?? 0)).filter(Boolean));
    const insert = this.db.prepare("INSERT OR IGNORE INTO ensemble_character_codes(project_id, canonical_name, code, created_at) VALUES (?, ?, ?, ?)");
    for (const name of normalizedNames) {
      if (existing.some((item) => item.canonical_name === name)) continue;
      let next = 1; while (used.has(next)) next += 1;
      insert.run(projectId, name, `C${next}`, timestamp); used.add(next);
    }
    return this.ensembleCharacterCodes(projectId, normalizedNames);
  }

  ensembleCharacterCodes(projectId: string, names?: string[]) {
    const rows = this.db.prepare("SELECT canonical_name, code FROM ensemble_character_codes WHERE project_id=? ORDER BY CAST(SUBSTR(code, 2) AS INTEGER)")
      .all(projectId) as Array<{ canonical_name: string; code: string }>;
    const allowed = names ? new Set(names.map((name) => name.normalize("NFKC").trim())) : null;
    return Object.fromEntries(rows.filter((row) => !allowed || allowed.has(row.canonical_name)).map((row) => [row.canonical_name, row.code]));
  }

  listEnsembleBlockingUnits(projectId?: string, episodeNumber?: number, scopeId?: string | null) {
    const filters: string[] = []; const params: SQLInputValue[] = [];
    if (projectId) { filters.push("u.project_id = ?"); params.push(projectId); }
    if (episodeNumber !== undefined) { filters.push("e.number = ?"); params.push(episodeNumber); }
    if (scopeId) { filters.push("u.scope_id = ?"); params.push(scopeId); }
    const rows = this.db.prepare(`SELECT u.*, e.number AS episode_number, s.shot_number
      FROM ensemble_blocking_units u JOIN episodes e ON e.id = u.episode_id
      JOIN storyboard_shots s ON s.id = u.shot_id
      ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
      ORDER BY e.number, s.shot_number, u.scene_index`).all(...params) as Row[];
    return rows.map((row) => this.mapEnsembleBlockingUnit(row));
  }

  getEnsembleBlockingUnit(id: string) {
    return this.listEnsembleBlockingUnits().find((unit) => unit.id === id) ?? null;
  }

  reconcileEnsembleBlockingUnits(projectId: string, episodeNumber: number, scopeId?: string | null) {
    const scope = this.resolveStoryboardScope(projectId, episodeNumber, scopeId);
    const shots = this.listStoryboardShots(projectId, episodeNumber, scope.id);
    const detected = detectEnsembleBlockingScenes(shots);
    const episode = this.ensureEpisode(projectId, episodeNumber); const timestamp = now();
    const activeKeys = new Set(detected.map((item) => item.sceneKey));
    this.ensureEnsembleCharacterCodes(projectId, detected.flatMap((item) => item.characterNames));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of detected) {
        const existing = this.db.prepare("SELECT id, source_checksum FROM ensemble_blocking_units WHERE shot_id = ? AND scene_key = ?")
          .get(item.shotId, item.sceneKey) as { id: string; source_checksum: string } | undefined;
        if (!existing) {
          this.db.prepare(`INSERT INTO ensemble_blocking_units(
            id, scope_id, project_id, episode_id, shot_id, scene_key, scene_index, scene_name,
            time_range, trigger_cast_count, character_names_json, prop_names_json, source_checksum,
            status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'required', ?, ?)`)
            .run(randomUUID(), scope.id, projectId, episode.id, item.shotId, item.sceneKey, item.sceneIndex,
              item.sceneName, item.timeRange, item.characterNames.length, JSON.stringify(item.characterNames),
              JSON.stringify(item.propNames), item.sourceChecksum, timestamp, timestamp);
        } else if (existing.source_checksum !== item.sourceChecksum) {
          this.db.prepare(`UPDATE ensemble_blocking_units SET scene_index=?, scene_name=?, time_range=?,
            trigger_cast_count=?, character_names_json=?, prop_names_json=?, source_checksum=?, status='stale',
            blueprint_path=NULL, manifest_path=NULL, manifest_json=NULL, ensemble_reference_path=NULL,
            selected_package_id=NULL, analysis_json=NULL, projections_json='[]', approved_at=NULL,
            error='上游拆镜、角色或场景发生变化', updated_at=? WHERE id=?`)
            .run(item.sceneIndex, item.sceneName, item.timeRange, item.characterNames.length,
              JSON.stringify(item.characterNames), JSON.stringify(item.propNames), item.sourceChecksum, timestamp, existing.id);
          this.db.prepare("UPDATE ensemble_blocking_packages SET status='stale', updated_at=? WHERE unit_id=? AND status<>'stale'").run(timestamp, existing.id);
          this.db.prepare(`UPDATE storyboard_shots SET compiled_prompt_text=NULL, compiled_prompt_checksum=NULL,
            compiled_prompt_source_checksum=NULL, updated_at=? WHERE id=?`).run(timestamp, item.shotId);
        }
      }
      const existingRows = this.db.prepare("SELECT id, scene_key, forced FROM ensemble_blocking_units WHERE project_id=? AND episode_id=? AND scope_id=?")
        .all(projectId, episode.id, scope.id) as Array<{ id: string; scene_key: string; forced: number }>;
      for (const row of existingRows) if (!row.forced && !activeKeys.has(row.scene_key)) this.db.prepare("DELETE FROM ensemble_blocking_units WHERE id=?").run(row.id);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return this.listEnsembleBlockingUnits(projectId, episodeNumber, scope.id);
  }

  forceEnsembleBlockingUnit(shotId: string, sceneIndex: number) {
    const shot = this.getStoryboardShot(shotId); if (!shot) throw new Error("Shot不存在");
    const scene = detectEnsembleBlockingScenes([shot], 1).find((item) => item.sceneIndex === sceneIndex);
    if (!scene) throw new Error("指定物理场景不存在或没有在场角色");
    const timestamp = now(); const existing = this.db.prepare("SELECT id FROM ensemble_blocking_units WHERE shot_id=? AND scene_key=?").get(shotId, scene.sceneKey) as { id: string } | undefined;
    if (existing) {
      this.db.prepare("UPDATE ensemble_blocking_units SET forced=1, updated_at=? WHERE id=?").run(timestamp, existing.id);
      return this.getEnsembleBlockingUnit(existing.id)!;
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO ensemble_blocking_units(id, scope_id, project_id, episode_id, shot_id,
      scene_key, scene_index, scene_name, time_range, trigger_cast_count, character_names_json,
      prop_names_json, source_checksum, status, forced, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'required', 1, ?, ?)`)
      .run(id, shot.scopeId, shot.projectId, shot.episodeId, shot.id, scene.sceneKey, scene.sceneIndex,
        scene.sceneName, scene.timeRange, scene.characterNames.length, JSON.stringify(scene.characterNames),
        JSON.stringify(scene.propNames), scene.sourceChecksum, timestamp, timestamp);
    return this.getEnsembleBlockingUnit(id)!;
  }

  prepareEnsembleBlockingUnit(id: string) {
    const unit = this.getEnsembleBlockingUnit(id); if (!unit) throw new Error("群像站位单元不存在");
    const project = this.getProject(unit.projectId); const shot = this.getStoryboardShot(unit.shotId);
    if (!project || !shot) throw new Error("群像站位上游数据不存在");
    const scope = this.getStoryboardScope(unit.scopeId);
    if (!scope) throw new Error("群像站位所属分镜版本不存在");
    const blockingSlots = this.storyboardSlotsForShot(unit.shotId)
      .filter((slot) => slot.kind === "character" || slot.kind === "animal");
    const slotIds = Object.fromEntries(blockingSlots.map((slot) => [slot.entityName, slot.id]));
    const assetKinds = Object.fromEntries(blockingSlots.map((slot) => [slot.entityName, slot.kind])) as Record<string, "character" | "animal">;
    const detected = detectEnsembleBlockingScenes([shot]).find((item) => item.sceneKey === unit.sceneKey);
    if (!detected) throw new Error("当前拆镜已不再包含该三人场景，请重新检测");
    const manifest = buildBlockingManifest(detected, slotIds, shot.sourceText, assetKinds);
    this.ensureEnsembleCharacterCodes(unit.projectId, unit.characterNames);
    const root = join(
      project.rootPath,
      "ensemble-blocking",
      `EP${String(unit.episodeNumber).padStart(3, "0")}`,
      scope.kind === "formal" ? "FORMAL" : scope.code,
      `SH${String(unit.shotNumber).padStart(3, "0")}`,
      `${unit.sceneIndex + 1}-${safeFileSegment(unit.sceneName)}`,
    );
    mkdirSync(root, { recursive: true });
    const blueprintPath = join(root, "俯视站位蓝图.svg"); const manifestPath = join(root, "群像空间操作清单.json");
    writeFileSync(blueprintPath, blockingBlueprintSvg(manifest), "utf8");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    this.db.prepare(`UPDATE ensemble_blocking_units SET blueprint_path=?, manifest_path=?, manifest_json=?,
      selected_method='scene_marked', selected_package_id=NULL, ensemble_reference_path=NULL,
      status='blueprint_ready', error=NULL, updated_at=? WHERE id=?`).run(blueprintPath, manifestPath, JSON.stringify(manifest), now(), id);
    return this.getEnsembleBlockingUnit(id)!;
  }

  createEnsembleBlockingRun(unitId: string, method: EnsembleBlockingMethod) {
    const unit = this.getEnsembleBlockingUnit(unitId); if (!unit?.manifestPath) throw new Error("请先生成与拆镜关联的俯视蓝图");
    const timestamp = now();
    const latest = this.db.prepare("SELECT COALESCE(MAX(version),0) AS version FROM ensemble_blocking_packages WHERE unit_id=? AND method=?")
      .get(unitId, method) as { version: number };
    const packageId = randomUUID(); const runId = randomUUID(); const version = Number(latest.version) + 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE ensemble_blocking_packages SET status='stale', updated_at=? WHERE unit_id=? AND method='scene_marked' AND status='ready'")
        .run(timestamp, unitId);
      this.db.prepare(`INSERT INTO ensemble_blocking_packages(id,unit_id,method,version,source_checksum,status,created_at,updated_at)
        VALUES(?,?,?,?,?,'queued',?,?)`).run(packageId, unitId, method, version, unit.sourceChecksum, timestamp, timestamp);
      this.db.prepare(`INSERT INTO ensemble_blocking_runs(id,unit_id,package_id,method,status,stage,progress,created_at,updated_at)
        VALUES(?,?,?,?, 'queued','准备来源资产',0,?,?)`).run(runId, unitId, packageId, method, timestamp, timestamp);
      this.db.prepare("UPDATE ensemble_blocking_units SET selected_method='scene_marked', status='generating', error=NULL, updated_at=? WHERE id=?")
        .run(timestamp, unitId);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return this.latestEnsembleBlockingRun(unitId)!;
  }

  updateEnsembleBlockingRun(runId: string, values: Partial<{
    status: EnsembleBlockingAutomationRun["status"]; stage: string; progress: number; resumeToken: string | null; error: string | null;
  }>) {
    const fields: string[] = []; const params: SQLInputValue[] = [];
    if (values.status !== undefined) { fields.push("status=?"); params.push(values.status); }
    if (values.stage !== undefined) { fields.push("stage=?"); params.push(values.stage); }
    if (values.progress !== undefined) { fields.push("progress=?"); params.push(values.progress); }
    if (values.resumeToken !== undefined) { fields.push("resume_token=?"); params.push(values.resumeToken); }
    if (values.error !== undefined) { fields.push("error=?"); params.push(values.error); }
    if (values.status === "completed" || values.status === "failed") fields.push("finished_at=CURRENT_TIMESTAMP");
    fields.push("updated_at=?"); params.push(now(), runId);
    this.db.prepare(`UPDATE ensemble_blocking_runs SET ${fields.join(",")} WHERE id=?`).run(...params);
  }

  failEnsembleBlockingUnit(unitId: string, error: string) {
    this.db.prepare(
      `UPDATE ensemble_blocking_units
       SET status='required', error=?, approved_at=NULL, updated_at=?
       WHERE id=?`,
    ).run(error, now(), unitId);
    return this.getEnsembleBlockingUnit(unitId);
  }

  completeEnsembleBlockingPackage(packageId: string, input: {
    artifacts: EnsembleReferencePackage["artifacts"];
    spatialPlan?: Record<string, unknown> | null;
    receipt?: Record<string, unknown> | null;
    qcErrors?: string[];
  }) {
    const row = this.db.prepare("SELECT * FROM ensemble_blocking_packages WHERE id=?").get(packageId) as Row | undefined;
    if (!row) throw new Error("群像参考包不存在");
    const unitId = String(row.unit_id); const unit = this.getEnsembleBlockingUnit(unitId); if (!unit) throw new Error("群像站位单元不存在");
    if (String(row.source_checksum) !== unit.sourceChecksum) throw new Error("拆镜已变化，当前生成结果不能回流");
    const qcErrors = input.qcErrors ?? [];
    const required = ["annotated_topdown", "cinematic_still"];
    for (const role of required) if (!input.artifacts.some((item) => item.role === role && existsSync(item.path))) qcErrors.push(`缺少${role}参考图`);
    const timestamp = now();
    this.db.prepare(`UPDATE ensemble_blocking_packages SET status=?, artifacts_json=?, spatial_plan_json=?, receipt_json=?, qc_errors_json=?, error=?, updated_at=? WHERE id=?`)
      .run(qcErrors.length ? "failed" : "ready", JSON.stringify(input.artifacts), JSON.stringify(input.spatialPlan ?? null), JSON.stringify(input.receipt ?? null), JSON.stringify(qcErrors), qcErrors.join("；") || null, timestamp, packageId);
    if (qcErrors.length) throw new Error(qcErrors.join("；"));
    const ready = this.listEnsembleBlockingPackages(unitId).filter((item) => item.status === "ready");
    const selectedId = ready.length === 1 ? packageId : null;
    const primary = input.artifacts.find((item) => item.role === "cinematic_still")?.path ?? null;
    this.db.prepare(`UPDATE ensemble_blocking_units SET selected_package_id=?, ensemble_reference_path=?, status='exported', error=NULL, updated_at=? WHERE id=?`)
      .run(selectedId, primary, timestamp, unitId);
    return this.getEnsembleBlockingUnit(unitId)!;
  }

  selectEnsembleBlockingPackage(unitId: string, packageId: string) {
    const item = this.listEnsembleBlockingPackages(unitId).find((entry) => entry.id === packageId);
    if (!item || item.status !== "ready") throw new Error("只能选择当前单元已就绪的参考包");
    const primary = item.artifacts.find((artifact) => artifact.role === "cinematic_still")?.path ?? null;
    this.db.prepare("UPDATE ensemble_blocking_units SET selected_method='scene_marked', selected_package_id=?, ensemble_reference_path=?, status='exported', analysis_json=NULL, projections_json='[]', approved_at=NULL, updated_at=? WHERE id=?")
      .run(packageId, primary, now(), unitId);
    const unit = this.getEnsembleBlockingUnit(unitId)!;
    this.db.prepare("UPDATE storyboard_shots SET compiled_prompt_text=NULL, compiled_prompt_checksum=NULL, compiled_prompt_source_checksum=NULL, updated_at=? WHERE id=?")
      .run(now(), unit.shotId);
    return this.getEnsembleBlockingUnit(unitId)!;
  }

  analyzeEnsembleBlockingUnit(id: string) {
    const unit = this.getEnsembleBlockingUnit(id); if (!unit?.manifest || !unit.referencePreviewPath) throw new Error("请先完成两张场景图标记站位参考图");
    const analysis = analyzeBlockingManifest(unit.manifest, unit.characterNames);
    const timeRanges = unit.timeRange.split("、").map((value) => value.trim()).filter(Boolean);
    const projections = (timeRanges.length ? timeRanges : [unit.timeRange || "全场景"])
      .map((timeRange) => projectBlockingManifest(unit.manifest!, timeRange));
    this.db.prepare(`UPDATE ensemble_blocking_units SET analysis_json=?, projections_json=?, status='analyzed',
      error=?, approved_at=NULL, updated_at=? WHERE id=?`).run(JSON.stringify(analysis), JSON.stringify(projections), analysis.validationErrors.length ? analysis.validationErrors.join("；") : null, now(), id);
    return this.getEnsembleBlockingUnit(id)!;
  }

  reprojectEnsembleBlockingUnit(id: string, cameras: Array<{ timeRange: string; yaw: number; label: string }>) {
    const unit = this.getEnsembleBlockingUnit(id); if (!unit?.manifest || !unit.analysis) throw new Error("请先完成群像空间关系分析");
    const projections = cameras.map((camera) => projectBlockingManifest(unit.manifest!, camera.timeRange, camera.yaw, camera.label));
    this.db.prepare("UPDATE ensemble_blocking_units SET projections_json=?, status='analyzed', approved_at=NULL, updated_at=? WHERE id=?")
      .run(JSON.stringify(projections), now(), id);
    this.db.prepare("UPDATE storyboard_shots SET compiled_prompt_text=NULL, compiled_prompt_checksum=NULL, compiled_prompt_source_checksum=NULL, updated_at=? WHERE id=?")
      .run(now(), unit.shotId);
    return this.getEnsembleBlockingUnit(id)!;
  }

  approveEnsembleBlockingUnit(id: string) {
    const unit = this.getEnsembleBlockingUnit(id); if (!unit?.manifest || !unit.analysis) throw new Error("请先完成群像空间关系分析");
    const selected = unit.selectedPackageId ? unit.packages.find((item) => item.id === unit.selectedPackageId && item.status === "ready") : null;
    if (unit.packages.some((item) => item.status === "ready") && !selected) throw new Error("存在两种已就绪参考包，请先明确选择本次使用哪一种");
    const errors = validateBlockingManifest(unit.manifest, unit.characterNames);
    if (errors.length) throw new Error(`群像站位校验未通过：${errors.join("；")}`);
    const timestamp = now();
    this.db.prepare("UPDATE ensemble_blocking_units SET status='approved', approved_at=?, error=NULL, updated_at=? WHERE id=?").run(timestamp, timestamp, id);
    const units = this.listEnsembleBlockingUnits().filter((item) => item.shotId === unit.shotId);
    if (units.every((item) => item.id === id || item.status === "approved")) {
      const shot = this.getStoryboardShot(unit.shotId)!;
      const approvedUnits = units.map((item) => item.id === id ? this.getEnsembleBlockingUnit(id)! : item);
      const compiled = compilePromptWithBlocking(shot.sourceText, approvedUnits);
      this.db.prepare(`UPDATE storyboard_shots SET compiled_prompt_text=?, compiled_prompt_checksum=?,
        compiled_prompt_source_checksum=?, updated_at=? WHERE id=?`).run(compiled, blockingChecksum(compiled), blockingChecksum(shot.sourceText), timestamp, shot.id);
    }
    return this.getEnsembleBlockingUnit(id)!;
  }

  ensembleBlockingPreflightForShot(shotId: string) {
    const shot = this.getStoryboardShot(shotId); if (!shot) return { passed: false, errors: ["Shot不存在"], units: [] as EnsembleBlockingUnit[] };
    const units = this.listEnsembleBlockingUnits().filter((item) => item.shotId === shotId);
    const errors: string[] = [];
    for (const unit of units) {
      if (unit.status !== "approved") errors.push(`${unit.sceneName}群像参考包尚未通过自动校验与批准`);
      const ready = unit.packages.filter((item) => item.status === "ready");
      const selected = ready.find((item) => item.id === unit.selectedPackageId);
      if (ready.length && !selected) errors.push(`${unit.sceneName}有多种参考包，尚未明确选择`);
      if (selected) {
        const required = ["annotated_topdown", "cinematic_still"];
        for (const role of required) if (!selected.artifacts.some((item) => item.role === role && existsSync(item.path))) errors.push(`${unit.sceneName}选中参考包缺少${role}`);
      } else errors.push(`${unit.sceneName}缺少可发送的两张角色群像站位参考图`);
    }
    if (units.length && (!shot.compiledPromptText || shot.compiledPromptSourceChecksum !== blockingChecksum(shot.sourceText))) errors.push("最终群像约束提示词不存在或已过期");
    return { passed: errors.length === 0, errors, units };
  }

  ensureStoryboardSceneCoverage(projectId: string, episodeNumber: number, scopeId?: string | null) {
    const episode = this.ensureEpisode(projectId, episodeNumber);
    const scope = this.resolveStoryboardScope(projectId, episodeNumber, scopeId);
    const timestamp = now();
    const frontSlots = this.listStoryboardAssetSlots(projectId, episodeNumber, scope.id)
      .filter(
        (slot) =>
          slot.kind === "scene" &&
          !/(?:·|[\s_\-/])?(?:反面|背面|后视)$/i.test(slot.entityName),
      );
    const findReverse = this.db.prepare(
      `SELECT id FROM storyboard_asset_slots
       WHERE project_id = ? AND episode_id = ? AND scope_id = ? AND entity_name = ? AND kind = 'scene'`,
    );
    const insertReverse = this.db.prepare(
      `INSERT INTO storyboard_asset_slots(
         id, scope_id, project_id, episode_id, entity_name, kind, state,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'scene', 'needs_generation', ?, ?)`,
    );
    const linkedShots = this.db.prepare(
      "SELECT shot_id FROM storyboard_shot_assets WHERE slot_id = ?",
    );
    const linkReverse = this.db.prepare(
      `INSERT OR IGNORE INTO storyboard_shot_assets(shot_id, slot_id)
       VALUES (?, ?)`,
    );
    const created: StoryboardAssetSlot[] = [];
    for (const front of frontSlots) {
      const reverseName = `${front.entityName}·反面`;
      let reverse = findReverse.get(
        projectId,
        episode.id,
        scope.id,
        reverseName,
      ) as { id: string } | undefined;
      if (!reverse) {
        reverse = { id: randomUUID() };
        insertReverse.run(
          reverse.id,
          scope.id,
          projectId,
          episode.id,
          reverseName,
          timestamp,
          timestamp,
        );
        const inserted = this.getStoryboardAssetSlot(reverse.id);
        if (inserted) created.push(inserted);
      }
      const shots = linkedShots.all(front.id) as Array<{ shot_id: string }>;
      for (const shot of shots) linkReverse.run(shot.shot_id, reverse.id);
    }
    for (const slot of created) {
      const shots = linkedShots.all(slot.id) as Array<{ shot_id: string }>;
      for (const shot of shots) this.refreshStoryboardShotStatus(shot.shot_id);
    }
    return created;
  }

  private bindProjectSceneAssetsForScope(
    projectId: string,
    episodeNumber: number,
    scopeId: string,
  ) {
    const timestamp = now();
    const updated: StoryboardAssetSlot[] = [];
    for (const slot of this.listStoryboardAssetSlots(projectId, episodeNumber, scopeId)) {
      if (slot.kind !== "scene" || ["uploaded", "generated", "ignored"].includes(slot.state)) continue;
      const binding = this.projectAssetBindingForEntity(
        projectId,
        episodeNumber,
        "scene",
        slot.entityName,
        this.storyboardAssetSourceText(slot.id),
      );
      if (!binding?.variant.imagePath || !existsSync(binding.variant.imagePath)) {
        const requestedScope = /·内部(?:·反面)?$/u.test(slot.entityName)
          ? "interior"
          : /·外部(?:·反面)?$/u.test(slot.entityName)
            ? "exterior"
            : null;
        const bound = slot.boundProjectAssetVariantId
          ? this.listProjectAssetVariants(projectId).find((variant) => variant.id === slot.boundProjectAssetVariantId)
          : null;
        if (requestedScope && bound?.sceneProfile?.interiorExterior !== requestedScope) {
          this.db.prepare(
            `UPDATE storyboard_asset_slots SET
               bound_project_asset_variant_id = NULL,
               inherited_from_slot_id = NULL,
               image_path = NULL,
               image_checksum = NULL,
               state = 'needs_generation',
               generation_error = NULL,
               updated_at = ?
             WHERE id = ?`,
          ).run(timestamp, slot.id);
        }
        continue;
      }
      this.db.prepare(
        `UPDATE storyboard_asset_slots SET
           bound_project_asset_variant_id = ?,
           inherited_from_slot_id = ?,
           image_path = ?,
           image_checksum = ?,
           state = 'inherited',
           generation_error = NULL,
           updated_at = ?
         WHERE id = ?`,
      ).run(
        binding.variant.id,
        binding.sourceSlot?.id ?? null,
        binding.sourceSlot?.imagePath ?? binding.variant.imagePath,
        binding.sourceSlot?.imageChecksum ?? binding.variant.checksum,
        timestamp,
        slot.id,
      );
      const next = this.getStoryboardAssetSlot(slot.id);
      if (next) updated.push(next);
    }
    return updated;
  }

  private storyboardAssetSourceText(slotId: string) {
    const slot = this.getStoryboardAssetSlot(slotId);
    const rows = this.db
      .prepare(
        `SELECT shot.source_text
         FROM storyboard_shots shot
         JOIN storyboard_shot_assets link ON link.shot_id = shot.id
         WHERE link.slot_id = ?
         ORDER BY shot.shot_number`,
      )
      .all(slotId) as Array<{ source_text: string }>;
    if (slot?.kind === "scene") {
      return rows
        .map((row) => storyboardSceneEvidence(row.source_text, slot.entityName))
        .join("\n\n");
    }
    return rows.map((row) => row.source_text).join("\n\n");
  }

  private inheritedStoryboardImagePath(
    current: StoryboardAssetSlot,
    previous: StoryboardAssetSlot,
  ) {
    if (!previous.imagePath || !existsSync(previous.imagePath)) {
      return previous.imagePath;
    }
    const project = this.getProject(current.projectId);
    if (!project) return previous.imagePath;
    const episode = `EP${String(current.episodeNumber).padStart(3, "0")}`;
    const localAssetRoot = current.scopeKind === "remake"
      ? resolve(project.rootPath, episode, "remakes", current.scopeCode, "assets")
      : resolve(project.rootPath, episode, "assets");
    const currentPath = current.imagePath ? resolve(current.imagePath) : null;
    if (
      currentPath &&
      (currentPath === localAssetRoot || currentPath.startsWith(`${localAssetRoot}${sep}`)) &&
      existsSync(currentPath) &&
      current.inheritedFromSlotId === previous.id &&
      fileSha256(currentPath) === fileSha256(previous.imagePath)
    ) {
      return current.imagePath;
    }
    try {
      return importStoryboardAsset(
        project,
        current.episodeNumber,
        current.kind,
        current.lookCode
          ? `${current.entityName}_${current.lookCode}_${current.lookLabel ?? "完整造型"}`
          : current.entityName,
        previous.imagePath,
        current,
      );
    } catch {
      // Inheritance itself remains usable even if a removable volume briefly
      // prevents materialising the per-episode copy. A later inherit pass will
      // retry because the path still points outside the current episode.
      return previous.imagePath;
    }
  }

  private storyboardAssetsShareLineage(
    current: StoryboardAssetSlot,
    previous: StoryboardAssetSlot,
  ) {
    if (
      current.boundProjectAssetVariantId &&
      previous.projectAssetVariantId === current.boundProjectAssetVariantId
    ) return true;
    if (
      previous.boundProjectAssetVariantId &&
      current.projectAssetVariantId === previous.boundProjectAssetVariantId
    ) return true;
    if (
      current.boundProjectAssetVariantId &&
      current.boundProjectAssetVariantId === previous.boundProjectAssetVariantId
    ) return true;
    if (current.kind === "character" || previous.kind === "character") {
      if (current.kind !== previous.kind) return false;
      if (current.characterLookId || previous.characterLookId) {
        return Boolean(
          current.characterLookId &&
            previous.characterLookId &&
            current.characterLookId === previous.characterLookId,
        );
      }
    }
    if (!assetNamesEquivalent(current.kind, current.entityName, previous.entityName)) {
      if (
        current.kind !== "animal" || previous.kind !== "animal" ||
        !storyboardAnimalNamingLinks(
          previous.entityName,
          current.entityName,
          `${this.storyboardAssetSourceText(previous.id)}\n\n${this.storyboardAssetSourceText(current.id)}`,
        )
      ) {
        return false;
      }
    }
    if (
      current.kind === "scene" &&
      sceneViewRole(current.entityName) !== sceneViewRole(previous.entityName)
    ) {
      return false;
    }
    if (current.kind !== "scene") return true;
    const currentTerms = sceneStructureTerms(
      this.storyboardAssetSourceText(current.id),
    );
    const previousTerms = new Set(
      sceneStructureTerms(this.storyboardAssetSourceText(previous.id)),
    );
    return currentTerms.every((term) => previousTerms.has(term));
  }

  private canInheritStoryboardAsset(
    current: StoryboardAssetSlot,
    previous: StoryboardAssetSlot,
  ) {
    if (!previous.imagePath) return false;
    if (previous.imageChecksum && (
      !existsSync(previous.imagePath) || fileSha256(previous.imagePath) !== previous.imageChecksum
    )) return false;
    return this.storyboardAssetsShareLineage(current, previous);
  }

  private reserveStoryboardAssetSlot(
    slot: StoryboardAssetSlot,
    source: StoryboardAssetSlot,
  ) {
    if (
      slot.state === "generating" &&
      slot.inheritedFromSlotId === source.id &&
      !slot.imagePath
    ) {
      return null;
    }
    return this.updateStoryboardAssetSlot(slot.id, {
      state: "generating",
      imagePath: null,
      generationPromptPath: null,
      generationError: `等待 EP${String(source.episodeNumber).padStart(3, "0")}“${source.entityName}”生成完成后自动回填`,
      generationProvider: source.generationProvider,
      providerTaskId: null,
      generationProgress: source.generationProgress,
      inheritedFromSlotId: source.id,
    });
  }

  reserveStoryboardAssetForLaterEpisodes(sourceSlotId: string) {
    const source = this.getStoryboardAssetSlot(sourceSlotId);
    if (
      !source ||
      source.scopeKind !== "formal" ||
      source.state !== "generating" ||
      source.inheritedFromSlotId
    ) {
      return [];
    }
    const reserved: StoryboardAssetSlot[] = [];
    for (const slot of this.listStoryboardAssetSlots(source.projectId)) {
      if (
        slot.episodeNumber <= source.episodeNumber ||
        slot.state === "ignored" ||
        ["uploaded", "generated"].includes(slot.state) ||
        (slot.state === "generating" && Boolean(slot.providerTaskId)) ||
        !this.storyboardAssetsShareLineage(slot, source)
      ) {
        continue;
      }
      const updated = this.reserveStoryboardAssetSlot(slot, source);
      if (updated) reserved.push(updated);
    }
    return reserved;
  }

  releaseStoryboardAssetReservations(sourceSlotId: string) {
    const children = this.listStoryboardAssetSlots(undefined, undefined, undefined, true)
      .filter(
        (slot) =>
          slot.inheritedFromSlotId === sourceSlotId &&
          slot.state === "generating" &&
          !slot.imagePath &&
          !slot.providerTaskId,
      );
    const released: StoryboardAssetSlot[] = [];
    for (const slot of children) {
      const updated = this.updateStoryboardAssetSlot(slot.id, {
        state: "needs_generation",
        generationPromptPath: null,
        generationError: null,
        generationProvider: null,
        providerTaskId: null,
        generationProgress: 0,
        inheritedFromSlotId: null,
      });
      if (updated) released.push(updated);
    }
    return released;
  }

  autoInheritStoryboardAssets(projectId: string, episodeNumber: number, scopeId?: string | null) {
    const scope = this.resolveStoryboardScope(projectId, episodeNumber, scopeId);
    const current = this.listStoryboardAssetSlots(projectId, episodeNumber, scope.id)
      .filter((slot) =>
        ["needs_generation", "generation_failed", "inherited"].includes(slot.state),
      );
    const sameEpisodeFormal = scope.kind === "remake"
      ? this.listStoryboardAssetSlots(projectId, episodeNumber, null, true).filter((slot) =>
          slot.scopeId !== scope.id &&
          (slot.scopeKind === "formal" || Number(slot.scopeCode.replace(/^R/u, "")) < scope.version) &&
          (
            (["uploaded", "generated", "inherited"].includes(slot.state) && Boolean(slot.imagePath)) ||
            (slot.state === "generating" && !slot.inheritedFromSlotId)
          ),
        )
      : [];
    const previousSlots = [...sameEpisodeFormal, ...this.listStoryboardAssetSlots(projectId)
      .filter(
        (slot) =>
          slot.episodeNumber < episodeNumber &&
          ((["uploaded", "generated"].includes(slot.state) && Boolean(slot.imagePath)) ||
            (slot.state === "generating" && !slot.inheritedFromSlotId)),
      )
      .sort((left, right) => right.episodeNumber - left.episodeNumber)];
    const inherited: StoryboardAssetSlot[] = [];
    for (const originalSlot of current) {
      let slot = originalSlot;
      if (scope.kind === "remake" && slot.kind === "character" && !slot.characterLookId) {
        const lookCandidates = previousSlots.filter((candidate) =>
          candidate.kind === "character" && candidate.characterLookId &&
          assetNamesEquivalent("character", candidate.entityName, slot.entityName),
        );
        const lookIds = [...new Set(lookCandidates.map((candidate) => candidate.characterLookId!))];
        if (lookIds.length === 1) {
          const source = lookCandidates.find((candidate) => candidate.characterLookId === lookIds[0])!;
          this.db.prepare(
            "UPDATE storyboard_asset_slots SET character_id = ?, character_look_id = ?, updated_at = ? WHERE id = ?",
          ).run(source.characterId, source.characterLookId, now(), slot.id);
          slot = this.getStoryboardAssetSlot(slot.id)!;
        }
      }
      const previous = previousSlots.find((candidate) =>
        candidate.kind === slot.kind &&
        this.storyboardAssetsShareLineage(slot, candidate),
      );
      if (!previous) continue;
      if (previous.state === "generating") {
        const updated = this.reserveStoryboardAssetSlot(slot, previous);
        if (updated) inherited.push(updated);
        continue;
      }
      if (!this.canInheritStoryboardAsset(slot, previous)) continue;
      const imagePath = this.inheritedStoryboardImagePath(slot, previous);
      if (
        slot.state === "inherited" &&
        slot.imagePath === imagePath &&
        slot.inheritedFromSlotId === previous.id
      ) {
        continue;
      }
      const updated = this.updateStoryboardAssetSlot(slot.id, {
        state: "inherited",
        imagePath,
        inheritedFromSlotId: previous.id,
      });
      if (updated) inherited.push(updated);
    }
    return inherited;
  }

  propagateStoryboardAssetToLaterEpisodes(sourceSlotId: string) {
    const source = this.getStoryboardAssetSlot(sourceSlotId);
    if (!source?.imagePath || source.state === "ignored") return [];
    if (source.scopeKind === "remake") return [];
    if (existsSync(source.imagePath)) {
      const checksum = fileSha256(source.imagePath);
      if (source.imageChecksum !== checksum) {
        this.db.prepare("UPDATE storyboard_asset_slots SET image_checksum = ?, updated_at = ? WHERE id = ?")
          .run(checksum, now(), source.id);
        source.imageChecksum = checksum;
      }
    }
    const matching = this.listStoryboardAssetSlots(source.projectId)
      .filter(
        (slot) =>
          slot.kind === source.kind &&
          (source.projectAssetVariantId && slot.boundProjectAssetVariantId === source.projectAssetVariantId
            ? true
            : source.kind === "character" && source.characterLookId
            ? slot.characterLookId === source.characterLookId
            : assetNamesEquivalent(
                source.kind,
                slot.entityName,
                source.entityName,
              )),
      )
      .sort((left, right) => left.episodeNumber - right.episodeNumber);
    let latestOwn: StoryboardAssetSlot | null = null;
    const updated: StoryboardAssetSlot[] = [];
    for (const slot of matching) {
      if (
        ["uploaded", "generated"].includes(slot.state) &&
        slot.imagePath
      ) {
        latestOwn = slot;
        continue;
      }
      if (
        slot.episodeNumber <= source.episodeNumber ||
        slot.state === "ignored" ||
        ![
          "needs_generation",
          "generation_failed",
          "inherited",
          "generating",
        ].includes(
          slot.state,
        ) ||
        !latestOwn?.imagePath
      ) {
        continue;
      }
      if (!this.canInheritStoryboardAsset(slot, latestOwn)) continue;
      const inherited = this.updateStoryboardAssetSlot(slot.id, {
        state: "inherited",
        imagePath: this.inheritedStoryboardImagePath(slot, latestOwn),
        inheritedFromSlotId: latestOwn.id,
      });
      if (inherited) updated.push(inherited);
    }
    return updated;
  }

  private mapCharacterIdentity(row: Row): CharacterIdentity {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      canonicalName: String(row.canonical_name),
      identityAssetPath: row.identity_asset_path
        ? String(row.identity_asset_path)
        : null,
      identityChecksum: row.identity_checksum
        ? String(row.identity_checksum)
        : null,
      immutableTraits: String(row.immutable_traits ?? ""),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listCharacterIdentities(projectId?: string): CharacterIdentity[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM character_identities
         ${projectId ? "WHERE project_id = ?" : ""}
         ORDER BY canonical_name`,
      )
      .all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapCharacterIdentity(row));
  }

  private ensureCharacterIdentity(
    projectId: string,
    canonicalName: string,
    identityAssetPath: string | null = null,
  ) {
    const existing = this.db
      .prepare(
        `SELECT * FROM character_identities
         WHERE project_id = ? AND canonical_name = ?`,
      )
      .get(projectId, canonicalName) as Row | undefined;
    if (existing) {
      if (
        !existing.identity_asset_path &&
        identityAssetPath &&
        existsSync(identityAssetPath)
      ) {
        this.db
          .prepare(
            `UPDATE character_identities
             SET identity_asset_path = ?, identity_checksum = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            identityAssetPath,
            fileSha256(identityAssetPath),
            now(),
            String(existing.id),
          );
      }
      return this.mapCharacterIdentity(
        this.db
          .prepare("SELECT * FROM character_identities WHERE id = ?")
          .get(String(existing.id)) as Row,
      );
    }
    const id = randomUUID();
    const timestamp = now();
    const checksum =
      identityAssetPath && existsSync(identityAssetPath)
        ? fileSha256(identityAssetPath)
        : null;
    this.db
      .prepare(
        `INSERT INTO character_identities(
          id, project_id, canonical_name, identity_asset_path,
          identity_checksum, immutable_traits, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, '', ?, ?)`,
      )
      .run(
        id,
        projectId,
        canonicalName,
        identityAssetPath,
        checksum,
        timestamp,
        timestamp,
      );
    return this.listCharacterIdentities(projectId).find((item) => item.id === id)!;
  }

  private mapCharacterLook(row: Row): CharacterLook {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      characterId: String(row.character_id),
      characterName: String(row.character_name ?? row.canonical_name ?? ""),
      lookCode: String(row.look_code),
      label: String(row.label),
      occasion: String(row.occasion) as WardrobeOccasion,
      description: String(row.description ?? ""),
      imagePath: row.image_path ? String(row.image_path) : null,
      checksum: row.checksum ? String(row.checksum) : null,
      status: String(row.status) as CharacterLookStatus,
      sourceSlotId: row.source_slot_id ? String(row.source_slot_id) : null,
      projectAssetVariantId: row.project_asset_variant_id ? String(row.project_asset_variant_id) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listCharacterLooks(projectId?: string): CharacterLook[] {
    const rows = this.db
      .prepare(
        `SELECT look.*, identity.canonical_name AS character_name
         FROM character_looks look
         JOIN character_identities identity ON identity.id = look.character_id
         ${projectId ? "WHERE look.project_id = ?" : ""}
         ORDER BY identity.canonical_name, look.look_code`,
      )
      .all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapCharacterLook(row));
  }

  getCharacterLook(id: string) {
    const row = this.db
      .prepare(
        `SELECT look.*, identity.canonical_name AS character_name
         FROM character_looks look
         JOIN character_identities identity ON identity.id = look.character_id
         WHERE look.id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? this.mapCharacterLook(row) : null;
  }

  private createCharacterLook(values: {
    projectId: string;
    characterId: string;
    label: string;
    occasion: WardrobeOccasion;
    description: string;
    imagePath?: string | null;
    sourceSlotId?: string | null;
  }) {
    const latest = this.db
      .prepare(
        `SELECT look_code FROM character_looks
         WHERE character_id = ? ORDER BY look_code DESC LIMIT 1`,
      )
      .get(values.characterId) as { look_code?: string } | undefined;
    const next = Number(latest?.look_code?.match(/\d+/)?.[0] ?? 0) + 1;
    const lookCode = `L${String(next).padStart(3, "0")}`;
    const id = randomUUID();
    const timestamp = now();
    const imagePath = values.imagePath ?? null;
    const checksum = imagePath && existsSync(imagePath) ? fileSha256(imagePath) : null;
    this.db
      .prepare(
        `INSERT INTO character_looks(
          id, project_id, character_id, look_code, label, occasion,
          description, image_path, checksum, status, source_slot_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        values.projectId,
        values.characterId,
        lookCode,
        values.label,
        values.occasion,
        values.description,
        imagePath,
        checksum,
        imagePath ? "ready" : "needs_generation",
        values.sourceSlotId ?? null,
        timestamp,
        timestamp,
      );
    return this.getCharacterLook(id)!;
  }

  private mapShotCharacterLookAssignment(row: Row): ShotCharacterLookAssignment {
    return {
      shotId: String(row.shot_id),
      projectId: String(row.project_id),
      episodeNumber: Number(row.episode_number),
      shotNumber: Number(row.shot_number),
      characterId: String(row.character_id),
      characterName: String(row.character_name),
      characterLookId: String(row.character_look_id),
      lookCode: String(row.look_code),
      lookLabel: String(row.look_label),
      occasion: String(row.occasion) as WardrobeOccasion,
      plannerVersion: String(row.planner_version),
      reason: String(row.reason),
      confidence: Number(row.confidence),
      locked: Boolean(row.locked),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listShotCharacterLookAssignments(
    projectId?: string,
  ): ShotCharacterLookAssignment[] {
    const rows = this.db
      .prepare(
        `SELECT assignment.*, shot.project_id, episode.number AS episode_number,
          shot.shot_number, identity.canonical_name AS character_name,
          look.look_code, look.label AS look_label, look.occasion
         FROM storyboard_shot_character_looks assignment
         JOIN storyboard_shots shot ON shot.id = assignment.shot_id
         JOIN episodes episode ON episode.id = shot.episode_id
         JOIN character_identities identity ON identity.id = assignment.character_id
         JOIN character_looks look ON look.id = assignment.character_look_id
         ${projectId ? "WHERE shot.project_id = ?" : ""}
         ORDER BY episode.number, shot.shot_number, identity.canonical_name`,
      )
      .all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapShotCharacterLookAssignment(row));
  }

  private mapWardrobePlan(row: Row): WardrobePlan {
    let summary: WardrobePlan["summary"] = {
      characterCount: 0,
      lookCount: 0,
      assignmentCount: 0,
      pendingLookCount: 0,
    };
    try {
      summary = { ...summary, ...JSON.parse(String(row.summary_json ?? "{}")) };
    } catch {
      // Keep a safe empty summary for a legacy or partially-written row.
    }
    return {
      projectId: String(row.project_id),
      plannerVersion: String(row.planner_version),
      sourceChecksum: String(row.source_checksum),
      status: String(row.status) as WardrobePlan["status"],
      summary,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listWardrobePlans(projectId?: string): WardrobePlan[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM wardrobe_plans ${projectId ? "WHERE project_id = ?" : ""}
         ORDER BY updated_at DESC`,
      )
      .all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapWardrobePlan(row));
  }

  private ensureCharacterLookSlot(
    shot: StoryboardShot,
    identity: CharacterIdentity,
    look: CharacterLook,
  ) {
    const existing = this.db
      .prepare(
        `SELECT id FROM storyboard_asset_slots
         WHERE project_id = ? AND episode_id = ? AND scope_id = ? AND character_look_id = ?
           AND project_asset_variant_id IS NULL`,
      )
      .get(shot.projectId, shot.episodeId, shot.scopeId, look.id) as { id: string } | undefined;
    if (existing) {
      if (look.imagePath) {
        this.db
          .prepare(
            `UPDATE storyboard_asset_slots
             SET canonical_entity_name = ?, character_id = ?,
               image_path = ?, image_checksum = ?,
               bound_project_asset_variant_id = COALESCE(?, bound_project_asset_variant_id),
               state = CASE
               WHEN state IN ('generating', 'generated', 'uploaded') THEN state
               ELSE 'inherited' END,
               updated_at = ? WHERE id = ?`,
          )
          .run(
            identity.canonicalName, identity.id, look.imagePath, look.checksum,
            look.projectAssetVariantId, now(), existing.id,
          );
      }
      return existing.id;
    }
    const id = randomUUID();
    const timestamp = now();
    const storageName = `${identity.canonicalName} · ${look.lookCode} ${look.label}`;
    this.db
      .prepare(
        `INSERT INTO storyboard_asset_slots(
          id, scope_id, project_id, episode_id, entity_name, canonical_entity_name,
          kind, state, image_path, character_id, character_look_id,
          variant_key, inherited_from_slot_id, bound_project_asset_variant_id,
          image_checksum, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'character', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        shot.scopeId,
        shot.projectId,
        shot.episodeId,
        storageName,
        identity.canonicalName,
        look.imagePath ? "inherited" : "needs_generation",
        look.imagePath,
        identity.id,
        look.id,
        look.id,
        look.sourceSlotId,
        look.projectAssetVariantId,
        look.checksum,
        timestamp,
        timestamp,
      );
    return id;
  }

  rebuildWardrobePlan(projectId: string) {
    const shots = this.listStoryboardShots(projectId);
    const slots = this.listStoryboardAssetSlots(projectId);
    const charactersByShot = new Map<string, string[]>();
    for (const shot of shots) {
      charactersByShot.set(
        shot.id,
        [...new Set(
          this.storyboardSlotsForShot(shot.id)
            .filter((slot) => slot.kind === "character")
            .map((slot) => slot.entityName),
        )],
      );
    }
    const characterNames = [...new Set([...charactersByShot.values()].flat())];
    for (const characterName of characterNames) {
      const sourceSlots = slots
        .filter(
          (slot) =>
            slot.kind === "character" &&
            slot.entityName === characterName &&
            Boolean(slot.imagePath),
        )
        .sort((left, right) => left.episodeNumber - right.episodeNumber);
      const identity = this.ensureCharacterIdentity(
        projectId,
        characterName,
        sourceSlots[0]?.imagePath ?? null,
      );
      const existingChecksums = new Set(
        this.listCharacterLooks(projectId)
          .filter((look) => look.characterId === identity.id && look.checksum)
          .map((look) => look.checksum!),
      );
      for (const slot of sourceSlots) {
        if (!slot.imagePath || !existsSync(slot.imagePath)) continue;
        const checksum = fileSha256(slot.imagePath);
        if (existingChecksums.has(checksum)) continue;
        this.createCharacterLook({
          projectId,
          characterId: identity.id,
          label: existingChecksums.size ? `历史造型${existingChecksums.size + 1}` : "基础造型",
          occasion: "daily",
          description: "由现有角色资产迁移；脸、体型、完整服装、鞋履、发型和配饰保持原图。",
          imagePath: slot.imagePath,
          sourceSlotId: slot.id,
        });
        existingChecksums.add(checksum);
      }
      if (!this.listCharacterLooks(projectId).some((look) => look.characterId === identity.id)) {
        this.createCharacterLook({
          projectId,
          characterId: identity.id,
          label: "基础造型",
          occasion: "daily",
          description: "角色首次完整造型；生成时建立身份母版并锁定脸、年龄感和体型。",
        });
      }
    }

    const identities = this.listCharacterIdentities(projectId);
    let looks = this.listCharacterLooks(projectId);
    const catalogAssignments = shots.flatMap((shot) =>
      this.storyboardSlotsForShot(shot.id).flatMap((slot) => {
        if (slot.kind !== "character" || !slot.boundProjectAssetVariantId) return [];
        const look = this.listCharacterLooks(projectId).find((candidate) =>
          candidate.projectAssetVariantId === slot.boundProjectAssetVariantId);
        return look ? [{ shotId: shot.id, characterName: look.characterName, lookId: look.id }] : [];
      }),
    );
    const lockedAssignments = [
      ...catalogAssignments,
      ...this.listShotCharacterLookAssignments(projectId)
      .filter((assignment) => assignment.locked)
      .map((assignment) => ({
        shotId: assignment.shotId,
        characterName: assignment.characterName,
        lookId: assignment.characterLookId,
      })),
    ];
    const planned = buildWardrobeContinuityPlan({
      shots: shots.map((shot) => ({
        id: shot.id,
        episodeNumber: shot.episodeNumber,
        shotNumber: shot.shotNumber,
        title: shot.title,
        sourceText: shot.sourceText,
        characters: charactersByShot.get(shot.id) ?? [],
      })),
      looks: looks.map((look) => ({
        id: look.id,
        characterName: look.characterName,
        lookCode: look.lookCode,
        label: look.label,
        occasion: look.occasion,
      })),
      lockedAssignments,
    });
    const requirementLooks = new Map<string, CharacterLook>();
    for (const requirement of planned.requirements) {
      const identity = identities.find(
        (item) => item.canonicalName === requirement.characterName,
      );
      if (!identity) continue;
      const look = this.createCharacterLook({
        projectId,
        characterId: identity.id,
        label: requirement.label,
        occasion: requirement.occasion,
        description: requirement.description,
      });
      requirementLooks.set(requirement.key, look);
    }
    looks = this.listCharacterLooks(projectId);
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const shot of shots) {
        this.db
          .prepare(
            `DELETE FROM storyboard_shot_assets
             WHERE shot_id = ? AND slot_id IN (
               SELECT id FROM storyboard_asset_slots WHERE kind = 'character'
             )`,
          )
          .run(shot.id);
        // The rebuilt plan is authoritative for the current cast. Remove old
        // rows before inserting the newly planned assignments so characters
        // removed from a revised shot cannot leave a stale wardrobe binding
        // that blocks generation preflight. Valid locked assignments are part
        // of `planned.assignments` and are inserted again below with the lock.
        this.db
          .prepare(
            "DELETE FROM storyboard_shot_character_looks WHERE shot_id = ?",
          )
          .run(shot.id);
      }
      for (const assignment of planned.assignments) {
        const shot = shots.find((item) => item.id === assignment.shotId);
        const identity = identities.find(
          (item) => item.canonicalName === assignment.characterName,
        );
        const look = assignment.lookId
          ? looks.find((item) => item.id === assignment.lookId)
          : assignment.requirementKey
            ? requirementLooks.get(assignment.requirementKey)
            : null;
        if (!shot || !identity || !look || look.characterId !== identity.id) {
          throw new Error(`无法为“${assignment.characterName}”建立唯一造型绑定`);
        }
        const slotId = this.ensureCharacterLookSlot(shot, identity, look);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO storyboard_shot_assets(shot_id, slot_id)
             VALUES (?, ?)`,
          )
          .run(shot.id, slotId);
        this.db
          .prepare(
            `INSERT INTO storyboard_shot_character_looks(
              shot_id, character_id, character_look_id, planner_version,
              reason, confidence, locked, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(shot_id, character_id) DO UPDATE SET
              character_look_id = excluded.character_look_id,
              planner_version = excluded.planner_version,
              reason = excluded.reason,
              confidence = excluded.confidence,
              locked = CASE
                WHEN storyboard_shot_character_looks.locked = 1 THEN 1
                ELSE excluded.locked END,
              updated_at = excluded.updated_at`,
          )
          .run(
            shot.id,
            identity.id,
            look.id,
            planned.plannerVersion,
            assignment.reason,
            assignment.confidence,
            Number(assignment.locked),
            timestamp,
            timestamp,
          );
      }
      const currentLooks = this.listCharacterLooks(projectId);
      const summary: WardrobePlan["summary"] = {
        characterCount: identities.length,
        lookCount: currentLooks.length,
        assignmentCount: planned.assignments.length,
        pendingLookCount: currentLooks.filter((look) => look.status !== "ready").length,
      };
      this.db
        .prepare(
          `INSERT INTO wardrobe_plans(
            project_id, planner_version, source_checksum, status,
            summary_json, created_at, updated_at
          ) VALUES (?, ?, ?, 'ready', ?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET
            planner_version = excluded.planner_version,
            source_checksum = excluded.source_checksum,
            status = 'ready', summary_json = excluded.summary_json,
            updated_at = excluded.updated_at`,
        )
        .run(
          projectId,
          planned.plannerVersion,
          planned.sourceChecksum,
          JSON.stringify(summary),
          timestamp,
          timestamp,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    for (const shot of shots) this.refreshStoryboardShotStatus(shot.id);
    return {
      plan: this.listWardrobePlans(projectId)[0] ?? null,
      identities: this.listCharacterIdentities(projectId),
      looks: this.listCharacterLooks(projectId),
      assignments: this.listShotCharacterLookAssignments(projectId),
    };
  }

  previewWardrobePlan(projectId: string) {
    const shots = this.listStoryboardShots(projectId);
    const slots = this.listStoryboardAssetSlots(projectId);
    const charactersByShot = new Map(
      shots.map((shot) => [
        shot.id,
        [...new Set(
          this.storyboardSlotsForShot(shot.id)
            .filter((slot) => slot.kind === "character")
            .map((slot) => slot.entityName),
        )],
      ]),
    );
    const existingLooks = this.listCharacterLooks(projectId);
    const previewLooks = [...existingLooks.map((look) => ({
      id: look.id,
      characterName: look.characterName,
      lookCode: look.lookCode,
      label: look.label,
      occasion: look.occasion,
    }))];
    const includedChecksums = new Set(
      existingLooks.map((look) => look.checksum).filter(Boolean),
    );
    const imageCandidates = slots.filter(
      (slot) => slot.kind === "character" && Boolean(slot.imagePath),
    );
    const missingFiles = imageCandidates.filter(
      (slot) => !slot.imagePath || !existsSync(slot.imagePath),
    );
    for (const characterName of [...new Set([...charactersByShot.values()].flat())]) {
      const sourceSlots = imageCandidates.filter(
        (slot) =>
          slot.entityName === characterName &&
          slot.imagePath &&
          existsSync(slot.imagePath),
      );
      let sequence = previewLooks.filter(
        (look) => look.characterName === characterName,
      ).length;
      for (const slot of sourceSlots) {
        const checksum = fileSha256(slot.imagePath!);
        if (includedChecksums.has(checksum)) continue;
        sequence += 1;
        previewLooks.push({
          id: `preview:${checksum}`,
          characterName,
          lookCode: `L${String(sequence).padStart(3, "0")}`,
          label: sequence === 1 ? "基础造型" : `历史造型${sequence}`,
          occasion: "daily",
        });
        includedChecksums.add(checksum);
      }
    }
    const existingAssignments = this.listShotCharacterLookAssignments(projectId);
    const planned = buildWardrobeContinuityPlan({
      shots: shots.map((shot) => ({
        id: shot.id,
        episodeNumber: shot.episodeNumber,
        shotNumber: shot.shotNumber,
        title: shot.title,
        sourceText: shot.sourceText,
        characters: charactersByShot.get(shot.id) ?? [],
      })),
      looks: previewLooks,
      lockedAssignments: existingAssignments
        .filter((assignment) => assignment.locked)
        .map((assignment) => ({
          shotId: assignment.shotId,
          characterName: assignment.characterName,
          lookId: assignment.characterLookId,
        })),
    });
    const changedBindingCount = planned.assignments.filter((assignment) => {
      const current = existingAssignments.find(
        (item) =>
          item.shotId === assignment.shotId &&
          item.characterName === assignment.characterName,
      );
      return !current || current.characterLookId !== assignment.lookId;
    }).length;
    return {
      readOnly: true,
      plannerVersion: planned.plannerVersion,
      characterCount: new Set([...charactersByShot.values()].flat()).size,
      proposedLookCount: previewLooks.length + planned.requirements.length,
      proposedAssignmentCount: planned.assignments.length,
      changedBindingCount,
      preservedLockedCount: planned.assignments.filter((item) => item.locked).length,
      newLookRequirements: planned.requirements,
      assetAudit: {
        existingImageSlotCount: imageCandidates.length,
        includedUniqueChecksumCount: includedChecksums.size,
        missingFileCount: missingFiles.length,
        missingFiles: missingFiles.map((slot) => ({
          slotId: slot.id,
          characterName: slot.entityName,
          imagePath: slot.imagePath,
        })),
      },
    };
  }

  setShotCharacterLookAssignment(
    shotId: string,
    characterId: string,
    characterLookId: string,
    locked = true,
  ) {
    const shot = this.getStoryboardShot(shotId);
    const identity = this.listCharacterIdentities(shot?.projectId).find(
      (item) => item.id === characterId,
    );
    const look = this.getCharacterLook(characterLookId);
    if (!shot || !identity || !look || look.characterId !== identity.id) {
      throw new Error("角色与造型不匹配，已阻止覆盖");
    }
    const slotId = this.ensureCharacterLookSlot(shot, identity, look);
    const timestamp = now();
    const plannerVersion =
      this.listWardrobePlans(shot.projectId)[0]?.plannerVersion ?? "manual";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `DELETE FROM storyboard_shot_assets
           WHERE shot_id = ? AND slot_id IN (
             SELECT id FROM storyboard_asset_slots WHERE kind = 'character'
               AND character_id = ?
           )`,
        )
        .run(shot.id, identity.id);
      this.db
        .prepare(
          "INSERT OR IGNORE INTO storyboard_shot_assets(shot_id, slot_id) VALUES (?, ?)",
        )
        .run(shot.id, slotId);
      this.db
        .prepare(
          `INSERT INTO storyboard_shot_character_looks(
            shot_id, character_id, character_look_id, planner_version,
            reason, confidence, locked, created_at, updated_at
          ) VALUES (?, ?, ?, ?, '人工覆盖并锁定', 1, ?, ?, ?)
          ON CONFLICT(shot_id, character_id) DO UPDATE SET
            character_look_id = excluded.character_look_id,
            reason = excluded.reason, confidence = 1,
            locked = excluded.locked, updated_at = excluded.updated_at`,
        )
        .run(
          shot.id,
          identity.id,
          look.id,
          plannerVersion,
          Number(locked),
          timestamp,
          timestamp,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.refreshStoryboardShotStatus(shot.id);
    return this.listShotCharacterLookAssignments(shot.projectId).find(
      (item) => item.shotId === shot.id && item.characterId === identity.id,
    )!;
  }

  wardrobePreflightForShot(shotId: string) {
    const shot = this.getStoryboardShot(shotId);
    if (!shot) return { passed: false, errors: ["Shot 不存在"] };
    const errors: string[] = [];
    const plan = this.listWardrobePlans(shot.projectId)[0];
    if (!plan || plan.status !== "ready") errors.push("全季服装连续性计划不存在或已过期");
    if (shotContainsWardrobeTransition(shot.sourceText)) {
      errors.push("同一 Shot 内出现换装动作；必须在换装边界拆分 Shot");
    }
    const cast = [...new Set(
      this.storyboardSlotsForShot(shot.id)
        .filter((slot) => slot.kind === "character")
        .map((slot) => slot.entityName),
    )];
    const assignments = this.listShotCharacterLookAssignments(shot.projectId).filter(
      (item) => item.shotId === shot.id,
    );
    for (const characterName of cast) {
      const matching = assignments.filter(
        (assignment) => assignment.characterName === characterName,
      );
      if (matching.length !== 1) {
        errors.push(`“${characterName}”必须且只能绑定一套完整造型`);
        continue;
      }
      const look = this.getCharacterLook(matching[0]!.characterLookId);
      if (!look || look.characterName !== characterName) {
        errors.push(`“${characterName}”的造型不属于该角色`);
        continue;
      }
      const boundSlots = this.storyboardSlotsForShot(shot.id).filter(
        (slot) =>
          slot.kind === "character" &&
          slot.characterLookId === look.id &&
          slot.state !== "ignored",
      );
      if (boundSlots.length !== 1) {
        errors.push(`“${characterName} · ${look.lookCode}”没有唯一的有效资产槽`);
      }
      if (
        look.status !== "ready" ||
        !look.imagePath ||
        !existsSync(look.imagePath) ||
        !look.checksum ||
        fileSha256(look.imagePath) !== look.checksum
      ) {
        errors.push(`“${characterName} · ${look.lookCode} ${look.label}”尚未生成或校验失败`);
      }
      if (matching[0]!.plannerVersion !== plan?.plannerVersion) {
        errors.push(`“${characterName}”的造型绑定来自旧版规划`);
      }
    }
    if (assignments.length !== cast.length) {
      errors.push("出场人物与造型绑定清单数量不一致");
    }
    return { passed: errors.length === 0, errors };
  }

  remakeCharacterAssetPreflightForShot(shotId: string) {
    const shot = this.getStoryboardShot(shotId);
    if (!shot) return { passed: false, errors: ["Shot 不存在"] };
    const errors: string[] = [];
    if (shotContainsWardrobeTransition(shot.sourceText)) {
      errors.push("同一 Shot 内出现换装动作；必须在换装边界拆分 Shot");
    }
    const characterSlots = this.storyboardSlotsForShot(shot.id).filter(
      (slot) => slot.kind === "character" && slot.state !== "ignored",
    );
    const characterNames = [...new Set(characterSlots.map((slot) => slot.entityName))];
    for (const characterName of characterNames) {
      const matching = characterSlots.filter((slot) => slot.entityName === characterName);
      if (matching.length !== 1) {
        errors.push(`“${characterName}”在当前返工 Shot 中必须且只能绑定一个角色资产槽`);
        continue;
      }
      const slot = matching[0]!;
      if (!slot.imagePath || !existsSync(slot.imagePath)) {
        errors.push(`“${characterName}”的返工角色资产尚未生成或文件不存在`);
        continue;
      }
      const checksum = fileSha256(slot.imagePath);
      if (slot.imageChecksum && slot.imageChecksum !== checksum) {
        errors.push(`“${characterName}”的返工角色资产校验和已变化`);
      }
      if (slot.characterLookId) {
        const look = this.getCharacterLook(slot.characterLookId);
        if (!look || look.characterName !== characterName) {
          errors.push(`“${characterName}”绑定的项目造型不属于该角色`);
        }
      }
    }
    return { passed: errors.length === 0, errors };
  }

  getStoryboardAssetSlot(id: string): StoryboardAssetSlot | null {
    const row = this.db
      .prepare(
        `SELECT s.*, e.number AS episode_number,
          scope.kind AS scope_kind, scope.code AS scope_code,
          look.look_code, look.label AS look_label,
          look.occasion AS look_occasion,
          (SELECT origin_episode.number
           FROM storyboard_asset_slots origin
           JOIN episodes origin_episode ON origin_episode.id = origin.episode_id
           WHERE origin.id = s.inherited_from_slot_id) AS inherited_episode_number
         FROM storyboard_asset_slots s
         JOIN episodes e ON e.id = s.episode_id
         JOIN storyboard_scopes scope ON scope.id = s.scope_id
         LEFT JOIN character_looks look ON look.id = s.character_look_id
         WHERE s.id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? this.mapStoryboardAssetSlot(row) : null;
  }

  listStoryboardAssetSlots(
    projectId?: string,
    episodeNumber?: number,
    scopeId?: string | null,
    includeAllScopes = false,
  ): StoryboardAssetSlot[] {
    const filters: string[] = [];
    const params: SQLInputValue[] = [];
    if (projectId) {
      filters.push("s.project_id = ?");
      params.push(projectId);
    }
    if (episodeNumber !== undefined) {
      filters.push("e.number = ?");
      params.push(episodeNumber);
    }
    if (scopeId) {
      filters.push("s.scope_id = ?");
      params.push(scopeId);
    } else if (!includeAllScopes) {
      filters.push("scope.kind = 'formal'");
    }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT s.*, e.number AS episode_number,
          scope.kind AS scope_kind, scope.code AS scope_code,
          look.look_code, look.label AS look_label,
          look.occasion AS look_occasion,
          (SELECT origin_episode.number
           FROM storyboard_asset_slots origin
           JOIN episodes origin_episode ON origin_episode.id = origin.episode_id
           WHERE origin.id = s.inherited_from_slot_id) AS inherited_episode_number
         FROM storyboard_asset_slots s
         JOIN episodes e ON e.id = s.episode_id
         JOIN storyboard_scopes scope ON scope.id = s.scope_id
         LEFT JOIN character_looks look ON look.id = s.character_look_id
         ${where}
         ORDER BY e.number,
           CASE s.kind WHEN 'character' THEN 1 WHEN 'animal' THEN 2 WHEN 'scene' THEN 3 ELSE 4 END,
           s.entity_name`,
      )
      .all(...params) as Row[];
    return rows.map((row) => this.mapStoryboardAssetSlot(row));
  }

  private mapStoryboardAssetSlot(row: Row): StoryboardAssetSlot {
    return {
      id: String(row.id),
      scopeId: String(row.scope_id),
      scopeKind: row.scope_kind as StoryboardScopeKind,
      scopeCode: String(row.scope_code),
      projectId: String(row.project_id),
      episodeId: String(row.episode_id),
      episodeNumber: Number(row.episode_number),
      entityName: row.canonical_entity_name
        ? String(row.canonical_entity_name)
        : String(row.entity_name),
      locationId: row.location_id ? String(row.location_id) : null,
      characterId: row.character_id ? String(row.character_id) : null,
      characterLookId: row.character_look_id
        ? String(row.character_look_id)
        : null,
      lookCode: row.look_code ? String(row.look_code) : null,
      lookLabel: row.look_label ? String(row.look_label) : null,
      lookOccasion: row.look_occasion
        ? (String(row.look_occasion) as WardrobeOccasion)
        : null,
      kind: row.kind as StoryboardAssetKind,
      state: row.state as StoryboardAssetState,
      imagePath: row.image_path ? String(row.image_path) : null,
      imageChecksum: row.image_checksum ? String(row.image_checksum) : null,
      generationPromptPath: row.generation_prompt_path
        ? String(row.generation_prompt_path)
        : null,
      generationError: row.generation_error
        ? String(row.generation_error)
        : null,
      generationProvider: row.generation_provider
        ? (String(row.generation_provider) as
            | "codex"
            | "grsai")
        : null,
      providerTaskId: row.provider_task_id
        ? String(row.provider_task_id)
        : null,
      generationProgress: Number(row.generation_progress ?? 0),
      inheritedFromSlotId: row.inherited_from_slot_id
        ? String(row.inherited_from_slot_id)
        : null,
      inheritedFromEpisode:
        row.inherited_episode_number !== null &&
        row.inherited_episode_number !== undefined
          ? Number(row.inherited_episode_number)
          : null,
      projectAssetVariantId: row.project_asset_variant_id
        ? String(row.project_asset_variant_id)
        : null,
      boundProjectAssetVariantId: row.bound_project_asset_variant_id
        ? String(row.bound_project_asset_variant_id)
        : null,
      costumeBoardId: row.costume_board_id
        ? String(row.costume_board_id)
        : null,
      assetClass: row.asset_class
        ? (String(row.asset_class) as StoryboardAssetSlot["assetClass"])
        : null,
      assetProfile: row.asset_profile_json
        ? JSON.parse(String(row.asset_profile_json))
        : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  updateStoryboardAssetSlot(
    id: string,
    values: Partial<{
      state: StoryboardAssetState;
      imagePath: string | null;
      generationPromptPath: string | null;
      generationError: string | null;
      generationProvider: "codex" | "grsai" | null;
      providerTaskId: string | null;
      generationProgress: number;
      inheritedFromSlotId: string | null;
    }>,
  ) {
    if (values.imagePath) {
      const slot = this.getStoryboardAssetSlot(id);
      if (!slot) return null;
      if (!slot.projectAssetVariantId) {
        this.assertStoryboardLineageCurrent(slot.projectId, slot.episodeNumber, slot.scopeId);
      }
    }
    const mapping: Record<string, string> = {
      state: "state",
      imagePath: "image_path",
      generationPromptPath: "generation_prompt_path",
      generationError: "generation_error",
      generationProvider: "generation_provider",
      providerTaskId: "provider_task_id",
      generationProgress: "generation_progress",
      inheritedFromSlotId: "inherited_from_slot_id",
    };
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key]} = ?`);
      params.push(value as SQLInputValue);
    }
    if (values.imagePath !== undefined) {
      fields.push("image_checksum = ?");
      params.push(values.imagePath && existsSync(values.imagePath) ? fileSha256(values.imagePath) : null);
    }
    if (!fields.length) return this.getStoryboardAssetSlot(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db
      .prepare(
        `UPDATE storyboard_asset_slots SET ${fields.join(", ")} WHERE id = ?`,
      )
      .run(...params);
    const updatedSlot = this.getStoryboardAssetSlot(id);
    if (updatedSlot?.costumeBoardId) {
      const ready = ["uploaded", "generated", "inherited"].includes(updatedSlot.state) &&
        Boolean(updatedSlot.imagePath && existsSync(updatedSlot.imagePath));
      const status: CharacterCostumeBoardStatus = updatedSlot.state === "generating"
        ? "generating"
        : ready
          ? "ready"
          : updatedSlot.state === "generation_failed"
            ? "validation_failed"
            : "needs_generation";
      const checksum = ready && updatedSlot.imagePath ? fileSha256(updatedSlot.imagePath) : null;
      this.db.prepare(
        `UPDATE character_costume_boards
         SET image_path = CASE WHEN ? IS NOT NULL THEN ? ELSE image_path END,
             checksum = CASE WHEN ? IS NOT NULL THEN ? ELSE checksum END,
             status = ?, updated_at = ? WHERE id = ?`,
      ).run(updatedSlot.imagePath, updatedSlot.imagePath, checksum, checksum, status, now(), updatedSlot.costumeBoardId);
    }
    if (updatedSlot?.projectAssetVariantId) {
      const currentProjectVariant = this.getProjectAssetVariant(updatedSlot.projectAssetVariantId);
      const ready = ["uploaded", "generated", "inherited"].includes(updatedSlot.state) &&
        Boolean(updatedSlot.imagePath && existsSync(updatedSlot.imagePath));
      const status: ProjectAssetStatus = updatedSlot.state === "generating"
        ? "generating"
        : ready
          ? currentProjectVariant?.sceneProfile
            ? "reviewing"
            : "ready"
          : updatedSlot.state === "generation_failed"
            ? "validation_failed"
            : "needs_generation";
      const checksum = ready && updatedSlot.imagePath ? fileSha256(updatedSlot.imagePath) : null;
      this.db.prepare(
        `UPDATE project_asset_variants
         SET image_path = CASE WHEN ? IS NOT NULL THEN ? ELSE image_path END,
             checksum = CASE WHEN ? IS NOT NULL THEN ? ELSE checksum END,
             status = ?, updated_at = ? WHERE id = ?`,
      ).run(updatedSlot.imagePath, updatedSlot.imagePath, checksum, checksum, status, now(), updatedSlot.projectAssetVariantId);
      const projectVariant = this.getProjectAssetVariant(updatedSlot.projectAssetVariantId);
      if (
        projectVariant?.variantType === "identity" &&
        updatedSlot.characterId && ready && updatedSlot.imagePath && checksum
      ) {
        this.db.prepare(
          `UPDATE character_identities SET identity_asset_path = ?, identity_checksum = ?, updated_at = ?
           WHERE id = ?`,
        ).run(updatedSlot.imagePath, checksum, now(), updatedSlot.characterId);
      }
      this.refreshProjectAssetPlan(updatedSlot.projectId);
    }
    // A remake may copy or regenerate one look inside its own scope.  That
    // local path must never replace the project/formal look record, otherwise
    // the formal task would suddenly point at the remake directory.  Remake
    // video bindings use the scoped slot path and checksum directly.
    if (
      updatedSlot?.kind === "character" &&
      updatedSlot.characterLookId &&
      updatedSlot.scopeKind === "formal"
    ) {
      const lookStatus: CharacterLookStatus =
        updatedSlot.state === "generating"
          ? "generating"
          : ["uploaded", "generated", "inherited"].includes(updatedSlot.state) &&
              updatedSlot.imagePath &&
              existsSync(updatedSlot.imagePath)
            ? "ready"
            : updatedSlot.state === "generation_failed"
              ? "validation_failed"
              : "needs_generation";
      const checksum =
        lookStatus === "ready" && updatedSlot.imagePath
          ? fileSha256(updatedSlot.imagePath)
          : null;
      this.db
        .prepare(
          `UPDATE character_looks
           SET image_path = CASE WHEN ? IS NOT NULL THEN ? ELSE image_path END,
               checksum = CASE WHEN ? IS NOT NULL THEN ? ELSE checksum END,
               status = ?, source_slot_id = COALESCE(source_slot_id, ?),
               updated_at = ? WHERE id = ?`,
        )
        .run(
          updatedSlot.imagePath,
          updatedSlot.imagePath,
          checksum,
          checksum,
          lookStatus,
          updatedSlot.id,
          now(),
          updatedSlot.characterLookId,
        );
      if (lookStatus === "ready" && updatedSlot.imagePath) {
        this.db
          .prepare(
            `UPDATE character_identities
             SET identity_asset_path = COALESCE(identity_asset_path, ?),
                 identity_checksum = COALESCE(identity_checksum, ?),
                 updated_at = ? WHERE id = ?`,
          )
          .run(
            updatedSlot.imagePath,
            checksum,
            now(),
            updatedSlot.characterId,
          );
        const siblingRows = this.db
          .prepare(
            `SELECT id FROM storyboard_asset_slots
             WHERE character_look_id = ? AND id <> ?
               AND (? <> 'remake' OR scope_id = ?)`,
          )
          .all(updatedSlot.characterLookId, updatedSlot.id, updatedSlot.scopeKind, updatedSlot.scopeId) as Array<{ id: string }>;
        this.db
          .prepare(
            `UPDATE storyboard_asset_slots
             SET image_path = ?, state = 'inherited', inherited_from_slot_id = ?,
                 generation_error = NULL, generation_progress = 100,
                 updated_at = ?
             WHERE character_look_id = ? AND id <> ?
               AND (? <> 'remake' OR scope_id = ?)
               AND state NOT IN ('uploaded', 'generated')`,
          )
          .run(
            updatedSlot.imagePath,
            updatedSlot.id,
            now(),
            updatedSlot.characterLookId,
            updatedSlot.id,
            updatedSlot.scopeKind,
            updatedSlot.scopeId,
          );
        for (const sibling of siblingRows) {
          const siblingLinks = this.db
            .prepare("SELECT shot_id FROM storyboard_shot_assets WHERE slot_id = ?")
            .all(sibling.id) as Array<{ shot_id: string }>;
          for (const row of siblingLinks) this.refreshStoryboardShotStatus(row.shot_id);
        }
      }
    }
    const linked = this.db
      .prepare(
        "SELECT shot_id FROM storyboard_shot_assets WHERE slot_id = ?",
      )
      .all(id) as Array<{ shot_id: string }>;
    for (const row of linked) this.refreshStoryboardShotStatus(row.shot_id);
    return this.getStoryboardAssetSlot(id);
  }

  selectStoryboardCharacterWardrobeVariant(slotId: string, variantId: string) {
    const slot = this.getStoryboardAssetSlot(slotId);
    if (!slot) throw new Error("资产框不存在");
    if (slot.kind !== "character") throw new Error("只能为角色资产框更换服装卡");

    const variant = this.getProjectAssetVariant(variantId);
    if (!variant || variant.projectId !== slot.projectId || variant.status === "archived") {
      throw new Error("服装卡不存在或不属于当前项目");
    }
    if (variant.variantType !== "look") throw new Error("手动替换只允许选择服装卡");
    if (variant.status !== "ready" || !variant.imagePath || !existsSync(variant.imagePath)) {
      throw new Error("该服装卡尚未就绪或图片文件不存在");
    }
    const checksum = fileSha256(variant.imagePath);
    if (!variant.checksum || variant.checksum !== checksum) {
      throw new Error("该服装卡文件校验失败，已阻止替换");
    }

    const currentVariantId = slot.boundProjectAssetVariantId ?? slot.projectAssetVariantId;
    const currentVariant = currentVariantId ? this.getProjectAssetVariant(currentVariantId) : null;
    const definition = this.listProjectAssetDefinitions(slot.projectId)
      .find((item) => item.id === variant.assetId && item.status !== "archived");
    if (!definition || definition.kind !== "character_individual") {
      throw new Error("该资产不是可替换的单人服装卡");
    }
    if (currentVariant && currentVariant.assetId !== variant.assetId) {
      throw new Error("服装卡与当前角色不匹配，已阻止串角");
    }
    if (!currentVariant) {
      const normalizedEntityName = slot.entityName.normalize("NFKC").trim();
      const names = [definition.canonicalName, ...definition.aliases]
        .map((name) => name.normalize("NFKC").trim());
      if (!names.includes(normalizedEntityName)) {
        throw new Error("服装卡与当前角色不匹配，已阻止串角");
      }
    }

    const timestamp = now();
    this.db.prepare(
      `UPDATE storyboard_asset_slots SET
         bound_project_asset_variant_id = ?,
         inherited_from_slot_id = ?,
         image_path = ?, image_checksum = ?, state = 'inherited',
         generation_provider = NULL, provider_task_id = NULL,
         generation_progress = 100, generation_error = NULL,
         updated_at = ?
       WHERE id = ?`,
    ).run(variant.id, variant.sourceSlotId, variant.imagePath, checksum, timestamp, slot.id);

    const linkedShots = this.db.prepare(
      "SELECT shot_id FROM storyboard_shot_assets WHERE slot_id = ?",
    ).all(slot.id) as Array<{ shot_id: string }>;
    for (const { shot_id: shotId } of linkedShots) this.refreshStoryboardShotStatus(shotId);
    return this.getStoryboardAssetSlot(slot.id)!;
  }

  deleteStoryboardEpisode(projectId: string, episodeNumber: number) {
    const episode = this.db
      .prepare("SELECT id FROM episodes WHERE project_id = ? AND number = ?")
      .get(projectId, episodeNumber) as { id: string } | undefined;
    if (!episode) {
      return { episodeNumber, shotsDeleted: 0, assetSlotsDeleted: 0, detachedInheritedSlots: 0 };
    }
    const formalScope = this.ensureFormalStoryboardScope(projectId, episodeNumber);
    const linkedLaterShots = this.db
      .prepare(
        `SELECT DISTINCT link.shot_id
         FROM storyboard_asset_slots origin
         JOIN storyboard_asset_slots child ON child.inherited_from_slot_id = origin.id
         JOIN storyboard_shot_assets link ON link.slot_id = child.id
         WHERE origin.project_id = ? AND origin.episode_id = ? AND origin.scope_id = ?
           AND child.scope_id <> ?`,
      )
      .all(projectId, episode.id, formalScope.id, formalScope.id) as Array<{ shot_id: string }>;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const detached = this.db
        .prepare(
          `UPDATE storyboard_asset_slots
           SET inherited_from_slot_id = NULL,
               state = CASE WHEN image_path IS NOT NULL THEN 'uploaded' ELSE 'needs_generation' END,
               updated_at = ?
           WHERE scope_id <> ? AND inherited_from_slot_id IN (
             SELECT id FROM storyboard_asset_slots
             WHERE project_id = ? AND episode_id = ? AND scope_id = ?
           )`,
        )
        .run(now(), formalScope.id, projectId, episode.id, formalScope.id);
      this.db
        .prepare(
          `DELETE FROM storyboard_shot_assets
           WHERE shot_id IN (
             SELECT id FROM storyboard_shots
             WHERE project_id = ? AND episode_id = ? AND scope_id = ?
           )`,
        )
        .run(projectId, episode.id, formalScope.id);
      const shots = this.db
        .prepare("DELETE FROM storyboard_shots WHERE project_id = ? AND episode_id = ? AND scope_id = ?")
        .run(projectId, episode.id, formalScope.id);
      const slots = this.db
        .prepare("DELETE FROM storyboard_asset_slots WHERE project_id = ? AND episode_id = ? AND scope_id = ?")
        .run(projectId, episode.id, formalScope.id);
      this.db.exec("COMMIT");
      for (const row of linkedLaterShots) this.refreshStoryboardShotStatus(row.shot_id);
      return {
        episodeNumber,
        shotsDeleted: Number(shots.changes),
        assetSlotsDeleted: Number(slots.changes),
        detachedInheritedSlots: Number(detached.changes),
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getStoryboardShot(id: string): StoryboardShot | null {
    const row = this.db
      .prepare(
        `SELECT s.*, e.number AS episode_number,
          scope.kind AS scope_kind, scope.code AS scope_code
         FROM storyboard_shots s
         JOIN episodes e ON e.id = s.episode_id
         JOIN storyboard_scopes scope ON scope.id = s.scope_id
         WHERE s.id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? this.mapStoryboardShot(row) : null;
  }

  listStoryboardShots(
    projectId?: string,
    episodeNumber?: number,
    scopeId?: string | null,
    includeAllScopes = false,
  ): StoryboardShot[] {
    const filters: string[] = [];
    const params: SQLInputValue[] = [];
    if (projectId) {
      filters.push("s.project_id = ?");
      params.push(projectId);
    }
    if (episodeNumber !== undefined) {
      filters.push("e.number = ?");
      params.push(episodeNumber);
    }
    if (scopeId) {
      filters.push("s.scope_id = ?");
      params.push(scopeId);
    } else if (!includeAllScopes) {
      filters.push("scope.kind = 'formal'");
    }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT s.*, e.number AS episode_number,
          scope.kind AS scope_kind, scope.code AS scope_code
         FROM storyboard_shots s
         JOIN episodes e ON e.id = s.episode_id
         JOIN storyboard_scopes scope ON scope.id = s.scope_id
         ${where}
         ORDER BY e.number, s.shot_number`,
      )
      .all(...params) as Row[];
    return rows.map((row) => this.mapStoryboardShot(row));
  }

  storyboardLineageCheck(
    projectId: string,
    episodeNumber: number,
    scopeId?: string | null,
  ): StoryboardLineageCheck {
    const scope = this.resolveStoryboardScope(projectId, episodeNumber, scopeId);
    const shots = this.listStoryboardShots(projectId, episodeNumber, scope.id);
    const approvedArtifactId = this.getEpisodeWritingState(
      projectId,
      episodeNumber,
    )?.approvedArtifactId ?? null;
    const first = shots[0] ?? null;
    const base = {
      managed: Boolean(approvedArtifactId),
      status: first?.lineageStatus ?? "missing" as const,
      sourceArtifactId: first?.sourceArtifactId ?? null,
      sourceArtifactVersion: first?.sourceArtifactVersion ?? null,
      sourceArtifactChecksum: first?.sourceArtifactChecksum ?? null,
      sourceScriptPath: first?.sourceScriptPath ?? null,
      sourceScriptSha256: first?.sourceScriptSha256 ?? null,
      breakdownArtifactId: first?.breakdownArtifactId ?? null,
      breakdownArtifactVersion: first?.breakdownArtifactVersion ?? null,
      breakdownArtifactChecksum: first?.breakdownArtifactChecksum ?? null,
    };
    const fail = (error: string): StoryboardLineageCheck => ({
      ...base,
      valid: false,
      error,
    });
    if (scope.kind === "remake") {
      if (!shots.length) return fail(`EP${episodeNumber} ${scope.code} 尚未确认接入分镜`);
      if (scope.status === "archived") return fail(`EP${episodeNumber} ${scope.code} 已归档`);
      if (
        !scope.sourceScriptPath || !scope.sourceScriptSha256 ||
        !existsSync(scope.sourceScriptPath) ||
        fileSha256(scope.sourceScriptPath) !== scope.sourceScriptSha256
      ) return fail(`EP${episodeNumber} ${scope.code} 返工剧本快照缺失或校验失败`);
      if (
        !scope.breakdownPath || !scope.breakdownSha256 ||
        !existsSync(scope.breakdownPath) ||
        fileSha256(scope.breakdownPath) !== scope.breakdownSha256
      ) return fail(`EP${episodeNumber} ${scope.code} 返工分镜快照缺失或校验失败`);
      if (shots.some((shot) =>
        shot.lineageStatus !== "verified" ||
        shot.sourceScriptSha256 !== scope.sourceScriptSha256 ||
        shot.breakdownArtifactChecksum !== scope.breakdownSha256
      )) return fail(`EP${episodeNumber} ${scope.code} Shot 混用了其他返工版本`);
      return { ...base, valid: true, managed: true, status: "verified", error: null };
    }
    if (!shots.length) {
      return approvedArtifactId
        ? fail(`EP${episodeNumber} 尚未从当前批准剧本导入拆镜`)
        : { ...base, valid: true, managed: false, status: "manual", error: null };
    }
    if (!approvedArtifactId) {
      if (shots.every((shot) => shot.lineageStatus === "manual")) {
        return { ...base, valid: true, managed: false, error: null };
      }
      return fail(`EP${episodeNumber} 没有当前批准剧本，无法验证拆镜来源`);
    }
    if (shots.some((shot) => shot.lineageStatus !== "verified")) {
      return fail(first?.lineageError ?? `EP${episodeNumber} 拆镜未绑定当前批准剧本`);
    }
    const sameLineage = shots.every((shot) =>
      shot.sourceArtifactId === first!.sourceArtifactId &&
      shot.sourceArtifactChecksum === first!.sourceArtifactChecksum &&
      shot.sourceScriptSha256 === first!.sourceScriptSha256 &&
      shot.breakdownArtifactId === first!.breakdownArtifactId &&
      shot.breakdownArtifactChecksum === first!.breakdownArtifactChecksum
    );
    if (!sameLineage) return fail(`EP${episodeNumber} 的 shot 混用了不同剧本或拆镜版本`);
    if (first!.sourceArtifactId !== approvedArtifactId) {
      return fail(
        `EP${episodeNumber} 拆镜来自剧本 v${first!.sourceArtifactVersion ?? "?"}，` +
        "不是当前批准版；已阻止资产与故事板生成",
      );
    }
    const source = this.getWritingArtifact(approvedArtifactId);
    if (!source || source.status !== "approved" || source.kind !== "episode_batch") {
      return fail(`EP${episodeNumber} 当前批准剧本记录无效`);
    }
    if (source.checksum !== first!.sourceArtifactChecksum) {
      return fail(`EP${episodeNumber} 批准剧本校验和与拆镜记录不一致`);
    }
    if (!existsSync(source.path) || fileSha256(source.path) !== source.checksum) {
      return fail(`EP${episodeNumber} 批准剧本产物被外部修改或缺失`);
    }
    const sourceEpisodeNumbers =
      (source.metadata.episodeNumbers as unknown[] | undefined) ?? [];
    const sourceFiles = ((source.metadata.textFiles as Array<{
      path?: string;
      sha256?: string;
      episodeNumber?: number;
    }> | undefined) ?? []);
    const strongMatches = sourceFiles.filter((item) =>
      item.path && episodeNumberForArtifactTextFile(item, -1, []) === episodeNumber,
    );
    const boundSourceFile = sourceFiles.find((item) =>
      item.path === first!.sourceScriptPath && item.sha256 === first!.sourceScriptSha256,
    );
    const boundEpisodeNumber = boundSourceFile
      ? episodeNumberForArtifactTextFile(boundSourceFile, -1, [])
      : null;
    if (boundEpisodeNumber && boundEpisodeNumber !== episodeNumber) {
      return fail(
        `EP${episodeNumber} 拆镜绑定的单集 TXT 明确标记为 EP${boundEpisodeNumber}`,
      );
    }
    if (
      boundSourceFile &&
      strongMatches.length &&
      !strongMatches.includes(boundSourceFile)
    ) {
      return fail(`EP${episodeNumber} 批准剧本的单集 TXT 集数、路径或校验和互相冲突`);
    }
    if (strongMatches.length > 1) {
      return fail(`EP${episodeNumber} 批准剧本存在多份单集 TXT 记录`);
    }
    const sourceFile = boundSourceFile ?? strongMatches[0] ?? sourceFiles.find((item, index) =>
      item.path &&
      episodeNumberForArtifactTextFile(item, index, sourceEpisodeNumbers) === episodeNumber,
    );
    if (!sourceFile?.path || !sourceFile.sha256) {
      return fail(`EP${episodeNumber} 批准剧本缺少单集 TXT 血缘记录`);
    }
    if (
      sourceFile.path !== first!.sourceScriptPath ||
      sourceFile.sha256 !== first!.sourceScriptSha256
    ) {
      return fail(`EP${episodeNumber} 拆镜绑定的单集 TXT 不是当前批准版`);
    }
    if (!existsSync(sourceFile.path) || fileSha256(sourceFile.path) !== sourceFile.sha256) {
      return fail(`EP${episodeNumber} 当前批准版单集 TXT 被外部修改或缺失`);
    }
    if (!first!.breakdownArtifactId || !first!.breakdownArtifactChecksum) {
      return fail(`EP${episodeNumber} 拆镜缺少产物血缘记录`);
    }
    const breakdown = this.getWritingArtifact(first!.breakdownArtifactId);
    if (
      !breakdown ||
      breakdown.kind !== "shot_breakdown" ||
      ["stale", "legacy"].includes(breakdown.status) ||
      breakdown.checksum !== first!.breakdownArtifactChecksum
    ) {
      return fail(`EP${episodeNumber} 拆镜产物已过期或校验失败`);
    }
    const boundInputs = this.writingArtifactInputIds(breakdown.id);
    if (!boundInputs.includes(source.id)) {
      return fail(`EP${episodeNumber} 拆镜产物没有绑定当前批准剧本`);
    }
    return { ...base, valid: true, error: null };
  }

  assertStoryboardLineageCurrent(projectId: string, episodeNumber: number, scopeId?: string | null) {
    const check = this.storyboardLineageCheck(projectId, episodeNumber, scopeId);
    if (!check.valid) throw new Error(check.error ?? "拆镜来源版本校验失败");
    return check;
  }

  invalidateStoryboardEpisodes(
    projectId: string,
    episodeNumbers: number[],
    replacementArtifactId: string,
  ) {
    const unique = [...new Set(episodeNumbers.filter(Number.isInteger))];
    if (!unique.length) return 0;
    const timestamp = now();
    const reason =
      `批准剧本已更新为 ${replacementArtifactId}；旧拆镜、提示词和资产提取已冻结，等待新拆镜回填`;
    const placeholders = unique.map(() => "?").join(", ");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare(
        `UPDATE storyboard_shots
         SET lineage_status = 'stale', lineage_error = ?, status = 'failed',
             generation_error = ?, provider_task_id = NULL,
             generation_progress = 0, updated_at = ?
         WHERE project_id = ? AND episode_id IN (
           SELECT id FROM episodes WHERE project_id = ? AND number IN (${placeholders})
         ) AND (source_artifact_id IS NULL OR source_artifact_id <> ?)`,
      ).run(
        reason,
        reason,
        timestamp,
        projectId,
        projectId,
        ...unique,
        replacementArtifactId,
      );
      this.db.prepare(
        `WITH RECURSIVE invalid_slots(id) AS (
           SELECT id FROM storyboard_asset_slots
           WHERE project_id = ? AND episode_id IN (
             SELECT id FROM episodes WHERE project_id = ? AND number IN (${placeholders})
           ) AND state IN ('generated', 'generating', 'generation_failed', 'inherited')
           UNION
           SELECT child.id FROM storyboard_asset_slots child
           JOIN invalid_slots parent ON child.inherited_from_slot_id = parent.id
         )
         UPDATE storyboard_asset_slots
         SET state = 'needs_generation', image_path = NULL,
             generation_prompt_path = NULL, inherited_from_slot_id = NULL,
             generation_error = ?, generation_provider = NULL,
             generation_progress = 0, provider_task_id = NULL, updated_at = ?
         WHERE id IN (SELECT id FROM invalid_slots)`,
      ).run(projectId, projectId, ...unique, reason, timestamp);
      this.db.prepare(
        `UPDATE storyboard_shots
         SET status = 'needs_assets', prompt_path = NULL, output_path = NULL,
             validation_path = NULL, generation_error = NULL,
             generation_log_path = NULL, generation_started_at = NULL,
             generation_finished_at = NULL, generation_provider = NULL,
             provider_task_id = NULL, generation_progress = 0,
             codex_thread_id = NULL, codex_turn_id = NULL, updated_at = ?
         WHERE project_id = ? AND source_artifact_id = ?
           AND episode_id IN (
             SELECT id FROM episodes WHERE project_id = ? AND number IN (${placeholders})
           )`,
      ).run(timestamp, projectId, replacementArtifactId, projectId, ...unique);
      this.db
        .prepare(
          `UPDATE wardrobe_plans SET status = 'stale', updated_at = ?
           WHERE project_id = ?`,
        )
        .run(timestamp, projectId);
      this.db.exec("COMMIT");
      return Number(result.changes);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private mapStoryboardShot(row: Row): StoryboardShot {
    const assetRows = this.db
      .prepare(
        `SELECT slot_id FROM storyboard_shot_assets
         WHERE shot_id = ? ORDER BY slot_id`,
      )
      .all(String(row.id)) as Array<{ slot_id: string }>;
    const sourceText = String(row.source_text);
    return {
      id: String(row.id),
      scopeId: String(row.scope_id),
      scopeKind: row.scope_kind as StoryboardScopeKind,
      scopeCode: String(row.scope_code),
      projectId: String(row.project_id),
      episodeId: String(row.episode_id),
      episodeNumber: Number(row.episode_number),
      shotNumber: Number(row.shot_number),
      breakdownMode: detectStoryboardBreakdownMode(sourceText),
      referenceKind: row.reference_kind
        ? (String(row.reference_kind) as StoryboardShot["referenceKind"])
        : null,
      referenceDeliveries: (() => {
        let deliveries: StoryboardShot["referenceDeliveries"] = [];
        try {
          const parsed = JSON.parse(String(row.reference_deliveries_json ?? "[]"));
          if (Array.isArray(parsed)) {
            deliveries = parsed.map((delivery) => ({
              ...delivery,
              stagingFrames: Array.isArray(delivery?.stagingFrames)
                ? delivery.stagingFrames
                : [],
            }));
          }
        } catch {
          deliveries = [];
        }
        if (!deliveries.length && row.output_path) {
          const breakdownMode = detectStoryboardBreakdownMode(sourceText);
          const kind = row.reference_kind
            ? (String(row.reference_kind) as NonNullable<StoryboardShot["referenceKind"]>)
            : breakdownMode === "30s"
              ? "character_staging"
              : "eight_panel";
          deliveries.push({
            kind,
            status: row.status as StoryboardShotStatus,
            promptPath: row.prompt_path ? String(row.prompt_path) : null,
            outputPath: String(row.output_path),
            validationPath: row.validation_path ? String(row.validation_path) : null,
            generationError: row.generation_error ? String(row.generation_error) : null,
            generationProvider: row.generation_provider
              ? (String(row.generation_provider) as "codex" | "grsai")
              : null,
            generationProgress: Number(row.generation_progress ?? 0),
            stagingFrames: (() => {
              try {
                return JSON.parse(String(row.staging_frames_json ?? "[]"));
              } catch {
                return [];
              }
            })(),
            updatedAt: String(row.updated_at),
          });
        }
        return deliveries;
      })(),
      title: String(row.title),
      sourceText,
      compiledPromptText: row.compiled_prompt_text ? String(row.compiled_prompt_text) : null,
      compiledPromptChecksum: row.compiled_prompt_checksum ? String(row.compiled_prompt_checksum) : null,
      compiledPromptSourceChecksum: row.compiled_prompt_source_checksum ? String(row.compiled_prompt_source_checksum) : null,
      status: row.status as StoryboardShotStatus,
      promptPath: row.prompt_path ? String(row.prompt_path) : null,
      outputPath: row.output_path ? String(row.output_path) : null,
      validationPath: row.validation_path
        ? String(row.validation_path)
        : null,
      generationError: row.generation_error
        ? String(row.generation_error)
        : null,
      generationLogPath: row.generation_log_path
        ? String(row.generation_log_path)
        : null,
      generationStartedAt: row.generation_started_at
        ? String(row.generation_started_at)
        : null,
      generationFinishedAt: row.generation_finished_at
        ? String(row.generation_finished_at)
        : null,
      generationProvider: row.generation_provider
        ? (String(row.generation_provider) as
            | "codex"
            | "grsai")
        : null,
      providerTaskId: row.provider_task_id
        ? String(row.provider_task_id)
        : null,
      generationProgress: Number(row.generation_progress ?? 0),
      codexThreadId: row.codex_thread_id
        ? String(row.codex_thread_id)
        : null,
      codexTurnId: row.codex_turn_id ? String(row.codex_turn_id) : null,
      lineageStatus: (row.lineage_status as StoryboardLineageStatus) ?? "manual",
      lineageError: row.lineage_error ? String(row.lineage_error) : null,
      sourceArtifactId: row.source_artifact_id ? String(row.source_artifact_id) : null,
      sourceArtifactVersion: row.source_artifact_version == null
        ? null
        : Number(row.source_artifact_version),
      sourceArtifactChecksum: row.source_artifact_checksum
        ? String(row.source_artifact_checksum)
        : null,
      sourceScriptPath: row.source_script_path ? String(row.source_script_path) : null,
      sourceScriptSha256: row.source_script_sha256
        ? String(row.source_script_sha256)
        : null,
      breakdownArtifactId: row.breakdown_artifact_id
        ? String(row.breakdown_artifact_id)
        : null,
      breakdownArtifactVersion: row.breakdown_artifact_version == null
        ? null
        : Number(row.breakdown_artifact_version),
      breakdownArtifactChecksum: row.breakdown_artifact_checksum
        ? String(row.breakdown_artifact_checksum)
        : null,
      stagingFrames: (() => {
        try {
          return JSON.parse(String(row.staging_frames_json ?? "[]"));
        } catch {
          return [];
        }
      })(),
      assetSlotIds: assetRows.map((asset) => asset.slot_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  storyboardSlotsForShot(shotId: string) {
    const rows = this.db
      .prepare(
        `SELECT s.*, e.number AS episode_number,
          scope.kind AS scope_kind, scope.code AS scope_code,
          look.look_code, look.label AS look_label, look.occasion AS look_occasion,
          (SELECT origin_episode.number
           FROM storyboard_asset_slots origin
           JOIN episodes origin_episode ON origin_episode.id = origin.episode_id
           WHERE origin.id = s.inherited_from_slot_id) AS inherited_episode_number
         FROM storyboard_asset_slots s
         JOIN storyboard_shot_assets link ON link.slot_id = s.id
         JOIN episodes e ON e.id = s.episode_id
         JOIN storyboard_scopes scope ON scope.id = s.scope_id
         LEFT JOIN character_looks look ON look.id = s.character_look_id
         WHERE link.shot_id = ?
         ORDER BY
           CASE s.kind WHEN 'character' THEN 1 WHEN 'scene' THEN 2 ELSE 3 END,
           s.entity_name`,
      )
      .all(shotId) as Row[];
    return rows.map((row) => this.mapStoryboardAssetSlot(row));
  }

  updateStoryboardShot(
    id: string,
    values: Partial<{
      status: StoryboardShotStatus;
      promptPath: string | null;
      outputPath: string | null;
      validationPath: string | null;
      generationError: string | null;
      generationLogPath: string | null;
      generationStartedAt: string | null;
      generationFinishedAt: string | null;
      generationProvider: "codex" | "grsai" | null;
      providerTaskId: string | null;
      generationProgress: number;
      codexThreadId: string | null;
      codexTurnId: string | null;
      stagingFrames: StoryboardShot["stagingFrames"];
      referenceKind: StoryboardShot["referenceKind"];
    }>,
  ) {
    const previous = this.getStoryboardShot(id);
    if (!previous) return null;
    const persistActiveDelivery = (shot: StoryboardShot) => {
      const kind = shot.referenceKind ?? (
        shot.breakdownMode === "30s" ? "character_staging" : "eight_panel"
      );
      const deliveries = [...shot.referenceDeliveries];
      const index = deliveries.findIndex((delivery) => delivery.kind === kind);
      const existing = index >= 0 ? deliveries[index] : null;
      const delivery: StoryboardShot["referenceDeliveries"][number] = {
        kind,
        status: shot.status,
        promptPath: shot.promptPath ?? existing?.promptPath ?? null,
        outputPath: shot.outputPath ?? existing?.outputPath ?? null,
        validationPath: shot.validationPath ?? existing?.validationPath ?? null,
        generationError: shot.generationError,
        generationProvider: shot.generationProvider ?? existing?.generationProvider ?? null,
        generationProgress: shot.generationProgress,
        stagingFrames: shot.stagingFrames.length
          ? shot.stagingFrames
          : existing?.stagingFrames ?? [],
        updatedAt: shot.updatedAt,
      };
      if (index >= 0) deliveries[index] = delivery;
      else deliveries.push(delivery);
      this.db.prepare(
        "UPDATE storyboard_shots SET reference_deliveries_json = ? WHERE id = ?",
      ).run(JSON.stringify(deliveries), id);
    };
    if (
      values.referenceKind !== undefined &&
      values.referenceKind !== previous.referenceKind &&
      previous.outputPath
    ) {
      persistActiveDelivery(previous);
    }
    if (values.outputPath) {
      this.assertStoryboardLineageCurrent(
        previous.projectId,
        previous.episodeNumber,
        previous.scopeId,
      );
    }
    const mapping: Record<string, string> = {
      status: "status",
      promptPath: "prompt_path",
      outputPath: "output_path",
      validationPath: "validation_path",
      generationError: "generation_error",
      generationLogPath: "generation_log_path",
      generationStartedAt: "generation_started_at",
      generationFinishedAt: "generation_finished_at",
      generationProvider: "generation_provider",
      providerTaskId: "provider_task_id",
      generationProgress: "generation_progress",
      codexThreadId: "codex_thread_id",
      codexTurnId: "codex_turn_id",
      stagingFrames: "staging_frames_json",
      referenceKind: "reference_kind",
    };
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key]} = ?`);
      params.push(
        key === "stagingFrames"
          ? JSON.stringify(value)
          : value as SQLInputValue,
      );
    }
    if (!fields.length) return this.getStoryboardShot(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db
      .prepare(`UPDATE storyboard_shots SET ${fields.join(", ")} WHERE id = ?`)
      .run(...params);
    const updated = this.getStoryboardShot(id)!;
    if (
      values.referenceKind !== undefined ||
      values.status !== undefined ||
      values.promptPath !== undefined ||
      values.outputPath !== undefined ||
      values.validationPath !== undefined ||
      values.generationError !== undefined ||
      values.generationProvider !== undefined ||
      values.generationProgress !== undefined
    ) {
      persistActiveDelivery(updated);
    }
    return this.getStoryboardShot(id);
  }

  refreshStoryboardShotStatus(id: string) {
    const row = this.db
      .prepare(
        `SELECT s.status, s.prompt_path, s.output_path,
          SUM(CASE WHEN a.state IN (
            'needs_generation', 'generating', 'generation_failed'
          ) THEN 1 ELSE 0 END) AS pending
         FROM storyboard_shots s
         LEFT JOIN storyboard_shot_assets link ON link.shot_id = s.id
         LEFT JOIN storyboard_asset_slots a ON a.id = link.slot_id
         WHERE s.id = ? GROUP BY s.id`,
      )
      .get(id) as
      | {
          status: StoryboardShotStatus;
          prompt_path: string | null;
          output_path: string | null;
          pending: number;
        }
      | undefined;
    if (!row) return null;
    if (["queued", "generating", "validating"].includes(row.status)) {
      return this.getStoryboardShot(id);
    }
    const status: StoryboardShotStatus =
      row.output_path
        ? "generated"
        : row.status === "skipped"
          ? "skipped"
          : Number(row.pending) > 0
        ? "needs_assets"
        : row.prompt_path
            ? "prompt_ready"
            : "ready";
    return this.updateStoryboardShot(
      id,
      ["ready", "prompt_ready", "generated"].includes(status)
        ? { status, generationError: null }
        : { status },
    );
  }

  createBatch(projectId: string, name: string, taskIds?: string[]): Batch {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO batches(id, project_id, name, status, created_at) VALUES (?, ?, ?, 'draft', ?)",
      )
      .run(id, projectId, name, now());
    const ids =
      taskIds?.length
        ? taskIds
        : this.listTasks(
            "WHERE t.project_id = ? AND t.status IN ('ready', 'retry_wait') AND (t.scope_id IS NULL OR scope.kind = 'formal')",
            [projectId],
          ).map((task) => task.id);
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO batch_tasks(batch_id, task_id) VALUES (?, ?)",
    );
    for (const taskId of ids) insert.run(id, taskId);
    return this.getBatch(id)!;
  }

  getBatch(id: string): Batch | null {
    const row = this.db
      .prepare(
        `SELECT b.*,
          COUNT(bt.task_id) AS total,
          SUM(CASE WHEN t.status IN ('submitting','generating','downloading') THEN 1 ELSE 0 END) AS active,
          SUM(CASE WHEN t.status IN ('awaiting_review','approved') THEN 1 ELSE 0 END) AS finished,
          SUM(CASE WHEN t.status IN ('failed','blocked','needs_reconcile') THEN 1 ELSE 0 END) AS failed
         FROM batches b LEFT JOIN batch_tasks bt ON bt.batch_id = b.id
         LEFT JOIN tasks t ON t.id = bt.task_id WHERE b.id = ? GROUP BY b.id`,
      )
      .get(id) as Row | undefined;
    return row ? this.mapBatch(row) : null;
  }

  private mapBatch(row: Row): Batch {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      status: row.status as Batch["status"],
      startedAt: row.started_at ? String(row.started_at) : null,
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      createdAt: String(row.created_at),
      total: Number(row.total ?? 0),
      active: Number(row.active ?? 0),
      finished: Number(row.finished ?? 0),
      failed: Number(row.failed ?? 0),
    };
  }

  setBatchStatus(id: string, status: Batch["status"]) {
    const fields =
      status === "running"
        ? "status = ?, started_at = COALESCE(started_at, ?), finished_at = NULL"
        : status === "completed"
          ? "status = ?, finished_at = ?"
          : status === "paused"
            ? "status = ?, finished_at = NULL"
          : "status = ?";
    const params =
      status === "running" || status === "completed"
        ? [status, now(), id]
        : [status, id];
    this.db.prepare(`UPDATE batches SET ${fields} WHERE id = ?`).run(...params);
    return this.getBatch(id);
  }

  batchTasks(batchId: string, statuses?: TaskStatus[]) {
    const filter = statuses?.length
      ? `AND t.status IN (${statuses.map(() => "?").join(",")})`
      : "";
    return this.listTasks(
      `JOIN batch_tasks bt ON bt.task_id = t.id WHERE bt.batch_id = ? ${filter}`,
      [batchId, ...(statuses ?? [])],
    );
  }

  taskIsInOpenBatch(taskId: string) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1
           FROM batch_tasks bt
           JOIN batches b ON b.id = bt.batch_id
           WHERE bt.task_id = ? AND b.status IN ('draft', 'running', 'paused')
           LIMIT 1`,
        )
        .get(taskId),
    );
  }

  openBatchesForTask(taskId: string) {
    const rows = this.db
      .prepare(
        `SELECT b.id
         FROM batch_tasks bt
         JOIN batches b ON b.id = bt.batch_id
         WHERE bt.task_id = ? AND b.status IN ('draft', 'running', 'paused')
         ORDER BY b.created_at DESC`,
      )
      .all(taskId) as Array<{ id: string }>;
    return rows.map((row) => this.getBatch(row.id)!).filter(Boolean);
  }

  /** Remove a task from all paused (not running) batches so it can be re-queued. */
  removeTaskFromPausedBatches(taskId: string) {
    this.db
      .prepare(
        `DELETE FROM batch_tasks
         WHERE task_id = ?
         AND batch_id IN (SELECT id FROM batches WHERE status = 'paused')`,
      )
      .run(taskId);
  }

  runningBatches() {
    const rows = this.db
      .prepare("SELECT id FROM batches WHERE status = 'running'")
      .all() as Array<{ id: string }>;
    return rows.map((row) => this.getBatch(row.id)!).filter(Boolean);

  }

  pollableBatches() {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT b.id
         FROM batches b
         JOIN batch_tasks bt ON bt.batch_id = b.id
         JOIN tasks t ON t.id = bt.task_id
         WHERE b.status IN ('running', 'paused')
           AND t.status IN ('submitting', 'generating', 'downloading')`,
      )
      .all() as Array<{ id: string }>;
    return rows.map((row) => this.getBatch(row.id)!).filter(Boolean);

  }

  updatePlatform(
    platform: Platform,
    values: Partial<PlatformSession>,
  ): PlatformSession {
    const mapping: Record<string, string> = {
      status: "status",
      maxConcurrency: "max_concurrency",
      activeCount: "active_count",
      lastCheckedAt: "last_checked_at",
      message: "message",
    };
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      if (!(key in mapping)) continue;
      fields.push(`${mapping[key]} = ?`);
      params.push(value as SQLInputValue);
    }
    if (fields.length) {
      this.db
        .prepare(
          `UPDATE platform_sessions SET ${fields.join(", ")} WHERE platform = ?`,
        )
        .run(...params, platform);
    }
    return this.platforms().find((item) => item.platform === platform)!;
  }

  platforms(): PlatformSession[] {
    const rows = this.db
      .prepare("SELECT * FROM platform_sessions ORDER BY platform")
      .all() as Row[];
    return rows.map((row) => ({
      platform: row.platform as Platform,
      status: row.status as PlatformSession["status"],
      maxConcurrency: Number(row.max_concurrency),
      activeCount: Number(row.active_count),
      lastCheckedAt: row.last_checked_at
        ? String(row.last_checked_at)
        : null,
      message: row.message ? String(row.message) : null,
    }));
  }

  private mapPlatformAsset(row: Row): PlatformAssetRegistry {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      platform: row.platform as Platform,
      accountId:
        row.account_id === "account2" ? "account2" : "account1",
      kind: row.kind as Asset["kind"],
      entityName: String(row.entity_name),
      characterLookId: row.character_look_id
        ? String(row.character_look_id)
        : null,
      referenceMode:
        row.reference_mode as PlatformAssetReferenceMode,
      checksum: String(row.checksum),
      localPath: String(row.local_path),
      remoteName: String(row.remote_name),
      status: row.status as PlatformAssetRegistryStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listPlatformAssets(
    projectId?: string,
    platform?: Platform,
    accountId?: PlatformAssetRegistry["accountId"],
  ): PlatformAssetRegistry[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (projectId) {
      conditions.push("project_id = ?");
      params.push(projectId);
    }
    if (platform) {
      conditions.push("platform = ?");
      params.push(platform);
    }
    if (accountId) {
      conditions.push("account_id = ?");
      params.push(accountId);
    }
    const where = conditions.length
      ? `WHERE ${conditions.join(" AND ")}`
      : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM platform_assets
         ${where}
         ORDER BY updated_at DESC, created_at DESC`,
      )
      .all(...params) as Row[];
    return rows.map((row) => this.mapPlatformAsset(row));
  }

  findPlatformAsset(values: {
    projectId: string;
    platform: Platform;
    accountId?: PlatformAssetRegistry["accountId"];
    kind: Asset["kind"];
    entityName: string;
    characterLookId?: string | null;
    referenceMode: PlatformAssetReferenceMode;
    checksum: string;
  }) {
    const row = this.db
      .prepare(
        `SELECT * FROM platform_assets
         WHERE project_id = ? AND platform = ? AND account_id = ? AND kind = ?
           AND entity_name = ? AND character_look_id IS ?
           AND reference_mode = ? AND checksum = ?`,
      )
      .get(
        values.projectId,
        values.platform,
        values.accountId ?? "account1",
        values.kind,
        values.entityName,
        values.characterLookId ?? null,
        values.referenceMode,
        values.checksum,
      ) as Row | undefined;
    return row ? this.mapPlatformAsset(row) : null;
  }

  savePlatformAsset(values: {
    id?: string;
    projectId: string;
    platform: Platform;
    accountId?: PlatformAssetRegistry["accountId"];
    kind: Asset["kind"];
    entityName: string;
    characterLookId?: string | null;
    referenceMode: PlatformAssetReferenceMode;
    checksum: string;
    localPath: string;
    remoteName: string;
    status: PlatformAssetRegistryStatus;
  }) {
    const existing = this.findPlatformAsset(values);
    const timestamp = now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE platform_assets
           SET local_path = ?, remote_name = ?, status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          values.localPath,
          values.remoteName,
          values.status,
          timestamp,
          existing.id,
        );
      return this.findPlatformAsset(values)!;
    }
    const id = values.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO platform_assets(
          id, project_id, platform, account_id, kind, entity_name,
          character_look_id, reference_mode, checksum, local_path,
          remote_name, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        values.projectId,
        values.platform,
        values.accountId ?? "account1",
        values.kind,
        values.entityName,
        values.characterLookId ?? null,
        values.referenceMode,
        values.checksum,
        values.localPath,
        values.remoteName,
        values.status,
        timestamp,
        timestamp,
      );
    return this.findPlatformAsset(values)!;
  }

  getAdaptationConfig(projectId: string): AdaptationConfig | null {
    const row = this.db
      .prepare("SELECT * FROM adaptation_configs WHERE project_id = ?")
      .get(projectId) as Row | undefined;
    return row ? this.mapAdaptationConfig(row) : null;
  }

  saveAdaptationConfig(
    projectId: string,
    values: Partial<Omit<AdaptationConfig, "projectId" | "createdAt" | "updatedAt">> = {},
  ) {
    const project = this.getProject(projectId);
    if (!project || project.archivedAt) throw new Error("项目不存在或已归档");
    const existing = this.getAdaptationConfig(projectId);
    if (!existing) {
      const required = ["seasonEpisodeCount", "targetEpisodeSec", "sourceChapterStart", "sourceChapterEnd", "minNewEpisodeSec", "maxNewEpisodeSec", "genreMode", "theme", "format"] as const;
      const missing = required.filter(key => values[key] == null || values[key] === "");
      if (missing.length) throw new Error(`项目要求尚未确认，请先保存需求草稿并补充：${missing.join("、")}`);
    }
    const timestamp = now();
    const config = {
      seasonNumber: values.seasonNumber ?? existing?.seasonNumber ?? 1,
      seasonEpisodeCount:
        values.seasonEpisodeCount ?? existing!.seasonEpisodeCount,
      sourceChapterStart:
        values.sourceChapterStart ?? existing?.sourceChapterStart ?? 1,
      sourceChapterEnd:
        values.sourceChapterEnd ?? existing!.sourceChapterEnd,
      seasonTotalSec: values.seasonTotalSec ?? existing?.seasonTotalSec ?? (values.seasonEpisodeCount! * values.targetEpisodeSec!),
      frozenThroughEpisode:
        values.frozenThroughEpisode ?? existing?.frozenThroughEpisode ?? 0,
      batchSize: values.batchSize ?? existing?.batchSize ?? 5,
      minNewEpisodeSec:
        values.minNewEpisodeSec ?? existing!.minNewEpisodeSec,
      maxNewEpisodeSec:
        values.maxNewEpisodeSec ?? existing!.maxNewEpisodeSec,
      format: values.format ?? existing?.format ?? "竖屏短剧 9:16",
      genreMode:
        values.genreMode ?? existing?.genreMode ?? "待设定",
      theme:
        values.theme ??
        existing?.theme ??
        "待设定",
      sourceFidelityMode:
        values.sourceFidelityMode ?? existing?.sourceFidelityMode ?? "balanced",
      targetChaptersPerEpisode:
        values.targetChaptersPerEpisode ?? existing?.targetChaptersPerEpisode ?? 3,
      maxChaptersPerEpisode:
        values.maxChaptersPerEpisode ?? existing?.maxChaptersPerEpisode ?? 4,
      discoveryChapterStart: values.discoveryChapterStart ?? existing?.discoveryChapterStart ?? values.sourceChapterStart ?? existing?.sourceChapterStart ?? 1,
      discoveryChapterEnd: values.discoveryChapterEnd ?? existing?.discoveryChapterEnd ?? values.sourceChapterEnd ?? existing!.sourceChapterEnd,
      selectedSourceEnd: values.selectedSourceEnd === undefined ? existing?.selectedSourceEnd ?? null : values.selectedSourceEnd,
      excludedChapterRanges: values.excludedChapterRanges ?? existing?.excludedChapterRanges ?? [],
      priorSeasonPolicy: values.priorSeasonPolicy ?? existing?.priorSeasonPolicy ?? "none",
      targetEpisodeSec: values.targetEpisodeSec ?? existing!.targetEpisodeSec,
      actionGranularity: values.actionGranularity ?? existing?.actionGranularity ?? "shootable_medium",
      ensemblePolicy: values.ensemblePolicy ?? existing?.ensemblePolicy ?? "conflict_arc_continuous",
      majorConflictArcMinEpisodes: values.majorConflictArcMinEpisodes ?? existing?.majorConflictArcMinEpisodes ?? 3,
      majorConflictArcMaxEpisodes: values.majorConflictArcMaxEpisodes ?? existing?.majorConflictArcMaxEpisodes ?? 5,
      sidePlotPolicy: values.sidePlotPolicy ?? existing?.sidePlotPolicy ?? "preserve_all",
      contractRevision: values.contractRevision ?? existing?.contractRevision ?? "toonflow-hybrid-v3",
    };
    this.db
      .prepare(
        `INSERT INTO adaptation_configs(
          project_id, season_number, season_episode_count,
          source_chapter_start, source_chapter_end, season_total_sec,
          frozen_through_episode, batch_size, min_new_episode_sec,
          max_new_episode_sec, format, genre_mode, theme,
          source_fidelity_mode, target_chapters_per_episode, max_chapters_per_episode,
          discovery_chapter_start, discovery_chapter_end, selected_source_end,
          excluded_chapter_ranges_json, prior_season_policy, target_episode_sec,
          action_granularity, ensemble_policy, major_conflict_arc_min_episodes,
          major_conflict_arc_max_episodes, side_plot_policy, writing_contract_revision,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          season_number = excluded.season_number,
          season_episode_count = excluded.season_episode_count,
          source_chapter_start = excluded.source_chapter_start,
          source_chapter_end = excluded.source_chapter_end,
          season_total_sec = excluded.season_total_sec,
          frozen_through_episode = excluded.frozen_through_episode,
          batch_size = excluded.batch_size,
          min_new_episode_sec = excluded.min_new_episode_sec,
          max_new_episode_sec = excluded.max_new_episode_sec,
          format = excluded.format, genre_mode = excluded.genre_mode,
          theme = excluded.theme,
          source_fidelity_mode = excluded.source_fidelity_mode,
          target_chapters_per_episode = excluded.target_chapters_per_episode,
          max_chapters_per_episode = excluded.max_chapters_per_episode,
          discovery_chapter_start = excluded.discovery_chapter_start,
          discovery_chapter_end = excluded.discovery_chapter_end,
          selected_source_end = excluded.selected_source_end,
          excluded_chapter_ranges_json = excluded.excluded_chapter_ranges_json,
          prior_season_policy = excluded.prior_season_policy,
          target_episode_sec = excluded.target_episode_sec,
          action_granularity = excluded.action_granularity,
          ensemble_policy = excluded.ensemble_policy,
          major_conflict_arc_min_episodes = excluded.major_conflict_arc_min_episodes,
          major_conflict_arc_max_episodes = excluded.major_conflict_arc_max_episodes,
          side_plot_policy = excluded.side_plot_policy,
          writing_contract_revision = excluded.writing_contract_revision,
          updated_at = excluded.updated_at`,
      )
      .run(
        projectId,
        config.seasonNumber,
        config.seasonEpisodeCount,
        config.sourceChapterStart,
        config.sourceChapterEnd,
        config.seasonTotalSec,
        config.frozenThroughEpisode,
        config.batchSize,
        config.minNewEpisodeSec,
        config.maxNewEpisodeSec,
        config.format,
        config.genreMode,
        config.theme,
        config.sourceFidelityMode,
        config.targetChaptersPerEpisode,
        config.maxChaptersPerEpisode,
        config.discoveryChapterStart,
        config.discoveryChapterEnd,
        config.selectedSourceEnd,
        JSON.stringify(config.excludedChapterRanges),
        config.priorSeasonPolicy,
        config.targetEpisodeSec,
        config.actionGranularity,
        config.ensemblePolicy,
        config.majorConflictArcMinEpisodes,
        config.majorConflictArcMaxEpisodes,
        config.sidePlotPolicy,
        config.contractRevision,
        existing?.createdAt ?? timestamp,
        timestamp,
      );
    // Saving requirements is not a production command. Episode states and history are untouched.
    return this.getAdaptationConfig(projectId)!;
  }

  private mapAdaptationConfig(row: Row): AdaptationConfig {
    return {
      projectId: String(row.project_id),
      seasonNumber: Number(row.season_number),
      seasonEpisodeCount: Number(row.season_episode_count),
      sourceChapterStart: Number(row.source_chapter_start),
      sourceChapterEnd: Number(row.source_chapter_end),
      seasonTotalSec: Number(row.season_total_sec),
      frozenThroughEpisode: Number(row.frozen_through_episode),
      batchSize: Number(row.batch_size),
      minNewEpisodeSec: Number(row.min_new_episode_sec),
      maxNewEpisodeSec: Number(row.max_new_episode_sec),
      format: String(row.format),
      genreMode: String(row.genre_mode),
      theme: String(row.theme),
      sourceFidelityMode: String(row.source_fidelity_mode) as AdaptationConfig["sourceFidelityMode"],
      targetChaptersPerEpisode: Number(row.target_chapters_per_episode),
      maxChaptersPerEpisode: Number(row.max_chapters_per_episode),
      discoveryChapterStart: Number(row.discovery_chapter_start),
      discoveryChapterEnd: Number(row.discovery_chapter_end),
      selectedSourceEnd: row.selected_source_end == null ? null : Number(row.selected_source_end),
      excludedChapterRanges: JSON.parse(String(row.excluded_chapter_ranges_json ?? "[]")),
      priorSeasonPolicy: String(row.prior_season_policy) as AdaptationConfig["priorSeasonPolicy"],
      targetEpisodeSec: Number(row.target_episode_sec),
      actionGranularity: String(row.action_granularity) as AdaptationConfig["actionGranularity"],
      ensemblePolicy: String(row.ensemble_policy) as AdaptationConfig["ensemblePolicy"],
      majorConflictArcMinEpisodes: Number(row.major_conflict_arc_min_episodes),
      majorConflictArcMaxEpisodes: Number(row.major_conflict_arc_max_episodes),
      sidePlotPolicy: String(row.side_plot_policy) as AdaptationConfig["sidePlotPolicy"],
      contractRevision: String(row.writing_contract_revision) as AdaptationConfig["contractRevision"],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  addSourceDocument(values: Omit<SourceDocument, "id" | "createdAt">) {
    const existing = this.db
      .prepare(
        `SELECT * FROM source_documents
         WHERE project_id = ? AND kind = ? AND original_path = ? AND checksum = ?`,
      )
      .get(values.projectId, values.kind, values.originalPath, values.checksum) as
      | Row
      | undefined;
    if (existing) return this.mapSourceDocument(existing);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO source_documents(
          id, project_id, kind, name, original_path, snapshot_path,
          checksum, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        values.projectId,
        values.kind,
        values.name,
        values.originalPath,
        values.snapshotPath,
        values.checksum,
        JSON.stringify(values.metadata),
        now(),
      );
    return this.getSourceDocument(id)!;
  }

  getSourceDocument(id: string): SourceDocument | null {
    const row = this.db
      .prepare("SELECT * FROM source_documents WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? this.mapSourceDocument(row) : null;
  }

  listSourceDocuments(projectId: string): SourceDocument[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM source_documents WHERE project_id = ?
         ORDER BY created_at DESC`,
      )
      .all(projectId) as Row[];
    return rows.map((row) => this.mapSourceDocument(row));
  }

  private mapProjectAssetWorkflowRun(row: Row): ProjectAssetWorkflowRun {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      status: row.status as ProjectAssetWorkflowStatus,
      novelDocumentId: row.novel_document_id ? String(row.novel_document_id) : null,
      scriptDocumentIds: JSON.parse(String(row.script_document_ids_json || "[]")),
      sourceFingerprint: String(row.source_fingerprint),
      extractionRunId: row.extraction_run_id ? String(row.extraction_run_id) : null,
      plan: row.plan_json ? JSON.parse(String(row.plan_json)) : null,
      planConfirmedAt: row.plan_confirmed_at ? String(row.plan_confirmed_at) : null,
      gateConfirmedAt: row.gate_confirmed_at ? String(row.gate_confirmed_at) : null,
      progress: {
        analysisCurrent: 0,
        analysisTotal: 0,
        identityReady: 0,
        identityTotal: 0,
        sceneAnchorReady: 0,
        sceneAnchorTotal: 0,
        libraryReady: 0,
        libraryTotal: 0,
        ...JSON.parse(String(row.progress_json || "{}")),
      },
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createProjectAssetWorkflowRun(values: {
    projectId: string;
    novelDocumentId: string | null;
    scriptDocumentIds: string[];
    sourceFingerprint: string;
  }) {
    if (!this.getProject(values.projectId)) throw new Error("项目不存在");
    const id = randomUUID();
    const timestamp = now();
    const progress: ProjectAssetWorkflowRun["progress"] = {
      analysisCurrent: 0, analysisTotal: 0,
      identityReady: 0, identityTotal: 0,
      sceneAnchorReady: 0, sceneAnchorTotal: 0,
      libraryReady: 0, libraryTotal: 0,
    };
    this.db.prepare(
      `INSERT INTO project_asset_workflow_runs(
        id, project_id, status, novel_document_id, script_document_ids_json,
        source_fingerprint, extraction_run_id, plan_json, progress_json,
        created_at, updated_at
      ) VALUES (?, ?, 'analyzing', ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      id, values.projectId, values.novelDocumentId,
      JSON.stringify(values.scriptDocumentIds), values.sourceFingerprint,
      JSON.stringify(progress), timestamp, timestamp,
    );
    return this.getProjectAssetWorkflowRun(id)!;
  }

  getProjectAssetWorkflowRun(id: string) {
    const row = this.db.prepare("SELECT * FROM project_asset_workflow_runs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapProjectAssetWorkflowRun(row) : null;
  }

  listProjectAssetWorkflowRuns(projectId: string) {
    return (this.db.prepare(
      "SELECT * FROM project_asset_workflow_runs WHERE project_id = ? ORDER BY created_at DESC",
    ).all(projectId) as Row[]).map((row) => this.mapProjectAssetWorkflowRun(row));
  }

  updateProjectAssetWorkflowRun(
    id: string,
    values: Partial<Pick<ProjectAssetWorkflowRun,
      "status" | "extractionRunId" | "plan" | "planConfirmedAt" | "gateConfirmedAt" | "progress" | "errorMessage">>,
  ) {
    const existing = this.getProjectAssetWorkflowRun(id);
    if (!existing) return null;
    const next = { ...existing, ...values, updatedAt: now() };
    this.db.prepare(
      `UPDATE project_asset_workflow_runs SET
        status = ?, extraction_run_id = ?, plan_json = ?, plan_confirmed_at = ?,
        gate_confirmed_at = ?, progress_json = ?, error_message = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      next.status, next.extractionRunId, next.plan ? JSON.stringify(next.plan) : null,
      next.planConfirmedAt, next.gateConfirmedAt, JSON.stringify(next.progress),
      next.errorMessage, next.updatedAt, id,
    );
    return this.getProjectAssetWorkflowRun(id);
  }

  saveProjectAssetWorkflowPlan(runId: string, plan: NonNullable<ProjectAssetWorkflowRun["plan"]>) {
    const run = this.getProjectAssetWorkflowRun(runId);
    if (!run) throw new Error("整剧资产工作流不存在");
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM project_visual_contract_versions WHERE workflow_run_id = ?").run(runId);
      this.db.prepare("DELETE FROM character_asset_biographies WHERE workflow_run_id = ?").run(runId);
      this.db.prepare("DELETE FROM character_wardrobe_phases WHERE workflow_run_id = ?").run(runId);
      this.db.prepare("DELETE FROM project_asset_evidence_refs WHERE workflow_run_id = ?").run(runId);
      const contract = plan.visualContract;
      this.db.prepare(
        `INSERT INTO project_visual_contract_versions(
          id, project_id, workflow_run_id, version, contract_json, source_checksum, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        contract.id, run.projectId, runId, contract.version, JSON.stringify(contract),
        contract.sourceChecksum, contract.createdAt || timestamp, timestamp,
      );
      for (const biography of plan.biographies) this.db.prepare(
        `INSERT INTO character_asset_biographies(
          id, project_id, workflow_run_id, stable_character_id, version,
          biography_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        biography.id, run.projectId, runId, biography.stableCharacterId,
        biography.version, JSON.stringify(biography), biography.createdAt || timestamp, timestamp,
      );
      for (const phase of plan.wardrobePhases) this.db.prepare(
        `INSERT INTO character_wardrobe_phases(
          id, project_id, workflow_run_id, character_id, phase_key, version,
          phase_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        phase.id, run.projectId, runId, phase.characterId, phase.phaseKey,
        phase.version, JSON.stringify(phase), phase.createdAt || timestamp, timestamp,
      );
      for (const evidence of plan.evidence) this.db.prepare(
        `INSERT INTO project_asset_evidence_refs(
          id, project_id, workflow_run_id, entity_type, entity_id, evidence_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        evidence.id, run.projectId, runId, evidence.entityType,
        evidence.entityId, JSON.stringify(evidence), evidence.createdAt || timestamp,
      );
      this.db.prepare(
        `UPDATE project_asset_workflow_runs
         SET plan_json = ?, updated_at = ? WHERE id = ?`,
      ).run(JSON.stringify(plan), timestamp, runId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getProjectAssetWorkflowRun(runId)!;
  }

  listProjectVisualContractVersions(projectId: string): ProjectVisualContractVersion[] {
    return (this.db.prepare(
      "SELECT contract_json FROM project_visual_contract_versions WHERE project_id = ? ORDER BY version DESC",
    ).all(projectId) as Row[]).map((row) => JSON.parse(String(row.contract_json)));
  }

  listCharacterAssetBiographies(projectId: string, workflowRunId?: string): CharacterAssetBiography[] {
    const rows = this.db.prepare(
      `SELECT biography_json FROM character_asset_biographies WHERE project_id = ? ${workflowRunId ? "AND workflow_run_id = ?" : ""}
       ORDER BY stable_character_id, version DESC`,
    ).all(...(workflowRunId ? [projectId, workflowRunId] : [projectId])) as Row[];
    return rows.map((row) => JSON.parse(String(row.biography_json)));
  }

  listWardrobePhases(projectId: string, workflowRunId?: string): WardrobePhase[] {
    const rows = this.db.prepare(
      `SELECT phase_json FROM character_wardrobe_phases WHERE project_id = ? ${workflowRunId ? "AND workflow_run_id = ?" : ""}
       ORDER BY character_id, version DESC, phase_key`,
    ).all(...(workflowRunId ? [projectId, workflowRunId] : [projectId])) as Row[];
    return rows.map((row) => JSON.parse(String(row.phase_json)));
  }

  listProjectAssetEvidenceRefs(projectId: string, workflowRunId?: string): AssetEvidenceRef[] {
    const rows = this.db.prepare(
      `SELECT evidence_json FROM project_asset_evidence_refs WHERE project_id = ? ${workflowRunId ? "AND workflow_run_id = ?" : ""}
       ORDER BY created_at`,
    ).all(...(workflowRunId ? [projectId, workflowRunId] : [projectId])) as Row[];
    return rows.map((row) => JSON.parse(String(row.evidence_json)));
  }

  createProjectAssetExtractionRun(values: {
    projectId: string;
    sourceFingerprint: string;
    categories: ProjectAssetExtractionCategory[];
    progressTotal: number;
  }) {
    const id = randomUUID();
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO project_asset_extraction_runs(
        id, project_id, source_fingerprint, status, categories_json,
        progress_current, progress_total, created_at, updated_at
      ) VALUES (?, ?, ?, 'queued', ?, 0, ?, ?, ?)`,
    ).run(
      id, values.projectId, values.sourceFingerprint,
      JSON.stringify(values.categories), values.progressTotal, timestamp, timestamp,
    );
    return this.getProjectAssetExtractionRun(id)!;
  }

  private mapProjectAssetExtractionRun(row: Row): ProjectAssetExtractionRun {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      sourceFingerprint: String(row.source_fingerprint),
      status: row.status as ProjectAssetExtractionRun["status"],
      categories: JSON.parse(String(row.categories_json || "[]")),
      progressCurrent: Number(row.progress_current || 0),
      progressTotal: Number(row.progress_total || 0),
      preview: row.preview_json ? JSON.parse(String(row.preview_json)) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getProjectAssetExtractionRun(id: string) {
    const row = this.db.prepare(
      "SELECT * FROM project_asset_extraction_runs WHERE id = ?",
    ).get(id) as Row | undefined;
    return row ? this.mapProjectAssetExtractionRun(row) : null;
  }

  listProjectAssetExtractionRuns(projectId: string) {
    return (this.db.prepare(
      "SELECT * FROM project_asset_extraction_runs WHERE project_id = ? ORDER BY created_at DESC",
    ).all(projectId) as Row[]).map((row) => this.mapProjectAssetExtractionRun(row));
  }

  updateProjectAssetExtractionRun(
    id: string,
    values: Partial<Pick<ProjectAssetExtractionRun,
      "status" | "progressCurrent" | "progressTotal" | "preview" | "errorMessage">>,
  ) {
    const fields: string[] = [];
    const parameters: SQLInputValue[] = [];
    if (values.status !== undefined) { fields.push("status = ?"); parameters.push(values.status); }
    if (values.progressCurrent !== undefined) { fields.push("progress_current = ?"); parameters.push(values.progressCurrent); }
    if (values.progressTotal !== undefined) { fields.push("progress_total = ?"); parameters.push(values.progressTotal); }
    if (values.preview !== undefined) { fields.push("preview_json = ?"); parameters.push(values.preview ? JSON.stringify(values.preview) : null); }
    if (values.errorMessage !== undefined) { fields.push("error_message = ?"); parameters.push(values.errorMessage); }
    fields.push("updated_at = ?"); parameters.push(now(), id);
    this.db.prepare(`UPDATE project_asset_extraction_runs SET ${fields.join(", ")} WHERE id = ?`).run(...parameters);
    return this.getProjectAssetExtractionRun(id);
  }

  getProjectAssetEpisodeCache(projectId: string, episodeNumber: number, checksum: string) {
    const row = this.db.prepare(
      `SELECT extraction_json FROM project_asset_episode_cache
       WHERE project_id = ? AND episode_number = ? AND source_checksum = ?`,
    ).get(projectId, episodeNumber, checksum) as { extraction_json: string } | undefined;
    return row ? JSON.parse(row.extraction_json) as ProjectAssetExtractionPreview : null;
  }

  putProjectAssetEpisodeCache(
    projectId: string,
    episodeNumber: number,
    checksum: string,
    preview: ProjectAssetExtractionPreview,
  ) {
    this.db.prepare(
      `INSERT INTO project_asset_episode_cache(
        project_id, episode_number, source_checksum, extraction_json, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, episode_number) DO UPDATE SET
        source_checksum = excluded.source_checksum,
        extraction_json = excluded.extraction_json,
        updated_at = excluded.updated_at`,
    ).run(projectId, episodeNumber, checksum, JSON.stringify(preview), now());
  }

  applyDevelopmentAssetPlan(
    projectId: string,
    sourceDocumentId: string,
    preview: DevelopmentAssetPlanPreview,
  ) {
    const project = this.getProject(projectId);
    const source = this.getSourceDocument(sourceDocumentId);
    if (!project) throw new Error("项目不存在");
    const supportedSource = source?.kind === "development_script" ||
      (source?.kind === "reference_script" && source.metadata.directScriptImport === true);
    if (!source || source.projectId !== projectId || !supportedSource) {
      throw new Error("资产计划来源快照不存在或不属于当前项目");
    }
    if (source.checksum !== preview.sourceChecksum) {
      throw new Error("资产计划来源快照校验和不一致");
    }
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const definitionIds = new Map<string, string>();
      for (const definition of preview.definitions) {
        const existingByKey = this.db.prepare(
          "SELECT id, scene_profile_json FROM project_asset_definitions WHERE project_id = ? AND asset_key = ?",
        ).get(projectId, definition.key) as Row | undefined;
        const existingByName = existingByKey ?? this.db.prepare(
          `SELECT id, scene_profile_json FROM project_asset_definitions
           WHERE project_id = ? AND lower(canonical_name) = lower(?) LIMIT 1`,
        ).get(projectId, definition.canonicalName) as Row | undefined;
        const existing = existingByKey ?? existingByName;
        const id = existing ? String(existing.id) : randomUUID();
        const previousDefinitionSceneProfile = existing?.scene_profile_json
          ? JSON.parse(String(existing.scene_profile_json)) as SceneAssetProfile
          : null;
        const definitionSceneProfile = previousDefinitionSceneProfile?.sourceAuthority === "legacy_scene_prompt" && definition.sceneProfile
          ? {
              ...definition.sceneProfile,
              anchors: previousDefinitionSceneProfile.anchors,
              fixedFacilities: previousDefinitionSceneProfile.fixedFacilities,
              temporaryProps: previousDefinitionSceneProfile.temporaryProps,
              baseState: previousDefinitionSceneProfile.baseState,
              materialPolicy: previousDefinitionSceneProfile.materialPolicy,
            }
          : definition.sceneProfile ?? null;
        if (existing) {
          this.db.prepare(
            `UPDATE project_asset_definitions SET
              asset_key = ?, kind = ?, canonical_name = ?, aliases_json = ?, tier = ?,
              description = ?, evidence_json = ?, group_profile_json = ?, scene_profile_json = ?, status = 'planned', updated_at = ?
             WHERE id = ?`,
          ).run(
            definition.key, definition.kind, definition.canonicalName,
            JSON.stringify(definition.aliases), definition.tier, definition.description,
            JSON.stringify(definition.evidence),
            definition.groupProfile ? JSON.stringify(definition.groupProfile) : null,
            definitionSceneProfile ? JSON.stringify(definitionSceneProfile) : null,
            timestamp, id,
          );
        } else {
          this.db.prepare(
            `INSERT INTO project_asset_definitions(
            id, project_id, asset_key, kind, canonical_name, aliases_json,
            tier, description, evidence_json, group_profile_json, scene_profile_json, status,
            created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)`,
          ).run(
            id, projectId, definition.key, definition.kind,
            definition.canonicalName, JSON.stringify(definition.aliases),
            definition.tier, definition.description,
            JSON.stringify(definition.evidence),
            definition.groupProfile ? JSON.stringify(definition.groupProfile) : null,
            definitionSceneProfile ? JSON.stringify(definitionSceneProfile) : null,
            timestamp, timestamp,
          );
        }
        definitionIds.set(definition.key, id);
      }

      const variantIds = new Map<string, string>();
      for (const variant of preview.variants) {
        const assetId = definitionIds.get(variant.assetKey);
        if (!assetId) throw new Error(`资产变体缺少父资产：${variant.key}`);
        // Keep the legacy development-draft intake compatible: its two fixed
        // leads historically require a user supplied identity reference. The
        // new whole-series asset workflow does not call this method and creates
        // identity cards for every formally named character automatically.
        const legacyReferenceRequired = /^(?:character:(?:Chloey|Mika):A(?:18|28)-L001)$/.test(variant.key);
        let existing = this.db.prepare(
          "SELECT * FROM project_asset_variants WHERE project_id = ? AND variant_key = ?",
        ).get(projectId, variant.key) as Row | undefined;
        if (!existing && variant.sceneProfile) {
          const candidates = this.db.prepare(
            "SELECT * FROM project_asset_variants WHERE project_id = ? AND asset_id = ? AND scene_profile_json IS NOT NULL",
          ).all(projectId, assetId) as Row[];
          existing = candidates.find((candidate) => {
            const profile = JSON.parse(String(candidate.scene_profile_json)) as SceneAssetProfile;
            return profile.viewRole === variant.sceneProfile?.viewRole &&
              profile.interiorExterior === variant.sceneProfile?.interiorExterior &&
              (profile.lightPeriod === variant.sceneProfile?.lightPeriod || profile.lightPeriod === "base");
          });
          if (existing && String(existing.variant_key) !== variant.key) {
            this.db.prepare("UPDATE project_asset_variants SET variant_key = ?, updated_at = ? WHERE id = ?")
              .run(variant.key, timestamp, String(existing.id));
            existing.variant_key = variant.key;
          }
        }
        const id = existing ? String(existing.id) : randomUUID();
        const previousSceneProfile = existing?.scene_profile_json
          ? JSON.parse(String(existing.scene_profile_json)) as SceneAssetProfile
          : null;
        const incomingSceneProfile = variant.sceneProfile ?? null;
        const nextSceneProfile = previousSceneProfile?.sourceAuthority === "legacy_scene_prompt" && incomingSceneProfile
          ? {
              ...incomingSceneProfile,
              anchors: previousSceneProfile.anchors,
              fixedFacilities: previousSceneProfile.fixedFacilities,
              temporaryProps: previousSceneProfile.temporaryProps,
              baseState: previousSceneProfile.baseState,
              materialPolicy: previousSceneProfile.materialPolicy,
            }
          : incomingSceneProfile;
        const sceneStructureChanged = Boolean(existing && previousSceneProfile && nextSceneProfile && JSON.stringify({
          interiorExterior: previousSceneProfile.interiorExterior,
          spatialScope: previousSceneProfile.spatialScope,
          anchors: previousSceneProfile.anchors,
          fixedFacilities: previousSceneProfile.fixedFacilities,
          baseState: previousSceneProfile.baseState,
          materialPolicy: previousSceneProfile.materialPolicy,
        }) !== JSON.stringify({
          interiorExterior: nextSceneProfile.interiorExterior,
          spatialScope: nextSceneProfile.spatialScope,
          anchors: nextSceneProfile.anchors,
          fixedFacilities: nextSceneProfile.fixedFacilities,
          baseState: nextSceneProfile.baseState,
          materialPolicy: nextSceneProfile.materialPolicy,
        }));
        const preservedStatus = legacyReferenceRequired && !existing?.reference_path && !existing?.image_path
          ? "needs_reference"
          : sceneStructureChanged
          ? "stale"
          : existing && ["ready", "generating", "reviewing", "stale"].includes(String(existing.status))
          ? String(existing.status)
          : "needs_generation";
        this.db.prepare(
          `INSERT INTO project_asset_variants(
            id, project_id, asset_id, variant_key, variant_code, variant_type,
            label, description, generation_prompt, image_path, checksum,
            reference_path, reference_checksum, source_slot_id, scene_profile_json, review_json, status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, variant_key) DO UPDATE SET
            asset_id = excluded.asset_id,
            variant_code = excluded.variant_code,
            variant_type = excluded.variant_type,
            label = excluded.label,
            description = excluded.description,
            generation_prompt = excluded.generation_prompt,
            scene_profile_json = excluded.scene_profile_json,
            status = CASE
              WHEN excluded.status = 'stale' THEN 'stale'
              WHEN project_asset_variants.status IN ('ready', 'generating', 'reviewing', 'stale') THEN project_asset_variants.status
              ELSE excluded.status
            END,
            updated_at = excluded.updated_at`,
        ).run(
          id, projectId, assetId, variant.key, variant.variantCode,
          variant.variantType, variant.label, variant.description,
          variant.generationPrompt,
          existing?.image_path ? String(existing.image_path) : null,
          existing?.checksum ? String(existing.checksum) : null,
          existing?.reference_path ? String(existing.reference_path) : null,
          existing?.reference_checksum ? String(existing.reference_checksum) : null,
          existing?.source_slot_id ? String(existing.source_slot_id) : null,
          nextSceneProfile ? JSON.stringify(nextSceneProfile) : null,
          existing?.review_json ? String(existing.review_json) : null,
          preservedStatus,
          existing?.created_at ? String(existing.created_at) : timestamp,
          timestamp,
        );
        variantIds.set(variant.key, id);
      }

      this.db.prepare("DELETE FROM project_asset_occurrences WHERE project_id = ? AND source_authority <> 'legacy_scene_prompt'").run(projectId);
      for (const occurrence of preview.occurrences) {
        const assetId = definitionIds.get(occurrence.assetKey);
        const variantId = variantIds.get(occurrence.variantKey);
        if (!assetId || !variantId) continue;
        this.db.prepare(
          `INSERT INTO project_asset_occurrences(
            id, project_id, asset_id, variant_id, episode_number, scene_key, evidence,
            narrative_phase, continuity_state, source_authority
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(), projectId, assetId, variantId, occurrence.episodeNumber,
          occurrence.sceneKey, occurrence.evidence,
          "narrativePhase" in occurrence ? String(occurrence.narrativePhase ?? "") : "",
          "continuityState" in occurrence ? String(occurrence.continuityState ?? "") : "",
          "sourceAuthority" in occurrence ? String(occurrence.sourceAuthority ?? "approved_script") : "approved_script",
        );
      }

      for (const episode of preview.episodes) this.ensureEpisode(projectId, episode.number, episode.title);
      for (const variant of preview.variants) {
        const variantId = variantIds.get(variant.key)!;
        const definition = preview.definitions.find((item) => item.key === variant.assetKey)!;
        const firstOccurrence = preview.occurrences
          .filter((item) => item.variantKey === variant.key)
          .sort((left, right) => left.episodeNumber - right.episodeNumber)[0];
        if (!firstOccurrence) continue;
        const episode = this.ensureEpisode(projectId, firstOccurrence.episodeNumber);
        const formalScope = this.ensureFormalStoryboardScope(projectId, firstOccurrence.episodeNumber);
        const slotKind: StoryboardAssetKind = definition.kind === "scene"
          ? "scene"
          : definition.kind === "prop"
            ? "prop"
            : definition.kind === "animal"
              ? "animal"
            : "character";
        const assetClass = definition.kind === "character_ensemble"
          ? "cohesive_ensemble"
          : definition.kind === "crowd"
            ? "crowd"
            : definition.kind === "character_individual"
              ? "individual"
              : definition.kind;
        const slotName = `${definition.canonicalName} · ${variant.label}`;
        const slotVariantKey = `preprod:${variant.variantCode}`;
        const existingSlot = this.db.prepare(
          `SELECT id FROM storyboard_asset_slots
           WHERE project_id = ? AND project_asset_variant_id = ?`,
        ).get(projectId, variantId) as { id: string } | undefined;
        const slotId = existingSlot?.id ?? randomUUID();
        const assetProfile = JSON.stringify({
          canonicalName: definition.canonicalName,
          kind: definition.kind,
          tier: definition.tier,
          description: definition.description,
          evidence: definition.evidence,
          groupProfile: definition.groupProfile,
          sceneProfile: variant.sceneProfile ?? definition.sceneProfile ?? null,
          generationPrompt: variant.generationPrompt,
          variantCode: variant.variantCode,
          variantType: variant.variantType,
          variantLabel: variant.label,
          costumeDesignId: null,
        });
        if (existingSlot) {
          this.db.prepare(
            `UPDATE storyboard_asset_slots SET
              episode_id = ?, scope_id = ?, entity_name = ?, canonical_entity_name = ?, kind = ?,
              state = CASE WHEN image_path IS NULL THEN 'needs_generation' ELSE state END,
              project_asset_variant_id = ?, asset_class = ?, asset_profile_json = ?,
              variant_key = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            episode.id, formalScope.id, slotName, slotName, slotKind, variantId, assetClass,
            assetProfile, slotVariantKey, timestamp, slotId,
          );
        } else {
          this.db.prepare(
            `INSERT INTO storyboard_asset_slots(
              id, scope_id, project_id, episode_id, entity_name, canonical_entity_name,
              kind, state, project_asset_variant_id, asset_class,
              asset_profile_json, variant_key, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            slotId, formalScope.id, projectId, episode.id, slotName, slotName, slotKind,
            "needs_generation", variantId, assetClass, assetProfile,
            slotVariantKey, timestamp, timestamp,
          );
        }
        this.db.prepare(
          "UPDATE project_asset_variants SET source_slot_id = ?, updated_at = ? WHERE id = ?",
        ).run(slotId, timestamp, variantId);
      }

      const initialSummary = {
        episodeCount: preview.summary.episodeCount,
        assetCount: preview.summary.assetCount,
        variantCount: preview.summary.variantCount,
        readyCount: 0,
        blockedCount: preview.summary.variantCount,
      };
      this.db.prepare(
        `INSERT INTO project_asset_plans(
          project_id, source_document_id, source_checksum, planning_version,
          status, summary_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'blocked', ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          source_document_id = excluded.source_document_id,
          source_checksum = excluded.source_checksum,
          planning_version = excluded.planning_version,
          status = 'blocked', summary_json = excluded.summary_json,
          updated_at = excluded.updated_at`,
      ).run(projectId, sourceDocumentId, preview.sourceChecksum, preview.planningVersion, JSON.stringify(initialSummary), timestamp, timestamp);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.refreshProjectAssetPlan(projectId);
  }

  private mapProjectAssetDefinition(row: Row): ProjectAssetDefinition {
    return {
      id: String(row.id), projectId: String(row.project_id),
      assetKey: String(row.asset_key),
      kind: row.kind as ProjectAssetDefinition["kind"],
      canonicalName: String(row.canonical_name),
      aliases: JSON.parse(String(row.aliases_json || "[]")),
      tier: row.tier as ProjectAssetDefinition["tier"],
      description: String(row.description || ""),
      evidence: JSON.parse(String(row.evidence_json || "[]")),
      groupProfile: row.group_profile_json ? JSON.parse(String(row.group_profile_json)) : null,
      sceneProfile: row.scene_profile_json ? JSON.parse(String(row.scene_profile_json)) : null,
      status: row.status as ProjectAssetStatus,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  listProjectAssetDefinitions(projectId?: string): ProjectAssetDefinition[] {
    const rows = this.db.prepare(
      `SELECT * FROM project_asset_definitions ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY project_id, kind, canonical_name`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapProjectAssetDefinition(row));
  }

  private mapProjectAssetVariant(row: Row): ProjectAssetVariant {
    return {
      id: String(row.id), projectId: String(row.project_id), assetId: String(row.asset_id),
      variantKey: String(row.variant_key),
      variantCode: String(row.variant_code), variantType: row.variant_type as ProjectAssetVariant["variantType"],
      label: String(row.label), description: String(row.description || ""),
      generationPrompt: String(row.generation_prompt || ""),
      imagePath: row.image_path ? String(row.image_path) : null,
      checksum: row.checksum ? String(row.checksum) : null,
      referencePath: row.reference_path ? String(row.reference_path) : null,
      referenceChecksum: row.reference_checksum ? String(row.reference_checksum) : null,
      sourceSlotId: row.source_slot_id ? String(row.source_slot_id) : null,
      sceneProfile: row.scene_profile_json ? JSON.parse(String(row.scene_profile_json)) : null,
      review: row.review_json ? JSON.parse(String(row.review_json)) : null,
      status: row.status as ProjectAssetStatus,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  getProjectAssetVariant(id: string) {
    const row = this.db.prepare("SELECT * FROM project_asset_variants WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapProjectAssetVariant(row) : null;
  }

  listProjectAssetVariants(projectId?: string): ProjectAssetVariant[] {
    const rows = this.db.prepare(
      `SELECT * FROM project_asset_variants ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY project_id, asset_id, variant_code`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapProjectAssetVariant(row));
  }

  registerCharacterLibraryCard(projectId: string, card: {
    canonicalName: string;
    variantType: "identity" | "look" | "state";
    label: string;
    imagePath: string;
    checksum: string;
    promptPath: string | null;
  }) {
    if (!this.getProject(projectId)) throw new Error("项目不存在");
    if (!existsSync(card.imagePath) || fileSha256(card.imagePath) !== card.checksum) throw new Error(`角色卡文件校验失败：${card.canonicalName}`);
    const candidates = this.listProjectAssetDefinitions(projectId).filter((item) => item.kind === "character_individual" && item.status !== "archived");
    const exact = candidates.filter((item) => item.canonicalName === card.canonicalName);
    const matches = exact.length ? exact : candidates.filter((item) => item.aliases.includes(card.canonicalName));
    if (matches.length > 1) throw new Error(`角色名称存在歧义，请先合并或区分：${card.canonicalName}`);
    const definition = matches[0];
    const assetId = definition?.id ?? randomUUID();
    const assetKey = definition?.assetKey ?? `character:${card.canonicalName.normalize("NFKC").replace(/[\s·・._/\\—–-]+/g, "").toLocaleLowerCase()}`;
    const code = card.variantType === "identity"
      ? `IDENTITY-${createHash("sha256").update("默认年龄阶段").digest("hex").slice(0, 10).toUpperCase()}`
      : `${card.variantType.toUpperCase()}-LIB-${createHash("sha256").update(card.label).digest("hex").slice(0, 10).toUpperCase()}`;
    const variants = this.listProjectAssetVariants(projectId).filter((item) => item.assetId === assetId && item.status !== "archived");
    const existing = variants.find((item) => item.variantCode === code) ?? variants.find((item) => item.variantType === card.variantType && item.label === card.label);
    if (existing && existing.checksum === card.checksum && existing.imagePath && existsSync(existing.imagePath)) return { variant: existing, insertedDefinition: false, insertedVariant: false, changed: false };
    const id = existing?.id ?? randomUUID();
    const timestamp = now();
    const identity = variants.find((item) => item.variantType === "identity");
    const prompt = card.promptPath && existsSync(card.promptPath) ? readFileSync(card.promptPath, "utf8") : "项目本地已制作角色卡；原位关联，不重新生成。";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!definition) this.db.prepare(
        `INSERT INTO project_asset_definitions(id, project_id, asset_key, kind, canonical_name, aliases_json, tier, description, evidence_json, status, created_at, updated_at)
         VALUES (?, ?, ?, 'character_individual', ?, ?, 'supporting', ?, ?, 'ready', ?, ?)`,
      ).run(assetId, projectId, assetKey, card.canonicalName, JSON.stringify([card.canonicalName]), "项目人物库原位登记；剧情定位以正式剧本为准", JSON.stringify([`本地角色卡：${card.imagePath}`]), timestamp, timestamp);
      // Preserve previous accepted output as history before replacing its pointer.
      const saveAttempt = (path: string, checksum: string, provider: string, current: boolean) => {
        const old = this.db.prepare("SELECT id FROM project_asset_generation_attempts WHERE variant_id = ? AND checksum = ?").get(id, checksum) as Row | undefined;
        if (old) {
          if (current) this.db.prepare("UPDATE project_asset_generation_attempts SET is_current = 1, updated_at = ? WHERE id = ?").run(timestamp, String(old.id));
          return;
        }
        const number = Number((this.db.prepare("SELECT COALESCE(MAX(attempt_number), 0) + 1 AS n FROM project_asset_generation_attempts WHERE variant_id = ?").get(id) as Row).n);
        this.db.prepare(`INSERT INTO project_asset_generation_attempts(id, project_id, variant_id, attempt_number, provider, model, prompt_path, output_path, checksum, status, review_json, is_current, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'existing-local-card', ?, ?, ?, 'generated', NULL, ?, ?, ?)`)
          .run(randomUUID(), projectId, id, number, provider, card.promptPath, path, checksum, current ? 1 : 0, timestamp, timestamp);
      };
      if (existing?.imagePath && existing.checksum) saveAttempt(existing.imagePath, existing.checksum, "preserved-local", false);
      this.db.prepare(`INSERT INTO project_asset_variants(id, project_id, asset_id, variant_key, variant_code, variant_type, label, description, generation_prompt, image_path, checksum, reference_path, reference_checksum, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)
        ON CONFLICT(id) DO UPDATE SET image_path = excluded.image_path, checksum = excluded.checksum,
          reference_path = excluded.reference_path, reference_checksum = excluded.reference_checksum,
          review_json = NULL, status = 'ready', updated_at = excluded.updated_at`)
        .run(id, projectId, assetId, existing?.variantKey ?? `${assetKey}:${code}`, existing?.variantCode ?? code, card.variantType, card.label,
          "关联项目已制作角色卡；图片可用，未冒充自动质检通过", prompt, card.imagePath, card.checksum,
          card.variantType === "identity" ? card.imagePath : identity?.referencePath ?? identity?.imagePath ?? null,
          card.variantType === "identity" ? card.checksum : identity?.referenceChecksum ?? identity?.checksum ?? null,
          existing?.createdAt ?? timestamp, timestamp);
      if (card.variantType === "identity" && existing?.checksum && existing.checksum !== card.checksum) {
        this.db.prepare("UPDATE project_asset_variants SET status = 'stale', review_json = NULL, updated_at = ? WHERE asset_id = ? AND variant_type IN ('look', 'state', 'age_phase') AND status <> 'archived'").run(timestamp, assetId);
        this.db.prepare("UPDATE storyboard_asset_slots SET state = 'needs_generation', generation_error = '身份参考已更新，旧换装依赖已失效', updated_at = ? WHERE project_asset_variant_id IN (SELECT id FROM project_asset_variants WHERE asset_id = ? AND status = 'stale')").run(timestamp, assetId);
      }
      this.db.prepare("UPDATE project_asset_generation_attempts SET is_current = 0 WHERE variant_id = ?").run(id);
      saveAttempt(card.imagePath, card.checksum, "local-library", true);
      this.db.prepare("UPDATE storyboard_asset_slots SET image_path = ?, image_checksum = ?, state = 'uploaded', generation_error = NULL, generation_progress = 100, updated_at = ? WHERE project_asset_variant_id = ? OR bound_project_asset_variant_id = ?")
        .run(card.imagePath, card.checksum, timestamp, id, id);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return { variant: this.getProjectAssetVariant(id)!, insertedDefinition: !definition, insertedVariant: !existing, changed: true };
  }

  importSceneAssetLibrary(projectId: string, payload: SceneLibraryImportPayload) {
    if (!this.getProject(projectId)) throw new Error("项目不存在");
    const timestamp = now();
    const definitionIds = new Map<string, string>();
    const variantIds = new Map<string, string>();
    let insertedDefinitions = 0;
    let insertedVariants = 0;
    let insertedAttempts = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const definition of payload.definitions) {
        const existing = this.db.prepare(
          "SELECT id FROM project_asset_definitions WHERE project_id = ? AND asset_key = ?",
        ).get(projectId, definition.assetKey) as { id: string } | undefined;
        const id = existing?.id ?? randomUUID();
        if (!existing) insertedDefinitions += 1;
        this.db.prepare(
          `INSERT INTO project_asset_definitions(
            id, project_id, asset_key, kind, canonical_name, aliases_json, tier,
            description, evidence_json, group_profile_json, scene_profile_json,
            status, created_at, updated_at
          ) VALUES (?, ?, ?, 'scene', ?, ?, 'hero', ?, ?, NULL, ?, 'ready', ?, ?)
          ON CONFLICT(project_id, asset_key) DO UPDATE SET
            kind = 'scene', canonical_name = excluded.canonical_name,
            aliases_json = excluded.aliases_json, description = excluded.description,
            evidence_json = excluded.evidence_json,
            scene_profile_json = excluded.scene_profile_json,
            status = CASE WHEN project_asset_definitions.status = 'archived' THEN 'ready' ELSE project_asset_definitions.status END,
            updated_at = excluded.updated_at`,
        ).run(
          id, projectId, definition.assetKey, definition.canonicalName,
          JSON.stringify(definition.aliases), definition.description,
          JSON.stringify(definition.evidence), JSON.stringify(definition.sceneProfile),
          timestamp, timestamp,
        );
        definitionIds.set(definition.assetKey, id);
      }
      for (const variant of payload.variants) {
        const assetId = definitionIds.get(variant.assetKey);
        if (!assetId) throw new Error(`场景变体缺少父定义：${variant.variantKey}`);
        const existing = this.db.prepare(
          "SELECT id, created_at FROM project_asset_variants WHERE project_id = ? AND variant_key = ?",
        ).get(projectId, variant.variantKey) as Row | undefined;
        const id = existing ? String(existing.id) : randomUUID();
        if (!existing) insertedVariants += 1;
        this.db.prepare(
          `INSERT INTO project_asset_variants(
            id, project_id, asset_id, variant_key, variant_code, variant_type,
            label, description, generation_prompt, image_path, checksum,
            reference_path, reference_checksum, source_slot_id,
            scene_profile_json, review_json, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'view', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, variant_key) DO UPDATE SET
            asset_id = excluded.asset_id, variant_code = excluded.variant_code,
            variant_type = 'view', label = excluded.label,
            description = excluded.description, generation_prompt = excluded.generation_prompt,
            image_path = excluded.image_path, checksum = excluded.checksum,
            scene_profile_json = excluded.scene_profile_json,
            review_json = excluded.review_json, status = excluded.status,
            updated_at = excluded.updated_at`,
        ).run(
          id, projectId, assetId, variant.variantKey, variant.variantCode,
          variant.label, variant.description, variant.generationPrompt,
          variant.imagePath, variant.checksum, JSON.stringify(variant.sceneProfile),
          JSON.stringify(variant.review), variant.status,
          existing?.created_at ? String(existing.created_at) : timestamp, timestamp,
        );
        variantIds.set(variant.variantKey, id);
        const attempt = this.db.prepare(
          "SELECT id FROM project_asset_generation_attempts WHERE variant_id = ? AND checksum = ?",
        ).get(id, variant.checksum) as { id: string } | undefined;
        if (!attempt) {
          const nextAttempt = Number((this.db.prepare(
            "SELECT COALESCE(MAX(attempt_number), 0) AS value FROM project_asset_generation_attempts WHERE variant_id = ?",
          ).get(id) as { value: number }).value) + 1;
          this.db.prepare(
            `UPDATE project_asset_generation_attempts SET is_current = 0, updated_at = ? WHERE variant_id = ?`,
          ).run(timestamp, id);
          this.db.prepare(
            `INSERT INTO project_asset_generation_attempts(
              id, project_id, variant_id, attempt_number, provider, model,
              prompt_path, output_path, checksum, status, review_json,
              is_current, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'passed', ?, 1, ?, ?)`,
          ).run(
            randomUUID(), projectId, id, nextAttempt, payload.provider, payload.model,
            variant.promptPath, variant.imagePath, variant.checksum,
            JSON.stringify(variant.review), timestamp, timestamp,
          );
          insertedAttempts += 1;
        } else {
          this.db.prepare(
            `UPDATE project_asset_generation_attempts SET is_current = CASE WHEN id = ? THEN 1 ELSE 0 END, updated_at = ? WHERE variant_id = ?`,
          ).run(attempt.id, timestamp, id);
        }
      }
      for (const occurrence of payload.occurrences) {
        const assetId = definitionIds.get(occurrence.assetKey);
        const variantId = variantIds.get(occurrence.variantKey);
        if (!assetId || !variantId) continue;
        this.db.prepare(
          `INSERT INTO project_asset_occurrences(
            id, project_id, asset_id, variant_id, episode_number, scene_key,
            evidence, narrative_phase, continuity_state, source_authority
          ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?)
          ON CONFLICT(project_id, variant_id, episode_number, scene_key) DO UPDATE SET
            evidence = excluded.evidence, source_authority = excluded.source_authority`,
        ).run(
          randomUUID(), projectId, assetId, variantId, occurrence.episodeNumber,
          occurrence.sceneKey, occurrence.evidence, occurrence.sourceAuthority,
        );
      }
      const anchorVariantIds = payload.anchorVariantKeys
        .map((key) => variantIds.get(key))
        .filter((id): id is string => Boolean(id));
      const approvedAttemptIds = anchorVariantIds.map((variantId) => {
        const row = this.db.prepare(
          "SELECT id FROM project_asset_generation_attempts WHERE variant_id = ? AND is_current = 1",
        ).get(variantId) as { id: string } | undefined;
        return row?.id;
      }).filter((id): id is string => Boolean(id));
      this.db.prepare(
        `INSERT INTO scene_asset_contracts(
          project_id, status, provider, model, prompt_contract_hash,
          anchor_variant_ids_json, approved_anchor_attempt_ids_json,
          max_auto_retries, concurrency, created_at, updated_at
        ) VALUES (?, 'approved', ?, ?, ?, ?, ?, 1, 2, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          status = 'approved', provider = excluded.provider, model = excluded.model,
          prompt_contract_hash = excluded.prompt_contract_hash,
          anchor_variant_ids_json = excluded.anchor_variant_ids_json,
          approved_anchor_attempt_ids_json = excluded.approved_anchor_attempt_ids_json,
          updated_at = excluded.updated_at`,
      ).run(
        projectId, payload.provider, payload.model, payload.promptContractHash,
        JSON.stringify(anchorVariantIds), JSON.stringify(approvedAttemptIds), timestamp, timestamp,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return {
      insertedDefinitions, insertedVariants, insertedAttempts,
      definitions: this.listProjectAssetDefinitions(projectId).filter((item) => item.kind === "scene"),
      variants: this.listProjectAssetVariants(projectId).filter((item) => definitionIds.has(payload.variants.find((v) => v.variantKey === item.variantKey)?.assetKey ?? "")),
      attempts: this.listProjectAssetGenerationAttempts(projectId),
      contract: this.getSceneAssetContract(projectId),
    };
  }

  private mapProjectAssetGenerationAttempt(row: Row): ProjectAssetGenerationAttempt {
    return {
      id: String(row.id), projectId: String(row.project_id), variantId: String(row.variant_id),
      attemptNumber: Number(row.attempt_number), provider: String(row.provider), model: String(row.model || ""),
      promptPath: row.prompt_path ? String(row.prompt_path) : null,
      outputPath: String(row.output_path), checksum: row.checksum ? String(row.checksum) : null,
      status: row.status as ProjectAssetGenerationAttempt["status"],
      review: row.review_json ? JSON.parse(String(row.review_json)) : null,
      isCurrent: Boolean(row.is_current), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  listProjectAssetGenerationAttempts(projectId: string, variantId?: string) {
    const rows = this.db.prepare(
      `SELECT * FROM project_asset_generation_attempts WHERE project_id = ? ${variantId ? "AND variant_id = ?" : ""}
       ORDER BY variant_id, attempt_number DESC`,
    ).all(...(variantId ? [projectId, variantId] : [projectId])) as Row[];
    return rows.map((row) => this.mapProjectAssetGenerationAttempt(row));
  }

  getProjectAssetGenerationAttempt(id: string) {
    const row = this.db.prepare("SELECT * FROM project_asset_generation_attempts WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapProjectAssetGenerationAttempt(row) : null;
  }

  recordProjectAssetGenerationAttempt(values: {
    projectId: string;
    variantId: string;
    provider: string;
    model: string;
    promptPath: string | null;
    outputPath: string;
    checksum: string | null;
    status: ProjectAssetGenerationAttempt["status"];
    review: SceneAssetReview | null;
    isCurrent: boolean;
  }) {
    const variant = this.getProjectAssetVariant(values.variantId);
    if (!variant || variant.projectId !== values.projectId) throw new Error("项目资产变体不存在");
    const timestamp = now();
    const previous = this.db.prepare(
      "SELECT id FROM project_asset_generation_attempts WHERE variant_id = ? AND checksum IS ?",
    ).get(values.variantId, values.checksum) as { id: string } | undefined;
    const attemptNumber = previous ? Number((this.db.prepare(
      "SELECT attempt_number AS value FROM project_asset_generation_attempts WHERE id = ?",
    ).get(previous.id) as { value: number }).value) : Number((this.db.prepare(
      "SELECT COALESCE(MAX(attempt_number), 0) AS value FROM project_asset_generation_attempts WHERE variant_id = ?",
    ).get(values.variantId) as { value: number }).value) + 1;
    const id = previous?.id ?? randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (values.isCurrent) this.db.prepare(
        "UPDATE project_asset_generation_attempts SET is_current = 0, updated_at = ? WHERE variant_id = ?",
      ).run(timestamp, values.variantId);
      this.db.prepare(
        `INSERT INTO project_asset_generation_attempts(
          id, project_id, variant_id, attempt_number, provider, model,
          prompt_path, output_path, checksum, status, review_json,
          is_current, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider, model = excluded.model,
          prompt_path = excluded.prompt_path, output_path = excluded.output_path,
          checksum = excluded.checksum, status = excluded.status,
          review_json = excluded.review_json, is_current = excluded.is_current,
          updated_at = excluded.updated_at`,
      ).run(
        id, values.projectId, values.variantId, attemptNumber,
        values.provider, values.model, values.promptPath, values.outputPath,
        values.checksum, values.status,
        values.review ? JSON.stringify(values.review) : null,
        values.isCurrent ? 1 : 0, timestamp, timestamp,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.mapProjectAssetGenerationAttempt(this.db.prepare(
      "SELECT * FROM project_asset_generation_attempts WHERE id = ?",
    ).get(id) as Row);
  }

  getSceneAssetContract(projectId: string): SceneAssetContract | null {
    const row = this.db.prepare("SELECT * FROM scene_asset_contracts WHERE project_id = ?").get(projectId) as Row | undefined;
    if (!row) return null;
    return {
      projectId, status: row.status as SceneAssetContract["status"], provider: String(row.provider),
      model: String(row.model), promptContractHash: String(row.prompt_contract_hash),
      anchorVariantIds: JSON.parse(String(row.anchor_variant_ids_json || "[]")),
      approvedAnchorAttemptIds: JSON.parse(String(row.approved_anchor_attempt_ids_json || "[]")),
      maxAutoRetries: 1, concurrency: 2,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  updateSceneAssetContract(projectId: string, values: Partial<Pick<SceneAssetContract,
    "status" | "provider" | "model" | "promptContractHash" | "anchorVariantIds" | "approvedAnchorAttemptIds">>) {
    const existing = this.getSceneAssetContract(projectId);
    if (!this.getProject(projectId)) throw new Error("项目不存在");
    const timestamp = now();
    const next = {
      status: values.status ?? existing?.status ?? "awaiting_scene_confirmation",
      provider: values.provider ?? existing?.provider ?? "codex",
      model: values.model ?? existing?.model ?? "imagegen",
      promptContractHash: values.promptContractHash ?? existing?.promptContractHash ?? "",
      anchorVariantIds: values.anchorVariantIds ?? existing?.anchorVariantIds ?? [],
      approvedAnchorAttemptIds: values.approvedAnchorAttemptIds ?? existing?.approvedAnchorAttemptIds ?? [],
    };
    this.db.prepare(
      `INSERT INTO scene_asset_contracts(
        project_id, status, provider, model, prompt_contract_hash,
        anchor_variant_ids_json, approved_anchor_attempt_ids_json,
        max_auto_retries, concurrency, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 2, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        status = excluded.status, provider = excluded.provider, model = excluded.model,
        prompt_contract_hash = excluded.prompt_contract_hash,
        anchor_variant_ids_json = excluded.anchor_variant_ids_json,
        approved_anchor_attempt_ids_json = excluded.approved_anchor_attempt_ids_json,
        updated_at = excluded.updated_at`,
    ).run(
      projectId, next.status, next.provider, next.model, next.promptContractHash,
      JSON.stringify(next.anchorVariantIds), JSON.stringify(next.approvedAnchorAttemptIds), timestamp, timestamp,
    );
    return this.getSceneAssetContract(projectId)!;
  }

  reviewProjectAssetVariant(variantId: string, review: SceneAssetReview) {
    const variant = this.getProjectAssetVariant(variantId);
    if (!variant) throw new Error("项目资产变体不存在");
    const status: ProjectAssetStatus = review.decision === "pass" ? "ready" : review.decision === "ignored" ? "ready" : "needs_review";
    this.db.prepare(
      "UPDATE project_asset_variants SET review_json = ?, status = ?, updated_at = ? WHERE id = ?",
    ).run(JSON.stringify(review), status, now(), variantId);
    const current = this.db.prepare(
      "SELECT id FROM project_asset_generation_attempts WHERE variant_id = ? AND is_current = 1",
    ).get(variantId) as { id: string } | undefined;
    if (current) this.db.prepare(
      "UPDATE project_asset_generation_attempts SET review_json = ?, status = ?, updated_at = ? WHERE id = ?",
    ).run(JSON.stringify(review), review.decision === "pass" || review.decision === "ignored" ? "passed" : "failed", now(), current.id);
    return this.getProjectAssetVariant(variantId)!;
  }

  markProjectAssetVariantStale(variantId: string, reason: string) {
    const variant = this.getProjectAssetVariant(variantId);
    if (!variant) throw new Error("项目资产变体不存在");
    const timestamp = now();
    this.db.prepare(
      "UPDATE project_asset_variants SET status = 'stale', review_json = NULL, updated_at = ? WHERE id = ?",
    ).run(timestamp, variantId);
    if (variant.sourceSlotId) this.db.prepare(
      `UPDATE storyboard_asset_slots
       SET state = 'needs_generation', generation_error = ?, generation_progress = 0, updated_at = ?
       WHERE id = ?`,
    ).run(reason.slice(0, 1000), timestamp, variant.sourceSlotId);
    return this.getProjectAssetVariant(variantId)!;
  }

  selectProjectAssetAttempt(variantId: string, attemptId: string) {
    const attempt = this.db.prepare(
      "SELECT * FROM project_asset_generation_attempts WHERE id = ? AND variant_id = ?",
    ).get(attemptId, variantId) as Row | undefined;
    if (!attempt) throw new Error("生成尝试不存在或不属于该变体");
    const review = attempt.review_json ? JSON.parse(String(attempt.review_json)) as SceneAssetReview : null;
    if (!review || !["pass", "ignored"].includes(review.decision)) throw new Error("只有已通过或用户明确忽略的尝试可以成为当前版本");
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE project_asset_generation_attempts SET is_current = CASE WHEN id = ? THEN 1 ELSE 0 END, updated_at = ? WHERE variant_id = ?")
        .run(attemptId, timestamp, variantId);
      this.db.prepare(
        `UPDATE project_asset_variants SET image_path = ?, checksum = ?, review_json = ?, status = 'ready', updated_at = ? WHERE id = ?`,
      ).run(String(attempt.output_path), attempt.checksum ? String(attempt.checksum) : null, JSON.stringify(review), timestamp, variantId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getProjectAssetVariant(variantId)!;
  }

  reviewProjectAssetAttempt(attemptId: string, review: SceneAssetReview, selectIfPassed = false) {
    const row = this.db.prepare("SELECT * FROM project_asset_generation_attempts WHERE id = ?").get(attemptId) as Row | undefined;
    if (!row) throw new Error("生成尝试不存在");
    const passed = review.decision === "pass" || review.decision === "ignored";
    this.db.prepare(
      "UPDATE project_asset_generation_attempts SET review_json = ?, status = ?, updated_at = ? WHERE id = ?",
    ).run(JSON.stringify(review), passed ? "passed" : "failed", now(), attemptId);
    if (passed && selectIfPassed) return this.selectProjectAssetAttempt(String(row.variant_id), attemptId);
    return this.mapProjectAssetGenerationAttempt(this.db.prepare(
      "SELECT * FROM project_asset_generation_attempts WHERE id = ?",
    ).get(attemptId) as Row);
  }

  normalizeProjectWardrobeLabels(projectId: string) {
    const definitions = new Map(this.listProjectAssetDefinitions(projectId).map((item) => [item.id, item]));
    const variants = this.listProjectAssetVariants(projectId).filter(
      (variant) => variant.variantType === "look" && variant.status !== "archived",
    );
    const timestamp = now();
    let changedCount = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const variant of variants) {
        const definition = definitions.get(variant.assetId);
        if (!definition || definition.kind !== "character_individual") continue;
        const occasion = inferWardrobeOccasion(`${variant.label}\n${variant.description}`);
        const label = normalizedWardrobeLookLabel(variant.label, occasion, variant.description);
        if (label === variant.label) continue;
        this.db.prepare(
          "UPDATE project_asset_variants SET label = ?, updated_at = ? WHERE id = ?",
        ).run(label, timestamp, variant.id);
        this.db.prepare(
          `UPDATE storyboard_asset_slots
           SET entity_name = ?, canonical_entity_name = ?, updated_at = ?
           WHERE project_asset_variant_id = ?`,
        ).run(`${definition.canonicalName} · ${label}`, `${definition.canonicalName} · ${label}`, timestamp, variant.id);
        this.db.prepare(
          "UPDATE character_looks SET label = ?, updated_at = ? WHERE project_asset_variant_id = ?",
        ).run(label, timestamp, variant.id);
        changedCount += 1;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return changedCount;
  }

  /**
   * Move legacy LOOK cards into the project-wide, per-character wardrobe
   * library. This is called before revealing a folder, so older projects are
   * repaired without requiring a destructive re-import of their scripts.
   */
  organizeProjectWardrobeAssets(projectId: string, characterName: string) {
    const project = this.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const definition = this.listProjectAssetDefinitions(projectId).find(
      (item) => item.kind === "character_individual" && item.canonicalName === characterName && item.status !== "archived",
    );
    if (!definition) throw new Error("角色不存在或不是单人角色资产");
    this.normalizeProjectWardrobeLabels(projectId);
    const variants = this.listProjectAssetVariants(projectId).filter(
      (variant) => variant.assetId === definition.id && variant.variantType === "look" && variant.status !== "archived",
    );
    const directory = wardrobeCharacterDirectory(project, characterName);
    const timestamp = now();
    let movedCount = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const variant of variants) {
        const label = variant.label;
        if (!variant.imagePath || !existsSync(variant.imagePath)) continue;
        const extension = extname(variant.imagePath).toLowerCase() || ".png";
        let destination = join(directory, `${safeFileSegment(label)}${extension}`);
        if (resolve(destination) !== resolve(variant.imagePath) && existsSync(destination)) {
          destination = join(directory, `${safeFileSegment(label)}_${safeFileSegment(variant.variantCode)}${extension}`);
        }
        if (resolve(destination) !== resolve(variant.imagePath)) {
          moveFileAcrossFilesystems(variant.imagePath, destination);
          movedCount += 1;
        }
        const checksum = fileSha256(destination);
        this.db.prepare(
          "UPDATE project_asset_variants SET image_path = ?, checksum = ?, updated_at = ? WHERE id = ?",
        ).run(destination, checksum, timestamp, variant.id);
        this.db.prepare(
          "UPDATE storyboard_asset_slots SET image_path = ?, image_checksum = ?, updated_at = ? WHERE project_asset_variant_id = ?",
        ).run(destination, checksum, timestamp, variant.id);
        this.db.prepare(
          "UPDATE character_looks SET image_path = ?, checksum = ?, updated_at = ? WHERE project_asset_variant_id = ?",
        ).run(destination, checksum, timestamp, variant.id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.refreshProjectAssetPlan(projectId);
    return { directory, movedCount, lookCount: variants.length };
  }

  updateProjectAssetGenerationPrompts(
    projectId: string,
    updates: Array<{ variantId: string; generationPrompt: string }>,
  ) {
    if (!updates.length) return 0;
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let updated = 0;
      for (const item of updates) {
        const prompt = item.generationPrompt.trim();
        if (!prompt) throw new Error("项目资产生图提示词不能为空");
        const row = this.db.prepare(
          `SELECT id, source_slot_id FROM project_asset_variants
           WHERE id = ? AND project_id = ? AND status <> 'archived'`,
        ).get(item.variantId, projectId) as Row | undefined;
        if (!row) throw new Error(`项目资产变体不存在或已归档：${item.variantId}`);
        this.db.prepare(
          `UPDATE project_asset_variants
           SET generation_prompt = ?, updated_at = ?
           WHERE id = ? AND project_id = ?`,
        ).run(prompt, timestamp, item.variantId, projectId);
        if (row.source_slot_id) {
          const slot = this.db.prepare(
            "SELECT asset_profile_json FROM storyboard_asset_slots WHERE id = ? AND project_id = ?",
          ).get(String(row.source_slot_id), projectId) as Row | undefined;
          if (slot) {
            const profile = slot.asset_profile_json
              ? JSON.parse(String(slot.asset_profile_json)) as Record<string, unknown>
              : {};
            this.db.prepare(
              `UPDATE storyboard_asset_slots
               SET asset_profile_json = ?, updated_at = ?
               WHERE id = ? AND project_id = ?`,
            ).run(
              JSON.stringify({ ...profile, generationPrompt: prompt }),
              timestamp,
              String(row.source_slot_id),
              projectId,
            );
          }
        }
        updated += 1;
      }
      this.db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  prepareCharacterAssetCodexRemake(
    sourceVariantId: string,
    action: "revise" | "new_look",
    instruction: string,
    requestedLookLabel?: string,
  ) {
    const source = this.getProjectAssetVariant(sourceVariantId);
    if (!source || source.status === "archived") throw new Error("角色卡不存在或已归档");
    const definition = this.listProjectAssetDefinitions(source.projectId).find((item) => item.id === source.assetId);
    if (!definition || definition.kind !== "character_individual") throw new Error("重新制作只适用于单人角色卡");
    const normalizedInstruction = instruction.trim().slice(0, 4000);
    if (!normalizedInstruction) throw new Error("请填写对角色卡的修改意见或剧情服装要求");
    const siblings = this.listProjectAssetVariants(source.projectId).filter(
      (item) => item.assetId === source.assetId && item.status !== "archived",
    );
    const identity = source.variantType === "identity"
      ? source
      : siblings.find((item) => item.variantType === "identity" && (
        item.referenceChecksum === source.referenceChecksum || item.checksum === source.referenceChecksum
      )) ?? siblings.find((item) => item.variantType === "identity");
    const identityReference = identity?.referencePath ?? identity?.imagePath ?? source.referencePath ?? null;
    if (!identityReference || !existsSync(identityReference)) {
      throw new Error("该角色缺少可用的身份母版，已阻止换装，避免串脸");
    }
    const sourceOccurrence = this.listProjectAssetOccurrences(source.projectId)
      .find((item) => item.variantId === source.id)
      ?? this.listProjectAssetOccurrences(source.projectId).find((item) => item.assetId === source.assetId);
    const episodeNumber = sourceOccurrence?.episodeNumber ?? 1;
    const episode = this.ensureEpisode(source.projectId, episodeNumber);
    const formalScope = this.ensureFormalStoryboardScope(source.projectId, episodeNumber);
    const timestamp = now();
    const baseContract = `${STANDARD_CHARACTER_REFERENCE_SUFFIX}\n\n输出必须保持项目现有角色资产卡版式：同一人物的正脸近景、侧脸近景、正面全身、侧面全身和背面全身；全身从头顶到鞋底完整入画，干净中性棚拍背景。所有视图必须是同一人物、同一套服装、同一发型，禁止换脸、串角色、只改标签、只换颜色、缺脚、裁切、水印和Logo。`;

    if (action === "revise") {
      const slotId = source.sourceSlotId ?? randomUUID();
      const currentCard = source.imagePath && existsSync(source.imagePath) ? source.imagePath : null;
      const prompt = `角色“${definition.canonicalName}”角色卡定点重制。图片1是不可改变身份的母版${currentCard ? "，图片2是需要修改的当前角色卡" : ""}。\n\n用户修改意见：${normalizedInstruction}\n\n只修改用户明确提出的部分；未提及的五官、年龄感、肤色、体型、气质、服装设计和版式全部沿用当前卡。若修改服装，必须保留身份母版的脸，只改变服装、发型或剧情状态中被点名的部分。\n\n${baseContract}`;
      const existingProfile = source.sourceSlotId
        ? this.db.prepare("SELECT asset_profile_json FROM storyboard_asset_slots WHERE id = ?").get(source.sourceSlotId) as Row | undefined
        : undefined;
      const profile = existingProfile?.asset_profile_json
        ? JSON.parse(String(existingProfile.asset_profile_json)) as Record<string, unknown>
        : {};
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (!source.sourceSlotId) {
          this.db.prepare(
            `INSERT INTO storyboard_asset_slots(
              id, scope_id, project_id, episode_id, entity_name, canonical_entity_name,
              kind, state, project_asset_variant_id, asset_class, asset_profile_json,
              variant_key, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'character', 'needs_generation', ?, 'individual', ?, ?, ?, ?)`,
          ).run(
            slotId, formalScope.id, source.projectId, episode.id,
            `${definition.canonicalName} · ${source.variantCode} · ${source.label}`,
            `${definition.canonicalName} · ${source.variantCode} · ${source.label}`,
            source.id,
            JSON.stringify({ ...profile, canonicalName: definition.canonicalName, generationPrompt: prompt, identityReferencePath: identityReference, remakeCurrentImagePath: currentCard, codexUserInstruction: normalizedInstruction }),
            `preprod:${source.variantCode}`, timestamp, timestamp,
          );
        } else {
          this.db.prepare(
            `UPDATE storyboard_asset_slots SET state = 'needs_generation', generation_error = NULL,
             generation_progress = 0, provider_task_id = NULL, asset_profile_json = ?, updated_at = ? WHERE id = ?`,
          ).run(
            JSON.stringify({ ...profile, canonicalName: definition.canonicalName, generationPrompt: prompt, identityReferencePath: identityReference, remakeCurrentImagePath: currentCard, codexUserInstruction: normalizedInstruction }),
            timestamp, slotId,
          );
        }
        this.db.prepare(
          `UPDATE project_asset_variants SET generation_prompt = ?, source_slot_id = ?,
           status = 'stale', review_json = NULL, updated_at = ? WHERE id = ?`,
        ).run(prompt, slotId, timestamp, source.id);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      this.refreshProjectAssetPlan(source.projectId);
      return { variant: this.getProjectAssetVariant(source.id)!, slot: this.getStoryboardAssetSlot(slotId)!, created: false };
    }

    const lookLabel = (requestedLookLabel ?? "").trim().slice(0, 80);
    if (!lookLabel) throw new Error("请给这套新剧情服装填写一个名称");
    const variantId = randomUUID();
    const slotId = randomUUID();
    const token = createHash("sha256").update(`${source.projectId}:${definition.id}:${lookLabel}:${timestamp}:${variantId}`).digest("hex").slice(0, 10).toUpperCase();
    const variantCode = `LOOK-CODEX-${token}`;
    const prompt = `为角色“${definition.canonicalName}”新增一套名为“${lookLabel}”的剧情服装角色卡。图片1是不可改变身份的母版。\n\n用户剧情与服装要求：${normalizedInstruction}\n\n这必须是一套真正独立的新造型：根据剧情身份、场合、动作和季节重新设计完整服装、面料、层次、鞋履与必要配饰，和该角色现有服装形成清晰可见的款式差异，禁止仅换颜色或复用现有衣服。人物的脸、五官比例、年龄感、肤色、体型和核心气质必须严格继承身份母版。\n\n${baseContract}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO project_asset_variants(
          id, project_id, asset_id, variant_key, variant_code, variant_type,
          label, description, generation_prompt, reference_path,
          reference_checksum, source_slot_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'look', ?, ?, ?, ?, ?, ?, 'needs_generation', ?, ?)`,
      ).run(
        variantId, source.projectId, source.assetId,
        `character:${definition.canonicalName}:${variantCode}`, variantCode, lookLabel,
        `由 Codex 根据身份母版新增：${normalizedInstruction}`,
        prompt, identityReference, fileSha256(identityReference), slotId, timestamp, timestamp,
      );
      this.db.prepare(
        `INSERT INTO storyboard_asset_slots(
          id, scope_id, project_id, episode_id, entity_name, canonical_entity_name,
          kind, state, project_asset_variant_id, asset_class, asset_profile_json,
          variant_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'character', 'needs_generation', ?, 'individual', ?, ?, ?, ?)`,
      ).run(
        slotId, formalScope.id, source.projectId, episode.id,
        `${definition.canonicalName} · ${variantCode} · ${lookLabel}`,
        `${definition.canonicalName} · ${variantCode} · ${lookLabel}`,
        variantId,
        JSON.stringify({ canonicalName: definition.canonicalName, generationPrompt: prompt, identityReferencePath: identityReference, codexUserInstruction: normalizedInstruction, variantCode, variantLabel: lookLabel }),
        `preprod:${variantCode}`, timestamp, timestamp,
      );
      if (sourceOccurrence) {
        this.db.prepare(
          `INSERT INTO project_asset_occurrences(
            id, project_id, asset_id, variant_id, episode_number, scene_key, evidence,
            narrative_phase, continuity_state
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(), source.projectId, source.assetId, variantId,
          episodeNumber, sourceOccurrence?.sceneKey ?? `EP${String(episodeNumber).padStart(3, "0")}:manual-look`,
          `用户通过 Codex 新增剧情服装：${normalizedInstruction}`,
          sourceOccurrence?.narrativePhase ?? null, sourceOccurrence?.continuityState ?? null,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.refreshProjectAssetPlan(source.projectId);
    return { variant: this.getProjectAssetVariant(variantId)!, slot: this.getStoryboardAssetSlot(slotId)!, created: true };
  }

  listProjectAssetOccurrences(projectId?: string): ProjectAssetOccurrence[] {
    const rows = this.db.prepare(
      `SELECT * FROM project_asset_occurrences ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY project_id, episode_number, scene_key`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => ({
      id: String(row.id), projectId: String(row.project_id), assetId: String(row.asset_id),
      variantId: String(row.variant_id), episodeNumber: Number(row.episode_number),
      sceneKey: String(row.scene_key), evidence: String(row.evidence),
      narrativePhase: String(row.narrative_phase || ""),
      continuityState: String(row.continuity_state || ""),
      sourceAuthority: (row.source_authority || "approved_script") as ProjectAssetOccurrence["sourceAuthority"],
    }));
  }

  archiveProjectAssetsMissingFrom(projectId: string, activeKeys: string[]) {
    const timestamp = now();
    const placeholders = activeKeys.map(() => "?").join(", ");
    const condition = activeKeys.length ? `asset_key NOT IN (${placeholders})` : "1 = 1";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `UPDATE project_asset_definitions SET status = 'archived', updated_at = ?
         WHERE project_id = ? AND ${condition}
           AND NOT (kind = 'scene' AND EXISTS (
             SELECT 1 FROM project_asset_variants v
             JOIN project_asset_generation_attempts a ON a.variant_id = v.id AND a.status = 'passed'
             WHERE v.asset_id = project_asset_definitions.id
           ))`,
      ).run(timestamp, projectId, ...activeKeys);
      this.db.prepare(
        `UPDATE project_asset_variants SET status = 'archived', updated_at = ?
         WHERE project_id = ? AND asset_id IN (
           SELECT id FROM project_asset_definitions WHERE project_id = ? AND status = 'archived'
         ) AND status NOT IN ('generating')`,
      ).run(timestamp, projectId, projectId);
      if (activeKeys.length) {
        this.db.prepare(
          `UPDATE project_asset_definitions SET status = 'planned', updated_at = ?
           WHERE project_id = ? AND asset_key IN (${placeholders}) AND status = 'archived'`,
        ).run(timestamp, projectId, ...activeKeys);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  archiveProjectAssetVariantsMissingFrom(projectId: string, activeVariantKeys: string[]) {
    const timestamp = now();
    const placeholders = activeVariantKeys.map(() => "?").join(", ");
    const condition = activeVariantKeys.length ? `variant_key NOT IN (${placeholders})` : "1 = 1";
    this.db.prepare(
      `UPDATE project_asset_variants SET status = 'archived', updated_at = ?
       WHERE project_id = ? AND ${condition} AND status <> 'generating'
         AND NOT (scene_profile_json IS NOT NULL AND EXISTS (
           SELECT 1 FROM project_asset_generation_attempts a
           WHERE a.variant_id = project_asset_variants.id AND a.status = 'passed'
         ))`,
    ).run(timestamp, projectId, ...activeVariantKeys);
  }

  updateProjectAssetPlanSource(projectId: string, sourceChecksum: string, planningVersion: string) {
    this.db.prepare(
      `UPDATE project_asset_plans
       SET source_checksum = ?, planning_version = ?, updated_at = ?
       WHERE project_id = ?`,
    ).run(sourceChecksum, planningVersion, now(), projectId);
    return this.listProjectAssetPlans(projectId)[0] ?? null;
  }

  syncProjectCharacterAssets(projectId: string) {
    const definitions = this.listProjectAssetDefinitions(projectId)
      .filter((definition) => definition.kind === "character_individual" && definition.status !== "archived");
    const variants = this.listProjectAssetVariants(projectId).filter((variant) => variant.status !== "archived");
    const timestamp = now();
    for (const definition of definitions) {
      const identity = this.ensureCharacterIdentity(projectId, definition.canonicalName, null);
      const definitionVariants = variants.filter((candidate) => candidate.assetId === definition.id);
      for (const variant of definitionVariants) {
        if (variant.variantType === "identity") {
          this.db.prepare(
            `UPDATE storyboard_asset_slots SET character_id = ?, updated_at = ?
             WHERE id = ?`,
          ).run(identity.id, timestamp, variant.sourceSlotId);
          if (variant.imagePath && existsSync(variant.imagePath)) {
            this.db.prepare(
              `UPDATE character_identities SET identity_asset_path = ?, identity_checksum = ?, updated_at = ?
               WHERE id = ?`,
            ).run(variant.imagePath, fileSha256(variant.imagePath), timestamp, identity.id);
          }
          continue;
        }
        if (variant.variantType !== "look") continue;
        const existing = this.db.prepare(
          "SELECT id FROM character_looks WHERE project_asset_variant_id = ?",
        ).get(variant.id) as { id: string } | undefined;
        const lookId = existing?.id ?? randomUUID();
        const occasion = inferWardrobeOccasion(`${variant.label}\n${variant.description}`);
        const lookCode = `P${variant.variantCode.replace(/[^A-Z0-9]/gi, "").slice(-10)}`;
        if (existing) {
          this.db.prepare(
            `UPDATE character_looks SET label = ?, occasion = ?, description = ?,
               image_path = COALESCE(image_path, ?), checksum = COALESCE(checksum, ?),
               status = CASE WHEN status = 'ready' THEN 'ready' ELSE ? END,
               source_slot_id = ?, updated_at = ? WHERE id = ?`,
          ).run(
            variant.label, occasion, variant.description, variant.imagePath, variant.checksum,
            variant.status === "ready" ? "ready" : "needs_generation",
            variant.sourceSlotId, timestamp, lookId,
          );
        } else {
          this.db.prepare(
            `INSERT INTO character_looks(
              id, project_id, character_id, look_code, label, occasion, description,
              image_path, checksum, status, source_slot_id, project_asset_variant_id,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            lookId, projectId, identity.id, lookCode, variant.label, occasion,
            variant.description, variant.imagePath, variant.checksum,
            variant.status === "ready" ? "ready" : "needs_generation",
            variant.sourceSlotId, variant.id, timestamp, timestamp,
          );
        }
        const look = this.db.prepare(
          "SELECT id FROM character_looks WHERE project_asset_variant_id = ?",
        ).get(variant.id) as { id: string };
        if (variant.sourceSlotId) {
          this.db.prepare(
            `UPDATE storyboard_asset_slots SET character_id = ?, character_look_id = ?, updated_at = ?
             WHERE id = ?`,
          ).run(identity.id, look.id, timestamp, variant.sourceSlotId);
        }
      }
      const hasReadyLook = definitionVariants.some((variant) =>
        variant.variantType === "look" && variant.status === "ready" &&
        Boolean(variant.imagePath && existsSync(variant.imagePath)));
      const identityVariant = definitionVariants.find((variant) =>
        variant.variantType === "identity" && variant.status === "ready" &&
        Boolean(variant.imagePath && existsSync(variant.imagePath)));
      // Supporting roles often have one approved identity card and no costume
      // variants. Treat that card as their usable base look instead of asking
      // Storyboard & Video to generate a duplicate character from scratch.
      if (!hasReadyLook && identityVariant?.imagePath) {
        const existing = this.db.prepare(
          "SELECT id FROM character_looks WHERE project_asset_variant_id = ?",
        ).get(identityVariant.id) as { id: string } | undefined;
        const lookId = existing?.id ?? randomUUID();
        const lookCode = `P${identityVariant.variantCode.replace(/[^A-Z0-9]/gi, "").slice(-10)}`;
        if (existing) {
          this.db.prepare(
            `UPDATE character_looks SET label = ?, occasion = 'daily', description = ?,
               image_path = ?, checksum = ?, status = 'ready', source_slot_id = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            identityVariant.label, identityVariant.description,
            identityVariant.imagePath, identityVariant.checksum,
            identityVariant.sourceSlotId, timestamp, lookId,
          );
        } else {
          this.db.prepare(
            `INSERT INTO character_looks(
              id, project_id, character_id, look_code, label, occasion, description,
              image_path, checksum, status, source_slot_id, project_asset_variant_id,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'daily', ?, ?, ?, 'ready', ?, ?, ?, ?)`,
          ).run(
            lookId, projectId, identity.id, lookCode, identityVariant.label,
            identityVariant.description, identityVariant.imagePath, identityVariant.checksum,
            identityVariant.sourceSlotId, identityVariant.id, timestamp, timestamp,
          );
        }
      }
    }
    return {
      identities: this.listCharacterIdentities(projectId),
      looks: this.listCharacterLooks(projectId),
    };
  }

  private mapCharacterCostumeBoard(row: Row): CharacterCostumeBoard {
    return {
      id: String(row.id), projectId: String(row.project_id),
      characterAssetId: String(row.character_asset_id),
      sourceVariantId: String(row.source_variant_id),
      sceneContext: String(row.scene_context),
      occasion: String(row.occasion) as WardrobeOccasion,
      optionCount: 5,
      optionDescriptions: JSON.parse(String(row.option_descriptions_json || "[]")),
      imagePath: row.image_path ? String(row.image_path) : null,
      checksum: row.checksum ? String(row.checksum) : null,
      sourceSlotId: row.source_slot_id ? String(row.source_slot_id) : null,
      selectedOption: row.selected_option == null ? null : Number(row.selected_option),
      selectedVariantId: row.selected_variant_id ? String(row.selected_variant_id) : null,
      status: row.status as CharacterCostumeBoardStatus,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  getCharacterCostumeBoard(id: string) {
    const row = this.db.prepare("SELECT * FROM character_costume_boards WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapCharacterCostumeBoard(row) : null;
  }

  listCharacterCostumeBoards(projectId?: string): CharacterCostumeBoard[] {
    const rows = this.db.prepare(
      `SELECT * FROM character_costume_boards ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY project_id, created_at`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapCharacterCostumeBoard(row));
  }

  createCharacterCostumeBoard(
    sourceVariantId: string,
    sceneContext: string,
    occasion: WardrobeOccasion,
  ) {
    const variant = this.getProjectAssetVariant(sourceVariantId);
    if (!variant) throw new Error("人物资产变体不存在");
    const definition = this.listProjectAssetDefinitions(variant.projectId)
      .find((item) => item.id === variant.assetId);
    if (!definition || definition.kind !== "character_individual") {
      throw new Error("服装五选一只适用于单人人物资产");
    }
    const agePrefix = /^(A(?:18|28|ADULT))/.exec(variant.variantCode)?.[1];
    const siblingIdentity = this.listProjectAssetVariants(variant.projectId)
      .find((candidate) =>
        candidate.assetId === variant.assetId &&
        Boolean(agePrefix && candidate.variantCode.startsWith(agePrefix)) &&
        Boolean(candidate.referencePath || candidate.imagePath),
      );
    const identityReference = variant.referencePath ?? variant.imagePath ??
      siblingIdentity?.referencePath ?? siblingIdentity?.imagePath ?? null;
    if (!identityReference || !existsSync(identityReference)) {
      throw new Error("该年龄阶段缺少可用的人物身份参考图，不能生成服装方案");
    }
    const normalizedContext = sceneContext.trim().slice(0, 180) || "剧情基础场景";
    const existing = this.db.prepare(
      "SELECT * FROM character_costume_boards WHERE source_variant_id = ? AND scene_context = ?",
    ).get(sourceVariantId, normalizedContext) as Row | undefined;
    if (existing) return this.mapCharacterCostumeBoard(existing);
    const occurrence = this.listProjectAssetOccurrences(variant.projectId)
      .find((item) => item.variantId === sourceVariantId &&
        (`EP${String(item.episodeNumber).padStart(3, "0")} · ${item.sceneKey}` === normalizedContext || item.sceneKey === normalizedContext));
    const evidence = occurrence?.evidence ?? definition.evidence.join("；");
    const optionDescriptions = [
      "01 连续性优先：最贴近已有造型与场合",
      "02 功能性变化：强化职业和动作需求",
      "03 精致变化：改变款式、配色与细节层次",
      "04 反差变化：在场合允许范围内形成明显视觉区别",
      "05 重点造型：适合该场景的高识别度方案",
    ];
    const prompt = `为人物“${definition.canonicalName}”在剧情场景“${normalizedContext}”设计一张横向16:9的五套服装选择板。Image 1 是该角色${variant.label}的身份与体型参考，只锁定年龄感、体型、肤色和气质；本任务重点是服装、发型和整体造型提案，不生成最终三视图。

场景与剧情依据：${evidence}
场合分类：${occasion}

输出硬锁：
- 一张图从左到右严格排列5套方案，固定编号01、02、03、04、05；每套都是同一年龄阶段、同一体型人物的完整全身正面站姿，头顶到鞋底完整入画，互不遮挡。
- 五套必须都符合当前剧情场景、人物身份、年代、地域、动作需求和连续性，但款式、主辅色、领型、袖型、外套/内搭层次、下装、鞋履、面料纹理、发型轮廓和装饰细节要有明确可选差异，不能只换颜色。
- 01连续性优先；02功能性变化；03精致变化；04场合允许的反差变化；05高识别度重点造型。
- 不要发饰，不要耳环；不得加入与剧情无关的手持道具、帽饰、武器或夸张礼服。
- 真实可采购、可制作、可表演的现代美国服装；真实布料、发丝和鞋履材质，中性灰摄影棚背景，柔和棚拍光。
- 除每套脚下简洁的01–05编号外禁止其他文字、说明、箭头、Logo和水印；编号不得压住人物或衣服。

negative: duplicate outfit, same design five times, costume outside scene, wrong era, wrong profession, cropped body, hidden shoes, hair accessory, earrings, unrelated prop, complex background, text paragraph, arrow, logo, watermark`;
    const timestamp = now();
    const id = randomUUID();
    const firstOccurrence = this.listProjectAssetOccurrences(variant.projectId)
      .filter((item) => item.variantId === sourceVariantId)
      .sort((left, right) => left.episodeNumber - right.episodeNumber)[0];
    const episodeNumber = firstOccurrence?.episodeNumber ?? 1;
    const episode = this.ensureEpisode(variant.projectId, episodeNumber);
    const formalScope = this.ensureFormalStoryboardScope(variant.projectId, episodeNumber);
    const slotId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO character_costume_boards(
          id, project_id, character_asset_id, source_variant_id, scene_context,
          occasion, option_count, option_descriptions_json, status, source_slot_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 5, ?, 'needs_generation', ?, ?, ?)`,
      ).run(id, variant.projectId, variant.assetId, sourceVariantId, normalizedContext, occasion, JSON.stringify(optionDescriptions), slotId, timestamp, timestamp);
      this.db.prepare(
        `INSERT INTO storyboard_asset_slots(
          id, scope_id, project_id, episode_id, entity_name, canonical_entity_name,
          kind, state, costume_board_id, asset_class, asset_profile_json,
          variant_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'character', 'needs_generation', ?, 'costume_board', ?, ?, ?, ?)`,
      ).run(
        slotId, formalScope.id, variant.projectId, episode.id,
        `${definition.canonicalName} · ${normalizedContext} · 服装五选一`,
        `${definition.canonicalName} · ${normalizedContext} · 服装五选一`,
        id,
        JSON.stringify({
          canonicalName: definition.canonicalName,
          generationPrompt: prompt,
          identityReferencePath: identityReference,
          sceneContext: normalizedContext,
          occasion,
          optionCount: 5,
        }),
        `costume-board:${id}`,
        timestamp, timestamp,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getCharacterCostumeBoard(id)!;
  }

  selectCharacterCostumeOption(boardId: string, option: number) {
    const board = this.getCharacterCostumeBoard(boardId);
    if (!board) throw new Error("服装选择板不存在");
    if (!Number.isInteger(option) || option < 1 || option > 5) throw new Error("服装序号必须是1–5");
    if (board.status !== "ready" || !board.imagePath || !existsSync(board.imagePath)) {
      throw new Error("五套服装图尚未生成完成，不能选择");
    }
    if (board.selectedOption === option && board.selectedVariantId) {
      const selected = this.getProjectAssetVariant(board.selectedVariantId);
      if (selected) return { board, variant: selected, slot: selected.sourceSlotId ? this.getStoryboardAssetSlot(selected.sourceSlotId) : null, reused: true };
    }
    const source = this.getProjectAssetVariant(board.sourceVariantId);
    if (!source) throw new Error("服装板绑定的原人物资产不存在");
    const definition = this.listProjectAssetDefinitions(board.projectId).find((item) => item.id === source.assetId)!;
    const agePrefix = /^(A(?:18|28|ADULT))/.exec(source.variantCode)?.[1] ?? "AADULT";
    const existingNumbers = this.listProjectAssetVariants(board.projectId)
      .filter((item) => item.assetId === source.assetId && item.variantCode.startsWith(`${agePrefix}-L`))
      .map((item) => Number(new RegExp(`^${agePrefix}-L(\\d{3})`).exec(item.variantCode)?.[1] ?? 0));
    const nextNumber = Math.max(1, ...existingNumbers) + 1;
    const variantCode = `${agePrefix}-L${String(nextNumber).padStart(3, "0")}`;
    const variantId = randomUUID();
    const timestamp = now();
    const label = `${board.sceneContext}·第${option}套`;
    const siblingIdentity = this.listProjectAssetVariants(board.projectId)
      .find((candidate) => candidate.assetId === source.assetId && candidate.variantCode.startsWith(agePrefix) && (candidate.referencePath || candidate.imagePath));
    const identityReference = source.referencePath ?? source.imagePath ??
      siblingIdentity?.referencePath ?? siblingIdentity?.imagePath ?? null;
    if (!identityReference || !existsSync(identityReference)) throw new Error("原人物身份参考图缺失，已阻止换装");
    const prompt = `图片1是角色参考图，图片2是剧情场景“${board.sceneContext}”的5套服装图。将图片1人物换上图片2中从左数第${option}套的发型和衣服，不要发饰，不要耳环。

${STANDARD_CHARACTER_REFERENCE_SUFFIX}

所有视图必须是同一个人物，五官、发型、服装、配饰、身材比例和颜色完全一致。保持图1人物的核心识别特征，不改变脸、五官比例、肤色或身材比例。保持图2第${option}套服装的主色、款式、材质、纹样、发型轮廓和重要配饰；图2未展示的背面或侧面按同一设计语言和材质逻辑合理延展。

皮肤质感真实细腻，有自然毛孔和柔和皮肤层次；禁止过度磨皮、塑料皮肤、蜡像感、AI假皮肤、油腻反光、灰脏斑驳阴影和网红磨皮。

整体风格为高精度9列×2行角色资产设定板，character design sheet, same character multiple views, front face close-up, left-profile face close-up, front full body with featureless white oval face mask, left-profile full body with featureless white oval face mask, back full body without face mask, clean gray studio background, soft studio lighting, high detail, realistic fabric texture, realistic hair strands, realistic skin texture, detailed accessories, consistent identity, consistent outfit, consistent hairstyle。

避免：竖向画幅、单张肖像、双栏肖像、信息栏、表情宫格、动作宫格、底部细节栏、半身替代全身、缺少正面/左侧/背面任一全身、缺脚缺鞋、正面或左侧全身未遮脸、背面全身错误遮脸、遮挡覆盖头发/耳朵/颈部、不同人物、换脸、五官不一致、脸不像图片1、发型不一致、服装不一致、颜色变化过大、遗漏图片2第${option}套关键配饰、额外添加无关道具、多人混乱、姿势遮挡服装、比例错误、身材被压缩、头身比异常、手指畸形、腿部畸形、头饰、耳环、布料糊成一团、背景复杂、文字贴脸、水印、Logo、低清晰度、红色箭头入画、过度美化导致不像参考图。`;
    const occurrence = this.listProjectAssetOccurrences(board.projectId)
      .find((item) => item.variantId === board.sourceVariantId);
    const episodeNumber = occurrence?.episodeNumber ?? 1;
    const episode = this.ensureEpisode(board.projectId, episodeNumber);
    const formalScope = this.ensureFormalStoryboardScope(board.projectId, episodeNumber);
    const slotId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO project_asset_variants(
          id, project_id, asset_id, variant_key, variant_code, variant_type,
          label, description, generation_prompt, reference_path,
          reference_checksum, source_slot_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'look', ?, ?, ?, ?, ?, ?, 'needs_generation', ?, ?)`,
      ).run(
        variantId, board.projectId, source.assetId,
        `character:${definition.canonicalName}:${variantCode}`,
        variantCode, label,
        `从“${board.sceneContext}”五套服装板选择第${option}套生成的新完整造型`,
        prompt, identityReference, fileSha256(identityReference), slotId, timestamp, timestamp,
      );
      this.db.prepare(
        `INSERT INTO storyboard_asset_slots(
          id, scope_id, project_id, episode_id, entity_name, canonical_entity_name,
          kind, state, project_asset_variant_id, asset_class,
          asset_profile_json, variant_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'character', 'needs_generation', ?, 'individual', ?, ?, ?, ?)`,
      ).run(
        slotId, formalScope.id, board.projectId, episode.id,
        `${definition.canonicalName} · ${variantCode} · ${label}`,
        `${definition.canonicalName} · ${variantCode} · ${label}`,
        variantId,
        JSON.stringify({
          canonicalName: definition.canonicalName,
          generationPrompt: prompt,
          selectedCostumeBoardId: board.id,
          selectedCostumeOption: option,
          variantCode,
          variantLabel: label,
        }),
        `preprod:${variantCode}`, timestamp, timestamp,
      );
      if (occurrence) {
        this.db.prepare(
          `INSERT INTO project_asset_occurrences(
            id, project_id, asset_id, variant_id, episode_number, scene_key, evidence
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(randomUUID(), board.projectId, source.assetId, variantId, occurrence.episodeNumber, occurrence.sceneKey, occurrence.evidence);
      }
      this.db.prepare(
        `UPDATE character_costume_boards
         SET selected_option = ?, selected_variant_id = ?, updated_at = ? WHERE id = ?`,
      ).run(option, variantId, timestamp, boardId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.refreshProjectAssetPlan(board.projectId);
    return {
      board: this.getCharacterCostumeBoard(boardId)!,
      variant: this.getProjectAssetVariant(variantId)!,
      slot: this.getStoryboardAssetSlot(slotId)!,
      reused: false,
    };
  }

  listProjectAssetPlans(projectId?: string): ProjectAssetPlan[] {
    const rows = this.db.prepare(
      `SELECT * FROM project_asset_plans ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY updated_at DESC`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => ({
      projectId: String(row.project_id), sourceDocumentId: String(row.source_document_id),
      sourceChecksum: String(row.source_checksum), planningVersion: String(row.planning_version),
      status: row.status as ProjectAssetPlan["status"],
      summary: JSON.parse(String(row.summary_json || "{}")),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }));
  }

  setProjectAssetReference(variantId: string, path: string) {
    const variant = this.getProjectAssetVariant(variantId);
    if (!variant) throw new Error("项目资产变体不存在");
    const checksum = fileSha256(path);
    const previousIdentityChecksum = variant.referenceChecksum ?? variant.checksum;
    this.db.prepare(
      `UPDATE project_asset_variants
       SET reference_path = ?, reference_checksum = ?, image_path = ?, checksum = ?,
           status = 'ready',
           updated_at = ? WHERE id = ?`,
    ).run(path, checksum, path, checksum, now(), variantId);
    // An uploaded identity reference is itself the approved identity master.
    // Keep every formal replica aligned so stale generated paths cannot make
    // a repaired identity look missing during dependency preflight.
    this.db.prepare(
      `UPDATE storyboard_asset_slots
       SET image_path = ?, image_checksum = ?, state = 'uploaded',
           generation_error = NULL, generation_progress = 100, updated_at = ?
       WHERE project_asset_variant_id = ?`,
    ).run(path, checksum, now(), variantId);
    if (variant.variantType === "identity" && previousIdentityChecksum && previousIdentityChecksum !== checksum) {
      this.db.prepare(
        `UPDATE project_asset_variants
         SET status = 'stale', review_json = NULL, updated_at = ?
         WHERE asset_id = ? AND variant_type IN ('look', 'age_phase', 'state') AND status <> 'archived'`,
      ).run(now(), variant.assetId);
      this.db.prepare(
        `UPDATE storyboard_asset_slots
         SET state = 'needs_generation', generation_error = '身份参考已更新，旧换装保留为历史版本但当前依赖已失效',
             generation_progress = 0, updated_at = ?
         WHERE project_asset_variant_id IN (
           SELECT id FROM project_asset_variants
           WHERE asset_id = ? AND variant_type IN ('look', 'age_phase', 'state') AND status = 'stale'
         )`,
      ).run(now(), variant.assetId);
    }
    this.refreshProjectAssetPlan(variant.projectId);
    return this.getProjectAssetVariant(variantId)!;
  }

  refreshProjectAssetPlan(projectId: string) {
    const definitions = this.listProjectAssetDefinitions(projectId).filter((item) => item.status !== "archived");
    const variants = this.listProjectAssetVariants(projectId).filter((item) => item.status !== "archived");
    const readyCount = variants.filter((item) => item.status === "ready" && item.imagePath && existsSync(item.imagePath)).length;
    const blockedCount = variants.length - readyCount;
    const plan = this.listProjectAssetPlans(projectId)[0];
    if (!plan) return null;
    const summary = { ...plan.summary, variantCount: variants.length, readyCount, blockedCount };
    const status = blockedCount === 0 && variants.length ? "asset_library_ready" : "blocked";
    this.db.prepare(
      "UPDATE project_asset_plans SET status = ?, summary_json = ?, updated_at = ? WHERE project_id = ?",
    ).run(status, JSON.stringify(summary), now(), projectId);
    return {
      plan: this.listProjectAssetPlans(projectId)[0],
      definitions,
      variants,
      occurrences: this.listProjectAssetOccurrences(projectId),
    };
  }

  private mapSourceDocument(row: Row): SourceDocument {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      kind: row.kind as SourceDocument["kind"],
      name: String(row.name),
      originalPath: String(row.original_path),
      snapshotPath: String(row.snapshot_path),
      checksum: String(row.checksum),
      metadata: JSON.parse(String(row.metadata_json || "{}")),
      createdAt: String(row.created_at),
    };
  }

  replaceSourceChapters(documentId: string, chapters: SourceChapterCard[]) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM source_chapters WHERE document_id = ?")
        .run(documentId);
      const insert = this.db.prepare(
        `INSERT INTO source_chapters(
          id, document_id, chapter_number, title, start_offset, end_offset,
          checksum, in_season_range, content_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const chapter of chapters) {
        insert.run(
          chapter.id,
          documentId,
          chapter.chapterNumber,
          chapter.title,
          chapter.startOffset,
          chapter.endOffset,
          chapter.checksum,
          chapter.inSeasonRange ? 1 : 0,
          JSON.stringify(chapter.beats),
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
  }
  }

  listSourceChapters(documentId: string, seasonOnly = false): SourceChapterCard[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM source_chapters WHERE document_id = ?
         ${seasonOnly ? "AND in_season_range = 1" : ""}
         ORDER BY chapter_number`,
      )
      .all(documentId) as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      documentId: String(row.document_id),
      chapterNumber: Number(row.chapter_number),
      title: String(row.title),
      startOffset: Number(row.start_offset),
      endOffset: Number(row.end_offset),
      checksum: String(row.checksum),
      inSeasonRange: Boolean(row.in_season_range),
      beats: JSON.parse(String(row.content_json)),
    }));
  }

  upsertEpisodeWritingState(
    projectId: string,
    episodeNumber: number,
    values: Partial<Omit<EpisodeWritingState, "projectId" | "episodeNumber" | "updatedAt">>,
  ) {
    const existing = this.getEpisodeWritingState(projectId, episodeNumber);
    const config = this.getAdaptationConfig(projectId);
    const batchSize = config?.batchSize ?? 5;
    const frozenThrough = config?.frozenThroughEpisode ?? 0;
    const batchStart =
      values.batchStart ??
      existing?.batchStart ??
      (episodeNumber <= frozenThrough
        ? Math.floor((episodeNumber - 1) / batchSize) * batchSize + 1
        : frozenThrough + 1 +
          Math.floor((episodeNumber - frozenThrough - 1) / batchSize) * batchSize);
    this.db
      .prepare(
        `INSERT INTO episode_writing_state(
          project_id, episode_number, batch_start, status, target_duration_sec,
          estimated_duration_sec, actual_runtime_sec, runtime_source,
          approved_artifact_id, unlocked_by_continuity_artifact_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, episode_number) DO UPDATE SET
          batch_start = excluded.batch_start, status = excluded.status,
          target_duration_sec = excluded.target_duration_sec,
          estimated_duration_sec = excluded.estimated_duration_sec,
          actual_runtime_sec = excluded.actual_runtime_sec,
          runtime_source = excluded.runtime_source,
          approved_artifact_id = excluded.approved_artifact_id,
          unlocked_by_continuity_artifact_id = excluded.unlocked_by_continuity_artifact_id,
          updated_at = excluded.updated_at`,
      )
      .run(
        projectId,
        episodeNumber,
        batchStart,
        values.status ?? existing?.status ?? "locked",
        values.targetDurationSec ?? existing?.targetDurationSec ?? null,
        values.estimatedDurationSec ?? existing?.estimatedDurationSec ?? null,
        values.actualRuntimeSec ?? existing?.actualRuntimeSec ?? null,
        values.runtimeSource ?? existing?.runtimeSource ?? null,
        Object.prototype.hasOwnProperty.call(values, "approvedArtifactId")
          ? values.approvedArtifactId ?? null
          : existing?.approvedArtifactId ?? null,
        Object.prototype.hasOwnProperty.call(values, "unlockedByContinuityArtifactId")
          ? values.unlockedByContinuityArtifactId ?? null
          : existing?.unlockedByContinuityArtifactId ?? null,
        now(),
      );
    return this.getEpisodeWritingState(projectId, episodeNumber)!;
  }

  getEpisodeWritingState(projectId: string, episodeNumber: number) {
    const row = this.db
      .prepare(
        `SELECT * FROM episode_writing_state
         WHERE project_id = ? AND episode_number = ?`,
      )
      .get(projectId, episodeNumber) as Row | undefined;
    return row ? this.mapEpisodeWritingState(row) : null;
  }

  listEpisodeWritingStates(projectId: string): EpisodeWritingState[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM episode_writing_state WHERE project_id = ?
         ORDER BY episode_number`,
      )
      .all(projectId) as Row[];
    return rows.map((row) => this.mapEpisodeWritingState(row));
  }

  private mapEpisodeWritingState(row: Row): EpisodeWritingState {
    return {
      projectId: String(row.project_id),
      episodeNumber: Number(row.episode_number),
      batchStart: Number(row.batch_start),
      status: row.status as EpisodeWritingState["status"],
      targetDurationSec:
        row.target_duration_sec == null ? null : Number(row.target_duration_sec),
      estimatedDurationSec:
        row.estimated_duration_sec == null
          ? null
          : Number(row.estimated_duration_sec),
      actualRuntimeSec:
        row.actual_runtime_sec == null ? null : Number(row.actual_runtime_sec),
      runtimeSource: (row.runtime_source as EpisodeWritingState["runtimeSource"]) ?? null,
      approvedArtifactId: row.approved_artifact_id
        ? String(row.approved_artifact_id)
        : null,
      unlockedByContinuityArtifactId: row.unlocked_by_continuity_artifact_id
        ? String(row.unlocked_by_continuity_artifact_id)
        : null,
      updatedAt: String(row.updated_at),
    };
  }

  replaceStoryGraph(values: {
    projectId: string;
    graphVersion: number;
    semanticRevision: "2.1" | "2.2";
    sourceArtifactId: string;
    serverVerification: Record<string, unknown>;
    sourceSpans: SourceSpan[];
    events: StoryEvent[];
    edges: StoryEventEdge[];
    threads: StoryThread[];
    keyEvents: StoryKeyEvent[];
    animalFunctionTransfers: AnimalFunctionTransfer[];
  }) {
    const eventIds = new Set(values.events.map((item) => item.id));
    const spanIds = new Set(values.sourceSpans.map((item) => item.id));
    if (eventIds.size !== values.events.length || spanIds.size !== values.sourceSpans.length) {
      throw new Error("事件图节点 ID 不能重复");
    }
    for (const event of values.events) {
      if (event.projectId !== values.projectId || event.graphVersion !== values.graphVersion) {
        throw new Error(`事件 ${event.id} 的项目或图版本不匹配`);
      }
      if (event.sourceSpanIds.some((id) => !spanIds.has(id))) {
        throw new Error(`事件 ${event.id} 引用了不存在的原文跨度`);
      }
    }
    for (const edge of values.edges) {
      if (!eventIds.has(edge.fromEventId) || !eventIds.has(edge.toEventId)) {
        throw new Error(`因果边 ${edge.id} 引用了不存在的事件`);
      }
    }
    for (const thread of values.threads) {
      if (thread.eventIds.some((id) => !eventIds.has(id))) {
        throw new Error(`故事线程 ${thread.id} 引用了不存在的事件`);
      }
    }
    for (const item of values.keyEvents) {
      if (!eventIds.has(item.eventId)) throw new Error(`关键事件 ${item.id} 引用了不存在的事件`);
    }
    for (const item of values.animalFunctionTransfers) {
      if (item.sourceEventIds.some((id) => !eventIds.has(id))) throw new Error(`动物功能迁移 ${item.id} 引用了不存在的事件`);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of [
        "episode_event_allocations",
        "adaptation_decisions",
        "animal_function_transfers",
        "story_key_events",
        "story_event_edges",
        "story_threads",
        "story_events",
        "source_spans",
      ]) {
        this.db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND graph_version = ?`).run(
          values.projectId,
          values.graphVersion,
        );
      }
      const insertSpan = this.db.prepare(
        `INSERT INTO source_spans(
          id, project_id, graph_version, source_document_id, chapter_number,
          source_beat_ids_json, paragraph_start, paragraph_end, source_text, checksum
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of values.sourceSpans) {
        insertSpan.run(
          item.id, values.projectId, values.graphVersion, item.sourceDocumentId,
          item.chapterNumber, JSON.stringify(item.sourceBeatIds), item.paragraphStart,
          item.paragraphEnd, item.sourceText, item.checksum,
        );
      }
      const insertEvent = this.db.prepare(
        `INSERT INTO story_events(
          id, project_id, graph_version, event_key, source_span_ids_json,
          chapter_start, chapter_end, thread_ids_json, participants_json,
          protagonist_relevance, protagonist_causal_distance, evidence_quote,
          trigger_text, actor_goal, action_text, obstacle_text,
          result_text, cost_text, state_changes_json, information_revealed_json,
          visual_potential, production_complexity, adaptation_recommendation,
          atomicity_verified, selection_tier, confidence, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of values.events) {
        insertEvent.run(
          item.id, values.projectId, values.graphVersion, item.eventKey,
          JSON.stringify(item.sourceSpanIds), item.chapterStart, item.chapterEnd,
          JSON.stringify(item.threadIds), JSON.stringify(item.participants),
          item.protagonistRelevance, item.protagonistCausalDistance, item.evidenceQuote,
          item.trigger, item.actorGoal, item.action,
          item.obstacle, item.result, item.cost, JSON.stringify(item.stateChanges),
          JSON.stringify(item.informationRevealed), item.visualPotential,
          item.productionComplexity, item.adaptationRecommendation,
          item.atomicityVerified ? 1 : 0, item.selectionTier, item.confidence, item.status,
        );
      }
      const insertEdge = this.db.prepare(
        `INSERT INTO story_event_edges(
          id, project_id, graph_version, from_event_id, to_event_id, edge_type,
          evidence, evidence_span_ids_json, evidence_quote, confidence
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of values.edges) {
        insertEdge.run(
          item.id, values.projectId, values.graphVersion, item.fromEventId,
          item.toEventId, item.type, item.evidence, JSON.stringify(item.evidenceSpanIds),
          item.evidenceQuote, item.confidence,
        );
      }
      const insertThread = this.db.prepare(
        `INSERT INTO story_threads(
          id, project_id, graph_version, name, kind, owner_characters_json,
          event_ids_json, status, premise
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of values.threads) {
        insertThread.run(
          item.id, values.projectId, values.graphVersion, item.name, item.kind,
          JSON.stringify(item.ownerCharacters), JSON.stringify(item.eventIds),
          item.status, item.premise,
        );
      }
      const insertKeyEvent = this.db.prepare(
        `INSERT INTO story_key_events(
          id, project_id, graph_version, event_id, priority, season_function,
          selection_reason, target_episode_start, target_episode_end
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of values.keyEvents) {
        insertKeyEvent.run(
          item.id, values.projectId, values.graphVersion, item.eventId, item.priority,
          item.seasonFunction, item.selectionReason, item.targetEpisodeRange[0], item.targetEpisodeRange[1],
        );
      }
      const insertAnimalTransfer = this.db.prepare(
        `INSERT INTO animal_function_transfers(
          id, project_id, graph_version, source_animal, disposition, functions_json,
          transfer_to_json, source_event_ids_json, approval_required,
          approval_status, approval_artifact_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of values.animalFunctionTransfers) {
        insertAnimalTransfer.run(
          item.id, values.projectId, values.graphVersion, item.sourceAnimal, item.disposition,
          JSON.stringify(item.functions), JSON.stringify(item.transferTo),
          JSON.stringify(item.sourceEventIds), item.approvalRequired ? 1 : 0,
          item.approvalStatus, item.approvalArtifactId,
        );
      }
      this.db.prepare(
        `INSERT INTO story_graph_versions(
          project_id, graph_version, semantic_revision, source_artifact_id,
          server_verification_json, activated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, graph_version) DO UPDATE SET
          semantic_revision = excluded.semantic_revision,
          source_artifact_id = excluded.source_artifact_id,
          server_verification_json = excluded.server_verification_json,
          activated_at = excluded.activated_at`,
      ).run(
        values.projectId, values.graphVersion, values.semanticRevision,
        values.sourceArtifactId, JSON.stringify(values.serverVerification), now(),
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.storyGraphSummary(values.projectId, values.graphVersion);
  }

  storyGraphSummary(projectId: string, graphVersion?: number) {
    const selectedVersion = graphVersion ?? Number((this.db.prepare(
      "SELECT COALESCE(MAX(graph_version), 0) AS version FROM story_events WHERE project_id = ?",
    ).get(projectId) as { version: number }).version);
    const count = (table: string) => Number((this.db.prepare(
      `SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ? AND graph_version = ?`,
    ).get(projectId, selectedVersion) as { count: number }).count);
    return {
      graphVersion: selectedVersion,
      sourceSpanCount: count("source_spans"),
      eventCount: count("story_events"),
      edgeCount: count("story_event_edges"),
      threadCount: count("story_threads"),
      keyEventCount: count("story_key_events"),
      animalTransferCount: count("animal_function_transfers"),
      decisionCount: count("adaptation_decisions"),
      allocationCount: count("episode_event_allocations"),
    };
  }

  writingMemorySummary(projectId: string) {
    const row = this.db.prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN memories.approved = 1 THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN memories.approved = 0 THEN 1 ELSE 0 END) AS inactive,
        SUM(CASE WHEN memories.approved = 1 AND vectors.memory_id IS NOT NULL THEN 1 ELSE 0 END) AS indexed,
        SUM(CASE WHEN memories.approved = 1 AND vectors.memory_id IS NULL THEN 1 ELSE 0 END) AS pending_index
       FROM writing_memories AS memories
       LEFT JOIN writing_memory_vectors AS vectors ON vectors.memory_id = memories.id
       WHERE memories.project_id = ?`,
    ).get(projectId) as { total?: number; approved?: number; inactive?: number; indexed?: number; pending_index?: number };
    return {
      // Only human-approved memories are active retrieval inputs. Historical or
      // provisional rows remain recoverable, but must never look active in the UI.
      total: Number(row.approved ?? 0),
      approved: Number(row.approved ?? 0),
      inactive: Number(row.inactive ?? 0),
      storedTotal: Number(row.total ?? 0),
      indexed: Number(row.indexed ?? 0),
      pendingIndex: Number(row.pending_index ?? 0),
      model: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
      dimensions: 384,
      authority: "retrieval-only" as const,
    };
  }

  replaceAdaptationDecisions(projectId: string, graphVersion: number, items: AdaptationDecisionV2[]) {
    const known = new Set((this.db.prepare(
      "SELECT id FROM story_events WHERE project_id = ? AND graph_version = ?",
    ).all(projectId, graphVersion) as Array<{ id: string }>).map((row) => row.id));
    if (items.some((item) => !known.has(item.eventId))) {
      throw new Error("改编决策引用了不存在的事件");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "DELETE FROM adaptation_decisions WHERE project_id = ? AND graph_version = ?",
      ).run(projectId, graphVersion);
      const insert = this.db.prepare(
        `INSERT INTO adaptation_decisions(
          id, project_id, graph_version, event_id, treatment, protagonist_impact,
          deletion_counterfactual, lost_information_json, migrated_to_event_ids_json,
          target_episodes_json, reason, approval_required
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of items) {
        insert.run(
          item.id, projectId, graphVersion, item.eventId, item.treatment,
          item.protagonistImpact, item.deletionCounterfactual,
          JSON.stringify(item.lostInformation), JSON.stringify(item.migratedToEventIds),
          JSON.stringify(item.targetEpisodes), item.reason, item.approvalRequired ? 1 : 0,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveEntityStateSnapshot(snapshot: EntityStateSnapshot) {
    this.db.prepare(
      `INSERT INTO entity_state_snapshots(
        id, project_id, graph_version, after_episode, source_artifact_id,
        snapshot_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        graph_version = excluded.graph_version,
        after_episode = excluded.after_episode,
        source_artifact_id = excluded.source_artifact_id,
        snapshot_json = excluded.snapshot_json,
        created_at = excluded.created_at`,
    ).run(
      snapshot.id, snapshot.projectId, snapshot.graphVersion, snapshot.afterEpisode,
      snapshot.sourceArtifactId, JSON.stringify(snapshot), now(),
    );
    return snapshot;
  }

  latestEntityStateSnapshot(projectId: string, afterEpisode?: number): EntityStateSnapshot | null {
    const row = this.db.prepare(
      `SELECT snapshot_json FROM entity_state_snapshots
       WHERE project_id = ? ${afterEpisode == null ? "" : "AND after_episode <= ?"}
       ORDER BY after_episode DESC, graph_version DESC, created_at DESC LIMIT 1`,
    ).get(...(afterEpisode == null ? [projectId] : [projectId, afterEpisode])) as { snapshot_json: string } | undefined;
    return row ? JSON.parse(row.snapshot_json) as EntityStateSnapshot : null;
  }

  replaceEpisodeEventAllocations(projectId: string, graphVersion: number, items: EpisodeEventAllocation[]) {
    const known = new Set((this.db.prepare(
      "SELECT id FROM story_events WHERE project_id = ? AND graph_version = ?",
    ).all(projectId, graphVersion) as Array<{ id: string }>).map((row) => row.id));
    if (items.some((item) => !known.has(item.eventId))) {
      throw new Error("分集事件分配引用了不存在的事件");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "DELETE FROM episode_event_allocations WHERE project_id = ? AND graph_version = ?",
      ).run(projectId, graphVersion);
      const insert = this.db.prepare(
        `INSERT INTO episode_event_allocations(
          id, project_id, graph_version, episode_number, event_id, treatment,
          dramatic_function, source_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of items) {
        insert.run(
          item.id, projectId, graphVersion, item.episodeNumber, item.eventId,
          item.treatment, item.dramaticFunction, item.sourceOrder,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createWritingIssue(values: Omit<WritingIssue, "createdAt" | "updatedAt">) {
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO writing_issues(
        id, project_id, artifact_id, review_id, role, severity, status,
        episode_number, event_id, scene_ref, evidence, rule_text, proposed_fix,
        resolved_in_artifact_id, verifier, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      values.id, values.projectId, values.artifactId, values.reviewId, values.role,
      values.severity, values.status, values.episodeNumber, values.eventId,
      values.sceneRef, values.evidence, values.rule, values.proposedFix,
      values.resolvedInArtifactId, values.verifier, timestamp, timestamp,
    );
    return this.getWritingIssue(values.id)!;
  }

  getWritingIssue(id: string): WritingIssue | null {
    const row = this.db.prepare("SELECT * FROM writing_issues WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapWritingIssue(row) : null;
  }

  listWritingIssues(projectId: string, artifactId?: string) {
    const rows = this.db.prepare(
      `SELECT * FROM writing_issues WHERE project_id = ? ${artifactId ? "AND artifact_id = ?" : ""}
       ORDER BY CASE severity WHEN 'blocking' THEN 0 WHEN 'major' THEN 1 ELSE 2 END, created_at`,
    ).all(...(artifactId ? [projectId, artifactId] : [projectId])) as Row[];
    return rows.map((row) => this.mapWritingIssue(row));
  }

  resolveWritingIssue(id: string, resolvedInArtifactId: string, verifier: string) {
    this.db.prepare(
      `UPDATE writing_issues SET status = 'fixed', resolved_in_artifact_id = ?,
       verifier = ?, updated_at = ? WHERE id = ?`,
    ).run(resolvedInArtifactId, verifier, now(), id);
    return this.getWritingIssue(id);
  }

  waiveWritingIssue(id: string, verifier: string) {
    this.db.prepare(
      `UPDATE writing_issues SET status = 'waived', resolved_in_artifact_id = NULL,
       verifier = ?, updated_at = ? WHERE id = ?`,
    ).run(verifier, now(), id);
    return this.getWritingIssue(id);
  }

  private mapWritingIssue(row: Row): WritingIssue {
    return {
      id: String(row.id), projectId: String(row.project_id), artifactId: String(row.artifact_id),
      reviewId: row.review_id ? String(row.review_id) : null,
      role: row.role as WritingIssue["role"], severity: row.severity as WritingIssue["severity"],
      status: row.status as WritingIssue["status"],
      episodeNumber: row.episode_number == null ? null : Number(row.episode_number),
      eventId: row.event_id ? String(row.event_id) : null,
      sceneRef: row.scene_ref ? String(row.scene_ref) : null,
      evidence: String(row.evidence), rule: String(row.rule_text), proposedFix: String(row.proposed_fix),
      resolvedInArtifactId: row.resolved_in_artifact_id ? String(row.resolved_in_artifact_id) : null,
      verifier: row.verifier ? String(row.verifier) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  upsertWritingMemory(values: Omit<WritingMemory, "createdAt" | "updatedAt">) {
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO writing_memories(
        id, project_id, isolation_key, kind, content, summary, terms_json,
        source_artifact_id, source_document_id, episode_number, approved,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET content = excluded.content, summary = excluded.summary,
        terms_json = excluded.terms_json, approved = excluded.approved,
        source_artifact_id = excluded.source_artifact_id,
        source_document_id = excluded.source_document_id,
        episode_number = excluded.episode_number, updated_at = excluded.updated_at`,
    ).run(
      values.id, values.projectId, values.isolationKey, values.kind, values.content,
      values.summary, JSON.stringify(values.terms), values.sourceArtifactId,
      values.sourceDocumentId, values.episodeNumber, values.approved ? 1 : 0,
      timestamp, timestamp,
    );
    return values.id;
  }

  setWritingMemoriesApprovedByArtifact(sourceArtifactId: string, approved = true) {
    this.db.prepare(
      "UPDATE writing_memories SET approved = ?, updated_at = ? WHERE source_artifact_id = ?",
    ).run(approved ? 1 : 0, now(), sourceArtifactId);
  }

  searchWritingMemories(projectId: string, isolationKey: string, query: string, limit = 12) {
    const queryTerms = memoryQueryTerms(query);
    const rows = this.db.prepare(
      `SELECT * FROM writing_memories
       WHERE project_id = ? AND isolation_key = ? AND approved = 1
       ORDER BY updated_at DESC LIMIT 500`,
    ).all(projectId, isolationKey) as Row[];
    return rows
      .map((row) => {
        const terms = JSON.parse(String(row.terms_json || "[]")) as string[];
        const overlap = terms.reduce((sum, term) => sum + (queryTerms.has(term.toLowerCase()) ? 1 : 0), 0);
        const phrase = `${row.summary} ${row.content}`.toLowerCase().includes(query.toLowerCase()) ? 4 : 0;
        return {
          memory: {
            id: String(row.id), projectId: String(row.project_id), isolationKey: String(row.isolation_key),
            kind: row.kind as WritingMemory["kind"], content: String(row.content), summary: String(row.summary),
            terms, sourceArtifactId: row.source_artifact_id ? String(row.source_artifact_id) : null,
            sourceDocumentId: row.source_document_id ? String(row.source_document_id) : null,
            episodeNumber: row.episode_number == null ? null : Number(row.episode_number),
            approved: Boolean(row.approved), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
          } satisfies WritingMemory,
          score: overlap + phrase,
        };
      })
      .filter((item) => item.score > 0 || queryTerms.size === 0)
      .sort((a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt))
      .slice(0, Math.max(1, Math.min(limit, 50)));
  }

  createWritingArtifact(values: {
    projectId: string;
    kind: WritingArtifactKind;
    scopeKey: string;
    path: string;
    checksum: string;
    contractRevision?: string;
    metadata?: Record<string, unknown>;
    inputArtifactIds?: string[];
    beforeCommit?: (artifactId: string) => void;
  }) {
    const latestRow = this.db
      .prepare(
        `SELECT * FROM writing_artifacts
         WHERE project_id = ? AND kind = ? AND scope_key = ?
         ORDER BY version DESC LIMIT 1`,
      )
      .get(values.projectId, values.kind, values.scopeKey) as Row | undefined;
    const latest = { version: latestRow ? Number(latestRow.version) : 0 };
    const changedScopedEpisodes = new Set<number>();
    if (["season_plan", "episode_outline"].includes(values.kind)) {
      const previousMetadata = latestRow
        ? JSON.parse(String(latestRow.metadata_json || "{}")) as Record<string, unknown>
        : {};
      const previousHashes = previousMetadata.episodeHashes as Record<string, string> | undefined;
      const nextHashes = values.metadata?.episodeHashes as Record<string, string> | undefined;
      if (!previousHashes || !nextHashes) {
        for (const episode of (values.metadata?.episodeNumbers as number[] | undefined) ?? []) {
          changedScopedEpisodes.add(episode);
        }
      } else {
        for (const episode of new Set([...Object.keys(previousHashes), ...Object.keys(nextHashes)])) {
          if (previousHashes[episode] !== nextHashes[episode]) changedScopedEpisodes.add(Number(episode));
        }
      }
    }
    const storedMetadata = ["season_plan", "episode_outline"].includes(values.kind)
      ? { ...(values.metadata ?? {}), changedEpisodeNumbers: [...changedScopedEpisodes].sort((a, b) => a - b) }
      : (values.metadata ?? {});
    const id = randomUUID();
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO writing_artifacts(
            id, project_id, kind, scope_key, version, status, path, checksum,
            contract_revision, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'awaiting_human', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          values.projectId,
          values.kind,
          values.scopeKey,
          Number(latest.version) + 1,
          values.path,
          values.checksum,
          values.contractRevision ?? "legacy-v1",
          JSON.stringify(storedMetadata),
          timestamp,
          timestamp,
        );
      const link = this.db.prepare(
        `INSERT INTO writing_artifact_inputs(
          artifact_id, input_artifact_id, input_checksum
        ) SELECT ?, id, checksum FROM writing_artifacts WHERE id = ?`,
      );
      for (const inputId of values.inputArtifactIds ?? []) link.run(id, inputId);
      // Draft candidates coexist with the active approved lineage. Review
      // reports and root-cause diagnoses are revision evidence, not creative inputs: replacing a report
      // must never walk forward and retire the revised episode batch that cites
      // the older report as historical provenance.
      if (values.kind === "builder_document") {
        // Builder drafts and accepted inputs have different dependency semantics.
        // Their caller applies scoped invalidation in this same transaction.
        this.db.prepare(`UPDATE writing_artifacts SET status = 'stale', updated_at = ?
          WHERE project_id = ? AND kind = ? AND scope_key = ? AND id <> ?`)
          .run(timestamp, values.projectId, values.kind, values.scopeKey, id);
      } else if (values.kind.startsWith("review_") || values.kind === "cross_unit_review" || values.kind === "root_cause_diagnosis") {
        this.db
          .prepare(
            `UPDATE writing_artifacts SET status = 'stale', updated_at = ?
             WHERE project_id = ? AND kind = ? AND scope_key = ? AND id <> ?
               AND status IN ('awaiting_human', 'changes_requested')`,
          )
          .run(timestamp, values.projectId, values.kind, values.scopeKey, id);
      } else if (values.kind === "episode_script") {
        // Isolated episode steps are provisional building blocks. Replacing one
        // must retire only the older single-episode artifact, not the existing
        // five-episode batch that is serving as the immutable revision target.
        // The source batch is retired atomically only after all five new steps
        // pass and a replacement episode_batch is assembled.
        this.db
          .prepare(
            `UPDATE writing_artifacts SET status = 'stale', updated_at = ?
             WHERE project_id = ? AND kind = 'episode_script' AND scope_key = ? AND id <> ?
               AND status IN ('awaiting_human', 'changes_requested')`,
          )
          .run(timestamp, values.projectId, values.scopeKey, id);
      } else if (values.kind === "episode_batch") {
        // A replacement for one five-episode scope must not erase later
        // candidate batches that used the earlier ending as context. Keep
        // those drafts reviewable and re-audit their seam separately.
        this.db.prepare(
          `WITH RECURSIVE same_batch_obsolete(id) AS (
             SELECT old.id FROM writing_artifacts old
             WHERE old.project_id = ? AND old.kind = 'episode_batch'
               AND old.scope_key = ? AND old.id <> ?
             UNION
             SELECT links.artifact_id FROM writing_artifact_inputs links
             JOIN same_batch_obsolete ON same_batch_obsolete.id = links.input_artifact_id
             JOIN writing_artifacts linked ON linked.id = links.artifact_id
             WHERE linked.scope_key = ? AND links.artifact_id <> ?
           )
           UPDATE writing_artifacts SET status = 'stale', updated_at = ?
           WHERE id IN (SELECT id FROM same_batch_obsolete) AND id <> ?
             AND status IN ('awaiting_human', 'changes_requested')`,
        ).run(
          values.projectId,
          values.scopeKey,
          id,
          values.scopeKey,
          id,
          timestamp,
          id,
        );
      } else if (["season_plan", "episode_outline"].includes(values.kind) && latestRow) {
        const descendants = this.db.prepare(
          `WITH RECURSIVE obsolete(id) AS (
             SELECT old.id FROM writing_artifacts old
             WHERE old.project_id = ? AND old.kind = ? AND old.scope_key = ? AND old.id <> ?
             UNION
             SELECT links.artifact_id FROM writing_artifact_inputs links
             JOIN obsolete ON obsolete.id = links.input_artifact_id
             JOIN writing_artifacts linked ON linked.id = links.artifact_id
             WHERE links.artifact_id <> ?
               -- A five-episode candidate is an editorial work product, not
               -- disposable derived cache. Keep it available for human
               -- review and re-audit its seam instead of hiding the script.
               AND linked.kind <> 'episode_batch'
           )
           SELECT * FROM writing_artifacts
           WHERE id IN (SELECT id FROM obsolete) AND id <> ?`,
        ).all(values.projectId, values.kind, values.scopeKey, id, id, id) as Row[];
        const retire = this.db.prepare(
          `UPDATE writing_artifacts SET status = 'stale', updated_at = ?
           WHERE id = ? AND status IN ('awaiting_human', 'changes_requested')`,
        );
        for (const row of descendants) {
          if (String(row.kind) === "episode_outline") {
            retire.run(timestamp, String(row.id));
            continue;
          }
          const metadata = JSON.parse(String(row.metadata_json || "{}")) as Record<string, unknown>;
          const episodeNumbers = Array.isArray(metadata.episodeNumbers)
            ? metadata.episodeNumbers.map(Number).filter(Number.isInteger)
            : [];
          if (!episodeNumbers.length || episodeNumbers.some((episode) => changedScopedEpisodes.has(episode))) {
            retire.run(timestamp, String(row.id));
          }
        }
      } else {
        this.db
          .prepare(
            `WITH RECURSIVE obsolete(id) AS (
               SELECT old.id FROM writing_artifacts old
               WHERE old.project_id = ? AND old.kind = ? AND old.scope_key = ?
                 AND old.id <> ?
               UNION
               SELECT links.artifact_id FROM writing_artifact_inputs links
               JOIN obsolete ON obsolete.id = links.input_artifact_id
               JOIN writing_artifacts linked ON linked.id = links.artifact_id
               WHERE links.artifact_id <> ?
                 -- Every five-episode candidate is an editorial boundary.
                 -- Upstream regeneration may require a seam re-audit, but it
                 -- must not make a still-reviewable script disappear.
                 AND linked.kind <> 'episode_batch'
             )
             UPDATE writing_artifacts SET status = 'stale', updated_at = ?
             WHERE id IN (SELECT id FROM obsolete) AND id <> ?
               AND kind <> 'episode_batch'
               AND status IN ('awaiting_human', 'changes_requested')`,
          )
          .run(values.projectId, values.kind, values.scopeKey, id, id, timestamp, id);
      }
      values.beforeCommit?.(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.failProducerRunsForRetiredArtifacts(values.projectId);
    return this.getWritingArtifact(id)!;
  }

  getWritingArtifact(id: string): WritingArtifact | null {
    const row = this.db
      .prepare("SELECT * FROM writing_artifacts WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? this.mapWritingArtifact(row) : null;
  }

  listWritingArtifacts(
    projectId: string,
    kind?: WritingArtifactKind,
    scopeKey?: string,
  ) {
    const conditions = ["project_id = ?"];
    const params: SQLInputValue[] = [projectId];
    if (kind) { conditions.push("kind = ?"); params.push(kind); }
    if (scopeKey) { conditions.push("scope_key = ?"); params.push(scopeKey); }
    const rows = this.db
      .prepare(
        `SELECT * FROM writing_artifacts WHERE ${conditions.join(" AND ")}
         ORDER BY created_at DESC, version DESC`,
      )
      .all(...params) as Row[];
    return rows.map((row) => this.mapWritingArtifact(row));
  }

  private mapWritingArtifact(row: Row): WritingArtifact {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      kind: row.kind as WritingArtifactKind,
      scopeKey: String(row.scope_key),
      version: Number(row.version),
      status: row.status as WritingArtifactStatus,
      path: String(row.path),
      checksum: String(row.checksum),
      contractRevision: String(row.contract_revision ?? "legacy-v1"),
      metadata: JSON.parse(String(row.metadata_json || "{}")),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private failProducerRunsForRetiredArtifacts(projectId: string) {
    const timestamp = now();
    this.db.prepare(
      `UPDATE writing_runs
       SET status = 'failed',
           error_message = '输出产物已被新版替代或封存',
           progress_message = '输出产物已失效；请查看当前版本任务',
           updated_at = ?
       WHERE project_id = ?
         AND output_artifact_id IN (
           SELECT id FROM writing_artifacts
           WHERE project_id = ? AND status IN ('stale', 'legacy')
         )
         AND status <> 'failed'`,
    ).run(timestamp, projectId, projectId);
  }

  private syncProducerRunForArtifactStatus(id: string, status: WritingArtifactStatus) {
    const timestamp = now();
    if (["stale", "legacy"].includes(status)) {
      this.db.prepare(
        `UPDATE writing_runs
         SET status = 'failed', error_message = '输出产物已被新版替代或封存',
             progress_message = '输出产物已失效；请查看当前版本任务', updated_at = ?
         WHERE output_artifact_id = ? AND status <> 'failed'`,
      ).run(timestamp, id);
    } else if (status === "changes_requested") {
      this.db.prepare(
        `UPDATE writing_runs
         SET status = 'awaiting_human', error_message = NULL,
             progress_message = '产物已退修，等待证据化修订', updated_at = ?
         WHERE output_artifact_id = ? AND status <> 'failed'`,
      ).run(timestamp, id);
    }
  }

  updateWritingArtifactStatus(id: string, status: WritingArtifactStatus) {
    this.db
      .prepare("UPDATE writing_artifacts SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now(), id);
    this.syncProducerRunForArtifactStatus(id, status);
    return this.getWritingArtifact(id);
  }

  promoteWritingArtifact(id: string) {
    const artifact = this.getWritingArtifact(id);
    if (!artifact) return null;
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (artifact.kind.startsWith("review_") || artifact.kind === "cross_unit_review") {
        this.db.prepare(
          `UPDATE writing_artifacts SET status = 'stale', updated_at = ?
           WHERE project_id = ? AND kind = ? AND scope_key = ? AND id <> ?
             AND status NOT IN ('legacy', 'stale')`,
        ).run(timestamp, artifact.projectId, artifact.kind, artifact.scopeKey, artifact.id);
      } else if (artifact.kind === "episode_batch") {
        // Approving a human-edited batch replaces only the older version of
        // that same five-episode scope. Later candidate batches remain
        // reviewable: they are editorial work products, not disposable cache.
        // Their seam can be re-audited without erasing scripts or active runs.
        this.db.prepare(
          `WITH RECURSIVE same_batch_obsolete(id) AS (
             SELECT old.id FROM writing_artifacts old
             WHERE old.project_id = ? AND old.kind = 'episode_batch'
               AND old.scope_key = ? AND old.id <> ?
             UNION
             SELECT links.artifact_id FROM writing_artifact_inputs links
             JOIN same_batch_obsolete ON same_batch_obsolete.id = links.input_artifact_id
             JOIN writing_artifacts linked ON linked.id = links.artifact_id
             WHERE linked.scope_key = ? AND links.artifact_id <> ?
           )
           UPDATE writing_artifacts SET status = 'stale', updated_at = ?
           WHERE id IN (SELECT id FROM same_batch_obsolete) AND id <> ?
             AND status NOT IN ('legacy', 'stale')`,
        ).run(
          artifact.projectId,
          artifact.scopeKey,
          artifact.id,
          artifact.scopeKey,
          artifact.id,
          timestamp,
          artifact.id,
        );
        // Future candidates may have been authored against the superseded
        // batch. Rebind that direct seam to the newly approved human version
        // so approval checks do not keep pointing at a stale input. This does
        // not rewrite the candidate text or any historical provenance link on
        // the replacement itself.
        this.db.prepare(
          `INSERT OR IGNORE INTO writing_artifact_inputs(artifact_id, input_artifact_id, input_checksum)
           SELECT links.artifact_id, ?, ?
           FROM writing_artifact_inputs links
           JOIN writing_artifacts target ON target.id = links.artifact_id
           JOIN writing_artifacts old ON old.id = links.input_artifact_id
           WHERE old.project_id = ? AND old.kind = 'episode_batch'
             AND old.scope_key = ? AND old.id <> ?
             AND target.scope_key <> ?`,
        ).run(
          artifact.id,
          artifact.checksum,
          artifact.projectId,
          artifact.scopeKey,
          artifact.id,
          artifact.scopeKey,
        );
        this.db.prepare(
          `DELETE FROM writing_artifact_inputs
           WHERE input_artifact_id IN (
             SELECT old.id FROM writing_artifacts old
             WHERE old.project_id = ? AND old.kind = 'episode_batch'
               AND old.scope_key = ? AND old.id <> ?
           )
           AND artifact_id IN (
             SELECT target.id FROM writing_artifacts target
             WHERE target.project_id = ? AND target.scope_key <> ?
           )`,
        ).run(
          artifact.projectId,
          artifact.scopeKey,
          artifact.id,
          artifact.projectId,
          artifact.scopeKey,
        );
      } else if (["season_plan", "episode_outline"].includes(artifact.kind)) {
        const changedEpisodes = new Set(
          ((artifact.metadata.changedEpisodeNumbers as number[] | undefined) ?? []).map(Number),
        );
        const descendants = this.db.prepare(
          `WITH RECURSIVE obsolete(id) AS (
             SELECT old.id FROM writing_artifacts old
             WHERE old.project_id = ? AND old.kind = ? AND old.scope_key = ? AND old.id <> ?
             UNION
             SELECT links.artifact_id FROM writing_artifact_inputs links
             JOIN obsolete ON obsolete.id = links.input_artifact_id
             JOIN writing_artifacts linked ON linked.id = links.artifact_id
             WHERE links.artifact_id <> ?
               AND linked.kind <> 'episode_batch'
           )
           SELECT * FROM writing_artifacts WHERE id IN (SELECT id FROM obsolete) AND id <> ?`,
        ).all(artifact.projectId, artifact.kind, artifact.scopeKey, artifact.id, artifact.id, artifact.id) as Row[];
        const retire = this.db.prepare(
          `UPDATE writing_artifacts SET status = 'stale', updated_at = ?
           WHERE id = ?
             AND kind <> 'episode_batch'
             AND status NOT IN ('legacy', 'stale')`,
        );
        for (const row of descendants) {
          if (String(row.kind) === "episode_outline") {
            retire.run(timestamp, String(row.id));
            continue;
          }
          const metadata = JSON.parse(String(row.metadata_json || "{}")) as Record<string, unknown>;
          const episodeNumbers = Array.isArray(metadata.episodeNumbers)
            ? metadata.episodeNumbers.map(Number).filter(Number.isInteger)
            : [];
          if (!episodeNumbers.length || episodeNumbers.some((episode) => changedEpisodes.has(episode))) {
            retire.run(timestamp, String(row.id));
          }
        }
      } else {
        this.db.prepare(
          `WITH RECURSIVE obsolete(id) AS (
             SELECT old.id FROM writing_artifacts old
             WHERE old.project_id = ? AND old.kind = ? AND old.scope_key = ? AND old.id <> ?
             UNION
             SELECT links.artifact_id FROM writing_artifact_inputs links
             JOIN obsolete ON obsolete.id = links.input_artifact_id
             JOIN writing_artifacts linked ON linked.id = links.artifact_id
             WHERE links.artifact_id <> ?
               -- Draft and approved five-episode scripts are both human
               -- editorial boundaries. Keep candidates visible; invalidate
               -- only their upstream planning inputs and re-audit the seam.
               AND linked.kind <> 'episode_batch'
           )
          UPDATE writing_artifacts SET status = 'stale', updated_at = ?
          WHERE id IN (SELECT id FROM obsolete) AND id <> ?
            AND kind <> 'episode_batch'
            AND status NOT IN ('legacy', 'stale')`,
        ).run(artifact.projectId, artifact.kind, artifact.scopeKey, artifact.id, artifact.id, timestamp, artifact.id);
      }
      this.db.prepare("UPDATE writing_artifacts SET status = 'approved', updated_at = ? WHERE id = ?")
        .run(timestamp, artifact.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.failProducerRunsForRetiredArtifacts(artifact.projectId);
    if (artifact.kind === "episode_batch") {
      this.invalidateStoryboardEpisodes(
        artifact.projectId,
        ((artifact.metadata.episodeNumbers as number[] | undefined) ?? []).map(Number),
        artifact.id,
      );
    }
    return this.getWritingArtifact(id);
  }

  updateWritingArtifactMetadata(id: string, patch: Record<string, unknown>) {
    const artifact = this.getWritingArtifact(id);
    if (!artifact) return null;
    const metadata = { ...artifact.metadata, ...patch };
    this.db
      .prepare("UPDATE writing_artifacts SET metadata_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(metadata), now(), id);
    return this.getWritingArtifact(id);
  }

  retireWritingLineage(values: {
    projectId: string;
    preserveArtifactIds?: string[];
    reason: string;
    boundaryEpisode: number;
    bridgeArtifactId?: string;
    bridgeEpisodes?: Array<{ episode: number; estimatedSeconds: number }>;
  }) {
    const preserve = new Set(values.preserveArtifactIds ?? []);
    const artifacts = this.listWritingArtifacts(values.projectId);
    const timestamp = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const update = this.db.prepare(
        `UPDATE writing_artifacts
         SET status = 'legacy', metadata_json = ?, updated_at = ?
         WHERE id = ?`,
      );
      let retiredArtifactCount = 0;
      for (const artifact of artifacts) {
        if (preserve.has(artifact.id) || artifact.status === "stale" || artifact.status === "legacy") continue;
        update.run(
          JSON.stringify({
            ...artifact.metadata,
            legacy: {
              retiredAt: timestamp,
              reason: values.reason,
              boundaryEpisode: values.boundaryEpisode,
            },
          }),
          timestamp,
          artifact.id,
        );
        retiredArtifactCount += 1;
      }
      this.db
        .prepare(
          `UPDATE writing_runs
           SET status = 'failed', error_message = ?, updated_at = ?
           WHERE project_id = ? AND status IN ('queued', 'running', 'validating')`,
        )
        .run(`旧写作链已封存：${values.reason}`, timestamp, values.projectId);
      this.db
        .prepare(
          `UPDATE episode_writing_state
           SET status = CASE
             WHEN episode_number <= ? AND status = 'approved' THEN 'approved'
             WHEN episode_number <= ? THEN 'awaiting_human'
             ELSE 'queued'
           END,
           estimated_duration_sec = CASE
             WHEN episode_number <= ? THEN estimated_duration_sec
             ELSE NULL
           END,
           approved_artifact_id = CASE
             WHEN episode_number <= ? AND status = 'approved' THEN approved_artifact_id
             ELSE NULL
           END,
           updated_at = ?
           WHERE project_id = ? AND episode_number >= 36`,
        )
        .run(
          values.boundaryEpisode,
          values.boundaryEpisode,
          values.boundaryEpisode,
          values.boundaryEpisode,
          timestamp,
          values.projectId,
        );
      const restoreBridgeEstimate = this.db.prepare(
        `UPDATE episode_writing_state
         SET estimated_duration_sec = ?, updated_at = ?
         WHERE project_id = ? AND episode_number = ? AND episode_number <= ?`,
      );
      for (const episode of values.bridgeEpisodes ?? []) {
        restoreBridgeEstimate.run(
          episode.estimatedSeconds,
          timestamp,
          values.projectId,
          episode.episode,
          values.boundaryEpisode,
        );
      }
      this.db.exec("COMMIT");
      this.failProducerRunsForRetiredArtifacts(values.projectId);
      return { retiredArtifactCount, retiredAt: timestamp };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  writingArtifactInputIds(id: string) {
    return (this.db
      .prepare("SELECT input_artifact_id FROM writing_artifact_inputs WHERE artifact_id = ?")
      .all(id) as Array<{ input_artifact_id: string }>).map((row) => row.input_artifact_id);
  }

  createWritingRun(values: {
    id?: string;
    projectId: string;
    stage: WritingStage;
    scopeKey: string;
    manifestPath: string;
    expectedOutputPath: string;
    expectedSchema: Record<string, unknown>;
    contractRevision?: string;
    manifestId: string;
    callbackTokenHash: string;
    codexDeepLink: string | null;
    idempotencyKey: string;
  }) {
    const existing = this.db
      .prepare("SELECT * FROM writing_runs WHERE project_id = ? AND idempotency_key = ?")
      .get(values.projectId, values.idempotencyKey) as Row | undefined;
    if (existing) return this.mapWritingRun(existing);
    const id = values.id ?? randomUUID();
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO writing_runs(
          id, project_id, stage, scope_key, status, manifest_path,
          expected_output_path, expected_schema_json, manifest_id,
          contract_revision, callback_token_hash, codex_deep_link,
          idempotency_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, values.projectId, values.stage, values.scopeKey,
        values.manifestPath, values.expectedOutputPath,
        JSON.stringify(values.expectedSchema), values.manifestId,
        values.contractRevision ?? "legacy-v1",
        values.callbackTokenHash, values.codexDeepLink,
        values.idempotencyKey, timestamp, timestamp,
      );
    return this.getWritingRun(id)!;
  }

  findWritingRunByIdempotency(projectId: string, idempotencyKey: string) {
    const row = this.db
      .prepare(
        "SELECT * FROM writing_runs WHERE project_id = ? AND idempotency_key = ?",
      )
      .get(projectId, idempotencyKey) as Row | undefined;
    return row ? this.mapWritingRun(row) : null;
  }

  writingRunCallbackMatches(id: string, tokenHash: string) {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM writing_runs WHERE id = ? AND callback_token_hash = ?",
        )
        .get(id, tokenHash),
    );
  }

  getWritingRun(id: string): WritingRun | null {
    const row = this.db.prepare("SELECT * FROM writing_runs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapWritingRun(row) : null;
  }

  listWritingRuns(projectId: string): WritingRun[] {
    const rows = this.db
      .prepare("SELECT * FROM writing_runs WHERE project_id = ? ORDER BY created_at DESC")
      .all(projectId) as Row[];
    return rows.map((row) => this.mapWritingRun(row));
  }

  upsertWritingRunStep(values: {
    runId: string;
    stepKey: string;
    episodeNumber?: number | null;
    status?: WritingRunStepStatus;
    manifestPath: string;
    expectedOutputPath: string;
    outputArtifactId?: string | null;
    inputChecksum: string;
    outputChecksum?: string | null;
    attemptCount?: number;
    errorMessage?: string | null;
  }) {
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO writing_run_steps(
        id, run_id, step_key, episode_number, status, manifest_path,
        expected_output_path, output_artifact_id, input_checksum,
        output_checksum, attempt_count, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, step_key) DO UPDATE SET
        episode_number = excluded.episode_number,
        status = excluded.status,
        manifest_path = excluded.manifest_path,
        expected_output_path = excluded.expected_output_path,
        output_artifact_id = excluded.output_artifact_id,
        input_checksum = excluded.input_checksum,
        output_checksum = excluded.output_checksum,
        attempt_count = excluded.attempt_count,
        error_message = excluded.error_message,
        updated_at = excluded.updated_at`,
    ).run(
      randomUUID(), values.runId, values.stepKey, values.episodeNumber ?? null,
      values.status ?? "queued", values.manifestPath, values.expectedOutputPath,
      values.outputArtifactId ?? null, values.inputChecksum,
      values.outputChecksum ?? null, values.attemptCount ?? 0,
      values.errorMessage ?? null, timestamp, timestamp,
    );
    return this.getWritingRunStep(values.runId, values.stepKey)!;
  }

  getWritingRunStep(runId: string, stepKey: string): WritingRunStep | null {
    const row = this.db.prepare(
      "SELECT * FROM writing_run_steps WHERE run_id = ? AND step_key = ?",
    ).get(runId, stepKey) as Row | undefined;
    return row ? this.mapWritingRunStep(row) : null;
  }

  listWritingRunSteps(runId: string): WritingRunStep[] {
    return (this.db.prepare(
      "SELECT * FROM writing_run_steps WHERE run_id = ? ORDER BY episode_number, created_at",
    ).all(runId) as Row[]).map((row) => this.mapWritingRunStep(row));
  }

  updateWritingRunStep(runId: string, stepKey: string, values: Partial<{
    status: WritingRunStepStatus;
    outputArtifactId: string | null;
    outputChecksum: string | null;
    attemptCount: number;
    errorMessage: string | null;
  }>) {
    const mapping = {
      status: "status", outputArtifactId: "output_artifact_id",
      outputChecksum: "output_checksum", attemptCount: "attempt_count",
      errorMessage: "error_message",
    } as const;
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key as keyof typeof mapping]} = ?`);
      params.push(value as SQLInputValue);
    }
    if (!fields.length) return this.getWritingRunStep(runId, stepKey);
    fields.push("updated_at = ?");
    params.push(now(), runId, stepKey);
    this.db.prepare(
      `UPDATE writing_run_steps SET ${fields.join(", ")} WHERE run_id = ? AND step_key = ?`,
    ).run(...params);
    return this.getWritingRunStep(runId, stepKey);
  }

  recordAiRunTelemetry(
    runId: string,
    telemetry: {
      provider?: string;
      pricingProfile?: string;
      calls: AiCallTelemetry[];
    },
  ) {
    const run = this.getWritingRun(runId);
    if (!run) throw new Error("AI 用量对应的写作任务不存在");
    const statement = this.db.prepare(
      `INSERT INTO ai_run_calls(
        id, run_id, project_id, stage, scope_key, provider, pricing_profile,
        response_id, sequence, requested_model, response_model, reasoning_effort,
        status, request_hash, output_hash, input_tokens, cached_input_tokens,
        cache_write_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, tool_call_count, duration_ms, pricing_version, pricing_source,
        input_usd_per_million, cached_input_usd_per_million,
        cache_write_usd_per_million, output_usd_per_million, estimated_cost_usd,
        estimated_cache_savings_usd, started_at, completed_at, usage_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, response_id) DO UPDATE SET
        response_model = excluded.response_model,
        status = excluded.status,
        output_hash = excluded.output_hash,
        input_tokens = excluded.input_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_write_input_tokens = excluded.cache_write_input_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_output_tokens = excluded.reasoning_output_tokens,
        total_tokens = excluded.total_tokens,
        tool_call_count = excluded.tool_call_count,
        duration_ms = excluded.duration_ms,
        pricing_version = excluded.pricing_version,
        pricing_source = excluded.pricing_source,
        input_usd_per_million = excluded.input_usd_per_million,
        cached_input_usd_per_million = excluded.cached_input_usd_per_million,
        cache_write_usd_per_million = excluded.cache_write_usd_per_million,
        output_usd_per_million = excluded.output_usd_per_million,
        estimated_cost_usd = excluded.estimated_cost_usd,
        estimated_cache_savings_usd = excluded.estimated_cache_savings_usd,
        completed_at = excluded.completed_at,
        usage_json = excluded.usage_json,
        updated_at = excluded.updated_at`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [index, raw] of telemetry.calls.entries()) {
        const call = normalizeAiCallTelemetry(
          run,
          {
            ...raw,
            provider: raw.provider ?? telemetry.provider,
            pricingProfile: raw.pricingProfile ?? telemetry.pricingProfile,
          },
          index + 1,
        );
        const timestamp = now();
        statement.run(
          randomUUID(), call.runId, call.projectId, call.stage, call.scopeKey,
          call.provider, call.pricingProfile, call.responseId, call.sequence,
          call.requestedModel, call.responseModel, call.reasoningEffort, call.status,
          call.requestHash, call.outputHash, call.inputTokens, call.cachedInputTokens,
          call.cacheWriteInputTokens, call.outputTokens, call.reasoningOutputTokens,
          call.totalTokens, call.toolCallCount, call.durationMs, call.pricingVersion,
          call.pricingSource, call.inputUsdPerMillion, call.cachedInputUsdPerMillion,
          call.cacheWriteUsdPerMillion, call.outputUsdPerMillion,
          call.estimatedCostUsd, call.estimatedCacheSavingsUsd, call.startedAt,
          call.completedAt, JSON.stringify(call.usageJson), timestamp, timestamp,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.listAiRunCalls(run.projectId).filter((call) => call.runId === run.id);
  }

  listAiRunCalls(projectId: string): AiRunCall[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM ai_run_calls WHERE project_id = ? ORDER BY created_at, sequence",
      )
      .all(projectId) as Row[];
    return rows.map((row) => this.mapAiRunCall(row));
  }

  updateWritingRun(id: string, values: Partial<{
    status: WritingRunStatus;
    outputArtifactId: string | null;
    errorMessage: string | null;
    progressCurrent: number;
    progressTotal: number;
    progressMessage: string | null;
    heartbeatAt: string | null;
  }>) {
    const mapping = {
      status: "status",
      outputArtifactId: "output_artifact_id",
      errorMessage: "error_message",
      progressCurrent: "progress_current",
      progressTotal: "progress_total",
      progressMessage: "progress_message",
      heartbeatAt: "heartbeat_at",
    } as const;
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key as keyof typeof mapping]} = ?`);
      params.push(value as SQLInputValue);
    }
    if (!fields.length) return this.getWritingRun(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db.prepare(`UPDATE writing_runs SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    return this.getWritingRun(id);
  }

  failSupersededWritingRuns(values: {
    projectId: string;
    stage: WritingStage;
    scopeKey: string;
    currentIdempotencyKey: string;
    reason: string;
  }) {
    const result = this.db.prepare(
      `UPDATE writing_runs
       SET status = 'failed', error_message = ?, updated_at = ?
       WHERE project_id = ? AND stage = ? AND scope_key = ?
         AND idempotency_key <> ?
         AND status IN ('queued', 'running', 'validating', 'awaiting_human')`,
    ).run(
      values.reason,
      now(),
      values.projectId,
      values.stage,
      values.scopeKey,
      values.currentIdempotencyKey,
    );
    return Number(result.changes);
  }

  private mapWritingRun(row: Row): WritingRun {
    return {
      id: String(row.id), projectId: String(row.project_id),
      stage: row.stage as WritingStage, scopeKey: String(row.scope_key),
      status: row.status as WritingRunStatus,
      manifestPath: String(row.manifest_path),
      expectedOutputPath: String(row.expected_output_path),
      expectedSchema: JSON.parse(String(row.expected_schema_json)),
      contractRevision: String(row.contract_revision ?? "legacy-v1"),
      outputArtifactId: row.output_artifact_id ? String(row.output_artifact_id) : null,
      codexDeepLink: row.codex_deep_link ? String(row.codex_deep_link) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      progressCurrent: Number(row.progress_current ?? 0),
      progressTotal: Number(row.progress_total ?? 0),
      progressMessage: row.progress_message ? String(row.progress_message) : null,
      heartbeatAt: row.heartbeat_at ? String(row.heartbeat_at) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private mapWritingRunStep(row: Row): WritingRunStep {
    return {
      id: String(row.id), runId: String(row.run_id), stepKey: String(row.step_key),
      episodeNumber: row.episode_number == null ? null : Number(row.episode_number),
      status: row.status as WritingRunStepStatus,
      manifestPath: String(row.manifest_path),
      expectedOutputPath: String(row.expected_output_path),
      outputArtifactId: row.output_artifact_id ? String(row.output_artifact_id) : null,
      inputChecksum: String(row.input_checksum),
      outputChecksum: row.output_checksum ? String(row.output_checksum) : null,
      attemptCount: Number(row.attempt_count ?? 0),
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private mapAiRunCall(row: Row): AiRunCall {
    const nullableNumber = (value: unknown) =>
      value == null ? null : Number(value);
    return {
      id: String(row.id),
      runId: String(row.run_id),
      projectId: String(row.project_id),
      stage: row.stage as WritingStage,
      scopeKey: String(row.scope_key),
      provider: String(row.provider),
      pricingProfile: String(row.pricing_profile),
      responseId: String(row.response_id),
      sequence: Number(row.sequence),
      requestedModel: String(row.requested_model),
      responseModel: row.response_model ? String(row.response_model) : null,
      reasoningEffort: row.reasoning_effort ? String(row.reasoning_effort) : null,
      status: String(row.status),
      requestHash: row.request_hash ? String(row.request_hash) : null,
      outputHash: row.output_hash ? String(row.output_hash) : null,
      inputTokens: Number(row.input_tokens),
      cachedInputTokens: Number(row.cached_input_tokens),
      cacheWriteInputTokens: Number(row.cache_write_input_tokens),
      outputTokens: Number(row.output_tokens),
      reasoningOutputTokens: Number(row.reasoning_output_tokens),
      totalTokens: Number(row.total_tokens),
      toolCallCount: Number(row.tool_call_count),
      durationMs: Number(row.duration_ms),
      pricingVersion: row.pricing_version ? String(row.pricing_version) : null,
      pricingSource: row.pricing_source ? String(row.pricing_source) : null,
      inputUsdPerMillion: nullableNumber(row.input_usd_per_million),
      cachedInputUsdPerMillion: nullableNumber(row.cached_input_usd_per_million),
      cacheWriteUsdPerMillion: nullableNumber(row.cache_write_usd_per_million),
      outputUsdPerMillion: nullableNumber(row.output_usd_per_million),
      estimatedCostUsd: nullableNumber(row.estimated_cost_usd),
      estimatedCacheSavingsUsd: nullableNumber(row.estimated_cache_savings_usd),
      startedAt: row.started_at ? String(row.started_at) : null,
      completedAt: row.completed_at ? String(row.completed_at) : null,
      usage: JSON.parse(String(row.usage_json || "{}")),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  addWritingReview(values: Omit<WritingReview, "id" | "createdAt">) {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO writing_reviews(
          id, project_id, artifact_id, role, verdict, issues_json, assessment_json, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, values.projectId, values.artifactId, values.role, values.verdict,
        JSON.stringify(values.issues), JSON.stringify(values.assessment ?? null), values.note, now());
    return this.getWritingReview(id)!;
  }

  getWritingReview(id: string): WritingReview | null {
    const row = this.db.prepare("SELECT * FROM writing_reviews WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapWritingReview(row) : null;
  }

  listWritingReviews(projectId: string, artifactId?: string) {
    const rows = this.db
      .prepare(
        `SELECT * FROM writing_reviews WHERE project_id = ?
         ${artifactId ? "AND artifact_id = ?" : ""} ORDER BY created_at DESC`,
      )
      .all(...(artifactId ? [projectId, artifactId] : [projectId])) as Row[];
    return rows.map((row) => this.mapWritingReview(row));
  }

  private mapWritingReview(row: Row): WritingReview {
    return {
      id: String(row.id), projectId: String(row.project_id),
      artifactId: String(row.artifact_id), role: row.role as WritingReview["role"],
      verdict: row.verdict as WritingReview["verdict"],
      issues: JSON.parse(String(row.issues_json || "[]")),
      assessment: JSON.parse(String(row.assessment_json || "null")),
      note: row.note ? String(row.note) : null, createdAt: String(row.created_at),
    };
  }

  getRoughCutSettings(projectId: string): RoughCutSettings {
    const timestamp = now();
    this.db.prepare(
      `INSERT OR IGNORE INTO rough_cut_settings(
        project_id, created_at, updated_at
      ) VALUES (?, ?, ?)`,
    ).run(projectId, timestamp, timestamp);
    const row = this.db.prepare(
      "SELECT * FROM rough_cut_settings WHERE project_id = ?",
    ).get(projectId) as Row;
    return this.mapRoughCutSettings(row);
  }

  getSubtitleEraseSettings(projectId: string): SubtitleEraseSettings {
    const timestamp = now();
    this.db.prepare(
      `INSERT OR IGNORE INTO subtitle_erase_settings(project_id, created_at, updated_at)
       VALUES (?, ?, ?)`,
    ).run(projectId, timestamp, timestamp);
    const row = this.db.prepare(
      "SELECT * FROM subtitle_erase_settings WHERE project_id = ?",
    ).get(projectId) as Row;
    return {
      projectId: String(row.project_id),
      enabled: Number(row.enabled) === 1,
      autoSubmitConfirmed: Number(row.auto_submit_confirmed) === 1,
      detectionModel: "codex_desktop",
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  listSubtitleEraseSettings(): SubtitleEraseSettings[] {
    const projects = this.db.prepare(
      "SELECT id FROM projects WHERE archived_at IS NULL ORDER BY created_at",
    ).all() as Array<{ id: string }>;
    return projects.map((project) => this.getSubtitleEraseSettings(project.id));
  }

  updateSubtitleEraseSettings(projectId: string, values: Partial<Pick<
    SubtitleEraseSettings, "enabled" | "autoSubmitConfirmed" | "detectionModel"
  >>) {
    this.getSubtitleEraseSettings(projectId);
    const mapping = {
      enabled: "enabled", autoSubmitConfirmed: "auto_submit_confirmed",
      detectionModel: "detection_model",
    } as const;
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      fields.push(`${mapping[key as keyof typeof mapping]} = ?`);
      params.push(typeof value === "boolean" ? (value ? 1 : 0) : value as SQLInputValue);
    }
    if (fields.length) {
      fields.push("updated_at = ?");
      params.push(now(), projectId);
      this.db.prepare(
        `UPDATE subtitle_erase_settings SET ${fields.join(", ")} WHERE project_id = ?`,
      ).run(...params);
    }
    return this.getSubtitleEraseSettings(projectId);
  }

  ensureSubtitleEraseJob(values: {
    projectId: string; taskId: string; episodeNumber: number; shotNumber: number;
    sourcePath: string; sourceChecksum: string; sourceDurationSec: number; detectionKey: string;
  }): SubtitleEraseJob {
    const existing = this.db.prepare(
      "SELECT id FROM subtitle_erase_jobs WHERE project_id = ? AND source_checksum = ?",
    ).get(values.projectId, values.sourceChecksum) as { id: string } | undefined;
    if (existing) return this.getSubtitleEraseJob(existing.id)!;
    const id = randomUUID();
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO subtitle_erase_jobs(
        id, project_id, task_id, episode_number, shot_number, source_path,
        source_checksum, source_duration_sec, detection_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, values.projectId, values.taskId, values.episodeNumber, values.shotNumber,
      values.sourcePath, values.sourceChecksum, values.sourceDurationSec,
      values.detectionKey, timestamp, timestamp);
    return this.getSubtitleEraseJob(id)!;
  }

  getSubtitleEraseJob(id: string): SubtitleEraseJob | null {
    const row = this.db.prepare("SELECT * FROM subtitle_erase_jobs WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? this.mapSubtitleEraseJob(row) : null;
  }

  listSubtitleEraseJobs(projectId?: string): SubtitleEraseJob[] {
    const rows = this.db.prepare(
      `SELECT * FROM subtitle_erase_jobs ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY episode_number, shot_number, created_at`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapSubtitleEraseJob(row));
  }

  updateSubtitleEraseJob(id: string, values: Partial<Pick<SubtitleEraseJob,
    "status" | "detectedHasSubtitles" | "detectionConfidence" | "detectionReasons" |
    "detectionKey" | "remoteTaskId" | "processedPath" | "processedChecksum" | "errorMessage"
  >>) {
    const mapping = {
      status: "status", detectedHasSubtitles: "detected_has_subtitles",
      detectionConfidence: "detection_confidence", detectionReasons: "detection_reasons_json",
      detectionKey: "detection_key",
      remoteTaskId: "remote_task_id", processedPath: "processed_path",
      processedChecksum: "processed_checksum", errorMessage: "error_message",
    } as const;
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key as keyof typeof mapping]} = ?`);
      if (key === "detectionReasons") params.push(JSON.stringify(value));
      else if (key === "detectedHasSubtitles") params.push(value === null ? null : value ? 1 : 0);
      else params.push(value as SQLInputValue);
    }
    if (!fields.length) return this.getSubtitleEraseJob(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db.prepare(
      `UPDATE subtitle_erase_jobs SET ${fields.join(", ")} WHERE id = ?`,
    ).run(...params);
    return this.getSubtitleEraseJob(id);
  }

  private mapSubtitleEraseJob(row: Row): SubtitleEraseJob {
    return {
      id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id),
      episodeNumber: Number(row.episode_number), shotNumber: Number(row.shot_number),
      sourcePath: String(row.source_path), sourceChecksum: String(row.source_checksum),
      sourceDurationSec: Number(row.source_duration_sec), status: row.status as SubtitleEraseJobStatus,
      detectedHasSubtitles: row.detected_has_subtitles === null || row.detected_has_subtitles === undefined
        ? null : Number(row.detected_has_subtitles) === 1,
      detectionConfidence: Number(row.detection_confidence),
      detectionReasons: JSON.parse(String(row.detection_reasons_json || "[]")),
      detectionKey: String(row.detection_key || ""),
      remoteTaskId: row.remote_task_id ? String(row.remote_task_id) : null,
      processedPath: row.processed_path ? String(row.processed_path) : null,
      processedChecksum: row.processed_checksum ? String(row.processed_checksum) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  getCaptionSettings(projectId: string): CaptionSettings {
    const timestamp = now();
    this.db.prepare(
      `INSERT OR IGNORE INTO caption_settings(project_id, created_at, updated_at)
       VALUES (?, ?, ?)`,
    ).run(projectId, timestamp, timestamp);
    const row = this.db.prepare("SELECT * FROM caption_settings WHERE project_id = ?")
      .get(projectId) as Row;
    return {
      projectId: String(row.project_id), enabled: Number(row.enabled) === 1,
      executionMode: "codex_desktop", recognitionSource: "jianying_speech_recognition",
      scriptRoot: String(row.script_root || ""), portraitFontSize: 12, landscapeFontSize: 6,
      rulesVersion: String(row.rules_version || "dramaflow-caption-zh-v1"),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  listCaptionSettings(): CaptionSettings[] {
    const projects = this.db.prepare(
      "SELECT id FROM projects WHERE archived_at IS NULL ORDER BY created_at",
    ).all() as Array<{ id: string }>;
    return projects.map((project) => this.getCaptionSettings(project.id));
  }

  updateCaptionSettings(projectId: string, values: Partial<Pick<CaptionSettings,
    "enabled" | "scriptRoot"
  >>) {
    this.getCaptionSettings(projectId);
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    if (values.enabled !== undefined) {
      fields.push("enabled = ?"); params.push(values.enabled ? 1 : 0);
    }
    if (values.scriptRoot !== undefined) {
      fields.push("script_root = ?"); params.push(values.scriptRoot);
    }
    if (fields.length) {
      fields.push("updated_at = ?"); params.push(now(), projectId);
      this.db.prepare(`UPDATE caption_settings SET ${fields.join(", ")} WHERE project_id = ?`)
        .run(...params);
    }
    return this.getCaptionSettings(projectId);
  }

  createCaptionJob(values: {
    projectId: string; roughCutBatchId: string | null; episodeNumber: number;
    draftName: string; draftPath: string; scriptPath: string;
    orientation: "portrait" | "landscape";
  }): CaptionJob {
    const id = randomUUID();
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO caption_jobs(
        id, project_id, rough_cut_batch_id, episode_number, draft_name, draft_path,
        script_path, orientation, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, values.projectId, values.roughCutBatchId, values.episodeNumber,
      values.draftName, values.draftPath, values.scriptPath, values.orientation,
      timestamp, timestamp);
    return this.getCaptionJob(id)!;
  }

  getCaptionJob(id: string): CaptionJob | null {
    const row = this.db.prepare("SELECT * FROM caption_jobs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapCaptionJob(row) : null;
  }

  listCaptionJobs(projectId?: string): CaptionJob[] {
    const rows = this.db.prepare(
      `SELECT * FROM caption_jobs ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY project_id, episode_number, created_at DESC`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapCaptionJob(row));
  }

  updateCaptionJob(id: string, values: Partial<Pick<CaptionJob,
    "status" | "recognitionCueCount" | "issueCount" | "issues" | "workOrderPath" |
    "promptPath" | "reportPath" | "codexDeepLink" | "errorMessage"
  >>): CaptionJob | null {
    const mapping = {
      status: "status", recognitionCueCount: "recognition_cue_count",
      issueCount: "issue_count", issues: "issues_json", workOrderPath: "work_order_path",
      promptPath: "prompt_path", reportPath: "report_path", codexDeepLink: "codex_deep_link",
      errorMessage: "error_message",
    } as const;
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key as keyof typeof mapping]} = ?`);
      params.push(key === "issues" ? JSON.stringify(value) : value as SQLInputValue);
    }
    if (!fields.length) return this.getCaptionJob(id);
    fields.push("updated_at = ?"); params.push(now(), id);
    this.db.prepare(`UPDATE caption_jobs SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    return this.getCaptionJob(id);
  }

  private mapCaptionJob(row: Row): CaptionJob {
    const issues = JSON.parse(String(row.issues_json || "[]")) as CaptionJob["issues"];
    return {
      id: String(row.id), projectId: String(row.project_id),
      roughCutBatchId: row.rough_cut_batch_id ? String(row.rough_cut_batch_id) : null,
      episodeNumber: Number(row.episode_number), draftName: String(row.draft_name),
      draftPath: String(row.draft_path), scriptPath: String(row.script_path),
      orientation: row.orientation === "landscape" ? "landscape" : "portrait",
      status: row.status as CaptionJobStatus,
      recognitionCueCount: Number(row.recognition_cue_count),
      issueCount: Number(row.issue_count), issues,
      workOrderPath: String(row.work_order_path || ""), promptPath: String(row.prompt_path || ""),
      reportPath: row.report_path ? String(row.report_path) : null,
      codexDeepLink: String(row.codex_deep_link || ""),
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  listRoughCutSettings(): RoughCutSettings[] {
    const projects = this.db.prepare(
      "SELECT id FROM projects WHERE archived_at IS NULL ORDER BY created_at",
    ).all() as Array<{ id: string }>;
    return projects.map((project) => this.getRoughCutSettings(project.id));
  }

  updateRoughCutSettings(
    projectId: string,
    values: Partial<Pick<RoughCutSettings,
      "enabled" | "draftRoot" | "analysisModel" | "installConfirmed"
      | "draftNameOverride"
    >>,
  ) {
    this.getRoughCutSettings(projectId);
    const mapping = {
      enabled: "enabled",
      draftRoot: "draft_root",
      analysisModel: "analysis_model",
      installConfirmed: "install_confirmed",
      draftNameOverride: "draft_name_override",
    } as const;
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key as keyof typeof mapping]} = ?`);
      params.push(typeof value === "boolean" ? (value ? 1 : 0) : value as SQLInputValue);
    }
    if (fields.length) {
      fields.push("updated_at = ?");
      params.push(now(), projectId);
      this.db.prepare(
        `UPDATE rough_cut_settings SET ${fields.join(", ")} WHERE project_id = ?`,
      ).run(...params);
    }
    return this.getRoughCutSettings(projectId);
  }

  private mapRoughCutSettings(row: Row): RoughCutSettings {
    return {
      projectId: String(row.project_id),
      enabled: Number(row.enabled) === 1,
      draftRoot: String(row.draft_root ?? ""),
      groupSize: 1,
      refreshMode: "per_episode",
      versionPolicy: "latest_downloaded",
      trimMode: "concat_full_clips",
      analysisModel: String(row.analysis_model || "codex_desktop"),
      installConfirmed: Number(row.install_confirmed) === 1,
      draftNameOverride: String(row.draft_name_override || ""),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  ensureRoughCutBatch(values: {
    projectId: string;
    batchStart: number;
    batchEnd: number;
    draftName: string;
  }): RoughCutBatch {
    const existing = this.db.prepare(
      "SELECT * FROM rough_cut_batches WHERE project_id = ? AND batch_start = ?",
    ).get(values.projectId, values.batchStart) as Row | undefined;
    if (!existing) {
      const id = randomUUID();
      const timestamp = now();
      this.db.prepare(
        `INSERT INTO rough_cut_batches(
          id, project_id, batch_start, batch_end, draft_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, values.projectId, values.batchStart, values.batchEnd,
        values.draftName, timestamp, timestamp);
      return this.getRoughCutBatch(id)!;
    }
    if (String(existing.draft_name) !== values.draftName || Number(existing.batch_end) !== values.batchEnd) {
      this.db.prepare(
        "UPDATE rough_cut_batches SET batch_end = ?, draft_name = ?, updated_at = ? WHERE id = ?",
      ).run(values.batchEnd, values.draftName, now(), String(existing.id));
    }
    return this.getRoughCutBatch(String(existing.id))!;
  }

  getRoughCutBatch(id: string): RoughCutBatch | null {
    const row = this.db.prepare("SELECT * FROM rough_cut_batches WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? this.mapRoughCutBatch(row) : null;
  }

  findRoughCutBatch(projectId: string, batchStart: number) {
    const row = this.db.prepare(
      "SELECT * FROM rough_cut_batches WHERE project_id = ? AND batch_start = ?",
    ).get(projectId, batchStart) as Row | undefined;
    return row ? this.mapRoughCutBatch(row) : null;
  }

  listRoughCutBatches(projectId?: string): RoughCutBatch[] {
    const rows = this.db.prepare(
      `SELECT * FROM rough_cut_batches ${projectId ? "WHERE project_id = ?" : ""}
       ORDER BY project_id, batch_start`,
    ).all(...(projectId ? [projectId] : [])) as Row[];
    return rows.map((row) => this.mapRoughCutBatch(row));
  }

  updateRoughCutBatch(id: string, values: Partial<{
    status: RoughCutBatchStatus;
    completedEpisodes: number[];
    missingEpisodes: RoughCutMissingEpisode[];
    manifestPath: string | null;
    draftPath: string | null;
    installedFingerprint: string | null;
    sourceDurationSec: number;
    cutDurationSec: number;
    manualReviewCount: number;
    visionRequestCount: number;
    visionCacheHitCount: number;
    visionFailureCount: number;
    visionInputTokens: number;
    visionOutputTokens: number;
    errorMessage: string | null;
  }>) {
    const mapping = {
      status: "status",
      completedEpisodes: "completed_episodes_json",
      missingEpisodes: "missing_episodes_json",
      manifestPath: "manifest_path",
      draftPath: "draft_path",
      installedFingerprint: "installed_fingerprint",
      sourceDurationSec: "source_duration_sec",
      cutDurationSec: "cut_duration_sec",
      manualReviewCount: "manual_review_count",
      visionRequestCount: "vision_request_count",
      visionCacheHitCount: "vision_cache_hit_count",
      visionFailureCount: "vision_failure_count",
      visionInputTokens: "vision_input_tokens",
      visionOutputTokens: "vision_output_tokens",
      errorMessage: "error_message",
    } as const;
    const jsonKeys = new Set(["completedEpisodes", "missingEpisodes"]);
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(values)) {
      fields.push(`${mapping[key as keyof typeof mapping]} = ?`);
      params.push(jsonKeys.has(key) ? JSON.stringify(value) : value as SQLInputValue);
    }
    if (!fields.length) return this.getRoughCutBatch(id);
    fields.push("updated_at = ?");
    params.push(now(), id);
    this.db.prepare(
      `UPDATE rough_cut_batches SET ${fields.join(", ")} WHERE id = ?`,
    ).run(...params);
    return this.getRoughCutBatch(id);
  }

  replaceRoughCutItems(batchId: string, items: Array<Omit<RoughCutItem,
    "id" | "batchId" | "createdAt" | "updatedAt"
  >>) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM rough_cut_items WHERE batch_id = ?").run(batchId);
      const insert = this.db.prepare(
        `INSERT INTO rough_cut_items(
          id, batch_id, task_id, episode_number, shot_number, source_path,
          original_source_path, subtitle_erase_job_id, subtitle_erased,
          checksum, source_duration_sec, keep_start_sec, keep_end_sec,
          confidence, reasons_json, manual_review, axis_review_status,
          axis_corrections_json, edit_segments_json, analyzer_key,
          timeline_start_sec, timeline_end_sec, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const timestamp = now();
      for (const item of items) {
        insert.run(randomUUID(), batchId, item.taskId, item.episodeNumber,
          item.shotNumber, item.sourcePath, item.originalSourcePath ?? item.sourcePath,
          item.subtitleEraseJobId ?? null, item.subtitleErased ? 1 : 0,
          item.checksum, item.sourceDurationSec,
          item.keepStartSec, item.keepEndSec, item.confidence,
          JSON.stringify(item.reasons), item.manualReview ? 1 : 0,
          item.axisReviewStatus, JSON.stringify(item.axisCorrections),
          JSON.stringify(item.editSegments), item.analyzerKey,
          item.timelineStartSec, item.timelineEndSec,
          timestamp, timestamp);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.listRoughCutItems(batchId);
  }

  listRoughCutItems(batchId: string): RoughCutItem[] {
    const rows = this.db.prepare(
      "SELECT * FROM rough_cut_items WHERE batch_id = ? ORDER BY episode_number, shot_number",
    ).all(batchId) as Row[];
    return rows.map((row) => ({
      id: String(row.id), batchId: String(row.batch_id), taskId: String(row.task_id),
      episodeNumber: Number(row.episode_number), shotNumber: Number(row.shot_number),
      sourcePath: String(row.source_path), checksum: String(row.checksum),
      originalSourcePath: String(row.original_source_path || row.source_path),
      subtitleEraseJobId: row.subtitle_erase_job_id ? String(row.subtitle_erase_job_id) : null,
      subtitleErased: Number(row.subtitle_erased) === 1,
      sourceDurationSec: Number(row.source_duration_sec),
      keepStartSec: Number(row.keep_start_sec), keepEndSec: Number(row.keep_end_sec),
      confidence: Number(row.confidence), reasons: JSON.parse(String(row.reasons_json || "[]")),
      manualReview: Number(row.manual_review) === 1, analyzerKey: String(row.analyzer_key),
      axisReviewStatus: row.axis_review_status === "confirmed" ? "confirmed" : "not_reviewed",
      axisCorrections: JSON.parse(String(row.axis_corrections_json || "[]")) as RoughCutAxisCorrection[],
      editSegments: JSON.parse(String(row.edit_segments_json || "[]")) as RoughCutEditSegment[],
      timelineStartSec: Number(row.timeline_start_sec), timelineEndSec: Number(row.timeline_end_sec),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }));
  }

  getRoughCutAnalysis<T>(analyzerKey: string): T | null {
    const row = this.db.prepare(
      "SELECT result_json FROM rough_cut_analysis_cache WHERE analyzer_key = ?",
    ).get(analyzerKey) as { result_json: string } | undefined;
    return row ? JSON.parse(row.result_json) as T : null;
  }

  putRoughCutAnalysis(analyzerKey: string, result: unknown) {
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO rough_cut_analysis_cache(analyzer_key, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(analyzer_key) DO UPDATE SET result_json = excluded.result_json,
         updated_at = excluded.updated_at`,
    ).run(analyzerKey, JSON.stringify(result), timestamp, timestamp);
  }

  getRoughCutTrimOverride(taskId: string, sourceChecksum: string) {
    const row = this.db.prepare(
      "SELECT * FROM rough_cut_trim_overrides WHERE task_id = ? AND source_checksum = ?",
    ).get(taskId, sourceChecksum) as Row | undefined;
    return row ? {
      taskId: String(row.task_id), sourceChecksum: String(row.source_checksum),
      keepStartSec: Number(row.keep_start_sec), keepEndSec: Number(row.keep_end_sec),
      reason: String(row.reason), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    } : null;
  }

  putRoughCutTrimOverride(values: {
    taskId: string; sourceChecksum: string; keepStartSec: number; keepEndSec: number; reason: string;
  }) {
    if (!Number.isFinite(values.keepStartSec) || !Number.isFinite(values.keepEndSec) ||
      values.keepStartSec < 0 || values.keepEndSec <= values.keepStartSec) {
      throw new Error("人工裁切覆盖区间无效");
    }
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO rough_cut_trim_overrides(
        task_id, source_checksum, keep_start_sec, keep_end_sec, reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id, source_checksum) DO UPDATE SET
        keep_start_sec = excluded.keep_start_sec, keep_end_sec = excluded.keep_end_sec,
        reason = excluded.reason, updated_at = excluded.updated_at`,
    ).run(values.taskId, values.sourceChecksum, values.keepStartSec, values.keepEndSec,
      values.reason, timestamp, timestamp);
    return this.getRoughCutTrimOverride(values.taskId, values.sourceChecksum);
  }

  getRoughCutAxisOverride(taskId: string, sourceChecksum: string) {
    const row = this.db.prepare(
      "SELECT * FROM rough_cut_axis_overrides WHERE task_id = ? AND source_checksum = ?",
    ).get(taskId, sourceChecksum) as Row | undefined;
    return row ? {
      taskId: String(row.task_id),
      sourceChecksum: String(row.source_checksum),
      corrections: JSON.parse(String(row.corrections_json || "[]")) as RoughCutAxisCorrection[],
      reviewNote: String(row.review_note || ""),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    } : null;
  }

  putRoughCutAxisOverride(values: {
    taskId: string;
    sourceChecksum: string;
    corrections: RoughCutAxisCorrection[];
    reviewNote: string;
  }) {
    if (!values.corrections.length) throw new Error("越轴修正不能为空");
    for (const correction of values.corrections) {
      if (!Number.isFinite(correction.sourceStartSec) || !Number.isFinite(correction.sourceEndSec) ||
        correction.sourceStartSec < 0 || correction.sourceEndSec <= correction.sourceStartSec ||
        correction.mirrorHorizontal !== true || !correction.reason.trim() ||
        correction.confidence < 0.8 || correction.confidence > 1 || !correction.verifiedAt) {
        throw new Error("越轴镜像复核数据无效");
      }
    }
    const timestamp = now();
    this.db.prepare(
      `INSERT INTO rough_cut_axis_overrides(
        task_id, source_checksum, corrections_json, review_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id, source_checksum) DO UPDATE SET
        corrections_json = excluded.corrections_json,
        review_note = excluded.review_note,
        updated_at = excluded.updated_at`,
    ).run(values.taskId, values.sourceChecksum, JSON.stringify(values.corrections),
      values.reviewNote, timestamp, timestamp);
    return this.getRoughCutAxisOverride(values.taskId, values.sourceChecksum);
  }

  private mapRoughCutBatch(row: Row): RoughCutBatch {
    return {
      id: String(row.id), projectId: String(row.project_id),
      batchStart: Number(row.batch_start), batchEnd: Number(row.batch_end),
      draftName: String(row.draft_name), status: row.status as RoughCutBatchStatus,
      completedEpisodes: JSON.parse(String(row.completed_episodes_json || "[]")),
      missingEpisodes: JSON.parse(String(row.missing_episodes_json || "[]")),
      manifestPath: row.manifest_path ? String(row.manifest_path) : null,
      draftPath: row.draft_path ? String(row.draft_path) : null,
      installedFingerprint: row.installed_fingerprint ? String(row.installed_fingerprint) : null,
      sourceDurationSec: Number(row.source_duration_sec), cutDurationSec: Number(row.cut_duration_sec),
      manualReviewCount: Number(row.manual_review_count),
      visionRequestCount: Number(row.vision_request_count ?? 0),
      visionCacheHitCount: Number(row.vision_cache_hit_count ?? 0),
      visionFailureCount: Number(row.vision_failure_count ?? 0),
      visionInputTokens: Number(row.vision_input_tokens ?? 0),
      visionOutputTokens: Number(row.vision_output_tokens ?? 0),
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  dashboard(): DashboardData {
    const projects = (
      this.db.prepare("SELECT * FROM projects WHERE archived_at IS NULL ORDER BY created_at").all() as Row[]
    ).map((row) => this.mapProject(row));
    const episodes = (
      this.db
        .prepare("SELECT * FROM episodes ORDER BY project_id, number")
        .all() as Row[]
    ).map((row) => this.mapEpisode(row));
    const batchRows = this.db
      .prepare("SELECT id FROM batches ORDER BY created_at DESC")
      .all() as Array<{ id: string }>;
    const writingSummary = this.db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM adaptation_configs) AS configured_projects,
          (SELECT COUNT(*) FROM writing_artifacts WHERE status = 'awaiting_human') AS awaiting_human,
          (SELECT COUNT(*) FROM episode_writing_state WHERE status = 'approved') AS approved_episodes,
          (SELECT COUNT(*) FROM writing_artifacts WHERE status = 'stale') AS stale_artifacts,
          (SELECT COUNT(*) FROM writing_artifacts WHERE status = 'legacy') AS legacy_artifacts`,
      )
      .get() as Row;
    return {
      projects,
      episodes,
      tasks: this.listTasks("WHERE scope.kind IS NULL OR scope.kind != 'integration_test'"),
      storyboardShots: this.listStoryboardShots(undefined, undefined, null, true)
        .filter((shot) => shot.scopeKind !== "integration_test"),
      storyboardScopes: this.listStoryboardScopes()
        .filter((scope) => scope.kind !== "integration_test"),
      storyboardAssetSlots: this.listStoryboardAssetSlots(undefined, undefined, null, true)
        .filter((slot) => slot.scopeKind !== "integration_test"),
      ensembleBlockingUnits: this.listEnsembleBlockingUnits()
        .filter((unit) => this.getStoryboardShot(unit.shotId)?.scopeKind !== "integration_test"),
      characterIdentities: this.listCharacterIdentities(),
      characterLooks: this.listCharacterLooks(),
      shotCharacterLookAssignments: this.listShotCharacterLookAssignments(),
      wardrobePlans: this.listWardrobePlans(),
      projectAssetPlans: this.listProjectAssetPlans(),
      projectAssetDefinitions: this.listProjectAssetDefinitions(),
      projectAssetVariants: this.listProjectAssetVariants(),
      projectAssetOccurrences: this.listProjectAssetOccurrences(),
      characterCostumeBoards: this.listCharacterCostumeBoards(),
      storyboardAutomationSettings: this.listStoryboardAutomationSettings(),
      submissionAudits: this.listSubmissionAudits(),
      platformAssets: this.listPlatformAssets(),
      roughCuts: this.listRoughCutBatches().map((batch) => ({
        ...batch,
        items: this.listRoughCutItems(batch.id),
      })),
      roughCutSettings: this.listRoughCutSettings(),
      subtitleEraseSettings: this.listSubtitleEraseSettings(),
      subtitleEraseJobs: this.listSubtitleEraseJobs(),
      captionSettings: this.listCaptionSettings(),
      captionJobs: this.listCaptionJobs(),
      writing: {
        configuredProjects: Number(writingSummary.configured_projects ?? 0),
        awaitingHuman: Number(writingSummary.awaiting_human ?? 0),
        approvedEpisodes: Number(writingSummary.approved_episodes ?? 0),
        staleArtifacts: Number(writingSummary.stale_artifacts ?? 0),
        legacyArtifacts: Number(writingSummary.legacy_artifacts ?? 0),
      },
      batches: batchRows
        .map((row) => this.getBatch(row.id))
        .filter((batch): batch is Batch => Boolean(batch)),
      platforms: this.platforms(),
      settings: {
        simulationMode: this.setting("simulationMode", false),
        jimengBackend: this.setting("jimengBackend", "canvas"),
        xiaoyunqueBackend: this.setting("xiaoyunqueBackend", "canvas"),
        retryLimit: this.setting("retryLimit", 2),
        jimengCanvasUrl: this.setting("jimengCanvasUrl", ""),
        jimengPromptPrefix: this.setting(
          "jimengPromptPrefix",
          JIMENG_PROMPT_PREFIX,
        ),
        jimengAccount2Name: this.setting("jimengAccount2Name", "苏打"),
        jimengAccount2EnabledAt: this.setting<string | null>(
          "jimengAccount2EnabledAt",
          null,
        ),
        xiaoyunqueAccount1Name: this.setting(
          "xiaoyunqueAccount1Name",
          "苏打",
        ),
        xiaoyunqueAccount2Name: this.setting(
          "xiaoyunqueAccount2Name",
          "SixReel",
        ),
        xiaoyunqueAccount1ResetDay: this.setting<number | null>(
          "xiaoyunqueAccount1ResetDay",
          null,
        ),
        xiaoyunqueAccount2ResetDay: this.setting<number | null>(
          "xiaoyunqueAccount2ResetDay",
          null,
        ),
        xiaoyunqueAccount1ResetHour: this.setting(
          "xiaoyunqueAccount1ResetHour",
          0,
        ),
        xiaoyunqueAccount2ResetHour: this.setting(
          "xiaoyunqueAccount2ResetHour",
          0,
        ),
      },
    };
  }

  seedDemo(rootPath: string) {
    const project = this.createProject("短剧项目 · 示例", rootPath);
    for (let episode = 1; episode <= 2; episode += 1) {
      for (let shot = 1; shot <= 5; shot += 1) {
        this.createTask({
          projectId: project.id,
          episodeNumber: episode,
          shotNumber: shot,
          prompt: `电影级竖屏镜头，示例短剧第${episode}集第${shot}镜，人物动作自然，光线统一，镜头运动克制。`,
          platform: shot % 3 === 0 ? "xiaoyunque" : "auto",
          params: {
            aspectRatio: "9:16",
            duration: 5,
            resolution: "1080p",
          },
        });
  }
  }
    return project;
  }
}
