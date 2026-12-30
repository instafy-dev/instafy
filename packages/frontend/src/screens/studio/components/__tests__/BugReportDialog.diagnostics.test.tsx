// @vitest-environment jsdom

import { createHash, webcrypto } from "node:crypto";
import type { AutomationReportConnection } from "../../../../services/automationReportConnection";
import { waitForAutomationReportReceipt } from "../../../../services/automationReportReceipt";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildLogEntry } from "../../../../types";

const mocks = vi.hoisted(() => ({
  automationAvailable: vi.fn(),
  connect: vi.fn(),
  collectReleaseMetadata: vi.fn(),
  createRequestId: vi.fn(),
  getReport: vi.fn(),
  openReport: vi.fn(),
  showStatus: vi.fn(),
  submitReport: vi.fn(),
}));

vi.mock("../../../../services/automationReportConnection", () => ({ openAutomationReportReceipt: mocks.connect }));

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    bugReports: {
      automationAvailable: mocks.automationAvailable,
      submit: mocks.submitReport,
      createRequestId: mocks.createRequestId,
      get: mocks.getReport,
      listPage: () => new Promise(() => {}),
      listMessagePage: async () => ({ messages: [], hasMore: false, nextCursor: null }),
    },
  },
}));

vi.mock("../../../../status/useStatus", () => ({
  useStatus: () => ({ showStatus: mocks.showStatus }),
}));

vi.mock("../../../../debug/useAppLogs", () => ({
  useAppLogs: () => ({ logs: [] }),
}));

vi.mock("../../../../updates/releaseMetadata", () => ({
  collectAppReleaseMetadata: mocks.collectReleaseMetadata,
}));

import { BugReportDialog } from "../BugReportDialog";
import { dispatchOpenBugReport } from "../bugReportEvents";
import { useStudioBugReportController } from "../useStudioBugReportController";

describe("BugReportDialog diagnostic consent", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState({}, "", "/studio/demo?oauth_code=secret#private-fragment");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.connect.mockReset();
    mocks.automationAvailable.mockReset().mockResolvedValue(false);
    mocks.collectReleaseMetadata.mockReset();
    mocks.collectReleaseMetadata.mockResolvedValue({ version: "1.2.3" });
    mocks.showStatus.mockReset();
    mocks.getReport.mockReset();
    mocks.openReport.mockReset();
    mocks.createRequestId.mockReset();
    mocks.createRequestId
      .mockReturnValueOnce("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .mockReturnValueOnce("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    mocks.submitReport.mockReset();
    mocks.submitReport.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      createdAt: "2026-09-05T10:00:00Z",
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function renderDialog(
    appLogs: BuildLogEntry[] = [
      { id: "app-1", severity: "error", message: "app detail", timestamp: 1 },
    ],
    session: {
      currentUserId: string;
      isUserSessionCurrent: (expectedUserId: string) => boolean;
      strictMode?: boolean;
      open?: boolean;
      projectId?: string;
    } = {
      currentUserId: "user-a",
      isUserSessionCurrent: () => true,
    },
  ) {
    await act(async () => {
      const hasSpace = session.projectId !== "";
      const dialog = (
        <BugReportDialog
          isOpen={session.open ?? true}
          onOpenChange={vi.fn()}
          onOpenReport={mocks.openReport}
          currentUserId={session.currentUserId}
          isUserSessionCurrent={session.isUserSessionCurrent}
          initialDetails="Publishing stays stuck."
          activeProjectId={session.projectId ?? "project-1"}
          activeConversationId={hasSpace ? "conversation-1" : null}
          activeConversationLocalId={hasSpace ? "local-conversation-1" : null}
          activeRuntimeId={hasSpace ? "runtime-1" : null}
          controllerProjectMissing={false}
          appLogs={appLogs}
        />
      );
      root.render(session.strictMode ? <StrictMode>{dialog}</StrictMode> : dialog);
    });
  }

  async function submit() {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="bug-report-submit"]');
    await act(async () => {
      button?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function setReportText(value: string, field = "bug-report-description") {
    const textarea = document.querySelector<HTMLTextAreaElement>(`[data-testid="${field}"]`);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      if (textarea) {
        setter?.call(textarea, value);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
  }

  const stepsField = "bug-report-automation-reproduction";
  const getSteps = () => document.querySelector<HTMLTextAreaElement>(`[data-testid="${stepsField}"]`);

  describe("private automation receipts", () => {
    const steps = "Open preview.\nSave 🗂";
    const reproductionSha256 = createHash("sha256").update(steps).digest("hex");
    const id = "11111111-1111-4111-8111-111111111111";
    const createdAt = "2026-09-05T10:00:00.789123+00:00";
    let session: AbortController;
    function wait(reporterId = "user-a", projectId: string | null = "project-1") {
      return waitForAutomationReportReceipt({ reporterId, projectId, reproductionSha256, signal: session.signal });
    }

    beforeEach(async () => {
      vi.stubGlobal("crypto", webcrypto);
      session = new AbortController();
      mocks.automationAvailable.mockResolvedValue(true);
      mocks.submitReport.mockResolvedValue({ id, createdAt, extra: "private" });
      await renderDialog();
    });
    afterEach(() => {
      session.abort();
      vi.unstubAllGlobals();
    });

    it("delivers only the original receipt for the exact shared UTF-8 steps to one waiting bridge", async () => {
      const first = wait();
      await expect(wait()).resolves.toBeNull();
      await setReportText("  " + steps + "  ", stepsField);
      await submit();
      expect(await first).toBe(JSON.stringify({ id, createdAt }));
      expect(mocks.submitReport).toHaveBeenCalledTimes(1);
      expect(mocks.getReport).not.toHaveBeenCalled();
    });

    it("checks the signed-in person again while matching the reproduction", async () => {
      let current = true;
      await renderDialog([], { currentUserId: "user-a", isUserSessionCurrent: () => current });
      const expected = Uint8Array.from(Buffer.from(reproductionSha256, "hex")).buffer;
      let finish!: (digest: ArrayBuffer) => void;
      const digest = new Promise<ArrayBuffer>((resolve) => { finish = resolve; });
      const compute = vi.fn(() => digest);
      vi.stubGlobal("crypto", { subtle: { digest: compute } });
      const receipt = wait();
      await setReportText(steps, stepsField);
      await submit();
      expect(compute).toHaveBeenCalledOnce();
      current = false;
      finish(expected);
      expect(await receipt).toBeNull();
    });

    it("ignores an ordinary report and does not replay a response to a late bridge", async () => {
      const observer = vi.fn();
      const original = wait().then(observer);
      await submit();
      expect(observer).not.toHaveBeenCalled();
      session.abort();
      await original;
      expect(observer).toHaveBeenCalledWith(null);
      session = new AbortController();
      await setReportText(steps, stepsField);
      mocks.submitReport.mockImplementationOnce(async () => {
        void wait().then(observer);
        return { id, createdAt };
      });
      await submit();
      session.abort();
      await Promise.resolve();
      expect(observer.mock.calls).toEqual([[null], [null]]);
    });

    it.each(["wrong reproduction", "missing timestamp", "lost reply", "revoked", "stale session", "missing crypto"])(
      "preserves ordinary report handling without forwarding a receipt on %s", async (failure) => {
        const first = wait();
        let current = true;
        await renderDialog([], { currentUserId: "user-a", isUserSessionCurrent: () => current });
        await setReportText(failure === "wrong reproduction" ? "Other steps" : steps, stepsField);
        if (failure === "missing crypto") vi.stubGlobal("crypto", {});
        mocks.submitReport.mockImplementationOnce(async () => {
          if (failure === "revoked") session.abort();
          if (failure === "stale session") current = false;
          if (failure === "lost reply") throw new Error("uncertain");
          return { id, createdAt: failure === "missing timestamp" ? null : createdAt };
        });
        await submit();
        expect(await first).toBeNull();
        expect(mocks.submitReport).toHaveBeenCalledTimes(1);
        if (failure === "lost reply") {
          const late = wait();
          await submit();
          session.abort();
          expect(await late).toBeNull();
          expect(mocks.submitReport.mock.calls[0][0]).toEqual(mocks.submitReport.mock.calls[1][0]);
        } else if (failure !== "stale session") {
          expect(mocks.showStatus).toHaveBeenCalledWith(expect.any(String), "success", 10_000, expect.any(Object));
        }
      },
    );

    it.each([["user-b", "project-1"], ["user-a", null]])("never shares a receipt across people or spaces", async (user, project) => {
      const observer = vi.fn();
      const other = wait(user!, project).then(observer);
      await setReportText(steps, stepsField);
      await submit();
      session.abort();
      await other;
      expect(observer).toHaveBeenCalledWith(null);
    });
  });

  describe("private automation invitation", () => {
    const steps = "Open a file 📁\nSave";
    const session = { currentUserId: "user-a", isUserSessionCurrent: () => true };
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid="bug-report-join-automation"]');
    let connection: AutomationReportConnection;
    let disconnect: () => void;
    // Keep SHA-256 inside act's microtasks. The deferred cases below control
    // the scheduling explicitly, and the bridge suite uses native WebCrypto.
    const hashSteps = vi.fn(async (algorithm: string, bytes: Uint8Array) => {
      if (algorithm !== "SHA-256") throw new Error("Unexpected digest");
      return Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer;
    });

    beforeEach(async () => {
      vi.stubGlobal("crypto", { subtle: { digest: hashSteps.mockClear() } });
      mocks.automationAvailable.mockImplementationOnce(async (_user, _project, _signal, offer) => {
        offer();
        return false;
      });
      mocks.connect.mockImplementation((options: AutomationReportConnection) => {
        connection = options;
        return new Promise<void>(resolve => {
          disconnect = resolve;
          options.signal.addEventListener("abort", disconnect, { once: true });
        });
      });
      await renderDialog();
    });
    afterEach(() => vi.unstubAllGlobals());

    async function join() {
      expect(button()).toBeTruthy();
      await act(async () => button()?.click());
      expect(mocks.connect).toHaveBeenCalledTimes(1);
      expect(connection).toMatchObject({ reporterId: "user-a", projectId: "project-1" });
    }

    async function invite() {
      mocks.automationAvailable.mockResolvedValueOnce(true);
      const reply = waitForAutomationReportReceipt({
        reporterId: connection.reporterId, projectId: connection.projectId, signal: connection.signal,
        reproductionSha256: createHash("sha256").update(steps).digest("hex"),
      });
      await act(async () => connection.onInvitation());
      expect(getSteps()?.value).toBe("");
      await setReportText(steps, stepsField);
      return { reply };
    }

    it("sends a regular report when an invitation is ignored", async () => {
      expect(button()).toBeTruthy();
      await submit();
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.submitReport.mock.calls[0][0]).not.toHaveProperty("automationReproduction");
    });

    it("keeps the description and excludes drafted steps after the connection expires", async () => {
      await join();
      const { reply } = await invite();
      await setReportText("Keep my description");
      await act(async () => disconnect());
      expect(await reply).toBeNull();
      expect(getSteps()?.value).toBe(steps);
      expect(getSteps()?.disabled).toBe(true);
      await submit();
      expect(mocks.submitReport.mock.calls[0][0].details).toBe("Keep my description");
      expect(mocks.submitReport.mock.calls[0][0]).not.toHaveProperty("automationReproduction");
    });

    it("waits for a click and confirmation, keeps the draft and preserves the receipt channel after closing", async () => {
      expect(mocks.connect).not.toHaveBeenCalled();
      await setReportText("My original description");
      await join();
      expect(button()).toBeNull();
      expect(getSteps()).toBeNull();
      const { reply } = await invite();
      expect(mocks.automationAvailable).toHaveBeenCalledTimes(2);
      expect(mocks.submitReport).not.toHaveBeenCalled();
      await submit();
      expect(mocks.submitReport.mock.calls[0][0]).toMatchObject({ details: "My original description", automationReproduction: steps });
      await renderDialog([], { ...session, open: false });
      expect(connection.signal.aborted).toBe(false);
      expect(await reply).toBe(JSON.stringify(await mocks.submitReport.mock.results[0].value));
      await act(async () => disconnect());
      expect(mocks.submitReport).toHaveBeenCalledTimes(1);
    });

    it.each(["close", "space", "account", "unmount"])("withdraws an unused invitation on %s", async change => {
      await join();
      if (change === "unmount") await act(async () => root.render(null));
      else await renderDialog([], { ...session, open: change !== "close", projectId: change === "space" ? "other" : "project-1",
        currentUserId: change === "account" ? "user-b" : "user-a" });
      expect(connection.signal.aborted).toBe(true);
      expect(mocks.submitReport).not.toHaveBeenCalled();
    });

    it("preserves ordinary reporting when the invitation no longer matches an enabled route", async () => {
      await join();
      await act(async () => connection.onInvitation());
      expect(connection.signal.aborted).toBe(true);
      expect(getSteps()).toBeNull();
      await submit();
      expect(mocks.submitReport.mock.calls[0][0]).not.toHaveProperty("automationReproduction");
    });

    it("discards a late availability response after losing the connection", async () => {
      await join();
      let finish!: () => void;
      mocks.automationAvailable.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(true); }));
      const pending = connection.onInvitation();
      await act(async () => disconnect());
      await act(async () => { finish(); await pending; });
      expect(getSteps()).toBeNull();
      expect(mocks.submitReport).not.toHaveBeenCalled();
    });

    it.each(["correct", "clear"])("keeps a mistyped invitation available to %s before the first POST", async action => {
      await join();
      const { reply } = await invite();
      await setReportText(steps + ".", stepsField);
      await submit();
      expect(mocks.submitReport).not.toHaveBeenCalled();
      expect(mocks.createRequestId).not.toHaveBeenCalled();
      expect(connection.signal.aborted).toBe(false);
      expect(getSteps()?.getAttribute("aria-invalid")).toBe("true");
      expect(document.body.textContent).toContain("clear them to send a regular report");
      await setReportText(action === "correct" ? "  " + steps + "  " : "", stepsField);
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledOnce();
      expect(mocks.createRequestId).toHaveBeenCalledOnce();
      const payload = mocks.submitReport.mock.calls[0][0];
      if (action === "correct") {
        expect(payload.automationReproduction).toBe(steps);
        expect(await reply).toBe(JSON.stringify(await mocks.submitReport.mock.results[0].value));
        expect(hashSteps).toHaveBeenCalledTimes(3);
      } else {
        expect(payload).not.toHaveProperty("automationReproduction");
        await renderDialog([], { ...session, open: false });
        expect(await reply).toBeNull();
      }
    });

    it.each(["description", "steps", "space", "account", "disconnect"])(
      "drops a stale invitation check after a change to %s", async change => {
        await join();
        const { reply } = await invite();
        let finish!: () => void;
        const hash = new Promise<ArrayBuffer>(resolve => {
          finish = () => resolve(Uint8Array.from(createHash("sha256").update(steps).digest()).buffer);
        });
        const digest = vi.fn(() => hash);
        vi.stubGlobal("crypto", { subtle: { digest } });
        await submit();
        expect(digest).toHaveBeenCalledOnce();
        expect(mocks.submitReport).not.toHaveBeenCalled();
        if (change === "description") await setReportText("New text");
        if (change === "steps") await setReportText("Different steps", stepsField);
        if (change === "space") await renderDialog([], { ...session, projectId: "other" });
        if (change === "account") await renderDialog([], { ...session, currentUserId: "user-b" });
        if (change === "disconnect") await act(async () => disconnect());
        await act(async () => finish());
        expect(mocks.createRequestId).not.toHaveBeenCalled();
        expect(mocks.submitReport).not.toHaveBeenCalled();
        if (change === "description" || change === "steps") {
          expect(connection.signal.aborted).toBe(false);
          await setReportText(steps, stepsField);
          await submit();
          expect(mocks.submitReport).toHaveBeenCalledOnce();
          expect(await reply).not.toBeNull();
        } else {
          expect(await reply).toBeNull();
        }
      },
    );

    it.each(["pending", "lost"])("keeps a %s invited submission on hold across space changes", async state => {
      await join();
      const { reply } = await invite();
      await setReportText("Keep this draft");
      let loseResponse!: () => void;
      mocks.submitReport.mockReturnValueOnce(new Promise((_, reject) => {
        loseResponse = () => reject(new Error("lost"));
      }));
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledOnce();
      if (state === "lost") await act(async () => loseResponse());
      await renderDialog([], { ...session, projectId: "other" });
      expect(connection.signal.aborted).toBe(true);
      if (state === "pending") await act(async () => loseResponse());
      expect(await reply).toBeNull();
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledOnce();
      expect(mocks.createRequestId).toHaveBeenCalledOnce();
      expect(document.body.textContent).toContain("Check Support before sending another report.");
      await renderDialog();
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledOnce();
      expect(mocks.automationAvailable).toHaveBeenCalledTimes(2);

      // A fresh dialog for this reporter can still send a normal report.
      await renderDialog([], { ...session, open: false });
      await renderDialog();
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledTimes(2);
      expect(mocks.submitReport.mock.calls[1][0]).not.toHaveProperty("automationReproduction");
    });

    it("holds an earlier unconfirmed report when an invitation appears after switching spaces", async () => {
      await renderDialog([], { ...session, projectId: "other" });
      mocks.automationAvailable.mockResolvedValueOnce(true);
      await renderDialog();
      await setReportText(steps, stepsField);
      mocks.submitReport.mockRejectedValueOnce(new Error("lost"));
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledOnce();

      await renderDialog([], { ...session, projectId: "other" });
      mocks.automationAvailable.mockImplementationOnce(async (_user, _project, _signal, offer) => {
        offer();
        return false;
      });
      await renderDialog();
      await join();
      const { reply } = await invite();
      await submit();
      expect(document.body.textContent).toContain("Check Support before sending another report.");
      expect(await reply).toBeNull();
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledOnce();
      expect(mocks.createRequestId).toHaveBeenCalledOnce();
    });

    it("does not hold a different reporter's form after a lost response", async () => {
      await join();
      const { reply } = await invite();
      mocks.submitReport.mockRejectedValueOnce(new Error("lost"));
      await submit();
      expect(await reply).toBeNull();
      await renderDialog([], { ...session, currentUserId: "user-b" });
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledTimes(2);
      expect(mocks.submitReport.mock.calls[1][0]).toMatchObject({ expectedUserId: "user-b" });
    });

    it("keeps ordinary reporting available across spaces when no invited steps were sent", async () => {
      await join();
      await renderDialog([], { ...session, projectId: "other" });
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledOnce();
      expect(mocks.submitReport.mock.calls[0][0]).toMatchObject({ projectId: "other" });
      expect(mocks.submitReport.mock.calls[0][0]).not.toHaveProperty("automationReproduction");
    });

    it("holds the original request on a lost response and never offers to send it again", async () => {
      await join();
      const { reply } = await invite();
      mocks.submitReport.mockRejectedValueOnce(new Error("lost"));
      await submit();
      expect(await reply).toBeNull();
      await submit();
      expect(mocks.submitReport).toHaveBeenCalledTimes(1);
      expect(button()).toBeNull();
    });
  });

  it("keeps the existing form when an automation is unavailable", async () => {
    await renderDialog();
    expect(mocks.automationAvailable).toHaveBeenCalledWith("user-a", "project-1", expect.any(AbortSignal), expect.any(Function));
    expect(getSteps()).toBeNull();
    await submit();
    expect(mocks.submitReport.mock.calls[0][0]).not.toHaveProperty("automationReproduction");
  });

  it("uses the same null project for enrollment and submission when Studio has no space open", async () => {
    mocks.automationAvailable.mockResolvedValue(true);
    await renderDialog([], { currentUserId: "user-a", projectId: "", isUserSessionCurrent: () => true });
    expect(mocks.automationAvailable).toHaveBeenCalledWith("user-a", null, expect.any(AbortSignal), expect.any(Function));
    await setReportText("Open the home screen.", stepsField);
    await submit();
    expect(mocks.submitReport.mock.calls[0][0]).toMatchObject({
      projectId: null,
      automationReproduction: "Open the home screen.",
    });
  });

  it("keeps a nonempty invalid space ID distinct from no space in the eligibility check", async () => {
    await renderDialog([], { currentUserId: "user-a", projectId: " ", isUserSessionCurrent: () => true });
    expect(mocks.automationAvailable).toHaveBeenCalledWith("user-a", " ", expect.any(AbortSignal), expect.any(Function));
    expect(getSteps()).toBeNull();
  });

  it("never copies the seeded report or opted-in diagnostics into automation steps", async () => {
    mocks.automationAvailable.mockResolvedValue(true);
    await renderDialog();
    expect(getSteps()?.value).toBe("");
    expect(getSteps()?.labels?.[0]?.textContent).toMatch(/optional/i);
    await act(async () => document.querySelector<HTMLInputElement>(
      '[data-testid="bug-report-include-diagnostics"]',
    )?.click());
    await setReportText("Support-only details");
    expect(getSteps()?.value).toBe("");
    await setReportText("   ", stepsField);
    await submit();
    expect(mocks.submitReport.mock.calls[0][0]).not.toHaveProperty("automationReproduction");
  });

  it("reuses the exact trimmed steps for a retry and changes request ID on editing them", async () => {
    mocks.automationAvailable.mockResolvedValue(true);
    mocks.submitReport.mockRejectedValue(new Error("uncertain"));
    await renderDialog();
    await setReportText("  Open preview.\n\tSave.  ", stepsField);
    await submit();
    await submit();
    await setReportText("New steps", stepsField);
    await submit();
    const [first, retry, edit] = mocks.submitReport.mock.calls.map(([payload]) => payload);
    expect(first).toMatchObject({
      message: "Publishing stays stuck.", details: "Publishing stays stuck.",
      automationReproduction: "Open preview.\n\tSave.", logs: [], metadata: {},
    });
    expect(mocks.submitReport.mock.calls[0][1]).toBe(mocks.automationAvailable.mock.calls[0][2]);
    expect(retry).toEqual(first);
    expect(edit.automationReproduction).toBe("New steps");
    expect(edit.clientRequestId).not.toBe(first.clientRequestId);
  });

  it("blocks control characters and counts UTF-8 bytes before sharing", async () => {
    mocks.automationAvailable.mockResolvedValue(true);
    await renderDialog();
    for (const invalid of ["one\u0007two", "one\u202etwo", "🙂".repeat(513)]) {
      await setReportText(invalid, stepsField);
      expect(getSteps()?.getAttribute("aria-invalid")).toBe("true");
      await submit();
      expect(mocks.submitReport).not.toHaveBeenCalled();
    }
    await setReportText("🙂".repeat(512), stepsField);
    await submit();
    expect(mocks.submitReport.mock.calls[0][0].automationReproduction).toBe("🙂".repeat(512));
  });

  it("discards late enrollment checks and clears drafts on changing space or account", async () => {
    let finish!: (available: boolean) => void;
    mocks.automationAvailable.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    await renderDialog();
    expect(getSteps()).toBeNull();
    const session = { currentUserId: "user-a", isUserSessionCurrent: () => true };
    await renderDialog([], { ...session, projectId: "project-2" });
    await act(async () => finish(true));
    expect(getSteps()).toBeNull();
    mocks.automationAvailable.mockResolvedValue(true);
    await renderDialog();
    await setReportText("First space", stepsField);
    await renderDialog([], { ...session, projectId: "project-2" });
    expect(getSteps()?.value).toBe("");
    await setReportText("Second space", stepsField);
    await renderDialog([], { ...session, currentUserId: "user-b", projectId: "project-2" });
    expect(getSteps()?.value).toBe("");
    await submit();
    expect(mocks.submitReport.mock.calls[0][0]).not.toHaveProperty("automationReproduction");
  });

  it("stops an opted-in upload if the source space changes during diagnostic capture", async () => {
    let finish!: (metadata: null) => void;
    mocks.automationAvailable.mockResolvedValue(true);
    mocks.collectReleaseMetadata.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await renderDialog();
    await setReportText("First space", stepsField);
    await act(async () => document.querySelector<HTMLInputElement>(
      '[data-testid="bug-report-include-diagnostics"]',
    )?.click());
    await submit();
    await renderDialog([], { currentUserId: "user-a", projectId: "project-2", isUserSessionCurrent: () => true });
    await act(async () => finish(null));
    expect(mocks.submitReport).not.toHaveBeenCalled();
  });

  it("keeps logs and diagnostic metadata off by default", async () => {
    await renderDialog();

    const checkbox = document.querySelector<HTMLInputElement>(
      '[data-testid="bug-report-include-diagnostics"]',
    );
    expect(checkbox?.checked).toBe(false);
    expect(document.querySelector('[data-testid="bug-report-diagnostics-preview"]')).toBeNull();
    expect(document.body.textContent).toContain(
      "signed-in identity and email are attached for ownership and support contact",
    );

    await submit();

    expect(mocks.submitReport).toHaveBeenCalledTimes(1);
    expect(mocks.submitReport.mock.calls[0][0]).toMatchObject({
      logs: [],
      metadata: {},
      projectId: "project-1",
      conversationId: "conversation-1",
      runtimeId: "runtime-1",
    });
    expect(mocks.collectReleaseMetadata).not.toHaveBeenCalled();
  });

  it("previews and includes diagnostics only after explicit opt-in", async () => {
    await renderDialog();
    const checkbox = document.querySelector<HTMLInputElement>(
      '[data-testid="bug-report-include-diagnostics"]',
    );
    await act(async () => checkbox?.click());

    const preview = document.querySelector('[data-testid="bug-report-diagnostics-preview"]');
    expect(preview?.textContent).toContain("1 app log entries");
    expect(preview?.textContent).toContain("http://localhost:3000/studio/demo");
    expect(preview?.textContent).not.toContain("oauth_code");
    expect(preview?.textContent).not.toContain("private-fragment");
    expect(preview?.textContent).toContain(
      "email is used for ownership and contact, but is not duplicated inside optional diagnostics",
    );

    await submit();

    const payload = mocks.submitReport.mock.calls[0][0] as {
      logs: unknown[];
      metadata: Record<string, unknown>;
    };
    expect(payload.logs).toHaveLength(1);
    expect(payload.metadata.location).toBe("http://localhost:3000/studio/demo");
    expect(payload.metadata).not.toHaveProperty("userEmail");
    expect(mocks.collectReleaseMetadata).toHaveBeenCalledTimes(1);
  });

  it("reuses one creation request id for an uncertain retry and changes it with the payload", async () => {
    mocks.submitReport
      .mockRejectedValueOnce(new Error("Connection closed after upload."))
      .mockRejectedValueOnce(new Error("Still uncertain."))
      .mockResolvedValueOnce({
        id: "22222222-2222-4222-8222-222222222222",
        createdAt: "2026-09-05T10:05:00Z",
      });
    await renderDialog();

    await submit();
    await submit();

    expect(mocks.submitReport).toHaveBeenCalledTimes(2);
    expect(mocks.submitReport.mock.calls[0]?.[0].clientRequestId).toBe(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(mocks.submitReport.mock.calls[1]?.[0].clientRequestId).toBe(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(mocks.createRequestId).toHaveBeenCalledTimes(1);

    await setReportText("Publishing now fails with a different error.");
    await submit();

    expect(mocks.submitReport.mock.calls[2]?.[0]).toMatchObject({
      details: "Publishing now fails with a different error.",
      clientRequestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });
    expect(mocks.createRequestId).toHaveBeenCalledTimes(2);
  });

  it("pins opted-in diagnostics and the request id across an uncertain retry", async () => {
    mocks.submitReport
      .mockRejectedValueOnce(new Error("Connection closed after upload."))
      .mockResolvedValueOnce({
        id: "22222222-2222-4222-8222-222222222222",
        createdAt: "2026-09-05T10:05:00Z",
      });
    await renderDialog();
    const checkbox = document.querySelector<HTMLInputElement>(
      '[data-testid="bug-report-include-diagnostics"]',
    );
    await act(async () => checkbox?.click());

    await submit();
    await renderDialog([
      { id: "app-1", severity: "error", message: "app detail", timestamp: 1 },
      { id: "app-2", severity: "warn", message: "new background log", timestamp: 3 },
    ]);
    await submit();

    expect(mocks.submitReport).toHaveBeenCalledTimes(2);
    expect(mocks.submitReport.mock.calls[0]?.[0].clientRequestId).toBe(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(mocks.submitReport.mock.calls[1]?.[0].clientRequestId).toBe(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(mocks.submitReport.mock.calls[1]?.[0].logs).toEqual(
      mocks.submitReport.mock.calls[0]?.[0].logs,
    );
    expect(mocks.submitReport.mock.calls[1]?.[0].logs).not.toContainEqual(
      expect.objectContaining({ id: "app-2" }),
    );
    expect(mocks.createRequestId).toHaveBeenCalledTimes(1);
  });

  it("opens the submitted report directly while the Support list is still loading", async () => {
    function StudioReports() {
      return useStudioBugReportController({
        currentUserId: "user-a",
        activeProjectId: null,
        activeConversationId: null,
        activeConversationLocalId: null,
        activeRuntimeId: null,
        controllerProjectMissing: false,
      }).dialogs;
    }
    const id = "11111111-1111-4111-8111-111111111111";
    mocks.getReport.mockResolvedValue({
      id, message: "Publishing is stuck", status: "open", screenshots: [],
    });
    await act(async () => root.render(<StudioReports />));
    await act(async () => dispatchOpenBugReport({ message: "Publishing is stuck" }));
    await submit();
    expect(mocks.getReport).not.toHaveBeenCalled();
    const action = mocks.showStatus.mock.lastCall?.[3];
    expect(action).toMatchObject({ actionLabel: "View report", actionOnPress: true });
    await act(async () => action.onAction());
    expect(mocks.getReport).toHaveBeenCalledWith(id);
    expect(document.body.textContent).toContain("Loading support reports");
    expect(document.querySelector('[data-testid="support-message-timeline"]')?.textContent)
      .toContain("Publishing is stuck");
  });

  it("ignores a queued View report action after an account switch", async () => {
    let activeUserId = "user-a";
    await renderDialog(undefined, {
      currentUserId: activeUserId,
      isUserSessionCurrent: (expectedUserId) => activeUserId === expectedUserId,
    });
    await submit();
    const action = mocks.showStatus.mock.lastCall?.[3];
    activeUserId = "user-b";
    action.onAction();
    expect(mocks.openReport).not.toHaveBeenCalled();
  });

  it.each([null, { id: "invalid" }])(
    "offers no action for an unconfirmed response (%j) and retries with the same request id",
    async (response) => {
      mocks.submitReport.mockResolvedValueOnce(response);
      await renderDialog();
      await submit();
      expect(mocks.showStatus.mock.lastCall?.[1]).toBe("error");
      expect(mocks.showStatus.mock.lastCall?.[3]?.onAction).toBeUndefined();
      await submit();
      expect(mocks.createRequestId).toHaveBeenCalledTimes(1);
      mocks.showStatus.mock.lastCall?.[3].onAction();
      expect(mocks.openReport).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111");
    },
  );

  it("does not submit an old account draft after the signed-in identity changes", async () => {
    let activeUserId = "user-a";
    let resolveReleaseMetadata: ((value: { version: string }) => void) | undefined;
    mocks.collectReleaseMetadata.mockReturnValue(
      new Promise<{ version: string }>((resolve) => {
        resolveReleaseMetadata = resolve;
      }),
    );
    await renderDialog(undefined, {
      currentUserId: activeUserId,
      isUserSessionCurrent: (expectedUserId) => expectedUserId === activeUserId,
    });
    const checkbox = document.querySelector<HTMLInputElement>(
      '[data-testid="bug-report-include-diagnostics"]',
    );
    await act(async () => checkbox?.click());

    const button = document.querySelector<HTMLButtonElement>('[data-testid="bug-report-submit"]');
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(mocks.collectReleaseMetadata).toHaveBeenCalledTimes(1);

    activeUserId = "user-b";
    await act(async () => {
      resolveReleaseMetadata?.({ version: "1.2.3" });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.submitReport).not.toHaveBeenCalled();
    expect(mocks.showStatus).not.toHaveBeenCalled();
  });

  it("submits and completes normally inside the app's StrictMode boundary", async () => {
    await renderDialog(undefined, {
      currentUserId: "user-a",
      isUserSessionCurrent: (expectedUserId) => expectedUserId === "user-a",
      strictMode: true,
    });
    const checkbox = document.querySelector<HTMLInputElement>(
      '[data-testid="bug-report-include-diagnostics"]',
    );
    await act(async () => checkbox?.click());

    await submit();

    expect(mocks.submitReport).toHaveBeenCalledTimes(1);
    expect(mocks.submitReport.mock.calls[0]?.[0]).toMatchObject({ expectedUserId: "user-a" });
    expect(mocks.showStatus).toHaveBeenCalledWith(
      "Issue report sent. Find it in Support.",
      "success",
      10_000,
      expect.objectContaining({ actionLabel: "View report", onAction: expect.any(Function) }),
    );
  });
});
