import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { APP_DATA_DIR, now } from "./config.js";
import { ControlCenter, SENSITIVE_PATH_PATTERN } from "./control-center.js";

interface TransferManifestItem {
  assetId: string;
  version: number;
  checksum: string;
  kind: string;
  archivePath: string;
  originalName: string;
  size: number;
}

interface TransferManifest {
  schemaVersion: 1;
  packageId: string;
  commandId: string | null;
  sourceHostId: string;
  targetHostId: string;
  createdAt: string;
  expiresAt: string;
  items: TransferManifestItem[];
}

function sha256(value: Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function safeSegment(value: string) {
  return value.replace(/[^\p{Letter}\p{Number}._-]+/gu, "_").slice(0, 120) || "asset";
}

function inside(parent: string, child: string) {
  const root = resolve(parent);
  const candidate = resolve(child);
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

export function createAssetTransferPackage(
  control: ControlCenter,
  input: {
    commandId?: string | null;
    sourceHostId: string;
    targetHostId: string;
    assetIds: string[];
    retentionDays?: number;
    maximumBytes?: number;
  },
) {
  if (!input.assetIds.length) throw new Error("临时素材包至少需要一个资产");
  const packageId = randomUUID();
  const createdAt = now();
  const expiresAt = new Date(
    Date.now() + (input.retentionDays ?? 7) * 24 * 60 * 60_000,
  ).toISOString();
  const entries: Record<string, Uint8Array> = {};
  const items: TransferManifestItem[] = [];
  let totalBytes = 0;
  for (const [index, assetId] of [...new Set(input.assetIds)].entries()) {
    const replica = control.listAssetReplicas({
      assetId,
      hostId: input.sourceHostId,
      state: "available",
    })[0];
    if (!replica) throw new Error(`源主机缺少可用资产：${assetId}`);
    if (SENSITIVE_PATH_PATTERN.test(replica.localPath)) {
      throw new Error(`资产路径疑似包含凭据或登录态，禁止打包：${assetId}`);
    }
    if (!existsSync(replica.localPath)) throw new Error(`资产文件不存在：${assetId}`);
    const bytes = new Uint8Array(readFileSync(replica.localPath));
    const checksum = sha256(bytes);
    if (checksum !== replica.checksum) {
      control.registerAssetReplica({ ...replica, state: "invalid", verifiedAt: null });
      throw new Error(`资产校验和发生变化，已阻断传输：${assetId}`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > (input.maximumBytes ?? 512 * 1024 * 1024)) {
      throw new Error("临时素材包超过 512MB 安全上限，请拆分任务或减少参考素材");
    }
    const originalName = basename(replica.localPath);
    const archivePath = `assets/${String(index + 1).padStart(3, "0")}-${safeSegment(originalName)}`;
    entries[archivePath] = bytes;
    items.push({
      assetId,
      version: replica.version,
      checksum,
      kind: replica.kind,
      archivePath,
      originalName,
      size: bytes.byteLength,
    });
  }
  const manifest: TransferManifest = {
    schemaVersion: 1,
    packageId,
    commandId: input.commandId ?? null,
    sourceHostId: input.sourceHostId,
    targetHostId: input.targetHostId,
    createdAt,
    expiresAt,
    items,
  };
  entries["manifest.json"] = strToU8(`${JSON.stringify(manifest, null, 2)}\n`);
  const archive = zipSync(entries, { level: 0 });
  const outputDir = join(APP_DATA_DIR, "control", "transfers");
  mkdirSync(outputDir, { recursive: true });
  const outputPath = join(outputDir, `${packageId}.zip`);
  writeFileSync(outputPath, archive, { flag: "wx" });
  const transfer = control.createTransferRecord({
    id: packageId,
    commandId: input.commandId ?? null,
    sourceHostId: input.sourceHostId,
    targetHostId: input.targetHostId,
    localPath: outputPath,
    manifest: manifest as unknown as Record<string, unknown>,
    checksum: sha256(archive),
    expiresAt,
  });
  control.addProgress({
    subjectType: "transfer",
    subjectId: packageId,
    kind: "stage_completed",
    hostId: input.sourceHostId,
    current: items.length,
    total: items.length,
    message: `已准备 ${items.length} 个资产的飞书临时中转包`,
    metadata: { totalBytes, expiresAt },
  });
  return transfer;
}

export function inspectAssetTransferPackage(
  control: ControlCenter,
  transferId: string,
  packagePath?: string,
) {
  const transfer = control.getTransfer(transferId);
  if (!transfer) throw new Error("临时素材包不存在");
  const path = packagePath ?? transfer.localPath;
  if (!existsSync(path)) throw new Error("临时素材包文件不存在");
  const archive = new Uint8Array(readFileSync(path));
  if (sha256(archive) !== transfer.checksum) throw new Error("临时素材包整体校验和不匹配");
  const entries = unzipSync(archive);
  const manifestBytes = entries["manifest.json"];
  if (!manifestBytes) throw new Error("临时素材包缺少 manifest.json");
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8")) as TransferManifest;
  if (manifest.schemaVersion !== 1 || manifest.packageId !== transferId) {
    throw new Error("临时素材包清单版本或包ID不匹配");
  }
  if (manifest.targetHostId !== transfer.targetHostId) throw new Error("临时素材包目标主机不匹配");
  for (const item of manifest.items) {
    if (!/^assets\/[\p{Letter}\p{Number}._-]+$/u.test(item.archivePath)) {
      throw new Error(`临时素材包包含不安全路径：${item.archivePath}`);
    }
    const bytes = entries[item.archivePath];
    if (!bytes || bytes.byteLength !== item.size || sha256(bytes) !== item.checksum) {
      throw new Error(`临时素材包资产校验失败：${item.assetId}`);
    }
  }
  return { transfer, manifest, entries, packagePath: path };
}

export function installAssetTransferPackage(
  control: ControlCenter,
  input: {
    transferId: string;
    targetHostId: string;
    packagePath?: string;
    targetRoot: string;
  },
) {
  const inspection = inspectAssetTransferPackage(control, input.transferId, input.packagePath);
  if (inspection.transfer.targetHostId !== input.targetHostId) throw new Error("当前主机不是素材包目标主机");
  mkdirSync(input.targetRoot, { recursive: true });
  const installed: Array<{ assetId: string; path: string; checksum: string }> = [];
  for (const item of inspection.manifest.items) {
    const directory = join(input.targetRoot, safeSegment(item.assetId), `v${item.version}`);
    const destination = join(directory, safeSegment(item.originalName));
    if (!inside(input.targetRoot, destination)) throw new Error("目标资产路径越界");
    mkdirSync(directory, { recursive: true });
    const bytes = inspection.entries[item.archivePath];
    if (existsSync(destination)) {
      const existing = new Uint8Array(readFileSync(destination));
      if (sha256(existing) !== item.checksum) {
        throw new Error(`目标路径已有不同内容，禁止覆盖：${destination}`);
      }
    } else {
      const temporary = `${destination}.${randomUUID()}.partial`;
      writeFileSync(temporary, bytes, { flag: "wx" });
      renameSync(temporary, destination);
    }
    control.registerAssetReplica({
      assetId: item.assetId,
      version: item.version,
      checksum: item.checksum,
      hostId: input.targetHostId,
      localPath: destination,
      kind: item.kind,
      state: "available",
      verifiedAt: now(),
    });
    installed.push({ assetId: item.assetId, path: destination, checksum: item.checksum });
  }
  control.updateTransfer(input.transferId, { status: "verified", verifiedAt: now() });
  control.addProgress({
    subjectType: "transfer",
    subjectId: input.transferId,
    kind: "completed",
    hostId: input.targetHostId,
    current: installed.length,
    total: installed.length,
    message: `素材包已校验并登记 ${installed.length} 个本地主机副本`,
  });
  return { transfer: control.getTransfer(input.transferId), installed };
}
