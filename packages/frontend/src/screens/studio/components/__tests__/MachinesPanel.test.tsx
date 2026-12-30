// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeMenuOption } from "../../../../runtime/useRuntimeMenu";
import { MachinesPanel } from "../MachinesPanel";

const mocks = vi.hoisted(() => ({
  allowManagedAi: true,
  listMyAgents: vi.fn(),
  updateMyAgent: vi.fn(),
  getCredentialRequirements: vi.fn(),
  menu: { runtimeOptions: [] as unknown[], currentRuntime: null as unknown },
}));

vi.mock("../../../../runtime/useRuntimeMenu", () => ({
  useRuntimeMenuOptions: () => ({
    ...mocks.menu,
    runtimeOptionsById: new Map((mocks.menu.runtimeOptions as RuntimeMenuOption[]).map((option) => [option.id, option])),
    runtime: { refreshRuntimeStatuses: () => undefined },
  }),
}));
vi.mock("../../../../projects/useProject", () => ({
  useProject: () => ({ canWriteProject: true, projectCapabilitiesResolved: true }),
}));
vi.mock("../../../../projects/useProjects", () => ({ useProjects: () => ({ activeProjectId: "project-a" }) }));
vi.mock("../../../../providers/AuthProvider", () => ({ useAuth: () => ({ user: { id: "owner" } }) }));
vi.mock("../useProjectAiPolicy", () => ({ useProjectAiPolicy: () => ({ managedAiInSpace: mocks.allowManagedAi }) }));
vi.mock("../../../../services/runtimeController/agents", () => ({
  listMyAgents: mocks.listMyAgents,
  updateMyAgent: mocks.updateMyAgent,
}));
vi.mock("../../../../services/runtimeController/credentials", () => ({
  getCredentialRequirements: mocks.getCredentialRequirements,
}));
vi.mock("../../../../features/turnEngineRegistry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../features/turnEngineRegistry")>()),
  turnEngineAgentAiOf: (provider: string | null) => (provider === "claude-code" ? { engineId: provider } : null),
}));
// Each machine's card, with only what the panel itself puts in it.
vi.mock("../../../../runtime/components/RuntimeMenuPanel", () => ({
  RuntimeMenuPanel: ({
    runtimeOptions,
    renderOptionExtras,
  }: {
    runtimeOptions: RuntimeMenuOption[];
    renderOptionExtras: (option: RuntimeMenuOption) => ReactNode;
  }) =>
    runtimeOptions.map((option) => (
      <section key={option.id} data-card={option.id}>
        {renderOptionExtras(option)}
      </section>
    )),
}));
vi.mock("../SettingsShell", () => ({ SettingsShell: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("../AssistantAvatarPopover", () => ({
  AgentProfilePopoverCard: ({ pinnedRuntimeId }: { pinnedRuntimeId: string | null }) => <i data-pinned-to={pinnedRuntimeId} />,
}));
vi.mock("../ChatMessageAvatar", () => ({ ChatMessageAvatar: () => null }));

function machine(id: string, overrides: Partial<RuntimeMenuOption> = {}): RuntimeMenuOption {
  return {
    id,
    label: id,
    detail: null,
    state: "online",
    badge: null,
    isSessionOverride: false,
    tunnel: null,
    needsActivation: false,
    isLikelyLocal: false,
    isPrivateSelfHosted: false,
    ...overrides,
  };
}

const computer = machine("computer", { isLikelyLocal: true, isPrivateSelfHosted: true });
const hosted = machine("hosted", { state: "offline" });
const autoOption = machine("auto", { id: null, isAuto: true });

const agent = (handle: string, overrides: Record<string, unknown> = {}) => ({
  id: `agent-${handle}`,
  handle,
  displayName: handle,
  avatarSeed: handle,
  provider: null,
  credentialId: null,
  runtimeId: null,
  ...overrides,
});
// No connection of its own: on Instafy AI for a person with no default one.
const octo = agent("octo");
const onOwnAi = agent("reviewer", { credentialId: "credential-1" });
const onClaudeCode = agent("claude", { provider: "claude-code" });

const requirements = (overrides: Record<string, unknown> = {}) => ({
  success: true,
  hasDefaultCredential: false,
  managedAi: { enabled: true, available: true, label: "Instafy AI" },
  ...overrides,
});

describe("MachinesPanel: the machine each agent is listed under", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.menu = { runtimeOptions: [computer, hosted], currentRuntime: computer };
    mocks.allowManagedAi = true;
    mocks.listMyAgents.mockReset().mockResolvedValue({ success: true, agents: [octo, onOwnAi, onClaudeCode] });
    mocks.getCredentialRequirements.mockReset().mockResolvedValue(requirements());
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const renderPanel = () => act(async () => root.render(<MachinesPanel />));
  const card = (id: string) => container.querySelector<HTMLElement>(`[data-card="${id}"]`)!;
  const agentsIn = (id: string) =>
    [...card(id).querySelectorAll('[data-testid^="machines-agent-chip-"]')].map((chip) => chip.textContent);
  const titleOf = (handle: string) =>
    container.querySelector(`[data-testid="machines-agent-chip-${handle}"]`)?.getAttribute("title");
  const unpinLabelOf = (handle: string) =>
    container.querySelector(`[data-testid="machines-unpin-${handle}"]`)?.getAttribute("aria-label");
  const pinnedOnProfileOf = (handle: string) =>
    container.querySelector(`[data-testid="machines-agent-chip-${handle}"] i`)?.getAttribute("data-pinned-to") ?? null;
  const notes = () =>
    [...container.querySelectorAll('[data-testid="machines-instafy-ai-note"]')].map((note) => ({
      machine: note.closest("[data-card]")?.getAttribute("data-card"),
      text: note.textContent,
    }));
  const NOTE = "Agents on Instafy AI run on a hosted machine, not on this computer.";

  it("is the hosted machine for one on Instafy AI while the person's computer is selected", async () => {
    await renderPanel();

    expect(agentsIn("hosted")).toEqual(["@octo"]);
    expect(titleOf("octo")).toBe("@octo is on Instafy AI, which runs on a hosted machine");
    // An agent on an AI of the person's own, or on Claude Code, stays.
    expect(agentsIn("computer")).toEqual(["@reviewer", "@claude"]);
    expect(titleOf("reviewer")).toBe("@reviewer rides the shared machine (default)");
    expect(notes()).toEqual([{ machine: "computer", text: NOTE }]);
  });

  it("does not imply a hosted AI assignment in a space where Instafy AI is off", async () => {
    mocks.allowManagedAi = false;
    await renderPanel();
    expect(agentsIn("hosted")).toEqual([]);
    expect(notes()).toEqual([]);
  });

  it("is the same when the computer is only the one that is up", async () => {
    mocks.menu = { runtimeOptions: [computer, hosted], currentRuntime: autoOption };
    await renderPanel();

    expect(agentsIn("hosted")).toEqual(["@octo"]);
    expect(agentsIn("computer")).toEqual(["@reviewer", "@claude"]);
  });

  it("is no machine, with the reason on the computer, while the space has no hosted one", async () => {
    mocks.menu = { runtimeOptions: [computer], currentRuntime: computer };
    await renderPanel();

    expect(agentsIn("computer")).toEqual(["@reviewer", "@claude"]);
    expect(notes()).toEqual([{ machine: "computer", text: NOTE }]);
  });

  it("stays the machine an agent is pinned to", async () => {
    mocks.listMyAgents.mockResolvedValue({ success: true, agents: [agent("octo", { runtimeId: "computer" })] });
    await renderPanel();

    expect(agentsIn("computer")).toEqual(["@octo"]);
    expect(titleOf("octo")).toBe("@octo is pinned to this machine");
    expect(unpinLabelOf("octo")).toBe("Unpin @octo (back to shared)");
    // It is refused there, so the card says why.
    expect(notes()).toEqual([{ machine: "computer", text: NOTE }]);
  });

  it("is the one an unpinned agent runs on while its own machine is off, and the pin can end there", async () => {
    mocks.listMyAgents.mockResolvedValue({
      success: true,
      agents: [{ ...octo, runtimeId: "own" }, { ...onOwnAi, runtimeId: "own" }],
    });
    mocks.updateMyAgent.mockReset().mockResolvedValue({ success: true });
    const own = machine("own", { runsItsAgents: true });
    mocks.menu = { runtimeOptions: [computer, hosted, own], currentRuntime: computer };
    await renderPanel();
    expect(agentsIn("own")).toEqual(["@octo", "@reviewer"]);
    expect(pinnedOnProfileOf("octo")).toBe("own");

    // It stopped, and then left the list.
    for (const listed of [[{ ...own, state: "offline", runsItsAgents: false }], []]) {
      mocks.menu = { runtimeOptions: [computer, hosted, ...listed], currentRuntime: computer };
      await renderPanel();
      expect(listed.map((machine) => agentsIn(machine.id!))).toEqual(listed.map(() => []));
      expect(agentsIn("hosted")).toEqual(["@octo"]);
      expect(agentsIn("computer")).toEqual(["@reviewer"]);
      expect(titleOf("octo")).toBe("@octo runs here while the machine it is pinned to is off or gone");
      expect(unpinLabelOf("octo")).toBe("Unpin @octo from a machine that is off or gone");
      expect(pinnedOnProfileOf("octo")).toBeNull();
    }

    await act(async () => {
      card("hosted").querySelector<HTMLButtonElement>('[data-testid="machines-unpin-octo"]')!.click();
    });
    expect(mocks.updateMyAgent).toHaveBeenCalledWith("agent-octo", { runtimeId: null, projectId: "project-a" });
  });

  it("stays its own machine that is off while no other runs its turns", async () => {
    mocks.listMyAgents.mockResolvedValue({ success: true, agents: [{ ...onClaudeCode, runtimeId: "computer" }] });
    const off = { ...computer, state: "offline", runsItsAgents: false };
    mocks.menu = { runtimeOptions: [hosted, off], currentRuntime: hosted };
    await renderPanel();

    expect(agentsIn("computer")).toEqual(["@claude"]);
    expect(titleOf("claude")).toBe("@claude is pinned to this machine");
  });

  it("is the selected machine for everyone when nobody is on Instafy AI", async () => {
    for (const answer of [
      // The person's default connection, and a server without Instafy AI.
      requirements({ hasDefaultCredential: true }),
      requirements({ managedAi: { enabled: false, available: false, label: "Instafy AI" } }),
      // An older controller, and one that did not answer.
      requirements({ managedAi: null }),
      requirements({ success: false, managedAi: null }),
      new Error("offline"),
    ]) {
      mocks.getCredentialRequirements.mockReset();
      if (answer instanceof Error) mocks.getCredentialRequirements.mockRejectedValue(answer);
      else mocks.getCredentialRequirements.mockResolvedValue(answer);
      await act(async () => root.render(null));
      await renderPanel();

      expect(agentsIn("computer")).toEqual(["@octo", "@reviewer", "@claude"]);
      expect(agentsIn("hosted")).toEqual([]);
      expect(notes()).toEqual([]);
    }
  });

  it("leaves an agent out until its AI is known, instead of moving its chip", async () => {
    let answer!: (value: unknown) => void;
    mocks.getCredentialRequirements.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const own = machine("own", { state: "offline", runsItsAgents: false });
    mocks.menu = { runtimeOptions: [computer, hosted, own], currentRuntime: computer };
    mocks.listMyAgents.mockResolvedValue({
      success: true,
      agents: [octo, onOwnAi, onClaudeCode, agent("scout", { runtimeId: "own" })],
    });
    await renderPanel();
    expect(agentsIn("computer")).toEqual(["@reviewer", "@claude"]);
    expect(agentsIn("hosted")).toEqual([]);
    expect(agentsIn("own")).toEqual([]);

    await act(async () => answer(requirements()));
    expect(agentsIn("computer")).toEqual(["@reviewer", "@claude"]);
    expect(agentsIn("hosted")).toEqual(["@octo", "@scout"]);
  });

  it("is the selected hosted machine at once, except for one on Claude Code, which never runs there", async () => {
    mocks.menu = { runtimeOptions: [hosted, computer], currentRuntime: hosted };
    mocks.getCredentialRequirements.mockReturnValue(new Promise(() => undefined));
    await renderPanel();

    expect(agentsIn("hosted")).toEqual(["@octo", "@reviewer"]);
    expect(titleOf("octo")).toBe("@octo rides the shared machine (default)");
    expect(agentsIn("computer")).toEqual([]);
  });
});
