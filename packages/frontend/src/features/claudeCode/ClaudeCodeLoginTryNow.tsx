import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { Text } from "../../components/Text";
import type { ControllerRuntimeClaudeCode } from "../../services/runtimeController/runtimes";
import { CLAUDE_CODE_COPY, claudeCodeLoginRefusalSentence } from "./claudeCodeCopy";
import { claudeCodeRuntimeLogin } from "./claudeCodeTurnPresentation";

const COPY = CLAUDE_CODE_COPY.yourAi.logins;

/** Whether what Your AI says of a login is that it reached its plan's limit. */
export function saysClaudeCodeLoginLimit(sentence: string | null): boolean {
  return sentence !== null && (sentence === COPY.planLimitNoTime || sentence.startsWith(COPY.planLimitBefore));
}

/** The reset this computer itself holds a login until (11.11), null when it holds none or gave no time. */
function heldHere(capability: ControllerRuntimeClaudeCode | null, loginId: string): { until: string | null } | null {
  const attested = claudeCodeRuntimeLogin(capability, loginId);
  return attested?.reason === "plan_limit" ? { until: attested.resetsAt } : null;
}

/** The last Try now: under way, or ended with this computer still holding the login, until `until`. */
type LoginTry = { loginId: string; trying: true } | { loginId: string; trying: false; until: string | null };

/**
 * Try now, for a login at its Claude plan's limit whose plan has room again
 * before the reset (docs/Local-Engine-Turns.md 11.20): the person upgraded,
 * say, or signed its folder in to another account. The controller forgets the
 * limit it recorded, so the login's waiting turns are leased again. The
 * computer whose turn reached the limit holds the login itself too (11.11).
 * The controller tells it to try the login again with the answer to its next
 * lease poll, and it registers again once it has, within seconds, so the row
 * reads its status until then, for as long as after any change (`delaysMs`).
 */
export function useClaudeCodeLoginTryNow({ change, refresh, delaysMs }: {
  /** Makes a change to the person's logins, as the row does: resolves to whether it was made. */
  change: (key: string, make: () => Promise<string | null>) => Promise<boolean>;
  /** Reads this computer again: what its Claude Code reported, or undefined when that couldn't be read. */
  refresh: () => Promise<{ capability: ControllerRuntimeClaudeCode | null } | undefined>;
  delaysMs: readonly number[];
}): { lastTry: LoginTry | null; tryNow: (loginId: string) => Promise<void> } {
  const [lastTry, setLastTry] = useState<LoginTry | null>(null);
  /** Bumped by the next Try now, and by the row going, which end the reads of an earlier one. */
  const triesRef = useRef(0);
  useEffect(() => () => {
    triesRef.current += 1;
  }, []);

  const tryNow = useCallback(
    async (loginId: string) => {
      const attempt = ++triesRef.current;
      setLastTry({ loginId, trying: true });
      const cleared = await change(`tryNow:${loginId}`, async () => {
        // Loaded on demand, as the row loads it (docs/Local-Engine-Turns.md 5.1).
        const client = await import("../../services/runtimeController/claudeCodeLogins");
        const answer = await client.clearClaudeCodeLoginLimit(loginId);
        return answer.success ? null : claudeCodeLoginRefusalSentence(answer.code);
      });
      let held: { until: string | null } | null = null;
      for (const delay of cleared ? [0, ...delaysMs] : []) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (attempt !== triesRef.current) {
          return;
        }
        const reading = await refresh();
        held = reading ? heldHere(reading.capability, loginId) : held;
        if (reading && !held) {
          break;
        }
      }
      if (attempt === triesRef.current) {
        setLastTry(held && { loginId, trying: false, until: held.until });
      }
    },
    [change, delaysMs, refresh],
  );
  return { lastTry, tryNow };
}

/**
 * Try now beside what Your AI says of a login at its plan's limit, with what
 * it costs: a turn runs once (11.7), so one that reaches the limit again is
 * spent.
 */
export function ClaudeCodeLoginTryNow({ loginId, capability, lastTry, disabled, testId, onPress }: {
  loginId: string;
  /** What this computer's Claude Code last reported. */
  capability: ControllerRuntimeClaudeCode | null;
  lastTry: LoginTry | null;
  disabled: boolean;
  testId: string;
  onPress: () => void;
}) {
  const own = lastTry?.loginId === loginId ? lastTry : null;
  const trying = own?.trying === true;
  // Only while it is the hold that try left: one from a later turn is a limit reached since.
  const stillHeld = own?.trying === false && heldHere(capability, loginId)?.until === own.until;
  return (
    <div className="space-y-1" data-testid={testId}>
      <Text as="div" variant="caption" tone="muted" role={stillHeld ? "status" : undefined}>
        {stillHeld ? COPY.stillHeldHere : COPY.tryNowHint}
      </Text>
      <Button
        variant="secondary"
        size="xs"
        radius="full"
        isPending={trying}
        isDisabled={disabled || trying}
        data-testid={`${testId}-press`}
        onPress={onPress}
      >
        {trying ? COPY.tryingNow : COPY.tryNow}
      </Button>
    </div>
  );
}
