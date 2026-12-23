// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Registers the application's turn engines, as the application does at startup.
import "../../../../features/applicationFrontendFeatureComposition";
import { newestTurnEngineStartingLine } from "../../../../conversations/runFailurePresentation";
import { setClaudeCodeLoginsLoaderForTests, type ClaudeCodeLogin } from "../../../../features/claudeCode/claudeCodeLoginsStore";
import type { RunRecord } from "../../../../types";
import { useWaitingTurnSignIns } from "../useWaitingTurnSignIns";

// docs/Local-Engine-Turns.md 5.3, 11.20: a waiting Claude Code turn's line
// names the limit the controller holds its login for, which only the person's
// own list of logins says where a computer restarted since or another one runs
// the space. So the chat lists them while such a turn waits.

const SAM = "user-sam";
const ALEX = "user-alex";
const WORK = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
const LIMIT_LINE = /^Waiting for your Claude plan's limit to reset at .+…$/u;

/** A Claude Code turn of `person`'s on the Work login, as the controller stamps its run. */
function turn(id: string, status: RunRecord["status"], person = SAM, updatedAt = "2026-12-23T12:00:00Z"): RunRecord {
  return {
    id,
    projectId: "project-1",
    sessionId: null,
    conversationId: "chat-1",
    promptId: null,
    runType: "prompt",
    status,
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata: {
      jobId: id,
      initiatingUserId: person,
      aiAccessMode: "claude-code",
      claudeCode: { version: 1, loginId: WORK },
      managedAiUsed: false,
    },
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("the viewer's sign-ins while a turn of theirs waits", () => {
  let container: HTMLDivElement;
  let root: Root;
  /** The controller's list, and how often the chat asked for it. */
  let logins: ClaudeCodeLogin[];
  const list = vi.fn(async () => ({ success: true as const, logins }));

  function Line({ active, others }: { active: RunRecord[]; others: RunRecord[] }) {
    const signIns = useWaitingTurnSignIns({
      activeRuns: active,
      runs: Object.fromEntries([...active, ...others].map((run) => [run.id, run])),
      currentUserId: SAM,
    });
    return (
      <p>
        {newestTurnEngineStartingLine({
          conversationMessages: [],
          run: active[0],
          viewer: { currentUserId: SAM, nameOf: () => "Alex", signIns },
          runtimes: [],
        })}
      </p>
    );
  }

  async function render(active: RunRecord[], others: RunRecord[] = []) {
    await act(async () => root.render(<Line active={active} others={others} />));
  }

  async function focus() {
    await act(async () => window.dispatchEvent(new Event("focus")));
  }

  const line = () => container.textContent;
  const limited = (): ClaudeCodeLogin => ({
    id: WORK,
    label: "Work",
    createdAt: "2026-11-01T09:00:00Z",
    limitResetsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  });
  const withRoom = (): ClaudeCodeLogin => ({ id: WORK, label: "Work", createdAt: "2026-11-01T09:00:00Z" });

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    logins = [withRoom()];
    list.mockClear();
    setClaudeCodeLoginsLoaderForTests(list);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    setClaudeCodeLoginsLoaderForTests(null);
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("names a limit the controller recorded before the turn was sent", async () => {
    logins = [limited()];
    await render([turn("run-1", "queued")]);
    expect(line()).toMatch(LIMIT_LINE);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("names the limit once another turn of theirs ends at it, in any chat", async () => {
    const waiting = turn("run-2", "queued");
    await render([waiting], [turn("run-1", "in_progress")]);
    expect(line()).toBe("Waiting for your computer…");
    expect(list).toHaveBeenCalledTimes(1);
    // A turn that goes on, or a teammate's that ends, says nothing of the viewer's plan.
    await render([waiting], [turn("run-1", "in_progress", SAM, "2026-12-23T12:01:00Z"), turn("run-0", "failed", ALEX)]);
    expect(list).toHaveBeenCalledTimes(1);

    logins = [limited()];
    await render([waiting], [turn("run-1", "failed", SAM, "2026-12-23T12:02:00Z")]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(line()).toMatch(LIMIT_LINE);
  });

  it("lets the limit go once it resets, or once the person comes back after having it cleared", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    logins = [limited()];
    await render([turn("run-1", "queued")]);
    expect(line()).toMatch(LIMIT_LINE);
    // Back within half a minute: the list is recent enough.
    vi.advanceTimersByTime(20_000);
    await focus();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    logins = [withRoom()];
    await focus();
    expect(list).toHaveBeenCalledTimes(2);
    expect(line()).toBe("Waiting for your computer…");

    logins = [limited()];
    await render([turn("run-2", "queued")]);
    expect(line()).toMatch(LIMIT_LINE);
    await act(async () => vi.advanceTimersByTime(60 * 60_000));
    expect(line()).toBe("Waiting for your computer…");
  });

  it("lists nothing for a turn that runs, a teammate's, or one no engine runs", async () => {
    logins = [limited()];
    await render([turn("run-1", "in_progress")]);
    expect(line()).toBe("Starting Claude Code on this computer…");
    await render([turn("run-1", "queued", ALEX)]);
    expect(line()).toBe("Waiting for Alex's computer…");
    await render([{ ...turn("run-1", "queued"), metadata: { initiatingUserId: SAM, aiAccessMode: "managed" } }]);
    expect(line()).toBe("");
    await focus();
    expect(list).not.toHaveBeenCalled();
  });
});
