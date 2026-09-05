import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join, resolve, sep } from "node:path";
import type { StoryboardShotCountPolicy, WritingArtifact, WritingRun } from "../../shared/types.js";
import type { DramaDatabase } from "../database.js";
import { writingModelRoute, WRITING_RUNTIME_POLICY } from "../agent-policy.js";
import { API_PORT } from "../config.js";
import { assertProjectWritable } from "../project-folders.js";
import { sha256, writingRoot } from "./parser.js";
import { contractArtifactType, writingOutputSchema } from "./schemas.js";
import {
  estimateShotCapacity,
  SHOT_CAPACITY_ALGORITHM,
  type ShotCapacityEstimate,
} from "./shot-capacity.js";

export type ShotBreakdownMode = "15s" | "30s";

export interface StartShotBreakdownValues {
  scopeKey?: string;
  inputArtifactIds?: string[];
  idempotencyKey?: string;
  executor?: "codex" | "chatgpt";
  breakdownMode?: ShotBreakdownMode;
  shotCountPolicy?: StoryboardShotCountPolicy;
  sourceBreakdownArtifactId?: string;
  shotCountTargets?: Array<{ episode: number; shotCount: number }>;
  remakeEpisodeNumbers?: number[];
  remakeInstruction?: string;
  retryRootId?: string;
  retryAttempt?: number;
  retryStrategyChange?: string;
}

type ScriptTextFile = {
  episode: number;
  path: string;
  sha256: string;
};

const CONTRACT_REVISION = "direct-script-shot-breakdown-v1";

function episodeNumberFromScriptPath(path: string) {
  return Number(basename(path).match(/EP(\d{3})(?!\d)/i)?.[1] ?? 0);
}

function assertInsideProject(path: string, projectRoot: string) {
  const root = realpathSync(projectRoot);
  const actual = realpathSync(path);
  if (actual !== root && !actual.startsWith(`${root}${sep}`)) {
    throw new Error("批准剧本文件不在当前项目目录内，已拒绝跨项目拆镜");
  }
  return actual;
}

function approvedScriptBatch(
  database: DramaDatabase,
  projectId: string,
  inputArtifactIds: string[] | undefined,
) {
  const ids = inputArtifactIds ?? [];
  if (ids.length !== 1) throw new Error("拆镜必须且只能明确绑定一份当前项目已批准剧本批次");
  const batch = database.getWritingArtifact(ids[0]);
  if (!batch || batch.projectId !== projectId) throw new Error(`输入产物不存在：${ids[0]}`);
  if (batch.kind !== "episode_batch" || batch.status !== "approved") {
    throw new Error("拆镜输入必须是当前项目已批准的剧本批次");
  }
  return batch;
}

function batchEpisodes(batch: WritingArtifact) {
  const episodes = ((batch.metadata.episodeNumbers as unknown[] | undefined) ?? [])
    .map(Number)
    .filter((episode) => Number.isInteger(episode) && episode > 0)
    .sort((left, right) => left - right);
  if (!episodes.length || episodes.length > 5 || new Set(episodes).size !== episodes.length) {
    throw new Error("批准剧本批次必须包含1–5个不重复集数");
  }
  if (episodes.some((episode, index) => index > 0 && episode !== episodes[index - 1] + 1)) {
    throw new Error("批准剧本批次的集数必须连续");
  }
  return episodes;
}

function verifiedScriptFiles(projectRoot: string, batch: WritingArtifact, episodes: number[]) {
  const declared = (batch.metadata.textFiles as Array<{
    path?: unknown;
    sha256?: unknown;
    episodeNumber?: unknown;
  }> | undefined) ?? [];
  if (declared.length !== episodes.length) {
    throw new Error("批准剧本批次的TXT清单与集数不一致");
  }
  const files = declared.map((file, index): ScriptTextFile => {
    if (typeof file.path !== "string" || typeof file.sha256 !== "string" || !file.path || !file.sha256) {
      throw new Error("批准剧本批次缺少不可变TXT路径或摘要");
    }
    const path = resolve(file.path);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`批准剧本TXT不存在：${path}`);
    assertInsideProject(path, projectRoot);
    const actualSha256 = sha256(readFileSync(path));
    if (actualSha256 !== file.sha256) throw new Error(`批准剧本TXT摘要不匹配：${basename(path)}`);
    // Direct imports preserve the creator's original filename, which may use
    // Chinese headings such as `第001集_雪窝里还有气.txt`. The approved
    // batch already carries the authoritative episode order, so an `EP001`
    // filename must not be an additional, contradictory gate.
    const declaredEpisode = Number(file.episodeNumber);
    const episode = Number.isInteger(declaredEpisode) && declaredEpisode > 0
      ? declaredEpisode
      : episodeNumberFromScriptPath(path) || episodes[index];
    if (!Number.isInteger(episode) || episode <= 0) {
      throw new Error(`批准剧本TXT缺少可验证的集数：${basename(path)}`);
    }
    return { episode, path, sha256: actualSha256 };
  }).sort((left, right) => left.episode - right.episode);
  if (files.some((file, index) => file.episode !== episodes[index])) {
    throw new Error("批准剧本TXT集数与批次集数不一致");
  }
  return files;
}

function normalizedTargets(values: StartShotBreakdownValues) {
  return [...(values.shotCountTargets ?? [])]
    .map((item) => ({ episode: Number(item.episode), shotCount: Number(item.shotCount) }))
    .sort((left, right) => left.episode - right.episode);
}

function validateRemake(
  database: DramaDatabase,
  projectId: string,
  scopeKey: string,
  episodes: number[],
  mode: ShotBreakdownMode,
  policy: StoryboardShotCountPolicy | "exactly-6-per-episode",
  values: StartShotBreakdownValues,
  capacityEstimates: Array<{ episode: number } & ShotCapacityEstimate>,
) {
  const targets = normalizedTargets(values);
  const remakeEpisodes = [...new Set((values.remakeEpisodeNumbers ?? []).map(Number))]
    .sort((left, right) => left - right);
  if (targets.length) {
    if (mode !== "30s") throw new Error("自定义 shot 条数只适用于 Seedance 2.5 的30秒拆镜");
    if (!values.sourceBreakdownArtifactId) throw new Error("调整 shot 条数必须绑定要重制的拆镜版本");
    if (targets.some((item) => !Number.isInteger(item.episode) || !Number.isInteger(item.shotCount) || item.shotCount < 1)) {
      throw new Error("每集目标 shot 数必须是正整数");
    }
    const changedTargets = remakeEpisodes.length
      ? targets.filter((item) => remakeEpisodes.includes(item.episode))
      : targets;
    if (policy === "fixed-3-4-dialogue-gated-fifth" && changedTargets.some((item) => item.shotCount < 3 || item.shotCount > 5)) {
      throw new Error("当前项目的30秒拆镜每集只能设置3–5条；通常使用3–4条，第5条仅用于逐字台词120秒内确实读不完的集数");
    }
    if (new Set(targets.map((item) => item.episode)).size !== targets.length) {
      throw new Error("同一集不能设置多个目标 shot 数");
    }
    const targetsCoverBatch = targets.length === episodes.length &&
      targets.every((item, index) => item.episode === episodes[index]);
    const targetsCoverRemake = remakeEpisodes.length > 0 &&
      targets.length === remakeEpisodes.length &&
      targets.every((item, index) => item.episode === remakeEpisodes[index]);
    if (!targetsCoverBatch && !targetsCoverRemake) {
      throw new Error(remakeEpisodes.length
        ? "目标 shot 数必须覆盖全部指定重制集，或逐集完整覆盖当前拆镜批次"
        : "目标 shot 数必须逐集完整覆盖当前拆镜批次");
    }
    const capacities = new Map(capacityEstimates.map((item) => [item.episode, item]));
    const undersized = policy === "fixed-3-4-dialogue-gated-fifth" ? [] : changedTargets.flatMap((item) => {
      const capacity = capacities.get(item.episode);
      const minimum = capacity?.dialogueFloorShots ?? 1;
      return item.shotCount < minimum ? [{ ...item, capacity, minimum }] : [];
    });
    if (undersized.length) {
      throw new Error(
        `目标 shot 数装不下完整剧本：${undersized.map((item) =>
          `EP${String(item.episode).padStart(3, "0")}逐字对白约${item.capacity?.dialogueSeconds ?? 0}秒，仅口播就至少${item.minimum}条`,
        ).join("；")}。请增加条数或改用自动重算，系统不会靠删台词或超速口播硬塞。`,
      );
    }
  }

  if (values.sourceBreakdownArtifactId) {
    const source = database.getWritingArtifact(values.sourceBreakdownArtifactId);
    if (!source || source.projectId !== projectId || source.kind !== "shot_breakdown") {
      throw new Error("要重制的拆镜版本不存在");
    }
    const sourceEpisodes = ((source.metadata.episodeNumbers as unknown[] | undefined) ?? [])
      .map(Number)
      .filter(Number.isInteger)
      .sort((left, right) => left - right);
    if (source.scopeKey !== scopeKey || sourceEpisodes.length !== episodes.length ||
        sourceEpisodes.some((episode, index) => episode !== episodes[index])) {
      throw new Error("要重制的拆镜版本与当前剧本批次不一致");
    }
    const sourceMode = source.metadata.breakdownMode as ShotBreakdownMode | undefined;
    if (sourceMode && sourceMode !== mode) throw new Error("重制拆镜必须保持原来的15秒/30秒模式");
    if (remakeEpisodes.some((episode) => !Number.isInteger(episode) || !episodes.includes(episode))) {
      throw new Error("指定重制的集数必须属于当前拆镜批次");
    }
  }
  return targets;
}

function shotPolicyParameters(
  mode: ShotBreakdownMode,
  policy: StoryboardShotCountPolicy | "exactly-6-per-episode",
  capacityEstimates: Array<{ episode: number } & ShotCapacityEstimate>,
) {
  if (mode === "15s") return { shotsPerEpisode: 6 };
  if (policy === "fixed-2-dialogue-gated-third") {
    return {
      defaultShotsPerEpisode: 2,
      thirdShotGate: "only-when-verbatim-dialogue-cannot-fit-60s-at-character-appropriate-pace",
      forbidExpansionReasons: ["action", "fight", "scene-count", "scene-transition", "reaction", "camera-change"],
    };
  }
  if (policy === "fixed-3-4-dialogue-gated-fifth") {
    return {
      preferredShotsPerEpisode: [3, 4],
      fifthShotGate: "only-when-verbatim-dialogue-cannot-fit-120s-at-character-appropriate-pace",
      maximumShotsPerEpisode: 5,
      ignoreLegacyTargetDurationFloor: true,
      forbidFifthShotReasons: ["action", "fight", "scene-count", "scene-transition", "reaction", "camera-change", "legacy-target-seconds"],
    };
  }
  return {
    shotCountDecision: "adaptive-dialogue-action-overlap-capacity",
    shotCapacityAlgorithm: SHOT_CAPACITY_ALGORITHM,
    adaptiveCapacityEstimates: capacityEstimates,
    boundaryEvidenceRequiredAboveBaseline: true,
  };
}

function buildPrompt(values: {
  manifestPath: string;
  directImport: boolean;
  episodeCount: number;
  mode: ShotBreakdownMode;
  policy: StoryboardShotCountPolicy | "exactly-6-per-episode";
  route: ReturnType<typeof writingModelRoute>;
  sourceBreakdownArtifactId?: string;
  targets: Array<{ episode: number; shotCount: number }>;
  remakeEpisodeNumbers?: number[];
  remakeInstruction?: string;
  capacityEstimates: Array<{ episode: number } & ShotCapacityEstimate>;
}) {
  const policyPrompt = values.policy === "fixed-3-4-dialogue-gated-fifth"
    ? "当前项目使用 fixed-3-4-dialogue-gated-fifth：每集必须优先收敛为3–4条30秒 shot，并先做相邻条双向合并审计；只有该集全部逐字台词按角色真实语气在前4条合计120秒内确实读不完，才允许使用第5条。动作、打斗、场面规模、分场、转场、反应、运镜、摄影变化、旧拆镜条数以及 episodeTargets 的旧估算时长都不得触发第5条，更不得输出6条或以上。不得删台词、加速口播或删关键动作来硬塞；对白可覆盖走位、持物、轻动作和听者反应。"
    : values.policy === "fixed-2-dialogue-gated-third"
      ? "若为 fixed-2-dialogue-gated-third，则每集默认2条，只有逐字台词按角色真实语气在60秒内确实说不完时才使用第3条，动作、打斗、场面规模、分场、转场、反应或摄影变化不得扩条。"
      : `当前使用 ${SHOT_CAPACITY_ALGORITHM} 自适应装箱。先逐句核算真实口播，再把动作分为“可随对白并行”和“必须独占时间”两类：走位、持物、表情、听者反应和轻操作优先覆盖在对白上；只有追逐/攻防接触、不可压缩的跨空间移动、关键揭示及结果读取另计时。manifest.parameters.adaptiveCapacityEstimates 是原剧本预检证据：baselineShotCount 是首选条数，只有自然语速、不可拆依赖或复杂动作读不清时才可多1条，并须在边界审计中给出具体理由；不得把 episodeTargets 的目标成片时长当成条数下限。生成后必须从末条向前和从首条向后各做一次相邻合并测试。`;
  const pacingPrompt = values.mode === "30s"
    ? "用户明确要求直接进事、不要拖沓铺垫：每条从第一个改变局面的动作、异常、决定、后果或带目的台词进入；禁止为场景展示单设空拍，禁止人物站定环顾、重复凝视、无因慢推、重复瞄准和为凑满30秒延长余波，必要环境信息必须与冲突动作或目的台词同步出现。任何连续完全没有台词的时段不得超过10秒，跨多个相邻时间区间累计计算；打斗、追逐、动物袭击、环境危险和复杂动作也不例外，必须在10秒内由原稿已有台词进入。原剧本每一句台词必须在各 shot【剧本】与30秒时间轴对白中按原顺序逐字完整出现，绝对禁止删除、遗漏、合并、改写、调序或拆碎；也禁止为满足无台词时长规则新增台词。节奏只能通过压缩动作、停顿、空镜和铺垫来加快。除此之外不得在技能外新增固定秒窗、固定动态区间数、固定物理镜头数或统一压力曲线；条数、段长、情绪节奏、动作读取和镜头边界全部服从 seedance25-30s-shot-breakdown 技能本身。\n"
    : "";
  const targetedEpisodes = [...new Set(values.remakeEpisodeNumbers ?? [])].sort((left, right) => left - right);
  const remakePrompt = values.sourceBreakdownArtifactId
    ? `${targetedEpisodes.length
      ? `这是用户主动发起的单集定向重制。只重做 ${targetedEpisodes.map((episode) => `EP${String(episode).padStart(3, "0")}`).join("、")}；这些集必须按用户意见重新设计，不能照抄旧拆镜。其余集不是本次修改对象，必须从 manifest.inputFiles 中 kind=source-shot-breakdown-text 的对应文件逐字复制到输出，不得重写、润色、换词或改变 shot 数。`
      : "这是用户主动发起的整批重制拆镜，不得照抄旧拆镜。"}原剧本的全部台词、动作、打斗、击打、对打、情绪反应、场景转换、情节结果和先后顺序仍必须完整保留；只能在真实戏剧节拍、台词时长与不可拆动作边界上重新合并或拆分 shot。${values.targets.length
      ? `本次逐集目标条数是硬合同：${values.targets.map((item) => `EP${String(item.episode).padStart(3, "0")}=${item.shotCount}条`).join("，")}。不得自行增减；减少条数时合并相邻连续节拍，增加条数时只在动作状态、情绪反应、信息揭示或空间关系真正变化处切开，禁止删剧情、删台词、删关键动作或用无价值空镜凑数。`
      : "本次保持当前模式重新设计镜头节拍与表演，不得降低动作和情绪的视觉强度。"}${values.remakeInstruction?.trim() ? ` 用户补充要求：${values.remakeInstruction.trim()}` : ""}\n`
    : "";
  const header = values.directImport
    ? `这是“上传已完成剧本 → 拆镜提示词”的独立任务，不是网文改编、续写、审稿或新季规划任务。禁止使用 sixreel 系列改编技能，禁止读取原著、Canon、旧季产物或其他写作上下文。\n唯一内容来源是 manifest.inputFiles 中 kind=episode_batch-script-text 的${values.episodeCount}份用户成稿。必须逐行保留原剧本的全部台词、动作、场景转换、情节结果与先后顺序；不得改写剧情、压缩成摘要、遗漏后半集，也不得添加原稿没有的剧情。每集拆镜必须覆盖该集从开头到结尾的完整正文。\n`
    : `这是当前项目已批准剧本的拆镜任务，不是网文改编、续写、审稿或新季规划任务。只读取 manifest 明确登记的当前项目输入，不得读取原著、其他项目、旧季产物或未登记参考资料。\n剧本事实、人物、台词、动作、场景转换、情节结果与先后顺序均以 manifest.inputFiles 中的当前批准剧本为准。必须逐集覆盖完整正文，不得补写、改写、摘要、调序或遗漏后半集。\n模型路由：${values.route.model}，推理强度 ${values.route.reasoningEffort}；原因：${values.route.rationale}。若当前任务无法切换到该模型，仍须按 manifest 合同执行，不得换用未登记服务。\n`;
  const skill = values.mode === "30s"
    ? `${values.directImport ? "必须使用 seedance25-30s-shot-breakdown 技能" : "必须使用技能 seedance25-30s-shot-breakdown（Seedance 2.5 30秒拆镜）"}，完整读取其 SKILL.md 与全部必读引用，并运行技能自带校验器。该技能是30秒拆镜内容规则的唯一真源；禁止复用、补充或推断引擎旧版条数、构图、镜头状态、人物动作、光影或输出规则。当前项目条数策略由 manifest.parameters.shotCountPolicy 指定；若 manifest.parameters.shotCountTargets 存在，已通过项目条数合同校验的用户逐集目标覆盖自动条数策略并且必须精确满足；否则${policyPrompt}JSON data 必须写 breakdownMode=\"30s\"、secondsPerShot=30，并为每集写实际 shotCount。${pacingPrompt}${remakePrompt}`
    : "必须使用技能 xuebao-shot-breakdown（15秒拆镜提示词），完整读取其 SKILL.md 与全部必读引用，并运行技能自带校验器；每集严格输出6个约15秒的6.4拆镜段。JSON data 必须写 breakdownMode=\"15s\"、secondsPerShot=15，且每集 shotCount=6。";
  return `请完整读取并执行这个本地拆镜任务：${values.manifestPath}\n${header}${skill}\n` +
    `必须按集顺序直接写最终 TXT，完成并校验一集后再处理下一集。禁止创建 Python、JavaScript、Shell 或其他通用批量生成脚本，禁止用同一套动作、光影、表情或背景句式套写多集。每集首次校验失败后只允许一次针对具体错误的修正；二次仍有错误就停止并明确报告，不得继续无上限返工。\n` +
    `同时写入 manifest.expectedOutputs 声明的 JSON 和 Markdown。Markdown 必须以一级标题开始，并且必须包含且只把以下名称用于四个必需的二级标题：## 批次摘要、## 拆镜文件、## 连续性检查、## 故事板联动；各集标题请使用三级标题，禁止用 EP001 等集号替代这四个二级标题。JSON 必须是标准封套，data 精确为：{ batchStart, batchEnd, breakdownMode, secondsPerShot, episodes: [{ episode, targetSeconds, shotCount, cleanTextPath }] }。episodes 必须连续覆盖${values.episodeCount}集，shotCount 必须等于对应 TXT 的真实 shot 数，cleanTextPath 必须使用 manifest 声明的绝对 TXT 路径。\n` +
    `任务开始后立即按 manifest.progress 回报 running；每完成并校验一集即更新进度，长步骤至少每5分钟回报一次心跳，最后再执行 callback。不得在日志中打印 callback token。\n` +
    `按 manifest.expectedOutputs 写入 JSON、Markdown 及逐集 TXT；校验后回填。不得访问数据库。`;
}

export function startShotBreakdownRun(
  database: DramaDatabase,
  projectId: string,
  values: StartShotBreakdownValues,
): WritingRun {
  const project = assertProjectWritable(database, projectId);
  const config = database.getAdaptationConfig(projectId);
  if (!config) throw new Error("项目要求待设置，请先在构建剧本中确认本项目需求");
  if (values.executor === "chatgpt") {
    throw new Error("ChatGPT Thinking 创作节点已按项目决定暂停；当前写作任务只允许 Codex 执行面");
  }
  const batch = approvedScriptBatch(database, projectId, values.inputArtifactIds);
  const episodes = batchEpisodes(batch);
  const scopeKey = values.scopeKey?.trim() || batch.scopeKey;
  if (scopeKey !== batch.scopeKey) throw new Error("拆镜范围必须与已批准剧本批次一致");
  const scriptFiles = verifiedScriptFiles(project.rootPath, batch, episodes);
  const settings = database.getStoryboardAutomationSettings(projectId);
  const mode = values.breakdownMode ?? settings.breakdownMode;
  const secondsPerShot = mode === "30s" ? 30 : 15;
  const policy: StoryboardShotCountPolicy | "exactly-6-per-episode" = mode === "30s"
    ? values.shotCountPolicy ?? "adaptive"
    : "exactly-6-per-episode";
  const skillName = mode === "30s" ? "seedance25-30s-shot-breakdown" : "xuebao-shot-breakdown";
  const episodeTargets = episodes.map((episode) => {
    const state = database.getEpisodeWritingState(projectId, episode);
    return {
      episode,
      targetSeconds: state?.targetDurationSec ?? state?.estimatedDurationSec ?? config.targetEpisodeSec ?? null,
    };
  });
  const capacityEstimates = scriptFiles.map((file) => ({
    episode: file.episode,
    ...estimateShotCapacity(readFileSync(file.path, "utf8")),
  }));
  const targets = validateRemake(database, projectId, scopeKey, episodes, mode, policy, values, capacityEstimates);
  const remakeEpisodeNumbers = [...new Set(values.remakeEpisodeNumbers ?? [])].sort((left, right) => left - right);
  const sourceBreakdown = values.sourceBreakdownArtifactId
    ? database.getWritingArtifact(values.sourceBreakdownArtifactId)
    : null;
  const sourceBreakdownFiles = ((sourceBreakdown?.metadata.textFiles as Array<{ path?: unknown; sha256?: unknown }> | undefined) ?? [])
    .map((file) => {
      if (typeof file.path !== "string" || typeof file.sha256 !== "string" || !file.path || !file.sha256) {
        throw new Error("要重制的拆镜版本缺少不可变逐集TXT路径或摘要");
      }
      const path = resolve(file.path);
      if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`旧拆镜TXT不存在：${path}`);
      assertInsideProject(path, project.rootPath);
      const actualSha256 = sha256(readFileSync(path));
      if (actualSha256 !== file.sha256) throw new Error(`旧拆镜TXT摘要不匹配：${basename(path)}`);
      return { episode: episodeNumberFromScriptPath(path), path, sha256: actualSha256 };
    })
    .sort((left, right) => left.episode - right.episode);
  if (remakeEpisodeNumbers.length > 0 && (sourceBreakdownFiles.length !== episodes.length || sourceBreakdownFiles.some((file, index) => file.episode !== episodes[index]))) {
    throw new Error("要重制的拆镜版本没有完整覆盖当前批次的逐集TXT");
  }
  const stablePayload = {
    stage: "shot_breakdown",
    scopeKey,
    input: [batch.id, batch.version, batch.checksum, scriptFiles.map((file) => [file.episode, file.sha256])],
    mode,
    policy,
    capacityEstimates,
    sourceBreakdownArtifactId: values.sourceBreakdownArtifactId ?? null,
    remakeEpisodeNumbers,
    shotCountTargets: targets,
    remakeInstruction: values.remakeInstruction?.trim() || null,
    episodeTargets,
    retryRootId: values.retryRootId ?? null,
    retryAttempt: values.retryAttempt ?? 0,
    retryStrategyChange: values.retryStrategyChange ?? null,
  };
  const stableKey = values.idempotencyKey?.trim() || sha256(JSON.stringify(stablePayload));
  const existing = database.findWritingRunByIdempotency(projectId, stableKey);
  if (existing) return existing;

  const root = writingRoot(project.rootPath);
  const token = randomUUID();
  const runId = randomUUID();
  const manifestId = `manifest-${randomUUID()}`;
  const callbackToken = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  const runDir = join(root, "runs", token);
  const outputDir = join(runDir, "output");
  mkdirSync(outputDir, { recursive: true });
  const batchStart = episodes[0];
  const batchEnd = episodes.at(-1)!;
  const outputBase = `script-batch-e${String(batchStart).padStart(3, "0")}-e${String(batchEnd).padStart(3, "0")}`;
  const outputPath = join(outputDir, `${outputBase}.json`);
  const markdownPath = join(outputDir, `${outputBase}.md`);
  const textPaths = episodes.map((episode) => join(outputDir, `EP${String(episode).padStart(3, "0")}.txt`));
  const manifestPath = join(runDir, "manifest.json");
  const selectedRoute = writingModelRoute("shot_breakdown");
  const directImport = batch.metadata.directScriptImport === true;
  const artifactVersion = Math.max(
    0,
    ...database.listWritingArtifacts(projectId, "shot_breakdown", scopeKey).map((artifact) => artifact.version),
  ) + 1;
  const prompt = buildPrompt({
    manifestPath,
    directImport,
    episodeCount: episodes.length,
    mode,
    policy,
    route: selectedRoute,
    sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
    targets,
    remakeEpisodeNumbers,
    remakeInstruction: values.remakeInstruction,
    capacityEstimates,
  });
  const codexDeepLink = `codex://new?path=${encodeURIComponent(project.rootPath)}&prompt=${encodeURIComponent(prompt)}`;
  const policyParameters = shotPolicyParameters(mode, policy, capacityEstimates);
  const manifest = {
    schemaVersion: "1.0",
    contractRevision: CONTRACT_REVISION,
    manifestId,
    projectId: project.id,
    stage: "shot-breakdown",
    createdAt: new Date().toISOString(),
    outputDir,
    callback: {
      url: `http://127.0.0.1:${API_PORT}/api/writing/runs/${runId}/callback`,
      runId,
      token: callbackToken,
      tokenHeader: "x-dramaflow-callback-token",
    },
    progress: {
      url: `http://127.0.0.1:${API_PORT}/api/writing/runs/${runId}/progress`,
      runId,
      token: callbackToken,
      tokenHeader: "x-dramaflow-callback-token",
      method: "PATCH",
      body: { current: 0, total: episodes.length, message: "正在处理 EPxxx" },
    },
    config: {
      contractRevision: CONTRACT_REVISION,
      batchSize: episodes.length,
      breakdownMode: mode,
      secondsPerShot,
      shotCountPolicy: policy,
      ...(values.sourceBreakdownArtifactId ? {
        sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
        shotCountTargets: targets,
        remakeInstruction: values.remakeInstruction?.trim() || null,
      } : {}),
      sourceAuthority: directImport
        ? "uploaded-episode-script-text-only"
        : "current-approved-episode-script-text-only",
      preserveScriptVerbatim: true,
    },
    inputFiles: [
      ...scriptFiles.map((file) => ({
        kind: "episode_batch-script-text",
        path: file.path,
        sha256: file.sha256,
        version: batch.version,
        episodeNumber: file.episode,
      })),
      ...sourceBreakdownFiles.map((file) => ({
        kind: "source-shot-breakdown-text",
        path: file.path,
        sha256: file.sha256,
        version: sourceBreakdown?.version ?? 0,
        episodeNumber: file.episode,
      })),
    ],
    expectedOutputs: [{
      kind: contractArtifactType("shot_breakdown"),
      jsonPath: outputPath,
      markdownPath,
      textPaths,
    }],
    parameters: {
      scopeKey,
      artifactVersion,
      previewOnly: false,
      reviewAhead: false,
      codexModelRoute: selectedRoute,
      agentRuntimePolicy: WRITING_RUNTIME_POLICY,
      contextPolicy: directImport ? "uploaded-script-only" : "current-approved-script-only",
      inputArtifactIds: [batch.id],
      skillName,
      breakdownMode: mode,
      secondsPerShot,
      shotCountPolicy: policy,
      ...policyParameters,
      ...(values.sourceBreakdownArtifactId ? {
        sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
        shotCountTargets: targets,
        remakeEpisodeNumbers,
        remakeInstruction: values.remakeInstruction?.trim() || null,
      } : {}),
      preserveAllDialogueAndActions: true,
      completeEpisodeCoverageRequired: true,
      episodeTargets,
      stageRetryPolicy: {
        maxUnchangedAttempts: 2,
        onExhaustion: "diagnose-change-strategy-and-preflight",
        requiredDiagnosis: ["failurePattern", "rootCauseEvidence", "correctiveChange", "qualityInvariant", "preflightValidation"],
        forbidden: "third-run-with-same-scope-context-prompt-and-validator",
        allowedStrategyChanges: ["fix-validator-without-regeneration", "target-only-failed-issues", "change-model-route"],
        rootRunId: values.retryRootId ?? runId,
        attempt: values.retryAttempt ?? 0,
        strategyChange: values.retryStrategyChange ?? null,
      },
    },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { flag: "wx" });
  const manifestSha256 = sha256(readFileSync(manifestPath));
  return database.createWritingRun({
    id: runId,
    projectId,
    stage: "shot_breakdown",
    scopeKey,
    manifestPath,
    expectedOutputPath: outputPath,
    expectedSchema: {
      ...writingOutputSchema("shot_breakdown"),
      manifestSha256,
      executor: values.executor ?? "codex",
      breakdownMode: mode,
      secondsPerShot,
      shotCountPolicy: policy,
      ...(values.sourceBreakdownArtifactId ? {
        sourceBreakdownArtifactId: values.sourceBreakdownArtifactId,
        shotCountTargets: targets,
        remakeEpisodeNumbers,
      } : {}),
    },
    contractRevision: CONTRACT_REVISION,
    manifestId,
    callbackTokenHash: sha256(callbackToken),
    codexDeepLink,
    idempotencyKey: stableKey,
  });
}
