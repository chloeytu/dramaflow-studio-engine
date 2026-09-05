import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import type {
  GenerationTask,
  SubmissionAuditCheck,
  SubmissionAuditResult,
} from "../shared/types.js";

function check(
  id: string,
  label: string,
  passed: boolean,
  message: string,
): SubmissionAuditCheck {
  return { id, label, passed, message };
}

function section(prompt: string, heading: string) {
  const match = new RegExp(
    `【${heading}】\\s*([\\s\\S]*?)(?=\\n【[^】]+】|$)`,
  ).exec(prompt);
  return match?.[1]?.trim() ?? "";
}

function entities(value: string) {
  if (!value || /^无(?:。|$)/.test(value.trim())) return [];
  return value
    .split(/[、，,\n]/)
    .map((item) =>
      item
        .replace(/\s+@[^、，,\s]+.*$/, "")
        .replace(/\s*[（(](?:画外音|旁白)[）)]\s*$/, "")
        .trim(),
    )
    .filter((item) => item && item !== "无");
}

function sceneReferenceMatchesPrompt(sceneArea: string, assetName: string) {
  if (sceneArea.includes(assetName)) return true;
  let baseName = assetName.trim();
  let previous = "";
  while (baseName && baseName !== previous) {
    previous = baseName;
    baseName = baseName
      .replace(
        /[·._\-\s]*(?:正面|反面|背面|左侧|右侧|侧面|内部|外部|室内|室外|近景|远景|全景)$/u,
        "",
      )
      .trim();
  }
  return Boolean(baseName) && sceneArea.includes(baseName);
}

function imageInfo(path: string) {
  if (!existsSync(path)) {
    return { valid: false, size: 0, message: "文件不存在" };
  }
  const details = statSync(path);
  if (!details.isFile()) {
    return { valid: false, size: 0, message: "不是普通文件" };
  }
  const header = Buffer.alloc(24);
  const file = openSync(path, "r");
  try {
    readSync(file, header, 0, header.length, 0);
  } finally {
    closeSync(file);
  }
  const png = header.subarray(0, 8).equals(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  const jpeg = header[0] === 0xff && header[1] === 0xd8;
  const webp =
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "WEBP";
  return {
    valid: png || jpeg || webp,
    size: details.size,
    format: png ? "png" : jpeg ? "jpeg" : webp ? "webp" : "unknown",
    width: png ? header.readUInt32BE(16) : null,
    height: png ? header.readUInt32BE(20) : null,
    message: png || jpeg || webp ? "图片可读取" : "无法识别图片格式",
  };
}

export function auditTaskPackage(
  task: GenerationTask,
): SubmissionAuditResult {
  const checks: SubmissionAuditCheck[] = [];
  const prompt = task.prompt.trim();
  const timedSection =
    task.params.duration === 30 ||
    task.params.workflow === "video_2_5_30s"
      ? "30秒分秒运镜及切镜视频提示词"
      : "15秒分秒运镜及切镜视频提示词";
  const requiredSections = [
    "场景描述",
    "出场人物",
    "出场道具",
    "人物位置",
    "画面视觉基调",
    "光影",
    "剧本",
    timedSection,
  ];
  const missingSections = requiredSections.filter(
    (heading) => !prompt.includes(`【${heading}】`),
  );
  checks.push(
    check(
      "prompt_structure",
      "提示词结构完整",
      prompt.length >= 200 && missingSections.length === 0,
      missingSections.length
        ? `缺少：${missingSections.join("、")}`
        : `正文 ${prompt.length} 字符`,
    ),
  );

  const primaries = task.assets.filter((asset) => asset.kind === "primary");
  const primary = primaries[0];
  const primaryInfo = primary
    ? imageInfo(primary.path)
    : { valid: false, size: 0, message: "未登记视觉参考图" };
  const usesCharacterStaging =
    task.params.duration === 30 ||
    task.params.workflow === "video_2_5_30s";
  const expectedPrimaryNames = usesCharacterStaging
    ? ["角色站位参考图", "白膜故事板", "线稿故事板"]
    : ["故事分镜参考图"];
  const expectedRatio = usesCharacterStaging ? 16 / 9 : 9 / 8;
  const storyboardRatio =
    primaryInfo.width && primaryInfo.height
      ? primaryInfo.width / primaryInfo.height
      : null;
  const storyboardPassed =
    primaries.length === 0 ||
    (primaries.length === 1 &&
      expectedPrimaryNames.some((name) => primary?.entityName?.includes(name)) &&
      primaryInfo.valid &&
      primaryInfo.format === "png" &&
      primaryInfo.size >= 50 * 1024 &&
      storyboardRatio != null &&
      Math.abs(storyboardRatio - expectedRatio) <= 0.02);
  checks.push(
    check(
      "storyboard",
      primary
        ? usesCharacterStaging
          ? "30秒视觉参考图有效且为16:9"
          : "八宫格分镜有效且为9:8"
        : "未提供视觉参考图时允许跳过",
      storyboardPassed,
      primary
        ? `${primary.entityName ?? "未命名"} · ${primaryInfo.width ?? "?"}×${primaryInfo.height ?? "?"} · ${primaryInfo.size} bytes`
        : "本 shot 未提供视觉参考图，继续使用人物、场景与提示词",
    ),
  );

  const namedAssets = task.assets.filter((asset) =>
    Boolean(asset.entityName?.trim()),
  );
  const invalidAssets = namedAssets.filter((asset) => {
    const info = imageInfo(asset.path);
    return !info.valid || info.size < (asset.kind === "primary" ? 50_000 : 10_000);
  });
  checks.push(
    check(
      "asset_files",
      "全部参考图存在且可读取",
      namedAssets.length === task.assets.length && invalidAssets.length === 0,
      invalidAssets.length
        ? `无效：${invalidAssets.map((asset) => asset.entityName).join("、")}`
        : `${namedAssets.length}/${task.assets.length} 张有效`,
    ),
  );

  const cast = entities(section(prompt, "出场人物"));
  const props = entities(section(prompt, "出场道具"));
  const castAssets = new Set(
    namedAssets
      .filter((asset) => asset.kind === "character" || asset.kind === "animal")
      .map((asset) => asset.entityName!),
  );
  const propAssets = new Set(
    namedAssets
      .filter((asset) => asset.kind === "prop")
      .map((asset) => asset.entityName!),
  );
  const missingCharacters = cast.filter(
    (name) =>
      !name.endsWith("群") &&
      ![...castAssets].some(
        (assetName) =>
          assetName === name ||
          name.includes(assetName) ||
          assetName.includes(name),
      ),
  );
  const missingProps = props.filter((name) => !propAssets.has(name));
  checks.push(
    check(
      "characters",
      "出场人物与动物均有对应参考图",
      cast.length > 0 && missingCharacters.length === 0,
      missingCharacters.length
        ? `缺图：${missingCharacters.join("、")}`
        : `${cast.length} 个出场角色已绑定；群体角色可按文字生成`,
    ),
  );
  checks.push(
    check(
      "props",
      "有图道具已绑定；缺图道具按文字生成",
      true,
      missingProps.length
        ? `不阻塞：${missingProps.join("、")}仅使用提示词描述`
        : props.length
          ? `${props.length} 件道具均已绑定`
          : "本 shot 无出场道具",
    ),
  );

  const sceneAssets = namedAssets.filter((asset) => asset.kind === "scene");
  const sceneArea = prompt.split("【出场人物】")[0] ?? "";
  const missingScenes = sceneAssets.filter(
    (asset) => !sceneReferenceMatchesPrompt(sceneArea, asset.entityName!),
  );
  checks.push(
    check(
      "scene",
      "场景参考图与场景文字对应",
      sceneAssets.length > 0 && missingScenes.length === 0,
      !sceneAssets.length
        ? "没有场景参考图"
        : missingScenes.length
          ? `错位：${missingScenes.map((asset) => asset.entityName).join("、")}`
          : `${sceneAssets.length} 个场景已对应`,
    ),
  );

  const duplicateNames = namedAssets.filter(
    (asset, index) =>
      namedAssets.findIndex(
        (candidate) =>
          candidate.kind === asset.kind &&
          candidate.entityName === asset.entityName,
      ) !== index,
  );
  checks.push(
    check(
      "unique_assets",
      "参考素材没有同类重名",
      duplicateNames.length === 0,
      duplicateNames.length
        ? `重名：${duplicateNames.map((asset) => asset.entityName).join("、")}`
        : "素材名称唯一",
    ),
  );

  return {
    passed: checks.every((item) => item.passed),
    checks,
    promptHash: createHash("sha256").update(prompt).digest("hex"),
    screenshotPath: null,
  };
}
