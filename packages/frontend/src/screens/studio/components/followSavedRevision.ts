import { controllerClient } from "../../../sdk/instafy";
import { WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS } from "../../../services/runtimeController/workspaceSave";

interface SavedCheckout {
  projectId: string;
  runtimeId: string;
  originId: string;
  saved: string;
}

type Outcome = "current" | "blocked" | "failed";
const following = new Map<string, Promise<Outcome>>();

/** Chat Undo and a map's Git event can arrive in either order. The checkout
 * follows main once, even if the other view is still verifying the files. */
export function followSavedRevision(target: SavedCheckout): Promise<Outcome> {
  const { projectId, runtimeId, originId, saved } = target;
  const key = JSON.stringify([projectId, runtimeId, originId, saved]);
  const existing = following.get(key);
  if (existing) return existing;

  // Never send paths for an older machine to discard. With "saved" the
  // origin computes the changed files itself and protects local edits.
  const request = controllerClient.workspace.git.revertPaths({
    projectId, runtimeId, originId, saved, paths: [], routing: "default",
    leaseConflictRetryDelayMs: WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS,
  }).then((result): Outcome => {
    if (!result?.ok || result.originId !== originId) return "failed";
    return result.moved === true ? "current" : result.moved === false ? "blocked" : "failed";
  }).catch((): Outcome => "failed");
  following.set(key, request);
  void request.then(outcome => {
    // Keep only the confirmation briefly. Never cache a conflict or failure.
    if (outcome === "current") setTimeout(() => following.delete(key), 5_000);
    else following.delete(key);
  });
  return request;
}
