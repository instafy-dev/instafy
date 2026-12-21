import { useEffect, useState } from "react";
import type { ResolvedPromptAgentSelection } from "../../../conversations/assistantMentions";
import type { ControllerAgentProfile } from "../../../services/runtimeController/agents";
import type { AgentRoute } from "./agentRoute";

type Profile = Pick<ControllerAgentProfile, "id" | "handle" | "credentialId" | "reasoningEffort">;

export type PartnerChoice = {
  draftKey: string;
  primaryHandle: string;
  request: { primaryId: string; partnerId: string; partnerHandle: string; research: true };
};

// Only a directly addressed message can invite help. The agent's answer,
// a quote or a reference to another conversation must never carry consent.
export function partnerPrimary(draft: string, selection: ResolvedPromptAgentSelection): string | undefined {
  const [handle] = selection.explicitMentionedHandles;
  if (!handle || selection.explicitMentionedHandles.length !== 1 ||
      selection.targetHandles.length !== 1 || selection.targetHandles[0] !== handle ||
      draft.match(/^@([a-z0-9_-]+)(?:\s|$)/i)?.[1]?.toLowerCase() !== handle ||
      /\[\[\s*(conversation|message|thread)\s*:|^\s*>/im.test(draft)) return;
  return handle;
}

export function useAutomaticPartner({
  draftKey, draft, selection, agents, routes, disabled,
}: {
  draftKey: string;
  draft: string;
  selection: ResolvedPromptAgentSelection;
  agents: readonly Profile[];
  routes: ReadonlyMap<string, AgentRoute>;
  disabled: boolean;
}) {
  // Keep the choice in this composer only. Never serialize it with the draft,
  // stash, queue or sticky recipient. A reused handle is a different agent.
  const [picked, setPicked] = useState<{
    choice: PartnerChoice;
    primaryConnection: string;
    partnerConnection: string;
  }>();
  // A profile can keep its identity while changing sign-ins. Keep both
  // connection keys private to this hook, including a resolved default login.
  const connection = (agent: Profile) => JSON.stringify([agent.credentialId, routes.get(agent.handle)?.connectionKey]);
  const handle = disabled ? undefined : partnerPrimary(draft, selection);
  const eligible = handle ? agents.filter(agent => {
    const route = routes.get(agent.handle);
    return route?.provider && !route.blocked && !route.backup && !route.issue && agent.reasoningEffort !== "persistent" &&
      (route.engine ? agent.handle !== handle && !!route.connectionKey && !agent.credentialId : !!agent.credentialId);
  }) : [];
  const primary = eligible.find(agent => agent.handle === handle);
  const partners = primary ? eligible.filter(agent =>
    agent.id !== primary.id && agent.credentialId !== primary.credentialId) : [];
  const saved = picked?.choice;
  const choice = saved && primary && saved.draftKey === draftKey && saved.primaryHandle === handle &&
    saved.request.primaryId === primary.id && picked.primaryConnection === connection(primary) &&
    partners.some(agent => agent.id === saved.request.partnerId && agent.handle === saved.request.partnerHandle &&
      picked.partnerConnection === connection(agent))
    ? saved : undefined;
  useEffect(() => {
    if (picked && !choice) setPicked(undefined);
  }, [picked, choice]);

  if (!primary || !partners.length) return;
  return {
    choice,
    partners,
    choose(id: string) {
      const partner = partners.find(agent => agent.id === id);
      setPicked(partner ? {
        primaryConnection: connection(primary),
        partnerConnection: connection(partner),
        choice: {
          draftKey, primaryHandle: primary.handle,
          request: { primaryId: primary.id, partnerId: partner.id, partnerHandle: partner.handle, research: true },
        },
      } : undefined);
    },
  };
}

export type PartnerPicker = ReturnType<typeof useAutomaticPartner>;
