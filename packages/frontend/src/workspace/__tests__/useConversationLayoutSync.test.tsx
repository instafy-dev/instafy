// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerApiError } from "../../services/runtimeController/core";
import { getSitePreview, type ControllerSitePreview } from "../../services/runtimeController/previews";
import { requestConversationLayout as request, type ConversationLayoutResult } from "../../services/runtimeController/conversationLayouts";
import {
  DEFAULT_CONVERSATION_SURFACES as empty, openConversationFile, openConversationPreview, chooseConversationArtifact,
  conversationSurfaceScope, useConversationSurfacesOwner, type ConversationSurfaces,
} from "../conversationSurfaces";
import { toConversationLayoutWire } from "../conversationLayoutWire";
import { useConversationLayoutSync } from "../useConversationLayoutSync";

vi.mock("../../services/runtimeController/conversationLayouts", () => ({ requestConversationLayout: vi.fn() }));
vi.mock("../../services/runtimeController/previews", async importOriginal => ({
  ...await importOriginal<typeof import("../../services/runtimeController/previews")>(),
  getSitePreview: vi.fn(),
}));

const projectId = "02ea7df7-624d-4622-8118-de6daa296d71";
const userId = "viewer";
const first = { localId: "local", controllerId: "chat", lifecycleStatus: "active" as const };
const other = { ...first, localId: "other", controllerId: "second" };
const conversations = [first, other];
const scope = conversationSurfaceScope(userId, projectId, first.localId)!;
const account = { userId, projectId, conversations };
const doc = openConversationFile(empty, { path: "walk.md", id: "file:walk.md" });
const model = openConversationFile(doc, { path: "marker.glb", id: "file:marker.glb" });
const paused = chooseConversationArtifact(model, null);
const ok = (revision: string | null, state: ConversationSurfaces = empty): ConversationLayoutResult =>
  ({ kind: "ok", revision, layout: toConversationLayoutWire(state) });
const api = vi.mocked(request);
const queue = (...responses: ConversationLayoutResult[]) => {
  for (const result of responses) api.mockResolvedValueOnce(result);
};
function deferred() {
  let finish!: (value: ConversationLayoutResult) => void;
  const promise = new Promise<ConversationLayoutResult>(resolve => { finish = resolve; });
  api.mockReturnValueOnce(promise);
  return async (result: ConversationLayoutResult) => act(async () => finish(result));
}

describe("personal chat views on another device", () => {
  let root: Root;
  let owner: ReturnType<typeof useConversationSurfacesOwner>;
  let notice: ReturnType<typeof useConversationLayoutSync>["notice"];
  let ready: boolean;
  function Client({ chat = first, protect = false, enabled = true }) {
    owner = useConversationSurfacesOwner(account);
    ({ notice, ready } = useConversationLayoutSync({
      owner, userId, projectId, conversationId: chat.controllerId, enabled, protectedView: protect,
      scope: conversationSurfaceScope(userId, projectId, chat.localId),
    }));
    return null;
  }
  const render = (props = {}) => act(async () => root.render(<Client {...props} />));
  const change = (state: ConversationSurfaces) => act(async () => owner.update(scope, () => state));
  const read = () => owner.read(scope);
  const reconnect = () => act(async () => { window.dispatchEvent(new Event("online")); });
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.mockReset().mockResolvedValue({ kind: "unavailable" });
    vi.mocked(getSitePreview).mockReset();
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    sessionStorage.clear();
    localStorage.clear();
  });

  it("waits for the current visit before trusting cached files, even when returning to the same chat", async () => {
    queue(ok("a", model));
    await render();
    expect(ready).toBe(true);
    await render({ enabled: false });
    expect(ready).toBe(false);
    const reply = deferred();
    await render();
    expect(read().files).toEqual(model.files);
    expect(ready).toBe(false);
    await reply(ok("b", doc));
    expect(read().files).toEqual(doc.files);
    expect(ready).toBe(true);
    await render({ chat: { ...first, controllerId: other.controllerId } });
    expect(ready).toBe(false);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("does not settle until the layout's preview access checks finish", async () => {
    const previewId = "22222222-1234-4222-8222-222222222222";
    const map = openConversationPreview(model, { previewId, title: "Harbor" });
    let deny!: () => void;
    vi.mocked(getSitePreview).mockImplementationOnce(() => new Promise((_, reject) => {
      deny = () => reject(new ControllerApiError({ status: 403, code: null, details: null, message: "Denied" }));
    }));
    queue(ok("a", map));
    await render();
    expect(getSitePreview).toHaveBeenCalledTimes(1);
    expect(ready).toBe(false);
    await act(async () => deny());
    expect(read()).toMatchObject({ files: model.files, previews: [] });
    expect(ready).toBe(true);
  });

  it("stays ready while a background refresh rechecks a map alongside the open model", async () => {
    const preview: ControllerSitePreview = {
      previewId: "22222222-1234-4222-8222-222222222222", title: "Harbor", status: "active",
      visibility: "private", health: null, path: "/private", port: 4000, messageId: "message",
      runtimeId: "runtime", createdAt: null, pageDescription: null,
    };
    const map = openConversationPreview(model, { previewId: preview.previewId, title: preview.title });
    let finish!: () => void;
    vi.mocked(getSitePreview).mockResolvedValueOnce(preview).mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve(preview); }));
    queue(ok("a", map), ok("a", map));
    await render();
    expect(ready).toBe(true);
    await reconnect();
    expect(getSitePreview).toHaveBeenCalledTimes(2);
    expect(ready).toBe(true);
    await act(async () => finish());
    expect(ready).toBe(true);
    expect(read()).toMatchObject({ files: model.files, previews: map.previews, activeId: map.activeId });
  });

  it("recovers from an unavailable entry on reconnect without writing cached tabs", async () => {
    queue({ kind: "unavailable" }, ok(null));
    await render();
    expect(ready).toBe(false);
    expect(notice).toBeNull();
    await reconnect();
    expect(ready).toBe(true);
    expect(api.mock.calls.map(([r]) => r.method)).toEqual(["GET", "GET"]);
  });

  it("hydrates a fresh session without writing back, including paused context", async () => {
    queue(ok("a", paused));
    await render({ enabled: false });
    expect(api).not.toHaveBeenCalled();
    await render();
    expect(read()).toMatchObject({ activeId: "file:marker.glb", artifactId: null, files: model.files });
    expect(notice).toBeNull();
    expect(api).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledWith(expect.objectContaining({ method: "GET", conversationId: "chat", userId, projectId }));
  });

  it("seeds existing local views only when the server has never had a layout", async () => {
    await render({ enabled: false });
    await change(model);
    queue(ok(null), ok("a", model));
    await render();
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ method: "PUT", baseRevision: null, layout: toConversationLayoutWire(model) }));
    expect(notice).toBeNull();
  });

  it("respects a clear even after a local reload", async () => {
    queue(ok("a", model));
    await render();
    expect(read().files).toEqual(model.files);
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    queue(ok("clear"));
    await render();
    expect(read().files).toEqual([]);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("protects a local switch made while sync is gated, even against a remote clear", async () => {
    queue(ok("a", doc), ok("clear"));
    await render();
    await render({ enabled: false });
    await change(model);
    await render();
    expect(read()).toEqual(model);
    expect(notice?.kind).toBe("choose");
    expect(api.mock.calls.map(([r]) => r.method)).toEqual(["GET", "GET"]);
  });

  it("rechecks a cached preview and forgets denied access without echoing or nagging on refresh", async () => {
    const previewId = "22222222-1234-4222-8222-222222222222";
    const map = openConversationPreview(doc, { previewId, title: "Harbor" });
    queue(ok(null), ok("a", map), ok("a", map), ok("a", map));
    await render();
    await change(map);
    await render({ protect: true });
    vi.mocked(getSitePreview).mockRejectedValueOnce(new ControllerApiError({
      status: 403, code: null, details: null, message: "Denied",
    }));
    await reconnect();
    expect(read()).toMatchObject({ files: doc.files, previews: [], activeId: "chat", split: false });
    expect(read().artifactId).toBeUndefined();
    await render();
    await reconnect();
    expect(notice).toBeNull();
    expect(api.mock.calls.map(([r]) => r.method)).toEqual(["GET", "PUT", "GET", "GET"]);
  });

  it("serializes writes and sends the latest focus, ignoring local-only changes", async () => {
    queue(ok(null));
    await render();
    const saved = deferred();
    await change(doc);
    await change(model);
    await change(paused);
    expect(api).toHaveBeenCalledTimes(2);
    queue(ok("b", paused));
    await saved(ok("a", doc));
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ baseRevision: "a", layout: toConversationLayoutWire(paused) }));
    await change({ ...paused, ratio: 0.62, split: false });
    expect(api).toHaveBeenCalledTimes(3);
  });

  it("keeps local edits made during the initial read and lets the person pick the other layout", async () => {
    const reply = deferred();
    await render();
    await change(model);
    await reply(ok("a", doc));
    expect(read()).toEqual(model);
    expect(notice?.kind).toBe("choose");
    expect(api).toHaveBeenCalledTimes(1);
    queue(ok("b", paused));
    await act(async () => notice!.resume());
    expect(read().artifactId).toBeNull();
    expect(api.mock.calls.map(([r]) => r.method)).toEqual(["GET", "GET"]);
  });

  it("counts Resume views as a choice of the person, and views that come back by themselves as none", async () => {
    queue(ok("a", doc));
    await render();
    expect(read().files).toEqual(doc.files);
    expect(read().recentViews).toBeUndefined();
    queue(ok("b", model));
    await reconnect();
    expect(notice?.kind).toBe("choose");
    queue(ok("b", model));
    await act(async () => notice!.resume());
    expect(read().files).toEqual(model.files);
    // A site that is still starting waits for this new list (SitePreviewCard).
    expect(read().recentViews).toBeDefined();
  });

  it("does not replace a protected viewer, draft or manual selection when a read returns", async () => {
    const reply = deferred();
    await render();
    await render({ protect: true });
    await reply(ok("a", doc));
    expect(read()).toBe(empty);
    expect(notice).toBeNull();
    await render();
    expect(notice?.kind).toBe("choose");
    await change(chooseConversationArtifact(model, "file:walk.md"));
    await act(async () => notice!.resume());
    expect(read().artifactPicked).toBe(true);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("aborts an old chat read and ignores its late success", async () => {
    const reply = deferred();
    await render();
    const { signal } = api.mock.calls[0][0];
    const second = deferred();
    await render({ chat: other });
    expect(signal.aborted).toBe(true);
    await reply(ok("a", model));
    expect(read()).toBe(empty);
    expect(ready).toBe(false);
    await second(ok("b", doc));
    expect(ready).toBe(true);
    expect(owner.read(conversationSurfaceScope(userId, projectId, other.localId)).files).toEqual(doc.files);
  });

  it("never replays a 409 automatically, even if a different device cleared everything", async () => {
    queue(ok("a", doc), { kind: "conflict" }, ok("clear"));
    await render();
    await change(model);
    expect(api.mock.calls.map(([r]) => r.method)).toEqual(["GET", "PUT", "GET"]);
    expect(read()).toEqual(model);
    expect(notice?.kind).toBe("choose");
    queue(ok("c", model));
    await act(async () => notice!.keep());
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ method: "PUT", baseRevision: "clear" }));
    expect(notice).toBeNull();
  });

  it("preserves offline edits, rereads on reconnect and discards a revoked layout", async () => {
    queue(ok("a", doc), { kind: "unavailable" });
    await render();
    await change(model);
    expect(notice?.kind).toBe("retry");
    queue(ok("b", paused));
    await reconnect();
    expect(read()).toEqual(model);
    expect(notice?.kind).toBe("choose");
    queue({ kind: "revoked" });
    expect(ready).toBe(true);
    await reconnect();
    expect(ready).toBe(false);
    expect(read()).toBe(empty);
    expect(owner.savedScope(scope)).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain("marker.glb");
    expect(JSON.stringify(sessionStorage)).not.toContain("marker.glb");
  });

  it("leaves local persistence alone on older controllers", async () => {
    queue({ kind: "unsupported" });
    await render();
    await change(model);
    await reconnect();
    expect(read()).toEqual(model);
    expect(ready).toBe(true);
    expect(api).toHaveBeenCalledTimes(1);
    expect(notice).toBeNull();
  });
});
