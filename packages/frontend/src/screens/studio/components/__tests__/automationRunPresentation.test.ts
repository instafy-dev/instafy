import { describe, expect, it } from "vitest";
import type { ControllerAutomation } from "../../../../sdk/instafy";
import type { RunRecord, RunStatus } from "../../../../types";
import {
  AUTOMATIONS_QUICK_REFRESH_MS,
  getAutomationLatestRun,
  getAutomationRunPresentation,
  getAutomationScheduleLabel,
  getAutomationsRefreshDelay,
  getAutomationUnfinishedJobs,
  isAutomationLaunching,
  isOneTimeRunAhead,
  isOneTimeScheduleOver,
} from "../automationRunPresentation";

const automation: ControllerAutomation = {
  id: "automation-a", projectId: "project-a", userId: "user-a", name: "Check reports",
  promptText: "Check reports", metadata: {}, scheduleKind: "once", runAt: "2026-09-08T10:00:00Z",
  intervalHours: null, byDay: [], byHour: null, byMinute: null, timezone: "UTC",
  runtimeMode: "auto", runtimeProvider: null, conversationId: "thread-a",
  silentWhenNothingToReport: false, status: "paused", lockedUntil: null,
  lastRunAt: "2026-09-08T10:00:00Z", nextRunAt: null, lastError: null,
  createdAt: "2026-09-08T09:00:00Z", updatedAt: "2026-09-08T10:00:00Z",
};

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-a", projectId: automation.projectId, sessionId: null, conversationId: automation.conversationId,
    promptId: null, runType: "prompt", status: "success", progress: 100, progressStage: null, previewUrl: null,
    lastMessage: "The turn ended, but repository access is still required.", metadata: { automation: { id: automation.id } },
    createdAt: "2026-09-08T10:00:01Z", updatedAt: "2026-09-08T10:01:00Z", ...overrides,
  };
}

describe("automation schedule and turn presentation", () => {
  it("calls a one-time schedule finished even when its launch failed, without implying success", () => {
    expect(getAutomationScheduleLabel({ ...automation, lastError: "Runtime unavailable" })).toBe("One-time schedule finished");
    expect(getAutomationScheduleLabel({ ...automation, lastRunAt: null })).toBe("Schedule paused");
    expect(getAutomationScheduleLabel({ ...automation, scheduleKind: "weekly", status: "active" })).toBe("Schedule active");
  });

  it.each<[RunStatus, string]>([
    ["queued", "Turn queued"], ["in_progress", "Turn running"], ["awaiting_approval", "Awaiting approval"],
    ["success", "Turn completed"], ["failed", "Turn failed"], ["canceled", "Turn canceled"], ["merged", "Turn merged"],
  ])("uses the typed %s state", (status, label) => {
    expect(getAutomationRunPresentation(run({ status })).label).toBe(label);
  });

  it("preserves a blocked-looking summary without guessing its outcome from prose", () => {
    const result = getAutomationRunPresentation(run());
    expect(result.label).toBe("Turn completed");
    expect(result.summary).toBe("The turn ended, but repository access is still required.");
    expect(result.tone).toBe("muted");
    expect(getAutomationRunPresentation(run({ status: "failed", lastMessage: "Everything succeeded" })).label).toBe("Turn failed");
  });

  it("says a quiet run had nothing to report, never the word its agent declined with", () => {
    const declined = { decision: "silent", reason: "agent_declined", enforcedBy: "runtime-controller" };
    const automationRun = { automation: { id: automation.id } };
    for (const quiet of [
      run({
        lastMessage: "Nothing to report.",
        metadata: { ...automationRun, groupParticipation: { ...declined, evaluationReason: "automation_nothing_to_report" } },
      }),
      // As an older controller left it.
      run({ lastMessage: "NO_RESPONSE", metadata: { ...automationRun, groupParticipation: declined } }),
    ]) {
      const result = getAutomationRunPresentation(quiet);
      expect(result.label).toBe("Turn completed");
      expect(result.summary).toBe("Nothing to report.");
    }
  });

  it("bounds excerpts without splitting Unicode characters", () => {
    expect(getAutomationRunPresentation(run({ lastMessage: "🙂".repeat(401) })).summary).toBe(`${"🙂".repeat(400)}…`);
  });

  it("requires exact project, automation and thread attribution", () => {
    expect(getAutomationLatestRun(automation, [
      run({ projectId: "other-project" }), run({ conversationId: "other-thread" }),
      run({ metadata: null }), run({ metadata: { automation: { id: "other-automation" } } }),
      run({ runType: "build" }),
    ])).toBeNull();
    expect(getAutomationLatestRun(automation, [run()])?.id).toBe("run-a");
  });

  it("never shows an older successful turn as the latest launch result", () => {
    expect(getAutomationLatestRun(automation, [run({ createdAt: "2026-09-08T09:00:00Z", updatedAt: "2026-09-08T11:00:00Z" })])).toBeNull();
    expect(getAutomationLatestRun(automation, [run({ createdAt: null })])).toBeNull();
    expect(getAutomationLatestRun({ ...automation, lastRunAt: "invalid" }, [run()])).toBeNull();
  });

  it("chooses the newest attempt by creation time, not completion time or array order", () => {
    const first = run({ id: "earlier", updatedAt: "2026-09-08T11:00:00Z" });
    const latest = run({ id: "latest", createdAt: "2026-09-08T10:05:00Z", status: "in_progress" });
    expect(getAutomationLatestRun(automation, [latest, first])).toBe(latest);
  });

  it("calls a one-time schedule over once its time has come, whether it ran or not", () => {
    const now = Date.parse("2026-09-08T10:00:00Z");
    expect(isOneTimeScheduleOver(automation, now)).toBe(true);
    expect(isOneTimeScheduleOver({ ...automation, lastRunAt: null }, now)).toBe(true);
    expect(isOneTimeScheduleOver(automation, now - 1)).toBe(false);
    expect(isOneTimeScheduleOver({ ...automation, scheduleKind: "hourly" }, now)).toBe(false);
    expect(isOneTimeScheduleOver({ ...automation, runAt: null }, now)).toBe(false);
  });

  it("calls a one-time run ahead while its schedule is on and its time hasn't come", () => {
    const now = Date.parse("2026-09-08T10:00:00Z");
    const planned: ControllerAutomation = { ...automation, status: "active", nextRunAt: "2026-09-08T10:00:01Z" };
    expect(isOneTimeRunAhead(planned, now)).toBe(true);
    expect(isOneTimeRunAhead(planned, now + 1_000)).toBe(false);
    expect(isOneTimeRunAhead({ ...planned, status: "paused" }, now)).toBe(false);
    expect(isOneTimeRunAhead({ ...planned, scheduleKind: "hourly" }, now)).toBe(false);
    expect(isOneTimeRunAhead({ ...planned, nextRunAt: null }, now)).toBe(false);
  });
});

describe("the jobs an automation still has at work", () => {
  const job = (digit: number) => `00000000-0000-4000-8000-00000000000${digit}`;
  const own = (digit: number, overrides: Partial<RunRecord> = {}) => run({
    id: `run-${digit}`, status: "in_progress", metadata: { automation: { id: automation.id }, jobId: job(digit) }, ...overrides,
  });
  /** A run of the same thread that says only which job started its team, as the controller records it. */
  const started = (digit: number, parent: string, overrides: Partial<RunRecord> = {}) => run({
    id: `run-${digit}`, status: "in_progress", metadata: { jobId: job(digit), multiAgentPlan: { parentJobId: parent } }, ...overrides,
  });

  it("are its unfinished runs, an older one included, and nobody else's", () => {
    expect(getAutomationUnfinishedJobs(automation, [
      own(1, { createdAt: "2026-09-08T09:00:00Z" }), own(2, { status: "awaiting_approval" }), own(3, { status: "queued" }),
      own(4, { status: "success" }), own(5, { status: "failed" }), own(6, { status: "canceled" }),
      own(7, { metadata: { jobId: job(7) } }),
      own(8, { metadata: { automation: { id: "other-automation" }, jobId: job(8) } }),
      own(9, { conversationId: "other-thread" }),
    ])).toEqual([job(1), job(2), job(3)]);
    // Stopping goes by the exact job. A run that names none can't be asked to stop.
    expect(getAutomationUnfinishedJobs(automation, [own(1, { metadata: { automation: { id: automation.id } } })])).toEqual([]);
    expect(getAutomationUnfinishedJobs({ ...automation, conversationId: null }, [own(1, { conversationId: null })])).toEqual([]);
  });

  it("include the agents its turn started, and theirs", () => {
    expect(getAutomationUnfinishedJobs(automation, [
      started(4, job(3)), started(3, job(1), { status: "success" }), started(2, job(1)),
      own(1, { status: "success" }),
      // Somebody's own team in the same thread, and one whose first turn is not on the page.
      own(5, { metadata: { jobId: job(5) } }), started(6, job(5)), started(7, job(9)),
    ])).toEqual([job(4), job(2)]);
  });

  it("end when runs name each other as their parent", () => {
    expect(getAutomationUnfinishedJobs(automation, [started(1, job(2)), started(2, job(1)), started(3, job(3))])).toEqual([]);
  });
});

describe("when the list of automations is read again by itself", () => {
  const now = Date.parse("2026-09-08T12:00:00Z");
  const at = (ms: number) => new Date(now + ms).toISOString();
  const due = (ms: number): ControllerAutomation => ({ ...automation, scheduleKind: "hourly", status: "active", nextRunAt: at(ms) });

  it("is soon while a run is starting", () => {
    const launching = { ...automation, lockedUntil: at(1) };
    expect(isAutomationLaunching(launching, now)).toBe(true);
    expect(getAutomationsRefreshDelay([due(3_600_000), launching], now)).toBe(AUTOMATIONS_QUICK_REFRESH_MS);
    // A launch the controller gave up unlocks nothing, but its lock runs out.
    expect(isAutomationLaunching({ ...automation, lockedUntil: at(0) }, now)).toBe(false);
  });

  it("is when the next run is due, within the hour", () => {
    expect(getAutomationsRefreshDelay([due(1_800_000), due(60_000)], now)).toBe(60_000);
    expect(getAutomationsRefreshDelay([due(86_400_000)], now)).toBe(3_600_000);
    expect(getAutomationsRefreshDelay([due(1)], now)).toBe(AUTOMATIONS_QUICK_REFRESH_MS);
  });

  it("is soon for a run that is a little late, and every minute for one that is held up", () => {
    expect(getAutomationsRefreshDelay([due(-30_000)], now)).toBe(AUTOMATIONS_QUICK_REFRESH_MS);
    expect(getAutomationsRefreshDelay([due(-120_000)], now)).toBe(AUTOMATIONS_QUICK_REFRESH_MS);
    expect(getAutomationsRefreshDelay([due(-120_001)], now)).toBe(60_000);
    expect(getAutomationsRefreshDelay([due(-600_000), due(3_600_000)], now)).toBe(60_000);
    expect(getAutomationsRefreshDelay([due(-600_000), due(20_000)], now)).toBe(20_000);
  });

  it("is never when nothing is scheduled", () => {
    expect(getAutomationsRefreshDelay([], now)).toBe(false);
    expect(getAutomationsRefreshDelay([automation, { ...due(60_000), status: "paused" }], now)).toBe(false);
  });
});
