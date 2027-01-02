import { RUN_STOP_FIXTURE_STUBS } from "../run-stop-control/dataStubs";
import { createStyleReviewConfig } from "../shared-style-followups/viteConfig";
const adapter = "/tests/fixtures/style-followups-automation/adapters.ts";
const exportsFrom = (names: string) => `export { ${names} } from ${JSON.stringify(adapter)};`;
export default createStyleReviewConfig({ name: "automation", port: 5238, optimize: ["@tanstack/react-query"], stubs: {
  "/src/sdk/instafy.ts": exportsFrom("controllerClient"),
  "/src/providers/AuthProvider.tsx": exportsFrom("useAuth"),
  "/src/projects/useProjects.ts": exportsFrom("useProjects"),
  "/src/conversations/ConversationsProvider.tsx": exportsFrom("useConversations"),
  "/src/runtime/RuntimeStateProvider.tsx": exportsFrom("useOptionalRuntimeState"),
  "/src/services/runtimeController/conversationStop.ts": exportsFrom("stopConversationJobs"),
  "/src/services/runtimeController/credentials.ts": exportsFrom("getCredentialRequirements"),
  "/src/services/runtimeController/projectAiPolicy.ts": "export const loadProjectAiPolicy = async () => ({ allowManagedAi: true });",
  "/src/workspace/WorkspaceTabsProvider.tsx": exportsFrom("useWorkspaceTabs"),
  "/src/lib/supabaseClient.ts": RUN_STOP_FIXTURE_STUBS["/src/lib/supabaseClient.ts"],
  "/src/assistants/localBuiltInAssistantCatalog.ts": RUN_STOP_FIXTURE_STUBS["/src/assistants/localBuiltInAssistantCatalog.ts"],
} });
