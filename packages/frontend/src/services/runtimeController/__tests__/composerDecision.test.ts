import { afterEach, describe, expect, it, vi } from "vitest";
import { requestComposerDecision } from "../composerDecision";

vi.mock("../core", () => ({
  controllerBaseUrl: "https://controller.test",
  runtimeControllerEnabled: true,
  readControllerApiError: async () => ({ message: "provider detail", code: null, details: null }),
  resolveControllerRequestContext: async () => ({ baseUrl: "https://controller.test", accessToken: "fixture" }),
}));

const draft = {
  projectId: "project",
  prefix: "make a trvael page then add",
  suffix: " a button",
  recent: "show two choices",
  credentialId: "personal",
  signal: new AbortController().signal,
};

describe("composer draft decisions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the controller session and returns the original spelling", async () => {
    const reply = { decision: "send", prefix: "make a trvael page" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(reply));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision(draft)).toEqual(reply);
    const { prefix, suffix, recent, credentialId, signal } = draft;
    expect(fetch).toHaveBeenCalledWith(
      "https://controller.test/projects/project/composer/decision",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ prefix, suffix, recent, credentialId }), signal }),
    );
    expect(fetch.mock.calls[0][1].headers.get("authorization")).toBe("Bearer fixture");
  });

  it("requires the whole isolated request, including trailing qualifiers", async () => {
    const prefix = "give me a headline aobut rome use rome";
    const request = { ...draft, prefix, suffix: "", wholeRequest: true };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ decision: "send", prefix: prefix.slice(0, -9) }))
      .mockResolvedValueOnce(Response.json({ decision: "send", prefix }));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision(request)).toEqual({ decision: "unavailable" });
    expect(JSON.parse(fetch.mock.calls[0][1].body).wholeRequest).toBe(true);
    expect(await requestComposerDecision(request)).toEqual({ decision: "send", prefix });
  });

  it("rejects rewrites, partial words and text from either context field", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const prefix of [
      "make a travel page", "make a trvael pa", "", null, draft.recent, draft.suffix, draft.prefix + draft.suffix,
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ decision: "send", prefix }));
      expect(await requestComposerDecision(draft)).toEqual({ decision: "unavailable" });
    }
    fetch.mockResolvedValueOnce(Response.json({ decision: "send", prefix: draft.prefix }));
    expect(await requestComposerDecision({ ...draft, suffix: "ing" })).toEqual({ decision: "unavailable" });
  });

  it("skips missing credentials and discards decisions after cancellation", async () => {
    const controller = new AbortController();
    const fetch = vi.fn().mockImplementationOnce(async () => {
      controller.abort();
      return Response.json({ decision: "send", prefix: draft.prefix });
    });
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision({ ...draft, credentialId: "" })).toEqual({ decision: "unavailable" });
    expect(fetch).not.toHaveBeenCalled();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await requestComposerDecision({ ...draft, signal: controller.signal })).toEqual({ decision: "unavailable" });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps wait and known reasons but never exposes raw errors", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ decision: "wait" }))
      .mockResolvedValueOnce(Response.json({ decision: "unavailable", reason: "rate_limited" }))
      .mockResolvedValueOnce(Response.json({ decision: "unavailable", reason: "provider detail" }))
      .mockResolvedValueOnce(new Response("provider detail", { status: 500 }))
      .mockRejectedValueOnce(new Error("network"));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision(draft)).toEqual({ decision: "wait" });
    expect(await requestComposerDecision(draft)).toEqual({ decision: "unavailable", reason: "rate_limited" });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await requestComposerDecision(draft)).toEqual({ decision: "unavailable" });
    }
  });
});
