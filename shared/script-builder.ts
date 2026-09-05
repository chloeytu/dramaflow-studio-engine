import type { AdaptationConfig, SourceDocument, WritingArtifact } from "./types.js";

export interface BuilderRequirements {
  sourceDocumentId?: string;
  sourceChapterStart?: number;
  sourceChapterEnd?: number;
  episodeCount?: number;
  episodeSeconds?: number;
  minSeconds?: number;
  maxSeconds?: number;
  audience?: string;
  genre?: string;
  tone?: string;
  format?: string;
  fidelity?: "close" | "balanced" | "free";
  direction?: string;
  scopeNotes?: string;
  referenceSelections?: BuilderReferenceSelection[];
  projectKind?: "standard" | "overseas";
  targetTerritory?: string;
  platformModel?: string;
  languageMode?: "english_only" | "bilingual" | "chinese_room" | "mainland_to_overseas";
  contentRating?: string;
  productionFootprint?: string;
  rightsStatus?: "owned" | "licensed" | "permission_granted" | "public_domain" | "user_provided_unverified" | "unknown";
}

export type BuilderReferencePurpose = "process_reference" | "format_template" | "style_reference";
export interface BuilderReferenceSelection {
  documentId: string;
  purpose: BuilderReferencePurpose;
  note?: string;
}

export interface BuilderVersion<T = Record<string, unknown>> {
  artifact: WritingArtifact;
  data: T;
}

export interface ScriptBuilderSource {
  document: SourceDocument;
  snapshotStatus: "verified" | "missing" | "changed";
  originalStatus: "same" | "missing" | "changed";
  chapterCount: number;
}

export interface ScriptBuilderState {
  projectId: string;
  config: AdaptationConfig | null;
  sources: ScriptBuilderSource[];
  references: Array<{ document: SourceDocument; snapshotStatus: "verified" | "missing" | "changed" }>;
  legacyBatchCount: number;
  folderStatus: "available" | "needs_relocation" | "identity_mismatch";
  archived: boolean;
  requirementsDraft: BuilderVersion<BuilderRequirements> | null;
  requirementsConfirmed: BuilderVersion<BuilderRequirements> | null;
  craft: import("./builder-craft.js").CraftDocuments;
  overseas: {
    document: BuilderVersion<import("./builder-overseas.js").OverseasBible> | null;
    skillStatus: import("./builder-overseas.js").OverseasSkillStatus;
  };
  locations: import("./builder-locations.js").LocationRegistryWorkspace;
  structure: import("./builder-structure.js").StructureWorkspace;
  currentBatch: BuilderVersion<import("./builder-batch.js").BuilderBatch> | null;
  execution: import("./builder-execution.js").BuilderExecutionWorkspace;
  delivery: import("./builder-delivery.js").BuilderDeliveryWorkspace;
}

export interface ScriptBuilderChapter {
  number: number;
  title: string;
  startLine: number;
  endLine: number;
  checksum: string;
}

export interface ScriptBuilderSourceView {
  documentId: string;
  checksum: string;
  chapters: ScriptBuilderChapter[];
  selected: (ScriptBuilderChapter & { text: string; lines: Array<{ number: number; text: string }> }) | null;
}
