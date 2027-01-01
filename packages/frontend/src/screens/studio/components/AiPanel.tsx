import { useCallback, useState } from "react";
import { useOptionalActiveProjectId } from "../../../projects/ProjectStateProvider";
import { useAuth } from "../../../providers/AuthProvider";
import { runtimeControllerEnabled } from "../../../sdk/instafy";
import { CredentialsSettingsCard, type AiSettingsSection } from "./CredentialsSettingsCard";
import { SettingsShell, type SettingsCategory } from "./SettingsShell";
import { useProjectAiPolicy } from "./useProjectAiPolicy";

const categories: SettingsCategory[] = [
  { id: "connections", label: "Connections", testId: "ai-category-connections" },
  { id: "agents", label: "Agents", testId: "ai-category-agents" },
];

export function AiPanel() {
  const { user } = useAuth();
  const projectId = useOptionalActiveProjectId();
  const { managedAiInSpace } = useProjectAiPolicy(runtimeControllerEnabled ? projectId : null, user?.id ?? null);
  const [section, setSection] = useState<AiSettingsSection>("connections");
  const showAgents = useCallback(() => setSection("agents"), []);
  return (
    <SettingsShell
      testId="ai-panel"
      title="Your AI"
      categories={categories}
      activeCategoryId={section}
      onCategoryChange={(next) => {
        if (next === "connections" || next === "agents") setSection(next);
      }}
      navLabel="Sections"
      navTestId="ai-category-nav"
    >
      <CredentialsSettingsCard section={section} onOpenAgentProfile={showAgents}
        managedAiInSpace={projectId ? managedAiInSpace : undefined} />
    </SettingsShell>
  );
}
