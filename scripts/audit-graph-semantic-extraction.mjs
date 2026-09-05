#!/usr/bin/env node
import { readFileSync } from "node:fs";

const path = process.argv[2];
if (!path) throw new Error("用法：node scripts/audit-graph-semantic-extraction.mjs <graph.json>");
const graph = JSON.parse(readFileSync(path, "utf8"));
const events = graph.events ?? graph.data?.events ?? [];
const normalize = (value) => String(value ?? "").replace(/[\s，。！？；：“”‘’]/g, "");
const mechanicallyCopied = events.filter((event) => {
  const values = [event.trigger, event.actorGoal ?? event.goal, event.action, event.obstacle, event.result].map(normalize);
  return new Set(values).size < 3;
});
const missingExplicitOutcome = events.filter((event) => !String(event.result ?? "").trim());
const crossSpan = events.filter((event) => (event.sourceSpanIds ?? []).length !== 1 || event.chapterStart !== event.chapterEnd);
const report = {
  path,
  eventCount: events.length,
  mechanicallyCopiedCount: mechanicallyCopied.length,
  mechanicallyCopiedRate: events.length ? Number((mechanicallyCopied.length / events.length).toFixed(4)) : 0,
  missingExplicitOutcomeCount: missingExplicitOutcome.length,
  nonAtomicReferenceCount: crossSpan.length,
  sampleMechanicallyCopiedIds: mechanicallyCopied.slice(0, 20).map((event) => event.id),
  verdict: mechanicallyCopied.length || missingExplicitOutcome.length || crossSpan.length ? "reject" : "pass",
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.verdict !== "pass") process.exitCode = 1;
