import { describe, expect, it } from "vitest";
// Registers the application's turn engines, as the application does when it
// builds its feature composition at startup (features/turnEngineRegistry.ts).
import "../../../../features/applicationFrontendFeatureComposition";
import type { ViewerSignIns } from "../../../../conversations/aiSignIns";
import { isRunActivelyProgressing, STALE_QUEUED_RUN_TIMEOUT_MS } from "../../../../conversations/runLiveness";
import { formatUsageLimitResetTime } from "../../../../conversations/usageLimitReset";
import { registeredTurnEngines } from "../../../../features/turnEngineRegistry";
import type { ControllerRuntimeStatusEntry } from "../../../../services/runtimeController/runtimes";
import type { RunRecord } from "../../../../types";
import type { ChatMessage } from "../../types";
import { resolveTypingAgentLanes } from "../chatAssistantIdentity";
import { resolveAgentWaitingActivityCopy, type AgentWaitingRuntimeLimit } from "../runtimeAlertPresentation";
import {
  countsInTypingRow,
  hasTypingRowOnlyTurn,
  resolveMultiAgentTypingStatus,
  resolveSingleAgentTypingStatus,
  resolveTypingTurnLines,
} from "../typingIndicatorState";

// docs/Local-Engine-Turns.md 5.3, 11.22. A turn no machine has taken yet has
// no row of its own, so the typing row is all that says what it waits for. It
// said so for one agent, and only "2 queued" once a message named two.

const SAM = "user-sam";
const ALEX = "user-alex";
const NAMES = new Map([[SAM, "Sam"], [ALEX, "Alex"]]);
const NOW = Date.now();
// Two of Sam's Claude Code logins (docs/Local-Engine-Turns.md 11.19).
const WORK = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
const PERSONAL = "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02";

type Turn = {
  status?: RunRecord["status"];
  person?: string;
  /** The runs and agents it waits for, as the controller stamps them. */
  after?: Array<[runId: string, agent: string]>;
  /** How long ago it was queued. One message queues its turns at one moment. */
  ageMs?: number;
  metadata?: Record<string, unknown>;
};

function turn(id: string, agent: string, { status = "queued", person = SAM, after, ageMs = 1_000, metadata }: Turn = {}): RunRecord {
  const at = new Date(NOW - ageMs).toISOString();
  return {
    id,
    projectId: "project-1",
    sessionId: null,
    conversationId: "conversation-1",
    promptId: null,
    runType: "prompt",
    status,
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata: {
      jobId: `job-${id}`,
      agent: { id: `agent-${agent}-${person}`, handle: agent, avatarSeed: agent },
      initiatingUserId: person,
      ...(after ? { takesTurns: { version: 1, after: after.map(([runId, handle]) => ({ runId, agent: handle })) } } : {}),
      ...metadata,
    },
    createdAt: at,
    updatedAt: at,
  };
}

/** A turn of an agent whose AI is Claude Code, as the controller stamps its run. */
function claudeCodeTurn(id: string, agent: string, options: Turn & { login?: string } = {}): RunRecord {
  return turn(id, agent, {
    ...options,
    metadata: {
      aiAccessMode: "claude-code",
      claudeCode: { version: 1, ...(options.login ? { loginId: options.login } : {}) },
      managedAiUsed: false,
      ...options.metadata,
    },
  });
}

const codexTurn = (id: string, agent: string, options: Turn = {}) =>
  turn(id, agent, { ...options, metadata: { aiAccessMode: "user", ...options.metadata } });

// The message its first agent's stamp is on, as dispatch records it.
const PROMPT: ChatMessage = {
  id: "prompt-1",
  role: "user",
  authorId: SAM,
  content: "@claudy update the changelog, @codey bump the version",
  timestamp: NOW - 1_000,
  metadata: { runId: "run-claudy", aiAccessMode: "claude-code", claudeCode: { version: 1 } },
};

/** One of Sam's computers that runs the space, with a login held until its Claude plan's limit resets. */
function computerWith(held: Record<string, string>): ControllerRuntimeStatusEntry {
  const logins = Object.fromEntries(
    Object.entries(held).map(([id, resetsAt]) => [
      id,
      { ready: false, reason: "plan_limit", resetsAt, planSignIn: true, signedIn: true },
    ]),
  );
  return {
    runtimeId: "runtime-1",
    status: "ready",
    health: "online",
    claudeCode: { ready: true, reason: null, cli: "2.1.325", verified: true, logins },
  } as ControllerRuntimeStatusEntry;
}

/** Sam's logins as the chat lists them while a turn waits, those the controller recorded a limit for with its reset. */
function loginsWith(limited: Record<string, string>): ViewerSignIns {
  const signIns = Object.entries({ [WORK]: "Work", [PERSONAL]: "Personal" }).map(([id, label]) => ({
    id,
    label,
    ...(limited[id] ? { limitResetsAt: limited[id] } : {}),
  }));
  return {
    connections: null,
    engines: registeredTurnEngines().filter((engine) => engine.signIns).map((engine) => ({ engine, signIns })),
  };
}

/**
 * What ChatPanel's typing row reads for the chat's runs, and whose turn's note
 * it puts under it, with the inputs ChatPanel gives each piece
 * (chatPanelTurnEngineWiring.test.ts, chatPanelTypingRowWiring.test.ts). Null
 * while the row doesn't show.
 */
function typingRow(
  turns: readonly RunRecord[],
  {
    viewer = SAM,
    runtimes = [],
    signIns = null,
    workspaceStarting = false,
    runtimeLimit = null,
  }: {
    viewer?: string;
    runtimes?: ControllerRuntimeStatusEntry[];
    signIns?: ViewerSignIns | null;
    workspaceStarting?: boolean;
    runtimeLimit?: AgentWaitingRuntimeLimit | null;
  } = {},
) {
  const runs = Object.fromEntries(turns.map((run) => [run.id, run]));
  // The row's runs, and those that count for the chat's other waits, as isAssistantTyping does.
  const openRuns = [...turns].sort((left, right) => Date.parse(right.updatedAt ?? "") - Date.parse(left.updatedAt ?? ""));
  const activeRuns = openRuns.filter((run) => countsInTypingRow(run, { messages: [PROMPT], runs, nowMs: NOW }));
  const liveRuns = openRuns.filter((run) => isRunActivelyProgressing(run, NOW));
  const isAssistantTyping = activeRuns.some((run) => liveRuns.includes(run));
  if (!isAssistantTyping && !hasTypingRowOnlyTurn(activeRuns, liveRuns)) {
    return null;
  }
  const lanes = resolveTypingAgentLanes(activeRuns, new Map());
  const severalAgents = lanes.agents.length > 1;
  const nameOf = (run: RunRecord | null) => lanes.agentByRunId.get(run?.id ?? "")?.displayName ?? "Agent";
  const lines = resolveTypingTurnLines({
    activeRuns,
    conversationMessages: [PROMPT],
    runs,
    runtimes,
    severalAgents,
    viewer: { currentUserId: viewer, nameOf: (userId) => NAMES.get(userId), signIns },
  });
  const waiting = resolveAgentWaitingActivityCopy({
    displayNames: lanes.agents.map((agent) => agent.displayName),
    workspaceStarting,
    queued: activeRuns[0]?.status === "queued",
    runtimeLimit,
    turnEngineStartingLine: severalAgents ? null : lines[0]?.line ?? null,
  });
  const { label, ariaLabel } = severalAgents
    ? resolveMultiAgentTypingStatus(
        activeRuns.map((run) => ({ status: run.status, displayName: nameOf(run) })),
        {
          waits: lines.map(({ run, line, turns }) => ({ displayName: nameOf(run), line, turns })),
          starting: workspaceStarting ? waiting : null,
        },
      )
    : resolveSingleAgentTypingStatus({
        state: null,
        runStatus: activeRuns[0]?.status ?? null,
        agentName: nameOf(activeRuns[0] ?? null),
        waiting,
      });
  return {
    label,
    ariaLabel,
    note: lines.find((line) => line.waitingEngine?.owner?.isViewer)?.run?.id ?? null,
  };
}

describe("the typing row in the thread of an automation that reports findings only", () => {
  const evaluation = (reason: string) =>
    claudeCodeTurn("run-claudy", "claudy", {
      metadata: { groupParticipation: { decision: "agent_evaluation", reason, enforcedBy: "runtime-controller" } },
    });

  // A due run is skipped while one still waits: said nowhere, such an
  // automation had stopped for no reason a person could see.
  it("says that a run waits for its person's computer, with the note that starts it", () => {
    expect(typingRow([evaluation("automation_nothing_to_report")])).toMatchObject({
      label: "Waiting for your computer…",
      note: "run-claudy",
    });
  });

  it("still says nothing of an agent in a chat that nobody asked", () => {
    expect(typingRow([evaluation("skill_mode_ambient")])).toBeNull();
  });
});

describe("the typing row with several agents' turns in the chat", () => {
  const claudy = claudeCodeTurn("run-claudy", "claudy");
  const codey = codexTurn("run-codey", "codey", { after: [["run-claudy", "claudy"]] });

  it("says what each queued turn waits for, with the note of the one that waits for a computer", () => {
    expect(typingRow([claudy, codey])).toEqual({
      label: "2 queued · Waiting for your computer… · Waiting for @claudy to finish…",
      ariaLabel:
        "@claudy, @codey are queued; @claudy: Waiting for your computer…; @codey: Waiting for @claudy to finish…",
      note: "run-claudy",
    });
  });

  it("says the same in place of Starting workspace…, which neither turn waits for", () => {
    const row = typingRow([claudy, codey], { workspaceStarting: true });
    expect(row).toEqual(typingRow([claudy, codey]));
    expect(row?.label).not.toContain("Starting workspace…");
  });

  it("names its person's computer to a teammate, who gets no note", () => {
    expect(typingRow([claudy, codey], { viewer: ALEX })).toMatchObject({
      label: "2 queued · Waiting for Sam's computer… · Waiting for @claudy to finish…",
      note: null,
    });
  });

  it("says when a Claude plan's limit that holds the turn resets", () => {
    const resetsAt = new Date(NOW + 45 * 60_000).toISOString();
    const held = claudeCodeTurn("run-claudy", "claudy", { login: WORK });
    expect(typingRow([held, codey], { runtimes: [computerWith({ [WORK]: resetsAt })] })?.label).toBe(
      `2 queued · Waiting for your Claude plan's limit to reset at ${formatUsageLimitResetTime(Date.parse(resetsAt), NOW)}… · Waiting for @claudy to finish…`,
    );
  });

  // The controller holds a login at its limit on every computer, also one that
  // has the login ready since it restarted (11.20).
  it("says when a limit the controller recorded resets, by the login of the turn it words", () => {
    const resetsAt = new Date(NOW + 45 * 60_000).toISOString();
    const signIns = loginsWith({ [WORK]: resetsAt });
    expect(typingRow([claudeCodeTurn("run-claudy", "claudy", { login: WORK }), codey], { signIns })?.label).toBe(
      `2 queued · Waiting for your Claude plan's limit to reset at ${formatUsageLimitResetTime(Date.parse(resetsAt), NOW)}… · Waiting for @claudy to finish…`,
    );
    expect(typingRow([claudeCodeTurn("run-claudy", "claudy", { login: PERSONAL }), codey], { signIns })?.label).toBe(
      "2 queued · Waiting for your computer… · Waiting for @claudy to finish…",
    );
  });

  // "Starting Claude Code on this computer…" would seem to speak for @codey too.
  it("only counts a turn at work, and says that the one behind it waits for it", () => {
    const atWork = claudeCodeTurn("run-claudy", "claudy", { status: "in_progress" });
    expect(typingRow([atWork, codey])).toEqual({
      label: "1 working · 1 queued · Waiting for @claudy to finish…",
      ariaLabel: "@claudy is working; @codey is queued; @codey: Waiting for @claudy to finish…",
      note: null,
    });
    // A Claude Code turn behind another agent's needs no computer until that one has ended.
    const first = codexTurn("run-codey", "codey", { status: "in_progress" });
    const then = claudeCodeTurn("run-claudy", "claudy", { after: [["run-codey", "codey"]] });
    expect(typingRow([first, then])).toMatchObject({
      label: "1 working · 1 queued · Waiting for @codey to finish…",
      note: null,
    });
  });

  it("names the turn that holds up all the others when several wait one behind another", () => {
    // Queued at one moment, and by their ids the last one would come before the second.
    const first = codexTurn("run-first", "a", { status: "in_progress" });
    const second = codexTurn("run-second", "b", { after: [["run-first", "a"]] });
    const third = codexTurn("run-last", "c", { after: [["run-first", "a"], ["run-second", "b"]] });
    for (const turns of [[first, second, third], [third, second, first]]) {
      expect(typingRow(turns)?.label).toBe("1 working · 2 queued · Waiting for @a to finish…");
    }
  });

  it("words the viewer's own of two people's waiting turns, and to anyone else the newest", () => {
    const sams = claudeCodeTurn("run-sam", "claudy", { person: SAM, ageMs: 60_000 });
    const alexs = claudeCodeTurn("run-alex", "clara", { person: ALEX, ageMs: 1_000 });
    for (const turns of [[sams, alexs], [alexs, sams]]) {
      expect(typingRow(turns, { viewer: SAM })).toMatchObject({
        label: "2 queued · Waiting for your computer…",
        note: "run-sam",
      });
      expect(typingRow(turns, { viewer: ALEX })).toMatchObject({
        label: "2 queued · Waiting for your computer…",
        note: "run-alex",
      });
      expect(typingRow(turns, { viewer: "user-kim" })).toMatchObject({
        label: "2 queued · Waiting for Alex's computer…",
        note: null,
      });
    }
  });

  // One message queues both at one moment, and a refresh lists them in either order.
  it("keeps to one of the viewer's own two turns, and to that turn's note, after a refresh", () => {
    const claudys = claudeCodeTurn("run-claudy", "claudy", { login: WORK });
    const claras = claudeCodeTurn("run-clara", "clara", { login: PERSONAL });
    const runtimes = [
      computerWith({
        [WORK]: new Date(NOW + 45 * 60_000).toISOString(),
        [PERSONAL]: new Date(NOW + 3 * 60 * 60_000).toISOString(),
      }),
    ];
    const row = typingRow([claudys, claras], { runtimes });
    expect(row?.label).toMatch(/^2 queued · Waiting for your Claude plan's limit to reset at .+…$/);
    expect(typingRow([claras, claudys], { runtimes })).toEqual({ ...row, ariaLabel: expect.any(String) });
  });

  it("gives no reason where a queued turn waits for something else, which that reason would seem to cover", () => {
    const atWork = claudeCodeTurn("run-claudy", "claudy", { status: "in_progress" });
    const octo = turn("run-octo", "octo", { metadata: { aiAccessMode: "managed" } });
    expect(typingRow([atWork, codey, octo])).toMatchObject({ label: "1 working · 2 queued", note: null });
    // With nothing worded, a start of the space's machine is still what the row says.
    expect(typingRow([codexTurn("run-codey", "codey"), octo], { workspaceStarting: true })?.label).toBe(
      "Starting workspace…",
    );
  });

  // "@octo …, @claudy …" with nothing to write: both can start at once, @octo's
  // on the space's machine and @claudy's on the computer. "Waiting for your
  // computer…" took the place of what @octo's turn waits for.
  it("says what the space's machine is doing too while another queued turn waits for it", () => {
    const octo = turn("run-octo", "octo", { metadata: { aiAccessMode: "managed" } });
    expect(typingRow([octo, claudy], { workspaceStarting: true })).toEqual({
      label: "Starting workspace… · Waiting for your computer…",
      ariaLabel: "Starting workspace…; @claudy: Waiting for your computer…",
      note: "run-claudy",
    });
    const runtimeLimit = { limitReached: true, blockerProjectLabel: "Demo", blockerRuntimeLabel: null };
    expect(typingRow([octo, claudy], { workspaceStarting: true, runtimeLimit })?.label).toMatch(
      /^Waiting for a free hosted machine\. Stop one in "Demo" .+ · Waiting for your computer…$/,
    );
    // Not while its lines speak for every queued turn, however many those are.
    const clara = codexTurn("run-clara", "clara", { after: [["run-claudy", "claudy"], ["run-codey", "codey"]] });
    expect(typingRow([claudy, codey, clara], { workspaceStarting: true })?.label).toBe(
      "3 queued · Waiting for your computer… · Waiting for @claudy to finish…",
    );
  });

  // The prompt carries its first agent's stamp, which says nothing of the others.
  it("goes by the turn's own stamp, never by the one on the message", () => {
    const unstamped = turn("run-codey", "codey", {});
    const octo = turn("run-octo", "octo", { status: "in_progress" });
    expect(typingRow([octo, unstamped])).toMatchObject({ label: "1 working · 1 queued", note: null });
  });

  // It counted one, as "1 working · 1 queued".
  it("says nothing of a group evaluation, which stays silent until it speaks", () => {
    const octo = turn("run-octo", "octo", { status: "in_progress" });
    for (const status of ["queued", "in_progress"] as const) {
      const evaluation = claudeCodeTurn("run-claudy", "claudy", {
        status,
        metadata: { groupParticipation: { decision: "agent_evaluation" } },
      });
      expect(typingRow([octo, evaluation])).toEqual(typingRow([octo]));
      expect(typingRow([evaluation])).toBeNull();
    }
  });
});

describe("the typing row with one agent's turns in the chat", () => {
  it("still words a lone Claude Code turn, with its note", () => {
    expect(typingRow([claudeCodeTurn("run-claudy", "claudy")])).toEqual({
      label: "Waiting for your computer…",
      ariaLabel: "@claudy: Waiting for your computer…",
      note: "run-claudy",
    });
    expect(typingRow([claudeCodeTurn("run-claudy", "claudy", { status: "in_progress" })])).toMatchObject({
      label: "Starting Claude Code on this computer…",
      note: null,
    });
  });

  // The part of a later message that found @claudy busy (D61): the computer
  // is at work on the turn before it, so it is not what this one waits for.
  it("says a busy agent's part waits for that agent's earlier turn, not for the computer", () => {
    const running = claudeCodeTurn("run-first", "claudy", { status: "in_progress", ageMs: 60_000 });
    const part = claudeCodeTurn("run-second", "claudy", { after: [["run-first", "claudy"]] });
    expect(typingRow([running, part])).toMatchObject({
      label: "Waiting for @claudy's earlier turn to finish…",
      note: null,
    });
  });

  // @claudy's first turn waited for the computer when they sent "@codey …,
  // @claudy …", and @codey is done. The row spoke for the later turn, so
  // nothing named the computer any more and Start was gone. Five minutes take
  // the first turn out of the live runs, but it still holds up the second.
  it("says what a busy agent's first turn waits for, with its note, while the agent hasn't started that one either", () => {
    for (const ageMs of [60_000, STALE_QUEUED_RUN_TIMEOUT_MS + 60_000]) {
      const first = claudeCodeTurn("run-first", "claudy", { ageMs, login: WORK });
      const second = claudeCodeTurn("run-second", "claudy", { login: PERSONAL, after: [["run-first", "claudy"]] });
      expect(typingRow([first, second])).toEqual({
        label: "Waiting for your computer…",
        ariaLabel: "@claudy: Waiting for your computer…",
        note: "run-first",
      });
      // The limit that holds the first turn's login, not the second's.
      const resetsAt = new Date(NOW + 45 * 60_000).toISOString();
      expect(typingRow([first, second], { runtimes: [computerWith({ [WORK]: resetsAt })] })?.label).toBe(
        `Waiting for your Claude plan's limit to reset at ${formatUsageLimitResetTime(Date.parse(resetsAt), NOW)}…`,
      );
    }
  });

  it("says what the space's machine is doing while a busy agent's first turn waits for one", () => {
    const first = codexTurn("run-first", "codey", { ageMs: 60_000 });
    const second = codexTurn("run-second", "codey", { after: [["run-first", "codey"]] });
    expect(typingRow([first, second], { workspaceStarting: true })).toMatchObject({
      label: "Starting workspace…",
      note: null,
    });
    // The runtime limit's notice says which machine to stop.
    const runtimeLimit = { limitReached: true, blockerProjectLabel: "Demo", blockerRuntimeLabel: null };
    expect(typingRow([first, second], { runtimeLimit })?.label).toMatch(
      /^Waiting for a free hosted machine\. Stop one in "Demo"/,
    );
  });
});

// The chat's other waits, such as an image's, let go of every queued turn after
// five minutes (useConversationQueuedTurns.test.tsx). The row went with them
// while @codey's turn still waited behind @claudy's, and while @claudy's own
// waited for the computer.
describe("the typing row after five minutes in the queue", () => {
  const ageMs = STALE_QUEUED_RUN_TIMEOUT_MS + 60_000;
  const claudy = claudeCodeTurn("run-claudy", "claudy", { ageMs });
  const codey = codexTurn("run-codey", "codey", { ageMs, after: [["run-claudy", "claudy"]] });

  // Nothing gives such a turn up (11.7), and a plan's limit can hold it for
  // hours. The chat read as if the message had been ignored, and the turn then
  // ran by itself.
  it("still shows for a Claude Code turn, with its note, for as long as it waits for a computer", () => {
    for (const waitedMs of [ageMs, 5 * 60 * 60_000, 6 * 24 * 60 * 60_000]) {
      const waiting = claudeCodeTurn("run-claudy", "claudy", { ageMs: waitedMs, login: WORK });
      for (const workspaceStarting of [false, true]) {
        expect(typingRow([waiting], { workspaceStarting })).toEqual({
          label: "Waiting for your computer…",
          ariaLabel: "@claudy: Waiting for your computer…",
          note: "run-claudy",
        });
      }
      expect(typingRow([waiting], { viewer: ALEX })).toMatchObject({ label: "Waiting for Sam's computer…", note: null });
      const resetsAt = new Date(NOW + 45 * 60_000).toISOString();
      expect(typingRow([waiting], { runtimes: [computerWith({ [WORK]: resetsAt })] })?.label).toBe(
        `Waiting for your Claude plan's limit to reset at ${formatUsageLimitResetTime(Date.parse(resetsAt), NOW)}…`,
      );
    }
    // Beside another agent's newer turn too.
    const octo = turn("run-octo", "octo", { status: "in_progress" });
    expect(typingRow([claudy, octo])).toMatchObject({
      label: "1 working · 1 queued · Waiting for your computer…",
      note: "run-claudy",
    });
  });

  it("still shows for a turn that waits for an earlier one, and says whose", () => {
    for (const workspaceStarting of [false, true]) {
      expect(typingRow([claudy, codey], { workspaceStarting })).toMatchObject({
        label: "2 queued · Waiting for your computer… · Waiting for @claudy to finish…",
        note: "run-claudy",
      });
    }
    const atWork = claudeCodeTurn("run-claudy", "claudy", { status: "in_progress" });
    expect(typingRow([atWork, codey])?.label).toBe("1 working · 1 queued · Waiting for @claudy to finish…");
  });

  it("goes with any other turn that waits for none, such as one for the space's machine", () => {
    expect(typingRow([codexTurn("run-codey", "codey", { ageMs })])).toBeNull();
    expect(typingRow([turn("run-octo", "octo", { ageMs, metadata: { aiAccessMode: "managed" } })])).toBeNull();
  });

  // Its own wait starts only then (runLiveness): @codey's turn needs the
  // machine once @claudy's long one is done.
  it("gives such a turn five minutes of its own once the earlier one has ended", () => {
    const endedAgo = (endedMs: number): RunRecord => ({
      ...claudeCodeTurn("run-claudy", "claudy", { status: "success", ageMs }),
      updatedAt: new Date(NOW - endedMs).toISOString(),
    });
    expect(typingRow([endedAgo(60_000), codey])).toMatchObject({ label: "Thinking…", note: null });
    expect(typingRow([endedAgo(ageMs), codey])).toBeNull();
    // A Claude Code turn then waits for its computer.
    const then = claudeCodeTurn("run-then", "clara", { ageMs, after: [["run-claudy", "claudy"]] });
    expect(typingRow([endedAgo(ageMs), then])).toMatchObject({ label: "Waiting for your computer…", note: "run-then" });
  });

  // One can still wait for a computer that went off, or whose login reached its
  // limit, after it was sent.
  it("doesn't show for a group evaluation, which stays silent until it speaks", () => {
    const metadata = { groupParticipation: { decision: "agent_evaluation" } };
    const evaluation = codexTurn("run-codey", "codey", { ageMs, after: [["run-claudy", "claudy"]], metadata });
    expect(typingRow([claudy, evaluation])).toEqual(typingRow([claudy]));
    expect(typingRow([claudeCodeTurn("run-claudy", "claudy", { ageMs, metadata })])).toBeNull();
  });
});
