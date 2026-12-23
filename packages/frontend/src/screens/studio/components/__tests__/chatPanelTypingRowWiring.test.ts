import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * What ChatPanel wires for the typing row before a turn's first step.
 * ChatPanel is wired to a dozen providers, so mounting it in jsdom is not
 * practical (see chatPanelTurnEngineWiring.test.ts). These assertions read the
 * source; runtimeAlertPresentation.test.ts (resolveWorkspaceStarting, the
 * words), useConversationControllerDispatch.test.tsx (the mark of a send on
 * its way) and conversationDispatchMarks.test.ts cover what each piece does.
 *
 * A send that found the space's machine stopped showed nothing for 3 s, then
 * "Starting…", and every turn said "Starting…", also on a running machine.
 */
const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");

function between(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(to, start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("ChatPanel's typing row before a turn's first step", () => {
  it("shows from the press of Send, while the send is still on its way", () => {
    expect(chatPanel).toContain("const assistantTurnPending = isAssistantTyping || Boolean(isAssistantDispatching);");
    expect(between(chatPanel, "<ChatTypingRows", "/>")).toContain("isAssistantTyping={assistantTurnPending}");
    // Its words and state are worked out for that window too.
    expect(between(chatPanel, "const typingIndicatorFallback = useMemo", "const typingAgentIdentity")).not.toMatch(
      /!isAssistantTyping\b/,
    );
  });

  // Such a turn is not stuck, however long the earlier one takes
  // (docs/Local-Engine-Turns.md 11.22): after five minutes the row dropped it
  // while it was still queued. useConversationQueuedTurns.test.tsx covers
  // whether the row shows at all.
  it("keeps a turn that waits for an earlier one among the chat's live turns, by every run the page has", () => {
    const live = between(chatPanel, "const activeConversationRuns = useMemo<RunRecord[]>(() => {", "}, [");
    expect(live.match(/isRunActivelyProgressing\([^)]*\)/g)).toEqual([
      "isRunActivelyProgressing(run, nowMs, runs)",
      "isRunActivelyProgressing(run, nowMs, runs)",
    ]);
  });

  it("leaves everything that waits on a running turn on the run itself", () => {
    // The stale-start check and the job thread's cover read the turn's run, not a send on its way.
    expect(between(chatPanel, "resolveStaleStartingRecoveryKey({", "})")).toMatch(/\bisAssistantTyping,/);
    expect(between(chatPanel, "const jobThreadTypingCoverage = useMemo(", "const isAssistantTypingCoveredByJobThreadPreview"))
      .toMatch(/\bisAssistantTyping\b/);
  });

  it("goes by the machine the turn runs on, not the person's own computer a turn on Instafy AI leaves", () => {
    const turnReady = between(chatPanel, "const turnRuntimeReady = resolveTurnRuntimeReady({", "});");
    expect(turnReady).toContain("activeRuns: activeConversationRuns,");
    expect(turnReady).toContain("runtimeStatuses,");
    for (const [from, to] of [
      ["const workspaceStarting = resolveWorkspaceStarting({", "});"],
      ["const stoppedTurnNotice = useStoppedTurnNotice({", "});"],
    ]) {
      expect(between(chatPanel, from, to), from).toContain("runtimeReady: turnRuntimeReady,");
    }
    // While the picked machine is off, another one that is up can have the turn.
    expect(turnReady).toMatch(/runtimeReady:\s*runtimeReady \|\|\s*turnRunsOnAnotherMachine\(\{/);
    for (const input of ["messages,", "viewerUserId: currentUserId,"]) expect(turnReady).toContain(input);
    // The stalled start looks at every queued run itself, the stale ones too.
    expect(between(chatPanel, "useStalledWorkspaceStart({", "});")).toMatch(/\bruntimeReady,/);
  });

  it("reads the machines again while a turn on Instafy AI waits with the person's own computer up", () => {
    // The controller starts that turn's machine, and the page can miss the
    // event that says so: by the turn's machine, which is not up, this check
    // would never run.
    const staleStart = between(chatPanel, "resolveStaleStartingRecoveryKey({", "})");
    expect(staleStart).toMatch(/^\s*runtimeReady,$/m);
    expect(staleStart).not.toContain("turnRuntimeReady");
  });

  it("says the team's runtime limit in the row, as the controller recorded it for the chat's messages too", () => {
    const limitRuns = between(chatPanel, "runIdsWaitingOnRuntimeLimit({", "})");
    for (const input of ["runs,", "messages,", "runtimeStatuses,"]) expect(limitRuns).toContain(input);
    const rowLimit = between(chatPanel, "runtimeLimit: resolveTurnRuntimeLimit({", "}),");
    for (const input of ["turnRuntimeReady,", "ensureLimit: runtimeEnsureLimit,", "activeRuns: activeConversationRuns,", "waitingRunIds: runtimeLimitRunIds,"]) {
      expect(rowLimit).toContain(input);
    }
    // The limit's card keeps its size by the same runs.
    expect(between(chatPanel, "const chatRuntimeActivityValue = useMemo(", ");")).toContain("runtimeLimitRunIds");
  });

  it("says Starting… only while the space's machine starts, for the row and the turn's own line", () => {
    const starting = between(chatPanel, "const workspaceStarting = resolveWorkspaceStarting({", "});");
    // The pick stays while its machine is off, which says nothing of a turn at work on another one.
    for (const words of [starting, between(chatPanel, "const typingIndicatorFallback = useMemo", "const typingIndicatorState")]) {
      expect(words).not.toContain("waitingForPreferredRuntime");
    }
    expect(starting).toContain("runtimeReady: turnRuntimeReady,");
    expect(starting).toContain("activeRunStatus: activeConversationRun?.status ?? null,");
    expect(starting).toContain("turnPending: assistantTurnPending,");
    // The turn's own line reads the same start from the chat's runtime activity.
    expect(chatPanel).toContain("<ChatRuntimeActivityContext.Provider value={chatRuntimeActivityValue}>");
    expect(between(chatPanel, "const chatRuntimeActivityValue = useMemo(", ");")).toContain("workspaceStarting");
  });
});
