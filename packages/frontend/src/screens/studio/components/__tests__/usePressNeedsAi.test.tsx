/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePressNeedsAi } from "../usePressNeedsAi";

describe("usePressNeedsAi", () => {
  let container: HTMLDivElement;
  let root: Root;
  let hook: ReturnType<typeof usePressNeedsAi>;
  const followChat = vi.fn();

  function Harness({ conversationId }: { conversationId: string | null }) {
    hook = usePressNeedsAi(conversationId, followChat);
    return null;
  }

  const open = (conversationId: string | null) => act(async () => root.render(<Harness conversationId={conversationId} />));
  /** A send that finds no AI, as the submit flow reports it. */
  const send = (byButton: boolean) => act(async () => hook.watchSend({ allowWhileBusy: true }, byButton)?.onNeedsAi?.());

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    followChat.mockClear();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it.each(["chat-1", null])("remembers a button that found no AI until the next send (chat %s)", async (chat) => {
    await open(chat);
    expect(hook.pressNeedsAi).toBe(false);
    await send(true);
    expect(hook.pressNeedsAi).toBe(true);
    expect(followChat).toHaveBeenCalledTimes(1);

    await act(async () => { hook.watchSend(undefined, false); });
    expect(hook.pressNeedsAi).toBe(false);
  });

  it("belongs to the chat it was pressed in", async () => {
    await open("chat-1");
    let late: ReturnType<typeof hook.watchSend>;
    await act(async () => { late = hook.watchSend(undefined, true); });
    await open("chat-2");
    await act(async () => late?.onNeedsAi?.());
    expect(hook.pressNeedsAi).toBe(false);
    expect(followChat).not.toHaveBeenCalled();

    await open("chat-1");
    expect(hook.pressNeedsAi).toBe(true);
  });

  it("takes the app's own retry for no press, and leaves an earlier press as it is", async () => {
    await open("chat-1");
    await send(true);
    const automatic = { automatic: true };
    await act(async () => { expect(hook.watchSend(automatic, true)).toBe(automatic); });
    expect(hook.pressNeedsAi).toBe(true);
  });

  it("leaves a typed message to the message box, and a send that says so itself to its sender", async () => {
    await open("chat-1");
    await send(false);
    expect(hook.pressNeedsAi).toBe(false);

    const onNeedsAi = vi.fn();
    await act(async () => hook.watchSend({ onNeedsAi }, true)?.onNeedsAi?.());
    expect(onNeedsAi).toHaveBeenCalledTimes(1);
    expect(hook.pressNeedsAi).toBe(false);
  });

  it("keeps how the button sends", async () => {
    await open("chat-1");
    let options: ReturnType<typeof hook.watchSend>;
    await act(async () => { options = hook.watchSend({ allowWhileBusy: true, intent: "queue" }, true); });
    expect(options).toMatchObject({ allowWhileBusy: true, intent: "queue" });
  });
});
