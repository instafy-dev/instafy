import { useEffect, useLayoutEffect, useState } from "react";
import { useProject } from "../../../projects/useProject";
import { useRuntime } from "../../../runtime/useRuntime";
import { controllerClient } from "../../../sdk/instafy";
import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import { MapHistory } from "./MapHistory";
import type { UseFileVersion } from "./FileHistory";
import { isMapConfigPath } from "./mapVersionHistory";
import { runtimeEntryIsReady } from "../../../runtime/utils/runtimeEntry";
import { runtimeFolderOriginId } from "./unsavedChangeRevert";
import { LiveMapUpdate, type MapMachine } from "./LiveMapUpdate";
import { OBJECT_ID } from "./fileVersionHistory";

/** A controller-provided page folder could be any site. Check only its exact map configuration. */
export function SiteMapHistory({ projectId, pageFolder, runtimeId, checkpoint, onUpdateMessage, onUseVersion, onMapVerified }: {
  projectId: string;
  pageFolder: string;
  runtimeId: string | null;
  checkpoint: MapMachine["checkpoint"];
  onUpdateMessage: (message: string | null) => void;
  onMapVerified?: (originId: string | null) => void;
  onUseVersion?: UseFileVersion;
}) {
  const { activeProjectId, projectAccessDeleted, projectAccessUnavailable, projectCapabilitiesResolved, canWriteProject } = useProject();
  const { desktopOrigin, runtimeStatuses } = useRuntime();
  const { issue, recoveryVersion } = useWorkspaceAvailability();
  const { projectId: owner, originId, historyReady, mode } = useActiveWorkspaceVersioning();
  const path = `${pageFolder}/map.config.json`;
  const unavailable = !isMapConfigPath(path) || activeProjectId !== projectId || owner !== projectId || !projectCapabilitiesResolved ||
      projectAccessDeleted || projectAccessUnavailable || issue?.kind === "access" || !historyReady || !originId ||
      !desktopOrigin?.endpoint || desktopOrigin.presence?.status === "offline";
  useLayoutEffect(() => {
    if (unavailable) onMapVerified?.(null);
  }, [unavailable, onMapVerified]);
  if (unavailable || !originId) return null;

  const readOnly = !canWriteProject || issue !== null;
  const machine = runtimeStatuses?.find(entry => entry.runtimeId === runtimeId);
  const folderOrigin = !readOnly && mode === "stateless" && runtimeEntryIsReady(machine)
    ? runtimeFolderOriginId(runtimeStatuses, runtimeId) : null;
  return <ListedMapHistory key={JSON.stringify([projectId, originId, path, mode, recoveryVersion])} projectId={projectId}
    originId={originId} path={path} readOnly={readOnly} onUseVersion={onUseVersion} onMapVerified={onMapVerified}
    machine={runtimeId && folderOrigin && folderOrigin !== originId
      ? { runtimeId, folderOrigin, checkpoint, onMessage: onUpdateMessage } : null} />;
}

function ListedMapHistory({ projectId, originId, path, readOnly, onUseVersion, onMapVerified, machine }: {
  projectId: string;
  originId: string;
  path: string;
  readOnly: boolean;
  machine: MapMachine | null;
  onMapVerified?: (originId: string | null) => void;
  onUseVersion?: UseFileVersion;
}) {
  const machineKey = machine ? JSON.stringify([machine.runtimeId, machine.folderOrigin]) : null;
  const [found, setFound] = useState<{ rev: string | null; machineKey: string | null } | null>(null);
  useEffect(() => {
    if (found?.machineKey === machineKey) return;
    if (!machineKey && found) {
      setFound({ ...found, machineKey: null });
      return;
    }
    let current = true;
    void controllerClient.workspace.files.listAt({ projectId, originId, path, routing: "default" }).then(listing => {
      if (!current) return;
      const entry = listing?.ok && listing.entries.length === 1 ? listing.entries[0] : null;
      if (listing?.ok && listing.originId === originId && entry?.kind === "file" && entry.path === path) {
        setFound({ machineKey, rev: listing.rev && OBJECT_ID.test(listing.rev) ? listing.rev : null });
      } else onMapVerified?.(null);
    }).catch(() => { if (current) onMapVerified?.(null); });
    return () => { current = false; };
  }, [originId, path, projectId, machineKey, found, onMapVerified]);

  const verified = found?.machineKey === machineKey;
  useLayoutEffect(() => {
    if (!verified || !onMapVerified) return;
    onMapVerified(originId);
    return () => onMapVerified(null);
  }, [verified, onMapVerified, originId]);

  return <>
    {found && <MapHistory projectId={projectId} originId={originId} path={path} compact readOnly={readOnly}
      saving={false} onUseVersion={onUseVersion} />}
    {machine && <LiveMapUpdate key={machineKey}
      {...machine} projectId={projectId} originId={originId} path={path}
      listedRev={found?.machineKey === machineKey ? found.rev : null} />}
  </>;
}
