import type { ReactNode } from "react";
import { OpeningStatus, useOpeningStatusDue } from "../../../components/OpeningStatus";

export function ChatLoadingPill({ children, action }: { children: ReactNode; action?: ReactNode }) {
  const due = useOpeningStatusDue();
  if (!due) return null;
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-2 py-1">
      <OpeningStatus>{children}</OpeningStatus>
      {action}
    </div>
  );
}
