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

// Restore only exact, job-scoped checkout and preflight edits for the
// historical whole-workflow hashes. The live CI tests also exercise the helper.
function withoutPinnedCheckout(source, key) {
  const marker = `\n  ${key}:\n`;
  const parts = source.split(marker);
  assert.equal(parts.length, 2, `one ${key} job must remain`);
  const job = parts[1].split(/\n  [\w-]+:\n/u)[0];
  const rust = key === "rust-fmt";
  const tool = rust ? "'rustup'" : "'unzip'";
  const tools = tool + ", 'timeout'";
  const exactSource = `          persist-credentials: false
          ref: \${{ github.sha }}
`;
  const original = "          submodules: recursive\n" + (rust ? "" : exactSource);
  const checkout = `          submodules: false
${exactSource}
      - name: Fetch pinned Codex${rust ? " for rustfmt" : ""}
        run: bash scripts/checkout-pinned-codex.sh
`;
  assert.equal(job.split(tools).length, 2, `one timeout preflight in ${key}`);
  assert.equal(job.split(checkout).length, 2, `one exact checkout in ${key}`);
  return source.replace(marker + job, () => marker + job
    .replace(tools, tool)
    .replace(checkout, () => original));
}

function withoutHostedCodexCache(job) {
  // Undo only these literal steps and the two matching key prefixes. Keep
  // whole-workflow checks sensitive to unrelated changes and relaxed guards.
  const steps = [
    `      - name: Identify Codex sources
        if: runner.environment == 'github-hosted'
        id: codex
        env:
          CI_CACHE_RUNNER: \${{ runner.environment }}
        run: node scripts/ci-codex-cache.mjs key

`,
    `      - name: Prepare cached Codex sources
        if: runner.environment == 'github-hosted'
        env:
          CI_CACHE_RUNNER: \${{ runner.environment }}
          CODEX_CACHE_PREFIX: \${{ steps.codex.outputs.prefix }}
          EXACT_HIT: \${{ steps.readCargo.outputs.cache-hit == 'true' || steps.mainCargo.outputs.cache-hit == 'true' }}
        run: node scripts/ci-codex-cache.mjs prepare

`,
    `
      - name: Record compiled Codex sources
        if: runner.environment == 'github-hosted' && github.ref == 'refs/heads/main'
        env:
          CI_CACHE_RUNNER: \${{ runner.environment }}
          CODEX_CACHE_PREFIX: \${{ steps.codex.outputs.prefix }}
          EXACT_HIT: \${{ steps.readCargo.outputs.cache-hit == 'true' || steps.mainCargo.outputs.cache-hit == 'true' }}
        run: node scripts/ci-codex-cache.mjs record
`,
    `        id: readCargo
`,
    `        id: mainCargo
`,
  ];
  for (const step of steps) {
    assert.equal(job.split(step).length, 2, "one exact Codex cache edit required");
    job = job.replace(step, "");
  }
  const prefix = "rust-ci-v3-${{ steps.codex.outputs.prefix }}";
  assert.equal(job.split(prefix).length, 3, "both agent keys must match");
  return job.replaceAll(prefix, "rust-ci-v3-");
}

export function withoutRustAgentTestChanges(file, source) {
  if (file !== "build.yml") return source;
  for (const key of ["rust-fmt", "javascript-contracts", "javascript-frontend", "javascript-cli", "javascript-desktop"]) {
    source = withoutPinnedCheckout(source, key);
  }
  const marker = "\n  rust-test-agent:\n";
  const parts = source.split(marker);
  assert.equal(parts.length, 2, "exactly one runtime agent Rust test job must remain");
  const job = parts[1].split(/\n  [\w-]+:\n/u)[0];
  assert.deepEqual(job.match(/^    timeout-minutes: .*$/gmu),
    ["    timeout-minutes: 45"], "the runtime agent's Rust tests must retain their reviewed 45-minute budget");
  assert.equal(job.split(RUST_AGENT_TEST_BUDGET).length, 2, "the 45-minute budget keeps its reason");
  assert.equal(job.split(checkedFetch).length, 2, "one checked V8 fetch is required");
  return source.replace(marker + job, () => marker + withoutHostedCodexCache(job)
    .replace(RUST_AGENT_TEST_BUDGET, () => previousBudget)
    .replace(checkedFetch, () => previousFetch));
}
