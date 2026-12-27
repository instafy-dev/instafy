import type {
  ProjectContentCapability,
  ProviderProjectBinding,
  ProviderProjectBindingStatus,
} from "@instafy/sdk/provider-project-binding";
import { onSignedInPersonChange } from "../../auth/session";
import { fetchLocalWorkspacePresence } from "./origins";

// A feature module can ask the person before it works with a space's files
// (providerBindingApproval.ts). What they allow is kept here, by space and
// provider, while Studio stays loaded, so that they are asked once. It is saved
// nowhere, and it is not access control: the controller decides on every request
// what the signed-in person may do. Everything is dropped when that person
// changes, so nobody is taken to have allowed what someone else did.
let approvals = new Map<string, ProviderProjectBinding>();

let watchingPerson = false;

function watchSignedInPerson() {
  if (watchingPerson) {
    return;
  }
  watchingPerson = true;
  onSignedInPersonChange(() => {
    approvals = new Map();
  });
}

function approvalKey(projectId: string, providerId: string): string {
  return JSON.stringify([projectId.trim(), providerId.trim()]);
}

export type UpsertProjectProviderBindingParams = {
  projectId: string;
  providerId: string;
  purpose?: string | null;
  grantedCapabilities: ProjectContentCapability[];
  grantedPrefix?: string | null;
  rootUri?: string | null;
};

function deriveBindingStatus(capabilities: ProjectContentCapability[]): ProviderProjectBindingStatus {
  if (capabilities.includes("project_content_write")) {
    return "bound_read_write";
  }
  if (capabilities.includes("project_content_read")) {
    return "bound_read_only";
  }
  return "unbound";
}

function normalizeString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function workspacePathToFileUri(value: string): string {
  const normalized = value.replace(/\\/g, "/").trim();
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  if (normalized.startsWith("/")) {
    return `file://${encodeURI(normalized)}`;
  }
  return `file://${encodeURI(`/${normalized}`)}`;
}

async function resolveProjectRootUri(projectId: string): Promise<string | null> {
  const localWorkspace = await fetchLocalWorkspacePresence({ projectId });
  const workspacePath = normalizeString(localWorkspace?.path);
  return workspacePath ? workspacePathToFileUri(workspacePath) : null;
}

/** What the person allowed this provider in this space, or null when they have not. */
export function getProjectProviderBinding(
  projectId: string,
  providerId: string,
): ProviderProjectBinding | null {
  return approvals.get(approvalKey(projectId, providerId)) ?? null;
}

/** Remembers what the person allows this provider in this space, in place of an earlier answer. */
export async function upsertProjectProviderBinding(
  params: UpsertProjectProviderBindingParams,
): Promise<ProviderProjectBinding> {
  const providerId = params.providerId.trim();
  if (!providerId) {
    throw new Error("Provider id is required.");
  }
  if (params.grantedCapabilities.length === 0) {
    throw new Error("At least one project content capability is required.");
  }

  watchSignedInPerson();
  // When the person changes while the folder is looked up, their answer goes
  // with the answers it is added to.
  const answers = approvals;
  const key = approvalKey(params.projectId, providerId);
  const existing = answers.get(key) ?? null;
  const timestamp = new Date().toISOString();
  const rootUri =
    normalizeString(params.rootUri) ??
    normalizeString(existing?.rootUri) ??
    (await resolveProjectRootUri(params.projectId));

  const binding: ProviderProjectBinding = {
    providerId,
    projectId: params.projectId.trim(),
    rootUri,
    grantedCapabilities: params.grantedCapabilities,
    grantedPrefix: normalizeString(params.grantedPrefix),
    purpose: normalizeString(params.purpose),
    status: deriveBindingStatus(params.grantedCapabilities),
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
  answers.set(key, binding);
  return binding;
}
