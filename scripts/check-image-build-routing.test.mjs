import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { coordinatorBuildPreflight, withoutImageBuildDeltas as reconstruct } from "./lib/imageBuildRoutingTestBaseline.mjs";

const root = path.resolve(import.meta.dirname, "..");
const read = file => fs.readFileSync(path.join(root, ".github/workflows", file), "utf8");
const files = ["publish-production-services.yml", "publish-runtime-agent.yml", "continuous-image-publication.yml"];
const builds = { group: "org/instafy-trusted-build", labels: ["self-hosted", "Linux", "X64", "instafy-build"] };
const ref = file => `instafy-dev/instafy/.github/workflows/${file}@refs/heads/main`;
const context = (file, event = "workflow_dispatch") => ({ repository: "instafy-dev/instafy", repository_id: "1309636737",
  event: { repository: { private: true } }, event_name: event, ref: "refs/heads/main", ref_protected: true,
  workflow_ref: ref(file), workflow_sha: "a".repeat(40), sha: "a".repeat(40), run_id: "2002", run_attempt: "1" });
const sections = file => [...read(file).matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gmu)]
  .map(match => ({ file, key: match[1], source: match[0] })).filter(job => /^    runs-on:/mu.test(job.source));
const jobs = files.flatMap(sections);
function expression(source, values) {
  // Actions literal string comparisons are case-insensitive. Other fixture
  // fields are exact typed values; no general expression evaluator is claimed.
  const js = source.trim().replace(/^\$\{\{\s*|\s*\}\}$/gu, "")
    .replace(/((?:vars|github|runner)\.[\w.]+) == ('[^']*'|true)/gu, "actionsEqual($1, $2)");
  return vm.runInNewContext(js, { ...values, fromJSON: JSON.parse,
    actionsEqual: (a, b) => typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b,
    format: (template, ...args) => template.replace(/\{\{|\}\}|\{(\d+)\}/gu,
      (match, index) => match === "{{" ? "{" : match === "}}" ? "}" : String(args[index])),
  }, { timeout: 1000 });
}
function select(job, github = context(job.file), mode = "self-hosted", extra = {}) {
  const source = job.source.match(/^    runs-on: >-\n((?:      .*\n)+)/mu)?.[1];
  assert.ok(source);
  const value = expression(source, { github, inputs: { commit_sha: "a".repeat(40) }, matrix: { runner: "ubuntu-24.04" },
    vars: { TRUSTED_AMD64_BUILD_RUNNER_MODE: mode, CI_PUBLIC_CONTROL_SELF_HOSTED: "false",
      TRUSTED_BUILD_RUNNER_MODE: "self-hosted", CI_RUNNER_MODE: "self-hosted" }, ...extra });
  return JSON.parse(JSON.stringify(value));
}
const hostedBuilder = "moby/buildkit@sha256:cec9f139f45e93c5c69c60f8b07cfad9f43f4ef6b6a6cd917527fea5ff2e3dea";
const hosted = job => job.file === files[2] || job.key === "build-scan-push" ? "ubuntu-24.04" : "ubuntu-latest";

test("exactly nine image jobs use the independent trusted BUILD route", () => {
  assert.deepEqual(jobs.map(job => [job.file, job.key]), [
    ...["authorize", "release-approval", "publish", "manifest"].map(key => [files[0], key]),
    ...["authorize", "release-approval", "build-scan-push", "assemble-release-manifest"].map(key => [files[1], key]),
    [files[2], "publish"],
  ]);
  for (const job of jobs) {
    assert.deepEqual(select(job), builds);
    assert.equal(select(job, undefined, "self-hosted", { vars: {} }), hosted(job));
    for (const mode of ["", "false", "tinycow", "github-hosted", "unknown", null]) assert.equal(select(job, undefined, mode), hosted(job));
    assert.deepEqual(select(job, undefined, "SELF-HOSTED"), builds);
  }
});

test("new routes refuse public visibility, PRs, wrong identity, unprotected refs and mismatched source", () => {
  for (const job of jobs) for (const mutate of [
    g => { g.repository = "someone/instafy"; }, g => { g.repository_id = "1309636738"; },
    g => { delete g.repository_id; }, g => { g.event.repository.private = false; }, g => { delete g.event.repository.private; },
    g => { g.event_name = "pull_request"; }, g => { g.event_name = "pull_request_target"; },
    g => { g.event_name = "workflow_run"; }, g => { g.event_name = "repository_dispatch"; },
    g => { g.ref = "refs/heads/topic"; }, g => { g.ref = "refs/tags/release"; },
    g => { g.ref_protected = false; }, g => { delete g.ref_protected; },
    g => { g.workflow_ref = ref(job.file).replace("@refs/heads/main", "@refs/heads/topic"); },
    g => { g.workflow_ref = ref(job.file === files[0] ? files[1] : files[0]); },
    g => { g.workflow_sha = "b".repeat(40); }, g => { g.sha = "b".repeat(40); },
  ]) {
    const github = context(job.file); mutate(github);
    assert.equal(select(job, github), hosted(job), `${job.file}/${job.key}`);
  }
  for (const job of jobs) assert.equal(select(job, undefined, "self-hosted", { inputs: { commit_sha: "b".repeat(40) } }), hosted(job));
});

test("only reconciliation admits schedules; its existing isolated push route stays first and exact", () => {
  for (const job of jobs) {
    assert.equal(select(job, context(job.file, "push")), hosted(job));
    const value = select(job, context(job.file, "schedule"));
    if (job.file === files[2]) assert.deepEqual(value, builds); else assert.equal(value, hosted(job));
  }
  const job = jobs.at(-1);
  const vars = { TRUSTED_AMD64_BUILD_RUNNER_MODE: "self-hosted", CI_PUBLIC_CONTROL_SELF_HOSTED: "true" };
  assert.deepEqual(select(job, context(job.file, "push"), "self-hosted", { vars }), {
    group: "org/instafy-ci-main", labels: ["self-hosted", "Linux", "ARM64",
      "instafy-ci-bootstrap-1309636737-2002-1-public-image-coordinator", "instafy-ci-trust-main"],
  });
  assert.deepEqual(select(job, context(job.file, "schedule"), "self-hosted", { vars }), builds);
});

function runPreflight(mutate = () => {}, missingTool, dateOutput = "0\n") {
  assert.ok(read(files[2]).includes(coordinatorBuildPreflight));
  const program = coordinatorBuildPreflight.match(/          node <<'NODE'\n([\s\S]*?)          NODE\n/u)[1].replace(/^          /gmu, "");
  const state = { platform: "linux", arch: "x64", getuid: () => 1000, versions: { node: "22.23.2" }, env: {
    GITHUB_REPOSITORY: "instafy-dev/instafy", GITHUB_REPOSITORY_ID: "1309636737", GITHUB_EVENT_NAME: "schedule",
    GITHUB_REF: "refs/heads/main", GITHUB_REF_PROTECTED: "true", GITHUB_WORKFLOW_REF: ref(files[2]),
    GITHUB_SHA: "a".repeat(40), GITHUB_WORKFLOW_SHA: "a".repeat(40), RUNNER_OS: "Linux", RUNNER_ARCH: "X64",
  } };
  mutate(state);
  const tools = [];
  vm.runInNewContext(program, { process: state, require(name) {
    if (name === "node:assert/strict") return assert;
    assert.equal(name, "node:child_process");
    return { execFileSync(file, args, options) {
      assert.equal(options.timeout, 1000);
      if (file === "date") {
        assert.deepEqual(Array.from(args), ["-u", "-d", "1970-01-01T00:00:00Z", "+%s"]);
        assert.equal(options.encoding, "utf8"); return dateOutput;
      }
      assert.equal(file, "/bin/bash"); assert.equal(options.stdio, "ignore");
      assert.deepEqual(Array.from(args.slice(0, 3)), ["-c", 'command -v "$1" >/dev/null', "public-image-build-preflight"]);
      if (args[3] === missingTool) throw new Error("missing tool");
      tools.push(args[3]);
    } };
  } }, { timeout: 1000 });
  return tools;
}

test("actual reconciliation preflight accepts trusted X64 schedule/manual without claiming the isolated ARM profile", () => {
  assert.deepEqual(runPreflight(), ["bash", "gh", "jq", "date"]);
  assert.deepEqual(runPreflight(s => { s.env.GITHUB_EVENT_NAME = "workflow_dispatch"; }), ["bash", "gh", "jq", "date"]);
  assert.doesNotMatch(coordinatorBuildPreflight, /INSTAFY_CI_JOB_ISOLATION|secrets\.|GH_TOKEN|GITHUB_TOKEN/u);
  const workflow = read(files[2]);
  assert.ok(workflow.indexOf(coordinatorBuildPreflight) < workflow.indexOf("      - name: Authorize the exact current protected-main commit\n"));
  assert.match(coordinatorBuildPreflight, /if: runner\.environment == 'self-hosted' && \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\)/u);
});

test("actual reconciliation preflight rejects incorrect source, runtime, UID and missing tools", () => {
  for (const key of ["GITHUB_REPOSITORY", "GITHUB_REPOSITORY_ID", "GITHUB_EVENT_NAME", "GITHUB_REF",
    "GITHUB_REF_PROTECTED", "GITHUB_WORKFLOW_REF", "GITHUB_WORKFLOW_SHA", "GITHUB_SHA", "RUNNER_OS", "RUNNER_ARCH"])
    for (const value of [undefined, "wrong", "TRUE"]) assert.throws(() => runPreflight(s => { s.env[key] = value; }));
  for (const mutate of [s => { s.platform = "darwin"; }, s => { s.arch = "arm64"; }, s => { s.getuid = () => 0; },
    s => { s.getuid = () => undefined; }, s => { s.versions.node = "20.20.2"; }, s => { s.versions.node = "24.13.1"; },
    s => { s.env.INSTAFY_ENV_DIR = "/inert/private"; }, s => { s.env.GITHUB_EVENT_NAME = "push"; },
  ]) assert.throws(() => runPreflight(mutate));
  for (const tool of ["bash", "gh", "jq", "date"]) assert.throws(() => runPreflight(undefined, tool), /missing tool/u);
  for (const value of ["", "1\n", "invalid date"]) assert.throws(() => runPreflight(undefined, undefined, value));
});

test("Trivy follows the actual BUILD runner; amd64 publishes in production and arm64 only in the hosted multi-arch lane", () => {
  const source = read(files[1]);
  const env = source.slice(source.indexOf("      - name: Install pinned Trivy\n"));
  for (const [environment, architecture] of [["self-hosted", "amd64"], ["self-hosted", "arm64"], ["github-hosted", "amd64"], ["github-hosted", "arm64"]]) {
    const x64 = environment === "self-hosted" || architecture === "amd64";
    const matrix = { trivy_asset: architecture === "amd64" ? "Linux-64bit" : "Linux-ARM64",
      trivy_sha256: architecture === "amd64" ? "bbb64b9695866ce4a7a8f5c9592002c5961cab378577fa3f8a040df362b9b2ea" : "2ca2c023109c2db6b2b77366b6717291452d4531167377d95c79547f0c8e3467" };
    const values = { runner: { environment }, matrix };
    assert.equal(expression(env.match(/^          TRIVY_ASSET: (.+)$/mu)[1], values), x64 ? "Linux-64bit" : "Linux-ARM64");
    assert.equal(expression(env.match(/^          TRIVY_SHA256: (.+)$/mu)[1], values), x64
      ? "bbb64b9695866ce4a7a8f5c9592002c5961cab378577fa3f8a040df362b9b2ea" : "2ca2c023109c2db6b2b77366b6717291452d4531167377d95c79547f0c8e3467");
  }
  // The production publisher builds one amd64 cell per flavor; the arm64 cells
  // live only in the hosted multi-arch lane, which has no BUILD route, so its
  // Trivy binary always matches its native arm64 runner.
  assert.equal((source.match(/platform: linux\/amd64/gu) ?? []).length, 2);
  assert.equal((source.match(/platform: linux\/arm64/gu) ?? []).length, 0);
  assert.match(source, /platforms: \$\{\{ matrix\.platform \}\}/u);
  const multiarch = read("publish-runtime-agent-multiarch.yml");
  assert.equal((multiarch.match(/platform: linux\/arm64/gu) ?? []).length, 2);
  assert.equal((multiarch.match(/platform: linux\/amd64/gu) ?? []).length, 0);
  assert.match(multiarch, /platforms: \$\{\{ matrix\.platform \}\}/u);
  assert.match(multiarch, /^          TRIVY_ASSET: \$\{\{ matrix\.trivy_asset \}\}$/mu);
  assert.doesNotMatch(multiarch, /TRUSTED_AMD64_BUILD_RUNNER_MODE|self-hosted|instafy-trusted-build|continue-on-error:/u);
  // Its one BuildKit override is the resolved native multi-platform index, never the amd64 image.
  assert.deepEqual([...multiarch.matchAll(/^ {10}(driver-opts|BUILDKIT_IMAGE): (.+)$/gmu)].map((match) => match.slice(1)), [
    ["BUILDKIT_IMAGE", hostedBuilder], ["driver-opts", "image=${{ steps.buildkit.outputs.image }}"],
  ]);
});

test("only self-hosted x86 image builds select the pinned x86 BuildKit instead of the ARM daemon's QEMU fallback", () => {
  const pinned = "moby/buildkit@sha256:040d34121c27906c4ff9ac152a30d52bf2c5d328d3bb748916bb3d2743c02528";
  for (const file of files.slice(0, 2)) {
    // The workflow selects the digest; scripts/resolve-buildkit-image.mjs only
    // chooses the registry that serves it.
    const options = [...read(file).matchAll(/^          driver-opts: (.+)$/gmu)];
    assert.deepEqual(options.map((match) => match[1]), ["image=${{ steps.buildkit.outputs.image }}"],
      "only the image-build job overrides BuildKit");
    const selections = [...read(file).matchAll(/^          BUILDKIT_IMAGE: (.+)$/gmu)];
    assert.equal(selections.length, 1);
    const build = sections(file).find(job => job.key === (file === files[0] ? "publish" : "build-scan-push"));
    assert.ok(build.source.includes(options[0][0]) && build.source.includes(selections[0][0]));
    for (const environment of ["self-hosted", "github-hosted", "", undefined]) {
      for (const architecture of ["amd64", "arm64"]) {
        const value = expression(selections[0][1], { runner: { environment }, matrix: { architecture } });
        const x86Build = file === files[0] || architecture === "amd64";
        // Hosted and native builders run the multi-platform index, as the
        // action's default did, but pinned.
        assert.equal(value, environment === "self-hosted" && x86Build ? pinned : hostedBuilder);
      }
    }
    assert.throws(() => reconstruct(file, read(file).replace(pinned, "moby/buildkit:latest")));
    assert.throws(() => reconstruct(file, read(file).replace(hostedBuilder, "moby/buildkit:buildx-stable-1")));
  }
});

test("the runtime cache export is bounded and optional on every runner, without retaining builder volumes", () => {
  const services = read(files[0]);
  const runtime = read(files[1]);
  // The services' Actions-cache flags sat in a plain run: step without the
  // cache runtime token and never imported or exported anything; the
  // self-hosted-only two-minute export bound went with them.
  for (const source of [services, runtime]) assert.doesNotMatch(source, /type=gha|CACHE_EXPORT_OPTIONS|timeout=2m/u);
  assert.doesNotMatch(services, /--cache-(?:from|to)|CACHE_KEY/u);
  // The runtime export now runs on every runner, bounded by a shell timeout and
  // tolerated on failure; no runner-dependent cache setting remains.
  const exported = runtime.slice(runtime.indexOf("      - name: Export the scanned build's layer cache\n"));
  assert.match(exported, /^          timeout --kill-after=1m 15m docker buildx build \\$/mu);
  assert.match(exported, /ignore-error=true/u);
  assert.match(exported, /\|\| status=\$\?\n          if \[\[ "\$status" != "0" \]\]; then\n            echo "::warning::/u);
  assert.doesNotMatch(runtime.slice(runtime.indexOf("      - name: Build audit image\n")), /runner\.environment/u);
  // The export runs after the cell has published, so its whole bound (timeout
  // plus kill grace) is added to the job budget: a slow export must end in a
  // warning, never in a job timeout that fails the release after the push.
  const [, minutes, grace] = exported.match(/timeout --kill-after=(\d+)m (\d+)m docker buildx build/u).map(Number);
  const job = runtime.slice(runtime.indexOf("\n  build-scan-push:\n"), runtime.indexOf("\n  assemble-release-manifest:\n"));
  assert.deepEqual([...job.matchAll(/^    timeout-minutes: (\d+)$/gmu)].map((match) => Number(match[1])), [75 + minutes + grace]);
  // The arm64 lane's cells carry the same bounded, warn-only export and budget.
  const multiarch = read("publish-runtime-agent-multiarch.yml");
  const arm64Export = multiarch.slice(multiarch.indexOf("      - name: Export the scanned build's layer cache\n"));
  assert.equal(arm64Export.slice(0, arm64Export.indexOf("\n\n  assemble-multiarch:\n")), exported.slice(0, exported.indexOf("\n\n  assemble-release-manifest:\n")));
  const arm64Job = multiarch.slice(multiarch.indexOf("\n  build-scan-push-arm64:\n"), multiarch.indexOf("\n  assemble-multiarch:\n"));
  assert.deepEqual([...arm64Job.matchAll(/^    timeout-minutes: (\d+)$/gmu)].map((match) => Number(match[1])), [75 + minutes + grace]);
  assert.doesNotMatch(multiarch, /keep-state:|cleanup: false|continue-on-error:/u);
  assert.match(exported, /--progress=plain/u);
  assert.match(exported, /2>&1 \| tee "\$log" \|\| status=\$\?\n/u);
  assert.match(exported, /elif grep -Eq '\^#\[0-9\]\+ ERROR: ' "\$log"; then\n            echo "::warning::/u);
  for (const file of files.slice(0, 2)) {
    assert.doesNotMatch(read(file), /keep-state:|cleanup: false|continue-on-error:/u);
    assert.notEqual(reconstruct(file, read(file).replace("--exit-code 1", "--exit-code 0")),
      reconstruct(file, read(file)), "the inverse must not erase a weakened security scan");
  }
  assert.throws(() => reconstruct(files[1], runtime.replace("timeout --kill-after=1m 15m", "timeout --kill-after=1m 45m")));
  assert.throws(() => reconstruct(files[0], services.replace("            --load \\\n",
    '            --cache-from "type=gha,scope=production-api" \\\n            --load \\\n')));
});

test("removing only the finite routing, builder, cache, scanner-host and registry-cache delta reconstructs every original workflow byte", () => {
  // Re-pinned for the amd64/arm64 lane split: the reconstructed baselines of
  // the runtime publisher and the coordinator changed by exactly that diff.
  // The runtime publisher was re-pinned again for its on-demand browser host
  // gate, a single added step after the webdev Shared Browser gate.
  // Both publishers were re-pinned for the dated scan exceptions: in each scan
  // step the empty ignore file became docker/image-scan-exceptions.yaml and a
  // guard that the file exists, and nothing else changed.
  // The latest coordinator re-pin changes only comments and concurrency.
  // The push pass queues behind the exact merge-group Build and publication
  // remains serialized at job scope.
  // The services publisher now tests Git edge on the scanned image and
  // checks that same local image ID before each push attempt.
  // Both publishers now check the full push response for unknown blobs.
  const pins = ["1b1ef0ba343dda25756fe909a1f6fcae36d291f0be193d6fd986c6168ee7ee9c",
    "582bcb278f2bb1c5e04c80447033c1d6a7a7e8fa671419b612e7ded4b3fe23e8", "749921c0499b4dc2c6301b00bd9f18269ece01fc7dff4a992ee8bb8cd6cf2cf3"];
  for (const [index, file] of files.entries()) assert.equal(createHash("sha256").update(reconstruct(file, read(file))).digest("hex"), pins[index]);
  const enrolled = fs.readFileSync(path.join(root, "scripts/check-public-release-workflows.test.mjs"), "utf8");
  assert.match(enrolled, /import "\.\/check-image-build-routing\.test\.mjs";/u);
  assert.match(read("build.yml"), /scripts\/check-public-release-workflows\.test\.mjs/u);
  assert.doesNotMatch(read("npm-release.yml"), /TRUSTED_AMD64_BUILD_RUNNER_MODE/u);
});
