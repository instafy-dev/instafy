import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/Button";
import { Text } from "../../../components/Text";
import { StudioConfirmDialog } from "../../../components/aria/StudioConfirmDialog";
import { controllerClient, type ControllerAutomation, type ControllerAutomationConnectionOffer } from "../../../sdk/instafy";
import { useStatus } from "../../../status/useStatus";
import { AutomationConnectionOffer } from "./AutomationConnectionOffer";
import { AutomationProposalPermission } from "./AutomationProposalPermission";

export function AutomationConnections({
  automation, disabled, setup,
}: {
  automation: ControllerAutomation;
  disabled: boolean;
  setup: boolean;
}) {
  const { showStatus } = useStatus();
  const { id: automationId, userId, projectId } = automation;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const queryKey = ["automation-connections", userId, projectId, automationId];
  const connections = useQuery({
    queryKey,
    queryFn: ({ signal }) => controllerClient.automations.listConnections({ automationId, signal }),
    gcTime: 0,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  // Never queue a disconnected write for later or replay a lost response.
  const accept = useMutation({
    mutationFn: (offer: ControllerAutomationConnectionOffer) =>
      controllerClient.automations.acceptOffer({ automationId, offerId: offer.id }),
    networkMode: "always",
    retry: false,
    gcTime: 0,
    onSettled: () => queryClient.invalidateQueries({ queryKey, exact: true }),
  });
  const revoke = useMutation({
    mutationFn: (connectionId: string) => controllerClient.automations.revokeConnection({ automationId, connectionId }),
    networkMode: "always",
    retry: false,
    gcTime: 0,
  });

  // Only a confirmed revocation and an empty owner list end this consent
  // cycle. An empty list after a lost acceptance must keep recovery visible.
  const cleared = revoke.isSuccess && connections.isSuccess && !connections.isFetching && connections.data?.length === 0;
  const { reset: resetAccept } = accept;
  const { reset: resetRevoke } = revoke;
  useEffect(() => {
    if (!cleared) return;
    resetAccept();
    resetRevoke();
  }, [cleared, resetAccept, resetRevoke]);

  if (connections.isError || revoke.isError) {
    return (
      <div className="space-y-2">
        <Text role="alert" tone="danger">
          {revoke.isError ? "Couldn’t confirm revocation. Refresh to check access." : "Couldn’t check repository access."}
        </Text>
        <Button
          variant="outline"
          size="sm"
          isDisabled={connections.isFetching}
          onPress={async () => {
            setConfirmId(null);
            const refreshed = await connections.refetch();
            if (revoke.isError && refreshed.isSuccess) {
              if (refreshed.data?.length === 0) accept.reset();
              revoke.reset();
            }
          }}
          data-testid="automation-connections-refresh"
        >
          Refresh access
        </Button>
      </div>
    );
  }
  const visible = connections.data?.filter(({ id }) => !revoke.isSuccess || id !== revoke.variables);
  if (accept.isPending) return <Text role="status">Confirming repository access…</Text>;
  if (setup && accept.isIdle && revoke.isIdle && connections.data?.length === 0) {
    return <AutomationConnectionOffer automationId={automationId} disabled={disabled} onAccept={accept.mutate} />;
  }
  const offer = accept.variables;
  const grant = visible?.find(({ id }) => id === accept.data?.id);
  const confirmed = offer && grant && grant.grantedAt === accept.data?.grantedAt &&
    Date.parse(grant.grantedAt) >= Date.parse(offer.verifiedAt) && Date.parse(grant.grantedAt) < Date.parse(offer.expiresAt) &&
    grant.action === offer.action && grant.repositoryId === offer.repositoryId && grant.appId === offer.appId &&
    grant.installationId === offer.installationId && grant.accountId === offer.accountId;
  const selected = visible?.find(({ id }) => id === confirmId);

  function confirm() {
    if (!selected || disabled || revoke.isPending) return;
    setConfirmId(null);
    revoke.mutate(selected.id, {
      onSuccess: () => {
        showStatus("Repository access revoked.", "success", 3000);
        void connections.refetch();
      },
    });
  }

  return (
    <>
      {!accept.isIdle && !revoke.isSuccess ? (
        <div className="space-y-2">
          <Text role="status" data-testid="automation-offer-result">
            {confirmed ? "Access granted. The automation stays paused."
              : "Couldn’t confirm consent. Check repository access before taking further action."}
          </Text>
          {!confirmed ? (
            <Button variant="outline" size="sm" isDisabled={connections.isFetching}
              onPress={() => { void connections.refetch(); }} data-testid="automation-connections-refresh">
              Refresh access
            </Button>
          ) : null}
        </div>
      ) : null}
      {visible?.length ? (
        <section aria-label="Repository access" className="space-y-3" data-testid="automation-connections">
          <Text as="h3" variant="bodyStrong" tone="primary">Repository access</Text>
          {visible.map((item) => (
            <div key={item.id} className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <Text className="break-words">GitHub repository {item.repositoryId}</Text>
                <Text variant="caption" tone="muted">
                  Read repository metadata · Granted {new Date(item.grantedAt).toLocaleDateString()}
                </Text>
              </div>
              <Button
                variant="outline"
                tone="danger"
                size="sm"
                isDisabled={disabled || revoke.isPending}
                onPress={() => setConfirmId(item.id)}
                data-testid="automation-revoke-connection"
              >
                {revoke.isPending && revoke.variables === item.id ? "Revoking…" : "Revoke access"}
              </Button>
              <AutomationProposalPermission
                automation={automation}
                connection={item}
                setup={setup && (accept.isIdle || Boolean(confirmed))}
                disabled={disabled || revoke.isPending || connections.isFetching}
              />
            </div>
          ))}
          <StudioConfirmDialog
            isOpen={Boolean(selected)}
            title="Revoke repository access?"
            detail={selected ? `GitHub repository ${selected.repositoryId}` : null}
            body="This revokes metadata access and blocks future proposal requests, even if you cancel your edits. GitHub can still complete a pending auto-merge. The app stays installed."
            cancelLabel="Cancel"
            confirmLabel="Revoke access"
            destructive
            confirmDisabled={disabled || revoke.isPending}
            onCancel={() => setConfirmId(null)}
            onConfirm={confirm}
            testId="automation-revoke-dialog"
          />
        </section>
      ) : null}
    </>
  );
}
