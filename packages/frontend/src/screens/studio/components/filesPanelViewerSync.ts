import type { ViewerState } from "./useFilesPanelViewerState";

const IDLE_VIEWER_STATE: ViewerState = {
  mode: "idle",
  entry: null,
  error: null,
};

export function resolveViewerStateWithoutActiveFile(current: ViewerState, committed: ViewerState): ViewerState {
  // A read can finish after a render with no active file but before its effect
  // runs. Only clear the editor that render actually showed.
  if (current.mode !== "text" || current !== committed) {
    return current;
  }
  return IDLE_VIEWER_STATE;
}
