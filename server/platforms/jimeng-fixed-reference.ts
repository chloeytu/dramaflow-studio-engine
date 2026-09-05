import { existsSync } from "node:fs";
import { join } from "node:path";
import { APP_DATA_DIR } from "../config.js";

export function jimengFixedReferenceCandidates() {
  return [
    process.env.DRAMAFLOW_JIMENG_FIXED_REFERENCE?.trim(),
    join(APP_DATA_DIR, "fixed-assets", "2秒黑屏.mp4"),
  ].filter((value): value is string => Boolean(value));
}

export function resolveJimengFixedReferencePath() {
  return jimengFixedReferenceCandidates().find((value) => existsSync(value)) ?? null;
}
