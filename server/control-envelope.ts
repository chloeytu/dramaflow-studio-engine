import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { APP_DATA_DIR } from "./config.js";

export type ControlEnvelopeKind = "assignment" | "result" | "leader" | "host_heartbeat";

export interface ControlEnvelope {
  version: number;
  keyId: string;
  issuedAt: string;
  expiresAt: string;
  bodySha256: string;
  signature: string;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, item]) => [key, canonicalValue(item)]),
    );
  }
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value;
}

export function canonicalControlJson(value: unknown) {
  return JSON.stringify(canonicalValue(value));
}

export function controlBodyDigest(body: unknown) {
  return createHash("sha256").update(canonicalControlJson(body)).digest("hex");
}

function controlKeyId(secret: string) {
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

function signaturePayload(envelope: ControlEnvelope, kind: ControlEnvelopeKind, body: unknown) {
  return {
    version: envelope.version,
    keyId: envelope.keyId,
    kind,
    issuedAt: envelope.issuedAt,
    expiresAt: envelope.expiresAt,
    bodySha256: envelope.bodySha256,
    body,
  };
}

export function readControlSigningSecret() {
  const inline = process.env.DRAMAFLOW_CONTROL_SIGNING_SECRET?.trim();
  if (inline) {
    if (Buffer.byteLength(inline, "utf8") < 32) throw new Error("控制面签名密钥必须至少32字节");
    return inline;
  }
  const keyPath = process.env.DRAMAFLOW_CONTROL_SIGNING_KEY_FILE?.trim()
    || join(APP_DATA_DIR, "control-signing.key");
  if (!existsSync(keyPath)) throw new Error("控制面签名密钥未配置");
  if (process.platform !== "win32" && (statSync(keyPath).mode & 0o077) !== 0) {
    throw new Error("控制面签名密钥文件权限必须为0600");
  }
  const secret = readFileSync(keyPath, "utf8").trim();
  if (Buffer.byteLength(secret, "utf8") < 32) throw new Error("控制面签名密钥必须至少32字节");
  return secret;
}

export function verifyControlEnvelope(input: {
  kind: ControlEnvelopeKind;
  body: unknown;
  envelope: unknown;
  allowExpired?: boolean;
  now?: number;
}) {
  const envelope = input.envelope as Partial<ControlEnvelope> | null;
  if (!envelope || envelope.version !== 1) throw new Error("控制凭证缺失或版本不受支持");
  const issuedTime = Date.parse(String(envelope.issuedAt ?? ""));
  const expiresTime = Date.parse(String(envelope.expiresAt ?? ""));
  if (!Number.isFinite(issuedTime) || !Number.isFinite(expiresTime) || expiresTime <= issuedTime) {
    throw new Error("控制凭证时间窗口无效");
  }
  const currentTime = input.now ?? Date.now();
  if (issuedTime > currentTime + 120_000) throw new Error("控制凭证签发时间超出允许的时钟偏差");
  const maximumTtl = input.kind === "assignment"
    ? 5 * 60_000
    : input.kind === "leader" || input.kind === "host_heartbeat"
      ? 2 * 60_000
      : 7 * 24 * 60 * 60_000;
  if (expiresTime - issuedTime > maximumTtl) throw new Error("控制凭证有效期超过该类型允许上限");
  if (!input.allowExpired && expiresTime <= currentTime) throw new Error("控制凭证已过期");
  const secret = readControlSigningSecret();
  if (envelope.keyId !== controlKeyId(secret)) throw new Error("控制凭证密钥ID不匹配");
  const bodySha256 = controlBodyDigest(input.body);
  if (envelope.bodySha256 !== bodySha256) throw new Error("控制凭证正文摘要不匹配");
  const completeEnvelope = envelope as ControlEnvelope;
  const expected = createHmac("sha256", secret)
    .update(canonicalControlJson(signaturePayload(completeEnvelope, input.kind, input.body)))
    .digest();
  const actual = Buffer.from(String(envelope.signature ?? ""), "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error("控制凭证签名无效");
  }
  return completeEnvelope;
}

export function assignmentEnvelopeBody(input: {
  baseToken: string;
  commandId: string;
  requestedBy: string;
  action: string;
  risk: string;
  projectId?: string | null;
  episodeNumbers?: number[];
  taskIds?: string[];
  platform?: string | null;
  accountId?: string | null;
  requestedHostId?: string | null;
  assignedHostId: string;
  leaderEpoch: number;
  requiresApproval: boolean;
  payload?: Record<string, unknown>;
  approvalEvidence?: unknown;
}) {
  return {
    baseToken: input.baseToken,
    commandId: input.commandId,
    requestedBy: input.requestedBy,
    action: input.action,
    risk: input.risk,
    projectId: input.projectId ?? null,
    episodeNumbers: (input.episodeNumbers ?? []).map(Number),
    taskIds: (input.taskIds ?? []).map(String),
    platform: input.platform ?? null,
    accountId: input.accountId ?? null,
    requestedHostId: input.requestedHostId ?? null,
    assignedHostId: input.assignedHostId,
    leaderEpoch: Number(input.leaderEpoch),
    requiresApproval: Boolean(input.requiresApproval),
    payload: input.payload ?? {},
    approvalEvidence: input.approvalEvidence ?? null,
  };
}

export function resultEnvelopeBody(input: {
  baseToken: string;
  assignmentBodySha256: string;
  commandId: string;
  assignedHostId: string;
  leaderEpoch: number;
  status: string;
  result?: Record<string, unknown> | null;
  errorMessage?: string | null;
}) {
  return {
    baseToken: input.baseToken,
    assignmentBodySha256: input.assignmentBodySha256,
    commandId: input.commandId,
    assignedHostId: input.assignedHostId,
    leaderEpoch: Number(input.leaderEpoch),
    status: input.status,
    result: input.result ?? null,
    errorMessage: input.errorMessage ?? null,
  };
}

export function hostHeartbeatEnvelopeBody(input: {
  baseToken: string;
  hostId: string;
  name: string;
  role: string;
  status: string;
  capabilities: unknown;
  activeLoad: number;
  leaderEpoch: number;
  heartbeatAt: string;
}) {
  return {
    baseToken: input.baseToken,
    hostId: input.hostId,
    name: input.name,
    role: input.role,
    status: input.status,
    capabilities: input.capabilities,
    activeLoad: Number(input.activeLoad),
    leaderEpoch: Number(input.leaderEpoch),
    heartbeatAt: input.heartbeatAt,
  };
}
