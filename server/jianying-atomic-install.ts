import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertJianyingEditorClosed, type JianyingProcessGateEvidence } from "./jianying-process-gate.js";

export interface StagedJianyingDraftInstallRequest<TValidation = void> {
  stagingPath: string;
  draftPath: string;
  draftRoot: string;
  draftName: string;
  validateStaging?: (stagingPath: string) => TValidation | Promise<TValidation>;
}

type EditorClosedVerifier = () => Promise<JianyingProcessGateEvidence>;

export async function installStagedJianyingDraftAtomically<TValidation = void>(
  request: StagedJianyingDraftInstallRequest<TValidation>,
  verifyEditorClosed: EditorClosedVerifier = assertJianyingEditorClosed,
) {
  const { stagingPath, draftPath, draftRoot, draftName } = request;
  try {
    for (const required of ["draft_content.json", "draft_info.json", "draft_meta_info.json"]) {
      if (!existsSync(join(stagingPath, required))) throw new Error(`临时草稿缺少 ${required}`);
    }
    const metaPath = join(stagingPath, "draft_meta_info.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    meta.draft_name = draftName;
    meta.draft_fold_path = draftPath;
    meta.draft_root_path = draftRoot;
    const temporaryMetaPath = `${metaPath}.${randomUUID()}.partial`;
    writeFileSync(temporaryMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    renameSync(temporaryMetaPath, metaPath);
    const beforeInstallProcessGate = await verifyEditorClosed();
    // This is deliberately the final potentially asynchronous gate before the
    // destination check and synchronous directory rename. A draft mutated while
    // the editor-process check was running must never become homepage-visible.
    const stagingValidation = await request.validateStaging?.(stagingPath);
    const stagingValidationCompletedAt = new Date().toISOString();
    if (existsSync(draftPath)) throw new Error(`目标草稿在临时构建期间出现，禁止覆盖：${draftPath}`);
    renameSync(stagingPath, draftPath);
    const installedAt = new Date().toISOString();
    return {
      beforeInstallProcessGate,
      stagingValidation,
      stagingValidationCompletedAt,
      installedAt,
      stagingPolicy: {
        mode: "adjacent_staging_then_atomic_rename" as const,
        stagingRoot: dirname(stagingPath),
        finalInstallUsedAtomicRename: true,
        temporaryDraftRemoved: true,
      },
    };
  } catch (error) {
    if (existsSync(stagingPath)) rmSync(stagingPath, { recursive: true, force: true });
    throw error;
  }
}
