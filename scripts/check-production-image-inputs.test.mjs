import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
// The on-demand browser host and its cost check use the same entrypoint and
// image inputs.
import "./runtime-browser-host.test.mjs";
import "./runtime-browser-cost.test.mjs";
import "./benchmark-browser-playwright.test.mjs";
import "./playwright-upgrades.test.mjs";
import "./local-browser-observe.test.mjs";
import { isPackBinName } from "./install-skill-packs.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const productionDockerfiles = [
  "packages/runtime-controller/Dockerfile",
  "packages/tunnel-broker/Dockerfile",
  "docker/runtime/Dockerfile",
  "docker/proxy/Dockerfile",
  "docker/provider-service/Dockerfile",
  "docker/git-edge/Dockerfile",
  "docker/git-shard/Dockerfile",
  "docker/origin-gateway/Dockerfile",
  "docker/speech-host/Dockerfile",
];

// This combined image is used by local development rather than publication,
// but pin it too so the repository has no special unpinned Dockerfile escape.
const localDockerfiles = ["docker/git-services-dev/Dockerfile"];
const pinnedImage = /^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/u;
const checksum = /^[0-9a-f]{64}$/u;

function read(relativePath) {
  return fs.readFileSync(path.join(repositoryRoot, relativePath), "utf8");
}

function argumentDefaults(source) {
  const defaults = new Map();
  for (const match of source.matchAll(/^ARG ([A-Za-z_][A-Za-z0-9_]*)=(\S+)$/gmu)) {
    defaults.set(match[1], match[2]);
  }
  return defaults;
}

function resolveBuildArguments(reference, defaults, relativePath) {
  let resolved = reference;
  for (let pass = 0; pass < 20 && resolved.includes("${"); pass += 1) {
    resolved = resolved.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (_, name) => {
      assert.ok(
        defaults.has(name),
        `${relativePath} FROM uses ${name} without a committed default`,
      );
      return defaults.get(name);
    });
  }
  assert.doesNotMatch(
    resolved,
    /\$\{/u,
    `${relativePath} FROM contains unresolved build arguments`,
  );
  return resolved;
}

// External image references only: a FROM naming a stage defined earlier in the
// same Dockerfile builds on that stage and pulls nothing.
function dockerfileFromReferences(source) {
  const stages = new Set();
  const references = [];
  for (const match of source.matchAll(/^FROM(?: --platform=\S+)? (\S+)(?: AS (\S+))?/gmu)) {
    if (!stages.has(match[1])) references.push(match[1]);
    if (match[2]) stages.add(match[2]);
  }
  return references;
}

function dockerfileStage(source, stageName) {
  const stages = [...source.matchAll(/^FROM(?: --platform=\S+)? \S+ AS (\S+)$/gmu)];
  const index = stages.findIndex((match) => match[1] === stageName);
  assert.notEqual(index, -1, `Dockerfile is missing stage ${stageName}`);
  const start = stages[index].index;
  const end = stages[index + 1]?.index ?? source.length;
  return source.slice(start, end);
}

function assertPinnedChecksumArgument(source, name, expected, relativePath) {
  const actual = argumentDefaults(source).get(name);
  assert.match(
    actual ?? "",
    checksum,
    `${relativePath} must give ${name} a full SHA-256 default`,
  );
  assert.equal(actual, expected, `${relativePath} has an unexpected ${name}`);
}

// One workflow step, from its name line to the next step (of any form) or job.
function workflowStep(source, name) {
  const start = source.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `workflow is missing step ${name}`);
  const next = source.slice(start + 1).search(/\n(?:      - |  [\w-]+:\n)/u);
  return next < 0 ? source.slice(start) : source.slice(start, start + next + 2);
}

// The runtime image has two publishers: the amd64 production release and the
// best-effort arm64 lane. Both build, scan and publish the same way.
const runtimePublishers = [
  { file: "publish-runtime-agent.yml", job: "build-scan-push", next: "assemble-release-manifest",
    architecture: "amd64", runner: "ubuntu-24.04", other: "arm64" },
  { file: "publish-runtime-agent-multiarch.yml", job: "build-scan-push-arm64", next: "assemble-multiarch",
    architecture: "arm64", runner: "ubuntu-24.04-arm", other: "amd64" },
];

function assertOrdered(source, label, ...needles) {
  let cursor = -1;
  for (const needle of needles) {
    const next = source.indexOf(needle, cursor + 1);
    assert.ok(next > cursor, `${label} is missing ordered input: ${needle}`);
    cursor = next;
  }
}

test("every repository Dockerfile pins external base images by digest", () => {
  for (const relativePath of [...productionDockerfiles, ...localDockerfiles]) {
    const source = read(relativePath);
    const syntax = source.match(/^# syntax=(\S+)$/mu);
    if (syntax) {
      assert.match(
        syntax[1],
        pinnedImage,
        `${relativePath} must pin its Dockerfile frontend by digest`,
      );
    }
    const defaults = argumentDefaults(source);
    const references = dockerfileFromReferences(source);
    assert.ok(references.length > 0, `${relativePath} must contain a FROM instruction`);

    for (const reference of references) {
      const resolved = resolveBuildArguments(reference, defaults, relativePath);
      if (resolved === "scratch") continue;
      assert.match(
        resolved,
        pinnedImage,
        `${relativePath} must pin ${resolved} as tag@sha256:<64 hex>`,
      );
    }
  }
});

test("runtime image inputs reject the vulnerable Chromium and Go crypto baselines", () => {
  const runtimePath = "docker/runtime/Dockerfile";
  const runtimeSource = read(runtimePath);
  const runtimeDefaults = argumentDefaults(runtimeSource);

  assert.equal(
    runtimeDefaults.get("RUNTIME_BASE"),
    "debian:trixie-slim@sha256:d7e12182ce18b85b93007c1dedf31f2d29e01ccf3182cc4017c709b6259bc132",
  );
  assert.equal(
    runtimeDefaults.get("CHROMIUM_MIN_VERSION"),
    "152.0.7977.82-1~deb13u1",
  );
  assert.match(
    dockerfileStage(runtimeSource, "runtime"),
    /^ARG CHROMIUM_MIN_VERSION$/mu,
  );
  assert.match(
    dockerfileStage(runtimeSource, "runtime"),
    /test -n "\$\{CHROMIUM_MIN_VERSION\}"/u,
  );
  assert.match(
    dockerfileStage(runtimeSource, "runtime"),
    /dpkg --compare-versions[\s\S]*chromium\)" ge "\$\{CHROMIUM_MIN_VERSION\}"/u,
  );

  const webrtcSenderModule = read("packages/browser-webrtc-sender/go.mod");
  assert.equal(runtimeDefaults.get("GO_VERSION"), "1.26.12");
  assert.match(webrtcSenderModule, /^\s*golang\.org\/x\/crypto v0\.60\.0 \/\/ indirect$/mu);
  assert.match(webrtcSenderModule, /^\s*golang\.org\/x\/net v0\.64\.0 \/\/ indirect$/mu);
  assert.match(webrtcSenderModule, /^\s*golang\.org\/x\/sys v0\.50\.0 \/\/ indirect$/mu);
  // pion/dtls 3.1.14 fixes CVE-2026-135388, CVE-2026-135389, CVE-2026-135390 and CVE-2026-135392.
  assert.match(webrtcSenderModule, /^\s*github\.com\/pion\/dtls\/v3 v3\.1\.14 \/\/ indirect$/mu);
});

test("base runtime refreshes inherited Debian packages and enforces minimum versions", () => {
  const source = read("docker/runtime/Dockerfile");
  const defaults = argumentDefaults(source);
  const runtime = dockerfileStage(source, "runtime");
  const packages = [
    ["gzip", "GZIP_MIN_VERSION", "1.13-1+deb13u1"],
    ["libpcre2-8-0", "PCRE2_MIN_VERSION", "10.46-1~deb13u2"],
    ["libsqlite3-0", "SQLITE3_MIN_VERSION", "3.46.1-7+deb13u2"],
    ["apt", "APT_MIN_VERSION", "3.0.4"],
    ["libapt-pkg7.0", "APT_MIN_VERSION", "3.0.4"],
    ["libzstd1", "ZSTD_MIN_VERSION", "1.5.7+dfsg-1+deb13u1"],
    // glibc 2.41-12+deb13u6 fixes CVE-2026-136270.
    ["libc-bin", "GLIBC_MIN_VERSION", "2.41-12+deb13u6"],
    ["libc6", "GLIBC_MIN_VERSION", "2.41-12+deb13u6"],
    ["login.defs", "SHADOW_MIN_VERSION", "1:4.17.5-0+deb13u1"],
    ["passwd", "SHADOW_MIN_VERSION", "1:4.17.5-0+deb13u1"],
  ];
  for (const [name, argument, minimum] of packages) {
    assert.equal(defaults.get(argument), minimum);
    assert.ok(runtime.includes(`ARG ${argument}\n`));
    assertOrdered(runtime, name, "apt-get update", "apt-get install -y --no-install-recommends",
      `      ${name} \\\n`, `test -n "\${${argument}}"`,
      `dpkg --compare-versions "$(dpkg-query -W -f='\${Version}' ${name})" ge "\${${argument}}"`,
      "rm -rf /var/lib/apt/lists/*");
  }
});

test("every published Debian service refreshes inherited packages at its release's security floors", () => {
  const bookwormPackages = [
    ["libpcre2-8-0", "PCRE2_MIN_VERSION", "10.42-1+deb12u1"],
    ["perl-base", "PERL_BASE_MIN_VERSION", "5.36.0-7+deb12u4"],
    ["apt", "APT_MIN_VERSION", "2.6.2"],
    ["libapt-pkg6.0", "APT_MIN_VERSION", "2.6.2"],
    ["libpam-modules", "PAM_MIN_VERSION", "1.5.2-6+deb12u3"],
    ["libpam-modules-bin", "PAM_MIN_VERSION", "1.5.2-6+deb12u3"],
    ["libpam-runtime", "PAM_MIN_VERSION", "1.5.2-6+deb12u3"],
    ["libpam0g", "PAM_MIN_VERSION", "1.5.2-6+deb12u3"],
    ["libzstd1", "ZSTD_MIN_VERSION", "1.5.4+dfsg2-5+deb12u1"],
    ["zlib1g", "ZLIB_MIN_VERSION", "1:1.2.13.dfsg-1+deb12u1"],
    // util-linux 2.38.1-5+deb12u4 fixes CVE-2026-53613; bsdutils carries epoch 1.
    ["bsdutils", "BSDUTILS_MIN_VERSION", "1:2.38.1-5+deb12u4"],
    ["libblkid1", "UTIL_LINUX_MIN_VERSION", "2.38.1-5+deb12u4"],
    ["libmount1", "UTIL_LINUX_MIN_VERSION", "2.38.1-5+deb12u4"],
    ["libsmartcols1", "UTIL_LINUX_MIN_VERSION", "2.38.1-5+deb12u4"],
    ["libuuid1", "UTIL_LINUX_MIN_VERSION", "2.38.1-5+deb12u4"],
    ["mount", "UTIL_LINUX_MIN_VERSION", "2.38.1-5+deb12u4"],
    ["util-linux", "UTIL_LINUX_MIN_VERSION", "2.38.1-5+deb12u4"],
    ["util-linux-extra", "UTIL_LINUX_MIN_VERSION", "2.38.1-5+deb12u4"],
    // glibc 2.36-9+deb12u15 fixes CVE-2026-136270.
    ["libc-bin", "GLIBC_MIN_VERSION", "2.36-9+deb12u15"],
    ["libc6", "GLIBC_MIN_VERSION", "2.36-9+deb12u15"],
    ["login", "SHADOW_MIN_VERSION", "1:4.13.1+dfsg1-0+deb12u1"],
    ["passwd", "SHADOW_MIN_VERSION", "1:4.13.1+dfsg1-0+deb12u1"],
  ];
  const trixiePackages = [
    ["gzip", "GZIP_MIN_VERSION", "1.13-1+deb13u1"],
    ["libpcre2-8-0", "PCRE2_MIN_VERSION", "10.46-1~deb13u2"],
    ["libsqlite3-0", "SQLITE3_MIN_VERSION", "3.46.1-7+deb13u2"],
    ["perl-base", "PERL_BASE_MIN_VERSION", "5.40.1-6+deb13u1"],
    ["apt", "APT_MIN_VERSION", "3.0.4"],
    ["libapt-pkg7.0", "APT_MIN_VERSION", "3.0.4"],
    ["zlib1g", "ZLIB_MIN_VERSION", "1:1.3.dfsg+really1.3.1-1+deb13u1"],
    ["libzstd1", "ZSTD_MIN_VERSION", "1.5.7+dfsg-1+deb13u1"],
    // glibc 2.41-12+deb13u6 fixes CVE-2026-136270.
    ["libc-bin", "GLIBC_MIN_VERSION", "2.41-12+deb13u6"],
    ["libc6", "GLIBC_MIN_VERSION", "2.41-12+deb13u6"],
    ["login.defs", "SHADOW_MIN_VERSION", "1:4.17.5-0+deb13u1"],
    ["passwd", "SHADOW_MIN_VERSION", "1:4.17.5-0+deb13u1"],
  ];
  const expected = new Map([
    ["packages/runtime-controller/Dockerfile", ["bookworm", bookwormPackages]],
    ["packages/tunnel-broker/Dockerfile", ["bookworm", bookwormPackages]],
    ["docker/proxy/Dockerfile", ["bookworm", bookwormPackages]],
    ["docker/git-edge/Dockerfile", ["trixie", trixiePackages]],
    ["docker/git-shard/Dockerfile", ["trixie", trixiePackages]],
    ["docker/origin-gateway/Dockerfile", ["trixie", trixiePackages]],
  ]);
  const publishedDockerfiles = [...read(".github/workflows/publish-production-services.yml")
    .matchAll(/^\s+dockerfile: (\S+)$/gmu)].map((match) => match[1]);
  const debianDockerfiles = publishedDockerfiles.filter((relativePath) => {
    const source = read(relativePath);
    const reference = dockerfileFromReferences(source).at(-1);
    return resolveBuildArguments(reference, argumentDefaults(source), relativePath)
      .startsWith("debian:");
  });
  assert.deepEqual(debianDockerfiles.sort(), [...expected.keys()].sort(),
    "a new published Debian service needs reviewed security-package coverage");

  // Speech host is a production image, but not a cell in the service publisher.
  expected.set("docker/speech-host/Dockerfile", ["bookworm", bookwormPackages]);
  for (const [relativePath, [release, packages]] of expected) {
    const source = read(relativePath);
    const runtime = relativePath === "docker/speech-host/Dockerfile"
      ? source : dockerfileStage(source, "runtime");
    const defaults = argumentDefaults(source);
    const reference = resolveBuildArguments(dockerfileFromReferences(runtime)[0], defaults, relativePath);
    assert.ok(reference.includes(`${release}-slim@sha256:`),
      `${relativePath} security floors must match its final base distribution`);
    for (const [name, argument, minimum] of packages) {
      assert.equal(defaults.get(argument), minimum, `${relativePath}: ${argument}`);
      assert.ok(runtime.includes(`ARG ${argument}=${minimum}\n`),
        `${relativePath}: security argument must be in the final stage`);
      assertOrdered(runtime, `${relativePath}: ${name}`,
        "apt-get update", "apt-get install -y --no-install-recommends",
        `      ${name} \\\n`, `test -n "\${${argument}}"`,
        `dpkg --compare-versions "$(dpkg-query -W -f='\${Version}' ${name})" ge "\${${argument}}"`,
        "rm -rf /var/lib/apt/lists/*");
    }
  }
});

test("affected runtime images refresh every util-linux security binary", () => {
  const expectedStages = new Map([
    ["docker/git-edge/Dockerfile", ["runtime"]],
    ["docker/git-shard/Dockerfile", ["runtime"]],
    ["docker/origin-gateway/Dockerfile", ["runtime"]],
    ["docker/runtime/Dockerfile", ["runtime", "runtime-webdev"]],
    ["docker/git-services-dev/Dockerfile", ["runtime"]],
  ]);
  const securityPackages = ["bsdutils", "login", "mount", "util-linux"];

  for (const [relativePath, stageNames] of expectedStages) {
    const source = read(relativePath);
    for (const stageName of stageNames) {
      const installLines = dockerfileStage(source, stageName)
        .split("\n")
        .map((line) => line.trim());
      for (const packageName of securityPackages) {
        const actualCount = installLines.filter(
          (line) => line === packageName || line === `${packageName} \\`,
        ).length;
        assert.equal(
          actualCount,
          1,
          `${relativePath} stage ${stageName} must install ${packageName} exactly once`,
        );
      }
    }
  }
});

// Alpine drops a package's previous -rN build from its index when it rebuilds
// the package, so an exact "name=version" pin in apk add stops resolving and
// fails every publish until someone bumps it (OpenSSL 3.5.8-r0 in #448, zlib in
// #1006, OpenSSL 3.5.9-r0 in #1241). The provider image therefore installs each
// package at a floor: "name>=${*_MIN_VERSION}", with the floor held at the last
// version known to fix its CVEs or to have passed the publishers' scan. The
// digest-pinned alpine:3.23 base keeps apk on that stable branch.
const providerServiceFloors = [
  ["musl", "MUSL_MIN_VERSION", "1.2.5-r24"],
  ["musl-utils", "MUSL_MIN_VERSION", "1.2.5-r24"],
  ["zlib", "ZLIB_MIN_VERSION", "1.3.2-r1"],
  ["busybox", "BUSYBOX_MIN_VERSION", "1.37.0-r31"],
  ["busybox-binsh", "BUSYBOX_MIN_VERSION", "1.37.0-r31"],
  ["ssl_client", "BUSYBOX_MIN_VERSION", "1.37.0-r31"],
  ["libcrypto3", "OPENSSL_MIN_VERSION", "3.5.9-r1"],
  ["libssl3", "OPENSSL_MIN_VERSION", "3.5.9-r1"],
  ["docker-cli", "DOCKER_CLI_MIN_VERSION", "29.5.2-r0"],
  ["docker-cli-buildx", "DOCKER_BUILDX_MIN_VERSION", "0.30.1-r6"],
  ["docker-cli-compose", "DOCKER_COMPOSE_MIN_VERSION", "2.40.3-r6"],
];

// Every package the final stage's apk add installs, as written.
function finalStageApkPackages(source) {
  const finalStage = source.slice([...source.matchAll(/^FROM /gmu)].at(-1).index)
    .replace(/\\\n/gu, " ");
  return [...finalStage.matchAll(/^RUN apk add (.*)$/gmu)]
    .flatMap((match) => match[1].trim().split(/\s+/u))
    .filter((word) => !word.startsWith("--"))
    .map((word) => word.replace(/^"(.*)"$/u, "$1"));
}

function assertProviderServiceFloors(source, relativePath) {
  const finalStage = source.slice([...source.matchAll(/^FROM /gmu)].at(-1).index);
  for (const [, argument, minimum] of providerServiceFloors) {
    assert.equal(argumentDefaults(source).get(argument), minimum,
      `${relativePath}: ${argument} must stay at the last known-fixed version`);
    assert.ok(finalStage.includes(`ARG ${argument}=${minimum}\n`),
      `${relativePath}: ${argument} must be declared in the final stage`);
  }
  const packages = finalStageApkPackages(source);
  for (const entry of packages) {
    assert.match(entry, /^[a-z0-9][a-z0-9.+_-]*>=\$\{[A-Z0-9_]+_MIN_VERSION\}$/u,
      `${relativePath}: apk add ${entry} must be a floor ("name>=\${*_MIN_VERSION}"), ` +
        "not an exact pin Alpine's next rebuild stops serving");
  }
  assert.deepEqual(packages,
    providerServiceFloors.map(([name, argument]) => `${name}>=\${${argument}}`),
    `${relativePath} installs an unreviewed package set`);
}

test("provider service installs the complete Docker CLI toolchain and patched base libraries at floors", () => {
  const relativePath = "docker/provider-service/Dockerfile";
  const source = read(relativePath);

  assert.match(
    source,
    /^FROM alpine:3\.23@sha256:fd791d74b68913cbb027c6546007b3f0d3bc45125f797758156952bc2d6daf40$/mu,
  );
  assertProviderServiceFloors(source, relativePath);
  assert.doesNotMatch(source, /^FROM docker:/mu);

  const rejected = [
    ["an exact pin", source.replace('"libcrypto3>=${', '"libcrypto3=${')],
    ["a fuzzy pin", source.replace('"docker-cli>=${', '"docker-cli~${')],
    ["a floor below the last known-fixed version",
      source.replace("ARG OPENSSL_MIN_VERSION=3.5.9-r1\n", "ARG OPENSSL_MIN_VERSION=3.5.8-r0\n")],
    ["an unbounded package", source.replace('"zlib>=${ZLIB_MIN_VERSION}"', "zlib")],
    ["a dropped package", source.replace('    "docker-cli-compose>=${DOCKER_COMPOSE_MIN_VERSION}"', "")
      .replace('"docker-cli-buildx>=${DOCKER_BUILDX_MIN_VERSION}" \\', '"docker-cli-buildx>=${DOCKER_BUILDX_MIN_VERSION}"')],
  ];
  for (const [label, mutated] of rejected) {
    assert.notEqual(mutated, source, `the ${label} fixture must change the Dockerfile`);
    assert.throws(() => assertProviderServiceFloors(mutated, relativePath),
      assert.AssertionError, `the provider floor check must reject ${label}`);
  }
});

test("both runtimes verify and replace only pnpm's bundled tar for node-gyp", () => {
  const relativePath = "docker/runtime/Dockerfile";
  const source = read(relativePath);
  assert.equal(argumentDefaults(source).get("PNPM_TAR_VERSION"), "8.1.10");
  assertPinnedChecksumArgument(
    source,
    "PNPM_TAR_SHA256",
    "134ec412a04dfb0954f61f410dc4f740ed712d65715e87138de3c8c5b851e581",
    relativePath,
  );
  const target = "*/node_modules/pnpm/dist/node_modules/tar";
  const lookup = "find /usr -type d -path '" + target + "'";
  const guard = 'case "$pt_dir" in /usr/' + target + ') ;; *) exit 1 ;; esac';
  assert.doesNotMatch(source.replaceAll(lookup, "").replaceAll(guard, ""), /pnpm\/dist\/node_modules/u,
    "pnpm's adapted node-gyp and undici must stay intact");
  for (const stage of ["runtime", "runtime-webdev"]) {
    const body = dockerfileStage(source, stage);
    const steps = [
      "\nARG PNPM_TAR_VERSION\n",
      "\nARG PNPM_TAR_SHA256\n",
      'npm install -g "pnpm@${PNPM_VERSION}"',
      '"https://registry.npmjs.org/tar/-/tar-${PNPM_TAR_VERSION}.tgz"',
      '--output /tmp/pnpm-tar.tgz &&',
      '"${PNPM_TAR_SHA256}" /tmp/pnpm-tar.tgz | sha256sum --check --status &&',
      'pt_dirs="$(' + lookup + ')" &&',
      'test -n "$pt_dirs" &&',
      "printf '%s\\n' \"$pt_dirs\" | while IFS= read -r pt_dir; do",
      guard,
      'rm -rf "$pt_dir" && mkdir -p "$pt_dir" &&',
      'tar -xzf /tmp/pnpm-tar.tgz -C "$pt_dir" --strip-components=1 &&',
      '"$pt_dir/package.json" "${PNPM_TAR_VERSION}" || exit 1',
      'rm /tmp/pnpm-tar.tgz &&',
    ];
    let position = -1;
    for (const step of steps) {
      const next = body.indexOf(step);
      assert.ok(next > position, stage + " missing or out of order " + step);
      position = next;
    }
  }
});

test("runtime downloads verify architecture-bound checksums before extraction", () => {
  const relativePath = "docker/runtime/Dockerfile";
  const source = read(relativePath);
  const ratholeAmd64 =
    "3e7d0d0f365120cd3cd351d147d1a12ee960c8068b464d4dd533a3821873b80e";
  const ratholeArm64 =
    "fa4a6fc63d86f8f1faa7c103a845e4715ce79a048455c0eec897b27237576564";
  const uBlock =
    "d5811c79278f27001ae0be090e824577c505cc2b4151997e252462df9f11ba36";

  assertPinnedChecksumArgument(
    source,
    "RATHOLE_SHA256_AMD64",
    ratholeAmd64,
    relativePath,
  );
  assertPinnedChecksumArgument(
    source,
    "RATHOLE_SHA256_ARM64",
    ratholeArm64,
    relativePath,
  );
  assertPinnedChecksumArgument(
    source,
    "UBOLITE_SHA256_AMD64",
    uBlock,
    relativePath,
  );
  assertPinnedChecksumArgument(
    source,
    "UBOLITE_SHA256_ARM64",
    uBlock,
    relativePath,
  );
  assert.equal(
    [...source.matchAll(/sha256sum --check --status/gu)].length,
    15,
    "runtime and webdev downloads must each verify their archive",
  );
  assert.equal(
    [...source.matchAll(/curl --proto '=https' --tlsv1\.2/gu)].length,
    15,
    "runtime release downloads must enforce HTTPS and TLS 1.2+",
  );

  // pnpm 11.29.1 is the first pnpm 11 that vendors node-tar 8. The tar 7 copies
  // of earlier releases have HIGH advisories that no tar 7 release fixes.
  assert.equal(argumentDefaults(source).get("PNPM_VERSION"), "11.29.1");

  // npm's vendored vulnerable packages must stay pinned by exact version and
  // tarball checksum, and both runtime flavors must verify every replaced
  // module's version after extraction.
  assert.equal(argumentDefaults(source).get("NPM_TAR_VERSION"), "7.5.24");
  assertPinnedChecksumArgument(
    source,
    "NPM_TAR_SHA256",
    "c6720e7bb10839d1bc01261741b12ec0e5f46d16f15f5e5691ce6bae561d85f6",
    relativePath,
  );
  assert.equal(
    argumentDefaults(source).get("BRACE_EXPANSION_VERSION"),
    "5.1.6",
  );
  assertPinnedChecksumArgument(
    source,
    "BRACE_EXPANSION_SHA256",
    "b48af9ac230f8fc465a12e6d71dc825fad1816d006e8bddbb324d96b80ec85d5",
    relativePath,
  );
  assert.equal(argumentDefaults(source).get("IP_ADDRESS_VERSION"), "10.3.1");
  assertPinnedChecksumArgument(
    source,
    "IP_ADDRESS_SHA256",
    "ad1790063beea11a312c801df30d58e147de762f4f77787552376eb7424623e5",
    relativePath,
  );
  assert.equal(argumentDefaults(source).get("HTTP_CACHE_SEMANTICS_VERSION"), "4.3.0");
  assertPinnedChecksumArgument(
    source,
    "HTTP_CACHE_SEMANTICS_SHA256",
    "d75e1e6a11587954da5e2f0e2b5c4b397a16d28cc2f7bdf64e9027fc2fe593ee",
    relativePath,
  );
  // npm vendors an older undici (CVE-2026-19534, CVE-2026-109869).
  assert.equal(argumentDefaults(source).get("UNDICI_VERSION"), "6.29.1");
  assertPinnedChecksumArgument(
    source,
    "UNDICI_SHA256",
    "29c4b8e0b2d86cb8795571c1959012ce057a14ecfd34858335f47c31e770a04f",
    relativePath,
  );
  // Patch EVERY npm installation in the image, not one hardcoded prefix: the
  // webdev (Playwright) base ships a second npm at /usr/lib/node_modules that
  // the /usr/local-only patch missed (run 30750744597, webdev cells only).
  assert.equal(
    [...source.matchAll(
      /for nt_dir in \$\(find \/usr -type d -path '\*\/node_modules\/npm\/node_modules\/tar'/gu,
    )].length,
    2,
    "both runtime flavors must patch every npm root's tar",
  );
  assert.doesNotMatch(
    source,
    /tar -xzf \/tmp\/npm-tar\.tgz -C \/usr\/local/u,
    "the patch must not target a single hardcoded npm prefix",
  );
  assert.equal(
    [...source.matchAll(
      /for be_dir in \$\(find \/usr -type d -path '\*\/node_modules\/npm\/node_modules\/brace-expansion'/gu,
    )].length,
    2,
    "both runtime flavors must patch every npm root's brace-expansion",
  );
  assert.doesNotMatch(
    source,
    /tar -xzf \/tmp\/brace-expansion\.tgz -C \/usr\/local/u,
    "the patch must not target a single hardcoded npm prefix",
  );
  assert.equal(
    [...source.matchAll(
      /for ia_dir in \$\(find \/usr -type d -path '\*\/node_modules\/npm\/node_modules\/ip-address'/gu,
    )].length,
    2,
    "both runtime flavors must patch every npm root's ip-address",
  );
  assert.doesNotMatch(
    source,
    /tar -xzf \/tmp\/ip-address\.tgz -C \/usr\/local/u,
    "the patch must not target a single hardcoded npm prefix",
  );
  for (const stage of ["runtime", "runtime-webdev"]) {
    const body = dockerfileStage(source, stage);
    assert.match(body, /find \/usr -type d -path '\*\/node_modules\/npm\/node_modules\/http-cache-semantics'/u);
    assert.ok(body.includes('test -n "$hc_dirs"'));
    assert.ok(body.includes('"${HTTP_CACHE_SEMANTICS_SHA256}" /tmp/http-cache-semantics.tgz | sha256sum --check --status'));
    assert.ok(body.includes('tar -xzf /tmp/http-cache-semantics.tgz -C "$hc_dir"'));
    assert.ok(body.includes('"$hc_dir/package.json" "${HTTP_CACHE_SEMANTICS_VERSION}" || exit 1'));
  }
  assert.equal(
    [...source.matchAll(
      /for un_dir in \$\(find \/usr -type d -path '\*\/node_modules\/npm\/node_modules\/undici'/gu,
    )].length,
    2,
    "both runtime flavors must patch every npm root's undici",
  );
  // The Playwright base's OpenSSL must be upgraded to a fixed Ubuntu build.
  assert.equal(
    argumentDefaults(source).get("WEBDEV_OPENSSL_MIN_VERSION"),
    "3.0.13-0ubuntu3.16",
  );
  const webdevStage = source.slice(source.indexOf("FROM ${WEBDEV_BASE} AS runtime-webdev"));
  for (const pkg of ["libssl3t64", "openssl"]) {
    assert.match(
      webdevStage,
      new RegExp(`dpkg-query -W -f='\\$\\{Version\\}' ${pkg}\\)" ge "\\$\\{WEBDEV_OPENSSL_MIN_VERSION\\}"`, "u"),
      `webdev must verify ${pkg} reaches the fixed OpenSSL build`,
    );
  }
  // The Playwright base's libbrotli1 must be upgraded to the build that fixes CVE-2026-111497.
  assert.equal(argumentDefaults(source).get("WEBDEV_BROTLI_MIN_VERSION"), "1.1.0-2ubuntu0.1");
  assert.match(
    webdevStage,
    /dpkg-query -W -f='\$\{Version\}' libbrotli1\)" ge "\$\{WEBDEV_BROTLI_MIN_VERSION\}"/u,
    "webdev must verify libbrotli1 reaches the fixed build",
  );
  // The Playwright base's apt must be upgraded to the build that fixes CVE-2026-109518.
  assert.equal(argumentDefaults(source).get("WEBDEV_APT_MIN_VERSION"), "2.8.4ubuntu0.1");
  for (const pkg of ["apt", "libapt-pkg6.0t64"]) {
    assert.match(
      webdevStage,
      new RegExp(`dpkg-query -W -f='\\$\\{Version\\}' ${pkg.replaceAll(".", "\\.")}\\)" ge "\\$\\{WEBDEV_APT_MIN_VERSION\\}"`, "u"),
      `webdev must verify ${pkg} reaches the fixed apt build`,
    );
  }
  // The Playwright base's glibc must be upgraded to the build that fixes CVE-2026-136270,
  // and its dbus to the build that fixes CVE-2026-143951.
  for (const [argument, minimum, packages] of [
    ["WEBDEV_GLIBC_MIN_VERSION", "2.39-0ubuntu8.13", ["libc6", "libc-bin"]],
    ["WEBDEV_DBUS_MIN_VERSION", "1.14.10-4ubuntu4.2", [
      "dbus", "dbus-bin", "dbus-daemon", "dbus-session-bus-common", "dbus-system-bus-common",
      "dbus-user-session", "libdbus-1-3",
    ]],
  ]) {
    assert.equal(argumentDefaults(source).get(argument), minimum);
    assert.ok(webdevStage.includes(`ARG ${argument}\n`), `webdev must declare ${argument}`);
    for (const pkg of packages) {
      assertOrdered(webdevStage, `webdev ${pkg}`,
        "apt-get update", "apt-get install -y --no-install-recommends",
        `      ${pkg} \\\n`,
        `dpkg --compare-versions "$(dpkg-query -W -f='\${Version}' ${pkg})" ge "\${${argument}}"`,
        "rm -rf /var/lib/apt/lists/*");
    }
  }
  // Each flavor fails the build if any vendored copy is left unpatched.
  assert.equal(
    [...source.matchAll(/unpatched npm tar copies/gu)].length,
    2,
    "both runtime flavors must fail closed on a remaining vulnerable copy",
  );
  assert.equal(
    [...source.matchAll(/unpatched brace-expansion copies/gu)].length,
    2,
    "both runtime flavors must fail closed on a remaining vulnerable copy",
  );
  assert.equal(
    [...source.matchAll(/unpatched ip-address copies/gu)].length,
    2,
    "both runtime flavors must fail closed on a remaining vulnerable copy",
  );
  assert.equal(
    [...source.matchAll(/unpatched undici copies/gu)].length,
    2,
    "both runtime flavors must fail closed on a remaining vulnerable copy",
  );

  // Anchor each download on its own URL/target rather than "first curl in the
  // stage": the stages also contain the npm dependency patch downloads.
  const ratholeCurl = 'curl --proto \'=https\' --tlsv1.2 --fail --location --silent --show-error -o /tmp/rathole.zip';
  const firstRathole = source.indexOf(
    ratholeCurl,
    source.indexOf("FROM ${RUNTIME_BASE} AS runtime"),
  );
  const webdev = source.indexOf("FROM ${WEBDEV_BASE} AS runtime-webdev");
  const uBlockDownload = source.indexOf("ublock.zip", source.indexOf("FROM ${RUNTIME_BASE} AS browser-extensions"));
  const secondRathole = source.indexOf(ratholeCurl, webdev);
  for (const [label, start, archive, extraction] of [
    ["runtime Rathole", firstRathole, "/tmp/rathole.zip", "unzip -q /tmp/rathole.zip"],
    ["shared uBlock", uBlockDownload, "/tmp/ublock.zip", "unzip -q /tmp/ublock.zip"],
    ["webdev Rathole", secondRathole, "/tmp/rathole.zip", "unzip -q /tmp/rathole.zip"],
  ]) {
    const verify = source.indexOf("sha256sum --check --status", start);
    const use = source.indexOf(extraction, start);
    assert.ok(start >= 0, `${label} download is missing`);
    assert.ok(source.indexOf(archive, start) < verify, `${label} archive is not downloaded`);
    assert.ok(verify > start && verify < use, `${label} must verify before extraction`);
  }
});

test("both runtime images carry the browser host stack and one shared uBlock download", () => {
  const source = read("docker/runtime/Dockerfile");
  const extensions = dockerfileStage(source, "browser-extensions");
  assert.match(extensions, /^FROM \$\{RUNTIME_BASE\} AS browser-extensions$/mu);
  assert.equal([...source.matchAll(/uBOLite_\$\{UBOLITE_VERSION\}\.chromium\.zip/gu)].length, 1, "uBlock is downloaded once");
  assert.ok(extensions.includes("ublock.zip"));
  for (const stage of ["runtime", "runtime-webdev"]) {
    const lines = dockerfileStage(source, stage).split("\n");
    assert.equal(lines.filter((line) => line === "COPY --from=browser-extensions /opt/instafy/extensions /opt/instafy/extensions").length, 1, stage);
    // X/VNC, the window manager, xdpyinfo and ffmpeg for the WebRTC sender.
    for (const name of ["fluxbox", "ffmpeg", "tigervnc-standalone-server", "tigervnc-common", "x11-utils"]) {
      assert.equal(lines.filter((line) => line.trim() === `${name} \\`).length, 1, `${stage} installs ${name}`);
    }
  }

  // The base image keeps Debian's Chromium behind its version gate, and the
  // browser host gets private Node and Playwright copies whose resolution the
  // build checks.
  const runtime = dockerfileStage(source, "runtime");
  assert.match(runtime, /^      chromium \\$/mu);
  assert.match(runtime, /dpkg --compare-versions[\s\S]*chromium\)" ge "\$\{CHROMIUM_MIN_VERSION\}"/u);
  assertOrdered(runtime, "private browser host runtime",
    'npm install -g "playwright@${PLAYWRIGHT_VERSION}"',
    "host_root=/opt/instafy/browser-host;",
    'install -m 0755 "$(command -v node)" "${host_root}/bin/node";',
    'env -u NODE_PATH "${host_root}/bin/node" /tmp/install-browser-playwright.cjs');
  for (const stage of ["runtime", "runtime-webdev"]) {
    assertOrdered(dockerfileStage(source, stage), stage,
      "source=docker/runtime/install-browser-playwright.cjs",
      'env -u NODE_PATH', '/tmp/install-browser-playwright.cjs "$(npm root -g)"');
  }
});

test("tunnel broker verifies the selected Rathole asset", () => {
  const relativePath = "packages/tunnel-broker/Dockerfile";
  const source = read(relativePath);
  assertPinnedChecksumArgument(
    source,
    "RATHOLE_SHA256_AMD64",
    "3e7d0d0f365120cd3cd351d147d1a12ee960c8068b464d4dd533a3821873b80e",
    relativePath,
  );
  assertPinnedChecksumArgument(
    source,
    "RATHOLE_SHA256_ARM64",
    "fa4a6fc63d86f8f1faa7c103a845e4715ce79a048455c0eec897b27237576564",
    relativePath,
  );
  assertOrdered(
    source,
    relativePath,
    "curl --proto '=https' --tlsv1.2",
    "sha256sum --check --status",
    "unzip -j /tmp/rathole.zip",
  );
});

test("cargo-chef installation is version-locked", () => {
  for (const relativePath of ["docker/runtime/Dockerfile", "docker/proxy/Dockerfile"]) {
    const source = read(relativePath);
    assert.match(source, /^ARG CARGO_CHEF_VERSION=0\.1\.77$/mu);
    const installs = [
      ...source.matchAll(
        /^RUN cargo install cargo-chef --version "\$\{CARGO_CHEF_VERSION\}" --locked$/gmu,
      ),
    ];
    assert.equal(installs.length, 1, `${relativePath} must pin its cargo-chef install`);
  }
});

test("full Git image builds share compilation and keep separate final stages", () => {
  const { scripts } = JSON.parse(read("package.json"));
  const builders = ["git-edge", "git-shard"].map((binary) => {
    const source = read(`docker/${binary}/Dockerfile`);
    const builder = dockerfileStage(source, "builder");
    const runtime = dockerfileStage(source, "runtime");
    assert.equal(argumentDefaults(builder).get("GIT_SERVICE_BUILD"), binary);
    assert.deepEqual(runtime.match(/^COPY --from=builder .*$/gmu), [
      `COPY --from=builder /src/packages/git-service/target/\${BUILD_ARTIFACT_DIR}/${binary} /usr/local/bin/${binary}`,
    ]);
    assert.ok(runtime.includes(`ENTRYPOINT ["/usr/local/bin/${binary}"]`));
    for (const suffix of ["", ":push"]) {
      const command = `build:image:${binary}${suffix}`;
      const all = scripts[`build:images${suffix}`].split(" && ");
      assert.deepEqual(all.filter((step) => step.startsWith(`pnpm run ${command} `)), [
        `pnpm run ${command} --build-arg GIT_SERVICE_BUILD=both`,
      ]);
      assert.ok(scripts[command].includes(`-f docker/${binary}/Dockerfile`));
      assert.ok(!scripts[command].includes("GIT_SERVICE_BUILD"));
    }
    // With the aggregate override, the complete builder inputs must match.
    return source.slice(0, source.indexOf(runtime)).replace(`ARG GIT_SERVICE_BUILD=${binary}\n`, "ARG GIT_SERVICE_BUILD=both\n");
  });
  assert.equal(builders[0], builders[1]);

  const command = builders[0].slice(builders[0].indexOf('case "$GIT_SERVICE_BUILD"'));
  for (const mode of ["git-edge", "git-shard", "both", "other"]) {
    const run = spawnSync("sh", ["-ec", `cargo() { printf '%s\\n' "$@"; }\n${command}`], {
      encoding: "utf8",
      env: { BUILD_PROFILE: "release", GIT_SERVICE_BUILD: mode },
    });
    if (mode === "other") {
      assert.equal(run.status, 2);
      assert.equal(run.stdout, "");
      continue;
    }
    assert.equal(run.status, 0, run.stderr);
    const targets = mode === "both" ? ["git-edge", "git-shard"] : [mode];
    assert.deepEqual(run.stdout.trimEnd().split("\n"), [
      "build", "--profile", "release", "--manifest-path", "packages/git-service/Cargo.toml",
      "--locked", ...targets.flatMap((name) => ["--bin", name]),
    ]);
  }
});

test("runtime contract, Git and Origin source edits rebuild the binaries without invalidating the dependency cook", () => {
  const file = read("docker/runtime/Dockerfile");
  const steps = (stage) => dockerfileStage(file, stage)
    .replace(/\\\n\s*/gu, " ").split("\n").map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const chef = steps("chef");
  const deps = steps("builder-deps");
  const builder = steps("builder");
  const copies = (stage) => stage.filter((line) => /^(?:COPY|ADD)\s/iu.test(line));
  // A broad context copy would also bring implementation files into the cook.
  assert.deepEqual(copies(chef), [
    "COPY packages/runtime-agent/Cargo.toml packages/runtime-agent/Cargo.lock packages/runtime-agent/",
    "COPY packages/runtime-contracts/Cargo.toml packages/runtime-contracts/build.rs packages/runtime-contracts/",
    "COPY packages/openai-proxy-server/Cargo.toml packages/openai-proxy-server/Cargo.toml",
    "COPY packages/git-service/Cargo.toml packages/git-service/",
    "COPY packages/origin-http-server/Cargo.toml packages/origin-http-server/",
    "COPY codex/codex-rs/ codex/codex-rs/",
    "COPY codex/third_party/v8/ codex/third_party/v8/",
    "COPY proto/ proto/",
  ]);
  assert.deepEqual(copies(deps).filter((line) => !line.startsWith("COPY --from=chef ")), [
    "COPY scripts/fetch-rusty-v8.sh /src/scripts/fetch-rusty-v8.sh",
    "COPY docker/runtime/cargo-config.toml /usr/local/cargo/config.toml",
    "COPY docker/runtime/cargo-source-stamps.sh /usr/local/bin/cargo-source-stamps",
  ]);
  for (const pkg of ["packages/git-service", "packages/origin-http-server"]) {
    assert.equal(fs.existsSync(path.join(repositoryRoot, pkg, "build.rs")), false,
      `Include any new ${pkg} build script and its inputs in the dependency cook`);
  }
  for (const pkg of ["packages/runtime-contracts", "packages/git-service", "packages/origin-http-server"]) {
    assert.ok(read(`${pkg}/src/lib.rs`).trim());
    const stub = `RUN mkdir -p ${pkg}/src && : > ${pkg}/src/lib.rs`;
    assertOrdered(chef.join("\n"), pkg, `COPY ${pkg}/Cargo.toml`, stub, "cargo chef prepare");
    for (const [stage, copy, command] of [
      [deps, `COPY --from=chef /src/${pkg} /src/${pkg}`, "cargo chef cook"],
      [builder, `COPY ${pkg}/src/ ${pkg}/src/`, "cargo build"],
    ]) {
      assert.deepEqual(copies(stage).filter((line) => line.includes(pkg)), [copy]);
      const run = stage.findIndex((step) => step.startsWith("RUN ") && step.includes(command));
      assert.ok(stage.indexOf(copy) < run, command);
      if (stage === builder) {
        assertOrdered(stage[run], pkg, `test -s ${pkg}/src/lib.rs;`, "cargo-source-stamps prepare");
        if (pkg === "packages/git-service") {
          assertOrdered(stage[run], pkg, "test -s packages/git-service/src/policy.rs;", "cargo-source-stamps prepare");
        }
      }
      const sources = stage[run].match(/cargo-source-stamps prepare "\$target" ([^;]+);/u);
      assert.ok(sources?.[1].split(" ").includes(`/src/${pkg}`), pkg);
      assertOrdered(stage[run], command, "cargo-source-stamps prepare", command, "cargo-source-stamps commit");
    }
  }
});

test("runtime Rust builds share one persistent target mount and release cooks also fill a layer", () => {
  const source = read("docker/runtime/Dockerfile");
  const instructions = (stage) =>
    dockerfileStage(source, stage).split(/(?<!\\)\n/u).filter((line) => line.trim());
  const deps = instructions("builder-deps");
  const builder = instructions("builder");
  const targetMount = /--mount=type=cache,(?:id=(\S+?),)?target=\/src\/packages\/runtime-agent\/target(\S*)/gu;
  const stableMount = ["instafy-runtime-agent-target-${BUILD_PROFILE}-${TARGETARCH}", ",sharing=locked"];

  // The cook and the build compile into the same cache mount, keyed by a fixed
  // id rather than by the cooked layer (from=), so a local daemon keeps every
  // compiled crate even when a layer is recooked or cleaned up.
  const cook = deps.filter((line) => line.includes("cargo chef cook"));
  assert.equal(cook.length, 1);
  assert.match(cook[0], /^RUN /u);
  assert.ok(cook[0].includes("cargo chef cook --features code-mode-host --profile ${BUILD_PROFILE} --recipe-path /src/recipe.json --locked;"));
  const build = builder.filter((line) => line.includes("cargo build"));
  assert.equal(build.length, 1);
  for (const run of [cook[0], build[0]]) {
    assert.deepEqual([...run.matchAll(targetMount)].map((match) => [match[1], match[2]]), [stableMount]);
    // Cargo trusts mtimes; the stamps make the shared target/ content-based,
    // and only a successful cargo run commits what target/ holds.
    assertOrdered(run, "stamped cargo run", "cargo-source-stamps prepare \"$target\"",
      run === cook[0] ? "cargo chef cook" : "cargo build", "cargo-source-stamps commit \"$target\"");
  }
  assert.equal([...deps.join("\n").matchAll(targetMount)].length, 1);
  assert.equal([...builder.join("\n").matchAll(targetMount)].length, 1);
  assert.ok(deps.includes("COPY docker/runtime/cargo-config.toml /usr/local/cargo/config.toml"));
  assert.ok(deps.includes("COPY docker/runtime/cargo-source-stamps.sh /usr/local/bin/cargo-source-stamps"));

  // Exported layer caches never include cache mounts, so release builds (the
  // publishers) also copy the cooked target/ into the builder-deps layer, and
  // the builder seeds a mount that does not hold that cook from it.
  assert.ok(deps.includes("ARG CARGO_DEPS_LAYER=auto"));
  assert.ok(cook[0].includes('[ "${BUILD_PROFILE}" != release ] || deps_layer=1;'));
  assertOrdered(cook[0], "release cook layer", 'if [ "$deps_layer" = 1 ]; then',
    'cat /proc/sys/kernel/random/uuid > "$target/.instafy-cook-id";', 'cp -a "$target" /src/cooked-target;');
  assertOrdered(build[0], "builder seed", 'if [ -f /src/cooked-target/.instafy-cook-id ] && ! cmp -s /src/cooked-target/.instafy-cook-id "$target/.instafy-cook-id"; then',
    'cp -a /src/cooked-target/. "$target/";', "cargo-source-stamps prepare", "cargo build");
  for (const { file } of runtimePublishers) {
    const workflow = read(`.github/workflows/${file}`);
    assert.ok(workflowStep(workflow, "Build audit image").includes("            BUILD_PROFILE=release\n"), file);
    assert.ok(workflowStep(workflow, "Export the scanned build's layer cache").includes("--build-arg BUILD_PROFILE=release"), file);
  }

  // The application build starts from the cooked layer.
  assert.equal(builder[0], "FROM builder-deps AS builder");
  // The builder replaces all three library stubs and adds the agent sources.
  // No runtime-agent tests or README should invalidate the application build.
  for (const path of ["packages/runtime-contracts", "packages/openai-proxy-server", "packages/git-service", "packages/origin-http-server", "codex", "proto"]) {
    assert.ok(deps.includes(`COPY --from=chef /src/${path} /src/${path}`), path);
  }
  assert.deepEqual(
    builder.filter((line) => /^(?:COPY|ADD) /u.test(line)),
    [
      "COPY packages/runtime-contracts/src/ packages/runtime-contracts/src/",
      "COPY packages/git-service/src/ packages/git-service/src/",
      "COPY packages/origin-http-server/src/ packages/origin-http-server/src/",
      "COPY packages/runtime-agent/Cargo.toml packages/runtime-agent/Cargo.lock packages/runtime-agent/",
      "COPY packages/runtime-agent/src/ packages/runtime-agent/src/",
      "COPY packages/runtime-agent/assets/instafy/ packages/runtime-agent/assets/instafy/",
      "COPY packages/runtime-agent/assets/skill-pack-space/ packages/runtime-agent/assets/skill-pack-space/",
      "COPY packages/runtime-agent/assets/*.js packages/runtime-agent/assets/",
      "COPY packages/browser-action-policy/*.js packages/browser-action-policy/",
    ],
  );
  // The embedded policy scripts take part in the content stamps, so editing
  // them rebuilds runtime-agent even on a shared target/.
  assert.ok(build[0].includes("cargo-source-stamps prepare \"$target\" /src/packages/runtime-agent /src/packages/browser-action-policy "));

  // One registry layer cache per image and architecture cell, in a dedicated
  // package that is never the release package. This deliberately reverses the
  // earlier "never a registry cache" rule (#409): one release's mode=max export
  // does not fit the repository's GitHub Actions cache, so it evicted itself
  // and every CI cache. The build before the scan only reads the cache,
  // anonymously, so the scan still precedes any registry login; the cache is
  // written only after the scanned image is pushed and recorded.
  // Trust boundary: unlike an Actions cache scoped to main, the tag can be
  // overwritten by any workflow run of this repository, on any branch, that
  // holds packages: write, and by package administrators. Fork pull request
  // runs get a read-only token; a pull_request_target workflow would run with
  // this repository's token, so the next test keeps every pull-request-triggered
  // workflow without packages: write. The image scan would not detect layers
  // seeded that way; docs/Testing.md describes how to reset it.
  const services = read(".github/workflows/publish-production-services.yml");
  const cacheRef =
    "ghcr.io/instafy-dev/instafy-build-cache:publish-runtime-agent-${{ matrix.flavor }}-${{ matrix.architecture }}";
  // Services build without a layer cache: their Actions-cache flags were inert,
  // and a registry cache would publish their private image layers.
  assert.doesNotMatch(services, /type=gha/u);
  assert.doesNotMatch(services, /cache-(?:from|to)\b|type=registry/u);

  // Each runtime cell keeps its own cache tag; the amd64 and arm64 tags are
  // written by their respective publishers.
  for (const { file } of runtimePublishers) {
    const workflow = read(`.github/workflows/${file}`);
    assert.doesNotMatch(workflow, /type=gha/u);
    const login = workflow.indexOf("      - name: Login to GHCR\n");
    const audit = workflowStep(workflow, "Build audit image");
    const exported = workflowStep(workflow, "Export the scanned build's layer cache");
    assert.ok(login > 0 && workflow.indexOf(audit) < login && workflow.indexOf(exported) > login);
    assert.deepEqual(
      [...workflow.matchAll(/(?:^|\s)(--)?cache-(from|to)\b/gmu)].map((match) => `${match[1] ?? ""}cache-${match[2]}`),
      ["cache-from", "--cache-to"],
      "one cache read in the audit build and one cache write in the export, nothing else",
    );
    const cacheFrom = `          cache-from: type=registry,ref=${cacheRef}\n`;
    assert.equal(workflow.split(cacheFrom).length, 2);
    assert.ok(audit.includes(cacheFrom), "the cache is read only by the build before the scan");
    assert.ok(exported.includes(`          CACHE_REF: ${cacheRef}\n`));
    assert.ok(
      exported.includes(
        '--cache-to "type=registry,ref=${CACHE_REF},mode=max,oci-mediatypes=true,image-manifest=true,ignore-error=true"',
      ),
      "the export keeps every intermediate layer (mode=max) and never fails a release",
    );
    assert.deepEqual(
      [...workflow.matchAll(/type=registry,ref=([^,"\n]+)/gu)].map((match) => match[1]),
      [cacheRef, "${CACHE_REF}"],
    );
    assert.doesNotMatch(workflow, /instafy-runtime-agent:[^\s"]*cache|ref=ghcr\.io\/instafy-dev\/instafy-runtime-agent/u);
  }
});

test("no pull-request-triggered workflow can write packages, including the layer cache", () => {
  // The cache's trust boundary relies on this: a pull_request_target workflow
  // runs with this repository's token, and any workflow that requested
  // packages: write could overwrite the cache tag.
  const directory = path.join(repositoryRoot, ".github/workflows");
  const writers = [];
  for (const file of fs.readdirSync(directory).filter((name) => /\.ya?ml$/u.test(name)).sort()) {
    const source = read(`.github/workflows/${file}`);
    const trigger = source.match(/^(?:on|"on"):(.*\n(?:(?:[ #].*)?\n)*)/mu);
    assert.ok(trigger, `${file} has no top-level on:`);
    const canWrite = /\bpackages: write\b|\bwrite-all\b/u.test(source);
    if (canWrite) writers.push(file);
    if (/\bpull_request(?:_target)?\b/u.test(trigger[1])) {
      assert.ok(!canWrite, `${file} runs for pull requests and must not request packages: write`);
    }
  }
  assert.deepEqual(writers, [
    "mirror-docker-hub-images.yml",
    "mirror-supabase-images.yml",
    "publish-production-services.yml",
    "publish-runtime-agent-multiarch.yml",
    "publish-runtime-agent.yml",
  ]);
});

test("each release rebuilds its final stage while the layer cache keeps the compiled builders", () => {
  // A persistent cache would keep a final stage's apt and npm layers until
  // their inputs change. The scan ignores unfixed findings, so a fix published
  // upstream would then fail every release until the cache was reset. Filter
  // only the final stage: the builder stages (the cargo-chef cook above all)
  // are what the cache is for.
  let targets;
  for (const { file } of runtimePublishers) {
    const workflow = read(`.github/workflows/${file}`);
    const audit = workflowStep(workflow, "Build audit image");
    assert.match(audit, /^          target: \$\{\{ matrix\.target \}\}$/mu);
    assert.match(audit, /^          no-cache-filters: \$\{\{ matrix\.target \}\}$/mu);
    assert.match(workflowStep(workflow, "Scan audit image"), /--ignore-unfixed/u);
    targets = [...new Set([...workflow.matchAll(/^            target: (\S+)$/gmu)].map((match) => match[1]))];
    assert.deepEqual(targets, ["runtime", "runtime-webdev"]);
  }

  const dockerfile = read("docker/runtime/Dockerfile");
  const stageNames = new Set(
    [...dockerfile.matchAll(/^FROM(?: --platform=\S+)? \S+ AS (\S+)$/gmu)].map((match) => match[1]),
  );
  for (const target of targets) {
    const stage = dockerfileStage(dockerfile, target);
    const base = stage.match(/^FROM(?: --platform=\S+)? (\S+) AS /u)[1];
    assert.ok(!stageNames.has(base), `${target} must not build on another stage the filter would also rebuild`);
    assert.match(stage, /apt-get install/u, `${target} installs the OS packages the scan must see current`);
    assert.match(stage, /npm install -g/u, `${target} installs the npm packages the scan must see current`);
    assert.doesNotMatch(stage, /\bcargo (?:build|chef)\b|\bgo build\b/u, `${target} must not compile`);
  }
});

test("runtime publication scans each native architecture before registry login", () => {
  for (const publisher of runtimePublishers) {
    const source = read(`.github/workflows/${publisher.file}`);
    const cleanup = source.indexOf(
      "- name: Reclaim hosted-runner disk for the audited image",
    );
    const login = source.indexOf("- name: Login to GHCR");
    const push = source.indexOf(
      "- name: Push scanned image and record its digest",
    );
    const firstBuild = source.indexOf("- name: Build audit image");
    assert.ok(cleanup > 0 && cleanup < firstBuild);
    assertOrdered(
      source.slice(cleanup, firstBuild),
      "runtime publication disk cleanup",
      "sudo rm -rf --",
      "/opt/ghc",
      "/usr/local/lib/android",
      "/usr/share/dotnet",
      "available_kib < 20 * 1024 * 1024",
    );
    assert.ok(login > 0 && push > login, "runtime publication login/push order is malformed");
    const beforeLogin = source.slice(0, login);

    // Each flavor×architecture cell builds NATIVELY on an architecture-matched
    // hosted runner — no QEMU emulation anywhere in the workflow. Production
    // builds only amd64; the arm64 lane builds only arm64.
    assert.doesNotMatch(source, /setup-qemu/u);
    assert.doesNotMatch(source, /binfmt/u);
    assert.equal([...beforeLogin.matchAll(/^            runner: (\S+)$/gmu)].map((match) => match[1]).join(),
      [publisher.runner, publisher.runner].join());
    assert.equal([...beforeLogin.matchAll(/^            platform: (\S+)$/gmu)].map((match) => match[1]).join(),
      [`linux/${publisher.architecture}`, `linux/${publisher.architecture}`].join());
    assert.doesNotMatch(beforeLogin, new RegExp(`platform: linux/${publisher.other}`, "u"));
    assertOrdered(
      beforeLogin,
      "runtime publication",
      "- name: Build audit image",
      "platforms: ${{ matrix.platform }}",
      "load: true",
      "- name: Scan audit image",
    );
    assert.equal(
      [...beforeLogin.matchAll(/"\$AUDIT_IMAGE"/gu)].length,
      1,
      "each cell must scan its exact local image before login",
    );
    // The scan must be blocking and complete: vuln+secret, HIGH/CRITICAL,
    // non-zero exit — asserted against the pre-login section so weakening the
    // runtime gate (not just the services gate) fails the suite.
    assert.match(beforeLogin, /--scanners vuln,secret/u);
    assert.match(beforeLogin, /--severity HIGH,CRITICAL/u);
    assert.match(beforeLogin, /--exit-code 1/u);
    // The gate's only ignore file is the dated exception list checked in at
    // the commit being published. An empty file, a file from anywhere else or
    // a second ignore file would change what the gate lets through.
    const scan = workflowStep(source, "Scan audit image");
    assert.deepEqual([...scan.matchAll(/^ +scan_exceptions=(.*)$/gmu)].map((match) => match[1]),
      ['"docker/image-scan-exceptions.yaml"']);
    assert.deepEqual([...scan.matchAll(/--ignorefile (.*) \\$/gmu)].map((match) => match[1]), ['"$scan_exceptions"']);
    assert.doesNotMatch(source, /empty[-_]ignore|\.trivyignore|--ignore-policy/u);
    // Trivy pinning must be enforced, not just declared as matrix data:
    // download -> checksum verification -> extraction -> version equality.
    assert.match(beforeLogin, /TRIVY_VERSION: "0\.72\.0"/u);
    assertOrdered(
      beforeLogin,
      "runtime Trivy install",
      "- name: Install pinned Trivy",
      "curl --proto '=https' --tlsv1.2",
      "sha256sum --check --status",
      "tar -xzf",
      'test "$(trivy --version',
    );
    // Nothing before login writes to a registry: no push, cache export or
    // credential-bearing step.
    assert.doesNotMatch(beforeLogin, /cache-to|--push\b|push: true|docker push|docker\/login-action/u);
    // The build job holds no credential before login, so the registry cache read
    // stays anonymous. (The authorize job reads the API with its own token.)
    const jobStart = source.indexOf(`\n  ${publisher.job}:\n`);
    assert.ok(jobStart > 0 && jobStart < login);
    assert.doesNotMatch(
      source.slice(jobStart, login),
      /docker login|secrets\.|github\.token|GITHUB_TOKEN|registry-auth|DOCKER_AUTH_CONFIG|DOCKER_CONFIG|credHelpers|credsStore/u,
      "no build-scan-push step before Login to GHCR may hold or configure a credential",
    );
    const afterLogin = source.slice(login);
    assert.doesNotMatch(
      afterLogin,
      /docker\/build-push-action/u,
      "publication must not rebuild after the scan gate",
    );
    // The only build after login is the layer cache export, and it runs only
    // once the scanned image is pushed and its record uploaded. It writes cache
    // blobs and nothing else: no image output, push, load or tag.
    assertOrdered(
      afterLogin,
      "runtime cache export",
      "- name: Push scanned image and record its digest",
      "- name: Upload immutable architecture record",
      "- name: Export the scanned build's layer cache",
      `\n  ${publisher.next}:\n`,
    );
    const exported = workflowStep(source, "Export the scanned build's layer cache");
    assert.equal([...afterLogin.matchAll(/docker buildx build/gu)].length, 1);
    assert.match(exported, /docker buildx build/u);
    assert.equal([...exported.matchAll(/--output\b/gu)].length, 1);
    assert.match(exported, /^            --output type=cacheonly \\$/mu);
    assert.doesNotMatch(
      exported,
      /--push\b|--load\b|--tag\b|(?:^|\s)-[to]\s|push=true|type=(?:image|docker|oci|local|tar)\b|no-cache/mu,
      "the cache export must not produce, push or load an image, or rebuild a filtered stage",
    );
    assert.doesNotMatch(exported, /continue-on-error|^\s+if:/mu);
    assert.doesNotMatch(
      source,
      /docker save/u,
      "image bytes must never be exported as workflow artifacts",
    );
    assert.match(afterLogin, /docker push "\$ARCH_TAG"/u);
  }
  // Production seals the scanned amd64 images themselves; only the arm64
  // lane creates multi-arch indexes, from those exact digests.
  const production = read(".github/workflows/publish-runtime-agent.yml");
  assert.doesNotMatch(production, /imagetools create/u);
  const multiarch = read(".github/workflows/publish-runtime-agent-multiarch.yml");
  const assemble = multiarch.slice(multiarch.indexOf("\n  assemble-multiarch:\n"));
  assert.match(assemble, /docker buildx imagetools create/u);
  assert.match(assemble, /--metadata-file "\$metadata"/u);
  assert.match(assemble, /\.\["containerimage\.descriptor"\]\.digest/u);
  assert.match(assemble, /\["linux\/amd64","linux\/arm64"\]/u);
  assert.ok(assemble.indexOf("Re-scan the sealed amd64 images from the registry") < assemble.indexOf("- name: Login to GHCR"));
});

test("the layer cache export repeats the scanned build exactly and can only warn", () => {
  // The amd64 base cell of the production release and the arm64 webdev cell
  // of the multi-arch lane, each replayed with its own cell's values.
  for (const [file, cell] of [
    ["publish-runtime-agent.yml", { TARGET: "runtime", PLATFORM: "linux/amd64", key: "base-amd64" }],
    ["publish-runtime-agent-multiarch.yml", { TARGET: "runtime-webdev", PLATFORM: "linux/arm64", key: "webdev-arm64" }],
  ]) {
    const workflow = read(`.github/workflows/${file}`);
    const audit = workflowStep(workflow, "Build audit image");
    const exported = workflowStep(workflow, "Export the scanned build's layer cache");
    const input = (name) => audit.match(new RegExp(`^          ${name}: (.+)$`, "mu"))?.[1];
    const block = (name) =>
      audit.match(new RegExp(`^          ${name}: \\|\\n((?:            .+\\n)+)`, "mu"))[1]
        .split("\n").filter(Boolean).map((line) => line.trim());
    const env = Object.fromEntries(
      exported.match(/^        env:\n((?:          [A-Z_]+: .+\n)+)/mu)[1]
        .split("\n").filter(Boolean).map((line) => line.trim().split(/: (.*)/u).slice(0, 2)),
    );
    // The export uses the builder that holds this job's BuildKit state, and the
    // same target and platform as the audit build.
    const buildx = workflowStep(workflow, "Set up Docker Buildx");
    assert.ok(workflow.indexOf(buildx) < workflow.indexOf(audit));
    assert.match(buildx, /^        id: buildx$/mu);
    assert.doesNotMatch(buildx, /^          use: false$/mu);
    assert.equal(input("builder"), undefined, "the audit build uses the builder selected by setup-buildx");
    assert.deepEqual(env, {
      BUILDER: "${{ steps.buildx.outputs.name }}",
      TARGET: input("target"),
      PLATFORM: input("platforms"),
      RELEASE_COMMIT: "${{ needs.authorize.outputs.commit_sha }}",
      CACHE_REF:
        "ghcr.io/instafy-dev/instafy-build-cache:publish-runtime-agent-${{ matrix.flavor }}-${{ matrix.architecture }}",
    });
    assert.equal(input("provenance"), "false");
    assert.equal(input("sbom"), "false");

    const script = exported.match(/^        run: \|\n((?:(?:          .*)?\n)+)/mu)[1].replace(/^ {10}/gmu, "");
    // The stubs below must shadow the real tools; an absolute path would not.
    assert.doesNotMatch(script, /\/(?:docker|timeout)\b/u);
    const values = {
      BUILDER: "builder-under-test",
      TARGET: cell.TARGET,
      PLATFORM: cell.PLATFORM,
      RELEASE_COMMIT: "a".repeat(40),
      CACHE_REF: `ghcr.io/instafy-dev/instafy-build-cache:publish-runtime-agent-${cell.key}`,
    };
    const expected = [
      "buildx", "build",
      "--builder", values.BUILDER,
      "--progress=plain",
      "--platform", values.PLATFORM,
      "--file", input("file"),
      "--target", values.TARGET,
      ...block("build-args").flatMap((arg) => ["--build-arg", arg]),
      ...block("labels").flatMap((label) => [
        "--label",
        label.replaceAll("${{ needs.authorize.outputs.commit_sha }}", values.RELEASE_COMMIT),
      ]),
      "--provenance=false",
      "--sbom=false",
      "--output", "type=cacheonly",
      "--cache-to",
      `type=registry,ref=${values.CACHE_REF},mode=max,oci-mediatypes=true,image-manifest=true,ignore-error=true`,
      input("context"),
    ];
    assert.equal(input("context"), ".");

    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cache-export-"));
    try {
      const log = path.join(bin, "log");
      // timeout records its own options and runs the command it bounds; docker
      // records its argv and exits with the requested status.
      fs.writeFileSync(path.join(bin, "timeout"),
        '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$FAKE_LOG.timeout"\nshift 2\nexec "$@"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, "docker"),
        '#!/bin/sh\nfor arg in "$@"; do printf \'%s\\n\' "$arg"; done > "$FAKE_LOG.docker"\n' +
          'printf \'%s\' "$FAKE_DOCKER_PROGRESS" >&2\nexit "$FAKE_DOCKER_STATUS"\n',
        { mode: 0o755 });
      const run = (status, progress = "") => {
        const result = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: {
            ...values,
            PATH: `${bin}:${process.env.PATH}`,
            FAKE_LOG: log,
            FAKE_DOCKER_STATUS: String(status),
            FAKE_DOCKER_PROGRESS: progress,
          },
        });
        return {
          status: result.status,
          stdout: result.stdout,
          timeout: fs.readFileSync(`${log}.timeout`, "utf8").split("\n").filter(Boolean),
          docker: fs.readFileSync(`${log}.docker`, "utf8").split("\n").slice(0, -1),
        };
      };
      const ok = run(0);
      assert.equal(ok.status, 0);
      assert.doesNotMatch(ok.stdout, /::warning::/u);
      assert.deepEqual(ok.docker, expected);
      assert.deepEqual(ok.timeout.slice(0, 5), ["--kill-after=1m", "15m", "docker", "buildx", "build"]);
      // A failed export or an expired bound (124/137) never fails the release.
      for (const status of [1, 124, 137]) {
        const failed = run(status);
        assert.equal(failed.status, 0, `export status ${status} must not fail the job`);
        assert.match(failed.stdout, new RegExp(`^::warning::.*status ${status}\\b`, "mu"));
      }
      // ignore-error=true lets the build succeed when only the cache write
      // failed; BuildKit then reports it as an ERROR line in the plain progress
      // log, and the step must still warn.
      const clean = run(0, "#14 exporting cache to registry\n#14 DONE 2.1s\n");
      assert.equal(clean.status, 0);
      assert.doesNotMatch(clean.stdout, /::warning::/u);
      const denied = run(0, "#14 exporting cache to registry\n#14 ERROR: failed to push: denied\n");
      assert.equal(denied.status, 0);
      assert.match(denied.stdout, /^#14 ERROR: failed to push: denied$/mu, "the progress log stays in the step log");
      assert.match(denied.stdout, /^::warning::The layer cache export reported an error\b/mu);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }
});

test("both runtime images record the global Playwright directory for startup", () => {
  const source = read("docker/runtime/Dockerfile");
  for (const stage of ["runtime", "runtime-webdev"]) {
    assertOrdered(dockerfileStage(source, stage), stage,
      'npm install -g "playwright@${PLAYWRIGHT_VERSION}"',
      'global_root="$(npm root -g)"',
      'test -f "${global_root}/playwright/package.json"',
      "> /usr/local/share/instafy-global-node-modules");
  }
});

test("the private browser package scopes transport changes to local steps and preserves Playwright tools", () => {
  const frontend = createRequire(path.join(repositoryRoot, "packages/frontend/package.json"));
  const fromTest = createRequire(frontend.resolve("@playwright/test"));
  const source = path.dirname(path.dirname(fromTest.resolve("playwright/package.json")));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-controller-")));
  const installer = path.join(repositoryRoot, "docker/runtime/install-browser-playwright.cjs");
  const root = path.join(dir, "node_modules");
  const install = (from, to) => spawnSync(process.execPath, [installer, from, to], { encoding: "utf8" });
  try {
    const result = install(source, root);
    assert.equal(result.status, 0, result.stderr);
    const load = createRequire(path.join(root, "playwright/index.js"));
    const utils = load.resolve("playwright-core/lib/utilsBundle");
    assert.ok(utils.startsWith(root + path.sep));
    // Exercise the private transport without opening any sockets. A normal
    // consumer or debug session must keep the original Playwright settings.
    const main = fs.readFileSync(load.resolve("playwright-core/lib/coreBundle"), "utf8");
    assert.ok(main.includes("if (!instafyStep) this._initializePreview().catch"));
    for (const [pageId, debug, pwdebug, compressed] of [
      ["fixture", "", "", false],
      ["", "", "", true],
      ["fixture", "pw:api", "", true],
      ["fixture", "", "1", true],
    ]) {
      const transport = spawnSync(process.execPath, ["-e", `
        const assert = require("node:assert/strict");
        const utils = require.resolve("playwright-core/lib/utilsBundle");
        class Socket {
          constructor(url, protocols, options) { this.options = options; }
          on() {}
          addEventListener() {}
        }
        const api = require(utils);
        require.cache[utils].exports = { ...api, ws: Socket };
        const { WebSocketTransport } = require("playwright-core/lib/coreBundle").server;
        const deflate = (url) => new WebSocketTransport(null, url, url, {})._ws.options.perMessageDeflate;
        const original = deflate("ws://browser.example/");
        assert.ok(original && typeof original === "object");
        assert.equal(deflate("ws://localhost.example/"), original);
        for (const url of ["ws://127.0.0.1/", "wss://localhost/", "ws://[::1]/"]) {
          assert.equal(deflate(url), ${compressed} ? original : false);
        }
        const { chromium } = require("playwright");
        assert.equal(typeof chromium._instafyControlHandles, ${compressed} ? "undefined" : "function");
        assert.equal(typeof chromium._instafyPageInfo, ${compressed} ? "undefined" : "function");
        if (!${compressed}) {
          assert.throws(() => chromium._instafyPageInfo({}, "Runtime.evaluate"), /Unexpected page info method/u);
        }
      `], {
        cwd: path.join(root, "playwright"), encoding: "utf8",
        env: { ...process.env, INSTAFY_SHARED_BROWSER_PAGE_ID: pageId, DEBUG: debug, PWDEBUG: pwdebug },
      });
      assert.equal(transport.status, 0, transport.stderr);
    }
    // Count actual initialization of the private SDK. A plain import of
    // chromium must not pay for any of the schema constructors.
    const init = "function instafyInitMcp() {";
    const text = fs.readFileSync(utils, "utf8");
    assert.ok(text.includes(init));
    // Count calls inside the original CommonJS factories so we also catch
    // eager imports through Playwright's own consumers.
    const tools = [
      "yaml/dist/index.js", "json5/lib/index.js", "source-map-support/source-map-support.js",
      "enquirer/index.js", "chokidar/index.js",
    ];
    let marked = text.replace(init, init + " ++globalThis.schemaLoads;");
    const lines = text.split("\n");
    for (const tool of tools) {
      const entry = lines.find((line) => line.startsWith(`  "node_modules/${tool}"(`));
      assert.ok(entry, tool);
      marked = marked.replace(entry, entry + ` globalThis.toolLoads.push("${tool}");`);
    }
    fs.writeFileSync(utils, marked);
    const check = spawnSync(process.execPath, ["-e", `
      const assert = require("node:assert/strict");
      globalThis.schemaLoads = 0;
      globalThis.toolLoads = [];
      const { chromium } = require("playwright");
      assert.equal(typeof chromium.connectOverCDP, "function");
      assert.equal(globalThis.schemaLoads, 0);
      assert.deepEqual(globalThis.toolLoads, []);
      const bundle = require("playwright-core/lib/coreBundle");
      assert.equal(typeof bundle.libCli.decorateProgram, "function");
      assert.ok(bundle.tools.browserTools.length);
      const utils = require("playwright-core/lib/utilsBundle");
      const original = require("node:module").createRequire(process.argv[1]);
      const types = object => Object.entries(object).map(([name, value]) => [name, typeof value]);
      assert.deepEqual(types(utils), types(original("playwright-core/lib/utilsBundle")));
      const stock = original("playwright-core/lib/coreBundle");
      assert.deepEqual(types(bundle.tools), types(stock.tools));
      const schemas = (tools, z) => tools.browserTools.map(({ schema }) => ({
        ...schema, inputSchema: z.toJSONSchema(schema.inputSchema, { io: "input", unrepresentable: "any" }),
      }));
      assert.deepEqual(schemas(bundle.tools, utils.z), schemas(stock.tools, original("playwright-core/lib/utilsBundle").z));
      assert.equal(utils.ListToolsRequestSchema.safeParse({method: "tools/list"}).success, true);
      assert.equal(utils.ListToolsRequestSchema.safeParse({method: "invalid"}).success, false);
      assert.equal(globalThis.schemaLoads, 1);
      assert.deepEqual(globalThis.toolLoads.sort(), ${JSON.stringify(tools.sort())});
      assert.equal(utils.yaml, utils.yaml);
      assert.equal(utils.yaml.parse("value: 12").value, 12);
      assert.equal(utils.json5.parse("{value: 12,}").value, 12);
      assert.equal(typeof utils.chokidar.watch, "function");
      assert.equal(typeof utils.sourceMapSupport.install, "function");
      assert.equal(typeof utils.enquirer.prompt, "function");
    `, fromTest.resolve("playwright")], { cwd: path.join(root, "playwright"), encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    // Even the same version with different bytes must not be rewritten.
    const altered = install(root, path.join(dir, "second/node_modules"));
    assert.notEqual(altered.status, 0);
    assert.match(altered.stderr, /Unexpected Playwright coreBundle/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the private Playwright rewrite rejects missing, duplicate and reversed targets before writing either bundle", () => {
  const frontend = createRequire(path.join(repositoryRoot, "packages/frontend/package.json"));
  const fromTest = createRequire(frontend.resolve("@playwright/test"));
  const stock = createRequire(fromTest.resolve("playwright"));
  const installer = read("docker/runtime/install-browser-playwright.cjs");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-rewrite-")));
  const source = path.join(dir, "source");
  const root = path.join(dir, "node_modules");
  const digest = text => createHash("sha256").update(text).digest("hex");
  const file = (base, name) => path.join(base, "playwright-core/lib", name + ".js");
  try {
    // Only the entry points, manifests and two bundles are needed before the rewrite succeeds.
    for (const name of ["playwright", "playwright-core"]) {
      fs.mkdirSync(path.join(source, name), { recursive: true });
      fs.copyFileSync(stock.resolve(name), path.join(source, name, "index.js"));
      fs.copyFileSync(stock.resolve(name + "/package.json"), path.join(source, name, "package.json"));
    }
    fs.mkdirSync(path.join(source, "playwright-core/lib"));
    const core = fs.readFileSync(stock.resolve("playwright-core/lib/coreBundle"), "utf8");
    const utils = fs.readFileSync(stock.resolve("playwright-core/lib/utilsBundle"), "utf8");
    const start = "// node_modules/zod/index.js\nvar zod_exports = {};";
    const end = "// packages/playwright-core/src/utilsBundle.ts\nvar colors = import_safe.default;";
    const yaml = "parseAriaSnapshotUnsafe(yaml,";
    const yaml2 = "parseAriaSnapshotUnsafe(yaml2,";
    // First check each digest guard. Then simulate reviewing new bytes
    // without updating the rewrite for the changed upstream layout.
    for (const [name, changed, expected] of [
      ["coreBundle", core + "\n"],
      ["utilsBundle", utils + "\n"],
      ["coreBundle", core.replace(yaml2, ""), /missing target .*parseAriaSnapshotUnsafe\(yaml2,/u],
      ["coreBundle", core.replace(yaml2, yaml), /duplicate target .*parseAriaSnapshotUnsafe\(yaml,/u],
      ["utilsBundle", utils.replace("Client: () => Client,", "Client: () => Client2,"), /missing target .*Client: /u],
      ["utilsBundle", utils.replace(start, start + "\n" + start), /duplicate target .*zod/u],
      ["utilsBundle", end + "\n" + utils.replace(end, ""), /reversed MCP boundaries/u],
      ["utilsBundle", utils.replace("yaml: () => yaml,", ""), /missing target .*yaml: /u],
    ]) {
      const original = name === "coreBundle" ? core : utils;
      assert.ok(changed !== original, `Stale ${name} test fixture`);
      fs.writeFileSync(file(source, "coreBundle"), name === "coreBundle" ? changed : core);
      fs.writeFileSync(file(source, "utilsBundle"), name === "utilsBundle" ? changed : utils);
      const input = expected ? installer.replace(digest(original), digest(changed)) : installer;
      const result = spawnSync(process.execPath, ["-", source, root], { input, encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected ?? new RegExp("Unexpected Playwright " + name, "u"));
      for (const bundle of ["coreBundle", "utilsBundle"]) {
        assert.ok(fs.readFileSync(file(root, bundle)).equals(fs.readFileSync(file(source, bundle))),
          `A failed rewrite changed ${bundle}`);
      }
      fs.rmSync(root, { recursive: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the image installer leaves other Playwright versions intact and rejects external core modules", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-alternate-playwright-")));
  const source = path.join(dir, "source");
  const pkg = path.join(source, "playwright");
  const core = path.join(pkg, "node_modules/playwright-core");
  const install = (name) => spawnSync(process.execPath, [
    path.join(repositoryRoot, "docker/runtime/install-browser-playwright.cjs"), source,
    path.join(dir, name, "node_modules"),
  ], { encoding: "utf8" });
  try {
    fs.mkdirSync(core, { recursive: true });
    fs.writeFileSync(path.join(pkg, "index.js"), 'module.exports = require("playwright-core");');
    fs.writeFileSync(path.join(core, "package.json"), '{"version":"2.0.0"}');
    const api = "module.exports = {chromium: {connectOverCDP() {}}};";
    fs.writeFileSync(path.join(core, "index.js"), api);
    const stock = install("stock");
    assert.equal(stock.status, 0, stock.stderr);
    assert.equal(fs.readFileSync(path.join(dir, "stock/node_modules/playwright/node_modules/playwright-core/index.js"), "utf8"), api);

    const external = path.join(dir, "external");
    fs.renameSync(core, external);
    fs.symlinkSync(external, core, "dir");
    const escape = install("escape");
    assert.notEqual(escape.status, 0);
    assert.match(escape.stderr, /Playwright resolved outside the browser host/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime startup uses the image's Playwright root and falls back to npm for other layouts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-runtime-modules-"));
  try {
    const root = path.join(dir, "node_modules");
    const record = path.join(dir, "root");
    const host = path.join(dir, "host/node_modules");
    const called = path.join(dir, "called");
    fs.mkdirSync(path.join(root, "playwright"), { recursive: true });
    fs.writeFileSync(path.join(root, "playwright/package.json"), "{}");
    fs.writeFileSync(path.join(dir, "npm"),
      '#!/bin/sh\n[ "$*" = "root -g" ] || exit 1\ntouch "$WORKSPACE_DIR/called"\necho /custom/node_modules\n',
      { mode: 0o755 });
    const entrypoint = read("docker/runtime/entrypoint.sh");
    const end = entrypoint.indexOf("export INSTAFY_PLAYWRIGHT_PROFILE_DIR=");
    assert.ok(end > 0);
    const script = entrypoint.slice(0, end)
      .replace("/usr/local/share/instafy-global-node-modules", record)
      .replace("/opt/instafy/browser-host/node_modules", host)
      + 'printf "%s\\n" "$NODE_PATH" "${INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT:-}" "${INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH:-}"';
    const run = (expected, probe, extra = {}, command = "", controller = expected) => {
      fs.rmSync(called, { force: true });
      const result = spawnSync("bash", ["-c", script, "entrypoint", command], {
        encoding: "utf8",
        env: {
          PATH: `${dir}:${process.env.PATH}`, WORKSPACE_DIR: dir, NODE_PATH: "/existing",
          INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT: "/unexpected",
          INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH: "/unexpected",
          ...extra,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.existsSync(called), probe);
      assert.equal(result.stdout, expected
        ? `/existing:${expected}\n${controller}\n${controller}/playwright\n`
        : "/existing\n\n\n");
    };
    run("/custom/node_modules", true);
    fs.writeFileSync(record, `${root}\n`);
    run(root, false);
    fs.mkdirSync(path.join(host, "playwright"), { recursive: true });
    fs.writeFileSync(path.join(host, "playwright/package.json"), "{}");
    run(root, false, {}, "", host);
    run("", false, {}, "start-browser-host");
    run("/custom/node_modules", true, { npm_config_prefix: "/custom" });
    fs.rmSync(path.join(root, "playwright/package.json"));
    run("/custom/node_modules", true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the runtime entrypoint finds Playwright's Chromium in either build layout", async () => {
  // Production Shared Browser runtimes started no Chromium: the pinned
  // Playwright 1.61 base unpacks it to chrome-linux64/, which the entrypoint
  // did not search, so it logged "no Chromium executable found".
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  const entrypoint = read("docker/runtime/entrypoint.sh");
  const start = entrypoint.indexOf("resolve_chromium_executable_path() {");
  const end = entrypoint.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, "resolve_chromium_executable_path must exist");
  const resolver = entrypoint.slice(start, end + 3);

  for (const layout of ["chrome-linux64", "chrome-linux"]) {
    const browsers = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-playwright-"));
    try {
      const chrome = path.join(browsers, "chromium-1187", layout, "chrome");
      fs.mkdirSync(path.dirname(chrome), { recursive: true });
      fs.writeFileSync(chrome, "#!/bin/sh\n");
      fs.chmodSync(chrome, 0o755);
      const resolved = execFileSync("bash", ["-c", `${resolver}\nresolve_chromium_executable_path`], {
        encoding: "utf8",
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
      });
      assert.equal(resolved, chrome, layout);
    } finally {
      fs.rmSync(browsers, { recursive: true, force: true });
    }
  }
});

// Headed Chromium's first launch on a cold hosted runner took up to 11.3 s, and
// the entrypoint used to give it a fixed 60 polls (about 12.4 s) before killing
// it. These cases run the entrypoint's own readiness functions in bash under
// `set -euo pipefail`, called bare as the launch-chromium subcommand calls them.
// The fake Chromium is started by that bash script, as in production, so the
// shell reaps it and an exit is visible to `kill -0`.
const cdpPort = "45999";

function entrypointFunction(source, name) {
  const start = source.indexOf(`\n${name}() {\n`);
  const end = source.indexOf("\n}\n", start + 1);
  assert.ok(start >= 0 && end > start, `${name} must exist in the runtime entrypoint`);
  return source.slice(start + 1, end + 3);
}

function runChromiumReadiness({ chromium, readyAtCall = 0, timeout, wholeSecondClock = false }) {
  const entrypoint = read("docker/runtime/entrypoint.sh");
  const functions = [
    "chromium_cdp_ready_timeout_secs",
    "chromium_ready_clock_ms",
    "check_chromium_cdp_ready",
    "await_chromium_cdp_ready",
  ].map((name) => entrypointFunction(entrypoint, name)).join("\n");
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cdp-ready-"));
  const bin = path.join(fixture, "bin");
  fs.mkdirSync(bin);
  // Answers like Chromium's /json/version from call N on, and like a refused
  // connection before that, including curl's own stderr line.
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh
calls=$(( $(cat "$FIXTURE/curl-calls" 2>/dev/null || echo 0) + 1 ))
echo "$calls" > "$FIXTURE/curl-calls"
printf '%s\\n' "$*" > "$FIXTURE/curl-args"
if [ "$FAKE_CURL_READY_AT" -gt 0 ] && [ "$calls" -ge "$FAKE_CURL_READY_AT" ]; then
  printf '%s' '{"Browser": "Chrome/140.0.0.0", "Protocol-Version": "1.3"}'
  exit 0
fi
echo "curl: (7) Failed to connect to 127.0.0.1 port ${cdpPort} after 0 ms: Couldn't connect to server" >&2
exit 7
`, { mode: 0o755 });
  const launch = { exits: "sh -c 'exit 3' >/dev/null 2>&1 &", runs: "command sleep 30 >/dev/null 2>&1 &" }[chromium];
  assert.ok(launch, chromium);
  // Without EPOCHREALTIME (bash before 5, or unset) the clock is whole SECONDS,
  // so a sub-second start measures exactly 0 ms: the case that aborts a bash 5
  // `(( ))` under set -e.
  const script = `set -euo pipefail
${wholeSecondClock ? "unset EPOCHREALTIME" : ""}
${functions}
chromium_pid_file() { printf '%s' "$FIXTURE/chromium.pid"; }
chromium_log_file() { printf '%s' "$FIXTURE/chromium.log"; }
chromium_warning_file() { printf '%s' "$FIXTURE/chromium-warning.txt"; }
# Shorten only the poll interval so a start past the old 60-poll cap stays fast.
sleep() { if [ "$1" = 0.2 ]; then command sleep 0.01; else command sleep "$@"; fi; }
${launch}
chromium_pid=$!
trap 'kill "$chromium_pid" 2>/dev/null || true' EXIT
echo "$chromium_pid" > "$(chromium_pid_file)"
await_chromium_cdp_ready "$chromium_pid"
echo "continued=yes"
if [ -f "$(chromium_pid_file)" ]; then echo "pid-file=kept"; else echo "pid-file=removed"; fi
for _ in $(seq 1 40); do
  if [ -f "$(chromium_pid_file)" ] || ! kill -0 "$chromium_pid" 2>/dev/null; then break; fi
  command sleep 0.05
done
if kill -0 "$chromium_pid" 2>/dev/null; then
  echo "chromium=running"
else
  status=0
  wait "$chromium_pid" 2>/dev/null || status=$?
  echo "chromium=stopped:$status"
fi
`;
  const env = { PATH: `${bin}:${process.env.PATH}`, FIXTURE: fixture, FAKE_CURL_READY_AT: String(readyAtCall), INSTAFY_PLAYWRIGHT_CDP_PORT: cdpPort };
  if (timeout !== undefined) env.INSTAFY_CHROMIUM_CDP_READY_TIMEOUT_SECS = timeout;
  try {
    const started = process.hrtime.bigint();
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env, timeout: 20_000 });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const optional = (name) => (fs.existsSync(path.join(fixture, name)) ? fs.readFileSync(path.join(fixture, name), "utf8") : null);
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      elapsedMs,
      fixture,
      calls: Number(optional("curl-calls") ?? 0),
      curlArgs: (optional("curl-args") ?? "").trim(),
      warning: optional("chromium-warning.txt"),
    };
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

test("a slow but healthy headed Chromium start is ready past the old 60-poll budget", () => {
  // Poll 1 also proves a sub-second start (elapsed 0) cannot abort under set -e.
  for (const [readyAtCall, wholeSecondClock] of [[80, false], [1, false], [1, true]]) {
    const run = runChromiumReadiness({ chromium: "runs", readyAtCall, wholeSecondClock });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.calls, readyAtCall, `the readiness probe stopped after ${run.calls} calls`);
    assert.match(run.stdout, /^continued=yes\npid-file=kept\nchromium=running$/mu);
    assert.equal(run.warning, null);
    assert.match(
      run.stderr,
      new RegExp(`^\\[instafy\\] Headed Chromium ready \\(CDP\\) on 127\\.0\\.0\\.1:${cdpPort} after [0-9]+\\.[0-9]{2}s$`, "mu"),
    );
    assert.doesNotMatch(run.stderr, /curl:/u, "a starting browser's refused probes stay quiet");
    // A loopback probe never goes through a proxy and cannot hang on an
    // accepted but silent connection.
    assert.match(run.curlArgs, /(?:^| )--noproxy \*(?: |$)/u);
    assert.match(run.curlArgs, /(?:^| )--max-time 1(?: |$)/u);
    assert.match(run.curlArgs, new RegExp(` http://127\\.0\\.0\\.1:${cdpPort}/json/version$`, "u"));
  }
});

test("a headed Chromium that exits is reported at once with its exit status", () => {
  const run = runChromiumReadiness({ chromium: "exits" });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.calls <= 20, `probed ${run.calls} times after the process had exited`);
  assert.ok(run.elapsedMs < 5_000, `returned after ${run.elapsedMs} ms instead of within a few polls of the exit`);
  const message = `Headed Chromium did not become ready on CDP port ${cdpPort} (Chromium exited with status 3 after `;
  assert.ok(run.warning?.startsWith(message), `warning file: ${run.warning}`);
  assert.ok(run.warning.endsWith(`s). Check ${run.fixture}/chromium.log and restart runtime.\n`), run.warning);
  assert.ok(run.stderr.includes(`[instafy] ${message}`), "the entrypoint log carries the same message");
  assert.doesNotMatch(run.stderr, /curl:/u);
  assert.match(run.stdout, /^continued=yes\npid-file=removed\n/mu);
});

test("a headed Chromium still starting at the deadline is stopped and reported", () => {
  for (const wholeSecondClock of [false, true]) {
    const run = runChromiumReadiness({ chromium: "runs", timeout: "1", wholeSecondClock });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.calls > 1, `probed ${run.calls} times`);
    // The wait is never shorter than the deadline, even on the whole-second
    // clock, and not much longer.
    assert.ok(run.elapsedMs >= 1_000 && run.elapsedMs < 6_000, `waited ${run.elapsedMs} ms for a 1 s deadline`);
    const message = `Headed Chromium did not become ready on CDP port ${cdpPort} within 1s; Chromium was still running and was stopped. Check ${run.fixture}/chromium.log and restart runtime.`;
    assert.equal(run.warning, `${message}\n`);
    assert.ok(run.stderr.includes(`[instafy] ${message}\n`), "the entrypoint log carries the same message");
    assert.doesNotMatch(run.stderr, /curl:/u);
    // SIGTERM from the entrypoint, not the fake's own 30 s exit.
    assert.match(run.stdout, /^continued=yes\npid-file=removed\nchromium=stopped:143$/mu);
  }
});

test("the headed Chromium readiness deadline is whole seconds from 1 to 300, 30 by default", () => {
  const helper = entrypointFunction(read("docker/runtime/entrypoint.sh"), "chromium_cdp_ready_timeout_secs");
  const cases = [
    [undefined, "30"], ["", "30"], ["45", "45"], ["045", "45"], ["0", "1"], ["300", "300"], ["301", "300"],
    ["99999999999999999999", "300"], ["1.5", "30"], ["-5", "30"], ["30s", "30"], ["abc", "30"],
  ];
  for (const [value, expected] of cases) {
    const env = { PATH: process.env.PATH };
    if (value !== undefined) env.INSTAFY_CHROMIUM_CDP_READY_TIMEOUT_SECS = value;
    const result = spawnSync("bash", ["-c", `set -euo pipefail\n${helper}\nchromium_cdp_ready_timeout_secs`], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected, `INSTAFY_CHROMIUM_CDP_READY_TIMEOUT_SECS=${JSON.stringify(value)}`);
  }

  // The launcher waits on the process it just started.
  const daemon = entrypointFunction(read("docker/runtime/entrypoint.sh"), "start_headed_chromium_daemon");
  assert.match(daemon, /\n  local chromium_pid=\$!\n  echo "\$\{chromium_pid\}" > "\$\{pid_file\}"\n\n  await_chromium_cdp_ready "\$\{chromium_pid\}"\n\}\n$/u);
});

test("a webdev image must start the Shared Browser before it is published", () => {
  for (const { file } of runtimePublishers) {
    const publish = read(`.github/workflows/${file}`);
    const scan = publish.indexOf("- name: Scan audit image");
    const gate = publish.indexOf("- name: Prove the webdev image starts the Shared Browser");
    const login = publish.indexOf("- name: Login to GHCR");
    assert.ok(scan > 0 && gate > scan && login > gate, `${file}: the browser gate runs after the scan and before any registry login`);
    const step = publish.slice(gate, login);
    assert.match(step, /if: \$\{\{ matrix\.flavor == 'webdev' \}\}/u);
    assert.match(step, /run: bash scripts\/runtime-image-browser-smoke\.sh "\$BROWSER_SMOKE_IMAGE"/u);
  }

  const smoke = read("scripts/runtime-image-browser-smoke.sh");
  // It boots the image's real entrypoint and swaps only the final exec.
  assert.match(smoke, /exec \/usr\/local\/bin\/runtime-agent/u);
  assert.match(smoke, /INSTAFY_ENABLE_BROWSER_SESSION=1/u);
  assert.match(smoke, /\/json\/version/u);
  assert.ok(fs.statSync(path.join(repositoryRoot, "scripts/runtime-image-browser-smoke.sh")).mode & 0o111);

  const pr = read(".github/workflows/runtime-browser-smoke.yml");
  assert.match(pr, /- docker\/runtime\/entrypoint\.sh/u);
  assert.match(pr, /permissions:\n  contents: read/u);
  assert.doesNotMatch(pr, /secrets\./u);
  assert.match(pr, /runtime-image-browser-smoke\.sh "\$IMAGE" docker\/runtime\/entrypoint\.sh/u);
  // Every production release pushes the amd64 architecture tag; the multi-arch
  // webdev-<sha> tag exists only once the arm64 lane has succeeded.
  assert.match(pr, /candidate="ghcr\.io\/instafy-dev\/instafy-runtime-agent:webdev-\$\{sha\}-linux-amd64"/u);
  assert.match(pr, /^    runs-on: ubuntu-24\.04$/mu);
});

test("every runtime image must start the on-demand browser host before it is published", () => {
  for (const { file } of runtimePublishers) {
    const publish = read(`.github/workflows/${file}`);
    const scan = publish.indexOf("- name: Scan audit image");
    const gate = publish.indexOf("- name: Prove the image starts the browser host on demand");
    const login = publish.indexOf("- name: Login to GHCR");
    assert.ok(scan > 0 && gate > scan && login > gate, `${file}: the browser host gate runs after the scan and before any registry login`);
    const step = publish.slice(gate, login);
    assert.doesNotMatch(step, /^        if:/mu, `${file}: both flavors run the browser host gate`);
    assert.match(step, /run: bash scripts\/runtime-image-browser-smoke\.sh --lazy "\$BROWSER_SMOKE_IMAGE"/u);
  }

  const smoke = read("scripts/runtime-image-browser-smoke.sh");
  // Boots with the browser off, requires no browser process at boot, then
  // drives the subcommand on one persisted profile: three starts with the
  // sign-in cycle where the image has the private host Node (the only images
  // runtime-agent runs the host on), two starts with the preferences elsewhere.
  assert.match(smoke, /if \[\[ "\$\{1:-\}" == "--lazy" \]\]; then/u);
  assert.match(smoke, /bash \/usr\/local\/bin\/runtime-entrypoint start-browser-host/u);
  assert.match(smoke, /The image started browser processes at boot/u);
  assert.match(smoke, /INSTAFY_BROWSER_HOST_PROFILE_DIR="\$profile_dir"/u);
  assert.match(smoke, /instafy-smoke-marker/u);
  assert.match(smoke, /if docker exec "\$name" test -x "\$host_node"; then\n    sign_ins=1\n/u);
  assert.match(smoke, /\n  start_host\n  prove_running_host first\n[\s\S]*\n  if \[\[ "\$sign_ins" != "1" \]\]; then\n    stop_host first\n    start_host\n    prove_running_host second\n    stop_host second\n[\s\S]*\n    exit 0\n  fi\n/u);
  assert.match(smoke, /\$cookie_probe" set [\s\S]*\n  close_host first\n[\s\S]*\n  start_host\n  prove_running_host second\n[\s\S]*\$cookie_probe" get [\s\S]*\n  close_host second\n[\s\S]*\n  start_host\n  prove_running_host third\n[\s\S]*\$cookie_probe" get [\s\S]*\n  stop_host third\n/u);
  assert.match(smoke, /preferences\.download_restrictions !== 3/u);
  assert.match(smoke, /preferences\.session\.restore_on_startup !== 1/u);
  assert.doesNotMatch(smoke, /\$\{\{\s*secrets\.|docker login|ICE_SERVERS_JSON/u);

  const pr = read(".github/workflows/runtime-browser-smoke.yml");
  assert.match(pr, /runtime-image-browser-smoke\.sh --lazy "\$IMAGE" docker\/runtime\/entrypoint\.sh/u);
});

const fetchRustyV8 = path.join(repositoryRoot, "scripts/fetch-rusty-v8.sh");
const checksumsName = "rusty_v8_ptrcomp_sandbox_release_x86_64-unknown-linux-gnu.sha256";

function rustyV8Fixture({ lock, manifest }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fetch-rusty-v8-"));
  const lockfile = path.join(root, "Cargo.lock");
  fs.writeFileSync(lockfile, lock);
  const codexDir = path.join(root, "codex");
  fs.mkdirSync(path.join(codexDir, "third_party/v8"), { recursive: true });
  if (manifest !== undefined) {
    fs.writeFileSync(
      path.join(codexDir, "third_party/v8/rusty_v8_150_4_0_release_manifests.sha256"),
      manifest,
    );
  }
  return { root, lockfile, codexDir, output: path.join(root, "out") };
}

// Every case below fails before the first download, so no test touches the network.
function runFetchRustyV8(args, { lockfile, codexDir }) {
  const result = spawnSync("bash", [fetchRustyV8, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, RUSTY_V8_LOCKFILE: lockfile, CODEX_DIR: codexDir },
    timeout: 10_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const lockWith = (...versions) =>
  versions.map((version) => `[[package]]\nname = "v8"\nversion = "${version}"\n`).join("\n");

test("fetch-rusty-v8 rejects a malformed target before reading anything", () => {
  const paths = rustyV8Fixture({ lock: lockWith("150.4.0"), manifest: "" });
  const result = runFetchRustyV8(["x86_64; rm -rf /", paths.output], paths);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid Rust target triple/u);
  assert.equal(fs.existsSync(paths.output), false);
});

test("fetch-rusty-v8 needs exactly one locked v8 version", () => {
  for (const [lock, message] of [
    ["", /no v8 package/u],
    [lockWith("150.4.0", "149.2.0"), /more than one v8 version/u],
  ]) {
    const paths = rustyV8Fixture({ lock, manifest: "" });
    const result = runFetchRustyV8(["x86_64-unknown-linux-gnu", paths.output], paths);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

test("fetch-rusty-v8 refuses a v8 version the codex checkout pins no checksums for", () => {
  const paths = rustyV8Fixture({ lock: lockWith("150.4.0"), manifest: undefined });
  const result = runFetchRustyV8(["x86_64-unknown-linux-gnu", paths.output], paths);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing pinned checksum manifest/u);
});

test("fetch-rusty-v8 refuses a target the pinned manifest does not list, before any download", () => {
  const paths = rustyV8Fixture({
    lock: lockWith("150.4.0"),
    manifest: `${"0".repeat(64)}  ${checksumsName}\n`,
  });
  const result = runFetchRustyV8(["aarch64-unknown-linux-musl", paths.output], paths);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pins no checksum for rusty_v8_ptrcomp_sandbox_release_aarch64-unknown-linux-musl\.sha256/u);
  assert.equal(fs.existsSync(paths.output), false);
});

test("the checked-in codex checkout pins the locked v8 version for both runtime image architectures", () => {
  const lock = fs.readFileSync(path.join(repositoryRoot, "packages/runtime-agent/Cargo.lock"), "utf8");
  const versions = [...lock.matchAll(/^name = "v8"\nversion = "([^"]+)"$/gmu)].map((match) => match[1]);
  assert.equal(versions.length, 1, `one locked v8 version, found ${versions}`);
  const manifest = path.join(
    repositoryRoot,
    `codex/third_party/v8/rusty_v8_${versions[0].replaceAll(".", "_")}_release_manifests.sha256`,
  );
  const pinned = fs.readFileSync(manifest, "utf8");
  for (const target of ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
    assert.match(pinned, new RegExp(`^[0-9a-f]{64}  rusty_v8_ptrcomp_sandbox_release_${target}\\.sha256$`, "mu"));
  }
});

test("runtime images build the code-mode host with its V8 and install it beside runtime-agent", () => {
  const dockerfile = fs.readFileSync(path.join(repositoryRoot, "docker/runtime/Dockerfile"), "utf8");
  assert.match(dockerfile, /^COPY codex\/third_party\/v8\/ codex\/third_party\/v8\/$/mu);
  assert.match(dockerfile, /^RUN \/src\/scripts\/fetch-rusty-v8\.sh "\$\(rustc -vV \| sed -n 's\/\^host: \/\/p'\)" \/opt\/rusty_v8$/mu);
  assert.match(dockerfile, /cargo chef cook --features code-mode-host /u);
  assert.match(dockerfile, /--features code-mode-host -p runtime-agent -p codex-code-mode-host -p codex-linux-sandbox --locked;/u);
  // The binary export and both runtime flavors carry the host next to runtime-agent.
  assert.equal(
    [...dockerfile.matchAll(/^COPY --from=builder \S+\/codex-code-mode-host \/usr\/local\/bin\/codex-code-mode-host$/gmu)].length,
    2,
  );
  assert.match(dockerfile, /^COPY --from=builder \S+\/codex-code-mode-host \/codex-code-mode-host$/mu);
  const ignore = fs.readFileSync(path.join(repositoryRoot, ".dockerignore"), "utf8").split("\n");
  for (const entry of ["!codex/third_party/v8/**", "!scripts/fetch-rusty-v8.sh"]) {
    assert.ok(ignore.includes(entry), entry);
  }
});

test("the runtime entrypoint blocks Shared Browser downloads in the profile before Chromium starts", () => {
  // A CDP download override ends with the connection that set it; viewers
  // drive the page between agent steps. The profile preference behind the
  // DownloadRestrictions policy holds across both, so the entrypoint writes it
  // on every launch, keeping every other preference of a restored profile.
  const entrypoint = read("docker/runtime/entrypoint.sh");
  const launcher = entrypointFunction(entrypoint, "start_headed_chromium_daemon");
  assertOrdered(launcher, "download block before launch",
    'if ! block_browser_downloads "${INSTAFY_PLAYWRIGHT_PROFILE_DIR}"; then', "return 1", "cleanup_chromium_profile_locks", '"${chrome_path}" \\');
  const block = entrypointFunction(entrypoint, "block_browser_downloads");
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-download-block-"));
  try {
    const run = (profile) => spawnSync("bash", ["-c", `${block}\nblock_browser_downloads "$1"`, "block", profile], { encoding: "utf8" });
    const preferences = (profile) => JSON.parse(fs.readFileSync(path.join(profile, "Default", "Preferences"), "utf8"));

    const fresh = path.join(fixture, "fresh");
    assert.equal(run(fresh).status, 0);
    assert.deepEqual(preferences(fresh), { download_restrictions: 3 });

    const restored = path.join(fixture, "restored");
    fs.mkdirSync(path.join(restored, "Default"), { recursive: true });
    fs.writeFileSync(path.join(restored, "Default", "Preferences"),
      JSON.stringify({ download_restrictions: 0, profile: { name: "Person" }, download: { prompt_for_download: false } }));
    assert.equal(run(restored).status, 0);
    assert.deepEqual(preferences(restored),
      { download_restrictions: 3, profile: { name: "Person" }, download: { prompt_for_download: false } });
    assert.deepEqual(fs.readdirSync(path.join(restored, "Default")), ["Preferences"]);

    const corrupt = path.join(fixture, "corrupt");
    fs.mkdirSync(path.join(corrupt, "Default"), { recursive: true });
    fs.writeFileSync(path.join(corrupt, "Default", "Preferences"), "{not json");
    assert.equal(run(corrupt).status, 0);
    assert.deepEqual(preferences(corrupt), { download_restrictions: 3 });

    assert.notEqual(spawnSync("bash", ["-c", `${block}\nblock_browser_downloads ""`], { encoding: "utf8" }).status, 0);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("runtime skill packs come only from pinned release archives, checked before they are unpacked", () => {
  const pin = JSON.parse(read("packages/runtime-agent/skill-packs.json"));
  assert.equal(pin.schema, 1);
  assert.ok(pin.packs.length >= 1);
  for (const pack of pin.packs) {
    assert.ok(pack.url.startsWith(`https://github.com/${pack.repo}/releases/download/${pack.tag}/`), pack.url);
    assert.ok(pack.repo.startsWith("instafy-dev/"), pack.repo);
    assert.match(pack.sha256, checksum, `${pack.name} sha256`);
    assert.match(pack.tree_sha256, checksum, `${pack.name} tree_sha256`);
    assert.match(pack.commit, /^[0-9a-f]{40}$/u, `${pack.name} commit`);
  }

  const dockerfile = read("docker/runtime/Dockerfile");
  const stage = dockerfile.match(/^FROM \$\{NODE_IMAGE\} AS skill-packs\n([\s\S]*?)\n(?:#+\n|FROM )/mu)?.[1];
  assert.ok(stage, "the skill-packs stage");
  assert.deepEqual(stage.split("\n").filter((line) => /^(?:COPY|ADD)\s/u.test(line)), [
    "COPY packages/runtime-agent/skill-packs.json packages/runtime-agent/skill-packs.json",
    "COPY scripts/install-skill-packs.mjs scripts/install-skill-packs.mjs",
  ]);
  const installStep = "RUN node scripts/install-skill-packs.mjs --require-pinned --pin packages/runtime-agent/skill-packs.json --out /out/skill-packs --install-root /opt/instafy/skill-packs";
  assert.deepEqual(stage.split("\n").filter((line) => line.startsWith("RUN ")), [installStep]);
  // Both runtime images take the packs from that stage and nothing else writes their folder; the
  // only other step that names it reads the pack command shims the installer wrote for it.
  const writers = dockerfile.split("\n").filter((line) => line.includes("/opt/instafy/skill-packs"));
  const linkShims = "    for shim in /opt/instafy/skill-packs/.bin/*; do \\";
  assert.deepEqual(writers, [
    installStep,
    "COPY --from=skill-packs /out/skill-packs /opt/instafy/skill-packs",
    linkShims,
    "    INSTAFY_SKILL_PACKS_DIR=/opt/instafy/skill-packs \\",
    "COPY --from=skill-packs /out/skill-packs /opt/instafy/skill-packs",
    linkShims,
    "    INSTAFY_SKILL_PACKS_DIR=/opt/instafy/skill-packs \\",
  ]);
  for (const target of ["runtime", "runtime-webdev"]) {
    const section = dockerfile.split(/^FROM /mu).find((part) => part.startsWith(`\${`) && part.split("\n")[0].endsWith(` AS ${target}`));
    assert.ok(section?.includes("COPY --from=skill-packs /out/skill-packs /opt/instafy/skill-packs\n"), target);
    // Each pack command goes to /usr/local/bin (a login shell keeps it on PATH) only after a login
    // shell found no command of that name, and the build checks a login shell then finds the shim.
    const link = section.slice(section.indexOf(`${linkShims}\n`));
    const check = link.indexOf(`if found="$(bash -lc 'command -v -- "$1"' bash "$name")"; then`);
    const copy = link.indexOf('install -m 0755 "$shim" "/usr/local/bin/$name";');
    assert.ok(check > 0 && copy > check, target);
    assert.ok(link.includes(`[ "$(bash -lc 'command -v -- "$1"' bash "$name")" = "/usr/local/bin/$name" ]`), target);
    // The image's own commands are names no pack may declare: the build's check runs before some of
    // them are copied in, and a pack command must never take their place.
    const own = new Set([...section.matchAll(/\/usr\/local\/bin\/([A-Za-z0-9._-]+)/gu)].map(([, name]) => name));
    assert.ok(own.has("runtime-agent") && own.has("codex-code-mode-host"), target);
    assert.deepEqual([...own].filter((name) => isPackBinName(name)), [], target);
  }
  // A pack installed for local development never enters the build context.
  const ignore = read(".dockerignore").split("\n");
  assert.ok(ignore.includes("packages/runtime-agent/assets/skill-packs/"));
  assert.ok(ignore.includes("!scripts/install-skill-packs.mjs"));
  assert.ok(ignore.lastIndexOf("packages/runtime-agent/assets/skill-packs/") > ignore.lastIndexOf("!packages/runtime-agent/**"));

  // The installer refuses unpinned sources under --require-pinned and checks the archive's
  // sha256 before it parses anything in it.
  const installer = read("scripts/install-skill-packs.mjs");
  assert.match(installer, /--require-pinned refuses --from/u);
  const install = installer.slice(installer.indexOf("export async function installPinned("));
  const shaCheck = install.indexOf("if (digest !== pack.sha256) fail(");
  assert.ok(shaCheck > 0 && shaCheck < install.indexOf("unpackArchive(archive, pack)"));
  assert.ok(installer.includes('export const RELEASE_URL_PREFIX = "https://github.com/instafy-dev/";'));
});
