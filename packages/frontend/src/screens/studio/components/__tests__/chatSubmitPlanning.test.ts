import { describe, expect, it, vi } from "vitest";
import type { ResolvedPromptAgentSelection } from "../../../../conversations/assistantMentions";
import { choiceAnswerMetadata } from "../../../../conversations/choiceAnswer";
import { buildChatSubmitPlan } from "../chatSubmitPlanning";

const assistantSelection: ResolvedPromptAgentSelection = {
  activeHandles: ["codex"],
  explicitMentionedHandles: [],
  mentionedHandles: [],
  targetHandles: ["codex"],
  nextStickyMentionedAgent: null,
  usesDefaultAssistantOnly: true,
};

const sharedPage = {
  id: "shared-page-1",
  url: "https://example.com/",
  host: "example.com",
  label: "Example",
  title: "Example",
  lastReferencedAt: 1,
  isActive: true,
};

function buildPlan(browserTargetingEnabled: boolean, overrideBrowserTargeting = false) {
  return buildChatSubmitPlan({
    activeConversationMessages: [],
    browserTargetingEnabled,
    browserSessionOpen: true,
    hasHiddenBrowserSession: false,
    imageAttachmentCount: 0,
    inputValue: "Open the current page and summarize it",
    override: overrideBrowserTargeting
      ? {
          message: "Open the current page and summarize it",
          editorState: null,
          browserPageTarget: sharedPage,
          browserLaunchMode: "new_page",
        }
      : undefined,
    pendingBrowserLaunchMode: "new_page",
    preferredBrowserPage: sharedPage,
    resolvePromptAgentTargets: () => assistantSelection,
  });
}

describe("buildChatSubmitPlan browser transport targeting", () => {
  it("keeps Shared browser launch targeting enabled", () => {
    const plan = buildPlan(true);

    expect(plan.browserLaunchMode).toBe("new_page");
    expect(plan.shouldApplyNewBrowserLaunch).toBe(true);
    expect(plan.dispatchedMessage).toContain("fresh browser page/context");
  });

  it("strips pending and explicit Shared targets for Personal Browser dispatch", () => {
    for (const overrideBrowserTargeting of [false, true]) {
      const plan = buildPlan(false, overrideBrowserTargeting);

      expect(plan.browserLaunchMode).toBeNull();
      expect(plan.browserPageTarget).toBeNull();
      expect(plan.shouldApplyBrowserPageTarget).toBe(false);
      expect(plan.shouldApplyNewBrowserLaunch).toBe(false);
      expect(plan.dispatchedMessage).toBe("Open the current page and summarize it");
    }
  });
});

describe("buildChatSubmitPlan page targeting by words", () => {
  const plan = (autoTargetBrowserPage?: boolean) => buildChatSubmitPlan({
    activeConversationMessages: [],
    autoTargetBrowserPage,
    browserTargetingEnabled: true,
    browserSessionOpen: true,
    hasHiddenBrowserSession: false,
    imageAttachmentCount: 0,
    inputValue: "I copied both values from that page in my own tab",
    pendingBrowserLaunchMode: null,
    preferredBrowserPage: sharedPage,
    resolvePromptAgentTargets: () => assistantSelection,
  });

  it("aims a message that reads like a browser instruction at the open page, in the person's own words", () => {
    expect(plan().shouldApplyBrowserPageTarget).toBe(true);
    // The page reaches a browser turn as its bound tab, never as a sentence
    // that would make the turn about another chat's page.
    expect(plan().dispatchedMessage).toBe("I copied both values from that page in my own tab");
  });

  it("leaves it as written in a skill setup, whose replies answer the setup", () => {
    const setup = plan(false);
    expect(setup.shouldApplyBrowserPageTarget).toBe(false);
    expect(setup.dispatchedMessage).toBe("I copied both values from that page in my own tab");
  });
});

describe("buildChatSubmitPlan for words a camera takes", () => {
  const plan = (imageAttachmentCount: number) => buildChatSubmitPlan({
    activeConversationMessages: [],
    browserTargetingEnabled: false,
    browserSessionOpen: false,
    hasHiddenBrowserSession: false,
    imageAttachmentCount,
    inputValue: "What do you see?",
    pendingBrowserLaunchMode: null,
    preferredBrowserPage: null,
    resolvePromptAgentTargets: () => ({ ...assistantSelection, targetHandles: ["octo"] }),
  });

  it("needs no AI for the camera, and the AI once the message brings its own picture", () => {
    expect(plan(0).messageRequiresAi).toBe(false);
    expect(plan(1).messageRequiresAi).toBe(true);
  });
});

describe("buildChatSubmitPlan for a message with a picture", () => {
  const needsMachine = (targetHandles: string[]) => buildChatSubmitPlan({
    activeConversationMessages: [],
    browserTargetingEnabled: false,
    browserSessionOpen: false,
    hasHiddenBrowserSession: false,
    imageAttachmentCount: 1,
    inputValue: "Look at this one",
    pendingBrowserLaunchMode: null,
    preferredBrowserPage: null,
    resolvePromptAgentTargets: () => ({ ...assistantSelection, targetHandles }),
  }).messageRequiresRuntime;

  it("needs a machine for the agent that answers, never for the picture", () => {
    expect(needsMachine(["octo"])).toBe(true);
    expect(needsMachine([])).toBe(false);
  });
});

describe("buildChatSubmitPlan for a press on a question's button", () => {
  const plan = (metadata?: Record<string, unknown>) => {
    const resolvePromptAgentTargets = vi.fn(() => ({ ...assistantSelection, targetHandles: ["octo"] }));
    const built = buildChatSubmitPlan({
      activeConversationMessages: [],
      browserTargetingEnabled: false,
      browserSessionOpen: false,
      hasHiddenBrowserSession: false,
      imageAttachmentCount: 0,
      inputValue: "A draft the person is writing",
      override: { message: "Take a photo", editorState: null, metadata },
      pendingBrowserLaunchMode: null,
      preferredBrowserPage: null,
      resolvePromptAgentTargets,
    });
    return { ...built, resolvePromptAgentTargets };
  };

  it("sends the button's words to the agent that asked", () => {
    const { dispatchedMessage, resolvePromptAgentTargets } = plan(choiceAnswerMetadata("octo"));
    expect(dispatchedMessage).toBe("Take a photo");
    expect(resolvePromptAgentTargets).toHaveBeenCalledWith(
      "Take a photo",
      expect.objectContaining({ answersAgentHandle: "octo" }),
    );
  });

  it("goes to the AI, where the same words typed would open this device's camera", () => {
    expect(plan().messageRequiresAi).toBe(false);
    expect(plan(choiceAnswerMetadata("octo")).messageRequiresAi).toBe(true);
  });
});

describe("buildChatSubmitPlan for /goal commands", () => {
  const plan = (inputValue: string) => buildChatSubmitPlan({
    activeConversationMessages: [],
    browserTargetingEnabled: false,
    browserSessionOpen: false,
    hasHiddenBrowserSession: false,
    imageAttachmentCount: 0,
    inputValue,
    pendingBrowserLaunchMode: null,
    preferredBrowserPage: null,
    resolvePromptAgentTargets: () => ({ ...assistantSelection, targetHandles: ["octo"] }),
  });

  it.each(["/goal", "/goal pause", "/goal clear", "/goal done all checked"])(
    "needs neither AI nor a machine for %s, which starts no turn",
    (words) => {
      expect(plan(words)).toMatchObject({ messageRequiresAi: false, messageRequiresRuntime: false });
    },
  );

  // "What do you see?" alone is for this device's camera. A goal never is.
  it.each(["/goal Tidy up the header", "/goal resume", "/goal edit Tidy up the footer", "/goal What do you see?"])(
    "needs both for %s",
    (words) => {
      expect(plan(words)).toMatchObject({ messageRequiresAi: true, messageRequiresRuntime: true });
    },
  );
});
