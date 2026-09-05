#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function optionalArgument(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const chunksRoot = optionalArgument("chunks", ".tmp-source-v22/verified");
const retryLedgerPath = optionalArgument("retry-ledger", ".tmp-source-v22/retry-ledger.json");
const outputPath = optionalArgument("output", ".tmp-source-v22/assembled/atomic-events.json");
const expectedStart = Number(optionalArgument("start", "1"));
const expectedEnd = Number(optionalArgument("end", "220"));

if (!Number.isInteger(expectedStart) || !Number.isInteger(expectedEnd) || expectedStart < 1 || expectedEnd < expectedStart) {
  throw new Error("章节范围无效");
}
if (!existsSync(retryLedgerPath)) throw new Error(`缺少返修账本：${retryLedgerPath}`);

const retryLedger = JSON.parse(readFileSync(retryLedgerPath, "utf8"));
const chunkNames = readdirSync(chunksRoot)
  .filter((name) => /^\d{3}-\d{3}$/.test(name) && existsSync(join(chunksRoot, name, "events.json")))
  .sort((a, b) => Number(a.slice(0, 3)) - Number(b.slice(0, 3)));

const chunks = [];
const events = [];
const blockCoverage = [];
const eventIds = new Set();
let expectedNext = expectedStart;

for (const name of chunkNames) {
  const [start, end] = name.split("-").map(Number);
  if (end < expectedStart || start > expectedEnd) continue;
  if (start !== expectedNext) throw new Error(`章节分块不连续：期待从${expectedNext}章开始，实际为${name}`);
  if (end > expectedEnd) throw new Error(`章节分块越界：${name}`);

  const path = join(chunksRoot, name, "events.json");
  const bytes = readFileSync(path);
  const value = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(value.events)) throw new Error(`分块结构无效：${name}`);
  const retry = retryLedger.chunks?.[name] ?? Object.entries(retryLedger.chunks ?? {})
    .map(([range, item]) => ({ range, item, bounds: range.split("-").map(Number) }))
    .find(({ item, bounds }) => bounds[0] <= start && bounds[1] >= end && item.eventCount === value.events.length)?.item;
  if (!retry || !String(retry.status ?? "").startsWith("accepted")) throw new Error(`分块未通过返修账本验收：${name}`);
  if (retry.eventCount !== value.events.length) throw new Error(`返修账本事件数不一致：${name}`);

  const indexOffset = events.length;
  for (const event of value.events) {
    if (event.chapterNumber < start || event.chapterNumber > end) throw new Error(`事件章节越出分块：${event.id}`);
    if (eventIds.has(event.id)) throw new Error(`事件ID重复：${event.id}`);
    eventIds.add(event.id);
    events.push(event);
  }
  const coverageRows = Array.isArray(value.blockCoverage)
    ? value.blockCoverage
    : value.events.map((event, eventIndex) => ({
        sourceBlockId: event.sourceBlockId ?? `LEGACY-${event.id}`,
        eventIndexes: [eventIndex],
        synthesizedFromVerifiedEvent: true,
      }));
  for (const coverage of coverageRows) {
    blockCoverage.push({
      ...coverage,
      eventIndexes: (coverage.eventIndexes ?? []).map((index) => index + indexOffset),
      chunk: name,
    });
  }
  chunks.push({
    range: name,
    start,
    end,
    eventCount: value.events.length,
    coveredBlockCount: coverageRows.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    attempts: retry.attempts,
    acceptance: retry.status,
  });
  expectedNext = end + 1;
}

if (expectedNext !== expectedEnd + 1) throw new Error(`章节范围不完整：已连续到${expectedNext - 1}章，目标为${expectedEnd}章`);

const payload = {
  schemaVersion: "1.0",
  range: { start: expectedStart, end: expectedEnd },
  chunkCount: chunks.length,
  eventCount: events.length,
  coveredBlockCount: blockCoverage.length,
  chunks,
  events,
  blockCoverage,
};
const canonical = JSON.stringify(payload);
const output = {
  ...payload,
  contentSha256: createHash("sha256").update(canonical).digest("hex"),
};
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ outputPath, chunkCount: chunks.length, eventCount: events.length, coveredBlockCount: blockCoverage.length, contentSha256: output.contentSha256 }));
