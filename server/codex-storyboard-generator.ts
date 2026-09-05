import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  Project,
  StoryboardAssetSlot,
  StoryboardShot,
} from "../shared/types.js";
import { DramaDatabase } from "./database.js";
import { events } from "./events.js";
import {
  buildStoryboardContinuityContext,
  orderStoryboardReferencesForShot,
  selectStoryboardReferences,
  storyboardReferenceSpec,
  type StoryboardContinuityContext,
  writeStoryboardGenerationQueue,
  writeStoryboardPrompt,
  storyboardScopeDirectory,
} from "./storyboards.js";

interface StoryboardJob {
  shot: StoryboardShot;
  references: StoryboardAssetSlot[];
  omittedPropReferences: StoryboardAssetSlot[];
  continuity: StoryboardContinuityContext;
  promptPath: string;
  outputPath: string;
}

function ensembleReferenceSlot(
  template: StoryboardAssetSlot,
  id: string,
  entityName: string,
  kind: "character" | "scene",
  imagePath: string,
  imageChecksum: string,
): StoryboardAssetSlot {
  return {
    ...template,
    id,
    entityName,
    kind,
    state: "generated",
    imagePath,
    imageChecksum,
    generationPromptPath: null,
    generationError: null,
    generationProvider: "codex",
    providerTaskId: null,
    generationProgress: 100,
    inheritedFromSlotId: null,
    inheritedFromEpisode: null,
    projectAssetVariantId: null,
    boundProjectAssetVariantId: null,
    assetClass: kind === "scene" ? "scene" : "cohesive_ensemble",
  };
}

export function nextStoryboardOutputPath(
  project: Project,
  shot: StoryboardShot,
  sceneIndex?: number,
) {
  const episode = `EP${String(shot.episodeNumber).padStart(3, "0")}`;
  const shotName = `SH${String(shot.shotNumber).padStart(3, "0")}`;
  const directory = join(storyboardScopeDirectory(project, shot.episodeNumber, shot), "storyboards");
  mkdirSync(directory, { recursive: true });
  const spec = storyboardReferenceSpec(shot);
  const sceneSuffix = sceneIndex == null
    ? ""
    : `_SC${String(sceneIndex + 1).padStart(2, "0")}`;
  for (let version = 1; version <= 999; version += 1) {
    const candidate = join(
      directory,
      `${episode}_${shotName}_${spec.fileSuffix}${sceneSuffix}_v${String(version).padStart(2, "0")}.png`,
    );
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error(`${episode} ${shotName} 的故事板版本号已用完`);
}

export function inspectStoryboardPng(
  path: string,
  shot?: Pick<StoryboardShot, "breakdownMode" | "sourceText" | "referenceKind">,
) {
  const spec = shot
    ? storyboardReferenceSpec(shot)
    : {
        shortLabel: "八宫格",
        aspectRatio: "9:8",
        width: 1440,
        height: 1280,
      };
  if (!existsSync(path)) throw new Error(`Codex 未保存${spec.shortLabel}图片`);
  const size = statSync(path).size;
  if (size < 50 * 1024) {
    throw new Error(`${spec.shortLabel}图片过小，可能不是有效生成结果`);
  }
  const header = readFileSync(path).subarray(0, 24);
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  if (!header.subarray(0, 8).equals(signature)) {
    throw new Error("Codex 输出不是有效 PNG");
  }
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  if (
    !width ||
    !height ||
    Math.abs(width / height - spec.width / spec.height) > 0.02
  ) {
    throw new Error(
      `${spec.shortLabel}不是 ${spec.aspectRatio}（实际 ${width}×${height}），已阻止交付`,
    );
  }
  return { width, height, size };
}

function buildWorkerPrompt(
  project: Project,
  episodeNumber: number,
  queuePath: string,
) {
  const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
  return `请完成“${project.name}”${episode} 的 shot 视觉参考图生成。队列会明确指定八宫格、角色站位图、白膜故事板或线稿故事板；不得自行替用户改选类型。

这是片场引擎交给正常桌面 Codex 任务的生成队列。不要启动 codex exec，不要调用外部 OpenAI API，不要创建子代理；必须在当前任务中直接使用内置 image_gen 图片生成能力。

队列文件：
${queuePath}

执行要求：
1. 完整读取队列 JSON；遇到 referenceKind=eight_panel 时完整读取 make-8panel-storyboards 技能；遇到 white_model 时完整读取 make-white-model-storyboards 技能；遇到 line_art 时完整读取 make-line-art-storyboards 技能；遇到 character_staging 时严格执行 promptPath 中的角色站位图协议。按 jobs 顺序逐条处理，一次只生成一个 shot，完成并回填后再继续下一条。
2. 每个 job 读取 promptPath，并把 referenceImages 中的本地图片按 entityName/kind 顺序绑定为 image_gen 的 referenced_image_paths。
3. 只有八宫格 job 可以在 job.continuity.previousStoryboardPath 存在时把它作为最后一张连场参考图并读取第8格末态。角色站位图、白膜故事板和线稿故事板只使用当前job.referenceImages与当前promptPath；前后连续性只读取文字账本，禁止照抄其他shot的动作和队形。
4. 同一场景的 jobs 必须严格按 shot 顺序生成并保持真实场景坐标、人物方向、持物、服装、伤情、场景状态和光线连续；只有原文明确发生的动作才能改变状态。
5. 八宫格按连续剧情设计8个关键画格；角色站位图只做一张真人实拍电影剧照风格的16:9单幅图；白膜故事板做4×2八格灰白预演；线稿故事板做3×3九格黑白铅笔分镜。逐人核对动作姿态、重心、身体朝向、目光目标、持物/接触和脚下支撑。任何画内文字都必须是简体中文；角色站位图保持无字，白膜与线稿只允许 promptPath 规定的中文格头和字段，禁止英文、拼音、字母、乱码、Logo和水印。
6. 参考图与连场图合计不得超过 5 张；人物和场景资产优先，只省略队列中已明确标记放不下的道具。
7. 每个 shot 只生成一张图，并严格服从 job.referenceSpec 的尺寸和 promptPath 的版式；人物和场景必须与参考图一致。
8. 每个 job 开始前执行：
   curl -sS -X PATCH http://127.0.0.1:4317/api/storyboard-shots/<shotId>/generation -H 'Content-Type: application/json' --data '{"status":"generating"}'
9. 图片生成后必须用视觉工具检查对应版式、人物身份与唯一数量、场景、剧情时点、动作姿态、朝向、目光、持物和物理接触；白膜另查尺度/遮挡/穿模，线稿另查九格节拍/箭头语义/中文标注。发现角色复制、站桩、目光错误、身体嵌墙、箭头冲突、英文或乱码时必须重做。若尺寸比例不符，用本机 ffmpeg 按 job.referenceSpec.width × job.referenceSpec.height 只做等比缩放＋白色补边，禁止拉伸，再保存到 job.expectedOutput。
10. 保存成功后执行：
   curl -sS -X PATCH http://127.0.0.1:4317/api/storyboard-shots/<shotId>/generation -H 'Content-Type: application/json' --data '{"status":"generated","outputPath":"<expectedOutput>"}'
11. 某个 shot 失败时执行下面命令回填简短原因，然后继续下一条，不能让单张失败卡住整集：
   curl -sS -X PATCH http://127.0.0.1:4317/api/storyboard-shots/<shotId>/generation -H 'Content-Type: application/json' --data '{"status":"failed","error":"<失败原因>"}'
12. 不要覆盖既有版本，不要修改资产原图。全部结束后汇总成功、失败和输出路径。

现在直接开始执行，不要先复述方案，也不要向用户索要队列中已经存在的信息。`;
}

function writeWorkerPrompt(
  project: Project,
  episodeNumber: number,
  queuePath: string,
) {
  const episode = `EP${String(episodeNumber).padStart(3, "0")}`;
  const path = join(dirname(queuePath), `${episode}_codex_worker.prompt.md`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    buildWorkerPrompt(project, episodeNumber, queuePath),
    "utf8",
  );
  return path;
}

export interface StoryboardEnqueueResult {
  count: number;
  threadId: null;
  threadUrl: string;
  workerPromptPath: string;
}

export interface StoryboardGenerator {
  enqueue(
    projectId: string,
    episodeNumber: number,
    shotIds?: string[],
  ): Promise<StoryboardEnqueueResult>;
  close(): void;
}

export class CodexStoryboardGenerator implements StoryboardGenerator {
  constructor(private readonly database: DramaDatabase) {
    for (const shot of database
      .listStoryboardShots(undefined, undefined, undefined, true)
      .filter((item) =>
        ["ready", "prompt_ready", "generated", "skipped"].includes(
          item.status,
        ),
      )) {
      if (
        shot.generationError &&
        (!shot.generationProvider ||
          shot.generationProvider === "codex")
      ) {
        database.updateStoryboardShot(shot.id, { generationError: null });
      }
    }
    for (const shot of database
      .listStoryboardShots(undefined, undefined, undefined, true)
      .filter((item) =>
        ["queued", "generating", "validating"].includes(item.status) &&
        item.generationProvider !== "grsai",
      )) {
      database.updateStoryboardShot(shot.id, {
        status: "failed",
        generationError:
          "上次八宫格任务没有完成，已自动释放；可以仅重试此项、上传现成八宫格或跳过",
        generationFinishedAt: new Date().toISOString(),
        generationProgress: 0,
      });
    }
  }

  async enqueue(
    projectId: string,
    episodeNumber: number,
    shotIds?: string[],
  ) {
    const project = this.database.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const targetScopeId = shotIds?.length
      ? this.database.getStoryboardShot(shotIds[0]!)?.scopeId
      : undefined;
    this.database.assertStoryboardLineageCurrent(projectId, episodeNumber, targetScopeId);
    const episodeShots = this.database
      .listStoryboardShots(projectId, episodeNumber, targetScopeId)
      .sort((left, right) => left.shotNumber - right.shotNumber);
    const selected = episodeShots
      .filter(
        (shot) =>
          ["prompt_ready", "failed", "queued"].includes(shot.status) &&
          (!shotIds?.length || shotIds.includes(shot.id)),
      );
    if (!selected.length) {
      throw new Error("本集没有需要生成或重试的八宫格");
    }

    const ensembleUnits = this.database.listEnsembleBlockingUnits(
      projectId,
      episodeNumber,
      targetScopeId,
    );
    for (const shot of selected.filter((item) => item.referenceKind === "line_art")) {
      const requiredUnits = ensembleUnits.filter((unit) => unit.shotId === shot.id);
      const pending = requiredUnits.filter((unit) => {
        const selectedPackage = unit.packages.find((item) => item.id === unit.selectedPackageId);
        return unit.status !== "approved" || selectedPackage?.status !== "ready";
      });
      if (pending.length) {
        throw new Error(
          `SH${String(shot.shotNumber).padStart(3, "0")} 必须先完成并确认群像站位参考图，再生成线稿故事板：${pending.map((unit) => unit.sceneName).join("、")}`,
        );
      }
    }

    const jobs: StoryboardJob[] = [];
    const sceneNamesByShot = new Map(
      episodeShots.map((episodeShot) => [
        episodeShot.id,
        this.database
          .storyboardSlotsForShot(episodeShot.id)
          .filter((slot) => slot.kind === "scene")
          .map((slot) => slot.entityName),
      ]),
    );
    const outputPathsByShot = new Map(
      episodeShots
        .filter((episodeShot) => Boolean(episodeShot.outputPath))
        .map((episodeShot) => [
          episodeShot.id,
          episodeShot.outputPath!,
        ]),
    );
    for (const shot of selected) {
      const continuity = buildStoryboardContinuityContext(
        shot,
        episodeShots,
        sceneNamesByShot,
        outputPathsByShot,
      );
      let allReferences = orderStoryboardReferencesForShot(
        shot,
        this.database
          .storyboardSlotsForShot(shot.id)
          .filter(
            (slot) => slot.state !== "ignored" && Boolean(slot.imagePath),
          ),
      );
      const shotEnsembleUnits = shot.referenceKind === "line_art"
        ? ensembleUnits.filter((unit) => unit.shotId === shot.id)
        : [];
      if (shotEnsembleUnits.length) {
        const template = allReferences[0];
        if (!template) throw new Error(`SH${String(shot.shotNumber).padStart(3, "0")} 缺少可建立群像参考绑定的场景资产`);
        const ensembleReferences: StoryboardAssetSlot[] = [];
        const firstPackage = shotEnsembleUnits[0].packages.find((item) => item.id === shotEnsembleUnits[0].selectedPackageId)!;
        const indexArtifact = firstPackage.artifacts.find((item) => item.role === "character_index");
        if (!indexArtifact) throw new Error(`SH${String(shot.shotNumber).padStart(3, "0")} 群像角色索引缺失`);
        ensembleReferences.push(ensembleReferenceSlot(
          template,
          `ensemble:${shot.id}:character-index`,
          `群像角色身份索引（${shotEnsembleUnits[0].characterNames.map((name) => `${shotEnsembleUnits[0].characterCodes[name]}${name}`).join("、")}）`,
          "character",
          indexArtifact.path,
          indexArtifact.checksum,
        ));
        for (const unit of shotEnsembleUnits) {
          const selectedPackage = unit.packages.find((item) => item.id === unit.selectedPackageId)!;
          const annotated = selectedPackage.artifacts.find((item) => item.role === "annotated_topdown");
          const cinematic = selectedPackage.artifacts.find((item) => item.role === "cinematic_still");
          if (!annotated || !cinematic) throw new Error(`SH${String(shot.shotNumber).padStart(3, "0")} ${unit.sceneName}群像双图不完整`);
          ensembleReferences.push(
            ensembleReferenceSlot(template, `ensemble:${unit.id}:annotated`, `角色群像站位参考图·${unit.sceneName}·俯视标注`, "scene", annotated.path, annotated.checksum),
            ensembleReferenceSlot(template, `ensemble:${unit.id}:cinematic`, `角色群像站位参考图·${unit.sceneName}·无字电影全景`, "scene", cinematic.path, cinematic.checksum),
          );
        }
        if (shotEnsembleUnits.length === 1) {
          const exactScene = allReferences.find((reference) => reference.kind === "scene" && reference.entityName === shotEnsembleUnits[0].sceneName)
            ?? allReferences.find((reference) => reference.kind === "scene");
          if (exactScene) ensembleReferences.push(exactScene);
        }
        allReferences = [
          ...ensembleReferences,
          ...allReferences.filter((reference) => reference.kind === "prop"),
        ];
      }
      const selection = selectStoryboardReferences(
        allReferences,
        5,
        continuity.previousStoryboardPath ? 1 : 0,
      );
      if (selection.requiredOverflow) {
        this.database.updateStoryboardShot(shot.id, {
          status: "failed",
          generationError: "人物＋场景参考图本身超过 5 张，无法完整传入",
          generationFinishedAt: new Date().toISOString(),
        });
        continue;
      }
      const effectiveContinuity =
        continuity.previousStoryboardPath &&
        !selection.reservedSlotsGranted
          ? { ...continuity, previousStoryboardPath: null }
          : continuity;
      const promptPath = writeStoryboardPrompt(
        project,
        shot.compiledPromptText ? { ...shot, sourceText: shot.compiledPromptText } : shot,
        selection.references,
        selection.omittedPropReferences,
        effectiveContinuity,
      );
      const outputPath = nextStoryboardOutputPath(project, shot);
      jobs.push({
        shot,
        references: selection.references,
        omittedPropReferences: selection.omittedPropReferences,
        continuity: effectiveContinuity,
        promptPath,
        outputPath,
      });
      outputPathsByShot.set(shot.id, outputPath);
    }
    if (!jobs.length) throw new Error("所有 shot 都因参考图超限被阻止");

    const queuePath = writeStoryboardGenerationQueue(
      project,
      episodeNumber,
      jobs.map((job) => ({
        shot: job.shot,
        promptPath: job.promptPath,
        references: job.references,
        omittedPropReferences: job.omittedPropReferences,
        continuity: job.continuity,
        expectedOutput: job.outputPath,
      })),
    );
    const workerPromptPath = writeWorkerPrompt(
      project,
      episodeNumber,
      queuePath,
    );
    for (const job of jobs) {
      this.database.updateStoryboardShot(job.shot.id, {
        status: "queued",
        promptPath: job.promptPath,
        generationError: null,
        generationLogPath: workerPromptPath,
        generationStartedAt: null,
        generationFinishedAt: null,
        generationProvider: "codex",
        providerTaskId: null,
        generationProgress: 0,
        codexThreadId: null,
        codexTurnId: null,
      });
      events.publish("storyboard.shot.queued", {
        shotId: job.shot.id,
        episodeNumber,
        shotNumber: job.shot.shotNumber,
      });
    }

    const prompt =
      `请完整读取并执行这个本地任务文件：${workerPromptPath}\n` +
      "直接开始，不要只复述内容。";
    const threadUrl =
      `codex://new?path=${encodeURIComponent(project.rootPath)}` +
      `&prompt=${encodeURIComponent(prompt)}`;
    return {
      count: jobs.length,
      threadId: null,
      threadUrl,
      workerPromptPath,
    };
  }

  close() {
    // 正常桌面 Codex 任务不由本地核心进程持有，核心重启不会中断生成。
  }
}
