import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import type { RuntimeMenuOption } from "../../../runtime/useRuntimeMenu";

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

/** What decides the AI of an agent with none of its own, from the controller's credential requirements. */
export interface AgentDefaultAi {
  hasDefaultCredential: boolean;
  managedAi?: { enabled: boolean } | null;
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
