import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { storyboardEntityIsAnimal } from "../build-local/server/storyboards.js";

const args = new Map(
  process.argv.slice(2).map((value) => {
    const [key, ...rest] = value.split("=");
    return [key, rest.join("=") || true];
  }),
);
const databasePath = String(
  args.get("--database") ??
    process.env.DRAMAFLOW_DATABASE ??
    join(homedir(), "Library", "Application Support", "DramaFlow", "dramaflow.sqlite"),
);
const projectId = args.get("--project-id");
const apply = args.has("--apply");
if (!projectId || projectId === true) {
  throw new Error("必须传入 --project-id=<id>，禁止无范围修复");
}

const db = new DatabaseSync(databasePath);
db.exec("PRAGMA foreign_keys = ON");
const rows = db.prepare(
  `SELECT s.*, e.number AS episode_number,
     GROUP_CONCAT(COALESCE(sh.source_text, ''), '\n\n') AS source_text
   FROM storyboard_asset_slots s
   JOIN episodes e ON e.id = s.episode_id
   LEFT JOIN storyboard_shot_assets link ON link.slot_id = s.id
   LEFT JOIN storyboard_shots sh ON sh.id = link.shot_id
   WHERE s.project_id = ? AND s.kind IN ('character', 'animal')
   GROUP BY s.id
   ORDER BY e.number, s.entity_name, s.kind`,
).all(projectId);

const projectEvidenceByEntity = new Map();
for (const row of rows) {
  const name = String(row.entity_name);
  const evidence = projectEvidenceByEntity.get(name) ?? [];
  evidence.push(String(row.source_text ?? ""));
  projectEvidenceByEntity.set(name, evidence);
}

const proposed = rows
  .map((row) => {
    const expectedKind = storyboardEntityIsAnimal(
      String(row.entity_name),
      (projectEvidenceByEntity.get(String(row.entity_name)) ?? []).join("\n\n"),
    ) ? "animal" : "character";
    return {
      id: String(row.id),
      episodeNumber: Number(row.episode_number),
      entityName: String(row.entity_name),
      currentKind: String(row.kind),
      expectedKind,
      state: String(row.state),
      imagePath: row.image_path ? String(row.image_path) : null,
    };
  })
  .filter((item) => item.currentKind !== item.expectedKind);

if (!apply) {
  console.log(JSON.stringify({ apply: false, databasePath, projectId, proposed }, null, 2));
  db.close();
  process.exit(0);
}
if (proposed.some((item) => item.state === "generating")) {
  throw new Error("存在正在生成的错分类资产，请等待任务结束后再修复");
}

const backupDir = join(dirname(databasePath), "backups");
mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = join(
  backupDir,
  `${basename(databasePath, ".sqlite")}-before-asset-kind-repair-${stamp}.sqlite`,
);
// VACUUM INTO creates a transactionally consistent snapshot even while the
// running app uses WAL mode.
db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);

const findTarget = db.prepare(
  `SELECT * FROM storyboard_asset_slots
   WHERE project_id = ? AND episode_id = ? AND entity_name = ?
     AND kind = ? AND variant_key = ?
   LIMIT 1`,
);
const mergeLinks = db.prepare(
  `INSERT OR IGNORE INTO storyboard_shot_assets(shot_id, slot_id)
   SELECT shot_id, ? FROM storyboard_shot_assets WHERE slot_id = ?`,
);
const transferUploadedImage = db.prepare(
  `UPDATE storyboard_asset_slots
   SET state = ?, image_path = ?, generation_prompt_path = NULL,
       generation_error = NULL, generation_provider = NULL,
       provider_task_id = NULL, generation_progress = 0, updated_at = ?
   WHERE id = ? AND image_path IS NULL`,
);
const reparentInherited = db.prepare(
  "UPDATE storyboard_asset_slots SET inherited_from_slot_id = ? WHERE inherited_from_slot_id = ?",
);
const deleteSlot = db.prepare("DELETE FROM storyboard_asset_slots WHERE id = ?");
const changeKind = db.prepare(
  `UPDATE storyboard_asset_slots
   SET kind = ?, generation_prompt_path = NULL, generation_error = NULL,
       generation_provider = NULL, provider_task_id = NULL,
       generation_progress = 0, updated_at = ?
   WHERE id = ?`,
);

const timestamp = new Date().toISOString();
const repaired = [];
db.exec("BEGIN IMMEDIATE");
try {
  for (const item of proposed) {
    const row = rows.find((candidate) => String(candidate.id) === item.id);
    const target = findTarget.get(
      projectId,
      String(row.episode_id),
      item.entityName,
      item.expectedKind,
      String(row.variant_key ?? ""),
    );
    if (target) {
      mergeLinks.run(String(target.id), item.id);
      if (
        !target.image_path &&
        item.imagePath &&
        item.state === "uploaded"
      ) {
        transferUploadedImage.run(
          item.state,
          item.imagePath,
          timestamp,
          String(target.id),
        );
      }
      reparentInherited.run(String(target.id), item.id);
      deleteSlot.run(item.id);
      repaired.push({ ...item, action: "merged", targetId: String(target.id) });
    } else {
      changeKind.run(item.expectedKind, timestamp, item.id);
      repaired.push({ ...item, action: "reclassified", targetId: item.id });
    }
  }
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}

const remainingCrossKindDuplicates = db.prepare(
  `SELECT e.number AS episode_number, s.entity_name, COUNT(DISTINCT s.kind) AS kind_count
   FROM storyboard_asset_slots s
   JOIN episodes e ON e.id = s.episode_id
   WHERE s.project_id = ? AND s.kind IN ('character', 'animal')
   GROUP BY s.episode_id, s.entity_name
   HAVING COUNT(DISTINCT s.kind) > 1`,
).all(projectId);
db.close();

console.log(JSON.stringify({
  apply: true,
  databasePath,
  backupPath,
  projectId,
  repaired,
  remainingCrossKindDuplicates,
}, null, 2));
