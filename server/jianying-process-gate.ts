import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface JianyingProcessGateEvidence {
  schemaVersion: "dramaflow-jianying-process-gate/v1";
  checkedAt: string;
  command: "ps -axo comm=";
  editorRunning: false;
  matchedProcesses: [];
}

type ProcessListLoader = () => Promise<string>;

async function loadProcessList() {
  const { stdout } = await execFileAsync("ps", ["-axo", "comm="], { maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

export function findRunningJianyingProcesses(processList: string) {
  return [...new Set(processList.split("\n")
    .map((line) => line.trim())
    .filter((line) => /(?:^|\/)(?:JianyingPro|CapCut)(?:\.app)?(?:\/|$)/iu.test(line)))];
}

export async function assertJianyingEditorClosed(
  loader: ProcessListLoader = loadProcessList,
): Promise<JianyingProcessGateEvidence> {
  let processList: string;
  try {
    processList = await loader();
  } catch (error) {
    const reason = error instanceof Error && error.message.trim() ? `：${error.message.trim()}` : "";
    throw new Error(`无法确认剪映或 CapCut 是否正在运行，已拒绝写入草稿${reason}`);
  }
  const matchedProcesses = findRunningJianyingProcesses(processList);
  if (matchedProcesses.length) {
    throw new Error(`剪映或 CapCut 正在运行，关闭后才能写入草稿：${matchedProcesses.join("、")}`);
  }
  return {
    schemaVersion: "dramaflow-jianying-process-gate/v1",
    checkedAt: new Date().toISOString(),
    command: "ps -axo comm=",
    editorRunning: false,
    matchedProcesses: [],
  };
}
