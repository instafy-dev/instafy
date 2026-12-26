// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Registers the application's turn engines, as the application does when it
// builds its feature composition at startup (features/turnEngineRegistry.ts).
import "../../../../features/applicationFrontendFeatureComposition";
import {
  resolveRunFailurePresentation,
  type RunFailurePresentation,
  type TurnEngineTurnOwner,
} from "../../../../conversations/runFailurePresentation";
import { forgetClaudeCodeRuntimesHereForTests } from "../../../../features/claudeCode/claudeCodeDesktop";
import { setClaudeCodeLoginsLoaderForTests, type ClaudeCodeLogin } from "../../../../features/claudeCode/claudeCodeLoginsStore";
import type { ControllerRuntimeStatusEntry } from "../../../../services/runtimeController/runtimes";
import type { ChatMessage } from "../../types";
import {
  RunFailureMessageBody,
  RunFailureRetryProvider,
  type RunFailureRetryContextValue,
} from "../RunFailureNotice";

const runtimeState = vi.hoisted(() => ({ runtimeStatuses: [] as ControllerRuntimeStatusEntry[] }));

vi.mock("../../../../runtime/RuntimeStateProvider", async () => ({
  ...(await vi.importActual<typeof import("../../../../runtime/RuntimeStateProvider")>(
    "../../../../runtime/RuntimeStateProvider",
  )),
  useOptionalRuntimeState: () => runtimeState,
}));

const RAW = "claude: Invalid API key · Please run /login";
const SENDER_SENTENCE =
  "Claude Code isn't signed in on the computer running this space. In a terminal there, run claude and sign in with /login, then send your message again.";

// A failed Claude Code turn as the controller records it (docs/Local-Engine-Turns.md 2.6).
const FAILURE: ChatMessage = {
  id: "failure-lane",
  role: "assistant",
  authorId: null,
  content: RAW,
  timestamp: 2,
  files: null,
  messageType: "error",
  metadata: {
    source: "agent",
    outcome: "failed",
    messageType: "error",
    jobId: "job-lane",
    aiAccessMode: "claude-code",
    claudeCode: { version: 1 },
    claudeCodeFailure: "not_signed_in",
    runtimePreference: { runtimeId: "runtime-mac", source: "conversation" },
  },
};

function presentationOf(message: ChatMessage): RunFailurePresentation {
  const resolved = resolveRunFailurePresentation({ metadata: message.metadata, content: message.content, assumeFailed: true });
  if (!resolved) {
    throw new Error("expected a failure presentation");
  }
  return resolved;
}

const STEPS = <div data-testid="fixture-turn-steps">Edited README.md</div>;

function context(owner: TurnEngineTurnOwner | null, overrides: Partial<RunFailureRetryContextValue> = {}) {
  return {
    pendingRetryKey: null,
    requestRetry: vi.fn(),
    autoRetryingKey: null,
    isRetrySuperseded: () => false,
    onConnectAi: vi.fn(),
    turnEngineOwnerOf: () => owner,
    ...overrides,
  } satisfies RunFailureRetryContextValue;
}

describe("the failure card of a turn-engine turn", () => {
  let container: HTMLDivElement;
  let root: Root;
  /** The sender's Claude Code logins, as the controller lists them; nothing reaches one. */
  let listLogins: ReturnType<typeof vi.fn<() => Promise<{ success: true; logins: ClaudeCodeLogin[] }>>>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    runtimeState.runtimeStatuses = [];
    listLogins = vi.fn(async () => ({ success: true as const, logins: [] }));
    setClaudeCodeLoginsLoaderForTests(listLogins);
    forgetClaudeCodeRuntimesHereForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    setClaudeCodeLoginsLoaderForTests(null);
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(
    value: RunFailureRetryContextValue | null,
    { message = FAILURE, steps = null }: { message?: ChatMessage; steps?: ReactNode } = {},
  ) {
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={value}>
          <RunFailureMessageBody message={message} presentation={presentationOf(message)} steps={steps} />
        </RunFailureRetryProvider>,
      );
    });
  }

  const query = (testId: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  const sentence = () => container.querySelector('[data-testid="run-failure-body"] p')?.textContent ?? "";

  // docs/Local-Engine-Turns.md 11.14: a lane failure offers Try again as any
  // failure does; the resend goes to the same agent, so to Claude Code again.
  it("gives its person the code's sentence and Try again, but no Manage AI or Connect AI", async () => {
    const requestRetry = vi.fn();
    await render(context({ isViewer: true, name: "Ada" }, { requestRetry }));
    expect(sentence()).toBe(SENDER_SENTENCE);
    expect(query("run-failure-manage-ai")).toBeNull();
    expect(query("run-failure-connect-ai")).toBeNull();
    const retry = query("run-failure-retry");
    expect(retry?.textContent).toBe("Try again");
    await act(async () => {
      retry?.click();
    });
    expect(requestRetry).toHaveBeenCalledExactlyOnceWith(FAILURE);
    await act(async () => {
      query("run-failure-details-toggle")?.click();
    });
    expect(query("run-failure-details")?.textContent).toBe(RAW);
  });

  it("reads Retried once it was sent again", async () => {
    await render(context({ isViewer: true, name: "Ada" }, { isRetrySuperseded: () => true }));
    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-retried")?.textContent).toBe("Retried");
  });

  it("names the computer that took the lease only for its sender", async () => {
    runtimeState.runtimeStatuses = [
      { runtimeId: "runtime-mac", displayName: "Preferred Mac" },
      { runtimeId: "leased-mac", displayName: "Studio Mac" },
    ] as ControllerRuntimeStatusEntry[];
    const message = {
      ...FAILURE,
      metadata: { ...FAILURE.metadata, leaseMetrics: { leasedByRuntimeId: "leased-mac" } },
    };
    await render(context({ isViewer: true, name: "Ada" }), { message });
    expect(sentence()).toContain("on Studio Mac");
    await render(context({ isViewer: false, name: "Ada" }), { message });
    expect(container.textContent).not.toContain("Studio Mac");
  });

  // docs/Local-Engine-Turns.md 5.5, 11.19: with several logins, a plain claude
  // in a terminal can open one that is signed in already.
  it("names its sender's login that isn't signed in once their logins load, and nobody else reads or loads one", async () => {
    const WORK = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
    const message = { ...FAILURE, metadata: { ...FAILURE.metadata, claudeCode: { version: 1, loginId: WORK } } };
    let listed: (value: { success: true; logins: ClaudeCodeLogin[] }) => void = () => {};
    listLogins.mockImplementation(() => new Promise((resolve) => { listed = resolve; }));
    for (const owner of [{ isViewer: false, name: "Ada" }, null]) {
      await render(context(owner), { message });
      expect(listLogins).not.toHaveBeenCalled();
    }
    // Nothing else in the chat names a login: the card asks for the list itself.
    await render(context({ isViewer: true, name: "Ada" }), { message });
    expect(listLogins).toHaveBeenCalledTimes(1);
    expect(sentence()).toBe(SENDER_SENTENCE);
    await act(async () => {
      listed({
        success: true,
        logins: [
          { id: "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02", label: "Personal", createdAt: "" },
          { id: WORK, label: "Work", createdAt: "" },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(sentence()).toContain("Claude Code isn't signed in to your “Work” login on the computer running this space.");
    expect(sentence()).toContain("→ Manage to see this login's folder");
    // It stays a failure to try again: which login the agent uses is not at fault.
    expect(query("run-failure-choose-login")).toBeNull();
    expect(query("run-failure-retry")?.textContent).toBe("Try again");
    await render(context({ isViewer: false, name: "Ada" }), { message });
    expect(container.textContent).not.toContain("Work");
  });

  it("says this computer to its sender at the computer that ran it, in Instafy Desktop", async () => {
    runtimeState.runtimeStatuses = [
      { runtimeId: "runtime-mac", displayName: "Instafy Desktop" },
    ] as ControllerRuntimeStatusEntry[];
    Object.assign(window, {
      instafyDesktop: { desktopRuntimeStatus: async () => ({ running: true, projectId: "project-1", runtimeId: "runtime-mac" }) },
    });
    await render(context({ isViewer: true, name: "Ada" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(sentence()).toBe(
      "Claude Code isn't signed in on this computer. In a terminal, run claude and sign in with /login, then send your message again.",
    );
    expect(sentence()).not.toMatch(/on Instafy Desktop|there/);
    await render(context({ isViewer: false, name: "Ada" }));
    expect(container.textContent).not.toContain("this computer");
  });

  it("adds what the sender's own runtime says about the version", async () => {
    runtimeState.runtimeStatuses = [
      {
        runtimeId: "runtime-mac",
        claudeCode: { ready: true, reason: null, cli: "2.3.0", verified: false, logins: {} },
      } as ControllerRuntimeStatusEntry,
    ];
    await render(context({ isViewer: true, name: null }));
    expect(sentence()).toBe(
      `${SENDER_SENTENCE} If you're signed in, this newer Claude Code may no longer let other apps use your sign-in.`,
    );
  });

  // docs/Local-Engine-Turns.md 5.5: "Teammates see only" that it couldn't
  // finish. The raw text is about its person's own sign-in, plan or computer.
  it("shows teammates only that it could not finish", async () => {
    await render(context({ isViewer: false, name: "Ada" }));
    expect(sentence()).toBe("Claude Code couldn't finish this turn on Ada's computer.");
    expect(query("run-failure-retry")).toBeNull();
    // The sender's wording and the raw text stay theirs: with no steps, there
    // is no Details to open.
    expect(container.textContent).not.toMatch(/terminal|signed in/);
    expect(query("run-failure-details-toggle")).toBeNull();
    expect(container.textContent).not.toContain(RAW);
  });

  it("keeps failure diagnostics and detailed steps private", async () => {
    await render(context({ isViewer: false, name: "Ada" }), { steps: STEPS });
    await act(async () => {
      query("run-failure-details-toggle")?.click();
    });
    expect(query("run-failure-details-toggle")).toBeNull();
    expect(container.querySelector('[data-testid="fixture-turn-steps"]')).toBeNull();
    expect(query("run-failure-details")).toBeNull();
    expect(container.textContent).not.toContain(RAW);

    // Its sender gets both.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await render(context({ isViewer: true, name: "Ada" }), { steps: STEPS });
    await act(async () => {
      query("run-failure-details-toggle")?.click();
    });
    expect(query("run-failure-details")?.textContent).toBe(RAW);
    expect(container.querySelector('[data-testid="fixture-turn-steps"]')).not.toBeNull();
  });

  it("words it for everyone else when the chat cannot tell whose turn it was", async () => {
    await render(context(null));
    expect(sentence()).toBe("Claude Code couldn't finish this turn on the sender's computer.");
    expect(container.textContent).not.toContain(RAW);
    // Without a retry context (the read-only run trace), nothing is offered.
    await render(null);
    expect(sentence()).toBe("Claude Code couldn't finish this turn on the sender's computer.");
    expect(query("run-failure-retry")).toBeNull();
    expect(container.textContent).not.toContain(RAW);
  });
});

// A failure the controller did not stamp, or one of an engine this Studio was
// not built with, reads as any other failure: only the controller's stamp
// makes the engine word it.
describe("the failure card of a turn without the controller's stamp", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    runtimeState.runtimeStatuses = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  function failure(metadata: Record<string, unknown>): ChatMessage {
    return { ...FAILURE, id: "failure-plain", content: "The build script stopped halfway", metadata };
  }

  async function render(message: ChatMessage, value: RunFailureRetryContextValue) {
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={value}>
          <RunFailureMessageBody message={message} presentation={presentationOf(message)} />
        </RunFailureRetryProvider>,
      );
    });
  }

  const query = (testId: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  const sentence = () => container.querySelector('[data-testid="run-failure-body"] p')?.textContent ?? "";

  it("reads a recorded message that names the engine as an ordinary failure", async () => {
    // What any member could record: the mode, without the stamp or the code.
    const recorded = failure({ source: "agent", messageType: "error", outcome: "failed", aiAccessMode: "claude-code" });
    await render(recorded, context({ isViewer: true, name: "Ada" }));
    expect(sentence()).toBe("The build script stopped halfway");
    expect(container.textContent).not.toContain("Claude Code");
    expect(query("run-failure-retry")?.textContent).toBe("Try again");
  });

  it("reads a failure of an engine this Studio was not built with as an ordinary failure", async () => {
    const otherEngine = failure({ source: "agent", outcome: "failed", jobId: "job-1", aiAccessMode: "future-engine" });
    await render(otherEngine, context({ isViewer: true, name: null }));
    expect(sentence()).toBe("The build script stopped halfway");
    expect(query("run-failure-retry")?.textContent).toBe("Try again");
  });
});
