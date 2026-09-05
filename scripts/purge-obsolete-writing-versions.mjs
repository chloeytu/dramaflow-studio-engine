#!/usr/bin/env node
import { existsSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    project: { type: "string" },
    database: { type: "string" },
  },
});

if (!values.project) throw new Error("必须提供 --project");

const databasePath = values.database
  ?? "/Users/chloey/Library/Application Support/DramaFlow/dramaflow.sqlite";
const database = new DatabaseSync(databasePath);
database.exec("PRAGMA foreign_keys = ON");

const removableKinds = ["season_plan", "episode_outline", "episode_batch"];
const placeholders = removableKinds.map(() => "?").join(",");
const targets = database.prepare(`
  SELECT id, kind, scope_key AS scopeKey, version, status, path, metadata_json AS metadataJson
  FROM writing_artifacts
  WHERE project_id = ?
    AND status IN ('stale', 'legacy')
    AND kind IN (${placeholders})
  ORDER BY kind, scope_key, version
`).all(values.project, ...removableKinds);

if (!targets.length) {
  console.log(JSON.stringify({ projectId: values.project, deletedArtifacts: 0, deletedFiles: 0 }, null, 2));
  database.close();
  process.exit(0);
}

const targetIds = new Set(targets.map((artifact) => artifact.id));
const requestedPaths = new Set();
for (const artifact of targets) {
  requestedPaths.add(artifact.path);
  try {
    const metadata = JSON.parse(artifact.metadataJson || "{}");
    if (metadata.markdownPath) requestedPaths.add(metadata.markdownPath);
    for (const file of metadata.textFiles ?? []) {
      if (file?.path) requestedPaths.add(file.path);
    }
  } catch {
    // A malformed obsolete metadata payload must not prevent removal of its DB row.
  }
}

const idPlaceholders = targets.map(() => "?").join(",");
database.exec("BEGIN IMMEDIATE");
try {
  database.prepare(`UPDATE writing_runs SET output_artifact_id = NULL WHERE output_artifact_id IN (${idPlaceholders})`).run(...targetIds);
  database.prepare(`
    UPDATE episode_writing_state
    SET approved_artifact_id = NULL
    WHERE project_id = ? AND approved_artifact_id IN (${idPlaceholders})
  `).run(values.project, ...targetIds);
  database.prepare(`
    DELETE FROM writing_artifact_inputs
    WHERE artifact_id IN (${idPlaceholders}) OR input_artifact_id IN (${idPlaceholders})
  `).run(...targetIds, ...targetIds);
  database.prepare(`DELETE FROM writing_artifacts WHERE id IN (${idPlaceholders})`).run(...targetIds);
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  database.close();
  throw error;
}

const remainingPaths = new Set();
for (const artifact of database.prepare("SELECT path, metadata_json AS metadataJson FROM writing_artifacts").all()) {
  remainingPaths.add(artifact.path);
  try {
    const metadata = JSON.parse(artifact.metadataJson || "{}");
    if (metadata.markdownPath) remainingPaths.add(metadata.markdownPath);
    for (const file of metadata.textFiles ?? []) {
      if (file?.path) remainingPaths.add(file.path);
    }
  } catch {
    // Ignore malformed metadata while protecting the primary artifact path.
  }
}

const deletedFiles = [];
for (const filePath of requestedPaths) {
  if (!filePath || remainingPaths.has(filePath) || !existsSync(filePath)) continue;
  unlinkSync(filePath);
  deletedFiles.push(filePath);
}

const remainingObsolete = database.prepare(`
  SELECT COUNT(*) AS count
  FROM writing_artifacts
  WHERE project_id = ?
    AND status IN ('stale', 'legacy')
    AND kind IN (${placeholders})
`).get(values.project, ...removableKinds).count;
const protectedArtifacts = database.prepare(`
  SELECT kind, scope_key AS scopeKey, version, status, id
  FROM writing_artifacts
  WHERE project_id = ?
    AND kind IN (${placeholders})
  ORDER BY kind, scope_key, version
`).all(values.project, ...removableKinds);

database.close();
console.log(JSON.stringify({
  projectId: values.project,
  deletedArtifacts: targets.length,
  deletedFiles: deletedFiles.length,
  remainingObsolete,
  deletedByKind: Object.fromEntries(removableKinds.map((kind) => [kind, targets.filter((item) => item.kind === kind).length])),
  protectedArtifacts,
}, null, 2));
