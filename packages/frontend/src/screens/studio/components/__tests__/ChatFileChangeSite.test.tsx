// @vitest-environment jsdom

import { act, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatMessageFileChange } from "../../types";
import { ChatFileChangeList } from "../ChatFileChangeList";
import {
  CHAT_HISTORY_SETTLE_MS, CHAT_HISTORY_WAIT_MS, ChatSiteContext, ChatSiteSettledProvider, ChatSiteSoFarContext, chatHistoryIn,
  conversationSite, useKnownChatSite, type ChatSite,
} from "../chatSiteContext";
import { ChatLaterChangesContext, conversationLaterChanges } from "../chatLaterChanges";

// Every file reads as 100 added lines. Nothing here may hit the network.
const fetchDiff = vi.hoisted(() =>
  vi.fn(async () => ({
    supported: true,
    diff: ["@@ -0,0 +1,100 @@", ...Array.from({ length: 100 }, (_, index) => `+line ${index}`)].join("\n"),
  })),
);

vi.mock("../../../../sdk/instafy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../sdk/instafy")>();
  return {
    ...actual,
    controllerClient: {
      ...actual.controllerClient,
      workspace: {
        ...actual.controllerClient.workspace,
        files: { ...actual.controllerClient.workspace.files, read: vi.fn() },
        git: { ...actual.controllerClient.workspace.git, fetchDiff, revertPaths: vi.fn() },
      },
    },
  };
});

vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({ effectiveRuntimeId: "runtime-1", runtimeReady: true }),
}));

vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({
    openConversationTab: vi.fn(),
    openPanelTab: vi.fn(),
    requestUrlPush: vi.fn(),
    openGitDiffTab: vi.fn(),
  }),
}));

vi.mock("../../../../status/useStatus", () => ({
  useStatus: () => ({ showStatus: vi.fn() }),
}));

const created = (path: string): ChatMessageFileChange => ({ path, changeType: "created" }) as ChatMessageFileChange;
const changed = (path: string): ChatMessageFileChange => ({ path, changeType: "changed" }) as ChatMessageFileChange;

describe("the files a site turn created", () => {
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

  async function show(files: ChatMessageFileChange[], madeSite: boolean) {
    await act(async () => {
      root.render(<ChatFileChangeList files={files} projectId="project-1" madeSite={madeSite} />);
    });
    // The per-file stats load one after another.
    for (let index = 0; index < files.length + 2; index += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-toggle-files"]');
  const chips = () => container.querySelectorAll('[data-testid="chat-file-change-file-chip"]');

  // A local test: a map turn read "Created 35 files +16418" under its reply.
  it("reads Created the site, with no line count, and keeps the files one press away", async () => {
    await show(["map/index.html", "map/map.config.json", "map/engine.js", "map/style.css", "map/data.json"].map(created), true);
    expect(toggle()?.textContent).toBe("Created the site");
    expect(container.textContent).not.toMatch(/\+\d/u);
    expect(chips()).toHaveLength(0);
    await act(async () => toggle()?.click());
    expect(chips()).toHaveLength(5);
  });

  it("puts a one-file site behind the same chip", async () => {
    await show([created("hello-page/index.html")], true);
    expect(toggle()?.textContent).toBe("Created the site");
    expect(container.textContent).not.toContain("index.html");
  });

  it("keeps the file count where the chat has no site", async () => {
    await show(["a.md", "b.md", "c.md", "d.md", "e.md"].map(created), false);
    expect(toggle()?.textContent).toContain("Created 5 files");
  });

  // A local test, Nov 7: a chat with no card of its own changed a page's data
  // and read "data.json +23 −61" under its reply, which names a file, not the
  // page. Nov 9: such a chat's rows read "Changed framework-laptops-compare",
  // the folder's name, which is no word of the person's.
  it("reads as a page where the chat has no site, never by its folder or a file in it", async () => {
    await show([changed("sites/framework-laptops/data.json")], false);
    expect(toggle()?.textContent).toBe("Changed a page");
    expect(container.textContent).not.toMatch(/framework-laptops|data\.json|[+−-]\d/u);
    expect(chips()).toHaveLength(0);
    // Its files stay one press away.
    await act(async () => toggle()?.click());
    expect(chips()).toHaveLength(1);
    expect(chips()[0]?.textContent).toContain("data.json");
    await show([changed("sites/lello-visit/app.js"), created("sites/lello-visit/notes/hours.md")], false);
    expect(toggle()?.textContent).toBe("Changed a page");
    // Files of two pages, or outside any page, keep their names and count.
    await show([changed("sites/a/data.json"), changed("sites/b/data.json")], false);
    expect(toggle()?.textContent).toContain("Edited 2 files");
    await show([changed("notes.md")], false);
    expect(toggle()).toBeNull();
    expect(chips()[0]?.textContent).toContain("notes.md");
  });

  // A local test: the map's hand-back read "sights.geojson +5 −2 ·
  // map.config.json +22 −4" under its reply.
  it("reads Changed the site for a site's files that were there, with no names or line counts", async () => {
    await show([created("site/index.html"), changed("site/style.css")], true);
    expect(toggle()?.textContent).toBe("Changed the site");
    await show([changed("lisbon/sights.geojson"), changed("lisbon/map.config.json")], true);
    expect(toggle()?.textContent).toBe("Changed the site");
    expect(container.textContent).not.toMatch(/sights|map\.config|[+−-]\d/u);
    expect(chips()).toHaveLength(0);
  });

  // A local test: the map turn opened no card of its own (a later turn did),
  // and read "lisbon-3-days +2724" under its reply.
  it("reads as the site in a chat that has a site, whichever turn opened its card", async () => {
    await act(async () => {
      root.render(
        <ChatSiteContext.Provider value={{ firstChangeAt: 1_000, pageTitles: new Map() }}>
          <ChatFileChangeList files={[created("lisbon-3-days")]} projectId="project-1" messageTimestamp={1_000} />
        </ChatSiteContext.Provider>,
      );
    });
    expect(toggle()?.textContent).toBe("Created the site");
    expect(container.textContent).not.toMatch(/lisbon|\+\d/u);
  });

  // In the map's chat, a later turn that only added files (a page, a list)
  // read "Created the site", as the turn that made it did.
  it("reads Changed the site for a later turn whose files are all new", async () => {
    await act(async () => {
      root.render(
        <ChatSiteContext.Provider value={{ firstChangeAt: 1_000, pageTitles: new Map() }}>
          <ChatFileChangeList files={[created("lisbon-3-days/packing.html")]} projectId="project-1" messageTimestamp={5_000} />
        </ChatSiteContext.Provider>,
      );
    });
    expect(toggle()?.textContent).toBe("Changed the site");
    // A turn that opened the card made its site, whenever it came.
    await act(async () => {
      root.render(
        <ChatSiteContext.Provider value={{ firstChangeAt: 1_000, pageTitles: new Map() }}>
          <ChatFileChangeList files={[created("hello/index.html")]} projectId="project-1" messageTimestamp={5_000} madeSite />
        </ChatSiteContext.Provider>,
      );
    });
    expect(toggle()?.textContent).toBe("Created the site");
  });

  // A local test, Nov 8: "Changed framework-13-vs-16" named a page by its
  // folder, and a map's row read "Changed seville-3-days" for 0.2 s on a
  // switch to its chat, then "Created the site".
  it("names every page by the title its card in this chat gives it, else as a page, never by its folder", async () => {
    const seville: ChatSite = { firstChangeAt: 1_000, pageTitles: new Map([["seville-3-days", "Three days in Seville"]]) };
    const show = async (site: ChatSite | null, files: ChatMessageFileChange[], messageTimestamp: number) => {
      await act(async () => {
        root.render(
          <ChatSiteContext.Provider value={site}>
            <ChatFileChangeList files={files} projectId="project-1" messageTimestamp={messageTimestamp} />
          </ChatSiteContext.Provider>,
        );
      });
    };
    await show(seville, ["sites/seville-3-days/index.html", "sites/seville-3-days/map.config.json"].map(created), 1_000);
    expect(toggle()?.textContent).toBe("Created Three days in Seville");
    await show(seville, [changed("sites/seville-3-days/map.config.json")], 5_000);
    expect(toggle()?.textContent).toBe("Changed Three days in Seville");
    // A page this chat holds no card of reads as a page, in a chat with a site or none.
    await show(seville, [changed("sites/framework-laptops/data.json")], 5_000);
    expect(toggle()?.textContent).toBe("Changed a page");
    await show(null, [changed("sites/framework-laptops/data.json")], 5_000);
    expect(toggle()?.textContent).toBe("Changed a page");
    // A turn that touches a page and a separate file must account for both.
    await show(seville, [changed("sites/seville-3-days/map.config.json"), changed("README.md")], 5_000);
    expect(toggle()?.textContent).toContain("Edited 2 files");
    expect(chips()).toHaveLength(2);
  });

  it("keeps notes and models visible by filename when the chat or this turn has a preview", async () => {
    const site = { firstChangeAt: 1_000, pageTitles: new Map([["waterfront", "River walk"]]) };
    const render = async (file: ChatMessageFileChange, madeSite: boolean) => {
      await act(async () => root.render(
        <ChatSiteContext.Provider value={site}>
          <ChatFileChangeList files={[file]} projectId="project-1" messageTimestamp={5_000} madeSite={madeSite} />
        </ChatSiteContext.Provider>,
      ));
      expect(toggle()).toBeNull();
      expect(chips()[0]?.textContent).toContain(file.path.split("/").pop());
    };
    await render(changed("walk.md"), false);
    await render(changed("exports/report.html"), false);
    await render(created("models/marker-violet-tall.glb"), false);
    await render(changed("models/marker-violet-tall.glb"), true);
  });

  it("keeps file names and counts for mixed changes even when this turn opened the preview", async () => {
    await show([created("site/index.html"), changed("README.md")], true);
    expect(toggle()?.textContent).toContain("Edited 2 files");
    expect(chips()[0]?.textContent).toContain("index.html");
    expect(chips()[1]?.textContent).toContain("README.md");
    await show([changed("sites/a/index.html"), changed("sites/b/index.html")], true);
    expect(toggle()?.textContent).toContain("Edited 2 files");
  });

  it("waits for the chat's history rather than name its page one way, then another", async () => {
    const files = [changed("sites/seville-3-days/map.config.json")];
    const seen: string[] = [];
    const render = async (site: ChatSite | null | undefined) => {
      await act(async () => {
        root.render(
          <ChatSiteContext.Provider value={site}>
            <ChatFileChangeList files={files} projectId="project-1" messageTimestamp={5_000} />
          </ChatSiteContext.Provider>,
        );
      });
      seen.push(container.textContent ?? "");
    };
    // The history is still coming in: the card that names the page may yet arrive.
    await render(undefined);
    await render({ firstChangeAt: 1_000, pageTitles: new Map([["seville-3-days", "Three days in Seville"]]) });
    // The page's row keeps its place meanwhile, without words.
    expect(seen[0]).toMatch(/^Loading…/u);
    expect(seen[0]).not.toMatch(/Changed|Created|a page/u);
    expect(seen.some((text) => text.includes("seville-3-days"))).toBe(false);
    expect(toggle()?.textContent).toBe("Changed Three days in Seville");
  });

  // A local test, Nov 8: on a switch back to a map's chat, its newest page of
  // history held the map turn's files and the note's, and not the map's card
  // (58th from newest): the rows read "Changed seville-3-days" until Studio
  // loaded the next page by itself to fill the window, 0.2 s later.
  it("waits while an older page of the chat comes by itself, then names the page by its card", async () => {
    const card: ChatMessage = { id: "card", role: "assistant", content: "", timestamp: 900, messageType: "action_request",
      metadata: { jobId: "map-job", messageType: "action_request",
        details: { title: "Three days in Seville", preview: { previewId: "11111111-1111-4111-8111-111111111111", port: 4173 } } } };
    const mapFiles = ["sites/seville-3-days/index.html", "sites/seville-3-days/map.config.json"].map(created);
    const noteFiles = [changed("sites/seville-3-days/map.config.json")];
    const newestPage: ChatMessage[] = [
      { id: "map-files", role: "assistant", content: "", timestamp: 1_000, metadata: { jobId: "map-job" }, files: mapFiles },
      { id: "note-files", role: "assistant", content: "", timestamp: 5_000, metadata: { jobId: "note-job" }, files: noteFiles },
    ];
    function Chat({ messages, history }: { messages: ChatMessage[]; history: Parameters<typeof chatHistoryIn>[0] }) {
      const site = useKnownChatSite(conversationSite(messages), chatHistoryIn(history), "chat-1");
      return (
        <ChatSiteContext.Provider value={site}>
          <ChatFileChangeList files={mapFiles} projectId="project-1" messageTimestamp={1_000} />
          <ChatFileChangeList files={noteFiles} projectId="project-1" messageTimestamp={5_000} />
        </ChatSiteContext.Provider>
      );
    }
    const labels = () => [...container.querySelectorAll('[data-testid="chat-file-change-toggle-files"]')].map((chip) => chip.textContent);
    const seen: string[] = [];
    const render = async (messages: ChatMessage[], history: Parameters<typeof chatHistoryIn>[0]) => {
      await act(async () => root.render(<Chat messages={messages} history={history} />));
      seen.push(container.textContent ?? "");
    };
    await render([], { newestPage: false, olderPageOnItsWay: false });
    await render(newestPage, { newestPage: true, olderPageOnItsWay: true });
    expect(seen.map((text) => /Changed|Created|a page/u.test(text))).toEqual([false, false]);
    await render([card, ...newestPage], { newestPage: true, olderPageOnItsWay: false });
    expect(labels()).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
    expect(seen.some((text) => text.includes("seville-3-days"))).toBe(false);

    // In a window the newest page fills, no older page comes by itself: the
    // rows show at once, as a page until the person scrolls up to its card,
    // never by its folder.
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(newestPage, { newestPage: true, olderPageOnItsWay: false });
    expect(labels()).toEqual(["Changed a page", "Changed a page"]);
    expect(container.textContent).not.toContain("seville-3-days");
  });

  // A local test, Nov 9: after a reload, the chat's first frame drew both of
  // a map's rows before its card ("Changed seville-three-days" twice), and
  // the next, 0.12 s later, named the page by its card. No frame names a
  // page by its folder.
  it("names a page by its folder in no frame, also before its card is drawn", async () => {
    const mapFiles = ["sites/seville-three-days/index.html", "sites/seville-three-days/map.config.json"].map(created);
    const noteFiles = [changed("sites/seville-three-days/map.config.json")];
    const seen: string[] = [];
    const render = async (site: ChatSite | null) => {
      await act(async () => root.render(
        <ChatSiteContext.Provider value={site}>
          <ChatFileChangeList files={mapFiles} projectId="project-1" messageTimestamp={1_000} />
          <ChatFileChangeList files={noteFiles} projectId="project-1" messageTimestamp={5_000} />
        </ChatSiteContext.Provider>,
      ));
      seen.push(container.textContent ?? "");
    };
    await render(null);
    await render({ firstChangeAt: 1_000, pageTitles: new Map([["seville-three-days", "Three days in Seville"]]) });
    expect(seen.filter((text) => text.includes("seville-three-days"))).toEqual([]);
    const labels = [...container.querySelectorAll('[data-testid="chat-file-change-toggle-files"]')].map((chip) => chip.textContent);
    expect(labels).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
  });

  it("folds files shown before the chat had a site behind the site's line once it has one", async () => {
    const files = ["map/index.html", "map/data.json"].map(created);
    const render = async (hasSite: boolean) => {
      await act(async () => {
        root.render(
          <ChatSiteContext.Provider value={hasSite ? { firstChangeAt: 1_000, pageTitles: new Map() } : null}>
            <ChatFileChangeList files={files} projectId="project-1" messageTimestamp={1_000} />
          </ChatSiteContext.Provider>,
        );
      });
    };
    await render(false);
    expect(chips()).toHaveLength(2);
    await render(true);
    expect(toggle()?.textContent).toBe("Created the site");
    expect(chips()).toHaveLength(0);
  });
});

// A local test, Nov 9: on a fresh load of a chat its three page rows read
// "Changed a page" for 0.61 s, then by their page's title, one of them
// "Created". The newest page of history read as all of it until Studio had
// drawn it, measured the window and asked for the older page with the card.
describe("a page's row until its words are known", () => {
  let container: HTMLDivElement;
  let root: Root;
  /** What the rows read at each draw. */
  let seen: string[] = [];

  const card: ChatMessage = { id: "card", role: "assistant", content: "", timestamp: 900, messageType: "action_request",
    metadata: { jobId: "map-job", messageType: "action_request",
      details: { title: "Three days in Seville", preview: { previewId: "11111111-1111-4111-8111-111111111111", port: 4173 } } } };
  const newestPage: ChatMessage[] = [
    { id: "map-files", role: "assistant", content: "", timestamp: 1_000, metadata: { jobId: "map-job" },
      files: ["sites/seville-3-days/index.html", "sites/seville-3-days/map.config.json"].map(created) },
    { id: "note-files", role: "assistant", content: "", timestamp: 5_000, metadata: { jobId: "note-job" },
      files: [changed("sites/seville-3-days/map.config.json")] },
  ];
  const olderWithoutCard: ChatMessage = { id: "hello", role: "user", content: "Hello", timestamp: 100 };

  const rows = () => [...container.querySelectorAll('[data-testid="chat-file-change-toggle-files"]')];
  const labels = () => rows().map((row) => row.textContent);
  const wordless = () => rows().map((row) => row.getAttribute("aria-busy") === "true");

  /** What each row read at each draw. */
  let seenLabels: (string | null)[][] = [];
  const record = () => { seen.push(container.textContent ?? ""); seenLabels.push(labels()); };

  function Probe() {
    useLayoutEffect(record);
    return null;
  }

  /**
   * The chat as Studio draws it: the window is measured only once the newest
   * page is drawn, so an older page is on its way one draw after the history
   * first reads as in.
   */
  function Chat({ messages, newestPageIn, fillsWindow }: { messages: ChatMessage[]; newestPageIn: boolean; fillsWindow: boolean }) {
    const [olderPageOnItsWay, setOlderPageOnItsWay] = useState(false);
    useLayoutEffect(() => { setOlderPageOnItsWay(newestPageIn && !fillsWindow); }, [newestPageIn, fillsWindow]);
    const ready = chatHistoryIn({ newestPage: newestPageIn, olderPageOnItsWay });
    const siteSoFar = conversationSite(messages);
    const site = useKnownChatSite(siteSoFar, ready, "chat-1");
    return (
      <ChatSiteContext.Provider value={site}>
        <ChatSiteSoFarContext.Provider value={siteSoFar}>
          <ChatSiteSettledProvider historyReady={ready} chatKey="chat-1">
            <ChatLaterChangesContext.Provider value={conversationLaterChanges(messages)}>
              {messages.map((message) => message.files
                ? <ChatFileChangeList key={message.id} files={message.files} projectId="project-1" messageTimestamp={message.timestamp}
                  messageId={message.id}
                  // As Studio's row for a turn does: the turn's own card is in.
                  madeSite={messages.some((other) => other.messageType === "action_request" && other.metadata?.jobId === message.metadata?.jobId)} />
                : null)}
            </ChatLaterChangesContext.Provider>
          </ChatSiteSettledProvider>
        </ChatSiteSoFarContext.Provider>
        <Probe />
      </ChatSiteContext.Provider>
    );
  }

  const draw = async (messages: ChatMessage[], history: { newestPageIn: boolean; fillsWindow: boolean }) => {
    await act(async () => root.render(<Chat messages={messages} {...history} />));
    record();
  };
  const wait = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    record();
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    seen = [];
    seenLabels = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("shows no words on a fresh load until its page's card is in, then its title, in the same place", async () => {
    await draw([], { newestPageIn: false, fillsWindow: false });
    await draw(newestPage, { newestPageIn: true, fillsWindow: false });
    // Two quiet rows, named for a screen reader.
    expect(labels()).toEqual(["Loading…", "Loading…"]);
    expect(wordless()).toEqual([true, true]);
    const [first] = rows();
    await wait(610);
    expect(wordless()).toEqual([true, true]);
    await draw([card, ...newestPage], { newestPageIn: true, fillsWindow: true });
    expect(labels()).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
    expect(wordless()).toEqual([false, false]);
    // The words arrive in the row that waited: nothing is drawn anew around it.
    expect(rows()[0]).toBe(first);
    // No draw called the page "a page".
    expect(seen.filter((text) => text.includes("a page"))).toEqual([]);
    expect(seen.filter((text) => text.includes("seville-3-days"))).toEqual([]);
  });

  it("ends in a page for a page no card in the chat names, once the chat's history has settled", async () => {
    await draw([], { newestPageIn: false, fillsWindow: false });
    await draw(newestPage, { newestPageIn: true, fillsWindow: false });
    await wait(610);
    // The older page has no card for it: the page is another chat's, or gone.
    await draw([olderWithoutCard, ...newestPage], { newestPageIn: true, fillsWindow: true });
    await wait(CHAT_HISTORY_SETTLE_MS - 1);
    expect(wordless()).toEqual([true, true]);
    await wait(1);
    expect(labels()).toEqual(["Changed a page", "Changed a page"]);
    expect(wordless()).toEqual([false, false]);
  });

  it("ends in a page when the chat's history never comes", async () => {
    await draw(newestPage, { newestPageIn: false, fillsWindow: false });
    expect(wordless()).toEqual([true, true]);
    await wait(CHAT_HISTORY_WAIT_MS + 1);
    expect(labels()).toEqual(["Changed a page", "Changed a page"]);
    expect(wordless()).toEqual([false, false]);
  });

  it("shows a page its card names at once, with no wait", async () => {
    await draw([card, ...newestPage], { newestPageIn: true, fillsWindow: true });
    expect(labels()).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
    expect(seen.filter((text) => text.includes("Loading"))).toEqual([]);
  });

  // The newest page of history holds a turn that made every one of its
  // files, and a later turn's card names their page: the first reads as the
  // chat's first change only until the older page brings an earlier one.
  const laterCard: ChatMessage = { ...card, id: "later-card", timestamp: 4_900, metadata: { ...card.metadata, jobId: "note-job" } };
  const newestWithLaterCard: ChatMessage[] = [
    { id: "list-files", role: "assistant", content: "", timestamp: 1_000, metadata: { jobId: "list-job" },
      files: [created("sites/seville-3-days/list.json")] },
    laterCard,
    newestPage[1]!,
  ];
  const olderChange: ChatMessage = { id: "first-files", role: "assistant", content: "", timestamp: 500, metadata: { jobId: "first-job" },
    files: [created("sites/seville-3-days/index.html")] };

  it("never says Created of a page and then Changed, when an older page of history holds an earlier change", async () => {
    await draw([], { newestPageIn: false, fillsWindow: false });
    await draw(newestWithLaterCard, { newestPageIn: true, fillsWindow: false });
    // Its page has a name, but whether the turn made it is not known yet;
    // "Changed" cannot turn into "Created", so that row shows at once.
    expect(labels()).toEqual(["Loading…", "Changed Three days in Seville"]);
    await wait(300);
    await draw([olderChange, ...newestWithLaterCard], { newestPageIn: true, fillsWindow: true });
    await wait(CHAT_HISTORY_SETTLE_MS);
    expect(labels()).toEqual(["Created Three days in Seville", "Changed Three days in Seville", "Changed Three days in Seville"]);
    // The row that waited, the last but one, read "Created" at no draw.
    expect(seenLabels.filter((drawn) => drawn.at(-2)?.startsWith("Created"))).toEqual([]);
  });

  it("says Created of the chat's first change once its history has settled with none before it", async () => {
    await draw(newestWithLaterCard, { newestPageIn: true, fillsWindow: true });
    expect(labels()).toEqual(["Loading…", "Changed Three days in Seville"]);
    await wait(CHAT_HISTORY_SETTLE_MS);
    expect(labels()).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
  });

  /** The words a waiting row is as wide as, which no one sees or hears; null for a row that does not wait. */
  const widthWords = () => rows().map((row) =>
    row.querySelector('[data-testid="chat-file-change-pending-words"]')?.getAttribute("data-words") ?? null);

  it("waits as wide as the words it will most likely show, so nothing beside it moves when they come", async () => {
    await draw(newestWithLaterCard, { newestPageIn: true, fillsWindow: true });
    expect(widthWords()).toEqual(["Created Three days in Seville", null]);
    // Its words are for no one until they are known: the row still reads as loading.
    expect(labels()[0]).toBe("Loading…");
    const placeholder = rows()[0]!.querySelector('[data-testid="chat-file-change-pending-words"]');
    expect(placeholder?.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder?.className).toContain("before:invisible");
    await wait(CHAT_HISTORY_SETTLE_MS);
    expect(labels()).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
    expect(widthWords()).toEqual([null, null]);
  });

  it("takes those words from the cards in so far, while the rest of the chat's history comes", async () => {
    await draw([card, ...newestPage], { newestPageIn: false, fillsWindow: false });
    expect(labels()).toEqual(["Loading…", "Loading…"]);
    expect(widthWords()).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
    await draw([card, ...newestPage], { newestPageIn: true, fillsWindow: true });
    expect(labels()).toEqual(["Created Three days in Seville", "Changed Three days in Seville"]);
  });

  it("keeps its plain pulse while no card in so far names its page, never sized by a page or its folder", async () => {
    await draw(newestPage, { newestPageIn: true, fillsWindow: false });
    expect(labels()).toEqual(["Loading…", "Loading…"]);
    expect(widthWords()).toEqual([null, null]);
    expect(container.innerHTML).not.toContain("a page");
    expect(container.innerHTML).not.toContain("seville-3-days\"");
  });

  it("shows a row whose change was undone at once, beside the rows that wait", async () => {
    const undoLine: ChatMessage = {
      id: "undo-line", role: "assistant", content: "The person undid the change from “Add a note.”", timestamp: 6_000,
      metadata: { source: "controller", kind: "change_undone", presentation: { hidden: true },
        undoneMessageId: "note-files", undoneRunId: "run-note", undonePaths: ["sites/seville-3-days/map.config.json"] },
    };
    await draw([...newestPage, undoLine], { newestPageIn: false, fillsWindow: false });
    // The page's row waits for its words; the undone one needs none of the chat's cards.
    expect(labels()).toEqual(["Loading…", "Undone"]);
    await draw([card, ...newestPage, undoLine], { newestPageIn: true, fillsWindow: true });
    expect(labels()).toEqual(["Created Three days in Seville", "Undone"]);
  });
});

describe("the chat's site for its rows", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ChatSite | null | undefined = undefined;
  const site: ChatSite = { firstChangeAt: 1, pageTitles: new Map() };

  function Rows({ ready, chatKey }: { ready: boolean; chatKey: string }) {
    latest = useKnownChatSite(site, ready, chatKey);
    return null;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("is unknown until the chat's history is in, and known after a while if it never comes", async () => {
    await act(async () => root.render(<Rows ready={false} chatKey="chat-a" />));
    expect(latest).toBeUndefined();
    await act(async () => root.render(<Rows ready chatKey="chat-a" />));
    expect(latest).toBe(site);
    // Another chat waits for its own history, at most a few seconds.
    await act(async () => root.render(<Rows ready={false} chatKey="chat-b" />));
    expect(latest).toBeUndefined();
    await act(async () => { vi.advanceTimersByTime(CHAT_HISTORY_WAIT_MS - 1); });
    expect(latest).toBeUndefined();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(latest).toBe(site);
    // Waiting for one chat never stands for another.
    await act(async () => root.render(<Rows ready={false} chatKey="chat-c" />));
    expect(latest).toBeUndefined();
  });

  it("never hides a chat's rows again once they have shown", async () => {
    await act(async () => root.render(<Rows ready chatKey="chat-a" />));
    expect(latest).toBe(site);
    // The window grew taller, and an older page comes by itself to fill it.
    await act(async () => root.render(<Rows ready={false} chatKey="chat-a" />));
    expect(latest).toBe(site);
  });
});

describe("the chat's site", () => {
  const card = { id: "card", role: "assistant" as const, content: "", timestamp: 3_000, messageType: "action_request",
    metadata: { jobId: "open-job", messageType: "action_request",
      details: { title: "Lisbon in 3 days", preview: { previewId: "11111111-1111-4111-8111-111111111111", port: 4173 } } } };
  const files = (id: string, jobId: string, timestamp: number) => ({ id, role: "assistant" as const, content: "",
    timestamp, metadata: { jobId }, files: [created(`map/${id}.json`)] });

  it("names each page by the card of the turn whose files are that page's", () => {
    const pageCard = (id: string, jobId: string, title: string, timestamp: number) => ({ ...card, id, timestamp,
      metadata: { ...card.metadata, jobId, details: { ...card.metadata.details, title } } });
    const pageFiles = (id: string, jobId: string, paths: string[], timestamp: number) => ({ id, role: "assistant" as const,
      content: "", timestamp, metadata: { jobId }, files: paths.map(created) });
    const site = conversationSite([
      pageFiles("made", "make-job", ["sites/seville-3-days/index.html", "sites/seville-3-days/map.config.json"], 1_000),
      pageCard("card-1", "make-job", "Three days in Seville", 1_100),
      pageFiles("note", "note-job", ["sites/seville-3-days/map.config.json"], 2_000),
      // A turn whose files are two pages' names neither.
      pageFiles("both", "both-job", ["sites/a/data.json", "sites/b/data.json"], 3_000),
      pageCard("card-2", "both-job", "Two pages", 3_100),
    ]);
    expect([...site!.pageTitles]).toEqual([["seville-3-days", "Three days in Seville"]]);
    // The chat's one card names its one page, whichever turn opened it.
    const later = conversationSite([
      pageFiles("notes", "notes-job", ["walk.md"], 500),
      pageFiles("made", "make-job", ["sites/lisbon/index.html"], 1_000),
      pageCard("card-1", "open-job", "Lisbon in 3 days", 2_000),
      pageFiles("model", "model-job", ["marker.glb"], 3_000),
    ]);
    expect([...later!.pageTitles]).toEqual([["lisbon", "Lisbon in 3 days"]]);
    expect(later!.firstChangeAt).toBe(1_000);
    // Two different pages still make the association ambiguous, even if a single turn touched both.
    const mixed = conversationSite([
      pageFiles("made", "make-job", ["sites/lisbon/index.html"], 1_000),
      pageCard("card-1", "open-job", "Lisbon in 3 days", 2_000),
      pageFiles("both", "both-job", ["sites/lisbon/app.js", "sites/porto/data.json"], 3_000),
    ]);
    expect([...mixed!.pageTitles]).toEqual([]);
  });

  it("has none without a site's card, and dates its first change by that turn's newest files", () => {
    expect(conversationSite([files("a", "map-job", 1_000)])).toBeNull();
    // The map turn saved twice; its row shows the newer files, as the chat's first change.
    expect(conversationSite([files("a", "map-job", 1_000), files("b", "map-job", 2_000), card, files("c", "later-job", 4_000)]))
      .toEqual({ firstChangeAt: 2_000, pageTitles: new Map() });
    expect(conversationSite([card])).toEqual({ firstChangeAt: null, pageTitles: new Map() });
  });
});
