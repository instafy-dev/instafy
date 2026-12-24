/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGoalBarCommands } from "../useGoalBarCommands";

type Input = Parameters<typeof useGoalBarCommands>[0];

describe("useGoalBarCommands", () => {
  let container: HTMLDivElement;
  let root: Root;
  let commands: ReturnType<typeof useGoalBarCommands>;
  const submitMessage = vi.fn(async () => true);

  function Bar(input: Input) {
    commands = useGoalBarCommands(input);
    return null;
  }

  const show = (input: Partial<Input> = {}) => act(async () => root.render(
    <Bar conversationId="chat-1" submissionPending={false} submitMessage={submitMessage} {...input} />,
  ));
  const sent = () => submitMessage.mock.calls.map((call: unknown[]) => call[0]);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    submitMessage.mockClear();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("sends each button's command once, also while an agent works", async () => {
    await show();
    await act(async () => commands.pauseGoal());
    await act(async () => commands.resumeGoal());
    await act(async () => commands.clearGoal());
    await show();
    expect(submitMessage.mock.calls).toEqual(
      ["/goal pause", "/goal resume", "/goal clear"].map((message) => [
        { message, editorState: null }, { allowWhileBusy: true },
      ]),
    );
  });

  it("holds a press made while a message is still going out, and sends the last one after it", async () => {
    // The send in flight turned it away, and the goal went on without a word.
    await show({ submissionPending: true });
    await act(async () => commands.pauseGoal());
    await act(async () => commands.clearGoal());
    expect(submitMessage).not.toHaveBeenCalled();
    await show();
    expect(sent()).toEqual([{ message: "/goal clear", editorState: null }]);
    await show({ submissionPending: true });
    await show();
    expect(submitMessage).toHaveBeenCalledTimes(1);
  });

  it("never sends a press in another chat", async () => {
    await show({ submissionPending: true });
    await act(async () => commands.pauseGoal());
    await show({ conversationId: "chat-2" });
    await show();
    expect(submitMessage).not.toHaveBeenCalled();
  });
});
