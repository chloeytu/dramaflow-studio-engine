#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [jsonPath, manifestPath, markdownPath, stage, artifactType] = process.argv.slice(2);
if (![jsonPath, manifestPath, markdownPath, stage, artifactType].every(Boolean)) {
  throw new Error("usage: normalize-v4-flat-envelope.mjs <json> <manifest> <markdown> <stage> <artifact-type>");
}
const parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
const isEnvelope = Boolean(parsed.data && parsed.artifactType);
const data = { ...(isEnvelope ? parsed.data : parsed) };
if (stage === "architecture_review") {
  data.issues = Array.isArray(data.issues)
    ? data.issues
    : (Array.isArray(data.blockingFindings)
        ? data.blockingFindings
        : (Array.isArray(data.blockingIssues) ? data.blockingIssues : []));
  data.downstreamGate = data.downstreamGate && typeof data.downstreamGate === "object"
    ? data.downstreamGate
    : { unitOutliningAllowed: Boolean(data.unitOutliningAllowed) };
}
if (["cross_unit_review", "adaptation_review"].includes(stage) && !Array.isArray(data.issues)) {
  data.issues = Array.isArray(data.blockingFindings)
    ? data.blockingFindings
    : (Array.isArray(data.findings) ? data.findings : []);
}
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const envelope = {
  schemaVersion: "1.0",
  artifactId: typeof parsed.artifactId === "string" ? parsed.artifactId : randomUUID(),
  artifactType,
  version: Number(parsed.artifactVersion ?? parsed.version ?? 1),
  projectId: parsed.projectId,
  generatedAt: parsed.generatedAt ?? new Date().toISOString(),
  sourceManifestSha256: sha(manifestPath),
  markdownSha256: sha(markdownPath),
  status: "awaiting_human",
  data,
};
writeFileSync(jsonPath, `${JSON.stringify(envelope, null, 2)}\n`);
