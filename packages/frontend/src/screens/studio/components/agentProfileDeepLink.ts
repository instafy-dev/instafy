const STORAGE_KEY = "instafy.profile.agentProfileTarget.v1";

const PROFILE_TARGET_CHANGED = "instafy:agent-profile-target";

export function subscribeAgentProfileTarget(open: () => void) {
  window.addEventListener(PROFILE_TARGET_CHANGED, open);
  return () => window.removeEventListener(PROFILE_TARGET_CHANGED, open);
}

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
  const normalized = normalizeHandle(handle);
  if (normalized) writeTarget(agentId ? `${normalized}:${agentId}` : normalized);
}

export function setPendingNewAgentProfile(returnConversationId: string | null) {
  writeTarget(returnConversationId ? `:new:${returnConversationId}` : ":new");
}

// Allow the conversation to mount and the outgoing dialog to restore focus first.
export function focusAgentConversationComposer(conversationId: string) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    window.dispatchEvent(new CustomEvent("instafy:focus-composer", { detail: conversationId }));
  }));
}

function writeTarget(value: string) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(STORAGE_KEY, value);
    window.dispatchEvent(new Event(PROFILE_TARGET_CHANGED));
  } catch {
    // Ignore storage failures (private browsing, disabled storage, etc.)
  }
}

export function readPendingAgentProfileTarget(): { handle: string; agentId?: string } | { create: true; returnConversationId?: string } | null {
  if (typeof window === "undefined") return null;
  try {
    const [value, agentId, ...origin] = (window.sessionStorage?.getItem(STORAGE_KEY) ?? "").split(":");
    if (!value && agentId === "new") return { create: true, returnConversationId: origin.join(":") || undefined };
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

