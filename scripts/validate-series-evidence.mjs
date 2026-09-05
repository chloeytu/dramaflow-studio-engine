#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseSeriesSrt } from "../build-local/server/series-analysis.js";
import { readSeriesEvidenceQuality } from "../build-local/server/series-evidence-quality.js";

const index=process.argv.indexOf("--episode-dir");
if(index<0||!process.argv[index+1])throw new Error("Usage: node scripts/validate-series-evidence.mjs --episode-dir /absolute/EP001");
const root=resolve(process.argv[index+1]),tag=basename(root);
if(!/^EP\d+$/.test(tag)||!existsSync(root))throw new Error("episode-dir must identify an existing EPxxx evidence folder");
const report=readSeriesEvidenceQuality(root,join(root,`${tag}-拆解.json`),join(root,`${tag}-还原依据.json`),parseSeriesSrt(readFileSync(join(root,"transcript.srt"),"utf8")));
console.log(JSON.stringify(report,null,2));
process.exitCode=report.passed?0:1;
