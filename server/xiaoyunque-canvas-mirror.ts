import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GenerationTask } from "../shared/types.js";
import { APP_DATA_DIR, now } from "./config.js";
import { DramaDatabase } from "./database.js";
import { events, type DramaEvent } from "./events.js";

const execFileAsync = promisify(execFile);
const PIPPIT_CLI = process.env.PIPPIT_TOOL_CLI?.trim() || "/opt/homebrew/bin/pippit-tool-cli";

interface CanvasMirrorRow {
  id: string;
  projectId: string;
  episodeId: string;
  accountKey: string;
  canvasProjectId: string | null;
  canvasWebUrl: string | null;
  canvasVersion: string | null;
  state: {
    rootAssetId?: string;
    synced?: Record<string, {
      pippitAssetId: string;
      version: number;
      shotNumber: number;
      transactionId: string;
    }>;
  };
  status: string;
  errorMessage: string | null;
}

function parseJsonLine(output: string) {
  const line = output.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) throw new Error("小云雀 CLI 未返回 JSON");
  return JSON.parse(line) as Record<string, unknown>;
}

async function pippit(args: string[]) {
  const { stdout } = await execFileAsync(PIPPIT_CLI, args, {
    timeout: 150_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseJsonLine(stdout);
}

function mirrorRow(database: DramaDatabase, projectId: string, episodeId: string, accountKey = "account1") {
  const row = database.db.prepare(
    `SELECT * FROM xiaoyunque_canvas_mirrors
     WHERE project_id = ? AND episode_id = ? AND account_key = ?`,
  ).get(projectId, episodeId, accountKey) as Record<string, unknown> | undefined;
  return row ? {
    id: String(row.id), projectId: String(row.project_id), episodeId: String(row.episode_id),
    accountKey: String(row.account_key),
    canvasProjectId: row.canvas_project_id ? String(row.canvas_project_id) : null,
    canvasWebUrl: row.canvas_web_url ? String(row.canvas_web_url) : null,
    canvasVersion: row.canvas_version ? String(row.canvas_version) : null,
    state: JSON.parse(String(row.state_json || "{}")),
    status: String(row.status),
    errorMessage: row.error_message ? String(row.error_message) : null,
  } satisfies CanvasMirrorRow : null;
}

function saveMirror(database: DramaDatabase, values: CanvasMirrorRow) {
  database.db.prepare(
    `INSERT INTO xiaoyunque_canvas_mirrors(
      id, project_id, episode_id, account_key, canvas_project_id, canvas_web_url,
      canvas_version, state_json, status, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, episode_id, account_key) DO UPDATE SET
      canvas_project_id = excluded.canvas_project_id,
      canvas_web_url = excluded.canvas_web_url,
      canvas_version = excluded.canvas_version,
      state_json = excluded.state_json,
      status = excluded.status,
      error_message = excluded.error_message,
      updated_at = excluded.updated_at`,
  ).run(
    values.id, values.projectId, values.episodeId, values.accountKey,
    values.canvasProjectId, values.canvasWebUrl, values.canvasVersion,
    JSON.stringify(values.state), values.status, values.errorMessage, now(), now(),
  );
  return mirrorRow(database, values.projectId, values.episodeId, values.accountKey)!;
}

function recursiveNumber(value: unknown, keys: Set<string>): number | null {
  if (!value || typeof value !== "object") return null;
  for (const [key, candidate] of Object.entries(value as Record<string, unknown>)) {
    if (keys.has(key) && Number.isSafeInteger(Number(candidate))) return Number(candidate);
  }
  for (const candidate of Object.values(value as Record<string, unknown>)) {
    const nested = recursiveNumber(candidate, keys);
    if (nested != null) return nested;
  }
  return null;
}

function canvasContainsTask(payload: unknown, taskId: string, pippitAssetId?: string) {
  const serialized = JSON.stringify(payload);
  return serialized.includes(taskId) || Boolean(pippitAssetId && serialized.includes(pippitAssetId));
}

function canvasNode(task: GenerationTask, pippitAssetId: string) {
  return {
    type: "dramaflow_video_material",
    pippit_asset_id: pippitAssetId,
    title: `第${task.episodeNumber}集-shot${task.shotNumber}-v${task.version}`,
    metadata: {
      dramaflow_task_id: task.id,
      episode_number: task.episodeNumber,
      shot_number: task.shotNumber,
      version: task.version,
      source: "xiaoyunque_cli_download_mirror",
    },
    layout: {
      row: task.shotNumber,
      column: task.version,
      x: (task.version - 1) * 420,
      y: (task.shotNumber - 1) * 260,
    },
  };
}

export class XiaoyunqueCanvasMirrorCoordinator {
  private running = new Set<string>();
  private eventListener = (event: DramaEvent) => {
    if (event.type !== "task.downloaded") return;
    const taskId = (event.payload as { taskId?: string } | undefined)?.taskId;
    const task = taskId ? this.database.getTask(taskId) : null;
    if (!task || task.assignedPlatform !== "xiaoyunque" || task.xiaoyunqueAccountId !== "account1") return;
    void this.syncTask(task.id).catch(() => undefined);
  };

  constructor(private readonly database: DramaDatabase) {}

  start() {
    events.on("event", this.eventListener);
  }

  stop() {
    events.off("event", this.eventListener);
  }

  async syncEpisode(projectId: string, episodeNumber: number) {
    const tasks = this.database.listTasks(
      `WHERE t.project_id = ? AND e.number = ? AND scope.kind = 'formal'
       AND (t.assigned_platform = 'xiaoyunque' OR t.platform = 'xiaoyunque')
       AND t.xiaoyunque_account_id = 'account1' AND t.output_path IS NOT NULL`,
      [projectId, episodeNumber],
    ).sort((left, right) => left.shotNumber - right.shotNumber || left.version - right.version);
    if (!tasks.length) throw new Error("该集没有小云雀账号1的已下载视频");
    let result: CanvasMirrorRow | null = null;
    for (const task of tasks) result = await this.syncTask(task.id);
    return result;
  }

  async syncTask(taskId: string) {
    if (this.running.has(taskId)) throw new Error("该素材正在回填小云雀画布");
    this.running.add(taskId);
    try {
      return await this.syncTaskInternal(taskId);
    } finally {
      this.running.delete(taskId);
    }
  }

  private async assertLogin(accountExpectedUid: string | null) {
    const status = await pippit(["status"]);
    if (!status.logged_in) throw new Error("小云雀 CLI 尚未登录");
    const uid = String(status.uid || "");
    if (accountExpectedUid && uid !== accountExpectedUid) {
      throw new Error(`当前小云雀 OAuth 身份 ${uid || "未知"} 与任务账号绑定 ${accountExpectedUid} 不一致，请先切换登录`);
    }
    return uid;
  }

  private async syncTaskInternal(taskId: string) {
    const task = this.database.getTask(taskId);
    if (!task || task.assignedPlatform !== "xiaoyunque" || task.xiaoyunqueAccountId !== "account1") {
      throw new Error("只有小云雀账号1 CLI 下载任务需要回填画布");
    }
    if (!task.outputPath) throw new Error("视频尚未下载");
    const project = this.database.getProject(task.projectId);
    if (!project) throw new Error("项目不存在");
    const account = this.database.listPlatformAccounts(project.id).find((item) =>
      item.platform === "xiaoyunque" && item.accountKey === "account1" && item.enabled,
    );
    if (!account || account.canvasMode !== "mirror") throw new Error("小云雀账号1未启用画布镜像后端");
    const uid = await this.assertLogin(account.expectedOAuthIdentity);
    if (!account.expectedOAuthIdentity && uid) this.database.db.prepare(
      "UPDATE platform_accounts SET expected_oauth_identity = ?, updated_at = ? WHERE id = ?",
    ).run(uid, now(), account.id);

    let mirror = mirrorRow(this.database, project.id, task.episodeId, "account1");
    if (mirror?.state.synced?.[task.id]) return mirror;
    if (!mirror) mirror = saveMirror(this.database, {
      id: randomUUID(), projectId: project.id, episodeId: task.episodeId, accountKey: "account1",
      canvasProjectId: null, canvasWebUrl: null, canvasVersion: null, state: { synced: {} },
      status: "creating", errorMessage: null,
    });

    if (!mirror.canvasProjectId || !mirror.state.rootAssetId) {
      try {
        const created = await pippit([
          "canvas", "create", "--title",
          `${project.name}-EP${task.episodeNumber}-视频素材`.slice(0, 50),
          "--request-id", `dramaflow-${project.id}-${task.episodeNumber}`,
          "--wait",
        ]);
        mirror = saveMirror(this.database, {
          ...mirror,
          canvasProjectId: String(created.project_id || "") || null,
          canvasWebUrl: String(created.web_url || "") || null,
          state: { ...mirror.state, rootAssetId: String(created.overview_pippit_asset_id || created.canvas_asset_id || "") },
          status: "uploading",
          errorMessage: null,
        });
      } catch (error) {
        mirror = saveMirror(this.database, {
          ...mirror, status: "needs_reconcile",
          errorMessage: `画布创建结果不明确，已停止自动重试：${error instanceof Error ? error.message : String(error)}`,
        });
        throw new Error(mirror.errorMessage!);
      }
    }

    const rootAssetId = mirror.state.rootAssetId!;
    const before = await pippit(["canvas", "get", "--asset-id", rootAssetId]);
    if (canvasContainsTask(before, task.id)) {
      mirror = saveMirror(this.database, {
        ...mirror,
        state: { ...mirror.state, synced: {
          ...(mirror.state.synced ?? {}),
          [task.id]: { pippitAssetId: "reconciled", version: task.version, shotNumber: task.shotNumber, transactionId: "reconciled" },
        } },
        status: "synced", errorMessage: null,
      });
      return mirror;
    }

    const uploaded = await pippit(["canvas", "upload", "--path", task.outputPath]);
    const pippitAssetId = String(uploaded.pippit_asset_id || (uploaded.locator as Record<string, unknown> | undefined)?.pippit_asset_id || "");
    if (!pippitAssetId) throw new Error("画布上传未返回持久素材 ID");
    const current = await pippit(["canvas", "get", "--asset-id", rootAssetId]);
    const baseVersion = recursiveNumber(current, new Set(["asset_version", "assetVersion", "version"])) ?? 0;
    const transactionId = `dramaflow-${task.id}`;
    const patch = {
      batch_id: `dramaflow-${project.id}-ep${task.episodeNumber}`,
      client_id: "dramaflow-local",
      root_pippit_asset_id: rootAssetId,
      transactions: [{
        transaction_id: transactionId,
        intent: "mirror_downloaded_video_into_episode_shot_slot",
        merge_key: `episode-${task.episodeNumber}-shot-${task.shotNumber}`,
        patches: [{
          asset_id: rootAssetId,
          base_asset_version: baseVersion,
          op: "add",
          path: "/nodes/-",
          value: canvasNode(task, pippitAssetId),
        }],
      }],
    };
    const directory = join(APP_DATA_DIR, "xiaoyunque-canvas", project.id, `EP${task.episodeNumber}`);
    mkdirSync(directory, { recursive: true });
    const patchPath = join(directory, `${task.id}.json`);
    writeFileSync(patchPath, JSON.stringify(patch, null, 2), "utf8");
    try {
      const applied = await pippit([
        "canvas", "apply", "--project-id", mirror.canvasProjectId!, "--file", patchPath,
      ]);
      const newVersion = recursiveNumber(applied, new Set([rootAssetId]))
        ?? recursiveNumber(applied, new Set(["asset_version", "version"]));
      mirror = saveMirror(this.database, {
        ...mirror,
        canvasVersion: newVersion == null ? mirror.canvasVersion : String(newVersion),
        state: { ...mirror.state, synced: {
          ...(mirror.state.synced ?? {}),
          [task.id]: { pippitAssetId, version: task.version, shotNumber: task.shotNumber, transactionId },
        } },
        status: "synced", errorMessage: null,
      });
    } catch (error) {
      const after = await pippit(["canvas", "get", "--asset-id", rootAssetId]).catch(() => null);
      if (after && canvasContainsTask(after, task.id, pippitAssetId)) {
        mirror = saveMirror(this.database, {
          ...mirror,
          state: { ...mirror.state, synced: {
            ...(mirror.state.synced ?? {}),
            [task.id]: { pippitAssetId, version: task.version, shotNumber: task.shotNumber, transactionId },
          } },
          status: "synced", errorMessage: null,
        });
      } else {
        mirror = saveMirror(this.database, {
          ...mirror, status: "needs_reconcile",
          errorMessage: `canvas apply 结果不明确，回读未确认落盘，已禁止自动重试：${error instanceof Error ? error.message : String(error)}`,
        });
        throw new Error(mirror.errorMessage!);
      }
    }
    events.publish("xiaoyunque-canvas.synced", {
      projectId: project.id, episodeNumber: task.episodeNumber, taskId: task.id,
      canvasWebUrl: mirror.canvasWebUrl,
    });
    return mirror;
  }
}
