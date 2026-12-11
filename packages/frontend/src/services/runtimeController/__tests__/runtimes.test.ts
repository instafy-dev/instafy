import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  committedRuntimeStop,
  ensureRuntime,
  fetchRuntimeStatus,
  removeRuntime,
  runtimeStopRefused,
  startRuntime,
  stopRuntime,
} from "../runtimes";
import { ControllerApiError } from "../core";
import { CONTROLLER_READ_BUDGET_MS } from "../readBudget";

const { resolveContext, readError, reportNotFound } = vi.hoisted(() => ({
  resolveContext: vi.fn(),
  readError: vi.fn(),
  reportNotFound: vi.fn(),
}));
vi.mock("../projectNotFound", () => ({ reportControllerProjectNotFound: reportNotFound }));
vi.mock("../core", async () => ({
  // The error type and the reading of an error answer are the real ones.
  ...(await vi.importActual<typeof import("../core")>("../core")),
  runtimeControllerEnabled: true,
  resolveControllerRequestContext: resolveContext,
  readControllerError: readError,
  coerceControllerRuntimeIdleTtlSeconds: () => 600,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const context = { baseUrl: "https://controller.test", accessToken: "inert-session" };
const snapshot = {
  runtimes: [{ runtimeId: "runtime-1", runtimeImage: " image@sha256:example " }],
  preferredRuntimeId: "runtime-1",
};

describe("fetchRuntimeStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resolveContext.mockResolvedValue(context);
    readError.mockResolvedValue("Runtime status unavailable");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(snapshot))));
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the authenticated status response and disposes its deadline", async () => {
    await expect(fetchRuntimeStatus({ projectId: "project/one", accessToken: "provided-session" })).resolves.toEqual({
      ...snapshot,
      runtimes: [{ ...snapshot.runtimes[0], runtimeImage: "image@sha256:example" }],
      // An older controller sends no browser-host policy.
      sharedBrowserHostPolicy: null,
    });
    expect(resolveContext).toHaveBeenCalledWith("provided-session");
    expect(fetch).toHaveBeenCalledWith("https://controller.test/projects/project%2Fone/runtime/status", {
      headers: { authorization: "Bearer inert-session" },
      signal: expect.any(AbortSignal),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the skill packs a runtime installs, well-formed entries only", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
      preferredRuntimeId: null,
      runtimes: [
        { runtimeId: "packs", skillPacks: [
          { name: "interactive-map", version: "0.1.4", title: "Interactive map sites", summary: "Interactive maps, trips and place lookups" },
          { name: "Not A Name", version: "1.0.0" },
          { name: "no-version" },
          { name: "interactive-map", version: "9.9.9" },
          { name: "plain", version: "2.0.0", title: "\u0007" },
        ] },
        { runtimeId: "older" },
        { runtimeId: "odd", skillPacks: "interactive-map" },
      ],
    })));
    const result = await fetchRuntimeStatus({ projectId: "project-1" });
    expect(result?.runtimes.map((entry) => entry.skillPacks ?? null)).toEqual([
      [
        { name: "interactive-map", version: "0.1.4", title: "Interactive map sites", summary: "Interactive maps, trips and place lookups" },
        { name: "plain", version: "2.0.0", title: null, summary: null },
      ],
      null,
      null,
    ]);
  });

  it("reads the browser-host policy and keeps only the known host shape on entries", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
      preferredRuntimeId: null,
      sharedBrowserHostPolicy: "covered",
      runtimes: [
        { runtimeId: "host", sharedBrowserHost: { version: 1, mode: "lazy" } },
        { runtimeId: "future", sharedBrowserHost: { version: 2, mode: "lazy" } },
        { runtimeId: "plain" },
      ],
    })));
    const result = await fetchRuntimeStatus({ projectId: "project-1" });
    expect(result?.sharedBrowserHostPolicy).toBe("covered");
    expect(result?.runtimes.map((entry) => entry.sharedBrowserHost ?? null)).toEqual([
      { version: 1, mode: "lazy" },
      null,
      null,
    ]);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ runtimes: [], sharedBrowserHostPolicy: "sometimes" })));
    expect((await fetchRuntimeStatus({ projectId: "project-1" }))?.sharedBrowserHostPolicy).toBeNull();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ runtimes: [], sharedBrowserHostPolicy: "off" })));
    expect((await fetchRuntimeStatus({ projectId: "project-1" }))?.sharedBrowserHostPolicy).toBe("off");
  });

  it.each(["off", undefined, "sometimes"])(
    "drops a host marker unless the space is covered (policy %s)",
    async (policy) => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
        preferredRuntimeId: null,
        ...(policy === undefined ? {} : { sharedBrowserHostPolicy: policy }),
        runtimes: [{ runtimeId: "host", sharedBrowserHost: { version: 1, mode: "lazy" } }],
      })));
      const result = await fetchRuntimeStatus({ projectId: "project-1" });
      expect(result?.runtimes[0]?.sharedBrowserHost).toBeUndefined();
    },
  );

  it.each(["credentials", "request", "success body", "error body"])(
    "settles a stalled %s so browser discovery and refresh can retry",
    async (phase) => {
      const stalled = new Promise<never>(() => {});
      const json = vi.fn(() => stalled);
      if (phase === "credentials") resolveContext.mockReturnValueOnce(stalled);
      if (phase === "request") vi.mocked(fetch).mockReturnValueOnce(stalled);
      if (phase === "success body") vi.mocked(fetch).mockResolvedValueOnce(Object.assign(new Response("{}"), { json }));
      if (phase === "error body") {
        vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 503 }));
        readError.mockReturnValueOnce(stalled);
      }

      const request = fetchRuntimeStatus({ projectId: "project-1", quietOnAbort: true });
      await vi.advanceTimersByTimeAsync(0);
      if (phase === "success body") expect(json).toHaveBeenCalledOnce();
      if (phase === "error body") expect(readError).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(CONTROLLER_READ_BUDGET_MS);
      await expect(request).resolves.toBeNull();
      expect(console.warn).toHaveBeenCalledWith("[runtime-controller] fetchRuntimeStatus error:", "Controller read timed out.");
      expect(vi.getTimerCount()).toBe(0);
      if (phase === "credentials") expect(fetch).not.toHaveBeenCalled();
      else expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);

      // A later refresh gets a fresh budget and can recover normally.
      await expect(fetchRuntimeStatus({ projectId: "project-1" })).resolves.toMatchObject({ preferredRuntimeId: "runtime-1" });
    },
  );

  it("uses one deadline across credentials and response body", async () => {
    const credentials = deferred<typeof context>();
    const body = deferred<typeof snapshot>();
    const json = vi.fn(() => body.promise);
    resolveContext.mockReturnValueOnce(credentials.promise);
    vi.mocked(fetch).mockResolvedValueOnce(Object.assign(new Response("{}"), { json }));
    const request = fetchRuntimeStatus({ projectId: "project-1" });
    await vi.advanceTimersByTimeAsync(CONTROLLER_READ_BUDGET_MS - 1);
    credentials.resolve(context);
    await vi.advanceTimersByTimeAsync(0);
    expect(json).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(request).resolves.toBeNull();
    body.resolve(snapshot);
  });

  it("does not start a late request after cancellation during credential resolution", async () => {
    const credentials = deferred<typeof context>();
    resolveContext.mockReturnValueOnce(credentials.promise);
    const abort = new AbortController();
    const request = fetchRuntimeStatus({ projectId: "project-1", signal: abort.signal, quietOnAbort: true });
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await expect(request).resolves.toBeNull();
    credentials.resolve(context);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a late body after the caller cancels", async () => {
    const body = deferred<typeof snapshot>();
    const json = vi.fn(() => body.promise);
    vi.mocked(fetch).mockResolvedValueOnce(Object.assign(new Response("{}"), { json }));
    const abort = new AbortController();
    const request = fetchRuntimeStatus({ projectId: "project-1", signal: abort.signal, quietOnAbort: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(json).toHaveBeenCalledOnce();
    abort.abort();
    await expect(request).resolves.toBeNull();
    body.resolve(snapshot);
    expect(console.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a space the controller no longer finds, so its access is checked again", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 404 }));
    await expect(fetchRuntimeStatus({ projectId: "project-1" })).resolves.toBeNull();
    expect(reportNotFound).toHaveBeenCalledExactlyOnceWith("project-1");

    reportNotFound.mockClear();
    vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 503 }));
    await expect(fetchRuntimeStatus({ projectId: "project-1" })).resolves.toBeNull();
    expect(reportNotFound).not.toHaveBeenCalled();
  });

  it("keeps pre-canceled and signed-out reads empty without an HTTP request", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(fetchRuntimeStatus({ projectId: "project-1", signal: abort.signal })).resolves.toBeNull();
    expect(resolveContext).not.toHaveBeenCalled();
    resolveContext.mockResolvedValueOnce({ ...context, accessToken: null });
    await expect(fetchRuntimeStatus({ projectId: "project-1" })).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("ensureRuntime", () => {
  const ensured = { runtime_id: "runtime-2", leaseId: "lease-2", status: "requested", provider: "instafy-cloud" };

  beforeEach(() => {
    resolveContext.mockResolvedValue(context);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(ensured))));
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  function sentBodies() {
    return vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  }

  it("asks the controller to replace a stalled launch only when told to", async () => {
    await ensureRuntime({ projectId: "project-1", provider: "instafy-cloud", replaceStalledLaunch: true });
    await ensureRuntime({ projectId: "project-1", provider: "instafy-cloud", replaceStalledLaunch: false });
    await ensureRuntime({ projectId: "project-1", provider: "instafy-cloud" });

    expect(fetch).toHaveBeenCalledWith("https://controller.test/runtime/ensure", expect.objectContaining({ method: "POST" }));
    const [replace, plainFalse, plain] = sentBodies();
    expect(replace).toMatchObject({ project_id: "project-1", replaceStalledLaunch: true });
    // Older controllers see exactly the body they always did.
    expect(plainFalse).not.toHaveProperty("replaceStalledLaunch");
    expect(plain).not.toHaveProperty("replaceStalledLaunch");
    expect(plain).toEqual(plainFalse);
  });

  it("forwards the flag from a Machines start, which ensures with the runtime id", async () => {
    await expect(
      startRuntime({ projectId: "project-1", runtimeId: "runtime-1", replaceStalledLaunch: true }),
    ).resolves.toBe(true);
    await startRuntime({ projectId: "project-1", runtimeId: "runtime-1" });
    await startRuntime({ projectId: "project-1", runtimeId: "runtime-1", metadata: { sizeId: "boost" } });

    const [replace, plain, sized] = sentBodies();
    expect(replace).toMatchObject({ runtime_id: "runtime-1", provider: "instafy-cloud", replaceStalledLaunch: true });
    expect(plain).toMatchObject({ runtime_id: "runtime-1" });
    expect(plain).not.toHaveProperty("replaceStalledLaunch");
    expect(plain).not.toHaveProperty("metadata");
    expect(sized).toMatchObject({ runtime_id: "runtime-1", metadata: { sizeId: "boost" } });
  });
});

describe("stopRuntime", () => {
  beforeEach(() => {
    resolveContext.mockResolvedValue(context);
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  function answer(body: unknown) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body))));
  }

  it("returns what the stop's flush did to keep the workspace's work", async () => {
    answer({
      ok: true,
      status_changed: true,
      flush: { status: "flushed", unpushedRefs: 1, unpushedRefNames: ["refs/instafy/local-recovery/unsaved-1"] },
    });
    await expect(stopRuntime({ runtimeId: "runtime-1", reason: "user_stop" })).resolves.toEqual({
      flush: { status: "flushed", unpushedRefs: 1, error: null },
    });
    expect(fetch).toHaveBeenCalledWith("https://controller.test/runtime/stop", expect.objectContaining({ method: "POST" }));

    answer({ ok: true, status_changed: true, flush: { status: "failed", unpushedRefs: null, unpushedRefNames: [], error: "origin_timeout" } });
    await expect(stopRuntime({ runtimeId: "runtime-1" })).resolves.toEqual({
      flush: { status: "failed", unpushedRefs: null, error: "origin_timeout" },
    });
  });

  it("reports no flush from a controller that predates it, or an answer without a body", async () => {
    answer({ ok: true, status_changed: true });
    await expect(stopRuntime({ runtimeId: "runtime-1" })).resolves.toEqual({ flush: null });

    answer({ ok: true, flush: { unpushedRefs: 0 } });
    await expect(stopRuntime({ runtimeId: "runtime-1" })).resolves.toEqual({ flush: null });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await expect(stopRuntime({ runtimeId: "runtime-1" })).resolves.toEqual({ flush: null });
  });
});

describe("a stop that answers an error", () => {
  beforeEach(() => {
    resolveContext.mockResolvedValue(context);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  function answer(status: number, body: string) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
  }

  async function stopError(): Promise<unknown> {
    return stopRuntime({ runtimeId: "runtime-1", reason: "user_stop" }).then(
      () => {
        throw new Error("the stop resolved");
      },
      (error: unknown) => error,
    );
  }

  it("took effect when only the machine's release is still pending", async () => {
    // The controller had committed the quarantine: the machine is fenced off
    // and its running turn is back in the queue. The next ensure or a sweep
    // retries the release.
    answer(
      502,
      JSON.stringify({
        ok: false,
        status_changed: false,
        provider_release_attempted: true,
        provider_release_succeeded: false,
        skip_reason: "provider_cleanup_pending",
        flush: { status: "flushed", unpushedRefs: 0, unpushedRefNames: [] },
      }),
    );
    const error = await stopError();

    expect(error).toBeInstanceOf(ControllerApiError);
    expect(error).toMatchObject({
      status: 502,
      code: "provider_cleanup_pending",
      message: "runtime provider cleanup is still pending",
    });
    expect(committedRuntimeStop(error)).toEqual({ flush: { status: "flushed", unpushedRefs: 0, error: null } });
    expect(runtimeStopRefused(error)).toBe(false);

    answer(502, JSON.stringify({ ok: false, status_changed: false, skip_reason: "provider_cleanup_pending" }));
    expect(committedRuntimeStop(await stopError())).toEqual({ flush: null });
  });

  it("took effect when another stop released the same machine first", async () => {
    answer(409, JSON.stringify({ message: "runtime lease generation is no longer current" }));
    const error = await stopError();
    expect(committedRuntimeStop(error)).toEqual({ flush: null });
    expect(runtimeStopRefused(error)).toBe(false);
  });

  it("may have taken effect after a 5xx answer or none", async () => {
    for (const [status, body] of [
      // A proxy in front of the controller, not the controller's answer.
      [502, "<html>Bad Gateway</html>"],
      [502, JSON.stringify({ ok: false, status_changed: false })],
      [504, "<html>Gateway Timeout</html>"],
      [500, JSON.stringify({ message: "failed to finalize runtime stop" })],
    ] as const) {
      answer(status, body);
      const error = await stopError();
      expect(error, `${status} ${body}`).toBeInstanceOf(ControllerApiError);
      expect(committedRuntimeStop(error), `${status} ${body}`).toBeNull();
      expect(runtimeStopRefused(error), `${status} ${body}`).toBe(false);
    }

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    const unanswered = await stopError();
    expect(committedRuntimeStop(unanswered)).toBeNull();
    expect(runtimeStopRefused(unanswered)).toBe(false);
    expect(committedRuntimeStop(null)).toBeNull();
  });

  it("was refused, leaving the machine as it was, after any other 4xx answer", async () => {
    for (const [status, body] of [
      [409, JSON.stringify({ message: "provider-managed runtime is missing its active lease generation" })],
      [403, JSON.stringify({ message: "forbidden" })],
      [404, JSON.stringify({ message: "runtime not found" })],
    ] as const) {
      answer(status, body);
      const error = await stopError();
      expect(committedRuntimeStop(error), `${status} ${body}`).toBeNull();
      expect(runtimeStopRefused(error), `${status} ${body}`).toBe(true);
    }
  });
});

describe("removeRuntime", () => {
  beforeEach(() => {
    resolveContext.mockResolvedValue(context);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  function answer(status: number, body: string) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
  }

  async function removeError(): Promise<unknown> {
    return removeRuntime({ runtimeId: "runtime-1", reason: "user_remove" }).then(
      () => {
        throw new Error("the removal resolved");
      },
      (error: unknown) => error,
    );
  }

  it("returns what the removal's flush did to keep the workspace's work", async () => {
    answer(200, JSON.stringify({ ok: true, flush: { status: "flushed", unpushedRefs: 0, unpushedRefNames: [] } }));
    await expect(removeRuntime({ runtimeId: "runtime-1", reason: "user_remove" })).resolves.toEqual({
      flush: { status: "flushed", unpushedRefs: 0, error: null },
    });
    expect(fetch).toHaveBeenCalledWith(
      "https://controller.test/runtime/remove",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ runtimeId: "runtime-1", reason: "user_remove" }) }),
    );

    answer(200, JSON.stringify({ ok: true }));
    await expect(removeRuntime({ runtimeId: "runtime-1" })).resolves.toEqual({ flush: null });
  });

  it("took effect when only the machine's release is still pending", async () => {
    // The removal had fenced the machine off and put its turn back in the
    // queue; the runtime stays listed until a removal finishes.
    answer(502, JSON.stringify({ message: "runtime provider cleanup is still pending; retry removal" }));
    const error = await removeError();

    expect(error).toBeInstanceOf(ControllerApiError);
    expect(error).toMatchObject({
      status: 502,
      code: "provider_cleanup_pending",
      message: "runtime provider cleanup is still pending; retry removal",
    });
    expect(committedRuntimeStop(error)).toEqual({ flush: null });
  });

  it("took effect when another stop released the same machine first", async () => {
    answer(409, JSON.stringify({ message: "runtime lease generation is no longer current" }));
    expect(committedRuntimeStop(await removeError())).toEqual({ flush: null });
  });

  it("may have taken effect after a 5xx answer, and was refused after any other 4xx", async () => {
    for (const [status, body, refused] of [
      [409, JSON.stringify({ message: "provider-managed runtime is missing its active lease generation" }), true],
      [403, JSON.stringify({ message: "forbidden" }), true],
      [502, "<html>Bad Gateway</html>", false],
      [500, JSON.stringify({ message: "failed to commit runtime removal" }), false],
    ] as const) {
      answer(status, body);
      const error = await removeError();
      expect(error, `${status} ${body}`).toBeInstanceOf(ControllerApiError);
      expect(committedRuntimeStop(error), `${status} ${body}`).toBeNull();
      expect(runtimeStopRefused(error), `${status} ${body}`).toBe(refused);
    }
    // The person still reads the controller's own words.
    answer(500, JSON.stringify({ message: "failed to commit runtime removal" }));
    expect(await removeError()).toMatchObject({ message: "failed to commit runtime removal" });
  });
});
