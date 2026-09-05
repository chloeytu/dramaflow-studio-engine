import {
  copyFileSync,
  chmodSync,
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
  GenerationTask,
  PlatformSession,
  SubmissionAuditCheck,
} from "../../shared/types.js";
import { auditTaskPackage } from "../submission-audit.js";
import { TEMP_DIR } from "../config.js";
import {
  buildJimengPromptDocument,
  buildJimengTaskPrompt,
  jimengGenerationProfile,
} from "./jimeng-canvas-adapter.js";
import { resolveJimengFixedReferencePath } from "./jimeng-fixed-reference.js";
import type {
  PlatformAdapter,
  PollResult,
  SubmitResult,
} from "./types.js";
import { PlatformError } from "./types.js";
import type { DramaDatabase } from "../database.js";

const execFileAsync = promisify(execFile);
const REMOTE_PREFIX = "dreamina:";
const HOME_URL = "https://jimeng.jianying.com/";

interface DreaminaResult {
  submit_id?: string;
  gen_status?: string;
  fail_reason?: string;
  result_json?: {
    images?: Array<{ image_url?: string }>;
    videos?: Array<{ video_url?: string; url?: string }>;
  };
  total_credit?: number;
  vip_level?: string;
  error?: string;
  message?: string;
  code?: string;
}

function check(
  id: string,
  label: string,
  passed: boolean,
  message: string,
): SubmissionAuditCheck {
  return { id, label, passed, message };
}

export function dreaminaBinaryPath() {
  const configured = process.env.DRAMAFLOW_DREAMINA_CLI?.trim();
  if (configured) return configured;
  const serialUpload = join(homedir(), ".local", "bin", "dreamina-serial-upload");
  if (existsSync(serialUpload)) return serialUpload;
  return join(homedir(), ".local", "bin", "dreamina");
}

function parseJsonOutput(stdout: string): DreaminaResult {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("即梦 CLI 没有返回 JSON");
  try {
    return JSON.parse(trimmed) as DreaminaResult;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as DreaminaResult;
    }
    throw new Error(`即梦 CLI 返回无法解析：${trimmed.slice(0, 300)}`);
  }
}

export function dreaminaSubmitId(remoteId: string | null) {
  if (!remoteId?.startsWith(REMOTE_PREFIX)) return null;
  return remoteId.slice(REMOTE_PREFIX.length).trim() || null;
}

export function isDreaminaCliTask(task: Pick<GenerationTask, "remoteId">) {
  return Boolean(dreaminaSubmitId(task.remoteId));
}

function uniqueExistingImagePaths(task: GenerationTask) {
  const profile = jimengGenerationProfile(task);
  if (profile === "video_2_5_30s") {
    // Storyboard-shot assets are explicitly bound by the user/asset pipeline.
    // Upload every valid bound asset for Seedance 2.5, including qualified
    // scene variants such as "·外部" and "·反面" whose exact slot names
    // need not occur verbatim in the authored prompt. The selected primary
    // storyboard is also a real multimodal input for the CLI and must not be
    // dropped from the upload list.
    return [...new Set(task.assets
      .filter((asset) => existsSync(asset.path))
      .map((asset) => asset.path))];
  }
  const document = buildJimengPromptDocument(
    task.prompt,
    task.assets,
    task.params.omittedReferenceNames ?? [],
    [],
    `${task.episodeNumber}-${task.shotNumber}`,
    {
      profile,
      fixedReferenceAssetName: task.params.fixedReferenceAssetName,
    },
  );
  return [...new Set(
    [
      ...(document.storyboard?.path ? [document.storyboard.path] : []),
      ...document.mentions
      .filter((mention) => !mention.remoteOnly && existsSync(mention.path))
      .map((mention) => mention.path),
    ],
  )];
}

function dreaminaImageReferences(task: GenerationTask) {
  const profile = jimengGenerationProfile(task);
  if (profile === "video_2_5_30s") {
    const omittedNames = new Set(
      (task.params.omittedReferenceNames ?? [])
        .map((name) => name.normalize("NFKC").trim())
        .filter(Boolean),
    );
    const references = task.assets
      .filter((asset) =>
        existsSync(asset.path) &&
        !omittedNames.has((asset.entityName ?? "").normalize("NFKC").trim())
      )
      .map((asset) => ({
        path: asset.path,
        kind: asset.kind,
        entityName: asset.entityName?.trim() || basename(asset.path, extname(asset.path)),
      }));
    const boundCharacters = new Set(references
      .map((reference) => reference.entityName.normalize("NFKC")));
    for (const entityName of authoredPromptCast(task)) {
      if (boundCharacters.has(entityName.normalize("NFKC"))) continue;
      const path = libraryCharacterReference(entityName);
      if (!path) continue;
      references.push({ path, kind: "character", entityName });
      boundCharacters.add(entityName.normalize("NFKC"));
    }
    const seen = new Set<string>();
    return references.filter((reference) => {
      const key = `${reference.kind}\u0000${reference.entityName.normalize("NFKC")}\u0000${reference.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  return uniqueExistingImagePaths(task).map((path) => {
    const asset = task.assets.find((candidate) => candidate.path === path);
    return {
      path,
      kind: asset?.kind ?? "primary",
      entityName: asset?.entityName?.trim() || basename(path, extname(path)),
    };
  });
}

const DREAMINA_AUDIO_EXTENSIONS = new Set([
  ".aac", ".flac", ".m4a", ".mp3", ".ogg", ".wav",
]);
const DREAMINA_IMAGE_EXTENSIONS = new Set([
  ".avif", ".jpeg", ".jpg", ".png", ".webp",
]);

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function authoredPromptCast(task: GenerationTask) {
  return authoredPromptCastEntries(task).map((entry) => entry.entityName);
}

function authoredPromptCastEntries(task: GenerationTask) {
  return /【出场人物】\s*([\s\S]*?)(?=\n【[^】]+】|$)/
    .exec(task.prompt)?.[1]
    ?.split(/[、，,；;\n]/u)
    .map((name) => name.trim())
    .filter((name) => Boolean(name) && name !== "无")
    .map((raw) => {
      const voicedObject = /^(.*?)[（(]\s*([^（）()]+?)(?:声音|音频|配音)(?:参考|样本)?\s*[）)]$/u
        .exec(raw);
      const withoutCode = raw.replace(/^C\d+\s*[：:]?\s*/u, "");
      const code = /^((?:C\d+))\s*[：:]?/u.exec(raw)?.[1] ?? null;
      const codedVoicedObject = /^(.*?)[（(]\s*([^（）()]+?)(?:声音|音频|配音)(?:参考|样本)?\s*[）)]$/u.exec(withoutCode);
      return {
        raw,
        entityName: codedVoicedObject?.[1]?.trim() || withoutCode,
        audioName: codedVoicedObject?.[2]?.trim() || null,
        code,
      };
    }) ?? [];
}

function promptCast(task: GenerationTask) {
  const authored = authoredPromptCast(task);
  return [...new Set([
    ...authored,
    ...task.assets
      .filter((asset) => asset.kind === "character")
      .map((asset) => asset.entityName?.trim())
      .filter((name): name is string => Boolean(name)),
  ])];
}

function dreaminaAssetLibraryRoot() {
  return process.env.DRAMAFLOW_DREAMINA_ASSET_ROOT?.trim() || null;
}

function libraryEntityName(path: string) {
  return basename(path, extname(path))
    .normalize("NFKC")
    .replace(/(?:_reference|_generated_v\d+)$/iu, "")
    .trim();
}

function libraryCharacterReference(entityName: string) {
  const root = dreaminaAssetLibraryRoot();
  if (!root) return null;
  const directories = ["人物资产", "道具资产", "备用资产库"];
  const normalized = entityName.normalize("NFKC").trim();
  const candidateNames = [...new Set([
    normalized,
    normalized.replace(/(?:一家人?|全家)$/u, "").trim(),
  ].filter(Boolean))];
  for (const directoryName of directories) {
    const directory = join(root, directoryName);
    if (!existsSync(directory)) continue;
    const match = readdirSync(directory)
      .map((name) => join(directory, name))
      .filter((path) => {
        try {
          return statSync(path).isFile() &&
            DREAMINA_IMAGE_EXTENSIONS.has(extname(path).toLowerCase());
        } catch {
          return false;
        }
      })
      .sort((left, right) => left.localeCompare(right, "zh-CN"))
      .find((path) => candidateNames.includes(libraryEntityName(path)));
    if (match) return match;
  }
  return null;
}

function characterHasSpokenDialogue(prompt: string, name: string) {
  const escaped = escapeRegExp(name);
  const cue = "(?:\\s*[（(][^）)\\n]*[）)])?";
  return new RegExp(`(?:^|\\n)\\s*${escaped}${cue}\\s*[：:]`, "mu").test(prompt) ||
    new RegExp(`对白\\s*[：:]\\s*${escaped}${cue}\\s*[：:]`, "u").test(prompt);
}

export function dreaminaSpeakingCharacters(task: GenerationTask) {
  return promptCast(task).filter((name) => characterHasSpokenDialogue(task.prompt, name));
}

export function dreaminaAudioReferenceDirectory() {
  return process.env.DRAMAFLOW_DREAMINA_AUDIO_DIR?.trim() || "";
}

function audioCharacterName(path: string) {
  return basename(path, extname(path))
    .normalize("NFKC")
    .trim()
    .replace(/(?:声音|音频|配音|voice|audio)(?:参考|样本)?$/iu, "")
    .trim();
}

export function dreaminaAudioReferences(task: GenerationTask) {
  const directory = dreaminaAudioReferenceDirectory();
  const files = existsSync(directory)
    ? readdirSync(directory)
      .map((name) => join(directory, name))
      .filter((path) => statSync(path).isFile() &&
        DREAMINA_AUDIO_EXTENSIONS.has(extname(path).toLowerCase()))
    : [];
  const byCharacter = new Map<string, string>();
  const audioPreference = (path: string) => {
    const rank = [".wav", ".flac", ".m4a", ".aac", ".mp3", ".ogg"]
      .indexOf(extname(path).toLowerCase());
    return rank < 0 ? Number.MAX_SAFE_INTEGER : rank;
  };
  for (const path of files.sort((left, right) => {
    const leftPreference = audioPreference(left);
    const rightPreference = audioPreference(right);
    return leftPreference - rightPreference || left.localeCompare(right, "zh-CN");
  })) {
    const name = audioCharacterName(path);
    if (name && !byCharacter.has(name)) byCharacter.set(name, path);
  }
  const speakingCharacters = dreaminaSpeakingCharacters(task);
  const audioAliases = new Map(authoredPromptCastEntries(task)
    .filter((entry) => Boolean(entry.audioName))
    .map((entry) => [entry.entityName.normalize("NFKC"), entry.audioName!]));
  return {
    directory,
    speakingCharacters,
    references: speakingCharacters.flatMap((entityName) => {
      const normalizedEntityName = entityName.normalize("NFKC");
      const audioName = audioAliases.get(normalizedEntityName) || entityName;
      const path = byCharacter.get(audioName.normalize("NFKC"));
      return path ? [{ entityName, path }] : [];
    }),
  };
}

export function buildInlineReferencePrompt(
  task: GenerationTask,
  profile: ReturnType<typeof jimengGenerationProfile>,
  images: Array<{
    path: string;
    kind: GenerationTask["assets"][number]["kind"];
    entityName: string;
    referenceRole?: GenerationTask["assets"][number]["referenceRole"];
  }>,
) {
  const audio = dreaminaAudioReferences(task);
  const base = buildJimengTaskPrompt(task.prompt, profile);
  const castNames = new Set(authoredPromptCast(task).map((name) => name.normalize("NFKC")));
  const bindings = new Map<string, {
    kind: string;
    images: string[];
    audio: string[];
  }>();
  const order: string[] = [];
  const bindingFor = (entityName: string, kind = "character") => {
    let binding = bindings.get(entityName);
    if (!binding) {
      binding = { kind, images: [], audio: [] };
      bindings.set(entityName, binding);
      order.push(entityName);
    }
    if (kind === "character") binding.kind = kind;
    return binding;
  };
  images.forEach((reference, index) => {
    const kind = castNames.has(reference.entityName.normalize("NFKC"))
      ? "character"
      : reference.kind;
    bindingFor(reference.entityName, kind).images.push(`图片${index + 1}`);
  });
  audio.references.forEach((reference, index) => {
    bindingFor(reference.entityName).audio.push(`音频${index + 1}`);
  });
  const referenceBindings = order.map((entityName) => {
    const binding = bindings.get(entityName)!;
    const references = [
      ...binding.audio,
      ...(binding.images.length
        ? [`${binding.images.join("、")}${
          binding.kind === "scene" ? "场景参考图" :
          binding.kind === "blocking" ? "角色群像站位参考图" : ""
        }`]
        : []),
    ];
    return {
      entityName,
      kind: binding.kind,
      text: `（${authoredPromptCastEntries(task).find((entry) => entry.entityName === entityName)?.code ?? ""}${entityName}=${references.join("+")}）`,
    };
  });
  const bindNamesInSection = (
    prompt: string,
    label: string,
    values: Array<{ entityName: string; text: string }>,
  ) => {
    if (!values.length) return prompt;
    const marker = `【${label}】`;
    const index = prompt.indexOf(marker);
    if (index < 0) return prompt;
    const bodyStart = index + marker.length;
    const remaining = prompt.slice(bodyStart);
    const nextSection = /\n【[^】]+】/u.exec(remaining);
    const bodyEnd = nextSection?.index == null
      ? prompt.length
      : bodyStart + nextSection.index;
    let body = prompt.slice(bodyStart, bodyEnd);
    const unmatched: string[] = [];
    const placeholders = new Map<string, string>();
    for (const [bindingIndex, binding] of [...values]
      .sort((left, right) => right.entityName.length - left.entityName.length)
      .entries()) {
      const matcher = new RegExp(escapeRegExp(binding.entityName), "gu");
      if (!matcher.test(body)) {
        unmatched.push(binding.text);
        continue;
      }
      matcher.lastIndex = 0;
      const placeholder = `\uE000DRAMAFLOW_BINDING_${bindingIndex}\uE001`;
      placeholders.set(placeholder, binding.text);
      body = body.replace(
        matcher,
        placeholder,
      );
    }
    for (const [placeholder, bindingText] of placeholders) {
      body = body.replaceAll(placeholder, bindingText);
    }
    if (unmatched.length) {
      const separator = body.endsWith("\n") || body.endsWith("\r\n") ? "" : "\n";
      body = `${body}${separator}${unmatched.join("、")}`;
    }
    return `${prompt.slice(0, bodyStart)}${body}${prompt.slice(bodyEnd)}`;
  };
  let prompt = base;
  for (const entry of authoredPromptCastEntries(task)) {
    if (entry.raw === entry.entityName) continue;
    prompt = prompt.replace(
      new RegExp(escapeRegExp(entry.raw), "gu"),
      entry.entityName,
    );
  }
  prompt = bindNamesInSection(
    prompt,
    "场景描述",
    referenceBindings.filter((binding) => binding.kind === "scene"),
  );
  prompt = bindNamesInSection(
    prompt,
    "出场人物",
    referenceBindings.filter((binding) => binding.kind === "character" || binding.kind === "animal"),
  );
  const blockingLines = images.flatMap((reference, index) => {
    if (reference.kind !== "blocking") return [];
    const image = `图片${index + 1}`;
    if (reference.referenceRole === "annotated_topdown") return [`角色群像站位参考图1：${image}（${reference.entityName}，俯视标注图只约束世界位置、站坐、朝向、遮挡和通道；图中文字与编号是元数据，成片不得出现）`];
    if (reference.referenceRole === "cinematic_still") return [`角色群像站位参考图2：${image}（${reference.entityName}，无字电影群像全景，约束人物身份、场景光影和正拍空间关系）`];
    return [];
  });
  if (blockingLines.length) {
    const marker = "【场景描述】";
    const at = prompt.indexOf(marker);
    if (at >= 0) {
      const start = at + marker.length;
      prompt = `${prompt.slice(0, start)}\n${blockingLines.join("\n")}\n${prompt.slice(start).replace(/^\s*/u, "")}`;
    } else prompt = `${blockingLines.join("\n")}\n${prompt}`;
  }
  prompt = bindNamesInSection(
    prompt,
    "出场道具",
    referenceBindings.filter((binding) => binding.kind === "prop"),
  );
  const primaryBinding = referenceBindings.find(
    (binding) => binding.kind === "primary",
  );
  const omittedNames = new Set(
    (task.params.omittedReferenceNames ?? [])
      .map((name) => name.normalize("NFKC").trim())
      .filter(Boolean),
  );
  const primaryAsset = task.assets.find((asset) => asset.kind === "primary");
  const omittedPrimary = primaryAsset && omittedNames.has(
    (primaryAsset.entityName ?? "").normalize("NFKC").trim(),
  );
  const visualReferencePattern = /((?:角色站位参考图|白膜故事板|线稿故事板|故事分镜参考图)：)[^\n\r]*/u;
  if (omittedPrimary) {
    prompt = prompt.replace(visualReferencePattern, "");
  }
  if (primaryBinding) {
    const primaryImage = bindings.get(primaryBinding.entityName)?.images[0];
    if (primaryImage && visualReferencePattern.test(prompt)) {
      prompt = prompt.replace(
        visualReferencePattern,
        `$1\n${primaryImage}，仅参考构图、景别、运镜、人物站位关系、动作与九格剧情顺序，成片保持真人电影质感。`,
      );
    }
  }
  const motionMarker = "【30秒分秒运镜及切镜视频提示词】";
  const motionIndex = prompt.indexOf(motionMarker);
  if (motionIndex >= 0) {
    const motionStart = motionIndex + motionMarker.length;
    let motionPrompt = prompt.slice(motionStart);
    const codeByName = new Map(authoredPromptCastEntries(task).map((entry) => [entry.entityName, entry.code]));
    const characterBindings = [...bindings.entries()]
      .filter(([, binding]) => (binding.kind === "character" || binding.kind === "animal") && binding.images.length)
      .sort(([left], [right]) => right.length - left.length);
    for (const [entityName, binding] of characterBindings) {
      const imageMentions = binding.images.map((image) => `@${image}`).join(" ");
      motionPrompt = motionPrompt.replace(
        new RegExp(escapeRegExp(entityName), "gu"),
        `${codeByName.get(entityName) ?? ""}${entityName} ${imageMentions} `,
      );
    }
    prompt = `${prompt.slice(0, motionStart)}${motionPrompt}`;
  }
  return {
    prompt,
    audio,
  };
}

export function buildDreaminaVideoArgs(task: GenerationTask) {
  const profile = jimengGenerationProfile(task);
  const images = dreaminaImageReferences(task);
  const { prompt, audio } = buildInlineReferencePrompt(task, profile, images);
  const args = ["multimodal2video"];
  for (const reference of images) args.push("--image", reference.path);
  if (profile === "video_2_5_30s") {
    const fixedVideo = resolveJimengFixedReferencePath();
    if (!fixedVideo) {
      throw new PlatformError(
        "PARAMETER",
        "未找到 Seedance 2.5 所需的本地固定视频“2秒黑屏”",
      );
    }
    args.push("--video", fixedVideo);
  }
  for (const reference of audio.references) args.push("--audio", reference.path);
  args.push(
    "--prompt",
    prompt,
    "--duration",
    String(task.params.duration ?? (profile === "video_2_5_30s" ? 30 : 15)),
    "--ratio",
    task.params.aspectRatio ?? "9:16",
    "--video_resolution",
    task.params.resolution ?? (profile === "video_2_5_30s" ? "480p" : "720p"),
    "--model_version",
    task.params.model ?? (profile === "video_2_5_30s" ? "seedance2.5" : "seedance2.0"),
    "--poll",
    // Return the submit_id immediately. Polling here can time out after the
    // remote task has already been created, hiding its id from the scheduler
    // and risking a duplicate paid submission. The agent polls separately.
    "0",
  );
  return args;
}

export function dreaminaPollResult(payload: DreaminaResult): PollResult {
  const status = String(payload.gen_status ?? "").toLowerCase();
  if (["success", "succeeded", "done", "completed"].includes(status)) {
    return { state: "ready" };
  }
  if (["fail", "failed", "error", "rejected"].includes(status)) {
    const message = payload.fail_reason || payload.message || "即梦 CLI 生成失败";
    if (/AigcComplianceConfirmationRequired|首次.*网页|compliance/i.test(message)) {
      return {
        state: "blocked",
        errorCode: "LOGIN_REQUIRED",
        message: "该模型需先在即梦网页端完成一次生成确认，再重试 CLI 任务",
      };
    }
    if (/upload resource|upload (?:image|video|audio)|no file upload|上传/i.test(message)) {
      // The CLI has already created and persisted a submit_id for this
      // terminal upload failure. Do not silently create more remote tasks;
      // keep the evidence and require an explicit retry after diagnosis.
      return { state: "failed", errorCode: "NETWORK", message, retryable: false };
    }
    return { state: "failed", errorCode: "REJECTED", message };
  }
  return { state: "generating" };
}

function allFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? allFiles(path) : [path];
  });
}

export class JimengCliAdapter implements PlatformAdapter {
  readonly platform = "jimeng" as const;

  constructor(
    private readonly maxConcurrency: () => number,
    private readonly database?: DramaDatabase,
  ) {}

  private async run(args: string[]) {
    const binary = dreaminaBinaryPath();
    if (!existsSync(binary)) {
      throw new PlatformError(
        "PARAMETER",
        `未安装即梦 CLI：${binary}`,
      );
    }
    try {
      const { stdout } = await execFileAsync(binary, args, {
        maxBuffer: 10 * 1024 * 1024,
        // The serial-upload build intentionally sends large multimodal packs
        // one resource at a time. A valid 15-20 file Seedance 2.5 package can
        // exceed ten minutes on the current ImageX route before submit_id is
        // returned, so keep the caller alive long enough to preserve that id.
        timeout: 1_800_000,
      });
      return parseJsonOutput(stdout);
    } catch (error) {
      const stderr = typeof error === "object" && error && "stderr" in error
        ? String(error.stderr)
        : "";
      const message = stderr || (error instanceof Error ? error.message : String(error));
      if (/login|登录|unauthorized|token/i.test(message)) {
        throw new PlatformError("LOGIN_REQUIRED", `即梦 CLI 登录失效：${message}`);
      }
      if (/AigcComplianceConfirmationRequired/i.test(message)) {
        throw new PlatformError(
          "LOGIN_REQUIRED",
          "该模型需先在即梦网页端完成一次生成确认",
        );
      }
      throw new PlatformError("NETWORK", `即梦 CLI 调用失败：${message}`, true);
    }
  }

  async openLogin() {
    const binary = dreaminaBinaryPath();
    if (!existsSync(binary)) {
      throw new PlatformError("PARAMETER", `未安装即梦 CLI：${binary}`);
    }
    if (process.platform === "darwin") {
      const launcher = join(TEMP_DIR, "dreamina-login.command");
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
    const child = spawn(binary, ["login"], {
      detached: true,
      stdio: "inherit",
    });
    child.unref();
  }

  async inspectCapacity(localActive: number): Promise<PlatformSession> {
    const checkedAt = new Date().toISOString();
    try {
      const account = await this.run(["user_credit"]);
      const maximum = this.maxConcurrency();
      return {
        platform: this.platform,
        status: localActive >= maximum ? "busy" : "ready",
        maxConcurrency: maximum,
        activeCount: localActive,
        lastCheckedAt: checkedAt,
        message: `官方 CLI · ${account.vip_level || "已登录"} · 余额 ${account.total_credit ?? "未知"} 积分`,
      };
    } catch (error) {
      const login = error instanceof PlatformError && error.code === "LOGIN_REQUIRED";
      return {
        platform: this.platform,
        status: login ? "needs_login" : "offline",
        maxConcurrency: this.maxConcurrency(),
        activeCount: localActive,
        lastCheckedAt: checkedAt,
        message: error instanceof Error ? error.message : "即梦 CLI 不可用",
      };
    }
  }

  async auditSubmission(task: GenerationTask) {
    const base = auditTaskPackage(task);
    const profile = jimengGenerationProfile(task);
    const optionalReferenceChecks = new Set([
      "storyboard",
      "characters",
      "props",
      "scene",
      "unique_assets",
    ]);
    const checks = base.checks.map((item) =>
      profile === "video_2_5_30s" && optionalReferenceChecks.has(item.id)
        ? {
            ...item,
            passed: true,
            message: `${item.message}；CLI 2.5 可选参考不阻断`,
          }
        : item
    );
    checks.push(check(
      "dreamina_cli_installed",
      "即梦 CLI 已安装",
      existsSync(dreaminaBinaryPath()),
      dreaminaBinaryPath(),
    ));
    const configuredAccount = this.database?.listPlatformAccounts(task.projectId).find((account) =>
      account.platform === "jimeng" && account.accountKey === task.jimengAccountId && account.enabled,
    );
    let currentIdentity = "";
    try {
      const credit = await this.run(["user_credit"]) as DreaminaResult & Record<string, unknown>;
      currentIdentity = String(credit.uid || credit.user_id || credit.account_id || "");
      if (configuredAccount && !configuredAccount.expectedOAuthIdentity && currentIdentity) {
        const claimed = this.database?.listPlatformAccounts(task.projectId).find((account) =>
          account.platform === "jimeng" && account.id !== configuredAccount.id && account.expectedOAuthIdentity === currentIdentity,
        );
        if (!claimed) this.database?.updatePlatformAccount(task.projectId, configuredAccount.id, { expectedOAuthIdentity: currentIdentity });
      }
    } catch {
      currentIdentity = "";
    }
    const expectedIdentity = configuredAccount?.expectedOAuthIdentity ?? currentIdentity;
    const identityMatches = Boolean(configuredAccount && currentIdentity && expectedIdentity === currentIdentity);
    checks.push(check(
      "dreamina_cli_account",
      "CLI 当前 OAuth 身份与逻辑账号绑定一致",
      identityMatches,
      identityMatches
        ? `当前身份 ${currentIdentity} 已绑定 ${configuredAccount?.displayName}`
        : `当前身份 ${currentIdentity || "未知"} 与 ${configuredAccount?.displayName ?? task.jimengAccountId} 不一致，请先切换登录`,
    ));
    const imageReferences = dreaminaImageReferences(task);
    const imageCount = imageReferences.length;
    const authoredCast = authoredPromptCast(task);
    const boundCast = new Set(imageReferences
      .map((reference) => reference.entityName.normalize("NFKC")));
    const missingAuthoredCast = authoredCast
      .filter((entityName) => !boundCast.has(entityName.normalize("NFKC")));
    checks.push(check(
      "dreamina_cli_character_references",
      "出场人物参考图绝不遗漏",
      missingAuthoredCast.length === 0,
      missingAuthoredCast.length
        ? `禁止提交；缺少角色参考图：${missingAuthoredCast.join("、")}`
        : authoredCast.length
          ? `${authoredCast.length}/${authoredCast.length} 名出场角色已绑定：${authoredCast.join("、")}`
          : "本 shot 无出场人物",
    ));
    const audio = dreaminaAudioReferences(task);
    const missingAudio = audio.speakingCharacters.filter(
      (name) => !audio.references.some((reference) => reference.entityName === name),
    );
    const maxImages = profile === "video_2_5_30s" ? 30 : 9;
    checks.push(check(
      "dreamina_cli_inputs",
      "CLI 参考素材数量符合模型限制",
      imageCount <= maxImages && (profile === "video_2_5_30s" || imageCount > 0),
      `${imageCount}/${maxImages} 张图片${imageCount === 0 && profile === "video_2_5_30s" ? "；Seedance 2.5 使用固定视频与提示词，不强制图片参考" : ""}`,
    ));
    const maxAudio = profile === "video_2_5_30s" ? 10 : 3;
    checks.push(check(
      "dreamina_cli_audio",
      "CLI 已按文件名精确绑定可用声音参考",
      audio.references.length <= maxAudio && missingAudio.length === 0,
      audio.references.length
        ? `${audio.references.length}/${maxAudio} 个：${audio.references.map((item, index) => `音频${index + 1}=${item.entityName}`).join("；")}${missingAudio.length ? `；无同名声音文件（不误配）：${missingAudio.join("、")}` : ""}`
        : missingAudio.length
          ? `声音库没有同名文件（不误配）：${missingAudio.join("、")}；声音库：${audio.directory}`
          : "本 shot 无人物对白，不需要声音参考",
    ));
    const fixedVideoCount = profile === "video_2_5_30s" ? 1 : 0;
    const maximumTotal = profile === "video_2_5_30s" ? 50 : 12;
    checks.push(check(
      "dreamina_cli_total_inputs",
      "CLI 图片、视频与音频总输入符合模型限制",
      imageCount + audio.references.length + fixedVideoCount <= maximumTotal,
      `${imageCount} 图 + ${fixedVideoCount} 视频 + ${audio.references.length} 音频 = ${imageCount + audio.references.length + fixedVideoCount}/${maximumTotal}`,
    ));
    const model = task.params.model ?? (profile === "video_2_5_30s" ? "seedance2.5" : "seedance2.0");
    const duration = task.params.duration ?? (profile === "video_2_5_30s" ? 30 : 15);
    const resolution = task.params.resolution ?? (profile === "video_2_5_30s" ? "480p" : "720p");
    const supportedModels = new Set([
      "seedance2.0",
      "seedance2.0fast",
      "seedance2.0_vip",
      "seedance2.0fast_vip",
      "seedance2.0mini",
      "seedance2.5",
    ]);
    const parameterPassed =
      supportedModels.has(model) &&
      (model === "seedance2.5"
        ? duration >= 4 && duration <= 30 && ["480p", "720p"].includes(resolution)
        : duration >= 4 && duration <= 15 &&
          (model === "seedance2.0_vip"
            ? ["720p", "1080p", "4k"].includes(resolution)
            : resolution === "720p"));
    checks.push(check(
      "dreamina_cli_parameters",
      "CLI 模型、时长与分辨率组合有效",
      parameterPassed,
      `${model} · ${duration} 秒 · ${resolution}`,
    ));
    if (profile === "video_2_5_30s") {
      const fixed = resolveJimengFixedReferencePath();
      checks.push(check(
        "dreamina_cli_fixed_video",
        "Seedance 2.5 固定视频可读取",
        Boolean(fixed),
        fixed ?? "未找到本地 2 秒黑屏视频",
      ));
    }
    return { ...base, passed: checks.every((item) => item.passed), checks };
  }

  async submit(task: GenerationTask): Promise<SubmitResult> {
    if (task.jimengAccountId !== "account1") {
      throw new PlatformError(
        "PARAMETER",
        "即梦 CLI 仅绑定当前 OAuth 账号；account2 请使用画布后端",
      );
    }
    // The official CLI accepts local files directly. execFile passes each
    // absolute path as one argv value, so spaces and Chinese characters do not
    // require shell quoting, copying, resizing, or any other preprocessing.
    const result = await this.run(buildDreaminaVideoArgs(task));
    if (!result.submit_id) {
      throw new PlatformError(
        "UNKNOWN_SUBMISSION",
        `CLI 未返回 submit_id：${result.message || result.error || "未知响应"}`,
      );
    }
    // Persist every submit_id, including an immediate terminal failure. The
    // scheduler will query it once and map fail_reason without losing the
    // auditable remote identity or risking an unknown duplicate submission.
    return {
      remoteId: `${REMOTE_PREFIX}${result.submit_id}`,
      remoteUrl: HOME_URL,
    };
  }

  async auditSubmissionForReconcile(task: GenerationTask) {
    return this.auditSubmission(task);
  }

  async poll(task: GenerationTask): Promise<PollResult> {
    const submitId = dreaminaSubmitId(task.remoteId);
    if (!submitId) {
      return {
        state: "blocked",
        errorCode: "UNKNOWN_SUBMISSION",
        message: "CLI 任务缺少 dreamina submit_id",
      };
    }
    return dreaminaPollResult(await this.run(["query_result", "--submit_id", submitId]));
  }

  async download(task: GenerationTask, targetPath: string) {
    const submitId = dreaminaSubmitId(task.remoteId);
    if (!submitId) throw new PlatformError("UNKNOWN_SUBMISSION", "CLI 任务缺少 submit_id");
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const downloadRoot = join(
        TEMP_DIR,
        `dreamina-${task.id}-${Date.now()}-attempt${attempt}`,
      );
      mkdirSync(downloadRoot, { recursive: true });
      try {
        await this.run([
          "query_result",
          "--submit_id",
          submitId,
          "--download_dir",
          downloadRoot,
        ]);
        const videos = allFiles(downloadRoot)
          .filter((path) => [".mp4", ".mov", ".webm"].includes(extname(path).toLowerCase()))
          .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
        if (!videos[0]) {
          throw new PlatformError(
            "NETWORK",
            "即梦 CLI 返回成功，但下载目录中没有视频文件",
            true,
          );
        }
        mkdirSync(dirname(targetPath), { recursive: true });
        copyFileSync(videos[0], targetPath);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new PlatformError("NETWORK", "即梦 CLI 下载连续三次失败", true);
  }

  async captureFailure(task: GenerationTask, path: string) {
    mkdirSync(dirname(path), { recursive: true });
    const submitId = dreaminaSubmitId(task.remoteId) ?? "尚未提交";
    const report = JSON.stringify({
      backend: "dreamina-cli",
      submitId,
      taskId: task.id,
      errorCode: task.errorCode,
      errorMessage: task.errorMessage,
    }, null, 2);
    const reportPath = join(dirname(path), `${basename(path, extname(path))}.json`);
    await import("node:fs/promises").then(({ writeFile }) => writeFile(reportPath, report));
  }
}
