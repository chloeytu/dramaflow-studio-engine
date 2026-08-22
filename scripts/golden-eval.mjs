#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sha256Pattern = /^[a-f0-9]{64}$/;

function fail(message) {
  throw new Error(message);
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.trim() === "") fail(`${label} 必须是非空字符串`);
  return value;
}

function isWithin(path, root) {
  const child = realpathSync(path);
  const parent = realpathSync(root);
  const offset = relative(parent, child);
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

function episodePattern(episode) {
  return new RegExp(`(?:EP\\s*0*${episode}(?!\\d)|第\\s*0*${episode}\\s*集|(?:^|\\n)\\s*${episode}-1\\b)`, "i");
}

export function verifyManifest(manifestPath) {
  const absoluteManifestPath = resolve(manifestPath);
  const manifest = JSON.parse(readFileSync(absoluteManifestPath, "utf8"));
  const errors = [];
  const warnings = [];

  const capture = (fn) => {
    try { fn(); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  };

  capture(() => requiredString(manifest.schemaVersion, "schemaVersion"));
  capture(() => requiredString(manifest.datasetId, "datasetId"));
  if (!Number.isInteger(manifest.version) || manifest.version < 1) errors.push("version 必须是正整数");
  if (manifest.policy?.contentMode !== "reference-only") errors.push("policy.contentMode 必须为 reference-only");
  if (manifest.policy?.networkAllowed !== false) errors.push("policy.networkAllowed 必须为 false");
  if (manifest.policy?.productionCallsAllowed !== false) errors.push("policy.productionCallsAllowed 必须为 false");

  const allowedRoots = Array.isArray(manifest.policy?.allowedRoots) ? manifest.policy.allowedRoots : [];
  if (allowedRoots.length === 0) errors.push("policy.allowedRoots 至少需要一个本地根目录");
  for (const [index, root] of allowedRoots.entries()) {
    if (typeof root !== "string" || !isAbsolute(root) || !existsSync(root)) {
      errors.push(`policy.allowedRoots[${index}] 不是存在的绝对路径`);
    }
  }

  const samples = Array.isArray(manifest.samples) ? manifest.samples : [];
  const ids = new Set();
  const paths = new Set();
  const results = [];
  for (const [index, sample] of samples.entries()) {
    const prefix = `samples[${index}]`;
    const sampleErrors = [];
    const add = (message) => sampleErrors.push(message);
    if (typeof sample.id !== "string" || sample.id.trim() === "") add("id 缺失");
    else if (ids.has(sample.id)) add(`id 重复：${sample.id}`);
    else ids.add(sample.id);
    if (typeof sample.projectId !== "string" || sample.projectId.trim() === "") add("projectId 缺失");
    if (!Number.isInteger(sample.episode) || sample.episode < 1) add("episode 必须是正整数");
    if (!["approved_baseline", "known_failure"].includes(sample.qualityLabel)) add("qualityLabel 非法");
    if (!Array.isArray(sample.expectedHardGates) || sample.expectedHardGates.length === 0) add("expectedHardGates 不能为空");
    if (sample.qualityLabel === "known_failure" && (!Array.isArray(sample.knownFailureModes) || sample.knownFailureModes.length === 0)) {
      add("known_failure 必须声明 knownFailureModes");
    }
    if (sample.qualityLabel === "approved_baseline" && sample.evidence?.status !== "approved") {
      add("approved_baseline 必须有 approved 状态证据");
    }
    if (sample.qualityLabel === "known_failure" && sample.evidence?.verdict !== "changes_requested") {
      add("known_failure 必须有 changes_requested 人工证据");
    }

    const sourcePath = sample.source?.path;
    const expectedSha = sample.source?.sha256;
    let actualSha = null;
    let headingMatches = false;
    if (typeof sourcePath !== "string" || !isAbsolute(sourcePath)) add("source.path 必须是绝对路径");
    else if (/^https?:\/\//i.test(sourcePath)) add("source.path 禁止网络地址");
    else if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) add(`源文件不存在：${sourcePath}`);
    else {
      if (paths.has(sourcePath)) add(`source.path 重复：${sourcePath}`);
      paths.add(sourcePath);
      const insideAllowedRoot = allowedRoots.some((root) => {
        try { return isWithin(sourcePath, root); } catch { return false; }
      });
      if (!insideAllowedRoot) add(`源文件超出 allowedRoots：${sourcePath}`);
      const bytes = readFileSync(sourcePath);
      actualSha = sha256(bytes);
      if (!sha256Pattern.test(expectedSha ?? "")) add("source.sha256 格式非法");
      else if (actualSha !== expectedSha) add(`SHA-256 不一致：${sample.id}`);
      const text = bytes.toString("utf8").slice(0, 4096);
      headingMatches = Number.isInteger(sample.episode) && episodePattern(sample.episode).test(text);
      if (!headingMatches) add(`剧集标识不匹配：${sample.id}`);
    }

    if (sampleErrors.length > 0) errors.push(...sampleErrors.map((message) => `${prefix}: ${message}`));
    results.push({
      id: sample.id ?? null,
      episode: sample.episode ?? null,
      qualityLabel: sample.qualityLabel ?? null,
      fileExists: typeof sourcePath === "string" && existsSync(sourcePath),
      sha256Matches: actualSha !== null && actualSha === expectedSha,
      episodeIdentityMatches: headingMatches,
      passed: sampleErrors.length === 0,
    });
  }

  const counts = Object.fromEntries(["approved_baseline", "known_failure"].map((label) => [
    label,
    samples.filter((sample) => sample.qualityLabel === label).length,
  ]));
  const expectedCounts = manifest.selection?.expectedCounts ?? {};
  for (const label of ["approved_baseline", "known_failure"]) {
    if (Number.isInteger(expectedCounts[label]) && counts[label] !== expectedCounts[label]) {
      errors.push(`${label} 数量为 ${counts[label]}，期望 ${expectedCounts[label]}`);
    }
  }
  if (samples.length === 0) errors.push("samples 不能为空");
  if (counts.approved_baseline === 0 || counts.known_failure === 0) errors.push("正样本与失败样本都必须存在");
  if (manifest.review?.identityBlindingRequired !== true) errors.push("review.identityBlindingRequired 必须为 true");
  if (!Array.isArray(manifest.review?.criteria) || manifest.review.criteria.length < 4) errors.push("review.criteria 至少需要四项质量指标");

  return {
    schemaVersion: "1.0",
    datasetId: manifest.datasetId ?? null,
    datasetVersion: manifest.version ?? null,
    manifestPath: absoluteManifestPath,
    verifiedAt: new Date().toISOString(),
    passed: errors.length === 0,
    counts,
    sampleResults: results,
    errors,
    warnings,
  };
}

function printUsage() {
  console.error("用法：node scripts/golden-eval.mjs verify --manifest <manifest.json> [--report <report.json>]");
}

const command = process.argv[2];
if (command !== "verify") {
  printUsage();
  process.exitCode = 2;
} else {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      manifest: { type: "string" },
      report: { type: "string" },
    },
  });
  if (!values.manifest) {
    printUsage();
    process.exitCode = 2;
  } else {
    try {
      const result = verifyManifest(values.manifest);
      const rendered = `${JSON.stringify(result, null, 2)}\n`;
      if (values.report) {
        const reportPath = resolve(values.report);
        if (!existsSync(dirname(reportPath))) fail(`报告目录不存在：${dirname(reportPath)}`);
        writeFileSync(reportPath, rendered, { encoding: "utf8", flag: "w" });
      }
      process.stdout.write(rendered);
      if (!result.passed) process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
