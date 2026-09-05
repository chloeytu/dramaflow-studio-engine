import { originalApiError } from "./series-original-request.js";

export interface OriginalResponseReceipt {
  requestId: string | null;
  model: string | null;
  finishReason: string | null;
  done: boolean;
  usage: Record<string, unknown> | null;
  rawText: string;
}
export type OriginalRequestObserver = (receipt: OriginalResponseReceipt & { attempt: number; mediaSha256?: string; mediaBytes?: number; mediaMime?: string }) => void;

/** Identical payload fields to core.api_client._request_once's Bailian branch. */
export function originalBailianPayload(model: string, content: unknown[], maxTokens = 32000) {
  return { model, messages: [{ role: "user", content }], max_tokens: maxTokens,
    modalities: ["text"], stream: true, stream_options: { include_usage: true }, enable_thinking: false };
}

/** Collect text without rewriting it. Usage is observed locally, never a second request. */
export async function readOriginalResponse(response: Response, signal?: AbortSignal): Promise<OriginalResponseReceipt> {
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 1000); let code = "", message = detail;
    try { const parsed = JSON.parse(detail); code = String(parsed.error?.code ?? parsed.code ?? ""); message = String(parsed.error?.message ?? parsed.message ?? detail); } catch { /* HTTP text response */ }
    throw originalApiError(response.status, code, message, Number(response.headers.get("retry-after")) || 0);
  }
  if (!response.body) throw new Error("全模态接口返回空响应");
  const receipt: OriginalResponseReceipt = { requestId: response.headers.get("x-request-id"), model: null, finishReason: null, done: false, usage: null, rawText: "" };
  const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = "";
  try {
    stream: while (true) {
      if (signal?.aborted) throw new Error("用户停止");
      const { done, value } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() ?? "";
      if (done && buffer) { lines.push(buffer); buffer = ""; }
      for (const raw of lines) {
        const line = raw.trim(); if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim(); if (!payload) continue;
        if (payload === "[DONE]") { receipt.done = true; break stream; }
        let data; try { data = JSON.parse(payload); } catch { continue; }
        if (data.error) throw originalApiError(0, String(data.error.code ?? data.error.type ?? ""), data.error.message ?? "接口流式响应错误");
        receipt.requestId = data.id ?? receipt.requestId; receipt.model = data.model ?? receipt.model;
        if (data.usage && typeof data.usage === "object") receipt.usage = data.usage;
        const choice = data.choices?.[0]; receipt.finishReason = choice?.finish_reason ?? receipt.finishReason;
        const content = choice?.delta?.content ?? choice?.message?.content;
        if (typeof content === "string") receipt.rawText += content;
        else if (Array.isArray(content)) for (const item of content) if (typeof item?.text === "string") receipt.rawText += item.text;
      }
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  if (!receipt.rawText.trim()) throw originalApiError(0, "empty_response", "接口返回空剧本文本");
  return receipt;
}
