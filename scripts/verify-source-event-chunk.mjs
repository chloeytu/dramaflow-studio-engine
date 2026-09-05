#!/usr/bin/env node
import { readFileSync } from "node:fs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`缺少 --${name}`);
  return process.argv[index + 1];
}

const sourcePath = argument("source");
const jsonPath = argument("json");
const rangeStart = Number(argument("start"));
const rangeEnd = Number(argument("end"));
if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd) || rangeStart < 1 || rangeEnd < rangeStart) {
  throw new Error("章节范围无效");
}

const source = readFileSync(sourcePath, "utf8").replace(/^\uFEFF/, "");
const parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
const events = Array.isArray(parsed) ? parsed : parsed.events ?? parsed.data?.events;
if (!Array.isArray(events) || events.length === 0) throw new Error("事件数组为空");

const chapterPattern = /^第(\d+)章[^\n]*(?:\n|$)/gm;
const headings = [...source.matchAll(chapterPattern)].map((match) => ({
  chapterNumber: Number(match[1]),
  startChar: match.index,
}));
const chapterBounds = new Map();
for (const [index, heading] of headings.entries()) {
  chapterBounds.set(heading.chapterNumber, {
    startChar: heading.startChar,
    endCharExclusive: headings[index + 1]?.startChar ?? source.length,
  });
}

const ids = new Set();
const chapterCounts = new Map();
const templatePhrases = [
  "围绕本章",
  "围绕“",
  "对应局面",
  "处理当章",
  "资源、关系或危险",
  "采取行动并改变局面",
  "见结果/代价",
  "见当章原文",
  "见同一定位块",
  "见同块原文",
  "处理当前资源、风险、关系或生产问题",
  "处理当前生存、风险、资源或关系问题",
];
const failures = [];
const warnings = [];

for (const [index, event] of events.entries()) {
  const label = event?.id ?? `events[${index}]`;
  const chapterNumber = Number(event?.chapterNumber ?? event?.chapter);
  const span = event?.sourceSpan;
  if (!/^SE-C\d{4}-\d{3}$/.test(String(event?.id ?? ""))) failures.push(`${label}: 事件 ID 无效`);
  if (ids.has(event?.id)) failures.push(`${label}: 事件 ID 重复`);
  ids.add(event?.id);
  const idChapter = Number(String(event?.id ?? "").match(/^SE-C(\d{4})-/)?.[1]);
  if (!Number.isInteger(chapterNumber) || chapterNumber < rangeStart || chapterNumber > rangeEnd) failures.push(`${label}: 章节越界`);
  if (idChapter !== chapterNumber) failures.push(`${label}: ID 与章节不一致`);
  chapterCounts.set(chapterNumber, (chapterCounts.get(chapterNumber) ?? 0) + 1);
  const bounds = chapterBounds.get(chapterNumber);
  if (!bounds) failures.push(`${label}: 原文中找不到章节`);
  if (!span || !Number.isInteger(span.startChar) || !Number.isInteger(span.endCharInclusive)) {
    failures.push(`${label}: 缺少精确字符范围`);
    continue;
  }
  if (span.startChar > span.endCharInclusive || span.startChar < 0 || span.endCharInclusive >= source.length) failures.push(`${label}: 字符范围无效`);
  if (bounds && (span.startChar < bounds.startChar || span.endCharInclusive >= bounds.endCharExclusive)) failures.push(`${label}: span 跨出本章`);
  const excerpt = source.slice(span.startChar, span.endCharInclusive + 1);
  const quote = String(event?.evidenceQuote ?? "");
  if (!quote || [...quote].length > 25) failures.push(`${label}: 逐字证据为空或超过25字`);
  if (quote && !excerpt.includes(quote)) failures.push(`${label}: 逐字证据不在 span 内`);
  if (!Array.isArray(event?.participants) || event.participants.length === 0) failures.push(`${label}: 缺少真实参与者`);
  for (const field of ["trigger", "actorGoal", "action", "obstacle", "result"]) {
    if (typeof event?.[field] !== "string" || event[field].trim().length < 2) failures.push(`${label}: ${field} 不具体`);
  }
  const semanticText = [event?.trigger, event?.actorGoal, event?.action, event?.obstacle, event?.result].join(" ");
  for (const phrase of templatePhrases) if (semanticText.includes(phrase)) failures.push(`${label}: 命中模板套话“${phrase}”`);
  if (event?.atomicityVerified !== true) failures.push(`${label}: 未确认原子性`);
  if (!new Set(["direct", "causal", "unrelated"]).has(event?.protagonistRelevance)) failures.push(`${label}: 主角相关度无效`);
  if (![0, 1, 2, null].includes(event?.protagonistCausalDistance ?? null)) failures.push(`${label}: 主角因果距离无效`);
  if (event?.protagonistRelevance === "direct" && event?.protagonistCausalDistance !== 0) failures.push(`${label}: direct事件的因果距离必须为0`);
  if (event?.protagonistRelevance === "causal" && ![1, 2].includes(event?.protagonistCausalDistance)) failures.push(`${label}: causal事件的因果距离必须为1或2`);
  if (event?.protagonistRelevance === "unrelated" && event?.protagonistCausalDistance !== null) failures.push(`${label}: unrelated事件的因果距离必须为null`);
  if (bounds && bounds.endCharExclusive - bounds.startChar > 1000 && excerpt.length > (bounds.endCharExclusive - bounds.startChar) * 0.8) {
    warnings.push(`${label}: span 覆盖本章超过80%，请人工确认没有把整章冒充原子事件`);
  }
}

for (let chapter = rangeStart; chapter <= rangeEnd; chapter += 1) {
  if (!chapterCounts.has(chapter)) failures.push(`第${chapter}章没有任何已核验事件`);
}
if (new Set(chapterCounts.values()).size === 1 && events.length === rangeEnd - rangeStart + 1) {
  warnings.push("每章恰好一条事件，必须人工确认不是固定模板拆分");
}

if (failures.length) {
  console.error(JSON.stringify({ ok: false, eventCount: events.length, failures, warnings }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({
  ok: true,
  range: [rangeStart, rangeEnd],
  eventCount: events.length,
  chapterEventCounts: Object.fromEntries([...chapterCounts.entries()].sort((a, b) => a[0] - b[0])),
  warnings,
}, null, 2));
