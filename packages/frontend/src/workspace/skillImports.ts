import type { ControllerConversationMessage } from "../sdk/instafy";
import { isRecord } from "../utils/isRecord";

const imported = "instafy:skills-imported";

// A setup can run for minutes after the import. Its first report precedes
// the checkpoint, and a workspace.commit can belong to any run in the space.
// Keep only the run id until the turn ends. Updates and older workers can
// supply just the final artifacts. In every case the files decide what's there.
export function trackSkillImports(projectId: string) {
  const runs = new Map<string, "waiting" | "checked">();
  const notify = () => window.dispatchEvent(new CustomEvent(imported, { detail: { projectId } }));
  return {
    message({ role, metadata, runId }: ControllerConversationMessage) {
      if (role !== "assistant" || metadata?.source !== "agent") return;
      const { details, artifacts } = metadata;
      if (runId && runs.get(runId) === "checked") return;
      if (runId && metadata.kind === "update" && isRecord(details)) {
        if (details.kind === "skills/import") {
          runs.set(runId, "waiting");
          return;
        }
        // Only the checkpoint result carries gitSyncStatus. “Applying” is too early.
        if (details.kind !== "workspace_commit" || !details.gitSyncStatus || !runs.has(runId)) return;
      } else if (!Array.isArray(artifacts) || !artifacts.some(item => item?.kind === "skills/import")) {
        return;
      }
      if (runId) runs.set(runId, "checked");
      notify();
    },
    finish(runId: string) {
      if (runs.get(runId) === "waiting") notify();
      runs.delete(runId);
    },
    reset: () => runs.clear(),
  };
}

// The stream has no replay. Re-read after a gap, and let the full Skills
// panel also follow manual edits and older project-less save notifications.
export function onSkillsChanged(projectId: string | null, refresh: () => void, includeCommits = false) {
  if (!projectId || typeof window === "undefined") return;
  const events = [imported, "instafy:controller-stream-reconnected"];
  if (includeCommits) events.push("instafy:workspace-commit");
  function receive(event: Event) {
    const id = (event as CustomEvent<{ projectId?: string }>).detail?.projectId;
    if (id === projectId || (!id && event.type === "instafy:workspace-commit")) refresh();
  }
  for (const name of events) window.addEventListener(name, receive);
  return () => {
    for (const name of events) window.removeEventListener(name, receive);
  };
}
