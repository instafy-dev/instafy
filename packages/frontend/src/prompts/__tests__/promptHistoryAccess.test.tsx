// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialState } from "../../conversations/conversationState";
import { usePromptBootstrap } from "../../screens/studio/hooks/usePromptBootstrap";

const SPACE = "11111111-2222-4333-8444-555555555555";
const CHAT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LINK = `/studio?projectId=${SPACE}&conversationControllerId=${CHAT}`;
const ready = {
  activeProjectId: SPACE, projectInitialized: true, projectAccessConfirmed: true, projectCapabilitiesResolved: true,
  projectAccessPending: false, projectAccessBlocked: false, projectAccessUnavailable: false,
};
let project = ready;
const mocks = vi.hoisted(() => ({ listMessages: vi.fn(), setControllerId: vi.fn() }));
vi.mock("../../sdk/instafy", () => ({
  controllerClient: { core: { enabled: true }, projects: {}, conversations: { listMessages: mocks.listMessages } },
}));
vi.mock("../../projects/useProject", () => ({ useProject: () => project }));
vi.mock("../../projects/ProjectStateProvider", () => ({ useProjectState: () => project }));
vi.mock("../../providers/AuthProvider", () => ({ useAuth: () => ({ user: { id: "reader" } }) }));
vi.mock("../../runtime/useRuntime", () => ({ useRuntime: () => ({ runs: {}, runtime: {} }) }));
vi.mock("../../status/useStatus", () => ({ useStatus: () => ({}) }));
vi.mock("../../conversations/ConversationsProvider", () => ({
  useConversations: () => {
    const state = createInitialState(SPACE);
    return {
      ...state, activeConversation: state.conversations[0], activeConversationId: state.activeId,
      setConversationControllerId: mocks.setControllerId, remoteConversationHistoryResolved: false,
    };
  },
}));
vi.mock("../../conversations/useConversationSubmitFlow", () => ({
  buildConversationAgentHandles: () => [],
  useConversationSubmitFlow: () => ({ pendingAgentEvaluationRunIdsRef: { current: new Set() } }),
}));

// The prompt handler also mounts on the missing-space page, without ChatPanel.
function PromptBootstrap() {
  usePromptBootstrap();
  return null;
}

describe("prompt bootstrap on a direct chat link", () => {
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    window.history.replaceState(null, "", LINK);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(document.createElement("div"));
    mocks.setControllerId.mockReset();
    mocks.listMessages.mockReset().mockResolvedValue({ messages: [], nextCursor: null, hasMore: false });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    window.history.replaceState(null, "", "/");
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(overrides: Partial<typeof ready> = {}) {
    project = { ...ready, ...overrides };
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[LINK]}><PromptBootstrap /></MemoryRouter>
      </QueryClientProvider>,
    ));
    await act(async () => vi.advanceTimersByTimeAsync(1));
  }

  it("never reads the linked chat while resolving or after losing the space", async () => {
    await render({ projectInitialized: false });
    await render({ projectAccessPending: true });
    await render({ projectAccessBlocked: true });
    await render({ projectAccessBlocked: true, activeProjectId: "" });
    await act(async () => {
      window.dispatchEvent(new Event("instafy:controller-stream-reconnected"));
      await vi.advanceTimersByTimeAsync(10_001);
    });
    expect(mocks.listMessages).not.toHaveBeenCalled();
    expect(mocks.setControllerId).not.toHaveBeenCalled();
  });

  it("waits for the first successful access check, then reads while the chat list is pending", async () => {
    await render({ projectAccessUnavailable: true, projectAccessConfirmed: false, projectCapabilitiesResolved: false });
    await render({ activeProjectId: "another-space" });
    expect(mocks.listMessages).not.toHaveBeenCalled();
    await render();
    expect(mocks.listMessages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: CHAT }));
    await render({ projectAccessUnavailable: true });
    await act(async () => vi.advanceTimersByTimeAsync(10_001));
    expect(mocks.listMessages).toHaveBeenCalledTimes(2);
  });

  it("keeps a legacy chat readable if a later refresh fails without capability fields", async () => {
    await render({ projectCapabilitiesResolved: false });
    expect(mocks.listMessages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: CHAT }));
    await render({ projectCapabilitiesResolved: false, projectAccessUnavailable: true });
    await act(async () => vi.advanceTimersByTimeAsync(10_001));
    expect(mocks.listMessages).toHaveBeenCalledTimes(2);
  });

  it("cancels the outstanding read if the space is blocked and resumes once access returns", async () => {
    mocks.listMessages.mockImplementationOnce(() => new Promise(() => {}));
    await render();
    const { signal } = mocks.listMessages.mock.calls[0][0];
    expect(signal.aborted).toBe(false);
    await render({ projectAccessBlocked: true });
    expect(signal.aborted).toBe(true);
    expect(mocks.setControllerId).not.toHaveBeenCalled();
    await render();
    expect(mocks.listMessages).toHaveBeenCalledTimes(2);
  });
});
