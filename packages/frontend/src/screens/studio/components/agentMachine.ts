import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import type { RuntimeMenuOption } from "../../../runtime/useRuntimeMenu";
import { runtimeEntryIsDispatchable } from "../../../runtime/utils/runtimeEntry";
import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";

// Show a next step, never a promise. Only the controller can check the
// owner, free slots and separate synced checkouts when the message is sent.
export function partnerMachineHint(entries: readonly ControllerRuntimeStatusEntry[], desktop: boolean) {
  const machines = entries.filter(entry => entry.provider === "self-hosted" && entry.isPrivateSelfHosted);
  if (machines.filter(entry => runtimeEntryIsDispatchable(entry)).length >= 2) return;
  if (desktop) return "desktop";
  return machines.length ? "machines" : "instructions";
}

type AgentMachineOption = Pick<RuntimeMenuOption, "id" | "isAuto" | "isPrivateSelfHosted" | "state">;

/**
 * The machine an agent is pinned to (`runtimeId`), while its turns run there.
 * Null for an agent without one, and while that machine is off or gone: until
 * it is back, the agent's turns run where those of an unpinned agent do
 * (docs/Runtime-Machines.md, "An agent's own machine").
 */
export function resolveOwnMachine<Option extends Pick<RuntimeMenuOption, "runsItsAgents">>(
  runtimeId: string | null | undefined,
  runtimeOptionsById: ReadonlyMap<string, Option>,
): Option | null {
  const machine = runtimeOptionsById.get(runtimeId?.trim() ?? "");
  return machine && machine.runsItsAgents !== false ? machine : null;
}

/**
 * The machine an unpinned agent on Instafy AI runs on, where the space's other
 * unpinned agents run on `shared`. Instafy AI does not run on a person's own
 * computer (docs/Credits-Billing.md), so there it is the space's hosted
 * machine: one that is not off, if there is one. Null while the space has none
 * yet.
 */
export function resolveInstafyAiMachine<Option extends AgentMachineOption>(
  shared: Option | null,
  runtimeOptions: readonly Option[],
): Option | null {
  if (shared?.isPrivateSelfHosted !== true) {
    return shared;
  }
  const hosted = runtimeOptions.filter(
    (option) => Boolean(option.id) && !option.isAuto && option.isPrivateSelfHosted !== true,
  );
  return hosted.find((option) => option.state !== "offline") ?? hosted[0] ?? null;
}

type TurnMachineOption = AgentMachineOption & Pick<RuntimeMenuOption, "runsItsAgents">;

/** A space's machines as the page knows them (useRuntimeMenu). */
export interface AgentMachines<Option> {
  currentRuntime: Option;
  runtimeOptions: readonly Option[];
  runtimeOptionsById: ReadonlyMap<string, Option>;
}

const UP_STATES = new Set(["ready", "online", "healthy"]);

/**
 * The machine an agent's turns run on, wherever the chat names it (the people
 * list, the agent's card): its own machine (resolveOwnMachine), else the
 * space's selected one, where "Auto" stands for the machine that is up, and
 * for an agent on Instafy AI the hosted machine resolveInstafyAiMachine names.
 * `pinned` is true for its own machine. No machine for an agent on Instafy AI
 * while a person's own computer is selected and the space has no hosted
 * machine yet.
 */
export function resolveAgentTurnMachine<Option extends TurnMachineOption>(
  runtimeId: string | null | undefined,
  onInstafyAi: boolean,
  machines: AgentMachines<Option>,
): { machine: Option | null; pinned: boolean } {
  const ownMachine = resolveOwnMachine(runtimeId, machines.runtimeOptionsById);
  if (ownMachine) {
    return { machine: ownMachine, pinned: true };
  }
  // "Auto" is a policy, not a machine: name the one that is up, and the
  // policy only while none is.
  const shared = machines.currentRuntime.isAuto
    ? machines.runtimeOptions.find(
        (candidate) =>
          Boolean(candidate.id) &&
          !candidate.isAuto &&
          UP_STATES.has(String(candidate.state ?? "").toLowerCase()),
      ) ?? machines.currentRuntime
    : machines.currentRuntime;
  return {
    machine: onInstafyAi ? resolveInstafyAiMachine(shared, machines.runtimeOptions) : shared,
    pinned: false,
  };
}

/** What decides the AI of an agent with none of its own, from the controller's credential requirements. */
export interface AgentDefaultAi {
  hasDefaultCredential: boolean;
  managedAi?: { enabled: boolean; available?: boolean } | null;
}

/**
 * Whether an agent's turns run on Instafy AI, as the controller decides it for
 * a message: the agent has no AI of its own (a connection, or a turn engine
 * such as Claude Code), the person has no default connection, and Instafy AI is
 * on. That holds also while its prompts for the day are used up. Null while the
 * page has not read `defaultAi` yet.
 */
export function agentRunsOnInstafyAi(
  agent: { credentialId?: string | null; provider?: string | null },
  defaultAi: AgentDefaultAi | null,
): boolean | null {
  if (agent.credentialId || turnEngineAgentAiOf(agent.provider)) {
    return false;
  }
  return defaultAi && defaultAi.managedAi?.enabled === true && !defaultAi.hasDefaultCredential;
}
