export function parseLarkCliJsonOutput(output) {
  const trimmed = String(output ?? "").trim();
  if (!trimmed) return {};
  try { return JSON.parse(trimmed); } catch { /* continue */ }

  // Some write shortcuts print a progress line before a pretty-printed JSON
  // document. Parse a document that starts on a later line before falling
  // back to line-oriented NDJSON handling.
  const starts = [];
  for (let index = 0; index < trimmed.length; index += 1) {
    if ((trimmed[index] === "{" || trimmed[index] === "[")
        && (index === 0 || trimmed[index - 1] === "\n")) {
      starts.push(index);
    }
  }
  for (const start of starts) {
    try { return JSON.parse(trimmed.slice(start)); } catch { /* keep looking */ }
  }

  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    try { return JSON.parse(line); } catch { /* keep looking */ }
  }
  return { raw: trimmed };
}
