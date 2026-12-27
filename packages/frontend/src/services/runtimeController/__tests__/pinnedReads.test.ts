import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listRecentChats } from "../activity";

const mocks = vi.hoisted(() => ({ context: vi.fn(), fetch: vi.fn() }));
vi.mock("../core", () => ({
  controllerBaseUrl: "https://controller.test", runtimeControllerEnabled: true,
  resolveControllerRequestContext: mocks.context, readControllerError: vi.fn(),
}));

const pin = { accessToken: "second", expectedUserId: "22222222-2222-4222-8222-222222222222", isCurrent: () => true };
const context = { accessToken: "second", baseUrl: "https://controller.test" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.context.mockResolvedValue(context);
  mocks.fetch.mockImplementation(async () => Response.json({ items: [] }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("controller recent-chat projection", () => {
  it("uses the supplied account token and requests only one ID for a switch", async () => {
    await expect(listRecentChats({ ...pin, conversationId: "id" })).resolves.toEqual([]);
    expect(mocks.context).toHaveBeenCalledWith("second");
    expect(mocks.fetch).toHaveBeenCalledWith("https://controller.test/me/recent-chats?conversationId=id", expect.objectContaining({
      headers: expect.objectContaining({ authorization: "Bearer second" }), cache: "no-store",
    }));
  });

  it("never sends a stale or substituted credential", async () => {
    await expect(listRecentChats({ ...pin, accessToken: "" })).rejects.toThrow();
    await expect(listRecentChats({ ...pin, isCurrent: () => false })).rejects.toThrow();
    expect(mocks.context).not.toHaveBeenCalled();
    mocks.context.mockResolvedValue({ ...context, accessToken: "another" });
    await expect(listRecentChats(pin)).rejects.toThrow();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("discards a response completing after the login was removed", async () => {
    let current = true;
    mocks.fetch.mockImplementation(async () => {
      current = false;
      return Response.json({ items: [] });
    });
    await expect(listRecentChats({ ...pin, isCurrent: () => current })).rejects.toThrow();
  });

  it("never falls back to activity that lacks lifecycle data on an older controller", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("", { status: 404 }));
    await expect(listRecentChats(pin)).rejects.toThrow();
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });
});
