/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderProjectAccessDescriptor } from "@instafy/sdk/provider-project-binding";

const readMock = vi.hoisted(() => vi.fn());
const writeMock = vi.hoisted(() => vi.fn());
const fetchLocalWorkspacePresenceMock = vi.hoisted(() => vi.fn());
const useProjectMock = vi.hoisted(() => vi.fn());
const showStatusMock = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({
  report: null as null | ((event: string, session: { user: { id: string } } | null) => void),
}));

vi.mock("../runtimeController/workspaceFiles", () => ({
  readWorkspaceFileFromController: readMock,
  writeWorkspaceFileToController: writeMock,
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

vi.mock("../../projects/useProject", () => ({
  useProject: useProjectMock,
}));

vi.mock("../../status/useStatus", () => ({
  useStatus: () => ({
    queue: null,
    showStatus: showStatusMock,
    hideStatus: vi.fn(),
  }),
}));

import { ProviderBindingApprovalHost } from "../../screens/studio/components/ProviderBindingApprovalHost";
import {
  ensureProjectProviderCapability,
} from "../runtimeController/providerBindingApproval";

const PROJECT_ACCESS: ProviderProjectAccessDescriptor = {
  required: true,
  purpose: "Store learned robot state, replay reports, and session-derived summaries for Robot Lab.",
  requestedCapabilities: ["project_content_read", "project_content_write"],
  preferredPrefix: ".instafy/providers/demo/",
};

function getActionButton(testId: string) {
  return document.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;
}

describe("provider binding approval flow", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    readMock.mockReset();
    writeMock.mockReset();
    fetchLocalWorkspacePresenceMock.mockReset();
    useProjectMock.mockReset();
    showStatusMock.mockReset();

    useProjectMock.mockReturnValue({
      activeProjectId: "project-1",
      activeProjectName: "Robot Project",
      projectInitialized: true,
      projectAccessPending: false,
      projectAccessBlocked: false,
    });

    // A space's machine keeps `.instafy/` to itself: it says that nothing is
    // there, and refuses what Studio wants to put there.
    readMock.mockResolvedValue(null);
    writeMock.mockResolvedValue(null);

    fetchLocalWorkspacePresenceMock.mockResolvedValue({
      path: "/home/example/git/demo",
      status: "online",
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    // What one test allowed must not be remembered in the next.
    auth.report?.("SIGNED_OUT", null);
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.clearAllMocks();
  });

  it("asks once for write access, and asks again when someone else signs in", async () => {
    const performedMutations: string[] = [];

    await act(async () => {
      root.render(<ProviderBindingApprovalHost />);
      await Promise.resolve();
    });

    const performRobotLabMutation = async () => {
      const binding = await ensureProjectProviderCapability({
        projectId: "project-1",
        providerId: "demo",
        projectAccess: PROJECT_ACCESS,
        requiredCapability: "project_content_write",
        timeoutMs: 2_000,
      });
      performedMutations.push(binding.status);
      return binding;
    };

    let firstMutationPromise!: Promise<unknown>;
    await act(async () => {
      firstMutationPromise = performRobotLabMutation();
      await Promise.resolve();
    });

    expect(getActionButton("provider-binding-save")).toBeTruthy();
    expect(performedMutations).toEqual([]);

    await act(async () => {
      getActionButton("provider-binding-save")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await expect(firstMutationPromise).resolves.toMatchObject({
      providerId: "demo",
      projectId: "project-1",
      status: "bound_read_write",
      grantedCapabilities: ["project_content_read", "project_content_write"],
      rootUri: "file:///home/example/git/demo",
    });

    expect(performedMutations).toEqual(["bound_read_write"]);
    expect(showStatusMock).toHaveBeenCalledWith(
      "Granted provider access to demo.",
      "success",
      2500,
    );

    await expect(performRobotLabMutation()).resolves.toMatchObject({
      providerId: "demo",
      status: "bound_read_write",
    });
    expect(performedMutations).toEqual(["bound_read_write", "bound_read_write"]);
    expect(getActionButton("provider-binding-save")).toBeFalsy();
    // Studio itself remembers the answer: nothing goes through the space.
    expect(readMock).not.toHaveBeenCalled();
    expect(writeMock).not.toHaveBeenCalled();

    auth.report?.("SIGNED_IN", { user: { id: "person-b" } });

    let thirdMutationPromise!: Promise<
      | { ok: true; binding: unknown }
      | { ok: false; message: string }
    >;
    await act(async () => {
      thirdMutationPromise = performRobotLabMutation()
        .then((binding) => ({ ok: true as const, binding }))
        .catch((error) => ({
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        }));
      await Promise.resolve();
    });

    expect(getActionButton("provider-binding-cancel")).toBeTruthy();

    await act(async () => {
      getActionButton("provider-binding-cancel")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      await Promise.resolve();
    });

    await expect(thirdMutationPromise).resolves.toEqual({
      ok: false,
      message: "Provider access was not approved for demo.",
    });
    expect(performedMutations).toEqual(["bound_read_write", "bound_read_write"]);
  });

  it("upgrades an existing read-only binding to write access", async () => {
    await act(async () => {
      root.render(<ProviderBindingApprovalHost />);
      await Promise.resolve();
    });

    let readPromise!: Promise<unknown>;
    await act(async () => {
      readPromise = ensureProjectProviderCapability({
        projectId: "project-1",
        providerId: "demo",
        projectAccess: { ...PROJECT_ACCESS, requestedCapabilities: ["project_content_read"] },
        requiredCapability: "project_content_read",
        timeoutMs: 2_000,
      });
      await Promise.resolve();
    });
    await act(async () => {
      getActionButton("provider-binding-save")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await expect(readPromise).resolves.toMatchObject({
      providerId: "demo",
      status: "bound_read_only",
      grantedCapabilities: ["project_content_read"],
    });

    let mutationPromise!: Promise<unknown>;
    await act(async () => {
      mutationPromise = ensureProjectProviderCapability({
        projectId: "project-1",
        providerId: "demo",
        projectAccess: PROJECT_ACCESS,
        requiredCapability: "project_content_write",
        timeoutMs: 2_000,
      });
      await Promise.resolve();
    });

    expect(getActionButton("provider-binding-save")).toBeTruthy();

    await act(async () => {
      getActionButton("provider-binding-save")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await expect(mutationPromise).resolves.toMatchObject({
      providerId: "demo",
      status: "bound_read_write",
      grantedCapabilities: ["project_content_read", "project_content_write"],
    });

    expect(showStatusMock).toHaveBeenCalledWith(
      "Updated provider access for demo.",
      "success",
      2500,
    );
  });

  it("grants what was chosen in the dialog, also when Studio redraws behind it", async () => {
    await act(async () => {
      root.render(<ProviderBindingApprovalHost />);
      await Promise.resolve();
    });

    let readPromise!: Promise<unknown>;
    await act(async () => {
      readPromise = ensureProjectProviderCapability({
        projectId: "project-1",
        providerId: "demo",
        projectAccess: PROJECT_ACCESS,
        requiredCapability: "project_content_read",
        timeoutMs: 2_000,
      });
      await Promise.resolve();
    });

    const writeCheckbox = () =>
      document.querySelector<HTMLInputElement>('[data-testid="provider-binding-write"]');
    expect(writeCheckbox()?.checked).toBe(true);
    await act(async () => writeCheckbox()?.click());
    expect(writeCheckbox()?.checked).toBe(false);

    await act(async () => root.render(<ProviderBindingApprovalHost />));
    expect(writeCheckbox()?.checked).toBe(false);

    await act(async () => {
      getActionButton("provider-binding-save")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await expect(readPromise).resolves.toMatchObject({
      providerId: "demo",
      status: "bound_read_only",
      grantedCapabilities: ["project_content_read"],
    });
  });

  it("rejects approval requests for a different active project", async () => {
    useProjectMock.mockReturnValue({
      activeProjectId: "project-2",
      activeProjectName: "Other Project",
      projectInitialized: true,
      projectAccessPending: false,
      projectAccessBlocked: false,
    });

    await act(async () => {
      root.render(<ProviderBindingApprovalHost />);
      await Promise.resolve();
    });

    await expect(
      ensureProjectProviderCapability({
        projectId: "project-1",
        providerId: "demo",
        projectAccess: PROJECT_ACCESS,
        requiredCapability: "project_content_write",
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow("Switch to the requested space before approving provider access.");

    expect(showStatusMock).toHaveBeenCalledWith(
      "Switch to the requested space before approving provider access.",
      "warning",
      3500,
    );
    expect(getActionButton("provider-binding-save")).toBeFalsy();
    expect(writeMock).not.toHaveBeenCalled();
  });
});
