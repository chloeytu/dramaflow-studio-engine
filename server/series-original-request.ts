export type OriginalApiError = Error & { status?: number; code?: string; retryAfter?: number; fatal?: boolean; retryable?: boolean };

export function originalApiError(status: number, code: string, message: string, retryAfter = 0): OriginalApiError {
  const lower = `${code} ${message}`.toLowerCase();
  let kind = code;
  if (/data_inspection_failed|inappropriate content/.test(lower)) kind = "content_policy";
  else if (lower.includes("audio format is illegal") || lower.includes("audio") && lower.includes("cannot be opened")) kind = "invalid_audio";
  else if (lower.includes("image format is illegal") || lower.includes("image") && lower.includes("cannot be opened")) kind = "invalid_image";
  else if (lower.includes("invalid video file") || lower.includes("invalidparameter") && lower.includes("video")) kind = "invalid_video";
  const billing = /arrearage|isv.out_of_service|insufficient.*balance|run out of credits|account is in good standing|allocationquota.freetieronly|account.*balance|accessdenied.unpurchased/i.test(lower);
  const fatal = billing || [401, 403, 404].includes(status);
  const nonRetryable = fatal || ["content_policy", "invalid_audio", "invalid_image", "invalid_video"].includes(kind);
  return Object.assign(new Error(`全模态模型接口失败${status ? ` HTTP ${status}` : ""}：${message || code}`), {
    status, code: kind, fatal, retryAfter: retryAfter || (status === 429 ? 60 : 0),
    retryable: !nonRetryable && [0, 408, 425, 429, 500, 502, 503, 504].includes(status),
  });
}
export function isOriginalMediaError(error: unknown) {
  return ["invalid_audio", "invalid_image", "invalid_video"].includes((error as OriginalApiError)?.code ?? "");
}
export function waitOriginalRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("用户停止")); return; }
    const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(new Error("用户停止")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
const cooldowns = new Map<string, { until: number; failures: number }>();
/** Original policy: initial + configured retries; only 429/5xx get three extra attempts.
 * No model/parameter substitution, extra analysis request, or alternative gateway. */
export async function requestWithOriginalRetries<T>(values: {
  key: string; retryCount: number; signal?: AbortSignal; request: (attempt: number) => Promise<T>; log: (message: string) => void;
}, runtime = { wait: waitOriginalRetry, now: () => Date.now() }) {
  const normalAttempts = 1 + Math.max(0, Math.min(20, Math.trunc(values.retryCount)));
  const maxAttempts = normalAttempts + 3;
  const state = cooldowns.get(values.key) ?? { until: 0, failures: 0 }; cooldowns.set(values.key, state);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (values.signal?.aborted) throw new Error("用户停止");
    if (state.until > runtime.now()) await runtime.wait(state.until - runtime.now(), values.signal);
    try {
      const result = await values.request(attempt);
      state.until = 0; state.failures = 0; return result;
    } catch (error) {
      if (values.signal?.aborted) throw new Error("用户停止");
      const e = error as OriginalApiError;
      const server = [500, 502, 503, 504].includes(e.status ?? 0), rate = e.status === 429;
      const network = e.name === "TimeoutError" || e.name === "TypeError" || /ECONNRESET|ETIMEDOUT|fetch failed/.test(e.message);
      const retryable = !e.fatal && (e.retryable === true || server || rate || network);
      state.failures = server ? state.failures + 1 : 0;
      if (state.failures >= 3) { state.until = Math.max(state.until, runtime.now() + 60_000); state.failures = 0; }
      if (rate) state.until = Math.max(state.until, runtime.now() + Math.max(15, e.retryAfter || 60) * 1000);
      if (!retryable || attempt >= ((server || rate) ? maxAttempts : normalAttempts)) throw error;
      const seconds = Math.max(15, e.retryAfter ?? 0);
      values.log(`原工具重试规则：第${attempt}次失败，${seconds}秒后重试${attempt >= normalAttempts ? "（429/服务端故障补试）" : ""}；不改变模型或提取参数`);
      await runtime.wait(seconds * 1000, values.signal);
    }
  }
  throw new Error("模型重试已耗尽");
}
