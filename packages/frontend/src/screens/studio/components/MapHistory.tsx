import { useCode } from "../../../code/useCode";
import { useWorkspaceStore } from "../../../store";
import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import { FileHistory, type UseFileVersion } from "./FileHistory";
import { isMapConfigPath } from "./mapVersionHistory";
import { applyRestoredMap } from "./mapRestore";

interface Props {
  projectId: string;
  originId: string;
  path: string;
  compact: boolean;
  readOnly: boolean;
  saving: boolean;
  onUseVersion?: UseFileVersion;
}

export function MapHistory({ projectId, originId, path, ...props }: Props) {
  const { workspace, updateWorkspace } = useCode();
  const versioning = useActiveWorkspaceVersioning();
  if (!isMapConfigPath(path) || !versioning.historyReady ||
      versioning.projectId !== projectId || versioning.originId !== originId) return null;
  return (
    <FileHistory key={JSON.stringify([projectId, originId, path])}
      {...props} kind="map" projectId={projectId} originId={originId} file={{ path }}
      atomic={versioning.mode === "stateless"} buffers={workspace.files}
      onRestored={(base, selected, rev) => {
        const update = applyRestoredMap(originId, base, selected, rev);
        const store = useWorkspaceStore.getState();
        if (store.activeProjectId === projectId) {
          updateWorkspace(update, { recordHistory: false, keepAfterUnmount: true });
        } else {
          store.updateProjectCode(projectId, update);
        }
      }}
    />
  );
}
