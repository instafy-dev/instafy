import { useEffect, useRef, useState } from "react";
import { Text } from "../../components/Text";
import type { FrontendTurnEngineAgentAiNoteProps } from "../frontendFeatureModule";
import { CLAUDE_CODE_COPY } from "./claudeCodeCopy";
import { claudeCodeDesktopHostAvailable, readClaudeCodeDesktopStatus } from "./claudeCodeDesktop";
import { claudeCodeRuntimeLogin } from "./claudeCodeTurnPresentation";

const COPY = CLAUDE_CODE_COPY.agentAi;

function setupAdvice(
  { runtimeStatus, signInId }: FrontendTurnEngineAgentAiNoteProps,
  notSetUpHere: boolean,
): { message: string; steps?: string } | null {
  const here = notSetUpHere ? { message: COPY.setUpHere } : null;
  if (!runtimeStatus?.claudeCodeLane || signInId === undefined) return here;
  if (signInId === null) return { message: here?.message ?? COPY.noLogins, steps: COPY.setupSteps };

  // Only an online computer reporting this login can tell us to sign in.
  let computer: string | null = null;
  let unavailable = false;
  let limited = false;
  for (const entry of runtimeStatus.runtimes) {
    if (entry.health === "offline") continue;
    const login = claudeCodeRuntimeLogin(entry.claudeCode, signInId);
    if (!login) continue;
    if (!login.ready) {
      if (login.reason === "plan_limit") limited = true;
      else unavailable = true;
      continue;
    }
    if (login.signedIn !== false) return here;
    computer ??= entry.displayName?.trim() || COPY.yourComputer;
  }
  if (computer) return { message: COPY.signInOn(computer), steps: COPY.signInSteps };
  if (claudeCodeDesktopHostAvailable()) return here;
  if (limited) return { message: CLAUDE_CODE_COPY.notReady.plan_limit };
  return { message: unavailable ? COPY.checkLogin : COPY.startSpace, steps: COPY.existingLoginSteps };
}

/** An agent can be saved before any computer is set up. Its turns wait until one is. */
export function ClaudeCodeAgentAiNote(props: FrontendTurnEngineAgentAiNoteProps) {
  const { resolveControllerUrl } = props;
  const [notSetUpHere, setNotSetUpHere] = useState(false);
  const resolveControllerUrlRef = useRef(resolveControllerUrl);
  resolveControllerUrlRef.current = resolveControllerUrl;

  useEffect(() => {
    if (!claudeCodeDesktopHostAvailable()) {
      return undefined;
    }
    let cancelled = false;
    void (async () => {
      const controllerUrl = await resolveControllerUrlRef.current().catch(() => null);
      const desktop = await readClaudeCodeDesktopStatus(controllerUrl);
      if (!cancelled) {
        setNotSetUpHere(Boolean(desktop?.supported && !desktop.consented));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const advice = setupAdvice(props, notSetUpHere);
  if (!advice) return null;

  return (
    <div className="space-y-1 break-words">
      <Text as="p" variant="caption" tone="secondary" data-testid="agent-profile-claude-code-set-up">
        {advice.message}
      </Text>
      {advice.steps ? (
        <details className="space-y-1">
          <summary className="w-fit cursor-pointer rounded-lg py-1 text-xs font-medium pointer-coarse:py-3.5">
            {COPY.showSetup}
          </summary>
          <Text as="p" variant="caption" tone="muted">
            {advice.steps}
          </Text>
        </details>
      ) : null}
    </div>
  );
}
