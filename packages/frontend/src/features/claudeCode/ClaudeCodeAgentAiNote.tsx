import { useEffect, useRef, useState } from "react";
import { Text } from "../../components/Text";
import type { FrontendTurnEngineAgentAiNoteProps } from "../frontendFeatureModule";
import { CLAUDE_CODE_COPY } from "./claudeCodeCopy";
import {
  claudeCodeDesktopHostAvailable,
  readClaudeCodeDesktopStatus,
  readThisComputerRuntime,
  type ClaudeCodeDesktopStatus,
} from "./claudeCodeDesktop";
import { THIS_COMPUTER, claudeCodeComputerName, claudeCodeRuntimeLogin } from "./claudeCodeTurnPresentation";

const COPY = CLAUDE_CODE_COPY.agentAi;

function setupAdvice(
  { runtimeStatus, signInId }: FrontendTurnEngineAgentAiNoteProps,
  /** What this computer's Desktop said; null outside Desktop, before it answered, and when it didn't. */
  desktop: ClaudeCodeDesktopStatus | null,
): { message: string; steps?: string } | null {
  const here = desktop?.supported && !desktop.consented ? { message: COPY.setUpHere } : null;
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
    computer ??= claudeCodeComputerName(entry) ?? COPY.yourComputer;
  }
  if (computer) {
    return { message: COPY.signInOn(computer), steps: computer === THIS_COMPUTER ? COPY.signInStepsHere : COPY.signInSteps };
  }
  // On a Mac, Your AI's own row says the rest. Desktop on Windows or Linux
  // says it can't run Claude Code, and has no such row: like the web and
  // phones, it says where the login can be used.
  if (claudeCodeDesktopHostAvailable() && desktop?.supported !== false) return here;
  if (limited) return { message: CLAUDE_CODE_COPY.notReady.plan_limit };
  return { message: unavailable ? COPY.checkLogin : COPY.startSpace, steps: COPY.existingLoginSteps };
}

/** An agent can be saved before any computer is set up. Its turns wait until one is. */
export function ClaudeCodeAgentAiNote(props: FrontendTurnEngineAgentAiNoteProps) {
  const { resolveControllerUrl } = props;
  const [desktop, setDesktop] = useState<ClaudeCodeDesktopStatus | null>(null);
  const resolveControllerUrlRef = useRef(resolveControllerUrl);
  resolveControllerUrlRef.current = resolveControllerUrl;

  useEffect(() => {
    if (!claudeCodeDesktopHostAvailable()) {
      return undefined;
    }
    let cancelled = false;
    void (async () => {
      const controllerUrl = await resolveControllerUrlRef.current().catch(() => null);
      // With the runtime it runs here, which the note names this computer by.
      const [status] = await Promise.all([readClaudeCodeDesktopStatus(controllerUrl), readThisComputerRuntime()]);
      if (!cancelled) {
        setDesktop(status);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const advice = setupAdvice(props, desktop);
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
