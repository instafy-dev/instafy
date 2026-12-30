import { useLayoutEffect, useState } from "react";
import { controllerClient } from "../../../sdk/instafy";

interface AutomationDraft {
  userId: string;
  projectId: string | null;
  signal: AbortSignal;
  steps: string;
  invitation?: { start: () => boolean; confirm: () => void; hold: () => void };
}

type Invitation = { join: () => void } | "waiting" | "ended" | "uncertain" | null;

export function useReportAutomation(isOpen: boolean, userId: string, projectId: string | null) {
  const [draft, setDraft] = useState<AutomationDraft | null>(null);
  const [invitation, setInvitation] = useState<Invitation>(null);

  // The dialog owns the lookup. Only a confirmed submission may keep its
  // separate receipt connection alive beyond the lifetime of the dialog.
  useLayoutEffect(() => {
    setDraft(null);
    setInvitation(null);
    if (!isOpen || !userId) return;
    const form = new AbortController();
    const initial = { userId, projectId, signal: form.signal, steps: "" };
    let connection: AbortController | undefined;
    let attempted = false;
    let confirmed = false;

    function join() {
      if (form.signal.aborted || connection) return;
      const session = new AbortController();
      connection = session;
      setInvitation("waiting");
      function end() {
        session.abort();
        if (!form.signal.aborted && !confirmed) setInvitation(attempted ? "uncertain" : "ended");
      }
      // Load the optional transport only on the explicit click.
      async function connect() {
        const { openAutomationReportReceipt } = await import("../../../services/automationReportConnection");
        return openAutomationReportReceipt({
          reporterId: userId, projectId, signal: session.signal,
          async onInvitation() {
            const available = await controllerClient.bugReports.automationAvailable(userId, projectId, session.signal);
            if (session.signal.aborted || available !== true) return end();
            setInvitation(null);
            setDraft({
              ...initial, signal: session.signal,
              invitation: {
                start() {
                  if (attempted || session.signal.aborted) return false;
                  attempted = true;
                  return true;
                },
                confirm() { confirmed = true; },
                hold: end,
              },
            });
          },
        });
      }
      void connect().then(end, end);
    }

    void controllerClient.bugReports.automationAvailable(userId, projectId, form.signal, () => {
      if (!form.signal.aborted) setInvitation({ join });
    }).then(available => {
      if (available === true && !form.signal.aborted) setDraft(initial);
    });
    return () => {
      form.abort();
      if (!confirmed) connection?.abort();
    };
  }, [isOpen, userId, projectId]);

  return { draft, setDraft, invitation };
}
