import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { APP_DATA_DIR } from "./config.js";

export interface LegacyAutoEditPlanSummary {
  id: string;
  schemaVersion: string;
  generatedAt: string;
  projectId: string;
  projectName: string;
  request: {
    episodeNumbers: number[];
    draft: { name: string };
  };
  blockingIssues: string[];
  warnings: string[];
}

export function listLegacyAutoEditPlans(projectId: string): LegacyAutoEditPlanSummary[] {
  const folder = join(APP_DATA_DIR, "auto-editing", projectId);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith(".json")).flatMap((name) => {
    try {
      const value = JSON.parse(readFileSync(join(folder, name), "utf8")) as Record<string, unknown>;
      if (value.projectId !== projectId || typeof value.id !== "string") return [];
      const request = (value.request ?? {}) as Record<string, unknown>;
      const draft = (request.draft ?? {}) as Record<string, unknown>;
      return [{
        id: value.id,
        schemaVersion: String(value.schemaVersion ?? "legacy"),
        generatedAt: String(value.generatedAt ?? ""),
        projectId,
        projectName: String(value.projectName ?? ""),
        request: {
          episodeNumbers: Array.isArray(request.episodeNumbers)
            ? request.episodeNumbers.map(Number).filter(Number.isSafeInteger)
            : [],
          draft: { name: String(draft.name ?? value.id) },
        },
        blockingIssues: Array.isArray(value.blockingIssues) ? value.blockingIssues.map(String) : [],
        warnings: Array.isArray(value.warnings) ? value.warnings.map(String) : [],
      } satisfies LegacyAutoEditPlanSummary];
    } catch {
      return [];
    }
  }).sort((left, right) => right.generatedAt.localeCompare(left.generatedAt));
}

export function listLegacyAutoEditRuns(projectId: string, planId: string) {
  const root = join(APP_DATA_DIR, "auto-editing", projectId, planId, "runs");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name, "run.json");
    if (!entry.isDirectory() || !existsSync(path)) return [];
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      if (value.projectId !== projectId || value.planId !== planId) return [];
      return [{
        id: String(value.id ?? entry.name),
        status: String(value.status ?? "legacy"),
        createdAt: String(value.createdAt ?? ""),
        updatedAt: String(value.updatedAt ?? ""),
        stages: Array.isArray(value.stages) ? value.stages.map((stage) => {
          const row = stage as Record<string, unknown>;
          return { id: String(row.id ?? ""), status: String(row.status ?? "legacy") };
        }) : [],
      }];
    } catch {
      return [];
    }
  }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}
