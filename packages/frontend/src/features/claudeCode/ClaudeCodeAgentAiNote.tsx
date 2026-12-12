import { useEffect, useRef, useState } from "react";
import { Text } from "../../components/Text";
import type { FrontendTurnEngineAgentAiNoteProps } from "../frontendFeatureModule";
import { CLAUDE_CODE_COPY } from "./claudeCodeCopy";
import { claudeCodeDesktopHostAvailable, readClaudeCodeDesktopStatus } from "./claudeCodeDesktop";
import { claudeCodeRuntimeLogin } from "./claudeCodeTurnPresentation";

const COPY = CLAUDE_CODE_COPY.agentAi;

/** Only an attestation for this viewer's selected login can name a computer. */
function signInComputer({ runtimeStatus, signInId }: FrontendTurnEngineAgentAiNoteProps): string | null {
  if (!runtimeStatus?.claudeCodeLane || !signInId) return null;
  let computer: string | null = null;
  for (const entry of runtimeStatus.runtimes) {
    if (entry.health === "offline") continue;
    const login = claudeCodeRuntimeLogin(entry.claudeCode, signInId);
    if (!login?.ready) continue;
    if (login.signedIn !== false) return null;
    computer ??= entry.displayName?.trim() || COPY.yourComputer;
  }
  return computer;
}

/** An agent can be saved before any computer is set up. Its turns wait until one is. */
export function ClaudeCodeAgentAiNote(props: FrontendTurnEngineAgentAiNoteProps) {
  const { resolveControllerUrl, runtimeStatus, signInId } = props;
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

  const signInOn = signInComputer(props);
  const noLogins = runtimeStatus?.claudeCodeLane && signInId === null;
  const message = signInOn
    ? COPY.signInOn(signInOn)
    : notSetUpHere
      ? COPY.setUpHere
      : noLogins ? COPY.noLogins : null;
  if (!message) return null;

  return (
    <div className="space-y-1">
      <Text as="p" variant="caption" tone="secondary" data-testid="agent-profile-claude-code-set-up">
        {message}
      </Text>
      {signInOn || noLogins ? (
        <details className="space-y-1">
          <summary className="w-fit cursor-pointer rounded-lg py-1 text-xs font-medium">{COPY.showSetup}</summary>
          <Text as="p" variant="caption" tone="muted">
            {signInOn ? COPY.signInSteps : COPY.setupSteps}
          </Text>
        </details>
      ) : null}
    </div>
  );
}
