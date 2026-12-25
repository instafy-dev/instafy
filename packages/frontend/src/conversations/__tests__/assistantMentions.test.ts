import { describe, expect, it } from "vitest";
import { extractAtMentionHandles, resolvePromptAgentSelection } from "../assistantMentions";

describe("assistantMentions", () => {
  it("extracts allowed handles in mention order", () => {
    const handles = extractAtMentionHandles("@octo ping @sloth and @ghost", ["octo", "sloth"]);
    expect(handles).toEqual(["octo", "sloth"]);
  });

  it("resolves multi-agent mentions as explicit targets", () => {
    const selection = resolvePromptAgentSelection({
      prompt: "hello @a and @b",
      assistantEnabled: true,
      extraAgentHandles: [],
      configuredAgentHandles: ["a", "b"],
      stickyMentionedAgent: null,
    });

    expect(selection.activeHandles).toEqual(["octo"]);
    expect(selection.explicitMentionedHandles).toEqual(["a", "b"]);
    expect(selection.mentionedHandles).toEqual(["a", "b"]);
    expect(selection.targetHandles).toEqual(["a", "b"]);
  });

  it("does not route delegated child-thread mentions as parent-level targets", () => {
    const prompt =
      '@octo Create a linked child thread titled "Peer smoke". In that child thread only, post exactly: @ben what is 6+7? Reply here with a thread reference.';

    expect(extractAtMentionHandles(prompt, ["octo", "ben"])).toEqual(["octo"]);

    const selection = resolvePromptAgentSelection({
      prompt,
      assistantEnabled: true,
      extraAgentHandles: [],
      configuredAgentHandles: ["ben"],
      stickyMentionedAgent: null,
    });

    expect(selection.explicitMentionedHandles).toEqual(["octo"]);
    expect(selection.targetHandles).toEqual(["octo"]);
  });

  it("ignores literal mention examples inside backticks", () => {
    expect(
      extractAtMentionHandles("Send `@ben what is 6+7?` inside the child thread.", [
        "ben",
      ]),
    ).toEqual([]);
  });

  it("keeps sticky custom mention in default octo mode", () => {
    const first = resolvePromptAgentSelection({
      prompt: "@sloth write a poem",
      assistantEnabled: true,
      extraAgentHandles: [],
      configuredAgentHandles: ["sloth"],
      stickyMentionedAgent: null,
    });
    expect(first.targetHandles).toEqual(["sloth"]);
    expect(first.nextStickyMentionedAgent).toBe("sloth");

    const followUp = resolvePromptAgentSelection({
      prompt: "continue",
      assistantEnabled: true,
      extraAgentHandles: [],
      configuredAgentHandles: ["sloth"],
      stickyMentionedAgent: first.nextStickyMentionedAgent,
    });
    expect(followUp.explicitMentionedHandles).toEqual([]);
    expect(followUp.targetHandles).toEqual(["sloth"]);
    expect(followUp.mentionedHandles).toEqual(["sloth"]);
  });

  it("maps @octo mention to @octo", () => {
    const selection = resolvePromptAgentSelection({
      prompt: "@octo hello",
      assistantEnabled: true,
      extraAgentHandles: [],
      configuredAgentHandles: [],
      stickyMentionedAgent: null,
    });

    expect(selection.explicitMentionedHandles).toEqual(["octo"]);
    expect(selection.targetHandles).toEqual(["octo"]);
    // The chat's own agent from here on, which is not the same as not knowing.
    expect(selection.nextStickyMentionedAgent).toBe("");
  });

  it("maps built-in aliases to the canonical assistant handle", () => {
    const selection = resolvePromptAgentSelection({
      prompt: "@ai hello",
      assistantEnabled: true,
      extraAgentHandles: [],
      configuredAgentHandles: [],
      stickyMentionedAgent: null,
    });

    expect(selection.explicitMentionedHandles).toEqual(["octo"]);
    expect(selection.targetHandles).toEqual(["octo"]);
  });

  it("does not treat a provider-backed handle as a default generic chat handle", () => {
    const selection = resolvePromptAgentSelection({
      prompt: "@localtool wake up",
      assistantEnabled: false,
      extraAgentHandles: [],
      configuredAgentHandles: [],
      stickyMentionedAgent: null,
    });

    expect(selection.explicitMentionedHandles).toEqual([]);
    expect(selection.targetHandles).toEqual([]);
    expect(selection.nextStickyMentionedAgent).toBeNull();
  });

  it("routes a provider handle only when it is explicitly configured as mentionable", () => {
    const selection = resolvePromptAgentSelection({
      prompt: "@localtool wake up",
      assistantEnabled: false,
      extraAgentHandles: [],
      configuredAgentHandles: ["localtool"],
      stickyMentionedAgent: null,
    });

    expect(selection.explicitMentionedHandles).toEqual(["localtool"]);
    expect(selection.targetHandles).toEqual(["localtool"]);
    expect(selection.nextStickyMentionedAgent).toBe("localtool");
  });

  it("keeps sticky custom mention outside default octo mode", () => {
    const selection = resolvePromptAgentSelection({
      prompt: "hello",
      assistantEnabled: false,
      extraAgentHandles: ["a", "b"],
      configuredAgentHandles: ["a", "b"],
      stickyMentionedAgent: "a",
    });

    expect(selection.activeHandles).toEqual(["a", "b"]);
    expect(selection.mentionedHandles).toEqual(["a"]);
    expect(selection.targetHandles).toEqual(["a"]);
    expect(selection.nextStickyMentionedAgent).toBe("a");
  });

  describe("a press on a question's button", () => {
    const answer = (input: Partial<Parameters<typeof resolvePromptAgentSelection>[0]>) =>
      resolvePromptAgentSelection({
        prompt: "Every hour",
        assistantEnabled: true,
        extraAgentHandles: [],
        configuredAgentHandles: ["sloth"],
        stickyMentionedAgent: null,
        ...input,
      });

    it("goes to the agent that asked, as if its words named it", () => {
      const toOcto = answer({ answersAgentHandle: "octo", stickyMentionedAgent: "sloth" });
      expect(toOcto.explicitMentionedHandles).toEqual(["octo"]);
      expect(toOcto.targetHandles).toEqual(["octo"]);

      const toSloth = answer({ answersAgentHandle: "@Sloth" });
      expect(toSloth.explicitMentionedHandles).toEqual(["sloth"]);
      expect(toSloth.targetHandles).toEqual(["sloth"]);
    });

    it("leaves the agent the person is talking to as it was", () => {
      expect(answer({ answersAgentHandle: "octo", stickyMentionedAgent: "sloth" }).nextStickyMentionedAgent).toBe("sloth");
      expect(answer({ answersAgentHandle: "sloth" }).nextStickyMentionedAgent).toBeNull();
    });

    it("goes where the same words would when that agent can't be asked here any more", () => {
      const typed = answer({ stickyMentionedAgent: "sloth" });
      expect(answer({ answersAgentHandle: "retired", stickyMentionedAgent: "sloth" })).toEqual(typed);
      expect(answer({ answersAgentHandle: null, stickyMentionedAgent: "sloth" })).toEqual(typed);
    });
  });

  describe("a prompt whose agents were settled before it was sent", () => {
    const send = (input: Partial<Parameters<typeof resolvePromptAgentSelection>[0]>) =>
      resolvePromptAgentSelection({
        prompt: "And which candles?",
        assistantEnabled: true,
        extraAgentHandles: [],
        configuredAgentHandles: ["sloth"],
        stickyMentionedAgent: null,
        ...input,
      });

    it("goes to them, as if its words named them, where it would go elsewhere now", () => {
      // The person was talking to Sloth, which a reload forgets.
      const toSloth = send({ targetAgentHandles: ["sloth"] });
      expect(toSloth.explicitMentionedHandles).toEqual(["sloth"]);
      expect(toSloth.mentionedHandles).toEqual(["sloth"]);
      expect(toSloth.targetHandles).toEqual(["sloth"]);
      expect(toSloth.nextStickyMentionedAgent).toBeNull();
      // Of the two its words name, only one was stopped.
      expect(send({ prompt: "@sloth draw it, @octo check it", targetAgentHandles: ["octo"] }).targetHandles).toEqual(["octo"]);
    });

    it("names nobody new where it goes to them anyway", () => {
      const typed = send({});
      expect(typed.explicitMentionedHandles).toEqual([]);
      expect(send({ targetAgentHandles: ["octo"] })).toEqual(typed);
      const toSloth = send({ stickyMentionedAgent: "sloth" });
      expect(send({ stickyMentionedAgent: "sloth", targetAgentHandles: ["sloth"] })).toEqual(toSloth);
    });

    it("goes where the same words would when they can't be asked here any more", () => {
      expect(send({ targetAgentHandles: ["retired"] })).toEqual(send({}));
      expect(send({ targetAgentHandles: [] })).toEqual(send({}));
    });
  });

  it("routes follow-ups to last mentioned custom agent without pinned handles", () => {
    const first = resolvePromptAgentSelection({
      prompt: "@sloth how are you?",
      assistantEnabled: false,
      extraAgentHandles: [],
      configuredAgentHandles: ["sloth"],
      stickyMentionedAgent: null,
    });
    expect(first.targetHandles).toEqual(["sloth"]);
    expect(first.nextStickyMentionedAgent).toBe("sloth");

    const followUp = resolvePromptAgentSelection({
      prompt: "hello again",
      assistantEnabled: false,
      extraAgentHandles: [],
      configuredAgentHandles: ["sloth"],
      stickyMentionedAgent: first.nextStickyMentionedAgent,
    });
    expect(followUp.explicitMentionedHandles).toEqual([]);
    expect(followUp.mentionedHandles).toEqual(["sloth"]);
    expect(followUp.targetHandles).toEqual(["sloth"]);
  });
});
