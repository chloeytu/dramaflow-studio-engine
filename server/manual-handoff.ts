import { existsSync, linkSync, mkdirSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import type { GenerationTask } from "../shared/types.js";
import { DramaDatabase } from "./database.js";
import { events } from "./events.js";
import { inspectVideoFile } from "./files.js";

export interface ManualEpisodeSource {
  path: string;
  note?: string;
  subtitleErased?: boolean;
}

export async function importManualEpisodeSources(
  database: DramaDatabase,
  values: { projectId: string; episodeNumber: number; sources: ManualEpisodeSource[] },
) {
  const project = database.getProject(values.projectId);
  if (!project) throw new Error("项目不存在");
  const archiveRoot = resolve(project.videoOutputRoot);
  if (!archiveRoot) throw new Error("项目尚未设置视频素材目录");
  if (!values.sources.length) throw new Error("没有可导入的人工素材");
  const episodeRoot = resolve(archiveRoot, String(values.episodeNumber));
  mkdirSync(episodeRoot, { recursive: true });
  const priorTasks = database.listTasks(
    "WHERE t.project_id = ? AND e.number = ? AND (t.scope_id IS NULL OR scope.kind = 'formal')", [values.projectId, values.episodeNumber],
  );
  const imported: GenerationTask[] = [];
  for (const [index, item] of values.sources.entries()) {
    const sourcePath = resolve(item.path);
    if (!sourcePath.startsWith(`${archiveRoot}${sep}`) || !/\.(mp4|mov|m4v)$/i.test(sourcePath)) {
      throw new Error(`人工素材必须位于项目视频目录且为视频文件：${sourcePath}`);
    }
    const shotNumber = index + 1;
    const canonicalPath = resolve(episodeRoot,
      `${values.episodeNumber}-shot ${String(shotNumber).padStart(2, "0")}.mp4`);
    const sourceArtifact = await inspectVideoFile(sourcePath);
    if (sourcePath !== canonicalPath) {
      if (!existsSync(canonicalPath)) linkSync(sourcePath, canonicalPath);
      const canonicalArtifact = await inspectVideoFile(canonicalPath);
      if (canonicalArtifact.checksum !== sourceArtifact.checksum) {
        throw new Error(`规范文件名已被其他素材占用，未覆盖：${canonicalPath}`);
      }
    }
    const existing = priorTasks.find((task) =>
      task.shotNumber === shotNumber && task.outputPath === canonicalPath);
    const task = existing ?? database.createTask({
      projectId: values.projectId,
      episodeNumber: values.episodeNumber,
      shotNumber,
      prompt: `人工交接素材，按文件夹确认顺序导入。源文件：${basename(sourcePath)}。${item.note ?? "只做保守粗剪，不改变剧情顺序。"}`,
      platform: "auto",
      params: { aspectRatio: "9:16", resolution: "1080p" },
    });
    database.addArtifact(task.id, canonicalPath, sourceArtifact.size, sourceArtifact.checksum);
    const subtitleErased = item.subtitleErased
      ?? /(?:去字幕|智能擦除|字幕擦除)/i.test(basename(sourcePath));
    if (subtitleErased) {
      const subtitleJob = database.ensureSubtitleEraseJob({
        projectId: values.projectId,
        taskId: task.id,
        episodeNumber: values.episodeNumber,
        shotNumber,
        sourcePath: canonicalPath,
        sourceChecksum: sourceArtifact.checksum,
        // Completed manual provenance does not need detector sampling. The
        // rough-cut probe records the authoritative duration when building.
        sourceDurationSec: 0,
        detectionKey: `manual-erased:${sourceArtifact.checksum}`,
      });
      database.updateSubtitleEraseJob(subtitleJob.id, {
        status: "completed",
        detectedHasSubtitles: false,
        detectionConfidence: 1,
        detectionReasons: [
          `人工交接已确认使用不覆盖原片的字幕擦除版本：${basename(sourcePath)}`,
        ],
        processedPath: canonicalPath,
        processedChecksum: sourceArtifact.checksum,
        errorMessage: null,
      });
    }
    const updated = database.updateTask(task.id, {
      status: "awaiting_review", outputPath: canonicalPath,
      errorCode: null, errorMessage: null,
    })!;
    imported.push(updated);
    events.publish("task.downloaded", { taskId: task.id, destination: canonicalPath, manualHandoff: true });
  }
  return { episodeNumber: values.episodeNumber, episodeRoot, imported };
}
