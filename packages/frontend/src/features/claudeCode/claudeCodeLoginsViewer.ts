import { onSignedInPersonChange } from "../../auth/session";

let watching = false;

/**
 * Calls `onViewerChange` once the person signed in to Studio changes, so the
 * logins kept for one person (claudeCodeLoginsStore.ts) never name another's.
 * The store loads this module with the controller client, once a list is
 * first asked for.
 */
export function watchClaudeCodeLoginsViewer(onViewerChange: () => void): void {
  if (watching) {
    return;
  }
  watching = true;
  onSignedInPersonChange(onViewerChange);
}
