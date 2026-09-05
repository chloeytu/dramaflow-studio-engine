import { verifyControlEnvelope } from "./control-envelope.mjs";

export const EXECUTED_ASSIGNMENT_STATUSES = new Set(["completed", "failed", "blocked"]);

export function verifyExecutedAssignmentEntry({
  entry,
  commandId,
  baseToken,
  hostId,
  secret,
}) {
  if (!entry || typeof entry !== "object") {
    return { ok: false, error: "本地终态账本记录缺失" };
  }
  const body = entry.resultBody;
  if (!body || typeof body !== "object") {
    return { ok: false, error: "本地终态账本缺少结果正文" };
  }
  if (entry.commandId !== commandId || body.commandId !== commandId) {
    return { ok: false, error: "本地终态账本命令ID不匹配" };
  }
  if (!/^[0-9a-f]{64}$/i.test(String(entry.assignmentBodySha256 ?? ""))
      || body.assignmentBodySha256 !== entry.assignmentBodySha256) {
    return { ok: false, error: "本地终态账本派单摘要无效" };
  }
  if (body.baseToken !== baseToken || body.assignedHostId !== hostId
      || !EXECUTED_ASSIGNMENT_STATUSES.has(body.status)) {
    return { ok: false, error: "本地终态账本的Base、主机或状态不匹配" };
  }
  const verification = verifyControlEnvelope({
    kind: "result",
    body,
    envelope: entry.resultEnvelope,
    secret,
    allowExpired: true,
  });
  if (!verification.ok) {
    return { ok: false, error: `本地终态账本签名无效：${verification.error}` };
  }
  return { ok: true, error: null, entry };
}
