// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth/session", () => ({ currentSession: vi.fn(), refreshSession: vi.fn() }));
const user = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const project = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const chat = (i: number) => `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, "0")}`;
const session = (userId: string) => JSON.stringify({
  user: { id: userId }, access_token: "unused", refresh_token: "unused", expires_at: 4_102_444_800,
});
const primary = "sb-127-auth-token";
const other = `${primary}:account:${chat(100)}`;
const load = () => import("../recentChatVisits");
const key = () => Object.keys(localStorage).find(name => name.startsWith("instafy.recentChats."))!;

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
  vi.stubEnv("VITE_CONTROLLER_URL", "https://controller.example.test");
  localStorage.setItem(primary, session(user));
  localStorage.setItem(other, session(second));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  localStorage.clear();
  sessionStorage.clear();
  delete window.__INSTAFY_CONTROLLER_TOKEN__;
  delete window.__INSTAFY_CONTROLLER_BASE_URL__;
});

describe("retained recent chat pointers", () => {
  it("persists only the latest distinct chat IDs and their visit times across reloads", async () => {
    const { recordRecentChatVisit, MAX_RECENT_CHAT_VISITS } = await load();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    for (let i = 0; i <= MAX_RECENT_CHAT_VISITS; i++) recordRecentChatVisit(user, project, chat(i));
    clock.mockReturnValue(2000);
    recordRecentChatVisit(user, project, chat(2));
    vi.resetModules();
    const rows = (await load()).readRecentChatVisits(user);
    expect(rows).toHaveLength(MAX_RECENT_CHAT_VISITS);
    expect(rows[0]).toEqual({ projectId: project, conversationId: chat(2), visitedAt: 2000 });
    expect(rows[1].conversationId).toBe(chat(MAX_RECENT_CHAT_VISITS));
    expect(rows.some(row => row.conversationId === chat(0))).toBe(false);
    expect(rows.filter(row => row.conversationId === chat(2))).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(key())!)).toEqual(rows);
  });

  it("ignores malformed data, private extra fields, duplicate IDs and invalid timestamps", async () => {
    const { recordRecentChatVisit, readRecentChatVisits } = await load();
    expect(recordRecentChatVisit(user, "bad", chat(0))).toBe(false);
    expect(recordRecentChatVisit(user, project, "bad")).toBe(false);
    recordRecentChatVisit(user, project, chat(0));
    localStorage.setItem(key(), "not json");
    expect(readRecentChatVisits(user)).toEqual([]);
    const row = { projectId: project, conversationId: chat(1), visitedAt: 20 };
    localStorage.setItem(key(), JSON.stringify([
      null, { ...row, visitedAt: 10 }, { ...row, title: "never return" }, { ...row, projectId: ["bad"] },
      { ...row, conversationId: chat(2), visitedAt: Date.now() + 10_000 }, { ...row, visitedAt: "100" },
    ]));
    expect(readRecentChatVisits(user)).toEqual([row]);
  });

  it("reads a retained login only while it is signed in, and only records for the selected login", async () => {
    const visits = await load();
    expect(visits.recordRecentChatVisit(user, project, chat(0))).toBe(true);
    expect(visits.recordRecentChatVisit(second, project, chat(1))).toBe(false);
    expect(visits.readRecentChatVisits(second)).toEqual([]);
    sessionStorage.setItem("instafy.account.127", chat(100));
    expect(visits.recordRecentChatVisit(user, project, chat(2))).toBe(false);
    expect(visits.readRecentChatVisits(user)).toEqual([]);
    vi.resetModules();
    const next = await load();
    expect(next.recordRecentChatVisit(second, project, chat(3))).toBe(true);
    expect(next.readRecentChatVisits(user).map(item => item.conversationId)).toEqual([chat(0)]);
    expect(next.readRecentChatVisits(second).map(item => item.conversationId)).toEqual([chat(3)]);
    localStorage.removeItem(primary);
    expect(next.readRecentChatVisits(user)).toEqual([]);
  });

  it("separates controller and auth installations and blocks injected credentials", async () => {
    (await load()).recordRecentChatVisit(user, project, chat(0));
    vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54322");
    vi.resetModules();
    expect((await load()).readRecentChatVisits(user)).toEqual([]);
    vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
    vi.stubEnv("VITE_CONTROLLER_URL", "https://controller.example.test/other");
    vi.resetModules();
    expect((await load()).readRecentChatVisits(user)).toEqual([]);
    vi.stubEnv("VITE_CONTROLLER_URL", "https://controller.example.test");
    window.__INSTAFY_CONTROLLER_TOKEN__ = "injected";
    vi.resetModules();
    const visits = await load();
    expect(visits.readRecentChatVisits(user)).toEqual([]);
    expect(visits.recordRecentChatVisit(user, project, chat(1))).toBe(false);
  });

  it("signals local visits and other tabs' changes, and unsubscribes", async () => {
    const { recordRecentChatVisit, subscribeRecentChatVisits } = await load();
    const changed = vi.fn();
    const stop = subscribeRecentChatVisits(changed);
    recordRecentChatVisit(user, project, chat(0));
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    expect(changed).toHaveBeenCalledOnce();
    window.dispatchEvent(new StorageEvent("storage", { key: key() }));
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(changed).toHaveBeenCalledTimes(3);
    stop();
    recordRecentChatVisit(user, project, chat(1));
    window.dispatchEvent(new StorageEvent("storage", { key: key() }));
    expect(changed).toHaveBeenCalledTimes(3);
  });
});
