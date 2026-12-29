import { afterEach, describe, expect, it, vi } from "vitest";
import { requestComposerDecision } from "../composerDecision";

vi.mock("../core", () => ({
  controllerBaseUrl: "https://controller.test",
  runtimeControllerEnabled: true,
  readControllerApiError: async (response: Response, fallback: string) => ({
    message: `${fallback} (${response.status}): ${await response.text()}`, code: null, details: null,
  }),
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

const group = {
  ...draft,
  prefix: "how many custmoers signed up last week",
  suffix: "",
  candidates: ["UI designer", "Database engineer"],
};

const first = { decision: "send", prefix: group.prefix, recipient: 1, intent: "request" };
const second = { prefix: "make a café heading  in Spanish 🐙", recipient: 0, intent: "request" };
const third = { prefix: "how do joins work", recipient: 1, intent: "request" };
const stream = {
  ...group, wholeRequest: false, classifyIntent: true, multiRequest: true,
  prefix: first.prefix + "   " + second.prefix + "  " + third.prefix + " incomplete",
};
const fixedPrediction = { ...draft, prefix: "what time is it in", suffix: "", classifyIntent: true, predict: true };
const groupPrediction = { ...stream, predict: true };
const confirmation = { ...stream, multiRequest: false, confirmPrefix: first.prefix, confirmRecipient: first.recipient };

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

  it.each([
    [draft, { prefix: "make a trvael page", intent: "request" }],
    [{ ...draft, prefix: "could you cut the length in half", suffix: "", wholeRequest: true },
      { prefix: "could you cut the length in half", intent: "revision" }],
    [{ ...group, wholeRequest: true }, { prefix: group.prefix, recipient: 1, intent: "request" }],
    [{ ...group, prefix: "en tres líneas mejor  why is the query slow", wholeRequest: false },
      { prefix: "en tres líneas mejor", recipient: 0, intent: "revision" }],
  ] as const)("returns intent for the exact approved words and recipient in one call (%#)", async (request, choice) => {
    const reply = { decision: "send", ...choice };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(reply));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision({ ...request, classifyIntent: true })).toEqual(reply);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ classifyIntent: true, prefix: request.prefix });
  });

  it("fails closed on missing, invalid or conflicting intent without retrying", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const invalid = [
      {}, { intent: null }, { intent: "Revision" }, { intent: "queue" }, { intent: ["request"] },
      { intent: "revision", action: "queue" }, { intent: "request", runId: "another-turn" },
    ];
    for (const fields of invalid) {
      fetch.mockResolvedValueOnce(Response.json({ decision: "send", prefix: group.prefix, recipient: 1, ...fields }));
      expect(await requestComposerDecision({ ...group, classifyIntent: true })).toEqual({ decision: "unavailable" });
    }
    expect(fetch).toHaveBeenCalledTimes(invalid.length);
  });

  it("omits a disabled opt-in and refuses an unsolicited intent", async () => {
    const reply = { decision: "send", prefix: "make a trvael page" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(reply))
      .mockResolvedValueOnce(Response.json({ ...reply, intent: "revision" }));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision({ ...draft, classifyIntent: false })).toEqual(reply);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).not.toHaveProperty("classifyIntent");
    expect(await requestComposerDecision(draft)).toEqual({ decision: "unavailable" });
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

  it("binds the whole original request to the selected roster index, even with a default", async () => {
    const { prefix, candidates } = group;
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ decision: "send", prefix, recipient: 1 }))
      .mockResolvedValueOnce(Response.json({ decision: "send", prefix, recipient: 0 }))
      .mockResolvedValueOnce(Response.json({ decision: "clarify" }));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision({ ...group, defaultCandidate: 0 })).toEqual({ decision: "send", prefix, recipient: 1 });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ candidates, defaultCandidate: 0 });
    expect(await requestComposerDecision(group)).toEqual({ decision: "send", prefix, recipient: 0 });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).not.toHaveProperty("defaultCandidate");
    expect(await requestComposerDecision(group)).toEqual({ decision: "clarify" });
  });

  it.each(["  why is the café  qurey slow 🐙?", "how many orders are duplicates"])(
    "accepts the exact first request %s and its recipient in one opt-in check", async first => {
      const request = { ...group, prefix: first + "  what colour would work", wholeRequest: false };
      const reply = { decision: "send", prefix: first, recipient: 1 };
      const fetch = vi.fn().mockResolvedValueOnce(Response.json(reply));
      vi.stubGlobal("fetch", fetch);
      expect(await requestComposerDecision(request)).toEqual(reply);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
        prefix: request.prefix, wholeRequest: false, candidates: group.candidates,
      });
    },
  );

  it("requires explicit opt-in and an empty suffix for shorter routed requests", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const request of [group, { ...group, wholeRequest: true }, { ...group, wholeRequest: false, suffix: " also" }]) {
      fetch.mockResolvedValueOnce(Response.json({ decision: "send", prefix: "how many custmoers signed up", recipient: 1 }));
      expect(await requestComposerDecision(request)).toEqual({ decision: "unavailable" });
    }
  });

  it("binds up to three consecutive exact requests and leaves unfinished words out", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const reply of [first, { ...first, additional: [second] }, { ...first, additional: [second, third] }]) {
      fetch.mockResolvedValueOnce(Response.json(reply));
      expect(await requestComposerDecision(stream)).toEqual(reply);
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      prefix: stream.prefix, candidates: stream.candidates, multiRequest: true, classifyIntent: true, wholeRequest: false,
    });
  });

  it("rejects the entire batch for any invalid segment, gap, overlap or extra field", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const additional of [
      null, [], {}, [null], [second, third, third], [third], [second, second],
      ...[
        { prefix: "" }, { prefix: " " + second.prefix }, { prefix: "make a café heading in Spanish 🐙" },
        { prefix: "make a café heading  in Span" }, { prefix: second.prefix + " " }, { prefix: stream.recent },
        { recipient: undefined }, { recipient: "0" }, { recipient: 2 }, { recipient: -1 }, { recipient: 0.1 },
        { intent: undefined }, { intent: "steer" }, { action: "queue" },
      ].map(fields => [{ ...second, ...fields }]),
      [second, { ...third, prefix: "how do joins wor" }], [second, { ...third, recipient: null }],
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...first, additional }));
      expect(await requestComposerDecision(stream)).toEqual({ decision: "unavailable" });
    }
  });

  it("only accepts revisions as standalone decisions", async () => {
    const revision = { ...first, intent: "revision" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(revision))
      .mockResolvedValueOnce(Response.json({ ...revision, additional: [second] }))
      .mockResolvedValueOnce(Response.json({ ...first, additional: [{ ...second, intent: "revision" }] }));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision(stream)).toEqual(revision);
    expect(await requestComposerDecision(stream)).toEqual({ decision: "unavailable" });
    expect(await requestComposerDecision(stream)).toEqual({ decision: "unavailable" });
  });

  it("never opts into batches outside intent-classified joint checks or accepts unsolicited segments", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const fields of [
      { wholeRequest: true }, { wholeRequest: undefined }, { candidates: undefined }, { suffix: " context" },
      { classifyIntent: false }, { multiRequest: false }, { multiRequest: undefined },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...first, additional: [second] }));
      expect(await requestComposerDecision({ ...stream, ...fields })).toEqual({ decision: "unavailable" });
      expect(JSON.parse(fetch.mock.lastCall![1].body)).not.toHaveProperty("multiRequest");
    }
  });

  it("discards the whole response if the roster changes during inference", async () => {
    const candidates = [...group.candidates];
    vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(async () => {
      candidates.reverse();
      return Response.json({ ...first, additional: [second, third] });
    }));
    expect(await requestComposerDecision({ ...stream, candidates })).toEqual({ decision: "unavailable" });
  });

  it("confirms only the previewed text and recipient using the actual continuation", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const single = { ...draft, prefix: second.prefix + "  " + third.prefix, suffix: "", classifyIntent: true, confirmPrefix: second.prefix };
    const solo = { decision: "send", prefix: second.prefix, intent: "request" };
    for (const [request, reply] of [[confirmation, first], [single, solo]] as const) {
      fetch.mockResolvedValueOnce(Response.json(reply));
      expect(await requestComposerDecision(request)).toEqual(reply);
      const body = JSON.parse(fetch.mock.lastCall![1].body);
      expect(body).toMatchObject({ prefix: request.prefix, confirmPrefix: reply.prefix, classifyIntent: true });
      expect(body.confirmRecipient).toBe("recipient" in reply ? reply.recipient : undefined);
      expect(body).not.toHaveProperty("multiRequest");
      expect(body).not.toHaveProperty("predict");
    }
    for (const reply of [
      { decision: "wait" }, { decision: "clarify" }, { ...first, recipient: 0 },
      { ...first, intent: "revision" }, { ...first, prefix: stream.prefix },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(reply));
      expect(await requestComposerDecision(confirmation)).toEqual({ decision: "wait" });
    }
    for (const extra of [{ additional: [second] }, { prediction: { insert: " more" } }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...first, ...extra }));
      expect(await requestComposerDecision(confirmation)).toEqual({ decision: "unavailable" });
    }
  });

  it("skips confirmation without an exact earlier cut, a new word and the same routing mode", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const fields of [
      { confirmPrefix: undefined }, { confirmPrefix: "" }, { confirmPrefix: "how man" },
      { confirmPrefix: first.prefix + " " }, { confirmPrefix: "How many" }, { prefix: first.prefix + "   " },
      { confirmRecipient: undefined }, { confirmRecipient: 0.5 }, { confirmRecipient: 2 },
      { candidates: undefined }, { wholeRequest: undefined }, { wholeRequest: true },
      { classifyIntent: false }, { suffix: " context" }, { predict: true }, { multiRequest: true },
    ]) {
      expect(await requestComposerDecision({ ...confirmation, ...fields })).toEqual({ decision: "unavailable" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retries only unsupported confirmation fields and checks the same cut on older controllers", async () => {
    const unsupported = (key: string) => new Response(
      "Failed to deserialize the JSON body into the target type: unknown field `" + key + "`", { status: 422 },
    );
    const fetch = vi.fn()
      .mockResolvedValueOnce(unsupported("confirmPrefix"))
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(unsupported("confirmRecipient"))
      .mockResolvedValueOnce(Response.json({ ...first, recipient: 0 }))
      .mockResolvedValueOnce(unsupported("predict"))
      .mockRejectedValueOnce(new Error("network"));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision(confirmation)).toEqual(first);
    const { confirmPrefix, confirmRecipient, ...rest } = JSON.parse(fetch.mock.calls[0][1].body);
    expect(confirmPrefix).toBe(first.prefix);
    expect(confirmRecipient).toBe(first.recipient);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual(rest);
    expect(await requestComposerDecision(confirmation)).toEqual({ decision: "wait" });
    expect(await requestComposerDecision(confirmation)).toEqual({ decision: "unavailable" });
    expect(await requestComposerDecision(confirmation)).toEqual({ decision: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("discards a stale confirmation before using the fallback or accepting the receipt", async () => {
    const candidates = [...group.candidates];
    const abort = new AbortController();
    const fetch = vi.fn()
      .mockImplementationOnce(async () => {
        candidates.reverse();
        return new Response("Failed to deserialize the JSON body: unknown field `confirmPrefix`", { status: 422 });
      })
      .mockImplementationOnce(async () => {
        abort.abort();
        return Response.json(first);
      });
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision({ ...confirmation, candidates })).toEqual({ decision: "unavailable" });
    expect(await requestComposerDecision({ ...confirmation, signal: abort.signal })).toEqual({ decision: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("only falls back on an old controller's explicit rejection of multiRequest before inference", async () => {
    const unsupported = "Failed to deserialize the JSON body into the target type: multiRequest: unknown field `multiRequest`";
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(unsupported, { status: 422 }))
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(new Response(unsupported, { status: 500 }))
      .mockResolvedValueOnce(new Response("invalid request", { status: 422 }))
      .mockResolvedValueOnce(Response.json({ decision: "unavailable", reason: "rate_limited" }));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision(stream)).toEqual(first);
    const { multiRequest, ...rest } = JSON.parse(fetch.mock.calls[0][1].body);
    expect(multiRequest).toBe(true);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual(rest);
    expect(await requestComposerDecision(stream)).toEqual({ decision: "unavailable" });
    expect(await requestComposerDecision(stream)).toEqual({ decision: "unavailable" });
    expect(await requestComposerDecision(stream)).toEqual({ decision: "unavailable", reason: "rate_limited" });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("keeps a display-only prediction distinct from a request plan for the exact unfinished tail", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const insert = " Paris";
    const plan = { insert, intent: "request" };
    const routed = { ...plan, recipient: 0 };
    for (const [request, reply] of [
      [fixedPrediction, { decision: "wait", prediction: { insert } }],
      [fixedPrediction, { decision: "wait", prediction: plan }],
      [groupPrediction, { decision: "wait", prediction: { insert } }],
      [groupPrediction, { decision: "wait", prediction: routed }],
      [groupPrediction, { ...first, prediction: { insert } }],
      [groupPrediction, { ...first, additional: [second, third], prediction: routed }],
      [{ ...fixedPrediction, prefix: "compare both what time is it in" },
        { decision: "send", prefix: "compare both", intent: "request", prediction: plan }],
    ] as const) {
      fetch.mockResolvedValueOnce(Response.json(reply));
      expect(await requestComposerDecision(request)).toEqual(reply);
      expect(JSON.parse(fetch.mock.lastCall![1].body)).toMatchObject({ predict: true, classifyIntent: true, prefix: request.prefix });
    }
  });

  it("rejects guesses about an absent tail, a revision, or an unauthorized recipient", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const prediction = { insert: " more", recipient: 1, intent: "request" };
    for (const [request, reply] of [
      [fixedPrediction, { decision: "wait", prediction }],
      [groupPrediction, { decision: "wait", prediction, action: "send" }],
      [groupPrediction, { decision: "clarify", prediction }],
      [groupPrediction, { ...first, intent: "revision", prediction }],
      [{ ...groupPrediction, prefix: first.prefix }, { ...first, prediction }],
      [{ ...groupPrediction, prefix: first.prefix + "  " + second.prefix + "  " }, { ...first, additional: [second], prediction }],
      [{ ...fixedPrediction, prefix: "   " }, { decision: "wait", prediction: { insert: "a new message" } }],
      [{ ...fixedPrediction, prefix: "do it.more" },
        { decision: "send", prefix: "do it.", intent: "request", prediction: { insert: " words" } }],
    ] as const) {
      fetch.mockResolvedValueOnce(Response.json(reply));
      expect(await requestComposerDecision(request)).toEqual({ decision: "unavailable" });
    }
    for (const invalid of [
      null, [], {}, "text", { insert: 0 }, { insert: " more", recipient: 1 }, { insert: " more", intent: "request" },
      { ...prediction, intent: "revision" }, { ...prediction, recipient: -1 }, { ...prediction, recipient: 2 },
      { ...prediction, recipient: "0" }, { ...prediction, intent: null }, { ...prediction, runId: "another" },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...first, prediction: invalid }));
      expect(await requestComposerDecision(groupPrediction)).toEqual({ decision: "unavailable" });
    }
  });

  it("screens the complete original draft plus insertion and counts Unicode characters", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const check = (prefix: string, insert: string) => {
      fetch.mockResolvedValueOnce(Response.json({ decision: "wait", prediction: { insert } }));
      return requestComposerDecision({ ...fixedPrediction, prefix });
    };
    const largest = "🙂".repeat(120);
    expect(await check("🐙".repeat(1880), largest)).toEqual({ decision: "wait", prediction: { insert: largest } });
    expect(await check("🐙".repeat(1881), largest)).toEqual({ decision: "unavailable" });
    expect(await check("my pass", "word=fixture")).toEqual({ decision: "unavailable" });
    for (const insert of [
      "", "  ", largest + "a", " \nmore", "a\tb", "a\u2028b", "a\u2029b", "\u200bmore", "a\ud800",
      "@agent", "＠agent", "﹫agent", " `code`", "https://a:b@host", " x".repeat(61),
    ]) {
      expect(await check(fixedPrediction.prefix, insert)).toEqual({ decision: "unavailable" });
    }
  });

  it("never requests or accepts predictions for an ineligible or unrequested mode", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const fields of [
      { wholeRequest: true }, { wholeRequest: undefined }, { suffix: " context" }, { classifyIntent: false },
      { predict: false }, { predict: undefined },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ decision: "wait", prediction: { insert: " more" } }));
      expect(await requestComposerDecision({ ...groupPrediction, ...fields })).toEqual({ decision: "unavailable" });
      expect(JSON.parse(fetch.mock.lastCall![1].body)).not.toHaveProperty("predict");
    }
  });

  it("drops only unsupported prediction on an explicit schema rejection, never retries a model result", async () => {
    const unsupported = "Failed to deserialize the JSON body into the target type: predict: unknown field `predict`";
    const batch = { ...first, additional: [second] };
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(unsupported, { status: 422 }))
      .mockResolvedValueOnce(Response.json(batch))
      .mockResolvedValueOnce(new Response(unsupported, { status: 500 }))
      .mockResolvedValueOnce(new Response("other", { status: 422 }))
      .mockResolvedValueOnce(Response.json({ decision: "wait" }));
    vi.stubGlobal("fetch", fetch);
    expect(await requestComposerDecision(groupPrediction)).toEqual(batch);
    const { predict, ...rest } = JSON.parse(fetch.mock.calls[0][1].body);
    expect(predict).toBe(true);
    expect(rest.multiRequest).toBe(true);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual(rest);
    expect(await requestComposerDecision(groupPrediction)).toEqual({ decision: "unavailable" });
    expect(await requestComposerDecision(groupPrediction)).toEqual({ decision: "unavailable" });
    expect(await requestComposerDecision(groupPrediction)).toEqual({ decision: "wait" });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("only accepts exact word ends and valid recipients when routing and splitting together", async () => {
    const request = { ...group, prefix: "explain e.g.  how much is 2+3", wholeRequest: false };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const send = { decision: "send", recipient: 0, prefix: "explain e.g." };
    for (const prefix of ["explain e.", "explain e.g. ", "explai", "Explain e.g.", group.recent, ""]) {
      fetch.mockResolvedValueOnce(Response.json({ ...send, prefix }));
      expect(await requestComposerDecision(request)).toEqual({ decision: "unavailable" });
    }
    for (const recipient of [undefined, -1, 2, "0"]) {
      fetch.mockResolvedValueOnce(Response.json({ ...send, recipient }));
      expect(await requestComposerDecision(request)).toEqual({ decision: "unavailable" });
    }
    fetch.mockResolvedValueOnce(Response.json({ ...send, prefix: request.prefix }));
    expect(await requestComposerDecision(request)).toEqual({ ...send, prefix: request.prefix });
  });

  it("refuses partial requests, guessed recipients and mismatched response modes", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const send = { decision: "send", prefix: group.prefix, recipient: 0 };
    for (const recipient of [undefined, null, "0", -1, 0.5, 2]) {
      fetch.mockResolvedValueOnce(Response.json({ ...send, recipient }));
      expect(await requestComposerDecision({ ...group, defaultCandidate: 0 })).toEqual({ decision: "unavailable" });
    }
    fetch.mockResolvedValueOnce(Response.json({ ...send, prefix: "how many custmoers signed up" }));
    expect(await requestComposerDecision(group)).toEqual({ decision: "unavailable" });
    for (const result of [{ ...send, prefix: draft.prefix }, { decision: "clarify" }]) {
      fetch.mockResolvedValueOnce(Response.json(result));
      expect(await requestComposerDecision(draft)).toEqual({ decision: "unavailable" });
    }
  });

  it("skips invalid rosters and defaults and counts Unicode code points", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ decision: "wait" }));
    vi.stubGlobal("fetch", fetch);
    for (const candidates of [
      [], ["solo"], Array(13).fill("writer"), ["a", " "], ["a", "b\n"], ["a", "🙂".repeat(161)],
    ]) {
      expect(await requestComposerDecision({ ...group, candidates })).toEqual({ decision: "unavailable" });
    }
    for (const defaultCandidate of [-1, 0.5, 2]) {
      expect(await requestComposerDecision({ ...group, defaultCandidate })).toEqual({ decision: "unavailable" });
    }
    expect(await requestComposerDecision({ ...draft, defaultCandidate: 0 })).toEqual({ decision: "unavailable" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await requestComposerDecision({ ...group, candidates: ["a", "🙂".repeat(160)] })).toEqual({ decision: "wait" });
  });

  it("rejects a reply if the candidate order changed in flight", async () => {
    const candidates = [...group.candidates];
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ decision: "send", prefix: group.prefix, recipient: 1 }));
    vi.stubGlobal("fetch", fetch);
    const pending = requestComposerDecision({ ...group, candidates });
    candidates.reverse();
    expect(await pending).toEqual({ decision: "unavailable" });
    expect(JSON.parse(fetch.mock.calls[0][1].body).candidates).toEqual(group.candidates);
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
