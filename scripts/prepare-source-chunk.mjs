#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`缺少 --${name}`);
  return process.argv[index + 1];
}

const sourcePath = argument("source");
const outputPath = argument("output");
const rangeStart = Number(argument("start"));
const rangeEnd = Number(argument("end"));
if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd) || rangeStart < 1 || rangeEnd < rangeStart) {
  throw new Error("章节范围无效");
}

const source = readFileSync(sourcePath, "utf8").replace(/^\uFEFF/, "");
const lineStarts = [0];
for (let index = 0; index < source.length; index += 1) if (source[index] === "\n") lineStarts.push(index + 1);
const lineOf = (char) => {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (lineStarts[middle] <= char) low = middle + 1;
    else high = middle - 1;
  }
  return high + 1;
};

const headings = [...source.matchAll(/^第(\d+)章\s*([^\n]*)$/gm)].map((match) => ({
  chapterNumber: Number(match[1]),
  title: match[2].trim(),
  headingStart: match.index,
  bodyStart: match.index + match[0].length + (source[match.index + match[0].length] === "\n" ? 1 : 0),
}));
const chapters = [];
for (const [index, heading] of headings.entries()) {
  if (heading.chapterNumber < rangeStart || heading.chapterNumber > rangeEnd) continue;
  const endCharExclusive = headings[index + 1]?.headingStart ?? source.length;
  const body = source.slice(heading.bodyStart, endCharExclusive);
  const blocks = [];
  const boundary = /(?:\n\s*\n+|……+)/g;
  let relativeStart = 0;
  const pieces = [];
  for (const match of body.matchAll(boundary)) {
    pieces.push([relativeStart, match.index]);
    relativeStart = match.index + match[0].length;
  }
  pieces.push([relativeStart, body.length]);
  for (const [pieceStart, pieceEnd] of pieces) {
    const raw = body.slice(pieceStart, pieceEnd);
    const leading = raw.search(/\S/);
    if (leading < 0) continue;
    const trailing = raw.match(/\s*$/)?.[0].length ?? 0;
    const startChar = heading.bodyStart + pieceStart + leading;
    const endCharInclusive = heading.bodyStart + pieceEnd - trailing - 1;
    const text = source.slice(startChar, endCharInclusive + 1);
    blocks.push({
      id: `SRC-C${String(heading.chapterNumber).padStart(4, "0")}-B${String(blocks.length + 1).padStart(3, "0")}`,
      startLine: lineOf(startChar),
      endLine: lineOf(endCharInclusive),
      startChar,
      endCharInclusive,
      text,
    });
  }
  chapters.push({
    chapterNumber: heading.chapterNumber,
    title: heading.title,
    startChar: heading.headingStart,
    endCharInclusive: endCharExclusive - 1,
    blocks,
  });
}
if (chapters.length !== rangeEnd - rangeStart + 1) throw new Error("章节包不连续");
const packet = {
  schemaVersion: "1.0",
  sourcePath,
  sourceSha256: createHash("sha256").update(readFileSync(sourcePath)).digest("hex"),
  range: { start: rangeStart, end: rangeEnd },
  chapters,
};
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(packet, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ outputPath, chapters: chapters.length, blocks: chapters.reduce((sum, chapter) => sum + chapter.blocks.length, 0) }));
