import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import {
  auditResult, benchmarkArgs, browserImage, comparison, fetchPackage, lastCheck, readComparison, releases, runtimePin,
} from "./playwright-upgrades.mjs";

const dockerfile = fs.readFileSync(new URL("../docker/runtime/Dockerfile", import.meta.url), "utf8");
const pin = runtimePin(dockerfile);

test("the browser comparison uses the image's exact package and matching browser digest", () => {
  assert.ok(browserImage(dockerfile, pin).includes(`:v${pin}-noble@sha256:`));
  for (const invalid of ["", "ARG PLAYWRIGHT_VERSION=latest", "ARG PLAYWRIGHT_VERSION=1.2.3-beta",
    dockerfile + "\nARG PLAYWRIGHT_VERSION=1.2.3"]) assert.throws(() => runtimePin(invalid));
  assert.throws(() => browserImage(dockerfile.replaceAll("@sha256:", ""), pin));
  assert.throws(() => browserImage(dockerfile, "0.0.0"));
});

test("the release checkpoint ignores manual runs and advances independently of the audit", () => {
  const prior = { event: "schedule", status: "completed", created_at: "2026-03-01T04:00:00.000Z", conclusion: "success" };
  const failed = { ...prior, created_at: "2026-03-02T04:00:00.000Z", id: 8, conclusion: "failure" };
  const runs = [{ ...prior, status: "in_progress" }, { ...prior, event: "workflow_dispatch" }, failed, prior];
  const jobs = conclusion => id => {
    assert.equal(id, 8);
    return [{ name: "Find new stable Playwright versions", conclusion }];
  };
  assert.equal(lastCheck(runs, jobs("success")), failed.created_at);
  assert.equal(lastCheck(runs, jobs("failure")), prior.created_at);
  assert.equal(lastCheck(runs.slice(0, 3), jobs("failure")), "");
});

test("discovery catches multiple stable publishes after a gap, including non-latest patches", () => {
  const versions = Object.fromEntries(["1.8.3", "1.9.9", "1.10.0", "1.10.1", "1.11.0-alpha"].map(version => [version, { version }]));
  const data = {
    versions, "dist-tags": { latest: "1.10.1" },
    time: { "1.8.3": "2026-03-01", "1.9.9": "2026-01-01", "1.10.0": "2026-02-01", "1.10.1": "2026-03-01" },
  };
  assert.deepEqual(releases(data, "1.9.8"), ["1.10.1"]);
  assert.deepEqual(releases(data, "1.9.8", "2026-02-01"), ["1.10.0", "1.10.1"]);
  assert.deepEqual(releases(data, "1.9.8", "2026-04-01"), []);
  assert.deepEqual(releases(data, "1.10.1"), []);
  assert.deepEqual(releases(data, "1.9.8", "", "1.9.9"), ["1.9.9"]);
  for (const invalid of ["1.8.3", "1.11.0-alpha", "1.12.0", "latest", "1.10.0\nother=1", "1.10.1;exit"]) {
    assert.throws(() => releases(data, "1.9.8", "", invalid));
  }
  assert.throws(() => releases(data, "1.9.8", "invalid"));
  assert.throws(() => releases({ ...data, time: {} }, "1.9.8", "2026-01-01"));
});

test("the security job requires a complete audit and reports findings at any severity", () => {
  const clean = {
    auditReportVersion: 2, vulnerabilities: {},
    metadata: { vulnerabilities: { total: 0 }, dependencies: { prod: 4 } },
  };
  assert.deepEqual(auditResult(clean, 0), []);
  assert.throws(() => auditResult(clean, 1));
  assert.throws(() => auditResult({ ...clean, error: "registry unavailable" }, 0));
  assert.throws(() => auditResult({}, 0));
  const affected = structuredClone(clean);
  affected.metadata.vulnerabilities.total = 1;
  assert.throws(() => auditResult(affected, 1));
  const link = "https://github.com/advisories/GHSA-xxxx-xxxx-xxxx";
  affected.vulnerabilities["playwright-core"] = { severity: "low", via: [{ url: link }, { url: "untrusted" }] };
  assert.deepEqual(auditResult(affected, 1), ["- playwright-core · low " + link]);
});

test("only fixed npm URLs and verified package bytes reach the offline container", async () => {
  const bytes = Buffer.from("fixture");
  const url = "https://registry.npmjs.org/playwright/-/playwright-1.2.3.tgz";
  const dist = { tarball: url, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") };
  const get = async address => {
    if (address === url) return new Response(bytes);
    assert.equal(address, "https://registry.npmjs.org/playwright/1.2.3");
    return Response.json({ name: "playwright", version: "1.2.3", dist });
  };
  assert.deepEqual(await fetchPackage("playwright", "1.2.3", get), bytes);
  await assert.rejects(fetchPackage("unknown", "1.2.3", get));
  await assert.rejects(fetchPackage("playwright", "latest", get));
  dist.integrity = "mismatch";
  await assert.rejects(fetchPackage("playwright", "1.2.3", get), /integrity/);
  dist.tarball = "https://other.invalid/example";
  await assert.rejects(fetchPackage("playwright", "1.2.3", get));
  const args = benchmarkArgs("/fixture", browserImage(dockerfile, pin));
  for (const option of ["--network=none", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only",
    "--user=1000:1000", "type=bind,source=/fixture,target=/app,readonly"]) assert.ok(args.includes(option));
  assert.equal(args.filter(arg => arg === "--mount").length, 1);
});

test("the summary distinguishes the stock fallback and rejects incomplete or mismatched results", () => {
  const metrics = { cpuMs: 200, rssMiB: 50, wallMs: 150 };
  const shared = { small: metrics, dense: metrics, standby: metrics };
  const result = {
    version: 1, rounds: 4, baseline: { ...shared, version: "1.0.0", optimized: true },
    candidate: { ...shared, version: "1.0.1", optimized: false, small: { ...metrics, cpuMs: 230 } },
  };
  const table = comparison(result, "1.0.0", "1.0.1");
  const untrusted = structuredClone(result);
  untrusted.candidate.extra = "::warning::untrusted";
  untrusted.candidate.small.message = "##[warning]untrusted";
  assert.deepEqual(readComparison(JSON.stringify(untrusted), "1.0.0", "1.0.1"), { result, table });
  assert.throws(() => readComparison("::error::untrusted", "1.0.0", "1.0.1"),
    { message: "Invalid Playwright comparison output" });
  assert.match(table, /1\.0\.0 \(optimized\) \| 1\.0\.1 \(stock\)/);
  assert.match(table, /small \| CPU ms \| 200 \| 230 \| \+15\.0%/);
  assert.throws(() => comparison(result, "1.0.0", "1.0.2"));
  result.candidate.small.cpuMs = "230";
  assert.throws(() => comparison(result, "1.0.0", "1.0.1"));
});

test("nightly audits are independent of release detection and candidate execution has no write token", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/playwright-upgrades.yml", import.meta.url), "utf8");
  assert.match(workflow, /^  schedule:\n    - cron: "\d+ \d+ \* \* \*"$/mu);
  assert.match(workflow, /^  workflow_dispatch:/mu);
  assert.doesNotMatch(workflow, /pull_request|self-hosted|secrets\.|: write|continue-on-error/u);
  const jobs = workflow.split(/^  (?:audit|discover|benchmark):$/mu);
  assert.equal(jobs.length, 4);
  for (const job of jobs.slice(1)) {
    assert.match(job, /^    runs-on: ubuntu-24.04$/mu);
    assert.match(job, /persist-credentials: false/);
  }
  for (const job of jobs.slice(1, 3)) {
    assert.match(job, /^          sparse-checkout-cone-mode: false$/mu);
    const paths = job.match(/^          sparse-checkout: \|\n((?:            .+\n)+)/mu)?.[1];
    assert.deepEqual(paths?.trim().split(/\s+/u), ["/docker/runtime/Dockerfile", "/scripts/playwright-upgrades.mjs"]);
  }
  assert.doesNotMatch(jobs[3], /sparse-checkout/);
  assert.match(jobs[1], /node scripts\/playwright-upgrades\.mjs audit/);
  assert.doesNotMatch(jobs[1], /needs:/);
  assert.match(jobs[2], /node scripts\/playwright-upgrades\.mjs checkpoint/);
  assert.match(jobs[2], /SINCE: \$\{\{ steps.previous.outputs.since \}\}/);
  assert.match(jobs[2], /node scripts\/playwright-upgrades\.mjs discover/);
  assert.match(jobs[3], /needs: discover/);
  assert.match(jobs[3], /node scripts\/playwright-upgrades\.mjs benchmark/);
  assert.doesNotMatch(jobs[3], /github\.token|GH_TOKEN/);
});
