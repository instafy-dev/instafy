// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listReports: vi.fn(),
  getReport: vi.fn(),
  listMessages: vi.fn(),
  acknowledge: vi.fn(),
  postMessage: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
}));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    bugReports: {
      listPage: mocks.listReports,
      get: mocks.getReport,
      listMessagePage: mocks.listMessages,
      acknowledgeActivity: mocks.acknowledge,
      postMessage: mocks.postMessage,
    },
  },
}));
vi.mock("../../../../debug/useAppLogs", () => ({
  useAppLogs: () => ({ logs: [] }),
}));
vi.mock("../BugReportDialog", () => ({
  BugReportDialog: () => null,
}));
vi.mock("../../../../runtime/runtimeMenuShared", () => ({
  writeClipboardText: vi.fn(),
}));
vi.mock("../shakeReportPreference", () => ({
  getStoredShakeReportEnabled: () => false,
  setStoredShakeReportEnabled: vi.fn(),
}));
vi.mock("../useShakeToReport", () => ({
  NATIVE_SHAKE_REPORT_EVENT: "instafy:test-shake",
  useShakeToReport: () => undefined,
}));

import { Status } from "../../../../status/Status";
import { StatusProvider } from "../../../../status/StatusProvider";
import { useStudioBugReportController } from "../useStudioBugReportController";
import { NOTIFICATION_FEED_CHANGED_EVENT } from "../../../../notifications/notificationFeedEvents";

function page(unreadCount: number, unreadResolutionCount: number) {
  return {
    reports: [],
    hasMore: false,
    nextCursor: null,
    unreadCount,
    unreadResolutionCount,
  };
}

function Harness({ userId }: { userId: string | null }) {
  const support = useStudioBugReportController({
    currentUserId: userId,
    activeProjectId: null,
    activeConversationId: null,
    activeConversationLocalId: null,
    activeRuntimeId: null,
    controllerProjectMissing: false,
  });
  return (
    <>
      <output data-testid="support-unread-count">{support.supportUnreadCount}</output>
      <button onClick={() => support.onOpenBugReportInbox()}>Open Support</button>
      {support.dialogs}
    </>
  );
}

async function flushAsyncEffects() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("support resolutions with the real status queue", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    for (const mock of Object.values(mocks)) mock.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    document.body.innerHTML = "";
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("counts resolutions for the signed-in account and queues no toast for them", async () => {
    mocks.listReports
      .mockResolvedValueOnce(page(1, 1))
      .mockResolvedValueOnce(page(2, 2))
      .mockResolvedValue(page(0, 0));

    const render = async (userId: string) => {
      await act(async () => {
        root.render(
          <StatusProvider>
            <Status />
            <Harness userId={userId} />
          </StatusProvider>,
        );
      });
      await flushAsyncEffects();
    };
    const unreadCount = () => document.querySelector('[data-testid="support-unread-count"]')?.textContent;

    await render("user-a");
    expect(unreadCount()).toBe("1");
    expect(document.querySelector('[data-testid="status-toast"]')).toBeNull();

    await act(async () => window.dispatchEvent(new Event(NOTIFICATION_FEED_CHANGED_EVENT)));
    await flushAsyncEffects();
    expect(mocks.listReports).toHaveBeenNthCalledWith(2, 100, null, "user-a");
    expect(unreadCount()).toBe("2");
    expect(document.querySelector('[data-testid="status-toast"]')).toBeNull();

    await render("user-b");
    expect(mocks.listReports).toHaveBeenLastCalledWith(100, null, "user-b");
    expect(unreadCount()).toBe("0");
    expect(document.querySelector('[data-testid="status-toast"]')).toBeNull();
  });

  it("shows a resolution in the open thread without sending or discarding a draft", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const updated = "2026-09-05T11:00:00Z";
    const original = {
      id, message: "Publishing is stuck", status: "in_progress", createdAt: "2026-09-05T10:00:00Z",
      supportLastMessageAt: null, resolvedAt: null, hasUnreadSupportActivity: false,
      hasUnreadResolution: false, screenshots: [], automationProgress: { stage: "awaitingRelease" },
    };
    const resolved = {
      ...original, status: "resolved", resolvedAt: updated, supportLastMessageAt: updated,
      resolutionNotificationId: "notice", hasUnreadResolution: true, hasUnreadSupportActivity: true,
      automationProgress: { stage: "resolved" },
    };
    mocks.listReports.mockResolvedValue({ ...page(0, 0), reports: [original] });
    mocks.getReport.mockResolvedValue(original);
    mocks.listMessages.mockResolvedValue({ messages: [], hasMore: false, nextCursor: null });
    mocks.acknowledge.mockResolvedValue({ hasUnreadResolution: false, hasUnreadSupportActivity: false });
    await act(async () => root.render(<StatusProvider><Harness userId="user-a" /></StatusProvider>));
    await act(async () => container.querySelector("button")!.click());
    const reply = () => document.querySelector<HTMLTextAreaElement>('[data-testid="support-reply"]')!;
    const submit = () => document.querySelector<HTMLButtonElement>('[data-testid="support-reply-submit"]')!;
    const draft = "Does the fix include existing projects?";
    const textarea = reply();
    expect(submit().textContent).toContain("Send message");
    await act(async () => {
      textarea.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, draft);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const refresh = async () => {
      await act(async () => window.dispatchEvent(new Event(NOTIFICATION_FEED_CHANGED_EVENT)));
      await flushAsyncEffects();
    };
    mocks.listReports.mockResolvedValue({ ...page(1, 1), reports: [{ ...resolved, id: "22222222-2222-4222-8222-222222222222" }] });
    await refresh();
    expect(mocks.getReport).toHaveBeenCalledTimes(1);

    mocks.listReports.mockResolvedValue({ ...page(1, 1), reports: [resolved] });
    let finishRefresh!: (value: typeof resolved) => void;
    mocks.getReport.mockReturnValue(new Promise<typeof resolved>(resolve => { finishRefresh = resolve; }));
    mocks.listMessages.mockResolvedValue({
      messages: [{ id: "reply", body: "Fixed in the latest release.", authorType: "support", createdAt: updated }],
      hasMore: false, nextCursor: null,
    });
    await refresh();
    expect(mocks.getReport).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(textarea);
    expect(submit().disabled).toBe(true);
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(mocks.postMessage).not.toHaveBeenCalled();
    await act(async () => finishRefresh(resolved));
    expect(submit().textContent).toContain("Reply and reopen");
    expect(submit().disabled).toBe(false);
    expect(document.body.textContent).toContain("Fixed in the latest release.");
    expect(document.body.textContent).not.toContain("Awaiting release");
    expect(reply().value).toBe(draft);
    expect(document.activeElement).toBe(textarea);
    expect(mocks.acknowledge).toHaveBeenCalledWith(id, updated, expect.objectContaining({
      resolutionNotificationId: "notice", messageIds: ["reply"], expectedUserId: "user-a",
    }));
    await refresh();
    expect(mocks.getReport).toHaveBeenCalledTimes(2);
    expect(mocks.postMessage).not.toHaveBeenCalled();
  });
});
