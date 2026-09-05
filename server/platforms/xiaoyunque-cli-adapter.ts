import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import type {
  Asset,
  GenerationTask,
  PlatformSession,
  SubmissionAuditCheck,
} from "../../shared/types.js";
import { auditTaskPackage } from "../submission-audit.js";
import { TEMP_DIR } from "../config.js";
import { buildInlineReferencePrompt } from "./jimeng-cli-adapter.js";
import { jimengGenerationProfile } from "./jimeng-canvas-adapter.js";
import { resolveJimengFixedReferencePath } from "./jimeng-fixed-reference.js";
import type {
  PlatformAdapter,
  PollResult,
  SubmitResult,
} from "./types.js";
import { PlatformError } from "./types.js";
import type { DramaDatabase } from "../database.js";

const execFileAsync = promisify(execFile);
const REMOTE_PREFIX = "pippit:";
const HOME_URL = "https://xyq.jianying.com/";

interface PippitStatus {
  logged_in?: boolean;
  source?: string;
  uid?: string;
  error?: string;
  message?: string;
}

interface PippitSubmitResult {
  thread_id?: string;
  run_id?: string;
  web_thread_link?: string;
  error?: string;
  message?: string;
}

interface PippitQueryResult {
  completed?: boolean;
  thread_id?: string;
  run_id?: string;
  error_message?: string;
  videos?: Array<{ download_url?: string; output_path?: string }>;
  images?: Array<{ download_url?: string; output_path?: string }>;
}

export interface PippitCanvasCreateResult {
  request_id?: string;
  state?: string;
  project_id?: string;
  thread_id?: string;
  run_id?: string;
  canvas_asset_id?: string;
  overview_pippit_asset_id?: string;
  web_url?: string;
  warning?: string;
}

export interface XiaoyunqueCliReference {
  path: string;
  entityName: string;
  kind: Asset["kind"];
  referenceRole?: Asset["referenceRole"];
}

function check(
  id: string,
  label: string,
  passed: boolean,
  message: string,
): SubmissionAuditCheck {
  return { id, label, passed, message };
}

export function pippitBinaryPath() {
  const configured = process.env.DRAMAFLOW_XIAOYUNQUE_CLI?.trim();
  if (configured) return configured;
  for (const candidate of [
    join(process.cwd(), "bin", "pippit-tool-cli-seedance25"),
    "/opt/homebrew/bin/pippit-tool-cli",
    "/usr/local/bin/pippit-tool-cli",
    join(homedir(), ".local", "bin", "pippit-tool-cli"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return "pippit-tool-cli";
}

function parseJsonOutput<T>(stdout: string, label: string): T {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error(`${label}没有返回 JSON`);
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as T;
    }
    throw new Error(`${label}返回无法解析：${trimmed.slice(0, 300)}`);
  }
}

function remoteIdentity(threadId: string, runId: string) {
  return `${REMOTE_PREFIX}${Buffer.from(JSON.stringify({ threadId, runId }))
    .toString("base64url")}`;
}

export function pippitRemoteIdentity(remoteId: string | null) {
  if (!remoteId?.startsWith(REMOTE_PREFIX)) return null;
  try {
    const decoded = JSON.parse(
      Buffer.from(remoteId.slice(REMOTE_PREFIX.length), "base64url").toString("utf8"),
    ) as { threadId?: string; runId?: string };
    const threadId = decoded.threadId?.trim();
    const runId = decoded.runId?.trim();
    return threadId && runId ? { threadId, runId } : null;
  } catch {
    return null;
  }
}

export function isPippitCliTask(task: Pick<GenerationTask, "remoteId">) {
  return Boolean(pippitRemoteIdentity(task.remoteId));
}

export function xiaoyunqueCliReferences(task: GenerationTask) {
  const omitted = new Set(
    (task.params.omittedReferenceNames ?? [])
      .map((name) => name.normalize("NFKC").trim())
      .filter(Boolean),
  );
  const ordered = [
    ...task.assets.filter((asset) => asset.kind === "primary"),
    ...task.assets.filter((asset) => asset.kind === "blocking"),
    ...task.assets.filter((asset) => asset.kind === "character" || asset.kind === "animal"),
    ...task.assets.filter((asset) => asset.kind === "scene"),
    ...task.assets.filter((asset) => asset.kind === "prop"),
  ];
  const seen = new Set<string>();
  return ordered.flatMap((asset): XiaoyunqueCliReference[] => {
    const entityName = (asset.entityName ?? basename(asset.path, extname(asset.path)))
      .normalize("NFKC")
      .trim();
    if (!existsSync(asset.path) || omitted.has(entityName)) return [];
    const key = `${asset.kind}\u0000${entityName}\u0000${asset.path}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ path: asset.path, entityName, kind: asset.kind, referenceRole: asset.referenceRole }];
  });
}

export function buildXiaoyunqueCliPrompt(task: GenerationTask) {
  const images = xiaoyunqueCliReferences(task);
  const inline = buildInlineReferencePrompt(
    task,
    jimengGenerationProfile(task),
    images,
  );
  return {
    // Xiaoyunque's music policy filter can be triggered by negative music
    // instructions (for example "禁止BGM") and by repeated "音效：" field
    // labels, even when the prompt only requests dialogue and location sound.
    // Keep the intended sound design while avoiding those false positives.
    prompt: inline.prompt
      .replace(/【禁止BGM[,，]?允许音效】/g, "")
      .replace(/【禁止BGM】/g, "")
      .replace(/音效：/g, "现场声："),
    images,
    audio: inline.audio.references,
    missingAudio: inline.audio.speakingCharacters.filter(
      (name) => !inline.audio.references.some((reference) => reference.entityName === name),
    ),
  };
}

function pippitModel(task: GenerationTask) {
  const model = task.params.model?.trim();
  if (!model || model === "seedance2.0") return "Seedance_2.0_mini_lite";
  if (model.toLowerCase() === "seedance2.5") return "Seedance_2.5";
  return model;
}

export function xiaoyunqueCliReferenceLimits(task: GenerationTask) {
  const seedance25 = pippitModel(task) === "Seedance_2.5";
  return seedance25
    ? { seedance25, maximumTotal: 50, maximumImages: 50, maximumVideos: 50, maximumAudio: 50 }
    : { seedance25, maximumTotal: 15, maximumImages: 9, maximumVideos: 3, maximumAudio: 3 };
}

function xiaoyunqueCliVideoReferences(task: GenerationTask) {
  if (!xiaoyunqueCliReferenceLimits(task).seedance25) return [];
  const fixedVideo = resolveJimengFixedReferencePath();
  if (!fixedVideo) {
    throw new PlatformError(
      "PARAMETER",
      "未找到 Seedance 2.5 所需的本地固定视频“2秒黑屏”",
    );
  }
  // This is an unbound stabilizer input by contract: upload it, but never add
  // a 视频N/黑屏 mention to the authored prompt.
  return [fixedVideo];
}

export function buildXiaoyunqueVideoArgs(task: GenerationTask) {
  const bundle = buildXiaoyunqueCliPrompt(task);
  const videos = xiaoyunqueCliVideoReferences(task);
  const args = ["generate-video", "--prompt", bundle.prompt];
  for (const reference of bundle.images) args.push("--image", reference.path);
  for (const path of videos) args.push("--video", path);
  for (const reference of bundle.audio) args.push("--audio", reference.path);
  args.push(
    "--duration",
    String(task.params.duration ?? 15),
    "--ratio",
    task.params.aspectRatio ?? "9:16",
    "--model",
    pippitModel(task),
    "--resolution",
    task.params.resolution ?? "720p",
  );
  return args;
}

export function pippitPollResult(payload: PippitQueryResult): PollResult {
  const error = payload.error_message?.trim() ?? "";
  if (payload.completed && !error && (payload.videos?.length ?? 0) > 0) {
    return { state: "ready" };
  }
  if (!payload.completed && !error) return { state: "generating" };
  if (/login|登录|unauthorized|token|access key/i.test(error)) {
    return {
      state: "blocked",
      errorCode: "LOGIN_REQUIRED",
      message: `小云雀 CLI 登录失效：${error}`,
    };
  }
  if (/审核|不合规|拒绝|rejected|policy/i.test(error)) {
    return { state: "failed", errorCode: "REJECTED", message: error };
  }
  if (!payload.completed && error) {
    return {
      state: "blocked",
      errorCode: "UNKNOWN_SUBMISSION",
      message: `小云雀查询结果不明确，已停止自动重提：${error}`,
    };
  }
  return {
    state: "failed",
    errorCode: "NETWORK",
    message: error || "小云雀 CLI 已结束，但没有返回视频产物",
    retryable: false,
  };
}

export function pippitTransientQueryError(message: string) {
  return /AK查询失败|Ak查询失败|查询失败\s*log_id=/i.test(message);
}

function allFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? allFiles(path) : [path];
  });
}

export class XiaoyunqueCliAdapter implements PlatformAdapter {
  readonly platform = "xiaoyunque" as const;

  constructor(
    private readonly maxConcurrency: () => number,
    private readonly database?: DramaDatabase,
  ) {}

  private async run<T>(args: string[], label = "小云雀 CLI") {
    try {
      const { stdout } = await execFileAsync(pippitBinaryPath(), args, {
        maxBuffer: 20 * 1024 * 1024,
        timeout: 1_800_000,
      });
      return parseJsonOutput<T>(stdout, label);
    } catch (error) {
      const stderr = typeof error === "object" && error && "stderr" in error
        ? String(error.stderr)
        : "";
      const message = stderr || (error instanceof Error ? error.message : String(error));
      if (/login|登录|unauthorized|token|access key/i.test(message)) {
        throw new PlatformError("LOGIN_REQUIRED", `小云雀 CLI 登录失效：${message}`);
      }
      if (/额度|积分|credit|quota/i.test(message)) {
        throw new PlatformError("QUOTA", `小云雀额度不足：${message}`);
      }
      if (/审核|不合规|拒绝|rejected|policy/i.test(message)) {
        throw new PlatformError("REJECTED", `小云雀拒绝生成：${message}`);
      }
      throw new PlatformError("NETWORK", `小云雀 CLI 调用失败：${message}`, true);
    }
  }

  async openLogin() {
    const binary = pippitBinaryPath();
    if (process.platform === "darwin") {
      const launcher = join(TEMP_DIR, "pippit-tool-cli-login.command");
      mkdirSync(dirname(launcher), { recursive: true });
      const quotedBinary = `'${binary.replaceAll("'", "'\\''")}'`;
      writeFileSync(
        launcher,
        `#!/bin/zsh\n${quotedBinary} login\nprintf '\\n登录流程已结束，按回车关闭窗口。\\n'\nread\n`,
      );
      chmodSync(launcher, 0o700);
      const child = spawn("/usr/bin/open", ["-a", "Terminal", launcher], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return;
    }
    const child = spawn(binary, ["login"], { detached: true, stdio: "inherit" });
    child.unref();
  }

  async inspectCapacity(
    localActive: number,
    _projectId?: string,
    accountId?: GenerationTask["xiaoyunqueAccountId"],
  ): Promise<PlatformSession> {
    const checkedAt = new Date().toISOString();
    if (accountId === "account2") {
      return {
        platform: this.platform,
        status: "blocked",
        maxConcurrency: this.maxConcurrency(),
        activeCount: localActive,
        lastCheckedAt: checkedAt,
        message: "官方 CLI 只有一套本机登录态；account2 请使用固定画布后端",
      };
    }
    try {
      const status = await this.run<PippitStatus>(["status"]);
      const maximum = this.maxConcurrency();
      return {
        platform: this.platform,
        status: status.logged_in
          ? localActive >= maximum ? "busy" : "ready"
          : "needs_login",
        maxConcurrency: maximum,
        activeCount: localActive,
        lastCheckedAt: checkedAt,
        message: status.logged_in
          ? `官方 CLI · ${status.source || "系统安全凭证库"}`
          : "请先完成小云雀 CLI 网页授权",
      };
    } catch (error) {
      return {
        platform: this.platform,
        status: error instanceof PlatformError && error.code === "LOGIN_REQUIRED"
          ? "needs_login"
          : "offline",
        maxConcurrency: this.maxConcurrency(),
        activeCount: localActive,
        lastCheckedAt: checkedAt,
        message: error instanceof Error ? error.message : "小云雀 CLI 不可用",
      };
    }
  }

  async auditSubmission(task: GenerationTask) {
    const base = auditTaskPackage(task);
    const checks = [...base.checks];
    const bundle = buildXiaoyunqueCliPrompt(task);
    const limits = xiaoyunqueCliReferenceLimits(task);
    let videos: string[] = [];
    try {
      videos = xiaoyunqueCliVideoReferences(task);
    } catch {
      videos = [];
    }
    const configuredAccount = this.database?.listPlatformAccounts(task.projectId).find((account) =>
      account.platform === "xiaoyunque" && account.accountKey === task.xiaoyunqueAccountId && account.enabled,
    );
    let currentUid = "";
    try {
      const status = await this.run<PippitStatus>(["status"]);
      currentUid = String(status.uid || "");
      if (configuredAccount && !configuredAccount.expectedOAuthIdentity && currentUid) {
        const claimed = this.database?.listPlatformAccounts(task.projectId).find((account) =>
          account.platform === "xiaoyunque" && account.id !== configuredAccount.id && account.expectedOAuthIdentity === currentUid,
        );
        if (!claimed) this.database?.updatePlatformAccount(task.projectId, configuredAccount.id, { expectedOAuthIdentity: currentUid });
      }
    } catch {
      currentUid = "";
    }
    const expectedUid = configuredAccount?.expectedOAuthIdentity ?? currentUid;
    const identityMatches = Boolean(configuredAccount && currentUid && expectedUid === currentUid);
    checks.push(check(
      "pippit_cli_account",
      "CLI 当前 OAuth 身份与逻辑账号绑定一致",
      task.xiaoyunqueAccountId === "account1" && identityMatches,
      task.xiaoyunqueAccountId !== "account1"
        ? "小云雀账号2保留固定画布后端；CLI 不会复制或轮换凭证"
        : identityMatches
          ? `当前 UID ${currentUid} 已绑定 ${configuredAccount?.displayName}`
          : `当前 UID ${currentUid || "未知"} 与 ${configuredAccount?.displayName ?? task.xiaoyunqueAccountId} 不一致，请先切换登录`,
    ));
    checks.push(check(
      "pippit_cli_images",
      "CLI 参考图片数量符合限制",
      bundle.images.length <= limits.maximumImages,
      `${bundle.images.length}/${limits.maximumImages} 张：${bundle.images.map((item) => item.entityName).join("、") || "无"}`,
    ));
    checks.push(check(
      "pippit_cli_audio",
      "CLI 声音参考按对白角色精确绑定",
      bundle.audio.length <= limits.maximumAudio && bundle.missingAudio.length === 0,
      bundle.audio.length
        ? `${bundle.audio.length}/${limits.maximumAudio} 个：${bundle.audio.map((item) => item.entityName).join("、")}${bundle.missingAudio.length ? `；声音库缺少：${bundle.missingAudio.join("、")}` : ""}`
        : bundle.missingAudio.length
          ? `声音库缺少：${bundle.missingAudio.join("、")}；不会误配其他角色声音`
          : "本 shot 无对白角色",
    ));
    checks.push(check(
      "pippit_cli_videos",
      "CLI 固定视频素材符合模型规则",
      videos.length <= limits.maximumVideos && (!limits.seedance25 || videos.length === 1),
      limits.seedance25
        ? videos[0] ?? "未找到本地 2 秒黑屏视频"
        : "Seedance 2.0 不附加固定黑屏视频",
    ));
    const totalReferences = bundle.images.length + videos.length + bundle.audio.length;
    checks.push(check(
      "pippit_cli_reference_total",
      "CLI 素材总数符合模型规则",
      totalReferences <= limits.maximumTotal,
      limits.seedance25
        ? `${bundle.images.length} 图 + ${videos.length} 视频 + ${bundle.audio.length} 音频 = ${totalReferences}/50`
        : `${bundle.images.length}/9 图 + ${videos.length}/3 视频 + ${bundle.audio.length}/3 音频`,
    ));
    const model = pippitModel(task);
    checks.push(check(
      "pippit_cli_parameters",
      "CLI 模型与视频参数已装配",
      Boolean(model && task.params.aspectRatio && task.params.duration && task.params.resolution),
      `${model} · ${task.params.duration ?? "?"} 秒 · ${task.params.aspectRatio ?? "?"} · ${task.params.resolution ?? "?"}`,
    ));
    try {
      const status = await this.run<PippitStatus>(["status"]);
      checks.push(check(
        "pippit_cli_login",
        "小云雀 CLI 已登录",
        status.logged_in === true,
        status.logged_in ? status.source || "系统安全凭证库" : "尚未完成网页登录授权",
      ));
    } catch (error) {
      checks.push(check(
        "pippit_cli_login",
        "小云雀 CLI 已登录",
        false,
        error instanceof Error ? error.message : "无法读取登录状态",
      ));
    }
    return { ...base, passed: checks.every((item) => item.passed), checks };
  }

  async submit(task: GenerationTask): Promise<SubmitResult> {
    if (task.xiaoyunqueAccountId !== "account1") {
      throw new PlatformError(
        "PARAMETER",
        "小云雀 CLI 仅绑定当前本机账号；account2 请使用固定画布后端",
      );
    }
    const result = await this.run<PippitSubmitResult>(
      buildXiaoyunqueVideoArgs(task),
      "小云雀 generate-video",
    );
    if (!result.thread_id || !result.run_id) {
      throw new PlatformError(
        "UNKNOWN_SUBMISSION",
        `CLI 未返回 thread_id/run_id：${result.message || result.error || "未知响应"}`,
      );
    }
    return {
      remoteId: remoteIdentity(result.thread_id, result.run_id),
      remoteUrl: result.web_thread_link || HOME_URL,
    };
  }

  private resultDirectory(task: GenerationTask) {
    return join(TEMP_DIR, `pippit-${task.id}`);
  }

  async poll(task: GenerationTask): Promise<PollResult> {
    const identity = pippitRemoteIdentity(task.remoteId);
    if (!identity) {
      return {
        state: "blocked",
        errorCode: "UNKNOWN_SUBMISSION",
        message: "CLI 任务缺少小云雀 thread_id/run_id",
      };
    }
    const outputDir = this.resultDirectory(task);
    mkdirSync(outputDir, { recursive: true });
    let result: PippitQueryResult;
    try {
      result = await this.run<PippitQueryResult>([
        "query-result",
        "--thread-id",
        identity.threadId,
        "--run-id",
        identity.runId,
        "--download-dir",
        outputDir,
      ], "小云雀 query-result");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (pippitTransientQueryError(message)) {
        // The remote IDs are already durable. This Xiaoyunque read-side error
        // is transient and must never turn into a paid resubmission.
        return { state: "generating" };
      }
      throw error;
    }
    return pippitPollResult(result);
  }

  async download(task: GenerationTask, targetPath: string) {
    const identity = pippitRemoteIdentity(task.remoteId);
    if (!identity) {
      throw new PlatformError("UNKNOWN_SUBMISSION", "CLI 任务缺少 thread_id/run_id");
    }
    const outputDir = this.resultDirectory(task);
    mkdirSync(outputDir, { recursive: true });
    await this.run<PippitQueryResult>([
      "query-result",
      "--thread-id",
      identity.threadId,
      "--run-id",
      identity.runId,
      "--download-dir",
      outputDir,
    ], "小云雀 query-result");
    const videos = allFiles(outputDir)
      .filter((path) => [".mp4", ".mov", ".webm"].includes(extname(path).toLowerCase()))
      .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
    if (!videos[0]) {
      throw new PlatformError("NETWORK", "小云雀 CLI 返回完成，但下载目录中没有视频文件", true);
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(videos[0], targetPath);
  }

  async captureFailure(task: GenerationTask, path: string) {
    mkdirSync(dirname(path), { recursive: true });
    const reportPath = join(dirname(path), `${basename(path, extname(path))}.json`);
    const identity = pippitRemoteIdentity(task.remoteId);
    const report = JSON.stringify({
      backend: "pippit-cli",
      threadId: identity?.threadId ?? null,
      runId: identity?.runId ?? null,
      taskId: task.id,
      errorCode: task.errorCode,
      errorMessage: task.errorMessage,
    }, null, 2);
    await import("node:fs/promises").then(({ writeFile }) => writeFile(reportPath, report));
  }

  async createCanvas(title: string): Promise<PippitCanvasCreateResult> {
    const args = ["canvas", "create", "--wait"];
    if (title.trim()) args.push("--title", title.trim());
    return this.run<PippitCanvasCreateResult>(args, "小云雀 canvas create");
  }
}
