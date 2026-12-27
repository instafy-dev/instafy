import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONVERSATION_SURFACES as empty, chooseConversationArtifact as choose, chooseConversationVersion as pin,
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
const version = { revision: "cd".repeat(20), blobOid: "ef".repeat(20) };
const mapVersion = { ...version, mapConfigPath: "sites/Lisbon-1_walk/map.config.json" };

describe("conversation artifact context", () => {
  it("omits unavailable live files even as nearby views and keeps an explicitly selected version", () => {
    const unavailable = new Set([notes.path]);
    const current = view(files, notes.id);
    for (const state of [current, choose(current, notes.id)]) {
      const result = context(state, null, { path: notes.path, blobOid: oid }, undefined, undefined, unavailable);
      expect(result.target).toEqual({ kind: "none" });
      expect(result.choices.map(item => item.id)).toEqual([cube.id]);
      expect(result.awareness).toBeNull();
    }
    expect(context(current, null, { path: notes.path, unavailable: true }).target).toEqual({ kind: "none" });
    const only = context(pin(openConversationFile(empty, notes), notes.id, version), null, null, undefined, undefined, unavailable);
    expect(only.target).toEqual({ kind: "file", path: notes.path, ...version });
    expect(only.choices).toEqual([]);
    expect(only.awareness).toEqual({ mode: "picked", open: [] });
    const other = context(files, null, null, undefined, undefined, unavailable);
    expect(other.awareness?.open).toEqual([]);
    const historical = context(pin(current, notes.id, version), null, null, undefined, undefined, unavailable);
    expect(historical.target).toEqual({ kind: "file", path: notes.path, ...version });
    expect(historical.choices.map(item => item.id)).toEqual([cube.id]);
  });

  it("keeps the original node index on the active live GLB only and makes the whole model available", () => {
    const selection = { state: "verified" as const, ...version, nodeIndex: 0 };
    const part = { path: cube.path, details: { selection, label: "Local part label" } };
    const live = { kind: "model", path: cube.path };
    for (const state of [files, view(files, "chat"), choose(files, cube.id)]) {
      const { target, selected, choices, awareness } = context(state, null, null, undefined, part);
      expect(target).toEqual({ ...live, modelSelection: selection });
      expect(selected?.detail).toEqual(part.details.label);
      expect(choices.find(item => item.id === cube.id)?.target).toEqual(live);
      expect(JSON.stringify(workspaceArtifactMetadata(target, awareness))).not.toContain(part.details.label);
    }
    for (const state of [views, choose(files, null), view(files, notes.id), pin(files, cube.id, version)]) {
      const value = context(state, null, null, undefined, part);
      expect(JSON.stringify(value)).not.toContain("modelSelection");
    }
    expect(context(files, null, null, undefined, { ...part, path: "other.glb" }).target).toEqual(live);
    const stale = context(files, null, { path: cube.path, scalePercent: 150, yaw: 10 }, undefined,
      { path: cube.path, details: { selection: { state: "reselect" }, label: "Select again" } });
    expect(stale.target).toEqual({ ...live, modelSelection: { state: "reselect" } });
  });

  it("withholds an unavailable selected model without blocking unrelated views or a pinned version", () => {
    const unavailable = new Set([cube.path]);
    const selection = { state: "verified" as const, ...version, nodeIndex: 2 };
    const part = { path: cube.path, details: { selection, label: "Tire" } };
    const current = context(choose(files, cube.id), browser, null, undefined, part, unavailable);
    expect(current.target).toMatchObject({ kind: "none", blockedReason: expect.any(String) });
    expect(workspaceArtifactMetadata(current.target, current.awareness)).toBeNull();
    expect(current.choices).toEqual([]);
    expect(context(files, browser, null, undefined, undefined, unavailable).target).toEqual({ kind: "none" });
    expect(context(view(files, notes.id), browser, null, undefined, part, unavailable).target)
      .toEqual({ kind: "file", path: notes.path });
    expect(context(pin(files, cube.id, version), browser, null, undefined, part, unavailable).target)
      .toEqual({ kind: "model", path: cube.path, ...version });
  });

  it("uses only the active live map's verified feature, including back in Chat on a phone", () => {
    const id = views.previews[0].id;
    const selection = { state: "verified" as const, mapConfigPath: mapVersion.mapConfigPath, revision: version.revision,
      layerId: "stops", featureId: "pin", layerBlobOid: oid, configBlobOid: version.blobOid };
    const feature = { previewId: map.previewId, details: { selection, label: "Pier", layerPath: "sites/walk/data/stop.geojson" } };
    const preview = { kind: "preview", previewId: map.previewId };
    for (const state of [views, view(views, "chat"), choose(views, id)]) {
      const { target, awareness, selected, choices } = context(state, null, null, feature);
      expect(target).toEqual({ ...preview, mapSelection: selection });
      expect(selected?.detail).toBe("Pier");
      expect(choices.find(item => item.id === id)?.target).toEqual(preview);
      expect(JSON.stringify(workspaceArtifactMetadata(target, awareness))).not.toMatch(/Pier|stop\.geojson/);
    }
    expect(context(views, null, null, { ...feature, previewId: "elsewhere" }).target).toEqual(preview);
    expect(context(pin(views, id, mapVersion), null, null, feature).target).toEqual({ ...preview, ...mapVersion });
    expect(context(choose(views, null), null, null, feature).target).toEqual({ kind: "none" });
    const other = context(view(views, cube.id), null, null, feature);
    expect(other.awareness?.open).toContainEqual(preview);
    expect(JSON.stringify(other)).not.toContain("mapSelection");
    const stale = context(views, null, null, { previewId: map.previewId, details: { selection: { state: "reselect" } } });
    expect(stale.target).toEqual({ ...preview, mapSelection: { state: "reselect" } });
  });

  it("uses only the chosen revision and blob for the primary, without changing editor details", () => {
    for (const [file, kind] of [[cube, "model"], [notes, "file"]] as const) {
      const current = { path: file.path, blobOid: oid, startLine: 3, endLine: 8, scalePercent: 140, yaw: 20 };
      const chosen = pin(views, file.id, version);
      expect(chosen).toMatchObject({ activeId: "chat", resourceId: file.id, artifactId: file.id, artifactPicked: true });
      const { selected, target, awareness, choices } = context(chosen, browser, current);
      expect(selected?.detail).toBe("Version cdcdcdcd");
      expect(target).toStrictEqual({ kind, path: file.path, ...version });
      expect(awareness?.mode).toBe("picked");
      expect(choices.find(item => item.id === file.id)?.target).toEqual(context(view(views, file.id), browser, current).target);
      expect(context(chosen, browser, { ...current, dirty: true }).target).toEqual(target);
      expect(context(choose(chosen, file.id), browser, current).target).toEqual(context(view(views, file.id), browser, current).target);
    }
  });

  it("keeps historical maps scoped to their preview and keeps every secondary identity-only", () => {
    const details = { path: cube.path, blobOid: oid, scalePercent: 140, yaw: 20 };
    const extra = { ...mapVersion, path: "sites/private/map.config.json", title: "hidden", url: "private" };
    const chosen = pin(views, views.activeId, extra);
    expect(chosen.artifactVersion).toStrictEqual({ ...mapVersion, id: views.activeId });
    const { target, awareness } = context(chosen, browser, details);
    expect(workspaceArtifactMetadata(target, awareness)).toStrictEqual({
      artifactContext: { kind: "preview", previewId: map.previewId, ...mapVersion },
      artifactAwareness: { mode: "picked", open: [
        { kind: "model", path: cube.path }, { kind: "file", path: notes.path }, { kind: "browser" },
      ] },
    });
    expect(context(choose(chosen, "auto"), null).target).toStrictEqual({ kind: "preview", previewId: map.previewId });
    expect(context(choose(chosen, notes.id), null).awareness?.open[0]).toStrictEqual({ kind: "preview", previewId: map.previewId });
    expect(closeConversationPreview(chosen, views.activeId, true).artifactVersion).toBeUndefined();
  });

  it("only accepts exact workspace map configuration paths on saved preview references", () => {
    expect(pin(views, notes.id, mapVersion)).toBe(views);
    expect(pin(views, cube.id, mapVersion)).toBe(views);
    expect(pin(views, views.activeId, version)).toBe(views);
    const chosen = pin(views, views.activeId, mapVersion);
    for (const mapConfigPath of ["", "https://preview.example/map.config.json", "/sites/walk/map.config.json",
      "sites/walk/map.config.json?token=hidden", "sites/walk/map.config.json\n", "sites/../map.config.json",
      "sites/walk/other/map.config.json", "sites/a/data.json", "sites/id_rsa/map.config.json",
      "sites/" + "a".repeat(129) + "/map.config.json"]) {
      expect(pin(views, views.activeId, { ...version, mapConfigPath })).toBe(views);
      const damaged = { ...chosen, artifactVersion: { ...version, id: views.activeId, mapConfigPath } };
      expect(context(damaged, browser)).toMatchObject({ target: { kind: "none" }, awareness: null });
    }
    const file = { id: "file:" + mapVersion.mapConfigPath, path: mapVersion.mapConfigPath };
    const fromFile = pin(openConversationFile(views, file), file.id, version);
    expect(context(fromFile, null).target).toStrictEqual({ kind: "file", path: file.path, ...version });
  });

  it("releases a revision on explicit context changes or closing its view, never by just focusing chat", () => {
    const chosen = pin(views, cube.id, version);
    for (const state of [view(chosen, "chat"), closeConversationFile(chosen, notes.id, true),
      closeConversationPreview(chosen, views.activeId, true)]) {
      expect(context(state, browser).target).toStrictEqual({ kind: "model", path: cube.path, ...version });
    }
    for (const state of [choose(chosen, "auto"), choose(chosen, null), choose(chosen, notes.id), choose(chosen, cube.id),
      view(chosen, "browser"), view(chosen, cube.id), view(chosen, notes.id), closeConversationFile(chosen, cube.id, true)]) {
      expect(state.artifactVersion).toBeUndefined();
      expect(JSON.stringify(context(state, browser))).not.toContain(version.revision);
    }
    expect(context({ ...chosen, artifactPicked: false }, null).target).toEqual({ kind: "model", path: cube.path });
    expect(context({ ...chosen, artifactId: notes.id }, null).target).toEqual({ kind: "file", path: notes.path });
  });

  it("rejects malformed revisions, hidden or closed resources, unsupported models and mismatched view ids", () => {
    for (const invalid of ["", "HEAD", oid.toUpperCase(), oid.slice(1), oid + "0", "a".repeat(64)]) {
      expect(pin(views, notes.id, { ...version, revision: invalid })).toBe(views);
      expect(pin(views, cube.id, { ...version, blobOid: invalid })).toBe(views);
    }
    for (const id of ["browser", "file:missing.md", "preview:missing-site"]) expect(pin(views, id, version)).toBe(views);
    for (const file of [{ id: "file:.envrc", path: ".envrc" }, { id: "file:copy.md", path: notes.path },
      { id: "file:asset.USDZ", path: "asset.USDZ" }]) {
      const state = openConversationFile(views, file);
      expect(pin(state, file.id, version)).toBe(state);
    }
    const mismatch = { ...views, previews: [{ ...map, id: "preview:wrong-site" }] };
    expect(pin(mismatch, "preview:wrong-site", mapVersion)).toBe(mismatch);
  });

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
