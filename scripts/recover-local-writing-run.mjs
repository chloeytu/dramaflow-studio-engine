#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [runId, manifestPath] = process.argv.slice(2);
if (!runId || !manifestPath) throw new Error("usage: recover-local-writing-run.mjs <run-id> <manifest-path>");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const output = manifest.expectedOutputs?.[0];
if (!output) throw new Error("manifest has no expected output");
const envelope = JSON.parse(readFileSync(output.jsonPath, "utf8"));
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const textFiles = (output.textPaths ?? []).map((path) => ({ path, sha256: sha256(path) }));
const response = await fetch(manifest.callback.url, {
  method: "POST",
  headers: { "content-type": "application/json", [manifest.callback.tokenHeader]: manifest.callback.token },
  body: JSON.stringify({
    schemaVersion: "1.0",
    runId,
    manifestId: manifest.manifestId,
    projectId: manifest.projectId,
    artifactType: output.kind,
    artifactId: envelope.artifactId || `${output.kind}-${runId}`,
    version: Number(envelope.version ?? 1),
    status: "awaiting_human",
    jsonPath: output.jsonPath,
    markdownPath: output.markdownPath,
    jsonSha256: sha256(output.jsonPath),
    markdownSha256: sha256(output.markdownPath),
    ...(textFiles.length ? { textFiles } : {}),
  }),
});
const body = await response.text();
if (!response.ok) throw new Error(`${response.status}: ${body}`);
const parsed = JSON.parse(body);
console.log(JSON.stringify({ runId, status: parsed.run?.status, artifactId: parsed.run?.outputArtifactId }, null, 2));
