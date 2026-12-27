import { useEffect, useRef, useState } from "react";
import type { ProviderProjectBinding } from "@instafy/sdk/provider-project-binding";
import { useProject } from "../../../projects/useProject";
import { getProjectProviderBinding } from "../../../services/runtimeController/providerBindings";
import { useStatus } from "../../../status/useStatus";
import {
  ProviderBindingApprovalModal,
  type ProviderBindingApprovalDefaults,
} from "./ProviderBindingApprovalModal";
import {
  PROVIDER_BINDING_REQUEST_EVENT,
  dispatchProviderBindingResult,
  type ProviderBindingRequestDetail,
} from "./providerBindingEvents";

interface PendingProviderBindingRequest {
  providerId: string;
  projectId: string | null;
  /** Made once per request: new defaults would undo what the person changed in the dialog. */
  defaults: ProviderBindingApprovalDefaults;
}

export function ProviderBindingApprovalHost() {
  const { activeProjectId } = useProject();
  const { showStatus } = useStatus();
  const [pendingRequest, setPendingRequest] = useState<PendingProviderBindingRequest | null>(null);
  const handledRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleRequest = (event: Event) => {
      const custom = event as CustomEvent<ProviderBindingRequestDetail>;
      const detail = custom.detail;
      if (!detail || typeof detail.providerId !== "string" || !detail.providerId.trim()) {
        return;
      }
      const requestedProjectId =
        typeof detail.projectId === "string" && detail.projectId.trim().length > 0
          ? detail.projectId.trim()
          : null;
      if (requestedProjectId && activeProjectId && requestedProjectId !== activeProjectId) {
        const message = "Switch to the requested space before approving provider access.";
        showStatus(message, "warning", 3500);
        dispatchProviderBindingResult({
          providerId: detail.providerId,
          projectId: requestedProjectId,
          approved: false,
          error: message,
        });
        return;
      }
      const resolvedProjectId = requestedProjectId ?? activeProjectId ?? null;
      const { providerId, projectAccess } = detail;
      handledRef.current = false;
      setPendingRequest({
        providerId,
        projectId: resolvedProjectId,
        defaults: {
          providerId,
          purpose: projectAccess.purpose,
          preferredPrefix: projectAccess.preferredPrefix ?? "",
          capabilities: projectAccess.requestedCapabilities,
          existingBinding:
            resolvedProjectId != null ? getProjectProviderBinding(resolvedProjectId, providerId) : null,
          providerIdLocked: true,
          title: `Allow ${providerId}`,
          description: projectAccess.purpose,
          saveLabel: "Allow access",
        },
      });
    };

    window.addEventListener(PROVIDER_BINDING_REQUEST_EVENT, handleRequest as EventListener);
    return () => {
      window.removeEventListener(PROVIDER_BINDING_REQUEST_EVENT, handleRequest as EventListener);
    };
  }, [activeProjectId, showStatus]);

  if (!pendingRequest) {
    return null;
  }

  const targetProjectId =
    typeof pendingRequest.projectId === "string" && pendingRequest.projectId.trim().length > 0
      ? pendingRequest.projectId.trim()
      : activeProjectId;

  const handleClose = () => {
    if (!handledRef.current) {
      dispatchProviderBindingResult({
        providerId: pendingRequest.providerId,
        projectId: targetProjectId,
        approved: false,
      });
    }
    setPendingRequest(null);
    handledRef.current = false;
  };

  const handleSaved = (binding: ProviderProjectBinding) => {
    handledRef.current = true;
    dispatchProviderBindingResult({
      providerId: binding.providerId,
      projectId: binding.projectId ?? targetProjectId,
      approved: true,
      binding,
    });
  };

  return (
    <ProviderBindingApprovalModal
      isOpen={Boolean(pendingRequest)}
      projectId={targetProjectId ?? null}
      defaults={pendingRequest.defaults}
      onClose={handleClose}
      onSaved={handleSaved}
    />
  );
}
