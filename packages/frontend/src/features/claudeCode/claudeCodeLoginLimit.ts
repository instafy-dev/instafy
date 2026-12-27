import { formatUsageLimitResetTime } from "../../conversations/usageLimitReset";
import type { ControllerRuntimeClaudeCodeLogin } from "../../services/runtimeController/runtimes";
import { CLAUDE_CODE_COPY } from "./claudeCodeCopy";
import { claudeCodeLoginLimitResetsAt, claudeCodeLoginsSnapshot } from "./claudeCodeLoginsStore";

const COPY = CLAUDE_CODE_COPY.yourAi.logins;

/**
 * What Your AI says of one of the person's logins at its Claude plan's limit
 * (docs/Settings-UI.md), null while nothing holds it. Until the later of two
 * resets no turn runs on it here: the one the controller recorded, which holds
 * the login on every computer (docs/Local-Engine-Turns.md 11.20), and the one
 * this computer holds it for itself (`attested`, 11.11), which a restart
 * forgets.
 */
export function claudeCodeLoginLimitSentence(
  loginId: string,
  attested: ControllerRuntimeClaudeCodeLogin | null,
  now: number,
): string | null {
  const recorded = claudeCodeLoginLimitResetsAt(claudeCodeLoginsSnapshot(), loginId, now);
  const heldHere = attested?.reason === "plan_limit";
  if (recorded === null && !heldHere) {
    return null;
  }
  const heldUntil = heldHere ? Date.parse(attested.resetsAt ?? "") : Number.NaN;
  const resetsAt = Math.max(recorded ?? 0, heldUntil > now ? heldUntil : 0);
  return resetsAt > 0 ? `${COPY.planLimitBefore} ${formatUsageLimitResetTime(resetsAt, now)}.` : COPY.planLimitNoTime;
}
