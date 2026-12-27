import type { ReactNode } from "react";
import { ProjectAccessProvider } from "../../projects/ProjectAccessProvider";
import { ProjectMetadataProvider } from "../../projects/ProjectMetadataProvider";
import { ProjectStateProvider } from "../../projects/ProjectStateProvider";
import { StatusProvider } from "../../status/StatusProvider";

/** Mount the one real space lookup without waiting for the editor and chat code. */
export default function StudioAccess({ children }: { children: ReactNode }) {
  return (
    <StatusProvider>
      <ProjectStateProvider>
        <ProjectMetadataProvider>
          <ProjectAccessProvider>{children}</ProjectAccessProvider>
        </ProjectMetadataProvider>
      </ProjectStateProvider>
    </StatusProvider>
  );
}
