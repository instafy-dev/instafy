import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchLocalWorkspacePresenceMock = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({
  report: null as null | ((event: string, session: { user: { id: string } } | null) => void),
}));

vi.mock("../runtimeController/origins", () => ({
  fetchLocalWorkspacePresence: fetchLocalWorkspacePresenceMock,
}));

vi.mock("../../lib/supabaseClient", () => ({
  hasSupabaseConfig: true,
  supabase: {
    auth: {
      onAuthStateChange: (listener: typeof auth.report) => {
        auth.report = listener;
        queueMicrotask(() => auth.report?.("INITIAL_SESSION", { user: { id: "person-a" } }));
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
    },
  },
}));

import {
  getProjectProviderBinding,
  upsertProjectProviderBinding,
} from "../runtimeController/providerBindings";

const DEMO = {
  projectId: "project-1",
  providerId: "demo",
  purpose: "Store learned state and summaries.",
  grantedCapabilities: ["project_content_read" as const, "project_content_write" as const],
  grantedPrefix: ".instafy/providers/demo/",
};

describe("what the person allowed a provider", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));
    fetchLocalWorkspacePresenceMock.mockReset();
    fetchLocalWorkspacePresenceMock.mockResolvedValue({
      path: "/home/example/git/demo",
      status: "online",
    });
    auth.report?.("SIGNED_IN", { user: { id: "person-a" } });
  });

  afterEach(() => {
    // What one test allowed must not be remembered in the next.
    auth.report?.("SIGNED_OUT", null);
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("is remembered for that space and that provider only", async () => {
    expect(getProjectProviderBinding("project-1", "demo")).toBeNull();

    const binding = await upsertProjectProviderBinding(DEMO);

    expect(binding).toEqual({
      providerId: "demo",
      projectId: "project-1",
      rootUri: "file:///home/example/git/demo",
      grantedCapabilities: ["project_content_read", "project_content_write"],
      grantedPrefix: ".instafy/providers/demo/",
      purpose: "Store learned state and summaries.",
      status: "bound_read_write",
      createdAt: "2026-04-22T12:00:00.000Z",
      updatedAt: "2026-04-22T12:00:00.000Z",
    });
    expect(fetchLocalWorkspacePresenceMock).toHaveBeenCalledWith({ projectId: "project-1" });

    expect(getProjectProviderBinding("project-1", " demo ")).toEqual(binding);
    expect(getProjectProviderBinding("project-2", "demo")).toBeNull();
    expect(getProjectProviderBinding("project-1", "other")).toBeNull();
  });

  it("is replaced by a later answer, which keeps the folder and the first date", async () => {
    await upsertProjectProviderBinding(DEMO);
    vi.setSystemTime(new Date("2026-04-22T13:00:00.000Z"));
    fetchLocalWorkspacePresenceMock.mockResolvedValue(null);

    await upsertProjectProviderBinding({
      ...DEMO,
      grantedCapabilities: ["project_content_read"],
    });

    expect(getProjectProviderBinding("project-1", "demo")).toMatchObject({
      rootUri: "file:///home/example/git/demo",
      grantedCapabilities: ["project_content_read"],
      status: "bound_read_only",
      createdAt: "2026-04-22T12:00:00.000Z",
      updatedAt: "2026-04-22T13:00:00.000Z",
    });
  });

  it("is dropped when the signed-in person changes, but not when their token is renewed", async () => {
    await upsertProjectProviderBinding(DEMO);
    auth.report?.("TOKEN_REFRESHED", { user: { id: "person-a" } });
    expect(getProjectProviderBinding("project-1", "demo")).not.toBeNull();

    auth.report?.("SIGNED_IN", { user: { id: "person-b" } });
    expect(getProjectProviderBinding("project-1", "demo")).toBeNull();
  });

  it("does not reach the next person while the folder is still being looked up", async () => {
    let foundFolder!: (workspace: { path: string } | null) => void;
    fetchLocalWorkspacePresenceMock.mockReturnValue(
      new Promise((resolve) => {
        foundFolder = resolve;
      }),
    );
    const answer = upsertProjectProviderBinding(DEMO);

    auth.report?.("SIGNED_OUT", null);
    auth.report?.("SIGNED_IN", { user: { id: "person-b" } });
    foundFolder({ path: "/home/example/git/demo" });
    await answer;

    expect(getProjectProviderBinding("project-1", "demo")).toBeNull();
  });
});
