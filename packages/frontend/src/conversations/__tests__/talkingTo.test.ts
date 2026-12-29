import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../screens/studio/types";
import type { RunRecord } from "../../types";
import { agentTalkedTo, usualChatAgent } from "../talkingTo";

const ME = "me";
const CHAT = "chat-1";

type Sent = { active?: string[]; mentions?: string[]; by?: string } & Record<string, unknown>;

const stored = ({ active = ["octo"], mentions = [], ...rest }: Sent) => ({
  agentSelection: { active, mentions }, ...rest,
});

function sent(id: string, options: Sent = {}): ChatMessage {
  return {
    id, role: "user", content: id, timestamp: 1, authorId: options.by ?? ME,
    metadata: { prompt_metadata: stored(options) },
  };
}

function run(id: string, minute: number, options: Sent = {}, conversationId = CHAT): RunRecord {
  return {
    id, conversationId, createdAt: `2026-12-25T10:${String(minute).padStart(2, "0")}:00Z`,
    metadata: { userId: options.by ?? ME, agent: { handle: "octo" }, ...stored(options) },
  } as unknown as RunRecord;
}

function talkedTo(
  messages: ChatMessage[],
  { runs = [], assistantEnabled = true, extraAgentHandles = [] as string[], userId = ME as string | null } = {} as {
    runs?: RunRecord[]; assistantEnabled?: boolean; extraAgentHandles?: string[]; userId?: string | null;
  },
) {
  return agentTalkedTo(
    { controllerId: CHAT, messages, assistantEnabled, extraAgentHandles },
    Object.fromEntries(runs.map((each) => [each.id, each])),
    userId,
  );
}

const toClaude = { mentions: ["claude"] };

describe("usual recipient for general chat", () => {
  const agents = ["octo", "sage"];
  const sage = { mentions: ["sage"], active: agents };
  it("counts a person's direct interactions and breaks ties with the most recent one", () => {
    const history = [sent("a", sage), sent("b", sage), sent("c")];
    expect(usualChatAgent(history, ME, agents)).toBe("sage");
    expect(usualChatAgent([...history, sent("d")], ME, agents)).toBe("octo");
    expect(usualChatAgent(history, ME, ["octo"])).toBe("octo");
  });

  it("ignores broadcasts, other users, retries, automatic messages and unavailable agents", () => {
    const history = [sent("a", { active: agents }), sent("b", { ...sage, by: "dana" }),
      sent("c", { ...sage, retryOfMessageId: "failure" }), sent("d", { automation: { id: "test" } }),
      sent("e", toClaude), sent("f", { mentions: agents })];
    expect(usualChatAgent(history, ME, agents)).toBeNull();
    expect(usualChatAgent([sent("first")], null, agents)).toBeNull();
  });
});

// "@claude Which starter fits?" and "And which wine?" went to claude, and after
// a reload "And which coffee?" went to Octo.
describe("whom a person is talking to, as the chat tells it", () => {
  it.each([
    ["the agent their latest message named", [sent("a"), sent("b", toClaude)], "claude"],
    ["the last of several", [sent("a", { mentions: ["octo", "spare-key", "claude"] })], "claude"],
    ["the chat's own agent once they named it again", [sent("a", toClaude), sent("b", { mentions: ["octo"] })], null],
    ["the chat's own agent when they named nobody", [sent("a")], null],
    ["nobody in a chat they wrote nothing in", [sent("a", { ...toClaude, by: "dana" })], null],
    ["their own agent, whatever someone who left wrote since", [sent("a", toClaude), sent("b", { by: "dana" })], "claude"],
  ])("is %s", (_what, messages, expected) => {
    expect(talkedTo(messages)).toBe(expected);
  });

  it.each([
    ["a press on a question's button", { choiceAnswer: { agentHandle: "octo" } }],
    ["a turn sent again", { retryOfMessageId: "failure" }],
    ["a stopped turn taken up again", { continuedStopMessageId: "stop" }],
    ["a goal's next step", { goalContinuation: { source: "controller", turn: 2 } }],
    ["a goal resumed", { goalContinuation: { source: "manual_resume", turn: 2 } }],
    ["a scheduled run", { automation: { id: "automation-1" } }],
  ])("stays with the agent before %s, which goes to its own", (_what, marks) => {
    expect(talkedTo([sent("a", toClaude), sent("b", { mentions: ["octo"], ...marks })])).toBe("claude");
    const runs = [run("a", 1, toClaude), run("b", 2, { mentions: ["octo"], ...marks })];
    expect(talkedTo([], { runs })).toBe("claude");
  });

  // A turn of thirty steps fills the page a reload brings back.
  it("comes from the newest of their runs when the message is out of reach", () => {
    const runs = [
      run("other-chat", 9, { mentions: ["spare-key"] }, "chat-2"),
      run("teammate", 8, { mentions: ["spare-key"], by: "dana" }),
      run("new", 5, toClaude),
      run("old", 1),
    ];
    expect(talkedTo([], { runs })).toBe("claude");
    expect(talkedTo([sent("newer")], { runs })).toBeNull();
  });

  it("is over when the chat's own agents are others now", () => {
    expect(talkedTo([sent("a", toClaude)], { assistantEnabled: false })).toBeNull();
    expect(talkedTo([sent("a", toClaude)], { extraAgentHandles: ["spare-key"] })).toBeNull();
    const several = sent("a", { active: ["spare-key", "octo"], mentions: ["claude"] });
    expect(talkedTo([several], { extraAgentHandles: ["spare-key"] })).toBe("claude");
  });

  // The send queue gives the agents a message goes to as the active ones too.
  it("holds for a message that waited in the queue", () => {
    expect(talkedTo([sent("a", { active: ["claude"], mentions: ["claude"] })])).toBe("claude");
  });

  it("isn't changed by a message that asked no agent", () => {
    expect(talkedTo([sent("a", toClaude), { ...sent("$ ls"), metadata: null }])).toBe("claude");
    expect(talkedTo([{ ...sent("$ ls"), metadata: null }])).toBeNull();
  });

  it("is nobody without a person signed in", () => {
    expect(talkedTo([sent("a", toClaude)], { userId: null })).toBeNull();
  });
});
