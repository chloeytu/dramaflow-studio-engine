import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { APP_DATA_DIR, now } from "./config.js";
import { DramaDatabase } from "./database.js";

const execFileAsync = promisify(execFile);
const AUDIO_EXTENSIONS = new Set([".aac", ".flac", ".m4a", ".mp3", ".ogg", ".wav"]);
const WHISPER_NATIVE_EXTENSIONS = new Set([".flac", ".mp3", ".ogg", ".wav"]);

export type PreflightStatus = "passed" | "blocked" | "needs_review";

export interface PreflightScan {
  id: string;
  kind: "text" | "image" | "audio";
  sourcePath: string | null;
  checksum: string;
  status: PreflightStatus;
  transcript: string | null;
  findings: Array<{ code: string; message: string; term?: string }>;
  metadata: Record<string, unknown>;
  createdAt: string;
}

type Row = Record<string, unknown>;

function checksumBuffer(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function configuredTerms(database: DramaDatabase) {
  return database.setting<string[]>("contentSafetyRestrictedTerms", [])
    .map((term) => term.normalize("NFKC").trim())
    .filter(Boolean);
}

function termFindings(value: string, terms: string[]) {
  const normalized = value.normalize("NFKC").toLocaleLowerCase("zh-CN");
  return terms.flatMap((term) => normalized.includes(term.toLocaleLowerCase("zh-CN"))
    ? [{ code: "RESTRICTED_TERM", message: `检测到受限词：${term}`, term }]
    : []);
}

function jpegSize(path: string) {
  const content = readFileSync(path);
  let offset = 2;
  while (offset + 9 < content.length) {
    if (content[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = content[offset + 1];
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
      continue;
    }
    const length = content.readUInt16BE(offset + 2);
    if (length < 2 || offset + length + 2 > content.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { width: content.readUInt16BE(offset + 7), height: content.readUInt16BE(offset + 5) };
    }
    offset += length + 2;
  }
  return null;
}

function webpSize(header: Buffer) {
  const kind = header.subarray(12, 16).toString("ascii");
  if (kind === "VP8X" && header.length >= 30) {
    return {
      width: 1 + header.readUIntLE(24, 3),
      height: 1 + header.readUIntLE(27, 3),
    };
  }
  if (kind === "VP8 " && header.length >= 30 && header[23] === 0x9d && header[24] === 0x01 && header[25] === 0x2a) {
    return {
      width: header.readUInt16LE(26) & 0x3fff,
      height: header.readUInt16LE(28) & 0x3fff,
    };
  }
  return null;
}

function inspectImage(path: string) {
  if (!existsSync(path)) throw new Error(`图片不存在：${path}`);
  const details = statSync(path);
  if (!details.isFile()) throw new Error(`图片不是普通文件：${path}`);
  const header = Buffer.alloc(64);
  const descriptor = openSync(path, "r");
  let bytesRead = 0;
  try {
    bytesRead = readSync(descriptor, header, 0, header.length, 0);
  } finally {
    closeSync(descriptor);
  }
  const actual = header.subarray(0, bytesRead);
  const png = actual.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = actual[0] === 0xff && actual[1] === 0xd8;
  const webp = actual.subarray(0, 4).toString("ascii") === "RIFF" &&
    actual.subarray(8, 12).toString("ascii") === "WEBP";
  const dimensions = png && actual.length >= 24
    ? { width: actual.readUInt32BE(16), height: actual.readUInt32BE(20) }
    : jpeg
      ? jpegSize(path)
      : webp
        ? webpSize(actual)
        : null;
  return {
    valid: Boolean((png || jpeg || webp) && dimensions?.width && dimensions?.height),
    format: png ? "png" : jpeg ? "jpeg" : webp ? "webp" : "unknown",
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
    bytes: details.size,
  };
}

export class ContentSafetyPreflight {
  constructor(readonly database: DramaDatabase) {
    this.database.db.exec(`
      CREATE TABLE IF NOT EXISTS asset_preflight_scans (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        source_path TEXT,
        checksum TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        transcript TEXT,
        findings_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_preflight_checksum
        ON asset_preflight_scans(kind, checksum, policy_hash, created_at);
    `);
  }

  private map(row: Row): PreflightScan {
    return {
      id: String(row.id),
      kind: row.kind as PreflightScan["kind"],
      sourcePath: row.source_path ? String(row.source_path) : null,
      checksum: String(row.checksum),
      status: row.status as PreflightStatus,
      transcript: row.transcript ? String(row.transcript) : null,
      findings: JSON.parse(String(row.findings_json ?? "[]")) as PreflightScan["findings"],
      metadata: JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>,
      createdAt: String(row.created_at),
    };
  }

  private save(input: Omit<PreflightScan, "id" | "createdAt">, policyHash: string) {
    const id = randomUUID();
    const createdAt = now();
    this.database.db.prepare(
      `INSERT INTO asset_preflight_scans(
        id, kind, source_path, checksum, policy_hash, status, transcript,
        findings_json, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.kind, input.sourcePath, input.checksum, policyHash, input.status,
      input.transcript, JSON.stringify(input.findings), JSON.stringify(input.metadata), createdAt,
    );
    return this.get(id)!;
  }

  get(id: string) {
    const row = this.database.db.prepare("SELECT * FROM asset_preflight_scans WHERE id = ?").get(id) as Row | undefined;
    return row ? this.map(row) : null;
  }

  list(limit = 200) {
    return (this.database.db.prepare(
      "SELECT * FROM asset_preflight_scans ORDER BY created_at DESC LIMIT ?",
    ).all(limit) as Row[]).map((row) => this.map(row));
  }

  scanText(text: string) {
    const terms = configuredTerms(this.database);
    const findings = termFindings(text, terms);
    return this.save({
      kind: "text",
      sourcePath: null,
      checksum: checksumBuffer(text.normalize("NFKC")),
      status: findings.length ? "blocked" : "passed",
      transcript: null,
      findings,
      metadata: { length: text.length, policyTermCount: terms.length },
    }, checksumBuffer(JSON.stringify(terms)));
  }

  scanImage(path: string) {
    const content = readFileSync(path);
    const inspected = inspectImage(path);
    const findings = inspected.valid
      ? []
      : [{ code: "IMAGE_DECODE_FAILED", message: "图片格式或尺寸头无法解码" }];
    return this.save({
      kind: "image",
      sourcePath: path,
      checksum: checksumBuffer(content),
      status: findings.length ? "blocked" : "passed",
      transcript: null,
      findings,
      metadata: inspected,
    }, "image-header-v1");
  }

  async scanAudio(path: string, suppliedTranscript?: string) {
    if (!existsSync(path)) throw new Error(`音频不存在：${path}`);
    const details = statSync(path);
    if (!details.isFile()) throw new Error(`音频不是普通文件：${path}`);
    const extension = extname(path).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(extension)) throw new Error(`不支持的音频格式：${extension || "未知"}`);
    const checksum = checksumBuffer(readFileSync(path));
    const terms = configuredTerms(this.database);
    const model = process.env.DRAMAFLOW_WHISPER_MODEL?.trim() ||
      this.database.setting<string>("whisperModelPath", "").trim();
    const policyHash = checksumBuffer(JSON.stringify({ terms, model: model || null }));
    const cached = this.database.db.prepare(
      `SELECT * FROM asset_preflight_scans
       WHERE kind = 'audio' AND checksum = ? AND policy_hash = ?
       ORDER BY created_at DESC LIMIT 1`,
    ).get(checksum, policyHash) as Row | undefined;
    if (cached && !suppliedTranscript) return this.map(cached);

    let transcript = suppliedTranscript?.normalize("NFKC").trim() || null;
    const findings: PreflightScan["findings"] = [];
    let transcriptionEngine = suppliedTranscript ? "supplied" : "none";
    let mediaMetadata: Record<string, unknown> = {};
    const ffprobe = ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "/usr/bin/ffprobe"]
      .find((candidate) => existsSync(candidate));
    if (!ffprobe) {
      findings.push({ code: "AUDIO_DECODER_MISSING", message: "未找到本地 ffprobe，无法证明音频可解码" });
    } else {
      try {
        const { stdout } = await execFileAsync(ffprobe, [
          "-v", "error", "-show_entries", "format=duration:stream=codec_name,codec_type,sample_rate,channels",
          "-of", "json", path,
        ], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
        mediaMetadata = JSON.parse(stdout) as Record<string, unknown>;
        const streams = Array.isArray(mediaMetadata.streams)
          ? mediaMetadata.streams as Array<Record<string, unknown>>
          : [];
        if (!streams.some((stream) => stream.codec_type === "audio")) {
          findings.push({ code: "AUDIO_DECODE_FAILED", message: "文件中没有可解码的音频流" });
        }
      } catch (error) {
        findings.push({
          code: "AUDIO_DECODE_FAILED",
          message: error instanceof Error ? error.message.slice(0, 1000) : "音频解码检查失败",
        });
      }
    }
    if (!transcript && model && existsSync(model) && existsSync("/opt/homebrew/bin/whisper-cli")) {
      mkdirSync(join(APP_DATA_DIR, "control", "safety"), { recursive: true });
      const outputBase = join(APP_DATA_DIR, "control", "safety", `${checksum}-${randomUUID()}`);
      let inputPath = path;
      let convertedPath: string | null = null;
      try {
        if (!WHISPER_NATIVE_EXTENSIONS.has(extension)) {
          convertedPath = `${outputBase}.wav`;
          await execFileAsync("/opt/homebrew/bin/ffmpeg", [
            "-y", "-i", path, "-ac", "1", "-ar", "16000", convertedPath,
          ], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
          inputPath = convertedPath;
        }
        await execFileAsync("/opt/homebrew/bin/whisper-cli", [
          "-m", model, "-l", "auto", "-nt", "-otxt", "-of", outputBase, inputPath,
        ], { timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
        transcript = existsSync(`${outputBase}.txt`)
          ? readFileSync(`${outputBase}.txt`, "utf8").normalize("NFKC").trim()
          : null;
        transcriptionEngine = "whisper.cpp";
      } catch (error) {
        findings.push({
          code: "TRANSCRIPTION_FAILED",
          message: error instanceof Error ? error.message.slice(0, 1000) : "本地音频转写失败",
        });
      } finally {
        for (const temporary of [`${outputBase}.txt`, convertedPath]) {
          if (temporary && existsSync(temporary)) unlinkSync(temporary);
        }
      }
    }
    if (!transcript) {
      findings.push({
        code: "TRANSCRIPT_REQUIRED",
        message: model ? "未获得可扫描的本地转写文本" : "尚未配置本地 Whisper 模型，需要人工提供转写后再放行",
      });
    } else {
      findings.push(...termFindings(transcript, terms));
    }
    const blocked = findings.some((finding) =>
      ["RESTRICTED_TERM", "AUDIO_DECODE_FAILED"].includes(finding.code)
    );
    return this.save({
      kind: "audio",
      sourcePath: path,
      checksum,
      status: blocked ? "blocked" : transcript && findings.length === 0 ? "passed" : "needs_review",
      transcript,
      findings,
      metadata: {
        bytes: details.size, extension, transcriptionEngine,
        policyTermCount: terms.length, media: mediaMetadata,
      },
    }, policyHash);
  }
}
