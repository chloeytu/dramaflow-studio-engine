import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SeriesLibraryEpisode, SeriesLibraryItem, SeriesLibraryStatus } from "../shared/types.js";
import { now } from "./config.js";
import type { DramaDatabase } from "./database.js";

const execFileAsync = promisify(execFile);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v"]);

type Row = Record<string, unknown>;

function episodeNumber(path: string) {
  const name = basename(path, extname(path));
  const match = /(?:第\s*)?(\d+)\s*集|(?:ep|episode)[-_ ]*(\d+)/i.exec(name);
  return match ? Number(match[1] ?? match[2]) : null;
}

async function sha256(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

function mapRow(row: Row): SeriesLibraryItem {
  return {
    id: String(row.id),
    title: String(row.title),
    sourceUrl: row.source_url ? String(row.source_url) : null,
    rootPath: String(row.root_path),
    episodeCount: Number(row.episode_count ?? 0),
    status: String(row.status) as SeriesLibraryStatus,
    episodes: JSON.parse(String(row.episodes_json ?? "[]")) as SeriesLibraryEpisode[],
    totalBytes: Number(row.total_bytes ?? 0),
    totalDurationSeconds: Number(row.total_duration_seconds ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

async function durationSeconds(ffprobe: string, path: string) {
  try {
    const { stdout } = await execFileAsync(ffprobe, [
      "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path,
    ], { maxBuffer: 1024 * 1024 });
    const duration = Number(stdout.trim());
    return Number.isFinite(duration) ? duration : null;
  } catch {
    return null;
  }
}

async function mapConcurrent<T, R>(items: T[], limit: number, transform: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await transform(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export class SeriesLibraryService {
  readonly ffprobe = process.env.DRAMAFLOW_FFPROBE ?? "/opt/homebrew/bin/ffprobe";

  constructor(private readonly database: DramaDatabase) {}

  list() {
    return (this.database.db.prepare("SELECT * FROM series_library_items ORDER BY updated_at DESC").all() as Row[])
      .map(mapRow)
      .map((item) => existsSync(item.rootPath) ? item : { ...item, status: "offline" as const });
  }

  get(id: string) {
    const row = this.database.db.prepare("SELECT * FROM series_library_items WHERE id=?").get(id) as Row | undefined;
    if (!row) return null;
    const item = mapRow(row);
    return existsSync(item.rootPath) ? item : { ...item, status: "offline" as const };
  }

  findByRoot(rootPath: string) {
    const row = this.database.db.prepare("SELECT * FROM series_library_items WHERE root_path=?").get(resolve(rootPath)) as Row | undefined;
    return row ? mapRow(row) : null;
  }

  async scan(rootPath: string, values: { title?: string; sourceUrl?: string | null } = {}) {
    const root = resolve(rootPath);
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error("短剧视频目录不存在");
    const paths = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && VIDEO_EXTENSIONS.has(extname(entry.name).toLowerCase()))
      .map((entry) => ({ path: join(root, entry.name), episode: episodeNumber(entry.name) }))
      .filter((entry): entry is { path: string; episode: number } => typeof entry.episode === "number" && Number.isInteger(entry.episode) && entry.episode > 0)
      .sort((left, right) => left.episode - right.episode);
    if (!paths.length) throw new Error("目录内没有可识别的“第N集.mp4”视频");

    const prior = this.findByRoot(root);
    const priorByPath = new Map(prior?.episodes.map((episode) => [episode.path, episode]) ?? []);
    const episodes = await mapConcurrent(paths, 4, async ({ path, episode }): Promise<SeriesLibraryEpisode> => {
      const stats = statSync(path);
      const existing = priorByPath.get(path);
      // A rescan verifies bytes: equal size (or mtime) does not prove an unchanged source.
      const checksum = await sha256(path);
      const duration = existing?.sha256 === checksum && existing.durationSeconds != null
        ? existing.durationSeconds : await durationSeconds(this.ffprobe, path);
      const after = statSync(path);
      if (after.size !== stats.size || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs || after.ino !== stats.ino) {
        throw new Error(`扫描期间视频发生变化，请重试：${basename(path)}`);
      }
      return {
        episode,
        path,
        sha256: checksum,
        size: stats.size,
        durationSeconds: duration,
      };
    });
    const consecutive = episodes.every((episode, index) => index === 0 || episode.episode === episodes[index - 1].episode + 1);
    const status: SeriesLibraryStatus = consecutive && episodes.every((episode) => episode.durationSeconds != null) ? "ready" : "partial";
    const timestamp = now();
    const id = prior?.id ?? randomUUID();
    const title = values.title?.trim() || prior?.title || basename(root);
    const sourceUrl = values.sourceUrl === undefined ? prior?.sourceUrl ?? null : values.sourceUrl;
    const totalBytes = episodes.reduce((sum, episode) => sum + episode.size, 0);
    const totalDuration = episodes.reduce((sum, episode) => sum + (episode.durationSeconds ?? 0), 0);
    this.database.db.prepare(`INSERT INTO series_library_items(
      id,title,source_url,root_path,episode_count,status,episodes_json,total_bytes,total_duration_seconds,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(root_path) DO UPDATE SET title=excluded.title,source_url=excluded.source_url,
      episode_count=excluded.episode_count,status=excluded.status,episodes_json=excluded.episodes_json,
      total_bytes=excluded.total_bytes,total_duration_seconds=excluded.total_duration_seconds,updated_at=excluded.updated_at`)
      .run(id, title, sourceUrl, root, episodes.length, status, JSON.stringify(episodes), totalBytes, totalDuration, prior?.createdAt ?? timestamp, timestamp);
    return this.findByRoot(root)!;
  }
}
