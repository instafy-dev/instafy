import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * What ChatPanel wires for turn-engine turns (docs/Local-Engine-Turns.md
 * 5.5-5.7, 11.14). ChatPanel is wired to a dozen providers, so mounting it in
 * jsdom is not practical (see chatPanelRunTraceAutoRetry.test.ts). These
 * assertions read the source; useRunFailureRetryActionsTurnEngine.test.tsx,
 * runFailurePresentationTurnEngine.test.ts, typingRowQueuedTurns.test.ts,
 * ChatTypingRows.test.tsx and runtimeAlertPresentation.test.ts cover what each
 * piece does.
 */
const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");

function callArguments(source: string, callee: string): string {
  const start = source.indexOf(`${callee}({`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("});", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

function between(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(to, start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("ChatPanel's turn-engine wiring", () => {
  it("gives a failed turn-engine turn the name of its person, by its run or its prompt", () => {
    const retryActions = callArguments(chatPanel, "useRunFailureRetryActions");
    expect(retryActions).toContain("humanLabelByUserId,");
    expect(retryActions).toContain("runs,");
    // The names are worked out before the hook reads them.
    const names = chatPanel.indexOf("const humanLabelByUserId = useMemo");
    expect(names).toBeGreaterThan(-1);
    expect(names).toBeLessThan(chatPanel.indexOf("useRunFailureRetryActions({"));
    expect(chatPanel.indexOf("const humanLabelByUserId = useMemo", names + 1)).toBe(-1);
  });

  it("keeps a turn engine's reply header, with its line, at every width in the run trace", () => {
    // Elsewhere the trace shows an assistant's header only where the gutter
    // face is gone, which would leave the line out on a wide screen.
    const trace = between(chatPanel, "if (normalizedJobThread) {", "Read-only run trace");
    // So does a reply that names the viewer's own sign-in it ran on (11.20).
    expect(trace).toMatch(
      /const assistantHeaderEverywhere =\s*showsAssistantHeader &&\s*\(showsTurnEngineSpeakerLine\(messageMetadata\) \|\| showsSignInLineInTrace\(messageMetadata\)\);/,
    );
    const gate = chatPanel.indexOf("const showsSignInLineInTrace = useReplySignInLineGate(jobThreadMessages);");
    expect(gate).toBeGreaterThan(chatPanel.indexOf("const jobThreadMessages = useMemo"));
    expect(gate).toBeLessThan(chatPanel.indexOf("if (normalizedJobThread) {"));
    expect(trace).toContain(
      "speakerIdentity={assistantHeaderEverywhere ? assistantSpeakerIdentity : humanSpeakerIdentity}",
    );
    expect(trace).toContain("narrowSpeakerIdentity={assistantHeaderEverywhere ? null : assistantSpeakerIdentity}");
  });

  // docs/Local-Engine-Turns.md 11.3: an agent's AI decides; the composer
  // offers no choice for one message, and nothing it sends names an engine.
  it("offers no per-message choice of engine, and no send names one", () => {
    expect(chatPanel).not.toMatch(/turnEngineOffers|pendingTurnEngine|ComposerBridge|turnEngineChosen/);
    expect(chatPanel).not.toMatch(/\bturnEngine:/);
    expect(callArguments(chatPanel, "useChatVoiceComposerController")).toContain(
      "manualSubmitOnly: Boolean(workerQuestionReply.active),",
    );
  });

  // resolveTypingTurnLines (typingRowQueuedTurns.test.ts) words it for the
  // turn's person and for a teammate, while it waits and once it starts, and
  // with several agents' turns in the chat, what each queued one waits for.
  it("words a turn's wait and start in the typing row, for one agent or several and for whoever views it", () => {
    const lines = between(chatPanel, "const typingTurnLines = useMemo(", "const waitingTurn = ");
    // From the press of Send, as the typing row it words (chatPanelTypingRowWiring.test.ts).
    expect(lines).toMatch(
      /typingRowPending\s*\? resolveTypingTurnLines\(\{\s*activeRuns: typingRowRuns,\s*conversationMessages: messages,\s*runs,\s*runtimes: runtimeStatuses,\s*severalAgents: hasMultipleTypingAgents,\s*viewer: \{ currentUserId, nameOf: \(userId\) => humanLabelByUserId\.get\(userId\), signIns: waitingTurnSignIns \},\s*\}\)\s*: \[\],/,
    );
    expect(callArguments(chatPanel, "resolveAgentWaitingActivityCopy")).toContain(
      "turnEngineStartingLine: hasMultipleTypingAgents ? null : typingTurnLines[0]?.line ?? null,",
    );
    // With several, the lines follow the count of their turns, or a start of the
    // space's machine while a queued turn they don't speak for waits for it.
    const several = between(chatPanel, "const multiTypingStatus = resolveMultiAgentTypingStatus(", ");\n  const typingStatusLabel");
    expect(several).toContain(
      "waits: typingTurnLines.map(({ run, line, turns }) => ({ displayName: typingLaneName(run), line, turns })),",
    );
    expect(several).toContain("starting: workspaceStarting ? waitingActivityCopy : null,");
    // The runtime limit's notice wraps with a line after it too: it says what to stop.
    expect(chatPanel).toContain(
      "waitingActivityCopy.isRuntimeBusyNotice === true && typingStatusLabel.startsWith(waitingActivityCopy.label);",
    );
    expect(chatPanel).toContain(
      "const typingStatusLabel = hasMultipleTypingAgents ? multiTypingStatus.label : singleTypingStatus.label;",
    );
    expect(chatPanel).toContain(
      "const typingStatusAriaLabel = hasMultipleTypingAgents ? multiTypingStatus.ariaLabel : singleTypingStatus.ariaLabel;",
    );
    // The viewer and the names are worked out before the typing row reads them.
    for (const name of ["const currentUserId = ", "const humanLabelByUserId = useMemo"]) {
      expect(chatPanel.indexOf(name)).toBeGreaterThan(-1);
      expect(chatPanel.indexOf(name)).toBeLessThan(chatPanel.indexOf("const typingTurnLines"));
    }
  });

  // 5.3, 11.20: a limit the controller recorded holds a turn on every
  // computer (useWaitingTurnSignIns.test.tsx), so the typing row and the
  // turn's own row read the viewer's sign-ins, and read again when they change.
  it("gives both rows of a waiting turn the viewer's own sign-ins", () => {
    expect(chatPanel).toContain(
      "const waitingTurnSignIns = useWaitingTurnSignIns({ activeRuns: typingRowRuns, runs, currentUserId });",
    );
    const lines = between(chatPanel, "const typingTurnLines = useMemo(", "const waitingTurn = ");
    expect(lines).toMatch(/typingRowRuns,\s*waitingTurnSignIns,\s*\],/);
    const rows = between(chatPanel, "const chatRuntimeActivityValue = useMemo(", "// After five minutes");
    expect(rows).toMatch(/runtimeLimitRunIds,\s*waitingTurnSignIns,\s*\}\),/);
    expect(rows).toMatch(/\[[^\]]*\bwaitingTurnSignIns\b[^\]]*\],/);
  });

  // 5.4: Claude Code is one of the AIs to choose where the chat asks for one
  // (useConnectEngineChoices.test.tsx): on the getting-started card and in the
  // window that the card and the composer's gate open.
  it("offers a turn engine on the card and in its window, for the agent the message goes to", () => {
    const choices = callArguments(chatPanel, "const connectEngineChoices = useConnectEngineChoices");
    // The gate holds the message in the composer, which may name another agent.
    expect(choices).toContain(
      "targetAgentHandles: credentialGateState ? composerTargetAgentHandles : plainMessageHandles, agentByHandle,",
    );
    expect(choices).toContain("gettingStartedConnectModalProps.connectModalOpen,");
    expect(chatPanel).toContain("offeredEngines={connectEngineChoices?.engines}");
    expect(chatPanel).toContain(
      "<CredentialsConnectModal {...gettingStartedConnectModalProps} engineChoices={connectEngineChoices} />",
    );
    // Chosen from the gate, the composer has the focus again, as after a connection.
    expect(chatPanel).toContain(
      "const gateSettled = credentialsReady || targetsRunOnTurnEngines(composerTargetAgentHandles);",
    );
  });

  // 11.14: under a waiting turn of the viewer's own, what makes it run, as
  // its engine words it, with the same Start as the connect dialog's.
  it("puts the engine's note under the typing row of the viewer's own waiting turn, with the space's Start", () => {
    const note = between(chatPanel, "const waitingTurn = ", "const waitingActivityCopy");
    expect(note).toContain("typingTurnLines.find((turn) => turn.waitingEngine?.owner?.isViewer) ?? null;");
    expect(note).toContain(
      "registeredTurnEngines().find((engine) => engine.id === waitingTurn.waitingEngine?.engineId)?.WaitingNote",
    );
    // It reads the login of the turn its line is about, not of the chat's newest turn.
    expect(note).toContain("runMetadata={waitingTurn?.run?.metadata ?? null}");
    expect(note).toContain("const spaceStartOnThisComputer = useStartSpaceOnThisComputer(activeProjectId);");
    expect(note).toContain("startOnThisComputer={spaceStartOnThisComputer.start}");
    expect(note).toContain("starting={spaceStartOnThisComputer.starting}");
    expect(note).toContain("runtimes={runtimeStatuses}");
    expect(chatPanel).toContain("typingStatusNote={typingStatusNote}");
  });

  // 11.6: a turn on a turn engine takes no AI connection and no credits, so a
  // message whose agents all run on one passes the gates on both
  // (chatInputAiIntentTurnEngine.test.ts, useChatSubmitFlowTurnEngine.test.tsx).
  it("lets a message whose agents all run on a turn engine past the AI connection and credit gates", () => {
    expect(chatPanel).toMatch(
      /const targetsRunOnTurnEngines = useCallback\(\s*\(targetAgentHandles: readonly string\[\]\) =>\s*messageRunsOnTurnEngines\(\{ targetAgentHandles, agentByHandle \}\),\s*\[agentByHandle\],\s*\);/,
    );
    // The agents the composer's own message reaches, the sticky one included.
    expect(chatPanel).toContain(
      "const inputNeedsAiAccess = inputRequiresAi && !targetsRunOnTurnEngines(composerTargetAgentHandles);",
    );
    // The Connect AI bubble, the Send button, and the send itself.
    expect(callArguments(chatPanel, "useChatCredentialGate")).toContain(
      "inputRequiresAi: inputNeedsAiAccess || answerNeedsAi || pressNeedsAi,",
    );
    expect(callArguments(chatPanel, "resolveChatComposerAffordances")).toContain(
      "inputRequiresAi: inputNeedsAiAccess,",
    );
    expect(callArguments(chatPanel, "useChatSubmitFlow")).toContain("targetsRunOnTurnEngines,");
    // It is an AI turn all the same: the browser's send blocker reads every one.
    expect(callArguments(chatPanel, "resolveSharedBrowserSendBlocker")).toContain(
      "messageRequiresAi: inputRequiresAi && !deferAiGatesForAmbientParticipation,",
    );
  });

  it("uses verified browser recipients for the draft, without changing the account gate for other sends", () => {
    // personalBrowserAi.test.ts covers the controller's choice of connection.
    // The browser may have one while the account still needs a default.
    const composer = callArguments(chatPanel, "resolveChatComposerAffordances");
    const readiness = composer.match(/credentialsReady:\s*(\w+),/)?.[1];
    expect(readiness).toBeTruthy();
    expect(callArguments(chatPanel, "useChatGettingStartedState")).toContain(`credentialsReady: ${readiness},`);
    expect(callArguments(chatPanel, "useChatSubmitFlow")).not.toContain(`credentialsReady: ${readiness},`);
  });

  // 5.3: a turn engine waits for its person's own computer
  // (useChatSubmitFlowTurnEngine.test.tsx).
  it("starts no hosted machine for a message whose agents all run on a turn engine", () => {
    const recovery = between(chatPanel, "const requestRuntimeRecovery = useCallback(", "useChatSubmitFlow({");
    // One of the person's own machines is still asked to reconnect.
    expect(recovery).toContain(
      "if (!runtimeControllerEnabled || (!hostedMachine && !currentRuntime?.isLikelyLocal)) {",
    );
    expect(recovery.indexOf("isLikelyLocal")).toBeLessThan(recovery.indexOf("ensureHostedRuntime("));
    expect(recovery).toContain("ensureHostedRuntime({ onStartSettled: settle })");
  });

  // useChatSubmitFlowGroupParticipation.test.tsx covers what both do, and
  // ChatInput.test.tsx where the caret is once the words are back.
  it("lets a message for teammates leave the box at Enter, and brings back one that did not go out", () => {
    const flow = callArguments(chatPanel, "useChatSubmitFlow");
    expect(flow).toContain("draftMayBeForTeammates: deferAiGatesForAmbientParticipation,");
    expect(flow).toContain("recoverDraft,");
  });

  // 11.4: the controller refuses the whole message once one of its agents
  // can't take its images, so the composer says so and Send holds it back
  // (agentRoute.test.ts, useChatSubmitFlowTurnEngine.test.tsx). A message for
  // teammates that names no agent goes out: such an agent sits it out.
  it("holds back an image for an agent that can't take it, but not one for teammates", () => {
    expect(chatPanel).toContain(
      "const attachmentsForAgents = imageAttachments.length > 0 && !inputCanRunAmbientParticipationPreflight;",
    );
    expect(between(chatPanel, "const routes = useMemo(", "const refusalOfAttachments")).toContain(
      "{ hasAttachments: attachmentsForAgents, signIns: routeSignIns }",
    );
    expect(chatPanel).toContain(
      "const refusalOfAttachments = useCallback((handles: readonly string[]) => attachmentRefusal(routes, handles), [routes]);",
    );
    expect(callArguments(chatPanel, "useChatSubmitFlow")).toContain("attachmentRefusal: refusalOfAttachments,");
  });

  // 11.6: the getting-started card asked for an AI connection in every new
  // space, also of a person whose agents take none (gettingStartedAiChoices.test.ts).
  it("names the turn engine on the getting-started card in place of asking for an AI", () => {
    const card = between(chatPanel, "const plainMessageHandles = ", "const handleStartWithManagedAi");
    // The agents a plain message reaches, which no mention in the draft changes.
    expect(card).toMatch(
      /const plainMessageHandles = useMemo\(\s*\(\) => resolvePromptAgentTargets\("", \{ useSticky: Boolean\(stickyRecipient\) \}\)\.targetHandles,/,
    );
    expect(card).toContain("const plainMessageOnTurnEngine = targetsRunOnTurnEngines(plainMessageHandles);");
    expect(card).toContain("agentsOnTurnEngine: plainMessageOnTurnEngine,");
    expect(card).toContain('agentsUnresolved: rosterLookup === "waiting",');
    const label = between(chatPanel, "const gettingStartedConnectedAiLabel = useMemo(", "const spaceHasTeammates");
    expect(label.indexOf("return engine.agentAi.label;")).toBeGreaterThan(-1);
    expect(label.indexOf("return engine.agentAi.label;")).toBeLessThan(label.indexOf("resolveCredentialLabel("));
    // Change AI leads to the settings of the agent whose AI the line names.
    expect(between(chatPanel, "const handleChangeAiChoice = useCallback(", "const gettingStartedConnectedAiLabel")).toMatch(
      /if \(plainMessageOnTurnEngine\) \{\s*openAgentProfileSettings\(plainMessageHandles\[0\]\);\s*return;/,
    );
  });

  // 11.6: a tool's setup is a line of Instafy's own that a button sends, which
  // the controller refuses for an agent on a turn engine. The card offered it
  // first of all, and the sheet's Connect did nothing a person could see.
  it("offers no tool setup that an agent here can't run, and the sheet says why", () => {
    expect(chatPanel).toContain(
      "const toolSetupBlocker = resolveToolSetupBlocker({ targetAgentHandles: plainMessageHandles, agentByHandle });",
    );
    expect(chatPanel).toContain("showConnectTools={!projectWriteDisabled && !toolSetupBlocker}");
    const sheet = between(chatPanel, "<ConnectSheet", "<SkillsImportModal");
    expect(sheet).toContain("setupBlocker={toolSetupBlocker}");
    // To that agent's settings: Your AI opens on the connections, which on a
    // phone name neither the agent nor its turn engine.
    expect(sheet).toMatch(
      /onChooseAi=\{\(\) => guardNavigation\(\(\) => \{\s*closeConnectSheet\(\);\s*if \(toolSetupBlocker\) \{\s*openAgentProfileSettings\(toolSetupBlocker\.handle\);/,
    );
  });

  // 11.6: the switch turns on @octo, whose turns take no AI connection while
  // its own AI is a turn engine. It read "Connect AI first." and opened the
  // connect prompt for a person who has no connection and needs none.
  it("turns Assistant replies here on with no AI connection while @octo runs on a turn engine", () => {
    const assistantSwitch = between(chatPanel, "const participantsAssistant = useMemo(", "publishChatParticipants({");
    // @octo alone decides it, on top of what decided it before.
    expect(assistantSwitch).toMatch(
      /const aiControlsReady =\s*credentialsReady \|\| aiSetupState === "ready" \|\| targetsRunOnTurnEngines\(\[getDefaultAssistantHandle\(\)\]\);/,
    );
    expect(assistantSwitch).toMatch(/targetsRunOnTurnEngines,\s*\]\);/);
    // The line under the switch and a press of it go by that one answer.
    expect(assistantSwitch).toMatch(
      /hint: aiControlsReady\s*\? null\s*: aiSetupState === "needs_default"\s*\? "Pick a default AI to resume replies\."\s*: "Connect AI first\.",/,
    );
    expect(assistantSwitch).toMatch(
      /if \(!aiControlsReady\) \{\s*openAiOnboarding\(\);\s*return;\s*\}\s*onAssistantEnabledChange\(conversationId, true\);/,
    );
  });

  // 11.3: an agent whose AI is a turn engine shows it by name in the
  // participants drawer, with no model, effort or credential of Instafy's.
  it("names a turn engine agent's AI in the participants drawer", () => {
    const participants = between(
      chatPanel,
      "const participantAgents = useMemo<ParticipantAgent[]>(() => {",
      "participantAgentsHaveCredentialWarning",
    );
    expect(participants).toContain("const engineAi = profile ? turnEngineAgentAiOf(profile.provider) : null;");
    expect(participants).toMatch(/aiLabel: engineAi\.agentAi\.label,/);
    expect(participants).toMatch(/model: null,\s*modelLabel: null,\s*reasoningEffort: null,/);
  });
});
