// @vitest-environment jsdom
//
// Live drive, Oct 28: while Octo drove an RFB-only browser, the person's
// Browser view showed a still of the page an earlier chat had left
// (roborock's error page) for 2 min 25 s under a visitlisboa.com address, and
// a black stage while Octo worked in a tab of its own. It had two Take over
// buttons, and the caption of Octo's last step stayed after the turn.

import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBrowserSessionAction } from "../../../../sdk/instafy";

const mocks = vi.hoisted(() => ({
  fetchStatus: vi.fn(),
  requestAccessToken: vi.fn(),
  fetchPendingApproval: vi.fn(),
  endHumanInput: vi.fn(),
  actions: [] as RuntimeBrowserSessionAction[],
  // Whether Studio has read the action log yet (the newest step it found).
  logRead: true,
  rfb: [] as Array<{ url: string; viewOnly: boolean; resizeSession?: boolean; listeners: Record<string, () => void>; frame: () => void;
    canvas: HTMLCanvasElement; disconnect: ReturnType<typeof vi.fn> }>,
}));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: {
  core: { enabled: true, baseUrl: "" },
  runtimes: { fetchStatus: mocks.fetchStatus, ensure: vi.fn(), stop: vi.fn(), stopIfIdle: vi.fn() },
  browserProfiles: { clearForProject: vi.fn() },
  browserSessions: {
    fetchHost: vi.fn(), startHost: vi.fn(), isUnavailableError: () => false, isHostRefusedError: () => false,
    fetchPendingApproval: (...args: unknown[]) => mocks.fetchPendingApproval(...args),
    decideApproval: vi.fn(),
    endHumanInput: (...args: unknown[]) => mocks.endHumanInput(...args),
  },
  workspace: { origin: { requestAccessToken: mocks.requestAccessToken,
    requestAccessTokenResult: async (params: unknown) => ({ ok: true, token: await mocks.requestAccessToken(params) }),
  } },
} }));
vi.mock("../SharedBrowserProfileStatus", () => ({ SharedBrowserProfileStatus: () => null }));
// A view behind Chat reads no log, as the real hook gives it none.
vi.mock("../useBrowserSessionActions", () => ({ useBrowserSessionActions: ({ transportActive = true }: { transportActive?: boolean }) => ({
  actions: transportActive ? mocks.actions : [], latestClick: null,
  logSeq: mocks.logRead ? mocks.actions.reduce((latest, action) => Math.max(latest, action.seq), 0) : null }) }));
vi.mock("../browserSessionRfbFrame", () => ({
  observeBrowserRfbFrames: (rfb: { frame?: () => void }, onFrame: () => void) => { rfb.frame = onFrame; return () => {}; },
}));
vi.mock("@novnc/novnc/lib/rfb", () => ({ default: class {
  listeners: Record<string, () => void> = {};
  frame: () => void = () => {};
  viewOnly = false;
  canvas: HTMLCanvasElement;
  get _canvas() { return this.canvas; }
  disconnect = vi.fn(() => this.canvas.remove());
  addEventListener(type: string, listener: () => void) { this.listeners[type] = listener; }
  url: string;
  constructor(container: HTMLDivElement, url: string) {
    this.url = url;
    this.canvas = document.createElement("canvas");
    this.canvas.width = 640; this.canvas.height = 480;
    container.append(this.canvas);
    mocks.rfb.push(this);
  }
} }));

// The event loop React schedules its work on, kept before the fake timers
// replace it.
const realSetImmediate: (callback: () => void) => void = globalThis.setImmediate;

import { BrowserSessionModal } from "../BrowserSessionModal";
import { CONTROL_ACTION_ANSWER_MS } from "../SharedBrowserCollaborationControls";
import { BROWSER_HUMAN_INPUT_CONTINUE_PROMPT } from "../useBrowserHumanInput";
import { hostedBrowserPagesActive, type HostedBrowserViewKind } from "../hostedBrowserViewState";
import type { BrowserSessionPage } from "../browserSessionPages";
import type { SharedBrowserCollaborationControlOwner } from "../sharedBrowserCollaboration";

const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const runtimeId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const session = { runtimeId, status: "ready", provider: "instafy-cloud", displayName: "Browser session", health: "idle", lastSeenAt: null,
  origin: { originId: "origin-1", endpoint: "https://origin.test", protocols: ["http"] } };
const noop = () => {};

const server = {
  owner: { kind: "human", participantId: "self" } as SharedBrowserCollaborationControlOwner | null,
  revision: 0,
  sockets: [] as FakeSocket[],
  /** The message types the view sent. */
  sent: [] as string[],
  /** Whether the browser answers Take control (it gives control when nobody holds it). */
  answersTakeControl: true,
  /** Another person is in the browser too. */
  teammate: false,
};
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  private listeners: Record<string, Array<(event: unknown) => void>> = {};
  constructor(readonly url: string) {
    server.sockets.push(this);
    setTimeout(() => {
      if (this.readyState !== FakeSocket.CONNECTING) return;
      this.readyState = FakeSocket.OPEN;
      this.emit("open", {});
    }, 5);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  removeEventListener() {}
  send(raw: string) {
    const { type } = JSON.parse(raw) as { type: string };
    server.sent.push(type);
    if (type === "join") {
      setTimeout(() => {
        this.receive({ type: "welcome", participantId: "self" });
        this.pushState();
      }, 5);
    }
    if (type === "takeControl" && server.answersTakeControl && server.owner === null) {
      setTimeout(() => {
        server.owner = { kind: "human", participantId: "self" };
        for (const socket of server.sockets) socket.pushState();
      }, 5);
    }
  }
  pushState() {
    if (this.readyState !== FakeSocket.OPEN) return;
    this.receive({ type: "state", revision: ++server.revision, requests: [], controlOwner: server.owner,
      participants: [
        { id: "self", displayName: "You", color: "#123456", pageId: null, cursor: null, canControl: true },
        ...(server.teammate ? [{ id: "teammate", displayName: "Sam Lee", color: "#654321", pageId: null, cursor: null, canControl: true }] : []),
      ] });
  }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    setTimeout(() => this.emit("close", {}), 0);
  }
  private receive(message: unknown) {
    if (this.readyState === FakeSocket.OPEN) this.emit("message", { data: JSON.stringify(message) });
  }
  private emit(type: string, event: unknown) {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

type HostProps = {
  agentHolds: boolean;
  viewOnly?: boolean;
  conversationId?: string;
  pageUrl?: string;
  agentPageIds?: string[];
  hidden?: boolean;
  /** A narrow view: the toolbar's controls fold into a menu. */
  compact?: boolean;
  /** The person's own turn paused on their fields (`request_human_input`). */
  pausedRunId?: string;
  /** The chat's run that holds the browser while `agentHolds`, as its record names it. */
  holdingRunId?: string;
  /** The chat's earlier browser turns on the same page, such as a card's. */
  earlierRunIds?: string[];
  /** The chat's runs a person's Stop ended, as its Stop notices name them. */
  stoppedRunIds?: string[];
  teammates?: boolean;
  onContinue?: (message: string) => Promise<boolean>;
  /** The page's listed title: its host unless given; null while it has none. */
  pageTitle?: string | null;
  /** Whether the browser says the page is still on its way. */
  pageLoading?: boolean;
  /** Another space, whose browser this view has not shown before. */
  project?: string;
  /** The tab of a pause that still waits for the person, from the chat's own record of it. */
  pausedPageId?: string | null;
};

/** Studio's part: tabs are read only while the view is opening or live. */
function Host({ agentHolds, viewOnly = false, conversationId = "chat-a", pageUrl = "https://www.visitlisboa.com/",
  agentPageIds, hidden = false, compact = false, pausedRunId, holdingRunId, earlierRunIds = [], stoppedRunIds = [], teammates = false, onContinue,
  pageTitle, pageLoading, project = projectId, pausedPageId = null }: HostProps) {
  const [kind, setKind] = useState<HostedBrowserViewKind | null>(null);
  const pagesActive = hostedBrowserPagesActive(kind);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!pagesActive) {
      setReady(false);
      return;
    }
    const timer = setTimeout(() => setReady(true), 30);
    return () => clearTimeout(timer);
  }, [pagesActive]);
  // A tab on its way to a page can be listed with no address.
  const host = pageUrl ? new URL(pageUrl).host : "";
  const pages: BrowserSessionPage[] = ready
    ? [{ id: "PAGE1", label: pageUrl ? host : "Browser page", title: pageTitle === undefined ? host : pageTitle, lastReferencedAt: 0, host,
      url: pageUrl, isActive: true, ...(pageLoading === undefined ? {} : { loading: pageLoading }) }]
    : [];
  return <BrowserSessionModal isOpen onOpenChange={noop} projectId={project} currentUserId="user-1"
    browserSessionId="browser-session-1" preferRuntimeId={null} resumeRuntimeId={runtimeId}
    presentation="docked" fillContainer canControlBrowser canClearBrowserData transportActive={!hidden}
    controlOwner={agentHolds ? { kind: "agent", displayName: "Octo", ...(holdingRunId ? { runId: holdingRunId } : {}) } : { kind: "human" }}
    onTakeOverAgent={async () => true} spaceBusy={agentHolds}
    onViewStateChange={setKind} conversationId={conversationId}
    {...(pausedRunId ? { humanInputIdentityKey: `user-1:${conversationId}`, humanInputRunIds: new Set([...earlierRunIds, pausedRunId]) } : {})}
    humanInputStoppedRunIds={new Set(stoppedRunIds)}
    pausedPageId={pausedPageId}
    onContinueAfterHumanInput={onContinue ?? null}
    spaceHasTeammates={teammates}
    sharedBrowserCapabilitiesResolved sharedBrowserCapabilitiesAvailable
    sharedBrowserViewerKind="rfb" sharedBrowserAvailableViewerKinds={["rfb"]}
    sharedBrowserRfbCapabilities={{ renderScale: 1, maxFramebufferPixels: 8_294_400, ...(viewOnly ? { viewOnly: true } : {}) }}
    sharedBrowserChrome={{ pages, resolved: true, pendingAction: null, error: null, agentPageIds, compact,
      onNavigate: noop, onBack: noop, onForward: noop, onReload: noop, onFocusPage: noop, onClearError: noop }} />;
}

function signInPause(seq: number, runId: string): RuntimeBrowserSessionAction {
  return { ...action(seq, "Waiting for you"), type: "human_input", humanInputRequest: {
    version: 1, handoffId: "handoff-1", runId, initiatorUserId: "user-1", browserPageId: "PAGE1",
    origin: "https://www.visitlisboa.com", createdAtMs: Date.now(), expiresAtMs: Date.now() + 600_000,
    fields: [{ label: "Email" }, { label: "Password" }],
  } } as RuntimeBrowserSessionAction;
}

function cookieNoticePause(seq: number, runId: string): RuntimeBrowserSessionAction {
  const pause = signInPause(seq, runId);
  return { ...pause, humanInputRequest: { ...pause.humanInputRequest!, kind: "cookies", fields: [{ label: "Highlighted button 1" }] } };
}

// A pause on a step only the person takes, on its button alone: a sign-in's
// "Continue with Google", a booking's final button.
function buttonPause(seq: number, runId: string): RuntimeBrowserSessionAction {
  const pause = signInPause(seq, runId);
  return { ...pause, humanInputRequest: { ...pause.humanInputRequest!, fields: [{ label: "Highlighted button 1" }] } };
}

function action(seq: number, label: string): RuntimeBrowserSessionAction {
  return { seq, ts: seq, pageId: "PAGE1", type: "navigate", label, url: null, x: null, y: null, viewportW: null, viewportH: null };
}

describe("Shared Browser view while Octo drives", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    server.owner = { kind: "human", participantId: "self" }; server.sockets = []; server.revision = 0;
    server.sent = []; server.answersTakeControl = true; server.teammate = false;
    mocks.rfb.length = 0;
    mocks.actions = [];
    mocks.logRead = true;
    mocks.fetchStatus.mockReset().mockResolvedValue({ runtimes: [session] });
    mocks.requestAccessToken.mockReset().mockResolvedValue({ token: "origin-token", endpoint: "https://origin.test", expiresIn: 300 });
    mocks.fetchPendingApproval.mockReset().mockResolvedValue(null);
    mocks.endHumanInput.mockReset().mockResolvedValue(true);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(console, "log").mockImplementation(() => {});
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() });
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ drawImage: vi.fn() })) as never;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => "data:image/jpeg;base64,c3RpbGw=");
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });
  async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
      await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(10, ms - elapsed)); await vi.dynamicImportSettled(); });
    }
  }
  const still = () => document.querySelector('[data-testid="browser-session-frozen-frame"]');
  const whereabouts = () => document.querySelector('[data-testid="browser-session-agent-whereabouts"]')?.textContent ?? null;
  const takeOverButtons = () => document.querySelectorAll(
    '[data-testid="browser-agent-surface-takeover"], [data-testid="browser-reading-takeover"]',
  ).length;
  const ticker = () => document.querySelector('[data-testid="browser-action-ticker"]')?.textContent ?? null;

  let driverLanes = 0;
  /** The person drives and sees the page; then Octo's run takes control. */
  async function octoTakesControl(props: Omit<HostProps, "agentHolds"> = {}) {
    await act(async () => root.render(<Host agentHolds={false} {...props} />));
    await advance(1_000);
    // The person drives over the driver's lane.
    const driving = mocks.rfb.at(-1)!;
    expect(driving.url).toMatch(/\/browser\/vnc\?/);
    expect(driving.viewOnly).toBe(false);
    await act(async () => { driving.listeners.connect?.(); driving.frame(); });
    await advance(100);
    driverLanes = mocks.rfb.length;
    server.owner = { kind: "agent", displayName: "Octo" };
    await act(async () => {
      for (const socket of server.sockets) socket.pushState();
      root.render(<Host agentHolds {...props} />);
    });
    await advance(200);
  }

  it("watches Octo live over the view-only lane when the runtime serves one", async () => {
    await octoTakesControl({ viewOnly: true, agentPageIds: ["PAGE1"] });
    // The driver's lane closed, and a view-only one opened in its place.
    expect(mocks.rfb.length).toBe(driverLanes + 1);
    const lane = mocks.rfb.at(-1)!;
    expect(lane.url).toMatch(/\/browser\/vnc\/view\?/);
    expect(lane.viewOnly).toBe(true);
    // It never asks to resize the screen Octo uses.
    expect(lane.resizeSession).toBe(false);
    await act(async () => { lane.listeners.connect?.(); lane.frame(); });
    await advance(50);
    expect(still()).toBeNull();
    expect(whereabouts()).toBeNull();
    // Octo lets go: the person drives over the driver's lane again.
    server.owner = { kind: "human", participantId: "self" };
    await act(async () => {
      for (const socket of server.sockets) socket.pushState();
      root.render(<Host agentHolds={false} viewOnly agentPageIds={["PAGE1"]} />);
    });
    await advance(200);
    expect(mocks.rfb.at(-1)!.url).toMatch(/\/browser\/vnc\?/);
    expect(mocks.rfb.at(-1)!.viewOnly).toBe(false);
  });

  it("closes the view-only lane while the view is hidden, as the driver's lane does", async () => {
    await octoTakesControl({ viewOnly: true, agentPageIds: ["PAGE1"] });
    const lane = mocks.rfb.at(-1)!;
    expect(lane.url).toMatch(/\/browser\/vnc\/view\?/);
    await act(async () => { lane.listeners.connect?.(); lane.frame(); });
    await advance(50);
    const lanes = mocks.rfb.length;
    // The person goes back to Chat while Octo drives: nothing streams.
    await act(async () => root.render(<Host agentHolds viewOnly hidden agentPageIds={["PAGE1"]} />));
    await advance(200);
    expect(lane.disconnect).toHaveBeenCalled();
    expect(mocks.rfb.length).toBe(lanes);
    // Back on the Browser view, it watches again.
    await act(async () => root.render(<Host agentHolds viewOnly agentPageIds={["PAGE1"]} />));
    await advance(200);
    expect(mocks.rfb.length).toBe(lanes + 1);
    expect(mocks.rfb.at(-1)!.url).toMatch(/\/browser\/vnc\/view\?/);
  });

  // A blank tab showed the browser's own white page in Studio's view.
  it("shows its own empty state over a blank tab, and the page once one opens", async () => {
    const blank = () => document.querySelector('[data-testid="browser-session-blank-page"]')?.textContent ?? null;
    await act(async () => root.render(<Host agentHolds={false} pageUrl="about:blank" />));
    await advance(1_000);
    const driving = mocks.rfb.at(-1)!;
    await act(async () => { driving.listeners.connect?.(); driving.frame(); });
    await advance(100);
    expect(blank()).toBe("No page open");
    // The Studio CI journey: on its way to a page, the tab was listed with no
    // address for one read, and "No page open" covered the page that had
    // arrived, so the person's click on it missed.
    await act(async () => root.render(<Host agentHolds={false} pageUrl="" pageTitle={null} />));
    await advance(100);
    expect(blank()).toBeNull();
    await act(async () => root.render(<Host agentHolds={false} />));
    await advance(100);
    expect(blank()).toBeNull();
    // One viewer throughout: the tab never left the stage.
    expect(mocks.rfb.at(-1)).toBe(driving);
    expect(driving.disconnect).not.toHaveBeenCalled();
  });

  // Dogfood, Nov 22: the morning after Octo paused on a sign-in, the space's
  // machine had stopped overnight, and its browser came back with one blank
  // tab. The view said only "No page open".
  it("says the paused page is no longer open, and how to start over", async () => {
    const blank = () => document.querySelector('[data-testid="browser-session-blank-page"]')?.textContent ?? null;
    await act(async () => root.render(<Host agentHolds={false} pageUrl="about:blank" pausedPageId="PAGE-BEFORE-THE-STOP" />));
    await advance(1_000);
    const driving = mocks.rfb.at(-1)!;
    await act(async () => { driving.listeners.connect?.(); driving.frame(); });
    await advance(100);
    expect(blank()).toBe(
      "The page Octo paused on is no longer open in Instafy's browser. Send your request again to start over.",
    );
    expect(blank()).not.toContain("\u2014");
    // The paused tab is still open (blank only for now): nothing is said of it.
    await act(async () => root.render(<Host agentHolds={false} pageUrl="about:blank" pausedPageId="PAGE1" />));
    await advance(100);
    expect(blank()).toBe("No page open");
    // No pause waits.
    await act(async () => root.render(<Host agentHolds={false} pageUrl="about:blank" />));
    await advance(100);
    expect(blank()).toBe("No page open");
  });

  it("drops the still when the chat changes, and says where Octo is instead", async () => {
    await octoTakesControl({ agentPageIds: ["PAGE1"] });
    expect(still()).not.toBeNull();
    expect(whereabouts()).toBeNull();
    await act(async () => root.render(<Host agentHolds conversationId="chat-b" agentPageIds={["PAGE1"]} />));
    await advance(50);
    expect(still()).toBeNull();
    expect(whereabouts()).toBe("Octo is on visitlisboa.com");
  });

  // A local test: while a slow site never answered, the row of pages said
  // "Opening visitporto.travel…" and the stage, with no picture to show,
  // "Octo is on visitporto.travel": two statuses for one tab.
  it("says Octo is opening a site on the stage too, until its page has arrived", async () => {
    const visitPorto = "https://www.visitporto.travel/";
    const row = () => document.querySelector('[data-testid="browser-reading-row"]')?.textContent ?? null;
    await octoTakesControl({ pageUrl: visitPorto, pageTitle: null, agentPageIds: ["PAGE1"] });
    // Another chat drops the still: the stage says where Octo is.
    await act(async () => root.render(
      <Host agentHolds conversationId="chat-b" pageUrl={visitPorto} pageTitle={null} agentPageIds={["PAGE1"]} />,
    ));
    await advance(50);
    expect(still()).toBeNull();
    expect(whereabouts()).toBe("Octo is opening visitporto.travel…");
    expect(row()).toContain("Opening visitporto.travel…");
    // The page arrives.
    await act(async () => root.render(
      <Host agentHolds conversationId="chat-b" pageUrl={visitPorto} pageTitle="Visit Porto" agentPageIds={["PAGE1"]} />,
    ));
    await advance(50);
    expect(whereabouts()).toBe("Octo is on visitporto.travel");
    expect(row()).toContain("Octo is reading");
    // A page with no title to show, which the browser says has arrived.
    await act(async () => root.render(
      <Host agentHolds conversationId="chat-b" pageUrl={visitPorto} pageTitle={null} pageLoading={false}
        agentPageIds={["PAGE1"]} />,
    ));
    await advance(50);
    expect(whereabouts()).toBe("Octo is on visitporto.travel");
    expect(row()).toContain("Octo is reading");
  });

  it("drops the still when the page goes to another address", async () => {
    await octoTakesControl({ pageUrl: "https://www.roborock.com/", agentPageIds: ["PAGE1"] });
    expect(still()).not.toBeNull();
    await act(async () => root.render(<Host agentHolds pageUrl="https://www.visitlisboa.com/" agentPageIds={["PAGE1"]} />));
    await advance(50);
    expect(still()).toBeNull();
    expect(whereabouts()).toBe("Octo is on visitlisboa.com");
  });

  it("shows one Take over, in the row of pages Octo reads", async () => {
    await octoTakesControl({ agentPageIds: ["PAGE1"] });
    expect(document.querySelector('[data-testid="browser-reading-takeover"]')).not.toBeNull();
    expect(takeOverButtons()).toBe(1);
  });

  // A local test: while the view asked the person about a step, the row of
  // pages above the prompt said "Octo is reading httpbin.org ·
  // httpbin.org/forms/post". Octo reads nothing while it waits for them.
  it("says Waiting for you in the row of pages while the view's prompt asks, and what Octo reads once answered", async () => {
    const prompt = { runtimeId, request: {
      version: 1, approvalId: "22222222-2222-4222-8222-222222222222", kind: "origin",
      ownerId: "33333333-3333-4333-8333-333333333333", runId: "44444444-4444-4444-8444-444444444444",
      initiatorUserId: "user-1", browserPageId: "PAGE1", operation: "approve-origin", sourceOrigin: null,
      destinationOrigin: "https://httpbin.org", destinationFingerprint: "a".repeat(64), snapshotId: null,
      targetFingerprint: null, payloadFingerprint: null, requestedAtMs: Date.now(), expiresAtMs: Date.now() + 120_000,
      requestFingerprint: "e".repeat(64),
      display: { label: "Open https://httpbin.org/forms/post", destinationOrigin: "https://httpbin.org" },
    } };
    const readingLabel = () => document.querySelector('[data-testid="browser-reading-row"] span[id]')?.textContent ?? null;
    const sheet = () => document.querySelector('[data-testid="shared-browser-approval-prompt"]');
    mocks.fetchPendingApproval.mockResolvedValue(prompt);
    await octoTakesControl({ agentPageIds: ["PAGE1"] });
    await advance(2_000);
    expect(sheet()?.textContent).toContain("Octo wants to open httpbin.org/forms/post.");
    expect(readingLabel()).toBe("Waiting for you");
    expect(document.querySelector('[data-testid="browser-reading-row"]')?.textContent).not.toContain("reading");
    // Answered elsewhere: the prompt goes, and the row says what Octo does.
    mocks.fetchPendingApproval.mockResolvedValue(null);
    await advance(2_000);
    expect(sheet()).toBeNull();
    expect(readingLabel()).toBe("Octo is reading 1 page");
  });

  it("never captions an earlier turn's step when the view opens during Octo's turn", async () => {
    // Drive, Oct 28: the view opened as the card was pressed, read the log
    // once Octo held the browser, and captioned the earlier chat's last step
    // ("Go to https://www.roborock.com/").
    mocks.actions = [action(1, "Go to https://www.roborock.com/")];
    mocks.logRead = false;
    server.owner = { kind: "agent", displayName: "Octo" };
    await act(async () => root.render(<Host agentHolds viewOnly agentPageIds={["PAGE1"]} />));
    await advance(1_000);
    const lane = mocks.rfb.at(-1)!;
    expect(lane.url).toMatch(/\/browser\/vnc\/view\?/);
    await act(async () => { lane.listeners.connect?.(); lane.frame(); });
    await advance(50);
    // The log is first read while Octo holds the browser.
    mocks.logRead = true;
    await act(async () => root.render(<Host agentHolds viewOnly agentPageIds={["PAGE1"]} />));
    await advance(20);
    expect(ticker()).toBeNull();
    mocks.actions = [...mocks.actions, action(2, "Click \"menu\"")];
    await act(async () => root.render(<Host agentHolds viewOnly agentPageIds={["PAGE1"]} />));
    await advance(20);
    expect(ticker()).toContain("Click \"menu\"");
  });

  it("captions only Octo's steps of this turn, and nothing once it ends", async () => {
    // A step an earlier turn left in the log.
    mocks.actions = [action(1, "Go to https://www.roborock.com/")];
    await octoTakesControl({ agentPageIds: ["PAGE1"] });
    expect(ticker()).toBeNull();
    mocks.actions = [...mocks.actions, action(2, "Click \"menu\"")];
    await act(async () => root.render(<Host agentHolds agentPageIds={["PAGE1"]} />));
    await advance(20);
    expect(ticker()).toContain("Click \"menu\"");
    // The turn ends.
    server.owner = { kind: "human", participantId: "self" };
    await act(async () => {
      for (const socket of server.sockets) socket.pushState();
      root.render(<Host agentHolds={false} agentPageIds={["PAGE1"]} />);
    });
    await advance(50);
    expect(ticker()).toBeNull();
  });
  /**
   * Control changes hands as the browser reports it, with React rendering on
   * its own schedule as it does in a browser (act flushes every render at
   * once, which hides a lane opened in between). Waits for the lane that
   * should open (`path`), then a little more, and returns the lanes opened.
   */
  async function handOverOutsideAct(owner: SharedBrowserCollaborationControlOwner, props: HostProps, path: string) {
    const before = mocks.rfb.length;
    const opened = () => mocks.rfb.slice(before);
    const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      server.owner = owner;
      for (const socket of server.sockets) socket.pushState();
      root.render(<Host {...props} />);
      let after = 0;
      for (let turn = 0; turn < 400 && after < 20; turn += 1) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
        if (opened().some((rfb) => new URL(rfb.url).pathname === path)) after += 1;
      }
    } finally {
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
    }
    return opened().map((rfb) => `${rfb.viewOnly ? "watching" : "driving"} ${new URL(rfb.url).pathname}`);
  }

  it("opens only the view-only lane when Octo takes control, never the driver's lane in between", async () => {
    await act(async () => root.render(<Host agentHolds={false} viewOnly agentPageIds={["PAGE1"]} />));
    await advance(1_000);
    const driving = mocks.rfb.at(-1)!;
    expect(driving.url).toMatch(/\/browser\/vnc\?/);
    await act(async () => { driving.listeners.connect?.(); driving.frame(); });
    await advance(100);
    expect(await handOverOutsideAct({ kind: "agent", displayName: "Octo" },
      { agentHolds: true, viewOnly: true, agentPageIds: ["PAGE1"] }, "/browser/vnc/view")).toEqual(["watching /browser/vnc/view"]);
  });

  it("opens only the driver's lane when the person takes control back, never the view-only lane in between", async () => {
    await octoTakesControl({ viewOnly: true, agentPageIds: ["PAGE1"] });
    const lane = mocks.rfb.at(-1)!;
    expect(lane.url).toMatch(/\/browser\/vnc\/view\?/);
    await act(async () => { lane.listeners.connect?.(); lane.frame(); });
    await advance(50);
    expect(await handOverOutsideAct({ kind: "human", participantId: "self" },
      { agentHolds: false, viewOnly: true, agentPageIds: ["PAGE1"] }, "/browser/vnc")).toEqual(["driving /browser/vnc"]);
  });
  // The line that says a sign-in stays in the space's browser sat in the
  // toolbar's controls, which a narrow view (every phone, a split view) folds
  // into the participants menu: the person never saw it before signing in.
  it("says what a sign-in leaves in the space's browser in a row of its own, at every width", async () => {
    const RUN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const note = () => document.querySelector('[data-testid="browser-human-input-sign-in-note"]');
    await act(async () => root.render(<Host agentHolds={false} compact pausedRunId={RUN} />));
    await advance(1_000);
    expect(note()).toBeNull();
    mocks.actions = [signInPause(1, RUN)];
    await act(async () => root.render(<Host agentHolds={false} compact pausedRunId={RUN} />));
    await advance(100);
    expect(note()?.textContent).toBe("This space's browser keeps you signed in for its chats until you clear it.");
    expect(note()?.getAttribute("role")).toBe("status");
    // Not inside the folded menu: no menu is open.
    expect(document.querySelector('[aria-label="Browser participants and control"]')).toBeNull();
    // In a team space it names the members.
    await act(async () => root.render(<Host agentHolds={false} compact pausedRunId={RUN} teammates />));
    await advance(100);
    expect(note()?.textContent).toBe("This space's browser keeps you signed in for its chats and members until you clear it.");
    // Wide too.
    await act(async () => root.render(<Host agentHolds={false} pausedRunId={RUN} />));
    await advance(100);
    expect(note()?.textContent).toBe("This space's browser keeps you signed in for its chats until you clear it.");
    // Another person's pause, or none, says nothing.
    mocks.actions = [];
    await act(async () => root.render(<Host agentHolds={false} pausedRunId={RUN} />));
    await advance(100);
    expect(note()).toBeNull();
    // A pause on a button alone says it too: a sign-in can be one button
    // ("Continue with Google"), and the runtime names it only a button.
    mocks.actions = [buttonPause(1, RUN)];
    await act(async () => root.render(<Host agentHolds={false} compact pausedRunId={RUN} />));
    await advance(100);
    expect(note()?.textContent).toBe("This space's browser keeps you signed in for its chats until you clear it.");
    mocks.actions = [];
    await act(async () => root.render(<Host agentHolds={false} pausedRunId={RUN} />));
    await advance(100);
    expect(note()).toBeNull();
    // A pause on a cookie notice signs nobody in: its row keeps Let Octo
    // continue and says nothing of staying signed in.
    mocks.actions = [cookieNoticePause(1, RUN)];
    await act(async () => root.render(<Host agentHolds={false} compact pausedRunId={RUN} onContinue={vi.fn(async () => true)} />));
    await advance(100);
    expect(document.querySelector('[data-testid="browser-human-input-row"]')?.querySelector('[data-testid="browser-human-input-continue"]')).not.toBeNull();
    expect(note()).toBeNull();
  });

  // A card's turn opened the site, a typed turn paused on its sign-in fields,
  // and the reply said "then choose Let Octo continue"; a narrow view had
  // folded that button into the participants menu.
  const CARD_RUN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const PAUSE_RUN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const pauseAfterCard = () => [
    action(1, "Go to https://www.visitlisboa.com/"), action(2, "Go to https://www.visitlisboa.com/login"), signInPause(3, PAUSE_RUN),
  ];
  const continueButtons = () => document.querySelectorAll<HTMLButtonElement>('[data-testid="browser-human-input-continue"]');
  const pauseRow = () => document.querySelector('[data-testid="browser-human-input-row"]');

  it("shows the pause's Let Octo continue in its own row in a narrow view, and the press continues the turn", async () => {
    const onContinue = vi.fn(async () => true);
    mocks.actions = pauseAfterCard();
    for (const compact of [true, false]) {
      await act(async () => root.render(<Host agentHolds={false} compact={compact} pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]} onContinue={onContinue} />));
      await advance(1_000);
      // One button, in the row under the toolbar: not in the folded menu
      // (no menu is open), and not twice in a wide toolbar.
      expect(continueButtons()).toHaveLength(1);
      expect(pauseRow()?.contains(continueButtons()[0]!)).toBe(true);
      expect(pauseRow()?.textContent).toContain("This space's browser keeps you signed in for its chats until you clear it.");
      expect(document.querySelector('[aria-label="Browser participants and control"]')).toBeNull();
    }
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(BROWSER_HUMAN_INPUT_CONTINUE_PROMPT);
    expect(server.sent).not.toContain("takeControl");
    expect(pauseRow()).toBeNull();
  });

  // The toolbar said "Ready" through a pause: the browser was, the turn was not.
  const toolbarStatus = () => document.querySelector('[data-testid="browser-chrome-context-row"] [data-testid="browser-session-status"]');
  /** The browser comes up: its lane connects and paints a frame. */
  async function browserComesUp() {
    const lane = mocks.rfb.at(-1)!;
    await act(async () => { lane.listeners.connect?.(); lane.frame(); });
    await advance(100);
  }

  it("says Waiting for you on the toolbar through a pause, once the browser is up, until the person lets Octo continue", async () => {
    const onContinue = vi.fn(async () => true);
    mocks.actions = pauseAfterCard();
    // A space whose browser has not been up before: a real start.
    await act(async () => root.render(<Host agentHolds={false} project="eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
      pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]} onContinue={onContinue} />));
    await advance(1_000);
    // Starting is still starting, pause or not: the view says so, the toolbar tells a screen reader.
    expect(toolbarStatus()?.textContent).toBe("Starting…");
    expect(toolbarStatus()?.className).toBe("sr-only");
    await browserComesUp();
    // On screen, not only for a screen reader, and announced as a status.
    expect(toolbarStatus()?.textContent).toBe("Waiting for you");
    expect(toolbarStatus()?.closest(".sr-only")).toBeNull();
    expect(toolbarStatus()?.getAttribute("role")).toBe("status");
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(pauseRow()).toBeNull();
    expect(toolbarStatus()?.textContent).toBe("Ready");
  });

  it("never says Waiting for you on the toolbar while a teammate holds the browser through the pause", async () => {
    mocks.actions = pauseAfterCard();
    server.teammate = true;
    server.owner = { kind: "human", participantId: "teammate" };
    await act(async () => root.render(<Host agentHolds={false} viewOnly pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]} onContinue={vi.fn(async () => true)} />));
    await advance(1_000);
    await browserComesUp();
    expect(pauseRow()).not.toBeNull();
    expect(toolbarStatus()?.textContent).toBe("Ready");
  });

  // A sign-in often leaves for another site (a single sign-on), and the
  // request for the fields runs out; the pause is still on, and its row stays.
  it("keeps saying Waiting for you when the sign-in goes to another site or its request runs out", async () => {
    const onContinue = vi.fn(async () => true);
    const pause = signInPause(3, PAUSE_RUN);
    const expiresAtMs = Date.now() + 5_000;
    mocks.actions = [...pauseAfterCard().slice(0, 2), { ...pause, humanInputRequest: { ...pause.humanInputRequest!, expiresAtMs } }];
    const props = { agentHolds: false, pausedRunId: PAUSE_RUN, earlierRunIds: [CARD_RUN], onContinue };
    await act(async () => root.render(<Host {...props} />));
    await advance(1_000);
    await browserComesUp();
    expect(toolbarStatus()?.textContent).toBe("Waiting for you");
    // The sign-in's own site: the fields' request no longer matches the page.
    await act(async () => root.render(<Host {...props} pageUrl="https://login.example.com/sso" />));
    await advance(100);
    expect(pauseRow()).not.toBeNull();
    expect(toolbarStatus()?.textContent).toBe("Waiting for you");
    expect(toolbarStatus()?.closest(".sr-only")).toBeNull();
    // Back on the site, signed in, after the request ran out.
    await act(async () => root.render(<Host {...props} />));
    await advance(6_000);
    expect(Date.now()).toBeGreaterThan(expiresAtMs);
    expect(pauseRow()).not.toBeNull();
    expect(toolbarStatus()?.textContent).toBe("Waiting for you");
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(onContinue).toHaveBeenCalledOnce();
    expect(pauseRow()).toBeNull();
    expect(toolbarStatus()?.textContent).toBe("Ready");
  });

  it("stops saying Waiting for you once Octo drives again because the person wrote to it instead", async () => {
    mocks.actions = pauseAfterCard();
    const props = { pausedRunId: PAUSE_RUN, earlierRunIds: [CARD_RUN], onContinue: vi.fn(async () => true), agentPageIds: ["PAGE1"] };
    await act(async () => root.render(<Host agentHolds={false} {...props} />));
    await advance(1_000);
    await browserComesUp();
    await act(async () => root.render(<Host agentHolds={false} {...props} pageUrl="https://login.example.com/sso" />));
    await advance(100);
    expect(toolbarStatus()?.textContent).toBe("Waiting for you");
    // They wrote in the chat instead of pressing: Octo's new turn takes the browser, then ends.
    for (const agentHolds of [true, false]) {
      server.owner = agentHolds ? { kind: "agent", displayName: "Octo" } : { kind: "human", participantId: "self" };
      await act(async () => {
        for (const socket of server.sockets) socket.pushState();
        root.render(<Host agentHolds={agentHolds} {...props} pageUrl="https://login.example.com/account" />);
      });
      await advance(200);
      expect(toolbarStatus()?.textContent ?? "Ready").not.toBe("Waiting for you");
    }
    await browserComesUp();
    expect(toolbarStatus()?.textContent).toBe("Ready");
  });

  // A narrow toolbar shows no status, whatever it is: the address needs the
  // room, and the pause's row under it carries Let Octo continue.
  it("tells a screen reader Waiting for you in a narrow view, where the pause's row is what shows", async () => {
    mocks.actions = pauseAfterCard();
    await act(async () => root.render(<Host agentHolds={false} compact pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]} onContinue={vi.fn(async () => true)} />));
    await advance(1_000);
    await browserComesUp();
    expect(toolbarStatus()?.textContent).toBe("Waiting for you");
    expect(toolbarStatus()?.getAttribute("role")).toBe("status");
    expect(toolbarStatus()?.closest(".sr-only")).not.toBeNull();
    expect(pauseRow()?.contains(continueButtons()[0]!)).toBe(true);
  });

  it("takes control of a browser nobody holds before it continues, and says when the browser does not answer", async () => {
    const onContinue = vi.fn(async () => true);
    mocks.actions = pauseAfterCard();
    server.owner = null;
    server.answersTakeControl = false;
    // The person released control: they watch over the view-only lane.
    await act(async () => root.render(<Host agentHolds={false} viewOnly compact pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]} onContinue={onContinue} />));
    await advance(1_000);
    expect(continueButtons()).toHaveLength(1);
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(server.sent.filter((type) => type === "takeControl")).toHaveLength(1);
    expect(continueButtons()[0]!.textContent).toBe("Continuing…");
    expect(onContinue).not.toHaveBeenCalled();
    await advance(CONTROL_ACTION_ANSWER_MS);
    expect(pauseRow()?.querySelector('[role="alert"]')?.textContent).toBe("The browser didn't answer. Try again.");
    expect(onContinue).not.toHaveBeenCalled();
    // The browser answers this time: control first, then the turn goes on.
    server.answersTakeControl = true;
    await act(async () => continueButtons()[0]!.click());
    await advance(100);
    expect(server.sent.filter((type) => type === "takeControl")).toHaveLength(2);
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(BROWSER_HUMAN_INPUT_CONTINUE_PROMPT);
  });

  // The row shows once Octo has let go of the browser, so "Stopping Octo…"
  // is never true there: while a teammate holds the browser it said so, and
  // a screen reader heard that input stays locked until Octo stops.
  const saysOctoIsStopping = () => /Stopping Octo|Waiting for agent control to stop/.test(document.body.textContent ?? "");

  it("says nothing untrue in the pause's row while a teammate holds the browser", async () => {
    const onContinue = vi.fn(async () => true);
    mocks.actions = pauseAfterCard();
    server.teammate = true;
    server.owner = { kind: "human", participantId: "teammate" };
    for (const compact of [true, false]) {
      await act(async () => root.render(<Host agentHolds={false} viewOnly compact={compact} pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]} onContinue={onContinue} />));
      await advance(1_000);
      // The sign-in note stays; the teammate, who holds the browser, lets Octo continue.
      expect(pauseRow()?.textContent).toBe("This space's browser keeps you signed in for its chats until you clear it.");
      expect(continueButtons()).toHaveLength(0);
      expect(saysOctoIsStopping()).toBe(false);
    }
    mocks.actions = [cookieNoticePause(1, PAUSE_RUN)];
    await act(async () => root.render(<Host agentHolds={false} viewOnly compact pausedRunId={PAUSE_RUN} />));
    await advance(100);
    expect(pauseRow()).toBeNull();
    expect(server.sent).not.toContain("takeControl");
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("ends a press quietly when someone else takes the browser before it answers", async () => {
    const onContinue = vi.fn(async () => true);
    mocks.actions = pauseAfterCard();
    server.teammate = true;
    server.owner = null;
    server.answersTakeControl = false;
    await act(async () => root.render(<Host agentHolds={false} viewOnly compact pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]} onContinue={onContinue} />));
    await advance(1_000);
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(server.sent.filter((type) => type === "takeControl")).toHaveLength(1);
    // The teammate's Take control reached the browser first.
    server.owner = { kind: "human", participantId: "teammate" };
    await act(async () => { for (const socket of server.sockets) socket.pushState(); });
    await advance(CONTROL_ACTION_ANSWER_MS + 100);
    expect(pauseRow()?.textContent).toBe("This space's browser keeps you signed in for its chats until you clear it.");
    expect(pauseRow()?.querySelector('[role="alert"]')).toBeNull();
    expect(continueButtons()).toHaveLength(0);
    expect(saysOctoIsStopping()).toBe(false);
    expect(onContinue).not.toHaveBeenCalled();
    // The teammate lets go: a fresh Let Octo continue, with no notice left
    // from the press the browser never answered.
    server.owner = null;
    await act(async () => { for (const socket of server.sockets) socket.pushState(); });
    await advance(50);
    expect(continueButtons()).toHaveLength(1);
    expect(continueButtons()[0]!.textContent).toBe("Let Octo continue");
    expect(continueButtons()[0]!.disabled).toBe(false);
    expect(pauseRow()?.querySelector('[role="alert"]')).toBeNull();
  });

  it("leaves no empty row after a take-over while a teammate holds the browser", async () => {
    await octoTakesControl({ pausedRunId: PAUSE_RUN, agentPageIds: ["PAGE1"] });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-reading-takeover"]')!.click());
    await advance(50);
    // Octo stopped, and a teammate took the browser before this person did.
    server.teammate = true;
    server.owner = { kind: "human", participantId: "teammate" };
    await act(async () => {
      for (const socket of server.sockets) socket.pushState();
      root.render(<Host agentHolds={false} pausedRunId={PAUSE_RUN} agentPageIds={["PAGE1"]} />);
    });
    await advance(200);
    expect(pauseRow()).toBeNull();
    expect(saysOctoIsStopping()).toBe(false);
    // Control comes back to this person: Let Octo continue, in its row.
    server.owner = { kind: "human", participantId: "self" };
    await act(async () => { for (const socket of server.sockets) socket.pushState(); });
    await advance(200);
    expect(pauseRow()?.contains(continueButtons()[0]!)).toBe(true);
    // A take-over the person chose asked them for nothing: the toolbar does
    // not say it waits for them.
    await browserComesUp();
    expect(pauseRow()?.contains(continueButtons()[0]!)).toBe(true);
    expect(toolbarStatus()?.textContent).toBe("Ready");
  });

  // A sign-in pause in a local test: Octo outlined the fields, and the turn
  // that paused went on writing its reply for 14 s, holding the browser. The
  // row, and Let Octo continue, came only once that turn ended.
  it("shows a pause's row from the pause while its turn ends, and Let Octo continue can be pressed once Octo lets go", async () => {
    const onContinue = vi.fn(async () => true);
    const props = { compact: true, pausedRunId: PAUSE_RUN, earlierRunIds: [CARD_RUN], onContinue, agentPageIds: ["PAGE1"] };
    mocks.actions = pauseAfterCard().slice(0, 2);
    // Octo's turn opens the sign-in page.
    await octoTakesControl({ ...props, holdingRunId: PAUSE_RUN });
    expect(pauseRow()).toBeNull();
    // It pauses on the fields, and its turn still holds the browser.
    mocks.actions = pauseAfterCard();
    await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...props} />));
    await advance(100);
    expect(pauseRow()?.textContent).toContain("This space's browser keeps you signed in for its chats until you clear it.");
    expect(continueButtons()).toHaveLength(1);
    expect(pauseRow()?.contains(continueButtons()[0]!)).toBe(true);
    expect(continueButtons()[0]!.textContent).toBe("Let Octo continue");
    expect(continueButtons()[0]!.disabled).toBe(true);
    const guidance = () => pauseRow()?.querySelector('[data-testid="browser-human-input-guidance"]');
    expect(guidance()?.textContent).toContain("Wait for Octo to pause");
    expect(saysOctoIsStopping()).toBe(false);
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(onContinue).not.toHaveBeenCalled();
    // The turn ends and Octo lets go: the press continues the task.
    server.owner = { kind: "human", participantId: "self" };
    await act(async () => {
      for (const socket of server.sockets) socket.pushState();
      root.render(<Host agentHolds={false} {...props} />);
    });
    await advance(200);
    expect(continueButtons()).toHaveLength(1);
    expect(guidance()?.textContent).toBe("Fill the 2 highlighted fields on the page, then let Octo continue. Keep passwords and codes out of chat.");
    expect(guidance()?.closest(".sr-only")).toBeNull();
    expect(continueButtons()[0]!.disabled).toBe(false);
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(BROWSER_HUMAN_INPUT_CONTINUE_PROMPT);
    expect(pauseRow()).toBeNull();
  });

  // A local test, Nov 20: a Stop during a sign-in pause stopped the turn in
  // 13 ms and the chat read "Stopped / Continue", while the Browser view kept
  // "Waiting for you" over the outlined fields for at least 18 s, and Let
  // Octo continue turned on 1.5 s after the Stop: two ways on.
  it("ends the pause when a Stop ends its turn: no row, no Waiting for you, the outlines taken off, in a narrow view and a wide one", async () => {
    for (const compact of [true, false]) {
      mocks.endHumanInput.mockClear();
      const onContinue = vi.fn(async () => true);
      const props = { compact, pausedRunId: PAUSE_RUN, earlierRunIds: [CARD_RUN], onContinue, agentPageIds: ["PAGE1"] };
      mocks.actions = pauseAfterCard().slice(0, 2);
      await octoTakesControl({ ...props, holdingRunId: PAUSE_RUN });
      // It pauses on the sign-in fields, and its turn still writes its reply.
      mocks.actions = pauseAfterCard();
      await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...props} />));
      await advance(100);
      expect(pauseRow()?.textContent).toContain("This space's browser keeps you signed in");
      expect(continueButtons()).toHaveLength(1);
      expect(mocks.endHumanInput).not.toHaveBeenCalled();
      // The person presses Stop: the chat records it, while Octo still lets go.
      await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...props} stoppedRunIds={[PAUSE_RUN]} />));
      await advance(100);
      expect(pauseRow()).toBeNull();
      expect(continueButtons()).toHaveLength(0);
      expect(toolbarStatus()?.textContent ?? "Ready").not.toBe("Waiting for you");
      // The outlines are on the page: the browser takes them off, once.
      expect(mocks.endHumanInput).toHaveBeenCalledExactlyOnceWith({
        projectId, browserSessionId: "browser-session-1", preferRuntimeId: null, pageId: "PAGE1", handoffId: "handoff-1",
      });
      // Octo has let go and the person holds the browser: still no way on
      // here. Continue under the stopped turn, in the chat, is the one.
      server.owner = { kind: "human", participantId: "self" };
      await act(async () => {
        for (const socket of server.sockets) socket.pushState();
        root.render(<Host agentHolds={false} {...props} stoppedRunIds={[PAUSE_RUN]} />);
      });
      await advance(2_000);
      expect(pauseRow()).toBeNull();
      expect(continueButtons()).toHaveLength(0);
      expect(toolbarStatus()?.textContent ?? "Ready").not.toBe("Waiting for you");
      expect(document.body.textContent).not.toContain("Let Octo continue");
      expect(onContinue).not.toHaveBeenCalled();
      expect(mocks.endHumanInput).toHaveBeenCalledTimes(1);
      await act(async () => root.unmount());
      root = createRoot(container);
    }
  });

  // The Stop's record can reach the view after the pause's request has left
  // its sight: the sign-in went on to its own site, the request ran out, or
  // the view sat behind Chat, where it reads no log. The pause the row stands
  // for is over all the same, with no way on but the chat's Continue.
  it("ends a stopped pause whose sign-in had already gone on to another site", async () => {
    const onContinue = vi.fn(async () => true);
    const props = { compact: true, pausedRunId: PAUSE_RUN, earlierRunIds: [CARD_RUN], onContinue, agentPageIds: ["PAGE1"] };
    mocks.actions = pauseAfterCard().slice(0, 2);
    await octoTakesControl({ ...props, holdingRunId: PAUSE_RUN });
    mocks.actions = pauseAfterCard();
    await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...props} />));
    await advance(100);
    expect(pauseRow()).not.toBeNull();
    // The sign-in page moves to its own site while the turn still ends: the
    // request for the fields no longer matches the page.
    const elsewhere = { ...props, pageUrl: "https://login.example.com/sso" };
    await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...elsewhere} />));
    await advance(100);
    // The person presses Stop.
    await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...elsewhere} stoppedRunIds={[PAUSE_RUN]} />));
    await advance(100);
    expect(pauseRow()).toBeNull();
    expect(continueButtons()).toHaveLength(0);
    // Octo has let go and the person holds the browser: no way on here.
    server.owner = { kind: "human", participantId: "self" };
    await act(async () => {
      for (const socket of server.sockets) socket.pushState();
      root.render(<Host agentHolds={false} {...elsewhere} stoppedRunIds={[PAUSE_RUN]} />);
    });
    await advance(2_000);
    expect(pauseRow()).toBeNull();
    expect(continueButtons()).toHaveLength(0);
    expect(toolbarStatus()?.textContent ?? "Ready").not.toBe("Waiting for you");
    expect(document.body.textContent).not.toContain("Let Octo continue");
    expect(onContinue).not.toHaveBeenCalled();
    // The outlines were on the pause's own site: the page it went on to has
    // none, and is sent nothing.
    expect(mocks.endHumanInput).not.toHaveBeenCalled();
    // Back on the pause's site with the Stop recorded: its outlines come off, once.
    await act(async () => root.render(<Host agentHolds={false} {...props} stoppedRunIds={[PAUSE_RUN]} />));
    await advance(200);
    expect(pauseRow()).toBeNull();
    expect(continueButtons()).toHaveLength(0);
    expect(mocks.endHumanInput).toHaveBeenCalledExactlyOnceWith({
      projectId, browserSessionId: "browser-session-1", preferRuntimeId: null, pageId: "PAGE1", handoffId: "handoff-1",
    });
  });

  // Two pauses, each played through from the Browser view to Chat and back:
  // about 2.5 seconds on a busy machine on its own, and past vitest's
  // 5-second default in a full run there.
  it("ends a pause stopped from Chat, with the Browser view behind it, and shows no way on when the view comes back", { timeout: 30_000 }, async () => {
    for (const ranOut of [false, true]) {
      mocks.endHumanInput.mockClear();
      const onContinue = vi.fn(async () => true);
      const props = { compact: true, pausedRunId: PAUSE_RUN, earlierRunIds: [CARD_RUN], onContinue, agentPageIds: ["PAGE1"] };
      const pause = signInPause(3, PAUSE_RUN);
      const expiresAtMs = Date.now() + (ranOut ? 5_000 : 600_000);
      const log = [...pauseAfterCard().slice(0, 2), { ...pause, humanInputRequest: { ...pause.humanInputRequest!, expiresAtMs } }];
      mocks.actions = log.slice(0, 2);
      await octoTakesControl({ ...props, holdingRunId: PAUSE_RUN });
      mocks.actions = log;
      await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...props} />));
      await advance(100);
      expect(pauseRow()).not.toBeNull();
      // They go back to Chat: the Browser view stays behind it, reading no log.
      await act(async () => root.render(<Host agentHolds hidden holdingRunId={PAUSE_RUN} {...props} />));
      await advance(100);
      // Stop, pressed in Chat: the outlines come off the page then, once.
      await act(async () => root.render(<Host agentHolds hidden holdingRunId={PAUSE_RUN} {...props} stoppedRunIds={[PAUSE_RUN]} />));
      await advance(100);
      expect(mocks.endHumanInput).toHaveBeenCalledExactlyOnceWith({
        projectId, browserSessionId: "browser-session-1", preferRuntimeId: null, pageId: "PAGE1", handoffId: "handoff-1",
      });
      // Octo lets go, and the request for the fields may run out meanwhile.
      server.owner = { kind: "human", participantId: "self" };
      await act(async () => {
        for (const socket of server.sockets) socket.pushState();
        root.render(<Host agentHolds={false} hidden {...props} stoppedRunIds={[PAUSE_RUN]} />);
      });
      await advance(ranOut ? 6_000 : 200);
      expect(Date.now() > expiresAtMs).toBe(ranOut);
      // Back in the Browser view, before it has read the log again...
      mocks.actions = [];
      await act(async () => root.render(<Host agentHolds={false} {...props} stoppedRunIds={[PAUSE_RUN]} />));
      expect(pauseRow()).toBeNull();
      expect(continueButtons()).toHaveLength(0);
      await advance(1_000);
      expect(pauseRow()).toBeNull();
      expect(continueButtons()).toHaveLength(0);
      // ...and once it has.
      mocks.actions = log;
      await act(async () => root.render(<Host agentHolds={false} {...props} stoppedRunIds={[PAUSE_RUN]} />));
      await advance(2_000);
      expect(pauseRow()).toBeNull();
      expect(continueButtons()).toHaveLength(0);
      expect(toolbarStatus()?.textContent ?? "Ready").not.toBe("Waiting for you");
      expect(document.body.textContent).not.toContain("Let Octo continue");
      expect(onContinue).not.toHaveBeenCalled();
      expect(mocks.endHumanInput).toHaveBeenCalledTimes(1);
      await act(async () => root.unmount());
      root = createRoot(container);
    }
  });

  it("keeps the pause when another turn of the chat was stopped, or its own was only taken over", async () => {
    const onContinue = vi.fn(async () => true);
    mocks.actions = pauseAfterCard();
    // The card's turn was stopped earlier; the pause's own turn was not.
    await act(async () => root.render(<Host agentHolds={false} pausedRunId={PAUSE_RUN} earlierRunIds={[CARD_RUN]}
      stoppedRunIds={[CARD_RUN, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"]} onContinue={onContinue} />));
    await advance(1_000);
    await browserComesUp();
    expect(pauseRow()?.textContent).toContain("This space's browser keeps you signed in");
    expect(toolbarStatus()?.textContent).toBe("Waiting for you");
    expect(continueButtons()).toHaveLength(1);
    expect(continueButtons()[0]!.disabled).toBe(false);
    expect(mocks.endHumanInput).not.toHaveBeenCalled();
    await act(async () => continueButtons()[0]!.click());
    await advance(50);
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(BROWSER_HUMAN_INPUT_CONTINUE_PROMPT);
  });

  it("shows the row wide too while the turn that paused ends, and none while a newer turn of the chat drives", async () => {
    const props = { pausedRunId: PAUSE_RUN, earlierRunIds: [CARD_RUN], onContinue: vi.fn(async () => true), agentPageIds: ["PAGE1"] };
    mocks.actions = pauseAfterCard().slice(0, 2);
    await octoTakesControl({ ...props, holdingRunId: PAUSE_RUN });
    mocks.actions = pauseAfterCard();
    await act(async () => root.render(<Host agentHolds holdingRunId={PAUSE_RUN} {...props} />));
    await advance(100);
    // One Let Octo continue, in the row, not yet to press; no other words for it in the toolbar.
    expect(continueButtons()).toHaveLength(1);
    expect(pauseRow()?.contains(continueButtons()[0]!)).toBe(true);
    expect(continueButtons()[0]!.disabled).toBe(true);
    expect(saysOctoIsStopping()).toBe(false);
    // They wrote to Octo instead: its newer turn holds the browser, and is not paused.
    await act(async () => root.render(<Host agentHolds holdingRunId="eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" {...props} />));
    await advance(100);
    expect(pauseRow()).toBeNull();
    expect(continueButtons()).toHaveLength(0);
  });
});
