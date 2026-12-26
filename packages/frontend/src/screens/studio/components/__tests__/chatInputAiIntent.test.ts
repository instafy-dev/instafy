import { describe, expect, it, vi } from "vitest";
import {
  resolveChatInputCanRunAmbientParticipationPreflight,
  resolveChatInputHasBrowserTask,
  resolveChatInputRequiresAi,
} from "../chatInputAiIntent";

describe("resolveChatInputRequiresAi", () => {
  it("keeps a truly empty first-run composer out of the credential gate", () => {
    const resolvePromptAgentTargets = vi.fn(() => ({
      targetHandles: ["octo"],
      explicitMentionedHandles: [],
    }));

    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "",
        hasImageAttachments: false,
        resolvePromptAgentTargets,
      }),
    ).toBe(false);
    expect(resolvePromptAgentTargets).not.toHaveBeenCalled();
  });

  it("still gates an image-only assistant request", () => {
    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "",
        hasImageAttachments: true,
        resolvePromptAgentTargets: vi.fn(() => ({
          targetHandles: ["octo"],
          explicitMentionedHandles: [],
        })),
      }),
    ).toBe(true);
  });

  it("gates words a camera takes once the message brings its own picture", () => {
    const requiresAi = (hasImageAttachments: boolean) =>
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "What do you see?",
        hasImageAttachments,
        resolvePromptAgentTargets: () => ({ targetHandles: ["octo"], explicitMentionedHandles: [] }),
      });
    expect(requiresAi(false)).toBe(false);
    expect(requiresAi(true)).toBe(true);
  });

  it.each([
    ["/goal", false], ["/goal pause", false], ["/goal clear", false], ["/goal done", false],
    ["/goal Tidy up the header", true], ["/goal resume", true],
    ["/goal What do you see?", true], ["/goal Fix https://github.com/octocat/Hello-World", true],
  ])("knows whether %s needs AI (%s)", (inputValue, needsAi) => {
    for (const hasImageAttachments of [false, true]) {
      expect(resolveChatInputRequiresAi({
        activeConversationMessages: [], inputValue, hasImageAttachments,
        resolvePromptAgentTargets: () => ({ targetHandles: ["octo"], explicitMentionedHandles: [] }),
      })).toBe(needsAi);
    }
  });

  it("keeps image-only teammate sharing available when the assistant is off", () => {
    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "",
        hasImageAttachments: true,
        resolvePromptAgentTargets: vi.fn(() => ({
          targetHandles: [],
          explicitMentionedHandles: [],
        })),
      }),
    ).toBe(false);
  });

  it("uses the selected or explicitly mentioned agent for text", () => {
    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "Please review this",
        hasImageAttachments: false,
        resolvePromptAgentTargets: () => ({
          targetHandles: ["octo"],
          explicitMentionedHandles: [],
        }),
      }),
    ).toBe(true);
  });

  it("still invokes AI setup for @octo in an otherwise human-only conversation", () => {
    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "@octo can you check this?",
        hasImageAttachments: false,
        resolvePromptAgentTargets: () => ({
          targetHandles: [],
          explicitMentionedHandles: [],
        }),
      }),
    ).toBe(true);
  });

  it("keeps an explicit GitHub repo import available before AI is connected", () => {
    const resolvePromptAgentTargets = vi.fn(() => ({
      targetHandles: ["octo"],
      explicitMentionedHandles: [],
    }));

    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "Continue with https://github.com/octocat/Hello-World.",
        hasImageAttachments: false,
        resolvePromptAgentTargets,
      }),
    ).toBe(false);
    expect(resolvePromptAgentTargets).not.toHaveBeenCalled();
  });

  it("keeps /invite validation available before AI is connected", () => {
    const resolvePromptAgentTargets = vi.fn(() => ({
      targetHandles: ["octo"],
      explicitMentionedHandles: [],
    }));

    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "/invite teammate@example.com",
        hasImageAttachments: false,
        resolvePromptAgentTargets,
      }),
    ).toBe(false);
    expect(resolvePromptAgentTargets).not.toHaveBeenCalled();
  });

  it("keeps a GitHub repo-link import outside the AI gate when it has an attachment", () => {
    expect(
      resolveChatInputRequiresAi({
        activeConversationMessages: [],
        inputValue: "Import https://github.com/octocat/Hello-World",
        hasImageAttachments: true,
        resolvePromptAgentTargets: vi.fn(() => ({
          targetHandles: ["octo"],
          explicitMentionedHandles: [],
        })),
      }),
    ).toBe(false);
  });
});

describe("resolveChatInputCanRunAmbientParticipationPreflight", () => {
  const defaultSelection = {
    activeHandles: ["octo"],
    targetHandles: ["octo"],
    explicitMentionedHandles: [],
    usesDefaultAssistantOnly: true,
  };

  function resolveCandidate(
    overrides: Partial<
      Parameters<typeof resolveChatInputCanRunAmbientParticipationPreflight>[0]
    > = {},
  ) {
    return resolveChatInputCanRunAmbientParticipationPreflight({
      inputValue: "Taylor, should we choose option A?",
      hasImageAttachments: false,
      activeConversationControllerId: "controller-1",
      conversationHasHumanPeer: true,
      assistantEnabled: true,
      threadKind: null,
      ownerAgentHandle: null,
      hasBrowserTask: false,
      replyToOcto: false,
      defaultAssistantHandle: "octo",
      resolvePromptAgentTargets: () => defaultSelection,
      ...overrides,
    });
  }

  it("allows a synced ambient default-Octo turn with a human peer to reach the classifier", () => {
    expect(resolveCandidate()).toBe(true);
  });

  it("lets an image for the people there reach it too, with or without words", () => {
    expect(resolveCandidate({ hasImageAttachments: true })).toBe(true);
    expect(resolveCandidate({ hasImageAttachments: true, inputValue: "" })).toBe(true);
    expect(resolveCandidate({ inputValue: "" })).toBe(false);
    expect(resolveCandidate({ hasImageAttachments: true, inputValue: "@octo what is this?" })).toBe(false);
  });

  it("keeps normal synchronous AI gates for a solo conversation", () => {
    expect(resolveCandidate({ conversationHasHumanPeer: false })).toBe(false);
  });

  it("allows a human greeting after Shared Browser was opened but the chat tab is active", () => {
    const hasBrowserTask = resolveChatInputHasBrowserTask({
      inputValue: "Hi Taylor, what do you think?",
      personalBrowserActive: false,
      sharedBrowserModeActive: false,
      pendingNewBrowser: false,
      sharedBrowserPageTargetAvailable: true,
    });

    expect(hasBrowserTask).toBe(false);
    expect(
      resolveCandidate({
        inputValue: "Hi Taylor, what do you think?",
        hasBrowserTask,
      }),
    ).toBe(true);
  });

  it("keeps an auto-targeted interaction with an open Shared Browser behind AI gates", () => {
    const hasBrowserTask = resolveChatInputHasBrowserTask({
      inputValue: "Click the blue button there",
      personalBrowserActive: false,
      sharedBrowserModeActive: false,
      pendingNewBrowser: false,
      sharedBrowserPageTargetAvailable: true,
    });

    expect(hasBrowserTask).toBe(true);
    expect(resolveCandidate({ hasBrowserTask })).toBe(false);
  });

  it.each([
    ["an unsynced conversation", { activeConversationControllerId: null }],
    ["an explicit Octo mention", { inputValue: "@octo answer this" }],
    ["a browser task", { hasBrowserTask: true }],
    ["a slash command", { inputValue: "/terminal pnpm test" }],
    ["a reply to Octo", { replyToOcto: true }],
    ["an agent thread", { threadKind: "agent" }],
  ])("keeps normal synchronous AI gates for %s", (_label, overrides) => {
    expect(resolveCandidate(overrides)).toBe(false);
  });

  it("keeps custom-agent targets behind their normal synchronous gates", () => {
    expect(
      resolveCandidate({
        resolvePromptAgentTargets: () => ({
          activeHandles: ["octo", "reviewer"],
          targetHandles: ["reviewer"],
          explicitMentionedHandles: ["reviewer"],
          usesDefaultAssistantOnly: false,
        }),
      }),
    ).toBe(false);
  });
});
