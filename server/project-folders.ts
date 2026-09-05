import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { DramaDatabase } from "./database.js";
import type { Project } from "../shared/types.js";
import { APP_DATA_DIR } from "./config.js";

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ENGINE_ROOT = moduleRoot.endsWith(`${sep}build-local`) ? dirname(moduleRoot) : moduleRoot;
export const PROJECT_IDENTITY_FILE = ".dramaflow-project.json";

export class ProjectFolderError extends Error {
  constructor(message: string, public readonly code: string, public readonly statusCode = 409) { super(message); }
}

export function isInside(root: string, candidate: string) {
  const part = relative(root, candidate);
  return part === "" || (!part.startsWith(`..${sep}`) && part !== ".." && !isAbsolute(part));
}

function actualDirectory(path: string) {
  if (!isAbsolute(path)) throw new ProjectFolderError("请选择现有文件夹的绝对路径", "INVALID_PROJECT_DIRECTORY", 400);
  try {
    const actual = realpathSync(path);
    if (!statSync(actual).isDirectory()) throw new Error("not a directory");
    return actual;
  } catch {
    throw new ProjectFolderError("项目目录不可用，需要重新定位；不会创建同名空目录", "PROJECT_RELOCATION_REQUIRED");
  }
}

function identityAt(root: string): { projectId: string; schemaVersion: number } | null {
  const path = join(root, PROJECT_IDENTITY_FILE);
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value.schemaVersion !== 1 || typeof value.projectId !== "string") throw new Error("invalid");
    return value;
  } catch { throw new ProjectFolderError("项目身份清单损坏，请核对原清单，不能覆盖", "PROJECT_IDENTITY_INVALID"); }
}

function checkRoot(database: DramaDatabase, path: string, selfId?: string) {
  const root = actualDirectory(path);
  const engine = realpathSync(ENGINE_ROOT);
  if (isInside(engine, root) || isInside(root, engine)) {
    throw new ProjectFolderError("项目目录不能位于引擎代码目录内，也不能包含代码目录", "PROJECT_CODE_OVERLAP");
  }
  for (const project of database.listProjects(true)) {
    if (project.id === selfId) continue;
    let other = resolve(project.rootPath);
    try { other = realpathSync(other); } catch { /* Offline roots remain reserved. */ }
    if (root === other) return { root, duplicate: project };
    if (isInside(other, root) || isInside(root, other)) {
      throw new ProjectFolderError(`目录与项目“${project.name}”重叠，请选择独立文件夹`, "PROJECT_DIRECTORY_OVERLAP");
    }
  }
  return { root, duplicate: null };
}

function ensureIdentity(project: Project) {
  const identity = identityAt(project.rootPath);
  if (identity && identity.projectId !== project.id) {
    throw new ProjectFolderError("目录身份属于另一项目，禁止串用", "PROJECT_IDENTITY_MISMATCH");
  }
  if (!identity) writeFileSync(join(project.rootPath, PROJECT_IDENTITY_FILE), JSON.stringify({
    schemaVersion: 1, projectId: project.id, createdAt: new Date().toISOString(),
  }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

/** Registration never creates a directory, clones content, or configures a story. */
export function bindProjectFolder(database: DramaDatabase, values: {
  name: string; rootPath: string; visualStyle?: Project["visualStyle"]; visualStyleNotes?: string;
}) {
  if (!values.name.trim()) throw new ProjectFolderError("项目名称不能为空", "PROJECT_NAME_REQUIRED", 400);
  const { root, duplicate } = checkRoot(database, values.rootPath);
  if (duplicate) {
    if (duplicate.archivedAt) throw new ProjectFolderError("该目录属于已归档项目，只能查看或导出", "PROJECT_ARCHIVED");
    ensureIdentity({ ...duplicate, rootPath: root });
    return { project: duplicate, created: false };
  }
  const identity = identityAt(root);
  if (identity) throw new ProjectFolderError("目录已带项目身份，请重新定位原项目，不能创建副本", "PROJECT_RELOCATION_REQUIRED");
  const project = database.createProject(values.name.trim(), root, values.visualStyle ?? "custom", values.visualStyleNotes ?? "");
  try { ensureIdentity(project); }
  catch (error) {
    database.db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    throw error;
  }
  return { project, created: true };
}

export function projectFolderStatus(project: Project) {
  try {
    const root = actualDirectory(project.rootPath);
    const identity = identityAt(root);
    if (identity && identity.projectId !== project.id) return "identity_mismatch" as const;
    return "available" as const;
  } catch { return "needs_relocation" as const; }
}

export function assertProjectWritable(database: DramaDatabase, projectId: string) {
  const project = database.getProject(projectId);
  if (!project) throw new ProjectFolderError("项目不存在", "PROJECT_NOT_FOUND", 404);
  if (project.archivedAt) throw new ProjectFolderError("项目已归档，只允许查看和导出", "PROJECT_ARCHIVED");
  const root = actualDirectory(project.rootPath);
  const identity = identityAt(root);
  if (identity && identity.projectId !== projectId) throw new ProjectFolderError("目录身份不匹配，需要重新定位", "PROJECT_IDENTITY_MISMATCH");
  const engine = realpathSync(ENGINE_ROOT);
  if (isInside(engine, root) || isInside(root, engine)) throw new ProjectFolderError("项目内容不能写入引擎代码目录", "PROJECT_CODE_OVERLAP");
  return project;
}

/** A moved directory must carry its original identity. Missing folders are not recovered by name. */
export function relocateProjectFolder(database: DramaDatabase, projectId: string, path: string) {
  const project = database.getProject(projectId);
  if (!project) throw new ProjectFolderError("项目不存在", "PROJECT_NOT_FOUND", 404);
  const { root, duplicate } = checkRoot(database, path, projectId);
  if (duplicate) throw new ProjectFolderError("该目录已经关联其他项目", "PROJECT_DIRECTORY_OVERLAP");
  if (identityAt(root)?.projectId !== project.id) throw new ProjectFolderError("所选目录不包含本项目原身份清单，不能冒充恢复", "PROJECT_IDENTITY_MISMATCH");
  const changes: Array<{ table: string; id: string; column: string; before: string; after: string }> = [];
  const missing: string[] = [];
  for (const [table, columns] of Object.entries({
    source_documents: ["original_path", "snapshot_path"],
    writing_artifacts: ["path"],
  })) {
    const rows = database.db.prepare(`SELECT * FROM ${table} WHERE project_id = ?`).all(projectId) as Array<Record<string, unknown>>;
    for (const row of rows) for (const column of columns) {
      const before = String(row[column] ?? "");
      if (!isAbsolute(before) || !isInside(project.rootPath, before)) continue;
      const after = join(root, relative(project.rootPath, before));
      if (!existsSync(after) || !statSync(after).isFile()) { missing.push(before); continue; }
      if (!isInside(root, realpathSync(after))) { missing.push(`${before}（新位置指向项目外）`); continue; }
      const checksum = createHash("sha256").update(readFileSync(after)).digest("hex");
      if (checksum !== row.checksum) { missing.push(`${before}（新位置哈希不符）`); continue; }
      changes.push({ table, id: String(row.id), column, before, after });
    }
  }
  const receipt = { projectId, previousRoot: project.rootPath, root, changes, missing, createdAt: new Date().toISOString() };
  // Archived content remains byte-for-byte read-only even when its index is relocated.
  const receiptRoot = project.archivedAt ? join(APP_DATA_DIR, "relocations", project.id) : join(root, ".dramaflow", "relocations");
  if (!project.archivedAt) for (const directory of [join(root, ".dramaflow"), receiptRoot]) {
    if (existsSync(directory) && !isInside(root, realpathSync(directory))) throw new ProjectFolderError("重新定位回执路径指向项目外", "PROJECT_DIRECTORY_ESCAPE");
  }
  mkdirSync(receiptRoot, { recursive: true });
  const receiptPath = join(receiptRoot, `${randomUUID()}.json`);
  // Content files stay byte-identical. Unverified paths are retained as missing, never substituted.
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
  database.db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of changes) database.db.prepare(`UPDATE ${item.table} SET ${item.column} = ? WHERE id = ? AND project_id = ?`).run(item.after, item.id, projectId);
    database.updateProjectRoot(project.id, project.name, root);
    database.db.prepare("UPDATE writing_runs SET status = 'failed', error_message = '目录已迁移，需要基于新位置重新准备输入' WHERE project_id = ? AND status IN ('queued', 'running', 'validating')").run(projectId);
    database.db.exec("COMMIT");
  } catch (error) { database.db.exec("ROLLBACK"); throw error; }
  return { project: database.getProject(project.id)!, receiptPath, missing };
}
