import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { Text } from "../../components/Text";
import type { ControllerRuntimeClaudeCode } from "../../services/runtimeController/runtimes";
import { CLAUDE_CODE_COPY, claudeCodeLoginRefusalSentence } from "./claudeCodeCopy";
import { claudeCodeLoginLimitResetsAt, claudeCodeLoginsSnapshot, type ClaudeCodeLogin } from "./claudeCodeLoginsStore";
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

/**
 * The last Try now: under way, or ended with the login at its limit until
 * `until`, since a turn reached it again (`limitAgain`) or this computer never
 * let go of it (`stillHeld`).
 */
type LoginTry =
  | { loginId: string; state: "trying" }
  | { loginId: string; state: "limitAgain"; until: number }
  | { loginId: string; state: "stillHeld"; until: string | null };

/** What the row reads after a try: this computer's Claude Code, and the person's logins, null when they couldn't be listed. */
type TryReading = { capability: ControllerRuntimeClaudeCode | null; logins: readonly ClaudeCodeLogin[] | null };

/**
 * Try now, for a login at its Claude plan's limit whose plan has room again
 * before the reset (docs/Local-Engine-Turns.md 11.20): the person upgraded,
 * say, or signed its folder in to another account. The controller forgets the
 * limit it recorded, so the login's waiting turns are leased again. The
 * computer whose turn reached the limit holds the login itself too (11.11).
 * The controller tells it to try the login again with the answer to its next
 * lease poll, and it registers again once it has, within seconds. The row
 * reads on for as long as after any change (`delaysMs`), also once it has: a
 * turn that waited may reach the limit again moments later.
 */
export function useClaudeCodeLoginTryNow({ change, refresh, delaysMs }: {
  /** Makes a change to the person's logins, as the row does: resolves to whether it was made. */
  change: (key: string, make: () => Promise<string | null>) => Promise<boolean>;
  /** Reads this computer and the person's logins again, or undefined when that computer couldn't be read. */
  refresh: () => Promise<TryReading | undefined>;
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
      setLastTry({ loginId, state: "trying" });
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
        if (attempt !== triesRef.current) {
          return;
        }
        // The controller had forgotten the limit, so a turn reached it since. This
        // computer may let go of the login and hold it again between two reads.
        const limitAgain = claudeCodeLoginLimitResetsAt(reading?.logins ?? null, loginId);
        if (limitAgain !== null) {
          setLastTry({ loginId, state: "limitAgain", until: limitAgain });
          return;
        }
        held = reading ? heldHere(reading.capability, loginId) : held;
        if (reading && !held) {
          setLastTry(null);
        }
      }
      if (attempt === triesRef.current) {
        setLastTry(held && { loginId, state: "stillHeld", until: held.until });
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
  const trying = own?.state === "trying";
  // Only while it is the limit that try left: a later one is another to try.
  const outcome =
    own?.state === "limitAgain" && claudeCodeLoginLimitResetsAt(claudeCodeLoginsSnapshot(), loginId) === own.until
      ? COPY.limitAgain
      : own?.state === "stillHeld" && heldHere(capability, loginId)?.until === own.until
        ? COPY.stillHeldHere
        : null;
  return (
    <div className="space-y-1" data-testid={testId}>
      <Text as="div" variant="caption" tone="muted" role={outcome ? "status" : undefined}>
        {outcome ?? COPY.tryNowHint}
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
