// @vitest-environment jsdom
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationMessageContext } from "../../../../workspace/ConversationMessageContext";
import { MessageContent } from "../ChatMessageContent";

const source = "6aee136e-40bd-4e8d-a705-4fd19d7778ad";
const target = "e9aac03b-ab7d-4596-89a6-aeac5744b723";
const chat = "f72f60cc-91c3-4629-9870-8d0b46618ff1";
const open = vi.fn(() => true);
const list = vi.fn();
let userId: string;
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({ useWorkspaceTabs: () => ({}) }));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: vi.fn() }) }));
vi.mock("../../../../projects/ProjectStateProvider", () => ({ useOptionalActiveProjectId: () => source }));
vi.mock("../../../../providers/AuthProvider", () => ({
  useAuth: () => ({ user: { id: userId }, session: { user: { id: userId }, access_token: "fixture" } }),
}));
vi.mock("../../../../services/runtimeController/home", () => ({
  homeAccount: (expectedUserId: string, _: string, isCurrent: () => boolean) => ({ expectedUserId, isCurrent }),
  listSpaceConnections: (...args: unknown[]) => list(...args),
}));

describe("chat reference breadcrumbs", () => {
  let root: Root;
  let client: QueryClient;
  let container: HTMLElement;
  const chips = () => Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chat-message-inline-reference"]'));
  const labels = () => chips().map(chip => chip.textContent);
  const render = async (content: string, own = false) => {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <ConversationMessageContext.Provider value={open}>
          <MessageContent projectId={source} content={content} isOwnMessage={own} />
        </ConversationMessageContext.Provider>
      </QueryClientProvider>,
    ));
  };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    notifyManager.setNotifyFunction(callback => { act(callback); });
    userId = "first";
    client = new QueryClient();
    container = document.createElement("div");
    root = createRoot(container);
    list.mockReset();
    open.mockClear();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    notifyManager.setNotifyFunction(callback => { callback(); });
    vi.unstubAllGlobals();
  });

  it("uses only the title for local references without looking up any space", async () => {
    await render(`See [[conversation:${chat}|Checklist]] and [[conversation:${source.toUpperCase()}/${chat}|Review]].`);
    expect(labels()).toEqual(["Checklist", "Review"]);
    expect(list).not.toHaveBeenCalled();
  });

  it("shares one lookup, shows the space once and keeps one accessible target for each chat", async () => {
    list.mockResolvedValue([{ targetProjectId: target, targetName: "Design" }]);
    const content = `See [[conversation:${target}/${chat}|Checkout]], [[conversation:${target}/${chat}|Design › Checkout]] and [[conversation:${chat}|Checklist]].`;
    await render(content);
    await vi.waitFor(() => expect(labels()).toEqual(["Design › Checkout", "Design › Checkout", "Checklist"]));
    expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedUserId: "first" }), source);
    expect(chips()[0]?.getAttribute("aria-label")).toBe("Open referenced conversation: Design › Checkout");
    expect(chips()[0]?.title).toBe("Open referenced conversation: Design › Checkout");
    chips()[0]?.click();
    expect(open).toHaveBeenCalledExactlyOnceWith({ projectId: source, connectedProjectId: target, conversationControllerId: chat });
    await render(content, true);
    expect(labels()).toEqual(["Design › Checkout", "Design › Checkout", "Checklist"]);
    expect(list).toHaveBeenCalledOnce();
  });

  it("drops the previous account's name when the next account cannot resolve it", async () => {
    const content = `See [[conversation:${target}/${chat}|Checkout]].`;
    list.mockResolvedValueOnce([{ targetProjectId: target, targetName: "Design" }]).mockRejectedValueOnce(new Error("Unavailable"));
    await render(content);
    await vi.waitFor(() => expect(labels()).toEqual(["Design › Checkout"]));
    userId = "second";
    await render(content + " ");
    expect(labels()).toEqual(["Checkout"]);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ expectedUserId: "second" }), source);
  });
});
