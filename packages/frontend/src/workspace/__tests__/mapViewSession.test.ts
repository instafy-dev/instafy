// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { conversationSurfaceScope } from "../conversationSurfaces";
import { forgetMapView, readMapView, saveMapView, type MapView, type MapViewScope } from "../mapViewSession";
import { forgetConversationLayouts, forgetWorkspaceTabsForProjects, saveConversationLayout } from "../workspaceTabPersistence";

const chat = (user = "test-user", space = "test-space", id = "test-chat") =>
  "controller:" + conversationSurfaceScope(user, space, id);
const scope: MapViewScope = { chat: chat(), previewId: "preview-1", folder: "sites/harbor" };
const view: MapView = { camera: [-9.14, 38.72, 13, -17, 45], off: [0, 0xffffffff], on: [23] };

describe("map view session", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    localStorage.clear();
  });

  it("restores only in the same tab, signed-in chat, preview and canonical folder", () => {
    saveMapView(scope, view);
    expect(readMapView(scope)).toEqual(view);
    expect(localStorage.length).toBe(0);
    expect(JSON.stringify(sessionStorage)).not.toMatch(/test-user|test-space|test-chat|controller:/);
    for (const other of [
      { chat: chat("other") }, { chat: chat(undefined, "other") }, { chat: chat(undefined, undefined, "other") },
      { previewId: "preview-2" }, { folder: "sites/other" },
    ]) expect(readMapView({ ...scope, ...other })).toBeNull();
    sessionStorage.clear();
    expect(readMapView(scope)).toBeNull();
  });

  it("rejects draft scopes, viewer addresses and non-map folders", () => {
    for (const change of [
      { chat: 'draft:["a","b","c"]' }, { chat: 'controller:["a","","c"]' }, { chat: "controller:broken" },
      { previewId: "https://viewer.invalid" }, { folder: "sites/../another" }, { folder: "sites/harbor/" },
      { folder: "sites/harbor?private" }, { folder: "other/harbor" },
    ]) saveMapView({ ...scope, ...change }, view);
    expect(sessionStorage.length).toBe(0);
  });

  it("accepts boundary values and rejects invalid cameras or layer sets without losing the last good view", () => {
    const saved = { camera: [-180, 90, 24, 180, 85], off: Array.from({ length: 24 }, (_, i) => i), on: [] };
    saveMapView(scope, saved);
    expect(readMapView(scope)).toEqual(saved);
    const cameras = [
      [], [...view.camera, 0], ["1", 0, 0, 0, 0], [NaN, 0, 0, 0, 0], [0, Infinity, 0, 0, 0],
      [-181, 0, 0, 0, 0], [0, 91, 0, 0, 0], [0, 0, -1, 0, 0], [0, 0, 25, 0, 0],
      [0, 0, 0, -181, 0], [0, 0, 0, 0, 86], [0, 0, 0, 0, -1],
    ];
    for (const invalid of [
      null, {}, { camera: view.camera, on: [] }, { ...view, viewerUrl: "private" },
      ...cameras.map(camera => ({ ...view, camera })),
      ...[null, "1", [-1], [1.5], [2 ** 32], [23], [12, 12]].map(off => ({ ...view, off })),
      { ...saved, on: [24] }, { ...view, on: Object.assign([9], { private: "data" }) },
    ]) {
      saveMapView(scope, invalid);
      expect(readMapView(scope)).toEqual(saved);
    }
  });

  it("bounds each chat to the ten most recently saved previews and forgets a closed one in isolation", () => {
    const preview = (i: number) => ({ ...scope, previewId: `preview-${i}` });
    for (let i = 1; i <= 10; i++) saveMapView(preview(i), view);
    const moved = { ...scope, folder: "sites/new" };
    saveMapView(moved, view);
    saveMapView(preview(11), view);
    expect(readMapView(scope)).toBeNull();
    expect(readMapView(moved)).toEqual(view);
    expect(readMapView(preview(2))).toBeNull();
    forgetMapView(scope.chat, scope.previewId);
    expect(readMapView(moved)).toBeNull();
    expect(readMapView(preview(3))).toEqual(view);
  });

  it("drops revoked chats even without a durable layout and clears saved chats in deleted spaces", () => {
    const other = { ...scope, chat: chat("other", "other-space") };
    saveConversationLayout(other.chat, "other-space", "{}");
    saveMapView(scope, view);
    saveMapView(other, view);
    forgetConversationLayouts(new Set([scope.chat]));
    expect(readMapView(scope)).toBeNull();
    expect(readMapView(other)).toEqual(view);
    forgetWorkspaceTabsForProjects(["other-space"]);
    expect(readMapView(other)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it("discards damaged or untrusted session data and handles unavailable storage", () => {
    saveMapView(scope, view);
    const key = sessionStorage.key(0)!;
    for (const raw of ["bad", sessionStorage.getItem(key)!.padEnd(9000), JSON.stringify([
      { previewId: scope.previewId, folder: scope.folder, view: { ...view, private: "data" } },
    ])]) {
      sessionStorage.setItem(key, raw);
      expect(readMapView(scope)).toBeNull();
      saveMapView(scope, view);
      expect(readMapView(scope)).toEqual(view);
    }
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("disabled"); });
    expect(readMapView(scope)).toBeNull();
    saveMapView(scope, view);
    forgetMapView(scope.chat, scope.previewId);
  });
});
