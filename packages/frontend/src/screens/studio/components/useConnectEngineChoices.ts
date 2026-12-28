import { useMemo } from "react";
import {
  turnEngineAgentAiRequestFields,
  type FrontendTurnEngineConnectContext,
} from "../../../features/frontendFeatureModule";
import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { useOfferedTurnEngines } from "../../../features/useOfferedTurnEngines";
import { updateMyAgent, type ControllerAgentProfile } from "../../../services/runtimeController/agents";
import type { StatusContextValue } from "../../../status/StatusProvider";
import { emitAiConfigChanged } from "./aiConfigEvents";
import type { CredentialsConnectEngineChoices } from "./CredentialsConnectModal";

/**
 * Turn engines such as Claude Code where the chat asks for an AI: the
 * getting-started card, whose line names them, and the Add AI connection
 * window it and the composer's gate open (docs/Local-Engine-Turns.md 5.4).
 * Choosing one makes it the AI of `agent`, the person's agent that the
 * message goes to, in every space. Null while there is none to offer.
 */
export function useConnectEngineChoices({
  asksForAi,
  agent,
  projectId,
  fetchRuntimeStatus,
  resolveControllerUrl,
  showStatus,
}: Omit<FrontendTurnEngineConnectContext, "projectId"> & {
  /** The chat asks for an AI, or its window is open. */
  asksForAi: boolean;
  agent: ControllerAgentProfile | null;
  projectId: string | null;
  showStatus: StatusContextValue["showStatus"];
}): CredentialsConnectEngineChoices | null {
  const engines = useOfferedTurnEngines({
    enabled: asksForAi && agent !== null,
    projectId,
    fetchRuntimeStatus,
    resolveControllerUrl,
  });
  return useMemo(() => {
    if (!agent || engines.length === 0) {
      return null;
    }
    const agentName = agent.displayName?.trim() || `@${agent.handle}`;
    return {
      engines,
      agentName,
      resolveControllerUrl,
      onChoose: async (engineId, fields) => {
        const saved = await updateMyAgent(agent.id, { ...turnEngineAgentAiRequestFields(fields), provider: engineId });
        if (!saved.success) {
          const refusal = saved.code
            ? turnEngineAgentAiOf(engineId)?.agentAi.describeSaveRefusal({
                code: saved.code,
                details: saved.details ?? null,
              })
            : null;
          showStatus(refusal ?? saved.error ?? `${agentName} still has the AI it had. Try again.`, "error", 6000);
          return false;
        }
        // The chat reads its agents again, and the card then names the engine.
        emitAiConfigChanged("agent_updated");
        return true;
      },
    };
  }, [agent, engines, resolveControllerUrl, showStatus]);
}
