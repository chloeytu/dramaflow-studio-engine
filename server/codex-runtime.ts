import { existsSync } from "node:fs";

export function codexExecutable() {
  // Keep all existing deployment overrides, in one consistent priority order.
  const configured = process.env.DRAMAFLOW_CODEX_EXECUTABLE || process.env.CODEX_CLI_PATH || process.env.CODEX_BIN;
  if (configured) return configured;
  return [
    "/Applications/Codex.app/Contents/Resources/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ].find((path) => existsSync(path)) ?? "codex";
}

export function buildCodexExecArgs(projectRoot: string, options: {
  referencePaths?: string[];
  model?: string;
  reasoningEffort?: string;
} = {}) {
  const effort = options.reasoningEffort;
  if (options.model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(options.model)) {
    throw new Error("无效的 Codex 模型标识");
  }
  if (effort && !["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(effort)) {
    throw new Error(`无效的 Codex 推理强度：${effort}`);
  }
  return [
    "exec", "--ephemeral", "--skip-git-repo-check",
    "--sandbox", "workspace-write",
    ...(options.model ? ["--model", options.model] : []),
    ...(effort ? ["--config", `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
    "-C", projectRoot,
    ...(options.referencePaths ?? []).flatMap((path) => ["-i", path]),
    "-",
  ];
}
