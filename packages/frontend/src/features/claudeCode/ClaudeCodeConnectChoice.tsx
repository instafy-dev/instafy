import { useState } from "react";
import { Laptop } from "iconoir-react";
import { EntityRow } from "../../components/EntityRow";
import { Text } from "../../components/Text";
import type { FrontendTurnEngineConnectChoiceProps, FrontendTurnEngineConnectContext } from "../frontendFeatureModule";
import { CLAUDE_CODE_COPY, claudeCodeDesktopProblemSentence } from "./claudeCodeCopy";
import {
  ClaudeCodeDesktopActionError,
  claudeCodeDesktopHostAvailable,
  claudeCodeLoginSetUpHere,
  invokeClaudeCodeDesktopAction,
  readClaudeCodeDesktopStatus,
  type ClaudeCodeDesktopStatus,
} from "./claudeCodeDesktop";
import { loadClaudeCodeLogins } from "./claudeCodeLoginsStore";
import { ClaudeCodeLoginChangeError, turnOnClaudeCodeHere } from "./claudeCodeSetUp";

const COPY = CLAUDE_CODE_COPY.connect;

/** In Instafy Desktop where its module is supported (macOS in v1), for a person the controller's lane covers. */
export async function isClaudeCodeOfferedHere({
  projectId,
  fetchRuntimeStatus,
  resolveControllerUrl,
}: FrontendTurnEngineConnectContext): Promise<boolean> {
  if (!claudeCodeDesktopHostAvailable()) {
    return false;
  }
  const desktop = await readClaudeCodeDesktopStatus(await resolveControllerUrl().catch(() => null));
  if (!desktop?.supported) {
    return false;
  }
  const status = await fetchRuntimeStatus({ projectId, quietOnAbort: true });
  return status?.claudeCodeLane === true;
}

/** Why Desktop has no copy of Claude Code it can use, in words. */
function noCopySentence({ problem, shellSetting }: ClaudeCodeDesktopStatus): string {
  return !problem || problem === "not_found"
    ? COPY.notFound
    : `${claudeCodeDesktopProblemSentence(problem, shellSetting ?? null)} ${COPY.inYourAi}`;
}

/**
 * "Claude Code on this computer" in the Add AI connection window
 * (docs/Local-Engine-Turns.md 5.4). One press does what Use Claude Code on
 * this computer does in Your AI: it looks for the program, asks through
 * Desktop's own consent dialog, and then hands over the login that is set up
 * here for the agent to run on. Where it is on already, it asks nothing. A
 * person who says no to the dialog is back at the window, with nothing changed.
 */
export function ClaudeCodeConnectChoice({
  agentName,
  isDisabled,
  resolveControllerUrl,
  onBusyChange,
  onReady,
}: FrontendTurnEngineConnectChoiceProps) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const setUp = async (): Promise<string | null> => {
    const controllerUrl = await resolveControllerUrl().catch(() => null);
    let desktop = await readClaudeCodeDesktopStatus(controllerUrl);
    if (!desktop?.consented) {
      if (!desktop?.found) {
        desktop = await invokeClaudeCodeDesktopAction("detect", controllerUrl);
      }
      if (!desktop.found) {
        return noCopySentence(desktop);
      }
      desktop = (await turnOnClaudeCodeHere(controllerUrl, null)).answer;
      if (!desktop.consented) {
        return null;
      }
    }
    const here = desktop;
    const logins = await loadClaudeCodeLogins();
    if (!logins) {
      return CLAUDE_CODE_COPY.yourAi.logins.errors.listFailed;
    }
    const login = logins.find((candidate) => claudeCodeLoginSetUpHere(here, candidate.id));
    if (!login) {
      return COPY.noLoginHere;
    }
    // An agent that names no login runs on the person's first (11.19).
    await onReady({ claudeCodeLoginId: login.id === logins[0]?.id ? null : login.id });
    return null;
  };

  const choose = async () => {
    setBusy(true);
    onBusyChange(true);
    setProblem(null);
    try {
      setProblem(await setUp());
    } catch (error) {
      const words =
        error instanceof ClaudeCodeDesktopActionError || error instanceof ClaudeCodeLoginChangeError ? error.message : "";
      setProblem(words || CLAUDE_CODE_COPY.yourAi.actionFailed);
    } finally {
      setBusy(false);
      onBusyChange(false);
    }
  };

  return (
    <div>
      <EntityRow
        surface="outlined"
        density="compact"
        onPress={() => void choose()}
        isDisabled={isDisabled || busy}
        aria-label={CLAUDE_CODE_COPY.yourAi.enable}
        data-testid="credentials-connect-choice-claude-code"
        start={
          // The computer it runs on: there is no Anthropic logo (D28).
          <span
            className="flex h-9 w-9 items-center justify-center rounded-full bg-white/90 text-slate-900 ring-1 ring-black/5 dark:bg-slate-950/40 dark:text-slate-50 dark:ring-white/10"
            aria-hidden="true"
          >
            <Laptop className="h-5 w-5" />
          </span>
        }
        title={COPY.title}
        titleClassName="!whitespace-normal"
        subtitle={COPY.subtitle(agentName)}
        subtitleClassName="!whitespace-normal"
        end={<span className="text-xs font-medium">{busy ? COPY.settingUp : COPY.use}</span>}
      />
      {problem ? (
        <Text as="p" role="alert" variant="caption" tone="secondary" className="px-3 pt-1.5" data-testid="credentials-connect-claude-code-problem">
          {problem}
        </Text>
      ) : null}
    </div>
  );
}
