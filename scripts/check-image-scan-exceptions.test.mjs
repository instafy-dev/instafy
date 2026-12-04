import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { SCAN_EXCEPTIONS_FILE } from "./image-scan-report.mjs";

// docker/image-scan-exceptions.yaml relaxes the image scan: a finding listed
// there no longer fails it. These tests keep that narrow. Every entry names
// one advisory, exact files, an expiry and a reason, nothing else is in the
// file, and every Trivy command in the workflows reads this one file from a
// checkout of the commit it scans.

const root = path.resolve(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

// The file is read as text, one known line shape at a time, the way the other
// workflow tests read YAML. Trivy ignores a key it does not know, so a
// misspelt "paths" would cover every file and a misspelt "expired_at" would
// never expire: anything but the exact shape below fails here.
function exceptions(text) {
  const body = `${text.split("\n").filter((line) => line.trim() !== "" && !/^ *#/u.test(line)).join("\n")}\n`;
  if (body === "vulnerabilities: []\n") return [];
  assert.ok(body.startsWith("vulnerabilities:\n"), 'the file holds one list, "vulnerabilities", and nothing before it');
  const shape = /  - id: (\S+)\n    paths:\n((?:      - \S+\n)+)    expired_at: (\S+)\n    statement: "([^"\\\n]*)"\n/uy;
  const entries = [];
  shape.lastIndex = "vulnerabilities:\n".length;
  while (shape.lastIndex < body.length) {
    const rest = body.slice(shape.lastIndex, shape.lastIndex + 200);
    const match = shape.exec(body);
    assert.ok(match, `not an entry of exactly id, paths, expired_at and a quoted statement: ${JSON.stringify(rest)}`);
    entries.push({ id: match[1], paths: match[2].split("\n").filter(Boolean).map((line) => line.slice("      - ".length)),
      expiredAt: match[3], statement: match[4] });
  }
  assert.ok(entries.length > 0, 'an empty list is written "vulnerabilities: []"');
  return entries;
}

const advisoryId = /^(?:CVE-\d{4}-\d{4,}|GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})$/u;

// The rules of docs/Testing.md, "Image scan exceptions", for parsed entries.
function assertRules(entries) {
  assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length, "an advisory is listed once");
  for (const entry of entries) {
    assert.match(entry.id, advisoryId, `${entry.id}: one CVE or GHSA id`);
    assert.equal(new Set(entry.paths).size, entry.paths.length, `${entry.id}: a path is listed once`);
    for (const file of entry.paths) {
      // One exact file inside the image, as Trivy reports it. Trivy matches
      // paths as patterns, so no pattern character may appear.
      assert.match(file, /^[A-Za-z0-9@_+.\/-]+$/u, `${entry.id}: ${file} must be a plain path, not a pattern`);
      assert.ok(file.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
        `${entry.id}: ${file} must be relative and name one file: no leading or trailing slash, no "." or ".." segment`);
    }
    assert.match(entry.expiredAt, /^\d{4}-\d{2}-\d{2}$/u, `${entry.id}: expired_at is a date, YYYY-MM-DD`);
    const date = new Date(`${entry.expiredAt}T00:00:00Z`);
    assert.ok(!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === entry.expiredAt,
      `${entry.id}: ${entry.expiredAt} is not a calendar date`);
    assert.match(entry.statement, /\S/u, `${entry.id}: the statement gives the reason`);
    assert.match(entry.statement, /#[1-9]\d*\b/u, `${entry.id}: the statement names the tracking issue`);
  }
}

test("the exception file holds only complete, dated, path-scoped entries", () => {
  assert.ok(fs.lstatSync(path.join(root, SCAN_EXCEPTIONS_FILE)).isFile(), "a regular file, not a link");
  assert.match(SCAN_EXCEPTIONS_FILE, /\.yaml$/u, "Trivy reads the entry format only from a .yaml or .yml file");
  assertRules(exceptions(read(SCAN_EXCEPTIONS_FILE)));
});

const valid = { id: "CVE-2026-0001", paths: ["opt/app/node_modules/tar/package.json"], expiredAt: "2027-01-04",
  statement: "No usable fix. Tracking issue #1." };
const write = (entry) => `  - id: ${entry.id}\n    paths:\n${entry.paths.map((file) => `      - ${file}\n`).join("")}`
  + `    expired_at: ${entry.expiredAt}\n    statement: "${entry.statement}"\n`;
const list = (...entries) => `# Rules.\n\nvulnerabilities:\n  # A group.\n${entries.map(write).join("")}`;

test("the reader accepts an entry only in the exact four-key shape: no key dropped, misspelt or added", () => {
  const second = { ...valid, id: "GHSA-2c3f-4g5h-6j7m", paths: ["usr/local/bin/tool", "opt/.pnpm/a+b@1.0.0/package.json"] };
  assert.deepEqual(exceptions(list(valid, second)), [valid, second]);
  assert.deepEqual(exceptions("# Rules.\n\nvulnerabilities: []\n"), []);
  assertRules([valid, second]);
  const entry = write(valid);
  for (const [label, text] of Object.entries({
    "no paths": list(valid).replace(/ {4}paths:\n {6}- .*\n/u, ""),
    "an empty paths list": list(valid).replace(/ {6}- .*\n/u, ""),
    "a misspelt paths key": list(valid).replace("paths:", "path:"),
    "no expiry": list(valid).replace(/ {4}expired_at: .*\n/u, ""),
    "a misspelt expiry key": list(valid).replace("expired_at:", "expires_at:"),
    "no statement": list(valid).replace(/ {4}statement: .*\n/u, ""),
    "an unquoted statement": list(valid).replace(/statement: "(.*)"/u, "statement: $1"),
    "two expiries": list(valid).replace(/( {4}expired_at: .*\n)/u, "$1$1"),
    "a key Trivy does not define": `${list(valid)}    owner: someone\n`,
    "package URLs beside the paths": list(valid).replace("    expired_at:", "    purls:\n      - pkg:npm/tar@7.5.22\n    expired_at:"),
    "a comment after a value": list(valid).replace("2027-01-04", "2027-01-04 # soon"),
    "another section after the list": `${list(valid)}secrets:\n  - id: aws-access-key-id\n`,
    "another section before the list": `misconfigurations:\n  - id: AVD-DS-0002\n${list(valid)}`,
    "an empty list without brackets": list(),
    "no list": "# Rules.\n",
    "a flow-style list": `vulnerabilities: [{ id: ${valid.id} }]\n`,
    "a second document": `${list(valid)}---\nvulnerabilities:\n${entry}`,
    "tab indentation": list(valid).replace("    paths:", "\tpaths:"),
  })) assert.throws(() => exceptions(text), assert.AssertionError, label);
});

test("the rules reject a vague id, a pattern or directory path, a bad date and a missing reason", () => {
  for (const [label, entries] of Object.entries({
    "the same advisory twice": [valid, valid],
    "a lower-case id": [{ ...valid, id: "cve-2026-0001" }],
    "a misconfiguration id": [{ ...valid, id: "AVD-DS-0002" }],
    "a wildcard id": [{ ...valid, id: "*" }],
    "a star in a path": [{ ...valid, paths: ["opt/*/node_modules/tar/package.json"] }],
    "a double star in a path": [{ ...valid, paths: ["**/tar/package.json"] }],
    "a question mark in a path": [{ ...valid, paths: ["opt/app?/package.json"] }],
    "a character class in a path": [{ ...valid, paths: ["opt/app[12]/package.json"] }],
    "alternatives in a path": [{ ...valid, paths: ["opt/{a,b}/package.json"] }],
    "an escape in a path": [{ ...valid, paths: ["opt/app\\/package.json"] }],
    "an absolute path": [{ ...valid, paths: ["/opt/app/package.json"] }],
    "a parent segment": [{ ...valid, paths: ["opt/../etc/package.json"] }],
    "a current-directory segment": [{ ...valid, paths: ["./opt/app/package.json"] }],
    "a directory": [{ ...valid, paths: ["opt/app/node_modules/tar/"] }],
    "an empty segment": [{ ...valid, paths: ["opt//package.json"] }],
    "the same path twice": [{ ...valid, paths: [valid.paths[0], valid.paths[0]] }],
    "no expiry date": [{ ...valid, expiredAt: "never" }],
    "a short date": [{ ...valid, expiredAt: "2027-1-4" }],
    "a date with a time": [{ ...valid, expiredAt: "2027-01-04T00:00:00Z" }],
    "a day that does not exist": [{ ...valid, expiredAt: "2027-02-30" }],
    "a month that does not exist": [{ ...valid, expiredAt: "2027-13-01" }],
    "an empty statement": [{ ...valid, statement: "" }],
    "a blank statement": [{ ...valid, statement: "  " }],
    "a statement without the tracking issue": [{ ...valid, statement: "No usable fix." }],
  })) assert.throws(() => assertRules(entries), assert.AssertionError, label);
});

// The copies of tar that npm and pnpm carry inside themselves, in the global
// node_modules of the base runtime image and of the webdev runtime image.
const globalModules = ["usr/local/lib/node_modules", "usr/lib/node_modules"];
const npmTar = globalModules.map((prefix) => `${prefix}/npm/node_modules/tar/package.json`);
const pnpmTar = globalModules.map((prefix) => `${prefix}/pnpm/dist/node_modules/tar/package.json`);
// Advisories Trivy reports as fixed in a tar 7 release; every other tar entry
// needs tar 8. NPM_TAR_VERSION in the Dockerfile replaces npm's copy, so from
// the fixed version on such an entry may cover pnpm's copy at most.
const fixedInTar7 = { "CVE-2026-140242": [7, 5, 24] };

test("the tar entries cover only the vendored copies, and only while the runtime image installs the tar they cover", () => {
  const tar = exceptions(read(SCAN_EXCEPTIONS_FILE)).filter((entry) => entry.paths.some((file) => /(?:^|\/)tar\/package\.json$/u.test(file)));
  const installed = read("docker/runtime/Dockerfile").match(/^ARG NPM_TAR_VERSION=(\d+)\.(\d+)\.(\d+)$/mu)?.slice(1).map(Number);
  for (const entry of tar) {
    // The same package anywhere else in an image still fails the scan.
    assert.deepEqual(entry.paths.filter((file) => !npmTar.includes(file) && !pnpmTar.includes(file)), [],
      `${entry.id}: a tar entry covers only the copies npm and pnpm vendor`);
    assert.ok(installed, `${entry.id}: docker/runtime/Dockerfile no longer pins NPM_TAR_VERSION; remove the tar entries`);
    assert.equal(installed[0], 7, `${entry.id}: the image installs tar ${installed.join(".")}; remove the tar entries`);
    const fixed = fixedInTar7[entry.id];
    if (!fixed) continue;
    const behind = (installed.map((part, index) => part - fixed[index]).find((difference) => difference !== 0) ?? 0) < 0;
    assert.ok(behind || !entry.paths.some((file) => npmTar.includes(file)),
      `${entry.id} is fixed in tar ${fixed.join(".")}, which npm in the image now has; remove npm's copy from its entry`);
  }
});

const workflowNames = fs.readdirSync(path.join(root, ".github/workflows")).filter((name) => /\.ya?ml$/u.test(name)).sort();

// Every step of a workflow's jobs, with its job and its lines.
function workflowSteps(name) {
  const source = read(`.github/workflows/${name}`);
  const steps = [];
  let job = null;
  let listed = false;
  for (const line of source.slice(source.indexOf("\njobs:\n") + 1).split("\n")) {
    const key = line.match(/^ {2}([\w-]+):$/u)?.[1];
    if (key) [job, listed] = [key, false];
    else if (line === "    steps:") listed = true;
    else if (listed && /^ {6}- /u.test(line)) steps.push({ workflow: name, job, name: line.match(/^ {6}- name: (.+)$/u)?.[1] ?? "(unnamed)", lines: [line] });
    else if (listed && steps.at(-1)?.job === job) steps.at(-1).lines.push(line);
  }
  return steps;
}

// The lines of a job before its steps: its needs, permissions and outputs.
function jobHeader(workflow, job) {
  const source = read(`.github/workflows/${workflow}`);
  const start = source.indexOf(`\n  ${job}:\n`);
  assert.ok(start >= 0, `${workflow}: no job ${job}`);
  return source.slice(start + 1, source.indexOf("\n    steps:\n", start) + 1);
}

// A line that runs Trivy with a subcommand or a flag, however it is invoked;
// the installer's unpacking and version check are not scans.
const runsTrivy = (line) => !/^\s*#/u.test(line) && /trivy["']? +(?!--version\b)[a-z-]/u.test(line);

// Every Trivy scan command in the workflows: its step, its flags, and the
// trimmed lines of the step before it.
function scanSites() {
  const sites = [];
  for (const name of workflowNames) {
    const source = read(`.github/workflows/${name}`);
    assert.doesNotMatch(source, /trivy-action/iu, `${name}: a Trivy action this test cannot read`);
    const found = sites.length;
    for (const step of workflowSteps(name)) {
      for (const [index, line] of step.lines.entries()) {
        if (!runsTrivy(line)) continue;
        assert.match(line, /^ +trivy image \\$/u, `${name}: ${step.name}: a Trivy command this test cannot read: ${line.trim()}`);
        const flags = [];
        for (let next = index + 1; next < step.lines.length && step.lines[next - 1].endsWith("\\"); next += 1) {
          flags.push(step.lines[next].trim().replace(/ \\$/u, ""));
        }
        sites.push({ ...step, flags, before: step.lines.slice(0, index).map((value) => value.trim()) });
      }
    }
    assert.equal(source.split("\n").filter(runsTrivy).length, sites.length - found, `${name}: a Trivy command outside a step this test can read`);
    // Trivy also takes its flags from TRIVY_ variables. The workflows set
    // only the names their own installer step reads.
    if (sites.length > found) {
      assert.doesNotMatch(source, /\bTRIVY_(?!(?:VERSION|ASSET|SHA256|LINUX_X64_SHA256)\b)[A-Z0-9_]+/u, `${name}: a TRIVY_ variable can change what a scan reports`);
    }
  }
  return sites;
}

test("every Trivy scan reads the checked-in exception file and nothing else, and refuses to run without it", () => {
  const sites = scanSites();
  assert.deepEqual(sites.map((site) => `${site.workflow} / ${site.job} / ${site.name}`), [
    "image-scan.yml / runtime / Scan audit image",
    "image-scan.yml / runtime / List the findings that failed the scan",
    "image-scan.yml / services / Scan amd64 image",
    "image-scan.yml / services / List the findings that failed the scan",
    "publish-production-services.yml / publish / Scan amd64 release candidate",
    "publish-runtime-agent-multiarch.yml / build-scan-push-arm64 / Scan audit image",
    "publish-runtime-agent-multiarch.yml / assemble-multiarch / Re-scan the sealed amd64 images from the registry",
    "publish-runtime-agent.yml / build-scan-push / Scan audit image",
  ]);
  // These flags say where the image is and how the result is written. Every
  // other flag decides what a scan reports.
  const neutral = /^--(?:exit-code 1|skip-version-check|no-progress|skip-db-update|skip-java-db-update|format json|output "\$RUNNER_TEMP\/trivy-findings\.json"|image-src remote|platform linux\/amd64)$/u;
  for (const site of sites) {
    const where = `${site.workflow}: ${site.name}`;
    // The findings listing decides nothing; it names the same file directly.
    const blocking = site.flags.includes("--exit-code 1");
    assert.equal(blocking, site.name !== "List the findings that failed the scan", where);
    // Five flags decide, the same at every site: the empty config, the two
    // scanners, the two severities, fixed versions only and this one ignore
    // file. A policy, a VEX file or skipped paths would be a second way to
    // let a finding through.
    assert.deepEqual(site.flags.slice(0, -1).filter((flag) => !neutral.test(flag)), [
      `--config ${blocking ? '"$empty_config"' : '"$RUNNER_TEMP/trivy.empty.yaml"'}`, "--scanners vuln,secret", "--severity HIGH,CRITICAL",
      "--ignore-unfixed", `--ignorefile ${blocking ? '"$scan_exceptions"' : SCAN_EXCEPTIONS_FILE}`], where);
    assert.match(site.flags.at(-1), /^"\$[A-Z_a-z]+"$/u, `${where}: the image comes last`);
    if (!blocking) continue;
    // One assignment, to the path inside the checkout, and the empty config.
    assert.deepEqual(site.before.filter((value) => /\bscan_exceptions\+?=/u.test(value)), [`scan_exceptions="${SCAN_EXCEPTIONS_FILE}"`], where);
    assert.deepEqual(site.before.filter((value) => /\bempty_config\+?=/u.test(value)), ['empty_config="$RUNNER_TEMP/trivy.empty.yaml"'], where);
    assert.ok(site.before.includes(`printf '{}\\n' > "$empty_config"`), where);
    // Trivy treats an ignore file it cannot find as empty and says nothing,
    // so the step stops before any scan when the file is not there.
    const guard = site.before.indexOf('if [[ ! -f "$scan_exceptions" || ! -r "$scan_exceptions" ]]; then');
    assert.ok(guard > site.before.indexOf(`scan_exceptions="${SCAN_EXCEPTIONS_FILE}"`), where);
    assert.deepEqual(site.before.slice(guard + 1, guard + 4),
      ['echo "::error::The image scan exception file ${scan_exceptions} is missing or unreadable."', "exit 1", "fi"], where);
  }
  // No script scans an image: the workflows above are every scan site.
  for (const file of fs.readdirSync(path.join(root, "scripts"), { recursive: true }).map((name) => `scripts/${name.split(path.sep).join("/")}`)) {
    if (!/\.(?:sh|mjs|cjs|js|ts)$/u.test(file) || /\.test\.[cm]?[jt]s$/u.test(file)) continue;
    assert.doesNotMatch(read(file), /\btrivy +(?:image|fs|rootfs|repo|sbom|config)\b/u, `${file}: a scan outside the workflows must read the exception file too`);
  }
});

test("each scan reads the file from its job's one checkout of the commit it scans", () => {
  for (const site of scanSites()) {
    const where = `${site.workflow}: ${site.job}`;
    const steps = workflowSteps(site.workflow).filter((step) => step.job === site.job);
    // One checkout, before the scan, so no later one can replace the file.
    const checkouts = steps.filter((step) => step.lines.some((line) => /^ {6}[- ] uses: actions\/checkout@/u.test(line)));
    assert.equal(checkouts.length, 1, where);
    assert.ok(steps.indexOf(checkouts[0]) < steps.findIndex((step) => step.name === site.name), where);
    const inputs = Object.fromEntries(checkouts[0].lines.map((line) => line.match(/^ {10}([\w-]+): (.*)$/u)).filter(Boolean)
      .map((match) => [match[1], match[2]]));
    // The nightly scan builds its checkout; a publisher builds, or re-scans
    // the images sealed for, the commit its authorize job bound.
    assert.equal(inputs.ref, site.workflow === "image-scan.yml" ? "${{ github.sha }}" : "${{ needs.authorize.outputs.commit_sha }}", where);
    if (site.workflow !== "image-scan.yml") {
      // needs.authorize is empty in a job that does not list that job, and an
      // empty ref checks out the run's own commit without a word.
      assert.match(jobHeader(site.workflow, site.job), /^ {4}needs:\n(?: {6}- [\w-]+\n)*? {6}- authorize\n/mu, `${where}: the job lists authorize under needs`);
      assert.match(jobHeader(site.workflow, "authorize"), /^ {4}outputs:\n(?: {6}.*\n)*? {6}commit_sha: \$\{\{ steps\.release\.outputs\.commit_sha \}\}\n/mu,
        `${site.workflow}: authorize gives the release commit as commit_sha`);
    }
    assert.equal(inputs["persist-credentials"], "false", where);
    // This repository, at the workspace root, where the relative path points.
    assert.deepEqual(Object.keys(inputs).filter((key) => ["path", "repository"].includes(key)), [], where);
    assert.doesNotMatch(read(`.github/workflows/${site.workflow}`), /working-directory:/u, site.workflow);
  }
});
