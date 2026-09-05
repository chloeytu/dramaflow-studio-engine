import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, join } from "node:path";

const MIN_SECRET_BYTES = 32;
const MAX_SECRET_BYTES = 4096;
const DEFAULT_APP_DATA = join(homedir(), "Library", "Application Support", "DramaFlow");

function usage() {
  return [
    "用法：node scripts/init-control-signing-key.mjs [--import-file <path>]",
    "",
    "不传参时生成新密钥；--import-file 从本地安全文件导入。",
    "目标目录可通过 DRAMAFLOW_DATA_DIR 指定。",
    "命令不接受明文 --secret，避免密钥进入 shell 历史。",
  ].join("\n");
}

function parseArgs(argv) {
  const result = { importFile: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      result.help = true;
      continue;
    }
    if (argument === "--import-file") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("--import-file 需要一个本地文件路径");
      if (result.importFile) throw new Error("--import-file 只能指定一次");
      result.importFile = resolve(value);
      index += 1;
      continue;
    }
    throw new Error(`未知参数：${argument}`);
  }
  return result;
}

function normalizeSecret(value, source) {
  const secret = String(value).trim();
  const byteLength = Buffer.byteLength(secret, "utf8");
  if (byteLength < MIN_SECRET_BYTES) {
    throw new Error(`${source}的密钥少于 ${MIN_SECRET_BYTES} 字节`);
  }
  if (byteLength > MAX_SECRET_BYTES) {
    throw new Error(`${source}的密钥超过 ${MAX_SECRET_BYTES} 字节，请确认没有误选其他文件`);
  }
  return secret;
}

async function ensureSecureDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const before = await lstat(directory);
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw new Error(`密钥目录不是可信的普通目录：${directory}`);
  }
  await chmod(directory, 0o700);
  const after = await lstat(directory);
  if ((after.mode & 0o777) !== 0o700) throw new Error(`无法将密钥目录设为 0700：${directory}`);
}

async function validateExistingKey(keyPath) {
  const info = await lstat(keyPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`已有密钥路径不是可信的普通文件：${keyPath}`);
  }
  await chmod(keyPath, 0o600);
  const secured = await lstat(keyPath);
  if ((secured.mode & 0o777) !== 0o600) throw new Error(`无法将密钥文件设为 0600：${keyPath}`);
  const secret = normalizeSecret(await readFile(keyPath, "utf8"), "已有文件");
  return { action: "validated", secret };
}

async function createKeyFile(keyPath, secret, action) {
  let handle;
  try {
    handle = await open(keyPath, "wx", 0o600);
    await handle.writeFile(`${secret}\n`, { encoding: "utf8" });
    await handle.sync();
  } catch (error) {
    if (error?.code === "EEXIST") {
      const existing = await validateExistingKey(keyPath);
      if (action === "imported" && existing.secret !== secret) {
        throw new Error("目标已有不同密钥；为防止主机指纹被静默替换，未覆盖原文件");
      }
      return existing;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
  await chmod(keyPath, 0o600);
  return { action, secret };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  process.umask(0o077);
  const appData = resolve(process.env.DRAMAFLOW_DATA_DIR?.trim() || DEFAULT_APP_DATA);
  const keyPath = join(appData, "control-signing.key");
  await ensureSecureDirectory(appData);

  let candidate;
  let action = "generated";
  if (args.importFile) {
    const sourceInfo = await lstat(args.importFile);
    if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile()) {
      throw new Error(`导入源必须是普通本地文件：${args.importFile}`);
    }
    if ((sourceInfo.mode & 0o077) !== 0) {
      throw new Error(`导入源允许组或其他用户访问；请先执行 chmod 600：${args.importFile}`);
    }
    candidate = normalizeSecret(await readFile(args.importFile, "utf8"), "导入文件");
    action = "imported";
  } else {
    candidate = randomBytes(48).toString("base64url");
  }

  const result = await createKeyFile(keyPath, candidate, action);
  const fingerprint = createHash("sha256").update(result.secret, "utf8").digest("hex");
  const labels = { generated: "已生成", imported: "已导入", validated: "已验证已有密钥" };
  process.stdout.write([
    `状态：${labels[result.action]}`,
    `路径：${keyPath}`,
    `SHA256 指纹：${fingerprint}`,
    "权限：目录 0700，文件 0600",
  ].join("\n") + "\n");
}

main().catch((error) => {
  process.stderr.write(`初始化控制面签名密钥失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
