import { createContext } from "react";
import type { ViewerSignIns } from "../../../conversations/aiSignIns";

// Live runtime activity, provided by ChatPanel. Persisted runtime alerts use
// it to tell when a newer workspace start supersedes them: a 45-minute-old
// "startup failed" card above a live "Starting…" row reads as a
// contradiction, not as history. `workspaceStartingSince` is when the live
// start began; an alert persisted for that same start is not history yet, and
// neither is the card of a message the team's runtime limit still holds back
// (`runtimeLimitRunIds`, see runIdsWaitingOnRuntimeLimit).
// A turn's own line uses it too: before the turn's first step it reads
// "Starting…" only while the space's machine starts, and "Thinking…" otherwise.
// A turn of the viewer's that waits for their computer reads its wait by their
// own sign-ins too (`waitingTurnSignIns`, useWaitingTurnSignIns), as the
// typing row does.
// It lives in its own module so the turn line's hook can read it without
// importing ChatMessageEntries, which imports that hook.
export const ChatRuntimeActivityContext = createContext<{
  workspaceStarting: boolean;
  workspaceStartingSince: number | null;
  runtimeLimitRunIds: ReadonlySet<string>;
  waitingTurnSignIns?: ViewerSignIns | null;
  /** The same transient sentence the typing row shows before a turn has its own row. */
  progressByRun?: ReadonlyMap<string, string>;
}>({
  workspaceStarting: false,
  workspaceStartingSince: null,
  runtimeLimitRunIds: new Set(),
});
