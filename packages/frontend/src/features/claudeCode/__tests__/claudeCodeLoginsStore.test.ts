import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claudeCodeLoginLimitResetsAt,
  claudeCodeLoginsSnapshot,
  claudeCodeTurnLimitResetsAt,
  setClaudeCodeLogins,
  setClaudeCodeLoginsLoaderForTests,
  subscribeClaudeCodeLogins,
  type ClaudeCodeLogin,
} from "../claudeCodeLoginsStore";

// docs/Local-Engine-Turns.md 11.20: the controller holds a login at its Claude
// plan's limit on every computer, until the reset it lists with the login.

const WORK = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
const PERSONAL = "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02";
const DELETED = "3c9d1e58-2a7b-4f60-8c1d-9e2f3a4b5c03";
const NOW = Date.UTC(2026, 11, 19, 12, 0);

function login(id: string, limitResetsAt?: number): ClaudeCodeLogin {
  return {
    id,
    label: id === WORK ? "Work" : "Personal",
    createdAt: "2026-11-01T09:00:00Z",
    ...(limitResetsAt === undefined ? {} : { limitResetsAt: new Date(limitResetsAt).toISOString() }),
  };
}

const HOUR = 60 * 60_000;

describe("until when the controller holds the viewer's Claude Code logins", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    setClaudeCodeLoginsLoaderForTests(async () => ({ success: false, error: "", code: null }));
  });

  afterEach(() => {
    setClaudeCodeLoginsLoaderForTests(null);
    vi.useRealTimers();
  });

  it("reads a login's own reset, only while it is ahead", () => {
    const list = [login(WORK, NOW + 2 * HOUR), login(PERSONAL)];
    expect(claudeCodeLoginLimitResetsAt(list, WORK)).toBe(NOW + 2 * HOUR);
    expect(claudeCodeLoginLimitResetsAt(list, PERSONAL)).toBeNull();
    expect(claudeCodeLoginLimitResetsAt(list, WORK, NOW + 2 * HOUR)).toBeNull();
    // A login that isn't theirs, or a list that has not loaded, says nothing.
    expect(claudeCodeLoginLimitResetsAt(list, DELETED)).toBeNull();
    expect(claudeCodeLoginLimitResetsAt(null, WORK)).toBeNull();
    expect(claudeCodeLoginLimitResetsAt([{ id: WORK, limitResetsAt: "soon" }], WORK)).toBeNull();
  });

  it("holds a turn by the login its stamp names, and one that names none only once every login is held", () => {
    const one = [login(WORK, NOW + 2 * HOUR), login(PERSONAL)];
    expect(claudeCodeTurnLimitResetsAt(one, WORK)).toBe(NOW + 2 * HOUR);
    expect(claudeCodeTurnLimitResetsAt(one, PERSONAL)).toBeNull();
    // Such a turn takes whichever of their logins has room: here Personal. So
    // does one whose login was deleted since.
    for (const unnamed of [null, DELETED]) {
      expect(claudeCodeTurnLimitResetsAt(one, unnamed)).toBeNull();
      const both = [login(WORK, NOW + 2 * HOUR), login(PERSONAL, NOW + HOUR)];
      expect(claudeCodeTurnLimitResetsAt(both, unnamed)).toBe(NOW + HOUR);
      expect(claudeCodeTurnLimitResetsAt([], unnamed)).toBeNull();
      expect(claudeCodeTurnLimitResetsAt(null, unnamed)).toBeNull();
    }
  });

  // What shows a limit reads the list again when it changes: at a reset
  // nothing else would tell a chat that its turn now waits for a computer.
  it("gives a new list at each reset, and none before", () => {
    const changes = vi.fn();
    const stop = subscribeClaudeCodeLogins(changes);
    setClaudeCodeLogins([login(WORK, NOW + HOUR), login(PERSONAL, NOW + 3 * HOUR)]);
    changes.mockClear();
    const listed = claudeCodeLoginsSnapshot();
    vi.advanceTimersByTime(HOUR - 1);
    expect(claudeCodeLoginsSnapshot()).toBe(listed);
    expect(changes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(claudeCodeLoginsSnapshot()).not.toBe(listed);
    expect(claudeCodeLoginsSnapshot()).toEqual(listed);
    vi.advanceTimersByTime(2 * HOUR);
    expect(changes).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("waits for no reset of a list that was replaced, and never spins on one too far ahead for a timer", () => {
    const changes = vi.fn();
    const stop = subscribeClaudeCodeLogins(changes);
    setClaudeCodeLogins([login(WORK, NOW + HOUR)]);
    setClaudeCodeLogins([login(WORK)]);
    expect(vi.getTimerCount()).toBe(0);
    setClaudeCodeLogins([login(WORK, NOW + 60 * 24 * HOUR)]);
    changes.mockClear();
    vi.advanceTimersByTime(HOUR);
    expect(changes).not.toHaveBeenCalled();
    stop();
  });
});
