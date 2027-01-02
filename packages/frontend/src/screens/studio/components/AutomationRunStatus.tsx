import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Text } from "../../../components/Text";
import { useOptionalRuntimeState } from "../../../runtime/RuntimeStateProvider";
import { controllerClient, type ControllerAutomation } from "../../../sdk/instafy";
import type { RunRecord } from "../../../types";
import { getAutomationLatestRun, getAutomationRunPresentation } from "./automationRunPresentation";

type RunHistory = {
  status: "loading" | "available" | "denied" | "unavailable";
  runs: RunRecord[];
  /** The last read brought none. These are from the one before. */
  outdated?: boolean;
};
const NO_HISTORY: RunHistory = { status: "unavailable", runs: [] };
const NO_LIVE_RUNS: Record<string, RunRecord> = {};
const AutomationRunHistoryContext = createContext<RunHistory & { reading: boolean; upToDate: boolean }>({
  ...NO_HISTORY, reading: false, upToDate: false,
});
export const AUTOMATION_RECENT_RUN_LIMIT = 100;

export function automationRunHistoryKey(userId: string | null, projectId: string | null) {
  return ["automation-recent-runs", userId, projectId] as const;
}

export function AutomationRunHistoryProvider({ projectId, userId, automations, refreshSchedules, children }: {
  projectId: string | null;
  userId: string | null;
  automations: ControllerAutomation[];
  refreshSchedules: () => Promise<void>;
  children: ReactNode;
}) {
  const runs = useOptionalRuntimeState()?.runs ?? NO_LIVE_RUNS;
  const refreshedRunIds = useRef(new Set<string>());
  // Nothing has run before the first launch. The rows below stay mounted when
  // it has: the list reads itself again, and a person may be in a row's menu.
  const launches = automations
    .flatMap(({ conversationId, lastRunAt }) => conversationId && lastRunAt ? [lastRunAt] : [])
    .join();
  const hasRun = launches !== "";
  const history = useQuery({
    queryKey: automationRunHistoryKey(userId, projectId),
    enabled: Boolean(projectId && userId && hasRun),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: false,
    queryFn: async ({ client, queryKey, signal }): Promise<RunHistory> => {
      const result = await controllerClient.runs.fetch({ projectId: projectId!, limit: AUTOMATION_RECENT_RUN_LIMIT });
      // The existing client does not accept AbortSignal; discarded scopes must
      // still never publish their eventual response into this component.
      if (signal.aborted) throw new DOMException("Run history query canceled", "AbortError");
      if (result.unauthorized || result.forbidden || result.notFound) return { status: "denied", runs: [] };
      if (result.runs.length > 0) return { status: "available", runs: result.runs };
      // This client also returns an empty list for transport failures. Neither
      // that response nor a bounded recent page proves an automation never ran,
      // and it doesn't take back the runs an earlier read was allowed to see.
      const before = client.getQueryData<RunHistory>(queryKey);
      return before?.status === "available" ? { ...before, outdated: true } : NO_HISTORY;
    },
  });
  const snapshot = history.data;
  const { refetch } = history;
  // A launch that the list brings later has a run these were read too early
  // for. It shows up without a live event too.
  const readLaunches = useRef(launches);
  useEffect(() => {
    if (!hasRun || readLaunches.current === launches) return;
    readLaunches.current = launches;
    void refetch({ cancelRefetch: false });
  }, [hasRun, launches, refetch]);
  useEffect(() => {
    if (!snapshot || snapshot.status === "denied" || history.isFetching || history.isError) return;
    const authorizedIds = new Set(snapshot.runs.map((run) => run.id));
    const unseen = automations.flatMap((automation) => {
      const run = getAutomationLatestRun(automation, Object.values(runs));
      return run && !authorizedIds.has(run.id) && !refreshedRunIds.current.has(run.id) ? [run.id] : [];
    });
    if (!unseen.length) return;
    // Reconcile a newly observed automation turn once through the authorized
    // shared list. No row fetches or polling, and no retries on status churn.
    unseen.forEach((id) => refreshedRunIds.current.add(id));
    void refetch();
  }, [automations, history.isError, history.isFetching, refetch, runs, snapshot]);

  const value = useMemo<RunHistory>(() => {
    if (!hasRun) return NO_HISTORY;
    if (!snapshot) return history.isError ? NO_HISTORY : { status: "loading", runs: [] };
    if (snapshot.status !== "available") return snapshot;
    return {
      status: "available",
      runs: snapshot.runs.map((record) => {
        const live = runs[record.id];
        // Only update records authorized by this user's project query. A
        // previous session's unvalidated store entries cannot supply a result.
        if (!live || live.projectId !== projectId || live.conversationId !== record.conversationId) return record;
        return Date.parse(live.updatedAt ?? "") >= Date.parse(record.updatedAt ?? "") ? live : record;
      }),
    };
  }, [hasRun, history.isError, projectId, runs, snapshot]);
  // A check may finish before the first history read. Reconcile a newer
  // completion once, even when the schedule stays active after that check.
  const reconciled = useRef(new Map<string, string>());
  useEffect(() => {
    if (value.status !== "available") return;
    let finished = false;
    for (const automation of automations) {
      if (automation.status !== "active" || !(automation.stopWhenResolved || automation.maxSkippedRuns)) continue;
      const run = getAutomationLatestRun(automation, value.runs);
      if (run?.status !== "success" || reconciled.current.get(automation.id) === run.id) continue;
      if (Date.parse(run.updatedAt ?? "") > Date.parse(automation.updatedAt)) {
        reconciled.current.set(automation.id, run.id);
        finished = true;
      }
    }
    if (finished) void refreshSchedules();
  }, [automations, refreshSchedules, value]);
  const reading = history.isFetching;
  const upToDate = !reading && !history.isError && snapshot?.status === "available" && !snapshot.outdated;
  const context = useMemo(() => ({ ...value, reading, upToDate }), [reading, upToDate, value]);
  return <AutomationRunHistoryContext.Provider value={context}>{children}</AutomationRunHistoryContext.Provider>;
}

/**
 * The recent runs this account may see, as far as they are loaded, whether they are being read, and
 * whether the last read brought them. Without that, a run can be at work that isn't among them.
 */
export function useAutomationRuns(): { runs: RunRecord[]; reading: boolean; upToDate: boolean } {
  return useContext(AutomationRunHistoryContext);
}

export function AutomationRunStatus({ automation }: { automation: ControllerAutomation }) {
  const history = useContext(AutomationRunHistoryContext);
  const latestRun = useMemo(() => getAutomationLatestRun(automation, history.runs), [automation, history.runs]);
  if (!latestRun) {
    return (
      <Text variant="caption" tone="muted" data-testid={`automation-run-status-${automation.id}`}>
        {history.status === "loading" ? "Loading recent turn details…"
          : history.status === "denied" ? "Turn details are unavailable for this account."
          : "Recent turn details are unavailable. Open the thread to review its activity."}
      </Text>
    );
  }
  const presentation = getAutomationRunPresentation(latestRun);
  return (
    <div className="min-w-0 space-y-1" data-testid={`automation-run-status-${automation.id}`}>
      <Text variant="caption" tone={presentation.tone}>{presentation.label}</Text>
      {presentation.summary ? (
        <Text variant="caption" tone="secondary" className="line-clamp-3 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
          <span className="font-medium">{presentation.summaryLabel}: </span>{presentation.summary}
        </Text>
      ) : null}
    </div>
  );
}
