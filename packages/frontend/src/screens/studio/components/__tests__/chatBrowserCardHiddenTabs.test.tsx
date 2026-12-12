// @vitest-environment jsdom
/**
 * The person's own message sent straight to the browser opens with Studio's
 * tab hidden too (useChatBrowserRequest). Its turn takes the chat's own tab
 * from the browser's tabs, which a hidden tab does not read by itself: this
 * runs the real tab list (useChatComposerBrowserTargeting and
 * useBrowserSessionPages, the controller mocked), the chat's tab and the
 * card's start, joined as ChatPanel joins them (chatPanelChatBrowserView.test.ts
 * reads that it does).
 */
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchCapabilitiesMock, fetchPagesMock, openPageMock } = vi.hoisted(() => ({
  fetchCapabilitiesMock: vi.fn(),
  fetchPagesMock: vi.fn(),
  openPageMock: vi.fn(),
}));

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    browserSessions: {
      commandPage: vi.fn(),
      fetchCapabilities: fetchCapabilitiesMock,
      fetchPages: fetchPagesMock,
      focusPage: vi.fn(),
      openPage: openPageMock,
      isCapabilitiesIncompatibleError: () => false,
      isUnavailableError: (error: unknown) => Boolean(error && typeof error === "object" && "status" in error),
    },
  },
}));

import {
  forgetPromptsSentFromThisPageForTests,
  recordRunsStartedByPromptSentFromThisPage,
  rememberPromptSentFromThisPage,
} from "../../../../conversations/sentPromptRegistry";
import type { ControllerRuntimeStatusEntry } from "../../../../services/runtimeController";
import type { SharedBrowserHostSnapshot } from "../../../../services/runtimeController/browserSession";
import type { ChatMessage } from "../../types";
import { browserAutoStartPlan, forgetBrowserAutoStartsForTests } from "../browserAutoStart";
import { anyBrowserCardOpening } from "../browserRequest";
import type { BrowserSessionPageTarget } from "../browserSessionPages";
import { chatBrowserCardReady, chatBrowserTarget, forgetChatBrowserTabsForTests, useChatBrowserTab } from "../chatBrowserTab";
import { sharedBrowserPagesFast, useChatComposerBrowserTargeting } from "../useChatComposerBrowserTargeting";
import { useChatBrowserRequest, type BrowserAutoStartOptions } from "../useChatBrowserRequest";
import type { SharedBrowserHostReading } from "../useSharedBrowserHostSnapshot";

const HOST = "host-runtime";
const CHAT = "chat-porto";
const IDENTITY = JSON.stringify(["user-1", "project-1", CHAT]);
const TASK = "Open https://www.visitporto.travel/ and find the opening hours.";
const BLANK = { id: "PAGE-BLANK", url: "about:blank", host: "", label: "New tab", title: null, isActive: true,
  canGoBack: false, canGoForward: false };
// The same tab, which someone has since taken to a page of their own.
const TAKEN = { ...BLANK, url: "https://mail.example.test/inbox", host: "mail.example.test", label: "Inbox", title: "Inbox",
  canGoBack: true };
const notRunningYet = () =>
  Object.assign(new Error("browser pages unavailable (503)"), { status: 503, code: "browser_host_not_ready" });

let visibility: DocumentVisibilityState = "visible";
let messages: ChatMessage[] = [];
let auto: BrowserAutoStartOptions;
/** Whether the card's opening turns on the reads in a hidden tab (ChatPanel's `browserCardOpening`). */
let readsWhileOpening = true;
const sent: Array<BrowserSessionPageTarget | null> = [];
const onError = vi.fn();
// ChatPanel's own callbacks keep their identity across renders, so the tab
// list is read on its cadence, not on every render.
const nothing = () => {};

function Harness() {
  // ChatPanel's `browserCardOpening`: one render after the card's state.
  const [cardOpening, setCardOpening] = useState(false);
  const targeting = useChatComposerBrowserTargeting({
    activeConversationId: CHAT, activeProjectId: "project-1", browserSessionOpen: true, browserSessionId: "surface-1",
    sharedBrowserActivated: true, browserTransport: "shared", focusInput: nothing, hasHiddenBrowserSession: false,
    onHiddenBrowserSessionUnavailable: nothing, openBrowserSession: nothing, preferredBrowserRuntimeId: HOST,
    requestBrowserSessionExpand: nothing, resolvedBrowserRuntimeId: HOST, showStatus: nothing,
    sharedBrowserPagesActive: true,
    sharedBrowserPagesPollFast: sharedBrowserPagesFast({ runActive: false, cardOpening, presence: null }),
    // The person is in Chat: the Browser view is off screen.
    sharedBrowserSurfaceVisible: false,
    sharedBrowserPagesPollWhileHidden: readsWhileOpening && cardOpening,
  });
  const chatTab = useChatBrowserTab({
    scope: { userId: "user-1", projectId: "project-1", conversationId: CHAT, runtimeId: HOST },
    runs: [], pages: targeting.sharedBrowserChromePages, canOpenPage: targeting.sharedBrowserCanOpenPage,
    openPage: targeting.openSharedBrowserPage,
  });
  const target = chatBrowserTarget({ tab: chatTab.tab, pages: targeting.sharedBrowserChromePages,
    resolved: targeting.sharedBrowserChromeResolved, canOpenPage: targeting.sharedBrowserCanOpenPage });
  const state = useChatBrowserRequest({
    identity: IDENTITY, messages, canWrite: true, ready: true, transport: "shared", open: true,
    busy: false, personalAvailable: false, personalReady: false,
    sharedReady: chatBrowserCardReady({ runtimeId: HOST, target }),
    sharedRuntimeId: HOST, sharedUnavailable: false,
    sharedTabsReadAtMs: targeting.sharedBrowserChromeReadAtMs,
    refreshSharedTabs: targeting.refreshSharedBrowserPages,
    activate: nothing,
    continueTask: async () => { sent.push(await chatTab.resolveForTurn()); return true; },
    onError,
    auto,
  });
  const opening = anyBrowserCardOpening(state.cardStates);
  useEffect(() => { setCardOpening(opening); }, [opening]);
  return null;
}

describe("the person's own message sent straight to the browser, with Studio's tab hidden", () => {
  let root: Root;
  let container: HTMLDivElement;
  let reading: SharedBrowserHostReading | null;

  async function render() { await act(async () => root.render(<Harness />)); }
  async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
  async function setVisibility(next: DocumentVisibilityState) {
    visibility = next;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  }
  /** The person sends the message from this tab. */
  async function personSends() {
    const metadata = { clientMessageId: "client-job-1", client: { sessionId: "session-1", userId: "user-1" } };
    rememberPromptSentFromThisPage({ id: "prompt-job-1", metadata });
    recordRunsStartedByPromptSentFromThisPage({ metadata: { clientMessageId: "client-job-1" } }, ["run-job-1", "job-1"]);
    messages = [{ id: "prompt-job-1", role: "user", authorId: "user-1", content: TASK, timestamp: Date.now(), metadata }];
    await render();
  }
  /** The routing step's card lands. */
  async function routedCardLands() {
    messages = [...messages, { id: "card-job-1", role: "assistant", content: "Continue this task in Instafy's browser.",
      timestamp: Date.now(), metadata: { messageType: "action_request", jobId: "job-1",
        details: { browserRequest: { task: TASK, location: "auto", routed: true } } } }];
    await render();
  }
  /** Renders on, a tenth of a second at a time, until the turn goes out or `untilMs` passes; how long that took. */
  async function runUntilSent(untilMs = 10_000): Promise<number> {
    let waited = 0;
    for (; waited < untilMs && sent.length === 0; waited += 100) { await render(); await advance(100); }
    return waited;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-11T12:00:00Z"));
    forgetBrowserAutoStartsForTests();
    forgetPromptsSentFromThisPageForTests();
    forgetChatBrowserTabsForTests();
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    // The polling gate is shared by the page: it sees the tab in front first.
    document.dispatchEvent(new Event("visibilitychange"));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    sent.length = 0;
    messages = [];
    reading = null;
    readsWhileOpening = true;
    onError.mockReset();
    fetchCapabilitiesMock.mockReset().mockResolvedValue({
      version: 2, viewerKinds: ["rfb"], preferredViewer: "rfb", viewportOnly: true,
      controls: { navigate: true, history: true, reload: true, focusPage: true, newPage: true },
    });
    fetchPagesMock.mockReset();
    openPageMock.mockReset().mockResolvedValue("PAGE-NEW");
    const snapshot: SharedBrowserHostSnapshot = { version: 1, mode: "lazy", state: "ready", generation: "gen-1", failure: null,
      startedByYou: false, othersPresent: false, controlledByOther: false, agentRunActive: false, agentRunStartedByYou: false };
    const now = new Date().toISOString();
    const runtimes = [{ runtimeId: HOST, status: "ready", provider: "instafy-cloud", displayName: "hosted runtime",
      health: "online", isLocal: false, lastSeenAt: now, idleTtlSeconds: 900, isPreferred: true, createdAt: now,
      origin: { originId: "origin-space", endpoint: "https://origin.test", protocols: ["http"] },
      sharedBrowserHost: { version: 1, mode: "lazy" } }] as ControllerRuntimeStatusEntry[];
    auto = {
      currentUserId: "user-1", chatClientSessionId: "session-1", activeRunIds: new Set(), blocked: null, heldByOther: false,
      plan: (_request, transport) => browserAutoStartPlan({
        transport, personalAvailable: false, personalOwnAi: true, projectId: "project-1", runtimes,
        sharedBrowserHostPolicy: "covered", conversationRuntimeId: HOST,
        host: reading?.snapshot ?? null, hostReadAtMs: reading?.receivedAtMs ?? null, nowMs: Date.now(),
      }),
      refreshHost: vi.fn(async () => {
        reading = { snapshot, fetchedAtMs: Date.now(), receivedAtMs: Date.now() };
        auto = { ...auto, revision: String(reading.fetchedAtMs) };
        await render();
        return reading;
      }),
      presence: null,
      revision: "",
    };
  });
  afterEach(async () => {
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks(); vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  // Nothing reads the tabs in a hidden tab until a card opens the browser.
  // The blank tab Studio read before the person looked away is someone's
  // page by now: the turn never goes there, and opens a tab of its own.
  it("takes the chat's tab from the tabs as read after it began, never a blank tab read before the tab was hidden", async () => {
    fetchPagesMock.mockResolvedValue([BLANK]);
    await render(); await advance(3_000);
    await personSends();
    await setVisibility("hidden");
    fetchPagesMock.mockReset().mockResolvedValue([TAKEN]);
    await advance(30_000);
    expect(fetchPagesMock).not.toHaveBeenCalled();
    await routedCardLands();
    expect(await runUntilSent()).toBeLessThanOrEqual(5_000);
    expect(fetchPagesMock).toHaveBeenCalled();
    expect(sent).toEqual([{ id: "PAGE-NEW", url: "about:blank", host: "", label: "New tab" }]);
    expect(onError).not.toHaveBeenCalled();
  });

  // While the browser does not list its tabs, the turn waits for it; the
  // list from before the person looked away never stands in.
  it("waits while the browser does not list its tabs, rather than take the list from before the tab was hidden", async () => {
    fetchPagesMock.mockResolvedValue([BLANK]);
    await render(); await advance(3_000);
    await personSends();
    await setVisibility("hidden");
    const listedAt = Date.now() + 30_000 + 4_000;
    fetchPagesMock.mockReset().mockImplementation(async () => {
      if (Date.now() < listedAt) throw notRunningYet();
      return [TAKEN];
    });
    await advance(30_000);
    await routedCardLands();
    await runUntilSent(3_000);
    expect(sent).toHaveLength(0);
    expect(fetchPagesMock).toHaveBeenCalled();
    expect(await runUntilSent()).toBeLessThanOrEqual(5_000);
    expect(sent).toEqual([{ id: "PAGE-NEW", url: "about:blank", host: "", label: "New tab" }]);
  });

  it("with Studio's tab in front, opens a tab of its own as well", async () => {
    fetchPagesMock.mockResolvedValue([BLANK]);
    await render(); await advance(3_000);
    await personSends();
    fetchPagesMock.mockReset().mockResolvedValue([TAKEN]);
    await advance(30_000);
    await routedCardLands();
    await runUntilSent();
    expect(sent).toEqual([{ id: "PAGE-NEW", url: "about:blank", host: "", label: "New tab" }]);
  });

  // The routing step's card lands while its run is still ending, and the card
  // reads as opening; the turn goes out right after the run ends, without
  // waiting for the next read of the tabs.
  it("goes out within a second of the routing step's end", async () => {
    fetchPagesMock.mockResolvedValue([BLANK]);
    await render(); await advance(3_000);
    await personSends();
    await setVisibility("hidden");
    await advance(30_000);
    auto = { ...auto, activeRunIds: new Set(["run-job-1", "job-1"]) };
    await routedCardLands();
    await advance(1_000); await render();
    expect(sent).toHaveLength(0);
    auto = { ...auto, activeRunIds: new Set() };
    expect(await runUntilSent()).toBeLessThanOrEqual(1_000);
    expect(sent).toEqual([{ id: "PAGE-BLANK", url: "about:blank", host: "", label: "New tab" }]);
  });

  // The browser still starts when the card opens: only the reads that go on
  // in the hidden tab while the card opens see its tabs once it lists them.
  for (const reads of [true, false]) {
    it(`${reads ? "goes out" : "does not go out"} once the browser lists its tabs, ${reads ? "with" : "without"} the reads while the card opens`, async () => {
      readsWhileOpening = reads;
      fetchPagesMock.mockRejectedValue(notRunningYet());
      await render(); await advance(3_000);
      await personSends();
      await setVisibility("hidden");
      await advance(30_000);
      const listedAt = Date.now() + 2_000;
      fetchPagesMock.mockReset().mockImplementation(async () => {
        if (Date.now() < listedAt) throw notRunningYet();
        return [{ ...BLANK, id: "PAGE-FIRST" }];
      });
      await routedCardLands();
      await runUntilSent();
      expect(sent).toEqual(reads ? [{ id: "PAGE-FIRST", url: "about:blank", host: "", label: "New tab" }] : []);
    });
  }
});
