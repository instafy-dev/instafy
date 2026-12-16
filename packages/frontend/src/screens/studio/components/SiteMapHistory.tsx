import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { useProject } from "../../../projects/useProject";
import { useRuntime } from "../../../runtime/useRuntime";
import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import { MapHistory } from "./MapHistory";
import type { UseFileVersion } from "./FileHistory";
import { isMapConfigPath } from "./mapVersionHistory";
import { runtimeEntryIsReady } from "../../../runtime/utils/runtimeEntry";
import { runtimeFolderOriginId } from "./unsavedChangeRevert";
import { latestMapRevision } from "./savedMapInputs";
import { LiveMapUpdate, type MapMachine } from "./LiveMapUpdate";

/** A controller-provided page folder could be any site. Check only its exact map configuration. */
export function SiteMapHistory({ projectId, pageFolder, runtimeId, supportsMapResume, checkpoint, onUpdateMessage, onUseVersion, onMapVerified }: {
  projectId: string;
  pageFolder: string;
  runtimeId: string | null;
  supportsMapResume: boolean;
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
    originId={originId} path={path} readOnly={readOnly} onUseVersion={onUseVersion}
    supportsMapResume={supportsMapResume} onMapVerified={onMapVerified}
    machine={runtimeId && folderOrigin && folderOrigin !== originId
      ? { runtimeId, folderOrigin, checkpoint, onMessage: onUpdateMessage } : null} />;
}

function ListedMapHistory({ projectId, originId, path, readOnly, onUseVersion, onMapVerified, supportsMapResume, machine }: {
  projectId: string;
  originId: string;
  path: string;
  readOnly: boolean;
  supportsMapResume: boolean;
  machine: MapMachine | null;
  onMapVerified?: (originId: string | null) => void;
  onUseVersion?: UseFileVersion;
}) {
  const machineKey = machine ? JSON.stringify([machine.runtimeId, machine.folderOrigin]) : null;
  const [found, setFound] = useState<{ rev: string | null; machineKey: string | null } | null>(null);
  const record = useCallback((rev: string | null) => setFound({ machineKey, rev }), [machineKey]);
  useEffect(() => {
    if (found?.machineKey === machineKey) return;
    if (!machineKey && found?.rev) {
      record(found.rev);
      return;
    }
    let current = true;
    void latestMapRevision({ projectId, originId, path }).catch(() => null).then(head => {
      if (!current) return;
      record(head?.rev ?? null);
      if (!head) onMapVerified?.(null);
    });
    return () => { current = false; };
  }, [originId, path, projectId, machineKey, found, record, onMapVerified]);

  const listed = found?.machineKey === machineKey;
  const verified = listed && Boolean(found.rev);
  useLayoutEffect(() => {
    if (!verified || !onMapVerified) return;
    onMapVerified(originId);
    return () => onMapVerified(null);
  }, [verified, onMapVerified, originId]);

  return <>
    {found?.rev && <MapHistory projectId={projectId} originId={originId} path={path} compact readOnly={readOnly}
      saving={false} onUseVersion={onUseVersion} />}
    {machine && <LiveMapUpdate key={machineKey}
      {...machine} projectId={projectId} originId={originId} path={path}
      listedRev={listed ? found.rev : null}
      onRecovered={listed && !found.rev && supportsMapResume ? record : undefined} />}
  </>;
}
