import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useOptionalActiveProjectId } from "../../../projects/ProjectStateProvider";
import { realSpaceName } from "../../../projects/spaceName";
import { useAuth } from "../../../providers/AuthProvider";
import { homeAccount, listSpaceConnections } from "../../../services/runtimeController/home";

export const connectionNamesKey = (userId: string | undefined, source: string) =>
  ["connection-names", userId, source] as const;

// Only cross-space citations subscribe. All targets share the source's small
// connection list, including spaces never opened on this device.
export function ConnectedSpaceName({ source, target, children }: {
  source: string;
  target: string;
  children: (space: string | null) => ReactNode;
}) {
  const { user, session } = useAuth();
  const active = useOptionalActiveProjectId();
  const account = user && session?.user?.id === user.id && session.access_token
    ? homeAccount(user.id, session.access_token, () => active === source)
    : null;
  const enabled = !!account?.isCurrent();
  const names = useQuery({
    queryKey: connectionNamesKey(user?.id, source),
    enabled,
    queryFn: async () => {
      if (!account) throw new Error("Account unavailable");
      const connections = await listSpaceConnections(account, source);
      return Object.fromEntries(connections.map(item => [item.targetProjectId, realSpaceName(item.targetName)]));
    },
    retry: false,
    staleTime: 30_000,
    gcTime: 0,
    refetchOnWindowFocus: "always",
  });
  return children(enabled && names.isSuccess ? names.data[target] ?? null : null);
}
