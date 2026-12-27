import type { ControllerAgentProfile, ControllerCredentialListItem } from "../../../sdk/instafy";
import {
  CONNECTION_SIGN_IN_KEY, connectionSignIn, signInKey, signInKeyOf, turnEngineSignIn, viewerSignInLabel, type ViewerSignIns,
} from "../../../conversations/aiSignIns";
import { registeredTurnEngines, turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { AI_PROVIDER_OPTIONS, normalizeAiProviderId } from "../../../utils/aiProviderModels";
import { savableCredentialLabel } from "../../../utils/credentialLabelRules";
import { isRecord } from "../../../utils/isRecord";
import { formatUsageLimitResetTime } from "../../../conversations/usageLimitReset";
import { agentRunsOnInstafyAi, type AgentDefaultAi } from "./agentMachine";

type Connection = Pick<ControllerCredentialListItem, "id" | "metadata" | "kind" | "revokedAt"> &
  Partial<Pick<ControllerCredentialListItem, "label">>;

type Account = {
  provider: string | null;
  providerKey?: string | null;
  /** Owner-side comparison only. Never render this key or send it with a message. */
  connectionKey?: string | null;
  accountLabel?: string | null;
  engine: boolean;
};

function accountLabel(label: string | null | undefined, provider: string | null): string | null {
  const name = savableCredentialLabel(label);
  if (!name || name === provider ||
    /^(ChatGPT( \d+)?|OpenAI|Codex|.* API key|Login session|Browser upload|Codex on this computer)$/i.test(name)) return null;
  return name;
}

function connectionAccount(connection: Connection | null | undefined): Account {
  if (!connection || connection.revokedAt) return { provider: null, engine: false };
  const chat = connection.kind === "codex_auth_json";
  const providerKey = chat ? "openai" : normalizeAiProviderId(
    isRecord(connection.metadata) ? connection.metadata.provider : null,
  );
  const provider = chat ? "Codex" : AI_PROVIDER_OPTIONS.find((option) => option.id === providerKey)?.label ?? null;
  return {
    provider, providerKey, engine: false, connectionKey: signInKey(connectionSignIn(connection.id)),
    accountLabel: accountLabel(connection.label, provider),
  };
}

export type AgentRoute = Account & {
  handle: string;
  primary: string | null;
  backup: boolean;
  /** When to ask the controller again. It may be an estimate. */
  resetsAt: number | null;
  blocked?: boolean;
  issue?: "limited" | "missing" | "unavailable" | "attachments";
};

/** A private composer hint. Only the controller chooses a sign-in at dispatch. */
export function agentRoutes(
  agents: readonly ControllerAgentProfile[],
  credentials: readonly Connection[],
  defaultConnection: Connection | null,
  defaultAi: AgentDefaultAi,
  now: number,
  { hasAttachments = false, signIns }: { hasAttachments?: boolean; signIns?: ViewerSignIns | null } = {},
): Map<string, AgentRoute> {
  const byId = new Map(credentials.map((credential) => [credential.id.toLowerCase(), credential]));
  const engines = registeredTurnEngines();
  function engineAccount(id: string, provider: string, loginId?: string | null): Account {
    const engine = engines.find((entry) => entry.id === id);
    const key = engine?.signIns?.refKey;
    const login = loginId && key ? turnEngineSignIn(key, loginId) : null;
    return {
      provider, providerKey: id, engine: true,
      connectionKey: login ? signInKey(login) : null,
      accountLabel: accountLabel(login && signIns ? viewerSignInLabel(login, signIns) : null, provider),
    };
  }
  const managed = agentRunsOnInstafyAi({}, defaultAi);
  const fallback: Account = managed
    ? { provider: "Instafy AI", providerKey: null, engine: false }
    : connectionAccount(defaultConnection);
  return new Map(agents.map((agent) => {
    const handle = agent.handle.toLowerCase();
    const engine = turnEngineAgentAiOf(agent.provider);
    const loginId = engine && engines.find((item) => item.id === engine.engineId)
      ?.signIns?.firstForAgent?.({ agent, fields: null });
    const first = engine ? engineAccount(engine.engineId, engine.agentAi.label, loginId)
      : agent.credentialId ? connectionAccount(byId.get(agent.credentialId.toLowerCase())) : fallback;
    const hint = agent.routeHint;
    const choice = hasAttachments ? hint?.attachments : hint?.text;
    const check = Date.parse((choice ? choice.checkAt : agent.primaryLimit?.resetsAt) ?? "");
    const resetsAt = check > now ? check : null;
    const current = !Number.isFinite(check) || resetsAt !== null;
    let issue: AgentRoute["issue"] = current ? hint?.reason ?? (resetsAt ? "limited" : undefined) : undefined;
    const candidate = current ? (choice ? choice.backup : resetsAt && agent.primaryLimit?.backup) : null;
    const backup = candidate ? signInKeyOf(candidate) : null;
    let account = first;
    let blocked = choice && current ? choice.blocked : !!issue && !backup;
    if (backup?.key === CONNECTION_SIGN_IN_KEY) {
      account = connectionAccount(byId.get(backup.id));
      if (!account.provider) account.provider = "Backup connection";
    } else if (backup) {
      const entry = engines.find((item) => item.signIns?.refKey === backup.key);
      account = entry ? engineAccount(entry.id, entry.agentAi?.label ?? "Backup AI", backup.id)
        : { provider: "Backup AI", engine: true };
    } else if (issue === "missing" && !engine) {
      account = fallback;
      blocked ||= !account.provider;
    }
    // A managed default still names its provider when the allowance runs out.
    if (managed && account === fallback && defaultAi.managedAi?.available === false) blocked = true;
    // Older controllers have no attachment-specific hint. Never predict a
    // local-engine backup for an image they cannot send there.
    if (hasAttachments && account.engine && issue !== "unavailable") {
      issue = "attachments";
      blocked = true;
      if (backup) account = { provider: null, engine: false };
    }
    return [handle, {
      handle, primary: first.provider, ...account, backup: !!backup && issue !== "attachments",
      resetsAt, issue, blocked,
    }];
  }));
}

function warnings(routes: readonly AgentRoute[], now: number) {
  return routes.filter((route) => route.resetsAt ? route.resetsAt > now : !!route.issue);
}

function attachmentWarning({ handle, engine, provider }: AgentRoute) {
  const why = engine && provider ? `runs on ${provider}, which can’t take attachments yet` : "can’t use this attachment here";
  return `@${handle} ${why}. Remove it or change AI.`;
}

/** Why a message can't take its attachments to these agents, or null when each of them can take it. */
export function attachmentRefusal(routes: ReadonlyMap<string, AgentRoute>, handles: readonly string[]): string | null {
  return handles.flatMap((handle) => {
    const route = routes.get(handle);
    return route?.issue === "attachments" ? [attachmentWarning(route)] : [];
  }).join(" ") || null;
}

export function firstRouteWarning(routes: readonly AgentRoute[], now: number) {
  const affected = warnings(routes, now);
  return affected.find((route) => route.blocked || !route.backup) ?? affected[0];
}

export function routeWarning(routes: readonly AgentRoute[], now: number) {
  const affected = warnings(routes, now);
  if (!affected.length) return null;
  return affected.map((route) => {
    const handle = "@" + route.handle;
    if (route.issue === "attachments") return attachmentWarning(route);
    if (route.issue === "unavailable") return `${handle}’s AI isn’t enabled. Change AI.`;
    const waiting = route.blocked ?? !route.backup;
    const reason = route.issue === "missing"
      ? `${handle} has no ${route.primary ?? "primary"} sign-in.`
      : `${handle}’s ${route.primary ?? "primary account"} reached its limit.`;
    if (waiting) {
      const when = route.resetsAt ? `Check again around ${formatUsageLimitResetTime(route.resetsAt, now)} or change AI.`
        : "Set it up or change AI.";
      return `${reason} ${when}`;
    }
    const same = affected.length === 1 && routes.length === 2 && !!route.provider &&
      routes.every((entry) => entry.provider === route.provider);
    return `${reason} ${same ? "Both agents" : handle} would use ${route.provider ?? "your default AI"}.`;
  }).join(" ");
}
