// An agent handle as the controller accepts it: an optional @, then 1-20 letters, digits, _ or -.
export const AGENT_HANDLE = /^@?[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/;

export function normalizeAgentHandle(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const handle = value.trim();
  return AGENT_HANDLE.test(handle) ? handle.replace(/^@/, "").toLowerCase() : undefined;
}
