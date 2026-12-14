import { isLayoutUuid } from "../services/runtimeController/conversationLayoutContract";
import { getSitePreview, sitePreviewProblem } from "../services/runtimeController/previews";
import { createControllerReadBudget } from "../services/runtimeController/readBudget";
import { fromConversationLayoutWire, type ConversationLayoutWire } from "./conversationLayoutWire";
import { DEFAULT_CONVERSATION_SURFACES, type ConversationSurfaces } from "./conversationSurfaces";

// Keep only a short plain label. A site may put an address or viewer label in its name.
function previewTitle(value: unknown): string {
  if (typeof value !== "string" || value.length > 120 || !/^[\p{L}\p{M}\p{N} ,’'&()—–·-]+$/u.test(value) ||
      /\bp-[a-z0-9-]+--[a-z0-9-]+/i.test(value)) return "Preview";
  return value.trim().replace(/ +/g, " ") || "Preview";
}

/** Check preview visibility before applying a saved layout. File contents stay with the file viewer. */
export async function resolveConversationLayout(
  projectId: string, layout: ConversationLayoutWire | null, signal: AbortSignal,
): Promise<ConversationSurfaces> {
  signal.throwIfAborted();
  const state = fromConversationLayoutWire(layout);
  if (!state || !isLayoutUuid(projectId)) throw new Error("Invalid saved conversation layout.");
  if (!state.previews.length) return state;

  const budget = createControllerReadBudget(signal);
  try {
    const records = await budget.wait(() => Promise.allSettled(state.previews.map(view =>
      getSitePreview(projectId, view.previewId, budget.signal, { fresh: true }))));
    const previews = state.previews.flatMap((view, index) => {
      const result = records[index];
      if (result.status === "rejected") {
        const problem = sitePreviewProblem(result.reason);
        if (problem === "missing" || problem === "no_access") return [];
        throw new Error("Could not check the saved previews.");
      }
      // The GET is scoped to the project. Current controllers echo only the preview ID.
      const record = result.value;
      if (record.previewId !== view.previewId || ("projectId" in record && record.projectId !== projectId)) {
        throw new Error("The preview does not match the saved view.");
      }
      return [{ ...view, title: previewTitle(record.title) }];
    });
    if (state.resourceId.startsWith("preview:") && !previews.some(view => view.id === state.resourceId)) {
      // A split pane would otherwise reveal another view when the selected preview is gone.
      return { ...state, previews, activeId: "chat", resourceId: DEFAULT_CONVERSATION_SURFACES.resourceId,
        split: false, artifactId: state.artifactId === null ? null : undefined };
    }
    return { ...state, previews };
  } finally {
    budget.dispose();
  }
}
