import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  Project,
  ProjectAssetVariant,
  StoryboardAssetSlot,
} from "../shared/types.js";
import { DramaDatabase } from "./database.js";
import { classifyIncident, type ControlCenter } from "./control-center.js";
import { events } from "./events.js";
import {
  assetContinuityReferences,
  buildAssetGenerationPrompt,
  sceneFrontCounterpart,
  sceneViewRole,
  storyboardScopeDirectory,
  withSceneReverseCounterparts,
} from "./storyboards.js";
import {
  DEFAULT_GRSAI_BASE_URL,
  grsaiDownloadAndNormalize,
  grsaiPostJson,
  grsaiReferenceDataUrl,
  grsaiResultUrl,
  readGrsaiApiKey,
  type GrsaiTaskResult,
} from "./grsai-storyboard-generator.js";

interface AssetReference {
  entityName: string;
  path: string;
}

interface CodexAssetJob {
  project: Project;
  slot: StoryboardAssetSlot;
  prompt: string;
  promptPath: string;
  referenceScenes: AssetReference[];
  provider: "auto" | "codex" | "grsai";
  outputAspectRatio: "16:9" | "9:16";
  validationAttempt?: number;
}

export interface CharacterLookValidationResult {
  pass: boolean;
  identityMatch: boolean;
  wardrobeCoherent: boolean;
  singleIdentity: boolean;
  fullBodyComplete: boolean;
  reasons: string[];
}

function projectAssetVariantPhase(variant: ProjectAssetVariant) {
  return variant.label.split("·", 1)[0]?.trim() || null;
}

export function matchingProjectAssetIdentity(
  variant: ProjectAssetVariant,
  variants: ProjectAssetVariant[],
) {
  const identities = variants.filter(
    (candidate) =>
      candidate.assetId === variant.assetId &&
      candidate.variantType === "identity" &&
      candidate.status !== "archived",
  );
  const phase = projectAssetVariantPhase(variant);
  return identities.find(
    (candidate) => projectAssetVariantPhase(candidate) === phase,
  ) ?? identities[0] ?? null;
}

export function expandProjectAssetVariantDependencies(
  requested: ProjectAssetVariant[],
  variants: ProjectAssetVariant[],
) {
  const expanded: ProjectAssetVariant[] = [];
  const seen = new Set<string>();
  const append = (variant: ProjectAssetVariant) => {
    if (seen.has(variant.id) || variant.status === "archived") return;
    if (variant.variantType === "look") {
      const identity = matchingProjectAssetIdentity(variant, variants);
      if (identity) append(identity);
    }
    seen.add(variant.id);
    expanded.push(variant);
  };
  requested.forEach(append);
  return expanded;
}

class CharacterLookValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CharacterLookValidationError";
  }
}

function safeName(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, "_")
    .slice(0, 80);
}

function codexExecutable() {
  const configured = process.env.CODEX_CLI_PATH;
  if (configured && existsSync(configured)) return configured;
  const bundled = "/Applications/ChatGPT.app/Contents/Resources/codex";
  return existsSync(bundled) ? bundled : "codex";
}

function outputAspectRatioForSlot(slot: StoryboardAssetSlot) {
  return slot.kind === "character" &&
    slot.assetClass === "individual" &&
    Boolean(slot.projectAssetVariantId)
    ? "9:16" as const
    : "16:9" as const;
}

function nextOutputPath(
  project: Project,
  slot: StoryboardAssetSlot,
) {
  const episode = `EP${String(slot.episodeNumber).padStart(3, "0")}`;
  const directory = join(storyboardScopeDirectory(project, slot.episodeNumber, slot), "assets", `${slot.kind}s`);
  mkdirSync(directory, { recursive: true });
  for (let version = 1; version <= 999; version += 1) {
    const identity = slot.lookCode
      ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
      : slot.entityName;
    const candidate = join(
      directory,
      `${safeName(identity)}_generated_v${String(version).padStart(2, "0")}.png`,
    );
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error(`“${slot.entityName}”的生成版本号已用完`);
}

export function findRecoverableAssetOutput(
  project: Project,
  slot: StoryboardAssetSlot,
  aspectRatio: "16:9" | "9:16" = outputAspectRatioForSlot(slot),
) {
  const directory = join(
    storyboardScopeDirectory(project, slot.episodeNumber, slot),
    "assets",
    `${slot.kind}s`,
  );
  if (!existsSync(directory)) return null;
  const identity = slot.lookCode
    ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
    : slot.entityName;
  const prefix = `${safeName(identity)}_generated_v`;
  const candidates = readdirSync(directory)
    .filter(
      (name) => name.startsWith(prefix) && name.endsWith(".png"),
    )
    .map((name) => join(directory, name))
    .sort(
      (left, right) =>
        statSync(right).mtimeMs - statSync(left).mtimeMs,
    );
  for (const candidate of candidates) {
    try {
      validatePngAspectRatio(candidate, aspectRatio);
      return candidate;
    } catch {
      // A partial or invalid file must never be reconciled into the database.
    }
  }
  return null;
}

function validatePngAspectRatio(path: string, aspectRatio: "16:9" | "9:16") {
  if (!existsSync(path)) throw new Error("Codex 未保存生成图片");
  if (statSync(path).size < 10 * 1024) {
    throw new Error("生成图片过小，可能不是有效资产图");
  }
  const header = readFileSync(path).subarray(0, 24);
  const pngSignature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  if (!header.subarray(0, 8).equals(pngSignature)) {
    throw new Error("Codex 输出不是有效 PNG");
  }
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  const expected = aspectRatio === "9:16" ? 9 / 16 : 16 / 9;
  if (!width || !height || Math.abs(width / height - expected) > 0.02) {
    throw new Error(
      `生成图片不是 ${aspectRatio}（实际 ${width}×${height}），已阻止回填`,
    );
  }
}

export function codexExecArgs(
  projectRoot: string,
  referencePaths: string[] = [],
) {
  const args = [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "--sandbox",
    "workspace-write",
    "-C",
    projectRoot,
  ];
  for (const referencePath of referencePaths) {
    args.push("-i", referencePath);
  }
  args.push("-");
  return args;
}

export function parseCharacterLookValidation(
  output: string,
): CharacterLookValidationResult {
  const candidates = output.match(/\{[^{}]*"pass"\s*:[\s\S]*?\}/g) ?? [];
  for (const candidate of candidates.reverse()) {
    try {
      const value = JSON.parse(candidate) as Partial<CharacterLookValidationResult>;
      if (
        typeof value.pass === "boolean" &&
        typeof value.identityMatch === "boolean" &&
        typeof value.wardrobeCoherent === "boolean" &&
        typeof value.singleIdentity === "boolean" &&
        typeof value.fullBodyComplete === "boolean" &&
        Array.isArray(value.reasons)
      ) {
        return {
          pass: value.pass,
          identityMatch: value.identityMatch,
          wardrobeCoherent: value.wardrobeCoherent,
          singleIdentity: value.singleIdentity,
          fullBodyComplete: value.fullBodyComplete,
          reasons: value.reasons.map(String),
        };
      }
    } catch {
      // Try the preceding structured result if Codex emitted progress text.
    }
  }
  throw new Error("人物造型视觉校验没有返回有效的结构化结果");
}

function runCharacterLookValidation(
  job: CodexAssetJob,
  outputPath: string,
  logPath: string,
) {
  const groupProfile = job.slot.assetProfile?.groupProfile as
    | { memberCount?: number; groupType?: string; sharedPalette?: string[] }
    | undefined;
  const isGroup = job.slot.assetClass === "cohesive_ensemble" || job.slot.assetClass === "crowd";
  const isCostumeBoard = job.slot.assetClass === "costume_board";
  const isVerticalReference = job.outputAspectRatio === "9:16";
  const identityMaster = job.referenceScenes[0]?.path ?? null;
  const imagePaths = identityMaster
    ? [identityMaster, outputPath]
    : [outputPath];
  const args = codexExecArgs(job.project.rootPath, imagePaths);
  const generatedImageNumber = identityMaster ? 2 : 1;
  const instruction = isCostumeBoard ? `你是人物服装五选一资产验收器，只审核图片，不生成或修改图片。
Image ${generatedImageNumber} 是待验收的五套服装选择板。

验收要求：
1. 严格出现5套完整全身正面造型，从左到右对应01、02、03、04、05，不多不少，头顶到鞋底完整可见。
2. 五套都适合提示词指定的剧情、年代、职业和场合，但款式、颜色、层次、面料细节、发型轮廓与鞋履有清楚差异，不能只是换颜色。
3. 不出现发饰、耳环、无关手持道具、复杂背景、说明段落、箭头、Logo或水印；只允许简洁的01–05数字编号。
4. 五套使用同一年龄阶段与同一体型展示，不得用五个体型混乱的人物冒充服装方案。
5. 必须符合本次服装板合同：${job.prompt.slice(0, 6000)}

JSON字段约定：identityMatch 表示年龄阶段与体型一致；wardrobeCoherent 表示五套都符合场景且差异充分；singleIdentity 表示没有多余人物或克隆混乱；fullBodyComplete 表示五套全身与鞋履完整。
严格只输出一行 JSON：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false。` : isGroup ? `你是生产群像资产视觉验收器，只审核图片，不生成或修改图片。
Image ${generatedImageNumber} 是待验收的“${job.slot.entityName}”群像资产板。

验收要求：
1. 严格出现 ${groupProfile?.memberCount ?? 4} 名固定成员，不多不少；每人全身、手脚和鞋履完整可见。
2. 每名成员脸型、五官和发型不同，身高、胖瘦、肩宽或年龄观感有清楚差异；不得复制脸、镜像脸或批量同体型。
3. ${job.slot.assetClass === "cohesive_ensemble" ? `服装属于同一职业/身份体系，主色接近${groupProfile?.sharedPalette?.length ? `（${groupProfile.sharedPalette.join("、")}）` : ""}，款式只做小幅区别。` : "普通群众服装应自然异质化，不得误做统一制服。"}
4. 没有无关人物、文字、Logo、水印或严重裁切。
5. 必须符合本次群像生成合同：${job.prompt.slice(0, 6000)}

JSON字段约定：identityMatch 表示成员身份体系正确；wardrobeCoherent 表示服装规则正确；singleIdentity 表示每位成员唯一且没有复制脸；fullBodyComplete 表示规定人数全身完整。
严格只输出一行 JSON，不要 Markdown、解释或代码围栏：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false，并在 reasons 写简短中文原因。` : isVerticalReference ? `你是竖屏标准人物参考图验收器，只审核图片，不生成或修改图片。
${identityMaster
    ? "Image 1 是该角色身份母版；只用来核对脸、年龄感、五官比例、体型与可识别气质。"
    : "当前没有独立身份母版；必须核对四个画面区域是同一人物。"}
Image ${generatedImageNumber} 是待验收的“${job.slot.entityName}”标准人物参考图。

验收要求：
1. 整图严格竖向9:16；左半只有一个完整正面全身，头顶到鞋底全部可见。
2. 右半自上而下严格是脸部特写正面、左侧、右侧，不得用表情宫格或动作宫格替代。
3. 全身与三个脸部特写必须是同一张脸、同一年龄、同一体型、同一发型与妆容。
4. 当前造型的上装、下装、外层、鞋履、发型与配饰必须完整、合理且与提示词的国家/场合/材质/色系一致。
5. 只有一个角色身份，无多余人物、文字、箭头、Logo或水印。

JSON字段约定：identityMatch 表示四区域身份一致；wardrobeCoherent 表示国家审美与完整造型一致；singleIdentity 表示只有一个角色身份；fullBodyComplete 表示左侧全身与鞋履完整。
严格只输出一行 JSON：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false。` : `你是生产资产视觉验收器，只审核图片，不生成或修改图片。
${identityMaster
    ? "Image 1 是该角色身份母版；只用来核对脸、年龄感、五官比例、体型与可识别气质。"
    : "当前没有独立身份母版；必须核对资产板内所有视图是否为同一张脸、同一年龄感与同一体型。"}
Image ${generatedImageNumber} 是待验收的“${job.slot.entityName} · ${job.slot.lookCode ?? "L001"} ${job.slot.lookLabel ?? "基础造型"}”完整人物资产板。

验收要求：
1. 身份必须与母版一致；无母版时，资产板内全部视图必须是同一身份。
2. 正、侧、背、近景、表情与动作区必须保持同一套上装、下装、外套、鞋履、发型与配饰，不得串入另一套造型。
3. 只能出现一个角色身份，不得混脸、克隆出不同人物或出现无关人物。
4. 完整身体、手脚和鞋履必须可用于生产参考；不得严重裁切或被文字遮挡。
5. 必须符合本次造型生成合同：${job.prompt.slice(0, 6000)}

严格只输出一行 JSON，不要 Markdown、解释或代码围栏：
{"pass":true,"identityMatch":true,"wardrobeCoherent":true,"singleIdentity":true,"fullBodyComplete":true,"reasons":[]}
任一硬要求失败时 pass 必须为 false，并在 reasons 写简短中文原因。`;
  return new Promise<CharacterLookValidationResult>((resolve, reject) => {
    const child = spawn(codexExecutable(), args, {
      cwd: job.project.rootPath,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    let output = "";
    const append = (chunk: Buffer) => {
      output = `${output}${chunk.toString("utf8")}`.slice(-1_000_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("人物造型视觉校验超过 5 分钟，已停止"));
    }, 5 * 60 * 1000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      if (code !== 0) {
        reject(new Error(`人物造型视觉校验进程退出码 ${code}`));
        return;
      }
      try {
        const result = parseCharacterLookValidation(output);
        const passed =
          result.pass &&
          result.identityMatch &&
          result.wardrobeCoherent &&
          result.singleIdentity &&
          result.fullBodyComplete;
        if (!passed) {
          throw new CharacterLookValidationError(
            result.reasons.join("；") || "身份或完整服装一致性未通过",
          );
        }
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(instruction);
  });
}

function runCodex(
  job: CodexAssetJob,
  outputPath: string,
  logPath: string,
) {
  const args = codexExecArgs(
    job.project.rootPath,
    job.referenceScenes.map((reference) => reference.path),
  );
  const referenceDescription = job.referenceScenes.length
    ? job.referenceScenes
        .map(
          (reference, index) =>
            job.slot.kind === "scene"
              ? sceneViewRole(job.slot.entityName) === "reverse" && index === 0
                ? `Image 1 = “${job.slot.entityName}”唯一强制正面母版“${reference.entityName}”：必须锁定其全部建筑、固定道具、空间坐标、画风、光影、色温和色调，只把摄影机移动到物理对侧并水平转向约180°：${reference.path}`
                : `Image ${index + 1} = 同一母场景的“${reference.entityName}”父版本／相邻区域参考图：${reference.path}`
              : job.slot.kind === "character"
                ? `Image ${index + 1} = “${job.slot.entityName}”身份母版：只锁脸、年龄感、五官比例、体型与可识别气质；必须生成当前 ${job.slot.lookCode ?? "L001"} · ${job.slot.lookLabel ?? "基础造型"} 的完整服装、鞋履、发型和配饰：${reference.path}`
                : `Image ${index + 1} = 同一道具“${reference.entityName}”的已有版本／前一状态参考图：${reference.path}`,
        )
        .join("\n")
    : "没有输入参考图。";
  const instruction = `使用已安装的 $imagegen 技能和内置 image_gen 工具生成一张新的项目资产图。
必须使用内置 image_gen，不得改用需要 OPENAI_API_KEY 的 API/CLI 后备路径。
这是一次真实生成任务，不要只回复提示词。

${referenceDescription}

${job.prompt}

保存与验收要求：
1. 图像生成完成后，从 Codex 默认生成目录选取最终图片，复制到这个精确路径：
${outputPath}
2. 最终文件必须是 PNG，严格${job.outputAspectRatio === "9:16" ? "竖向 9:16" : "横向 16:9"}。若内置结果比例不是 ${job.outputAspectRatio}，使用本机图像工具居中裁切为 ${job.outputAspectRatio} 后再保存；不得拉伸。
3. 不得覆盖或修改其他文件，不得把项目最终资产只留在 Codex 默认生成目录。
4. 保存后自行检查文件存在且画面符合提示词。只有完成保存后才能结束任务。
`;
  return new Promise<void>((resolve, reject) => {
    const child = spawn(codexExecutable(), args, {
      cwd: job.project.rootPath,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    let output = "";
    const append = (chunk: Buffer) => {
      output = `${output}${chunk.toString("utf8")}`.slice(-2_000_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Codex 图像生成超过 15 分钟，已停止"));
    }, 15 * 60 * 1000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      writeFileSync(logPath, output, "utf8");
      if (code === 0) resolve();
      else {
        const lines = output.trim().split("\n").filter(Boolean);
        const lastLine =
          lines.find((line) => /^error:/i.test(line)) ??
          lines.at(-1) ??
          `Codex 退出码 ${code}`;
        reject(new Error(lastLine));
      }
    });
    child.stdin.end(instruction);
  });
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runGrsai(
  job: CodexAssetJob,
  outputPath: string,
  onProgress: (progress: number) => void,
  onTaskId: (taskId: string | null) => void,
) {
  const apiKey = readGrsaiApiKey();
  if (!apiKey) {
    throw new Error("GRS AI 备用链路未配置 API Key");
  }
  const urls = await Promise.all(
    job.referenceScenes.map((reference) =>
      grsaiReferenceDataUrl(reference.path),
    ),
  );
  let taskId = job.slot.providerTaskId ?? undefined;
  if (!taskId) {
    const created = await grsaiPostJson(
      `${DEFAULT_GRSAI_BASE_URL}/v1/draw/completions`,
      apiKey,
      {
        model: "gpt-image-2",
        prompt: job.prompt,
        aspectRatio: job.outputAspectRatio === "9:16" ? "941x1672" : "1672x941",
        quality: "auto",
        urls,
        variants: 1,
        webHook: "-1",
        shutProgress: true,
      },
      120_000,
    );
    if (created.code != null && created.code !== 0) {
      throw new Error(`GRS AI 拒绝提交：${created.msg || created.code}`);
    }
    taskId = created.data?.id || created.id;
  }
  if (!taskId) {
    throw new Error(
      "GRS AI 提交状态不确定且未返回任务 ID；为避免重复扣费，未自动重提",
    );
  }
  onTaskId(taskId);
  let result: GrsaiTaskResult | undefined;
  for (let attempt = 0; attempt < 360; attempt += 1) {
    const envelope = await grsaiPostJson(
      `${DEFAULT_GRSAI_BASE_URL}/v1/draw/result`,
      apiKey,
      { id: taskId },
    );
    if (envelope.code != null && envelope.code !== 0) {
      throw new Error(
        `GRS AI 查询失败：${envelope.msg || envelope.code}`,
      );
    }
    result = envelope.data;
    onProgress(result?.progress ?? 0);
    events.publish("storyboard.asset.progress", {
      slotId: job.slot.id,
      provider: "grsai",
      progress: result?.progress ?? 0,
    });
    if (result?.status === "succeeded") break;
    if (result?.status === "failed") {
      onTaskId(null);
      throw new Error(
        `GRS AI 生成失败：${
          result.failure_reason || result.error || "未知原因"
        }`,
      );
    }
    await delay(5_000);
  }
  if (result?.status !== "succeeded") {
    throw new Error("GRS AI 生成超过 30 分钟，已停止轮询");
  }
  const url = grsaiResultUrl(result);
  if (!url) throw new Error("GRS AI 已完成但没有返回图片地址");
  await grsaiDownloadAndNormalize(url, outputPath, job.outputAspectRatio === "9:16"
    ? { width: 900, height: 1600 }
    : { width: 1600, height: 900 });
  return taskId;
}

export function buildModerationSafeAssetPrompt(
  slot: Pick<StoryboardAssetSlot, "kind" | "entityName"> &
    Partial<Pick<StoryboardAssetSlot, "lookCode" | "lookLabel" | "assetClass" | "assetProfile" | "projectAssetVariantId">>,
  originalPrompt = "",
) {
  const common = `横向 16:9 生产资产参考图；中性、干净、非剧情瞬间；禁止人物动作、动物、血液、伤口、尸体、残肢、内脏、屠宰过程、暴力、文字、Logo 和水印。`;
  const styleLock = /【项目视觉风格硬锁】[\s\S]*?(?=\n(?:输出硬锁|事实与身份提取|设定板固定版式|物种硬锁|关联剧情|negative):|$)/
    .exec(originalPrompt)?.[0]?.trim() ?? "【项目视觉风格硬锁】\n服从原任务已确定的项目选择，不得擅自改换时代或类型。";
  if (slot.kind === "scene") {
    if (sceneViewRole(slot.entityName) === "reverse") {
      return `为场景“${slot.entityName}”生成同一地点的严格反面无人物空镜。${styleLock}\nImage 1 是唯一正面母版，必须原样锁定全部建筑、固定设施、道路、地面、岩壁、海岸线、植被、固定道具、空间坐标、材质、画风、天气、光源方向、阴影、曝光、色温与色调。摄影机保持成人眼高水平正视，从正面核心拍摄区移动到物理对侧并水平转向约180°；只改变摄影机位置、观看方向和真实遮挡形成的可见面，禁止增删、移动、替换或重新设计任何固定元素，禁止水平翻转、相似场景重绘、俯拍、仰拍、航拍和斜角全景。至少保留3个与正面图可交叉定位的固定锚点。${common}
negative: person, people, animal, different building, redesigned architecture, moved prop, changed layout, changed material, changed lighting, changed color grading, mirrored image, same camera direction, aerial view, high angle, low angle, readable text, subtitle, logo, watermark`;
    }
    return `为场景“${slot.entityName}”生成一张空置、整洁、可连续取景的环境资产图。${styleLock}\n${common}
只表现建筑、地形、道路、入口、操作台、容器、棚架、火塘和光线等固定空间结构；工作台保持清空，所有食材和剧情动作均不入画。若附有同地点参考图，严格继承其建筑、地面、围栏、植被、色彩、昼夜和空间锚点。
negative: person, people, animal, meat, blood, wound, carcass, body part, anatomy, butcher scene, violence, readable text, subtitle, logo, watermark`;
  }
  if (slot.kind === "prop") {
    return `为道具“${slot.entityName}”生成一张中性摄影棚标准资产图。${styleLock}\n${common}
同一道具以正视、侧视、背视三视图从左到右等距排列，纯灰背景，完整入画，材质和比例一致。若名称涉及食材，只表现已经清洁、规整、可烹饪的非写实食品块或封装食材，不出现可辨认的动物解剖结构、皮毛、头部、肢体、骨骼断面、血液或体液。
negative: person, people, animal, blood, wound, carcass, body part, anatomy, gore, butcher scene, violence, text, label, logo, watermark`;
  }
  if (slot.kind === "animal") {
    const speciesLock = /物种硬锁：[^\n]+/.exec(originalPrompt)?.[0] ?? "物种硬锁：保持原任务指定的真实动物物种、解剖、体型与斑纹；禁止人形化。";
    return `为动物“${slot.entityName}”生成一张横向16:9中性摄影棚动物资产设定板；干净、非剧情瞬间，禁止血液、伤口、暴力、文字、Logo和水印。
${styleLock}
${speciesLock}
同一只动物、同一物种与斑纹；完整正侧背三视图、头部细节、自然状态和物种正确动作。
negative: human, person, human face, humanoid, human clothes, wrong species, mixed species, duplicate animal, text, logo, watermark`;
  }
  if (slot.assetClass === "costume_board") {
    return `为“${slot.entityName}”生成横向16:9中性摄影棚服装选择板。${styleLock}
Image 1 只锁定人物年龄阶段与体型。严格从左到右排列5套完整全身正面造型，对应01、02、03、04、05；五套都符合原任务剧情场景，但服装款式、主辅色、层次、面料、发型轮廓与鞋履明显不同，不只是换颜色。不要发饰，不要耳环，不要手持道具；头顶到鞋底完整可见。只允许简洁数字01–05，禁止其他文字、Logo和水印。
${common.replace("禁止人物动作、动物、", "禁止剧情动作、动物、").replace("文字、", "说明文字、")}
negative: fewer than five outfits, more than five outfits, duplicate outfit, same design, cropped shoes, hair accessory, earrings, unrelated prop, paragraph, arrow, logo, watermark`;
  }
  if (slot.assetClass === "cohesive_ensemble" || slot.assetClass === "crowd") {
    const profile = slot.assetProfile?.groupProfile as { memberCount?: number; sharedPalette?: string[] } | undefined;
    const count = profile?.memberCount ?? 4;
    return `为群像“${slot.entityName}”生成横向16:9中性摄影棚群像资产板。${styleLock}
严格出现${count}名完整全身成员，不多不少；每人脸型、五官、发型、身高和胖瘦不同，禁止复制脸、镜像脸和同体型克隆。${slot.assetClass === "cohesive_ensemble" ? `服装属于同一职业/身份体系，主色接近${profile?.sharedPalette?.join("、") || "原任务色系"}，款式允许小幅区别。` : "普通群众服装颜色与款式自然不同，不穿统一制服。"}中性摄影棚背景，无剧情动作、文字、Logo和水印。
negative: wrong count, duplicate face, duplicate hairstyle, cloned body, cropped feet, text, logo, watermark`;
  }
  if (slot.assetClass === "individual" && slot.projectAssetVariantId) {
    return `为人物“${slot.entityName}”生成竖向9:16标准人物参考图。${styleLock}
左半区只放一个头顶到鞋底完整可见的正面全身；右半区从上到下严格放同一人物的正脸、左侧脸、右侧脸特写。Image 1（若有）只锁脸、年龄感、五官比例、体型和可识别气质。四个区域必须同脸、同年龄、同发型、同妆容、同一完整服装系统；真实皮肤和面料，暖白或浅灰棚拍背景，无剧情动作、无伤口、无血液、无文字、无Logo、无水印。
negative: horizontal layout, back view, expression grid, action grid, extra person, duplicate identity, cropped head, cropped feet, missing shoes, blood, wound, text, arrow, logo, watermark`;
  }
  return `为人物“${slot.entityName}”生成一张中性摄影棚人物资产设定板，当前完整造型阶段为 ${slot.lookCode ? `${slot.lookCode} · ${slot.lookLabel ?? "完整造型"}` : "基础造型"}。${common}
${styleLock}
Image 1（若有）只锁脸、年龄感、五官比例、体型与可识别气质；同一成年人物、同一身份、同一套当前阶段完整服装、鞋履、发型与配饰；包含完整正侧背三视图、正脸近景、六种自然表情和四种无攻击性的日常动作；暖白或浅灰背景，真实人体比例，手脚完整。
negative: wrong era, wrong project style, wardrobe redesign, clothing recolor, identity mixing, blood, wound, violence, weapon action, body horror, extra person, cropped hands, cropped feet, text, logo, watermark`;
}

async function runGrsaiWithModerationRetry(
  job: CodexAssetJob,
  outputPath: string,
  onProgress: (progress: number) => void,
  onTaskId: (taskId: string | null) => void,
) {
  try {
    return await runGrsai(job, outputPath, onProgress, onTaskId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const moderationFailure = /output_moderation/i.test(message);
    const transientGenerationFailure =
      /GRS AI 生成失败：error\b|upload image failed|generate image failed|网络|ECONN|ETIMEDOUT|fetch failed/i.test(message);
    if (!moderationFailure && !transientGenerationFailure) throw error;
    const prompt = buildModerationSafeAssetPrompt(job.slot, job.prompt);
    writeFileSync(job.promptPath, prompt, "utf8");
    onTaskId(null);
    onProgress(0);
    events.publish(
      moderationFailure
        ? "storyboard.asset.moderation-retry"
        : "storyboard.asset.transient-retry",
      {
        slotId: job.slot.id,
        provider: "grsai",
        reason: message,
      },
    );
    return runGrsai(
      {
        ...job,
        prompt,
        slot: { ...job.slot, providerTaskId: null },
      },
      outputPath,
      onProgress,
      onTaskId,
    );
  }
}

export interface AssetGenerator {
  enqueue(
    projectId: string,
    episodeNumber: number,
    slotIds?: string[],
    provider?: "auto" | "codex" | "grsai",
  ): number;
  enqueueProjectAssets(
    projectId: string,
    slotIds?: string[],
    provider?: "auto" | "codex" | "grsai",
  ): number;
}

export class CodexAssetGenerator implements AssetGenerator {
  private readonly queue: CodexAssetJob[] = [];
  private running = false;

  constructor(
    private readonly database: DramaDatabase,
    private readonly controlCenter?: ControlCenter,
  ) {
    const interrupted = database.listStoryboardAssetSlots(undefined, undefined, undefined, true).filter(
      (item) =>
        item.state === "generating" ||
        (item.state === "generation_failed" &&
          item.generationError ===
            "应用在生成期间退出，请重新点击生成"),
    );
    const resumableSources: string[] = [];
    for (const slot of interrupted) {
      if (slot.inheritedFromSlotId && !slot.imagePath) continue;
      const project = database.getProject(slot.projectId);
      const outputAspectRatio = outputAspectRatioForSlot(slot);
      const recovered = project
        ? findRecoverableAssetOutput(project, slot, outputAspectRatio)
        : null;
      if (recovered) {
        database.updateStoryboardAssetSlot(slot.id, {
          state: "generated",
          imagePath: recovered,
          generationError: null,
          generationProgress: 100,
          inheritedFromSlotId: null,
        });
        database.propagateStoryboardAssetToLaterEpisodes(slot.id);
      } else if (
        project &&
        slot.generationPromptPath &&
        existsSync(slot.generationPromptPath)
      ) {
        const prompt = readFileSync(slot.generationPromptPath, "utf8");
        const references = assetContinuityReferences(
          slot,
          database.listStoryboardAssetSlots(slot.projectId),
        ).filter((candidate) => Boolean(candidate.imagePath));
        database.updateStoryboardAssetSlot(slot.id, {
          state: "generating",
          generationError: null,
        });
        this.queue.push({
          project,
          slot: database.getStoryboardAssetSlot(slot.id)!,
          prompt,
          promptPath: slot.generationPromptPath,
          referenceScenes: references.map((candidate) => ({
            entityName: candidate.entityName,
            path: candidate.imagePath!,
          })),
          provider: slot.generationProvider ?? "codex",
          outputAspectRatio,
        });
        resumableSources.push(slot.id);
        events.publish("storyboard.asset.resumed", {
          slotId: slot.id,
          provider: slot.generationProvider ?? "codex",
          providerTaskId: slot.providerTaskId,
        });
      } else if (slot.state === "generating") {
        database.updateStoryboardAssetSlot(slot.id, {
          state: "generation_failed",
          generationError: "应用在生成期间退出，请重新点击生成",
          generationProgress: 0,
        });
      }
    }
    for (const slotId of resumableSources) {
      database.reserveStoryboardAssetForLaterEpisodes(slotId);
    }
    if (this.queue.length) queueMicrotask(() => void this.drain());
  }

  private progressSubjectId(slot: StoryboardAssetSlot) {
    return `project-asset:${slot.projectAssetVariantId ?? slot.boundProjectAssetVariantId ?? slot.id}`;
  }

  private recordAssetProgress(
    slot: StoryboardAssetSlot,
    kind: "started" | "heartbeat" | "completed" | "blocked" | "failed",
    message: string,
    notifyLark = kind !== "heartbeat",
    metadata: Record<string, unknown> = {},
  ) {
    return this.controlCenter?.addProgress({
      subjectType: "agent",
      subjectId: this.progressSubjectId(slot),
      kind,
      current: Number(slot.generationProgress ?? 0),
      total: 100,
      message,
      hostId: this.database.setting("controlHostId", "home"),
      notifyLark,
      metadata: {
        projectId: slot.projectId,
        episodeNumber: slot.episodeNumber,
        slotId: slot.id,
        assetId: slot.projectAssetVariantId ? `dramaflow:${slot.projectAssetVariantId}` : null,
        entityName: slot.entityName,
        provider: slot.generationProvider,
        ...metadata,
      },
    });
  }

  private recordAssetFailure(slot: StoryboardAssetSlot, message: string) {
    if (!this.controlCenter) return null;
    const current = this.database.getStoryboardAssetSlot(slot.id) ?? slot;
    const assetId = current.projectAssetVariantId
      ? `dramaflow:${current.projectAssetVariantId}`
      : current.boundProjectAssetVariantId
        ? `dramaflow:${current.boundProjectAssetVariantId}`
        : "";
    const errorCode = /超时|timeout|reconnect|websocket|transport|network|连接|断线/i.test(message)
      ? "ASSET_GENERATION_NETWORK_TIMEOUT"
      : /审核|moderation|违禁|敏感|rejected/i.test(message)
        ? "ASSET_PROMPT_OR_CONTENT_REJECTED"
        : /等待|缺少|母版|参考图|文件/i.test(message)
          ? "ASSET_DEPENDENCY_BLOCKED"
          : "ASSET_GENERATION_FAILED";
    const incident = this.controlCenter.recordIncident({
      idempotencyKey: `asset-slot:${current.id}:${current.updatedAt}`,
      projectId: current.projectId,
      taskId: null,
      platform: null,
      stage: "project_asset_generation",
      errorCode,
      message,
      category: classifyIncident(errorCode, message),
      evidence: {
        assetId,
        slotId: current.id,
        entityName: current.entityName,
        episodeNumber: current.episodeNumber,
        provider: current.generationProvider,
        providerTaskId: current.providerTaskId,
        promptPath: current.generationPromptPath,
        imagePath: current.imagePath,
      },
    });
    this.recordAssetProgress(
      current,
      incident.quarantined ? "blocked" : "failed",
      incident.quarantined
        ? `同类资产故障已重复 ${incident.occurrenceCount} 次，项目资产队列已暂停并进入Codex诊断`
        : `资产生成失败：${message}`,
      true,
      { incidentId: incident.id, fingerprint: incident.fingerprint },
    );
    if (incident.quarantined) {
      const paused = this.queue.filter((queued) => queued.slot.projectId === current.projectId);
      for (const queued of paused) {
        const queuedSlot = this.database.getStoryboardAssetSlot(queued.slot.id);
        if (!queuedSlot || queuedSlot.state !== "generating") continue;
        this.database.updateStoryboardAssetSlot(queuedSlot.id, {
          state: "needs_generation",
          generationError: `同类故障已隔离（${incident.fingerprint.slice(0, 12)}），等待Codex诊断或人工批准后恢复`,
          generationProgress: 0,
        });
      }
      for (let index = this.queue.length - 1; index >= 0; index -= 1) {
        if (this.queue[index].slot.projectId === current.projectId) this.queue.splice(index, 1);
      }
      events.publish("storyboard.asset.queue-blocked", {
        projectId: current.projectId,
        incidentId: incident.id,
        fingerprint: incident.fingerprint,
        pausedCount: paused.length,
      });
    }
    return incident;
  }

  private projectAssetReferences(
    slot: StoryboardAssetSlot,
    projectSlots: StoryboardAssetSlot[],
  ) {
    const references: AssetReference[] = [];
    const add = (entityName: string, path: string | null | undefined) => {
      if (!path || !existsSync(path) || references.some((item) => item.path === path)) return;
      references.push({ entityName, path });
    };
    if (slot.projectAssetVariantId) {
      const variants = this.database.listProjectAssetVariants(slot.projectId);
      const variant = variants.find((candidate) => candidate.id === slot.projectAssetVariantId);
      const agePrefix = /^(A(?:18|28))-/.exec(variant?.variantCode ?? "")?.[1];
      const uploadedReference = variant?.referencePath ?? variants.find((candidate) =>
        candidate.assetId === variant?.assetId &&
        Boolean(agePrefix && candidate.variantCode.startsWith(`${agePrefix}-`)) &&
        Boolean(candidate.referencePath)
      )?.referencePath;
      add(`${slot.entityName}身份参考`, uploadedReference);
      if (variant?.variantType === "look") {
        const identity = matchingProjectAssetIdentity(variant, variants);
        add(`${slot.entityName}身份母版`, identity?.imagePath);
      }
      const selectedBoardId = typeof slot.assetProfile?.selectedCostumeBoardId === "string"
        ? slot.assetProfile.selectedCostumeBoardId
        : null;
      const board = selectedBoardId
        ? this.database.getCharacterCostumeBoard(selectedBoardId)
        : null;
      add(`${slot.entityName}服装五选一`, board?.imagePath);
    } else if (slot.costumeBoardId) {
      const identityReference = typeof slot.assetProfile?.identityReferencePath === "string"
        ? slot.assetProfile.identityReferencePath
        : null;
      add(`${slot.entityName}身份与体型参考`, identityReference);
    }
    for (const candidate of assetContinuityReferences(slot, projectSlots)) {
      add(candidate.entityName, candidate.imagePath);
    }
    return references;
  }

  enqueue(
    projectId: string,
    episodeNumber: number,
    slotIds?: string[],
    provider: "auto" | "codex" | "grsai" = "auto",
    preproduction = false,
  ) {
    const project = this.database.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const targetScopeId = slotIds?.length
      ? this.database.getStoryboardAssetSlot(slotIds[0]!)?.scopeId
      : undefined;
    if (!preproduction) {
      this.database.assertStoryboardLineageCurrent(projectId, episodeNumber, targetScopeId);
      this.database.autoInheritStoryboardAssets(projectId, episodeNumber, targetScopeId);
    }
    const shots = this.database.listStoryboardShots(
      projectId,
      episodeNumber,
      targetScopeId,
    );
    const episodeSlots = this.database.listStoryboardAssetSlots(
      projectId,
      episodeNumber,
      targetScopeId,
    );
    const requestedSlotIds =
      slotIds?.length && !preproduction
        ? withSceneReverseCounterparts(slotIds, episodeSlots)
        : slotIds;
    const formalProjectSlots = this.database.listStoryboardAssetSlots(projectId);
    const episodeSlotIds = new Set(episodeSlots.map((slot) => slot.id));
    const projectSlots = [
      ...episodeSlots,
      ...formalProjectSlots.filter((slot) => !episodeSlotIds.has(slot.id)),
    ];
    const selected = episodeSlots.filter(
      (slot) =>
        ["needs_generation", "generation_failed"].includes(slot.state) &&
        (preproduction ? Boolean(slot.projectAssetVariantId || slot.costumeBoardId) : !slot.projectAssetVariantId && !slot.costumeBoardId) &&
        (!requestedSlotIds?.length || requestedSlotIds.includes(slot.id)),
    ).sort((left, right) => {
      const priority = (slot: StoryboardAssetSlot) => {
        if (slot.costumeBoardId) return 5;
        const type = slot.projectAssetVariantId
          ? this.database.getProjectAssetVariant(slot.projectAssetVariantId)?.variantType
          : null;
        if (type === "identity") return 0;
        if (type === "base") return 1;
        if (type === "look") return 2;
        if (type === "state" || type === "view" || type === "lighting") return 3;
        if (slot.kind === "scene" && sceneViewRole(slot.entityName) === "reverse") return 4;
        return 2;
      };
      return priority(left) - priority(right) || left.entityName.localeCompare(right.entityName);
    });
    const selectedIds = new Set(selected.map((slot) => slot.id));
    for (const slot of selected) {
      if (slot.kind !== "scene" || sceneViewRole(slot.entityName) !== "reverse") {
        continue;
      }
      const front = sceneFrontCounterpart(slot, episodeSlots);
      const frontReady = Boolean(
        front?.imagePath &&
        ["uploaded", "inherited", "generated"].includes(front.state),
      );
      if (!front || (!frontReady && !selectedIds.has(front.id))) {
        throw new Error(
          `反面场景“${slot.entityName}”必须先完成本集同名正面场景图；未找到可用正面图，已阻止提交`,
        );
      }
    }
    for (const slot of selected) {
      const promptDirectory = join(
        storyboardScopeDirectory(project, episodeNumber, slot),
        "assets",
        "_prompts",
      );
      mkdirSync(promptDirectory, { recursive: true });
      const promptPath = join(
        promptDirectory,
        `${slot.kind}_${safeName(
          slot.lookCode
            ? `${slot.entityName}_${slot.lookCode}_${slot.lookLabel ?? "造型"}`
            : slot.entityName,
        )}_${Date.now()}_${randomUUID().slice(0, 8)}.prompt.md`,
      );
      const prompt = buildAssetGenerationPrompt(
        slot,
        shots,
        projectSlots,
        project,
      );
      writeFileSync(promptPath, prompt, "utf8");
      const referenceScenes = this.projectAssetReferences(slot, projectSlots);
      const startedSlot = this.database.updateStoryboardAssetSlot(slot.id, {
        state: "generating",
        generationPromptPath: promptPath,
        generationError: null,
        generationProvider:
          provider === "grsai"
            ? "grsai"
            : "codex",
        generationProgress: 0,
        inheritedFromSlotId: null,
      }) ?? this.database.getStoryboardAssetSlot(slot.id) ?? slot;
      this.recordAssetProgress(
        startedSlot,
        "started",
        `资产已开工：${startedSlot.entityName}（${startedSlot.generationProvider ?? "auto"}）`,
      );
      this.queue.push({
        project,
        slot: this.database.getStoryboardAssetSlot(slot.id)!,
        prompt,
        promptPath,
        referenceScenes,
        provider,
        outputAspectRatio: outputAspectRatioForSlot(slot),
      });
      this.database.reserveStoryboardAssetForLaterEpisodes(slot.id);
    }
    if (selected.length) void this.drain();
    return selected.length;
  }

  enqueueProjectAssets(
    projectId: string,
    slotIds?: string[],
    provider: "auto" | "codex" | "grsai" = "auto",
  ) {
    const projectSlots = this.database.listStoryboardAssetSlots(projectId);
    const variants = this.database.listProjectAssetVariants(projectId);
    const activeVariantIds = new Set(
      variants.filter((variant) => variant.status !== "archived").map((variant) => variant.id),
    );
    const requested = projectSlots.filter(
      (slot) =>
        (Boolean(slot.projectAssetVariantId && activeVariantIds.has(slot.projectAssetVariantId)) || slot.costumeBoardId) &&
        (!slotIds?.length || slotIds.includes(slot.id)),
    );
    const requestedVariants = requested.flatMap((slot) => {
      const variant = slot.projectAssetVariantId
        ? variants.find((candidate) => candidate.id === slot.projectAssetVariantId)
        : null;
      return variant ? [variant] : [];
    });
    const expandedVariantIds = new Set(
      expandProjectAssetVariantDependencies(requestedVariants, variants).map((variant) => variant.id),
    );
    const requestedCostumeBoardIds = new Set(
      requested.flatMap((slot) => slot.costumeBoardId ? [slot.id] : []),
    );
    const selected = projectSlots
      .filter((slot) =>
        Boolean(slot.projectAssetVariantId && expandedVariantIds.has(slot.projectAssetVariantId)) ||
        requestedCostumeBoardIds.has(slot.id),
      )
      .sort((left, right) => {
        const rank = (slot: StoryboardAssetSlot) => {
          const variant = slot.projectAssetVariantId
            ? variants.find((candidate) => candidate.id === slot.projectAssetVariantId)
            : null;
          return variant?.variantType === "identity" ? 0 : variant?.variantType === "look" ? 1 : 2;
        };
        return rank(left) - rank(right) || left.episodeNumber - right.episodeNumber;
      });
    const byEpisode = new Map<number, string[]>();
    for (const slot of selected) {
      byEpisode.set(slot.episodeNumber, [...(byEpisode.get(slot.episodeNumber) ?? []), slot.id]);
    }
    let count = 0;
    for (const [episodeNumber, ids] of byEpisode) {
      count += this.enqueue(projectId, episodeNumber, ids, provider, true);
    }
    return count;
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift()!;
        const currentSlot = this.database.getStoryboardAssetSlot(job.slot.id);
        if (!currentSlot || currentSlot.state !== "generating") continue;
        job.slot = currentSlot;
        const jobIsCurrent = () => {
          const latest = this.database.getStoryboardAssetSlot(job.slot.id);
          return latest?.state === "generating" && latest.generationPromptPath === job.promptPath;
        };
        const updateCurrentJob = (values: Parameters<DramaDatabase["updateStoryboardAssetSlot"]>[1]) =>
          jobIsCurrent() ? this.database.updateStoryboardAssetSlot(job.slot.id, values) : null;
        if (
          job.slot.kind === "scene" &&
          sceneViewRole(job.slot.entityName) === "reverse"
        ) {
          const front = sceneFrontCounterpart(
            job.slot,
            this.database.listStoryboardAssetSlots(
              job.slot.projectId,
              job.slot.episodeNumber,
              job.slot.scopeId,
            ),
          );
          if (
            !front?.imagePath ||
            !["uploaded", "inherited", "generated"].includes(front.state)
          ) {
            const message = `反面场景“${job.slot.entityName}”缺少已完成的正面母版，已停止生成；请先完成正面图`;
            this.database.updateStoryboardAssetSlot(job.slot.id, {
              state: "generation_failed",
              generationError: message,
              generationProgress: 0,
            });
            events.publish("storyboard.asset.failed", {
              slotId: job.slot.id,
              error: message,
            });
            this.recordAssetFailure(job.slot, message);
            continue;
          }
        }
        if (["scene", "prop"].includes(job.slot.kind) || job.slot.projectAssetVariantId) {
          const latestSlot =
            this.database.getStoryboardAssetSlot(job.slot.id) ?? job.slot;
          job.referenceScenes = this.projectAssetReferences(
            latestSlot,
            this.database.listStoryboardAssetSlots(latestSlot.projectId),
          );
          const variant = latestSlot.projectAssetVariantId
            ? this.database.getProjectAssetVariant(latestSlot.projectAssetVariantId)
            : null;
          if (variant?.variantType === "look") {
            const identity = matchingProjectAssetIdentity(
              variant,
              this.database.listProjectAssetVariants(latestSlot.projectId),
            );
            if (!identity?.imagePath || !existsSync(identity.imagePath)) {
              const message = `“${latestSlot.entityName}”的服装造型等待身份母版生成完成，请稍后重试`;
              this.database.updateStoryboardAssetSlot(latestSlot.id, {
                state: "generation_failed",
                generationError: message,
                generationProgress: 0,
              });
              events.publish("storyboard.asset.failed", { slotId: latestSlot.id, error: message });
              this.recordAssetFailure(latestSlot, message);
              continue;
            }
          }
        }
        const outputPath = nextOutputPath(job.project, job.slot);
        const episode = `EP${String(job.slot.episodeNumber).padStart(3, "0")}`;
        const logDirectory = join(
          job.project.rootPath,
          episode,
          "logs",
          "codex-assets",
        );
        mkdirSync(logDirectory, { recursive: true });
        const logPath = join(
          logDirectory,
          `${safeName(job.slot.entityName)}_${Date.now()}.log`,
        );
        events.publish("storyboard.asset.generating", {
          slotId: job.slot.id,
        });
        const heartbeat = setInterval(() => {
          const current = this.database.getStoryboardAssetSlot(job.slot.id);
          if (!current || current.state !== "generating") return;
          this.recordAssetProgress(
            current,
            "heartbeat",
            `资产生成中：${current.entityName}，进度 ${current.generationProgress}%`,
            false,
          );
        }, 60_000);
        try {
          let provider: "codex" | "grsai" =
            job.provider === "grsai"
              ? "grsai"
              : "codex";
          if (job.provider === "grsai") {
            await runGrsaiWithModerationRetry(
              job,
              outputPath,
              (progress) => {
                updateCurrentJob({
                  generationProvider: "grsai",
                  generationProgress: progress,
                });
              },
              (taskId) => {
                updateCurrentJob({
                  providerTaskId: taskId,
                });
              },
            );
          } else {
            try {
              await runCodex(job, outputPath, logPath);
            } catch (codexError) {
              if (!jobIsCurrent()) throw codexError;
              if (
                job.provider !== "auto" ||
                !readGrsaiApiKey()
              ) {
                throw codexError;
              }
              provider = "grsai";
              updateCurrentJob({
                generationProvider: "grsai",
                generationProgress: 0,
              });
              events.publish("storyboard.asset.fallback", {
                slotId: job.slot.id,
                from: "codex",
                to: "grsai",
                reason:
                  codexError instanceof Error
                    ? codexError.message
                    : "Codex 生成失败",
              });
              await runGrsaiWithModerationRetry(
                job,
                outputPath,
                (progress) => {
                  updateCurrentJob({
                    generationProvider: "grsai",
                    generationProgress: progress,
                  });
                },
                (taskId) => {
                  updateCurrentJob({
                    providerTaskId: taskId,
                  });
                },
              );
            }
          }
          if (!jobIsCurrent()) continue;
          validatePngAspectRatio(outputPath, job.outputAspectRatio);
          if (job.slot.kind === "character") {
            const validationLogPath = join(
              logDirectory,
              `${safeName(
                `${job.slot.entityName}_${job.slot.lookCode ?? "L001"}`,
              )}_${Date.now()}.validation.log`,
            );
            await runCharacterLookValidation(
              job,
              outputPath,
              validationLogPath,
            );
            if (!jobIsCurrent()) continue;
          }
          updateCurrentJob({
            state: "generated",
            imagePath: outputPath,
            generationError: null,
            generationProvider: provider,
            providerTaskId:
              provider === "grsai"
                ? this.database.getStoryboardAssetSlot(job.slot.id)
                    ?.providerTaskId ?? null
                : null,
            generationProgress: 100,
            inheritedFromSlotId: null,
          });
          const propagated =
            this.database.propagateStoryboardAssetToLaterEpisodes(
              job.slot.id,
            );
          events.publish("storyboard.asset.generated", {
            slotId: job.slot.id,
            path: outputPath,
            provider,
            propagatedCount: propagated.length,
          });
          const completedSlot = this.database.getStoryboardAssetSlot(job.slot.id) ?? job.slot;
          this.recordAssetProgress(
            completedSlot,
            "completed",
            `资产已完成：${completedSlot.entityName}`,
            true,
            { outputPath, propagatedCount: propagated.length },
          );
        } catch (error) {
          if (!jobIsCurrent()) continue;
          const message =
            error instanceof Error ? error.message : "Codex 生成失败";
          if (
            error instanceof CharacterLookValidationError &&
            (job.validationAttempt ?? 0) < 1
          ) {
            updateCurrentJob({
              state: "generating",
              generationError: `人物身份/服装验收未通过，正在自动重试：${message}`.slice(0, 1000),
              generationProgress: 0,
              providerTaskId: null,
            });
            const refreshed = this.database.getStoryboardAssetSlot(job.slot.id);
            if (refreshed) {
              this.queue.push({
                ...job,
                slot: refreshed,
                validationAttempt: (job.validationAttempt ?? 0) + 1,
              });
              events.publish("storyboard.asset.validation-retry", {
                slotId: job.slot.id,
                attempt: (job.validationAttempt ?? 0) + 1,
                reason: message,
              });
              continue;
            }
          }
          if (
            job.slot.kind === "prop" &&
            /output_moderation|GRS AI 生成失败：error\b|upload image failed|generate image failed/i.test(message) &&
            /肉|血|骨|尸|内脏/.test(job.slot.entityName)
          ) {
            this.database.updateStoryboardAssetSlot(job.slot.id, {
              state: "ignored",
              imagePath: null,
              generationError: null,
              generationProvider: null,
              providerTaskId: null,
              generationProgress: 0,
            });
            events.publish("storyboard.asset.updated", {
              slotId: job.slot.id,
              state: "ignored",
              reason: "GRS AI 两次内容审核未通过，已自动改为无参考图道具",
            });
            continue;
          }
          this.database.updateStoryboardAssetSlot(job.slot.id, {
            state: "generation_failed",
            generationError: message.slice(0, 1000),
          });
          this.recordAssetFailure(job.slot, message);
          events.publish("storyboard.asset.failed", {
            slotId: job.slot.id,
            error: message,
          });
        } finally {
          clearInterval(heartbeat);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
