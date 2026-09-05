import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [manifestPath, outputKind, artifactType] = process.argv.slice(2);
if (!manifestPath || !outputKind || !artifactType) {
  throw new Error("usage: node callback-writing-artifact.mjs MANIFEST OUTPUT_KIND ARTIFACT_TYPE");
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const output = manifest.expectedOutputs.find((item) => item.kind === outputKind);
if (!output) throw new Error(`manifest does not declare ${outputKind}`);
const artifact = JSON.parse(readFileSync(output.jsonPath, "utf8"));
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const body = {
  schemaVersion: "1.0",
  runId: manifest.callback.runId,
  manifestId: manifest.manifestId,
  projectId: manifest.projectId,
  artifactType,
  artifactId: artifact.artifactId,
  version: artifact.version,
  status: "awaiting_human",
  jsonPath: output.jsonPath,
  markdownPath: output.markdownPath,
  jsonSha256: sha256(output.jsonPath),
  markdownSha256: sha256(output.markdownPath),
};
const response = await fetch(manifest.callback.url, {
  method: "POST",
  headers: { "Content-Type": "application/json", [manifest.callback.tokenHeader]: manifest.callback.token },
  body: JSON.stringify(body),
});
const responseText = await response.text();
let responseSummary;
try {
  const parsed = JSON.parse(responseText);
  responseSummary = {
    status: response.status,
    ok: response.ok,
    runId: parsed.run?.id ?? null,
    runStatus: parsed.run?.status ?? null,
    outputArtifactId: parsed.run?.outputArtifactId ?? null,
    error: parsed.error ?? null,
  };
} catch {
  responseSummary = { status: response.status, ok: response.ok, body: responseText.slice(0, 1_500) };
}
console.log(JSON.stringify(responseSummary));
if (!response.ok) process.exitCode = 1;
