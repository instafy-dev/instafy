import { beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerApiError } from "../../services/runtimeController/core";
import {
  getSitePreview, SITE_PREVIEW_ROUTES_MISSING_CODE, type ControllerSitePreview,
} from "../../services/runtimeController/previews";
import { DEFAULT_CONVERSATION_SURFACES as empty } from "../conversationSurfaces";
import { toConversationLayoutWire, type ConversationLayoutWire } from "../conversationLayoutWire";
import { resolveConversationLayout as resolve } from "../resolveConversationLayout";

vi.mock("../../services/runtimeController/previews", async importOriginal => ({
  ...await importOriginal<typeof import("../../services/runtimeController/previews")>(),
  getSitePreview: vi.fn(),
}));

const project = "11111111-1234-4111-8111-111111111111";
const map = "22222222-1234-4222-8222-222222222222";
const site = "33333333-1234-4333-8333-333333333333";
const layout: ConversationLayoutWire = {
  schemaVersion: 1, files: ["walk.md", "marker.glb"], previewIds: [map, site],
  activeId: `preview:${map}`, resourceId: `preview:${map}`, context: "auto",
};
const record = (previewId: string, title = "Waterfront"): ControllerSitePreview => ({
  previewId, title, status: "active", visibility: "private", health: null, path: "/private", port: 4000,
  messageId: "message", runtimeId: "runtime", createdAt: null, pageDescription: "private description",
});
const problem = (status: number, code: string | null = null) =>
  new ControllerApiError({ status, code, details: null, message: "Failed to fetch preview." });
const get = vi.mocked(getSitePreview);
const signal = () => new AbortController().signal;

describe("resolving a saved conversation layout", () => {
  beforeEach(() => { get.mockReset(); });

  it("needs no preview requests to clear or reopen only files", async () => {
    expect(await resolve(project, null, signal())).toStrictEqual(empty);
    const files: ConversationLayoutWire = { ...layout, previewIds: [], activeId: "chat", resourceId: "file:marker.glb" };
    expect(toConversationLayoutWire(await resolve(project, files, signal()))).toStrictEqual(files);
    await expect(resolve(project, { ...layout, previewIds: ["unknown"] }, signal())).rejects.toThrow();
    await expect(resolve("../project", layout, signal())).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("refreshes each authorized preview in this project, copying only its safe label", async () => {
    const stopped = { ...record(site, "Guide"), status: "closed", viewerUrl: "https://private.test/" };
    get.mockResolvedValueOnce(record(map, "  São   João · Lisboa  ")).mockResolvedValueOnce(stopped);
    const state = await resolve(project, layout, signal());
    expect(get).toHaveBeenCalledTimes(2);
    for (const id of [map, site]) expect(get).toHaveBeenCalledWith(project, id, expect.any(AbortSignal), { fresh: true });
    expect(state.previews).toStrictEqual([
      { id: `preview:${map}`, previewId: map, title: "São João · Lisboa" },
      { id: `preview:${site}`, previewId: site, title: "Guide" },
    ]);
    expect(toConversationLayoutWire(state)).toStrictEqual(layout);
  });

  it("falls back to a plain label for links, capability hosts and unsafe text", async () => {
    for (const title of ["https://private.test/", "p-private--token.preview.test", "p-private--token",
      "Look\u202ehere", "line\nbreak", "a".repeat(121), " "]) {
      get.mockResolvedValueOnce(record(map, title));
      const state = await resolve(project, { ...layout, previewIds: [map] }, signal());
      expect(state.previews[0].title).toBe("Preview");
    }
  });

  it.each(["auto", "paused", "none"] as const)("returns to Chat without a new target after access loss (%s)", async context => {
    get.mockRejectedValueOnce(problem(403)).mockResolvedValueOnce(record(site));
    const state = await resolve(project, { ...layout, context }, signal());
    expect(state.activeId).toBe("chat");
    expect(state.split).toBe(false);
    expect(state.artifactId).toBe(context === "paused" ? null : undefined);
    expect(toConversationLayoutWire(state)).toStrictEqual({
      ...layout, previewIds: [site], activeId: "chat", resourceId: null, context: context === "paused" ? "paused" : "none",
    });
  });

  it("omits a missing secondary without moving focus and keeps a pause even if nothing remains", async () => {
    get.mockResolvedValueOnce(record(map)).mockRejectedValueOnce(problem(404));
    expect(toConversationLayoutWire(await resolve(project, layout, signal()))).toStrictEqual({ ...layout, previewIds: [map] });
    get.mockRejectedValueOnce(problem(404));
    const paused = await resolve(project, { ...layout, files: [], previewIds: [map], context: "paused" }, signal());
    expect(paused.previews).toEqual([]);
    expect(paused.artifactId).toBeNull();
  });

  it("refuses mismatched responses and retryable failures instead of returning a partial layout", async () => {
    for (const mismatch of [record(map), { ...record(site), projectId: map }]) {
      get.mockResolvedValueOnce(record(map)).mockResolvedValueOnce(mismatch);
      await expect(resolve(project, layout, signal())).rejects.toThrow("does not match");
    }
    for (const cause of [new TypeError("offline"), problem(401), problem(429), problem(503), problem(404, SITE_PREVIEW_ROUTES_MISSING_CODE)]) {
      get.mockResolvedValueOnce(record(map)).mockRejectedValueOnce(cause);
      await expect(resolve(project, layout, signal())).rejects.toThrow("Could not check");
    }
  });

  it("aborts pending reads and ignores late replies on navigation", async () => {
    const controller = new AbortController();
    get.mockImplementationOnce(async () => { controller.abort(); return record(map); });
    await expect(resolve(project, { ...layout, previewIds: [map] }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(get.mock.calls[0][2]?.aborted).toBe(true);
    await expect(resolve(project, layout, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(get).toHaveBeenCalledTimes(1);
  });
});
