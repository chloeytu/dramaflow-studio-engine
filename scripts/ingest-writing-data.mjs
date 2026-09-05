#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const { values } = parseArgs({ options: {
  manifest: { type: "string" },
  data: { type: "string" },
  markdown: { type: "string" },
  artifactId: { type: "string" },
} });
if (!values.manifest || !values.data || !values.markdown) {
  throw new Error("必须提供 --manifest、--data、--markdown");
}

const manifestBytes = readFileSync(values.manifest);
const manifest = JSON.parse(manifestBytes.toString("utf8"));
const data = JSON.parse(readFileSync(values.data, "utf8"));
const markdownBytes = readFileSync(values.markdown);
const markdown = markdownBytes.toString("utf8");
const declaration = manifest.expectedOutputs?.[0];
if (!declaration?.kind || !declaration.jsonPath || !declaration.markdownPath) {
  throw new Error("manifest 缺少唯一预期产物声明");
}
if (declaration.textPaths?.length) {
  throw new Error("本脚本只回填无TXT的结构化产物；剧本批次请使用专用回填器");
}
if (!markdown.startsWith("# ")) throw new Error("Markdown 必须以一级标题开始");

const stageMap = {
  "source-index": "source_index",
  "existing-calibration": "script_calibration",
  "story-bible": "story_bible",
  "season-plan": "season_architecture",
  "episode-outlines": "episode_outline",
  review: "adaptation_review",
  coordination: "continuity_update",
};
const stage = stageMap[manifest.stage];
if (!stage) throw new Error(`不支持的结构化阶段：${manifest.stage}`);

const artifactId = values.artifactId || `${declaration.kind}-${randomUUID()}`;
const envelope = {
  schemaVersion: "1.0",
  artifactId,
  artifactType: declaration.kind,
  version: Number(manifest.parameters?.artifactVersion),
  projectId: manifest.projectId,
  generatedAt: new Date().toISOString(),
  sourceManifestSha256: sha256(manifestBytes),
  markdownSha256: sha256(markdownBytes),
  status: "awaiting_human",
  data,
};
if (!Number.isInteger(envelope.version) || envelope.version < 1) throw new Error("manifest 缺少合法 artifactVersion");

const { validateWritingOutput } = await import("../build-local/server/writing/schemas.js");
validateWritingOutput(stage, envelope);

writeFileSync(declaration.jsonPath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
writeFileSync(declaration.markdownPath, markdownBytes);
const jsonBytes = readFileSync(declaration.jsonPath);
const storedMarkdownBytes = readFileSync(declaration.markdownPath);
const response = await fetch(manifest.callback.url, {
  method: manifest.callback.method ?? "POST",
  headers: {
    "content-type": "application/json",
    [manifest.callback.tokenHeader ?? "x-dramaflow-callback-token"]: manifest.callback.token,
  },
  body: JSON.stringify({
    schemaVersion: "1.0",
    runId: manifest.callback.runId,
    manifestId: manifest.manifestId,
    projectId: manifest.projectId,
    artifactType: declaration.kind,
    artifactId,
    version: envelope.version,
    status: "awaiting_human",
    jsonPath: declaration.jsonPath,
    markdownPath: declaration.markdownPath,
    jsonSha256: sha256(jsonBytes),
    markdownSha256: sha256(storedMarkdownBytes),
  }),
});
const body = await response.text();
if (!response.ok) throw new Error(`回填失败 HTTP ${response.status}: ${body}`);
const parsed = JSON.parse(body);
process.stdout.write(`${JSON.stringify({
  runId: manifest.callback.runId,
  artifactId: parsed.artifact?.id,
  kind: parsed.artifact?.kind,
  status: parsed.artifact?.status,
  checksum: parsed.artifact?.checksum,
}, null, 2)}\n`);
