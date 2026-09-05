#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";

const [graphPath, canonPath, outputPath] = process.argv.slice(2);
if (!graphPath || !canonPath || !outputPath) {
  throw new Error("usage: repair-v4-event-actor-ownership.mjs <event-graph.json> <canon.json> <output-data.json>");
}
const graph = JSON.parse(readFileSync(graphPath, "utf8")).data;
const canon = JSON.parse(readFileSync(canonPath, "utf8")).data;
const actors = (canon.characters ?? []).map((character) => ({
  standardName: character.standardName,
  aliases: [...new Set([character.standardName, ...(character.aliases ?? [])])]
    .filter((alias) => typeof alias === "string" && alias.length >= 2),
}));
const aliasMap = new Map(actors.flatMap((actor) => actor.aliases.map((alias) => [alias, actor.standardName])));
const knownNames = new Set(actors.map((actor) => actor.standardName));
const groupNames = ["节目组", "网友"];

let changed = 0;
let removedUnsupported = 0;
let addedExplicit = 0;
const events = (graph.events ?? []).map((event) => {
  const text = String(event.event ?? "");
  const opening = text.slice(0, 320);
  const explicit = new Set();
  for (const [alias, standardName] of aliasMap) {
    if (opening.includes(alias)) explicit.add(standardName);
  }
  for (const group of groupNames) if (opening.includes(group)) explicit.add(group);

  const retained = (event.characters ?? []).filter((name) => {
    if (!knownNames.has(name) && !groupNames.includes(name)) return false;
    const aliases = actors.find((actor) => actor.standardName === name)?.aliases ?? [name];
    const supported = aliases.some((alias) => text.includes(alias)) || text.includes(name);
    if (!supported && explicit.size > 0) removedUnsupported += 1;
    return supported || explicit.size === 0;
  });
  for (const name of explicit) if (!retained.includes(name)) addedExplicit += 1;
  const characters = [...new Set([...retained, ...explicit])];
  const nextCharacters = characters.length ? characters : event.characters;
  if (JSON.stringify(nextCharacters) !== JSON.stringify(event.characters)) changed += 1;
  return { ...event, characters: nextCharacters };
});

const repaired = {
  ...graph,
  events,
  actorOwnershipRepair: {
    method: "canonical-name-and-alias-evidence-in-event-opening",
    changedEvents: changed,
    removedUnsupported,
    addedExplicit,
    reviewedIssueId: "ISS-ARCH-V4-UPSTREAM-ACTOR-OWNERSHIP",
  },
};
writeFileSync(outputPath, `${JSON.stringify(repaired, null, 2)}\n`);
console.log(JSON.stringify(repaired.actorOwnershipRepair, null, 2));
