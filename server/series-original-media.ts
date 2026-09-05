import { randomUUID } from "node:crypto";
import { mkdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { LeleVideoPart } from "./lele-video-script.js";

// Static wordcode audit of the user-supplied Python 3.10 package (SHA-256 below).
// core.video_utils: _target_encoding_settings, prepare_video_parts, normalize_video_media.
export const ORIGINAL_EXTRACTION_CONTRACT = Object.freeze({
  version: "original-video-extraction/v1",
  packageSha256: "af8946ce88eef4726ded5f22b5977435bb55a390c1f3cacf8283924e29ca08f5",
  maxSeconds: 300, limitMb: 6, minAdaptiveSeconds: 30, concurrency: 2,
  fps: 1, maxTokens: 32000, thinking: false,
});

export function originalEncodingSettings(duration: number, limitMb: number, safety = .88) {
  const total = Math.max(72, Math.floor(limitMb * 1024 * 1024 * 8 * safety / Math.max(1, duration) / 1000));
  const audio = total >= 520 ? 48 : total >= 300 ? 40 : total >= 170 ? 32 : 24;
  const video = Math.max(48, total - audio - 8);
  const scale = video >= 700 ? "854:480" : video >= 220 ? "640:360" : "426:240";
  return { audio, video, scale };
}

export function originalEncodingArgs(inputArgs: string[], output: string, duration: number, limitMb: number, safety: number) {
  const { audio, video, scale } = originalEncodingSettings(duration, limitMb, safety);
  return ["-y", ...inputArgs, "-map", "0:v:0", "-map", "0:a?", "-vf",
    `scale=${scale}:force_original_aspect_ratio=decrease,pad=${scale}:(ow-iw)/2:(oh-ih)/2`,
    "-r", "15", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-b:v", `${video}k`,
    "-maxrate", `${Math.max(video, Math.floor(video * 1.12))}k`, "-bufsize", `${video * 2}k`,
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", `${audio}k`, "-ac", "1", "-ar", "24000", "-movflags", "+faststart", output];
}

export interface OriginalMediaOptions {
  inputPath: string; duration: number; ffmpeg: string; limitMb?: number; maxDurationSeconds?: number;
  run: (command: string, args: string[], timeoutMs?: number) => Promise<void>;
  log: (message: string) => void;
}
class CompressionTooLarge extends Error {}
const removeTemporary = (path: string) => { try { unlinkSync(path); } catch {} };
function tempVideo() {
  const root = join(tmpdir(), "dramaflow-video-extraction"); mkdirSync(root, { recursive: true });
  return join(root, `video-${randomUUID()}.mp4`);
}
async function encode(options: OriginalMediaOptions, input: string, duration: number, safety: number, start?: number) {
  const output = tempVideo();
  const inputArgs = start === undefined ? ["-i", input] : ["-ss", start.toFixed(3), "-i", input, "-t", duration.toFixed(3)];
  try {
    await options.run(options.ffmpeg, originalEncodingArgs(inputArgs, output, duration, options.limitMb ?? 6, safety), 300_000);
    if (!statSync(output).size) throw new Error("视频转码返回空文件，未提交API");
    return output;
  } catch (error) { removeTemporary(output); throw error; }
}
async function compress(options: OriginalMediaOptions, input: string, duration: number) {
  const limit = options.limitMb ?? 6;
  if (statSync(input).size <= limit * 1048576) return input;
  for (const safety of [.88, .72]) {
    options.log(`按原工具参数压缩到${limit}MB以内（${safety === .88 ? "智能码率" : "降低码率兜底"}，保留音轨）`);
    const output = await encode(options, input, duration, safety);
    if (statSync(output).size <= limit * 1048576) return output;
    removeTemporary(output);
  }
  throw new CompressionTooLarge(`压缩后仍超过${limit}MB，未提交API`);
}

export async function prepareOriginalVideoParts(options: OriginalMediaOptions): Promise<LeleVideoPart[]> {
  const maxSeconds = options.maxDurationSeconds ?? 300, limit = options.limitMb ?? 6;
  if (!Number.isFinite(options.duration) || options.duration <= 0 || !Number.isFinite(maxSeconds) || maxSeconds <= 0) throw new Error("无效视频时长");
  const parts: LeleVideoPart[] = [];
  let ranges: Array<[number, number]>;
  if (options.duration <= maxSeconds) {
    try {
      const output = await compress(options, options.inputPath, options.duration);
      return [{ path: output, temporary: output !== options.inputPath, index: 1, count: 1, startSeconds: 0, endSeconds: options.duration }];
    } catch (error) {
      if (!(error instanceof CompressionTooLarge)) throw error;
      if (options.duration <= 30) throw error;
      const half = options.duration / 2;
      ranges = [[0, half], [half, options.duration - half]];
      options.log(`整集压缩仍超限，按原工具规则细分为两个约${half.toFixed(1)}秒片段`);
    }
  } else ranges = Array.from({ length: Math.ceil(options.duration / maxSeconds) }, (_, i) => [i * maxSeconds, Math.min(maxSeconds, options.duration - i * maxSeconds)]);

  const prepareRange = async (start: number, length: number): Promise<void> => {
    let output: string | null = null, upload: string | null = null;
    try {
      output = await encode(options, options.inputPath, length, .84, start);
      upload = output;
      if (statSync(output).size > limit * 1048576) {
        try { upload = await compress(options, output, length); }
        catch (error) {
          if (!(error instanceof CompressionTooLarge) || length <= 30) throw error;
          removeTemporary(output); output = null; upload = null;
          options.log(`片段仍超限，按原工具规则细分${start.toFixed(1)}—${(start + length).toFixed(1)}秒`);
          const half = length / 2;
          await prepareRange(start, half); await prepareRange(start + half, length - half); return;
        }
      }
      if (upload !== output) removeTemporary(output);
      parts.push({ path: upload, temporary: true, index: 0, count: 0, startSeconds: start, endSeconds: start + length });
    } catch (error) {
      if (upload) removeTemporary(upload); if (output) removeTemporary(output); throw error;
    }
  };
  try {
    for (const [start, length] of ranges) await prepareRange(start, length);
    return parts.map((part, index) => ({ ...part, index: index + 1, count: parts.length }));
  } catch (error) { for (const part of parts) removeTemporary(part.path); throw error; }
}

export async function normalizeOriginalVideoMedia(options: OriginalMediaOptions) {
  const output = await encode(options, options.inputPath, options.duration, .84);
  if (statSync(output).size > (options.limitMb ?? 6) * 1048576) {
    removeTemporary(output); throw new Error("视频兼容性转码后仍超限，未再次提交API");
  }
  return output;
}
