import { useEffect, useMemo, useState } from "react";
import { resolveAwaitingLeaseRunExpiresAt } from "../../../conversations/runLiveness";
import type { RunRecord } from "../../../types";
import type { ChatMessage } from "../types";
import { extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { extractMessageDetails } from "./chatMessageMetadata";
import { getControllerConversationNoticeKind } from "./controllerConversationNotice";
import { isRecoverableRuntimeStartAlert, isRuntimeLimitWaitAlert, readRunsInstead } from "./runtimeAlertPresentation";

// A failed reconnect is one attempt. A machine already starting can still
// take the queued run. Give it the same window as the pending lease, then
// show the action instead of the typing row if the machine never came up.
export function useWorkspaceStartAlerts(
  messages: readonly ChatMessage[],
  activeRuns: readonly RunRecord[],
  drafts: readonly ChatMessage[],
  turnRuntimeReady: boolean,
) {
  // A new chunk of reply text should not scan the whole transcript.
  const alerts = useMemo(() => messages.filter((row) => getControllerConversationNoticeKind(row) === "runtime_alert"), [messages]);
  const [tick, recheck] = useState(0);
  const state = useMemo(() => {
    void tick;
    const hidden = new Set<string>();
    const blocked = new Set<string>();
    const now = Date.now();
    let next = Infinity;
    for (const message of alerts) {
      const details = extractMessageDetails(message.metadata);
      if (details?.reason !== "runtime_not_ready" || isRuntimeLimitWaitAlert(details) || readRunsInstead(details)) continue;
      const id = extractRunIdFromMetadata(message.metadata);
      if (!id) continue;
      const run = activeRuns.find((candidate) => candidate.id === id);
      // With multiple agents the chat's ready machine may belong to a sibling.
      const working = run?.status === "in_progress" || run?.status === "awaiting_approval";
      const ready = run?.status === "queued" && activeRuns.length === 1 && turnRuntimeReady;
      if (working || ready || drafts.some((draft) => draft.metadata?.runId === id)) {
        hidden.add(message.id);
        continue;
      }
      if (run?.status !== "queued") continue;
      const until = resolveAwaitingLeaseRunExpiresAt(message.timestamp);
      // The controller stamps the alert. Allow small clock differences without restarting its timer.
      if (until && now < until && message.timestamp <= now + 1_000 &&
          isRecoverableRuntimeStartAlert({ detail: details.detail, runtimeStatus: details.runtimeStatus })) {
        hidden.add(message.id);
        next = Math.min(next, until);
      } else {
        blocked.add(id);
      }
    }
    return { hidden, next, suppressTyping: activeRuns.length > 0 && blocked.size === activeRuns.length };
  }, [alerts, activeRuns, drafts, turnRuntimeReady, tick]);

  useEffect(() => {
    if (!Number.isFinite(state.next)) return;
    const timeout = setTimeout(() => recheck((value) => value + 1), Math.max(0, state.next - Date.now()));
    return () => clearTimeout(timeout);
  }, [state.next, tick]);
  return state;
}
