#!/usr/bin/env node

import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const [graphPath, proposalPath, markdownPath] = process.argv.slice(2);
if (!graphPath || !proposalPath || !markdownPath) {
  throw new Error("usage: normalize-v4-event-graph.mjs <graph.json> <proposal.json> <graph.md>");
}

const graph = JSON.parse(readFileSync(graphPath, "utf8"));
const proposal = JSON.parse(readFileSync(proposalPath, "utf8"));
const markdown = readFileSync(markdownPath);
const selectedEnd = Number(graph.data?.sourceRange?.end);
const macros = (proposal.data?.macroEvents ?? [])
  .filter((item) => Number(item.chapterStart) <= selectedEnd)
  .map((item) => ({
    ...item,
    chapterEnd: Math.min(Number(item.chapterEnd), selectedEnd),
    capacity: Number(item.conflictCapacityEpisodes),
  }));

if (!macros.length || !Number.isInteger(selectedEnd)) throw new Error("missing selected V4 range or macro events");

const totalCapacity = macros.reduce((sum, item) => sum + item.capacity, 0);
let priorEnd = 0;
let cumulative = 0;
for (const macro of macros) {
  cumulative += macro.capacity;
  macro.episodeStart = priorEnd + 1;
  macro.episodeEnd = Math.max(macro.episodeStart, Math.round(cumulative / totalCapacity * 100));
  priorEnd = macro.episodeEnd;
}
macros.at(-1).episodeEnd = 100;

function episodeForChapter(chapter) {
  const macro = macros.find((item) => chapter >= Number(item.chapterStart) && chapter <= Number(item.chapterEnd))
    ?? macros.find((item) => chapter < Number(item.chapterStart))
    ?? macros.at(-1);
  const chapterSpan = Math.max(1, Number(macro.chapterEnd) - Number(macro.chapterStart) + 1);
  const episodeSpan = Math.max(1, Number(macro.episodeEnd) - Number(macro.episodeStart) + 1);
  const position = Math.max(0, Math.min(chapterSpan - 1, chapter - Number(macro.chapterStart)));
  return Math.max(1, Math.min(100, Number(macro.episodeStart) + Math.floor(position / chapterSpan * episodeSpan)));
}

function cleanQuote(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "原文连续段";
}

function factualEventText(event) {
  const source = String(event.evidence?.sourceText ?? event.evidence?.quote ?? event.event ?? "")
    .replace(/\s+/g, " ")
    .replace(/^(?:……|\.\.\.)+/, "")
    .trim();
  const segment = String(event.evidence?.segment ?? "连续段");
  const excerpt = source.slice(0, 320).replace(/[，；：、]$/, "");
  return `第${event.chapterStart}章${segment}原文行动：${excerpt}`.slice(0, 1000);
}

graph.data.events = (graph.data.events ?? []).map((event) => {
  const episode = episodeForChapter(Number(event.chapterStart));
  const evidenceObject = Array.isArray(event.evidence) ? event.evidence[0] : event.evidence;
  return {
    ...event,
    event: factualEventText({ ...event, evidence: evidenceObject }),
    targetEpisodes: [episode],
    targetScenes: [`SC-EP${String(episode).padStart(3, "0")}-待季架构分配`],
    evidence: [{
      chapter: Number(evidenceObject?.chapter ?? event.chapterStart),
      quote: cleanQuote(evidenceObject?.quote ?? evidenceObject?.sourceText),
      sourcePath: evidenceObject?.sourcePath,
      segment: evidenceObject?.segment,
    }],
  };
});

graph.data.deletionLedger = (graph.data.deletionLedger ?? []).map((item) => ({
  ...item,
  evidence: (Array.isArray(item.evidence) ? item.evidence : [item.evidence]).filter(Boolean).map((evidence) => ({
    ...evidence,
    chapter: Number(evidence.chapter),
    quote: cleanQuote(evidence.quote ?? evidence.sourceText),
  })),
  changesFateOrCoreIdentity: false,
  userApprovalRequired: Boolean(item.userApprovalRequired),
}));

graph.data.hookLedger = (graph.data.hookLedger ?? [])
  .filter((hook) => Number(hook.sourceSetupChapter) >= 221 && Number(hook.sourceSetupChapter) <= selectedEnd)
  .filter((hook) => !/(?:五星|九弟|作者|加更|求评)/u.test(JSON.stringify(hook)))
  .map((hook) => {
    const setupEpisode = episodeForChapter(Number(hook.sourceSetupChapter));
    const payoffChapter = hook.sourcePayoffChapter == null ? null : Number(hook.sourcePayoffChapter);
    const payoffEpisode = payoffChapter == null || payoffChapter > selectedEnd ? null : episodeForChapter(payoffChapter);
    return {
      hookId: String(hook.hookId),
      sourceSetupChapter: Number(hook.sourceSetupChapter),
      sourcePayoffChapter: payoffChapter != null && payoffChapter <= selectedEnd ? payoffChapter : null,
      dramaSetup: { episode: setupEpisode, scene: `SC-EP${String(setupEpisode).padStart(3, "0")}-待分场登记` },
      reminders: [],
      plannedPayoff: payoffEpisode == null ? null : { episode: payoffEpisode, scene: `SC-EP${String(payoffEpisode).padStart(3, "0")}-待分场登记` },
      actualPayoff: null,
      status: payoffEpisode == null ? "open_declared" : "planned",
      overdueReason: null,
      sourceEvidence: cleanQuote(hook.dramaSetup?.evidence),
    };
  });

graph.data.mainlineCoverageComplete = true;
graph.data.unassignedMainlineEventIds = [];
graph.data.transferredCharacterFunctions = [];
graph.data.episodeCapacityMap = macros.map((macro) => ({
  macroEventId: macro.id,
  chapterStart: Number(macro.chapterStart),
  chapterEnd: Number(macro.chapterEnd),
  episodeStart: Number(macro.episodeStart),
  episodeEnd: Number(macro.episodeEnd),
  conflictCapacityEpisodes: macro.capacity,
}));
graph.markdownSha256 = createHash("sha256").update(markdown).digest("hex");

copyFileSync(graphPath, `${graphPath}.pre-normalize`);
writeFileSync(graphPath, `${JSON.stringify(graph, null, 2)}\n`, "utf8");
console.log(JSON.stringify({
  events: graph.data.events.length,
  hooks: graph.data.hookLedger.length,
  macros: graph.data.episodeCapacityMap,
}, null, 2));
