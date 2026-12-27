import { OpeningStatus, useOpeningStatusDue, OPENING_STATUS_DELAY_MS } from "../../../components/OpeningStatus";
import { ChatEntryPlaceholder } from "../../../components/StudioEntryFrame";

/** How long a switch may wait in silence before the frame says why. */
export const WORKSPACE_HYDRATING_STATUS_DELAY_MS = OPENING_STATUS_DELAY_MS;

/**
 * The frame a space shows while its chat tabs are rebuilt (see
 * resolveWorkspaceEmptyState). A fast switch stays text-free. A chat route
 * still waiting after a beat uses the same label as the first message page.
 * Other routes keep the quiet frame while their panels take over.
 */
export function WorkspaceHydratingFrame({ loadingChats }: { loadingChats: boolean }) {
  const showStatus = useOpeningStatusDue(loadingChats);
  // Once the status shows, it speaks for the frame. A busy ancestor would let
  // a screen reader hold the announcement until the frame unmounts.
  return (
    <div className="flex h-full flex-col overflow-hidden" aria-busy={!showStatus} data-testid="workspace-tabs-hydrating">
      {showStatus ? (
        <div className="flex justify-center p-4">
          <OpeningStatus>Opening chat…</OpeningStatus>
        </div>
      ) : null}
      {loadingChats && <ChatEntryPlaceholder />}
    </div>
  );
}
