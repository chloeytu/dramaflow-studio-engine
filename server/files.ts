import {
  closeSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import type { GenerationTask, Platform, Project } from "../shared/types.js";
import { TEMP_DIR } from "./config.js";

export function ensureProjectFolders(
  project: Pick<Project, "rootPath">,
  episodeNumber?: number,
) {
  if (!existsSync(project.rootPath) || !statSync(project.rootPath).isDirectory()) {
    throw new Error("项目目录不可用，需要重新定位；不会新建同名空目录");
  }
  if (episodeNumber == null) return;
  const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
  for (const folder of [
    "videos",
    "assets",
    "storyboards",
    "logs",
    "failures",
  ]) {
    mkdirSync(join(project.rootPath, episode, folder), { recursive: true });
  }
}

export function safeFileSegment(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, "_")
    .replace(/-+/g, "-")
    .slice(0, 80) || "未命名";
}

/** Project-wide wardrobe cards are intentionally not stored per episode. */
export function wardrobeCharacterDirectory(project: Pick<Project, "rootPath">, characterName: string) {
  const directory = join(project.rootPath, "资料库", "人物库", "换装库", safeFileSegment(characterName));
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function projectAssetLibraryDirectory(
  project: Pick<Project, "rootPath">,
  kind: "character" | "wardrobe" | "animal" | "scene" | "prop" | "record",
  phase?: string,
) {
  const segments = kind === "character"
    ? ["资料库", "人物库"]
    : kind === "wardrobe"
      ? ["资料库", "人物库", "换装库", safeFileSegment(phase || "默认阶段")]
      : kind === "animal"
        ? ["资料库", "动物库"]
        : kind === "scene"
          ? ["资料库", "场景库"]
          : kind === "prop"
            ? ["资料库", "道具库"]
            : ["资料库", "工作记录", safeFileSegment(phase || "默认工作流")];
  const directory = join(project.rootPath, ...segments);
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function outputPathFor(
  project: Project,
  task: GenerationTask,
  platform: Platform,
) {
  if (project.videoOutputRoot.trim()) {
    const episode = String(task.episodeNumber);
    const folder = task.scopeKind === "remake" && task.scopeCode
      ? join(project.videoOutputRoot, episode, `返工-${task.scopeCode}`)
      : join(project.videoOutputRoot, episode);
    mkdirSync(folder, { recursive: true });
    const base = task.scopeKind === "remake" && task.scopeCode
      ? `${episode}-${task.scopeCode}-shot ${String(task.shotNumber).padStart(2, "0")}`
      : `${episode}-shot ${String(task.shotNumber).padStart(2, "0")}`;
    for (let copy = 0; copy < 10_000; copy += 1) {
      const suffix = copy === 0 ? "" : `.${copy}`;
      const candidate = join(folder, `${base}${suffix}.mp4`);
      if (!existsSync(candidate)) return candidate;
    }
    throw new Error(`同一镜头的下载文件过多：${base}`);
  }
  ensureProjectFolders(project, task.episodeNumber);
  const episode = `EP${String(task.episodeNumber).padStart(3, "0")}`;
  const shot = `SH${String(task.shotNumber).padStart(3, "0")}`;
  const version = `v${String(task.version).padStart(2, "0")}`;
  return join(
    project.rootPath,
    episode,
    ...(task.scopeKind === "remake" && task.scopeCode ? ["remakes", task.scopeCode] : []),
    "videos",
    `${episode}_${shot}_${platform}_${version}.mp4`,
  );
}

export function debugPathFor(
  project: Project,
  task: GenerationTask,
  suffix: string,
) {
  ensureProjectFolders(project, task.episodeNumber);
  const episode = `EP${String(task.episodeNumber).padStart(3, "0")}`;
  const shot = `SH${String(task.shotNumber).padStart(3, "0")}`;
  const destination = join(
    project.rootPath,
    episode,
    ...(task.scopeKind === "remake" && task.scopeCode ? ["remakes", task.scopeCode] : []),
    "failures",
    `${episode}_${shot}_${Date.now()}_${suffix}`,
  );
  mkdirSync(dirname(destination), { recursive: true });
  return destination;
}

export function importAsset(
  project: Project,
  task: GenerationTask,
  source: string,
  kind: string,
) {
  if (!existsSync(source)) throw new Error(`找不到参考图：${source}`);
  ensureProjectFolders(project, task.episodeNumber);
  const episode = `EP${String(task.episodeNumber).padStart(3, "0")}`;
  const shot = `SH${String(task.shotNumber).padStart(3, "0")}`;
  const destination = join(
    project.rootPath,
    episode,
    ...(task.scopeKind === "remake" && task.scopeCode ? ["remakes", task.scopeCode] : []),
    kind === "primary" ? "storyboards" : "assets",
    `${shot}_${kind}_${basename(source)}`,
  );
  mkdirSync(dirname(destination), { recursive: true });
  if (resolve(source) !== resolve(destination)) {
    copyFileSync(source, destination);
  }
  return destination;
}

export function moveFileAcrossFilesystems(tempPath: string, destination: string) {
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(destination)) {
    throw new Error(`目标文件已存在，已阻止覆盖：${destination}`);
  }
  // TEMP_DIR commonly lives on the internal disk while projects live on an
  // external volume. Stage there first, then atomically publish without
  // replacing another writer's output. rename() would overwrite a destination
  // created after the existsSync check. Unsupported hard links fail closed.
  const staging = join(
    dirname(destination),
    `.${basename(destination)}.${randomUUID()}.partial`,
  );
  try {
    copyFileSync(tempPath, staging, constants.COPYFILE_EXCL);
    linkSync(staging, destination);
    unlinkSync(staging);
    unlinkSync(tempPath);
  } catch (error) {
    if (existsSync(staging)) unlinkSync(staging);
    throw error;
  }
}

export function validateAndMoveVideo(tempPath: string, destination: string) {
  inspectVideoHeader(tempPath);
  moveFileAcrossFilesystems(tempPath, destination);
  return inspectVideoFile(destination);
}

function inspectVideoHeader(path: string) {
  const size = statSync(path).size;
  if (size < 1024) throw new Error("下载文件过小，可能不是有效视频");
  const fd = openSync(path, "r");
  const header = Buffer.alloc(32);
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  const looksLikeMp4 = header.includes(Buffer.from("ftyp"));
  if (!looksLikeMp4) {
    throw new Error("下载内容不是可识别的 MP4 视频");
  }
  return size;
}

export function inspectVideoFile(path: string) {
  const size = inspectVideoHeader(path);
  const hash = createHash("sha256");
  return new Promise<{ size: number; checksum: string }>((resolvePromise, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () =>
      resolvePromise({ size, checksum: hash.digest("hex") }),
    );
    stream.on("error", reject);
  });
}

export function tempDownloadPath(taskId: string) {
  mkdirSync(TEMP_DIR, { recursive: true });
  return join(TEMP_DIR, `${taskId}-${Date.now()}.mp4`);
}

export function chooseDirectoryMac(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const result = execFileSync(
      "osascript",
      [
        "-e",
        'POSIX path of (choose folder with prompt "选择短剧项目保存目录")',
      ],
      { encoding: "utf8" },
    );
    return result.trim().replace(/\/$/, "");
  } catch {
    return null;
  }
}
