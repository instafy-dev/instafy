// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioSidebarWorkspaceSwitcher,
  type SidebarWorkspaceOrgOption,
} from "../StudioSidebarWorkspaceSwitcher";
import { studioPerformance, type StudioPerformanceSample } from "../../../../telemetry/studioPerformance";

const teams: SidebarWorkspaceOrgOption[] = [
  { key: "personal", name: "Personal", label: "Personal", slug: null, count: 2 },
  { key: "acme", name: "Acme Co", label: "Acme Co", slug: "acme", count: 5 },
  { key: "fp", name: "Fairplanen", label: "Fairplanen", slug: "fp", count: 1, avatarUrl: "https://example.test/fp.png" },
];

function render(root: Root, props: Partial<ComponentProps<typeof StudioSidebarWorkspaceSwitcher>> = {}) {
  return act(async () => {
    root.render(
      <StudioSidebarWorkspaceSwitcher
        orgOptions={teams}
        workspaceOrgKey="acme"
        onWorkspaceOrgChange={() => {}}
        canSearchSpaces={false}
        showProjectSearch={false}
        workspaceProjectSearchOpen={false}
        workspaceProjectQuery=""
        onWorkspaceProjectQueryChange={() => {}}
        onToggleProjectSearch={() => {}}
        currentOrgProject={null}
        switcherProjects={[]}
        onProjectMenuAction={() => {}}
        orgAttentionCounts={{ personal: 2, fp: 1 }}
        {...props}
      />,
    );
  });
}

describe("StudioSidebarWorkspaceSwitcher team rows", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    studioPerformance.clear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    studioPerformance.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("moves space actions into the docked header without repeating the section title", async () => {
    const header = document.createElement("div");
    document.body.append(header);
    const search = vi.fn();
    const create = vi.fn();
    try {
      await render(root, { mode: "spaces", spaceHeaderExternal: true, spaceHeaderActionsTarget: header,
        canSearchSpaces: true, onToggleProjectSearch: search, onCreateProject: create });
      expect(header.querySelector('[data-testid="sidebar-project-search-toggle"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="sidebar-project-search-toggle"]')).toBeNull();
      expect(container.querySelector("section")).toBeNull();
      await act(async () => header.querySelector<HTMLButtonElement>('[data-testid="sidebar-project-search-toggle"]')?.click());
      await act(async () => header.querySelector<HTMLButtonElement>('[data-testid="sidebar-project-new"]')?.click());
      expect(search).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledOnce();
      await render(root, { mode: "spaces", spaceHeaderExternal: true, spaceHeaderActionsTarget: header,
        canSearchSpaces: true, showProjectSearch: true, workspaceProjectQuery: "test" });
      expect(container.querySelector<HTMLInputElement>("input")?.value).toBe("test");
      expect(header.querySelector("input")).toBeNull();
    } finally {
      header.remove();
    }
  });

  it("lists every team by name, with the selected one marked current", async () => {
    await render(root);

    // textContent joins the tile, name, tag and badge spans with no separator.
    const rows = Array.from(container.querySelectorAll('[data-testid^="sidebar-org-chip-"]'));
    expect(rows.map((row) => row.textContent)).toEqual([
      "PPersonal2",
      "ACAcme CoCurrent",
      "Fairplanen1",
    ]);
    const selected = container.querySelector('[data-testid="sidebar-org-chip-acme"]');
    expect(selected?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-testid="sidebar-org-chip-personal"]')?.getAttribute("aria-pressed")).toBe("false");
    // The avatar team renders an image tile instead of initials.
    expect(container.querySelector('[data-testid="sidebar-org-chip-fp"] img')?.getAttribute("src")).toBe(
      "https://example.test/fp.png",
    );
  });

  it("filters many teams by name or slug and keeps the selected team and its actions explicit", async () => {
    const select = vi.fn();
    const overview = vi.fn();
    await render(root, { orgOptions: [...teams, ...Array.from({ length: 4 }, (_, index) => ({ key: `extra-${index}`, name: `Team ${index}`, label: `Team ${index}`, slug: `group-${index}`, count: 1 }))], onWorkspaceOrgChange: select, onOpenOrgOverview: overview });
    const input = container.querySelector<HTMLInputElement>('[data-testid="sidebar-team-search"]')!;
    expect(input.getAttribute("aria-label")).toBe("Find a team");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "GROUP-2");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-testid^="sidebar-org-chip-"]')).toHaveLength(1);
    await act(async () => (container.querySelector('[data-testid="sidebar-org-chip-extra-2"]') as HTMLButtonElement).click());
    expect(select).toHaveBeenCalledWith("extra-2");
    await act(async () => (container.querySelector('[data-testid="sidebar-org-overview-button"]') as HTMLButtonElement).click());
    expect(overview).toHaveBeenCalledOnce();
  });

  it("switches teams from a row and rolls attention up onto the all-teams row", async () => {
    const onWorkspaceOrgChange = vi.fn();
    await render(root, {
      onWorkspaceOrgChange,
      orgOptions: [{ key: "all", name: "All", label: "All", slug: null, count: 8 }, ...teams],
    });

    const all = container.querySelector('[data-testid="sidebar-org-chip-all"]');
    expect(all?.textContent).toBe("AllAll teams3");

    await act(async () => {
      (container.querySelector('[data-testid="sidebar-org-chip-personal"]') as HTMLButtonElement).click();
    });
    expect(onWorkspaceOrgChange).toHaveBeenCalledWith("personal");
  });

  it("offers a New team action beside team settings when creation is wired", async () => {
    const onCreateOrg = vi.fn();
    await render(root, { onCreateOrg });

    const create = container.querySelector('[data-testid="sidebar-org-new"]') as HTMLButtonElement | null;
    expect(create?.getAttribute("aria-label")).toBe("New team");
    await act(async () => {
      create?.click();
    });
    expect(onCreateOrg).toHaveBeenCalledTimes(1);

    // Without a creation handler the door simply isn't drawn.
    await render(root, { onCreateOrg: undefined });
    expect(container.querySelector('[data-testid="sidebar-org-new"]')).toBeNull();
  });

  it("still names the team when there is only one", async () => {
    await render(root, { orgOptions: [teams[0]], workspaceOrgKey: "personal", orgAttentionCounts: {} });

    const rows = container.querySelectorAll('[data-testid^="sidebar-org-chip-"]');
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toBe("PPersonalCurrent");
  });

  it("limits the context picker to spaces without duplicating team switching or creation", async () => {
    const onCreateProject = vi.fn();
    await render(root, { mode: "spaces", onCreateOrg: vi.fn(), onOpenOrgSettings: vi.fn(), onCreateProject });
    expect(container.querySelector('[data-testid="sidebar-org-selector"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-org-new"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-org-settings-button"]')).toBeNull();
    expect(container.textContent).toContain("Spaces");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="sidebar-project-new"]')?.click());
    expect(onCreateProject).toHaveBeenCalledOnce();
  });

  it("distinguishes an unmatched space search from an empty space list", async () => {
    await render(root, {
      canSearchSpaces: true,
      showProjectSearch: true,
      workspaceProjectQuery: "missing-space",
    });
    expect(container.textContent).toContain("No matching spaces.");
    expect(container.textContent).not.toContain("No spaces yet.");

    for (const workspaceProjectQuery of ["", "   "]) {
      await render(root, { workspaceProjectQuery });
      expect(container.textContent).toContain("No spaces yet.");
      expect(container.textContent).not.toContain("No matching spaces.");
    }
  });

  it("says the space list is still loading instead of letting the known spaces read as all of them", async () => {
    vi.useFakeTimers();
    const current = { id: "qa", name: "Frontend QA", orgId: "acme", orgName: "Acme Co", state: null, isRemoteOnly: false };
    const loadingStatus = () => container.querySelector('[data-testid="sidebar-project-discovery-loading"]');
    await render(root, { mode: "spaces", currentOrgProject: current, projectsLoading: true });
    expect(container.querySelector('[data-testid="sidebar-project-current-qa"]')).not.toBeNull();
    expect(loadingStatus()).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(loadingStatus()?.getAttribute("role")).toBe("status");
    expect(loadingStatus()?.textContent).toBe("Loading spaces…");

    // Nothing known yet is not the same as no spaces.
    await render(root, { mode: "spaces", projectsLoading: true });
    expect(loadingStatus()?.textContent).toBe("Loading spaces…");
    expect(container.textContent).not.toContain("No spaces yet.");
    await render(root, {
      mode: "spaces", projectsLoading: true, canSearchSpaces: true, showProjectSearch: true, workspaceProjectQuery: "qa",
    });
    expect(container.textContent).not.toContain("No matching spaces.");

    await render(root, { mode: "spaces", currentOrgProject: current });
    expect(loadingStatus()).toBeNull();
    await render(root, { mode: "spaces" });
    expect(loadingStatus()).toBeNull();
    expect(container.textContent).toContain("No spaces yet.");
  });

  it("keeps Current on the active team while a requested team is waiting or failed", async () => {
    const onRetryProjects = vi.fn();
    await render(root, {
      workspaceOrgKey: "fp", activeOrgKey: "acme", pendingOrgKey: "fp",
    });
    const current = container.querySelector('[data-testid="sidebar-org-chip-acme"]');
    const requested = container.querySelector('[data-testid="sidebar-org-chip-fp"]');
    expect(current?.textContent).toContain("Current");
    expect(requested?.textContent).toContain("Switching…");
    expect(requested?.getAttribute("aria-busy")).toBe("true");

    await render(root, {
      workspaceOrgKey: "fp", activeOrgKey: "acme", pendingOrgKey: "fp",
      projectsError: "Couldn't load spaces.", onRetryProjects,
    });
    expect(current?.textContent).toContain("Current");
    expect(requested?.textContent).toContain("Selected");
    expect(requested?.textContent).not.toContain("Current");
    expect(requested?.hasAttribute("aria-busy")).toBe(false);
    expect(container.querySelector('[data-testid="sidebar-project-discovery-error"]')?.textContent)
      .toContain("Couldn't load spaces.");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-project-discovery-retry"]')?.click();
    });
    expect(onRetryProjects).toHaveBeenCalledTimes(1);

    await render(root, {
      workspaceOrgKey: "fp", activeOrgKey: "acme", pendingOrgKey: "fp",
      projectsError: "Couldn't load spaces.", projectsRefreshing: true, onRetryProjects,
    });
    expect(container.querySelector<HTMLButtonElement>('[data-testid="sidebar-project-discovery-retry"]')?.disabled).toBe(true);
    expect(container.textContent).toContain("Retrying…");
    await render(root, { workspaceOrgKey: "fp", activeOrgKey: "fp" });
    expect(requested?.textContent).toContain("Current");
    expect(container.querySelector('[data-testid="sidebar-project-discovery-error"]')).toBeNull();
  });

  it("observes consecutive failed discovery attempts without completing while Retry is running", async () => {
    let nextFrame = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (frame: number) => { frames.delete(frame); });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const paint = async () => {
      const callbacks = [...frames.values()];
      frames.clear();
      await act(async () => { callbacks.forEach((callback) => callback(performance.now())); });
    };
    const samples: StudioPerformanceSample[] = [];
    const stop = studioPerformance.subscribe((sample) => samples.push(sample));
    const pending = { workspaceOrgKey: "fp", activeOrgKey: "acme", pendingOrgKey: "fp" };
    const onRetryProjects = () => studioPerformance.begin("organization_switch", { organizationId: "fp" });
    try {
      studioPerformance.begin("organization_switch", { organizationId: "fp" });
      await render(root, { ...pending, projectsRefreshing: true });
      await paint();
      await paint();
      expect(samples).toEqual([]);
      await render(root, { ...pending, projectsError: "Couldn't load spaces.", onRetryProjects });
      await paint();
      await paint();
      expect(samples).toMatchObject([{ operation: "organization_switch", outcome: "error", loadingShown: false }]);
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="sidebar-project-discovery-retry"]')?.click();
      });
      await render(root, { ...pending, projectsError: "Couldn't load spaces.", projectsRefreshing: true, onRetryProjects });
      await paint();
      await paint();
      expect(samples).toHaveLength(1);
      await render(root, { ...pending, projectsError: "Couldn't load spaces.", projectsRefreshing: false, onRetryProjects });
      await paint();
      await paint();
      expect(samples).toMatchObject([
        { operation: "organization_switch", outcome: "error", loadingShown: false },
        { operation: "organization_switch", outcome: "error", loadingShown: false },
      ]);
    } finally {
      stop();
    }
  });
});
