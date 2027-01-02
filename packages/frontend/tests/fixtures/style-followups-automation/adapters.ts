import type { ControllerAutomation } from "../../../src/sdk/instafy";
import type { RunRecord } from "../../../src/types";

const params = new URLSearchParams(window.location.search);
const schedule = params.get("schedule");
const mode = params.get("save") ?? "success";
// "working": a run is in progress. "starting": one starts a few seconds after the page loads.
// "finished": the automation ran once and has no more to do.
const run = params.get("run");
const loadedAt = Date.now();
const STARTS_AFTER_MS = 6_000;
let settleSave: (() => void) | undefined;
const automation: ControllerAutomation = {
  id: "review-automation", projectId: "review-space", userId: "review-user", name: "Daily project review",
  promptText: "Review the latest changes and summarize anything that needs attention.", metadata: {},
  scheduleKind: schedule === "once" || schedule === "hourly" ? schedule : "weekly",
  runAt: "2099-01-05T09:00:00Z", intervalHours: 4, byDay: ["mo", "tu", "we", "th", "fr"], byHour: 9, byMinute: 0,
  timezone: "Europe/Vienna", runtimeMode: "auto", runtimeProvider: null, conversationId: run ? "review-thread" : null,
  silentWhenNothingToReport: true, status: "active", lockedUntil: null, lastRunAt: null,
  nextRunAt: "2099-01-05T08:00:00Z", lastError: null,
  createdAt: "2026-10-22T09:00:00Z", updatedAt: "2026-10-22T09:00:00Z",
};
const started: ControllerAutomation = { ...automation, lastRunAt: new Date(loadedAt).toISOString() };
const working: RunRecord = {
  id: "review-run", projectId: automation.projectId, sessionId: null, conversationId: automation.conversationId,
  promptId: null, runType: "prompt", status: "in_progress", progress: 40, progressStage: null, previewUrl: null,
  lastMessage: "Reading the latest changes.",
  metadata: { automation: { id: automation.id }, jobId: "00000000-0000-4000-8000-000000000001" },
  createdAt: new Date(loadedAt + 1).toISOString(), updatedAt: new Date(loadedAt + 1).toISOString(),
};
const finished: ControllerAutomation = {
  ...started, scheduleKind: "once", runAt: "2026-10-22T10:00:00Z", status: "paused", nextRunAt: null,
};
let records = [run === "working" ? started : run === "finished" ? finished : automation];
async function save(request: Partial<ControllerAutomation>) {
  // A field without a value is not sent, and the controller keeps what it has.
  const input = JSON.parse(JSON.stringify(request, (_, value) => value ?? undefined)) as Partial<ControllerAutomation>;
  window.dispatchEvent(new CustomEvent("review:save", { detail: input }));
  if (mode === "error") throw new Error("Could not save automation. Your changes are still here.");
  if (mode === "pending") await new Promise<void>(resolve => { settleSave = resolve; });
  records = [{ ...(records[0] ?? automation), ...input }];
  return records[0];
}
export function completePendingSave() { settleSave?.(); }
export const controllerClient = {
  automations: {
    listForProject: async () => {
      if (run !== "starting") return records;
      const starting = Date.now() < loadedAt + STARTS_AFTER_MS;
      return records.map((record) => starting
        ? { ...record, lockedUntil: new Date(loadedAt + 600_000).toISOString() }
        : { ...record, lockedUntil: null, lastRunAt: started.lastRunAt });
    },
    create: save,
    update: save,
    delete: async () => { records = []; return true; },
    runNow: async () => ({ success: true }),
  },
  runs: {
    fetch: async () => params.get("history") === "silent" ? new Promise<never>(() => {}) : ({
      runs: !run ? [] : [run === "finished" ? { ...working, status: "success" as const, lastMessage: "Nothing needs attention." } : working],
      notFound: false, unauthorized: false, forbidden: false,
    }),
  },
  agents: { list: async () => ({ success: true, agents: [{ handle: "octo" }] }) },
};
export async function stopConversationJobs(conversationId: string, jobIds: readonly string[]) {
  window.dispatchEvent(new CustomEvent("review:stop", { detail: { conversationId, jobIds } }));
  return { ok: params.get("stop") !== "error" };
}
export const getCredentialRequirements = async () => ({
  managedAi: { enabled: true, dailyPromptLimit: 20 }, hasDefaultCredential: false,
});
export const useAuth = () => ({ user: { id: "review-user" } });
export const useProjects = () => ({ activeProjectId: "review-space" });
export const useConversations = () => ({
  createConversation: () => ({ localId: "review-thread" }), resolveConversationByController: () => null,
});
export const useOptionalRuntimeState = () => ({ runs: {} });
export const useWorkspaceTabs = () => ({ openConversationTab() {}, requestUrlPush() {} });
