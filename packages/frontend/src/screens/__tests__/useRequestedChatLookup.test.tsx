/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRequestedChatLookup } from "../useRequestedChatLookup";

const SPACE = "11111111-2222-4333-8444-555555555555";
const KNOWN = "aaaaaaaa-1111-4111-8111-111111111111";
const OLD = "bbbbbbbb-2222-4222-8222-222222222222";
const address = (chat: string, more = "") => `?projectId=${SPACE}&conversationControllerId=${chat}${more}`;

type Props = Parameters<typeof useRequestedChatLookup>[0];

function Harness(props: Props) {
  useRequestedChatLookup(props);
  return null;
}

describe("useRequestedChatLookup", () => {
  let root: Root;
  let answer: (found: boolean) => void;
  const findConversation = vi.fn<Props["findConversation"]>();
  const onUnavailable = vi.fn();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    root = createRoot(document.createElement("div"));
    findConversation.mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    onUnavailable.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const render = (search: string, props: Partial<Props> = {}) => act(async () => root.render(<Harness
    search={search} ready conversations={[{ controllerId: KNOWN }]}
    findConversation={findConversation} onUnavailable={onUnavailable} {...props}
  />));

  it("looks up the chat of the address once when this page does not hold it", async () => {
    await render(address(OLD, "&messageId=m-1"));
    await render(address(OLD, "&panel=chat"));
    expect(findConversation).toHaveBeenCalledExactlyOnceWith(OLD);

    await act(async () => answer(true));
    await render(address(OLD), { conversations: [{ controllerId: KNOWN }, { controllerId: OLD }] });
    expect(findConversation).toHaveBeenCalledOnce();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it.each([
    ["a chat it holds", address(KNOWN), {}],
    ["no chat", `?projectId=${SPACE}`, {}],
    ["what is no ID", address("latest"), {}],
    ["another page that keeps the chat's ID", address(OLD, "&panel=automations"), {}],
    ["a chat before this space's chats are in", address(OLD), { ready: false }],
  ])("looks up nothing for %s", async (_case, search, props) => {
    await render(search, props);
    expect(findConversation).not.toHaveBeenCalled();
  });

  it("says so when the chat is not there, and asks again when it is opened again", async () => {
    await render(address(OLD));
    await act(async () => answer(false));
    expect(onUnavailable).toHaveBeenCalledOnce();

    await render(address(KNOWN));
    await render(address(OLD));
    expect(findConversation).toHaveBeenCalledTimes(2);
  });

  it("does not go on asking for a chat that is listed but cannot be read", async () => {
    vi.useFakeTimers();
    const here = { conversations: [{ controllerId: KNOWN }, { controllerId: OLD }] };
    await render(address(OLD));
    await act(async () => answer(true));
    await render(address(OLD), here);
    // Its history was refused, so it is not here again.
    await render(address(OLD));
    expect(findConversation).toHaveBeenCalledOnce();
    expect(onUnavailable).toHaveBeenCalledOnce();

    // Much later that is something new, such as a server restarting.
    await render(address(OLD), here);
    vi.advanceTimersByTime(60_000);
    await render(address(OLD));
    expect(findConversation).toHaveBeenCalledTimes(2);
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  it("says nothing of a chat the person has left meanwhile", async () => {
    await render(address(OLD));
    await render(address(KNOWN));
    await act(async () => answer(false));
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});
