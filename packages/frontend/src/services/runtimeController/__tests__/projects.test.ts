import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveControllerRequestContextMock = vi.hoisted(() => vi.fn());
const readControllerErrorMock = vi.hoisted(() => vi.fn());
const controllerRequestContextUserIdMock = vi.hoisted(() => vi.fn());
const controllerMockState = vi.hoisted(() => ({ enabled: true }));

vi.mock("../core", () => ({
  controllerBaseUrl: "http://controller.test",
  controllerRequestContextUserId: controllerRequestContextUserIdMock,
  normalizeUuidParam: (value: string | null | undefined) => value?.trim() || null,
  readControllerApiError: vi.fn(async (response: Response, fallback: string) => {
    const data = (await response.json().catch(() => null)) as
      | { message?: unknown; code?: unknown; details?: unknown }
      | null;
    return {
      status: response.status,
      message:
        typeof data?.message === "string" && data.message.trim().length > 0
          ? data.message.trim()
          : `${fallback} (${response.status})`,
      code:
        typeof data?.code === "string" && data.code.trim().length > 0
          ? data.code.trim()
          : null,
      details: data?.details ?? null,
      url: response.url,
    };
  }),
  readControllerError: readControllerErrorMock,
  resolveControllerRequestContext: resolveControllerRequestContextMock,
  get runtimeControllerEnabled() {
    return controllerMockState.enabled;
  },
}));

vi.mock("../logging", () => ({
  logControllerRequestError: vi.fn(),
}));

import {
  createControllerOrganization,
  createControllerProject,
  deleteControllerOrganization,
  deleteControllerProject,
  getControllerProjectSummaryResult,
  importGithubProject,
  listControllerProjects,
  listControllerProjectsResult,
  listControllerOrganizations,
  listControllerOrgMembers,
  listControllerProjectMembers,
  pickDefaultSpaceOrg,
  updateControllerProjectIdentity,
} from "../projects";

const defaultRequestContext = Object.freeze({
  baseUrl: "http://controller.test",
  accessToken: "token-123",
  credentialSource: "ambient" as const,
  generation: 1,
});

describe("space identity updates", () => {
  beforeEach(() => resetControllerMocks());
  afterEach(() => vi.unstubAllGlobals());
  it("preserves omitted fields and sends null to clear a selected value", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ projectId: "project-1", projectIcon: null, projectColor: "blue" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(updateControllerProjectIdentity({ projectId: "project-1", projectIcon: null })).resolves.toMatchObject({ projectIcon: null, projectColor: "blue" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ projectIcon: null });
    expect(fetchMock.mock.calls[0][0]).toBe("http://controller.test/projects/project-1");
    expect(fetchMock.mock.calls[0][1].method).toBe("PATCH");
  });
  it("rejects arbitrary styling and exposes failed saves instead of a success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: "Write access required" }), { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(updateControllerProjectIdentity({ projectId: "project-1", projectColor: "url(bad)" as never })).rejects.toThrow("Unsupported projectColor");
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(updateControllerProjectIdentity({ projectId: "project-1", projectColor: "blue" })).rejects.toThrow("Write access required");
  });
});

describe("space deletion", () => {
  const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
  beforeEach(() => resetControllerMocks());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("treats a space that is already gone as deleted, so a second delete is not a failure", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "project not found" }), { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(deleteControllerProject(PROJECT_ID)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `http://controller.test/projects/${PROJECT_ID}`,
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("still reports a delete the controller refused or could not finish", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const status of [403, 500]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: "no" }), { status }),
      ));
      await expect(deleteControllerProject(PROJECT_ID)).resolves.toBe(false);
    }
  });
});

describe("team deletion", () => {
  const ORG_ID = "22222222-2222-4222-8222-222222222222";
  beforeEach(() => resetControllerMocks());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("treats a team that is already gone as deleted, so a repeat delete is not a failure", async () => {
    for (const response of [
      new Response(null, { status: 204 }),
      new Response(JSON.stringify({ message: "organization not found" }), { status: 404 }),
    ]) {
      const fetchMock = vi.fn().mockResolvedValue(response);
      vi.stubGlobal("fetch", fetchMock);
      await expect(deleteControllerOrganization(ORG_ID)).resolves.toEqual({ status: "deleted" });
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        `http://controller.test/orgs/${ORG_ID}`,
        expect.objectContaining({ method: "DELETE" }),
      );
    }
  });

  it("passes on the controller's word when the spaces are deleted but the team is kept", async () => {
    const message = "This team's spaces are deleted, but some of their machines are still being released. Delete the team again in a few minutes to finish.";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message, code: "team_delete_incomplete" }), { status: 409 }),
    ));
    await expect(deleteControllerOrganization(ORG_ID)).resolves.toEqual({ status: "incomplete", message });
  });

  it("still reports a delete the controller refused or could not finish", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [status, body] of [
      [403, { message: "only owners can delete teams" }],
      [409, { message: "conflict", code: "something_else" }],
      [500, { message: "no" }],
    ] as const) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));
      await expect(deleteControllerOrganization(ORG_ID)).resolves.toEqual({ status: "failed" });
    }
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(deleteControllerOrganization(ORG_ID)).resolves.toEqual({ status: "failed" });
  });
});

function resetControllerMocks() {
  controllerMockState.enabled = true;
  resolveControllerRequestContextMock.mockReset();
  resolveControllerRequestContextMock.mockResolvedValue(defaultRequestContext);
  controllerRequestContextUserIdMock.mockReset();
  controllerRequestContextUserIdMock.mockReturnValue(null);
  readControllerErrorMock.mockReset();
  readControllerErrorMock.mockImplementation(
    async (response: Response, fallback: string) => {
      const data = (await response.json().catch(() => null)) as
        | { message?: unknown }
        | null;
      return typeof data?.message === "string" && data.message.trim().length > 0
        ? data.message.trim()
        : `${fallback} (${response.status})`;
    },
  );
}

describe("bounded project discovery reads", () => {
  const summaryUnavailable = { summary: null, notFound: false, forbidden: false, unauthorized: false };
  const reads = [
    { name: "all projects", read: (signal?: AbortSignal) => listControllerProjectsResult({ signal }), failure: { status: "error" } },
    { name: "organization projects", read: (signal?: AbortSignal) => listControllerProjectsResult({ orgId: "org-1", signal }), failure: { status: "error" } },
    { name: "organizations", read: (signal?: AbortSignal) => listControllerOrganizations({ signal }), failure: [] },
    { name: "project access", read: (signal?: AbortSignal) => getControllerProjectSummaryResult("project-1", { signal }), failure: summaryUnavailable },
  ];

  beforeEach(() => {
    resetControllerMocks();
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(reads)("cancels $name before credentials resolve without sending a late HTTP request", async ({ read }) => {
    let resolveContext!: (context: typeof defaultRequestContext) => void;
    resolveControllerRequestContextMock.mockReturnValue(new Promise((resolve) => { resolveContext = resolve; }));
    const caller = new AbortController();
    const removeListener = vi.spyOn(caller.signal, "removeEventListener");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const request = read(caller.signal);
    const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);

    caller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));

    resolveContext(defaultRequestContext);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(reads.flatMap((read) => ["credentials", "headers", "body"].map((stage) => ({ ...read, stage }))))(
    "bounds stalled $name $stage to ten seconds",
    async ({ read, failure, stage }) => {
      if (stage === "credentials") {
        resolveControllerRequestContextMock.mockReturnValue(new Promise(() => undefined));
      }
      const fetchMock = vi.fn().mockImplementation(() => stage === "headers"
        ? new Promise(() => undefined)
        : Promise.resolve({
          ok: true,
          status: 200,
          json: () => new Promise(() => undefined),
          text: () => new Promise(() => undefined),
        }));
      vi.stubGlobal("fetch", fetchMock);
      const request = read();
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(request).resolves.toEqual(failure);
      expect(vi.getTimerCount()).toBe(0);
      if (stage === "credentials") expect(fetchMock).not.toHaveBeenCalled();
      else expect(fetchMock.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
    },
  );

  it("returns forbidden access from headers without awaiting the error body", async () => {
    const cancelBody = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel: cancelBody }), { status: 403 })));
    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual({
      ...summaryUnavailable, forbidden: true,
    });
    expect(readControllerErrorMock).not.toHaveBeenCalled();
    expect(cancelBody).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains a known unauthorized result when its auth-recovery error read stalls", async () => {
    readControllerErrorMock.mockReturnValue(new Promise(() => undefined));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    const request = getControllerProjectSummaryResult("project-1");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(request).resolves.toEqual({ ...summaryUnavailable, unauthorized: true });
    expect(readControllerErrorMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("project access failure reasons", () => {
  const unavailable = { summary: null, notFound: false, forbidden: false, unauthorized: false };
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetControllerMocks();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function expectOneReason(reason: string) {
    expect(warn.mock.calls).toEqual([
      ["[runtime-controller] getControllerProjectSummary error:", reason],
    ]);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(defaultRequestContext.accessToken);
    expect(logged).not.toContain("postgres://");
  }

  it("names the HTTP status of an unavailable controller without logging its body", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ message: "postgres://admin:secret@db failed" }),
      { status: 503 },
    )));

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual(unavailable);
    expectOneReason("HTTP 503");
    expect(readControllerErrorMock).not.toHaveBeenCalled();
  });

  it("does not wait for a stalled error body before reporting the status", async () => {
    vi.useFakeTimers();
    const cancelBody = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(new ReadableStream({ cancel: cancelBody }), { status: 502 }),
    ));

    const request = getControllerProjectSummaryResult("project-1");
    await vi.advanceTimersByTimeAsync(0);
    expectOneReason("HTTP 502");
    await expect(request).resolves.toEqual(unavailable);
    expect(cancelBody).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("names the budget and the step a timeout interrupted", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, options: RequestInit) => {
      const signal = options.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }));

    const request = getControllerProjectSummaryResult("project-1");
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(request).resolves.toEqual(unavailable);
    expectOneReason("timed out after 10000 ms waiting for the response");
  });

  it.each([
    { body: "<html>Bad gateway</html>", reason: "malformed body: not JSON (HTTP 200)" },
    { body: "", reason: "malformed body: not JSON (HTTP 200)" },
    { body: JSON.stringify({ projectName: "No id" }), reason: "malformed body: no projectId (HTTP 200)" },
    { body: "null", reason: "malformed body: no projectId (HTTP 200)" },
  ])("names a malformed body without logging it: $reason", async ({ body, reason }) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200 })));

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual(unavailable);
    expectOneReason(reason);
  });

  it("names a network error by its type only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError(`Invalid header value "Bearer ${defaultRequestContext.accessToken}"`)),
    );

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual(unavailable);
    expectOneReason("network error waiting for the response (TypeError)");
  });

  it("names a body that fails midway as a network error, not a malformed body", async () => {
    const partialBody = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"projectId":"p'));
        stream.error(new TypeError(`network error for Bearer ${defaultRequestContext.accessToken}`));
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(partialBody, { status: 200 })));

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual(unavailable);
    expectOneReason("network error reading the response body (TypeError)");
  });

  it("names a stalled body by the step the timeout interrupted", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream(), { status: 200 })));

    const request = getControllerProjectSummaryResult("project-1");
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(request).resolves.toEqual(unavailable);
    expectOneReason("timed out after 10000 ms reading the response body");
  });

  it("names an unconfigured controller instead of failing silently", async () => {
    controllerMockState.enabled = false;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual(unavailable);
    expectOneReason("controller URL not configured");
    expect(resolveControllerRequestContextMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names a missing access token without sending a request", async () => {
    resolveControllerRequestContextMock.mockResolvedValue({ ...defaultRequestContext, accessToken: null });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual(unavailable);
    expectOneReason("no access token");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stays silent when the caller cancels", async () => {
    const caller = new AbortController();
    vi.stubGlobal("fetch", vi.fn((_url: string, options: RequestInit) => {
      const signal = options.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }));

    const request = getControllerProjectSummaryResult("project-1", { signal: caller.signal });
    const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" });
    await Promise.resolve();
    caller.abort();
    await rejected;
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("project and organization request contexts", () => {
  beforeEach(() => {
    resetControllerMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses one immutable context while implicitly creating an organization and project", async () => {
    const originatingContext = Object.freeze({
      baseUrl: "https://controller-a.test",
      accessToken: "account-a-token",
      credentialSource: "ambient" as const,
      generation: 11,
    });
    const switchedAccountContext = Object.freeze({
      baseUrl: "https://controller-b.test",
      accessToken: "account-b-token",
      credentialSource: "ambient" as const,
      generation: 12,
    });
    resolveControllerRequestContextMock
      .mockResolvedValueOnce(originatingContext)
      .mockResolvedValueOnce(switchedAccountContext);
    controllerRequestContextUserIdMock.mockImplementation((context: { accessToken: string | null }) =>
      context.accessToken === "account-a-token" ? "aaaaaaaa-0000-4000-8000-00000000000a" : null,
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ orgs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            orgId: "22222222-2222-4222-8222-222222222222",
            orgSlug: "account-a",
            orgName: "Account A",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            projectId: "11111111-1111-4111-8111-111111111111",
            projectName: "Context-bound project",
            orgId: "22222222-2222-4222-8222-222222222222",
            orgName: "Account A",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createControllerProject({ projectName: "Context-bound project" }),
    ).resolves.toMatchObject({
      projectId: "11111111-1111-4111-8111-111111111111",
      orgId: "22222222-2222-4222-8222-222222222222",
    });

    expect(resolveControllerRequestContextMock).toHaveBeenCalledTimes(1);
    expect(resolveControllerRequestContextMock).toHaveBeenCalledWith(null);
    expect(controllerRequestContextUserIdMock).toHaveBeenCalledWith(originatingContext);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0]).toEqual([
      "https://controller-a.test/orgs",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer account-a-token" }),
      }),
    ]);
    expect(fetchMock.mock.calls[1]).toEqual([
      "https://controller-a.test/orgs",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ authorization: "Bearer account-a-token" }),
      }),
    ]);
    expect(fetchMock.mock.calls[2]).toEqual([
      "https://controller-a.test/orgs/22222222-2222-4222-8222-222222222222/projects",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer account-a-token" }),
      }),
    ]);
  });

  it("routes a project-list 401 through the exact originating context", async () => {
    const response = new Response(JSON.stringify({ message: "session expired" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(listControllerProjects()).resolves.toEqual([]);

    expect(readControllerErrorMock).toHaveBeenCalledWith(
      response,
      "list projects failed",
      defaultRequestContext,
    );
  });

  it("keeps unauthorized, forbidden, and missing project responses distinct", async () => {
    const forbiddenResponse = new Response(JSON.stringify({ message: "forbidden" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    const unauthorizedResponse = new Response(
      JSON.stringify({ message: "session expired" }),
      {
        status: 401,
        headers: { "content-type": "application/json" },
      },
    );
    const missingResponse = new Response(JSON.stringify({ message: "missing" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(forbiddenResponse)
      .mockResolvedValueOnce(unauthorizedResponse)
      .mockResolvedValueOnce(missingResponse);
    vi.stubGlobal("fetch", fetchMock);

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual({
      summary: null,
      notFound: false,
      forbidden: true,
      unauthorized: false,
    });
    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual({
      summary: null,
      notFound: false,
      forbidden: false,
      unauthorized: true,
    });
    await expect(getControllerProjectSummaryResult("project-1")).resolves.toEqual({
      summary: null,
      notFound: true,
      forbidden: false,
      unauthorized: false,
    });

    expect(readControllerErrorMock).toHaveBeenCalledTimes(1);
    expect(readControllerErrorMock.mock.calls).toEqual([
      [unauthorizedResponse, "get project failed", defaultRequestContext],
    ]);
  });

  it("aborts a stalled project lookup as unavailable without reporting revoked access", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_url: string, options: RequestInit) => {
      requestSignal = options.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason), { once: true });
      });
    }));

    const result = getControllerProjectSummaryResult("project-1");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(requestSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toEqual({
      summary: null,
      notFound: false,
      forbidden: false,
      unauthorized: false,
    });
    expect(requestSignal?.aborted).toBe(true);
    expect(readControllerErrorMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline after a successful project lookup", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, options: RequestInit) => {
      requestSignal = options.signal as AbortSignal;
      return new Response(JSON.stringify({ projectId: "project-1", effectiveRole: "viewer" }));
    }));

    await expect(getControllerProjectSummaryResult("project-1")).resolves.toMatchObject({
      summary: { projectId: "project-1", effectiveRole: "viewer" },
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestSignal?.aborted).toBe(false);
  });
});

describe("space creation without a chosen team", () => {
  const OWNER_ID = "624ae065-1cfe-4a2b-9c3d-0123456789ab";
  const OTHER_USER_ID = "7f3e2d1c-0b9a-4876-a543-210fedcba987";
  const PERSONAL_TEAM = { id: "c8328c7e-0000-4000-8000-000000000001", slug: `user-${OWNER_ID}`, name: "Personal team", role: "owner" };
  const STRAY_PERSONAL = { id: "9da0f8e7-0000-4000-8000-000000000002", slug: "personal-1a2b3c4d", name: "Personal", role: "owner" };
  const ACME = { id: "acacacac-0000-4000-8000-000000000003", slug: "acme", name: "Acme", role: "owner" };
  const INVITED = { id: "bbbbbbbb-0000-4000-8000-000000000004", slug: "studio", name: "Studio", role: "builder" };
  // Another user's personal team the caller was added to as a co-owner.
  const CO_OWNED_PERSONAL = { id: "f0f0f0f0-0000-4000-8000-000000000007", slug: `user-${OTHER_USER_ID}`, name: "Personal team", role: "owner" };
  const SPACE_ID = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    resetControllerMocks();
    controllerRequestContextUserIdMock.mockReturnValue(OWNER_ID);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubController(orgList: Response | (() => never)) {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "http://controller.test/orgs" && (init?.method ?? "GET") === "GET") {
        return typeof orgList === "function" ? orgList() : orgList;
      }
      if (url === "http://controller.test/orgs" && init?.method === "POST") {
        return new Response(JSON.stringify({ orgId: "dddddddd-0000-4000-8000-000000000005", orgSlug: `user-${OWNER_ID}`, orgName: "Personal team" }), { status: 200 });
      }
      const orgId = url.match(/\/orgs\/([^/]+)\/projects$/)?.[1] ?? null;
      return new Response(JSON.stringify({ projectId: SPACE_ID, projectName: "My bookkeeping", orgId, orgName: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  const orgsResponse = (orgs: unknown[]) => new Response(JSON.stringify({ orgs }), { status: 200 });
  const listedOrgs = (fetchMock: ReturnType<typeof stubController>) =>
    fetchMock.mock.calls.filter(([url, init]) => url === "http://controller.test/orgs" && !init?.method);
  const postedOrgs = (fetchMock: ReturnType<typeof stubController>) =>
    fetchMock.mock.calls.filter(([url, init]) => url === "http://controller.test/orgs" && init?.method === "POST");

  it("puts a space from the Spaces page into the personal team the user already owns", async () => {
    // Production finding: the empty Spaces page sent its "Personal" heading
    // as the team name, and the controller minted a second personal team.
    const fetchMock = stubController(orgsResponse([PERSONAL_TEAM, INVITED]));

    await expect(
      createControllerProject({ projectType: "customer", projectName: "My bookkeeping", orgId: null, orgName: "Personal" }),
    ).resolves.toMatchObject({ projectId: SPACE_ID, orgId: PERSONAL_TEAM.id });

    expect(postedOrgs(fetchMock)).toEqual([]);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(`http://controller.test/orgs/${PERSONAL_TEAM.id}/projects`);
  });

  it("reuses the caller's own personal team wherever it is listed", async () => {
    const fetchMock = stubController(orgsResponse([CO_OWNED_PERSONAL, STRAY_PERSONAL, ACME, PERSONAL_TEAM]));

    await expect(createControllerProject({ projectType: "customer" })).resolves.toMatchObject({ orgId: PERSONAL_TEAM.id });
    expect(postedOrgs(fetchMock)).toEqual([]);
  });

  it.each([
    ["co-owns another user's personal team", () => orgsResponse([CO_OWNED_PERSONAL, INVITED])],
    ["owns a team merely named like a personal team", () => orgsResponse([STRAY_PERSONAL])],
    ["owns one other team, possibly by invitation", () => orgsResponse([ACME, INVITED])],
    ["owns no team", () => orgsResponse([INVITED])],
    ["owns only unrelated teams", () => orgsResponse([ACME, { ...ACME, id: "eeeeeeee-0000-4000-8000-000000000006", slug: "beta", name: "Beta" }])],
    ["cannot list teams", () => new Response(JSON.stringify({ message: "unavailable" }), { status: 503 })],
    ["gets an unreadable team list", () => new Response("not json", { status: 200 })],
  ])("asks the controller for the caller's personal team when the user %s", async (_label, orgList) => {
    // The controller pins the stored label to the caller's own user-<id>
    // slug, creating or reusing their personal team and nobody else's.
    const fetchMock = stubController(orgList());

    await expect(createControllerProject({ projectType: "customer", orgName: "Personal" })).resolves.toMatchObject({
      orgId: "dddddddd-0000-4000-8000-000000000005",
    });

    expect(postedOrgs(fetchMock).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ orgName: "Personal team" }]);
  });

  it("does not guess a team when the caller's id is unknown", async () => {
    controllerRequestContextUserIdMock.mockReturnValue(null);
    const fetchMock = stubController(orgsResponse([PERSONAL_TEAM, ACME]));

    await createControllerProject({ projectType: "customer" });

    expect(controllerRequestContextUserIdMock).toHaveBeenCalledWith(defaultRequestContext);
    expect(listedOrgs(fetchMock)).toEqual([]);
    expect(postedOrgs(fetchMock).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ orgName: "Personal team" }]);
  });

  it("keeps an explicitly named or slugged team without looking up existing ones", async () => {
    const fetchMock = stubController(orgsResponse([PERSONAL_TEAM]));

    await createControllerProject({ projectType: "customer", orgName: "Bookkeeping" });
    await createControllerProject({ projectType: "customer", orgSlug: "books", orgName: "Personal" });

    expect(listedOrgs(fetchMock)).toEqual([]);
    expect(postedOrgs(fetchMock).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { orgName: "Bookkeeping" },
      { orgSlug: "books", orgName: "Personal team" },
    ]);
  });

  it("only picks the personal team pinned to the caller's own id", () => {
    expect(pickDefaultSpaceOrg([PERSONAL_TEAM], OWNER_ID)).toEqual(PERSONAL_TEAM);
    expect(pickDefaultSpaceOrg([{ ...PERSONAL_TEAM, slug: PERSONAL_TEAM.slug.toUpperCase(), role: " Owner " }], OWNER_ID.toUpperCase()))
      .toMatchObject({ id: PERSONAL_TEAM.id });
    expect(pickDefaultSpaceOrg([CO_OWNED_PERSONAL], OWNER_ID)).toBeNull();
    expect(pickDefaultSpaceOrg([STRAY_PERSONAL], OWNER_ID)).toBeNull();
    expect(pickDefaultSpaceOrg([ACME], OWNER_ID)).toBeNull();
    expect(pickDefaultSpaceOrg([INVITED], OWNER_ID)).toBeNull();
    expect(pickDefaultSpaceOrg([{ ...PERSONAL_TEAM, role: "admin" }], OWNER_ID)).toBeNull();
    expect(pickDefaultSpaceOrg([PERSONAL_TEAM], null)).toBeNull();
    expect(pickDefaultSpaceOrg([], OWNER_ID)).toBeNull();
  });
});

describe("team creation", () => {
  beforeEach(() => resetControllerMocks());
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [{ created: true }, { created: true }],
    [{ created: false }, { created: false }],
    [{}, {}],
  ])("reports whether the controller created the team (%o)", async (flag, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      orgId: "c8328c7e-0000-4000-8000-000000000001", orgSlug: "user-624ae065-1cfe-4a2b-9c3d-0123456789ab", orgName: "Personal team", ...flag,
    }), { status: 200 })));

    const result = await createControllerOrganization({ orgName: "Personal" });

    expect(result).toEqual({
      id: "c8328c7e-0000-4000-8000-000000000001",
      slug: "user-624ae065-1cfe-4a2b-9c3d-0123456789ab",
      name: "Personal team",
      accentColor: null,
      ...expected,
    });
  });
});

describe("strict controller membership discovery", () => {
  beforeEach(() => {
    resetControllerMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports a successfully empty project list without requesting legacy discovery", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ projects: [] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(listControllerProjectsResult()).resolves.toEqual({
      status: "success",
      projects: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([404, 405])("marks HTTP %s project discovery as unsupported", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(null, { status })));

    await expect(listControllerProjectsResult()).resolves.toEqual({ status: "unsupported" });
    await expect(listControllerProjects()).resolves.toEqual([]);
  });

  it.each([401, 403, 429, 500, 503])("retains HTTP %s as a failed project refresh", async (status) => {
    const response = new Response(JSON.stringify({ message: "discovery unavailable" }), { status });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(listControllerProjectsResult()).resolves.toEqual({ status: "error" });
    expect(readControllerErrorMock).toHaveBeenCalledWith(
      response,
      "list projects failed",
      defaultRequestContext,
    );
  });

  it("distinguishes network failure from successfully empty project discovery", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unavailable")));

    await expect(listControllerProjectsResult()).resolves.toEqual({ status: "error" });
    await expect(listControllerProjects()).resolves.toEqual([]);
  });

  it.each([
    null,
    {},
    { projects: "invalid" },
    { projects: [{}] },
    { projects: [{ projectId: " " }] },
  ])("rejects malformed project discovery %j", async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 })));

    await expect(listControllerProjectsResult()).resolves.toEqual({ status: "error" });
  });

  it("does not treat unavailable authentication as an empty project list", async () => {
    resolveControllerRequestContextMock.mockResolvedValue({ ...defaultRequestContext, accessToken: null });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(listControllerProjectsResult()).resolves.toEqual({ status: "error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports org-scoped project results through the originating request context", async () => {
    const project = { projectId: "project-1", orgId: "org-1" };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ projects: [project] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(listControllerProjectsResult({ orgId: "org-1" })).resolves.toEqual({
      status: "success",
      projects: [project],
    });
    expect(fetchMock).toHaveBeenCalledWith("http://controller.test/orgs/org-1/projects", {
      headers: { authorization: "Bearer token-123" },
      signal: expect.any(AbortSignal),
    });
  });

  it("distinguishes an organization request failure from a successful empty list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unavailable")));

    await expect(listControllerOrganizations()).resolves.toEqual([]);
    await expect(
      listControllerOrganizations({ throwOnError: true }),
    ).rejects.toThrow("network unavailable");
  });

  it("distinguishes a member request failure from a successful empty list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("member directory unavailable")));

    await expect(listControllerOrgMembers("org-1")).resolves.toEqual([]);
    await expect(
      listControllerOrgMembers("org-1", { throwOnError: true }),
    ).rejects.toThrow("member directory unavailable");
  });

  it("routes a team-membership 401 through the exact originating context", async () => {
    const response = new Response(JSON.stringify({ message: "team session expired" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(
      listControllerOrgMembers("org-1", { throwOnError: true }),
    ).rejects.toThrow("team session expired");

    expect(readControllerErrorMock).toHaveBeenCalledWith(
      response,
      "list team members failed",
      defaultRequestContext,
    );
  });

  it("distinguishes a project member failure from a successful empty list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("project directory unavailable")));

    await expect(listControllerProjectMembers("project-1")).resolves.toEqual([]);
    await expect(
      listControllerProjectMembers("project-1", { throwOnError: true }),
    ).rejects.toThrow("project directory unavailable");
  });
});

describe("importGithubProject", () => {
  beforeEach(() => {
    resetControllerMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the stable idempotency key to the controller", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        ok: true,
        rev: "abc123",
        fileCount: 4,
        bytesWritten: 512,
        targetPath: "repos/instafy-dev-private-repo",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      importGithubProject({
        projectId: "11111111-1111-1111-1111-111111111111",
        repo: "instafy-dev/private-repo",
        targetPath: "repos/instafy-dev-private-repo",
        idempotencyKey: "github-import-v1:stable",
      }),
    ).resolves.toMatchObject({ success: true, rev: "abc123" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const request = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(request[0]).toBe(
      "http://controller.test/projects/11111111-1111-1111-1111-111111111111/import/github",
    );
    expect(JSON.parse(String(request[1].body))).toMatchObject({
      repo: "instafy-dev/private-repo",
      targetPath: "repos/instafy-dev-private-repo",
      idempotencyKey: "github-import-v1:stable",
    });
  });

  it("retries only an explicitly retryable workspace-busy import with the same operation key", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: "Workspace is busy. Try again in a moment.",
            code: "workspace_busy",
            details: { retryable: true },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            rev: "retry-success",
            fileCount: 1,
            targetPath: "repos/octocat-hello-world",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      importGithubProject({
        projectId: "11111111-1111-1111-1111-111111111111",
        repo: "octocat/Hello-World",
        targetPath: "repos/octocat-hello-world",
        idempotencyKey: "github-import-v1:retry-stable",
      }),
    ).resolves.toMatchObject({ success: true, rev: "retry-success" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const requestBodies = fetchMock.mock.calls.map((call) =>
      JSON.parse(String((call as [string, RequestInit])[1].body)),
    );
    expect(requestBodies).toEqual([
      expect.objectContaining({ idempotencyKey: "github-import-v1:retry-stable" }),
      expect.objectContaining({ idempotencyKey: "github-import-v1:retry-stable" }),
    ]);
  });

  it("does not retry a workspace-busy response unless the controller marks it retryable", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          message: "Workspace is busy.",
          code: "workspace_busy",
          details: { retryable: false },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      importGithubProject({
        projectId: "11111111-1111-1111-1111-111111111111",
        repo: "octocat/Hello-World",
      }),
    ).resolves.toMatchObject({
      success: false,
      error: "Workspace is busy.",
      errorCode: "workspace_busy",
      status: 409,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a retryable workspace-busy response without a stable operation key", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          message: "Workspace is busy. Try again in a moment.",
          code: "workspace_busy",
          details: { retryable: true },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      importGithubProject({
        projectId: "11111111-1111-1111-1111-111111111111",
        repo: "octocat/Hello-World",
      }),
    ).resolves.toMatchObject({
      success: false,
      error: "Workspace is busy. Try again in a moment.",
      errorCode: "workspace_busy",
      status: 409,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const request = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(request[1].body))).not.toHaveProperty("idempotencyKey");
  });
});
