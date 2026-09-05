import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [sourceArtifactPath, manifestPath, outputKind, note = ""] = process.argv.slice(2);
if (!sourceArtifactPath || !manifestPath || !outputKind) {
  throw new Error("usage: node rebind-writing-artifact.mjs SOURCE_ARTIFACT MANIFEST OUTPUT_KIND [NOTE]");
}

const source = JSON.parse(readFileSync(sourceArtifactPath, "utf8"));
const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes.toString("utf8"));
const output = manifest.expectedOutputs.find((item) => item.kind === outputKind);
if (!output) throw new Error(`manifest does not declare ${outputKind}`);
const sourceMarkdownPath = sourceArtifactPath.replace(/\.json$/i, ".md");
let markdown = readFileSync(sourceMarkdownPath, "utf8");
if (note) markdown += `\n\n## 本轮上游绑定说明\n\n${note}\n`;
writeFileSync(output.markdownPath, markdown, "utf8");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const artifact = {
  ...source,
  artifactId: randomUUID(),
  version: manifest.parameters.artifactVersion,
  generatedAt: new Date().toISOString(),
  sourceManifestSha256: sha256(manifestBytes),
  markdownSha256: sha256(readFileSync(output.markdownPath)),
  status: "awaiting_human",
};
writeFileSync(output.jsonPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ artifactId: artifact.artifactId, version: artifact.version, jsonPath: output.jsonPath, markdownPath: output.markdownPath }));
