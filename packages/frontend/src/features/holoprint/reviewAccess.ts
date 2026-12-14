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
  return integration.id;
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
  const id = await attachment(projectId);
  if (!id) throw new Error();
  return id;
}

export type ReviewInput = SavedModelActionProps & { printer: Printer };
export type Snapshot = { source: Plan["source"]; bytes: Uint8Array<ArrayBuffer>; attachmentId: string };

export async function loadSnapshot(viewer: ReviewInput, attachmentId: string, signal: AbortSignal): Promise<Snapshot> {
  const { projectId, originId, path, blobOid } = viewer;
  const { bytes, revision } = await viewer.readSaved(signal);
  const hash = await sha256(bytes);
  signal.throwIfAborted();
  return { bytes, attachmentId, source: { projectId, originId, path, revision, blobOid, sha256: hash } };
}

// Re-read from the authorized workspace even on finish. Never re-send the
// in-memory preview as evidence of what is saved now.
export async function currentBytes(viewer: ReviewInput, snapshot: Snapshot, signal: AbortSignal) {
  const [id, printer, { bytes, revision }] = await Promise.all([
    attachment(viewer.projectId), findStation(), viewer.readSaved(signal),
  ]);
  if (id !== snapshot.attachmentId || !printer || printer.id !== viewer.printer.id ||
      revision !== snapshot.source.revision || await sha256(bytes) !== snapshot.source.sha256 ||
      await viewer.verifySaved(signal) !== revision) throw new Error();
  signal.throwIfAborted();
  return bytes;
}
