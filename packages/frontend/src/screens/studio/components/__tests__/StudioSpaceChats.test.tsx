// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialConversation, type ConversationState } from "../../../../conversations/conversationState";
import { StudioSpaceChats } from "../StudioSpaceChats";

const space = vi.hoisted(() => ({
  projectKey: "design", activeConversationId: "selected", remoteConversationHistoryResolved: true,
  conversations: [] as ConversationState[],
}));
vi.mock("../../../../conversations/ConversationsProvider", () => ({ useConversations: () => space }));

function chat(id: string, extra?: Partial<ConversationState>): ConversationState {
  return { ...createInitialConversation({ localId: id }), title: id, controllerId: id, ...extra };
}

describe("Space chats", () => {
  let host: HTMLDivElement;
  let root: Root;
  const onOpen = vi.fn();
  const recent = {
    account: { userId: "a", email: "local@example.test", slot: "first" },
    projectId: "design", conversationId: "older", projectName: "Design", title: "older", unread: true, at: 1,
  };
  const render = async (userId = "a") => act(async () => root.render(
    <StudioSpaceChats userId={userId} projectId="design" onOpen={onOpen} recent={[recent]} tabs={[]} />,
  ));
  const rows = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-space-chat"]')];

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    space.projectKey = "design";
    space.conversations = [chat("selected"), chat("older", { visibility: "private" })];
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("includes active history beyond Recent, reuses thread disclosure and leaves lifecycle filters to history", async () => {
    space.conversations.push(chat("subtask", { parentConversationId: "older" }), chat("archived", { lifecycleStatus: "archived" }),
      chat("tool", { toolSource: "site" }), ...Array.from({ length: 10 }, (_, index) => chat("prior " + index)));
    await render();
    expect(rows()).toHaveLength(12);
    expect(rows()[0].getAttribute("aria-current")).toBe("page");
    expect(rows()[1].getAttribute("aria-label")).toBe("older, Private, Unread");
    expect(rows().at(-1)?.textContent).toBe("prior 9");
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Expand threads"]')!.click());
    expect(rows()[2].textContent).toBe("subtask");
    await act(async () => rows()[2].click());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("subtask");
  });

  it("never shows the previous space during a switch or another login's unread flag", async () => {
    space.projectKey = "other";
    await render();
    expect(rows()).toHaveLength(0);
    space.projectKey = "design";
    await render("b");
    expect(rows()[1].getAttribute("data-unread")).toBe("false");
  });
});
