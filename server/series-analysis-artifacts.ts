import { basename, extname, join } from "node:path";

/** Only deliverable text is visible; evidence remains addressable by the existing API. */
export function seriesAnalysisArtifactPaths(outputDir: string, sourceVideo: string) {
  const stem = basename(sourceVideo, extname(sourceVideo));
  const evidenceDir = join(outputDir, ".analysis", stem);
  return {
    scriptPath: join(outputDir, `${stem}.txt`),
    evidenceDir,
    provenancePath: join(evidenceDir, "执行依据.json"),
    extractionPath: join(evidenceDir, "提取记录.json"),
    diagnosticDir: join(evidenceDir, "诊断"),
    // Reading old checkpoints must not cause a paid rerun just because of a layout change.
    legacyProvenancePath: join(outputDir, `${stem}-乐乐执行依据.json`),
  };
}
