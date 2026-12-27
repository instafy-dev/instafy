import type { ReactNode } from "react";
import { ConversationsProvider } from "../../conversations/ConversationsProvider";
import { WorkspaceUiProvider } from "../../workspace/useWorkspace";
import { WorkspaceTabsProvider } from "../../workspace/WorkspaceTabsProvider";
import { CodeProvider } from "../../code/useCode";
import { CreditsProvider } from "../../credits/useCredits";
import { RuntimeProvider } from "../../runtime/RuntimeProvider";
import { BillingProvider } from "../../credits/BillingProvider";
import StudioAccess from "./StudioAccess";
import { RequireAuth } from "../../components/RequireAuth";
import { NativeExtensionRequestProvider } from "../../extensions/NativeExtensionRequestProvider";

export function StudioProviders({ children }: { children: ReactNode }) {
  return (
    <WorkspaceUiProvider>
      <CodeProvider>
        <BillingProvider>
          <CreditsProvider>
            <RuntimeProvider>
              <NativeExtensionRequestProvider>
                <ConversationsProvider>{children}</ConversationsProvider>
              </NativeExtensionRequestProvider>
            </RuntimeProvider>
          </CreditsProvider>
        </BillingProvider>
      </CodeProvider>
    </WorkspaceUiProvider>
  );
}

export function StandaloneStudioProviders({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <StudioAccess>
        <StudioProviders>
          <WorkspaceTabsProvider>{children}</WorkspaceTabsProvider>
        </StudioProviders>
      </StudioAccess>
    </RequireAuth>
  );
}
