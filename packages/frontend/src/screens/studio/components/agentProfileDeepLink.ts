const STORAGE_KEY = "instafy.profile.agentProfileTarget.v1";

function normalizeHandle(handle: string): string | null {
  const trimmed = handle.trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  const lower = normalized.trim().toLowerCase();
  return lower ? lower : null;
}

// A historical turn can outlive an agent. Bind those links to its ID so
// opening Your AI can never edit a new agent that took the same handle.
export function setPendingAgentProfileTarget(handle: string, agentId?: string) {
  if (typeof window === "undefined") return;
  const normalized = normalizeHandle(handle);
  if (!normalized) return;
  try {
    window.sessionStorage?.setItem(STORAGE_KEY, agentId ? `${normalized}:${agentId}` : normalized);
  } catch {
    // Ignore storage failures (private browsing, disabled storage, etc.)
  }
}

export function readPendingAgentProfileTarget(): { handle: string; agentId?: string } | null {
  if (typeof window === "undefined") return null;
  try {
    const [value, agentId] = (window.sessionStorage?.getItem(STORAGE_KEY) ?? "").split(":");
    const handle = normalizeHandle(value ?? "");
    return handle ? { handle, agentId } : null;
  } catch {
    return null;
  }
}

export function clearPendingAgentProfileTarget() {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

