import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import type { GenerationTask, Platform, Project } from "../shared/types.js";
import { TEMP_DIR } from "./config.js";

export function ensureProjectFolders(
  project: Pick<Project, "rootPath">,
  episodeNumber?: number,
) {
  mkdirSync(project.rootPath, { recursive: true });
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

export function validateAndMoveVideo(tempPath: string, destination: string) {
  inspectVideoHeader(tempPath);
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(destination)) {
    throw new Error(`目标文件已存在，已阻止覆盖：${destination}`);
  }
  // TEMP_DIR may be on the Mac's internal disk while the project archive is
  // on an external volume. renameSync cannot cross filesystems (EXDEV), so
  // stage the bytes inside the destination directory and perform the final
  // rename there. The visible destination still appears atomically.
  const staging = join(
    dirname(destination),
    `.${basename(destination)}.${process.pid}.${Date.now()}.partial`,
  );
  try {
    copyFileSync(tempPath, staging);
    renameSync(staging, destination);
    unlinkSync(tempPath);
  } catch (error) {
    if (existsSync(staging)) unlinkSync(staging);
    throw error;
  }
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
