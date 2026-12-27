// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

const slot = "11111111-1111-4111-8111-111111111111";
const firstProject = "22222222-2222-4222-8222-222222222222";
const secondProject = "33333333-3333-4333-8333-333333333333";

async function openStudio(selected: string, userId = selected === "default" ? "first" : "second") {
  vi.resetModules();
  sessionStorage.setItem("instafy.account.127", selected);
  const sessionKey = selected === "default" ? "sb-127-auth-token" : `sb-127-auth-token:account:${selected}`;
  localStorage.setItem(sessionKey, JSON.stringify({
    user: { id: userId }, access_token: "unused", refresh_token: "unused", expires_at: 4_102_444_800,
  }));
  Reflect.deleteProperty(window, "__INSTAFY_PENDING_PROJECT_SWITCH__");
  const { getLastProjectStorageKey, useWorkspaceStore } = await import("../../store");
  return {
    lastProject: getLastProjectStorageKey(userId),
    canMigrateHint: (await import("../projectStorage")).canUseLegacyProjectHint(userId),
    workspace: useWorkspaceStore,
    pending: await import("../../screens/pendingProjectSwitch"),
    creation: await import("../projectAutoCreate"),
    tabs: await import("../../workspace/workspaceTabPersistence"),
    clear: (await import("../../workspace/projectClear")).clearProjectState,
  };
}

describe("resuming a project after switching logins", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    localStorage.clear();
    sessionStorage.clear();
    Reflect.deleteProperty(window, "__INSTAFY_PENDING_PROJECT_SWITCH__");
    Reflect.deleteProperty(window, "__INSTAFY_STORE__");
  });

  it("isolates startup, reload and sign-out without moving the default login's saved pointers", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
    localStorage.setItem("instafy.lastProjectId", firstProject);
    localStorage.setItem("instafy.workspace.scope", "first");
    localStorage.setItem("instafy.workspace.user:first", JSON.stringify({ projects: {}, activeProjectId: firstProject }));
    const first = await openStudio("default");
    expect(first.canMigrateHint).toBe(true);
    localStorage.setItem(first.lastProject, firstProject);
    expect(first.workspace.getState().activeProjectId).toBe(firstProject);
    first.pending.writePendingProjectSwitch(firstProject);
    first.creation.suppressProjectAutoCreate();
    first.tabs.persistWorkspaceTabsState({
      projects: { [firstProject]: { conversations: ["private"], activeConversationId: "private" } },
    });
    first.tabs.persistWorkspaceGitReviewState({ projects: { [firstProject]: { tabs: [] } } });

    const second = await openStudio(slot);
    expect(second.canMigrateHint).toBe(false);
    expect(localStorage.getItem(second.lastProject)).toBeNull();
    expect(second.workspace.getState().activeProjectId).toBe("");
    expect(second.pending.readPendingProjectSwitch()).toBeNull();
    expect(second.creation.isProjectAutoCreateSuppressed()).toBe(false);
    expect(second.tabs.savedChatForStartup(firstProject)).toBeNull();
    expect(second.tabs.loadPersistedWorkspaceGitReviews()).toBeNull();
    second.workspace.getState().setWorkspaceScope("second");
    second.workspace.getState().createProject({ projectId: secondProject });
    localStorage.setItem(second.lastProject, secondProject);

    const reopened = await openStudio(slot);
    expect(localStorage.getItem(reopened.lastProject)).toBe(secondProject);
    expect(reopened.workspace.getState().activeProjectId).toBe(secondProject);
    reopened.clear();
    expect(localStorage.getItem("instafy.lastProjectId")).toBe(firstProject);
    expect(localStorage.getItem(reopened.lastProject)).toBeNull();

    const original = await openStudio("default");
    expect(localStorage.getItem(original.lastProject)).toBe(firstProject);
    expect(original.workspace.getState().activeProjectId).toBe(firstProject);
    expect(original.pending.readPendingProjectSwitch()?.projectId).toBe(firstProject);
    expect(original.creation.isProjectAutoCreateSuppressed()).toBe(true);
    expect(original.tabs.savedChatForStartup(firstProject)).toBe("private");
  });

  it("does not give a new person a prior login's bare keys when the default slot is reused", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
    localStorage.setItem("instafy.lastProjectId", firstProject);
    localStorage.setItem("instafy.workspace.scope", "first");
    localStorage.setItem("instafy.workspace.user:first", JSON.stringify({ projects: {}, activeProjectId: firstProject }));
    const replacement = await openStudio("default", "second");
    expect(replacement.canMigrateHint).toBe(false);
    expect(localStorage.getItem(replacement.lastProject)).toBeNull();
    expect(replacement.workspace.getState().activeProjectId).toBe("");
    replacement.workspace.getState().setWorkspaceScope("second");
    localStorage.setItem(replacement.lastProject, secondProject);
    const original = await openStudio("default", "first");
    expect(original.canMigrateHint).toBe(true);
    expect(localStorage.getItem("instafy.lastProjectId")).toBe(firstProject);
  });
});
