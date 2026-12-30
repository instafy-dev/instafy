import { controllerJsonRequest } from "./client";
import { createControllerReadBudget } from "./readBudget";

export interface ProjectAiPolicy {
  projectId: string;
  allowManagedAi: boolean;
  canEdit: boolean;
}

async function requestPolicy(projectId: string, signal?: AbortSignal, allowManagedAi?: boolean): Promise<ProjectAiPolicy> {
  const reading = allowManagedAi === undefined;
  const result = await controllerJsonRequest<ProjectAiPolicy>({
    path: `/projects/${encodeURIComponent(projectId)}/ai-policy`,
    method: reading ? "GET" : "PUT",
    body: reading ? undefined : { allowManagedAi },
    signal,
    fallbackError: reading ? "Unable to load this space’s AI settings." : "Unable to save this space’s AI settings.",
  });
  if (!result.success) throw new Error(result.error);
  const policy = result.value;
  if (policy?.projectId !== projectId || typeof policy.allowManagedAi !== "boolean" ||
      typeof policy.canEdit !== "boolean" || (!reading && policy.allowManagedAi !== allowManagedAi)) {
    throw new Error("Couldn’t confirm this space’s AI settings.");
  }
  return policy;
}

export async function loadProjectAiPolicy(projectId: string, signal?: AbortSignal) {
  const budget = createControllerReadBudget(signal);
  try {
    return await budget.wait(() => requestPolicy(projectId, budget.signal));
  } finally {
    budget.dispose();
  }
}

export function saveProjectAiPolicy(projectId: string, allowManagedAi: boolean) {
  return requestPolicy(projectId, undefined, allowManagedAi);
}
