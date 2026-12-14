import { useEffect, useState } from "react";
import { useProject } from "../../../projects/useProject";
import { useRuntime } from "../../../runtime/useRuntime";
import { controllerClient } from "../../../sdk/instafy";
import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import { MapHistory } from "./MapHistory";
import type { UseFileVersion } from "./FileHistory";
import { isMapConfigPath } from "./mapVersionHistory";

/** A controller-provided page folder could be any site. Check only its exact map configuration. */
export function SiteMapHistory({ projectId, pageFolder, onUseVersion }: {
  projectId: string;
  pageFolder: string;
  onUseVersion?: UseFileVersion;
}) {
  const { activeProjectId, projectAccessDeleted, projectAccessUnavailable, projectCapabilitiesResolved, canWriteProject } = useProject();
  const { desktopOrigin } = useRuntime();
  const { issue, recoveryVersion } = useWorkspaceAvailability();
  const { projectId: owner, originId, historyReady, mode } = useActiveWorkspaceVersioning();
  const path = `${pageFolder}/map.config.json`;
  if (!isMapConfigPath(path) || activeProjectId !== projectId || owner !== projectId || !projectCapabilitiesResolved ||
      projectAccessDeleted || projectAccessUnavailable || issue?.kind === "access" || !historyReady || !originId ||
      !desktopOrigin?.endpoint || desktopOrigin.presence?.status === "offline") return null;

  return <ListedMapHistory key={JSON.stringify([projectId, originId, path, mode, recoveryVersion])} projectId={projectId}
    originId={originId} path={path} readOnly={!canWriteProject || issue !== null} onUseVersion={onUseVersion} />;
}

function ListedMapHistory({ projectId, originId, path, readOnly, onUseVersion }: {
  projectId: string;
  originId: string;
  path: string;
  readOnly: boolean;
  onUseVersion?: UseFileVersion;
}) {
  const [found, setFound] = useState(false);
  useEffect(() => {
    let current = true;
    void controllerClient.workspace.files.listAt({ projectId, originId, path, routing: "default" }).then(listing => {
      if (!current || !listing?.ok || listing.originId !== originId || listing.entries.length !== 1) return;
      const entry = listing.entries[0];
      if (entry.kind === "file" && entry.path === path) setFound(true);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [originId, path, projectId]);

  return found ? <MapHistory projectId={projectId} originId={originId} path={path} compact readOnly={readOnly}
    saving={false} onUseVersion={onUseVersion} /> : null;
}
