import { requestHeaders } from "../../shared/http";

export async function builderApi<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`http://127.0.0.1:4317/api/writing/projects/${path}`, { ...init, headers: requestHeaders(init) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `请求失败：${response.status}`);
  return data;
}
