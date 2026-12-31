import type { ReactNode } from "react";
import { useProject } from "../projects/useProject";
import { RuntimeStateProvider } from "./RuntimeStateProvider";
import { RuntimeOperationsProvider } from "./RuntimeOperationsProvider";

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const { activeProjectId } = useProject();
  return (
    <RuntimeStateProvider projectId={activeProjectId}>
      <RuntimeOperationsProvider>{children}</RuntimeOperationsProvider>
    </RuntimeStateProvider>
  );
}
