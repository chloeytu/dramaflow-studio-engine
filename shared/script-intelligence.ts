export type IntelligenceAudience = "male" | "female";
export type IntelligenceEvidenceKind = "ranking_entry" | "comment" | "ip_candidate";
export type IntelligenceRunStatus = "queued" | "drafting" | "reviewing" | "completed" | "failed";

export interface IntelligenceEvidence {
  id: string;
  kind: IntelligenceEvidenceKind;
  sourceName: string;
  sourceUrl: string;
  observedAt: string;
  audience: IntelligenceAudience;
  title: string;
  content: string;
  rank: number | null;
  likes: number | null;
  replies: number | null;
  tags: string[];
  sampleBasis: string | null;
  rightsState: "unknown" | "available_to_apply" | "licensed";
  createdAt: string;
}

export interface IntelligenceTopicCombo {
  audience: IntelligenceAudience;
  tags: string[];
  evidenceCount: number;
  rankedWorkCount: number;
  bestRank: number | null;
}

export interface IntelligenceCommentFinding {
  sentiment: "positive" | "neutral" | "negative" | "mixed";
  aspect: "protagonist" | "supporting_character" | "relationship" | "plot" | "pacing" | "ending" | "humor" | "visual" | "other";
  finding: string;
  evidenceRefs: string[];
}

export interface IntelligenceRecommendation {
  candidateEvidenceId: string;
  title: string;
  audience: IntelligenceAudience;
  topicCombo: string[];
  oneLineFit: string;
  demandEvidenceRefs: string[];
  commentFindings: IntelligenceCommentFinding[];
  novelty: string;
  adaptationPlan: string;
  productionRisks: string[];
  rightsState: "unknown" | "available_to_apply" | "licensed";
  scores: { demand: number; novelty: number; adaptation: number; producibility: number; total: number };
  reviewerReasons: string[];
  selectedStatus: "pending" | "accepted" | "rejected";
  selectionNote: string;
}

export interface IntelligenceRun {
  id: string;
  inputFingerprint: string;
  status: IntelligenceRunStatus;
  stage: string;
  model: "gpt-5.6-sol";
  reasoningEffort: "low";
  evidenceCount: number;
  recommendationCount: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface IntelligenceSourceHealth {
  id: string;
  name: string;
  access: string;
  status: "ready" | "stale" | "not_connected";
  lastObservedAt: string | null;
  evidenceCount: number;
  note: string;
}

export interface IntelligenceSnapshot {
  route: { model: "gpt-5.6-sol"; reasoningEffort: "low"; maxDailyRecommendations: 2 };
  sources: IntelligenceSourceHealth[];
  evidence: IntelligenceEvidence[];
  topicCombos: IntelligenceTopicCombo[];
  runs: IntelligenceRun[];
  latestRecommendations: IntelligenceRecommendation[];
}

