import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONVERSATION_SURFACES as empty, chooseConversationArtifact as choose,
  closeConversationBrowser, closeConversationFile, closeConversationPreview, openConversationFile,
  openConversationPreview, selectConversationView as view,
} from "../../../../workspace/conversationSurfaces";
import { conversationArtifacts as context, isArtifactPath } from "../composerArtifact";

const browser = { label: "Instafy browser", active: false };
const notes = { id: "file:docs/notes.md", path: "docs/notes.md" };
const cube = { id: "file:cube.glb", path: "cube.glb" };
const map = { previewId: "12345678-9abc-4def-bcde-123456789abc", title: "Lisbon map" };
const files = openConversationFile(openConversationFile(empty, notes), cube);
const views = openConversationPreview(files, map);
const oid = "ab".repeat(20);

describe("conversation artifact context", () => {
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
    expect(context(closed, browser).target).toEqual({ kind: "none" });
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
