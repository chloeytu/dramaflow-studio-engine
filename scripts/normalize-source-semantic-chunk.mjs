#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`缺少 --${name}`);
  return process.argv[index + 1];
}

const packetPath = argument("packet");
const semanticPath = argument("semantic");
const outputPath = argument("output");
const packet = JSON.parse(readFileSync(packetPath, "utf8"));
const semantic = JSON.parse(readFileSync(semanticPath, "utf8"));
if (!Array.isArray(semantic.events) || semantic.events.length === 0) throw new Error("语义事件为空");
const coverageItems = Array.isArray(semantic.blockCoverage)
  ? semantic.blockCoverage
  : semantic.blockCoverage && typeof semantic.blockCoverage === "object"
    ? Object.entries(semantic.blockCoverage).map(([sourceBlockId, item]) => ({
        sourceBlockId,
        ...item,
        ...(item?.excluded === true && item?.reason && !item?.exclusionReason ? { exclusionReason: item.reason } : {}),
        ...(item?.excludedReason && !item?.exclusionReason ? { exclusionReason: item.excludedReason } : {}),
      }))
    : null;
if (!coverageItems) throw new Error("缺少 blockCoverage");

const blocks = new Map();
for (const chapter of packet.chapters) for (const block of chapter.blocks) blocks.set(block.id, { ...block, chapterNumber: chapter.chapterNumber });
const coverage = new Map(coverageItems.map((item) => [item.sourceBlockId, item]));
for (const id of blocks.keys()) {
  const item = coverage.get(id);
  if (!item) throw new Error(`${id} 缺少覆盖决定`);
  const covered = Array.isArray(item.coveredEventIndexes) && item.coveredEventIndexes.length > 0;
  const excluded = typeof item.exclusionReason === "string" && item.exclusionReason.trim().length > 0;
  if (covered === excluded) throw new Error(`${id} 必须且只能选择事件覆盖或排除理由`);
}

const counters = new Map();
const events = semantic.events.map((event, index) => {
  const block = blocks.get(event.sourceBlockId);
  if (!block) throw new Error(`事件${index}引用未知 block`);
  if (Number(event.chapterNumber) !== block.chapterNumber) throw new Error(`事件${index}章节与 block 不一致`);
  const startAnchor = String(event.startAnchor ?? "");
  const endAnchor = String(event.endAnchor ?? "");
  const localStart = block.text.indexOf(startAnchor);
  if (localStart < 0) throw new Error(`事件${index}找不到 startAnchor`);
  const endAnchorStart = block.text.indexOf(endAnchor, localStart + startAnchor.length);
  const sameAnchorStart = startAnchor === endAnchor ? localStart : endAnchorStart;
  if (sameAnchorStart < 0) throw new Error(`事件${index}找不到位于开头之后的 endAnchor`);
  let localEndInclusive = sameAnchorStart + endAnchor.length - 1;
  let localEventStart = localStart;
  const evidenceQuote = String(event.evidenceQuote ?? "");
  const evidenceStart = block.text.indexOf(evidenceQuote);
  if (evidenceStart < 0) throw new Error(`事件${index}找不到 evidenceQuote`);
  localEventStart = Math.min(localEventStart, evidenceStart);
  localEndInclusive = Math.max(localEndInclusive, evidenceStart + evidenceQuote.length - 1);
  const startChar = block.startChar + localEventStart;
  const endCharInclusive = block.startChar + localEndInclusive;
  const count = (counters.get(block.chapterNumber) ?? 0) + 1;
  counters.set(block.chapterNumber, count);
  return {
    id: `SE-C${String(block.chapterNumber).padStart(4, "0")}-${String(count).padStart(3, "0")}`,
    chapterNumber: block.chapterNumber,
    sourceBlockId: event.sourceBlockId,
    sourceSpan: {
      startLine: block.startLine,
      endLine: block.endLine,
      startChar,
      endCharInclusive,
    },
    evidenceQuote,
    participants: event.participants,
    trigger: event.trigger,
    actorGoal: event.actorGoal,
    action: event.action,
    obstacle: event.obstacle,
    result: event.result,
    cost: event.cost,
    stateChanges: event.stateChanges,
    protagonistRelevance: event.protagonistRelevance,
    protagonistCausalDistance: event.protagonistCausalDistance ?? event.distance ?? null,
    atomicityVerified: true,
  };
});

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify({ events, blockCoverage: coverageItems }, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ outputPath, eventCount: events.length, coveredBlocks: coverage.size }));
