import { z } from "zod";

const text = z.string().trim().min(1).max(50_000);
const episode = z.number().int().positive();
export const seasonReviewDimensions = [
  "mainline_closure", "character_growth", "voice_evolution", "emotional_payoff",
  "continuity_closure", "repetition", "source_coverage", "runtime_consistency",
] as const;

export const seasonReviewSchema = z.object({
  inputChecksum: z.string().regex(/^[a-f0-9]{64}$/),
  summary: text,
  checks: z.array(z.object({
    dimension: z.enum(seasonReviewDimensions), verdict: z.enum(["pass", "issue"]),
    episodeNumbers: z.array(episode).min(1), quote: text, evidence: text,
  }).strict()).length(seasonReviewDimensions.length),
  issues: z.array(z.object({
    id: z.string().regex(/^[\w-]+$/).max(100), dimension: z.enum(seasonReviewDimensions),
    severity: z.enum(["hard", "major", "minor"]), episodeNumbers: z.array(episode).min(1),
    quote: text, reason: text, suggestion: text,
    rollbackLayer: z.enum(["structure", "scenes", "prose", "dialogue", "human_decision"]),
  }).strict()).max(1000),
}).strict();

export type SeasonReview = z.infer<typeof seasonReviewSchema>;
export interface BuilderSeasonReview {
  inputChecksum: string;
  report: SeasonReview;
  receipt: import("./builder-batch.js").GenerationReceipt;
  inputDependencies: Record<string, string[]>;
}

export interface BuilderDeliveryFile {
  kind: "scripts_markdown" | "source_mapping" | "revision_ledger" | "package_manifest";
  path: string;
  checksum: string;
  bytes: number;
}

export interface BuilderDeliveryPackage {
  requirementsId: string;
  structureId: string;
  dialogueId: string;
  batchIds: string[];
  seasonReviewId: string;
  status: "awaiting_user_review";
  files: BuilderDeliveryFile[];
  episodeCount: number;
  unresolvedIssueCount: number;
  createdAt: string;
}

export interface BuilderDeliveryReadiness {
  readyForSeasonReview: boolean;
  episodeCount: number | null;
  expectedBatchStarts: number[];
  missingBatchStarts: number[];
  unfinishedBatchStarts: number[];
  staleBatchStarts: number[];
  activeRunIds: string[];
  reasons: string[];
}

export interface BuilderDeliveryWorkspace {
  readiness: BuilderDeliveryReadiness;
  seasonReview: import("./script-builder.js").BuilderVersion<BuilderSeasonReview> | null;
  package: import("./script-builder.js").BuilderVersion<BuilderDeliveryPackage> | null;
  packageIntegrity: "verified" | "missing_or_changed" | null;
}
