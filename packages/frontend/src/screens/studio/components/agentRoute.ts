import type { ControllerAgentProfile, ControllerCredentialListItem } from "../../../sdk/instafy";
import { CONNECTION_SIGN_IN_KEY, signInKeyOf } from "../../../conversations/aiSignIns";
import { registeredTurnEngines, turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { AI_PROVIDER_OPTIONS } from "../../../utils/aiProviderModels";
import { isRecord } from "../../../utils/isRecord";
import { agentRunsOnInstafyAi, type AgentDefaultAi } from "./agentMachine";

type Connection = Pick<ControllerCredentialListItem, "id" | "metadata" | "kind" | "revokedAt">;

function connectionLabel(connection: Connection | null | undefined) {
  if (!connection || connection.revokedAt) return null;
  if (connection.kind === "codex_auth_json") return "Codex";
  const provider = isRecord(connection.metadata) ? connection.metadata.provider : null;
  return AI_PROVIDER_OPTIONS.find((option) => option.id === (provider || "openai"))?.label ?? null;
}

export type AgentRoute = {
  handle: string;
  primary: string | null;
  provider: string | null;
  engine: boolean;
  backup: boolean;
  resetsAt: number | null;
};

/** A private composer hint. Only the controller chooses a sign-in at dispatch. */
export function agentRoutes(
  agents: readonly ControllerAgentProfile[],
  credentials: readonly Connection[],
  defaultConnection: Connection | null,
  defaultAi: AgentDefaultAi,
  now: number,
): Map<string, AgentRoute> {
  const byId = new Map(credentials.map((credential) => [credential.id.toLowerCase(), credential]));
  return new Map(agents.map((agent) => {
    const handle = agent.handle.toLowerCase();
    const engine = turnEngineAgentAiOf(agent.provider);
    const primary = engine?.agentAi.label ?? (agentRunsOnInstafyAi(agent, defaultAi)
      ? "Instafy AI"
      : connectionLabel(agent.credentialId ? byId.get(agent.credentialId.toLowerCase()) : defaultConnection));
    const reset = Date.parse(agent.primaryLimit?.resetsAt ?? "");
    const resetsAt = reset > now ? reset : null;
    const backup = resetsAt && agent.primaryLimit?.backup ? signInKeyOf(agent.primaryLimit.backup) : null;
    const backupEngine = backup && registeredTurnEngines().find((item) => item.signIns?.refKey === backup.key);
    const provider = !backup ? primary : backup.key === CONNECTION_SIGN_IN_KEY
      ? connectionLabel(byId.get(backup.id)) ?? "Backup connection"
      : backupEngine?.agentAi?.label ?? "Backup AI";
    return [handle, { handle, primary, provider, engine: backup ? !!backupEngine : !!engine, backup: !!backup, resetsAt }];
  }));
}

export function routeWarning(routes: readonly AgentRoute[], now: number) {
  const limited = routes.find((route) => route.resetsAt && route.resetsAt > now);
  if (!limited?.resetsAt) return null;
  const reset = new Date(limited.resetsAt);
  const sameDay = reset.toDateString() === new Date(now).toDateString();
  const when = reset.toLocaleString(undefined, {
    ...(!sameDay ? { month: "short", day: "numeric" } as const : {}),
    hour: "numeric", minute: "2-digit",
  });
  const first = `${limited.primary || "@" + limited.handle} resets ${sameDay ? "at " : ""}${when}.`;
  if (!limited.backup) return `${first} Wait or change AI.`;
  const same = routes.length === 2 && routes.every((route) => route.provider === limited.provider);
  return `${first} ${same ? "Both agents" : "@" + limited.handle} would use ${limited.provider}.`;
}
