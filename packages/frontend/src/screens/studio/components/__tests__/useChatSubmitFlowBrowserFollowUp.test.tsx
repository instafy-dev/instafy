/** @vitest-environment jsdom */

// A local test, Oct 31: for ten minutes after a browser turn, every message
// from the chat composer went to the browser, whose turn cannot build. "Put
// the hours and the metro route on a small page I can share." was refused as
// "read-only". A message from the chat composer is an ordinary turn now,
// whatever came before it: the routing step decides whether it goes to the
// browser, and a card it sends there goes on from the browser turn before it
// (sharedBrowserFollowUp, from ChatPanel).

import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedPromptAgentSelection } from "../../../../conversations/assistantMentions";
import { toBrowserSessionPageTarget, type BrowserSessionPage } from "../browserSessionPages";
import { BROWSER_CONTINUES_RUN_METADATA_KEY } from "../useChatBrowserHandoff";
import { useChatSubmitFlow } from "../useChatSubmitFlow";
import { DEFAULT_CONVERSATION_SURFACES, chooseConversationArtifact, openConversationFile, openConversationPreview, selectConversationView } from "../../../../workspace/conversationSurfaces";
import { conversationArtifacts, type ArtifactAwareness } from "../composerArtifact";
import { normalizeChatMessageStashEnvelope } from "../chatMessageStashEnvelope";

type HookOptions = Parameters<typeof useChatSubmitFlow>[0];
type HookResult = ReturnType<typeof useChatSubmitFlow>;
const awareness: ArtifactAwareness = { mode: "auto", open: [{ kind: "file", path: "brief.md" }, { kind: "browser" }] };

const OCTO_SELECTION: ResolvedPromptAgentSelection = {
  activeHandles: ["octo"],
  explicitMentionedHandles: [],
  mentionedHandles: [],
  targetHandles: ["octo"],
  nextStickyMentionedAgent: null,
  usesDefaultAssistantOnly: true,
};

const DRAFT = "Now find how to get there by metro from the main station.";
const RUNTIME_ID = "rt-space-machine";

// The tab the browser turn worked in.
const RUN_TAB: BrowserSessionPage = {
  id: "PAGE_TARGET_TOWER",
  url: "https://www.example.org/places/tower",
  host: "www.example.org",
  label: "Tower",
  title: "Tower",
  lastReferencedAt: 1,
  isActive: false,
};

// Another tab, in front now.
const OTHER_TAB: BrowserSessionPage = {
  id: "PAGE_TARGET_OTHER",
  url: "https://other.example.net/",
  host: "other.example.net",
  label: "Other",
  title: "Other",
  lastReferencedAt: 2,
  isActive: true,
};

function readyEntry(overrides: Record<string, unknown> = {}) {
  return {
    runtimeId: RUNTIME_ID,
    status: "ready",
    health: "online",
    lastSeenAt: new Date().toISOString(),
    idleTtlSeconds: 900,
    ...overrides,
  };
}

function Harness({
  options,
  resultRef,
}: {
  options: HookOptions;
  resultRef: MutableRefObject<HookResult | null>;
}) {
  resultRef.current = useChatSubmitFlow(options);
  return null;
}

function createOptions(overrides: Partial<HookOptions> = {}): HookOptions {
  return {
    activeConversationEntry: {
      controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      visibility: "public",
    },
    activeConversationId: "conversation-local",
    activeConversationMessages: [],
    activeOrgId: null,
    activeProjectId: "project-1",
    appendMessages: vi.fn(),
    broadcastTyping: vi.fn(),
    clearComposerAfterQueue: vi.fn(),
    clearComposerIfUnchanged: vi.fn(),
    clearPendingBrowserLaunchMode: vi.fn(),
    createConversation: vi.fn(() => ({ localId: "conversation-local" })),
    createOrgInvitation: vi.fn(),
    credentialsReady: true,
    currentUserId: "user-1",
    effectiveRuntimeId: RUNTIME_ID,
    enqueueChatSendQueueItem: vi.fn(),
    enqueueServerSendQueueItem: vi.fn(async () => true),
    fetchRuntimeStatus: vi.fn(async () => ({ runtimes: [readyEntry()] }) as never),
    focusInput: vi.fn(),
    hasHiddenBrowserSession: false,
    browserSessionOpen: true,
    humanPeerContext: null,
    imageFiles: [],
    isAssistantTyping: false,
    inputEditorState: null,
    inputValue: DRAFT,
    interruptConversationRuns: vi.fn(async () => []),
    invitePrompt: null,
    leaveOpenedMessage: vi.fn(),
    listConversationParticipants: vi.fn(async () => []),
    localTypingStateRef: { current: { isTyping: false, lastSentAt: 0 } },
    onMaybeAutoTitleConversation: vi.fn(),
    onPreparedEmailInvite: vi.fn(),
    onRecordMessage: vi.fn(async () => null),
    openInvitePrompt: vi.fn(),
    openPanelTab: vi.fn(),
    outOfCredits: false,
    pendingBrowserLaunchMode: null,
    pendingTypingBroadcastRef: { current: null },
    performSubmit: vi.fn(async () => true),
    personalBrowserActive: false,
    personalBrowserAgentControlEnabled: false,
    personalBrowserAgentError: null,
    personalBrowserAgentPhase: "idle",
    personalBrowserAgentSurfaceReady: false,
    personalBrowserRetryAgentControl: vi.fn(),
    personalBrowserRuntimeOverride: null,
    personalBrowserSetAgentControlEnabled: vi.fn(),
    preferredBrowserPage: OTHER_TAB,
    preferredRuntimeId: RUNTIME_ID,
    revealAiGatesForCurrentDraft: vi.fn(() => true),
    requestRuntimeRecovery: vi.fn(),
    resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({
      mode: "unchanged" as const,
      metadata: metadata ?? null,
    })),
    resolvePromptAgentTargets: vi.fn(() => OCTO_SELECTION),
    runtimeControllerEnabled: true,
    runtimeReady: true,
    scrollToBottom: vi.fn(),
    sendingAttachment: false,
    // The composer is the chat's, beside a browser that is open.
    sharedBrowserActive: false,
    sharedBrowserBindingPage: OTHER_TAB,
    sharedBrowserRuntimeId: RUNTIME_ID,
    showCredentialsGate: vi.fn(),
    showStatus: vi.fn(),
    shouldAutoScrollRef: { current: false },
    submitSendIntent: vi.fn(async () => true),
    targetsOverlapActiveRuns: vi.fn(() => false),
    targetsWaitForBusyAgents: vi.fn(() => false),
    ...overrides,
  };
}

describe("a message from the chat right after a browser turn", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function submit(
    options: HookOptions,
    override?: Parameters<HookResult["submitMessage"]>[0],
    intent?: Parameters<HookResult["submitMessage"]>[1],
  ): Promise<boolean | undefined> {
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });
    let sent: boolean | undefined;
    await act(async () => {
      sent = await resultRef.current?.submitMessage(override, {
        intent: "send",
        expectedActiveJobId: null,
        ...intent,
      });
    });
    return sent;
  }

  function payload(options: HookOptions) {
    return (options.performSubmit as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
  }

  it.each([
    "Put the hours and the metro route on a small page I can share.",
    DRAFT,
    "keep going",
  ])("goes out as an ordinary turn in the person's own words: %s", async (words) => {
    const resolveSharedBrowserTab = vi.fn(async () => toBrowserSessionPageTarget(RUN_TAB));
    const options = createOptions({ inputValue: words, resolveSharedBrowserTab });
    expect(await submit(options)).toBe(true);
    const sent = payload(options);
    expect(sent.message).toBe(words);
    expect(sent.runtimeOverride).toBeNull();
    for (const key of ["browserTransport", "browserPageId", BROWSER_CONTINUES_RUN_METADATA_KEY]) {
      expect(sent.metadata ?? {}).not.toHaveProperty(key);
    }
    expect(resolveSharedBrowserTab).not.toHaveBeenCalled();
  });

  it("leaves the browser's own composer as it was: a browser turn in the chat's own tab", async () => {
    const resolveSharedBrowserTab = vi.fn(async () => toBrowserSessionPageTarget(RUN_TAB));
    const options = createOptions({ sharedBrowserActive: true, resolveSharedBrowserTab });
    expect(await submit(options)).toBe(true);
    const sent = payload(options);
    expect(sent.runtimeOverride).toEqual(expect.objectContaining({ runtimeId: RUNTIME_ID, preferRuntime: true }));
    expect(sent.metadata).toEqual(expect.objectContaining({ browserTransport: "shared", browserPageId: RUN_TAB.id }));
    expect(sent.metadata).not.toHaveProperty(BROWSER_CONTINUES_RUN_METADATA_KEY);
  });

  it.each([
    { kind: "file", path: "notes.md", startLine: 3, endLine: 7, blobOid: "c".repeat(40) },
    { kind: "model", path: "stand.glb", scalePercent: 120, yaw: 90 },
    { kind: "preview", previewId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    { kind: "none" },
  ] as const)("keeps a $kind selection in chat despite browser-like wording", async artifact => {
    const inputValue = "Make that page easier to read.";
    const resolveSharedBrowserTab = vi.fn(async () => toBrowserSessionPageTarget(RUN_TAB));
    const options = createOptions({
      inputValue, composerArtifact: artifact, sharedBrowserActive: true, resolveSharedBrowserTab,
    });
    expect(await submit(options)).toBe(true);
    const sent = payload(options);
    expect(sent.message).toBe(inputValue);
    expect(sent.runtimeOverride).toBeNull();
    expect(sent.metadata).not.toHaveProperty("browserTransport");
    if (artifact.kind === "none") expect(sent.metadata).not.toHaveProperty("artifactContext");
    else expect(sent.metadata.artifactContext).toEqual(artifact);
    expect(resolveSharedBrowserTab).not.toHaveBeenCalled();
    expect(options.resolveGroupParticipationBeforeSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ hasBrowserTask: false }),
    );
  });

  it("keeps a device-only request out of the open workspace browser", async () => {
    const options = createOptions({ inputValue: "Check Gmail.", sharedBrowserActive: true, browserPrivacy: "private" });
    expect(await submit(options)).toBe(false);
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.showStatus).toHaveBeenCalledWith(expect.stringContaining("This device"), "warning", 5500);
  });

  it("sends a map with its other open resources directly after returning to Chat, without a picker action", async () => {
    const withNotes = openConversationFile(DEFAULT_CONVERSATION_SURFACES, { id: "file:brief.md", path: "brief.md" });
    const map = openConversationPreview(withNotes, { previewId: "lisbon-1234", title: "Lisbon" });
    const chat = selectConversationView(map, "chat");
    const { target, awareness: snapshot } = conversationArtifacts(chat, { label: "Private page", active: false });
    const options = createOptions({
      composerArtifact: target, composerAwareness: snapshot, inputValue: "Put the addresses from the brief here.",
    });
    expect(await submit(options)).toBe(true);
    const sent = payload(options);
    expect(sent.message).toBe(options.inputValue);
    expect(sent.metadata).toMatchObject({
      artifactContext: { kind: "preview", previewId: "lisbon-1234" }, artifactAwareness: awareness,
    });
    expect(JSON.stringify(sent.metadata)).not.toContain("Private page");
    expect(sent.runtimeOverride).toBeNull();
  });

  it("can send other open views without a primary and replay them without switching to a browser", async () => {
    const options = createOptions({ composerAwareness: awareness });
    expect(await submit(options)).toBe(true);
    const { metadata } = payload(options);
    expect(metadata).not.toHaveProperty("artifactContext");
    expect(metadata.artifactAwareness).toEqual(awareness);
    const replay = createOptions({ sharedBrowserActive: true, composerArtifact: { kind: "model", path: "unrelated.glb" } });
    expect(await submit(replay, { message: DRAFT, editorState: null, metadata })).toBe(true);
    expect(payload(replay).metadata.artifactAwareness).toEqual(awareness);
    expect(payload(replay).runtimeOverride).toBeNull();
  });

  it.each([false, true])("leaves human-only messages free of open views (restored %s)", async restored => {
    const options = createOptions({
      composerArtifact: { kind: "file", path: "plan.txt" }, composerAwareness: awareness,
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "record_only" as const, metadata })),
    });
    const override = restored ? { message: DRAFT, editorState: null, metadata: {
      artifactContext: { kind: "file", path: "saved.md" }, artifactAwareness: awareness,
    } } : undefined;
    expect(await submit(options, override)).toBe(true);
    const [{ metadata }] = vi.mocked(options.resolveGroupParticipationBeforeSubmit).mock.calls[0];
    expect(metadata).not.toHaveProperty("artifactAwareness");
    expect(metadata).not.toHaveProperty("artifactContext");
    expect(payload(options).metadata).not.toHaveProperty("artifactContext");
    expect(payload(options).metadata).not.toHaveProperty("artifactAwareness");
  });

  it("keeps the active model, map and brief on a normal turn after skill setup", async () => {
    const model = { kind: "model" as const, path: "plinth.glb" };
    const open: ArtifactAwareness = { mode: "auto", open: [
      { kind: "preview", previewId: "vienna-1234" }, { kind: "file", path: "brief.md" },
    ] };
    const options = createOptions({
      composerArtifact: model, composerAwareness: open, skillSetupConversation: true,
    });
    expect(await submit(options)).toBe(true);
    const sent = payload(options);
    expect(sent.metadata).toMatchObject({ artifactContext: model, artifactAwareness: open });
    expect(sent.metadata).not.toHaveProperty("browserTransport");
    expect(sent.metadata).not.toHaveProperty("browserPageId");
    expect(sent.runtimeOverride).toBeNull();
  });

  it("keeps a skill setup reply in chat even with the browser selected", async () => {
    const options = createOptions({
      composerArtifact: { kind: "browser" }, composerBrowserTransport: "shared", skillSetupConversation: true,
    });
    expect(await submit(options)).toBe(true);
    expect(payload(options).runtimeOverride).toBeNull();
    expect(payload(options).metadata).not.toHaveProperty("browserTransport");
  });

  it("uses the chat's own tab when the person explicitly targets the browser in split view", async () => {
    const options = createOptions({
      composerArtifact: { kind: "browser" }, composerAwareness: awareness,
      composerBrowserTransport: "shared",
      resolveSharedBrowserTab: vi.fn(async () => toBrowserSessionPageTarget(RUN_TAB)),
    });
    expect(await submit(options)).toBe(true);
    const sent = payload(options);
    expect(sent.message).toBe(DRAFT);
    expect(sent.metadata).toMatchObject({ browserTransport: "shared", browserPageId: RUN_TAB.id });
    expect(sent.metadata).not.toHaveProperty("artifactContext");
    expect(sent.metadata).not.toHaveProperty("artifactAwareness");
    expect(sent.runtimeOverride).toMatchObject({ runtimeId: RUNTIME_ID, preferRuntime: true });
  });

  it.each(["shared", "personal"] as const)("keeps a %s browser draft while its runtime is unavailable", async transport => {
    const options = createOptions({
      composerArtifact: { kind: "browser" }, composerBrowserTransport: transport, sharedBrowserRuntimeId: null,
    });
    expect(await submit(options)).toBe(false);
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.showStatus).toHaveBeenCalled();
  });

  it("keeps a detached stash independent of the current browser and model", async () => {
    const options = createOptions({
      composerArtifact: { kind: "model", path: "unrelated.glb" }, sharedBrowserActive: true,
    });
    expect(await submit(options, { message: DRAFT, editorState: null, browserPageTarget: null }, { fromComposer: true })).toBe(true);
    expect(payload(options).metadata).not.toHaveProperty("artifactContext");
    expect(payload(options).metadata).not.toHaveProperty("browserTransport");
  });

  it("uses the current model transform for a spoken follow-up", async () => {
    const artifact = { kind: "model", path: "cube.glb", scalePercent: 140, yaw: 20 } as const;
    const options = createOptions({ composerArtifact: artifact, composerAwareness: awareness, sharedBrowserActive: true });
    expect(await submit(options, { message: "Make this taller", editorState: null }, { voiceTranscript: true })).toBe(true);
    expect(payload(options).metadata.artifactContext).toEqual(artifact);
    expect(payload(options).metadata.artifactAwareness).toEqual(awareness);
  });

  it("keeps a fresh part edit local if its model disappears, until recovery or explicit removal", async () => {
    const path = "car.glb";
    const other = openConversationFile(DEFAULT_CONVERSATION_SURFACES, { id: "file:other.glb", path: "other.glb" });
    const chat = selectConversationView(openConversationFile(other, { id: "file:" + path, path }), "chat");
    const pick = { state: "verified" as const, revision: "a".repeat(40), blobOid: "b".repeat(40), nodeIndex: 2 };
    const draft = (views = chat, unavailable = true, reselected = false) => {
      const details = reselected ? { selection: pick, label: "Rim" }
        : { selection: { state: "reselect" as const }, label: "Select again" };
      const { target, awareness } = conversationArtifacts(views, { label: "Browser", active: true },
        { path, unavailable }, undefined, { path, details });
      return createOptions({ composerArtifact: target, composerAwareness: awareness,
        inputValue: "Make this bigger", sharedBrowserActive: true });
    };
    const missing = draft();
    expect(await submit(missing)).toBe(false);
    expect(await submit(missing, undefined, { intent: "queue" })).toBe(false);
    expect(await submit(missing, { message: "Make this bigger", editorState: null }, { voiceTranscript: true })).toBe(false);
    expect(missing.showStatus).toHaveBeenCalledWith(expect.stringMatching(/unavailable/i), "warning");
    expect(missing.performSubmit).not.toHaveBeenCalled();
    expect(missing.submitSendIntent).not.toHaveBeenCalled();
    expect(missing.clearComposerIfUnchanged).not.toHaveBeenCalled();
    const recovered = draft(chat, false);
    expect(await submit(recovered)).toBe(true);
    expect(payload(recovered).metadata.artifactContext).toEqual({ kind: "model", path, modelSelection: { state: "reselect" } });
    const selected = draft(chat, false, true);
    expect(await submit(selected)).toBe(true);
    expect(payload(selected).metadata.artifactContext).toEqual({ kind: "model", path, modelSelection: pick });
    const removed = draft(chooseConversationArtifact(chat, null));
    expect(await submit(removed)).toBe(true);
    expect(payload(removed).metadata).not.toHaveProperty("artifactContext");
    expect(payload(removed).metadata).not.toHaveProperty("artifactAwareness");
    expect(payload(removed).metadata).not.toHaveProperty("browserTransport");
  });

  it("allows ordinary steering again after the person removes context", async () => {
    const options = createOptions({ composerArtifact: { kind: "none" } });
    expect(await submit(options, undefined, { intent: "steer", expectedActiveJobId: "job-1" })).toBe(true);
    const { request, mode } = vi.mocked(options.submitSendIntent).mock.calls[0]![0];
    expect(mode).toBe("steer");
    expect(request.metadata).not.toHaveProperty("artifactAwareness");
    expect(request.metadata).not.toHaveProperty("artifactContext");
  });

  it.each(["queue", "steer"] as const)("keeps the original target through %s and a later replay", async intent => {
    const artifact = { kind: "model", path: "old.glb", scalePercent: 120 } as const;
    const options = createOptions({ composerArtifact: artifact, composerAwareness: awareness });
    expect(await submit(options, undefined, { intent })).toBe(true);
    const { request, mode } = vi.mocked(options.submitSendIntent).mock.calls[0]![0];
    expect(mode).toBe("queue");
    expect(request).toMatchObject({ promptText: DRAFT, metadata: { artifactContext: artifact } });
    const replay = createOptions({
      composerArtifact: { kind: "file", path: "unrelated.md" }, sharedBrowserActive: true,
    });
    expect(await submit(replay, {
      message: DRAFT, editorState: null, metadata: request.metadata as Record<string, unknown>,
    })).toBe(true);
    expect(payload(replay).metadata.artifactContext).toEqual(artifact);
    expect(payload(replay).metadata.artifactAwareness).toEqual(awareness);
    expect(payload(replay).runtimeOverride).toBeNull();
  });

  it.each(["send", "queue"] as const)("keeps a restored revision through %s with automatic context paused", async intent => {
    const saved = {
      artifactContext: { kind: "model", path: "cube.glb", revision: "cd".repeat(20), blobOid: "ab".repeat(20) },
      artifactAwareness: { mode: "picked", open: [] },
    };
    const envelope = normalizeChatMessageStashEnvelope({ targetAgentHandles: ["octo"], metadata: saved });
    const options = createOptions({ composerArtifact: { kind: "none" }, sharedBrowserActive: true });
    const restored = { ...envelope, message: "Make the earlier cube red.", editorState: null };
    expect(await submit(options, restored, { intent, fromComposer: true })).toBe(true);
    const sent = intent === "send" ? payload(options) : vi.mocked(options.submitSendIntent).mock.calls[0]![0].request;
    expect(sent.metadata).toMatchObject(saved);
    expect(sent.metadata).not.toHaveProperty("browserTransport");
    const next = createOptions({ composerArtifact: { kind: "none" } });
    expect(await submit(next)).toBe(true);
    expect(payload(next).metadata).not.toHaveProperty("artifactContext");
  });

  it("does not retarget site actions, restored drafts or automatic retries", async () => {
    const options = createOptions({ composerArtifact: { kind: "file", path: "plan.txt" }, composerAwareness: awareness });
    const action = { message: "Show my stops", editorState: null, metadata: { siteIntent: "stops" } };
    expect(await submit(options, action, { requireAgentTurn: true })).toBe(true);
    expect(payload(options).metadata).not.toHaveProperty("artifactContext");
    expect(payload(options).metadata).not.toHaveProperty("artifactAwareness");
    const browser = createOptions({ composerArtifact: { kind: "browser" }, composerBrowserTransport: "shared" });
    expect(await submit(browser, action, { fromComposer: true })).toBe(true);
    expect(payload(browser).runtimeOverride).toBeNull();
    const retry = createOptions({ composerArtifact: { kind: "model", path: "plan.glb" }, composerAwareness: awareness });
    expect(await submit(retry, undefined, { automatic: true })).toBe(true);
    expect(payload(retry).metadata).not.toHaveProperty("artifactContext");
    expect(payload(retry).metadata).not.toHaveProperty("artifactAwareness");
  });
});
