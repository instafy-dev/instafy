import { describe, expect, it } from "vitest";

import type { ControllerRuntimeStatusEntry } from "../../services/runtimeController/runtimes";
import type { RunRecord } from "../../types";
import {
  COMPUTER_BACK_LINE_MS,
  computerBackLineEndsAt,
  computerWaitLine,
  isRunLiveForChat,
  resolveComputerWait,
} from "../computerWait";
import { isRunActivelyProgressing } from "../runLiveness";

const NOW = Date.parse("2026-12-12T09:00:00.000Z");
const VIEWER = "viewer";
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

/** The viewer's own computer, up as the controller last read it. */
function computer(patch: Partial<ControllerRuntimeStatusEntry> = {}): ControllerRuntimeStatusEntry {
  return {
    runtimeId: "computer",
    status: "ready",
    provider: "self-hosted",
    idleTtlSeconds: 600,
    lastSeenAt: ago(5),
    isUpOrStarting: true,
    isLocal: true,
    isPrivateSelfHosted: true,
    isPreferred: true,
    health: "online",
    ...patch,
  };
}

/** What the controller says of the computer once it has been silent for more than 90 seconds. */
const asleep = computer({ lastSeenAt: ago(95), health: "idle", isUpOrStarting: false });

/** The viewer's message to their own AI, sent ten minutes ago and never started. */
function run(patch: Partial<RunRecord> = {}, metadata: Record<string, unknown> = {}): RunRecord {
  return {
    id: "run",
    projectId: "space",
    sessionId: null,
    conversationId: "chat",
    promptId: null,
    runType: "prompt",
    status: "queued",
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata: { aiAccessMode: "byoc", initiatingUserId: VIEWER, ...metadata },
    createdAt: ago(600),
    updatedAt: ago(600),
    ...patch,
  };
}

const waitOf = (
  entry: ControllerRuntimeStatusEntry | null,
  record: RunRecord = run(),
  viewerUserId: string | null = VIEWER,
) => resolveComputerWait({ run: record, computer: entry, viewerUserId, nowMs: NOW });

describe("resolveComputerWait", () => {
  it("says the viewer's computer is asleep while the controller has it away, however long the turn waits", () => {
    expect(waitOf(asleep)).toBe("asleep");
    expect(waitOf(computer({ status: "stopped", health: "offline", isUpOrStarting: false, lastSeenAt: ago(9 * 3600) }))).toBe(
      "asleep",
    );
    // A message asked for its start, which only its person makes.
    expect(waitOf(computer({ status: "requested", health: "offline" }))).toBe("asleep");
    // A controller older than isUpOrStarting: once the computer reads offline.
    expect(waitOf(computer({ isUpOrStarting: undefined, health: "offline", lastSeenAt: ago(3600) }))).toBe("asleep");
    expect(waitOf(computer({ isUpOrStarting: undefined, health: "idle", lastSeenAt: ago(95) }))).toBeNull();
  });

  // The page reads its machines only now and then while the computer is up,
  // so the last heartbeat it knows of can be long gone: the controller's own
  // word decides, never the age of that read.
  it("never calls a computer asleep that the controller last read as up", () => {
    expect(waitOf(computer({ lastSeenAt: ago(600), health: "idle" }))).toBeNull();
    expect(waitOf(computer({ lastSeenAt: null }))).toBeNull();
  });

  // The controller holds what waited for the computer for four minutes after
  // its return, and what was sent up to 45 seconds before it was heard from
  // again counts as sent since (`waited_for_a_computer_just_back`).
  it("says the computer just came back for the four minutes the controller holds the turn", () => {
    expect(waitOf(computer({ backSince: ago(60) }))).toBe("back");
    expect(waitOf(computer({ backSince: ago(239) }))).toBe("back");
    expect(waitOf(computer({ backSince: new Date(NOW + 5_000).toISOString() }))).toBeNull();
    expect(waitOf(computer({ backSince: "soon" }))).toBeNull();
    expect(waitOf(computer({ backSince: ago(60) }), run({ createdAt: ago(100) }))).toBeNull();
    expect(waitOf(computer({ backSince: ago(60) }), run({ createdAt: ago(106) }))).toBe("back");
    expect(waitOf(computer({ backSince: ago(60) }), run({ createdAt: null }))).toBeNull();
  });

  it("leaves every other turn to its own words", () => {
    // Instafy AI's turn waits for a hosted machine, a turn engine's words its own wait.
    expect(waitOf(asleep, run({}, { aiAccessMode: "managed" }))).toBeNull();
    expect(waitOf(asleep, run({}, { aiAccessMode: "claude-code" }))).toBeNull();
    expect(waitOf(asleep, run({ metadata: null }))).toBeNull();
    // A teammate's turn, a turn at work, a hosted chat machine and no viewer.
    expect(waitOf(asleep, run({}, { initiatingUserId: "teammate" }))).toBeNull();
    expect(waitOf(asleep, run({ status: "in_progress" }))).toBeNull();
    expect(waitOf({ ...asleep, isPrivateSelfHosted: false })).toBeNull();
    expect(waitOf(null)).toBeNull();
    expect(waitOf(asleep, run(), null)).toBeNull();
  });

  // The line ended at four minutes while a computer that went back to sleep
  // late in them still read as up, so the row dropped or read "Thinking…"
  // until the computer was stopped for its silence. It now stays until such a
  // computer reads as away: 90 seconds of silence and one five-second read.
  it("says the computer is back until one that went back to sleep would read as away", () => {
    expect(COMPUTER_BACK_LINE_MS).toBe((240 + 90 + 5) * 1000);
    expect(waitOf(computer({ backSince: ago(250) }))).toBe("back");
    expect(waitOf(computer({ backSince: ago(334) }))).toBe("back");
    expect(waitOf(computer({ backSince: ago(335) }))).toBeNull();
    expect(computerBackLineEndsAt(computer({ backSince: ago(60) }))).toBe(NOW + 275_000);
    expect(computerBackLineEndsAt(computer({ backSince: "soon" }))).toBeNull();
    expect(computerBackLineEndsAt(null)).toBeNull();
  });

  // A computer can sleep again minutes after a wake, and it may have been quit
  // or stopped rather than asleep: neither line promises a start.
  it("words the wait in one line", () => {
    expect(computerWaitLine("asleep")).toBe("Waiting for your computer to come back.");
    expect(computerWaitLine("back")).toBe(
      "Your computer just came back. This starts once it has been back for a few minutes.",
    );
  });
});

describe("isRunLiveForChat", () => {
  // A queued run reads as stale after five minutes (runLiveness), and the
  // chat dropped its waiting sign then, while the message still waited.
  it("keeps a turn that waits for the viewer's computer live past the five minutes", () => {
    expect(isRunActivelyProgressing(run(), NOW)).toBe(false);
    expect(isRunLiveForChat(run(), NOW, asleep, VIEWER)).toBe(true);
    expect(isRunLiveForChat(run(), NOW, computer({ backSince: ago(60) }), VIEWER)).toBe(true);
    expect(isRunLiveForChat(run(), NOW, computer(), VIEWER)).toBe(false);
    expect(isRunLiveForChat(run({}, { aiAccessMode: "managed" }), NOW, asleep, VIEWER)).toBe(false);
    expect(isRunLiveForChat(run({ createdAt: ago(10), updatedAt: ago(10) }), NOW, computer(), VIEWER)).toBe(true);
  });

  // Past the controller's four minutes the turn waits for the computer's next
  // poll, or for the page to read that the computer went back to sleep.
  it("keeps the turn live while the chat says the computer is back", () => {
    expect(isRunLiveForChat(run(), NOW, computer({ backSince: ago(250) }), VIEWER)).toBe(true);
    expect(isRunLiveForChat(run(), NOW, computer({ backSince: ago(336) }), VIEWER)).toBe(false);
  });
});
