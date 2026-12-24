import { describe, expect, it, vi } from "vitest";

import { resolvePromptAgentSelection } from "../../../../conversations/assistantMentions";
import type { ChatMessage } from "../../types";
import {
  buildUndoRequestSubmission,
  createMessageUndoRequestHandler,
  findUndoTarget,
  parseMessageUndoRequestDetail,
  type UndoRequestContext,
} from "../messageUndoRequest";

/** A chat of one person and Octo, who made the change and finds its message by the id. */
function context(overrides: Partial<UndoRequestContext> = {}): UndoRequestContext {
  return {
    author: { handle: "octo", avatarSeed: "octo" },
    request: "Write the notes page",
    currentAgents: ["octo"],
    nameableAgents: ["octo", "claude"],
    hasTeammates: false,
    agentId: (handle) => `my-${handle}`,
    readsOnlyTheWords: () => false,
    ...overrides,
  };
}

const claude = { id: "my-claude", handle: "claude", avatarSeed: "claude" };

describe("parseMessageUndoRequestDetail", () => {
  it("accepts a message id and normalizes the timestamp", () => {
    expect(parseMessageUndoRequestDetail({ messageId: "msg-1", messageTimestamp: 123 })).toEqual({
      messageId: "msg-1",
      messageTimestamp: 123,
      onSettled: null,
    });
    expect(parseMessageUndoRequestDetail({ messageId: "msg-1", messageTimestamp: Number.NaN })).toEqual({
      messageId: "msg-1",
      messageTimestamp: null,
      onSettled: null,
    });
  });

  it("keeps a callable result callback and drops a non-callable one", () => {
    const onSettled = vi.fn();
    expect(parseMessageUndoRequestDetail({ messageId: "msg-1", onSettled })?.onSettled).toBe(onSettled);
    expect(
      parseMessageUndoRequestDetail({ messageId: "msg-1", onSettled: "nope" })?.onSettled,
    ).toBeNull();
  });

  it("rejects malformed details", () => {
    expect(parseMessageUndoRequestDetail(null)).toBeNull();
    expect(parseMessageUndoRequestDetail("msg-1")).toBeNull();
    expect(parseMessageUndoRequestDetail({ messageId: "" })).toBeNull();
    expect(parseMessageUndoRequestDetail({ messageId: "   " })).toBeNull();
    expect(parseMessageUndoRequestDetail({})).toBeNull();
  });
});

describe("buildUndoRequestSubmission", () => {
  it("composes an undo message that references the target agent message", () => {
    const submission = buildUndoRequestSubmission({
      messageId: "2ee0ad74-1111-2222-3333-444455556666",
      messageTimestamp: Date.UTC(2026, 7, 31, 14, 32),
    }, context());

    // The text is the person's own message: it names the change by its time,
    // never by an id (it read "… at 2:16 PM (id 0abaf85f)." in the person's
    // own bubble)...
    expect(submission.message).toContain("undo the change");
    expect(submission.message).toContain(" at ");
    expect(submission.message).not.toMatch(/\bid\b|2ee0ad74/);
    expect(submission.message.endsWith(".")).toBe(true);
    // ...and the metadata carries the structured reference the backend
    // passes through with the created message.
    expect(submission.metadata).toEqual({
      undoTargetMessageId: "2ee0ad74-1111-2222-3333-444455556666",
    });
  });

  it("omits the time reference when no timestamp is known", () => {
    const submission = buildUndoRequestSubmission({ messageId: "abc123", messageTimestamp: null }, context());
    expect(submission.message).toBe("Please undo the change from your message.");
  });

  it("says which day a change is from, unless it is today's", () => {
    const made = new Date(2026, 11, 22, 8, 47);
    const clock = made.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const asked = (now: Date) =>
      buildUndoRequestSubmission({ messageId: "abc123", messageTimestamp: made.getTime() }, context(), now.getTime()).message;

    expect(asked(new Date(2026, 11, 22, 23, 59))).toBe(`Please undo the change from your message at ${clock}.`);
    const day = made.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    expect(asked(new Date(2026, 11, 23, 0, 1))).toBe(`Please undo the change from your message on ${day} at ${clock}.`);
    expect(asked(new Date(2027, 0, 2))).toContain("2026");
  });

  const words = (overrides: Partial<UndoRequestContext>) =>
    buildUndoRequestSubmission({ messageId: "abc123" }, context(overrides)).message;
  /** Whom Studio sends those words to, with Octo the chat's agent. */
  const goesTo = (message: string) => {
    const { targetHandles, explicitMentionedHandles } = resolvePromptAgentSelection({
      prompt: message, assistantEnabled: true, extraAgentHandles: [], configuredAgentHandles: ["claude"],
    });
    return { targetHandles, named: explicitMentionedHandles.length > 0 };
  };

  it("asks the agent whose change it is, not the one a message goes to now", () => {
    const message = words({ author: claude });
    expect(message).toBe("@claude Please undo the change from your message.");
    expect(goesTo(message)).toEqual({ targetHandles: ["claude"], named: true });
  });

  it("names its agent in a chat with teammates, where a message that names nobody is for them", () => {
    const message = words({ hasTeammates: true });
    expect(message).toBe("@octo Please undo the change from your message.");
    expect(goesTo(message)).toEqual({ targetHandles: ["octo"], named: true });
  });

  it("asks one agent, where none is on in the chat or several are", () => {
    const annas = { author: { id: "annas-helper", handle: "helper", avatarSeed: "helper" }, request: null };
    expect(words({ ...annas, currentAgents: [] })).toBe("@octo Please undo the change from helper’s message.");
    expect(words({ ...annas, currentAgents: ["claude", "octo"] })).toBe("@claude Please undo the change from helper’s message.");
    // The agent whose change it is comes first, on or not.
    expect(words({ author: claude, currentAgents: [] })).toBe("@claude Please undo the change from your message.");
  });

  it("tells an agent that reads only the words what was asked for", () => {
    const onClaudeCode = { author: claude, currentAgents: ["claude"], readsOnlyTheWords: (handle: string) => handle === "claude" };
    expect(words(onClaudeCode)).toBe("Please undo the change from your message, for “Write the notes page”.");
    // Nothing to quote: an automation's change, say.
    expect(words({ ...onClaudeCode, request: null })).toBe("Please undo the change from your message.");
  });

  it("asks about another's change when this person can't use the agent that made it", () => {
    const anna = { id: "annas-helper", handle: "helper", avatarSeed: "helper" };
    expect(words({ author: anna })).toBe("Please undo the change from helper’s message, for “Write the notes page”.");
    expect(words({ author: anna, hasTeammates: true }))
      .toBe("@octo Please undo the change from helper’s message, for “Write the notes page”.");
    // Another member's @claude is not this person's @claude, who never wrote that message.
    expect(words({ author: { ...claude, id: "annas-claude" } }))
      .toBe("@claude Please undo the change from claude’s message, for “Write the notes page”.");
  });
});

describe("findUndoTarget", () => {
  const asked = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
    ({ id: "ask", role: "user", content, timestamp: 1, promptId: "prompt-1", ...extra });
  const change = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
    id: "change", role: "assistant", content: "Done.", timestamp: 2, promptId: "prompt-1",
    metadata: { source: "agent", agent: { id: "my-claude", handle: "claude" } }, ...extra,
  });
  const requestOf = (...messages: ChatMessage[]) => findUndoTarget(messages, "change").request;

  it("finds the agent and what it was asked, by the prompt or by the run", () => {
    const later = asked("Now the footer", { id: "later", promptId: "prompt-2" });
    expect(findUndoTarget([asked("Write the notes page"), change(), later], "change")).toEqual({
      author: { id: "my-claude", handle: "claude", avatarSeed: "my-claude" },
      request: "Write the notes page",
    });
    const run = { promptId: null, metadata: { runId: "run-1", agent: { handle: "claude" } } };
    expect(requestOf(asked("Write the notes page", run), change(run))).toBe("Write the notes page");
  });

  it("quotes nothing for a turn no person asked for, or a message it doesn't have", () => {
    for (const metadata of [
      { prompt_metadata: { goalContinuation: { turn: 2, source: "controller" } } },
      { prompt_metadata: { automation: { id: "nightly" } } },
      { presentation: { hidden: true } },
    ]) {
      expect(requestOf(asked("Continue the active goal", { metadata }), change())).toBeNull();
    }
    expect(requestOf(change())).toBeNull();
    expect(findUndoTarget([asked("Write the notes page")], "change")).toEqual({ author: null, request: null });
  });

  it("quotes the request on one line, calling nobody", () => {
    const quoted = requestOf(asked("@claude, Write the\n\nnotes page like @octo did, and mail me@example.com"), change());
    expect(quoted).toBe("Write the notes page like octo did, and mail me@example.com");
    // What the request itself quotes is not what was asked.
    expect(requestOf(asked("> From octo\n> The page is long.\n\n@claude Shorten it"), change())).toBe("Shorten it");
    const long = requestOf(asked("word ".repeat(60)), change())!;
    expect(long.length).toBeLessThanOrEqual(140);
    expect(long.endsWith("word…")).toBe(true);
  });
});

describe("createMessageUndoRequestHandler", () => {
  function undoEvent(detail: unknown): Event {
    return { detail } as unknown as Event;
  }

  async function flushChain(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("submits the composed undo request for a valid event", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    const handler = createMessageUndoRequestHandler(submit, () => context());

    handler(undoEvent({ messageId: "msg-9", messageTimestamp: null }));
    await Promise.resolve();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      message: "Please undo the change from your message.",
      metadata: { undoTargetMessageId: "msg-9" },
    });
  });

  it("words each request by the chat as it is at the press", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    const handler = createMessageUndoRequestHandler(submit, (messageId) => context(messageId === "claudes" ? { author: claude } : {}));

    handler(undoEvent({ messageId: "octos" }));
    handler(undoEvent({ messageId: "claudes" }));
    await flushChain();

    expect(submit.mock.calls.map(([submission]) => submission.message)).toEqual([
      "Please undo the change from your message.",
      "@claude Please undo the change from your message.",
    ]);
  });

  it("serializes rapid requests so the second waits for the first (no dropped intent)", async () => {
    let resolveFirst: (value: boolean) => void = () => {};
    const submit = vi
      .fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (resolveFirst = resolve)))
      .mockResolvedValue(true);
    const handler = createMessageUndoRequestHandler(submit, () => context());

    handler(undoEvent({ messageId: "first" }));
    handler(undoEvent({ messageId: "second" }));
    await Promise.resolve();

    // While the first submit is in flight, the second stays queued locally
    // instead of hitting submitMessage's in-flight guard and being dropped.
    expect(submit).toHaveBeenCalledTimes(1);

    resolveFirst(true);
    await flushChain();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]?.[0]?.metadata).toEqual({ undoTargetMessageId: "second" });
  });

  it("ignores malformed events and survives a failed submit", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(true);
    const handler = createMessageUndoRequestHandler(submit, () => context());

    handler(undoEvent(null));
    handler(undoEvent({ messageId: "" }));
    expect(submit).not.toHaveBeenCalled();

    handler(undoEvent({ messageId: "fails" }));
    await flushChain();

    handler(undoEvent({ messageId: "recovers" }));
    await flushChain();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]?.[0]?.metadata).toEqual({ undoTargetMessageId: "recovers" });
  });

  it("reports a refused or failed submit back to the dispatcher", async () => {
    // A submit that returns false was gated before it could send (busy lane,
    // credentials, credits). The chip must learn that so its click is not a
    // silent no-op that merely waits out the double-click cooldown.
    const submit = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(true);
    const handler = createMessageUndoRequestHandler(submit, () => context());

    const refused = vi.fn();
    handler(undoEvent({ messageId: "refused", onSettled: refused }));
    await flushChain();
    expect(refused).toHaveBeenCalledWith(false);

    const threw = vi.fn();
    handler(undoEvent({ messageId: "threw", onSettled: threw }));
    await flushChain();
    expect(threw).toHaveBeenCalledTimes(1);
    expect(threw).toHaveBeenCalledWith(false);

    const accepted = vi.fn();
    handler(undoEvent({ messageId: "accepted", onSettled: accepted }));
    await flushChain();
    expect(accepted).toHaveBeenCalledWith(true);
  });

  it("keeps serializing after a result callback throws", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    const handler = createMessageUndoRequestHandler(submit, () => context());

    handler(
      undoEvent({
        messageId: "first",
        onSettled: () => {
          throw new Error("listener fault");
        },
      }),
    );
    await flushChain();

    handler(undoEvent({ messageId: "second" }));
    await flushChain();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]?.[0]?.metadata).toEqual({ undoTargetMessageId: "second" });
  });
});
