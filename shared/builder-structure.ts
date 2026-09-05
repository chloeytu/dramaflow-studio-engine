import { z } from "zod";

const text = z.string().trim().max(24000);
const id = z.string().min(1).max(100).regex(/^[\w-]+$/);
const refs = z.array(id).max(1000).default([]);
const episode = z.number().int().positive();

export const episodeCardSchema = z.object({
  episode, title: text.min(1), sourceEventIds: refs, characterIds: refs, ruleIds: refs,
  goal: text, obstacle: text, strategy: text, result: text, relationshipChange: text,
  payoff: text, hook: text, causalLink: text, adaptationReason: text,
  targetSeconds: z.number().positive(),
}).strict();

export const structureSchema = z.object({
  requirementsId: z.string().uuid(), analysisId: z.string().uuid(), factsId: z.string().uuid(),
  premise: text, emotionalArc: text, ending: text,
  episodes: z.array(episodeCardSchema).max(500).default([]),
  eventDecisions: z.array(z.object({ eventId: id, action: z.enum(["keep", "remove", "merge", "advance"]),
    reason: text, dependencyResolution: text }).strict()).max(1000).default([]),
}).strict();

export const sceneCardSchema = z.object({
  id, episode, order: episode, locationId: id.nullable(), location: text.min(1), interiorExterior: z.enum(["interior", "exterior"]), time: text.min(1),
  characterIds: refs, positions: text, entryDrive: text, goal: text, obstacle: text,
  originalStrategy: text, strategyChange: text, stateBeats: z.array(text.min(1)).min(2).max(4),
  knowledgeFlow: text, evidenceFlow: text, propFlow: text, relationshipBefore: text, relationshipAfter: text,
  dialogueIntent: text, minimumPayoff: text, exitState: text, transitionDrive: text,
  actionSeconds: z.number().min(0),
  actionType: z.enum(["ordinary", "chase", "group_conflict", "ritual", "collapse"]),
  actionBeats: z.array(z.object({ action: text.min(1), positions: text, focus: text, reaction: text,
    soundRhythm: text, returnAnchor: text, seconds: z.number().positive() }).strict()).max(100).default([]),
}).strict();

export const scenesSchema = z.object({
  structureId: z.string().uuid(), locationRegistryId: z.string().uuid(), batchStart: episode,
  scenes: z.array(sceneCardSchema).max(1000).default([]),
}).strict();

export type BuilderStructure = z.infer<typeof structureSchema>;
export type EpisodeCard = z.infer<typeof episodeCardSchema>;
export type BuilderScenes = z.infer<typeof scenesSchema>;
export type SceneCard = z.infer<typeof sceneCardSchema>;
export interface StructureWorkspace {
  draft: import("./script-builder.js").BuilderVersion<BuilderStructure> | null;
  confirmed: import("./script-builder.js").BuilderVersion<BuilderStructure> | null;
  currentBatchStart: number | null;
  currentBatchEpisodes: number[];
  scenesDraft: import("./script-builder.js").BuilderVersion<BuilderScenes> | null;
  scenesLocked: import("./script-builder.js").BuilderVersion<BuilderScenes> | null;
}
