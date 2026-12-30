import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/Button";
import { InlineNotice } from "../../../components/InlineNotice";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Text } from "../../../components/Text";
import { Toggle } from "../../../components/Toggle";
import { saveProjectAiPolicy } from "../../../services/runtimeController/projectAiPolicy";
import { useStudioNavigationProtection } from "../../../workspace/StudioDrafts";
import { SettingsSection } from "./SettingsSection";
import { projectAiNotice, useProjectAiPolicy } from "./useProjectAiPolicy";

export function ProjectAiPolicySettings({ projectId, userId }: { projectId: string; userId: string }) {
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
    <SettingsSection title="AI usage" data-testid="project-ai-policy"
      description="Instafy AI spends team credits. Turn it off for everyone in this space to use personal AI connections instead. Cloud machines and tunnels can still use credits.">
      {managedAiInSpace === "checking" ? <LoadingStatus>Checking AI settings…</LoadingStatus> : policy ? (
        <>
          <Toggle
            layout="row"
            label="Allow Instafy AI"
            isSelected={policy.allowManagedAi}
            isDisabled={!policy.canEdit || save.isPending}
            onChange={allowed => {
              if (policy.canEdit && !save.isPending) save.mutate(allowed);
            }}
            data-testid="project-allow-managed-ai"
          />
          {!policy.canEdit ? <Text variant="caption" tone="muted">Only the space owner can change this setting.</Text> : null}
          {!policy.allowManagedAi ? (
            <Text variant="caption" tone="muted">Choose a subscription or API key in Your AI → Connections. This setting leaves account defaults unchanged.</Text>
          ) : null}
          {save.isPending ? <LoadingStatus>Saving AI settings…</LoadingStatus> : null}
          {save.isError ? <InlineNotice tone="danger" role="alert">{save.error.message} The switch shows the current setting.</InlineNotice> : null}
        </>
      ) : (
        <InlineNotice tone="warning" role="alert" actions={
          <Button preset="inline" variant="text" onPress={() => void refetch()}>Retry</Button>
        }>{projectAiNotice(managedAiInSpace)}</InlineNotice>
      )}
    </SettingsSection>
  );
}
