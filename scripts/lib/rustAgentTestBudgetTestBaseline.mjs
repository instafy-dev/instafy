import assert from "node:assert/strict";

// The runtime agent's Rust test job outgrew the thirty minutes every Rust child
// had: its suite alone takes 17 to 21 minutes of a 24 to 30 minute job, and
// runs still passing tests were cancelled at the limit. It alone got 45.
export const RUST_AGENT_TEST_BUDGET = [
  "    # Setup, the code-mode host build and a 17 to 21 minute suite take 24 to 30\n",
  "    # minutes; a 30-minute limit cancelled runs whose tests were still passing.\n",
  "    timeout-minutes: 45\n",
].join("");
const previousBudget = "    timeout-minutes: 30\n";

// Test-only inverse for historical whole-workflow hashes. check-rust-ci asserts
// every Rust child's current limit directly.
export function withoutRustAgentTestBudget(file, source) {
  if (file !== "build.yml") return source;
  const marker = "\n  rust-test-agent:\n";
  const parts = source.split(marker);
  assert.equal(parts.length, 2, "exactly one runtime agent Rust test job must remain");
  const job = parts[1].split(/\n  [\w-]+:\n/u)[0];
  assert.deepEqual(job.match(/^    timeout-minutes: .*$/gmu),
    ["    timeout-minutes: 45"], "the runtime agent's Rust tests must retain their reviewed 45-minute budget");
  assert.equal(job.split(RUST_AGENT_TEST_BUDGET).length, 2, "the 45-minute budget keeps its reason");
  return source.replace(marker + job, () => marker + job.replace(RUST_AGENT_TEST_BUDGET, () => previousBudget));
}
