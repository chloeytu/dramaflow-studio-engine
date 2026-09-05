#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [path, manifestPath, markdownPath] = process.argv.slice(2);
if (!path) {
  throw new Error("usage: normalize-v4-season-plan.mjs <artifact.json> [manifest.json] [artifact.md]");
}

const parsed = JSON.parse(readFileSync(path, "utf8"));
const isFlatModelOutput = !parsed.data && Array.isArray(parsed.episodes);
const data = isFlatModelOutput ? parsed : (parsed.data ?? {});

const sceneCoordinate = (coordinate, fallback) => coordinate?.scene
  ?? coordinate?.sceneId
  ?? fallback;

const episodes = (data.episodes ?? []).map((episode) => ({
  ...episode,
  dominantQuestion: episode.dominantQuestion ?? episode.dominantDramaticQuestion ?? episode.dramaticQuestion,
  sceneCount: Number(episode.sceneCount ?? episode.scenes?.length),
  causalBeats: (episode.causalBeats ?? []).map((beat) => typeof beat === "string"
    ? beat
    : [beat.summary, beat.action, beat.counterAction, beat.visibleStateChange].filter(Boolean).join("；")),
  turn: episode.turn ?? episode.decisiveTurn,
  costlyChoice: episode.costlyChoice,
  resultHookId: episode.resultHookId ?? episode.resultHook?.hookId ?? `RH-S2-E${String(episode.episode).padStart(3, "0")}`,
  conflictArcIds: episode.conflictArcIds ?? (episode.conflictArcId ? [episode.conflictArcId] : []),
  opponentAction: episode.opponentAction ?? episode.opponent?.action,
  supportingAction: episode.supportingAction ?? episode.supportingCharacterAction?.action,
  emotionalTurn: episode.emotionalTurn ?? episode.emotionalValueTurn,
}));

const hooks = data.hookLedger ?? data.sourceHookLedger ?? [];
const hookLedger = hooks.map((hook) => {
  const ownerEpisode = Number(hook.dramaSetup?.episode ?? hook.ownerEpisode ?? 1);
  const sourceSetupChapter = Number(hook.sourceSetupChapter ?? hook.sourceCoordinate?.setupChapter);
  const rawPayoffChapter = hook.sourcePayoffChapter ?? hook.sourceCoordinate?.payoffChapter ?? null;
  const plannedPayoff = hook.plannedPayoff
    ? {
        episode: Number(hook.plannedPayoff.episode),
        scene: sceneCoordinate(hook.plannedPayoff, `SC-S2E${String(hook.plannedPayoff.episode).padStart(3, "0")}-01`),
      }
    : null;
  const actualPayoff = hook.actualPayoff
    ? {
        episode: Number(hook.actualPayoff.episode),
        scene: sceneCoordinate(hook.actualPayoff, `SC-S2E${String(hook.actualPayoff.episode).padStart(3, "0")}-01`),
      }
    : null;
  return {
    ...hook,
    sourceSetupChapter,
    sourcePayoffChapter: rawPayoffChapter == null ? null : Number(rawPayoffChapter),
    dramaSetup: {
      episode: ownerEpisode,
      scene: sceneCoordinate(hook.dramaSetup, `SC-S2E${String(ownerEpisode).padStart(3, "0")}-01`),
    },
    reminders: (hook.reminders ?? []).map((item) => ({
      episode: Number(item.episode),
      scene: sceneCoordinate(item, `SC-S2E${String(item.episode).padStart(3, "0")}-01`),
    })),
    plannedPayoff,
    actualPayoff,
    status: actualPayoff ? "paid" : (hook.status === "open_declared" ? "open_declared" : "planned"),
    overdueReason: hook.overdueReason ?? null,
  };
});

const conflictArcs = (data.conflictArcs ?? []).map((arc) => ({
  ...arc,
  arcId: arc.arcId ?? arc.conflictArcId ?? arc.conflictId,
  protagonistGoal: arc.protagonistGoal ?? arc.protagonistWant,
  opponentId: arc.opponentId ?? arc.opponentCharacterId ?? arc.opposingForceId,
  opponentActions: arc.opponentActions ?? (arc.opponentAction ? [arc.opponentAction] : []),
  supportingCharacterIds: arc.supportingCharacterIds ?? [],
  causalBeats: (() => {
    const supplied = (arc.causalBeats ?? arc.beats ?? []).map((beat) => typeof beat === "string"
      ? beat
      : [beat.summary, beat.action, beat.counterAction, beat.visibleStateChange].filter(Boolean).join("；"));
    if (supplied.filter(Boolean).length >= 3) return supplied.filter(Boolean);
    return [
      ...(arc.opponentActions ?? []),
      arc.decisiveTurn,
      arc.costlyChoice,
      arc.closureProof,
    ].filter(Boolean);
  })(),
  turn: arc.turn ?? arc.decisiveTurn,
  costlyChoice: arc.costlyChoice,
  closure: arc.closure ?? arc.closureProof,
  nextRelay: arc.nextRelay ?? arc.nextConflictSeed,
}));

const normalizedData = {
  ...data,
  contractRevision: "dramaflow-season-v4",
  episodes,
  conflictArcs,
  hookLedger,
};

let envelope = parsed;
if (isFlatModelOutput) {
  const manifestBytes = manifestPath ? readFileSync(manifestPath) : null;
  const markdownBytes = markdownPath ? readFileSync(markdownPath) : null;
  envelope = {
    schemaVersion: "1.0",
    artifactId: randomUUID(),
    artifactType: "season-plan",
    version: Number(parsed.artifactVersion ?? 1),
    projectId: parsed.projectId,
    generatedAt: parsed.generatedAt ?? new Date().toISOString(),
    sourceManifestSha256: manifestBytes
      ? createHash("sha256").update(manifestBytes).digest("hex")
      : parsed.sourceManifestSha256,
    markdownSha256: markdownBytes
      ? createHash("sha256").update(markdownBytes).digest("hex")
      : parsed.markdownSha256,
    status: "awaiting_human",
    data: normalizedData,
  };
} else {
  envelope.data = normalizedData;
  if (manifestPath) {
    envelope.sourceManifestSha256 = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
  }
  if (markdownPath) {
    envelope.markdownSha256 = createHash("sha256").update(readFileSync(markdownPath)).digest("hex");
  }
}

writeFileSync(path, `${JSON.stringify(envelope, null, 2)}\n`);
