// Scheduled checks only. The runtime Dockerfile remains the version authority.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const registry = "https://registry.npmjs.org";
const stable = /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/u;
const packages = ["playwright", "playwright-core", "@playwright/test"];

export function runtimePin(dockerfile) {
  const versions = [...dockerfile.matchAll(/^ARG PLAYWRIGHT_VERSION=(.*)$/gmu)];
  assert.equal(versions.length, 1, "Expected one runtime Playwright pin");
  const pin = versions[0][1];
  assert.match(pin, stable, "Expected an exact stable Playwright pin");
  return pin;
}

function newer(version, pin) {
  const [major, minor, patch] = version.split(".").map(Number);
  const [a, b, c] = pin.split(".").map(Number);
  return (major - a || minor - b || patch - c) > 0;
}

// Use the last successful discovery, even if a vulnerability or incompatible
// candidate failed another job. Individual comparisons can be retried manually.
export function lastCheck(runs, jobsFor) {
  for (const run of runs) {
    if (run.event !== "schedule" || run.status !== "completed") continue;
    if (run.conclusion !== "success" && !jobsFor(run.id).some(job =>
      job.name === "Find new stable Playwright versions" && job.conclusion === "success")) continue;
    return new Date(run.created_at).toISOString();
  }
  return "";
}

function checkpoint() {
  // Avoid the stale event-filtered index. gh gets a read-only token only
  // in this step, separate from npm metadata and candidate execution.
  const api = endpoint => JSON.parse(execFileSync("gh", [
    "api", `repos/${process.env.GITHUB_REPOSITORY}/actions/${endpoint}?per_page=100`,
  ], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }));
  const runs = api("workflows/playwright-upgrades.yml/runs").workflow_runs;
  const since = lastCheck(runs, id => api(`runs/${id}/jobs`).jobs);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `since=${since}\n`);
}

// A missed or failed discovery must not lose a release. Include patch releases
// that never held the latest tag. The first run compares just the current latest.
export function releases(metadata, pin, since, requested) {
  const { versions, time } = metadata;
  const latest = metadata["dist-tags"].latest;
  assert.ok(typeof latest === "string" && stable.test(latest) && versions[latest]?.version === latest, "Invalid npm latest tag");
  if (requested) {
    assert.ok(stable.test(requested) && versions[requested]?.version === requested && newer(requested, pin),
      "Choose an exact published stable release newer than the runtime pin");
    return [requested];
  }
  if (!since) return newer(latest, pin) ? [latest] : [];
  const start = Date.parse(since);
  assert.ok(Number.isFinite(start), "Invalid last successful schedule");
  return Object.keys(versions).filter(version => {
    if (!stable.test(version) || !newer(version, pin)) return false;
    const published = Date.parse(time[version]);
    assert.ok(Number.isFinite(published), "Missing npm publish time");
    return published >= start;
  });
}

function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
}

async function download(url) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  assert.ok(response.ok, `npm returned HTTP ${response.status}`);
  return response;
}

async function discover(pin) {
  const metadata = await (await download(registry + "/playwright")).json();
  const candidates = releases(metadata, pin, process.env.SINCE, process.env.REQUESTED_VERSION);
  summary(`Runtime Playwright **${pin}** · npm latest **${metadata["dist-tags"].latest}**\n\n` +
    (candidates.length ? `Benchmarking ${candidates.join(", ")}` : "No new stable releases above the runtime pin."));
  const output = `versions=${JSON.stringify(candidates)}`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, output + "\n");
  else console.log(output);
}

// Resolve only the runtime's two public top-level packages, outside the
// workspace. npm audit checks the dependency tree, including playwright-core.
export function auditResult(report, status) {
  const { vulnerabilities, metadata } = report;
  assert.ok(report.auditReportVersion === 2 && !report.error && vulnerabilities &&
    metadata?.dependencies?.prod >= 4 && Number.isSafeInteger(metadata.vulnerabilities?.total),
    "npm audit did not return a complete dependency report");
  const count = metadata.vulnerabilities.total;
  assert.ok(count >= 0 && count === Object.keys(vulnerabilities).length && status === (count ? 1 : 0),
    "Inconsistent npm audit result");
  return Object.entries(vulnerabilities).map(([name, finding]) => {
    assert.match(name, /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u);
    assert.match(finding.severity, /^(info|low|moderate|high|critical)$/u);
    const links = finding.via.filter(item => typeof item === "object")
      .map(item => item.url).filter(url => /^https:\/\/github\.com\/advisories\/GHSA-[\w-]+$/u.test(url));
    return `- ${name} · ${finding.severity} ${links.join(" ")}`;
  });
}

function audit(pin, cwd) {
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({
    name: "playwright-runtime-audit", version: "0.0.0", private: true,
    dependencies: { playwright: pin, "@playwright/test": pin },
  }));
  const npm = (...args) => spawnSync("npm", [...args, "--ignore-scripts", "--package-lock-only", "--registry", registry],
    { cwd, encoding: "utf8", timeout: 120_000 });
  const install = npm("install", "--no-audit", "--no-fund");
  assert.equal(install.status, 0, "Could not resolve runtime Playwright dependencies");
  const lock = JSON.parse(fs.readFileSync(path.join(cwd, "package-lock.json"), "utf8"));
  for (const name of packages) assert.equal(lock.packages["node_modules/" + name]?.version, pin, name);
  const result = npm("audit", "--json", "--audit-level=info");
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error("npm audit returned an invalid report");
  }
  const findings = auditResult(report, result.status);
  summary(`## Runtime Playwright ${pin} security audit\n\n` +
    (findings.length ? findings.join("\n") : "No known npm advisories for the resolved packages."));
  if (findings.length) throw new Error("Review the runtime Playwright security findings in the job summary.");
}

// Download only the two known runtime packages. Do not follow dependency
// URLs, install lifecycle scripts or unpack a candidate on the runner.
export async function fetchPackage(name, version, get = download) {
  assert.ok(["playwright", "playwright-core"].includes(name) && stable.test(version));
  const metadata = await (await get(`${registry}/${name}/${version}`)).json();
  assert.equal(metadata.name, name);
  assert.equal(metadata.version, version);
  const tarball = `${registry}/${name}/-/${name}-${version}.tgz`;
  assert.equal(metadata.dist.tarball, tarball);
  const data = Buffer.from(await (await get(tarball)).arrayBuffer());
  assert.equal("sha512-" + createHash("sha512").update(data).digest("base64"), metadata.dist.integrity,
    `Unexpected npm integrity for ${name} ${version}`);
  return data;
}

const setup = `
set -eu
cd /app
for side in baseline candidate; do
  for pkg in playwright playwright-core; do
    target="/deps/$side/source/$pkg"
    mkdir -p "$target"
    tar -xzf "/app/$side-$pkg.tgz" -C "$target" --strip-components=1 --no-same-owner
  done
  env -u NODE_PATH node docker/runtime/install-browser-playwright.cjs "/deps/$side/source" "/deps/$side/node_modules"
done
exec env -u NODE_PATH node /app/scripts/benchmark-browser-playwright.mjs
`;

export function benchmarkArgs(folder, image) {
  return ["run", "--rm", "--init", "--read-only", "--network=none", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--user=1000:1000", "--cpus=2", "--memory=2g",
    "--pids-limit=384", "--shm-size=256m", "--tmpfs=/tmp:rw,nosuid,nodev,size=384m,mode=1777",
    "--tmpfs=/deps:rw,nosuid,nodev,size=192m,mode=1777", "--env=HOME=/tmp",
    "--mount", `type=bind,source=${folder},target=/app,readonly`, "--entrypoint=/usr/bin/timeout",
    image, "--kill-after=10s", "420s", "/bin/bash", "-c", setup];
}

export function browserImage(dockerfile, pin) {
  const match = /^ARG WEBDEV_BASE=(mcr\.microsoft\.com\/playwright:v([\d.]+)-noble@sha256:[a-f0-9]{64})$/mu.exec(dockerfile);
  assert.ok(match && match[2] === pin, "Expected matching digest-pinned Webdev image");
  return match[1];
}

// Only fixture inputs go into the container. Neither the workspace, its
// credentials nor a GitHub Actions command file is available to the candidate.
async function benchmark(pin, version, directory, image) {
  assert.ok(stable.test(version) && newer(version, pin), "Invalid benchmark version");
  // Only the benchmark job checks out the fixture files.
  const { policyScriptNames } = await import("./benchmark-browser-playwright.mjs");
  const assets = "packages/runtime-agent/assets/";
  for (const file of [
    "docker/runtime/install-browser-playwright.cjs", "scripts/benchmark-browser-playwright.mjs",
    ...policyScriptNames.map(name => "packages/browser-action-policy/" + name),
    ...["approval", "cli", "launcher"].map(name => assets + "shared-browser-" + name + ".js"),
    assets + "instafy/.agents/skills/instafy-web-research/references/link-only-sites.json",
  ]) {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, file), target);
  }
  for (const [side, release] of [["baseline", pin], ["candidate", version]]) {
    for (const name of ["playwright", "playwright-core"]) {
      fs.writeFileSync(path.join(directory, `${side}-${name}.tgz`), await fetchPackage(name, release));
    }
  }
  fs.chmodSync(directory, 0o755);
  const run = spawnSync("docker", benchmarkArgs(directory, image), { encoding: "utf8", timeout: 480_000 });
  if (run.status !== 0) {
    // Neither modern nor legacy workflow commands may reach the runner.
    const diagnostic = (run.stderr ?? "").slice(-1500).replace(/[^a-zA-Z0-9 ._()/-]/gu, " ");
    throw new Error(`Playwright comparison failed (status ${run.status}). ${diagnostic}`);
  }
  const { table, result } = readComparison(run.stdout, pin, version);
  summary(table);
  if (process.env.BENCHMARK_OUTPUT) fs.writeFileSync(process.env.BENCHMARK_OUTPUT, JSON.stringify(result, null, 2));
}

// Neither parse errors nor extra keys from the container should reach Actions.
export function readComparison(output, pin, version) {
  try {
    const parsed = JSON.parse(output);
    const table = comparison(parsed, pin, version);
    const side = data => {
      const clean = { version: data.version, optimized: data.optimized };
      for (const kind of ["standby", "small", "dense"]) {
        const { cpuMs, wallMs, rssMiB } = data[kind];
        clean[kind] = { cpuMs, wallMs, rssMiB };
      }
      return clean;
    };
    const result = { version: 1, rounds: 4, baseline: side(parsed.baseline), candidate: side(parsed.candidate) };
    return { table, result };
  } catch {
    throw new Error("Invalid Playwright comparison output");
  }
}

export function comparison(result, pin, version) {
  const { baseline, candidate } = result;
  assert.ok(result.version === 1 && result.rounds === 4 && baseline.version === pin &&
    candidate.version === version && typeof baseline.optimized === "boolean" &&
    typeof candidate.optimized === "boolean", "Unexpected benchmark metadata");
  const label = side => `${side.version} (${side.optimized ? "optimized" : "stock"})`;
  const lines = [
    "## Shared Browser · Playwright comparison", "",
    `| Case | Metric | ${label(baseline)} | ${label(candidate)} | Change |`,
    "|---|---|---:|---:|---:|",
  ];
  for (const kind of ["standby", "small", "dense"]) {
    for (const [field, unit] of [["cpuMs", "CPU ms"], ["wallMs", "Elapsed ms"], ["rssMiB", "RSS MiB"]]) {
      const a = baseline[kind][field];
      const b = candidate[kind][field];
      assert.ok([a, b].every(value => Number.isFinite(value) && value > 0 && value <= 1_000_000),
        "Invalid benchmark measurement");
      const delta = (b - a) * 100 / a;
      lines.push(`| ${kind} | ${unit} | ${a} | ${b} | ${delta > 0 ? "+" : ""}${delta.toFixed(1)}% |`);
    }
  }
  lines.push("", "Medians of four alternating pairs. Each read starts a fresh controller on a running browser (small 3 controls, dense 535).",
    "CPU covers the container. RSS is for the controller at standby exit or peak during a read.",
    "Both versions use the same Chromium. A stock result includes the loss of private optimizations.");
  return lines.join("\n");
}

async function main(command) {
  const dockerfile = fs.readFileSync(path.join(root, "docker/runtime/Dockerfile"), "utf8");
  const pin = runtimePin(dockerfile);
  if (command === "checkpoint") return checkpoint();
  if (command === "discover") return discover(pin);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "playwright-upgrade-"));
  try {
    if (command === "audit") return audit(pin, temporary);
    assert.equal(command, "benchmark");
    await benchmark(pin, process.env.CANDIDATE, temporary, browserImage(dockerfile, pin));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv[2]);
}
