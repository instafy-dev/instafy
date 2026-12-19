import { readStorageValue, writeStorageValue } from "../../../utils/trimmedLocalStorage";

function reviewerKey(userId: string | null, projectId: string | null) {
  return userId && projectId ? `instafy:reviewer:${userId}:${projectId}` : null;
}

// Creating an agent from chat is a hint for this tab. Only sending a
// review request establishes a preference across visits.
export function suggestCreatedReviewer(userId: string, projectId: string | null, agentId: string) {
  const key = reviewerKey(userId, projectId);
  if (!key) return;
  try {
    window.sessionStorage.setItem(key, agentId);
  } catch {
    // Storage may be disabled.
  }
}

export function rememberReviewer(userId: string | null, projectId: string | null, agentId: string) {
  const key = reviewerKey(userId, projectId);
  if (key) writeStorageValue(key, agentId);
}

export function preferredReviewers(
  userId: string | null,
  projectId: string | null,
  profiles: ReadonlyMap<string, { handle: string }>,
): string[] {
  const key = reviewerKey(userId, projectId);
  if (!key) return [];
  const ids = [readStorageValue(key)];
  try {
    ids.push(window.sessionStorage.getItem(key));
  } catch {
    // The persistent preference can still be available.
  }
  // Resolve current handles from the live roster, including after a rename.
  return ids.flatMap(id => {
    const profile = id && profiles.get(id);
    return profile ? [profile.handle] : [];
  });
}
