import { readFileSync } from "node:fs";
import type { DramaDatabase } from "../database.js";
import type { ScriptBuilderState, ScriptBuilderSourceView } from "../../shared/script-builder.js";
import { documentTextFromBytes, parseNovelChapters, sha256 } from "./parser.js";
import { projectFolderStatus } from "../project-folders.js";
import { readBuilderVersion } from "./builder-store.js";
import type { BuilderRequirements } from "../../shared/script-builder.js";
import { readCraftDocuments } from "./builder-craft.js";
import { readStructureWorkspace } from "./builder-structure.js";
import { readBatch } from "./builder-batch.js";
import { readExecutionWorkspace } from "./builder-execution-settings.js";
import { readDeliveryWorkspace } from "./builder-delivery.js";
import { listBuilderReferences } from "./builder-references.js";
import { readLocationRegistryWorkspace } from "./builder-locations.js";
import { readOverseasWorkspace } from "./builder-overseas.js";

function fileStatus(path: string, expected: string): "same" | "changed" | "missing" {
  try { return sha256(readFileSync(path)) === expected ? "same" : "changed"; }
  catch { return "missing"; }
}

/** Read-only projection: no budget updates, model calls or approval promotion. */
export function readScriptBuilder(database: DramaDatabase, projectId: string): ScriptBuilderState {
  const project = database.getProject(projectId);
  if (!project) throw new Error("项目不存在");
  const folderStatus = projectFolderStatus(project);
  const structure = folderStatus === "available" ? readStructureWorkspace(database, projectId) : {
    draft: null, confirmed: null, currentBatchStart: null, currentBatchEpisodes: [], scenesDraft: null, scenesLocked: null };
  return {
    projectId,
    config: database.getAdaptationConfig(projectId),
    folderStatus, archived: !!project.archivedAt,
    requirementsDraft: folderStatus === "available" ? readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:draft") : null,
    requirementsConfirmed: folderStatus === "available" ? readBuilderVersion<BuilderRequirements>(database, projectId, "requirements:confirmed") : null,
    craft: folderStatus === "available" ? readCraftDocuments(database, projectId) : { analysis: null, facts: null, dialogue: null },
    overseas: folderStatus === "available" ? readOverseasWorkspace(database, projectId) : {
      document: null,
      skillStatus: { installed: false, skillId: "overseas-writing-skill", publicVersion: null,
        authorization: "unknown", protectedRetrievalAvailable: false, message: "项目目录需要重新定位后再核对技能状态。" },
    },
    locations: folderStatus === "available" ? readLocationRegistryWorkspace(database, projectId) : { draft: null, confirmed: null, usage: [] },
    structure,
    currentBatch: structure.currentBatchStart ? readBatch(database, projectId, structure.currentBatchStart) : null,
    execution: folderStatus === "available" ? readExecutionWorkspace(database, projectId) : { draft: null, confirmed: null, localProfiles: { sensenova: false, codex_cli: false }, requiresResave: false, recentRuns: [] },
    delivery: folderStatus === "available" ? readDeliveryWorkspace(database, projectId) : { readiness: { readyForSeasonReview: false, episodeCount: null,
      expectedBatchStarts: [], missingBatchStarts: [], unfinishedBatchStarts: [], staleBatchStarts: [], activeRunIds: [], reasons: ["项目目录需要重新定位"] },
      seasonReview: null, package: null, packageIntegrity: null },
    sources: database.listSourceDocuments(projectId).filter(item => item.kind === "novel").map(document => {
      const snapshot = fileStatus(document.snapshotPath, document.checksum);
      return {
        document,
        snapshotStatus: snapshot === "same" ? "verified" : snapshot,
        originalStatus: fileStatus(document.originalPath, document.checksum),
        chapterCount: database.listSourceChapters(document.id).length,
      };
    }),
    references: listBuilderReferences(database, projectId),
    // Imported scripts remain historical inputs, never completed builder work.
    legacyBatchCount: database.listWritingArtifacts(projectId, "episode_batch")
      .filter(item => item.metadata.directScriptImport === true).length,
  };
}

export function readBuilderSource(
  database: DramaDatabase, projectId: string, documentId: string, chapterNumber?: number,
): ScriptBuilderSourceView {
  const document = database.getSourceDocument(documentId);
  if (!document || document.projectId !== projectId || document.kind !== "novel") throw new Error("本项目原著版本不存在");
  const bytes = readFileSync(document.snapshotPath);
  if (sha256(bytes) !== document.checksum) throw new Error("原著快照摘要不符，已拒绝展示为可信原文");
  const text = documentTextFromBytes(document.originalPath, bytes).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const parsed = parseNovelChapters(document.id, document.checksum, text);
  // Derive line/offset evidence from verified source bytes, not mutable AI beats.
  let line = 1, cursor = 0;
  const lineAt = (offset: number) => {
    while (cursor < offset) if (text[cursor++] === "\n") line++;
    return line;
  };
  const chapters = parsed.map(item => ({
    number: item.chapterNumber, title: item.title, checksum: item.checksum,
    startLine: lineAt(item.startOffset), endLine: lineAt(Math.max(item.startOffset, item.endOffset - 1)),
  }));
  const selectedIndex = chapterNumber == null ? -1 : parsed.findIndex(item => item.chapterNumber === chapterNumber);
  if (chapterNumber != null && selectedIndex < 0) throw new Error("章节不存在");
  return {
    documentId, checksum: document.checksum, chapters,
    selected: selectedIndex < 0 ? null : {
      ...chapters[selectedIndex],
      text: text.slice(parsed[selectedIndex].startOffset, parsed[selectedIndex].endOffset).trim(),
      lines: text.split("\n").slice(chapters[selectedIndex].startLine - 1, chapters[selectedIndex].endLine)
        .map((value, index) => ({ number: chapters[selectedIndex].startLine + index, text: value })),
    },
  };
}
