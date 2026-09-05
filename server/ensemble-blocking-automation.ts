import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp, { type OverlayOptions } from "sharp";
import type {
  BlockingManifest,
  EnsembleBlockingArtifact,
  EnsembleBlockingMethod,
  EnsembleBlockingUnit,
  StoryboardAssetSlot,
} from "../shared/types.js";
import { DramaDatabase } from "./database.js";
import { buildCodexExecArgs, codexExecutable } from "./codex-runtime.js";
import { safeFileSegment } from "./files.js";

function checksum(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function artifact(role: EnsembleBlockingArtifact["role"], path: string, width?: number, height?: number): EnsembleBlockingArtifact {
  return { role, path, checksum: checksum(path), width, height };
}

function xml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[char]!));
}

function poseLabel(pose: BlockingManifest["characters"][number]["pose"]) {
  return ({ standing: "站", sitting: "坐", crouching: "蹲", kneeling: "跪", lying: "卧" } as const)[pose];
}

function exactSceneSlot(unit: EnsembleBlockingUnit, slots: StoryboardAssetSlot[]) {
  const normalized = unit.sceneName.normalize("NFKC").trim();
  const scenes = slots.filter((slot) => slot.kind === "scene" && slot.imagePath && existsSync(slot.imagePath));
  return scenes.find((slot) => slot.entityName.normalize("NFKC").trim() === normalized)
    ?? scenes.find((slot) => normalized.startsWith(slot.entityName.normalize("NFKC").trim()) || slot.entityName.normalize("NFKC").trim().startsWith(normalized))
    ?? scenes[0]
    ?? null;
}

async function runCodexImage(projectRoot: string, references: string[], outputPath: string, logPath: string, instruction: string) {
  mkdirSync(dirname(outputPath), { recursive: true });
  const referenceMap = references.map((path, index) => `Image ${index + 1}: ${path}`).join("\n");
  const task = `使用已安装的 $imagegen 技能和内置 image_gen 工具生成一张新的群像站位参考图。
必须使用 Codex 内置 image_gen；不得调用小云雀、即梦、第三方图片 API 或其他 CLI 生图。
这是一次真实生图任务，不要只回复提示词。调用 image_gen 时把下面所有图片按原顺序作为 referenced_image_paths：
${referenceMap}

${instruction}

保存与复核：
0. 本任务所需证据已全部写在本消息并作为图片附上。不要读取项目内其他剧本、记忆、说明文档或网页，不要做资料检索；立即执行生图。
1. 生成结果必须为横向16:9 PNG；若比例不符，只能用本机图像工具等比缩放加裁切，不得拉伸。
2. 将最终图片保存到精确路径：${outputPath}
3. 保存后必须用视觉工具复核提示词要求、人物唯一数量、场景和无文字要求；不合格最多再生成1次。
4. 不得覆盖或修改任何输入参考图，也不得改动其他目录。只有文件成功保存并通过复核后才结束任务。`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(codexExecutable(), buildCodexExecArgs(projectRoot, {
      referencePaths: references,
      model: "gpt-5.4-mini",
      reasoningEffort: "low",
    }), {
      cwd: projectRoot,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    let output = "";
    let settled = false;
    let lastReadySize = 0;
    let stableReadyChecks = 0;
    const append = (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(-2_000_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const stopChild = () => {
      if (child.exitCode !== null || child.killed) return;
      child.kill("SIGTERM");
      const force = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 3_000);
      force.unref();
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(outputPoll);
      writeFileSync(logPath, output, "utf8");
      if (error) reject(error);
      else resolve();
    };
    // Codex may finish saving an image but keep its process open while an
    // internal model-refresh child is shutting down. The saved, stable file is
    // the actual completion signal for this workflow; do not leave the whole
    // episode looking idle or failed while a valid image is already on disk.
    const outputPoll = setInterval(() => {
      if (!existsSync(outputPath)) return;
      const size = statSync(outputPath).size;
      if (size < 10_000) return;
      stableReadyChecks = size === lastReadySize ? stableReadyChecks + 1 : 0;
      lastReadySize = size;
      if (stableReadyChecks < 2) return;
      stopChild();
      finish();
    }, 2_000);
    outputPoll.unref();
    const timeout = setTimeout(() => {
      if (existsSync(outputPath) && statSync(outputPath).size >= 10_000) {
        stopChild();
        finish();
        return;
      }
      stopChild();
      finish(new Error("Codex 群像参考图生成超过30分钟且尚未保存，已停止；保留日志供重试"));
    }, 30 * 60 * 1000);
    timeout.unref();
    child.on("error", (error) => {
      finish(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      if (existsSync(outputPath) && statSync(outputPath).size >= 10_000) finish();
      else finish(new Error(code === 0 ? "Codex 未把参考图保存到指定路径" : `Codex 图片任务退出码 ${code}`));
    });
    child.stdin.end(task);
  });
}

async function validateImage(path: string, expected: "16:9" | "9:16") {
  if (!existsSync(path)) throw new Error("参考图未保存");
  const meta = await sharp(path).metadata();
  const width = meta.width ?? 0; const height = meta.height ?? 0;
  const ratio = expected === "16:9" ? 16 / 9 : 9 / 16;
  if (!width || !height || Math.abs(width / height - ratio) > 0.035) throw new Error(`参考图比例错误：${width}×${height}，要求${expected}`);
  if (statSync(path).size < 10_000) throw new Error("参考图文件过小");
  return { width, height };
}

async function buildCharacterIndex(
  outputPath: string,
  unit: EnsembleBlockingUnit,
  slots: StoryboardAssetSlot[],
) {
  const width = 1536; const height = 864; const columns = 3;
  const rows = Math.ceil(unit.characterNames.length / columns);
  const cellW = width / columns; const cellH = height / Math.max(rows, 1);
  const composites: OverlayOptions[] = [];
  for (const [index, name] of unit.characterNames.entries()) {
    const code = unit.characterCodes[name] ?? `C${index + 1}`;
    const x = Math.round((index % columns) * cellW); const y = Math.round(Math.floor(index / columns) * cellH);
    const slot = slots.find((item) => (item.kind === "character" || item.kind === "animal") && item.entityName.normalize("NFKC").trim() === name.normalize("NFKC").trim());
    if (slot?.imagePath && existsSync(slot.imagePath)) {
      const image = await sharp(slot.imagePath).resize(Math.round(cellW - 20), Math.round(cellH - 48), { fit: "contain", background: "#ece8df" }).png().toBuffer();
      composites.push({ input: image, left: x + 10, top: y + 40 });
    } else {
      const stick = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${cellW}" height="${cellH}"><circle cx="${cellW / 2}" cy="${cellH * .35}" r="32" fill="none" stroke="#202020" stroke-width="9"/><path d="M${cellW / 2} ${cellH * .43}v${cellH * .28}m0-${cellH * .18}l-${cellW * .12} ${cellH * .12}m${cellW * .12}-${cellH * .12}l${cellW * .12} ${cellH * .12}m-${cellW * .12} ${cellH * .06}l-${cellW * .1} ${cellH * .18}m${cellW * .1}-${cellH * .18}l${cellW * .1} ${cellH * .18}" stroke="#202020" stroke-width="9" fill="none"/></svg>`);
      composites.push({ input: stick, left: x, top: y });
    }
    const label = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${cellW}" height="48"><rect width="100%" height="48" fill="#111827"/><text x="18" y="33" font-family="PingFang SC, sans-serif" font-size="26" font-weight="700" fill="#ffffff">${xml(code)} ${xml(name)}${slot?.imagePath ? "" : "（缺资产·匿名替身）"}</text></svg>`);
    composites.push({ input: label, left: x, top: y });
  }
  await sharp({ create: { width, height, channels: 3, background: "#ece8df" } }).composite(composites).png().toFile(outputPath);
}

async function annotateTopdown(
  sourcePath: string,
  outputPath: string,
  manifest: BlockingManifest,
  codes: Record<string, string>,
) {
  const meta = await sharp(sourcePath).metadata(); const width = meta.width ?? 1536; const height = meta.height ?? 864;
  const xs = manifest.characters.map((item) => item.x); const zs = manifest.characters.map((item) => item.z);
  const minX = Math.min(...xs, -4); const maxX = Math.max(...xs, 4); const minZ = Math.min(...zs, -3); const maxZ = Math.max(...zs, 3);
  const px = (x: number) => width * (.12 + .76 * ((x - minX) / Math.max(maxX - minX, 1)));
  const py = (z: number) => height * (.12 + .70 * ((maxZ - z) / Math.max(maxZ - minZ, 1)));
  const marks = manifest.characters.map((character, index) => {
    const x = px(character.x); const y = py(character.z); const radians = ((character.yaw - 90) * Math.PI) / 180;
    const ax = x + Math.cos(radians) * 55; const ay = y + Math.sin(radians) * 55;
    const label = `${codes[character.canonicalName] ?? `C${index + 1}`} ${character.canonicalName}·${poseLabel(character.pose)}`;
    return `<g><circle cx="${x}" cy="${y}" r="25" fill="#ff2b2b" stroke="#fff" stroke-width="4"/><line x1="${x}" y1="${y}" x2="${ax}" y2="${ay}" stroke="#fef08a" stroke-width="7" marker-end="url(#arrow)"/><rect x="${x + 30}" y="${y - 25}" width="${Math.max(160, label.length * 25)}" height="40" rx="8" fill="#111827" fill-opacity=".82"/><text x="${x + 40}" y="${y + 4}" font-family="PingFang SC,sans-serif" font-size="24" font-weight="700" fill="#d9ff38">${xml(label)}</text></g>`;
  }).join("");
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0,0 L0,6 L6,3 z" fill="#fef08a"/></marker></defs><path d="M${width * .08} ${height * .91} C${width * .32} ${height * .77},${width * .62} ${height * .88},${width * .91} ${height * .72}" fill="none" stroke="#22d3ee" stroke-width="9" stroke-dasharray="18 12" marker-end="url(#arrow)"/>${marks}</svg>`);
  await sharp(sourcePath).composite([{ input: overlay }]).png().toFile(outputPath);
  return { width, height };
}

export class EnsembleBlockingAutomationCoordinator {
  private active = new Set<string>();
  private queue: Array<{ runId: string; unitId: string; packageId: string }> = [];
  private runningJobs = 0;
  private readonly maxConcurrency = 2;
  private readonly topdownTasks = new Map<string, Promise<void>>();

  constructor(private readonly database: DramaDatabase) {
    const interrupted = this.database.db.prepare(`
      SELECT r.id AS run_id, r.unit_id, r.package_id
      FROM ensemble_blocking_runs r
      JOIN ensemble_blocking_units u ON u.id = r.unit_id
      WHERE r.status IN ('queued', 'running') AND u.status <> 'approved'
      ORDER BY r.created_at DESC
    `).all() as Array<{ run_id: string; unit_id: string; package_id: string }>;
    for (const row of interrupted) {
      if (this.active.has(row.unit_id)) continue;
      this.active.add(row.unit_id);
      this.queue.unshift({ runId: row.run_id, unitId: row.unit_id, packageId: row.package_id });
      this.database.updateEnsembleBlockingRun(row.run_id, {
        status: "queued",
        stage: "核心服务重启，自动恢复原任务",
        error: null,
      });
    }
    if (this.queue.length) queueMicrotask(() => void this.pump());
  }

  enqueue(unitId: string) {
    if (this.active.has(unitId)) throw new Error("该场景群像站位正在自动生成");
    let unit = this.database.getEnsembleBlockingUnit(unitId); if (!unit) throw new Error("群像站位单元不存在");
    if (!unit.manifest || unit.status === "stale") unit = this.database.prepareEnsembleBlockingUnit(unitId);
    const method: EnsembleBlockingMethod = "scene_marked";
    const run = this.database.createEnsembleBlockingRun(unitId, method);
    this.active.add(unitId);
    this.queue.push({ runId: run.id, unitId, packageId: run.packageId });
    void this.pump();
    return this.database.getEnsembleBlockingUnit(unitId)!;
  }

  enqueueMany(unitIds: string[]) {
    const accepted: EnsembleBlockingUnit[] = [];
    for (const unitId of unitIds) {
      const unit = this.database.getEnsembleBlockingUnit(unitId);
      if (!unit || this.active.has(unitId) || unit.status === "approved") continue;
      accepted.push(this.enqueue(unitId));
    }
    return accepted;
  }

  resume(unitId: string) {
    const run = this.database.latestEnsembleBlockingRun(unitId);
    if (!run || !["needs_login", "failed"].includes(run.status)) throw new Error("没有可恢复的群像自动化运行");
    if (this.active.has(unitId)) throw new Error("该场景群像站位正在自动生成");
    this.active.add(unitId);
    this.queue.push({ runId: run.id, unitId, packageId: run.packageId });
    void this.pump();
    return this.database.getEnsembleBlockingUnit(unitId)!;
  }

  private async pump() {
    while (this.runningJobs < this.maxConcurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.runningJobs += 1;
      void this.execute(job.runId, job.unitId, job.packageId, "scene_marked")
        .finally(() => {
          this.active.delete(job.unitId);
          this.runningJobs -= 1;
          void this.pump();
        });
    }
  }

  private async execute(runId: string, unitId: string, packageId: string, method: EnsembleBlockingMethod) {
    try {
      this.database.updateEnsembleBlockingRun(runId, { status: "running", stage: "核对拆镜、线稿与场景资产", progress: 5, error: null });
      await this.sceneMarked(runId, unitId, packageId);
      const unit = this.database.analyzeEnsembleBlockingUnit(unitId);
      if (unit.analysis?.validationErrors.length) throw new Error(unit.analysis.validationErrors.join("；"));
      this.database.approveEnsembleBlockingUnit(unitId);
      this.database.updateEnsembleBlockingRun(runId, { status: "completed", stage: "参考图已回流并编译最终提示词", progress: 100, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const needsLogin = /登录|login|授权/u.test(message);
      this.database.updateEnsembleBlockingRun(runId, { status: needsLogin ? "needs_login" : "failed", stage: needsLogin ? "等待小云雀登录后恢复" : "自动化失败，可从当前场景重试", progress: 0, error: message });
      this.database.failEnsembleBlockingUnit(unitId, message);
      const run = this.database.latestEnsembleBlockingRun(unitId);
      if (run) this.database.db.prepare("UPDATE ensemble_blocking_packages SET status=?, error=?, updated_at=? WHERE id=?")
        .run(needsLogin ? "needs_login" : "failed", message, new Date().toISOString(), run.packageId);
    }
  }

  private source(unitId: string) {
    const unit = this.database.getEnsembleBlockingUnit(unitId)!;
    const project = this.database.getProject(unit.projectId)!;
    const shot = this.database.getStoryboardShot(unit.shotId)!;
    const slots = this.database.storyboardSlotsForShot(unit.shotId);
    const scene = exactSceneSlot(unit, slots);
    if (!scene?.imagePath) throw new Error(`${unit.sceneName}缺少精确关联的场景图`);
    return { unit, project, shot, slots, scene: { ...scene, imagePath: scene.imagePath }, root: dirname(unit.manifestPath!) };
  }

  private async ensureSceneTopdown(projectRoot: string, sceneName: string, scenePath: string, outputPath: string, logPath: string) {
    if (existsSync(outputPath)) return;
    const active = this.topdownTasks.get(outputPath);
    if (active) return active;
    const task = runCodexImage(projectRoot, [scenePath], outputPath, logPath,
      `Image 1 是“${sceneName}”唯一场景资产。生成16:9、严格90度正俯视的同一物理场景布局图。准确保留原场景的家具、硬装、出入口、地形和主要道具位置，清楚呈现可站立区、座位、遮挡物和可通行的摄影机路径空间。不得出现人物、火柴人、标签、文字、UI、水印；不是美术海报。`)
      .finally(() => this.topdownTasks.delete(outputPath));
    this.topdownTasks.set(outputPath, task);
    return task;
  }

  private async sceneMarked(runId: string, unitId: string, packageId: string) {
    const { unit, project, shot, slots, scene, root } = this.source(unitId); const manifest = unit.manifest!;
    const sceneAssetChecksum = checksum(scene.imagePath).slice(0, 12);
    const topdownCacheRoot = join(project.rootPath, "ensemble-blocking", "_scene-topdown-cache");
    mkdirSync(topdownCacheRoot, { recursive: true });
    const topdown = join(topdownCacheRoot, `${sceneAssetChecksum}.png`);
    const packageRoot = join(root, "packages", packageId);
    mkdirSync(packageRoot, { recursive: true });
    // 角色名单、姿态或拆镜一旦改变，新 package 必须生成自己的标注图和
    // 电影全景，不能因为旧文件同名存在而跳过生图。纯场景俯视图则按场景
    // 资产校验值复用，兼顾正确性和一键批量效率。
    const annotated = join(packageRoot, "场景俯视图_角色标注.png");
    const index = join(packageRoot, "群像角色索引.png");
    const still = join(packageRoot, "角色群像站位参考图_无字电影全景.png");
    await buildCharacterIndex(index, unit, slots);
    const positions = manifest.characters.map((item) => `${unit.characterCodes[item.canonicalName]} ${item.canonicalName}：${item.zone}区，${poseLabel(item.pose)}，坐标(${item.x},${item.z})，朝向${item.yaw}°，看向${item.gazeTarget ?? "剧情主体"}${item.supportObject ? `，支撑物${item.supportObject}` : ""}`).join("；");
    this.database.updateEnsembleBlockingRun(runId, { stage: "Codex生成纯俯视场景图", progress: 20 });
    await this.ensureSceneTopdown(project.rootPath, unit.sceneName, scene.imagePath, topdown, join(topdownCacheRoot, `${sceneAssetChecksum}.log`));
    const topMeta = await validateImage(topdown, "16:9");
    this.database.updateEnsembleBlockingRun(runId, { stage: "写入C编号、姿态、朝向与摄影机通道", progress: 48 });
    const markedMeta = await annotateTopdown(topdown, annotated, manifest, unit.characterCodes);
    this.database.updateEnsembleBlockingRun(runId, { stage: "Codex生成无字电影群像全景", progress: 62 });
    const cast = unit.characterNames.map((name) => `${unit.characterCodes[name]} ${name}`).join("、");
    const missing = unit.characterNames.filter((name) => !slots.some((slot) => (slot.kind === "character" || slot.kind === "animal") && slot.entityName.normalize("NFKC").trim() === name.normalize("NFKC").trim() && slot.imagePath));
    const humanCount = manifest.characters.filter((item) => item.entityKind !== "animal").length;
    const animalCount = manifest.characters.filter((item) => item.entityKind === "animal").length;
    if (!existsSync(still)) await runCodexImage(project.rootPath, [scene.imagePath, index, annotated], still, join(packageRoot, "Codex_群像电影全景.log"),
      `Image 1 是唯一场景与光影质感母版；Image 2 是角色身份索引，每个编号只代表一名角色，资产卡内的多视角绝不能被理解成多人；Image 3 是俯视标注和世界空间坐标。生成16:9高角度电影全景、真实电影剧照，只呈现${cast}。全画面总数必须精确为${humanCount}个人类${animalCount ? `和${animalCount}只动物` : ""}，每个C编号对应角色只出现一次，不得克隆、不得添加群众或背景人物。严格按Image 3的相对站位、站坐姿态、朝向、距离、遮挡和家具支撑关系，按Image 2保持有资产角色身份。空间合同：${positions}。${missing.length ? `缺少资产的${missing.join("、")}只在此群像图内使用不抢戏的普通匿名替身，不生成独立角色卡。` : ""} 保持Image 1原有光影、天气、色调和画面质感。不是人物拼贴，不是定妆合影；不得出现任何编号、姓名、文字、标注、UI、Logo或水印。`);
    const stillMeta = await validateImage(still, "16:9");
    const spatialPlan = {
      schema: "dramaflow-ensemble-spatial-plan/v1", sceneKey: unit.sceneKey, sourcePromptChecksum: unit.sourceChecksum,
      sourceStoryboardPath: shot.outputPath ?? null, sourceScenePath: scene.imagePath,
      characters: manifest.characters.map((item) => ({ code: unit.characterCodes[item.canonicalName], name: item.canonicalName, pose: item.pose, x: item.x, y: item.y, z: item.z, yaw: item.yaw, supportObject: item.supportObject, gazeTarget: item.gazeTarget })),
      cameraPath: "蓝色虚线，仅为可通行摄影机路径；每个3秒机位仍按ShotSpatialProjection重算画面坐标",
    };
    writeFileSync(join(packageRoot, "场景图标记站位_空间计划.json"), JSON.stringify(spatialPlan, null, 2));
    this.database.completeEnsembleBlockingPackage(packageId, {
      artifacts: [artifact("topdown_scene", topdown, topMeta.width, topMeta.height), artifact("annotated_topdown", annotated, markedMeta.width, markedMeta.height), artifact("cinematic_still", still, stillMeta.width, stillMeta.height), artifact("character_index", index, 1536, 864)],
      spatialPlan, receipt: { generator: "codex-imagegen", localPlanner: "dramaflow-codex-spatial-v1", sourceStoryboard: shot.outputPath ?? null, sourceScene: scene.imagePath, sourcePromptChecksum: unit.sourceChecksum, completedAt: new Date().toISOString() },
    });
    this.database.updateEnsembleBlockingRun(runId, { stage: "两张角色群像站位参考图已回流", progress: 88 });
  }

}
