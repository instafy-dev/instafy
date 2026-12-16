import { attachProjectProvider, getProjectIntegrationByProvider, isProjectIntegrationAttached } from "../../capabilities/projectProviderAccess";
import { controllerClient } from "../../sdk/instafy/controllerClient";
import type { SavedModelActionProps } from "../frontendFeatureModule";
import { findStation, sha256, type Plan, type Printer } from "./station";

// This is an explicit action by the signed-in viewer. It grants no chat tools
// and never attaches an extension on discovery, file open or receipt polling.
export async function attachment(projectId: string): Promise<string | null> {
  const result = await controllerClient.integrations.listForProject(projectId);
  if (!result.success) throw new Error();
  const integration = getProjectIntegrationByProvider(result.integrations, "holoprint");
  if (!integration) return null;
  if (!isProjectIntegrationAttached(integration) || !integration.id ||
      (integration.capabilities.length > 0 && !integration.capabilities.includes("print_review"))) {
    throw new Error();
  }
  // Reattaching can update the same row. Keep the controller's full timestamp
  // precision. This key is local to the review and never enters a station request.
  if (!integration.updatedAt?.trim()) throw new Error();
  return JSON.stringify([integration.id, integration.updatedAt]);
}

export async function connect(projectId: string, signal: AbortSignal) {
  const existing = await attachment(projectId);
  signal.throwIfAborted();
  if (existing) return existing;
  const result = await attachProjectProvider({
    projectId, providerId: "holoprint", capabilityId: "print_review",
    metadata: { attachedFrom: "model_review" },
  });
  signal.throwIfAborted();
  if (!result.success) throw new Error();
  const key = await attachment(projectId);
  if (!key) throw new Error();
  return key;
}

export type ReviewInput = SavedModelActionProps & { printer: Printer };
export type Snapshot = { source: Plan["source"]; bytes: Uint8Array<ArrayBuffer>; attachmentKey: string };

export async function loadSnapshot(viewer: ReviewInput, attachmentKey: string, signal: AbortSignal): Promise<Snapshot> {
  const { projectId, originId, path, blobOid } = viewer;
  const { bytes, revision } = await viewer.readSaved(signal);
  const hash = await sha256(bytes);
  signal.throwIfAborted();
  return { bytes, attachmentKey, source: { projectId, originId, path, revision, blobOid, sha256: hash } };
}

// Re-read from the authorized workspace even on finish. Never re-send the
// in-memory preview as evidence of what is saved now.
export async function currentBytes(viewer: ReviewInput, snapshot: Snapshot, signal: AbortSignal) {
  const { bytes, revision } = await viewer.readSaved(signal);
  signal.throwIfAborted();
  if (revision !== snapshot.source.revision || await sha256(bytes) !== snapshot.source.sha256) throw new Error();
  signal.throwIfAborted();
  return bytes;
}

// Downloading and encoding a large model can outlive a connection. Confirm
// the binding last, after both the live revision and station have responded.
export async function verifyTransfer(viewer: ReviewInput, snapshot: Snapshot, signal: AbortSignal) {
  signal.throwIfAborted();
  const [revision, printer] = await Promise.all([viewer.verifySaved(signal), findStation()]);
  signal.throwIfAborted();
  if (revision !== snapshot.source.revision || printer?.id !== viewer.printer.id) throw new Error();
  if (await attachment(viewer.projectId) !== snapshot.attachmentKey) throw new Error();
  signal.throwIfAborted();
}
