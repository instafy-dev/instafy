import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "../../../components/Button";
import { Text } from "../../../components/Text";
import { StudioConfirmDialog } from "../../../components/aria/StudioConfirmDialog";
import { controllerClient, type ControllerAutomation, type ControllerAutomationConnection } from "../../../sdk/instafy";

type Decision = { kind: "grant" } | { kind: "revoke"; permissionId: string };

export function AutomationProposalPermission({
  automation, connection, disabled, setup,
}: {
  automation: ControllerAutomation;
  connection: ControllerAutomationConnection;
  disabled: boolean;
  setup: boolean;
}) {
  const [decision, setDecision] = useState<Decision | null>(null);
  const target = { automationId: automation.id, connectionId: connection.id };
  const permission = useQuery({
    queryKey: ["automation-proposal-permission", automation.userId, automation.projectId, automation.id, connection.id],
    queryFn: ({ signal }) => controllerClient.automations.getProposalPermission({ ...target, signal }),
    gcTime: 0,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const change = useMutation({
    mutationFn: async (choice: Decision) => {
      const result = await (choice.kind === "grant"
        ? controllerClient.automations.grantProposalPermission(target)
        : controllerClient.automations.revokeProposalPermission({ ...target, permissionId: choice.permissionId })
      ).catch(() => null);
      // A missed reply can still mean the write committed. Read the same
      // binding again, and never retry or promote an unrelated receipt.
      const current = await permission.refetch();
      if (!current.isSuccess || !result || result.state !== current.data?.state ||
          (result.state === "granted" && (current.data.state !== "granted" ||
            current.data.id !== result.id || current.data.grantedAt !== result.grantedAt))) {
        throw new Error("Unconfirmed proposal permission.");
      }
    },
    networkMode: "always",
    retry: false,
    gcTime: 0,
  });

  if (change.isPending) return <Text role="status">Checking pull request permission…</Text>;
  if (permission.isError || change.isError) {
    return (
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <Text role="alert" tone="danger">Couldn’t confirm pull request permission.</Text>
        <Button
          variant="outline"
          size="sm"
          isDisabled={permission.isFetching}
          onPress={async () => {
            setDecision(null);
            if ((await permission.refetch()).isSuccess) change.reset();
          }}
          data-testid="automation-proposal-refresh"
        >
          Refresh permission
        </Button>
      </div>
    );
  }
  const access = permission.data;
  if (!access || (access.state === "available" && !setup)) return null;
  if (access.state === "revoked") {
    return (
      <Text variant="caption" tone="muted" data-testid="automation-proposal-revoked">
        Pull request permission revoked. Reconnect the repository to allow proposals again.
      </Text>
    );
  }
  const granted = access.state === "granted";
  const reviewing = granted
    ? decision?.kind === "revoke" && decision.permissionId === access.id
    : decision?.kind === "grant";
  const busy = disabled || permission.isFetching;
  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <Text variant="caption" tone="muted">
        {granted ? "Pull request proposals allowed" : "Pull request proposals off"}
      </Text>
      <Button
        variant="outline"
        tone={granted ? "danger" : undefined}
        size="sm"
        isDisabled={busy}
        onPress={() => setDecision(granted ? { kind: "revoke", permissionId: access.id } : { kind: "grant" })}
        data-testid={granted ? "automation-proposal-revoke" : "automation-proposal-review"}
      >
        {granted ? "Revoke proposals" : "Review permission"}
      </Button>
      <StudioConfirmDialog
        isOpen={reviewing}
        title={granted ? "Revoke pull request permission?" : "Allow pull request proposals?"}
        detail={`${automation.name} · GitHub repository ${connection.repositoryId}`}
        body={granted
          ? "This blocks future proposal requests. GitHub can still complete a pending auto-merge. Metadata access stays on. Allowing proposals again requires a new connection."
          : "For each eligible run that finishes, an independent publisher can create one branch and one pull request, label it, mark it ready and request auto-merge under repository rules. The automation gets no credentials or deployment access."}
        cancelLabel="Cancel"
        confirmLabel={granted ? "Revoke proposals" : "Allow proposals"}
        destructive={granted}
        confirmDisabled={busy}
        onCancel={() => setDecision(null)}
        onConfirm={() => {
          if (!decision || !reviewing || busy) return;
          setDecision(null);
          change.mutate(decision);
        }}
        testId="automation-proposal-dialog"
      >
        <div className="space-y-1 break-words">
          <Text variant="caption">Space {automation.projectId}</Text>
          <Text variant="caption">Automation {automation.id}</Text>
          <Text variant="caption">App {connection.appId} · Installation {connection.installationId} · Account {connection.accountId}</Text>
          {!granted && <Text>This takes effect immediately, even if you cancel your edits. The automation stays paused.</Text>}
        </div>
      </StudioConfirmDialog>
    </div>
  );
}
