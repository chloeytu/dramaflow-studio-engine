import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [manifestPath, baseJsonPath, baseMarkdownPath] = process.argv.slice(2);
if (!manifestPath || !baseJsonPath || !baseMarkdownPath) {
  throw new Error("usage: node repackage-writing-artifact.mjs MANIFEST BASE_JSON BASE_MD");
}
const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes.toString("utf8"));
const base = JSON.parse(readFileSync(baseJsonPath, "utf8"));
const markdown = readFileSync(baseMarkdownPath, "utf8");
const declaration = manifest.expectedOutputs[0];
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const artifact = {
  ...base,
  artifactId: randomUUID(),
  version: manifest.parameters?.artifactVersion ?? manifest.artifactVersion,
  projectId: manifest.projectId,
  generatedAt: new Date().toISOString(),
  sourceManifestSha256: sha256(manifestBytes),
  markdownSha256: sha256(markdown),
  status: "awaiting_human",
};
writeFileSync(declaration.jsonPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
writeFileSync(declaration.markdownPath, markdown, "utf8");
console.log(JSON.stringify({ artifactId: artifact.artifactId, version: artifact.version, jsonPath: declaration.jsonPath }));
