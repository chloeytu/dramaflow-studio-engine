#!/usr/bin/env node

import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    project: { type: "string" },
    database: { type: "string" },
    "run-root": { type: "string" },
  },
});

if (!values.project) throw new Error("必须提供 --project");

const databasePath = values.database
  ?? "/Users/chloey/Library/Application Support/DramaFlow/dramaflow.sqlite";
const database = new DatabaseSync(databasePath);
database.exec("PRAGMA foreign_keys = ON");

const project = database.prepare(`
  SELECT id, name, root_path AS rootPath
  FROM projects
  WHERE id = ?
`).get(values.project);

if (!project) {
  database.close();
  throw new Error(`项目不存在：${values.project}`);
}

const configuredRunRoot = resolve(
  values["run-root"] ?? join(project.rootPath, ".dramaflow", "writing", "runs"),
);
const expectedRunRoot = resolve(project.rootPath, ".dramaflow", "writing", "runs");

if (configuredRunRoot !== expectedRunRoot) {
  database.close();
  throw new Error(`运行目录与项目目录不一致：${configuredRunRoot}`);
}

const runRoot = existsSync(configuredRunRoot)
  ? realpathSync(configuredRunRoot)
  : configuredRunRoot;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isInside(parentPath, candidatePath) {
  const pathFromParent = relative(parentPath, resolve(candidatePath));
  return pathFromParent !== ""
    && pathFromParent !== ".."
    && !pathFromParent.startsWith(`..${sep}`)
    && !isAbsolute(pathFromParent);
}

function validatedRunDirectory(filePath, fieldName) {
  const runDirectory = resolve(dirname(filePath));
  const relativeDirectory = relative(runRoot, runDirectory);
  const firstPart = relativeDirectory.split(sep)[0];

  if (!isInside(runRoot, runDirectory) || !uuidPattern.test(firstPart)) {
    throw new Error(`${fieldName} 越出项目运行目录：${filePath}`);
  }

  return join(runRoot, firstPart);
}

const runs = database.prepare(`
  SELECT id, stage, scope_key AS scopeKey, status,
         manifest_path AS manifestPath,
         expected_output_path AS expectedOutputPath
  FROM writing_runs
  WHERE project_id = ?
  ORDER BY created_at, id
`).all(values.project);

const activeRuns = runs.filter((run) => ["running", "validating"].includes(run.status));
if (activeRuns.length) {
  database.close();
  throw new Error(`仍有 ${activeRuns.length} 个运行中任务，已中止清理`);
}

for (const run of runs) {
  validatedRunDirectory(run.manifestPath, "manifest_path");
  validatedRunDirectory(run.expectedOutputPath, "expected_output_path");
}

const protectedDirectories = new Set();
for (const run of database.prepare(`
  SELECT manifest_path AS manifestPath, expected_output_path AS expectedOutputPath
  FROM writing_runs
  WHERE project_id <> ?
`).all(values.project)) {
  if (isInside(runRoot, run.manifestPath)) {
    protectedDirectories.add(validatedRunDirectory(run.manifestPath, "其他项目 manifest_path"));
  }
  if (isInside(runRoot, run.expectedOutputPath)) {
    protectedDirectories.add(validatedRunDirectory(run.expectedOutputPath, "其他项目 expected_output_path"));
  }
}

const targetDirectories = [];
const ignoredEntries = [];
if (existsSync(runRoot)) {
  for (const entry of readdirSync(runRoot, { withFileTypes: true })) {
    const entryPath = join(runRoot, entry.name);
    if (!uuidPattern.test(entry.name)) {
      ignoredEntries.push(entryPath);
      continue;
    }
    if (entry.isSymbolicLink()) {
      database.close();
      throw new Error(`拒绝删除符号链接运行目录：${entryPath}`);
    }
    if (!entry.isDirectory()) {
      database.close();
      throw new Error(`UUID 运行项不是目录：${entryPath}`);
    }
    if (!protectedDirectories.has(resolve(entryPath))) targetDirectories.push(entryPath);
  }
}

const statusCounts = Object.fromEntries(
  database.prepare(`
    SELECT status, COUNT(*) AS count
    FROM writing_runs
    WHERE project_id = ?
    GROUP BY status
  `).all(values.project).map((row) => [row.status, Number(row.count)]),
);
const aiRunCallCount = Number(database.prepare(`
  SELECT COUNT(*) AS count
  FROM ai_run_calls
  WHERE project_id = ?
`).get(values.project).count);

database.exec("BEGIN IMMEDIATE");
try {
  database.prepare("DELETE FROM writing_runs WHERE project_id = ?").run(values.project);
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  database.close();
  throw error;
}

const deletedDirectories = [];
for (const directory of targetDirectories) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    database.close();
    throw new Error(`删除前目录安全校验失败：${directory}`);
  }
  rmSync(directory, { recursive: true, force: false });
  deletedDirectories.push(directory);
}

const remainingRuns = Number(database.prepare(`
  SELECT COUNT(*) AS count
  FROM writing_runs
  WHERE project_id = ?
`).get(values.project).count);
const remainingAiRunCalls = Number(database.prepare(`
  SELECT COUNT(*) AS count
  FROM ai_run_calls
  WHERE project_id = ?
`).get(values.project).count);
database.close();

console.log(JSON.stringify({
  projectId: values.project,
  projectName: project.name,
  runRoot,
  deletedRunRows: runs.length,
  deletedAiRunCalls: aiRunCallCount,
  deletedRunDirectories: deletedDirectories.length,
  orphanRunDirectoriesRemoved: Math.max(0, deletedDirectories.length - runs.length),
  removedByStatus: statusCounts,
  remainingRuns,
  remainingAiRunCalls,
  protectedDirectories: protectedDirectories.size,
  ignoredEntries,
}, null, 2));
