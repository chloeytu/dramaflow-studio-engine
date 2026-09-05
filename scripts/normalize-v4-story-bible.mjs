#!/usr/bin/env node

import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const [jsonPath, markdownPath] = process.argv.slice(2);
if (!jsonPath || !markdownPath) throw new Error("usage: normalize-v4-story-bible.mjs <story-bible.json> <story-bible.md>");

const envelope = JSON.parse(readFileSync(jsonPath, "utf8"));
const markdown = readFileSync(markdownPath);
const quote = (value) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "原文证据";
const evidence = (value, fallbackChapter = 221) => ({
  ...(value && typeof value === "object" ? value : {}),
  chapter: Number(value?.chapter ?? fallbackChapter),
  quote: quote(value?.quote ?? value),
});
const describe = (value) => {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return String(value ?? "").trim();
  const chapter = value.chapter ? `第${value.chapter}章` : "";
  const body = value.change ?? value.visibleResult ?? value.state ?? value.description ?? JSON.stringify(value);
  return `${chapter}${chapter ? "：" : ""}${String(body).trim()}`;
};
const list = (value) => value == null ? [] : Array.isArray(value) ? value : [value];

envelope.data.characters = (envelope.data.characters ?? []).map((character) => ({
  ...character,
  canonicalName: String(character.canonicalName ?? character.standardName),
  firstEvidence: evidence(character.firstEvidence),
  lastEvidence: evidence(character.lastEvidence, Number(character.firstEvidence?.chapter ?? 221)),
  abilities: list(character.abilities ?? character.abilityBoundary).map((item) => describe(item)).filter(Boolean),
  informationBoundary: list(character.informationBoundary).map((item) => describe(item)).filter(Boolean),
  speechSamples: list(character.speechSamples ?? character.sourceTextSamples ?? character.firstEvidence).map((item) => evidence(item)),
  relationshipChanges: list(character.relationshipChanges).map(describe).filter(Boolean),
  activeConflictArcs: list(character.activeConflictArcs ?? character.activeConflictArcIds).map((item) => describe(item)).filter(Boolean),
  entryExit: typeof character.entryExit === "string"
    ? character.entryExit
    : [character.entryExit?.scopeEntry, character.entryExit?.scopeExit].filter(Boolean).join("；") || "仅按批准范围登记进退场",
  currentState: String(character.currentState ?? character.currentStatus ?? "以第638章范围内最后证据为准"),
}));

envelope.data.relationships = (envelope.data.relationships ?? []).map((relationship) => {
  const declaredIds = list(relationship.characterIds).filter(Boolean);
  return {
    ...relationship,
    characterIds: (declaredIds.length >= 2 ? declaredIds : [
      relationship.fromCharacterId ?? relationship.partyAId,
      relationship.toCharacterId ?? relationship.partyBId,
    ]).filter(Boolean).map(String),
    changes: list(relationship.changes).map(describe).filter(Boolean),
  };
});

envelope.data.locations = (envelope.data.locations ?? []).map((location) => ({
  ...location,
  canonicalName: String(location.canonicalName ?? location.standardName),
  aliases: (location.aliases ?? []).map(String),
  subspaces: (location.subspaces ?? []).map((item) => typeof item === "string" ? item : String(item.name ?? item.subspaceId ?? "子空间")),
  evidence: (location.evidence ?? [location.firstEvidence, location.lastEvidence]).filter(Boolean).map((item) => evidence(item)),
}));

envelope.data.emotionalArcs = (envelope.data.emotionalArcs ?? []).flatMap((arc) => {
  const ids = arc.characterId ? [arc.characterId] : arc.characterIds ?? [];
  return ids.filter(Boolean).map((characterId, index) => ({
    ...arc,
    emotionalArcId: index === 0 ? arc.emotionalArcId : `${arc.emotionalArcId}-${index + 1}`,
    characterId: String(characterId),
    wound: String(arc.wound ?? arc.oldWoundOrFalseBelief ?? "旧伤只按批准范围内的可见反应登记"),
    falseBelief: String(arc.falseBelief ?? arc.oldWoundOrFalseBelief ?? "错误信念只按批准范围内的压力选择登记"),
    desire: String(arc.desire),
    trigger: typeof arc.trigger === "string" ? arc.trigger : String(arc.trigger?.visibleEvent ?? JSON.stringify(arc.trigger)),
    pressureChoice: String(arc.pressureChoice),
    cost: String(arc.cost),
    newState: String(arc.newState),
  }));
});
envelope.data.emotionalArcs = [...new Map(envelope.data.emotionalArcs.map((arc) => [
  `${arc.characterId}:${arc.desire}:${arc.newState}`,
  arc,
])).values()];

envelope.data.hookLedger = (envelope.data.hookLedger ?? []).map((hook) => ({
  ...hook,
  sourceSetupChapter: Number(hook.sourceSetupChapter),
  sourcePayoffChapter: hook.sourcePayoffChapter == null ? null : Number(hook.sourcePayoffChapter),
  dramaSetup: { episode: Number(hook.dramaSetup.episode), scene: String(hook.dramaSetup.scene) },
  reminders: (hook.reminders ?? []).map((item) => ({ episode: Number(item.episode), scene: String(item.scene) })),
  plannedPayoff: hook.plannedPayoff == null || hook.plannedPayoff.episode == null || !Number.isInteger(Number(hook.plannedPayoff.episode)) || Number(hook.plannedPayoff.episode) < 1 || Number(hook.plannedPayoff.episode) > 100
    ? null
    : { episode: Number(hook.plannedPayoff.episode), scene: String(hook.plannedPayoff.scene) },
  actualPayoff: hook.actualPayoff == null || hook.actualPayoff.episode == null || !Number.isInteger(Number(hook.actualPayoff.episode)) || Number(hook.actualPayoff.episode) < 1 || Number(hook.actualPayoff.episode) > 100
    ? null
    : { episode: Number(hook.actualPayoff.episode), scene: String(hook.actualPayoff.scene) },
  status: ["planned", "active", "paid", "open_declared"].includes(hook.status) ? hook.status : "planned",
  overdueReason: hook.overdueReason ?? null,
}));

envelope.markdownSha256 = createHash("sha256").update(markdown).digest("hex");
copyFileSync(jsonPath, `${jsonPath}.pre-normalize`);
writeFileSync(jsonPath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
console.log(JSON.stringify({
  characters: envelope.data.characters.length,
  relationships: envelope.data.relationships.length,
  locations: envelope.data.locations.length,
  emotionalArcs: envelope.data.emotionalArcs.length,
  hooks: envelope.data.hookLedger.length,
}, null, 2));
