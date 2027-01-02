// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CONVERSATION_SURFACES, chooseConversationArtifact, chooseConversationVersion, closeConversationBrowser, closeConversationFile,
  closeConversationPreview, conversationFileLabel, conversationResourceId, openConversationFile,
  openConversationPreview, readConversationSurfaces, selectConversationView, useConversationSurfacesOwner, visibleSitePreviewId,
} from "../conversationSurfaces";


const version = { revision: "cd".repeat(20), blobOid: "ab".repeat(20), mapConfigPath: "sites/docs/map.config.json" };

describe("conversation surface ownership", () => {
  beforeEach(() => { sessionStorage.clear(); });
  afterEach(() => { sessionStorage.clear(); });

  it("keeps resource selection when focusing Chat and deduplicates file references", () => {
    const file = { id: "file:notes.md", path: "notes.md", line: 4 };
    const open = openConversationFile(DEFAULT_CONVERSATION_SURFACES, file);
    const chat = selectConversationView(open, "chat");
    expect(chat.resourceId).toBe(file.id);
    expect(openConversationFile(chat, { ...file, line: 9 }).files).toEqual([{ ...file, line: 9 }]);
  });

  it("makes a new list of recent views with each choice, and keeps it when a view closes", () => {
    const file = { id: "file:notes.md", path: "notes.md" };
    const preview = { previewId: "11111111-1111-4111-8111-111111111111", title: "Docs" };
    const onFile = openConversationFile(DEFAULT_CONVERSATION_SURFACES, file);
    // The file is in front already, and somebody opens another line of it.
    const again = openConversationFile(onFile, { ...file, line: 9 });
    expect(again.recentViews).toEqual(onFile.recentViews);
    expect(again.recentViews).not.toBe(onFile.recentViews);
    const onSite = openConversationPreview(again, preview);
    expect(openConversationPreview(onSite, preview).recentViews).not.toBe(onSite.recentViews);
    const chat = selectConversationView(onSite, "chat");
    expect(chat.recentViews).toEqual(["chat", `preview:${preview.previewId}`, file.id]);
    expect(closeConversationFile(chat, file.id, false).recentViews).toBe(chat.recentViews);
    expect(closeConversationPreview(onSite, `preview:${preview.previewId}`, false).recentViews).toBe(onSite.recentViews);
  });

  it("keeps open-file order and selects an adjacent file when closing", () => {
    const files = ["a.md", "b.md", "c.md"].map(path => ({ id: `file:${path}`, path }));
    let state = files.reduce(openConversationFile, DEFAULT_CONVERSATION_SURFACES);
    state = openConversationFile(state, { ...files[1], line: 12 });
    expect(state.files.map(file => file.id)).toEqual(files.map(file => file.id));
    const closed = closeConversationFile(state, files[1].id, true);
    expect(closed.resourceId).toBe(files[2].id);
    expect(closeConversationFile(closed, files[2].id, true).resourceId).toBe(files[0].id);
    const last = openConversationFile(DEFAULT_CONVERSATION_SURFACES, files[0]);
    expect(closeConversationFile(last, files[0].id, true).activeId).toBe("browser");
    expect(closeConversationFile(last, files[0].id, false).activeId).toBe("chat");
    expect(closeConversationFile(selectConversationView(state, "chat"), files[0].id, true).activeId).toBe("chat");
  });

  it("releases a manual pick only when its own view closes, even from Chat", () => {
    const file = { id: "file:walk.md", path: "walk.md" };
    const preview = { previewId: "11111111-1111-4111-8111-111111111111", title: "Walk" };
    const map = `preview:${preview.previewId}`;
    const all = selectConversationView(openConversationPreview(
      openConversationFile(DEFAULT_CONVERSATION_SURFACES, file), preview), "chat");
    const pickedFile = chooseConversationArtifact(all, file.id);
    const pickedMap = chooseConversationArtifact(all, map);
    const pickedBrowser = chooseConversationArtifact(all, "browser");
    expect(closeConversationPreview(pickedFile, map, false)).toMatchObject({ artifactId: file.id, artifactPicked: true });
    expect(closeConversationFile(pickedMap, file.id, false)).toMatchObject({ artifactId: map, artifactPicked: true });
    expect(closeConversationBrowser(pickedFile)).toBe(pickedFile);
    for (const closed of [
      closeConversationFile(closeConversationPreview(pickedFile, map, false), file.id, false),
      closeConversationPreview(pickedMap, map, false),
      closeConversationBrowser(pickedBrowser),
    ]) {
      expect(closed.activeId).toBe("chat");
      expect(closed.artifactId).toBeUndefined();
      expect(closed.artifactPicked).toBe(false);
    }
    expect(closeConversationFile(chooseConversationArtifact(all, null), file.id, false).artifactId).toBeNull();
  });

  it("distinguishes duplicate filenames without changing their identities", () => {
    const files = ["notes.md", "drafts/notes.md"].map(path => ({ id: `file:${path}`, path }));
    expect(conversationFileLabel(files[0], files)).toBe("notes.md · .");
    expect(conversationFileLabel(files[1], files)).toBe("notes.md · drafts");
    expect(conversationFileLabel(files[1], [files[1]])).toBe("notes.md");
  });

  it("restores references and preferences, dropping unknown content and invalid selection", () => {
    sessionStorage.setItem('instafy:conversation-views:test', JSON.stringify({
      activeId: "missing", resourceId: "missing", ratio: 10, split: false,
      files: [{ id: "file:notes.md", path: "notes.md", content: "must not restore", line: -10 }, { id: "bad", path: "bad" }],
    }));
    expect(readConversationSurfaces("test")).toEqual({ activeId: "chat", resourceId: "browser", ratio: .7, split: false, files: [{ id: "file:notes.md", path: "notes.md", line: 1 }], previews: [] });
    sessionStorage.setItem('instafy:conversation-views:test', '{broken');
    expect(readConversationSurfaces("test")).toBe(DEFAULT_CONVERSATION_SURFACES);
  });

  it("restores workspace focus without restoring a manual override, browser permission or paused views", () => {
    const file = { id: "file:notes.md", path: "notes.md" };
    const restore = (resourceId: string, artifactId: string | null) => {
      sessionStorage.setItem("instafy:conversation-views:test", JSON.stringify({
        activeId: "chat", resourceId, files: [file], artifactId, artifactPicked: true, recentViews: ["file:hidden.md"],
        artifactVersion: { id: file.id, ...version },
      }));
      return readConversationSurfaces("test");
    };
    const workspace = restore(file.id, "browser");
    expect(workspace.artifactId).toBe(file.id);
    expect(workspace.artifactPicked).toBeUndefined();
    expect(workspace.artifactVersion).toBeUndefined();
    expect(workspace.recentViews).toBeUndefined();
    expect(restore("browser", "browser").artifactId).toBeUndefined();
    const paused = restore(file.id, null);
    expect(paused.artifactId).toBeNull();
    expect(selectConversationView(paused, "browser").artifactId).toBeNull();
    expect(selectConversationView(paused, file.id).artifactId).toBe(file.id);
  });

  it("opens, refocuses and closes site preview views by id, keeping at most ten", () => {
    const pid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    let state = openConversationPreview(DEFAULT_CONVERSATION_SURFACES, { previewId: pid(1), title: " Docs site " });
    expect(state).toMatchObject({ activeId: `preview:${pid(1)}`, resourceId: `preview:${pid(1)}`, previews: [{ id: `preview:${pid(1)}`, previewId: pid(1), title: "Docs site" }] });
    state = openConversationPreview(selectConversationView(state, "chat"), { previewId: pid(1), title: "Renamed" });
    expect(state.previews).toEqual([{ id: `preview:${pid(1)}`, previewId: pid(1), title: "Renamed" }]);
    expect(state.activeId).toBe(`preview:${pid(1)}`);
    for (let index = 2; index <= 12; index += 1) state = openConversationPreview(state, { previewId: pid(index), title: `Site ${index}` });
    expect(state.previews).toHaveLength(10);
    expect(state.previews[0].previewId).toBe(pid(3));
    // An address is never a preview id.
    expect(openConversationPreview(state, { previewId: "https://p-abc--def.preview.test/", title: "x" })).toBe(state);
    expect(closeConversationPreview(state, `preview:${pid(12)}`, false).activeId).toBe(`preview:${pid(11)}`);
    expect(closeConversationPreview(state, "preview:missing", false)).toBe(state);
    const withFile = openConversationPreview(openConversationFile(DEFAULT_CONVERSATION_SURFACES, { id: "file:a.md", path: "a.md" }), { previewId: pid(1), title: "One" });
    expect(closeConversationPreview(withFile, `preview:${pid(1)}`, true).activeId).toBe("file:a.md");
    expect(closeConversationFile(selectConversationView(withFile, "file:a.md"), "file:a.md", true).activeId).toBe(`preview:${pid(1)}`);
    const only = openConversationPreview(DEFAULT_CONVERSATION_SURFACES, { previewId: pid(1), title: "One" });
    expect(closeConversationPreview(only, `preview:${pid(1)}`, true).activeId).toBe("browser");
    expect(closeConversationPreview(only, `preview:${pid(1)}`, false).activeId).toBe("chat");
  });

  it("falls back to the last view of the other kind when the last file or preview closes", () => {
    const pid = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
    let state = openConversationFile(openConversationFile(DEFAULT_CONVERSATION_SURFACES, { id: "file:a.md", path: "a.md" }), { id: "file:b.md", path: "b.md" });
    state = openConversationPreview(openConversationPreview(state, { previewId: pid(1), title: "One" }), { previewId: pid(2), title: "Two" });
    const filesOnly = closeConversationPreview(closeConversationPreview(state, `preview:${pid(2)}`, false), `preview:${pid(1)}`, false);
    expect(filesOnly.activeId).toBe("file:b.md");
    const onFile = selectConversationView(state, "file:a.md");
    const previewsOnly = closeConversationFile(closeConversationFile(selectConversationView(onFile, "file:b.md"), "file:b.md", false), "file:a.md", false);
    expect(previewsOnly.activeId).toBe(`preview:${pid(2)}`);
  });

  it("brings Chat forward when the Browser view closes, and the next view takes its place beside Chat", () => {
    const previewId = "11111111-1111-4111-8111-111111111111";
    const onBrowser = selectConversationView(DEFAULT_CONVERSATION_SURFACES, "browser");
    // Browser in front: Chat comes forward. With no other view, the choice
    // beside Chat stays Browser for when the browser opens again.
    expect(closeConversationBrowser(onBrowser)).toEqual({ ...onBrowser, activeId: "chat", resourceId: "browser" });
    // Beside Chat (a split): the first file, then the first preview, takes its place.
    const withViews = selectConversationView(
      openConversationPreview(openConversationFile(DEFAULT_CONVERSATION_SURFACES, { id: "file:a.md", path: "a.md" }), { previewId, title: "Docs" }),
      "browser",
    );
    expect(closeConversationBrowser(withViews)).toMatchObject({ activeId: "chat", resourceId: "file:a.md" });
    const previewOnly = selectConversationView(openConversationPreview(DEFAULT_CONVERSATION_SURFACES, { previewId, title: "Docs" }), "browser");
    expect(closeConversationBrowser(previewOnly)).toMatchObject({ activeId: "chat", resourceId: `preview:${previewId}` });
    // Another view in front stays in front.
    const onFile = selectConversationView(withViews, "file:a.md");
    expect(closeConversationBrowser({ ...onFile, resourceId: "browser" })).toMatchObject({ activeId: "file:a.md", resourceId: "file:a.md" });
    // Nothing to change: the same state, so nothing is written.
    const unchanged = { ...selectConversationView(withViews, "chat"), resourceId: "file:a.md" };
    expect(closeConversationBrowser(unchanged)).toBe(unchanged);
  });

  it("resolves the view beside Chat and which preview is on screen", () => {
    const previewId = "11111111-1111-4111-8111-111111111111";
    const withPreview = selectConversationView(openConversationPreview(DEFAULT_CONVERSATION_SURFACES, { previewId, title: "Docs" }), "chat");
    // A stored Browser choice with no browser open falls to a file first, then a preview.
    const onBrowser = { ...withPreview, resourceId: "browser" };
    expect(conversationResourceId(onBrowser, false)).toBe(`preview:${previewId}`);
    expect(conversationResourceId(onBrowser, true)).toBe("browser");
    const withFile = openConversationFile(onBrowser, { id: "file:a.md", path: "a.md" });
    expect(conversationResourceId({ ...withFile, resourceId: "browser" }, false)).toBe("file:a.md");
    expect(conversationResourceId(DEFAULT_CONVERSATION_SURFACES, false)).toBe("browser");

    const resourceId = `preview:${previewId}`;
    // Beside Chat in a split, or the active view on its own; hidden behind Chat otherwise.
    expect(visibleSitePreviewId(withPreview, { resourceId, activeId: "chat", split: true })).toBe(previewId);
    expect(visibleSitePreviewId(withPreview, { resourceId, activeId: "chat", split: false })).toBeNull();
    expect(visibleSitePreviewId(withPreview, { resourceId, activeId: resourceId, split: false })).toBe(previewId);
    expect(visibleSitePreviewId(withFile, { resourceId: "file:a.md", activeId: "file:a.md", split: true })).toBeNull();
  });

  it("round-trips site preview references and drops bad ids, addresses and extra fields", async () => {
    const previewId = "11111111-1111-4111-8111-111111111111";
    sessionStorage.setItem("instafy:conversation-views:test", JSON.stringify({
      activeId: `preview:${previewId}`, resourceId: `preview:${previewId}`, files: [],
      previews: [
        { id: `preview:${previewId}`, previewId, title: "Docs site", viewerUrl: "https://p-abc--def.preview.test/", label: "p-abc" },
        { id: "preview:https://p-abc--def.preview.test/", previewId: "https://p-abc--def.preview.test/", title: "address" },
        { id: "preview:other", previewId: "22222222-2222-4222-8222-222222222222", title: "mismatch" },
        { id: "preview:33333333-3333-4333-8333-333333333333", previewId: "33333333-3333-4333-8333-333333333333", title: "  " },
      ],
    }));
    const restored = readConversationSurfaces("test");
    expect(restored.previews).toEqual([{ id: `preview:${previewId}`, previewId, title: "Docs site" }]);
    expect(restored.activeId).toBe(`preview:${previewId}`);
    expect(JSON.stringify(restored)).not.toContain("p-abc");
    sessionStorage.setItem("instafy:conversation-views:test", JSON.stringify({ activeId: "preview:gone", resourceId: "preview:gone", files: [] }));
    expect(readConversationSurfaces("test")).toMatchObject({ activeId: "chat", resourceId: "browser", previews: [] });

    // What the owner writes holds the id and title only, whatever the caller passed.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const node = document.createElement("div"), root = createRoot(node);
    let owner!: ReturnType<typeof useConversationSurfacesOwner>;
    function Owner() { owner = useConversationSurfacesOwner(); return null; }
    await act(async () => root.render(<Owner />));
    const scope = JSON.stringify(["user1", "project1", "chat1"]);
    const extra = { previewId, title: "Docs site", viewerUrl: "https://p-abc--def.preview.test/" };
    await act(async () => owner.update(scope, state => openConversationPreview(state, extra)));
    await act(async () => owner.update(scope, state => chooseConversationVersion(state, `preview:${previewId}`, version)));
    expect(owner.read(scope).artifactVersion).toEqual({ id: `preview:${previewId}`, ...version });
    await act(async () => root.unmount());
    const written = sessionStorage.getItem(`instafy:conversation-views:${scope}`) ?? "";
    expect(JSON.parse(written).previews).toEqual([{ id: `preview:${previewId}`, previewId, title: "Docs site" }]);
    expect(written).not.toContain("p-abc");
    expect(written).not.toContain(version.revision);
    expect(written).not.toContain(version.blobOid);
    expect(written).not.toContain(version.mapConfigPath);
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("isolates account, project and conversation scopes and targets delayed changes at their original scope", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const node = document.createElement("div"), root = createRoot(node);
    let owner!: ReturnType<typeof useConversationSurfacesOwner>;
    function Owner() { owner = useConversationSurfacesOwner(); return null; }
    await act(async () => root.render(<Owner />));
    const first = JSON.stringify(["user1", "project1", "chat1"]);
    const others = [["user2", "project1", "chat1"], ["user1", "project2", "chat1"], ["user1", "project1", "chat2"]].map(value => JSON.stringify(value));
    const delayed = () => owner.update(first, state => openConversationFile(state, { id: "file:a.md", path: "a.md" }));
    others.forEach(scope => owner.read(scope));
    await act(async () => delayed());
    expect(owner.read(first).resourceId).toBe("file:a.md");
    expect(owner.read(first).artifactId).toBe("file:a.md");
    expect(readConversationSurfaces(first).artifactId).toBe("file:a.md");
    expect(readConversationSurfaces(first).recentViews).toBeUndefined();
    others.forEach(scope => expect(owner.read(scope)).toBe(DEFAULT_CONVERSATION_SURFACES));
    await act(async () => root.unmount());
    expect(readConversationSurfaces(first).files).toEqual([{ id: "file:a.md", path: "a.md" }]);
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });
});
