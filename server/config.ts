import { homedir } from "node:os";
import { join } from "node:path";

export const APP_DATA_DIR =
  process.env.DRAMAFLOW_DATA_DIR ??
  join(homedir(), "Library", "Application Support", "DramaFlow");
export const DATABASE_PATH =
  process.env.DRAMAFLOW_DATABASE ?? join(APP_DATA_DIR, "dramaflow.sqlite");
export const ONNX_MODEL_CACHE_DIR = process.env.DRAMAFLOW_ONNX_CACHE_DIR ?? join(homedir(), "Library", "Caches", "DramaFlow", "onnx-models");
export const BROWSER_PROFILE_DIR = join(APP_DATA_DIR, "browser-profile");
export const TEMP_DIR = join(APP_DATA_DIR, "tmp");
export const API_HOST = "127.0.0.1";
export const API_PORT = Number(process.env.DRAMAFLOW_API_PORT ?? 4317);
export const API_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  `http://127.0.0.1:${process.env.DRAMAFLOW_TASKBOARD_PORT ?? 47824}`,
];

export const now = () => new Date().toISOString();
