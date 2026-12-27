// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAiFace } from "../../../../utils/aiFace";
import { useAgentProfileCards, useChatAgentRoster } from "../useChatAgentRoster";
import type { AgentDefaultAi } from "../agentMachine";
import type { RuntimeMenuOption } from "../../../../runtime/useRuntimeMenu";
import { AssistantSpeakerIdentityLabel } from "../AssistantSpeakerIdentityPill";
import type { AgentProfileCardProps } from "../AssistantAvatarPopover";
import { OPEN_AGENT_PROFILE_EVENT, resolveOpenedAgentIdentity, type OpenAgentProfileDetail } from "../agentProfileOpen";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { core: { enabled: true }, agents: { list: mocks.list } } }));
vi.mock("../AssistantAvatarPopover", () => ({ AssistantAvatarPopover: () => null }));
vi.mock("../ChatMessageAvatar", () => ({ ChatMessageAvatar: () => <span /> }));
const ownAgent = {
  id: "own-bot", handle: "build", displayName: "My build bot", avatarSeed: "own-photo",
  bio: "My bot bio", description: null, provider: "openai", model: null, reasoningEffort: null,
  credentialId: null, runtimeId: "own-runtime", createdAt: "", updatedAt: "",
};
const args = {
  activeConversationId: "conversation", activeProjectId: "project", currentUserId: "viewer",
  agentHandles: ["build"], assistantEnabled: false, extraAgentHandles: [], runs: {},
  onRemoveAgentHandle: vi.fn(), setChatSendQueue: vi.fn(), showStatus: vi.fn(),
  stickyMentionedAgentByConversationRef: { current: new Map<string, string>() },
};
type Machine = Pick<RuntimeMenuOption, "id" | "isAuto" | "isPrivateSelfHosted" | "label" | "resources" | "runsItsAgents" | "state">;
const myMachine: Machine = { id: "current", label: "My machine", state: "online" };
const instafyAi: AgentDefaultAi = { hasDefaultCredential: false, managedAi: { enabled: true } };

describe("exact bot profile identities", () => {
  let root: Root;
  let container: HTMLDivElement;
  let roster: ReturnType<typeof useChatAgentRoster> & ReturnType<typeof useAgentProfileCards>;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.list.mockReset().mockResolvedValue({ success: true, agents: [ownAgent] });
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
  function Harness({ userId = "viewer", extraAgentHandles = [], machines = [], current = myMachine, defaultAi = null }: {
    userId?: string; extraAgentHandles?: string[]; machines?: Machine[]; current?: Machine; defaultAi?: AgentDefaultAi | null;
  }) {
    const agents = useChatAgentRoster({ ...args, currentUserId: userId, extraAgentHandles });
    const runtimeOptions = [current, ...machines].filter((machine) => !machine.isAuto);
    const cards = useAgentProfileCards({
      ...agents,
      activeProjectId: args.activeProjectId,
      defaultAi,
      machines: {
        currentRuntime: current,
        runtimeOptions,
        runtimeOptionsById: new Map(runtimeOptions.flatMap((machine) => (machine.id ? [[machine.id, machine] as const] : []))),
      },
      onOpenAgentProfileSettings: vi.fn(),
    });
    roster = { ...agents, ...cards };
    return null;
  }
  async function render(userId = "viewer", extraAgentHandles?: string[]) {
    await act(async () => root.render(<Harness userId={userId} extraAgentHandles={extraAgentHandles} />));
  }

  it("does not mix a teammate's bio with the same-handle own bot's identity or settings", async () => {
    await render();
    const card = roster.renderAssistantAvatar({ agent: { id: "peer-bot", handle: "build", avatarSeed: "peer-photo" } });
    expect(card.props).toMatchObject({ agentId: "peer-bot", agentAvatarSeed: "peer-photo", displayName: "@build", canEditProfile: false, pinnedRuntimeId: null });
    expect(card.props.onOpenSettings).toBeUndefined();
    expect(card.props.runtimeLabel).not.toBe("My machine");
  });

  it("only exact own IDs enable editing and handle-only links remain unidentified", async () => {
    await render();
    expect(roster.resolveAgentProfileCardProps("build", { id: "own-bot", handle: "build", avatarSeed: "older-photo" }))
      .toMatchObject({ agentId: "own-bot", canEditProfile: true, displayName: "My build bot", agentAvatarSeed: "own-photo" });
    expect(roster.resolveAgentProfileCardProps("build")).toMatchObject({ agentId: null, canEditProfile: false, displayName: "@build" });
  });

  it("names the agent's own machine on its card, and the space's while that one is off", async () => {
    const own: Machine = { id: "own-runtime", label: "Build box", state: "idle" };
    for (const [machine, shown] of [
      [own, { pinnedRuntimeId: "own-runtime", runtimeLabel: "Build box", runtimeState: "idle" }],
      [{ ...own, state: "offline", runsItsAgents: false }, { pinnedRuntimeId: null, runtimeLabel: "My machine", runtimeState: "online" }],
      [null, { pinnedRuntimeId: null, runtimeLabel: "My machine", runtimeState: "online" }],
    ] as const) {
      await act(async () => root.render(<Harness machines={machine ? [machine] : []} />));
      expect(roster.resolveAgentProfileCardProps("build", { id: "own-bot", handle: "build", avatarSeed: "own-photo" })).toMatchObject(shown);
    }
  });

  it("names the machine the people list does: the hosted one for an agent on Instafy AI, the one that is up for Auto", async () => {
    const card = () => roster.resolveAgentProfileCardProps("build", { id: "own-bot", handle: "build", avatarSeed: "own-photo" });
    const computer: Machine = { id: "computer", label: "My Mac", state: "online", isPrivateSelfHosted: true };
    const hosted: Machine = { id: "hosted", label: "Hosted Runtime", state: "idle", isPrivateSelfHosted: false };
    // The agent has no AI of its own and the person no default connection.
    await act(async () => root.render(<Harness current={computer} machines={[hosted]} defaultAi={instafyAi} />));
    expect(card()).toMatchObject({ pinnedRuntimeId: null, runtimeLabel: "Hosted Runtime", runtimeState: "idle" });
    // A space with no hosted machine yet: Instafy AI starts one, as the people list's card says.
    await act(async () => root.render(<Harness current={computer} defaultAi={instafyAi} />));
    expect(card()).toMatchObject({ runtimeLabel: "Instafy Cloud", runtimeState: "unknown" });
    // With a default connection the agent's turns run on the person's computer.
    await act(async () => root.render(<Harness current={computer} machines={[hosted]} defaultAi={{ ...instafyAi, hasDefaultCredential: true }} />));
    expect(card()).toMatchObject({ runtimeLabel: "My Mac", runtimeState: "online" });
    // "Auto" is a policy, not a machine.
    const auto: Machine = { id: null, label: "Auto (best available)", state: "online", isAuto: true };
    await act(async () => root.render(<Harness current={auto} machines={[{ ...hosted, state: "online" }]} />));
    expect(card()).toMatchObject({ runtimeLabel: "Hosted Runtime", runtimeState: "online" });
  });

  it("shows the load of the machine it names, and none while that one is off or starts", async () => {
    const card = () => roster.resolveAgentProfileCardProps("build", { id: "own-bot", handle: "build", avatarSeed: "own-photo" });
    const busy: Machine = { ...myMachine, resources: { cpuPct: 90 } };
    const starting: Machine = { id: "own-runtime", label: "Build box", state: "booting", resources: null };
    await act(async () => root.render(<Harness current={busy} machines={[starting]} />));
    expect(card()).toMatchObject({ runtimeLabel: "Build box", runtimeState: "booting", resourcesSummary: null });
    await act(async () => root.render(<Harness current={busy} machines={[{ ...starting, state: "online", resources: { cpuPct: 5 } }]} />));
    expect(card()).toMatchObject({ runtimeLabel: "Build box", resourcesSummary: "CPU 5%" });
    await act(async () => root.render(<Harness current={busy} machines={[{ ...starting, state: "idle", resources: { cpuPct: 5 } }]} />));
    expect(card()).toMatchObject({ runtimeLabel: "Build box", runtimeState: "idle", resourcesSummary: "CPU 5%" });
    await act(async () => root.render(<Harness current={busy} />));
    expect(card()).toMatchObject({ runtimeLabel: "My machine", resourcesSummary: "CPU 90%" });
    // The controller keeps the last load a machine reported after it stops.
    const lastLoad = { cpuPct: 37 };
    await act(async () => root.render(<Harness current={busy} machines={[{ ...starting, resources: lastLoad }]} />));
    expect(card()).toMatchObject({ runtimeLabel: "Build box", runtimeState: "booting", resourcesSummary: null });
    // A hosted machine that went to sleep, named for an agent on Instafy AI
    // while the person's computer is selected, and as the selected machine.
    const computer: Machine = { id: "computer", label: "My Mac", state: "online", isPrivateSelfHosted: true, resources: { cpuPct: 12 } };
    const asleep: Machine = {
      id: "hosted", label: "Instafy Cloud", state: "offline", isPrivateSelfHosted: false, runsItsAgents: false, resources: lastLoad,
    };
    await act(async () => root.render(<Harness current={computer} machines={[asleep]} defaultAi={instafyAi} />));
    expect(card()).toMatchObject({ runtimeLabel: "Instafy Cloud", runtimeState: "offline", resourcesSummary: null });
    await act(async () => root.render(<Harness current={asleep} />));
    expect(card()).toMatchObject({ runtimeLabel: "Instafy Cloud", runtimeState: "offline", resourcesSummary: null });
  });

  it("retains the exact ID from metadata when the display identity lacks one", async () => {
    await render();
    const card = roster.renderAssistantAvatar({ agent: { id: "peer-bot", handle: "build" } }, { handle: "build", avatarSeed: "peer-photo" });
    expect(card.props).toMatchObject({ agentId: "peer-bot", agentAvatarSeed: "peer-photo", canEditProfile: false });
  });

  it("checks older routing hints on demand without refetching on each focus", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      await render();
      await act(async () => roster.refreshAvailableAgents({ ifStale: true }));
      expect(mocks.list).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(132_000);
      await act(async () => roster.refreshAvailableAgents({ ifStale: true }));
      expect(mocks.list).toHaveBeenCalledTimes(2);
      await act(async () => roster.refreshAvailableAgents());
      expect(mocks.list).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it("retains only the viewer's Octo layout ID across a chat remount", async () => {
    const octo = { ...ownAgent, id: "own-octo", handle: "octo", avatarSeed: "octo" };
    mocks.list.mockResolvedValueOnce({ success: true, agents: [octo] });
    await render();
    await act(async () => root.render(null));
    mocks.list.mockReturnValue(new Promise(() => {}));
    await render();
    expect(roster.layoutOctoId).toBe(octo.id);
    expect(roster.availableAgents).toEqual([]);
    await render("other-user");
    expect(roster.layoutOctoId).toBeNull();
    expect(roster.rosterLookup).toBe("waiting");
  });

  it("settles a failed first lookup without treating the roster as empty", async () => {
    args.onRemoveAgentHandle.mockClear();
    mocks.list.mockRejectedValueOnce(new Error("offline"));
    await render("offline-user", ["build"]);
    expect(roster.rosterLookup).toBe("failed");
    expect(args.onRemoveAgentHandle).not.toHaveBeenCalled();
  });

  it("discards old-account roster responses instead of granting edit ownership", async () => {
    await render();
    let resolveOld!: (value: { success: true; agents: typeof ownAgent[] }) => void;
    mocks.list.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    let pending!: Promise<void>;
    await act(async () => { pending = roster.refreshAvailableAgents(); });
    mocks.list.mockResolvedValueOnce({ success: true, agents: [] });
    await render("other-user");
    await act(async () => { resolveOld({ success: true, agents: [ownAgent] }); await pending; });
    expect(roster.availableAgents).toEqual([]);
    expect(roster.resolveAgentProfileCardProps("build", { id: "own-bot", handle: "build", avatarSeed: "own-photo" }).canEditProfile).toBe(false);
  });

  it("draws a mention chip's card for the viewer's own agent with the gutter's face, and any other as known by name", async () => {
    await render();
    const face = (props: AgentProfileCardProps) => resolveAiFace({
      handle: props.agentHandle, avatarSeed: props.agentAvatarSeed, agentId: props.agentId, textOnly: props.agentTextOnly,
    });
    // The gutter of a row the viewer's bot wrote, stamped with its id.
    const gutter = roster.renderAssistantAvatar({ agent: { id: "own-bot", handle: "build", avatarSeed: "older-photo" } });
    // A "@build" chip in a message names the bot by its handle alone.
    const mentioned = resolveOpenedAgentIdentity({ handle: "build" }, roster.agentByHandle);
    const card = { ...roster.resolveAgentProfileCardProps("build", mentioned), agentTextOnly: !mentioned };
    expect(card).toMatchObject({ agentId: "own-bot", canEditProfile: true, agentAvatarSeed: "own-photo" });
    expect(face(card)).toEqual(face(gutter.props as AgentProfileCardProps));
    // No saved agent of the viewer's has the handle: the hollow face.
    const unknown = resolveOpenedAgentIdentity({ handle: "zed" }, roster.agentByHandle);
    expect(unknown).toBeNull();
    expect(face({ ...roster.resolveAgentProfileCardProps("zed", unknown), agentTextOnly: true })).toEqual({ kind: "unknown" });
    // A speaker label hands over its row's identity as observed.
    expect(resolveOpenedAgentIdentity({ handle: "build", agentId: "peer-bot", avatarSeed: "peer-photo" }, roster.agentByHandle))
      .toEqual({ handle: "build", avatarSeed: "peer-photo", id: "peer-bot" });
    expect(resolveOpenedAgentIdentity({ handle: "build", agentId: "peer-bot" }, roster.agentByHandle))
      .toEqual({ handle: "build", avatarSeed: "peer-bot", id: "peer-bot" });
  });

  it("draws a system row with Octo off as the conversation's primary agent, with the face the roster gives it", async () => {
    mocks.list.mockResolvedValue({ success: true, agents: [{ ...ownAgent, avatarSeed: "hatchling:8" }] });
    await render("viewer", ["build"]);
    // The getting-started card, a credential gate or a notice names no AI.
    const card = roster.renderAssistantAvatar(null).props as AgentProfileCardProps;
    expect(card).toMatchObject({ agentHandle: "build", agentId: "own-bot", agentAvatarSeed: "hatchling:8", canEditProfile: true });
    const profile = roster.agentByHandle.get("build");
    const rosterFace = resolveAiFace({ handle: "build", avatarSeed: profile?.avatarSeed, agentId: profile?.id });
    expect(resolveAiFace({ handle: card.agentHandle, avatarSeed: card.agentAvatarSeed, agentId: card.agentId }))
      .toEqual(rosterFace);
    expect(rosterFace).toEqual({ kind: "hatchling", n: 8, reason: "stamp" });
    // A handle on its own still names no one: only the conversation's own
    // primary agent is looked up by it.
    expect(roster.resolveAgentProfileCardProps("build")).toMatchObject({ agentId: null, canEditProfile: false });
  });

  it("forwards the observed identity when the mobile speaker avatar opens a profile", async () => {
    const seen: OpenAgentProfileDetail[] = [];
    const handler = (event: Event) => seen.push((event as CustomEvent<OpenAgentProfileDetail>).detail);
    window.addEventListener(OPEN_AGENT_PROFILE_EVENT, handler);
    try {
      await act(async () => root.render(<AssistantSpeakerIdentityLabel handle="build" metadata={{ agent: { id: "peer-bot", handle: "build", avatarSeed: "peer-photo" } }} />));
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-speaker-agent-profile"]')!.click());
      expect(seen).toEqual([{ handle: "build", agentId: "peer-bot", avatarSeed: "peer-photo" }]);
    } finally {
      window.removeEventListener(OPEN_AGENT_PROFILE_EVENT, handler);
    }
  });
});
