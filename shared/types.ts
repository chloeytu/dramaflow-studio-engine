export const TASK_STATUSES = [
  "draft",
  "ready",
  "submitting",
  "generating",
  "downloading",
  "awaiting_review",
  "approved",
  "retry_wait",
  "failed",
  "blocked",
  "needs_reconcile",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const WORK_ITEM_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "canceled",
] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];
export type WorkItemPriority = "low" | "medium" | "high" | "urgent";
export type WorkItemKind = "human" | "codex";

export interface WorkItem {
  id: string;
  identifier: string;
  projectId: string;
  kind: WorkItemKind;
  title: string;
  description: string;
  status: WorkItemStatus;
  priority: WorkItemPriority;
  assigneeType: "user" | "codex" | "member" | null;
  assigneeId: string | null;
  assigneeName: string | null;
  labels: string[];
  startDate: string | null;
  dueDate: string | null;
  autoExecute: boolean;
  version: number;
  archivedAt: string | null;
  larkRecordId: string | null;
  syncState: "local" | "synced" | "pending" | "conflict" | "error";
  codexThreadId: string | null;
  codexWorktree: string | null;
  commentCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkItemComment {
  id: string;
  workItemId: string;
  authorType: "user" | "codex" | "member" | "system";
  authorId: string | null;
  authorName: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkCenterCard {
  id: string;
  identifier: string;
  projectId: string;
  projectName: string;
  sourceKind: "work_item" | "production_task" | "incident" | "approval";
  sourceId: string;
  editable: boolean;
  title: string;
  description: string;
  status: WorkItemStatus;
  sourceStatus: string;
  priority: WorkItemPriority;
  assigneeName: string | null;
  labels: string[];
  startDate: string | null;
  dueDate: string | null;
  autoExecute: boolean;
  version: number;
  syncState: WorkItem["syncState"] | "readonly";
  commentCount: number;
  updatedAt: string;
}

export interface WorkCenterSnapshot {
  items: WorkItem[];
  cards: WorkCenterCard[];
  comments: WorkItemComment[];
  metrics: {
    total: number;
    active: number;
    blocked: number;
    awaitingReview: number;
    autoExecutable: number;
    productionLinks: number;
  };
}

export const CONTROL_COMMAND_ACTIONS = [
  "submit_generation",
  "pause_batches",
  "resume_batches",
  "retry_task",
  "generate_project_assets",
  "retry_project_assets",
  "sync_assets",
  "takeover_leader",
  "cancel_command",
] as const;
export type ControlCommandAction = (typeof CONTROL_COMMAND_ACTIONS)[number];
export type ControlRisk = "low" | "medium" | "high" | "paid" | "destructive";
export type ControlCommandStatus =
  | "pending_confirmation"
  | "awaiting_approval"
  | "queued"
  | "assigned"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled";

export interface ControlCommand {
  id: string;
  idempotencyKey: string;
  source: "lark_message" | "lark_base" | "local_api" | "system";
  sourceMessageId: string | null;
  requestedBy: string;
  action: ControlCommandAction;
  risk: ControlRisk;
  status: ControlCommandStatus;
  projectId: string | null;
  episodeNumbers: number[];
  taskIds: string[];
  platform: Platform | null;
  accountId: PlatformAccountId | null;
  requestedHostId: string | null;
  assignedHostId: string | null;
  leaderEpoch: number;
  requiresApproval: boolean;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export type HostAgentStatus = "online" | "stale" | "offline" | "blocked";
export interface HostAgent {
  id: string;
  name: string;
  role: "home" | "office" | "worker";
  status: HostAgentStatus;
  capabilities: {
    platforms: Platform[];
    cliBackends: Platform[];
    maxConcurrency: Partial<Record<Platform, number>>;
  };
  activeLoad: number;
  leaderEpoch: number;
  lastHeartbeatAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface HostAccountBinding {
  id: string;
  hostId: string;
  platform: Platform;
  accountId: PlatformAccountId;
  label: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AssetReplica {
  id: string;
  assetId: string;
  version: number;
  checksum: string;
  hostId: string;
  localPath: string;
  kind: string;
  state: "available" | "missing" | "transferring" | "invalid";
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProgressEventKind =
  | "accepted"
  | "assigned"
  | "started"
  | "heartbeat"
  | "stage_completed"
  | "awaiting_platform"
  | "awaiting_review"
  | "completed"
  | "blocked"
  | "approval_required"
  | "failed";
export interface ProgressEvent {
  id: string;
  subjectType: "command" | "task" | "project_asset" | "agent" | "transfer";
  subjectId: string;
  kind: ProgressEventKind;
  current: number;
  total: number;
  message: string;
  hostId: string | null;
  notifyLark: boolean;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export type IncidentCategory =
  | "input_asset"
  | "image_semantic_quality"
  | "prompt_compliance"
  | "audio_compliance"
  | "auth_or_risk_control"
  | "platform_ui_change"
  | "network"
  | "resource_limit"
  | "unknown_submission"
  | "output_quality"
  | "archive_or_sync";
export interface Incident {
  id: string;
  fingerprint: string;
  category: IncidentCategory;
  projectId: string | null;
  assetId: string | null;
  taskId: string | null;
  platform: Platform | null;
  stage: string;
  errorCode: string;
  normalizedMessage: string;
  occurrenceCount: number;
  status: "open" | "diagnosing" | "diagnosis_failed" | "awaiting_approval" | "resolved" | "ignored";
  quarantined: boolean;
  evidence: Record<string, unknown>;
  diagnosis: Record<string, unknown> | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface RepairPlaybook {
  id: string;
  fingerprint: string;
  title: string;
  conditions: Record<string, unknown>;
  action: Record<string, unknown>;
  verification: Record<string, unknown>;
  automatic: boolean;
  maxAutomaticRuns: number;
  successCount: number;
  failureCount: number;
  validUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalDecision {
  id: string;
  commandId: string | null;
  incidentId: string | null;
  action: string;
  status: "pending" | "approved" | "rejected" | "expired";
  requestedBy: string;
  decidedBy: string | null;
  reason: string;
  expiresAt: string;
  decidedAt: string | null;
  createdAt: string;
}

export interface TransferPackage {
  id: string;
  commandId: string | null;
  sourceHostId: string;
  targetHostId: string;
  status: "prepared" | "uploaded" | "downloaded" | "verified" | "expired" | "failed";
  localPath: string;
  driveFileToken: string | null;
  manifest: Record<string, unknown>;
  checksum: string;
  expiresAt: string;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export type Platform = "jimeng" | "xiaoyunque";
export type PlatformChoice = Platform | "auto";

export const NOVEL_PROVIDER_IDS = [
  "fanqie",
  "qidian",
  "n17k",
  "faloo",
  "qqbook",
  "ciweimao",
  "sfacg",
] as const;
export type NovelProviderId = (typeof NOVEL_PROVIDER_IDS)[number];
export type NovelDownloadFormat = "txt" | "epub";
export type NovelDownloadStatus =
  | "queued"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface NovelProvider {
  id: NovelProviderId;
  name: string;
  homeUrl: string;
  component: "tomato" | "novel-downloader";
  supportsSearch: boolean;
  supportsIdInput: boolean;
  status: "available" | "missing" | "installing" | "error";
  message: string | null;
}

export interface NovelSearchResult {
  provider: NovelProviderId;
  bookId: string;
  title: string;
  author: string;
  sourceUrl: string;
  coverUrl: string | null;
  latestChapter: string | null;
}

export interface NovelPreview {
  provider: NovelProviderId;
  bookId: string;
  sourceUrl: string;
  title: string;
  author: string;
  summary: string;
  coverUrl: string | null;
  chapterCount: number;
  freeChapterCount: number;
  freeRangeStart: number | null;
  freeRangeEnd: number | null;
  firstChapterTitle: string | null;
  lastChapterTitle: string | null;
  wordCount: string | null;
  serialStatus: string | null;
}

export interface NovelDownloadJob {
  id: string;
  provider: NovelProviderId;
  sourceInput: string;
  sourceBookId: string;
  sourceUrl: string;
  title: string;
  author: string;
  coverUrl: string | null;
  summary: string;
  outputDir: string;
  formats: NovelDownloadFormat[];
  rangeStart: number | null;
  rangeEnd: number | null;
  status: NovelDownloadStatus;
  progressCurrent: number;
  progressTotal: number;
  downloadedChapters: number;
  missingChapters: number[];
  outputFiles: string[];
  componentVersion: string;
  log: string;
  error: string | null;
  retryOf: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface NovelLibraryItem {
  id: string;
  provider: NovelProviderId;
  sourceBookId: string;
  sourceUrl: string;
  title: string;
  author: string;
  coverUrl: string | null;
  summary: string;
  outputFiles: string[];
  formats: NovelDownloadFormat[];
  chapterCount: number;
  missingChapters: number[];
  checksumByPath: Record<string, string>;
  componentVersion: string;
  createdAt: string;
  updatedAt: string;
}

export type SeriesAnalysisStatus =
  | "queued"
  | "extracting"
  | "transcribing"
  | "analyzing"
  | "validating"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted";
export type SeriesAnalysisDepth = "standard" | "deep";
// lele is retained for historical records; new video extraction uses quick.
export type SeriesAnalysisEngine = "quick" | "lele" | "evidence";

export interface SeriesAnalysisEpisode {
  extractionProfile?: string;
  episode: number;
  sourceVideo: string;
  status: SeriesAnalysisStatus;
  durationSeconds: number | null;
  sha256: string | null;
  transcriptPath: string | null;
  breakdownPath: string | null;
  screenplayPath: string | null;
  provenancePath: string | null;
  framePaths: string[];
  error: string | null;
}

export interface SeriesAnalysisJob {
  id: string;
  engine: SeriesAnalysisEngine;
  candidateJobId: string | null;
  sourceDir: string;
  outputDir: string;
  title: string;
  episodeStart: number;
  episodeEnd: number;
  frameIntervalSeconds: number;
  analysisDepth: SeriesAnalysisDepth;
  transcriptRoot: string;
  rightsConfirmed: boolean;
  status: SeriesAnalysisStatus;
  progressCurrent: number;
  progressTotal: number;
  episodes: SeriesAnalysisEpisode[];
  outputFiles: string[];
  log: string;
  error: string | null;
  retryOf: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface SeriesAnalysisCapabilities {
  analysisModesVersion?: "two-tier-v1";
  ffmpeg: boolean;
  ffprobe: boolean;
  externalTranscriptRequired: true;
  codex: boolean;
  skills: { breakdown: boolean; screenplay: boolean };
  lele: {
    promptProfile?: "original" | "custom";
    extractionVersion?: string;
    installed: boolean;
    configured: boolean;
    installRoot: string;
    originalExeSha256: string | null;
    originalVersion: string;
    nativeBridgeVersion: string;
    continuityContractVersion: string;
    baseUrl: string;
    model: string;
    attribution: { product: string; organization: string; contact: string };
  };
}

export type SeriesLibraryStatus = "ready" | "partial" | "offline";
export interface SeriesLibraryEpisode {
  episode: number;
  path: string;
  sha256: string;
  size: number;
  durationSeconds: number | null;
}

export interface SeriesLibraryItem {
  id: string;
  title: string;
  sourceUrl: string | null;
  rootPath: string;
  episodeCount: number;
  status: SeriesLibraryStatus;
  episodes: SeriesLibraryEpisode[];
  totalBytes: number;
  totalDurationSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export type KnowledgeRightsStatus =
  | "owned"
  | "licensed"
  | "permission-granted"
  | "public-domain"
  | "user-provided-unverified"
  | "unknown";
export type KnowledgeCaseStatus =
  | "draft"
  | "ready"
  | "running"
  | "review"
  | "published"
  | "partial"
  | "failed";
export type KnowledgeRunMode = "canary" | "full";
export type KnowledgeRunStatus =
  | "queued"
  | "indexing"
  | "parsing"
  | "aligning"
  | "distilling"
  | "validating"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted";
export type KnowledgeCardStatus = "candidate" | "review" | "published" | "rejected" | "suspended";
export type KnowledgeCardMaturity = "case_hypothesis" | "cross_case_rule";
export type KnowledgeSearchMode = "mechanism" | "case" | "fulltext";

export interface KnowledgeSource {
  id: string;
  caseId: string;
  kind: "novel" | "series" | "screenplay" | "evidence";
  title: string;
  sourceUrl: string | null;
  localPath: string;
  checksum: string;
  rightsStatus: KnowledgeRightsStatus;
  fullTextAuthorized: boolean;
  globalMechanismAuthorized: boolean;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeCase {
  id: string;
  title: string;
  novelLibraryItemId: string;
  seriesLibraryItemId: string;
  rightsStatus: KnowledgeRightsStatus;
  analysisAuthorized: boolean;
  fullTextAuthorized: boolean;
  globalMechanismAuthorized: boolean;
  status: KnowledgeCaseStatus;
  sourceFingerprint: string;
  activeRunId: string | null;
  metrics: {
    novelChapters: number;
    seriesEpisodes: number;
    parsedEpisodes: number;
    alignedEpisodes: number;
    publishedCards: number;
    reviewCards: number;
    unresolvedEpisodes: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeRun {
  id: string;
  caseId: string;
  mode: KnowledgeRunMode;
  status: KnowledgeRunStatus;
  stage: string;
  episodeStart: number;
  episodeEnd: number;
  progressCurrent: number;
  progressTotal: number;
  linkedSeriesAnalysisJobId: string | null;
  outputDir: string;
  error: string | null;
  log: string;
  retryOf: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface EvidenceUnit {
  id: string;
  caseId: string;
  sourceId: string;
  sourceKind: "novel" | "screenplay" | "breakdown" | "provenance";
  unitKind: "chapter" | "episode" | "scene" | "beat" | "line";
  locator: string;
  episodeNumber: number | null;
  chapterNumber: number | null;
  checksum: string;
  confidence: number;
  metadata: Record<string, unknown>;
}

export interface NovelEpisodeAlignment {
  id: string;
  caseId: string;
  episodeNumber: number;
  chapterStart: number | null;
  chapterEnd: number | null;
  status: "mapped" | "series_original" | "unmatched" | "insufficient_evidence";
  score: number;
  rationale: string;
  evidenceUnitIds: string[];
  createdAt: string;
  chapterNumbers?: number[];
  method?: "lexical_candidate" | "codex_causal_review";
  sceneMappings?: Array<{
    sceneNumber: string;
    status: "mapped" | "series_original" | "unmatched" | "insufficient_evidence";
    chapterNumbers: number[];
    novelEventIds: string[];
    seriesEventIds: string[];
    rationale: string;
    evidenceRefs: string[];
    reviewAccepted: boolean;
    reviewReasons: string[];
    candidateComparisons?: Array<{ chapterNumber: number; finding: string; evidenceRefs: string[] }>;
  }>;
}

export interface KnowledgeCardVersion {
  id: string;
  cardId: string;
  version: number;
  content: KnowledgeMechanismContent;
  score: KnowledgeCardScore;
  evidenceRefs: string[];
  createdAt: string;
}

export interface KnowledgeMechanismContent {
  problem: string;
  mechanism: string;
  procedure: string[];
  useWhen: string[];
  avoidWhen: string[];
  test: string;
  risks: string[];
  counterexample: string;
  tags: string[];
  medium: string[];
  level: string;
  facets?: Partial<Record<"underlyingLogic" | "genre" | "pressure" | "opening" | "longArc" | "dialogueHook" | "voice" | "projectBible", string[]>>;
}

export interface KnowledgeCardScore {
  evidence: number;
  causality: number;
  transferability: number;
  originality: number;
  total: number;
  hardFailures: string[];
}

export interface KnowledgeCard {
  id: string;
  caseId: string;
  mechanismKey: string;
  status: KnowledgeCardStatus;
  maturity: KnowledgeCardMaturity;
  manualMaturity: boolean;
  suspensionReason?: "fulltext_revoked" | "manual" | null;
  activeVersion: number;
  supportingCaseIds: string[];
  content: KnowledgeMechanismContent;
  score: KnowledgeCardScore;
  evidenceRefs: string[];
  rankWeight: number;
  createdAt: string;
  updatedAt: string;
}

export type KnowledgeFeedbackOutcome = "adopted" | "adopted_after_revision" | "rejected" | "production_failed" | "review_passed";
export interface KnowledgeFeedback {
  id: string;
  cardId: string;
  projectId: string | null;
  outcome: KnowledgeFeedbackOutcome;
  notes: string;
  createdAt: string;
}

export interface KnowledgeRuleReview {
  id: string;
  mechanismKey: string;
  leftCardId: string;
  rightCardId: string;
  status: string;
  current: boolean;
  allowed: boolean;
  error: string | null;
  decision: Record<string, unknown> | null;
}

export interface KnowledgeProjectReference {
  cardId: string;
  version: number;
  content: KnowledgeMechanismContent;
  score: KnowledgeCardScore;
  maturity: KnowledgeCardMaturity;
  evidenceRefs: string[];
}

export interface KnowledgeProjectContext {
  projectId: string;
  fingerprint: string;
  items: KnowledgeProjectReference[];
  bindings: Array<{ cardId: string; version: number | null; status: "ready" | "paused"; reason: string | null }>;
  prompt: string;
}

export interface KnowledgeSearchResult {
  mode: KnowledgeSearchMode;
  id: string;
  title: string;
  snippet: string;
  score: number;
  matchedTerms: string[];
  maturity: KnowledgeCardMaturity | null;
  evidencePointer: string | null;
  nextAction: string;
  metadata: Record<string, unknown>;
}

export interface KnowledgeEvidencePreview {
  id: string;
  caseId: string;
  sourceKind: string;
  locator: string;
  sourceChecksum: string;
  unitChecksum: string;
  excerpt: string;
  truncated: boolean;
  reviewRequired: boolean;
  evidenceCoordinates: string[];
}
export const PLATFORM_ACCOUNT_IDS = ["account1", "account2"] as const;
export type PlatformAccountId = string;
export const JIMENG_ACCOUNT_IDS = ["account1", "account2", "account3", "account4"] as const;
export type JimengAccountId = PlatformAccountId;
export const XIAOYUNQUE_ACCOUNT_IDS = ["account1", "account2"] as const;
export type XiaoyunqueAccountId = PlatformAccountId;
export type BatchStatus = "draft" | "running" | "paused" | "completed";
export type PlatformStatus =
  | "offline"
  | "ready"
  | "needs_login"
  | "blocked"
  | "busy";

export const JIMENG_PROMPT_PREFIX =
  "使用seedance2.0(非VIP)生成一个15秒的9:16的视频，下面是我的提示词：";
// Reusable Jimeng canvas asset: the 2-second black video originally selected
// from the user's Downloads collection. Keep the remote asset title separate
// from its source folder so the @ picker matches the visible canvas name.
export const JIMENG_SEEDANCE25_FIXED_REFERENCE = "2秒黑屏";

export const PROJECT_VISUAL_STYLES = [
  "modern",
  "tang",
  "song",
  "ming",
  "sci_fi",
  "post_apocalyptic",
  "custom",
] as const;
export type ProjectVisualStyle = (typeof PROJECT_VISUAL_STYLES)[number];

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  videoOutputRoot: string;
  jimengCanvasUrl: string;
  jimengCanvasUrl2: string;
  xiaoyunqueCanvasUrl: string;
  xiaoyunqueCanvasUrl2: string;
  visualStyle: ProjectVisualStyle;
  visualStyleNotes: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Episode {
  id: string;
  projectId: string;
  number: number;
  title: string | null;
}

export type StoryboardScopeKind = "formal" | "remake" | "integration_test";
export type StoryboardScopeStatus =
  | "draft"
  | "ready"
  | "in_progress"
  | "completed"
  | "archived"
  | "validation_failed";

export interface StoryboardScope {
  id: string;
  projectId: string;
  episodeId: string;
  episodeNumber: number;
  kind: StoryboardScopeKind;
  code: string;
  version: number;
  status: StoryboardScopeStatus;
  sourceScriptPath: string | null;
  sourceScriptSha256: string | null;
  breakdownPath: string | null;
  breakdownSha256: string | null;
  breakdownMode: "15s" | "30s" | null;
  shotCount: number;
  preview: Record<string, unknown>;
  validationError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type StoryboardAssetKind = "character" | "animal" | "scene" | "prop";
export type StoryboardAssetState =
  | "needs_generation"
  | "uploaded"
  | "generated"
  | "inherited"
  | "generating"
  | "generation_failed"
  | "ignored";
export type WardrobeOccasion =
  | "daily"
  | "home"
  | "work"
  | "date"
  | "formal"
  | "outdoor"
  | "sleep"
  | "disguise";
export type CharacterLookStatus =
  | "needs_generation"
  | "generating"
  | "ready"
  | "validation_failed";

export interface CharacterIdentity {
  id: string;
  projectId: string;
  canonicalName: string;
  identityAssetPath: string | null;
  identityChecksum: string | null;
  immutableTraits: string;
  createdAt: string;
  updatedAt: string;
}

export interface CharacterLook {
  id: string;
  projectId: string;
  characterId: string;
  characterName: string;
  lookCode: string;
  label: string;
  occasion: WardrobeOccasion;
  description: string;
  imagePath: string | null;
  checksum: string | null;
  status: CharacterLookStatus;
  sourceSlotId: string | null;
  projectAssetVariantId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ShotCharacterLookAssignment {
  shotId: string;
  projectId: string;
  episodeNumber: number;
  shotNumber: number;
  characterId: string;
  characterName: string;
  characterLookId: string;
  lookCode: string;
  lookLabel: string;
  occasion: WardrobeOccasion;
  plannerVersion: string;
  reason: string;
  confidence: number;
  locked: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WardrobePlan {
  projectId: string;
  plannerVersion: string;
  sourceChecksum: string;
  status: "ready" | "stale";
  summary: {
    characterCount: number;
    lookCount: number;
    assignmentCount: number;
    pendingLookCount: number;
  };
  createdAt: string;
  updatedAt: string;
}

export type ProjectAssetKind =
  | "character_individual"
  | "character_ensemble"
  | "crowd"
  | "animal"
  | "scene"
  | "prop";
export type ProjectAssetTier = "hero" | "supporting" | "background";
export type ProjectCharacterDisplayRole = "lead" | "antagonist" | "supporting";
export type ProjectAssetStatus =
  | "planned"
  | "needs_reference"
  | "needs_generation"
  | "generating"
  | "reviewing"
  | "ready"
  | "stale"
  | "needs_review"
  | "archived"
  | "validation_failed";
export type ProjectAssetVariantType =
  | "base"
  | "identity"
  | "age_phase"
  | "look"
  | "state"
  | "view"
  | "lighting";

export interface ProjectAssetGroupProfile {
  groupType: "cohesive_identity" | "generic_crowd";
  memberCount: number;
  countSource: "script" | "default";
  professionOrIdentity: string;
  sharedPalette: string[];
  garmentVariance: "slight" | "heterogeneous";
  distinctFaces: true;
  distinctHairstyles: true;
  distinctBodyTypes: true;
}

export type SceneAssetInteriorExterior = "interior" | "exterior";
export type SceneAssetViewRole = "front" | "reverse";
export type SceneAssetLightPeriod = "base" | "dawn" | "day" | "dusk" | "night";
export type SceneAssetSourceAuthority = "approved_script" | "legacy_scene_prompt" | "manual_import";

export interface SceneAssetProfile {
  sceneFamilyId: string;
  locationId?: string | null;
  interiorExterior: SceneAssetInteriorExterior;
  spatialScope: string;
  viewRole: SceneAssetViewRole;
  lightPeriod: SceneAssetLightPeriod;
  anchors: string[];
  fixedFacilities: string[];
  temporaryProps: string[];
  baseState: string;
  materialPolicy: string;
  sourceAuthority: SceneAssetSourceAuthority;
  parentVariantKey: string | null;
  firstAppearance?: { episodeNumber: number; sceneKey: string } | null;
}

export type ProjectAssetReviewTarget = "character" | "wardrobe" | "animal" | "scene" | "prop";

export interface ProjectAssetReview {
  decision: "pass" | "fail" | "ignored";
  reviewer: "automatic" | "user" | "import";
  target?: ProjectAssetReviewTarget;
  issueCodes: string[];
  notes: string;
  width: number | null;
  height: number | null;
  identityChecksum?: string | null;
  layoutPassed?: boolean | null;
  identityConsistencyPassed?: boolean | null;
  ageProportionPassed?: boolean | null;
  fullBodyFootwearPassed?: boolean | null;
  wardrobeContinuityPassed?: boolean | null;
  periodMaterialPassed?: boolean | null;
  cleanlinessWearPassed?: boolean | null;
  paletteConflictPassed?: boolean | null;
  rimHairLightPassed?: boolean | null;
  checkedAt: string;
}

/** Kept as an alias so existing scene-library consumers remain source compatible. */
export type SceneAssetReview = ProjectAssetReview;

export interface ProjectAssetGenerationAttempt {
  id: string;
  projectId: string;
  variantId: string;
  attemptNumber: number;
  provider: string;
  model: string;
  promptPath: string | null;
  outputPath: string;
  checksum: string | null;
  status: "submitted" | "generated" | "reviewing" | "passed" | "failed" | "needs_review";
  review: SceneAssetReview | null;
  isCurrent: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SceneAssetContract {
  projectId: string;
  status: "awaiting_scene_confirmation" | "awaiting_anchor_confirmation" | "approved";
  provider: string;
  model: string;
  promptContractHash: string;
  anchorVariantIds: string[];
  approvedAnchorAttemptIds: string[];
  maxAutoRetries: 1;
  concurrency: 2;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAssetDefinition {
  id: string;
  projectId: string;
  assetKey?: string;
  kind: ProjectAssetKind;
  canonicalName: string;
  aliases: string[];
  tier: ProjectAssetTier;
  /** Display-only story grouping resolved from the project biography/cast material. */
  displayRole?: ProjectCharacterDisplayRole;
  description: string;
  evidence: string[];
  groupProfile: ProjectAssetGroupProfile | null;
  sceneProfile?: SceneAssetProfile | null;
  status: ProjectAssetStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAssetVariant {
  id: string;
  projectId: string;
  assetId: string;
  variantKey?: string;
  variantCode: string;
  variantType: ProjectAssetVariantType;
  label: string;
  description: string;
  generationPrompt: string;
  imagePath: string | null;
  checksum: string | null;
  referencePath: string | null;
  referenceChecksum: string | null;
  sourceSlotId: string | null;
  sceneProfile?: SceneAssetProfile | null;
  review?: SceneAssetReview | null;
  status: ProjectAssetStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAssetOccurrence {
  id: string;
  projectId: string;
  assetId: string;
  variantId: string;
  episodeNumber: number;
  sceneKey: string;
  evidence: string;
  narrativePhase?: string;
  continuityState?: string;
  sourceAuthority?: SceneAssetSourceAuthority;
}

export type ProjectAssetExtractionCategory =
  | "character"
  | "wardrobe"
  | "animal"
  | "scene"
  | "prop";

export type ProjectAssetExtractionStatus =
  | "queued"
  | "extracting"
  | "awaiting_confirmation"
  | "applied"
  | "failed";

export interface ProjectAssetExtractionDraftItem {
  key: string;
  kind: ProjectAssetKind;
  canonicalName: string;
  aliases: string[];
  tier: ProjectAssetTier;
  description: string;
  selected: boolean;
  confidence: number;
  evidence: string[];
  groupProfile: ProjectAssetGroupProfile | null;
  sceneProfile?: SceneAssetProfile | null;
  locationMappingStatus?: "resolved" | "unregistered" | "ambiguous";
  variants: Array<{
    key: string;
    variantCode: string;
    variantType: ProjectAssetVariantType;
    label: string;
    description: string;
    generationPrompt: string;
    sceneProfile?: SceneAssetProfile | null;
    selected: boolean;
  }>;
  occurrences: Array<{
    variantKey: string;
    episodeNumber: number;
    sceneKey: string;
    evidence: string;
    narrativePhase: string;
    continuityState: string;
    sourceAuthority?: SceneAssetSourceAuthority;
  }>;
}

export interface ProjectAssetExtractionPreview {
  sourceFingerprint: string;
  planningVersion: string;
  episodeChecksums: Record<string, string>;
  items: ProjectAssetExtractionDraftItem[];
  warnings: string[];
  summary: {
    episodeCount: number;
    assetCount: number;
    variantCount: number;
    selectedVariantCount: number;
    characterCount: number;
    wardrobeCount: number;
    animalCount: number;
    sceneCount: number;
    propCount: number;
    lowConfidenceCount: number;
  };
}

export interface ProjectAssetExtractionRun {
  id: string;
  projectId: string;
  sourceFingerprint: string;
  status: ProjectAssetExtractionStatus;
  categories: ProjectAssetExtractionCategory[];
  progressCurrent: number;
  progressTotal: number;
  preview: ProjectAssetExtractionPreview | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProjectAssetWorkflowStatus =
  | "analyzing"
  | "awaiting_plan_confirmation"
  | "generating_gate_assets"
  | "awaiting_gate_confirmation"
  | "generating_library"
  | "completed"
  | "needs_attention"
  | "failed";

export type AssetEvidenceSourceKind = "novel" | "script" | "manual" | "import";

export interface AssetEvidenceRef {
  id: string;
  projectId: string;
  workflowRunId: string;
  entityType: "character" | "wardrobe_phase" | "animal" | "scene" | "prop" | "visual_contract";
  entityId: string;
  sourceKind: AssetEvidenceSourceKind;
  sourceDocumentId: string;
  sourceChecksum: string;
  chapterNumber: number | null;
  episodeNumber: number | null;
  sceneKey: string | null;
  startOffset: number | null;
  endOffset: number | null;
  excerpt: string;
  authority: "supplemental" | "performed" | "manual_override" | "imported";
  confidence: number;
  createdAt: string;
}

export interface ProjectVisualContractVersion {
  id: string;
  projectId: string;
  workflowRunId: string;
  version: number;
  medium: "live_action" | "animation" | "mixed";
  audienceStyle: "female_frequency" | "male_frequency" | "neutral";
  era: string;
  region: string;
  seasons: string[];
  climate: string[];
  classResourceGradient: string;
  architectureMaterials: string[];
  wardrobeMaterials: string[];
  craftTechnologyCeiling: string[];
  paletteSystem: Record<string, string[]>;
  sameSceneColorAvoidance: Array<{ characterIds: string[]; forbiddenSharedMainColors: string[] }>;
  cleanlinessWearRules: string[];
  lightingRules: string[];
  negativeConstraints: string[];
  userNotes: string;
  sourceChecksum: string;
  createdAt: string;
  updatedAt: string;
}

export interface CharacterAssetBiography {
  id: string;
  projectId: string;
  workflowRunId: string;
  version: number;
  stableCharacterId: string;
  canonicalName: string;
  aliases: string[];
  gender: "female" | "male" | "nonbinary" | "unknown";
  age: { value: number | null; label: string; provisional: boolean };
  tier: ProjectAssetTier;
  storyRole: string;
  personality: string[];
  desires: string[];
  abilities: string[];
  relationships: Array<{ characterName: string; relationship: string }>;
  growthArc: string;
  keyStateChanges: string[];
  faceShape: string;
  facialFeatures: string[];
  bodyType: string;
  hairstyle: string;
  scarsAndMarkers: string[];
  firstAppearance: { chapterNumber: number | null; episodeNumber: number | null; sceneKey: string | null };
  lastAppearance: { chapterNumber: number | null; episodeNumber: number | null; sceneKey: string | null };
  evidenceIds: string[];
  confidence: number;
  sourceConflicts: string[];
  immutableGenerationTraits: string[];
  mutableGenerationTraits: string[];
  status: "draft" | "confirmed" | "conflict";
  createdAt: string;
  updatedAt: string;
}

export interface WardrobePhase {
  id: string;
  projectId: string;
  workflowRunId: string;
  characterId: string;
  version: number;
  phaseKey: string;
  label: string;
  trigger: string;
  chapterRange: { start: number | null; end: number | null };
  episodeRange: { start: number | null; end: number | null };
  resourceLevel: string;
  actionContext: string[];
  garmentStructure: string[];
  materials: string[];
  palette: string[];
  colorBlockingRatio: string;
  hairMakeupAccessories: string[];
  wearScale: "pristine" | "clean" | "light_wear" | "moderate_wear";
  evidenceIds: string[];
  sourceVariantId: string | null;
  status: "draft" | "confirmed" | "stale";
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAssetSourceConflict {
  id: string;
  entityType: "character" | "wardrobe_phase" | "animal" | "scene" | "prop" | "project";
  entityId: string | null;
  field: string;
  novelEvidenceIds: string[];
  scriptEvidenceIds: string[];
  description: string;
  blocking: boolean;
  resolution: string | null;
}

export interface ProjectAssetWorkflowPlan {
  extractionPreview: ProjectAssetExtractionPreview;
  visualContract: ProjectVisualContractVersion;
  biographies: CharacterAssetBiography[];
  wardrobePhases: WardrobePhase[];
  evidence: AssetEvidenceRef[];
  sourceConflicts: ProjectAssetSourceConflict[];
  selectedSceneAnchorVariantKeys: string[];
  selectedAssetKeys: string[];
  warnings: string[];
}

export interface ProjectAssetWorkflowRun {
  id: string;
  projectId: string;
  status: ProjectAssetWorkflowStatus;
  novelDocumentId: string | null;
  scriptDocumentIds: string[];
  sourceFingerprint: string;
  extractionRunId: string | null;
  plan: ProjectAssetWorkflowPlan | null;
  planConfirmedAt: string | null;
  gateConfirmedAt: string | null;
  progress: {
    analysisCurrent: number;
    analysisTotal: number;
    identityReady: number;
    identityTotal: number;
    sceneAnchorReady: number;
    sceneAnchorTotal: number;
    libraryReady: number;
    libraryTotal: number;
  };
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAssetLibraryImportPreview {
  projectId: string;
  sourceRoot: string;
  files: Array<{
    sourcePath: string;
    destinationPath: string;
    category: "character" | "wardrobe" | "animal" | "scene" | "prop" | "record";
    canonicalName: string;
    variantLabel: string;
    checksum: string;
    width: number | null;
    height: number | null;
    action: "register_in_place" | "link" | "copy" | "skip_duplicate";
  }>;
  summary: Record<"character" | "wardrobe" | "animal" | "scene" | "prop" | "record", number>;
  warnings: string[];
}

export interface ProjectAssetPlan {
  projectId: string;
  sourceDocumentId: string;
  sourceChecksum: string;
  planningVersion: string;
  status: "planned" | "asset_library_ready" | "blocked";
  summary: {
    episodeCount: number;
    assetCount: number;
    variantCount: number;
    readyCount: number;
    blockedCount: number;
  };
  createdAt: string;
  updatedAt: string;
}

export type CharacterCostumeBoardStatus =
  | "needs_generation"
  | "generating"
  | "ready"
  | "validation_failed";

export interface CharacterCostumeBoard {
  id: string;
  projectId: string;
  characterAssetId: string;
  sourceVariantId: string;
  sceneContext: string;
  occasion: WardrobeOccasion;
  optionCount: 5;
  optionDescriptions: string[];
  imagePath: string | null;
  checksum: string | null;
  sourceSlotId: string | null;
  selectedOption: number | null;
  selectedVariantId: string | null;
  status: CharacterCostumeBoardStatus;
  createdAt: string;
  updatedAt: string;
}
export type StoryboardShotStatus =
  | "needs_assets"
  | "ready"
  | "prompt_ready"
  | "queued"
  | "generating"
  | "validating"
  | "generated"
  | "skipped"
  | "failed";

export type StoryboardLineageStatus = "verified" | "manual" | "stale";
export type StoryboardReferenceKind =
  | "eight_panel"
  | "character_staging"
  | "white_model"
  | "line_art";
export interface StoryboardReferenceDelivery {
  kind: StoryboardReferenceKind;
  status: StoryboardShotStatus;
  promptPath: string | null;
  outputPath: string | null;
  validationPath: string | null;
  generationError: string | null;
  generationProvider: "codex" | "grsai" | null;
  generationProgress: number;
  stagingFrames: StoryboardStagingFrame[];
  updatedAt: string;
}
export type StoryboardShotCountPolicy =
  | "adaptive"
  | "fixed-2-dialogue-gated-third"
  | "fixed-3-4-dialogue-gated-fifth";

export interface StoryboardAssetSlot {
  id: string;
  scopeId: string;
  scopeKind: StoryboardScopeKind;
  scopeCode: string;
  projectId: string;
  episodeId: string;
  episodeNumber: number;
  entityName: string;
  locationId: string | null;
  characterId: string | null;
  characterLookId: string | null;
  lookCode: string | null;
  lookLabel: string | null;
  lookOccasion: WardrobeOccasion | null;
  kind: StoryboardAssetKind;
  state: StoryboardAssetState;
  imagePath: string | null;
  imageChecksum: string | null;
  generationPromptPath: string | null;
  generationError: string | null;
  generationProvider: "codex" | "grsai" | null;
  providerTaskId: string | null;
  generationProgress: number;
  inheritedFromSlotId: string | null;
  inheritedFromEpisode: number | null;
  projectAssetVariantId: string | null;
  boundProjectAssetVariantId: string | null;
  assetClass:
    | "individual"
    | "cohesive_ensemble"
      | "crowd"
      | "costume_board"
      | "scene"
    | "prop"
    | null;
  assetProfile: Record<string, unknown> | null;
  costumeBoardId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoryboardStagingFrame {
  id: string;
  sceneIndex: number;
  sceneName: string;
  timeRange: string;
  characterNames: string[];
  propNames: string[];
  promptPath: string | null;
  outputPath: string | null;
  validationPath: string | null;
  status: "pending" | "generating" | "generated" | "failed";
  error: string | null;
}

export interface StoryboardShot {
  id: string;
  scopeId: string;
  scopeKind: StoryboardScopeKind;
  scopeCode: string;
  projectId: string;
  episodeId: string;
  episodeNumber: number;
  shotNumber: number;
  breakdownMode: "15s" | "30s";
  referenceKind: StoryboardReferenceKind | null;
  referenceDeliveries: StoryboardReferenceDelivery[];
  title: string;
  sourceText: string;
  compiledPromptText: string | null;
  compiledPromptChecksum: string | null;
  compiledPromptSourceChecksum: string | null;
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
  lineageStatus: StoryboardLineageStatus;
  lineageError: string | null;
  sourceArtifactId: string | null;
  sourceArtifactVersion: number | null;
  sourceArtifactChecksum: string | null;
  sourceScriptPath: string | null;
  sourceScriptSha256: string | null;
  breakdownArtifactId: string | null;
  breakdownArtifactVersion: number | null;
  breakdownArtifactChecksum: string | null;
  stagingFrames: StoryboardStagingFrame[];
  assetSlotIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface StoryboardAutomationSettings {
  projectId: string;
  enabled: boolean;
  promptOutputRoot: string;
  groupSize: number;
  breakdownMode: "15s" | "30s";
  shotCountPolicy: StoryboardShotCountPolicy;
  assetProvider: "grsai";
  storyboardProvider: "grsai";
  createdAt: string;
  updatedAt: string;
}

export interface Asset {
  id: string;
  taskId: string;
  kind: "primary" | "blocking" | "character" | "animal" | "scene" | "prop";
  sceneKey: string | null;
  entityName: string | null;
  characterId: string | null;
  characterLookId: string | null;
  assetName: string | null;
  referenceRole: EnsembleBlockingArtifactRole | null;
  path: string;
  sortOrder: number;
}

export type EnsembleBlockingMethod = "scene_marked";
export type EnsembleBlockingArtifactRole =
  | "topdown_scene"
  | "annotated_topdown"
  | "cinematic_still"
  | "character_index";

export interface EnsembleCharacterCode {
  projectId: string;
  canonicalName: string;
  code: string;
  createdAt: string;
}

export interface EnsembleBlockingArtifact {
  role: EnsembleBlockingArtifactRole;
  path: string;
  checksum: string;
  width?: number;
  height?: number;
}

export interface EnsembleReferencePackage {
  id: string;
  unitId: string;
  method: EnsembleBlockingMethod;
  version: number;
  sourceChecksum: string;
  status: "queued" | "running" | "needs_login" | "failed" | "ready" | "stale";
  artifacts: EnsembleBlockingArtifact[];
  spatialPlan: Record<string, unknown> | null;
  receipt: Record<string, unknown> | null;
  qcErrors: string[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnsembleBlockingAutomationRun {
  id: string;
  unitId: string;
  method: EnsembleBlockingMethod;
  packageId: string;
  status: "queued" | "running" | "needs_login" | "failed" | "completed";
  stage: string;
  progress: number;
  resumeToken: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export type EnsembleBlockingStatus =
  | "required"
  | "blueprint_ready"
  | "generating"
  | "exported"
  | "analyzed"
  | "approved"
  | "stale";

export interface BlockingCharacter {
  canonicalName: string;
  assetSlotId: string | null;
  entityKind?: "character" | "animal";
  zone: "left" | "center" | "right";
  x: number;
  y: number;
  z: number;
  yaw: number;
  gazeTarget: string | null;
  pose: "standing" | "sitting" | "crouching" | "kneeling" | "lying";
  supportObject: string | null;
  keyDistances: Record<string, number>;
  identityColor: string;
  sourceTimeRange?: string | null;
  placementSource?: "keyframe_composition" | "opening_position" | "script_derived" | "director_confirmation_required";
  placementConfidence?: "prompt_exact" | "prompt_derived" | "director_confirmation_required";
  evidence?: string[];
  needsDirectorConfirmation?: boolean;
}

export interface BlockingManifest {
  version: 1 | 2;
  sceneKey: string;
  sceneName: string;
  plannerVersion?: string;
  sourcePromptChecksum?: string;
  sourceTimeRange?: string | null;
  sourceSections?: Array<{
    module: "人物位置" | "构图" | "人物动作" | "剧本";
    timeRange: string | null;
    excerpt: string;
  }>;
  sceneDescription?: string;
  anchors?: Array<{
    name: string;
    x: number;
    z: number;
    evidence: string;
  }>;
  warnings?: string[];
  characters: BlockingCharacter[];
  camera: {
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
    focalLengthMm: number;
    aspectRatio: "9:16";
    framing: "wide" | "medium_wide";
  };
}

export interface ShotSpatialProjection {
  timeRange: string;
  sceneKey: string;
  cameraLabel: string;
  characters: Array<{
    canonicalName: string;
    horizontal: "left" | "center" | "right";
    depth: "foreground" | "midground" | "background";
    visibility: "visible" | "occluded" | "offscreen";
    occludedBy: string | null;
    gazeDirection: string;
  }>;
  worldLightScreenSide: "left" | "right" | "front" | "back";
}

export interface EnsembleBlockingAnalysis {
  globalStructure: string;
  fixedRelations: string[];
  confusingCharacters: string[];
  conversionRules: string[];
  validationErrors: string[];
}

export interface EnsembleBlockingUnit {
  id: string;
  scopeId: string;
  projectId: string;
  episodeId: string;
  episodeNumber: number;
  shotId: string;
  shotNumber: number;
  sceneKey: string;
  sceneIndex: number;
  sceneName: string;
  timeRange: string;
  triggerCastCount: number;
  characterNames: string[];
  propNames: string[];
  sourceChecksum: string;
  blueprintPath: string | null;
  manifestPath: string | null;
  referencePreviewPath: string | null;
  selectedMethod: EnsembleBlockingMethod;
  selectedPackageId: string | null;
  packages: EnsembleReferencePackage[];
  characterCodes: Record<string, string>;
  automationRun: EnsembleBlockingAutomationRun | null;
  manifest: BlockingManifest | null;
  analysis: EnsembleBlockingAnalysis | null;
  projections: ShotSpatialProjection[];
  status: EnsembleBlockingStatus;
  forced: boolean;
  error: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PlatformAssetReferenceMode = "audio_subject" | "image";
export type PlatformAssetRegistryStatus =
  | "pending"
  | "reused"
  | "uploaded";

export interface PlatformAssetRegistry {
  id: string;
  projectId: string;
  platform: Platform;
  accountId: PlatformAccountId;
  kind: Asset["kind"];
  entityName: string;
  characterLookId: string | null;
  referenceMode: PlatformAssetReferenceMode;
  checksum: string;
  localPath: string;
  remoteName: string;
  status: PlatformAssetRegistryStatus;
  createdAt: string;
  updatedAt: string;
}

export interface GenerationParams {
  executionBackend?: "canvas" | "cli";
  model?: string;
  aspectRatio?: string;
  duration?: number;
  resolution?: string;
  omittedReferenceNames?: string[];
  workflow?: "agent_2_0_15s" | "video_2_5_30s";
  referenceMode?: "全能参考";
  wardrobeBindings?: Array<{
    characterId: string;
    characterName: string;
    characterLookId: string;
    lookCode: string;
    lookLabel: string;
    checksum: string;
    imagePath: string;
    plannerVersion: string;
    reason: string;
  }>;
  fixedReferenceAssetName?: string;
}

export interface GenerationTask {
  id: string;
  scopeId: string | null;
  scopeKind: StoryboardScopeKind | null;
  scopeCode: string | null;
  projectId: string;
  episodeId: string;
  episodeNumber: number;
  shotNumber: number;
  prompt: string;
  mode: "image_to_video";
  platform: PlatformChoice;
  assignedPlatform: Platform | null;
  jimengAccountId: JimengAccountId;
  xiaoyunqueAccountId: XiaoyunqueAccountId;
  status: TaskStatus;
  params: GenerationParams;
  version: number;
  retryCount: number;
  maxRetries: number;
  nextRetryAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  remoteId: string | null;
  remoteUrl: string | null;
  outputPath: string | null;
  assets: Asset[];
  createdAt: string;
  updatedAt: string;
}

export type PlatformAccountBackend = "cli" | "canvas";
export type PlatformAccountCanvasMode = "none" | "mirror" | "fixed";

export interface PlatformAccount {
  id: string;
  projectId: string;
  platform: Platform;
  accountKey: string;
  displayName: string;
  backend: PlatformAccountBackend;
  canvasMode: PlatformAccountCanvasMode;
  enabled: boolean;
  sortOrder: number;
  expectedOAuthIdentity: string | null;
  points: number | null;
  membershipExpiresOn: string | null;
  monthlyPointsResetDay: number | null;
  monthlyPointsResetTime: string | null;
  pointsUpdatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ShotVideoRevisionStatus =
  | "rewriting"
  | "validating"
  | "queued"
  | "generating"
  | "candidate_ready"
  | "approved"
  | "rejected"
  | "needs_reconcile"
  | "failed";

export interface ShotVideoRevision {
  id: string;
  projectId: string;
  episodeId: string;
  episodeNumber: number;
  scopeId: string;
  shotId: string;
  shotNumber: number;
  baseTaskId: string | null;
  candidateTaskId: string | null;
  instruction: string;
  idempotencyKey: string;
  requestedPlatform: Platform;
  requestedAccountKey: string;
  status: ShotVideoRevisionStatus;
  authoredPrompt: string | null;
  compiledPrompt: string | null;
  promptChecksum: string | null;
  assetSnapshot: Array<{
    id: string;
    kind: Asset["kind"];
    path: string;
    checksum: string | null;
    sortOrder: number;
  }>;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EditBoardVideoVersion {
  taskId: string;
  title: string;
  version: number;
  platform: Platform | null;
  accountKey: string;
  status: TaskStatus;
  prompt: string;
  remoteUrl: string | null;
  videoUrl: string | null;
  archived: boolean;
  offline: boolean;
  checksum: string | null;
  size: number | null;
  durationSec: number | null;
  downloadedAt: string | null;
}

export interface EditBoardShotSlot {
  shotId: string;
  scopeId: string;
  episodeId: string;
  episodeNumber: number;
  shotNumber: number;
  title: string;
  sourceText: string;
  current: EditBoardVideoVersion | null;
  candidate: EditBoardVideoVersion | null;
  versions: EditBoardVideoVersion[];
  revision: ShotVideoRevision | null;
}

export interface EditBoardEpisode {
  episodeId: string;
  episodeNumber: number;
  slots: EditBoardShotSlot[];
}

export interface EditBoard {
  projectId: string;
  projectName: string;
  accounts: PlatformAccount[];
  episodes: EditBoardEpisode[];
  pendingAssociationCount: number;
}

export interface Batch {
  id: string;
  projectId: string;
  name: string;
  status: BatchStatus;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  total: number;
  active: number;
  finished: number;
  failed: number;
}

export interface PlatformSession {
  platform: Platform;
  status: PlatformStatus;
  maxConcurrency: number;
  activeCount: number;
  lastCheckedAt: string | null;
  message: string | null;
}

export interface SubmissionAuditCheck {
  id: string;
  label: string;
  passed: boolean;
  message: string;
}

export interface SubmissionAuditResult {
  passed: boolean;
  checks: SubmissionAuditCheck[];
  promptHash: string;
  screenshotPath: string | null;
}

export interface SubmissionAudit extends SubmissionAuditResult {
  id: string;
  taskId: string;
  platform: Platform;
  createdAt: string;
}

export interface DashboardData {
  projects: Project[];
  episodes: Episode[];
  tasks: GenerationTask[];
  batches: Batch[];
  platforms: PlatformSession[];
  storyboardShots: StoryboardShot[];
  storyboardScopes: StoryboardScope[];
  storyboardAssetSlots: StoryboardAssetSlot[];
  ensembleBlockingUnits: EnsembleBlockingUnit[];
  characterIdentities: CharacterIdentity[];
  characterLooks: CharacterLook[];
  shotCharacterLookAssignments: ShotCharacterLookAssignment[];
  wardrobePlans: WardrobePlan[];
  projectAssetPlans: ProjectAssetPlan[];
  projectAssetDefinitions: ProjectAssetDefinition[];
  projectAssetVariants: ProjectAssetVariant[];
  projectAssetOccurrences: ProjectAssetOccurrence[];
  characterCostumeBoards: CharacterCostumeBoard[];
  storyboardAutomationSettings: StoryboardAutomationSettings[];
  submissionAudits: SubmissionAudit[];
  platformAssets: PlatformAssetRegistry[];
  roughCuts: RoughCutBatch[];
  roughCutSettings: RoughCutSettings[];
  subtitleEraseSettings: SubtitleEraseSettings[];
  subtitleEraseJobs: SubtitleEraseJob[];
  captionSettings: CaptionSettings[];
  captionJobs: CaptionJob[];
  writing: {
    configuredProjects: number;
    awaitingHuman: number;
    approvedEpisodes: number;
    staleArtifacts: number;
    legacyArtifacts: number;
  };
  settings: {
    simulationMode: boolean;
    jimengBackend: "canvas" | "cli";
    xiaoyunqueBackend: "canvas" | "cli";
    retryLimit: number;
    jimengCanvasUrl: string;
    jimengPromptPrefix: string;
    jimengAccount2Name: string;
    jimengAccount2EnabledAt: string | null;
    xiaoyunqueAccount1Name: string;
    xiaoyunqueAccount2Name: string;
    xiaoyunqueAccount1ResetDay: number | null;
    xiaoyunqueAccount2ResetDay: number | null;
    xiaoyunqueAccount1ResetHour: number;
    xiaoyunqueAccount2ResetHour: number;
  };
}

export type RoughCutBatchStatus =
  | "waiting"
  | "analyzing"
  | "building"
  | "preview_ready"
  | "installed"
  | "paused_external_edit"
  | "locked"
  | "failed";

export interface RoughCutSettings {
  projectId: string;
  enabled: boolean;
  draftRoot: string;
  groupSize: 1;
  refreshMode: "per_episode";
  versionPolicy: "latest_downloaded";
  trimMode: "concat_full_clips";
  analysisModel: string;
  installConfirmed: boolean;
  draftNameOverride: string;
  createdAt: string;
  updatedAt: string;
}

export interface RoughCutMissingEpisode {
  episodeNumber: number;
  missingShots: number[];
  reason: string;
}

export interface RoughCutBatch {
  id: string;
  projectId: string;
  batchStart: number;
  batchEnd: number;
  draftName: string;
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
  items?: RoughCutItem[];
  createdAt: string;
  updatedAt: string;
}

export interface RoughCutItem {
  id: string;
  batchId: string;
  taskId: string;
  episodeNumber: number;
  shotNumber: number;
  sourcePath: string;
  originalSourcePath: string;
  subtitleEraseJobId: string | null;
  subtitleErased: boolean;
  checksum: string;
  sourceDurationSec: number;
  keepStartSec: number;
  keepEndSec: number;
  confidence: number;
  reasons: string[];
  manualReview: boolean;
  axisReviewStatus: "not_reviewed" | "confirmed";
  axisCorrections: RoughCutAxisCorrection[];
  editSegments: RoughCutEditSegment[];
  analyzerKey: string;
  timelineStartSec: number;
  timelineEndSec: number;
  createdAt: string;
  updatedAt: string;
}

export interface RoughCutAxisCorrection {
  sourceStartSec: number;
  sourceEndSec: number;
  mirrorHorizontal: true;
  reason: string;
  confidence: number;
  reviewedBy: "codex_desktop" | "manual";
  verifiedAt: string;
}

export interface RoughCutEditSegment {
  sourceStartUs?: number;
  sourceEndUs?: number;
  sourceStartSec: number;
  sourceEndSec: number;
  speed?: number;
  mirrorHorizontal: boolean;
  reasons: string[];
}

export type SubtitleEraseJobStatus =
  | "pending_detection"
  | "detecting"
  | "no_subtitles"
  | "awaiting_confirmation"
  | "needs_review"
  | "waiting_login"
  | "uploading"
  | "processing"
  | "downloading"
  | "needs_reconcile"
  | "completed"
  | "failed";

export interface SubtitleEraseSettings {
  projectId: string;
  enabled: boolean;
  autoSubmitConfirmed: boolean;
  detectionModel: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubtitleEraseJob {
  id: string;
  projectId: string;
  taskId: string;
  episodeNumber: number;
  shotNumber: number;
  sourcePath: string;
  sourceChecksum: string;
  sourceDurationSec: number;
  status: SubtitleEraseJobStatus;
  detectedHasSubtitles: boolean | null;
  detectionConfidence: number;
  detectionReasons: string[];
  detectionKey: string;
  remoteTaskId: string | null;
  processedPath: string | null;
  processedChecksum: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CaptionJobStatus =
  | "queued"
  | "recognizing"
  | "auditing"
  | "needs_manual"
  | "ready"
  | "applied"
  | "verified"
  | "failed";

export type CaptionIssueSeverity = "error" | "warning";

export interface CaptionIssue {
  code: string;
  severity: CaptionIssueSeverity;
  cueIndex: number | null;
  message: string;
  actual?: string;
  expected?: string;
}

export interface CaptionCue {
  index: number;
  text: string;
  startSec: number;
  endSec: number;
  speaker?: string | null;
  fontSize?: number | null;
  lineCount?: number | null;
  positionChanged?: boolean;
  shadowEnabled?: boolean | null;
  safeAreaContained?: boolean | null;
  recognitionCueId?: string | null;
  recognitionStartSec?: number | null;
  recognitionEndSec?: number | null;
  speechStartSec?: number | null;
  speechEndSec?: number | null;
  alignmentVerified?: boolean | null;
}

export interface CaptionSettings {
  projectId: string;
  enabled: boolean;
  executionMode: "codex_desktop";
  recognitionSource: "jianying_speech_recognition";
  scriptRoot: string;
  portraitFontSize: 12;
  landscapeFontSize: 6;
  rulesVersion: string;
  createdAt: string;
  updatedAt: string;
}

export interface CaptionJob {
  id: string;
  projectId: string;
  roughCutBatchId: string | null;
  episodeNumber: number;
  draftName: string;
  draftPath: string;
  scriptPath: string;
  orientation: "portrait" | "landscape";
  status: CaptionJobStatus;
  recognitionCueCount: number;
  issueCount: number;
  issues: CaptionIssue[];
  workOrderPath: string;
  promptPath: string;
  reportPath: string | null;
  codexDeepLink: string;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskInput {
  projectId: string;
  scopeId?: string | null;
  episodeNumber: number;
  shotNumber: number;
  prompt: string;
  platform?: PlatformChoice;
  jimengAccountId?: JimengAccountId;
  xiaoyunqueAccountId?: XiaoyunqueAccountId;
  primaryReference?: string;
  supplementalReferences?: Array<{
    kind: "blocking" | "character" | "animal" | "scene" | "prop";
    entityName?: string;
    sceneKey?: string;
    path: string;
  }>;
  params?: GenerationParams;
}

export const WRITING_STAGES = [
  "source_scope_scan",
  "source_index",
  "script_calibration",
  "story_bible",
  "story_kernel",
  "conflict_architecture",
  "season_architecture",
  "architecture_review",
  "adaptation_strategy",
  "unit_outline",
  "cross_unit_review",
  "episode_outline",
  "episode_scene_plan",
  "single_episode_write",
  "five_episode_write",
  "adaptation_review",
  "revision",
  "continuity_update",
  "shot_breakdown",
] as const;

export type WritingStage = (typeof WRITING_STAGES)[number];
export type WritingRunStatus =
  | "queued"
  | "running"
  | "validating"
  | "awaiting_human"
  | "approved"
  | "failed";
export type WritingArtifactStatus =
  | "awaiting_human"
  | "approved"
  | "changes_requested"
  | "legacy"
  | "stale";
export type WritingArtifactKind =
  | "builder_document"
  | "source_scope_proposal"
  | "source_index"
  | "event_graph"
  | "calibration"
  | "mainline_ledger"
  | "transition_snapshot"
  | "canon"
  | "canon_override"
  | "story_kernel"
  | "conflict_architecture"
  | "season_plan"
  | "review_architecture"
  | "adaptation_strategy"
  | "unit_outline"
  | "cross_unit_review"
  | "root_cause_diagnosis"
  | "episode_outline"
  | "episode_scene_plan"
  | "episode_script"
  | "episode_batch"
  | "ledger_delta"
  | "review_story"
  | "review_continuity"
  | "review_production"
  | "review_market"
  | "continuity_ledger"
  | "shot_breakdown"
  | "export_bundle";

export interface AdaptationConfig {
  projectId: string;
  seasonNumber: number;
  seasonEpisodeCount: number;
  sourceChapterStart: number;
  sourceChapterEnd: number;
  seasonTotalSec: number;
  frozenThroughEpisode: number;
  batchSize: number;
  minNewEpisodeSec: number;
  maxNewEpisodeSec: number;
  format: string;
  genreMode: string;
  theme: string;
  sourceFidelityMode: "close" | "balanced" | "free";
  targetChaptersPerEpisode: number;
  maxChaptersPerEpisode: number;
  discoveryChapterStart: number;
  discoveryChapterEnd: number;
  selectedSourceEnd: number | null;
  excludedChapterRanges: Array<{ start: number; end: number }>;
  priorSeasonPolicy: "inherit" | "identity_only" | "none";
  targetEpisodeSec: number;
  actionGranularity: "light" | "shootable_medium" | "director_detailed";
  ensemblePolicy: "per_episode" | "conflict_arc_continuous" | "three_of_five";
  majorConflictArcMinEpisodes: number;
  majorConflictArcMaxEpisodes: number;
  sidePlotPolicy: "preserve_all" | "mainline_full_side_selective" | "strong_events_only";
  contractRevision: "toonflow-hybrid-v3" | "dramaflow-season-v4" | "script-builder-v1";
  createdAt: string;
  updatedAt: string;
}

export interface SourceBeat {
  sourceBeatId: string;
  paragraphIndex: number;
  sourceText: string;
  characters: string[];
  locations: string[];
  conflict: string | null;
  resourceChange: string | null;
  visualPotential: string | null;
  downstreamCause: string | null;
}

export interface SourceChapterCard {
  id: string;
  documentId: string;
  chapterNumber: number;
  title: string;
  startOffset: number;
  endOffset: number;
  checksum: string;
  inSeasonRange: boolean;
  beats: SourceBeat[];
}

export type StoryEventEdgeType =
  | "causes"
  | "enables"
  | "blocks"
  | "foreshadows"
  | "pays_off"
  | "contradicts"
  | "duplicates"
  | "same_arc"
  | "requires_state";

export interface SourceSpan {
  id: string;
  projectId: string;
  graphVersion: number;
  sourceDocumentId: string;
  chapterNumber: number;
  sourceBeatIds: string[];
  paragraphStart: number;
  paragraphEnd: number;
  sourceText: string;
  checksum: string;
}

export interface StoryEvent {
  id: string;
  projectId: string;
  graphVersion: number;
  eventKey: string;
  sourceSpanIds: string[];
  chapterStart: number;
  chapterEnd: number;
  threadIds: string[];
  participants: string[];
  protagonistRelevance: "direct" | "causal" | "context" | "none";
  protagonistCausalDistance: 0 | 1 | 2 | 3;
  evidenceQuote: string;
  trigger: string;
  actorGoal: string;
  action: string;
  obstacle: string;
  result: string;
  cost: string | null;
  stateChanges: Array<{
    entity: string;
    field: string;
    before: string | null;
    after: string;
  }>;
  informationRevealed: string[];
  visualPotential: string;
  productionComplexity: "low" | "medium" | "high";
  adaptationRecommendation: "keep" | "compress" | "merge" | "reorder" | "rewrite" | "delete" | "transfer_function";
  atomicityVerified: boolean;
  selectionTier: "core" | "support" | "context";
  confidence: number;
  status: "candidate" | "verified" | "rejected";
}

export interface StoryKernel {
  oneSentenceCore: string;
  protagonist: string;
  uniqueMethod: string;
  opposingForce: string;
  externalGoal: string;
  coreEmotionalNeed: string;
  positiveValue: string;
  negativeValue: string;
  seasonFailureCost: string;
  endingTransformation: string;
}

export interface FourActBeat {
  beatNumber: number;
  act: "起" | "承" | "转" | "合";
  name: string;
  episodeRange: [number, number];
  event: string;
  protagonistAction: string;
  audienceExpectation: string;
  emotionalEffect: string;
  sourceEventIds: string[];
}

export interface MacroEvent {
  macroEventId: string;
  title: string;
  sourceChapterStart: number;
  sourceChapterEnd: number;
  protagonistGoal: string;
  cause: string;
  escalation: string[];
  climax: string;
  result: string;
  aftermath: string;
  conflictArcIds: string[];
  sourceSpanIds: string[];
}

export interface ConflictBeat {
  phase: "ignite" | "escalate" | "turn" | "cost" | "climax" | "handoff";
  episode: number;
  action: string;
  counteraction: string;
  stateChange: string;
}

export interface ConflictArc {
  conflictId: string;
  macroEventId: string;
  protagonistWant: string;
  opposingWant: string;
  contestedObject: string;
  cannotBothWinBecause: string;
  startEpisode: number;
  deadlineEpisode: number;
  closureProof: string;
  beats: ConflictBeat[];
}

export interface ConflictRelay {
  macroEventId: string;
  closingConflictId: string;
  closureProof: string;
  nextConflictId: string;
  nextConflictSeed: string;
  ignitionMechanism: string;
  handoffEpisode: number;
}

export interface AudienceEmotionRide {
  episode: number;
  coreEmotion: string;
  auxiliaryEmotion: string;
  expectationBuilt: string;
  pressureAmplified: string;
  expectationBreak: string;
  visiblePayoff: string;
}

export interface DialogueSourceEntry {
  speaker: string;
  scriptLine: string;
  mode: "exact" | "light_edit" | "adapted" | "new_bridge";
  sourceChapter: number | null;
  sourceSpanId: string | null;
  sourceLine: string | null;
  changeReason: string | null;
}

export interface EpisodeScenePlan {
  episode: number;
  targetSeconds: number;
  dominantDramaticQuestion: string;
  coreEmotion: string;
  sourceChapterStart: number;
  sourceChapterEnd: number;
  sourceSpanIds: string[];
  dialoguePreserveList: DialogueSourceEntry[];
  scenes: Array<{
    sceneId: string;
    location: string;
    timeOfDay: string;
    characterWant: string;
    resistance: string;
    action: string;
    counteraction: string;
    informationChange: string;
    emotionChange: string;
    propState: string;
    stateChange: string;
    nextCausalLink: string;
    sourceSpanIds: string[];
  }>;
  nextEpisodeObligation: string;
}

export interface MarketScoreDimension {
  key: "opening" | "completion" | "lane" | "compliance" | "ai_production" | "follow_through" | "lifecycle";
  label: string;
  weight: number;
  score: number;
  grade: "S" | "A" | "B" | "C";
  standard: string;
  evidence: Array<{ episode: number; sceneRef: string; quote: string; textPath: string }>;
  diagnosis: string;
  passed: boolean;
  modificationPlan: string | null;
  mustPreserve: string[];
}

export interface ReviewModificationPlan {
  targetLayer: "script" | "scene_plan" | "unit_outline" | "adaptation_strategy" | "season_plan";
  priority: number;
  episodes: number[];
  issueIds: string[];
  change: string;
  mustPreserve: string[];
}

export interface MarketScorecard {
  revision: "hongguo-market-2026-08-r1";
  batchStart: number;
  batchEnd: number;
  totalScore: number;
  grade: "S" | "A" | "B" | "C";
  verdict: "pass" | "revise" | "block";
  dimensions: MarketScoreDimension[];
  weakestDimension: string;
  priorityOrder: string[];
  modificationPlans: ReviewModificationPlan[];
}

export interface StoryEventEdge {
  id: string;
  projectId: string;
  graphVersion: number;
  fromEventId: string;
  toEventId: string;
  type: StoryEventEdgeType;
  evidence: string;
  evidenceSpanIds: string[];
  evidenceQuote: string;
  confidence: number;
}

export interface StoryThread {
  id: string;
  projectId: string;
  graphVersion: number;
  name: string;
  kind: "mainline" | "relationship" | "resource" | "ability" | "antagonist" | "mystery";
  ownerCharacters: string[];
  eventIds: string[];
  status: "active" | "closed" | "deleted_from_adaptation";
  premise: string;
}

export interface StoryKeyEvent {
  id: string;
  projectId: string;
  graphVersion: number;
  eventId: string;
  priority: number;
  seasonFunction: string;
  selectionReason: string;
  targetEpisodeRange: [number, number];
}

export interface StoryCausalLink {
  id: string;
  projectId: string;
  graphVersion: number;
  fromEventId: string;
  toEventId: string;
  relation: "causes" | "enables" | "blocks" | "requires_state";
  sourceStateCreated: string;
  targetStateRequired: string;
  mechanism: string;
  counterfactualTest: {
    withoutFromEvent: string;
    expectedImpactOnTarget: string;
    passes: true;
  };
  evidenceSpanIds: string[];
  evidenceQuote: string;
  notMerelySequential: true;
  confidence: number;
}

export interface StorySeedAsset {
  id: string;
  projectId: string;
  graphVersion: number;
  elementType: "prop" | "dialogue" | "action";
  element: string;
  introductionEventId: string;
  introductionBeat: string;
  introductionSpanIds: string[];
  introductionQuote: string;
  payoffEventId: string | null;
  payoffBeat: string | null;
  payoffSpanIds: string[];
  payoffQuote: string | null;
  function: "problem_solution" | "emotional_impact" | "identity_reversal" | "threat_escalation" | "world_reveal" | "aftertaste";
  status: "Linked" | "Unlinked";
  gapChapters: number | null;
  redWarning: string | null;
}

export interface StoryTempoModel {
  actionDensity: number[];
  internalArcs: { 张煜: number[]; 沈酥月: number[] };
  valueAxes: { 张煜: string; 沈酥月: string };
  segmentEvidence: Array<{
    segment: number;
    chapterStart: number;
    chapterEnd: number;
    externalConflict: string;
    zhangYuShift: string;
    shenSuyueShift: string;
    evidenceEventIds: string[];
  }>;
  pacingDiagnosis: string;
}

export interface StoryMacroEvent {
  id: string;
  projectId: string;
  graphVersion: number;
  title: string;
  chapterStart: number;
  chapterEnd: number;
  sourceEventIds: string[];
  sourceSpanIds: string[];
  participants: string[];
  protagonistRelevance: "direct" | "causal" | "unrelated";
  protagonistReason: string;
  boundaryReason: string;
  completeEvent: {
    setup: string;
    trigger: string;
    protagonistGoal: string;
    opposition: string;
    escalation: string[];
    choice: string;
    climax: string;
    outcome: string;
    aftermath: string;
  };
  stateChanges: {
    character: string[];
    relationship: string[];
    resource: string[];
    ability: string[];
    information: string[];
  };
  plotAdvance: string;
  conflictSystem: {
    protagonistWant: string;
    opposingForceType: "character" | "nature" | "resource" | "time" | "relationship" | "institution" | "mixed";
    pressureCarriers: string[];
    counterWant: string;
    contestedStake: string;
    whyBothCannotWin: string;
    pressureActions: string[];
    protagonistChoice: string;
    reversalOpportunity: string;
    visibleReactionTarget: string;
    residualConsequence: string;
  };
  supportingCharacterFunctions: Array<{
    characterName: string;
    relationToProtagonists: string;
    functions: MainlineCharacterFunction[];
    externalWant: string;
    concreteInteraction: string;
    mainlineChange: string;
    removalCounterfactual: string;
  }>;
  gratificationEngine: {
    oppression: string;
    audienceMisread: string;
    protagonistLeverage: string;
    reversal: string;
    visibleReaction: string;
    pricePaid: string;
  };
  comedyEngine: {
    setup: string;
    characterCollision: string;
    visiblePunchline: string;
    storyFunction: string;
  } | null;
  audienceValue: {
    gratification: string[];
    emotionalPayoff: string[];
    hook: string;
    weaknessRisks: string[];
  };
  scores: Record<string, number> & { total: number };
  adaptationRecommendation: "keep" | "compress" | "merge" | "rewrite" | "delete";
}

export type MainlineCharacterFunction =
  | "opposes_goal"
  | "forces_choice"
  | "costly_help"
  | "information_leverage"
  | "resource_leverage"
  | "relationship_pressure"
  | "payoff_witness"
  | "seed_payoff_carrier"
  | "legacy_closure"
  | "comedy_collision";

export interface StoryMacroSelection {
  macroEventId: string;
  rank: number;
  coverageRole: "opening" | "escalation" | "midpoint" | "crisis" | "climax" | "ending" | "support";
  seasonFunction: string;
  selectionReason: string;
  proposedEpisodeCount: number;
}

export interface StoryMacroOmission {
  sourceEventId: string;
  reason: "unrelated_to_protagonists" | "repetitive" | "expository" | "duplicate_function" | "non_visual" | "production_cost" | "continuity_conflict";
  explanation: string;
  functionTransferredToMacroEventId: string | null;
}

export interface AnimalFunctionTransfer {
  id: string;
  projectId: string;
  graphVersion: number;
  sourceAnimal: string;
  disposition: "preserve_permanent" | "wild_only" | "delete_identity";
  functions: string[];
  transferTo: string[];
  sourceEventIds: string[];
  approvalRequired: boolean;
  approvalStatus: "not_required" | "pending" | "approved" | "rejected";
  approvalArtifactId: string | null;
}

export interface AdaptationDecisionV2 {
  id: string;
  projectId: string;
  graphVersion: number;
  eventId: string;
  treatment: AdaptationTreatment | "compress" | "reorder" | "transfer_function";
  protagonistImpact: string;
  deletionCounterfactual: string;
  lostInformation: string[];
  migratedToEventIds: string[];
  targetEpisodes: number[];
  reason: string;
  approvalRequired: boolean;
}

export interface EntityStateSnapshot {
  id: string;
  projectId: string;
  graphVersion: number;
  afterEpisode: number;
  sourceArtifactId: string | null;
  characters: Array<{ name: string; state: Record<string, string | number | boolean | null> }>;
  relationships: Array<{ from: string; to: string; state: string; evidence: string }>;
  resources: Array<{ name: string; amount: string; condition: string; evidence: string }>;
  locations: Array<{ name: string; state: string; evidence: string }>;
  activeThreads: Array<{ threadId: string; state: string; deadlineEpisode: number | null }>;
  openHooks: Array<{ hookId: string; setup: string; deadlineEpisode: number | null }>;
  canonConflicts: Array<{ id: string; evidence: string; resolution: string }>;
}

export interface EpisodeEventAllocation {
  id: string;
  projectId: string;
  graphVersion: number;
  episodeNumber: number;
  eventId: string;
  treatment: AdaptationDecisionV2["treatment"];
  dramaticFunction: string;
  sourceOrder: number;
}

export type WritingIssueSeverity = "blocking" | "major" | "minor";
export type WritingIssueStatus = "open" | "fixed" | "waived" | "reopened";

export interface WritingIssue {
  id: string;
  projectId: string;
  artifactId: string;
  reviewId: string | null;
  role: "story" | "continuity" | "production" | "market" | "human";
  severity: WritingIssueSeverity;
  status: WritingIssueStatus;
  episodeNumber: number | null;
  eventId: string | null;
  sceneRef: string | null;
  evidence: string;
  rule: string;
  proposedFix: string;
  resolvedInArtifactId: string | null;
  verifier: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WritingMemory {
  id: string;
  projectId: string;
  isolationKey: string;
  kind:
    | "source_evidence"
    | "canon_fact"
    | "character_voice"
    | "approved_episode"
    | "review_lesson"
    | "user_decision";
  content: string;
  summary: string;
  terms: string[];
  sourceArtifactId: string | null;
  sourceDocumentId: string | null;
  episodeNumber: number | null;
  approved: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AdaptationTreatment =
  | "keep"
  | "merge"
  | "advance"
  | "rewrite"
  | "original"
  | "delete";

export interface AdaptationLedger {
  sourceBeatId: string;
  episodeNumbers: number[];
  treatment: AdaptationTreatment;
  note: string | null;
}

export interface CanonState {
  version: number;
  fullNovelScan?: { chapterStart: 1; chapterEnd: 959; complete: boolean };
  fullNovelCharacterCanon?: FullNovelCharacterCanon[];
  characters: unknown[];
  relationships: unknown[];
  factions: unknown[];
  resources: unknown[];
  abilities: unknown[];
  injuries: unknown[];
  locations: unknown[];
  rules: unknown[];
  foreshadowing: unknown[];
  unresolvedConflicts: unknown[];
}

export interface FullNovelCharacterCanon {
  characterId: string;
  name: string;
  desire: unknown;
  fear: unknown;
  values: unknown;
  normalBehavior: unknown;
  pressureBehavior: unknown;
  abilityBoundary: unknown;
  informationBoundary: unknown;
  relationships: unknown[];
  speechFingerprint: unknown;
  sourceDestiny: unknown;
  sourceCoreTraits: unknown[];
  adaptableElements: unknown[];
  highRiskChanges: unknown[];
  sourceEvidence: unknown[];
  adaptationRole: {
    tier: "protagonist" | "core_opponent" | "arc_opponent" | "supporting_ally" | "supporting_rival" | "witness_reaction" | "information_resource" | "legacy_exit" | "pet_companion" | "source_only_deleted";
    persistence: "season_long" | "multi_unit" | "single_unit" | "one_scene" | "close_and_fade" | "deleted";
    externalWant: string;
    relationToProtagonists: Array<{
      protagonist: "张煜" | "沈酥月";
      wantsFromProtagonist: string;
      protagonistWantsFromCharacter: string;
      pressureOrLeverage: string;
    }>;
    mainlineFunctions: MainlineCharacterFunction[];
    concreteInteractions: string[];
    mainlineChange: string;
    removalCounterfactual: string;
    independentSubplotPolicy: "forbidden" | "allowed_only_when_colliding_with_mainline" | "source_only_deleted";
    contrastDetail: string;
    agencyPattern: string;
    memoryPoint: string;
    conflictDelivery: string;
    payoffDelivery: string;
    comedyMechanism: string;
    seasonEntry: string;
    seasonExitOrDestiny: string;
  };
}

export interface FiveEpisodeStoryUnit {
  unitId: string;
  episodeStart: number;
  episodeEnd: number;
  storyCore: string;
  coreConflict: string;
  emotionalHook: string;
  flatVersionToKill: string;
  unitDilemma: string;
  sourceFunctions: string[];
  candidateRemixes: Array<{
    id: "RMX-A" | "RMX-B" | "RMX-C";
    premise: string;
    eventOrder: string[];
    eventTransformations: string[];
    viewerKnowledgeTiming: string;
    protagonistChoice: string;
    pressureAction: string;
    dramaticGain: string;
    continuityCost: string;
    rejectedTradeoff: string;
  }>;
  selectedRemixId: "RMX-A" | "RMX-B" | "RMX-C" | null;
  selectionProof: {
    sourceBaseline: string;
    ifKeepSourceOrder: string;
    whySelectedWinsHere: string;
    uniqueStoryEvidence: string[];
    rejectedOptionReasons: Array<{ remixId: "RMX-A" | "RMX-B" | "RMX-C"; reason: string }>;
  } | null;
  structuralAdaptations: Array<{
    decisionId: string;
    operation: "reorder" | "merge" | "rewrite" | "original_bridge";
    sourceEventIds: string[];
    sourceOrder: string[];
    adaptedOrder: string[];
    exactChange: string;
    preservedSourceFunctions: string[];
    whyNeededHere: string;
    ifUnchanged: string;
    characterIntegrity: Array<{ character: string; sourceDrive: string; preservedByAction: string }>;
    continuityRepairs: Array<{ brokenOrMovedLink: string; repairBeat: string; payoffEpisode: number }>;
    targetEpisodes: number[];
    selectedRemixId: "RMX-A" | "RMX-B" | "RMX-C";
  }>;
  entryState: string;
  antagonistMove: unknown;
  opponentCounterWant: string;
  hiddenThreadProgress: unknown;
  gratificationBeats: unknown[];
  activeCast: Array<{
    character: string;
    role: "protagonist" | "opponent" | "ally" | "rival" | "witness" | "information_resource" | "legacy_exit" | "pet_companion";
    unitWant: string;
    concreteAction: string;
    interactionWithProtagonists: string;
    mainlineFunction: MainlineCharacterFunction[];
    unitEndState: string;
  }>;
  supportingCharacterTurn: string;
  comedyBeat: {
    setup: string;
    characterCollision: string;
    visiblePunchline: string;
    storyConsequence: string;
  };
  causalEscalation: unknown[];
  dramaticSpine: {
    ignite: string;
    escalate: string;
    reverse: string;
    falseWinOrLoss: string;
    irreversibleClimax: string;
  };
  falseVictory: string;
  lowestPoint: string;
  irreversibleChoice: string;
  concreteCost: string;
  climax: string;
  emotionalResidue: string;
  exitState: string;
  nextUnitHandoff: string;
}

export interface SeasonStoryArchitecture {
  oneSentenceStoryCore: string;
  storyEngine: string;
  relationshipGraph: { nodes: unknown[]; edges: unknown[] };
  castSystem: {
    retentionRule: string;
    deletionRule: string;
    coreOpponents: unknown[];
    supportingCharacters: unknown[];
    legacyCharacters: unknown[];
  };
  characterDestinyMap: unknown[];
  antagonistContinuationPlan: unknown[];
  hiddenThreadPayoffPlan: unknown[];
  legacyThreadDispositionPlan: Array<{
    threadId: string;
    action: "continue" | "merge" | "payoff" | "close_and_fade";
    lastEvidence: unknown;
    reason: string;
    targetEpisode: number;
    finalAction?: unknown;
    emotionalResult?: unknown;
    causalAftermath?: unknown;
    exitDestination?: unknown;
  }>;
  arcs: SeasonArc[];
  fiveEpisodeUnits: FiveEpisodeStoryUnit[];
  emotionalCurve: unknown[];
  endingDesign: {
    ultimateConflict: string;
    protagonistChoice: string;
    materialOutcome: string;
    relationshipOutcome: string;
    antagonistAndThreadClosure: string;
    seasonClosure: string;
    nextSeasonWindow: string;
  };
}

export interface SeasonArc {
  id: string;
  title: string;
  episodeStart: number;
  episodeEnd: number;
  promise: string;
  climax: string;
  sourceBeatIds: string[];
  resourceCurve: string;
  abilityCurve: string;
  relationshipCurve: string;
}

export interface EpisodeSpec {
  episodeNumber: number;
  unitId: string;
  targetDurationSec: number;
  sourceChapterRange: string;
  sourceMode: "原著事实" | "EP01-35连续性" | "功能迁移" | "授权改编";
  contentCard: string;
  sourceBeatIds: string[];
  sourceEventIds: string[];
  sourceSpanIds: string[];
  appliedAdaptationDecisionIds: string[];
  treatments: AdaptationTreatment[];
  corePromise: string;
  previousHookPayoff: { hookId: string; payoff: string };
  coreEvent: string;
  dramaticEngine: { want: string; opposition: string; stakes: string };
  emotionalExplosion: string;
  gratificationBeat: string;
  antagonistMove: unknown;
  hiddenThreadAction: unknown;
  openingAbnormality: string;
  goal: string;
  obstacle: string;
  causalChain: unknown[];
  choiceAndCost: string;
  whyThisEpisode: string;
  valueBefore: string;
  valueAfter: string;
  titlePayoff: string;
  result: string;
  turnOrPayoff: string;
  endingHook: { hookId: string; visibleObjectOrAction: string; question: string };
  nextEpisodeObligation: string;
  relationshipDelta: unknown;
  resourceDelta: unknown;
  scenes: Array<{ location: string; durationSec: number }>;
  characters: string[];
  locations: string[];
  continuityInputs: string[];
  continuityOutputs: string[];
  originalRisk: string | null;
  requiresApproval: boolean;
}

export interface SourceDocument {
  id: string;
  projectId: string;
  kind:
    | "novel"
    | "reference_script"
    | "development_script"
    | "execution_script"
    | "supplement"
    | "runtime_scan";
  name: string;
  originalPath: string;
  snapshotPath: string;
  checksum: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface WritingArtifact {
  id: string;
  projectId: string;
  kind: WritingArtifactKind;
  scopeKey: string;
  version: number;
  status: WritingArtifactStatus;
  path: string;
  checksum: string;
  contractRevision: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface WritingRun {
  id: string;
  projectId: string;
  stage: WritingStage;
  scopeKey: string;
  status: WritingRunStatus;
  manifestPath: string;
  expectedOutputPath: string;
  expectedSchema: Record<string, unknown>;
  contractRevision: string;
  outputArtifactId: string | null;
  codexDeepLink: string | null;
  errorMessage: string | null;
  progressCurrent: number;
  progressTotal: number;
  progressMessage: string | null;
  heartbeatAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type WritingRunStepStatus =
  | "queued"
  | "running"
  | "validating"
  | "completed"
  | "failed";

export interface WritingRunStep {
  id: string;
  runId: string;
  stepKey: string;
  episodeNumber: number | null;
  status: WritingRunStepStatus;
  manifestPath: string;
  expectedOutputPath: string;
  outputArtifactId: string | null;
  inputChecksum: string;
  outputChecksum: string | null;
  attemptCount: number;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiRunCall {
  id: string;
  runId: string;
  projectId: string;
  stage: WritingStage;
  scopeKey: string;
  provider: string;
  pricingProfile: string;
  responseId: string;
  sequence: number;
  requestedModel: string;
  responseModel: string | null;
  reasoningEffort: string | null;
  status: string;
  requestHash: string | null;
  outputHash: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  toolCallCount: number;
  durationMs: number;
  pricingVersion: string | null;
  pricingSource: string | null;
  inputUsdPerMillion: number | null;
  cachedInputUsdPerMillion: number | null;
  cacheWriteUsdPerMillion: number | null;
  outputUsdPerMillion: number | null;
  estimatedCostUsd: number | null;
  estimatedCacheSavingsUsd: number | null;
  startedAt: string | null;
  completedAt: string | null;
  usage: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AiUsageAggregate {
  key: string;
  label: string;
  callCount: number;
  runCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  toolCallCount: number;
  durationMs: number;
  estimatedCostUsd: number;
  estimatedCacheSavingsUsd: number;
  unpricedCallCount: number;
}

export interface AiUsageSummary {
  currency: "USD";
  estimated: true;
  pricingVersions: string[];
  total: AiUsageAggregate;
  byStage: AiUsageAggregate[];
  byScope: AiUsageAggregate[];
  byModel: AiUsageAggregate[];
  quality: {
    terminalRunCount: number;
    successfulRunCount: number;
    failedRunCount: number;
    runSuccessRate: number | null;
    approvedArtifactCount: number;
    awaitingHumanArtifactCount: number;
    approvedEpisodeCount: number;
    reviewCount: number;
    reviewPassCount: number;
    reviewPassRate: number | null;
    estimatedCostPerApprovedArtifactUsd: number | null;
    estimatedCostPerApprovedEpisodeUsd: number | null;
  };
}

export interface WritingReview {
  id: string;
  projectId: string;
  artifactId: string;
  role: "story" | "continuity" | "production" | "market" | "human";
  verdict: "pass" | "changes_requested" | "blocked";
  issues: unknown[];
  assessment?: MarketScorecard | Record<string, unknown> | null;
  note: string | null;
  createdAt: string;
}

export interface EpisodeWritingState {
  projectId: string;
  episodeNumber: number;
  batchStart: number;
  status: WritingRunStatus | "locked" | "changes_requested";
  targetDurationSec: number | null;
  estimatedDurationSec: number | null;
  actualRuntimeSec: number | null;
  runtimeSource: "video" | "manual" | null;
  approvedArtifactId: string | null;
  unlockedByContinuityArtifactId: string | null;
  updatedAt: string;
}

export interface WritingBudget {
  seasonTotalSec: number;
  knownRuntimeSec: number;
  remainingSec: number;
  remainingEpisodeCount: number;
  averageRemainingSec: number;
  blocked: boolean;
  reason: string | null;
}
