#!/usr/bin/env node
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { env, pipeline } from "@huggingface/transformers";

const MODEL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    database: { type: "string" }, project: { type: "string" },
    isolation: { type: "string" }, query: { type: "string" },
    limit: { type: "string", default: "12" }, batch: { type: "string", default: "24" },
  },
});
const command = positionals[0];
if (!['index', 'search', 'status'].includes(command)) {
  throw new Error("用法：dramaflow-memory-vectors.mjs <index|search|status> [--project UUID] [--isolation KEY] [--query TEXT]");
}
const databasePath = values.database ?? process.env.DRAMAFLOW_DATABASE ?? join(homedir(), "Library", "Application Support", "DramaFlow", "dramaflow.sqlite");
const db = new DatabaseSync(databasePath);
db.exec(`CREATE TABLE IF NOT EXISTS writing_memory_vectors (
  memory_id TEXT PRIMARY KEY REFERENCES writing_memories(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL, dimensions INTEGER NOT NULL, content_checksum TEXT NOT NULL,
  vector_blob BLOB NOT NULL, updated_at TEXT NOT NULL
)`);

const conditions = ["m.approved = 1"];
const params = [];
if (values.project) { conditions.push("m.project_id = ?"); params.push(values.project); }
if (values.isolation) { conditions.push("m.isolation_key = ?"); params.push(values.isolation); }
const rows = db.prepare(`SELECT m.id, m.project_id AS projectId, m.isolation_key AS isolationKey,
  m.kind, m.summary, m.content, m.updated_at AS updatedAt,
  v.model_id AS modelId, v.content_checksum AS vectorChecksum, v.vector_blob AS vectorBlob,
  v.dimensions
  FROM writing_memories m LEFT JOIN writing_memory_vectors v ON v.memory_id = m.id
  WHERE ${conditions.join(" AND ")} ORDER BY m.updated_at DESC`).all(...params);
const checksum = (row) => createHash("sha256").update(`${row.summary}\n${row.content}`).digest("hex");

if (command === "status") {
  const ready = rows.filter((row) => row.modelId === MODEL && row.vectorChecksum === checksum(row)).length;
  process.stdout.write(`${JSON.stringify({ databasePath, model: MODEL, approvedMemories: rows.length, indexed: ready, staleOrMissing: rows.length - ready }, null, 2)}\n`);
  db.close();
  process.exit(0);
}

env.cacheDir = join(homedir(), "Library", "Caches", "DramaFlow", "onnx-models");
const extractor = await pipeline("feature-extraction", MODEL, { dtype: "q8" });
const embed = async (texts) => {
  const output = await extractor(texts, { pooling: "mean", normalize: true });
  const dimensions = output.dims.at(-1);
  return texts.map((_, index) => Float32Array.from(output.data.slice(index * dimensions, (index + 1) * dimensions)));
};

if (command === "index") {
  const pending = rows.filter((row) => row.modelId !== MODEL || row.vectorChecksum !== checksum(row));
  const batchSize = Math.max(1, Math.min(64, Number(values.batch)));
  const statement = db.prepare(`INSERT INTO writing_memory_vectors(
    memory_id, model_id, dimensions, content_checksum, vector_blob, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(memory_id) DO UPDATE SET model_id=excluded.model_id, dimensions=excluded.dimensions,
    content_checksum=excluded.content_checksum, vector_blob=excluded.vector_blob, updated_at=excluded.updated_at`);
  for (let index = 0; index < pending.length; index += batchSize) {
    const group = pending.slice(index, index + batchSize);
    const vectors = await embed(group.map((row) => `${row.summary}\n${row.content}`));
    db.exec("BEGIN IMMEDIATE");
    try {
      for (let offset = 0; offset < group.length; offset += 1) {
        const vector = vectors[offset];
        statement.run(group[offset].id, MODEL, vector.length, checksum(group[offset]), Buffer.from(vector.buffer), new Date().toISOString());
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  process.stdout.write(`${JSON.stringify({ model: MODEL, indexed: pending.length, totalApproved: rows.length }, null, 2)}\n`);
  db.close();
  process.exit(0);
}

if (!values.query?.trim()) throw new Error("search 必须提供 --query");
const [queryVector] = await embed([values.query.trim()]);
const dot = (left, right) => {
  let score = 0;
  for (let index = 0; index < left.length; index += 1) score += left[index] * right[index];
  return score;
};
const results = rows.filter((row) => row.modelId === MODEL && row.vectorChecksum === checksum(row) && row.vectorBlob)
  .map((row) => {
    const bytes = row.vectorBlob;
    const vector = new Float32Array(bytes.buffer, bytes.byteOffset, row.dimensions);
    return { id: row.id, projectId: row.projectId, isolationKey: row.isolationKey, kind: row.kind, summary: row.summary, score: dot(queryVector, vector), updatedAt: row.updatedAt };
  })
  .sort((left, right) => right.score - left.score)
  .slice(0, Math.max(1, Math.min(50, Number(values.limit))));
process.stdout.write(`${JSON.stringify({ model: MODEL, query: values.query, results }, null, 2)}\n`);
db.close();
