import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, extname, resolve, sep } from "node:path";
import { now } from "./config.js";
import { DramaDatabase } from "./database.js";
import { events, type DramaEvent } from "./events.js";

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v"]);

function sha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pathWithin(path: string, root: string) {
  const normalizedPath = resolve(path);
  const normalizedRoot = resolve(root);
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}${sep}`);
}

export function parseStrictArchivedVideoName(path: string) {
  const name = basename(path);
  const chinese = /^第?(\d+)集?-shot(\d+)-v(\d+)\.(mp4|mov|mkv|webm|m4v)$/iu.exec(name);
  const generated = /^EP(\d+)_SH(\d+)_(?:jimeng|xiaoyunque)_v(\d+)\.(mp4|mov|mkv|webm|m4v)$/iu.exec(name);
  const match = chinese ?? generated;
  if (!match) return null;
  return { episodeNumber: Number(match[1]), shotNumber: Number(match[2]), version: Number(match[3]) };
}

function listVideoFiles(root: string) {
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && VIDEO_EXTENSIONS.has(extname(entry.name).toLowerCase())) files.push(path);
    }
  };
  visit(root);
  return files;
}

export class VideoArchiveIngestCoordinator {
  private watchers = new Map<string, FSWatcher>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private scanning = new Set<string>();
  private eventListener = (event: DramaEvent) => {
    if (event.type !== "task.downloaded") return;
    const taskId = (event.payload as { taskId?: string } | undefined)?.taskId;
    const task = taskId ? this.database.getTask(taskId) : null;
    if (!task) return;
    events.publish("edit-board.download-registered", { projectId: task.projectId, taskId: task.id });
  };

  constructor(private readonly database: DramaDatabase) {}

  start() {
    events.on("event", this.eventListener);
    this.refreshWatchers();
    for (const project of this.database.listProjects()) void this.scanProject(project.id);
  }

  stop() {
    events.off("event", this.eventListener);
    for (const watcher of this.watchers.values()) watcher.close();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.watchers.clear();
    this.timers.clear();
  }

  refreshWatchers() {
    for (const project of this.database.listProjects()) {
      const root = project.videoOutputRoot.trim();
      if (!root || !existsSync(root) || this.watchers.has(project.id)) continue;
      try {
        const watcher = watch(root, { recursive: true }, () => {
          const prior = this.timers.get(project.id);
          if (prior) clearTimeout(prior);
          this.timers.set(project.id, setTimeout(() => void this.scanProject(project.id), 500));
        });
        this.watchers.set(project.id, watcher);
      } catch {
        // A startup scan still runs when the host filesystem cannot provide recursive watches.
      }
    }
  }

  async scanProject(projectId: string) {
    if (this.scanning.has(projectId)) return;
    const project = this.database.getProject(projectId);
    const root = project?.videoOutputRoot.trim();
    if (!project || !root || !existsSync(root)) return;
    this.scanning.add(projectId);
    try {
      const realRoot = realpathSync(root);
      for (const path of listVideoFiles(realRoot)) await this.ingestPath(projectId, realRoot, path);
    } finally {
      this.scanning.delete(projectId);
    }
  }

  async ingestPath(projectId: string, archiveRoot: string, path: string) {
    const realRoot = realpathSync(archiveRoot);
    const realPath = realpathSync(path);
    if (!pathWithin(realPath, realRoot)) return this.pending(projectId, path, null, "PATH_OUTSIDE_ARCHIVE_ROOT");
    const parsed = parseStrictArchivedVideoName(realPath);
    if (!parsed) return this.pending(projectId, realPath, null, "STRICT_FILENAME_REQUIRED");
    const matches = this.database.listTasks(
      `WHERE t.project_id = ? AND e.number = ? AND t.shot_number = ? AND t.version = ?
       AND scope.kind = 'formal'`,
      [projectId, parsed.episodeNumber, parsed.shotNumber, parsed.version],
    );
    if (matches.length !== 1) {
      return this.pending(projectId, realPath, null, matches.length ? "AMBIGUOUS_TASK_MATCH" : "NO_EXACT_TASK_MATCH");
    }
    const task = matches[0];
    const details = statSync(realPath);
    if (!details.isFile()) return this.pending(projectId, realPath, null, "NOT_A_FILE");
    const checksum = sha256(realPath);
    const sameTaskArtifact = this.database.listArtifactsForTask(task.id).find((artifact) => artifact.checksum === checksum);
    if (sameTaskArtifact) {
      if (!task.outputPath) this.database.updateTask(task.id, { outputPath: realPath });
      return { status: "already_registered" as const, taskId: task.id };
    }
    const duplicate = this.database.db.prepare(
      `SELECT a.task_id FROM artifacts a JOIN tasks t ON t.id = a.task_id
       WHERE t.project_id = ? AND a.checksum = ? LIMIT 1`,
    ).get(projectId, checksum) as { task_id: string } | undefined;
    if (duplicate && duplicate.task_id !== task.id) {
      return this.pending(projectId, realPath, checksum, "DUPLICATE_CHECKSUM");
    }
    if (task.outputPath && resolve(task.outputPath) !== realPath) {
      return this.pending(projectId, realPath, checksum, "TASK_ALREADY_HAS_DIFFERENT_ARCHIVE");
    }
    this.database.addArtifact(task.id, realPath, details.size, checksum);
    this.database.updateTask(task.id, {
      outputPath: realPath,
      status: task.status === "approved" ? "approved" : "awaiting_review",
      errorCode: null,
      errorMessage: null,
    });
    this.database.db.prepare(
      "UPDATE video_pending_associations SET resolved_at = ? WHERE project_id = ? AND path = ?",
    ).run(now(), projectId, realPath);
    events.publish("edit-board.archive-discovered", { projectId, taskId: task.id, path: realPath, checksum });
    return { status: "registered" as const, taskId: task.id, checksum };
  }

  private pending(projectId: string, path: string, checksum: string | null, reason: string) {
    this.database.db.prepare(
      `INSERT INTO video_pending_associations(id, project_id, path, checksum, reason, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(project_id, path) DO UPDATE SET checksum = excluded.checksum,
         reason = excluded.reason, resolved_at = NULL`,
    ).run(randomUUID(), projectId, path, checksum, reason, now());
    events.publish("edit-board.archive-pending", { projectId, path, reason });
    return { status: "pending" as const, reason };
  }
}
