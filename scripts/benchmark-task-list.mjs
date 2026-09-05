import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DramaDatabase } from "../build-local/server/database.js";

const root = mkdtempSync(join(tmpdir(), "dramaflow-task-benchmark-"));
const database = new DramaDatabase(join(root, "benchmark.sqlite"));
try {
  const project = database.createProject("task-query-benchmark", join(root, "project"));
  database.db.exec("BEGIN");
  for (let i = 0; i < 500; i++) database.createTask({
    projectId: project.id, episodeNumber: Math.floor(i / 10) + 1, shotNumber: i % 10 + 1,
    prompt: "benchmark only", platform: "jimeng", primaryReference: join(root, "reference.png"),
  });
  database.db.exec("COMMIT");
  const prepare = database.db.prepare.bind(database.db);
  let queries = 0;
  database.db.prepare = (...args) => { queries++; return prepare(...args); };
  const start = performance.now();
  for (let i = 0; i < 20; i++) database.listTasks();
  console.log(JSON.stringify({ rows: 500, iterations: 20, queries, durationMs: performance.now() - start,
    node: process.version, note: "Synthetic local query benchmark; not model or end-to-end latency." }, null, 2));
} finally {
  database.close();
  rmSync(root, { recursive: true, force: true });
}
