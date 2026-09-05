import { z } from "zod";

const text = z.string().trim().max(4000);
const name = z.string().trim().min(1).max(160);
const id = z.string().min(1).max(100).regex(/^[\w-]+$/);

export const locationEvidenceSchema = z.object({
  anchorId: id,
  sourceName: name,
}).strict();

export const locationEntrySchema = z.object({
  id,
  canonicalName: name,
  parentLocationId: id.nullable(),
  subspaceName: text.max(80),
  aliases: z.array(name).max(100),
  origin: z.enum(["source", "adaptation"]),
  evidence: z.array(locationEvidenceSchema).max(100),
  allowedInteriorExterior: z.array(z.enum(["interior", "exterior"])).min(1).max(2),
  allowedTimes: z.array(name).max(30),
  allowedSeasons: z.array(name).max(20),
  allowedWeather: z.array(name).max(30),
  allowedStates: z.array(name).max(50),
  status: z.enum(["confirmed", "needs_confirmation"]),
  decision: z.object({
    basis: z.enum(["source_stable_name", "source_first_complete_name", "user_override", "adaptation_design"]),
    note: text,
    version: z.number().int().positive(),
  }).strict(),
}).strict();

export const locationRegistrySchema = z.object({
  requirementsId: z.string().uuid(),
  analysisId: z.string().uuid(),
  locations: z.array(locationEntrySchema).max(2000),
}).strict();

export type LocationEvidence = z.infer<typeof locationEvidenceSchema>;
export type LocationEntry = z.infer<typeof locationEntrySchema>;
export type LocationRegistry = z.infer<typeof locationRegistrySchema>;

export interface LocationRegistryWorkspace {
  draft: import("./script-builder.js").BuilderVersion<LocationRegistry> | null;
  confirmed: import("./script-builder.js").BuilderVersion<LocationRegistry> | null;
  usage: Array<{
    locationId: string;
    sceneCards: Array<{ episode: number; sceneId: string }>;
    assets: Array<{ assetId: string; canonicalName: string; status: string }>;
  }>;
}

export function normalizeLocationName(value: string) {
  return value.normalize("NFKC").replace(/[\s·・._/\\—–-]+/g, "").toLocaleLowerCase();
}

export function canonicalLocationName(parentName: string | null, subspaceName: string) {
  const child = subspaceName.trim();
  return parentName && child ? `${parentName}·${child}` : parentName ?? child;
}
