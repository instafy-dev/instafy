/** @vitest-environment jsdom */

import { act, useReducer, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerProjectConversation } from "../../services/runtimeController/conversations";
import {
  conversationsReducer,
  createInitialConversation,
  createInitialState,
  type ConversationsState,
} from "../conversationState";

const { requestTitle, updateMetadata } = vi.hoisted(() => ({ requestTitle: vi.fn(), updateMetadata: vi.fn() }));
vi.mock("../../sdk/instafy", async () => {
  const actual = await vi.importActual<typeof import("../../sdk/instafy")>("../../sdk/instafy");
  return {
    ...actual,
    controllerClient: {
      ...actual.controllerClient,
      core: { ...actual.controllerClient.core, enabled: true },
      conversations: { ...actual.controllerClient.conversations, requestTitle, updateMetadata },
    },
  };
});

import { useConversationAutoTitle } from "../useConversationAutoTitle";
import { useConversationControllerSync } from "../useConversationControllerSync";

const PROJECT_ID = "11111111-2222-4333-8444-555555555555";
const ME = "99999999-8888-4777-8666-555555555555";
const OLD = "aaaaaaaa-1111-4111-8111-111111111111";
const NEWEST = "bbbbbbbb-2222-4222-8222-222222222222";
const DRAFTED = "cccccccc-3333-4333-8333-333333333333";

type ListRequest = { includeIds?: readonly string[] };
type ListAnswer = ControllerProjectConversation[] | null;

function remote(id: string, title: string): ControllerProjectConversation {
  return {
    id, projectId: PROJECT_ID, sessionId: null, createdBy: ME, metadata: { title, localId: `tab-${id}` },
    lastMessageAt: "2026-12-01T09:05:00Z", createdAt: "2026-12-01T09:00:00Z", updatedAt: "2026-12-01T09:05:00Z",
  };
}

function stateWith(...conversations: ConversationsState["conversations"]): ConversationsState {
  return { projectKey: PROJECT_ID, conversations, activeId: conversations[0].localId, sequence: 2, runMap: {} };
}

let latest: { state: ConversationsState } & Pick<ReturnType<typeof useConversationControllerSync>, "findConversation">;

function Harness({ initial, list }: { initial: ConversationsState; list: (request: ListRequest) => Promise<ListAnswer> }) {
  const [state, dispatch] = useReducer(conversationsReducer, initial);
  const [epoch, bump] = useReducer((value: number) => value + 1, 0);
  const latestStateRef = useRef(state);
  latestStateRef.current = state;
  const listRef = useRef(async (args: ListRequest & { internalOnly?: boolean }) => (args.internalOnly ? [] : list(args)));
  const { findConversation } = useConversationControllerSync({
    state,
    currentUserId: ME,
    controllerProjectMissing: false,
    projectAccessPending: false,
    projectAccessBlocked: false,
    latestStateRef,
    dispatch,
    controllerConversationSyncEpoch: epoch,
    bumpControllerConversationSyncEpoch: bump,
    fetchProjectConversationsFromController: listRef.current,
    updateControllerConversationMetadata: updateMetadata,
  });
  useConversationAutoTitle({
    conversations: state.conversations,
    currentUserId: ME,
    resolveProjectId: () => PROJECT_ID,
    ensureControllerConversationId: async (_projectId, conversation) => conversation.controllerId,
    setConversationTitle: (id, title) => dispatch({ type: "SET_TITLE", id, title }),
  });
  latest = { state, findConversation };
  return null;
}

/** The space's list as the controller answers it: its newest chat, and the older ones it was asked for. */
const listOfNewest = (older: Record<string, string>) => vi.fn(async ({ includeIds = [] }: ListRequest): Promise<ListAnswer> => [
  remote(NEWEST, "Newest"),
  ...includeIds.filter((id) => id in older).map((id) => remote(id, older[id])),
]);

describe("a chat older than the ones the list holds", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement("div");
    root = createRoot(container);
    requestTitle.mockReset().mockResolvedValue({ success: true, title: "A title from its latest message", error: null });
    updateMetadata.mockReset().mockResolvedValue(true);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const render = (initial: ConversationsState, list: (request: ListRequest) => Promise<ListAnswer>) =>
    act(async () => root.render(<Harness initial={initial} list={list} />));
  const chat = (controllerId: string) => latest.state.conversations.find((entry) => entry.controllerId === controllerId);
  /**
   * The chat's messages are in before the chat list, as on a slow connection.
   * A page tries to title a chat once per message, so each test has its own.
   */
  const openedByItsAddress = (message: string) => {
    window.history.replaceState(null, "", `/studio?projectId=${PROJECT_ID}&conversationControllerId=${OLD}`);
    const state = createInitialState(PROJECT_ID);
    state.conversations[0].messages = [{
      id: "m-1", role: "user", authorId: ME, content: message, timestamp: 1,
      files: null, messageType: "user", metadata: null,
    }];
    return state;
  };

  it("has its own name once opened by its address, and nobody renames it before that", async () => {
    let answer: (chats: ListAnswer) => void = () => {};
    const list = vi.fn<(request: ListRequest) => Promise<ListAnswer>>()
      .mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await render(openedByItsAddress("Write a budget for the festival"), list);
    expect(list.mock.calls[0][0].includeIds).toEqual([OLD]);
    expect(chat(OLD)?.title).toBe("New chat");

    await act(async () => answer([remote(NEWEST, "Newest"), remote(OLD, "Harbour festival budget")]));
    expect(chat(OLD)).toMatchObject({ title: "Harbour festival budget", remoteSummaryPending: false });
    expect(requestTitle).not.toHaveBeenCalled();
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  it("is not renamed either when an older controller does not list it", async () => {
    await render(openedByItsAddress("Book the harbour stage"), async () => [remote(NEWEST, "Newest")]);
    expect(chat(OLD)?.title).toBe("New chat");
    expect(requestTitle).not.toHaveBeenCalled();
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  it("is asked for as long as it is on screen or known only in part, and no other chat is", async () => {
    const list = listOfNewest({});
    const opened = createInitialConversation({ localId: "old", controllerId: OLD });
    const known = createInitialConversation({ localId: "newest", controllerId: NEWEST });
    const drafted = { ...createInitialConversation({ localId: "drafted", controllerId: DRAFTED }), remoteSummaryPending: true };
    await render(stateWith(opened, known, drafted, createInitialConversation({ localId: "blank" })), list);
    expect(list.mock.calls[0][0].includeIds).toEqual([OLD, DRAFTED]);
  });

  it("is added when it is looked up, and a look-up says whether it is there", async () => {
    const list = listOfNewest({ [OLD]: "Harbour festival budget" });
    await render(stateWith(createInitialConversation({ localId: "blank" })), list);
    expect(chat(OLD)).toBeUndefined();

    let found: boolean | undefined;
    await act(async () => { void latest.findConversation(OLD).then((value) => { found = value; }); });
    expect(found).toBe(true);
    expect(chat(OLD)?.title).toBe("Harbour festival budget");

    await act(async () => { void latest.findConversation(DRAFTED).then((value) => { found = value; }); });
    expect(found).toBe(false);
    expect(chat(DRAFTED)).toBeUndefined();
    // An answered look-up is not asked for again, only the chat on screen.
    const requests = list.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(list.mock.calls.length).toBeGreaterThan(requests);
    expect(list.mock.calls.at(-1)?.[0].includeIds).toEqual([NEWEST]);
  });

  it("does not take over the blank chat someone is writing in", async () => {
    // Made outside Studio, so nothing says which local chat it is.
    const list = vi.fn(async ({ includeIds = [] }: ListRequest): Promise<ListAnswer> =>
      includeIds.includes(OLD) ? [{ ...remote(OLD, "Harbour festival budget"), metadata: { title: "Harbour festival budget" } }] : []);
    await render(stateWith({ ...createInitialConversation({ localId: "blank" }), draft: "Plan the launch" }), list);
    await act(async () => { void latest.findConversation(OLD); });
    expect(latest.state.conversations.map(({ controllerId, title, draft }) => [controllerId, title, draft])).toEqual([
      [null, "New chat", "Plan the launch"], [OLD, "Harbour festival budget", ""],
    ]);
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  it("is still looked up when the list cannot be read at first", async () => {
    const answers: ListAnswer[] = [[remote(NEWEST, "Newest")], null];
    const list = vi.fn(async ({ includeIds = [] }: ListRequest): Promise<ListAnswer> =>
      answers.length > 0 ? answers.shift()! : [remote(NEWEST, "Newest"), ...includeIds.map((id) => remote(id, "Harbour festival budget"))]);
    await render(stateWith(createInitialConversation({ localId: "blank" })), list);
    const settled = vi.fn();
    await act(async () => { void latest.findConversation(OLD).then(settled); });
    expect(settled).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(settled).toHaveBeenCalledExactlyOnceWith(true);
    expect(chat(OLD)?.title).toBe("Harbour festival budget");
  });

  it("goes back to its tab, with what the person was writing, when it had only seemed to be gone", async () => {
    window.history.replaceState(null, "", `/studio?projectId=${PROJECT_ID}&conversationId=tab`);
    const seemedGone = { ...createInitialConversation({ localId: "tab" }), unavailableControllerId: OLD, draft: "And the lights?" };
    await render(stateWith(seemedGone), async ({ includeIds = [] }) => [
      remote(NEWEST, "Newest"),
      ...(includeIds.includes(OLD) ? [{ ...remote(OLD, "Harbour festival budget"), createdBy: "someone-else" }] : []),
    ]);
    expect(chat(OLD)).toBeUndefined();

    await act(async () => { void latest.findConversation(OLD); });
    expect(chat(OLD)).toMatchObject({
      localId: "tab", title: "Harbour festival budget", draft: "And the lights?", startedByOther: true,
    });
    expect(chat(OLD)?.unavailableControllerId).toBeUndefined();
    expect(latest.state.conversations.map((entry) => entry.controllerId)).toEqual([OLD, NEWEST]);
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  // Made with the command line tool, say: nothing tells which local chat it is.
  it.each([
    ["on screen", {}, "tab", DRAFTED],
    ["on screen, with a public chat reusing its local ID", { localId: "tab", visibility: "public" }, "tab", DRAFTED],
    ["on screen, and of the same name", { title: "New chat" }, "tab", DRAFTED],
    ["the only blank one", { title: "Spring menu" }, "drafted", DRAFTED],
    ["on screen, beside another one not sent yet", {}, "tab", null],
  ])("leaves what the person was writing to no other chat of theirs once it is gone: %s", async (_case, metadata, activeId, controllerId) => {
    const open = [
      { ...createInitialConversation({ localId: "drafted", controllerId }), draft: "For later" },
      { ...createInitialConversation({ localId: "tab", controllerId: OLD }), draft: "Between us", visibility: "private" as const },
    ];
    const gone = conversationsReducer({ ...stateWith(...open), activeId }, { type: "SET_CONTROLLER", id: "tab", controllerId: null });
    expect(gone.conversations[1]).toMatchObject({ controllerId: null, unavailableControllerId: OLD, draft: "Between us", visibility: "private" });
    await render(gone, async () => [{ ...remote(NEWEST, ""), metadata }]);

    expect(latest.state.conversations.slice(0, 2)).toEqual(gone.conversations);
    expect(latest.state.conversations.slice(2)).toEqual([expect.objectContaining({ localId: NEWEST, controllerId: NEWEST, draft: "" })]);
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  // The page asked for it and never heard back, say: the list is the first to name it.
  it("leaves its place to the chat that was started from there", async () => {
    const gone = conversationsReducer(
      stateWith({ ...createInitialConversation({ localId: "tab", controllerId: OLD }), draft: "Between us" }),
      { type: "SET_CONTROLLER", id: "tab", controllerId: null },
    );
    await render(gone, async () => [{ ...remote(NEWEST, ""), metadata: { title: "New chat", localId: "tab" } }]);
    expect(latest.state.conversations).toEqual([
      expect.objectContaining({ localId: "tab", controllerId: NEWEST, unavailableControllerId: undefined, draft: "Between us" }),
    ]);
  });

  it("gets a place of its own once it can be read, next to the new chat its link had left", async () => {
    // The link named only the chat, so the new chat in its place has that ID.
    window.history.replaceState(null, "", `/studio?projectId=${PROJECT_ID}&conversationId=${OLD}`);
    const left = { ...createInitialConversation({ localId: OLD }), unavailableControllerId: OLD };
    await render(stateWith(left), async () => [
      { ...remote(OLD, "Harbour festival budget"), createdBy: "someone-else", metadata: { title: "Harbour festival budget" } },
    ]);
    expect(latest.state.conversations).toHaveLength(2);
    expect(chat(OLD)).toMatchObject({ title: "Harbour festival budget", startedByOther: true });
    expect(chat(OLD)?.localId).not.toBe(OLD);
  });
});
