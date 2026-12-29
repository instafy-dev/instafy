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
    expect(chatPanel).toContain("const typingRowPending = assistantTurnPending || typingRowOnlyTurn;");
    expect(between(chatPanel, "<ChatTypingRows", "/>")).toContain("isAssistantTyping={typingRowPending}");
    // Its words and state are worked out for that window too.
    expect(between(chatPanel, "const typingIndicatorFallback = useMemo", "const typingAgentIdentity")).not.toMatch(
      /!isAssistantTyping\b/,
    );
  });

  // Such a turn is not stuck, however long the earlier one takes or its
  // person's computer is off (docs/Local-Engine-Turns.md 11.7, 11.22): after
  // five minutes the row dropped it while it was still queued.
  // typingRowQueuedTurns.test.ts covers when the row shows for one, and what it
  // reads.
  it("goes on counting a turn that waits for an earlier one or for a computer, by every run the page has", () => {
    // Every turn of the chat that has not ended, however long ago it was queued.
    const openRuns = between(chatPanel, "const openConversationRuns = useMemo<RunRecord[]>(() => {", "}, [");
    expect(openRuns.match(/ACTIVE_CONVERSATION_RUN_STATUSES\.has\(run\.status\)/g)).toHaveLength(2);
    expect(openRuns).not.toContain("isRunActivelyProgressing");
    expect(chatPanel).toMatch(
      /const typingRowRuns = useMemo\(\s*\(\) => openConversationRuns\.filter\(\(run\) => countsInTypingRow\(run, \{ messages, runs \}\)\),\s*\[messages, openConversationRuns, runs\],\s*\);/,
    );
    expect(chatPanel).toContain(
      "const typingRowOnlyTurn = hasTypingRowOnlyTurn(typingRowRuns, activeConversationRuns);",
    );
    // Its agents, words and state, and what covers it, go by the same runs.
    expect(chatPanel).toContain("resolveTypingAgentLanes(typingRowRuns, availableAgentById)");
    expect(chatPanel).toContain("const typingRowRun = typingRowRuns[0] ?? null;");
    expect(chatPanel).toMatch(
      /typingRowRun === activeConversationRun \? typingIndicatorState : \{ phase: "waiting", label: null \};/,
    );
    expect(chatPanel).toContain('const typingRowAgent = typingLanes.agentByRunId.get(typingRowRun?.id ?? "") ?? {');
    expect(between(chatPanel, "const singleTypingStatus = resolveSingleAgentTypingStatus({", "});")).toMatch(
      /state: typingRowState,\s*runStatus: typingRowRun\?\.status \?\? null,\s*agentName: typingRowAgent\.displayName,/,
    );
    expect(between(chatPanel, "const jobThreadTypingCoverage = useMemo(", "const isAssistantTypingCoveredByJobThreadPreview"))
      .toMatch(/isAssistantTyping \|\| typingRowOnlyTurn\s*\? resolveJobThreadTypingCoverage\([^)]*\btypingRowRuns,/);
    const row = between(chatPanel, "<ChatTypingRows", "/>");
    for (const prop of ["handle", "avatarSeed", "id"]) expect(row).toContain(`={typingRowAgent.${prop}}`);
    // The team's empty credit balance has a notice of its own, which says nothing of that turn.
    expect(row).toMatch(/!typingRowOnlyTurn && showOutOfCreditsNotice \|\|/);
  });

  // It can wait for days, as while a teammate's computer is off, and it held up
  // the chat for everyone in it. useConversationQueuedTurns.test.tsx covers
  // isAssistantTyping, and with it images and automatic retries.
  it("lets go of that turn after five minutes for everything but the row", () => {
    expect(chatPanel).toMatch(
      /const activeConversationRuns = useMemo\(\s*\(\) => openConversationRuns\.filter\(\(run\) => isRunActivelyProgressing\(run\)\),\s*\[openConversationRuns\],\s*\);/,
    );
    expect(chatPanel).toContain("const activeConversationRun = activeConversationRuns[0] ?? null;");
    // A browser card opens by itself, and its turn is handed back to Octo, only with no turn on its way.
    expect(between(chatPanel, "const activeConversationRunIds = useMemo(", "}, [")).toContain("of activeConversationRuns)");
    // Both go to the chat's agent, not to the one whose turn waits: that one is busy, so the controller refuses them.
    const agent = between(chatPanel, "const typingAgentIdentity = useMemo", "const typingAgentHandle =");
    expect(agent).toContain("activeConversationRun?.metadata");
    expect(agent).not.toContain("typingRow");
    for (const call of ["useChatBrowserHandoff", "useChatBrowserRequest", "browserHandBackSender"]) {
      expect(between(chatPanel, `${call}({`, "\n  });")).toContain("agentHandle: typingAgentHandle,");
    }
    // The check of a start that takes too long reads the state of a turn at work, not of the one behind it.
    const state = between(chatPanel, "const typingIndicatorFallback = useMemo", "const typingAgentIdentity");
    expect(state).not.toContain("typingRow");
    expect(between(chatPanel, "resolveStaleStartingRecoveryKey({", "})")).toContain(
      "typingPhase: typingIndicatorState?.phase ?? null,",
    );
    expect(chatPanel).toContain("const showOutOfCreditsNotice = outOfCredits && activeConversationRuns.length === 0;");
  });

  // The row's words are of a turn that waits, for hours maybe: they say nothing
  // of a message sent meanwhile, and nor does an agent that only decides
  // whether to join in. ChatTypingRows.test.tsx covers how both lines show.
  it("shows a send unless the row speaks for a turn that is live, and keeps a waiting turn's line above it", () => {
    expect(chatPanel).toMatch(
      /const showingSend = \(sendingMessage \|\| isAssistantDispatching\) && !isAssistantTyping &&\s*!typingRowRuns\.some\(\(run\) => activeConversationRuns\.includes\(run\)\);/,
    );
    const row = between(chatPanel, "<ChatTypingRows", "/>");
    expect(row).toMatch(
      /sendingMessage=\{showingSend && !uploadingImages &&\s*\(typingRowOnlyTurn \|\| !typingStatusIsRuntimeBusyNotice && typingTurnLines\.length === 0\)\}/,
    );
    expect(row).toContain("keepStatusWhileSending={typingRowOnlyTurn}");
    // The tray shows an upload on its way. It takes the place of the send, never of the waiting turn's line.
    expect(row).toContain("(showingSend && uploadingImages && !typingRowOnlyTurn)");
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
    for (const input of ["turnRuntimeReady,", "ensureLimit: runtimeEnsureLimit,", "activeRuns: typingRowRuns,", "waitingRunIds: runtimeLimitRunIds,"]) {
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
