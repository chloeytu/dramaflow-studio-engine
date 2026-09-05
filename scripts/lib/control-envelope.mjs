import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const CONTROL_ENVELOPE_VERSION = 1;
export const CONTROL_ENVELOPE_MAX_TTL_MS = Object.freeze({
  assignment: 5 * 60_000,
  leader: 2 * 60_000,
  host_heartbeat: 2 * 60_000,
  result: 7 * 24 * 60 * 60_000,
});
export const CONTROL_ENVELOPE_MAX_FUTURE_SKEW_MS = 2 * 60_000;

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, item]) => [key, canonicalValue(item)]),
    );
  }
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

export function controlKeyId(secret) {
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

export function controlBodyDigest(body) {
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

function signaturePayload(envelope, kind, body) {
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

export function createControlEnvelope({
  kind,
  body,
  secret,
  issuedAt = new Date().toISOString(),
  ttlMs,
  keyId = controlKeyId(secret),
}) {
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("控制面签名密钥必须至少32字节");
  }
  const issuedTime = Date.parse(issuedAt);
  if (!Number.isFinite(issuedTime)) throw new Error("控制凭证签发时间无效");
  const maxTtlMs = CONTROL_ENVELOPE_MAX_TTL_MS[kind];
  const effectiveTtlMs = ttlMs ?? maxTtlMs;
  if (!Number.isFinite(effectiveTtlMs) || effectiveTtlMs <= 0 || !maxTtlMs || effectiveTtlMs > maxTtlMs) {
    throw new Error(`控制凭证 ${kind} 有效期超出安全上限`);
  }
  const envelope = {
    version: CONTROL_ENVELOPE_VERSION,
    keyId,
    issuedAt: new Date(issuedTime).toISOString(),
    expiresAt: new Date(issuedTime + effectiveTtlMs).toISOString(),
    bodySha256: controlBodyDigest(body),
  };
  return {
    ...envelope,
    signature: createHmac("sha256", secret)
      .update(canonicalJson(signaturePayload(envelope, kind, body)))
      .digest("hex"),
  };
}

export function parseControlEnvelope(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value ?? ""));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function verifyControlEnvelope({
  kind,
  body,
  envelope: input,
  secret,
  now = Date.now(),
  allowExpired = false,
}) {
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    return { ok: false, error: "控制面签名密钥缺失或少于32字节", envelope: null };
  }
  const envelope = parseControlEnvelope(input);
  if (!envelope || envelope.version !== CONTROL_ENVELOPE_VERSION) {
    return { ok: false, error: "控制凭证缺失或版本不受支持", envelope };
  }
  if (envelope.keyId !== controlKeyId(secret)) {
    return { ok: false, error: "控制凭证密钥ID不匹配", envelope };
  }
  const issuedTime = Date.parse(String(envelope.issuedAt ?? ""));
  const expiresTime = Date.parse(String(envelope.expiresAt ?? ""));
  if (!Number.isFinite(issuedTime) || !Number.isFinite(expiresTime) || expiresTime <= issuedTime) {
    return { ok: false, error: "控制凭证时间窗口无效", envelope };
  }
  const maxTtlMs = CONTROL_ENVELOPE_MAX_TTL_MS[kind];
  if (!maxTtlMs || expiresTime - issuedTime > maxTtlMs) {
    return { ok: false, error: `控制凭证 ${kind} 有效期超出安全上限`, envelope };
  }
  if (issuedTime > now + CONTROL_ENVELOPE_MAX_FUTURE_SKEW_MS) {
    return { ok: false, error: "控制凭证签发时间超前过多", envelope };
  }
  if (!allowExpired && expiresTime <= now) {
    return { ok: false, error: "控制凭证已过期", envelope };
  }
  const bodySha256 = controlBodyDigest(body);
  if (envelope.bodySha256 !== bodySha256) {
    return { ok: false, error: "控制凭证正文摘要不匹配", envelope };
  }
  const expected = createHmac("sha256", secret)
    .update(canonicalJson(signaturePayload(envelope, kind, body)))
    .digest();
  let actual;
  try { actual = Buffer.from(String(envelope.signature ?? ""), "hex"); }
  catch { actual = Buffer.alloc(0); }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, error: "控制凭证签名无效", envelope };
  }
  return { ok: true, error: null, envelope };
}
