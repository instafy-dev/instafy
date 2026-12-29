import { withoutManualCiRouting } from "./lib/manualCiRoutingTestBaseline.mjs";
import { withoutAddedBuildContractTests } from "./lib/buildContractTestsBaseline.mjs";
import { assertMainOnlySave, assertNoPullRequestCacheSave, withoutMainOnlyCaches } from "./lib/mainOnlyCacheTestBaseline.mjs";
import { withoutMergeQueue } from "./lib/mergeQueueTestBaseline.mjs";
import { withoutRustAgentTestChanges } from "./lib/rustAgentTestBudgetTestBaseline.mjs";
import { withoutCargoCacheCompilerKey } from "./lib/cargoCacheCompilerKeyTestBaseline.mjs";
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const source = withoutManualCiRouting('build.yml', withoutAddedBuildContractTests(withoutMergeQueue('build.yml', fs.readFileSync(path.join(root, '.github/workflows/build.yml'), 'utf8'))));
const aggregateIf = "    if: ${{ always() && !(github.repository == 'instafy-dev/instafy' && github.event_name == 'push' && github.ref == 'refs/heads/main' && github.ref_protected == true && cancelled()) }}";
const agentLinkerDefault = `          if [[ '\${{ runner.environment == 'self-hosted' && runner.os == 'Linux' }}' == true && "\${RUSTFLAGS+x}" != x ]]; then
            export RUSTFLAGS='-C link-arg=-fuse-ld=lld'
          fi
`;
// The dead-code gate: one job-level line in every Rust lane but runtime-agent's,
// clippy with only the same two lints denied in runtime-agent's check lane, the
// comment above the Rust aggregate that explains it, and --all-targets in every
// check lane.
const deadCodeFlags = '      RUSTFLAGS: "-D dead_code -D unused_imports"\n';
const agentDeadCodeGate = 'cargo clippy --locked --all-targets --manifest-path packages/runtime-agent/Cargo.toml -- -A clippy::all -D dead_code -D unused_imports';
const deadCodeComment = `  # Dead code and unused imports fail every Rust crate's CI. rustc counts every
  # item a library exports as used, so the gate catches dead private and
  # pub(crate) items but not an unused pub item a pub path exports, such as a
  # pub fn in one of the pub modules runtime-agent's lib.rs declares; finding
  # those still takes an audit. The check lanes check all targets: \`--tests\`
  # alone builds binaries only as tests, where code that only tests call looks
  # used. Every lane but runtime-agent's denies them through RUSTFLAGS.
  # runtime-agent's check lane runs clippy with only those two lints denied
  # instead: Cargo passes RUSTFLAGS to path dependencies uncapped, which would
  # lint its Codex crates, while clippy lints only runtime-agent itself; and
  # its test lane links with lld only while RUSTFLAGS is unset.
`;
// The cargo cache key follows the compiler: the comment that says why, the
// lines every child's setup step adds to fingerprint the rustc it installed,
// and the end of both cache keys, which reads that step's output.
const cacheKeyComment = `  # Every Rust child's cargo cache key ends with a fingerprint of the compiler
  # its "Set up stable Rust" step installed. rustup installs the newest stable,
  # and Cargo rebuilds in full a target directory another rustc built. Keyed by
  # the lockfiles alone, the stale entry still matched exactly, so main never
  # saved a fresh one.
  #
`;
const rustcFingerprint = `          rustc_version="$(rustc -vV)"
          fingerprint="$(sha256sum <<<"$rustc_version" | cut -c1-16)"
          [[ "$fingerprint" =~ ^[0-9a-f]{16}$ ]] || exit 1
          echo "fingerprint=$fingerprint" >> "$GITHUB_OUTPUT"
`;
const rustcKeySuffix = '-${{ steps.rustc.outputs.fingerprint }}';
const checks = [
  ['controller', 'runtime controller', 'runtime-controller'],
  ['agent', 'runtime agent', 'runtime-agent'],
  ['git', 'git service', 'git-service'],
  ['provider', 'runtime provider', 'runtime-provider-service'],
  ['tunnel', 'tunnel broker', 'tunnel-broker'],
].map(([suffix, name, pkg]) => ({ key: `rust-check-${suffix}`, label: `public-rust-check-${suffix}`, name: `Rust check ${name}`, pkg }));
const suites = [
  ['contracts', 'runtime contracts', 'runtime-contracts'],
  ['agent', 'runtime agent', 'runtime-agent'],
  ['proxy', 'OpenAI proxy', 'openai-proxy-server'],
  ['origin', 'origin server', 'origin-http-server'],
  ['git', 'git service', 'git-service'],
  // The broker's suite is plain Cargo: no workspace Node install or hosted disk cleanup.
  ['broker', 'tunnel broker', 'tunnel-broker', false],
].map(([suffix, name, pkg, node = true]) => ({ key: `rust-test-${suffix}`, label: `public-rust-test-${suffix}`, name: `Rust test ${name}`, pkg, node }));
const aggregates = [
  { key: 'rust', label: 'public-rust-check-aggregate', name: 'Rust packages', children: checks },
  { key: 'rust-tests', label: 'public-rust-test-aggregate', name: 'Rust tests', children: suites },
];
const children = [...checks, ...suites], jobs = [...aggregates, ...children];
// Each Rust child's job limit. The runtime agent's suite outgrew thirty minutes.
const childMinutes = {
  'rust-check-controller': 30, 'rust-check-agent': 30, 'rust-check-git': 30, 'rust-check-provider': 30, 'rust-check-tunnel': 30,
  'rust-test-contracts': 30, 'rust-test-agent': 45, 'rust-test-proxy': 30, 'rust-test-origin': 30, 'rust-test-git': 30, 'rust-test-broker': 30,
};
// Exactly one job-level limit, the child's own; step limits are indented further.
function assertChildMinutes(item, text = job(item.key)) {
  assert.deepEqual(text.match(/^    timeout-minutes: .*$/gmu), [`    timeout-minutes: ${childMinutes[item.key]}`], item.key);
}
function job(key, text = source) {
  const start = text.indexOf(`\n  ${key}:\n`);
  assert.ok(start >= 0, `missing Rust job ${key}`);
  return text.slice(start + 1).split(/\n  [\w-]+:\n/u)[0];
}
function step(key, name, workflow = source) {
  const text = job(key, workflow), marker = `      - name: ${name}\n`, start = text.indexOf(marker);
  assert.ok(start >= 0, `missing ${key}/${name}`);
  const end = text.indexOf('\n      - name: ', start + marker.length);
  return text.slice(start, end < 0 ? text.length : end);
}
// The lines of a step's `run: |` block, indentation kept.
function runBlock(text) {
  const block = text.split('        run: |\n')[1]?.match(/^(?:          .*\n)+/u)?.[0];
  assert.ok(block); return block;
}
function program(key, name) {
  const match = step(key, name).match(/          node <<'NODE'\n([\s\S]*?)          NODE/u);
  assert.ok(match); return match[1].replace(/^          /gmu, '');
}
function context(event) {
  return { repository: 'instafy-dev/instafy', repository_id: '1309636737', run_id: '1001', run_attempt: '1',
    event_name: event, ref: event === 'pull_request' ? 'refs/pull/2/merge' : 'refs/heads/main', ref_protected: event !== 'pull_request',
    event: { repository: { private: true }, ...(event === 'pull_request' ? { pull_request: {
      base: { ref: 'main', repo: { full_name: 'instafy-dev/instafy' } },
      head: { repo: { full_name: 'instafy-dev/instafy', fork: false } },
    } } : {}) } };
}
function route(key, github, enabled = '') {
  const expression = job(key).match(/^    runs-on: >-\n((?:      .*\n)+)/mu)?.[1].trim().replace(/^\$\{\{\s*|\s*\}\}$/gu, '');
  assert.ok(expression);
  assert.doesNotMatch(expression, /matrix\.|inputs\.|github\.job|CI_EXPANDED_SELF_HOSTED|CI_JAVASCRIPT_SELF_HOSTED/u);
  // GitHub expression string equality is case-insensitive; this evaluates the
  // literal workflow expression, not a separately maintained routing model.
  const evaluated = expression.replace(/([a-zA-Z][\w.]*) == ('[^']*'|true|false|[a-zA-Z][\w.]*)/gu, 'equal($1, $2)');
  const selected = vm.runInNewContext(evaluated, {
    github, vars: { CI_RUST_SELF_HOSTED: enabled, CI_EXPANDED_SELF_HOSTED: 'true', CI_JAVASCRIPT_SELF_HOSTED: 'true', CI_BOOTSTRAP_SELF_HOSTED: 'true', CI_RUNNER_MODE: 'self-hosted' },
    equal: (a, b) => typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b,
    fromJSON: JSON.parse,
    format: (text, ...values) => text.replace(/\{\{|\}\}|\{(\d+)\}/gu,
      (match, index) => match === '{{' ? '{' : match === '}}' ? '}' : String(values[index])),
  }, { timeout: 1000 });
  return JSON.parse(JSON.stringify(selected));
}

test('both existing Rust contexts are strict five-minute aggregates over every fixed child', () => {
  for (const item of aggregates) {
    const text = job(item.key);
    assert.match(text, new RegExp(`^    name: ${item.name}$`, 'mu'));
    const needs = text.match(/    needs:\n((?:      - .+\n)+)/u)?.[1].trim().split('\n').map(line => line.trim().slice(2));
    assert.deepEqual(needs, item.children.map(child => child.key));
    assert.ok(text.includes(aggregateIf + '\n'));
    assert.match(text, /^    timeout-minutes: 5$/mu);
    assert.match(text, /^    permissions: \{\}$/mu);
    assert.match(text, /RUST_RESULTS: \$\{\{ toJSON\(needs\) \}\}/u);
    assert.doesNotMatch(text, /uses:|checkout|continue-on-error|secrets\.|environment:|fetch\(/u);
  }
});

test('the actual inline aggregates reject every failed, cancelled, skipped, missing and unknown child', () => {
  for (const item of aggregates) {
    const source = program(item.key, 'Require every Rust lane to succeed');
    const success = Object.fromEntries(item.children.map(child => [child.key, { result: 'success', outputs: {} }]));
    const check = value => vm.runInNewContext(source, {
      require: name => { assert.equal(name, 'node:assert/strict'); return assert; },
      process: { env: { RUST_RESULTS: JSON.stringify(value) } }, console: { log() {} },
    }, { timeout: 1000 });
    assert.doesNotThrow(() => check(success));
    for (const child of item.children) {
      for (const result of ['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', '', 'Success', null]) {
        assert.throws(() => check({ ...success, [child.key]: { result } }), `${child.key}/${result}`);
      }
      const missing = { ...success }; delete missing[child.key]; assert.throws(() => check(missing));
      assert.throws(() => check({ ...success, [child.key]: {} }));
      assert.throws(() => check({ ...success, [child.key]: null }));
    }
    for (const malformed of [{}, [], null, { ...success, unexpected: { result: 'success' } }]) assert.throws(() => check(malformed));
  }
});

test('all thirteen selectors are independently default-off and preserve the Ubuntu hosted fallback', () => {
  assert.equal((source.match(/vars\.CI_RUST_SELF_HOSTED/g) ?? []).length, 13);
  const labels = new Set();
  for (const item of jobs) for (const event of ['pull_request', 'push']) {
    const github = context(event), trust = event === 'pull_request' ? 'pr' : 'main';
    for (const toggle of ['', 'false', '0', 'self-hosted', 'unknown', ' true', 'true\n']) assert.equal(route(item.key, github, toggle), 'ubuntu-latest');
    for (const toggle of ['true', 'TRUE']) assert.deepEqual(route(item.key, github, toggle), {
      group: `org/instafy-ci-${trust}`,
      labels: ['self-hosted', 'Linux', 'ARM64', `instafy-ci-bootstrap-1309636737-1001-1-${item.label}`, `instafy-ci-trust-${trust}`],
    });
    labels.add(route(item.key, github, 'true').labels[3]);
    for (const field of ['repository_id', 'run_id', 'run_attempt']) {
      assert.notEqual(route(item.key, { ...github, [field]: '2002' }, 'true').labels[3], route(item.key, github, 'true').labels[3]);
    }
  }
  assert.equal(labels.size, 13);
});

test('public visibility, forks, unrelated repositories and unsupported events cannot select a self-hosted Rust job', () => {
  for (const item of jobs) {
    for (const event of ['workflow_dispatch', 'pull_request_target', 'merge_group', 'schedule', 'workflow_run', 'release']) {
      assert.equal(route(item.key, context(event), 'true'), 'ubuntu-latest');
    }
    for (const event of ['push', 'pull_request']) for (const mutate of [
      g => { g.repository = 'someone/instafy'; }, g => { g.event.repository.private = false; },
      ...(event === 'pull_request' ? [g => { g.event.pull_request.base.ref = 'topic'; },
        g => { g.event.pull_request.head.repo.fork = true; }, g => { g.event.pull_request.head.repo.full_name = 'someone/instafy'; },
        g => { g.event.pull_request.base.repo.full_name = 'someone/instafy'; }] : [g => { g.ref = 'refs/heads/topic'; }, g => { g.ref_protected = false; }]),
    ]) { const github = context(event); mutate(github); assert.equal(route(item.key, github, 'true'), 'ubuntu-latest'); }
  }
});

test('eleven bounded children independently check out exact source and retain native stable Rust', () => {
  assert.deepEqual(Object.keys(childMinutes).sort(), children.map(item => item.key).sort());
  for (const item of children) {
    const text = job(item.key);
    assert.match(text, new RegExp(`^    name: ${item.name}$`, 'mu'));
    assertChildMinutes(item, text);
    assert.doesNotMatch(text, /^    (?:if|needs|strategy|environment|defaults):|continue-on-error|secrets\./mu);
    assert.match(text, /actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803/u);
    assert.match(text, /submodules: recursive/u);
    assert.match(text, /persist-credentials: false/u);
    assert.match(text, /ref: \$\{\{ github\.sha \}\}/u);
    assert.match(text, /CARGO_PROFILE_DEV_DEBUG: "0"/u);
    assert.match(text, /CARGO_TARGET_DIR: \$\{\{ github\.workspace \}\}\/\.cargo-target/u);
    const setup = step(item.key, 'Set up stable Rust');
    assert.match(setup, /run: \|\n          rustup toolchain install stable --profile minimal\n          rustup default stable\n/u);
    assert.doesNotMatch(setup, /if:|working-directory:|continue-on-error|--target/u);
    assert.match(text, /run: node --test scripts\/check-rust-ci\.test\.mjs/u);
    assert.ok(text.indexOf('Qualify isolated Rust CI runner') < text.indexOf('Checkout repository'));
    assert.ok(fs.existsSync(path.join(root, 'packages', item.pkg, 'Cargo.toml')));
    assert.ok(fs.existsSync(path.join(root, 'packages', item.pkg, 'Cargo.lock')));
  }
});

test("every Rust lane denies dead code and unused imports, runtime-agent's through clippy in its check lane, and every check covers all targets", () => {
  assert.equal(source.split(`\n${deadCodeComment}  rust:\n`).length, 2);
  for (const item of children) {
    const text = job(item.key);
    const env = text.match(/^    env:\n((?:      .*\n)+)/mu)?.[1];
    assert.ok(env, `${item.key} env`);
    if (item.pkg === 'runtime-agent') {
      // Never a job-level RUSTFLAGS here: Cargo passes it uncapped to the Codex
      // path crates, and the test step links with lld only while it is unset.
      assert.doesNotMatch(env, /RUSTFLAGS/u, item.key);
      continue;
    }
    // A job-level variable reaches every Cargo command of the lane, and nothing
    // else in the lane may set or clear it.
    assert.ok(env.endsWith(deadCodeFlags), item.key);
    assert.equal(text.split('RUSTFLAGS').length, 2, item.key);
  }
  assert.ok(!job('rust-check-agent').includes('RUSTFLAGS'));
  for (const item of checks) {
    const run = step(item.key, 'Check public Rust package').split('        run: |\n')[1];
    assert.equal(run.split('\n')[0].trim(), item.pkg === 'runtime-agent'
      ? agentDeadCodeGate : `cargo check --locked --all-targets --manifest-path packages/${item.pkg}/Cargo.toml`);
  }
  assert.equal(source.split(' --all-targets ').length - 1, 5);
  // Clippy runs in runtime-agent's check lane alone, which adds the component
  // the minimal profile leaves out. Cargo runs clippy-driver only for
  // runtime-agent's own targets, so the -D flags reach no path dependency.
  // The component stays the setup step's last line, after the compiler fingerprint.
  for (const item of children) {
    const agentCheck = item.name === 'Rust check runtime agent';
    assert.equal(step(item.key, 'Set up stable Rust').endsWith(`${rustcFingerprint}          rustup component add clippy\n`), agentCheck, item.key);
    assert.equal(job(item.key).split('clippy').length - 1, agentCheck ? 3 : 0, item.key);
  }
  assert.equal(source.split('cargo clippy').length, 2);
});

test("only self-hosted Rust children install the fixed missing native packages within each child's own job limit", () => {
  assert.equal((source.match(/      - name: Install scoped Rust native prerequisites/g) ?? []).length,11);
  const commands=[];
  for(const item of children){
    const text=job(item.key),install=step(item.key,'Install scoped Rust native prerequisites');
    assert.match(install,/^        if: runner\.environment == 'self-hosted'$/mu);
    assert.match(install,/^        timeout-minutes: 5$/mu);assertChildMinutes(item,text);
    assert.match(install,/^        shell: bash$/mu);assert.match(install,/set -euo pipefail/u);
    assert.match(install,/sudo -n apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update/u);
    assert.match(install,/sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install --yes --no-install-recommends clang lld cmake libcap-dev protobuf-compiler/u);
    assert.equal((install.match(/DPkg::Lock::Timeout=120/g) ?? []).length,1);
    assert.doesNotMatch(install,/kill|systemctl|rm .*lock|DPkg::Lock::Timeout=-1/u);
    assert.match(install,/for package in clang lld cmake libcap-dev protobuf-compiler; do/u);
    assert.match(install,/dpkg-query --show --showformat='\$\{Status\}'/u);assert.match(install,/pkg-config --exists libcap/u);
    for(const tool of ['clang','ld.lld','cmake','protoc'])assert(install.includes(`          ${tool} --version\n`));
    assert.doesNotMatch(install,/continue-on-error|\|\| true|AllowUnauthenticated|Verify-Peer|Verify-Host|apt-key|add-apt-repository|curl|https?:\/\//u);
    assert(text.indexOf('Install scoped Rust native prerequisites')<text.indexOf('Set up stable Rust'));
    commands.push(install);
  }
  assert.equal(new Set(commands).size,1);
  for(const item of aggregates)assert.doesNotMatch(job(item.key),/apt-get|Install scoped Rust native prerequisites/u);
});

test('all seven check and thirty-one test commands, their scheduling and working directories are hash-bound', () => {
  // Exact normalized command order + working-directory from build.yml at f20002b,
  // plus the reviewed runtime-agent proxy_retry_budget, provider_mcp and read-reference selectors,
  // the proxy_retry_budget runs for the own-AI default and gpt-5.5, and the runtime
  // provider core and service unit tests in the provider check, plus the inert
  // native_compaction selector for the real proxy's ChatGPT and API-key paths and
  // the inert native_images, granted_turns, native_subagents, browser_hand_back, stopped_turn, thread_mode, evidence_retry, reply_draft_stream, page_cards and codex_never_starts_claude selectors,
  // the inert pages_of_their_own_chats, saved_change_reload, turn_wrap_up, client_timezone and proxy_stream selectors,
  // the inert codex_embedded_ and isolated_tool_workers selectors,
  // the hermetic local-engine turn targets (claude_code_lane, claude_code_supervision and the live suite's own checks in claude_code_live) and
  // the inert run_instructions target,
  // plus the complete tunnel-broker suite in its own lane,
  // and --all-targets instead of --tests in every check lane, runtime-agent's as its clippy dead-code gate.
  // Retry models and integration filters run in sequence alongside the local
  // targets. Hash both groups and the join as well as every literal command.
  for (const [list, stepName, hash, expectedCount] of [
    [checks, 'Check public Rust package', 'ef9a05105379dd87a058da083f0986e022fd73766a1b7b252c2db687c4d05ace', 7],
    [suites, 'Run database-free Rust test suite', '3a92c9145077f7828e742daa2bb93fecb57fc71c0697a43b7fe3c5d8565494ad', 31],
  ]) {
    const inventory = list.flatMap(item => {
      const part = step(item.key, stepName);
      assert.doesNotMatch(part, /^        (?:if|continue-on-error|timeout-minutes|env|shell):/mu);
      assert.match(part, /        run: \|\n/u);
      const afterRun = part.replace(agentLinkerDefault, '').split('        run: |\n')[1];
      const block = afterRun.match(/^(?:          .*(?:\n|$))+/u)?.[0];
      assert.ok(block);
      // A following job's top-level comment is not part of this YAML block.
      // Reject other trailing text instead of filtering away an added command.
      assert.ok(afterRun.slice(block.length).split('\n').every(line => !line.trim() || /^  #/u.test(line)));
      const run = block.trimEnd().split('\n').map(line => line.slice(10));
      const workingDirectory = part.match(/^        working-directory: (.*)$/mu)?.[1] ?? null;
      return run.map(command => ({ run: command, workingDirectory }));
    });
    assert.equal(inventory.filter(({ run }) => /(?:^| )cargo (?:check|clippy|test) /u.test(run)).length, expectedCount);
    assert.equal(createHash('sha256').update(JSON.stringify(inventory)).digest('hex'), hash);
  }
  assert.equal(children.reduce((sum, item) => sum + (job(item.key).match(/^ +cargo (?:check|clippy|test) /gmu) ?? []).length, 0), 36);
  // The whole tunnel-broker workspace (broker and its types crate), locked like its check lane.
  assert.match(step('rust-test-broker', 'Run database-free Rust test suite'),
    /run: \|\n          cargo test --locked --manifest-path packages\/tunnel-broker\/Cargo.toml\n/u);
  const agent = step('rust-test-agent', 'Run database-free Rust test suite');
  assert.match(agent, /--no-run\n          \(\n            set -e\n            cargo test .* --test proxy_retry_budget -- --test-threads=1\n/u);
  assert.match(agent, /cargo test .* --lib --test controller_client --test provider_mcp -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration codex_read_reference_ -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration native_compaction:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration native_images:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration granted_turns:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration native_subagents:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration browser_hand_back:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration stopped_turn:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration thread_mode:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration evidence_retry:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration reply_draft_stream:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration page_cards:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration codex_never_starts_claude:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration pages_of_their_own_chats:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration saved_change_reload:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration turn_wrap_up:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration client_timezone:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration proxy_stream:: -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration codex_embedded_ -- --test-threads=1\n/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test proxy_integration isolated_tool_workers:: -- --test-threads=1\n/u);
  // The local-engine turn targets run without a Claude login: the live suite's checks of a real
  // claude stay ignored, and run only by hand.
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test claude_code_lane --test claude_code_supervision --test claude_code_live -- --test-threads=1\n/u);
  assert.doesNotMatch(agent, /--ignored|--include-ignored|INSTAFY_CLAUDE_CODE_LIVE/u);
  assert.match(agent, /cargo test --manifest-path packages\/runtime-agent\/Cargo.toml --test run_instructions\n/u);
});

// What tests/proxy_integration.rs declares that no filter of the runtime-agent
// test step selects, each with the reason. Everything else there must match a
// filter, so a new module or top-level test runs in CI or is named here.
const proxyIntegrationNotRunInCi = {
  code_mode_host_support: 'shared with proxy_retry_budget, whose whole run in CI covers its one test',
  fixture_git: 'plain git for the fixtures, shared with proxy_retry_budget and run_instructions: it holds no test',
  codex_proxy_live_creates_file: 'a live probe: it needs RUN_LIVE_PROXY_TEST=1 and the Codex login of the machine',
  codex_proxy_live_browser_prompt_simulation: 'a live probe: it needs RUN_LIVE_BROWSER_SIM_TEST=1 and the Codex login of the machine',
  codex_proxy_live_browser_prompt_direct_codex_client_probe: 'a live probe: it needs RUN_LIVE_BROWSER_DIRECT_PROBE_TEST=1 and the Codex login of the machine',
  codex_proxy_direct_custom_mcp_server_probe: 'a live probe: it needs RUN_CUSTOM_MCP_DIRECT_PROBE_TEST=1 and the Codex login of the machine',
  codex_proxy_direct_personal_browser_mcp_probe: 'a live probe: it needs RUN_PERSONAL_BROWSER_MCP_DIRECT_PROBE_TEST=1 and the Codex login of the machine',
};

test('every proxy_integration module and top-level test runs under a CI filter or is named with why it does not', () => {
  const lines = step('rust-test-agent', 'Run database-free Rust test suite').split('\n')
    .filter(line => !line.trim().startsWith('#'));
  // A cargo test that does not name its targets, or names them by pattern, also
  // runs proxy_integration unfiltered, live probes included.
  for (const line of lines.filter(line => line.includes('cargo test'))) {
    const args = line.split(' -- ')[0].trim().split(/\s+/u);
    if (args.includes('--no-run')) continue;
    const message = `${line.trim()}: name each target with --lib or --test <name>`;
    assert.ok(args.includes('--lib') || args.includes('--test'), message);
    args.forEach((arg, index) => {
      assert.doesNotMatch(arg, /^--(?:tests|all-targets|test=)/u, message);
      if (arg === '--test') assert.match(args[index + 1] ?? '', /^\w+$/u, message);
    });
  }
  // Every line that names proxy_integration, whatever its environment prefix or
  // argument order, runs that target alone with one filter: an unfiltered run
  // would also start the live probes.
  const runs = lines.filter(line => line.includes('proxy_integration'));
  const form = /^            cargo test --manifest-path packages\/runtime-agent\/Cargo\.toml --test proxy_integration (\S+) -- --test-threads=1$/u;
  for (const line of runs) {
    assert.match(line, form, `${line.trim()}: run proxy_integration alone, with one filter, in the form the other lines use`);
  }
  const filters = runs.map(line => line.match(form)[1]);
  assert.ok(filters.length > 0);
  assert.equal(new Set(filters).size, filters.length);
  const integration = fs.readFileSync(path.join(root, 'packages/runtime-agent/tests/proxy_integration.rs'), 'utf8');
  const modules = [...integration.matchAll(/^mod (\w+);$/gmu)].map(match => match[1]);
  const tests = [...integration.matchAll(/^#\[(?:tokio::)?test\b[^\n]*\n(?:#\[[^\n]*\n)*(?:async )?fn (\w+)/gmu)]
    .map(match => match[1]);
  // Every module declaration and test attribute at the top level is one of those.
  assert.equal(modules.length, (integration.match(/^(?:pub(?:\([^)\n]*\))? )?mod \w+/gmu) ?? []).length);
  assert.equal(tests.length, (integration.match(/^#\[(?:tokio::)?test\b/gmu) ?? []).length);
  // libtest runs the tests whose name contains the filter: `module::test` for a
  // module's tests, its own name for a top-level test.
  const names = [...modules.map(name => `${name}::`), ...tests];
  for (const name of names) {
    const key = name.replace(/::$/u, '');
    const selected = filters.some(filter => name.includes(filter));
    const named = Object.hasOwn(proxyIntegrationNotRunInCi, key);
    assert.ok(selected || named,
      `${key}: give it a filter line in the runtime-agent test step, or name it in proxyIntegrationNotRunInCi with why`);
    assert.ok(!(selected && named), `${key} is named in proxyIntegrationNotRunInCi, but a filter runs it: drop one`);
  }
  for (const [key, reason] of Object.entries(proxyIntegrationNotRunInCi)) {
    assert.ok(modules.includes(key) || tests.includes(key), `${key} is no longer in tests/proxy_integration.rs`);
    assert.match(reason, /^\S[^\n]{9,}$/u, key);
  }
  // A filter that selects nothing passes without running a test. Each one names a
  // module (`module::`) or is part of a top-level test's name: a `module::test`
  // filter would run part of a module that still counts as unselected above.
  for (const filter of filters) {
    assert.ok(names.some(name => name.includes(filter)), `${filter} selects no module (module::) or top-level test`);
  }
});

test('only runtime-agent installs the frozen pnpm workspace for its Playwright fixture', () => {
  const agent = 'rust-test-agent';
  assert.match(job(agent), /pnpm\/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1/u);
  assert.match(step(agent, 'Set up Node.js'), /cache: "pnpm"/u);
  const install = step(agent, 'Install dependencies');
  assert.match(install, /run: pnpm install --frozen-lockfile\n/u);
  assert.doesNotMatch(install, /if:|--ignore-scripts|--filter|continue-on-error/u);
  for (const { key } of children.filter(item => item.key !== agent)) {
    assert.doesNotMatch(job(key), /pnpm|Install dependencies/u, key);
  }
});

test('Rust test children retain Node 20 for workflow checks and hosted-only disk cleanup', () => {
  for (const item of suites.filter(item => item.node)) {
    assert.match(step(item.key, 'Set up Node.js'), /node-version: "20"/u);
    assert.match(step(item.key, 'Verify Rust CI coverage and routing'), /run: node --test scripts\/check-rust-ci\.test\.mjs\n/u);
    const disk = step(item.key, 'Free runner disk space');
    assert.match(disk, /if: runner\.environment == 'github-hosted'/u);
    assert.match(disk, /sudo rm -rf \/usr\/share\/dotnet \/usr\/local\/lib\/android \/opt\/ghc \/opt\/hostedtoolcache\/CodeQL\n          df -h \//u);
  }
  for (const item of [...checks, ...suites.filter(item => !item.node)]) assert.doesNotMatch(job(item.key), /Free runner disk space/u);
});

test('only the runtime-agent Cargo step defaults self-hosted Linux linking, with no job-wide environment mutation', () => {
  const agent = step('rust-test-agent', 'Run database-free Rust test suite');
  assert.equal(source.split(agentLinkerDefault).length, 2);
  assert.ok(agent.includes(agentLinkerDefault));
  assert.doesNotMatch(agent, /GITHUB_ENV|GITHUB_OUTPUT|continue-on-error|linker=clang|\|\| true/u);
  for (const item of children.filter(item => item.key !== 'rust-test-agent')) assert.ok(!job(item.key).includes(agentLinkerDefault));
  assert.ok(step('rust-test-agent', 'Install scoped Rust native prerequisites').includes('ld.lld --version'));
});

test('actual runtime-agent Bash defaults only unset flags on self-hosted Linux and preserves every Cargo invocation and test model', t => {
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ci-'));
  t.after(() => fs.rmSync(runnerTemp, { recursive: true, force: true }));
  const script = step('rust-test-agent', 'Run database-free Rust test suite').split('        run: |\n')[1]
    .trimEnd().split('\n').map(line => line.slice(10)).join('\n');
  const expression = "${{ runner.environment == 'self-hosted' && runner.os == 'Linux' }}";
  assert.equal(script.split(expression).length, 2);
  // proxy_retry_budget runs once per model the runtime offers; an empty model is the
  // harness default (gpt-6-luna).
  const commands = [
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--no-run'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--lib', '--test', 'controller_client', '--test', 'provider_mcp', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'claude_code_lane', '--test', 'claude_code_supervision', '--test', 'claude_code_live', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'run_instructions'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_retry_budget', '--', '--test-threads=1'],
    ['own-ai-default', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_retry_budget', '--', '--test-threads=1'],
    ['gpt-5.5', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_retry_budget', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'codex_read_reference_', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'native_compaction::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'native_images::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'granted_turns::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'native_subagents::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'browser_hand_back::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'stopped_turn::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'thread_mode::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'evidence_retry::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'reply_draft_stream::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'page_cards::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'codex_never_starts_claude::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'pages_of_their_own_chats::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'saved_change_reload::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'turn_wrap_up::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'client_timezone::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'proxy_stream::', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'codex_embedded_', '--', '--test-threads=1'],
    ['', 'test', '--manifest-path', 'packages/runtime-agent/Cargo.toml', '--test', 'proxy_integration', 'isolated_tool_workers::', '--', '--test-threads=1'],
  ];
  const fixture = `cargo() { printf 'CALL\\0%s\\0%s\\0%s\\0' "\${RUSTFLAGS+x}" "\${RUSTFLAGS-}" "\${INSTAFY_TEST_CODEX_MODEL-}"; printf '%s\\0' "$@"; return "\${CARGO_FIXTURE_STATUS:-0}"; }\n`;
  for (const environment of ['self-hosted', 'github-hosted', '', 'unknown']) for (const os of ['Linux', 'macOS', 'Windows', '']) {
    const selected = vm.runInNewContext("runner.environment == 'self-hosted' && runner.os == 'Linux'", { runner: { environment, os } });
    for (const flags of [undefined, '', '-C opt-level=1', '  -C target-cpu=native  ', '$(false);\nINERT_CHOICE']) {
      const env = { PATH: '/usr/bin:/bin', RUNNER_TEMP: runnerTemp, ...(flags === undefined ? {} : { RUSTFLAGS: flags }) };
      const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', fixture + script.replace(expression, String(selected))], { env, timeout:5000 });
      assert.equal(result.status,0);assert.equal(result.stderr.toString(),'');
      const expected = flags === undefined && selected ? '-C link-arg=-fuse-ld=lld' : flags;
      const tokens = result.stdout.toString().split('\0');tokens.pop();
      assert.deepEqual(tokens, commands.flatMap(([model, ...args]) => ['CALL', expected === undefined ? '' : 'x', expected ?? '', model, ...args]));
      assert.deepEqual(env, { PATH: '/usr/bin:/bin', RUNNER_TEMP: runnerTemp, ...(flags === undefined ? {} : { RUSTFLAGS: flags }) });
    }
  }
  const failed = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', fixture + script.replace(expression, 'true')], {
    env: { PATH: '/usr/bin:/bin', CARGO_FIXTURE_STATUS: '7' }, timeout:5000,
  });
  assert.equal(failed.status,7);assert.equal(failed.stderr.toString(),'');
  assert.equal(failed.stdout.toString().split('CALL').length,2);
});

test('runtime-agent overlaps two compiled suites and joins both after either fails', t => {
  const script = runBlock(step('rust-test-agent', 'Run database-free Rust test suite'))
    .replace("${{ runner.environment == 'self-hosted' && runner.os == 'Linux' }}", 'false');
  // On success the library waits for the first integration filter. On failure
  // its peer must still finish. Both groups must stop at their own first error.
  const fixture = `
    cargo() {
      if [[ "$*" == *--no-run* ]]; then touch compiled; return; fi
      [[ -f compiled ]] || return 11
      case "$*" in
        *--lib*) name=library ;;
        *claude_code_lane*) name=claude ;;
        *run_instructions*) name=instructions ;;
        *proxy_retry_budget*) name=\${INSTAFY_TEST_CODEX_MODEL:-default} ;;
        *codex_read_reference_*) [[ -f gpt-5.5.done ]] || return 12; name=integration ;;
        *isolated_tool_workers*) name=last ;;
        *proxy_integration*) [[ -f integration.done ]] || return 13; return 0 ;;
        *) return 15 ;;
      esac
      touch "$name"
      if [[ ( "$name" == library || "$name" == integration ) && -z "$FAIL" ]]; then
        peer=library
        if [[ "$name" == library ]]; then peer=integration; fi
        for ((i=0; i<100; i++)); do
          [[ ! -f "$peer" ]] || break
          sleep 0.02
        done
        [[ -f "$peer" ]] || return 16
      fi
      echo "finished $name" >&2
      touch "$name.done"
      if [[ "$name" == "$FAIL" ]]; then return 14; fi
    }
  `;
  const local = ['library', 'claude', 'instructions'];
  const proxy = ['default', 'own-ai-default', 'gpt-5.5', 'integration', 'last'];
  for (const fail of ['', ...local, ...proxy]) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-join-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', fixture + script], {
      cwd, env: { PATH: '/usr/bin:/bin', RUNNER_TEMP: cwd, FAIL: fail }, timeout: 5000, encoding: 'utf8',
    });
    assert.equal(result.status, fail ? 14 : 0, `${fail}: ${result.stdout} ${result.stderr}`);
    const log = group => group.slice(0, group.includes(fail) ? group.indexOf(fail) + 1 : group.length)
      .map(name => `finished ${name}\n`).join('');
    assert.equal(result.stderr, log(local));
    assert.equal(result.stdout, log(proxy));
  }
});

test('runtime-agent tests get a checksum-verified code-mode host and run proxy_retry_budget for every runtime model', () => {
  const text = job('rust-test-agent');
  const host = step('rust-test-agent', 'Build the Codex code-mode host');
  assert.ok(text.indexOf('Build the Codex code-mode host') < text.indexOf('Run database-free Rust test suite'));
  assert.ok(text.indexOf('Set up stable Rust') < text.indexOf('Build the Codex code-mode host'));
  assert.doesNotMatch(host, /^        (?:if|continue-on-error|env):|GITHUB_ENV|GITHUB_OUTPUT|\|\| true/mu);
  const run = host.split('        run: |\n')[1].trimEnd().split('\n').map(line => line.slice(10));
  assert.deepEqual(run, [
    `scripts/fetch-rusty-v8.sh "$(rustc -vV | sed -n 's/^host: //p')" "$RUNNER_TEMP/rusty-v8" >/dev/null`,
    `export RUSTY_V8_ARCHIVE="$RUNNER_TEMP/rusty-v8/rusty_v8_archive"`,
    `export RUSTY_V8_SRC_BINDING_PATH="$RUNNER_TEMP/rusty-v8/src_binding.rs"`,
    'cargo build --manifest-path packages/runtime-agent/Cargo.toml --features code-mode-host -p runtime-agent -p codex-code-mode-host',
    'test -x "$CARGO_TARGET_DIR/debug/codex-code-mode-host"',
  ]);
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'fetch-rusty-v8.sh')));
  const suite = step('rust-test-agent', 'Run database-free Rust test suite');
  for (const model of ['own-ai-default', 'gpt-5.5']) {
    assert.ok(suite.includes(`          INSTAFY_TEST_CODEX_MODEL=${model} cargo test --manifest-path packages/runtime-agent/Cargo.toml --test proxy_retry_budget -- --test-threads=1\n`), model);
  }
});

test('code-mode host setup stops before Cargo on a failed V8 fetch, even with cached files', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-v8-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const temp = path.join(cwd, 'runner');
  const fetch = path.join(cwd, 'scripts', 'fetch-rusty-v8.sh');
  const host = path.join(cwd, 'debug', 'codex-code-mode-host');
  fs.mkdirSync(path.dirname(fetch));
  fs.mkdirSync(path.dirname(host));
  fs.writeFileSync(host, '', { mode: 0o700 });
  fs.writeFileSync(fetch, `#!/bin/bash
[[ "$1" == x86_64-unknown-linux-gnu && "$2" == "$RUNNER_TEMP/rusty-v8" ]] || exit 91
[[ "$FAIL" != fetch ]] || exit 23
mkdir -p "$2"
echo archive > "$2/rusty_v8_archive"
echo binding > "$2/src_binding.rs"
echo "RUSTY_V8_ARCHIVE=$2/rusty_v8_archive"
echo "RUSTY_V8_SRC_BINDING_PATH=$2/src_binding.rs"
`, { mode: 0o700 });
  const script = runBlock(step('rust-test-agent', 'Build the Codex code-mode host'));
  const fixture = `
rustc() { echo 'host: x86_64-unknown-linux-gnu'; }
cargo() {
  echo cargo
  [[ "$FAIL" != fetch ]] || return 0
  [[ "$RUSTY_V8_ARCHIVE" == "$RUNNER_TEMP/rusty-v8/rusty_v8_archive" && -s "$RUSTY_V8_ARCHIVE" ]] || return 92
  [[ "$RUSTY_V8_SRC_BINDING_PATH" == "$RUNNER_TEMP/rusty-v8/src_binding.rs" && -s "$RUSTY_V8_SRC_BINDING_PATH" ]] || return 93
  [[ "$FAIL" != cargo ]] || return 24
}
`;
  for (const [fail, status] of [['', 0], ['fetch', 23], ['cargo', 24], ['', 0]]) {
    const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-c', fixture + script], {
      cwd, encoding: 'utf8', timeout: 5000,
      env: { PATH: '/usr/bin:/bin', RUNNER_TEMP: temp, CARGO_TARGET_DIR: cwd, FAIL: fail },
    });
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, fail === 'fetch' ? '' : 'cargo\n');
  }
});

test("every Rust child's setup step fingerprints the compiler it installed before either cache step reads it", () => {
  assert.equal(source.split(`\n${cacheKeyComment}${deadCodeComment}  rust:\n`).length, 2);
  for (const item of children) {
    const text = job(item.key), setup = step(item.key, 'Set up stable Rust');
    // No condition, shell, environment or other key: the step always runs, in
    // the default shell, so the output exists whenever a cache step reads it.
    const header = '      - name: Set up stable Rust\n        id: rustc\n        run: |\n';
    assert.ok(setup.startsWith(header), item.key);
    const run = runBlock(setup);
    assert.equal(run, '          rustup toolchain install stable --profile minimal\n          rustup default stable\n'
      + rustcFingerprint + (item.key === 'rust-check-agent' ? '          rustup component add clippy\n' : ''), item.key);
    // Only a comment for the next step may follow the commands.
    assert.match(setup.slice(header.length + run.length), /^(?:\n {6}#.*)*$/u, item.key);
    // The agent additionally checks its hosted Codex source cache.
    const agent = item.key === 'rust-test-agent';
    const ids = agent ? ['rustc', 'codex', 'readCargo', 'mainCargo'] : ['rustc'];
    assert.deepEqual(text.match(/^ *(?:- )?id:.*$/gmu), ids.map(id => '        id: ' + id), item.key);
    assert.equal(text.split('GITHUB_OUTPUT').length, 2, item.key);
    const key = [...(agent ? ['steps.codex.outputs.prefix'] : []), 'steps.rustc.outputs.fingerprint'];
    const check = agent ? ['steps.codex.outputs.prefix', 'steps.readCargo.outputs.cache-hit', 'steps.mainCargo.outputs.cache-hit'] : [];
    assert.deepEqual(text.match(/steps\.[\w.-]+/gu), [...key, ...key, ...check, ...check], item.key);
    // The step that writes the output comes before both steps that read it.
    const order = ['Set up stable Rust', 'Restore cargo cache without saving', 'Restore cargo cache'].map(name => {
      assert.equal(text.split(`      - name: ${name}\n`).length, 2, `${item.key}/${name}`);
      return text.indexOf(`      - name: ${name}\n`);
    });
    assert.ok(order[0] < order[1] && order[1] < order[2], item.key);
  }
});

test('Shared Browser and Controller DB use the same tested compiler setup before both cache keys', () => {
  const tested = step('rust-check-controller', 'Set up stable Rust').trimEnd();
  for (const [file, key, title] of [
    ['browser-e2e.yml', 'shared-profile-lifecycle', 'Set up Rust'],
    ['browser-e2e.yml', 'shared-studio', 'Set up Rust'],
    ['controller-db-tests.yml', 'controller-db-tests', 'Set up stable Rust'],
  ]) {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8');
    const text = job(key, workflow);
    assert.equal(step(key, title, workflow).trimEnd(), tested.replace('Set up stable Rust', title), key);
    const keys = text.match(/^          key: .*$/gmu);
    assert.equal(keys.length, 2, key);
    assert.ok(keys.every(line => line.endsWith(rustcKeySuffix)), key);
    assert.ok(text.indexOf('        id: rustc') < text.indexOf(keys[0]), key);
  }
});

test('the actual setup step writes one fingerprint that follows the compiler, and fails rather than leave a key without one', () => {
  // Ten children share one script; the runtime agent check's adds clippy last.
  const scripts = new Set(children.map(item => runBlock(step(item.key, 'Set up stable Rust')).replace(/^ {10}/gmu, '')));
  assert.equal(scripts.size, 2);
  // rustup and rustc record their calls; rustc prints what the case gives it.
  // sha256sum prints the case's digest as GNU coreutils does, and nothing
  // unless its input is exactly the compiler's verbose version.
  const fixture = `rustup() { printf 'rustup %s\\n' "$*" >&2; }
rustc() { printf 'rustc %s\\n' "$*" >&2; printf '%s\\n' "$RUSTC_FIXTURE_OUTPUT"; return "$RUSTC_FIXTURE_STATUS"; }
sha256sum() {
  if [[ "$(cat)" != "$RUSTC_FIXTURE_OUTPUT" ]]; then return 2; fi
  if [[ "$SHA256SUM_FIXTURE" == failing ]]; then return 1; fi
  printf '%s  -\\n' "$SHA256SUM_FIXTURE"
}
`;
  const version = release => `rustc ${release} (0123456789 2026-12-01)\nbinary: rustc\ncommit-hash: 0123456789abcdef0123456789abcdef01234567\n`
    + `commit-date: 2026-12-01\nhost: x86_64-unknown-linux-gnu\nrelease: ${release}\nLLVM version: 21.1.0`;
  // What `rustc -vV | sha256sum` prints first: the digest of the text and its final newline.
  const digest = text => createHash('sha256').update(`${text}\n`).digest('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-ci-setup-'));
  let runs = 0;
  // GitHub runs a step that names no shell as `bash -e {0}`: errexit without
  // pipefail, so the lines may not rely on a pipeline to report the compiler.
  const run = (script, { output = version('1.100.1'), status = 0, sha256sum = digest(output) } = {}) => {
    const written = path.join(directory, `output-${runs += 1}`);
    const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-c', fixture + script], { timeout: 5000,
      env: { PATH: '/usr/bin:/bin', GITHUB_OUTPUT: written, RUSTC_FIXTURE_OUTPUT: output, RUSTC_FIXTURE_STATUS: String(status), SHA256SUM_FIXTURE: sha256sum } });
    return { status: result.status, stdout: result.stdout.toString(), calls: result.stderr.toString(),
      written: fs.existsSync(written) ? fs.readFileSync(written, 'utf8') : '' };
  };
  try {
    for (const script of scripts) {
      const installed = 'rustup toolchain install stable --profile minimal\nrustup default stable\nrustc -vV\n';
      const clippy = script.includes('clippy') ? 'rustup component add clippy\n' : '';
      const written = ['1.100.0', '1.100.1'].map(release => {
        const output = version(release), result = run(script, { output });
        assert.deepEqual(result, { status: 0, stdout: '', calls: installed + clippy, written: `fingerprint=${digest(output).slice(0, 16)}\n` });
        return result.written;
      });
      // A new stable release is another key: one miss, then a save from main.
      assert.notEqual(written[0], written[1]);
      // A compiler that fails stops the step there, even after it printed a version.
      for (const [output, status] of [['', 1], [version('1.100.1'), 101]]) {
        assert.deepEqual(run(script, { output, status }), { status, stdout: '', calls: installed, written: '' });
      }
      // So does a hash that fails or is anything but sixteen hex characters:
      // without pipefail the pipeline alone would report success.
      for (const sha256sum of ['failing', '', digest(version('1.100.1')).slice(0, 15), 'sha256sum: error']) {
        assert.deepEqual(run(script, { sha256sum }), { status: 1, stdout: '', calls: installed, written: '' }, sha256sum);
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('cargo caches cannot cross OS, CPU architecture, crate lane, lockfile inventory or compiler', () => {
  for (const item of children) {
    for (const name of ['Restore cargo cache', 'Restore cargo cache without saving']) {
      const cache = step(item.key, name);
      // The key is the step's last line and ends with the compiler its job installed.
      const prefix = item.key === 'rust-test-agent' ? '${{ steps.codex.outputs.prefix }}' : '';
      assert.ok(cache.endsWith(`          key: rust-ci-v3-${prefix}\${{ runner.os }}-\${{ runner.arch }}-${item.label}-\${{ hashFiles('packages/*/Cargo.lock') }}${rustcKeySuffix}\n`));
      // Downloaded crates, the sparse index and git databases only: Cargo
      // re-extracts sources under CARGO_HOME, whose mtimes it does not compare.
      assert.ok(cache.includes('          path: |\n            ~/.cargo/registry/index\n            ~/.cargo/registry/cache\n'
        + '            ~/.cargo/git/db\n            .cargo-target\n          key: '));
      assert.doesNotMatch(cache, /registry\/src|git\/checkouts|~\/\.cargo\/(?:registry|git)\n/u);
      assert.doesNotMatch(cache, /restore-keys:|rust-tests-v2|enableCrossOsArchive/u);
    }
  }
});

test('Rust children save cargo caches only from hosted main; self-hosted runs and other refs restore only', () => {
  const pin = '55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
  for (const item of children) {
    const restore = step(item.key, 'Restore cargo cache without saving');
    const hosted = step(item.key, 'Restore cargo cache');
    assert.ok(restore.includes(`        uses: actions/cache/restore@${pin} # v6.1.0\n`));
    assert.ok(hosted.includes(`        uses: actions/cache@${pin} # v6.1.0\n`));
    // Same key and paths (the cache version derives from the paths), so PRs
    // restore exactly the entry main saved.
    assert.equal(restore.split('        with:\n')[1], hosted.split('        with:\n')[1]);
    assert.equal((job(item.key).match(/uses: actions\/cache(?:\/\w+)?@/gu) ?? []).length, 2);
    assert.doesNotMatch(job(item.key), /actions\/cache\/save@|continue-on-error|save-always|lookup-only/u);
    assertMainOnlySave(restore, hosted, item.key);
    const cargoStep = item.key.startsWith('rust-check-') ? 'Check public Rust package' : 'Run database-free Rust test suite';
    assert.ok(job(item.key).indexOf(restore) < job(item.key).indexOf(step(item.key, cargoStep)));
  }
  assert.equal((source.match(/uses: actions\/cache\/restore@/gu) ?? []).length, 12);
  // Eleven Rust saves plus the migration-image save; no pull request reaches an actions/cache step that saves.
  assert.equal(assertNoPullRequestCacheSave(source, 'build.yml'), 12);
});

test('the restore-only mitigation preserves every other byte of the reviewed Build workflow', () => {
  assert.equal((source.match(/ -o DPkg::Lock::Timeout=120/g) ?? []).length,11);
  // Start from the bytes before main-only saves and trimmed cargo paths (their
  // finite inverse is exact) and before the runtime agent's test job got 45
  // minutes and a direct V8 fetch check, then undo the separately tested
  // cancelled-main aggregate guards as well.
  // The compiler fingerprint in the cargo cache keys comes out first, through
  // its own exact inverse; the setup step and cache key tests above bind it.
  const reviewed = withoutMainOnlyCaches('build.yml', withoutRustAgentTestChanges('build.yml', withoutCargoCacheCompilerKey('build.yml', source)));
  let normalized = reviewed.replaceAll(aggregateIf, '    if: ${{ always() }}')
    .replaceAll(' -o DPkg::Lock::Timeout=120','').replace(agentLinkerDefault, '');
  for (const item of children) {
    const restore = step(item.key, 'Restore cargo cache without saving', reviewed);
    const hosted = step(item.key, 'Restore cargo cache', reviewed);
    normalized = normalized.replace(restore + '\n', '').replace(hosted,
      hosted.replace("        if: runner.environment == 'github-hosted'\n", ''));
  }
  // Full build.yml at the reviewed combined source 2ef4dde, plus only the reviewed
  // proxy_retry_budget, provider_mcp and read-reference selectors, the code-mode host build, the
  // serial proxy_retry_budget and integration runs alongside the local targets, the runtime provider core and service unit
  // tests, CLI git wrapper suite, local author pseudonym key test and inert native
  // compaction, granted turn, native subagent, browser hand-back, stopped turn, thread mode, evidence retry, reply draft stream, page card and Codex-never-starts-claude selectors, the pages of their own chats, saved change reload, turn wrap-up, client time zone and proxy stream selectors, the hermetic local-engine turn targets and run_instructions target, CLI preview check, bound-sites binder, web read (with its offline fixtures), preview picture, web search and link, MCP server, login profile and space id path, and account and team, chat and support, agent and diagnostics, preview server and page, bound site check, space setup, research settings and local tunnel suites, and the tunnel
  // broker test lane with its Rust tests aggregate entry, and the dead-code gate (RUSTFLAGS in every
  // lane but runtime-agent's, --all-targets in their check lanes, runtime-agent's clippy check with
  // its clippy component, and its comment), and the contracts lane's migration ordering check
  // against a pull request's or merge group's base with its two-deep checkout. Only
  // runtime-agent retains pnpm setup, caching and installation among Rust children.
  // All Cargo commands, aggregate guards, routing, permissions and other jobs are exact.
  assert.equal(createHash('sha256').update(normalized).digest('hex'),
    '2cb398291159f1ec84119dde472830ff0176f7394e808063b5b7f59112701d90');
});

test('actual inline runner qualification rejects wrong native identity, ambient private env and missing compilers', () => {
  for (const item of jobs) {
    const source = program(item.key, 'Qualify isolated Rust CI runner');
    const evaluate = (override = {}, missing) => {
      const tools = [];
      vm.runInNewContext(source, { process: { platform: 'linux', arch: 'arm64', getuid: () => 503, versions: { node: '22.23.2' },
        env: { RUNNER_OS: 'Linux', RUNNER_ARCH: 'ARM64', INSTAFY_CI_JOB_ISOLATION: 'ephemeral' }, ...override },
        require: name => name === 'node:assert/strict' ? assert : { execFileSync(file, args, options) {
          assert.equal(file, '/bin/bash'); assert.equal(args[0], '-c'); assert.equal(args[1], 'command -v "$1" >/dev/null');
          assert.equal(options.timeout, 1000); assert.equal(options.stdio, 'ignore');
          const tool = args.at(-1); if (tool === missing) throw Error('missing tool'); tools.push(tool);
        } },
      }, { timeout: 1000 }); return tools;
    };
    assert.doesNotThrow(() => evaluate());
    for (const override of [{ platform: 'darwin' }, { arch: 'x64' }, { getuid: () => 0 }, { versions: { node: '20.20.2' } }, { env: {} },
      { env: { RUNNER_OS: 'Linux', RUNNER_ARCH: 'ARM64', INSTAFY_CI_JOB_ISOLATION: 'ephemeral', INSTAFY_ENV_DIR: '/inert' } }]) assert.throws(() => evaluate(override));
    if (children.includes(item)) for (const tool of ['rustup', 'cargo', 'cc', 'pkg-config', 'make']) {
      assert.ok(evaluate().includes(tool)); assert.throws(() => evaluate({}, tool));
    }
  }
});

test('Rust formatting checks out the exact root without persisted credentials before fetching Codex', () => {
  const checkout = step('rust-fmt', 'Checkout repository');
  assert.match(checkout, /uses: actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803/u);
  for (const input of ['ref: ${{ github.sha }}', 'persist-credentials: false', 'fetch-depth: 1', 'submodules: false']) {
    assert.ok(checkout.includes('          ' + input + '\n'), input);
  }
  const fetch = step('rust-fmt', 'Fetch pinned Codex for rustfmt');
  assert.match(fetch, /run: bash scripts\/checkout-pinned-codex\.sh\n/u);
  const text = job('rust-fmt');
  assert.ok(text.indexOf(checkout) < text.indexOf(fetch) && text.indexOf(fetch) < text.indexOf('Check formatting'));
  assert.doesNotMatch(text, /continue-on-error|secrets\.|submodules: recursive/u);
  assert.match(step('rust-fmt', 'Check formatting'), /for manifest in packages\/\*\/Cargo\.toml; do/u);
});

test('rustfmt fetch retries a stalled transfer in a fresh directory and never follows the branch tip', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rustfmt-pin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner temp-'));
  t.after(() => fs.rmSync(runnerTemp, { recursive: true, force: true }));
  const env = {
    RUNNER_TEMP: runnerTemp,
    PATH: dir + path.delimiter + process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => {
    const p = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    return p.stdout.trim();
  };
  git('init', '-q');
  git('init', '-q', 'upstream');
  fs.mkdirSync(path.join(dir, 'upstream/codex-rs/core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'upstream/codex-rs/core/Cargo.toml'), '[package]\n');
  git('-C', 'upstream', 'add', '.');
  git('-C', 'upstream', 'commit', '-qm', 'pinned');
  let pin = git('-C', 'upstream', 'rev-parse', 'HEAD');
  git('-C', 'upstream', 'commit', '-qm', 'new tip', '--allow-empty');
  git('update-index', '--add', '--cacheinfo', '160000', pin, 'codex');
  git('commit', '-qm', 'gitlink');

  // Use real shallow Git transfers, but only to a local repository. A killed
  // fetch leaves a lock behind, so reusing its destination must fail.
  fs.writeFileSync(path.join(dir, 'timeout'), `#!/bin/bash
set -eu
echo attempt >> "$HOME/attempts"
[[ "$5" == "$RUNNER_TEMP"/rustfmt-codex.*/? ]] || exit 9
[[ "$1 $2 $3 $4" == "--kill-after=5s 60s git -C" ]] || exit 9
[[ "\${*:6}" == "fetch --no-tags --no-recurse-submodules --depth=1 https://github.com/instafy-dev/codex $PIN" ]] || exit 9
[[ "$GIT_TERMINAL_PROMPT" == 0 && "$GIT_CONFIG_GLOBAL" == /dev/null ]] || exit 9
if [[ $MODE == offline || ( $MODE == retry && ! -e "$HOME/failed" ) ]]; then
  touch "$HOME/failed" "$5/.git/shallow.lock"
  exit 124
fi
ref=$PIN
if [[ $MODE == wrong ]]; then ref=HEAD; fi
exec git -C "$5" fetch --no-tags --depth=1 "file://$HOME/upstream" "$ref"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'sleep'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const run = (mode, count) => {
    fs.writeFileSync(path.join(dir, 'attempts'), '');
    const p = spawnSync('bash', [path.join(root, 'scripts/checkout-pinned-codex.sh')], {
      cwd: dir, env: { ...env, PIN: pin, MODE: mode }, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(p.error);
    assert.equal(p.signal, null);
    assert.deepEqual(fs.readdirSync(runnerTemp), []);
    assert.equal(fs.readFileSync(path.join(dir, 'attempts'), 'utf8'), 'attempt\n'.repeat(count), p.stderr);
    return p;
  };
  fs.mkdirSync(path.join(dir, 'codex'));
  const success = run('retry', 2);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(git('-C', 'codex', 'rev-parse', 'HEAD'), pin);
  assert.equal(git('-C', 'codex', 'rev-parse', '--is-shallow-repository'), 'true');
  assert.ok(fs.existsSync(path.join(dir, 'codex/codex-rs/core/Cargo.toml')));
  assert.notEqual(run('existing', 0).status, 0);
  fs.rmSync(path.join(dir, 'codex'), { recursive: true });
  assert.equal(run('offline', 2).status, 124);
  assert.notEqual(run('wrong', 1).status, 0);
  fs.symlinkSync('upstream', path.join(dir, 'codex'), 'dir');
  assert.notEqual(run('symlink', 0).status, 0);
  fs.unlinkSync(path.join(dir, 'codex'));

  git('-C', 'upstream', 'rm', '-q', 'codex-rs/core/Cargo.toml');
  git('-C', 'upstream', 'commit', '-qm', 'no core manifest');
  pin = git('-C', 'upstream', 'rev-parse', 'HEAD');
  git('update-index', '--add', '--cacheinfo', '160000', pin, 'codex');
  git('commit', '-qm', 'incomplete checkout');
  assert.notEqual(run('missing', 1).status, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'codex')));
  git('update-index', '--force-remove', 'codex');
  fs.writeFileSync(path.join(dir, 'codex'), 'ordinary file');
  git('add', 'codex');
  git('commit', '-qm', 'replace gitlink');
  fs.unlinkSync(path.join(dir, 'codex'));
  assert.notEqual(run('invalid', 0).status, 0);
});

test('the split does not change other workflow gates, triggers, privileges or Rust formatting', () => {
  const keys = source.match(/^  [\w-]+:$/gmu).map(line => line.trim().slice(0, -1));
  assert.deepEqual(keys.filter(key => key.startsWith('rust')).sort(), [...jobs.map(item => item.key), 'rust-fmt'].sort());
  assert.match(source, /^on:\n  pull_request:\n  push:\n    branches:\n      - main\n  workflow_dispatch:/mu);
  assert.match(source, /^permissions:\n  contents: read$/mu);
  assert.match(job('rust-fmt'), /vars\.CI_EXPANDED_SELF_HOSTED == 'true'/u);
  assert.doesNotMatch(job('rust-fmt'), /CI_RUST_SELF_HOSTED/u);
  assert.match(job('rust-fmt'), /cargo fmt --all --manifest-path "\$manifest" --check/u);
  assert.match(job('browser-verification'), /uses: \.\/\.github\/workflows\/browser-e2e\.yml/u);
  for (const item of jobs) assert.doesNotMatch(job(item.key), /cancel-in-progress:|strategy:|matrix\.|workflow_dispatch:|secrets\.|deploy|publish|DOCKER|DATABASE_URL/u);
});

test('hosted Codex target is sealed only after both runtime-agent groups pass', () => {
  const agent = 'rust-test-agent';
  const names = ['Identify Codex sources', 'Restore cargo cache without saving', 'Restore cargo cache',
    'Prepare cached Codex sources', 'Build the Codex code-mode host', 'Run database-free Rust test suite',
    'Record compiled Codex sources'];
  const offsets = names.map(name => job(agent).indexOf(step(agent, name)));
  assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b));
  for (const [index, command] of [[0, 'key'], [3, 'prepare'], [6, 'record']]) {
    const script = step(agent, names[index]);
    assert.ok(script.includes("        if: runner.environment == 'github-hosted'"
      + (index === 6 ? " && github.ref == 'refs/heads/main'" : '') + '\n'));
    assert.ok(script.trimEnd().endsWith('        run: node scripts/ci-codex-cache.mjs ' + command));
  }
});

test('hosted runtime-agent cache only normalizes exact, successfully compiled Codex trees', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cache-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = name => path.join(cwd, name);
  const env = {
    PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GITHUB_OUTPUT: file('out'), CARGO_TARGET_DIR: file('.cargo-target'), CI_CACHE_RUNNER: 'github-hosted',
    ImageOS: 'ubuntu24', ImageVersion: '20261213.1.0',
  };
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const commit = ['-c', 'user.name=Local', '-c', 'user.email=local@example.invalid', 'commit', '-qm', 'fixture'];
  const tree = file('codex/codex-rs'), watched = path.join(tree, 'core'), manifest = path.join(watched, 'Cargo.toml');
  const lock = file('packages/runtime-agent/Cargo.lock');
  const secondLock = file('packages/another/Cargo.lock');
  for (const item of [lock, secondLock]) fs.mkdirSync(path.dirname(item), { recursive: true });
  fs.writeFileSync(lock, 'initial');
  fs.mkdirSync(watched, { recursive: true });
  fs.writeFileSync(manifest, 'old');
  const link = path.join(watched, 'link');
  fs.symlinkSync('Cargo.toml', link);
  git('init', '-q');
  git('-C', 'codex', 'init', '-q');
  git('-C', 'codex', 'add', '.');
  git('-C', 'codex', ...commit);
  git('update-index', '--add', '--cacheinfo', '160000', git('-C', 'codex', 'rev-parse', 'HEAD'), 'codex');
  git(...commit);
  env.GITHUB_SHA = git('rev-parse', 'HEAD');
  const run = (action, options = {}, success = true) => {
    const proc = spawnSync(process.execPath, [path.join(root, 'scripts/ci-codex-cache.mjs'), action],
      { cwd, env: { ...env, ...options }, timeout: 10000, encoding: 'utf8' });
    if (success) assert.equal(proc.status, 0, proc.stderr);
    else assert.ok(proc.status > 0, action + ' should have failed');
  };
  run('key', { GITHUB_SHA: '0'.repeat(40) }, false);
  run('key', { CI_CACHE_RUNNER: 'self-hosted' }, false);
  const time = name => fs.lstatSync(name).mtimeMs;
  for (const override of [{ ImageOS: '' }, { ImageVersion: ' ' }]) {
    const options = { ...override, GITHUB_OUTPUT: file('unknown') };
    run('key', options);
    options.CODEX_CACHE_PREFIX = fs.readFileSync(options.GITHUB_OUTPUT, 'utf8').match(/^prefix=(codex-[a-f0-9]{64}-)\n$/u)[1];
    fs.mkdirSync(env.CARGO_TARGET_DIR);
    run('record', options);
    const before = time(manifest);
    run('prepare', { ...options, EXACT_HIT: 'true' });
    assert.equal(time(manifest), before, 'retain checkout times when the image is unknown');
    fs.rmSync(env.CARGO_TARGET_DIR, { recursive: true });
    fs.unlinkSync(options.GITHUB_OUTPUT);
  }
  run('key');
  const key = fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').match(/^prefix=(codex-[a-f0-9]{64}-)\n$/u)[1];
  env.CODEX_CACHE_PREFIX = key;
  const original = time(manifest), originalMode = fs.statSync(manifest).mode;
  run('prepare');
  assert.equal(time(manifest), original, 'a cold build has no prior result');
  fs.mkdirSync(env.CARGO_TARGET_DIR);
  const hit = { EXACT_HIT: 'true' };
  run('prepare', hit, false);
  run('prepare', { EXACT_HIT: 'false' }, false);
  fs.writeFileSync(manifest, 'new');
  run('record', {}, false);
  fs.writeFileSync(manifest, 'old');
  fs.writeFileSync(lock, 'changed during compilation');
  run('record', {}, false);
  fs.writeFileSync(lock, 'initial');
  run('record');
  const marker = file('.cargo-target/.codex-sources');
  assert.equal(fs.readFileSync(marker, 'utf8'), key);
  fs.writeFileSync(marker, 'wrong');
  run('prepare', hit, false);
  fs.writeFileSync(marker, key);
  run('prepare', { EXACT_HIT: 'false' }, false);
  const extra = path.join(watched, 'added');
  for (const [edit, undo] of [
    [() => fs.renameSync(lock, secondLock), () => fs.renameSync(secondLock, lock)],
    [() => fs.writeFileSync(secondLock, 'other'), () => fs.unlinkSync(secondLock)],
    [() => fs.symlinkSync(lock, secondLock), () => fs.unlinkSync(secondLock)],
    [() => fs.writeFileSync(lock, 'different'), () => fs.writeFileSync(lock, 'initial')],
    [() => fs.writeFileSync(extra, 'added'), () => fs.unlinkSync(extra)],
    [() => fs.mkdirSync(extra), () => fs.rmdirSync(extra)],
    [() => fs.renameSync(manifest, extra), () => fs.renameSync(extra, manifest)],
    [() => fs.chmodSync(manifest, 0o755), () => fs.chmodSync(manifest, originalMode)],
    [() => fs.unlinkSync(link), () => fs.symlinkSync('Cargo.toml', link)],
    [() => fs.symlinkSync('/tmp', extra), () => fs.unlinkSync(extra)],
    [() => fs.linkSync(manifest, extra), () => fs.unlinkSync(extra)],
  ]) {
    edit();
    const modified = time(watched);
    run('prepare', hit, false);
    assert.equal(time(watched), modified, 'never touch a changed tree');
    undo();
  }
  fs.writeFileSync(manifest, 'new');
  fs.utimesSync(manifest, 1, 1);
  run('prepare', hit, false);
  assert.equal(time(manifest), 1000, 'backdated edits must not be hidden');
  fs.writeFileSync(manifest, 'old');
  run('prepare', { ...hit, ImageVersion: 'other-image' }, false);
  const old = watched + '-original';
  fs.renameSync(watched, old);
  fs.symlinkSync(old, watched);
  run('prepare', hit, false);
  fs.unlinkSync(watched);
  fs.renameSync(old, watched);
  run('prepare', hit);
  for (const item of [manifest, watched, tree]) assert.equal(time(item), 946684800000);
  run('record', hit);
  git('-C', 'codex', ...commit, '--allow-empty');
  run('prepare', hit, false);
});
