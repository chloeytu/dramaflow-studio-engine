#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`缺少 --${name}`);
  return process.argv[index + 1];
}

const inputPath = argument("input");
const outputPath = argument("output");
const start = Number(argument("start"));
const end = Number(argument("end"));
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const events = (input.events ?? [])
  .filter((event) => event.chapterNumber >= start && event.chapterNumber <= end)
  .map((event) => ({
    id: event.id,
    chapter: event.chapterNumber,
    participants: event.participants,
    relevance: event.protagonistRelevance,
    distance: event.protagonistCausalDistance,
    evidence: event.evidenceQuote,
    trigger: event.trigger,
    goal: event.actorGoal,
    action: event.action,
    obstacle: event.obstacle,
    result: event.result,
    cost: event.cost,
    stateChanges: event.stateChanges,
  }));
if (!events.length) throw new Error("范围内没有事件");
const payload = {
  schemaVersion: "1.0",
  range: { start, end },
  eventCount: events.length,
  groupingRule: "同一主角目标＋连续阻力升级＋一个不可逆结果；每个事件只能进入一个macroEvent或明确omission",
  events,
};
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ outputPath, eventCount: events.length }));
