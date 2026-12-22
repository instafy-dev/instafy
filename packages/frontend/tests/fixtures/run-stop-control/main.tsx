import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "../../../src/components/Button";
import { Text } from "../../../src/components/Text";
import { SegmentedControl } from "../../../src/components/SegmentedControl";
import { StudioDialogModal } from "../../../src/components/aria/StudioModal";
import { StudioDialogBody, StudioDialogHeader } from "../../../src/components/aria/StudioDialogLayout";
import { AgentJobThreadPreviewLayout } from "../../../src/screens/studio/components/AgentJobThreadPreviewLayout";
import { ChatTypingRows } from "../../../src/screens/studio/components/ChatTypingRows";
import { ChatMessageAvatar } from "../../../src/screens/studio/components/ChatMessageAvatar";
import { ChatRunStopNotice, ChatRunStopNoticeProvider } from "../../../src/screens/studio/components/ChatRunStopNotice";
import { useChatRunStopContinuation } from "../../../src/screens/studio/components/useChatRunStopContinuation";
import { useChatRunStop, type ChatRunStopTarget } from "../../../src/screens/studio/components/useChatRunStop";
import type { TurnActivity } from "../../../src/screens/studio/components/turnActivity";
import type { ChatMessage } from "../../../src/screens/studio/types";
import { Composer } from "./Composer";
import { useComposerAgentOptions } from "../../../src/screens/studio/components/useComposerAgentOptions";
import { useAutomaticPartner } from "../../../src/screens/studio/components/useAutomaticPartner";
import { AgentRoutePreview, savedChangeAction } from "../../../src/screens/studio/components/AgentRoutePreview";
import { reviewRequest } from "../../../src/screens/studio/components/agentHandoffDraft";
import { ChatMessageMenuOverlay } from "../../../src/screens/studio/components/ChatPanelOverlays";
import type { AgentReview } from "../../../src/conversations/agentReview";
import { resolvePromptAgentSelection } from "../../../src/conversations/assistantMentions";
import "../../../src/styles/tailwind.css";

const VIEWER = "11111111-1111-4111-8111-111111111111";
const CONVERSATION = "22222222-2222-4222-8222-222222222222";
const OCTO: ChatRunStopTarget = {
  jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", runId: "aaaaaaaa-0000-4000-8000-000000000001",
  agentHandle: "octo", agentDisplayName: "Octo", initiatingUserId: VIEWER,
};
const SCRIBE: ChatRunStopTarget = {
  jobId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", runId: "bbbbbbbb-0000-4000-8000-000000000002",
  agentHandle: "scribe", agentDisplayName: "Scribe", initiatingUserId: VIEWER,
};
const SCENARIOS = [
  ["thinking", "Thinking · before any commands"], ["rail", "Working · icon rail"],
  ["command", "Working · single command"], ["recording", "Recording · preserve microphone"], ["two", "Two agents · choose a target"],
  ["other", "Another person's turn"], ["viewer", "Read-only viewer"],
  ["failure", "Cancel request fails"], ["timeout", "Cancel request times out"],
  ["stale", "Run finished before Stop"], ["requested", "Accepted · waiting for live status"],
  ["long", "A long chat · Stop's request before its redraw"],
] as const;
type Scenario = typeof SCENARIOS[number][0];
const command = "pnpm --filter @instafy/frontend exec playwright test tests/playwright/component/run-stop-control.spec.ts --reporter=list";
const message: ChatMessage = {
  id: "fixture-run-thread", role: "assistant", authorId: null, content: "", timestamp: 0,
  files: null, messageType: "agent_job_thread",
  metadata: { messageType: "agent_job_thread", jobId: OCTO.jobId, agent: { handle: "octo" } },
};
const commandStep: ChatMessage = {
  id: "fixture-command", role: "assistant", authorId: null, content: command, timestamp: 0, files: null,
  messageType: "command_execution",
  metadata: {
    source: "agent", jobId: OCTO.jobId, messageType: "command_execution",
    details: { kind: "codex_command_execution", itemId: "fixture-command", command, status: "in_progress" },
  },
};

// The turn's one activity line ("Running tests…"), with its steps behind Details.
function Rail({ single, running }: { single: boolean; running: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const activity: TurnActivity = {
    live: running ? (single ? "Running tests…" : "Thinking…") : null,
    summary: running ? null : "Ran tests",
    stepCount: 1,
    details: [{
      kind: "step", id: "command:fixture-command",
      step: { kind: "command", message: commandStep, activity: null, state: running ? "running" : "done", label: "Running tests" },
    }],
  };
  return <AgentJobThreadPreviewLayout
    message={message} projectId="fixture-project" branchThreads={[]} hideThreadSpine
    showHeaderAvatar={false} showHeaderIdentity={false} assistantAvatarMotion="idle"
    activity={activity} detailsOpen={detailsOpen} cards={[]} isThreadUnresolved={running}
    canCancelTerminalRun={false} cancelPending={false} expandedUpdateIds={{}}
    finalSummaryMessage={null} hasPreview={false} previewText="" isCompleted={!running}
    shouldAnimateThreadLiveState={running} latestFiles={null} isRunning={running} finalSpineTone="primary"
    threadPreviewRootRef={rootRef} threadPreviewRef={railRef}
    threadPreviewRootStyle={{}} threadPreviewRailStyle={{ top: "32px", bottom: "0px" }}
    threadSpineJunctionOffsetClass="left-0" threadSpineHeaderOffsetClass="left-0"
    onOpenBranchThread={() => {}} onToggleDetails={() => setDetailsOpen((open) => !open)} onToggleUpdateExpanded={() => {}}
    onCancelRun={() => { throw new Error("Legacy cancel must not be invoked"); }}
    MessageContent={({ content }) => <span>{content}</span>} ChatFileChangeList={() => null}
  />;
}

// When the Stop was pressed, when its request went out and when a long chat
// had drawn "Stopping…", in the page's clock.
type StopTiming = { pressedAt?: number; sentAt?: number; drawnAt?: number };
const stopTiming: StopTiming = ((window as Window & { __stopTiming?: StopTiming }).__stopTiming = {});
addEventListener("pointerdown", (event) => {
  if ((event.target as Element | null)?.closest?.('[data-testid="chat-run-stop-button"]')) stopTiming.pressedAt ??= performance.now();
}, true);

// A long chat redraws every row when the Stop's state changes: 60 rows that
// take 2.5 ms each, as a long chat's rows do in a development build.
const LongChatRow = memo(function LongChatRow({ index, phase }: { index: number; phase: string }) {
  const until = performance.now() + 2.5;
  while (performance.now() < until) { /* drawing */ }
  return <Text as="p" variant="caption" tone="muted">Row {index + 1} · {phase}</Text>;
});
function LongChat({ phase }: { phase: string }) {
  useLayoutEffect(() => { if (phase === "stopping") stopTiming.drawnAt ??= performance.now(); }, [phase]);
  return <div className="max-h-24 overflow-hidden" data-testid="long-chat">
    {Array.from({ length: 60 }, (_, index) => <LongChatRow key={index} index={index} phase={phase} />)}
  </div>;
}

function Simulation({ scenario }: { scenario: Scenario }) {
  const [targets, setTargets] = useState<ChatRunStopTarget[]>(() => scenario === "two" ? [OCTO, SCRIBE]
    : [{ ...OCTO, initiatingUserId: scenario === "other" ? "another-person" : VIEWER }]);
  const [requests, setRequests] = useState<string[][]>([]);
  // The person's message whose turn the simulation runs: Continue carries it on.
  const [history, setHistory] = useState<ChatMessage[]>(() => [{
    id: "fixture-asked", role: "user", authorId: VIEWER, content: "Add each laptop's warranty from its own page.",
    timestamp: 0, files: null, metadata: { runId: OCTO.runId },
  }]);
  const [continuations, setContinuations] = useState<string[][]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [labelExpanded, setLabelExpanded] = useState(false);
  const useRail = scenario === "rail" || scenario === "command";
  const controller = useChatRunStop({
    conversationId: CONVERSATION, targets, viewerUserId: VIEWER, canStop: scenario !== "viewer",
    cancelJobs: async (conversationId, jobIds) => {
      if (conversationId !== CONVERSATION) throw new Error("Incorrect conversation");
      setRequests(current => [...current, [...jobIds]]);
      if (scenario === "long") {
        // As the real request does: the sign-in lookup takes the session's
        // lock, then the request goes out.
        await navigator.locks.request("fixture-session", async () => {});
        stopTiming.sentAt ??= performance.now();
      }
      if (scenario === "timeout") return new Promise(() => {});
      await new Promise(resolve => setTimeout(resolve, 750));
      if (scenario === "failure") throw new Error("Simulated connection failure. Try again.");
      return {
        ok: true,
        canceledJobIds: scenario === "stale" ? [] : [...jobIds],
        canceledRunIds: scenario === "stale" ? [] : targets.filter(target => jobIds.includes(target.jobId)).map(target => target.runId),
        alreadyFinishedJobIds: scenario === "stale" ? [...jobIds] : [],
      };
    },
    onStopped: (result, captured) => {
      if (scenario !== "requested") setTargets(current => current.filter(target => !captured.some(stopped => stopped.jobId === target.jobId)));
      const stopped = captured.filter(target => result.canceledJobIds.includes(target.jobId));
      if (stopped.length) setHistory(current => [...current, {
        ...message, id: crypto.randomUUID(), messageType: "run_cancellation", timestamp: Date.now(),
        metadata: { details: { stopRequested: true, actorUserId: VIEWER,
          agentHandles: stopped.map(target => target.agentHandle), jobIds: stopped.map(target => target.jobId),
          runIds: stopped.map(target => target.runId) } },
      }]);
    },
  });
  const continuation = useChatRunStopContinuation({
    conversationId: CONVERSATION, viewerUserId: VIEWER, humanLabelByUserId: new Map(),
    canWrite: scenario !== "viewer", busy: targets.length > 0, messages: history, hasNewer: false, queuedSends: [],
    submitMessage: async (override) => {
      const handles = override?.targetAgentHandles ?? [];
      setContinuations(current => [...current, [...handles]]);
      await new Promise(resolve => setTimeout(resolve, 350));
      const next = handles.map(handle => ({ ...(handle === "scribe" ? SCRIBE : OCTO),
        jobId: crypto.randomUUID(), runId: crypto.randomUUID(), initiatingUserId: VIEWER }));
      setHistory(current => [...current, { ...message, id: crypto.randomUUID(), role: "user", authorId: VIEWER,
        content: override?.message ?? "", metadata: { ...(override?.metadata ?? {}), runId: next[0]?.runId } }]);
      setTargets(next);
      return true;
    },
  });
  const running = targets.length > 0;
  const identities = targets.map(target => ({ handle: target.agentHandle, displayName: target.agentDisplayName, avatarSeed: target.agentHandle, isThinking: true }));
  return <>
    <section className="min-h-52 rounded-2xl border border-slate-200 bg-white px-4 py-5 dark:border-slate-700 dark:bg-[var(--color-studio-dark-panel)]" aria-label="Live preview" data-testid="stop-preview">
      <Text as="p" variant="caption" tone="muted" className="mb-5">{scenario === "viewer" ? "Read-only access" : "Live activity"}</Text>
        {useRail ? <div className="mx-auto max-w-2xl"><Rail single={scenario === "command"} running={running} /></div> : null}
        {scenario === "long" ? <LongChat phase={controller.phase} /> : null}
        <ChatTypingRows peerTypingLabel={null} isAssistantTyping={running}
          isAssistantTypingCoveredByJobThreadPreview={useRail}
          typingAgents={identities} hasMultipleTypingAgents={identities.length > 1}
          typingAgentHandle={targets[0]?.agentHandle ?? "octo"} typingAgentAvatarSeed={targets[0]?.agentHandle ?? "octo"}
          typingIndicatorState={{ phase: "thinking", label: "Thinking…" }} typingStatusLabel="Thinking…"
          typingStatusAriaLabel={identities.length > 1 ? "Octo and Scribe are thinking" : "Octo is thinking"}
          isThinkingLabelExpanded={labelExpanded} onToggleThinkingLabel={() => setLabelExpanded(value => !value)}
          latestDisplayedMessageId="last-message"
          renderAssistantAvatar={(_metadata, identity) => <ChatMessageAvatar kind="assistant" agent={identity ?? { handle: "octo", avatarSeed: "octo" }} />}
        />
      <ChatRunStopNoticeProvider value={continuation}>
        {history.filter(entry => entry.messageType === "run_cancellation").map(entry => <ChatRunStopNotice key={entry.id} message={entry} />)}
      </ChatRunStopNoticeProvider>
      {!running ? <Text as="p" variant="caption" tone="muted" data-testid="simulation-finished">The simulated run is no longer active.</Text> : null}
    </section>
    <Composer controller={controller}
      readOnly={scenario === "viewer"} recording={scenario === "recording"} />
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" onPress={() => setModalOpen(true)}>Open dialog</Button>
      <Button variant="outline" size="sm" onPress={() => setTargets([])}>Simulate completion</Button>
    </div>
    <Text as="p" variant="caption" tone="muted" role="status" data-testid="cancel-request-count">Cancel requests: {requests.length}</Text>
    <output hidden data-testid="cancel-requests">{JSON.stringify(requests)}</output>
    <output hidden data-testid="continuation-requests">{JSON.stringify(continuations)}</output>
    <StudioDialogModal isOpen={modalOpen} onOpenChange={setModalOpen} isDismissable dialogAriaLabel="Preview dialog">
      <StudioDialogHeader title="Preview dialog" onClose={() => setModalOpen(false)} />
      <StudioDialogBody><Text>Escape closes this dialog before it can stop a run.</Text></StudioDialogBody>
    </StudioDialogModal>
  </>;
}

function Playground() {
  const [scenario, setScenario] = useState<Scenario>("thinking");
  const [revision, setRevision] = useState(0);
  const [theme, setTheme] = useState("light");
  return <main className="mx-auto max-w-5xl space-y-5 p-4 sm:p-8">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="space-y-1"><Text as="h1" variant="title" tone="primary">Run Stop playground</Text>
        <Text as="p" variant="body" tone="muted">Actual interface components with simulated runs.</Text></div>
      <SegmentedControl aria-label="Preview theme" value={theme} onChange={value => { setTheme(value); document.documentElement.classList.toggle("dark", value === "dark"); }}
        width="fit" options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} />
    </header>
    <div className="flex flex-wrap items-end gap-3">
      <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm text-slate-600 dark:text-slate-300">Scenario
        <select aria-label="Scenario" value={scenario} onChange={event => setScenario(event.target.value as Scenario)}
          className="min-h-11 max-w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100">
          {SCENARIOS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <Button variant="outline" onPress={() => setRevision(value => value + 1)}>Restart</Button>
    </div>
    <Simulation key={`${scenario}:${revision}`} scenario={scenario} />
    <Text as="p" variant="caption" tone="muted">Try Stop or Escape. Choose two agents to open the target menu. Requests here never reach a real account or run.</Text>
  </main>;
}

const reply = "> From alpha\n> Renamed the project in README.md and wrote docs/notes.md.";
const handoff = {
  id: OCTO.jobId, handle: "alpha", paths: ["README.md", "docs/notes.md"],
  baseRevision: "4e7a81d2f694c8a9e3f3cb903a648d36c99186ab",
  revision: "31dd283c4d5cd3487a97521d5499585ade19d5f7",
  partial: false, reply, quoted: reply, shortened: false, savedLater: false, feedbackTo: null,
};
const feedback = "> From sage\n> Check the updated links in README.md.";
const feedbackHandoff = {
  id: SCRIBE.jobId, handle: "sage", paths: [], revision: null, partial: false,
  reply: feedback, quoted: feedback, shortened: false, savedLater: false, feedbackTo: "alpha",
};
const model = { id: "file:stand.glb", label: "stand.glb", target: { kind: "model", path: "stand.glb" } } as const;
const initialHandles = ["alpha", "engineering-reviewer", "sage"];
const noop = () => {};

// The chat pane clips at the mobile header. Keep the actual review controls
// and editor, with an inert refusal and no submission to a controller.
function ReviewComposer({ followUp }: { followUp: boolean }) {
  const source = followUp ? feedbackHandoff : handoff;
  const [messageMenu, setMessageMenu] = useState<Parameters<typeof ChatMessageMenuOverlay>[0]["messageMenu"]>(null);
  const draftState = useState("");
  const [context, choose] = useState<string | null>("auto");
  const [review, setReview] = useState<AgentReview>();
  const [agentHandles, setAgentHandles] = useState(params.has("solo") ? ["alpha"] : initialHandles);
  const [setup, setSetup] = useState<"Your AI" | "Machines">();
  const routes = useMemo(() => new Map(agentHandles.map(handle => [handle, {
    handle, primary: "Codex", provider: "Codex", engine: false, backup: false, resetsAt: null,
    accountLabel: "European Engineering Product and Infrastructure Review Group",
  }])), [agentHandles]);
  const selection = resolvePromptAgentSelection({
    prompt: draftState[0], assistantEnabled: true, extraAgentHandles: [], configuredAgentHandles: agentHandles,
  });
  const partnerPicker = useAutomaticPartner({
    draftKey: "fixture", draft: draftState[0], selection, routes, disabled: !!review,
    agents: agentHandles.map(handle => ({ id: handle, handle, credentialId: handle, reasoningEffort: null })),
  });
  const menu = useComposerAgentOptions("fixture", routes, review, false, partnerPicker?.choice?.request.partnerHandle);
  const action = savedChangeAction(routes, source);
  const controller = useChatRunStop({ conversationId: null, targets: [], canStop: false, viewerUserId: null });
  // Unmount the real editor while the stand-in settings page is open.
  if (setup) return <main>
    <span>{setup}</span>
    {setup === "Your AI" && <Button onPress={() => setAgentHandles(["alpha", "reader"])}>Connect test account</Button>}
    <Button onPress={() => setSetup(undefined)}>Back to draft</Button>
  </main>;
  return <main className="relative mt-[57px] h-[calc(100dvh-57px)] overflow-hidden">
    <Button onPress={() => setMessageMenu({
      kind: "message", messageId: source.id, view: "actions", x: 16, y: 112, maxHeight: 240,
    })}>Message actions</Button>
    <ChatMessageMenuOverlay messageMenu={messageMenu} selectedMessageTokenUsage={null} onClose={() => setMessageMenu(null)}
      onCopySelectedMessage={noop} onCopyConversation={noop} onCopyTokenUsage={noop}
      onShowActionsView={noop} onShowTokenUsageView={noop} reviewLabel={action?.label}
      onReviewChange={action && !draftState[0] ? () => {
        setReview({ sourceMessageId: source.id, mode: "request" });
        draftState[1](reviewRequest(action.handle, source));
      } : undefined} />
    <Composer controller={controller} readOnly={false} recording={false} fullPage draftState={draftState}
      composerActions={{ onAddAgent: () => setAgentHandles(handles => [...handles, `reader${handles.length}`]) }}
      artifactPicker={params.has("artifact") ? {
        scope: "fixture", choices: [model], selected: context ? model : undefined, onChoose: choose,
        awareness: context ? { mode: context === "auto" ? "auto" : "picked", open: [] } : null,
      } : undefined}
      chatInputOverrides={{ agentHandles, agentMentionMenu: menu.trigger }}
      replyContext={(draft, onDraft) => (
        <AgentRoutePreview menu={menu} draft={draft} handoff={source} routes={routes} onDraft={onDraft}
          selection={selection} partnerPicker={partnerPicker}
          onOpenConnections={() => setSetup("Your AI")}
          machineHint={params.has("solo") ? "machines" : undefined} onCheckMachines={() => setSetup("Machines")}
          reviewDraft={review} onReviewChange={setReview} canEdit busy={false} disabled={false} onManage={() => {}}
          reviewRefusal={review?.requireDifferentAi
            ? "Couldn’t confirm a different provider. Select the @tag to choose another agent or turn off the check."
            : undefined}
        />
      )}
    />
  </main>;
}

const params = new URLSearchParams(location.search);
createRoot(document.getElementById("root")!).render(
  params.has("review") ? <ReviewComposer followUp={params.has("feedback")} /> : <Playground />,
);
