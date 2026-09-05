import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { now } from "./config.js";

const execFileAsync = promisify(execFile);

export const AUTO_EDIT_EXECUTION_IDENTITY_VERSION = "dramaflow-auto-edit-execution-identity/v2" as const;
export const CAPCUT_MATE_EXPECTED_TREE = "9183b4aadb1b212938be602d26922fc5a7b7b456";
export const CAPCUT_MATE_WORKER_EXPECTED_SHA256 =
  "7d4a4bd60fed63c14e033bb3ecd72cf65ce6530e138fb3a1a28c84e336a4a52c";
export const CAPCUT_MATE_UV_EXPECTED_SHA256 =
  "77b80ca26ad2142c50b870c730d9b8f617665720f09888630257b40d0678e658";
export const CAPCUT_MATE_PYTHON_EXPECTED_SHA256 =
  "68100c5188b837802c7ae52398389d121b1c063ed244dec11649775b539c3a30";
export const CAPCUT_MATE_PYVENV_EXPECTED_SHA256 =
  "a68849134946f0cee577d36c79b2821007ab4ee1479159beed3fc9d54604fea0";
export const CAPCUT_MATE_PYTHON_STDLIB_EXPECTED_FILE_COUNT = 1710;
export const CAPCUT_MATE_PYTHON_STDLIB_EXPECTED_SHA256 =
  "2fb485ec3d1e433549589f7742c2a8d0d021fb35eea78ae498f6c6acb8adeeca";
export const CAPCUT_MATE_PYMEDIAINFO_EXPECTED_FILE_COUNT = 4;
export const CAPCUT_MATE_PYMEDIAINFO_EXPECTED_SHA256 =
  "f661c899691d93c99a7eb8429bebcc5b56025204efc8bbbd153f4b86dfb32703";
export const CAPCUT_MATE_PYMEDIAINFO_METADATA_EXPECTED_FILE_COUNT = 7;
export const CAPCUT_MATE_PYMEDIAINFO_METADATA_EXPECTED_SHA256 =
  "61212845541bdc7ba4fb4d97ae36f286ee0ddf709d30306e65cbe8023fc89e12";
export const JIANYING_SAFE_EXPECTED_FILES = [
  { relativePath: "src/core.js", checksum: "ae1786a3c1400e28d92f6d2a47b808b0552b3083437266cb318584f7be6407a5" },
  { relativePath: "src/server.js", checksum: "2ed3427b9a39698a7a73a2b41f9e07b2cb64c4d45684aebf1d0c65bd141a8989" },
  { relativePath: "package.json", checksum: "e69fb44565f2724cfebf4c5401dcdb90177ff5046fc6e4b5c89e2cfe5e265298" },
  { relativePath: "package-lock.json", checksum: "0cc3ab6568be02a5461190835bbe390b8c9695a5f4d66ba12ab52ee13783cf63" },
] as const;
export const JIANYING_SAFE_WRAPPER_EXPECTED_SHA256 =
  "8782ea8e572d2272357019fc58b8a571f17f0622419af8049edc3877bfd6c43c";
export const JIANYING_SAFE_WRAPPER_DEPENDENCY_EXPECTED_SHA256 =
  "3f62c111f6e1214cc48a0e54ab09b60eda8eb9034197cd6f38c955f480d3e4be";
export const JIANYING_SAFE_NODE_EXPECTED_VERSION = "v26.3.0";
export const JIANYING_SAFE_NODE_EXPECTED_SHA256 =
  "56694c81b093cc8da273fa017cf91765b3653e5f64f16727976ffaa87b2b6b31";
export const JIANYING_SAFE_NODE_MODULES_EXPECTED_FILE_COUNT = 3497;
export const JIANYING_SAFE_NODE_MODULES_EXPECTED_SHA256 =
  "2ff52ea1ee3811db8927b17d8c11932da5375612a343d33366538db485cce32a";

export interface AutoEditExecutionFileSnapshot {
  relativePath: string;
  path: string;
  realPath: string;
  size: number;
  modifiedAtMs: number;
  mode: number;
  checksum: string;
}

export interface AutoEditExecutionTreeSnapshot {
  relativePath: string;
  path: string;
  realPath: string;
  fileCount: number;
  totalSize: number;
  checksum: string;
}

export interface AutoEditExecutionIdentity {
  schemaVersion: typeof AUTO_EDIT_EXECUTION_IDENTITY_VERSION;
  kind: "capcut_mate_writer" | "jianying_safe_mcp";
  capturedAt: string;
  rootPath: string;
  rootRealPath: string;
  gitHead: string;
  gitTree: string;
  worktreePolicy: "clean_all_untracked" | "pinned_files_allow_other_changes";
  worktreeClean: boolean | null;
  files: AutoEditExecutionFileSnapshot[];
  runtimeFiles: AutoEditExecutionFileSnapshot[];
  dependencyTrees: AutoEditExecutionTreeSnapshot[];
  bundleChecksum: string;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function captureStableExecutionFile(path: string, relativePath: string): AutoEditExecutionFileSnapshot {
  const absolutePath = resolve(path);
  if (!existsSync(absolutePath) || lstatSync(absolutePath).isSymbolicLink() || !statSync(absolutePath).isFile()) {
    throw new Error(`自动剪辑执行文件缺失、不是普通文件或是符号链接：${absolutePath}`);
  }
  const before = statSync(absolutePath);
  const checksum = createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
  const after = statSync(absolutePath);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs) {
    throw new Error(`自动剪辑执行文件在计算 SHA-256 期间变化：${absolutePath}`);
  }
  return { relativePath, path: absolutePath, realPath: realpathSync(absolutePath), size: after.size,
    modifiedAtMs: after.mtimeMs, mode: after.mode & 0o777, checksum };
}

export function captureStableExecutionTree(path: string, relativePath: string,
  ignoredTopLevelNames: readonly string[] = [],
  ignoredDirectoryNames: readonly string[] = []): AutoEditExecutionTreeSnapshot {
  const rootPath = resolve(path);
  if (!existsSync(rootPath) || lstatSync(rootPath).isSymbolicLink() || !statSync(rootPath).isDirectory()) {
    throw new Error(`自动剪辑执行依赖树缺失、不是目录或是符号链接：${rootPath}`);
  }
  const enumerate = () => {
    const paths: string[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
        left.name.localeCompare(right.name, "en"))) {
        const entryPath = join(directory, entry.name);
        const entryRelativePath = relative(rootPath, entryPath).replaceAll("\\", "/");
        if (!entryRelativePath.includes("/") && ignoredTopLevelNames.includes(entry.name)) continue;
        if (entry.isDirectory() && ignoredDirectoryNames.includes(entry.name)) continue;
        if (entry.isSymbolicLink()) throw new Error(`自动剪辑执行依赖树包含符号链接：${entryPath}`);
        if (entry.isDirectory()) visit(entryPath);
        else if (entry.isFile()) paths.push(entryPath);
        else throw new Error(`自动剪辑执行依赖树包含非普通条目：${entryPath}`);
      }
    };
    visit(rootPath);
    return paths;
  };
  const firstPaths = enumerate();
  const files = firstPaths.map((filePath) => captureStableExecutionFile(filePath,
    relative(rootPath, filePath).replaceAll("\\", "/")));
  const secondPaths = enumerate();
  if (firstPaths.length !== secondPaths.length || firstPaths.some((value, index) => value !== secondPaths[index])) {
    throw new Error(`自动剪辑执行依赖树在计算 SHA-256 期间变化：${rootPath}`);
  }
  return {
    relativePath,
    path: rootPath,
    realPath: realpathSync(rootPath),
    fileCount: files.length,
    totalSize: files.reduce((sum, file) => sum + file.size, 0),
    checksum: digest(files.map((file) => ({ relativePath: file.relativePath, size: file.size,
      mode: file.mode, checksum: file.checksum }))),
  };
}

function executableFromPath(command: string) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = resolve(directory, command);
    if (!existsSync(candidate)) continue;
    const realPath = realpathSync(candidate);
    if (statSync(realPath).isFile()) return realPath;
  }
  throw new Error(`自动剪辑执行命令不在 PATH：${command}`);
}

export function resolvePinnedCapCutMateUvExecutable() {
  const snapshot = captureStableExecutionFile(executableFromPath("uv"), "runtime/uv");
  if (snapshot.checksum !== CAPCUT_MATE_UV_EXPECTED_SHA256) {
    throw new Error("CapCut Mate uv 可执行文件 SHA-256 已漂移");
  }
  return snapshot.realPath;
}

export function capCutMateUvExecutableFromIdentity(identity: AutoEditExecutionIdentity) {
  if (identity.kind !== "capcut_mate_writer") throw new Error("执行身份不是 CapCut Mate writer");
  const matches = identity.runtimeFiles.filter((file) => file.relativePath === "runtime/uv");
  if (matches.length !== 1 || matches[0].checksum !== CAPCUT_MATE_UV_EXPECTED_SHA256) {
    throw new Error("CapCut Mate 执行身份缺少唯一锁定 uv");
  }
  return matches[0].realPath;
}

export function validatePinnedExecutionFiles(files: AutoEditExecutionFileSnapshot[],
  expected: readonly { relativePath: string; checksum: string }[]) {
  const issues: string[] = [];
  if (files.length !== expected.length) issues.push("执行文件数量与锁定合同不一致");
  for (const pin of expected) {
    const matches = files.filter((file) => file.relativePath === pin.relativePath);
    if (matches.length !== 1) issues.push(`执行合同缺少唯一文件：${pin.relativePath}`);
    else if (matches[0].checksum !== pin.checksum) issues.push(`执行文件 SHA-256 已漂移：${pin.relativePath}`);
  }
  for (const file of files) {
    if (!expected.some((pin) => pin.relativePath === file.relativePath)) {
      issues.push(`执行合同出现未锁定文件：${file.relativePath}`);
    }
  }
  return [...new Set(issues)];
}

export function validatePinnedExecutionTree(tree: AutoEditExecutionTreeSnapshot,
  expected: { relativePath: string; fileCount: number; checksum: string }) {
  const issues: string[] = [];
  if (tree.relativePath !== expected.relativePath) issues.push("执行依赖树路径与锁定合同不一致");
  if (tree.fileCount !== expected.fileCount) issues.push("执行依赖树文件数量已漂移");
  if (tree.checksum !== expected.checksum) issues.push("执行依赖树 SHA-256 已漂移");
  return issues;
}

export function validateCapCutMateGitIdentity(input: {
  gitHead: string;
  gitTree: string;
  worktreeStatus: string;
  expectedCommit: string;
}) {
  const issues: string[] = [];
  if (input.gitHead.trim() !== input.expectedCommit) {
    issues.push("CapCut Mate commit 与片场引擎锁定版本不一致");
  }
  if (input.gitTree.trim() !== CAPCUT_MATE_EXPECTED_TREE) {
    issues.push("CapCut Mate Git tree 与锁定代码树不一致");
  }
  const firstDirtyEntry = input.worktreeStatus.trim().split(/\r?\n/u)[0];
  if (firstDirtyEntry) issues.push(`CapCut Mate 工作树存在未锁定改动：${firstDirtyEntry}`);
  return issues;
}

function identityBundleChecksum(kind: AutoEditExecutionIdentity["kind"], rootRealPath: string,
  gitHead: string, gitTree: string, files: AutoEditExecutionFileSnapshot[],
  runtimeFiles: AutoEditExecutionFileSnapshot[], dependencyTrees: AutoEditExecutionTreeSnapshot[]) {
  return digest({ kind, rootRealPath, gitHead, gitTree,
    files: files.map((file) => ({ relativePath: file.relativePath, realPath: file.realPath,
      size: file.size, mode: file.mode, checksum: file.checksum })),
    runtimeFiles: runtimeFiles.map((file) => ({ relativePath: file.relativePath, realPath: file.realPath,
      size: file.size, mode: file.mode, checksum: file.checksum })),
    dependencyTrees: dependencyTrees.map((tree) => ({ relativePath: tree.relativePath,
      realPath: tree.realPath, fileCount: tree.fileCount, totalSize: tree.totalSize, checksum: tree.checksum })) });
}

export function compareAutoEditExecutionIdentities(before: AutoEditExecutionIdentity,
  after: AutoEditExecutionIdentity) {
  return before.schemaVersion === after.schemaVersion && before.kind === after.kind &&
    before.rootRealPath === after.rootRealPath && before.gitHead === after.gitHead &&
    before.gitTree === after.gitTree && before.bundleChecksum === after.bundleChecksum &&
    before.worktreePolicy === after.worktreePolicy && before.worktreeClean === after.worktreeClean;
}

export function autoEditExecutionIdentityFingerprintSubject(identity: AutoEditExecutionIdentity) {
  return {
    schemaVersion: identity.schemaVersion,
    kind: identity.kind,
    rootRealPath: identity.rootRealPath,
    gitHead: identity.gitHead,
    gitTree: identity.gitTree,
    worktreePolicy: identity.worktreePolicy,
    worktreeClean: identity.worktreeClean,
    bundleChecksum: identity.bundleChecksum,
  };
}

export async function captureCapCutMateExecutionIdentity(toolRoot: string, workerPath: string,
  expectedCommit: string): Promise<AutoEditExecutionIdentity> {
  const rootPath = resolve(toolRoot);
  if (!existsSync(join(rootPath, ".git"))) throw new Error(`锁定版 CapCut Mate 不存在：${rootPath}`);
  const [{ stdout: head }, { stdout: tree }, { stdout: status }] = await Promise.all([
    execFileAsync("git", ["-C", rootPath, "rev-parse", "HEAD"]),
    execFileAsync("git", ["-C", rootPath, "rev-parse", "HEAD^{tree}"]),
    execFileAsync("git", ["-C", rootPath, "status", "--porcelain=v1", "--untracked-files=all"]),
  ]);
  const gitHead = head.trim();
  const gitTree = tree.trim();
  const gitIssues = validateCapCutMateGitIdentity({
    gitHead,
    gitTree,
    worktreeStatus: status,
    expectedCommit,
  });
  if (gitIssues.length) throw new Error(gitIssues.join("；"));
  const files = [captureStableExecutionFile(workerPath, `dramaflow-worker/${basename(workerPath)}`)];
  const workerIssues = validatePinnedExecutionFiles(files, [{ relativePath: files[0].relativePath,
    checksum: CAPCUT_MATE_WORKER_EXPECTED_SHA256 }]);
  if (workerIssues.length) throw new Error(workerIssues.join("；"));
  const rootRealPath = realpathSync(rootPath);
  const uvPath = resolvePinnedCapCutMateUvExecutable();
  const pythonLinkPath = join(rootPath, ".venv", "bin", "python");
  if (!existsSync(pythonLinkPath)) throw new Error(`CapCut Mate Python 环境不存在：${pythonLinkPath}`);
  const pythonPath = realpathSync(pythonLinkPath);
  const pythonDistributionRoot = dirname(dirname(pythonPath));
  const pythonStdlibPath = join(pythonDistributionRoot, "lib", "python3.11");
  const sitePackagesPath = join(rootPath, ".venv", "lib", "python3.11", "site-packages");
  const runtimeFiles = [
    captureStableExecutionFile(uvPath, "runtime/uv"),
    captureStableExecutionFile(pythonPath, "runtime/python"),
    captureStableExecutionFile(join(rootPath, ".venv", "pyvenv.cfg"), "runtime/pyvenv.cfg"),
  ];
  const runtimeIssues = validatePinnedExecutionFiles(runtimeFiles, [
    { relativePath: "runtime/uv", checksum: CAPCUT_MATE_UV_EXPECTED_SHA256 },
    { relativePath: "runtime/python", checksum: CAPCUT_MATE_PYTHON_EXPECTED_SHA256 },
    { relativePath: "runtime/pyvenv.cfg", checksum: CAPCUT_MATE_PYVENV_EXPECTED_SHA256 },
  ]);
  if (runtimeIssues.length) throw new Error(runtimeIssues.join("；"));
  const dependencyTrees = [
    captureStableExecutionTree(pythonStdlibPath, "runtime/python-stdlib", [], ["__pycache__"]),
    captureStableExecutionTree(join(sitePackagesPath, "pymediainfo"),
      "site-packages/pymediainfo", [], ["__pycache__"]),
    captureStableExecutionTree(join(sitePackagesPath, "pymediainfo-7.0.1.dist-info"),
      "site-packages/pymediainfo-7.0.1.dist-info", [], ["__pycache__"]),
  ];
  const dependencyIssues = [
    ...validatePinnedExecutionTree(dependencyTrees[0], {
      relativePath: "runtime/python-stdlib",
      fileCount: CAPCUT_MATE_PYTHON_STDLIB_EXPECTED_FILE_COUNT,
      checksum: CAPCUT_MATE_PYTHON_STDLIB_EXPECTED_SHA256,
    }),
    ...validatePinnedExecutionTree(dependencyTrees[1], {
      relativePath: "site-packages/pymediainfo",
      fileCount: CAPCUT_MATE_PYMEDIAINFO_EXPECTED_FILE_COUNT,
      checksum: CAPCUT_MATE_PYMEDIAINFO_EXPECTED_SHA256,
    }),
    ...validatePinnedExecutionTree(dependencyTrees[2], {
      relativePath: "site-packages/pymediainfo-7.0.1.dist-info",
      fileCount: CAPCUT_MATE_PYMEDIAINFO_METADATA_EXPECTED_FILE_COUNT,
      checksum: CAPCUT_MATE_PYMEDIAINFO_METADATA_EXPECTED_SHA256,
    }),
  ];
  if (dependencyIssues.length) throw new Error(dependencyIssues.join("；"));
  return { schemaVersion: AUTO_EDIT_EXECUTION_IDENTITY_VERSION, kind: "capcut_mate_writer",
    capturedAt: now(), rootPath, rootRealPath, gitHead, gitTree,
    worktreePolicy: "clean_all_untracked", worktreeClean: true, files, runtimeFiles, dependencyTrees,
    bundleChecksum: identityBundleChecksum("capcut_mate_writer", rootRealPath, gitHead, gitTree,
      files, runtimeFiles, dependencyTrees) };
}

export async function captureJianyingSafeExecutionIdentity(mcpRoot: string,
  wrapperPath: string): Promise<AutoEditExecutionIdentity> {
  const rootPath = resolve(mcpRoot);
  if (!existsSync(join(rootPath, ".git"))) throw new Error(`jianying_safe MCP 不存在：${rootPath}`);
  const [{ stdout: head }, { stdout: tree }] = await Promise.all([
    execFileAsync("git", ["-C", rootPath, "rev-parse", "HEAD"]),
    execFileAsync("git", ["-C", rootPath, "rev-parse", "HEAD^{tree}"]),
  ]);
  const gitHead = head.trim();
  const gitTree = tree.trim();
  const files = [
    ...JIANYING_SAFE_EXPECTED_FILES.map((file) =>
      captureStableExecutionFile(join(rootPath, file.relativePath), file.relativePath)),
    captureStableExecutionFile(wrapperPath, `dramaflow-wrapper/${basename(wrapperPath)}`),
    captureStableExecutionFile(join(dirname(wrapperPath), "lib", "validate-full-clip-manifest.mjs"),
      "dramaflow-wrapper/lib/validate-full-clip-manifest.mjs"),
  ];
  const expected = [
    ...JIANYING_SAFE_EXPECTED_FILES,
    { relativePath: `dramaflow-wrapper/${basename(wrapperPath)}`,
      checksum: JIANYING_SAFE_WRAPPER_EXPECTED_SHA256 },
    { relativePath: "dramaflow-wrapper/lib/validate-full-clip-manifest.mjs",
      checksum: JIANYING_SAFE_WRAPPER_DEPENDENCY_EXPECTED_SHA256 },
  ];
  const issues = validatePinnedExecutionFiles(files, expected);
  if (issues.length) throw new Error(issues.join("；"));
  const runtimeFiles = [captureStableExecutionFile(process.execPath, "runtime/node")];
  if (process.version !== JIANYING_SAFE_NODE_EXPECTED_VERSION) {
    throw new Error(`jianying_safe Node 版本已漂移：${process.version}`);
  }
  if (runtimeFiles[0].checksum !== JIANYING_SAFE_NODE_EXPECTED_SHA256) {
    throw new Error("jianying_safe Node 可执行文件 SHA-256 已漂移");
  }
  const dependencyTrees = [captureStableExecutionTree(join(rootPath, "node_modules"),
    "node_modules", [".bin"])];
  const dependencyIssues = validatePinnedExecutionTree(dependencyTrees[0], {
    relativePath: "node_modules",
    fileCount: JIANYING_SAFE_NODE_MODULES_EXPECTED_FILE_COUNT,
    checksum: JIANYING_SAFE_NODE_MODULES_EXPECTED_SHA256,
  });
  if (dependencyIssues.length) throw new Error(dependencyIssues.join("；"));
  const rootRealPath = realpathSync(rootPath);
  return { schemaVersion: AUTO_EDIT_EXECUTION_IDENTITY_VERSION, kind: "jianying_safe_mcp",
    capturedAt: now(), rootPath, rootRealPath, gitHead, gitTree,
    worktreePolicy: "pinned_files_allow_other_changes", worktreeClean: null, files, runtimeFiles, dependencyTrees,
    bundleChecksum: identityBundleChecksum("jianying_safe_mcp", rootRealPath, gitHead, gitTree,
      files, runtimeFiles, dependencyTrees) };
}
