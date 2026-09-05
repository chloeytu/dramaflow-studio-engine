export function requestHeaders(init?: RequestInit): HeadersInit {
  const hasBody = init?.body != null;
  const isFormData = init?.body instanceof FormData;
  return {
    ...(hasBody && !isFormData
      ? { "Content-Type": "application/json" }
      : {}),
    ...init?.headers,
  };
}
