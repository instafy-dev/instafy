import { expect, it, vi } from "vitest";
import { watchClaudeCodeLoginsViewer } from "../claudeCodeLoginsViewer";

const onAuthStateChange = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/supabaseClient", () => ({ supabase: { auth: { onAuthStateChange } } }));

it("forgets one person's logins when someone else signs in", () => {
  const forget = vi.fn();
  watchClaudeCodeLoginsViewer(forget);
  watchClaudeCodeLoginsViewer(forget);
  expect(onAuthStateChange).toHaveBeenCalledTimes(1);
  const [report] = onAuthStateChange.mock.calls[0];
  report("INITIAL_SESSION", { user: { id: "person-a" } });
  expect(forget).not.toHaveBeenCalled();
  report("SIGNED_IN", { user: { id: "person-b" } });
  expect(forget).toHaveBeenCalledTimes(1);
});
