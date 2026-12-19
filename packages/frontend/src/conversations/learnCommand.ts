// Mirror the runtime's command boundary. Validate before queuing so the
// composer keeps unsupported requests, even when the runtime is older.
export function parseLearnCommand(prompt: string): "learn" | "invalid" | null {
  const text = prompt.trim();
  if (!/^\/learn(?=$|[\s:])/i.test(text)) return null;
  const rest = text.slice("/learn".length).trim();
  if (!rest) return "learn";
  const args = rest.replace(/^:/, "").trim();
  return /^(?:[0-9]+|(?:apply|collect):?(?:\s+[0-9]+)?)$/i.test(args) ? "learn" : "invalid";
}
