import { withoutCargoCacheCompilerKey } from "./lib/cargoCacheCompilerKeyTestBaseline.mjs";
import { withoutManualCiRouting } from "./lib/manualCiRoutingTestBaseline.mjs";
import { assertMainOnlySave, assertNoPullRequestCacheSave, withoutMainOnlyCaches } from "./lib/mainOnlyCacheTestBaseline.mjs";
import { CONTROLLER_DB_GATE, CONTROLLER_DB_PATHS, MERGE_GROUP_TRIGGER, withoutMergeQueue } from "./lib/mergeQueueTestBaseline.mjs";
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const jobs = [
  { file: 'controller-db-tests.yml', key: 'controller-db-tests', label: 'public-controller-db', name: 'Controller database tests', minutes: 30 },
  { file: 'auth-email.yml', key: 'auth-email', label: 'public-auth-email', name: 'signup -> email -> activate', minutes: 25 },
];
const raw = job => fs.readFileSync(path.join(root, '.github/workflows', job.file), 'utf8');
// The reviewed workflows: Controller DB's relevance job, merge-group trigger
// and removed paths filter have their own exact inverse, tested below.
const source = job => withoutManualCiRouting(job.file, withoutMergeQueue(job.file, raw(job)));
function step(job, name, text = source(job)) {
  const marker = `      - name: ${name}\n`, start = text.indexOf(marker);
  assert.ok(start >= 0, `missing ${job.file}/${name}`);
  const end = text.indexOf('\n      - name: ', start + marker.length);
  return text.slice(start, end < 0 ? text.length : end);
}
function context(event) {
  return { repository: 'instafy-dev/instafy', repository_id: '1309636737', run_id: '1001', run_attempt: '2',
    event_name: event, ref: event === 'pull_request' ? 'refs/pull/3/merge' : 'refs/heads/main', ref_protected: event !== 'pull_request',
    event: { repository: { private: true }, ...(event === 'pull_request' ? { pull_request: {
      base: { ref: 'main', repo: { full_name: 'instafy-dev/instafy' } },
      head: { repo: { full_name: 'instafy-dev/instafy', fork: false } },
    } } : {}) } };
}
function select(job, github, enabled = '') {
  const expression = source(job).match(/^    runs-on: >-\n((?:      .*\n)+)/mu)?.[1].trim().replace(/^\$\{\{\s*|\s*\}\}$/gu, '');
  assert.ok(expression);
  assert.doesNotMatch(expression, /github\.job|matrix\.|inputs\./u);
  const selected = vm.runInNewContext(expression.replace(/([a-zA-Z][\w.]*) == ('[^']*'|true|false|[a-zA-Z][\w.]*)/gu, 'equal($1, $2)'), {
    github, vars: { CI_DATABASE_SELF_HOSTED: enabled, CI_RUNNER_MODE: 'self-hosted', CI_BOOTSTRAP_SELF_HOSTED: 'true',
      CI_EXPANDED_SELF_HOSTED: 'true', CI_JAVASCRIPT_SELF_HOSTED: 'true', CI_RUST_SELF_HOSTED: 'true' },
    equal: (a, b) => typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b,
    fromJSON: JSON.parse,
    format: (value, ...args) => value.replace(/\{\{|\}\}|\{(\d+)\}/gu,
      (match, index) => match === '{{' ? '{' : match === '}}' ? '}' : String(args[index])),
  }, { timeout: 1000 });
  return JSON.parse(JSON.stringify(selected));
}

test('database routing is independently default-off and binds each exact run, attempt and job', () => {
  for (const job of jobs) for (const event of ['pull_request', 'push']) {
    const github = context(event), trust = event === 'push' ? 'main' : 'pr';
    for (const value of ['', 'false', '0', 'self-hosted', 'unknown', ' true', 'true\n']) assert.equal(select(job, github, value), 'ubuntu-latest');
    for (const value of ['true', 'TRUE']) assert.deepEqual(select(job, github, value), {
      group: `org/instafy-ci-${trust}`,
      labels: ['self-hosted', 'Linux', 'ARM64', `instafy-ci-bootstrap-1309636737-1001-2-${job.label}`, `instafy-ci-trust-${trust}`],
    });
    for (const field of ['repository_id', 'run_id', 'run_attempt']) {
      assert.notEqual(select(job, { ...github, [field]: '999' }, 'true').labels[3], select(job, github, 'true').labels[3]);
    }
  }
  assert.notEqual(select(jobs[0], context('push'), 'true').labels[3], select(jobs[1], context('push'), 'true').labels[3]);
});

test('public repositories, forks, unprotected refs and unsupported events stay hosted', () => {
  for (const job of jobs) {
    for (const event of ['workflow_dispatch', 'merge_group', 'pull_request_target', 'schedule', 'workflow_run', 'release']) {
      assert.equal(select(job, context(event), 'true'), 'ubuntu-latest');
    }
    for (const event of ['pull_request', 'push']) for (const mutate of [
      g => { g.repository = 'other/repo'; }, g => { g.event.repository.private = false; },
      ...(event === 'pull_request' ? [g => { g.event.pull_request.base.ref = 'topic'; },
        g => { g.event.pull_request.base.repo.full_name = 'other/repo'; },
        g => { g.event.pull_request.head.repo.full_name = 'other/repo'; }, g => { g.event.pull_request.head.repo.fork = true; }]
        : [g => { g.ref = 'refs/heads/topic'; }, g => { g.ref_protected = false; }]),
    ]) {
      const github = context(event); mutate(github); assert.equal(select(job, github, 'true'), 'ubuntu-latest');
    }
    const pr = context('pull_request'); pr.ref = 'refs/heads/main'; pr.ref_protected = true;
    assert.equal(select(job, pr, 'true').group, 'org/instafy-ci-pr');
  }
});

test('only two unchanged check identities opt in, with existing timeouts and read-only source access', () => {
  for (const file of fs.readdirSync(path.join(root, '.github/workflows')).filter(name => /\.ya?ml$/u.test(name))) {
    const value = withoutManualCiRouting(file, fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8'));
    assert.equal((value.match(/vars\.CI_DATABASE_SELF_HOSTED/g) ?? []).length, jobs.filter(job => job.file === file).length);
  }
  for (const job of jobs) {
    const text = source(job);
    assert.ok(text.includes(`\n  ${job.key}:\n    name: ${job.name}\n`));
    assert.match(text, new RegExp(`^    timeout-minutes: ${job.minutes}$`, 'mu'));
    assert.match(text, /^permissions:\n  contents: read$/mu);
    assert.match(text, /cancel-in-progress: true/u);
    assert.doesNotMatch(text, /secrets\.|continue-on-error|environment:|permissions:.*write|\bneeds:|strategy:/u);
    assert.match(step(job, 'Checkout repository'), /persist-credentials: false\n          ref: \$\{\{ github\.sha \}\}/u);
    assert.match(text, /node-version: "20"\n          cache: "pnpm"/u);
    assert.match(text, /scripts\/check-database-ci-routing\.test\.mjs/u);
    assert.match(step(job, 'Verify database CI routing contracts'), /run: node --test scripts\/check-database-ci-routing\.test\.mjs/u);
    assert.match(step(job, 'Stop local Supabase'), /if: always\(\)\n        run: pnpm supabase:down \|\| true/u);
    assert.doesNotMatch(step(job, 'Install dependencies'), /--ignore-scripts|--filter/u);
  }
  assert.match(step(jobs[0], 'Checkout repository'), /submodules: recursive/u);
  assert.doesNotMatch(step(jobs[1], 'Checkout repository'), /submodules:/u);
});

test('all original workload commands retain exact bytes, full test coverage and local stack modes', () => {
  // SHA256 of run text from e9da3af6, excluding adjacent comments, not merely a substring check.
  const sharedInstall = '96929d7007ed95509cb2d28e4f6bfbf07f665e0b6cfbf51f3605fbca56b068ce';
  const up = 'c9b184b6ad4a16effe3188e1b0cac0af822017701bc637558af03906503b01ab';
  const down = '772ea972c99c56cb90b0c78df36d9f4a16b7745369b4710b5f3481d0a40174f3';
  const inventories = [
    { 'Set up stable Rust': 'd7910daeee1055bac7de36f01d2e2e0657002cdc973b046a310bf2f7ad849218',
      'Install dependencies': sharedInstall, 'Start Supabase Postgres and apply migrations': up,
      'Run controller test suite': 'fbf5457a646d4a9bdc56723325bc01db34be405a34b7026b1d3d31955d0ef719' },
    { 'Install dependencies': sharedInstall, 'Verify Supabase CLI': 'b9726eed7f00409ea9e0ccc51796b09d43b0e7ee3213adadcbb4d7926f1d61ed',
      'Ensure no stale Supabase stack': down, 'Start local Supabase (GoTrue + mail catcher)': up,
      'Run auth email smoke (signup -> email -> activate)': '8a9431ec0d2a8f1e46471aac749a077c9bf08345fa3b25f421d53c11939d0a52', 'Stop local Supabase': down },
  ];
  for (const [index, inventory] of inventories.entries()) for (const [name, expected] of Object.entries(inventory)) {
    const job = jobs[index];
    const text = step(job, name, withoutCargoCacheCompilerKey(job.file, source(job)));
    const tail = text.slice(text.indexOf('\n        run:'));
    const run = tail.split('\n').filter((line, n) => n === 0 || line.startsWith('        run:') || line.startsWith('          ')).join('\n').trim();
    assert.equal(createHash('sha256').update(run).digest('hex'), expected, `${jobs[index].key}/${name}`);
  }
  assert.match(step(jobs[0], 'Start Supabase Postgres and apply migrations'), /SUPABASE_DATABASE_ONLY: "1"/u);
  assert.match(source(jobs[0]), /TEST_DATABASE_URL: postgresql:\/\/postgres:postgres@127\.0\.0\.1:54322\/postgres/u);
  assert.doesNotMatch(source(jobs[1]), /SUPABASE_DATABASE_ONLY|--exclude|--ignore-health-check/u);
});

test('Auth opts into only the fixed five-service profile and changes to either helper trigger its complete workload', () => {
  assert.match(step(jobs[1], 'Start local Supabase (GoTrue + mail catcher)'), /env:\n          SUPABASE_AUTH_ONLY: "1"\n        run: pnpm supabase:up/u);
  assert.equal((source(jobs[1]).match(/SUPABASE_AUTH_ONLY/g) ?? []).length, 1);
  assert.doesNotMatch(source(jobs[0]), /SUPABASE_AUTH_ONLY/u);
  const block = (job, trigger) => source(job).split(`  ${trigger}:\n`)[1].split(/^  \w/mu)[0];
  for (const file of ['scripts/lib/supabaseStartMode.mjs', 'scripts/lib/supabaseStartMode.test.mjs',
    'scripts/lib/supabaseSerialPull.mjs', 'scripts/lib/supabaseSerialPull.test.mjs',
    // supabase-stack.mjs runs the GHCR image-mirror prefetch before every start.
    'scripts/lib/supabaseImageMirror.mjs', 'scripts/lib/supabaseImageMirror.test.mjs', 'supabase/image-mirror.lock.json']) {
    assert.ok(fs.existsSync(path.join(root, file)), file);
    for (const trigger of ['pull_request', 'push']) {
      assert.ok(block(jobs[1], trigger).includes(`      - "${file}"`), `${trigger} must include ${file}`);
    }
  }
  // Controller DB runs on every main push; its pull requests and merge groups
  // follow the database-only startup helpers (the lock is covered by supabase/**).
  for (const file of ['scripts/lib/supabaseStartMode.mjs', 'scripts/lib/supabaseSerialPull.mjs', 'scripts/lib/supabaseImageMirror.mjs', 'supabase/**']) {
    assert.ok(relevancePatterns().includes(file), `controller relevance must include ${file}`);
  }
});

function jobSection(text, key) {
  const blocks = text.split(`\n  ${key}:\n`);
  assert.equal(blocks.length, 2, `missing or repeated job ${key}`);
  return `  ${key}:\n` + blocks[1].split(/\n  [\w-]+:\n/u)[0];
}
// A step's literal env block and its run script as bash receives it.
function parsedStep(text, name) {
  const start = text.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `missing step ${name}`);
  const end = text.indexOf('\n      - name: ', start + 1);
  const value = text.slice(start, end < 0 ? text.length : end);
  const env = {};
  for (const line of (value.match(/\n        env:\n((?:          .*\n)+)/u)?.[1] ?? '').split('\n').filter(Boolean)) {
    const [, key, expression] = line.match(/^          ([A-Z][A-Z0-9_]*): (.*)$/u);
    env[key] = expression;
  }
  const marker = '\n        run: |\n';
  assert.ok(value.includes(marker), `${name} has no run script`);
  const run = value.slice(value.indexOf(marker) + marker.length).split('\n')
    .filter(line => line === '' || line.startsWith('          ')).map(line => line.slice(10)).join('\n');
  return { text: value, env, run, if: value.match(/^        if: (.*)$/mu)?.[1] };
}
const relevanceStep = () => parsedStep(jobSection(raw(jobs[0]), 'changes'), 'Decide whether the database tests apply');
const guardStep = () => parsedStep(jobSection(raw(jobs[0]), 'controller-db-tests'), 'Require a completed relevance decision');
function relevancePatterns() {
  const list = relevanceStep().run.match(/^patterns=\(\n((?:  "[^"\n]+"\n)+)\)$/mu)?.[1];
  assert.ok(list, 'the relevance step lists its patterns as one bash array');
  return list.split('\n').filter(Boolean).map(line => line.trim().slice(1, -1));
}
// Evaluates a workflow expression the way Actions does for these operands:
// missing properties are null, && / || return an operand, and strings
// compare case-insensitively.
function expression(value, context) {
  const body = value.match(/^\$\{\{ (.+) \}\}$/u)?.[1];
  if (body === undefined) return value;
  const js = body.replace(/\b(github|needs)((?:\.[\w-]+)+)/gu, (_, head, rest) => head + rest.replaceAll('.', '?.'))
    .replace(/([\w?.]+) ([!=])= ('[^']*')/gu, (_, operand, operator, literal) => `${operator === '!' ? '!' : ''}equal(${operand}, ${literal})`);
  assert.doesNotMatch(js, /[!=]=/u, 'only comparisons with a literal are modelled');
  const equal = (a, b) => typeof a === 'string' ? a.toLowerCase() === b.toLowerCase() : false;
  const result = vm.runInNewContext(js, { ...context, equal }, { timeout: 1000 });
  return typeof result === 'boolean' ? result : result === undefined || result === null ? '' : String(result);
}

test('every pull request and merge group runs Controller DB, and its required job always reports', () => {
  const text = raw(jobs[0]);
  // No workflow-level paths, branch or type filter: GitHub starts a run for
  // every pull request and queued group, so the check is never left pending.
  assert.equal(text.slice(text.indexOf('\non:\n') + 1, text.indexOf('\n\nconcurrency:\n') + 1),
    'on:\n  pull_request:\n  push:\n    branches:\n      - main\n' + MERGE_GROUP_TRIGGER + '  workflow_dispatch:\n');
  assert.doesNotMatch(text, /^ {4}paths(?:-ignore)?:/mu);
  assert.doesNotMatch(text, /secrets\.|github\.token|continue-on-error|permissions:.*write/u);
  assert.deepEqual([...text.slice(text.indexOf('\njobs:\n')).matchAll(/^  ([\w-]+):$/gmu)].map(match => match[1]),
    ['changes', 'controller-db-tests']);
  const job = jobSection(text, 'controller-db-tests');
  assert.ok(job.startsWith('  controller-db-tests:\n    name: Controller database tests\n    needs: changes\n'));
  assert.equal(job.match(/^    if: (.+)$/mu)?.[1], CONTROLLER_DB_GATE);
  // The guard runs first, before the self-hosted qualification and checkout.
  assert.equal(job.match(/^      - name: (.+)$/mu)?.[1], 'Require a completed relevance decision');
  assert.equal(guardStep().if, 'always()');
  // The relevance job is hosted, keeps the workflow's read-only contents
  // permission, gets no secrets and runs no checked-out code: one pinned
  // checkout without persisted credentials, then git alone.
  const changes = jobSection(text, 'changes');
  assert.match(changes, /^    runs-on: ubuntu-latest$/mu);
  assert.doesNotMatch(changes, /secrets\.|vars\.|github\.token|permissions:|self-hosted|continue-on-error|environment:/u);
  assert.equal((text.match(/^permissions:\n  contents: read\n/gmu) ?? []).length, 1);
  assert.equal((text.match(/permissions:/gu) ?? []).length, 1);
  assert.deepEqual([...changes.matchAll(/^ +uses: (.+)$/gmu)].map(match => match[1]),
    ['actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6']);
  assert.match(changes, /^          persist-credentials: false$/mu);
  const decide = relevanceStep();
  assert.deepEqual(Object.keys(decide.env), ['BASE_SHA', 'HEAD_SHA']);
  assert.doesNotMatch(decide.run, /\b(?:node|pnpm|npx|npm|curl|wget|gh|eval|source)\b|\.\/|\buses:/u);
  assert.deepEqual([...decide.run.matchAll(/\bgit (\S+)/gu)].map(match => match[1]), ['cat-file', 'diff']);
  // The pattern list is exactly the reviewed pull_request paths filter, which
  // the inverse restores and the whole-workflow hash below pins.
  const reviewed = source(jobs[0]).split('  pull_request:\n    paths:\n')[1].split('  push:\n')[0];
  assert.deepEqual(relevancePatterns(), reviewed.split('\n').filter(Boolean).map(line => line.match(/^      - "([^"]+)"$/u)[1]));
  assert.deepEqual(relevancePatterns(), CONTROLLER_DB_PATHS);
});

test('database and Public Build checks isolate merge groups and cancel superseded pull request and main runs', () => {
  // Database tests use the group's own queue ref. Public Build uses its SHA
  // so the protected-main image coordinator can queue behind it.
  assert.match(raw(jobs[0]), /^concurrency:\n  group: controller-db-tests-\$\{\{ github\.ref \}\}\n  cancel-in-progress: true\n/mu);
  assert.match(fs.readFileSync(path.join(root, '.github/workflows/build.yml'), 'utf8'),
    /^concurrency:\n  group: public-build-\$\{\{ github\.event_name == 'merge_group' && github\.sha \|\| github\.ref \}\}\n  cancel-in-progress: \$\{\{ github\.event_name != 'merge_group' \}\}\n/mu);
});

test('the database job is skipped only by a successful negative decision, never by a missing or cancelled one', () => {
  const runs = (result, relevant, cancelled) =>
    expression(CONTROLLER_DB_GATE, { needs: { changes: { result, outputs: { relevant } } }, cancelled: () => cancelled });
  const guard = guardStep();
  const passes = (result, relevant) => childProcess.spawnSync('bash', ['-c', guard.run], { encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(guard.env).map(([key, value]) =>
      [key, expression(value, { needs: { changes: { result, outputs: { relevant } } } })])) } }).status === 0;
  for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
    for (const relevant of ['true', 'false', '', undefined, 'TRUE', 'FALSE', 'yes']) {
      // Only a successful decision that nothing listed changed skips the job.
      assert.equal(runs(result, relevant, false), !(result === 'success' && relevant?.toLowerCase() === 'false'), `${result}/${relevant}`);
      // A cancellation re-evaluates the gate: a started database run after a
      // successful decision is cancelled; a missing decision still starts the
      // job so its guard fails it rather than leaving a skipped check.
      assert.equal(runs(result, relevant, true), result !== 'success', `${result}/${relevant} cancelled`);
      // The guard lets the database steps run only after a positive decision.
      assert.equal(passes(result, relevant), result === 'success' && relevant === 'true', `${result}/${relevant} guard`);
    }
  }
});

test('the relevance decision runs git over the pull request or group diff and only the listed paths', () => {
  const decide = relevanceStep();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-db-relevance-'));
  const env = { PATH: process.env.PATH, HOME: dir, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => childProcess.execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: dir, env, encoding: 'utf8', timeout: 10_000 }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = (from, change) => {
    git('checkout', '-q', '--detach', from);
    change();
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const outputs = path.join(dir, '.git', 'github-output');
  const run = github => {
    fs.writeFileSync(outputs, '');
    const values = Object.fromEntries(Object.entries(decide.env).map(([key, value]) => [key, expression(value, { github })]));
    const result = childProcess.spawnSync('bash', ['-c', decide.run], { cwd: dir, encoding: 'utf8', timeout: 10_000,
      env: { ...env, ...values, GITHUB_EVENT_NAME: github.event_name, GITHUB_OUTPUT: outputs } });
    return { ...result, output: fs.readFileSync(outputs, 'utf8') };
  };
  const relevant = github => {
    const result = run(github);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.output, /^relevant=(?:true|false)\n$/u);
    return result.output === 'relevant=true\n';
  };
  const pull = (base, head) => ({ event_name: 'pull_request', event: { pull_request: { base: { sha: base }, head: { sha: head } } } });
  const group = (base, head) => ({ event_name: 'merge_group', event: { merge_group: { base_sha: base, head_sha: head } } });
  // One file under every listed pattern, plus near misses that must not match.
  const files = CONTROLLER_DB_PATHS.map(pattern => pattern.replace(/\*\*$/u, 'nested/file.txt'));
  const nearMisses = ['docs/Testing.md', 'packages/runtime-controller-extra/src/lib.rs', 'scripts/test-controller.mjs.bak',
    'scripts/lib/other.mjs', 'nested/supabase/config.toml', 'packages/frontend/supabase/x.ts'];
  try {
    git('init', '-q', '-b', 'main');
    for (const file of [...files, ...nearMisses]) write(file, 'base\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    for (const file of files) {
      const head = commit(base, () => write(file, 'changed\n'));
      assert.equal(relevant(pull(base, head)), true, file);
      assert.equal(relevant(group(base, head)), true, file);
      // Removing or moving a listed file out of its pattern is a change too.
      assert.equal(relevant(pull(base, commit(base, () => git('rm', '-q', file)))), true, `${file} removed`);
      assert.equal(relevant(pull(base, commit(base, () => git('mv', file, 'docs/moved.txt')))), true, `${file} moved`);
    }
    for (const file of nearMisses) {
      const head = commit(base, () => write(file, 'changed\n'));
      assert.equal(relevant(pull(base, head)), false, file);
      assert.equal(relevant(group(base, head)), false, file);
    }
    // A pull request is compared with its merge base, as the paths filter did:
    // controller changes that reached main after the branch point do not count.
    const main = commit(base, () => write('supabase/nested/file.txt', 'main\n'));
    const docs = commit(base, () => write('docs/Testing.md', 'topic\n'));
    assert.equal(relevant(pull(main, docs)), false);
    assert.equal(relevant(pull(main, commit(docs, () => write('scripts/test-controller.mjs', 'topic\n')))), true);
    // A group is compared with its parent, including every pull request queued in it.
    const queued = commit(commit(main, () => write('docs/Testing.md', 'first\n')), () => write('packages/runtime-controller/nested/file.txt', 'second\n'));
    assert.equal(relevant(group(main, queued)), true);
    assert.equal(relevant(group(main, commit(main, () => write('docs/Testing.md', 'queued\n')))), false);
    // Push and manual runs always run the database tests without comparing anything.
    for (const event_name of ['push', 'workflow_dispatch']) assert.equal(relevant({ event_name, event: {} }), true, event_name);
    // A missing or malformed commit fails the decision without an output.
    for (const github of [pull('f'.repeat(40), docs), group(main, 'f'.repeat(40)), pull('main', docs), group('', docs), pull(main, `${docs} `)]) {
      const result = run(github);
      assert.notEqual(result.status, 0, JSON.stringify(github));
      assert.equal(result.output, '', JSON.stringify(github));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function preflight(job, mutate = () => {}, missing) {
  const text = step(job, 'Qualify isolated database CI runner');
  assert.match(text, /if: runner.environment == 'self-hosted'\n        shell: bash/u);
  assert.ok(source(job).indexOf(text) < source(job).indexOf('      - name: Checkout repository'));
  const program = text.match(/          node <<'NODE'\n([\s\S]*?)          NODE/u)?.[1].replace(/^          /gmu, '');
  assert.ok(program);
  const state = { process: { platform: 'linux', arch: 'arm64', getuid: () => 503, versions: { node: '22.23.2' },
    env: { RUNNER_OS: 'Linux', RUNNER_ARCH: 'ARM64', INSTAFY_CI_JOB_ISOLATION: 'ephemeral' } }, engine: { OSType: 'linux', Architecture: 'aarch64' } };
  mutate(state); const calls = [];
  vm.runInNewContext(program, { process: state.process, require(name) {
    if (name === 'node:assert/strict') return assert;
    assert.equal(name, 'node:child_process');
    return { execFileSync(file, args, options) {
      calls.push({ file, args: Array.from(args) });
      if (file === '/bin/bash') { assert.equal(options.timeout, 1000); if (args[3] === missing) throw Error('tool missing'); }
      else if (file === 'pkg-config') { assert.deepEqual(Array.from(args), ['--exists', 'openssl']); if (missing === 'openssl') throw Error('OpenSSL missing'); }
      else { assert.equal(file, 'docker'); assert.deepEqual(Array.from(args), ['info', '--format', '{{json .}}']); assert.equal(options.timeout, 10000); return JSON.stringify(state.engine); }
      return '';
    } };
  } }, { timeout: 1000 });
  return calls;
}

test('native preflight checks actual template tools and the real ARM Docker engine before checkout', () => {
  for (const job of jobs) {
    const tools = ['bash', 'git', 'curl', 'tar', 'sha256sum', 'unzip', 'docker',
      ...(job.key === 'controller-db-tests' ? ['rustup', 'cc', 'c++', 'make', 'pkg-config'] : [])];
    assert.deepEqual(preflight(job).filter(call => call.file === '/bin/bash').map(call => call.args[3]), tools);
    for (const tool of tools) assert.throws(() => preflight(job, undefined, tool));
    for (const mutate of [s => { s.process.platform = 'darwin'; }, s => { s.process.arch = 'x64'; }, s => { s.process.getuid = () => 0; },
      s => { s.process.versions.node = '20.20.2'; }, s => { s.process.env.RUNNER_ARCH = 'X64'; }, s => { s.process.env.RUNNER_OS = 'macOS'; },
      s => { delete s.process.env.INSTAFY_CI_JOB_ISOLATION; }, s => { s.process.env.INSTAFY_ENV_DIR = '/inert'; },
      s => { s.engine.OSType = 'windows'; }, s => { s.engine.Architecture = 'x86_64'; }]) assert.throws(() => preflight(job, mutate));
  }
  assert.throws(() => preflight(jobs[0], undefined, 'openssl'));
  assert.doesNotMatch(source(jobs[0]), /command -v (?:clang|lld|cmake|protoc)|apt-get/u);
});

test('controller Cargo cache keys include OS, architecture, lockfile and installed compiler', () => {
  const cache = step(jobs[0], 'Cache controller Cargo dependencies and build');
  assert.match(cache, /actions\/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/u);
  assert.deepEqual(cache.match(/^          key: .*$/gmu), [
    "          key: controller-db-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('packages/runtime-controller/Cargo.lock') }}-${{ steps.rustc.outputs.fingerprint }}",
  ]);
  assert.doesNotMatch(cache.replace("        if: runner.environment == 'github-hosted' && github.ref == 'refs/heads/main'\n", ''),
    /restore-keys:|enableCrossOsArchive|\.env|credentials/u);
  assert.ok(cache.includes('          path: |\n            ~/.cargo/registry/index\n            ~/.cargo/registry/cache\n'
    + '            ~/.cargo/git/db\n            packages/runtime-controller/target\n          key: '));
  assert.match(source(jobs[0]), /CARGO_BUILD_JOBS: "2"/u);
  assert.doesNotMatch(source(jobs[1]), /rustup|cargo |actions\/cache@|apt-get/u);
  const proto = fs.readFileSync(path.join(root, 'packages/runtime-contracts/build.rs'), 'utf8');
  assert.match(proto, /protoc_bin_vendored::protoc_bin_path\(\)/u);
});

test('controller compiler cache saves only from hosted main, restores only elsewhere, and all other workflow bytes remain exact', () => {
  const text = source(jobs[0]);
  const restore = step(jobs[0], 'Restore compiler cache without saving');
  const hosted = step(jobs[0], 'Cache controller Cargo dependencies and build');
  assert.match(restore, /^        uses: actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6\.1\.0$/mu);
  assert.match(hosted, /^        uses: actions\/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6\.1\.0$/mu);
  const inputs = value => value.match(/        with:\n(?:          .+\n)+/u)?.[0];
  assert.ok(inputs(restore)); assert.equal(inputs(restore), inputs(hosted));
  assertMainOnlySave(restore, hosted, jobs[0].file);
  assert.equal((text.match(/uses: actions\/cache(?:\/\w+)?@/gu) ?? []).length, 2);
  assert.doesNotMatch(text, /actions\/cache\/save@|continue-on-error|save-always|lookup-only/u);
  assert.equal(assertNoPullRequestCacheSave(text, jobs[0].file), 1);
  // Reverse the compiler key, main-only saves and restore-only split in order.
  const reviewed = withoutMainOnlyCaches(jobs[0].file, withoutCargoCacheCompilerKey(jobs[0].file, text));
  const previousRestore = step(jobs[0], 'Restore compiler cache without saving', reviewed);
  const previousHosted = step(jobs[0], 'Cache controller Cargo dependencies and build', reviewed);
  const normalized = reviewed.replace(previousRestore + '\n', '').replace(previousHosted,
    previousHosted.replace("        if: runner.environment == 'github-hosted'\n", ''));
  // Complete controller-db-tests.yml at combined source 2ef4dde: same Cargo,
  // migrations, stack lifecycle, permissions, routing and resource limits.
  // Its pull_request paths additionally list the serial-pull and GHCR
  // image-mirror startup helpers, bound by the Auth/helper routing test above.
  assert.equal(createHash('sha256').update(normalized).digest('hex'),
    'ea18dd18cf6547c0c5189f61f6cef9c7593358221d3758250a00db2fdce312c6');
});
