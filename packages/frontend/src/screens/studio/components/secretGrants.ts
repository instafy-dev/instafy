import { useLayoutEffect, useState } from "react";
import { getDefaultAssistantHandle } from "../../../assistants/localBuiltInAssistantCatalog";
import { controllerClient } from "../../../sdk/instafy";
import type { ControllerProjectSecret } from "../../../services/runtimeController/secrets";

export type SecretGrants = ReadonlyMap<string, readonly string[]>;

export function secretGrants(secrets: ControllerProjectSecret[]): SecretGrants {
  return new Map(secrets.map(secret => [secret.name.trim().toUpperCase(), secret.agentHandles ?? []]));
}

// The controller defaults new values to Octo. Omitting handles on replacement
// instead preserves the existing grants, including a deliberately empty set.
export function saveRecipients(name: string, requested: string[] | undefined, grants: SecretGrants | null) {
  if (requested?.length) return requested;
  return grants?.get(name.toUpperCase()) ?? [getDefaultAssistantHandle()];
}

export function joinHandles(handles: readonly string[]): string {
  const marked = handles.map(handle => `@${handle}`);
  if (marked.length <= 1) return marked[0] ?? "";
  return `${marked.slice(0, -1).join(", ")} and ${marked[marked.length - 1]}`;
}

export function grantCaption(
  secrets: readonly { name: string }[], requested: string[] | undefined, grants: SecretGrants | null,
) {
  const recipients = secrets.map(({ name }) => joinHandles(saveRecipients(name, requested, grants)));
  if (!grants && !requested?.length) {
    return `Only ${recipients[0]} can use new values. Replacements keep their existing access.`;
  }
  if (recipients.some(handles => handles !== recipients[0])) {
    return secrets.map(({ name }, index) => `${name} → ${recipients[index] || "no agents"}`).join(" · ");
  }
  if (!recipients[0]) return "No agents have access.";
  return `Only ${recipients[0]} can use ${recipients.length === 1 ? "it" : "them"}.`;
}

// No values. The same read that lets the card skip asking again also tells
// someone replacing a key which agents will keep access.
export function useSecretGrants(projectId: string | null) {
  const [grants, setGrants] = useState<SecretGrants | null>(null);
  useLayoutEffect(() => {
    setGrants(null);
    if (!projectId) return;
    let cancelled = false;
    void controllerClient.secrets.listForProject(projectId).then(result => {
      // A slow initial read cannot replace a fresher save or preflight.
      if (!cancelled && result.success) setGrants(current => current ?? secretGrants(result.secrets));
    }).catch(() => { /* Keep the form open. Saving checks again. */ });
    return () => { cancelled = true; };
  }, [projectId]);
  return [grants, setGrants] as const;
}
