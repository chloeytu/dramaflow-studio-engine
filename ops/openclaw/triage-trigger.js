const result = await tools.call("exec", {
  command:
    "/opt/homebrew/bin/node scripts/openclaw-ops.mjs triage-status",
  cwd: "/Volumes/Six/自动化工作流",
});
const output = String(
  result?.result?.details?.aggregated ??
    result?.result?.details?.stdout ??
    result?.result?.stdout ??
    result?.stdout ??
    result?.output ??
    (typeof result === "string" ? result : ""),
).trim();
let status = {};
try {
  status = JSON.parse(output);
} catch {
  status = { pending: false, sourceSignature: "status-unavailable" };
}
json({
  fire: status.pending === true,
  message: `DramaFlow inbox sourceSignature=${status.sourceSignature ?? "unknown"}`,
  state: {
    sourceSignature: status.sourceSignature ?? null,
    checkedAt: status.checkedAt ?? null,
  },
});
