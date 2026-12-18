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

// Exact inverse for historical whole-workflow hashes. check-rust-ci verifies
// the job's budget and runs the current V8 setup with a local stand-in.
const previousFetch = `          eval "$(scripts/fetch-rusty-v8.sh "$(rustc -vV | sed -n 's/^host: //p')" "$RUNNER_TEMP/rusty-v8" | sed 's/^/export /')"
`;
const checkedFetch = `          scripts/fetch-rusty-v8.sh "$(rustc -vV | sed -n 's/^host: //p')" "$RUNNER_TEMP/rusty-v8" >/dev/null
          export RUSTY_V8_ARCHIVE="$RUNNER_TEMP/rusty-v8/rusty_v8_archive"
          export RUSTY_V8_SRC_BINDING_PATH="$RUNNER_TEMP/rusty-v8/src_binding.rs"
`;

// Restore only the two reviewed edits inside rust-fmt for the historical
// whole-workflow hashes. check-rust-ci exercises the real checkout script.
function withoutRustFmtCheckout(source) {
  const marker = "\n  rust-fmt:\n";
  const parts = source.split(marker);
  assert.equal(parts.length, 2, "exactly one formatting job must remain");
  const job = parts[1].split(/\n  [\w-]+:\n/u)[0];
  const tools = "'rustup', 'timeout'";
  const checkout = `          ref: \${{ github.sha }}
          persist-credentials: false
          fetch-depth: 1
          submodules: false

      - name: Fetch pinned Codex for rustfmt
        run: bash scripts/checkout-rustfmt-codex.sh
`;
  assert.equal(job.split(tools).length, 2, "one timeout preflight");
  assert.equal(job.split(checkout).length, 2, "one exact rustfmt checkout");
  return source.replace(marker + job, () => marker + job
    .replace(tools, "'rustup'")
    .replace(checkout, "          fetch-depth: 1\n          submodules: recursive\n"));
}

export function withoutRustAgentTestChanges(file, source) {
  if (file !== "build.yml") return source;
  source = withoutRustFmtCheckout(source);
  const marker = "\n  rust-test-agent:\n";
  const parts = source.split(marker);
  assert.equal(parts.length, 2, "exactly one runtime agent Rust test job must remain");
  const job = parts[1].split(/\n  [\w-]+:\n/u)[0];
  assert.deepEqual(job.match(/^    timeout-minutes: .*$/gmu),
    ["    timeout-minutes: 45"], "the runtime agent's Rust tests must retain their reviewed 45-minute budget");
  assert.equal(job.split(RUST_AGENT_TEST_BUDGET).length, 2, "the 45-minute budget keeps its reason");
  assert.equal(job.split(checkedFetch).length, 2, "one checked V8 fetch is required");
  return source.replace(marker + job, () => marker + job
    .replace(RUST_AGENT_TEST_BUDGET, () => previousBudget)
    .replace(checkedFetch, () => previousFetch));
}
