import { useId } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/Button";
import { InlineNotice } from "../../../components/InlineNotice";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Text } from "../../../components/Text";
import { Toggle } from "../../../components/Toggle";
import { saveProjectAiPolicy } from "../../../services/runtimeController/projectAiPolicy";
import { useStudioNavigationProtection } from "../../../workspace/StudioDrafts";
import { projectAiNotice, useProjectAiPolicy } from "./useProjectAiPolicy";

export function ProjectAiPolicySettings({ projectId, userId }: { projectId: string; userId: string }) {
  const descriptionId = useId();
  const client = useQueryClient();
  const { queryKey, policy, managedAiInSpace, refetch } = useProjectAiPolicy(projectId, userId);
  const save = useMutation({
    mutationFn: (allowed: boolean) => saveProjectAiPolicy(projectId, allowed),
    networkMode: "always",
    retry: false,
    onSuccess: async updated => {
      // Discard any older read still in flight, including from another open chat.
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, updated);
    },
    // A lost response leaves the outcome unknown. Read the setting again,
    // without repeating a write or assuming it stayed on.
    onError: () => client.resetQueries({ queryKey }),
  });
  useStudioNavigationProtection(save.isPending, "space AI settings save");

  return (
    <section aria-label="AI usage" className="space-y-1" data-testid="project-ai-policy">
      {managedAiInSpace === "checking" ? <LoadingStatus>Checking AI settings…</LoadingStatus> : policy ? (
        <>
          <Toggle
            layout="row"
            label="Allow Instafy AI"
            aria-label="Allow Instafy AI"
            aria-describedby={descriptionId}
            description={
              <Text as="span" variant="caption" tone="muted" id={descriptionId}>
                {policy.allowManagedAi
                  ? "Use team credits for AI in this space. Turn this off to require personal connections."
                  : "Choose a subscription or API key in Your AI → Connections. Cloud machines and tunnels can still use credits."}
              </Text>
            }
            isSelected={policy.allowManagedAi}
            isDisabled={!policy.canEdit || save.isPending}
            onChange={allowed => {
              if (policy.canEdit && !save.isPending) save.mutate(allowed);
            }}
            data-testid="project-allow-managed-ai"
          />
          {!policy.canEdit ? <Text variant="caption" tone="muted">Only the space owner can change this setting.</Text> : null}
          {save.isPending ? <LoadingStatus>Saving AI settings…</LoadingStatus> : null}
          {save.isError ? <InlineNotice tone="danger" role="alert">{save.error.message} The switch shows the current setting.</InlineNotice> : null}
        </>
      ) : (
        <InlineNotice tone="warning" role="alert" actions={
          <Button preset="inline" variant="text" onPress={() => void refetch()}>Retry</Button>
        }>{projectAiNotice(managedAiInSpace)}</InlineNotice>
      )}
    </section>
  );
}
