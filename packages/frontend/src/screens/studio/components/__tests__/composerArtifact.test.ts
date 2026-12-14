import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONVERSATION_SURFACES as empty, chooseConversationArtifact as choose,
  closeConversationBrowser, closeConversationFile, closeConversationPreview, openConversationFile,
  openConversationPreview, selectConversationView as view, updatePreviewPageTitle,
} from "../../../../workspace/conversationSurfaces";
import { conversationArtifacts as context, isArtifactPath, workspaceArtifactMetadata } from "../composerArtifact";

const browser = { label: "Instafy browser", active: false };
const notes = { id: "file:docs/notes.md", path: "docs/notes.md" };
const cube = { id: "file:cube.glb", path: "cube.glb" };
const map = { previewId: "12345678-9abc-4def-bcde-123456789abc", title: "Lisbon map" };
const files = openConversationFile(openConversationFile(empty, notes), cube);
const views = openConversationPreview(files, map);
const oid = "ab".repeat(20);

describe("conversation artifact context", () => {
  it("uses the current preview title for display only", () => {
    const current = updatePreviewPageTitle(views, map.previewId, "Lisbon in bloom");
    const { selected, target, awareness } = context(current, null);
    expect(selected?.label).toBe("Lisbon in bloom · Lisbon map");
    expect(target).toEqual({ kind: "preview", previewId: map.previewId });
    expect(JSON.stringify(workspaceArtifactMetadata(target, awareness))).not.toContain("Lisbon");
    expect(context(updatePreviewPageTitle(current, map.previewId, null), null).selected?.label).toBe(map.title);
  });

  it("automatically identifies the current view and other open items in focus order without exposing viewer data", () => {
    const active = view(view(view(views, notes.id), cube.id), "chat");
    const details = { path: cube.path, blobOid: oid, scalePercent: 140, yaw: 20, note: "private" };
    const { target, awareness } = context(active, { ...browser, label: "https://private.example/" }, details);
    expect(workspaceArtifactMetadata(target, awareness)).toEqual({
      artifactContext: { kind: "model", path: cube.path, blobOid: oid, scalePercent: 140, yaw: 20 },
      artifactAwareness: { mode: "auto", open: [
        { kind: "file", path: notes.path }, { kind: "preview", previewId: map.previewId }, { kind: "browser" },
      ] },
    });
    const switched = context(view(active, notes.id), browser, details);
    expect(switched.awareness?.open[0]).toEqual({ kind: "model", path: cube.path });
    expect(switched.awareness?.open).toHaveLength(3);
    expect(context(empty, null).awareness).toBeNull();
  });

  it("lets a manual choice override automatic focus and pauses all context until resumed", () => {
    const override = choose(views, notes.id);
    expect(context(override, browser).awareness?.mode).toBe("picked");
    expect(context(view(override, "chat"), browser).awareness?.mode).toBe("picked");
    expect(context(view(override, cube.id), browser).awareness?.mode).toBe("auto");
    const paused = choose(override, null);
    expect(context(paused, browser).awareness).toBeNull();
    const resumed = context(choose(paused, "auto"), browser);
    expect(resumed.target).toEqual({ kind: "file", path: notes.path });
    expect(resumed.awareness?.mode).toBe("auto");
    expect(context(choose(views, "browser"), browser).awareness).toBeNull();
    expect(context(choose(views, "browser"), null).awareness?.open).toHaveLength(3);
    expect(context(view(views, "browser"), browser).awareness?.open[0]).toEqual({ kind: "browser" });
  });

  it("filters hidden and closed files, bounds the list and keeps recently used items first", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ id: `file:${i}.md`, path: `${i}.md` }))
      .reduce(openConversationFile, files);
    const closed = closeConversationFile(many, "file:12.md", false);
    const hidden = openConversationFile(closed, { id: "file:.envrc", path: ".envrc" });
    const open = context(view(hidden, notes.id), null).awareness!.open;
    expect(open).toHaveLength(10);
    expect(open.slice(0, 2)).toEqual([{ kind: "file", path: "13.md" }, { kind: "file", path: "11.md" }]);
    expect(JSON.stringify(open)).not.toContain("12.md");
    const large = Array.from({ length: 12 }, (_, i) => {
      const path = "猫".repeat(300) + i + ".md";
      return { id: "file:" + path, path };
    }).reduce(openConversationFile, files);
    const bytes = new TextEncoder().encode(JSON.stringify(context(large, null).awareness!.open)).length;
    expect(bytes).toBeGreaterThan(3000);
    expect(bytes).toBeLessThanOrEqual(4096);
  });

  it("keeps the most recent selection through Chat and switches without covering a draft", () => {
    const chat = view(views, "chat");
    expect(context(chat, browser).target).toEqual({ kind: "preview", previewId: map.previewId });
    const text = choose(chat, notes.id);
    expect(text.activeId).toBe("chat");
    expect(text.resourceId).toBe(notes.id);
    const details = { path: notes.path, blobOid: oid, startLine: 3, endLine: 8, content: "private draft" };
    expect(context(text, browser, details).target).toEqual({
      kind: "file", path: notes.path, blobOid: oid, startLine: 3, endLine: 8,
    });
    expect(context(view(text, cube.id), browser, details).target).toEqual({ kind: "model", path: cube.path });
    expect(choose(chat, "file:other-space.md")).toBe(chat);
  });

  it("reports transforms relative to a specific saved file without copying notes or viewer data", () => {
    const details = { path: cube.path, blobOid: oid, scalePercent: 125, yaw: -30, note: "secret", url: "signed" };
    expect(context(files, browser, details).target).toEqual({
      kind: "model", path: cube.path, blobOid: oid, scalePercent: 125, yaw: -30,
    });
    const copy = openConversationFile(files, { id: "file:copy.glb", path: "copy.glb" });
    expect(context(copy, browser, details).target).toEqual({ kind: "model", path: "copy.glb" });
    const dirty = context(view(files, notes.id), null, { path: notes.path, dirty: true, startLine: 1, endLine: 2 });
    expect(dirty.selected?.detail).toBe("Saved version only");
    expect(dirty.target).toEqual({ kind: "file", path: notes.path });
  });

  it("does not grant browser control just because a split pane is visible", () => {
    const split = view(views, "browser");
    expect(context(split, browser).target).toBeNull();
    const explicit = choose(split, "browser");
    expect(context(view(explicit, "chat"), browser).target).toEqual({ kind: "browser" });
    expect(context(choose(explicit, null), { ...browser, active: true }).target).toEqual({ kind: "none" });
    expect(context(closeConversationBrowser(explicit), null).selected).toBeUndefined();
  });

  it("never silently retargets a message on close or removal", () => {
    const closed = closeConversationPreview(views, views.activeId, true);
    expect(context(closed, browser).target).toBeNull();
    expect(context(closed, browser).awareness?.open).toEqual([
      { kind: "model", path: cube.path }, { kind: "file", path: notes.path }, { kind: "browser" },
    ]);
    expect(context(closeConversationFile(files, cube.id, true), browser).selected).toBeUndefined();
    const cleared = choose(views, null);
    expect(context(view(cleared, "chat"), browser).selected).toBeUndefined();
    expect(context(view(cleared, notes.id), browser).selected?.id).toBe(notes.id);
  });

  it("keeps exact file paths while disambiguating duplicate names", () => {
    const second = openConversationFile(files, { id: "file:notes.md", path: "notes.md" });
    expect(context(second, null).choices.map(item => item.label)).toEqual(["notes.md · docs", "cube.glb", "notes.md · ."]);
    expect(context(second, null).target).toEqual({ kind: "file", path: "notes.md" });
  });

  it("does not make links, private paths or traversal selectable", () => {
    expect(isArtifactPath("plans/Öffentliche Räume.md")).toBe(true);
    for (const path of ["", "../secrets", "/tmp/file", "file:///tmp", "a//b", "a\\c", ".git/config", "a/.GiT. /refs",
      ".instafy/secrets", ".envrc", ".env.local", "a/.bind/token", "key.pem", "id_ed25519", "auth.key", "a\nb",
      "file?token=hide", "a#frag", "a\u202eb", "a".repeat(1025), "📝".repeat(258)]) {
      expect(isArtifactPath(path), path).toBe(false);
    }
    const invalid = openConversationFile(files, { id: "file:../no", path: "../no" });
    expect(context(invalid, null).selected).toBeUndefined();
  });
});
