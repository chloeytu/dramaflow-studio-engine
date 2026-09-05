import { readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { DramaDatabase } from "../database.js";
import type { BuilderVersion } from "../../shared/script-builder.js";
import { assertProjectWritable, isInside } from "../project-folders.js";
import { sha256, writingRoot } from "./parser.js";

export const BUILDER_CONTRACT = "script-builder-v1";
export const builderConflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

export function readBuilderArtifact<T>(database: DramaDatabase, projectId: string, id: string): BuilderVersion<T> {
  const project = database.getProject(projectId);
  const artifact = database.getWritingArtifact(id);
  if (!project || !artifact || artifact.projectId !== projectId || artifact.kind !== "builder_document") throw builderConflict("本项目工作区版本不存在");
  if (!isInside(realpathSync(project.rootPath), realpathSync(artifact.path))) throw builderConflict("工作区版本路径不属于本项目");
  const bytes = readFileSync(artifact.path);
  if (sha256(bytes) !== artifact.checksum) throw builderConflict(`工作区版本已被外部修改：${artifact.scopeKey}；请保留差异后另存版本`);
  const envelope = JSON.parse(bytes.toString("utf8"));
  if (envelope.projectId !== projectId || envelope.scope !== artifact.scopeKey) throw builderConflict("工作区内容的项目身份不匹配");
  return { artifact, data: envelope.data as T };
}

export function readBuilderVersion<T>(database: DramaDatabase, projectId: string, scope: string): BuilderVersion<T> | null {
  const artifact = database.listWritingArtifacts(projectId, "builder_document", scope)
    .sort((a, b) => b.version - a.version)[0];
  if (!artifact) return null;
  return readBuilderArtifact<T>(database, projectId, artifact.id);
}

// Dependencies describe the actual keys included in a prompt, not just a file path.
// No dependency keys means the consumer used the whole input. Draft edits alone
// never revoke the previously confirmed requirements.
function invalidateConsumers(database: DramaDatabase, projectId: string, previousId: string, replacementId: string, changedKeys?: string[]) {
  const pending: Array<{ id: string; keys?: string[] }> = [{ id: previousId, keys: changedKeys }];
  const visited = new Set<string>([replacementId]);
  while (pending.length) {
    const input = pending.shift()!;
    const rows = database.db.prepare(`SELECT a.id FROM writing_artifact_inputs i
      JOIN writing_artifacts a ON a.id = i.artifact_id
      WHERE i.input_artifact_id = ? AND a.project_id = ? AND a.contract_revision = ?`)
      .all(input.id, projectId, BUILDER_CONTRACT) as Array<{ id: string }>;
    for (const row of rows) {
      if (visited.has(row.id)) continue;
      const artifact = database.getWritingArtifact(row.id)!;
      const selectors = artifact.metadata.builderDependencies as Record<string, string[]> | undefined;
      const keys = selectors?.[input.id];
      if (input.keys && keys?.length && !keys.some(key => input.keys!.includes(key))) continue;
      visited.add(row.id);
      database.updateWritingArtifactStatus(row.id, "stale");
      database.updateWritingArtifactMetadata(row.id, { ...artifact.metadata,
        invalidatedBy: replacementId, invalidatedInput: input.id, changedKeys: input.keys ?? null });
      pending.push({ id: row.id });
    }
  }
}

/** Existing artifact versions + dependency links, without a second state store. */
export function saveBuilderVersion<T>(database: DramaDatabase, projectId: string, scope: string, data: T,
  options: { expectedId: string | null; inputIds?: string[]; metadata?: Record<string, unknown>;
    changedKeys?: string[]; beforeCommit?: (artifactId: string) => void }) {
  const project = assertProjectWritable(database, projectId);
  const current = readBuilderVersion<T>(database, projectId, scope);
  if ((current?.artifact.id ?? null) !== options.expectedId) throw Object.assign(new Error("版本已更新，请刷新后保存；不会覆盖他人修改"), { statusCode: 409 });
  const inputIds = options.inputIds ?? [];
  for (const id of inputIds) {
    const input = database.getWritingArtifact(id);
    if (!input || input.projectId !== projectId) throw new Error("禁止引用其他项目或不存在的产物");
    if (sha256(readFileSync(input.path)) !== input.checksum) throw new Error("上游版本内容已变化");
  }
  const content = JSON.stringify({ schemaVersion: 1, projectId, scope, data }, null, 2) + "\n";
  // Reject common credential formats rather than persisting them as project decisions.
  if (/\bsk-[A-Za-z0-9_-]{16,}|(?:api[_ -]?key|activation[_ -]?code|授权码)\s*[：:=]\s*\S+/i.test(content + JSON.stringify(options.metadata ?? {}))) {
    throw new Error("项目资料不能保存密钥或授权码，请使用本机私密配置");
  }
  const path = join(writingRoot(project.rootPath), "artifacts", `builder-${randomUUID()}.json`);
  if (!isInside(project.rootPath, path)) throw new Error("工作区产物必须属于本项目目录");
  writeFileSync(path, content, { flag: "wx" });
  try {
    const artifact = database.createWritingArtifact({
      projectId, kind: "builder_document", scopeKey: scope, path, checksum: sha256(content),
      contractRevision: BUILDER_CONTRACT, metadata: options.metadata ?? {}, inputArtifactIds: inputIds,
      beforeCommit: id => {
        const priorVersions = database.listWritingArtifacts(projectId, "builder_document", scope)
          .filter(item => item.id !== id).sort((a, b) => b.version - a.version);
        if ((priorVersions[0]?.id ?? null) !== options.expectedId) throw builderConflict("版本已更新，请刷新后保存；本次写入已回滚");
        if (current && !scope.endsWith(":draft")) {
          // A consumer may still use v1 after an unrelated v2 edit. A later
          // relevant edit must invalidate that consumer too, without rebinding
          // its provenance to a version it never actually read.
          for (const prior of priorVersions) invalidateConsumers(database, projectId, prior.id, id, options.changedKeys);
        }
        options.beforeCommit?.(id);
      },
    });
    return { artifact, data } satisfies BuilderVersion<T>;
  } catch (error) { unlinkSync(path); throw error; }
}
