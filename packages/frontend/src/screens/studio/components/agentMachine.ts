import type { RuntimeMenuOption } from "../../../runtime/useRuntimeMenu";

type AgentMachineOption = Pick<RuntimeMenuOption, "id" | "isAuto" | "isPrivateSelfHosted" | "state">;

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
