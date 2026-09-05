#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";

const [path, canonPath] = process.argv.slice(2);
if (!path) throw new Error("usage: normalize-v4-conflict-architecture.mjs <artifact.json> [canon.json]");
const envelope = JSON.parse(readFileSync(path, "utf8"));
const data = envelope.data ?? {};
const canon = canonPath ? JSON.parse(readFileSync(canonPath, "utf8")).data ?? {} : {};
const canonHooks = new Map((canon.hookLedger ?? []).map((hook) => [hook.hookId, hook]));

const conflictArcs = (data.conflictArcs ?? []).map((arc) => ({
  ...arc,
  arcId: arc.arcId ?? arc.conflictArcId ?? arc.conflictId,
  protagonistGoal: arc.protagonistGoal ?? arc.protagonistWant ?? arc.protagonistSide?.desire,
  causalBeats: Array.isArray(arc.causalBeats) && arc.causalBeats.length >= 3
    ? arc.causalBeats
    : (arc.conflictBeats ?? arc.beats ?? []).map((beat) => beat.narrative ?? beat.summary).filter(Boolean),
  turn: arc.turn ?? arc.decisiveTurn,
  closure: arc.closure ?? arc.closureProof ?? arc.closureEvidence ?? arc.visibleNewState,
  nextRelay: arc.nextRelay ?? arc.nextConflictSeed ?? arc.resultHook,
}));

const hookLedger = (data.hookLedger ?? []).map((hook) => {
  const base = canonHooks.get(hook.hookId) ?? {};
  return {
    ...base,
    ...hook,
    dramaSetup: hook.dramaSetup ?? base.dramaSetup ?? { episode: 1, scene: "SC-V4-E001-待季架构确认" },
    reminders: hook.reminders ?? base.reminders ?? [],
    plannedPayoff: hook.plannedPayoff ?? base.plannedPayoff ?? null,
    actualPayoff: hook.actualPayoff ?? base.actualPayoff ?? null,
    overdueReason: hook.overdueReason ?? base.overdueReason ?? null,
  };
});

envelope.data = { ...data, conflictArcs, hookLedger };
writeFileSync(path, `${JSON.stringify(envelope, null, 2)}\n`);
