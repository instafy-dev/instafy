import { useQuery } from "@tanstack/react-query";
import { loadProjectAiPolicy } from "../../../services/runtimeController/projectAiPolicy";

export type ManagedAiInSpace = boolean | "checking" | "unavailable";

export function projectAiNotice(access: ManagedAiInSpace) {
  if (access === false) return "Instafy AI is off for this space.";
  if (access === "unavailable") return "Couldn’t check whether this space allows Instafy AI.";
  return null;
}

// Unlike account credentials, both permission to use Instafy AI and permission
// to change that setting must be checked for this specific space.
export function useProjectAiPolicy(projectId: string | null, userId: string | null) {
  const queryKey = ["project-ai-policy", userId, projectId] as const;
  const query = useQuery({
    queryKey,
    enabled: Boolean(projectId && userId),
    queryFn: ({ signal }) => loadProjectAiPolicy(projectId!, signal),
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const policy = query.isSuccess ? query.data : null;
  const managedAiInSpace: ManagedAiInSpace = policy?.allowManagedAi ?? (query.isPending ? "checking" : "unavailable");
  return { queryKey, policy, managedAiInSpace, refetch: query.refetch };
}
