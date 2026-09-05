#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`缺少 --${name}`);
  return process.argv[index + 1];
}

const semanticPath = argument("semantic");
const revisionPath = argument("revision");
const semantic = JSON.parse(readFileSync(semanticPath, "utf8"));
const revision = JSON.parse(readFileSync(revisionPath, "utf8"));
if (!Array.isArray(semantic.events) || !Array.isArray(revision.replaceBlockEvents)) throw new Error("修订格式无效");

for (const operation of revision.replaceBlockEvents) {
  const indexes = semantic.events.flatMap((event, index) => event.sourceBlockId === operation.sourceBlockId ? [index] : []);
  if (indexes.length === 0) throw new Error(`${operation.sourceBlockId} 没有可替换事件`);
  const insertAt = indexes[0];
  semantic.events = semantic.events.filter((event) => event.sourceBlockId !== operation.sourceBlockId);
  semantic.events.splice(insertAt, 0, ...operation.events);
}

const coverage = {};
for (const [sourceBlockId, item] of Object.entries(semantic.blockCoverage ?? {})) {
  const coveredEventIndexes = semantic.events.flatMap((event, index) => event.sourceBlockId === sourceBlockId ? [index] : []);
  coverage[sourceBlockId] = coveredEventIndexes.length
    ? { coveredEventIndexes }
    : item;
}
semantic.blockCoverage = coverage;
semantic.revisions = [...(semantic.revisions ?? []), {
  revisionId: revision.revisionId,
  reason: revision.reason,
  appliedAt: new Date().toISOString(),
}];
writeFileSync(semanticPath, `${JSON.stringify(semantic, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ semanticPath, eventCount: semantic.events.length, revisionId: revision.revisionId }));
