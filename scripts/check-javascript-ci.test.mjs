import { withoutManualCiRouting } from "./lib/manualCiRoutingTestBaseline.mjs";
import { ADDED_BUILD_CONTRACT_TESTS, addedBuildContractTestLine, withoutAddedBuildContractTests } from "./lib/buildContractTestsBaseline.mjs";
import { cacheStepRuns, CACHE_REFS, withoutMainOnlyCaches } from "./lib/mainOnlyCacheTestBaseline.mjs";
import { withoutMergeQueue } from "./lib/mergeQueueTestBaseline.mjs";
import { withoutSharedPrerequisiteTimeout } from "./lib/sharedBrowserPrerequisitesTestBaseline.mjs";
import { withoutBrowserUiJobBudget } from "./lib/browserUiBudgetTestBaseline.mjs";
import { withoutRustAgentTestChanges } from "./lib/rustAgentTestBudgetTestBaseline.mjs";
import { withoutCargoCacheCompilerKey } from "./lib/cargoCacheCompilerKeyTestBaseline.mjs";
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const buildWorkflow = withoutManualCiRouting('build.yml', withoutMergeQueue('build.yml', fs.readFileSync(path.join(root, '.github/workflows/build.yml'), 'utf8')));
// The reviewed inventory below predates these contract tests; they are checked separately.
const source = withoutAddedBuildContractTests(buildWorkflow, { keepCli: true });
const aggregateIf = "    if: ${{ always() && !(github.repository == 'instafy-dev/instafy' && github.event_name == 'push' && github.ref == 'refs/heads/main' && github.ref_protected == true && cancelled()) }}";
const lanes = [
  { key: 'javascript-contracts', label: 'public-js-contracts', name: 'JavaScript contracts and migrations' },
  { key: 'javascript-frontend', label: 'public-js-frontend', name: 'JavaScript frontend' },
  { key: 'javascript-cli', label: 'public-js-cli', name: 'JavaScript CLI and provider contract' },
  { key: 'javascript-desktop', label: 'public-js-desktop', name: 'JavaScript Desktop and runtime' },
];
const jobs = [{ key: 'javascript', label: 'public-js-aggregate', name: 'JavaScript packages' }, ...lanes];
function job(key) {
  const start = source.indexOf(`\n  ${key}:\n`);
  assert.ok(start >= 0, `missing JavaScript job ${key}`);
  return source.slice(start + 1).split(/\n  [\w-]+:\n/u)[0];
}
function step(key, name) {
  const text = job(key), marker = `      - name: ${name}\n`, start = text.indexOf(marker);
  assert.ok(start >= 0, `missing ${key}/${name}`);
  const end = text.indexOf('\n      - name: ', start + marker.length);
  return text.slice(start, end < 0 ? text.length : end);
}
function javascript(key, name) {
  const match = step(key, name).match(/          node <<'NODE'\n([\s\S]*?)          NODE/u);
  assert.ok(match);
  return match[1].replace(/^          /gmu, '');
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
  assert.doesNotMatch(expression, /matrix\.|inputs\.|github\.job|CI_EXPANDED_SELF_HOSTED/u);
  const evaluated = expression.replace(/([a-zA-Z][\w.]*) == ('[^']*'|true|false|[a-zA-Z][\w.]*)/gu, 'equal($1, $2)');
  const selected = vm.runInNewContext(evaluated, {
    github, vars: { CI_JAVASCRIPT_SELF_HOSTED: enabled, CI_EXPANDED_SELF_HOSTED: 'true', CI_BOOTSTRAP_SELF_HOSTED: 'true', CI_RUNNER_MODE: 'self-hosted' },
    equal: (a, b) => typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b,
    fromJSON: JSON.parse,
    format: (text, ...values) => text.replace(/\{\{|\}\}|\{(\d+)\}/gu,
      (match, index) => match === '{{' ? '{' : match === '}}' ? '}' : String(values[index])),
  }, { timeout: 1000 });
  return JSON.parse(JSON.stringify(selected));
}

// These are source-only cancellation regressions, not a GitHub scheduler test.
// Keep them in this existing CI test entrypoint so no workflow command changes.
const cancellationWorkflows = [
  // Build includes the reviewed proxy_retry_budget, provider_mcp and read-reference selectors, the
  // code-mode host build, serial proxy_retry_budget and integration runs alongside the local targets, inert native compaction,
  // native chat image, granted turn, native subagent, browser hand-back, stopped turn, thread mode, evidence retry, reply draft stream, page card, Codex-never-starts-claude, pages of their own chats, saved change reload, turn wrap-up, client time zone, proxy stream, embedded Codex and isolated tool worker selectors, the hermetic local-engine turn targets, the inert run_instructions target, and provider unit tests, independently bound by check-rust-ci, and the CLI git
  // wrapper, preview check, bound-sites binder, web read (with its offline fixtures), preview picture, web search and link, MCP server, login profile and space id path, and account and team, chat and support, agent and diagnostics, preview server and page, bound site check, space setup, research settings and local tunnel suites bound below, and the local author pseudonym key
  // test in the contracts lane, the tunnel broker test lane in the Rust tests
  // aggregate, and the Rust dead-code gate (RUSTFLAGS in every Rust lane but
  // runtime-agent's, --all-targets in their check lanes, and runtime-agent's
  // clippy check with its clippy component), also bound by check-rust-ci, and the contracts
  // lane's migration ordering check against a pull request's or merge group's base, with the
  // two-deep checkout that keeps it, bound below. Only runtime-agent retains the
  // pnpm workspace install among Rust jobs. Other commands and authority are exact.
  // Both hashes are taken after reversing the main-only cache change exactly.
  // Build's also reverses the compiler fingerprint in the Rust cargo cache keys,
  // which check-rust-ci binds.
  { file: 'build.yml', text: withoutAddedBuildContractTests(buildWorkflow), keys: ['javascript', 'rust', 'rust-tests'],
    previousHash: '6d33ebb137e70828e3e5cd9e92a35a08cb3723bd67c8039425f2130387320d1b' },
  // The Browser UI rendering aggregate came with the lane's split into parts;
  // reversing that split exactly (inside withoutBrowserUiJobBudget) removes it.
  { file: 'browser-e2e.yml', text: withoutManualCiRouting('browser-e2e.yml', fs.readFileSync(path.join(root, '.github/workflows/browser-e2e.yml'), 'utf8')),
    keys: ['shared-profile', 'browser-ui'], previousHash: '71980384b6c935e2fbe90e48cd7526e8bbded8721611cea427ee0f9bd5da1115' },
];
const cancellationAggregates = cancellationWorkflows.flatMap(workflow => workflow.keys.map(key => {
  const text = workflow.text.split('\n  ' + key + ':\n')[1]?.split(/\n  [\w-]+:\n/u)[0];
  assert.ok(text, workflow.file + '/' + key);
  return { key, text };
}));
// GitHub compares unlike types numerically; strings use case-insensitive
// comparison only when BOTH operands are strings. Objects/arrays stay opaque.
// https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#operators
function actionsEqual(left, right) {
  const type = value => value === null || value === undefined ? 'null' : typeof value;
  if (type(left) === type(right)) {
    if (type(left) === 'null') return true;
    return typeof left === 'string' ? left.toLowerCase() === right.toLowerCase() : left === right;
  }
  const number = value => {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number') return value;
    if (typeof value !== 'string') return NaN;
    if (value.trim() === '') return 0;
    try {
      const parsed = JSON.parse(value);
      return typeof parsed === 'number' ? parsed : NaN;
    } catch { return NaN; }
  };
  return number(left) === number(right);
}
function aggregateRuns(text, github, isCancelled) {
  const expression = text.match(/^    if: \$\{\{ (.+) \}\}$/mu)?.[1];
  assert.ok(expression);
  // GitHub string comparisons ignore case. Status functions are supplied by
  // GitHub, not by needs, event payload fields, runner placement or caller inputs.
  const evaluated = expression.replace(/([a-zA-Z][\w.]*) == ('[^']*'|true|false|[a-zA-Z][\w.]*)/gu, 'equal($1, $2)');
  return vm.runInNewContext(evaluated, {
    github, always: () => true, cancelled: () => isCancelled, equal: actionsEqual,
  }, { timeout: 1000 });
}
function aggregateResult(text, github, isCancelled, results) {
  if (!aggregateRuns(text, github, isCancelled)) return 'skipped';
  const env = text.match(/([A-Z_]+): \$\{\{ toJSON\(needs\) \}\}/u)?.[1];
  assert.ok(env);
  const programs = [...text.matchAll(/          node <<'NODE'\n([\s\S]*?)          NODE/gu)]
    .map(match => match[1].replace(/^          /gmu, ''))
    .filter(program => program.includes('process.env.' + env));
  assert.equal(programs.length, 1);
  try {
    vm.runInNewContext(programs[0], {
      require: name => { assert.equal(name, 'node:assert/strict'); return assert; },
      process: { env: { [env]: JSON.stringify(results) } }, console: { log() {} },
    }, { timeout: 1000 });
    return 'success';
  } catch {
    return 'failure';
  }
}

test('only the aggregates\' job if lines differ from the complete reviewed workflows plus the runtime retry, read-reference and compaction test selectors and main-only caches', () => {
  for (const workflow of cancellationWorkflows) {
    assert.equal(workflow.text.split(aggregateIf).length - 1, workflow.keys.length, workflow.file);
    for (const key of workflow.keys) {
      const text = workflow.text.split('\n  ' + key + ':\n')[1].split(/\n  [\w-]+:\n/u)[0];
      assert.ok(text.includes(aggregateIf + '\n'), key);
    }
    // The old guard is reconstructed literally; all routes, needs, inline gates,
    // permissions, concurrency, timeouts and step-level always cleanup stay exact.
    const budgetBaseline = withoutRustAgentTestChanges(workflow.file, withoutBrowserUiJobBudget(workflow.file, workflow.text));
    const original = withoutSharedPrerequisiteTimeout(workflow.file, withoutMainOnlyCaches(workflow.file, withoutCargoCacheCompilerKey(workflow.file, budgetBaseline))).replaceAll(aggregateIf, '    if: ${{ always() }}');
    assert.equal(createHash('sha256').update(original).digest('hex'), workflow.previousHash, workflow.file);
  }
});

test('only a cancelled canonical protected-main push can skip any of the aggregates', () => {
  for (const aggregate of cancellationAggregates)
    for (const repository of ['instafy-dev/instafy', 'someone/instafy'])
      for (const event_name of ['push', 'pull_request', 'workflow_dispatch', 'workflow_call', 'merge_group', 'pull_request_target', 'schedule'])
        for (const ref of ['refs/heads/main', 'refs/heads/topic', 'refs/pull/2/merge'])
          for (const ref_protected of [true, false, null, undefined])
            for (const isCancelled of [true, false]) {
              const github = { repository, event_name, ref, ref_protected };
              const shouldSkip = repository === 'instafy-dev/instafy' && event_name === 'push'
                && ref === 'refs/heads/main' && ref_protected === true && isCancelled;
              assert.equal(aggregateRuns(aggregate.text, github, isCancelled), !shouldSkip,
                aggregate.key + '/' + JSON.stringify({ github, isCancelled }));
            }
});

test('the predicate fixture models numeric coercion without mistaking it for typed GitHub context', () => {
  // ref_protected is a GitHub-owned BOOLEAN in real runs, not a caller input.
  // Unlike a strict JS mock, Actions would also consider synthetic 1/"1" true.
  const values = [
    [true, false], [false, true], [null, true], [undefined, true],
    [1, false], ['1', false], ['1.0', false], ['1e0', false],
    [0, true], ['0', true], ['', true], [' ', true],
    ['true', true], ['false', true], ['unknown', true],
    [[], true], [[1], true], [{}, true], [{ value: 1 }, true],
  ];
  for (const aggregate of cancellationAggregates) for (const [ref_protected, shouldRun] of values) {
    const github = { ...context('push'), ref_protected };
    assert.equal(aggregateRuns(aggregate.text, github, true), shouldRun, JSON.stringify(ref_protected));
    assert.equal(aggregateRuns(aggregate.text, github, false), true);
  }
});

test('missing context fields stay always-run and event payloads cannot supply workflow cancellation', () => {
  for (const aggregate of cancellationAggregates) {
    for (const field of ['repository', 'event_name', 'ref', 'ref_protected']) {
      const github = context('push'); delete github[field];
      for (const isCancelled of [false, true]) assert.equal(aggregateRuns(aggregate.text, github, isCancelled), true, field);
    }
    const github = { ...context('push'), event: { cancelled: true, workflow_run: { conclusion: 'cancelled' } } };
    assert.equal(aggregateRuns(aggregate.text, github, false), true);
    // Documented GitHub string equality is case-insensitive, not JS strict equality.
    assert.equal(aggregateRuns(aggregate.text, { ...github, repository: 'INSTAFY-DEV/INSTAFY', event_name: 'PUSH', ref: 'REFS/HEADS/MAIN' }, true), false);
  }
});

test('PR and manual cancellation retain exact fail-closed gates; uncancelled main rejects cancelled children too', () => {
  for (const aggregate of cancellationAggregates) {
    const children = aggregate.text.match(/    needs:\n((?:      - .+\n)+)/u)[1]
      .trim().split('\n').map(line => line.trim().slice(2));
    const success = Object.fromEntries(children.map(key => [key, { result: 'success' }]));
    const fixtures = [success];
    for (const child of children) {
      for (const result of ['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', '', 'Success', null])
        fixtures.push({ ...success, [child]: { result } });
      const missing = { ...success }; delete missing[child]; fixtures.push(missing);
    }
    fixtures.push(null, [], {}, { ...success, unexpected: { result: 'success' } });
    for (const event of ['pull_request', 'workflow_dispatch', 'push']) for (const isCancelled of [false, true]) {
      const github = context(event);
      for (const fixture of fixtures) {
        const expected = event === 'push' && isCancelled ? 'skipped' : fixture === success ? 'success' : 'failure';
        assert.equal(aggregateResult(aggregate.text, github, isCancelled, fixture), expected,
          aggregate.key + '/' + event + '/' + isCancelled + '/' + JSON.stringify(fixture));
      }
    }
  }
});

test('the required JavaScript identity is a strict aggregate, not a replacement context', () => {
  const aggregate = job('javascript');
  assert.match(aggregate, /^    name: JavaScript packages$/mu);
  const needs = aggregate.match(/    needs:\n((?:      - .+\n)+)/u)?.[1].trim().split('\n').map(line => line.trim().slice(2));
  assert.deepEqual(needs, lanes.map(lane => lane.key));
  assert.ok(aggregate.includes(aggregateIf + '\n'));
  assert.match(aggregate, /^    timeout-minutes: 5$/mu);
  assert.match(aggregate, /^    permissions: \{\}$/mu);
  assert.match(aggregate, /JAVASCRIPT_RESULTS: \$\{\{ toJSON\(needs\) \}\}/u);
  assert.doesNotMatch(aggregate, /uses:|checkout|continue-on-error|secrets\.|environment:|fetch\(/u);
});

test('the actual inline aggregate rejects failure, cancellation, skipped or missing children', () => {
  const program = javascript('javascript', 'Require every JavaScript lane to succeed');
  const success = Object.fromEntries(lanes.map(lane => [lane.key, { result: 'success', outputs: {} }]));
  const check = value => vm.runInNewContext(program, {
    require: name => { assert.equal(name, 'node:assert/strict'); return assert; },
    process: { env: { JAVASCRIPT_RESULTS: JSON.stringify(value) } }, console: { log() {} },
  }, { timeout: 1000 });
  assert.doesNotThrow(() => check(success));
  for (const lane of lanes) {
    for (const result of ['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', '', 'Success', null]) {
      assert.throws(() => check({ ...success, [lane.key]: { result } }), `${lane.key}/${result}`);
    }
    const missing = { ...success }; delete missing[lane.key]; assert.throws(() => check(missing));
  }
  for (const malformed of [{}, [], null, { ...success, unexpected: { result: 'success' } }]) assert.throws(() => check(malformed));
});

test('five selectors are independently default-off and use only exclusive per-job identities', () => {
  assert.equal((source.match(/vars\.CI_JAVASCRIPT_SELF_HOSTED/g) ?? []).length, 5);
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
  assert.equal(labels.size, 5);
});

test('public visibility, forks, different repositories and unsupported events retain hosted runners', () => {
  for (const item of jobs) {
    for (const event of ['workflow_dispatch', 'pull_request_target', 'merge_group', 'schedule', 'workflow_run', 'release']) {
      assert.equal(route(item.key, context(event), 'true'), 'ubuntu-latest');
    }
    for (const event of ['push', 'pull_request']) for (const mutate of [
      g => { g.repository = 'someone/instafy'; }, g => { g.event.repository.private = false; },
      ...(event === 'pull_request' ? [g => { g.event.pull_request.base.ref = 'topic'; },
        g => { g.event.pull_request.head.repo.fork = true; }, g => { g.event.pull_request.head.repo.full_name = 'someone/instafy'; },
        g => { g.event.pull_request.base.repo.full_name = 'someone/instafy'; }] : [g => { g.ref = 'refs/heads/topic'; }, g => { g.ref_protected = false; }]),
    ]) {
      const github = context(event); mutate(github); assert.equal(route(item.key, github, 'true'), 'ubuntu-latest');
    }
  }
});

test('every bounded child independently checks out and installs the same exact Node20 monorepo', () => {
  for (const lane of lanes) {
    const text = job(lane.key);
    assert.match(text, new RegExp(`^    name: ${lane.name}$`, 'mu'));
    assert.match(text, /^    timeout-minutes: 30$/mu);
    assert.doesNotMatch(text, /^    (?:if|needs|strategy|environment):|continue-on-error|secrets\./mu);
    assert.match(text, /actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803/u);
    const rootCheckout = step(lane.key, 'Checkout repository');
    const depth = lane.key === 'javascript-contracts' ? 2 : 1;
    assert.ok(rootCheckout.includes('          fetch-depth: ' + depth + '\n          submodules: false\n'));
    const fetch = step(lane.key, 'Fetch pinned Codex');
    assert.equal(fetch, '      - name: Fetch pinned Codex\n        run: bash scripts/checkout-pinned-codex.sh\n');
    assert.ok(text.indexOf(rootCheckout) < text.indexOf(fetch) && text.indexOf(fetch) < text.indexOf('Set up pnpm'));
    assert.doesNotMatch(text, /submodules: recursive|git submodule/u);
    assert.match(text, /persist-credentials: false/u);
    assert.match(text, /ref: \$\{\{ github\.sha \}\}/u);
    assert.match(text, /pnpm\/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1/u);
    assert.match(text, /node-version: "20"/u);
    assert.equal((text.match(/run: pnpm install --frozen-lockfile$/gmu) ?? []).length, 1);
    assert.doesNotMatch(step(lane.key, 'Install dependencies'), /--ignore-scripts|--filter/u);
    assert.match(text, /run: node --test scripts\/check-javascript-ci\.test\.mjs/u);
    assert.ok(text.indexOf('Qualify isolated JavaScript CI runner') < text.indexOf('Checkout repository'));
  }
});

test('all original migration and contract checks remain together including the real empty-database test', () => {
  const text = job('javascript-contracts');
  for (const filename of ['check-public-boundary-workflow', 'check-production-image-inputs', 'check-production-services-workflow',
    'check-public-release-workflows', 'check-changesets', 'verify-changeset-pack', 'lib/codexMachineAuthExpiry',
    'check-supabase-migrations', 'test-supabase-migrations-empty-db', 'ensure-supabase-postgres-image', 'check-self-host-compose']) {
    assert.equal(text.split(`scripts/${filename}.test.mjs`).length - 1, 1, filename);
    assert.ok(fs.existsSync(path.join(root, `scripts/${filename}.test.mjs`)));
  }
  for (const file of ['check-supabase-migrations', 'check-self-host-compose', 'ensure-supabase-postgres-image', 'test-supabase-migrations-empty-db']) {
    assert.equal(text.split(`node scripts/${file}.mjs`).length - 1, 1, file);
  }
  assert.match(text, /supabase-postgres-image-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-/u);
  assert.ok(text.indexOf('Ensure Supabase Postgres image') < text.indexOf('Apply public migrations to an empty database'));
});

test('the migration-image cache saves only from main, and every other ref restores the same entry first', () => {
  const pin = '55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
  const restore = step('javascript-contracts', 'Restore Supabase Postgres image cache without saving');
  const save = step('javascript-contracts', 'Restore Supabase Postgres image cache');
  assert.ok(restore.includes(`        uses: actions/cache/restore@${pin} # v6.1.0\n`));
  assert.ok(save.includes(`        uses: actions/cache@${pin} # v6.1.0\n`));
  // The same path and key address the same entry. Only the ref decides whether
  // this lane saves, so self-hosted main pushes keep their existing save.
  assert.equal(restore.split('        with:\n')[1], save.split('        with:\n')[1]);
  assert.match(save, /^          path: ~\/\.instafy-image-cache\n          key: supabase-postgres-image-/mu);
  for (const environment of ['self-hosted', 'github-hosted', '', 'unknown']) {
    for (const ref of CACHE_REFS) {
      const saves = cacheStepRuns(save, environment, ref);
      assert.equal(saves, ref === 'refs/heads/main', `${environment} ${ref}`);
      assert.equal(cacheStepRuns(restore, environment, ref), !saves, `${environment} ${ref}`);
    }
  }
  const text = job('javascript-contracts');
  assert.ok(text.indexOf(restore) < text.indexOf(save));
  assert.ok(text.indexOf(save) < text.indexOf('      - name: Ensure Supabase Postgres image\n'));
  assert.equal((text.match(/uses: actions\/cache(?:\/\w+)?@/gu) ?? []).length, 2);
});

test('the migration ordering check reads its base from the parents the contracts checkout keeps', () => {
  // A pull request's base is the first parent of GitHub's test merge, and a
  // merge group's base is the group commit's parent, so both need depth 2.
  assert.match(step('javascript-contracts', 'Checkout repository'), /^          fetch-depth: 2$/mu);
  assert.equal(step('javascript-contracts', 'Validate public migration ordering'),
    '      - name: Validate public migration ordering\n        run: node scripts/check-supabase-migrations.mjs --base-from-github-event\n');
});

test('contract tests added after the reviewed inventory run once, in the hosted contracts step', () => {
  const contracts = buildWorkflow.slice(buildWorkflow.indexOf('\n  javascript-contracts:\n') + 1).split(/\n  [\w-]+:\n/u)[0];
  const marker = '      - name: Test public migration and self-host contracts\n';
  const start = contracts.indexOf(marker);
  assert.ok(start >= 0);
  const end = contracts.indexOf('\n      - name: ', start + marker.length);
  const contractStep = contracts.slice(start, end < 0 ? contracts.length : end);
  assert.match(contractStep, /^        run: \|\n          node --test \\\n/mu);
  for (const file of ADDED_BUILD_CONTRACT_TESTS) {
    assert.equal(buildWorkflow.split(file).length - 1, 1, file);
    assert.equal(contractStep.split(addedBuildContractTestLine(file)).length - 1, 1, file);
    assert.ok(fs.existsSync(path.join(root, file)), file);
  }
});

test('the complete pre-split command inventory and working directories are unchanged', () => {
  // Reviewed inventory from build.yml at db5e0c1. Hash normalized run text plus
  // working-directory, not just command substrings that could hide new skips.
  const original = {
    'Fetch pinned Codex': '275a8a516ab3c7a7943ec09e6f9114ae592a66a60fc9282b66ba166b7d63fb32',
    'Install dependencies': 'e77ccc60f79964794528b62d01c6c28548ed751c0da9fb1ed7f94c1ed7e8ce17',
    // Reviewed addition: --base-from-github-event, which also fails a pull request or merge group whose
    // added migrations do not sort after its base's newest.
    'Validate public migration ordering': 'c560790634f670419b1bcda7da9a1533c3b06f0174d2320ce1d5ff3497daf7a2',
    // Reviewed addition: scripts/lib/localAuthorPseudonymKeys.test.mjs.
    'Test public migration and self-host contracts': 'da14771d8c781591dff8b01f4b7723901b1c621dadda1beadc4d3fb60a1c6814',
    'Ensure Supabase Postgres image': 'fcb66564f9c4cb18b6612898669e1f23c0c21328f9f69a0771e7b3980dfaf930',
    'Apply public migrations to an empty database': '945388b69cfddc6f588f366844e61ffecaee1106b92b3bb4e88d9f89902a395a',
    'Lint frontend': 'a23bfd0831c63f63e596b3d19225888a844d89f50bf043891c3c005b5b42480b',
    'Build frontend': 'a0c1e2b06183a6a4e579239c8e2dd3c478af5e3cf997731352d78b922010c4ef',
    'Test frontend': 'e9eda1215dd3971adc519c004a8098f14100da342c17fe7a4685200c0eb15047',
    'Test CLI package artifact': 'dc53d4deb7f3e7c8871633518a5ed275082e12e4735fa878399600f589d01356',
    'Validate provider contract package artifact': '70cfd1c44e4399e020c5a23459544c7e30820717e8b921ff814b963c4d8cb3c2',
    // Time comparisons run locally with explicit inputs.
    'Test CLI automations and time comparisons': '9339d862867de525f074f923b9d9549e99f33ecc5755825c248a2a1343e12f7e',
    'Test CLI git wrapper': '6fdd53c9d5a5af59ed4e4fc820e739f9122e3c252d16c3dd5e61f814ba6f1ee1',
    // Reviewed addition: the preview check suites, whose fail-closed rules need no browser.
    'Test CLI preview check': '137359ecfe1c8c525bc9346e6610c692e69ca7f97016387da8e114b11e5dacf6',
    // Reviewed addition: the bound-sites binder (packages/instafy-bind) and `instafy bind`.
    'Test bound-sites binder': '820efecc9ec5027b63e7856ec5bf0ab712c90294354b2eb41f91ac101f4f4cbc',
    // Reviewed addition: `instafy web read`, against a local fixture server and offline fixture files only.
    'Test CLI web read': 'e00dff87c3e04539a229cad90787ca9fdaa4fc3353ac10d96ebf8f4a8b59d1d6',
    // Reviewed addition: a preview card's picture (what a capture may load, Instafy's gate), local fixture servers only.
    'Test CLI preview pictures': '902e506aa784d5327eb79f9e1368b8882ed29e60f6c7cdccd51e34f5e8e16882',
    // Reviewed addition: `instafy web search` (its provider list, the fixture evals and reference search) and
    // `instafy web link`, on offline fixture files and test transports only.
    'Test CLI web search and link': 'c9bd4420ab9b7e09ea0f09c3b1109e3dd39ad94fc4fa0359605f57a0b1323de1',
    // Reviewed addition: `instafy mcp`, the MCP server a local coding agent starts, against local mock controllers only.
    'Test CLI MCP server': '8a027ab4e10da1982213143c705d4a389b4bba1860654e55b1e2f297be9f8f71',
    // Reviewed addition: `instafy login` and `logout` on the session a profile selects, and the session file a runtime agent re-reads, against local mock servers only.
    'Test CLI login profiles': '9e9eb5edfe207c4482ab85f55f1459fb7417094d30830e47c5cf13f881251ad4',
    // Runtime update tests use temporary binaries, a stand-in for Docker and a loopback controller.
    'Test CLI runtime updates': '8a5f665684cf79770621cb790e6de5e6984d0a1417032371c7783c98b5a71a67',
    // Reviewed addition: a space id from a flag, the environment or a folder's binding keeps every request on its route, against local mock controllers only.
    'Test CLI space ids in request paths': '03e41dc78890f5d215ef1bb2aef290628b42909ee0098ac1cc6e61d7ee631ad1',
    // Reviewed addition: the CLI's sign-in callback and its credentials, secrets, team, space invite, runtime token and git credential helper commands, against loopback mock servers only.
    'Test CLI account and team commands': '128bbab721610ac01ff00acb301ef2cb7bdbe47f55f8b178675035fdf5be43b3',
    // Reviewed addition: `instafy chat` and the conversation, conversation grep, history and support commands, against loopback mock servers only.
    'Test CLI chat, conversation and support commands': 'e7762e8b7c72ac57906cf428baa0014f12e0ac9b0cd2d557f18215c27609c614',
    // Reviewed addition: the agents and agent-grade commands, the agent-facing diagnostics and the CLI's command-line UX, against loopback mock servers only.
    'Test CLI agent commands and diagnostics': '6fe457d97c311325dc84c996cd41a839616854730def70c94806efdc079304da',
    // Reviewed addition: `instafy preview`, its preview server and which chat a page is written down with, against loopback servers only; the card picture's browser case uses Chrome when the runner has one and skips otherwise.
    'Test CLI preview server and space pages': 'b1c118213c73c407edc7acd398437cc98e1e81003a1a25f039b5a7b771d5f10f',
    // Reviewed addition: `instafy bind`'s page check against a local binder, in Chrome when the runner has one (it skips otherwise), against loopback servers only.
    'Test CLI bound site check in a browser': 'c524f275053d47d7d56da09139900d68cfb933157c16b64a2e89c3bf6983cac9',
    // Reviewed addition: space init, project defaults refresh, providers, the hardware serial commands and space recommendations, against loopback mock servers only.
    'Test CLI space setup, providers and hardware': '81cc4bed64e1597cc2d94f65e2359ee551d050e81ef8285334311075b5f622fc',
    // Reviewed addition: research settings and the shared research allowance, against local files and loopback servers only.
    'Test CLI research settings and allowance': '1e261b82897e840dcf353e732538f36169f969d5e835c1d7b81e0c94236e641c',
    // Reviewed addition: `instafy tunnel` and its detached and managed modes, against loopback servers only; the live tunnel suites stay manual (see below).
    'Test CLI tunnels against local servers': '144011cc23ce1d56e9cef748472b3018b233893472dd8411a819729d91c9d73f',
    'Build and test desktop runtime': '4404b931ad4c93454f1acb37955f5059b7f3df6ac9cf9ffa81e92d3306481e73',
    'Build and test desktop app': '189e65ceed9465ec56589e5b804be189a9adc623daf4f4f3cee05b4b846a5ba5',
  };
  const found = [];
  for (const lane of lanes) for (const part of job(lane.key).split('      - name: ').slice(1)) {
    const name = part.split('\n')[0];
    if (['Qualify isolated JavaScript CI runner', 'Verify JavaScript CI coverage and routing'].includes(name)) continue;
    const match = part.match(/^        run: (.*)(?:\n|$)/mu);
    if (!match) continue;
    assert.doesNotMatch(part, /^        (?:if|continue-on-error|timeout-minutes|env):/mu, name);
    const run = match[1] === '|'
      ? part.slice(match.index + match[0].length).split('\n').filter(line => line.startsWith('          ')).map(line => line.slice(10)).join('\n').trim()
      : match[1];
    const workingDirectory = part.match(/^        working-directory: (.*)$/mu)?.[1] ?? null;
    assert.equal(createHash('sha256').update(JSON.stringify({ run, workingDirectory })).digest('hex'), original[name], name);
    found.push(name);
  }
  assert.deepEqual(found.sort(), [...Object.keys(original), ...Array(3).fill('Install dependencies'), ...Array(3).fill('Fetch pinned Codex')].sort());
});

test('the full frontend, CLI, provider artifact and Desktop commands are preserved without filtering', () => {
  const commands = {
    'javascript-frontend': ['pnpm --filter @instafy/frontend lint', 'pnpm --filter @instafy/frontend build', 'pnpm --filter @instafy/frontend test:unit'],
    'javascript-cli': ['pnpm --filter @instafy/cli test:package', 'npm pack --dry-run --ignore-scripts', 'pnpm --filter @instafy/cli exec vitest run test/automations.e2e.spec.ts test/time.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/git-wrapper.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/local-site.spec.ts test/site-check.spec.ts', 'pnpm --filter @instafy/bind test', 'pnpm --filter @instafy/cli exec vitest run test/bind.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/web-read.spec.ts test/web-fixtures.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/preview-thumbnail.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/web-search.spec.ts test/web-search-eval.spec.ts test/web-compare-eval.spec.ts test/web-reference-search.spec.ts test/web-link.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/mcp.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/login-profile.e2e.spec.ts test/runtime-env.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/runtime-update-source.spec.ts test/runtime-auto-update.spec.ts test/runtime-auto-update.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/space-id-paths.e2e.spec.ts test/agent-settings.test.ts', 'pnpm --filter @instafy/cli exec vitest run test/credentials.e2e.spec.ts test/secrets-cli.e2e.spec.ts test/team.e2e.spec.ts test/space-invite.e2e.spec.ts test/runtime-token.e2e.spec.ts test/git-credential-helper.e2e.spec.ts test/login-callback.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/chat.e2e.spec.ts test/research.e2e.spec.ts test/research-plan.spec.ts test/conversation.e2e.spec.ts test/conversation-grep.e2e.spec.ts test/history.e2e.spec.ts test/support.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/agents.e2e.spec.ts test/agent-grade.spec.ts test/diagnostics.e2e.spec.ts test/cli-ux.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/preview.e2e.spec.ts test/preview-serve.spec.ts test/space-pages.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/bind-check-drawn.spec.ts','pnpm --filter @instafy/cli exec vitest run test/project-init.e2e.spec.ts test/project-defaults-refresh.e2e.spec.ts test/providers.e2e.spec.ts test/hardware.e2e.spec.ts test/recommendations.e2e.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/research-settings.test.ts test/web-budget.spec.ts', 'pnpm --filter @instafy/cli exec vitest run test/tunnel-cli.e2e.spec.ts test/tunnel-managed.e2e.spec.ts test/tunnel-server-address.spec.ts'],
    'javascript-desktop': ['pnpm --filter @instafy/desktop-runtime-agent build', 'pnpm --filter @instafy/desktop-runtime-agent exec vitest run', 'pnpm --filter @instafy/desktop-app test'],
  };
  for (const [key, list] of Object.entries(commands)) for (const command of list) {
    assert.equal(job(key).split(command).length - 1, 1, command);
    assert.equal(lanes.reduce((count, lane) => count + (job(lane.key).split(command).length - 1), 0), 1, command);
  }
  assert.match(step('javascript-cli', 'Validate provider contract package artifact'), /working-directory: packages\/provider-contract/u);
});

test('every CLI test file runs in a reviewed CLI step or is a named manual check', () => {
  // A new CLI test file runs nowhere until a reviewed step above names it. These need what the
  // hosted CLI job does not have, so they run by hand.
  const manual = {
    'test/tunnel-live.e2e.spec.ts': 'a live tunnel (pnpm --filter @instafy/cli test:live)',
    'test/runtime-tunnel.e2e.spec.ts': 'a real controller and tunnel broker (pnpm test:cli:tunnel:e2e)',
  };
  // The same files vitest's include (test/**/*.ts) collects, subfolders included.
  const testRoot = path.join(root, 'packages/instafy-cli');
  const files = fs.readdirSync(path.join(testRoot, 'test'), { recursive: true })
    .filter(name => name.endsWith('.ts')).map(name => `test/${name.split(path.sep).join('/')}`);
  const cli = job('javascript-cli');
  const named = file => (cli.match(new RegExp(` ${file.replaceAll('.', '\\.')}(?= |$)`, 'gmu')) ?? []).length;
  for (const file of files) assert.equal(named(file), file in manual ? 0 : 1, file);
  for (const file of Object.keys(manual)) assert.ok(files.includes(file), `${file} is named as manual but does not exist`);
  for (const [, file] of cli.matchAll(/ (test\/[\w./-]+\.ts)(?= |$)/gmu)) {
    assert.ok(fs.existsSync(path.join(testRoot, file)), `${file} is named by a CLI step but does not exist`);
  }
});

test('the Desktop test script installs the locked Electron binary once before node --test starts its file processes', () => {
  // Electron 42 and newer download the binary on the first require("electron").
  // node --test runs each file in its own process, and several Desktop test
  // files load dist modules that require it. Without one install first, those
  // processes extract into the same dist directory at once and fail with
  // "File exists (os error 17)" or "No such file or directory (os error 2)".
  const desktop = JSON.parse(fs.readFileSync(path.join(root, 'packages/desktop-app/package.json'), 'utf8'));
  assert.deepEqual(desktop.scripts.test.split('&&').map(part => part.trim()),
    ['pnpm build', 'install-electron', 'node --test test/*.test.mjs']);
  assert.equal(step('javascript-desktop', 'Build and test desktop app'),
    '      - name: Build and test desktop app\n        run: pnpm --filter @instafy/desktop-app test\n');
  // The package script is the only install path for this lane: no second
  // install step, unpinned download or install bypass.
  assert.doesNotMatch(job('javascript-desktop'),
    /install-electron|npx|pnpm dlx|electron@|ELECTRON_OVERRIDE_DIST_PATH|electron_use_remote_checksums|force_no_cache/u);
});

test('inline guest qualification rejects wrong identity and a non-ARM Linux Docker service', () => {
  for (const item of jobs) {
    const program = javascript(item.key, 'Qualify isolated JavaScript CI runner');
    const evaluate = (processOverride = {}, engine = { OSType: 'linux', Architecture: 'aarch64' }) => {
      const calls = [];
      vm.runInNewContext(program, { process: { platform: 'linux', arch: 'arm64', getuid: () => 503, versions: { node: '22.23.2' },
        env: { RUNNER_OS: 'Linux', RUNNER_ARCH: 'ARM64', INSTAFY_CI_JOB_ISOLATION: 'ephemeral' }, ...processOverride },
        require: name => name === 'node:assert/strict' ? assert : { execFileSync(file, args) {
          calls.push([file, args]); return file === 'docker' ? JSON.stringify(engine) : '';
        } },
      }, { timeout: 1000 });
      return calls;
    };
    assert.doesNotThrow(() => evaluate());
    const timeouts = evaluate().filter(([, args]) => args.at(-1) === 'timeout');
    assert.equal(timeouts.length, item.key === 'javascript' ? 0 : 1, item.key);
    for (const override of [{ platform: 'darwin' }, { arch: 'x64' }, { getuid: () => 0 }, { versions: { node: '20.20.2' } }, { env: {} },
      { env: { RUNNER_OS: 'Linux', RUNNER_ARCH: 'ARM64', INSTAFY_CI_JOB_ISOLATION: 'ephemeral', INSTAFY_ENV_DIR: '/inert' } }]) assert.throws(() => evaluate(override));
    if (item.key === 'javascript-contracts') {
      assert.ok(evaluate().some(([file]) => file === 'docker'));
      assert.throws(() => evaluate({}, { OSType: 'linux', Architecture: 'x86_64' }));
      assert.throws(() => evaluate({}, { OSType: 'windows', Architecture: 'arm64' }));
    }
  }
});
