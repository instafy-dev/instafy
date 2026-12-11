import { useQuery } from "@tanstack/react-query";
import { Field } from "../../../components/Field";
import { Input } from "../../../components/Input";
import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { controllerClient } from "../../../sdk/instafy";
import { getCredentialRequirements } from "../../../services/runtimeController/credentials";

/** The controller repeats in whole hours: it refuses half an hour and reads 0 as 1. */
export function isWholeHours(hours: number): boolean {
  return Number.isInteger(hours) && hours >= 1;
}

export const INTERVAL_HOURS_ERROR = "Enter a whole number of hours. Every hour is the fastest repeat.";

/**
 * What a repeat takes of the prompts Instafy AI gives a person each day, once
 * it takes half of them: a slower one leaves room for the person's own chats.
 */
export function describeDailyPrompts(hours: number, dailyPrompts: number): string | null {
  const runs = isWholeHours(hours) ? Math.ceil(24 / hours) : 0;
  if (dailyPrompts <= 0 || runs * 2 < dailyPrompts) return null;
  return runs > dailyPrompts
    ? `That's ${runs} runs a day. Instafy AI includes ${dailyPrompts} prompts a day, so some won't start.`
    : `That's ${runs} runs a day. Instafy AI includes ${dailyPrompts} prompts a day, and your chats use them too.`;
}

export function AutomationIntervalField({ id, userId, value, onChange }: {
  id: string;
  userId: string | null;
  /** NaN while the field is empty. */
  value: number;
  onChange: (hours: number) => void;
}) {
  const dailyPrompts = useQuery({
    queryKey: ["automation-daily-prompts", userId],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const [{ managedAi, hasDefaultCredential }, { success, agents }] = await Promise.all([
        getCredentialRequirements(), controllerClient.agents.list(),
      ]);
      // Octo does the runs. They take none of these prompts when it has an AI of its own (a connection,
      // or a turn engine) or the person has a default connection, and nothing is said while that is unknown.
      const octo = agents.find(({ handle }) => handle.toLowerCase() === "octo");
      const ownAi = hasDefaultCredential || octo?.credentialId || turnEngineAgentAiOf(octo?.provider);
      return success && managedAi?.enabled && !ownAi ? managedAi.dailyPromptLimit : 0;
    },
  }).data ?? 0;
  const hint = describeDailyPrompts(value, dailyPrompts);
  const hintId = `${id}-hint`;

  return (
    <Field label="Interval hours" htmlFor={id} hint={hint ? <span id={hintId} data-testid="automation-interval-hint">{hint}</span> : null}>
      <Input
        id={id}
        type="number"
        min={1}
        value={Number.isNaN(value) ? "" : value}
        onChange={(event) => onChange(event.target.value === "" ? Number.NaN : Number(event.target.value))}
        aria-describedby={hint ? hintId : undefined}
        data-testid="automation-interval-input"
      />
    </Field>
  );
}
