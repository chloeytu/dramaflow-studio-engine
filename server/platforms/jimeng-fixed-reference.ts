import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { APP_DATA_DIR } from "../config.js";

export function jimengFixedReferenceCandidates() {
  const resourceRoot = process.env.DRAMAFLOW_RESOURCE_ROOT?.trim();
  return [
    process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE?.trim(),
    resourceRoot ? join(resourceRoot, "fixed-assets", "2-second-black.mp4") : null,
    join(homedir(), "Downloads", "2秒黑屏", "2-1.mp4"),
    join(APP_DATA_DIR, "fixed-assets", "2秒黑屏.mp4"),
  ].filter((value): value is string => Boolean(value));
}

export function resolveJimengFixedReferencePath() {
  return jimengFixedReferenceCandidates().find((value) => existsSync(value)) ?? null;
}
