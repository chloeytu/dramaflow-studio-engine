import { APP_DATA_DIR } from "../config.js";
import { assertProjectWritable } from "../project-folders.js";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { WritingArtifact } from "../../shared/types.js";
import type { DramaDatabase } from "../database.js";
import {
  analyzeShortDramaScript,
  decodeText,
  sha256,
  writingRoot,
} from "./parser.js";
import { buildHumanReview, extractedSourceChapterRange } from "./human-review.js";

/**
 * Historical writing artifacts remain readable and exportable after their
 * creative mutation routes are retired. Keeping that compatibility here stops
 * the generic builder and current shot-breakdown boundary from acquiring old
 * V3/V4 story policy merely to display archive content.
 */
export function readLegacyWritingArtifact(
  database: DramaDatabase,
  projectId: string,
  artifactId: string,
) {
  const artifact = database.getWritingArtifact(artifactId);
  if (!artifact || artifact.projectId !== projectId) throw new Error("写作产物不存在");
  const bytes = readFileSync(artifact.path);
  if (sha256(bytes) !== artifact.checksum) throw new Error("写作产物已被外部修改");
  const markdownPath = artifact.metadata.markdownPath;
  const markdown = typeof markdownPath === "string" && existsSync(markdownPath)
    ? readFileSync(markdownPath, "utf8")
    : null;
  const cleanScripts = artifact.kind === "episode_batch"
    ? ((artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? [])
        .map((item) => item.path)
        .filter((path): path is string => Boolean(path && existsSync(path)))
        .map((path) => {
          const episode = Number(basename(path).match(/EP(\d{3})/i)?.[1] ?? 0);
          const text = readFileSync(path, "utf8");
          const targetSeconds = database.getEpisodeWritingState(projectId, episode)?.targetDurationSec ?? undefined;
          return {
            episode,
            path,
            sha256: sha256(text),
            text,
            analysis: analyzeShortDramaScript(text, targetSeconds),
          };
        })
        .filter((item) => item.episode > 0)
        .sort((a, b) => a.episode - b.episode)
    : [];
  const parsed = JSON.parse(decodeText(bytes)) as unknown;
  const reviews = database.listWritingReviews(projectId, artifactId);
  const issues = database.listWritingIssues(projectId, artifactId);
  let calibration: unknown;
  if (artifact.kind === "season_plan") {
    const calibrationArtifact = database.writingArtifactInputIds(artifact.id)
      .map((inputId) => database.getWritingArtifact(inputId))
      .find((input): input is WritingArtifact => input?.kind === "calibration");
    if (calibrationArtifact && existsSync(calibrationArtifact.path)) {
      const calibrationBytes = readFileSync(calibrationArtifact.path);
      if (sha256(calibrationBytes) === calibrationArtifact.checksum) {
        calibration = JSON.parse(decodeText(calibrationBytes)) as unknown;
      }
    }
  }
  const structuredHumanReview = buildHumanReview(artifact, parsed, reviews, issues, { calibration });
  const humanReview = artifact.kind.startsWith("review_") && markdown
    ? `${markdown}\n\n${structuredHumanReview}`
    : structuredHumanReview;
  return {
    artifact,
    content: decodeText(bytes),
    markdown,
    humanReview,
    sourceChapterRange: extractedSourceChapterRange(parsed),
    cleanScripts,
    reviews,
    issues,
  };
}

export function exportApprovedWritingArtifacts(
  database: DramaDatabase,
  projectId: string,
  artifactIds?: string[],
) {
  const project = database.getProject(projectId);
  if (!project) throw new Error("项目不存在");
  let root: string;
  if (project.archivedAt) {
    root = join(APP_DATA_DIR, "archive-exports", projectId);
  } else {
    assertProjectWritable(database, projectId);
    if (!database.getAdaptationConfig(projectId)) {
      throw new Error("项目要求待设置，请先在构建剧本中确认本项目需求");
    }
    root = writingRoot(project.rootPath);
  }
  mkdirSync(join(root, "exports"), { recursive: true });
  const candidates = artifactIds?.length
    ? artifactIds.map((id) => database.getWritingArtifact(id))
    : database.listWritingArtifacts(projectId)
        .filter((item) => item.status === "approved" && item.kind !== "export_bundle");
  const artifacts = candidates.filter(
    (item): item is WritingArtifact => Boolean(item && item.projectId === projectId && item.status === "approved"),
  );
  if (!artifacts.length) throw new Error("没有可导出的已批准产物");
  for (const artifact of artifacts) {
    if (!existsSync(artifact.path) || sha256(readFileSync(artifact.path)) !== artifact.checksum) {
      throw new Error(`批准产物缺失或摘要不符：${artifact.id}`);
    }
  }
  const exportPath = join(root, "exports", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(exportPath, { recursive: false });
  const files = artifacts.flatMap((artifact) => {
    const prefix = `${artifact.kind}-${artifact.id}-v${artifact.version}`;
    const sources = [artifact.path];
    if (typeof artifact.metadata.markdownPath === "string") sources.push(artifact.metadata.markdownPath);
    for (const textFile of (artifact.metadata.textFiles as Array<{ path?: string }> | undefined) ?? []) {
      if (textFile.path) sources.push(textFile.path);
    }
    return sources.map((source, index) => {
      const destination = join(exportPath, `${prefix}-${index}-${basename(source)}`);
      copyFileSync(source, destination);
      return destination;
    });
  });
  const manifestPath = join(exportPath, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ exportedAt: new Date().toISOString(), artifacts, files }, null, 2));
  const checksum = sha256(readFileSync(manifestPath));
  if (project.archivedAt) return { exportPath, manifestPath, files, artifact: null };
  const artifact = database.createWritingArtifact({
    projectId,
    kind: "export_bundle",
    scopeKey: basename(exportPath),
    path: manifestPath,
    checksum,
    metadata: { exportPath, files },
    inputArtifactIds: artifacts.map((item) => item.id),
  });
  database.updateWritingArtifactStatus(artifact.id, "approved");
  return { exportPath, manifestPath, files, artifact: database.getWritingArtifact(artifact.id) };
}
