import { z } from "zod";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().trim().min(1).max(50000);
const episode = z.number().int().positive();
export const reviewDimensions = ["causality", "voice", "performance", "continuity", "pacing", "timing"] as const;
export const learnedRuleSources = ["user_decision", "resolved_issue", "skill_mechanism"] as const;
export const continuityKinds = ["knowledge", "time", "place", "prop", "injury", "money", "relationship", "promise", "evidence", "hook"] as const;
export const continuityUpdateSchema = z.object({
  id: z.string().regex(/^[\w-]+$/).max(100), kind: z.enum(continuityKinds), characterIds: z.array(z.string().min(1)),
  value: text, episode, sceneId: z.string().min(1), quote: text,
  state: z.enum(["established", "uncertain", "resolved"]),
  followsFrom: z.array(z.string().min(1)).default([]), followupEpisode: episode.optional(),
}).strict();

export const generationReceiptSchema = z.object({
  runId: z.string().uuid(), provider: text, requestedModel: text, responseModel: text,
  reasoningEffort: text, inputChecksum: hash, outputChecksum: hash,
  completedAt: z.string().datetime(), transport: z.enum(["sse_stream", "codex", "test_double"]),
}).strict();

export const reviewSchema = z.object({
  inputChecksum: hash,
  continuity: z.object({ updates: z.array(continuityUpdateSchema).max(1000), noChangesReason: z.string().max(10000) }).strict(),
  learning: z.object({
    promotions: z.array(z.object({
      id: z.string().regex(/^[\w-]+$/).max(100), category: z.enum(reviewDimensions),
      rule: text, scope: text, characterIds: z.array(z.string().min(1).max(100)).max(100),
      episode, sceneId: z.string().min(1).max(200),
      fromEpisode: episode, toEpisode: episode.optional(),
      sourceType: z.enum(learnedRuleSources), sourceIds: z.array(z.string().min(1).max(200)).min(1).max(100),
      positiveQuote: text, negativeExample: text, evidence: text,
    }).strict()).max(200),
    noPromotionsReason: z.string().trim().max(10000),
  }).strict(),
  checks: z.array(z.object({ episode, dimension: z.enum(reviewDimensions), evidence: text, quote: text,
    verdict: z.enum(["pass", "issue"]) }).strict()).min(1).max(30),
  issues: z.array(z.object({ id: text, episode, sceneId: z.string().min(1),
    dimension: z.enum(reviewDimensions), severity: z.enum(["hard", "major", "minor"]), quote: text,
    reason: text, suggestion: text, rollbackLayer: z.enum(["structure", "scenes", "prose", "dialogue"]),
    affectedEpisodes: z.array(episode).default([]) }).strict()).max(500),
}).strict();

export type GenerationReceipt = z.infer<typeof generationReceiptSchema>;
export type BatchReview = z.infer<typeof reviewSchema>;
export type ContinuityUpdate = z.infer<typeof continuityUpdateSchema>;
export type LearnedRulePromotion = BatchReview["learning"]["promotions"][number];
export interface BatchEpisode {
  episode: number;
  text: string;
  checksum: string;
  revisionCount: number;
  receipt: GenerationReceipt;
  inputDependencies: Record<string, string[]>;
  state: "draft" | "reviewed" | "manual_review";
  remainingIssueIds: string[];
  revisions: Array<{ ordinal: number; before: string; after: string; issueIds: string[]; receipt: GenerationReceipt }>;
}

export interface BuilderBatch {
  batchStart: number;
  episodeNumbers: number[];
  requirementsId: string;
  structureId: string;
  scenesId: string;
  status: "drafting" | "review_ready" | "revision_ready" | "recheck_ready" | "upstream_required" | "closed";
  episodes: BatchEpisode[];
  reviews: Array<{ report: BatchReview; receipt: GenerationReceipt; inputDependencies: Record<string, string[]> }>;
  round: { number: number; inputChecksum: string; inputEpisodes: Array<{ episode: number; text: string; checksum: string }>;
    targetEpisodes: number[]; completedEpisodes: number[]; issueIds: string[] } | null;
  remainingIssues: BatchReview["issues"];
}
