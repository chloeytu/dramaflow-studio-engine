#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DATA_ROOT = process.env.DRAMAFLOW_DATA_DIR || join(homedir(), "Library", "Application Support", "DramaFlow");
const ROOT = join(DATA_ROOT, "tools", "audio-ai");
const LOG_ROOT = join(homedir(), "Library", "Logs", "DramaFlow");
const tools = [
  {
    id: "gpt-sovits", repo: "https://github.com/RVC-Boss/GPT-SoVITS.git",
    commit: "48b1a0169a28582a8984402f82cf438d3bfa6aca", runtime: "uv",
  },
  {
    id: "ace-step-1.5", repo: "https://github.com/ace-step/ACE-Step-1.5.git",
    commit: "14c0211d5a0653b0f63e27686f4c3f151b4d8629", runtime: "uv-sync",
  },
  {
    id: "hunyuan-video-foley", repo: "https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley.git",
    commit: "df7b005b5023df2a9b73e1d66dd51d452799884e", runtime: "remote-cuda",
  },
];

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function commitAt(root) {
  if (!existsSync(join(root, ".git"))) return "";
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}

function installSource(tool) {
  const root = join(ROOT, tool.id);
  if (!existsSync(join(root, ".git"))) run("git", ["clone", "--filter=blob:none", tool.repo, root], ROOT);
  run("git", ["fetch", "origin", tool.commit, "--depth", "1"], root);
  run("git", ["checkout", "--detach", tool.commit], root);
  if (commitAt(root) !== tool.commit) throw new Error(`${tool.id} commit verification failed`);
  return root;
}

function install() {
  mkdirSync(ROOT, { recursive: true });
  for (const tool of tools) {
    const root = installSource(tool);
    if (tool.runtime === "uv-sync") run("uv", ["sync", "--frozen"], root);
    if (tool.runtime === "uv") {
      if (!existsSync(join(root, ".venv", "bin", "python"))) run("uv", ["venv", "--python", "3.11", ".venv"], root);
      run("uv", ["pip", "install", "--python", ".venv/bin/python", "torch==2.7.0", "torchvision", "torchaudio"], root);
      run("uv", ["pip", "install", "--python", ".venv/bin/python", "-r", "requirements.txt"], root);
    }
  }
  status();
}

function modelState(tool) {
  const root = join(ROOT, tool.id);
  if (tool.id === "gpt-sovits") return existsSync(join(root, "GPT_SoVITS", "pretrained_models", "sv"));
  if (tool.id === "ace-step-1.5") {
    const largeEnough = (path, bytes) => existsSync(path) && statSync(path).isFile() && statSync(path).size >= bytes;
    return largeEnough(join(root, "checkpoints", "acestep-v15-turbo", "model.safetensors"), 4_000_000_000) &&
      largeEnough(join(root, "checkpoints", "vae", "diffusion_pytorch_model.safetensors"), 300_000_000) &&
      largeEnough(join(root, "checkpoints", "Qwen3-Embedding-0.6B", "model.safetensors"), 1_100_000_000) &&
      largeEnough(join(root, "checkpoints", "acestep-5Hz-lm-0.6B", "model.safetensors"), 1_000_000_000);
  }
  return false;
}

function status() {
  const result = tools.map((tool) => {
    const root = join(ROOT, tool.id);
    return {
      id: tool.id,
      root,
      expectedCommit: tool.commit,
      installedCommit: commitAt(root),
      sourceVerified: commitAt(root) === tool.commit,
      runtimeInstalled: tool.runtime === "remote-cuda" || existsSync(join(root, ".venv")),
      weightsPresent: modelState(tool),
      execution: tool.runtime === "remote-cuda" ? "remote CUDA endpoint required" : "local Apple Silicon",
    };
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function detached(command, args, cwd, logName, env = {}) {
  mkdirSync(LOG_ROOT, { recursive: true });
  const fd = openSync(join(LOG_ROOT, logName), "a");
  const child = spawn(command, args, { cwd, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, ...env } });
  child.unref();
  process.stdout.write(`${JSON.stringify({ pid: child.pid, log: join(LOG_ROOT, logName) })}\n`);
}

function startVoice() {
  const root = join(ROOT, "gpt-sovits");
  if (!existsSync(join(root, "GPT_SoVITS", "pretrained_models", "sv"))) {
    throw new Error("GPT-SoVITS runtime is installed, but official pretrained weights are not present. Run the upstream MPS model download step before starting.");
  }
  detached(join(root, ".venv", "bin", "python"), ["api_v2.py", "-a", "127.0.0.1", "-p", "9880"], root, "audio-gpt-sovits.log");
}

function startMusic() {
  const root = join(ROOT, "ace-step-1.5");
  detached(join(root, ".venv", "bin", "acestep-api"), [
    "--host", "127.0.0.1", "--port", "8001", "--init-llm",
    "--lm-model-path", "acestep-5Hz-lm-0.6B", "--download-source", "modelscope",
  ], root, "audio-ace-step.log", { ACESTEP_LM_BACKEND: "mlx" });
}

const command = process.argv[2] || "status";
if (command === "install") install();
else if (command === "status") status();
else if (command === "start-voice") startVoice();
else if (command === "start-music") startMusic();
else throw new Error(`unknown command: ${command}`);
