import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { checkGitEdgeImage } from "./check-git-edge-image.mjs";
import { extractDockerPushDigest, isRetryableBlobFailure } from "./lib/dockerPushDigest.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const workflowPath = path.join(
  repositoryRoot,
  ".github",
  "workflows",
  "publish-production-services.yml",
);

function readWorkflow() {
  return fs.readFileSync(workflowPath, "utf8");
}

function readRuntimeWorkflow(name = "publish-runtime-agent.yml") {
  return fs.readFileSync(
    path.join(repositoryRoot, ".github", "workflows", name),
    "utf8",
  );
}

// The arm64 runtime cells and the multi-arch indexes publish here.
function readMultiarchWorkflow() {
  return readRuntimeWorkflow("publish-runtime-agent-multiarch.yml");
}

function assertOrdered(source, ...needles) {
  let cursor = -1;
  for (const needle of needles) {
    const next = source.indexOf(needle, cursor + 1);
    assert.ok(next > cursor, `workflow order is missing: ${needle}`);
    cursor = next;
  }
}

test("production services are exact-main, fixed-namespace, amd64 releases", () => {
  const source = readWorkflow();
  assert.match(source, /GITHUB_REPOSITORY" != "instafy-dev\/instafy"/u);
  assert.match(source, /GITHUB_REF" != "refs\/heads\/main"/u);
  assert.match(source, /\^\[0-9a-f\]\{40\}\$/u);
  assert.match(source, /REQUESTED_COMMIT" != "\$GITHUB_SHA"/u);
  assert.match(source, /environment: ghcr-release/u);
  assert.match(source, /packages: write/u);
  assert.match(source, /run: bash scripts\/install-pinned-buildx\.sh/u);
  assert.doesNotMatch(source, /image_namespace/u);
  assert.doesNotMatch(source, /platform linux\/arm64/u);
  assert.match(source, /--platform linux\/amd64/u);
});

test("all publisher builds use the verified local Buildx plugin without a release list lookup", () => {
  for (const source of [readWorkflow(), readRuntimeWorkflow(), readMultiarchWorkflow()]) {
    const build = source.split("      - name: Install pinned Trivy")[0];
    assertOrdered(build, "uses: actions/checkout@", "- name: Install pinned Buildx\n        run: bash scripts/install-pinned-buildx.sh",
      "- name: Resolve the BuildKit image", "- name: Set up Docker Buildx",
      "uses: docker/setup-buildx-action@8d2750c68a42422c14e847fe6c8ac0403b4cbd6f", "driver-opts: image=");
    assert.doesNotMatch(build.slice(build.indexOf("- name: Set up Docker Buildx")), /^ +version:/mu);
  }
});

test("runtime manifest jobs install the same verified Buildx without a checkout or release list", () => {
  const script = fs.readFileSync(path.join(repositoryRoot, "scripts/install-pinned-buildx.sh"), "utf8");
  for (const source of [readRuntimeWorkflow(), readMultiarchWorkflow()]) {
    const end = source.indexOf("          driver: docker\n");
    const manifest = source.slice(source.lastIndexOf("    steps:\n", end), end);
    const installer = manifest.match(/- name: Install pinned Buildx for imagetools\n        run: \|\n((?:          .+\n|\n)+)/u);
    assert.ok(installer);
    assert.equal(installer[1].replace(/^ {10}/gmu, "").trim(), script.trim());
    assert.doesNotMatch(manifest, /actions\/checkout|^ +version:/mu);
    assertOrdered(manifest, "- name: Install pinned Buildx for imagetools", "- name: Set up Docker Buildx");
  }
});

test("Buildx checks the runner's asset before Docker can use it and exports only a verified plugin", (t) => {
  const script = fs.readFileSync(path.join(repositoryRoot, "scripts/install-pinned-buildx.sh"), "utf8");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "buildx test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const bin = (name, body) => fs.writeFileSync(path.join(temp, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o700 });
  bin("curl", `printf '%s\\n' "$@" > "$RUNNER_TEMP/args"
while [[ $1 != --output ]]; do shift; done
printf '%s' "$DOWNLOAD" > "$2"
exit "$CURL_STATUS"`);
  bin("docker", `test -x "$DOCKER_CONFIG/cli-plugins/docker-buildx"
echo "$*" >> "$RUNNER_TEMP/calls"
case "$*" in
  buildx) exit "$PROBE_STATUS" ;;
  "buildx version") echo "github.com/docker/buildx $VERSION a319e5b15052cf6557ceb666eb8ff6e32380b782" ;;
  *) exit 1 ;;
esac`);
  const run = (arch, overrides = {}) => {
    const dir = fs.mkdtempSync(path.join(temp, "run-"));
    const env = { PATH: temp + path.delimiter + process.env.PATH, GITHUB_ENV: path.join(dir, "env"), RUNNER_TEMP: dir,
      RUNNER_OS: "Linux", RUNNER_ARCH: arch, VERSION: "v0.35.0", DOWNLOAD: arch, CURL_STATUS: "0", PROBE_STATUS: "0", ...overrides };
    const fixture = script
      .replace("d41ece72044243b4f58b343441ae37446d9c29a7d6b5e11c61847bbcf8f7dfda", createHash("sha256").update("X64").digest("hex"))
      .replace("c4248d6cbc4a619a7e0b4609c11e509ad4ac0b475e1c64817c0ac20c5d90c766", createHash("sha256").update("ARM64").digest("hex"));
    const result = spawnSync("bash", ["-c", fixture], { env, encoding: "utf8" });
    const read = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : "";
    return { ...result, dir, args: read("args"), calls: read("calls"), exported: read("env") };
  };
  for (const [arch, suffix] of [["X64", "amd64"], ["ARM64", "arm64"]]) {
    const ok = run(arch);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(ok.args.split("\n").filter(value => value.startsWith("https:")),
      ["https://github.com/docker/buildx/releases/download/v0.35.0/buildx-v0.35.0.linux-" + suffix]);
    assert.match(ok.exported, /^DOCKER_CONFIG=[^\n]+\n$/u);
    const config = ok.exported.trim().slice("DOCKER_CONFIG=".length);
    assert.equal(path.dirname(config), ok.dir);
    assert.deepEqual(fs.readdirSync(config), ["cli-plugins"]);
    assert.equal(fs.readFileSync(path.join(config, "cli-plugins/docker-buildx"), "utf8"), arch);
    for (const overrides of [{ DOWNLOAD: "" }, { DOWNLOAD: "corrupt" }, { CURL_STATUS: "22" }, { RUNNER_OS: "Windows" }]) {
      const bad = run(arch, overrides);
      assert.notEqual(bad.status, 0);
      assert.equal(bad.calls, "");
      assert.equal(bad.exported, "");
    }
    for (const overrides of [{ VERSION: "v0.35.1" }, { PROBE_STATUS: "1" }]) {
      const bad = run(arch, overrides);
      assert.notEqual(bad.status, 0);
      assert.equal(bad.exported, "");
    }
  }
  const unknown = run("PPC64");
  assert.notEqual(unknown.status, 0);
  assert.equal(unknown.args, "");
  assert.equal(unknown.exported, "");
});

test("one protected approval covers the whole exact-SHA service release", () => {
  const source = readWorkflow();

  // The protected environment gate exists exactly once, on a dedicated
  // non-matrix approval job, so one approval covers every matrix row instead
  // of expiring between scheduled batches.
  assert.equal(
    [...source.matchAll(/environment: ghcr-release/gu)].length,
    1,
    "the ghcr-release environment must gate exactly one job",
  );
  assertOrdered(
    source,
    "  release-approval:",
    "needs: authorize",
    "environment: ghcr-release",
    "permissions: {}",
    "- name: Record the approved release commit",
    "  publish:",
  );
  const publishStart = source.indexOf("  publish:\n");
  const publishSection = source.slice(
    publishStart,
    source.indexOf("  manifest:\n", publishStart),
  );
  assert.doesNotMatch(
    publishSection,
    /environment:/u,
    "matrix publishing jobs must not each re-enter the protected environment",
  );
  assert.match(publishSection, /- release-approval/u);
  assert.match(publishSection, /- authorize/u);
  assert.match(publishSection, /packages: write/u);
  assert.match(publishSection, /persist-credentials: false/u);

  const authorizeSection = source.slice(
    source.indexOf("  authorize:\n"),
    source.indexOf("  release-approval:\n"),
  );
  assert.doesNotMatch(authorizeSection, /packages: write/u);
  assert.doesNotMatch(authorizeSection, /environment:/u);
  assert.match(authorizeSection, /actions: read/u);
  assert.match(authorizeSection, /Refuse duplicate exact-SHA publication/u);
  assert.match(authorizeSection, /GITHUB_RUN_ATTEMPT" != "1"/u);
  assert.match(authorizeSection, /actions\/workflows\/\$\{RELEASE_WORKFLOW\}\/runs/u);
  assert.match(authorizeSection, /\.conclusion == "success"/u);

  // Trivy pinning must be enforced in the services workflow too.
  assert.match(
    source,
    /TRIVY_LINUX_X64_SHA256: "bbb64b9695866ce4a7a8f5c9592002c5961cab378577fa3f8a040df362b9b2ea"/u,
  );
  assert.match(source, /TRIVY_VERSION: "0\.72\.0"/u);
  assertOrdered(
    source,
    "- name: Install pinned Trivy",
    "curl --proto '=https' --tlsv1.2",
    "sha256sum --check --status",
    "tar -xzf",
    'test "$(trivy --version',
  );
});

test("image publication bounds every BuildKit matrix cell", () => {
  const serviceSource = readWorkflow();
  const runtimeSource = readRuntimeWorkflow();
  const serviceStart = serviceSource.indexOf("  publish:\n");
  const runtimeStart = runtimeSource.indexOf("  build-scan-push:\n");
  assert.notEqual(serviceStart, -1);
  assert.notEqual(runtimeStart, -1);

  const serviceSection = serviceSource.slice(
    serviceStart,
    serviceSource.indexOf("  manifest:\n", serviceStart),
  );
  const runtimeSection = runtimeSource.slice(
    runtimeStart,
    runtimeSource.indexOf("  assemble-release-manifest:\n", runtimeStart),
  );

  for (const [name, section, timeoutMinutes] of [
    ["production service", serviceSection, 30],
    // 75 minutes for build, scan and push plus the layer cache export's
    // 16-minute bound (timeout and kill grace) after publication.
    ["runtime agent", runtimeSection, 91],
  ]) {
    assert.match(
      section,
      new RegExp(`^    timeout-minutes: ${timeoutMinutes}$`, "mu"),
      `${name} build timeout`,
    );
    assert.equal(
      [...section.matchAll(/timeout-minutes:/gu)].length,
      1,
      `${name} build matrix must have exactly one job-level timeout`,
    );
  }
});

test("every service is scanned before registry login and publication", () => {
  const source = readWorkflow();
  assertOrdered(
    source,
    "- name: Build amd64 release candidate",
    "- name: Scan amd64 release candidate",
    "- name: Login to GHCR after the gate passes",
    "- name: Push the scanned image and record its digest",
    "- name: Upload immutable image record",
    "manifest:",
    "- name: Validate and seal the manifest",
  );
  assert.match(source, /--scanners vuln,secret/u);
  assert.match(source, /--severity HIGH,CRITICAL/u);
  assert.match(source, /--exit-code 1/u);
  assert.match(source, /production-service-release-manifest\.sha256/u);
  assert.match(
    source,
    /name: Upload sealed release manifest[\s\S]*?retention-days: 90/u,
  );
});

test("only Git edge must pass the isolated stop check before login and push the same image", () => {
  const source = readWorkflow();
  const publish = source.slice(source.indexOf("\n  publish:\n"), source.indexOf("\n  manifest:\n"));
  const beforeLogin = publish.slice(0, publish.indexOf("- name: Login to GHCR"));
  assert.doesNotMatch(beforeLogin,
    /docker login|secrets\.|github\.token|GITHUB_TOKEN|registry-auth|DOCKER_AUTH_CONFIG|DOCKER_CONFIG|credHelpers|credsStore/u);
  assertOrdered(publish,
    "- name: Scan amd64 release candidate",
    "- name: Verify Git edge maintenance in the scanned image\n        if: matrix.key == 'gitEdge'\n        id: edge_maintenance",
    'image_id="$(node scripts/check-git-edge-image.mjs "$RELEASE_TAG" "$RELEASE_COMMIT")"',
    'echo "image_id=$image_id" >> "$GITHUB_OUTPUT"',
    "- name: Login to GHCR after the gate passes",
    "CHECKED_EDGE_ID: ${{ steps.edge_maintenance.outputs.image_id }}",
    "for attempt in 1 2 3 4; do",
    'if [[ "$IMAGE_KEY" == gitEdge ]]; then',
    '[[ "$CHECKED_EDGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]]',
    'test "$(docker image inspect --format \'{{.Id}}\' "$RELEASE_TAG")" = "$CHECKED_EDGE_ID"',
    'docker push "$RELEASE_TAG"',
  );
});

function imageCheck(change = () => {}) {
  const imageId = "sha256:" + "1".repeat(64);
  const container = "2".repeat(64);
  const commit = "3".repeat(40);
  const image = "ghcr.io/instafy-dev/instafy-git-edge:" + commit;
  const calls = [];
  let elapsed = 0;
  const responses = {
    image: imageId + ' linux amd64 ["/usr/local/bin/git-edge"] plain',
    revision: commit, create: container, inspect: "exited 0 false 0 " + imageId,
    logs: "git-edge maintenance quiet-seconds=1\ngit-edge maintenance drain complete\n",
  };
  change(responses);
  function run(args) {
    calls.push(args);
    const command = args[0] === "image" && args.at(-1) === imageId ? "revision" : args[0];
    const value = responses[command] ?? "";
    if (value === "fail") throw new Error("private diagnostic");
    return command === "logs" ? { stdout: "", stderr: value } : { stdout: value, stderr: "" };
  }
  return { calls, container, imageId,
    verify: () => checkGitEdgeImage(image, commit, run, ms => { elapsed += ms; }, () => elapsed) };
}

test("the maintenance check signals and cleans up only its own isolated test container", async () => {
  const { calls, container, imageId, verify } = imageCheck();
  assert.equal(await verify(), imageId);
  const create = calls.find(args => args[0] === "create");
  assert.equal(create.at(-1), imageId);
  for (const flag of ["--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--user=65534:65534"]) {
    assert.ok(create.includes(flag));
  }
  assert.deepEqual(calls.filter(args => args[0] === "exec").map(args => args.slice(-2)),
    [["/healthz", "200"], ["/invalid", "404"], ["/healthz", "200"]]);
  assert.deepEqual(calls.find(args => args[0] === "stop"), ["stop", "--signal", "SIGUSR1", "--timeout", "7", container]);
  assert.deepEqual(calls.at(-1), ["rm", "--force", container]);
});

test("reject other images, ambiguous exits and old or incomplete acknowledgements", async () => {
  for (const change of [
    r => { r.image = r.image.replace("amd64", "arm64"); },
    r => { r.image = r.image.replace("plain", "extra"); },
    r => { r.image = r.image.replace("git-edge", "other"); },
    r => { r.revision = "a".repeat(40); },
    r => { r.create = "existing-container-name"; },
  ]) {
    const { verify, calls } = imageCheck(change);
    await assert.rejects(verify(), /failed at (image|create)\./u);
    assert.ok(calls.every(args => ["image", "create"].includes(args[0])));
  }
  for (const change of [
    r => { r.exec = "fail"; }, r => { r.stop = "fail"; }, r => { r.rm = "fail"; },
    r => { r.inspect = r.inspect.replace(" 0 ", " 137 "); },
    r => { r.inspect = r.inspect.replace("false", "true"); },
    r => { r.logs = "git-edge maintenance drain complete\n"; },
    r => { r.logs = r.logs.replace("=1", "=0"); },
    r => { r.logs = r.logs.replace("=1", "=3"); },
    r => { r.logs += r.logs; },
  ]) {
    const { verify, calls, container } = imageCheck(change);
    await assert.rejects(verify(), /^Error: Git edge image check failed at [a-z]+\.$/u);
    assert.deepEqual(calls.at(-1), ["rm", "--force", container]);
  }
});

test("retry only a complete Docker unknown-blob response after layer progress", () => {
  const progress = [
    "The push refers to repository [ghcr.io/instafy-dev/instafy-runtime-agent]",
    "0123456789ab: Preparing",
    "123456789abc: Waiting",
    "0123456789ab: Pushed",
    "123456789abc: Layer already exists",
  ].join("\n") + "\n";
  const missing = "manifest blob unknown: blob unknown to registry";
  const block = "errors:\n" + (missing + "\n").repeat(18);
  for (const error of ["unknown blob", block, "errors:\n" + missing]) {
    assert.equal(isRetryableBlobFailure(error), true);
    assert.equal(isRetryableBlobFailure(progress + error + "\n"), true);
    assert.equal(isRetryableBlobFailure((progress + error + "\n").replaceAll("\n", "\r\n")), true);
  }
  for (const error of [
    "", "errors:", "unknown blobs", missing, "denied\nunknown blob",
    "errors:\n" + missing + " ", "errors:\n" + missing + "\nunauthorized",
    "errors:\nunauthorized\n" + missing, "denied\n" + block,
    block + "unexpected EOF", block + "unknown blob", block + block,
    "errors:\n" + missing + "\n\n" + missing,
    "digest: sha256:" + "0".repeat(64) + " size: 12\n" + block,
  ]) {
    assert.equal(isRetryableBlobFailure(progress + error + "\n"), false, error);
  }
});

test("the push log command distinguishes retry eligibility from a successful digest", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-push-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "attempt.log");
  const run = (...args) => spawnSync(process.execPath, [
    path.join(repositoryRoot, "scripts/lib/dockerPushDigest.mjs"), ...args, file,
  ], { encoding: "utf8" });
  fs.writeFileSync(file, "errors:\nmanifest blob unknown: blob unknown to registry\n");
  const retry = run("--retryable");
  assert.equal(retry.status, 0);
  assert.equal(retry.stdout, "");
  assert.equal(run().status, 1);
  fs.writeFileSync(file, "denied\nunknown blob\n");
  assert.equal(run("--retryable").status, 1);
  const digest = "sha256:" + "a".repeat(64);
  fs.writeFileSync(file, "tag: digest: " + digest + " size: 12\n");
  assert.equal(run("--retryable").status, 1);
  assert.equal(run().stdout, digest + "\n");
});

test("both image workflows parse the tagged digest line emitted by docker push", () => {
  const realisticPushOutput = [
    "The push refers to repository [ghcr.io/instafy-dev/instafy-runtime-agent]",
    "5f70bf18a086: Layer already exists",
    "f1d2d2f924e9: Pushed",
    `0123456789abcdef0123456789abcdef01234567-linux-amd64: digest: sha256:${"a".repeat(64)} size: 2417`,
    "",
  ].join("\n");

  assert.equal(
    extractDockerPushDigest(realisticPushOutput),
    `sha256:${"a".repeat(64)}`,
  );
  assert.throws(
    () =>
      extractDockerPushDigest(
        `${realisticPushOutput}${realisticPushOutput}`,
      ),
    /exactly one Docker push digest line/u,
  );
  assert.throws(
    () => extractDockerPushDigest("latest: digest: sha256:not-a-digest size: 1\n"),
    /exactly one Docker push digest line/u,
  );

  for (const source of [readWorkflow(), readRuntimeWorkflow(), readMultiarchWorkflow()]) {
    assert.match(
      source,
      /node scripts\/lib\/dockerPushDigest\.mjs "\$(?:push_log|log)"/u,
    );
    assert.doesNotMatch(source, /s\/\^digest:/u);
  }
});

test("image publication retries only the same scanned bytes and waits for GHCR visibility", () => {
  const services = readWorkflow();
  const runtime = readRuntimeWorkflow();
  const multiarch = readMultiarchWorkflow();

  for (const [name, source, tag] of [
    ["production services", services, "RELEASE_TAG"],
    ["runtime amd64 architectures", runtime, "ARCH_TAG"],
    ["runtime arm64 architectures", multiarch, "ARCH_TAG"],
  ]) {
    assert.match(
      source,
      new RegExp(
        `for attempt in 1 2 3 4; do[\\s\\S]*docker push "\\$${tag}" 2>&1 \\| tee "\\$attempt_log"[\\s\\S]*mv "\\$attempt_log" "\\$push_log"`,
        "u",
      ),
      `${name} must retry the unchanged local image and parse only the successful push log`,
    );
    assert.match(
      source,
      /else\s+push_status=\("\$\{PIPESTATUS\[@\]\}"\)\s+fi/u,
      name + " must capture both exit codes immediately after failure",
    );
    assert.match(
      source,
      /if \(\( push_status\[0\] != 1 \|\| push_status\[1\] != 0 \)\) \|\|\s+! node scripts\/lib\/dockerPushDigest\.mjs --retryable "\$attempt_log"; then\s+echo "[^"]+non-retryable response\."\s+exit 1/u,
      name + " must refuse interrupted pushes, incomplete logs and unrelated errors",
    );
    assert.match(source, /GHCR rejected all bounded attempts/u, name);
    assert.match(
      source,
      /for attempt in 1 2 3 4 5 6; do[\s\S]*docker buildx imagetools inspect "\$immutable_(?:ref|image)"/u,
      `${name} must tolerate bounded registry propagation delay`,
    );
  }

  // Production seals amd64 images it verified are visible; the multi-arch
  // indexes are assembled only by the arm64 lane.
  assert.match(
    runtime,
    /for attempt in 1 2 3 4 5 6; do\n\s+if docker buildx imagetools inspect "\$immutable_image" --raw > "\$raw_manifest" &&/u,
  );
  assert.match(runtime, /GHCR did not expose the \$\{flavor\} release image within the bounded visibility window/u);
  assert.doesNotMatch(runtime, /imagetools create/u);
  const assembleStart = multiarch.indexOf(
    "- name: Assemble commit-SHA multiarch manifests from immutable digests",
  );
  assert.notEqual(assembleStart, -1);
  const assemble = multiarch.slice(assembleStart);
  assertOrdered(
    assemble,
    '--tag "$release_tag"',
    'immutable_image="${image}@${digest}"',
    'docker buildx imagetools inspect "$immutable_image" --raw > "$raw_manifest"',
    'jq -c \'',
    '"$raw_manifest"',
  );
  assert.match(
    assemble,
    /GHCR did not expose the assembled immutable manifest within the bounded visibility window/u,
  );
});

test("the sealed manifest requires the complete hosted image set", () => {
  const source = readWorkflow();
  for (const key of [
    "controller",
    "proxy",
    "providerService",
    "tunnelBroker",
    "gitEdge",
    "gitShard",
    "originGateway",
  ]) {
    assert.match(source, new RegExp(`key: ${key}\\n`, "u"), key);
  }
  assert.match(
    source,
    /expected_keys='\["controller","gitEdge","gitShard","originGateway","providerService","proxy","tunnelBroker"\]'/u,
  );
  const repositoryByKey = {
    controller: "instafy-runtime-controller",
    gitEdge: "instafy-git-edge",
    gitShard: "instafy-git-shard",
    originGateway: "instafy-origin-gateway",
    providerService: "instafy-runtime-provider-service",
    proxy: "instafy-openai-proxy-server",
    tunnelBroker: "instafy-tunnel-broker",
  };
  for (const [key, repository] of Object.entries(repositoryByKey)) {
    assert.match(
      source,
      new RegExp(`"${key}":"${repository}"`, "u"),
      `${key} must be bound to ${repository}`,
    );
  }
  assert.match(source, /\.releaseTag ==/u);
  assert.match(source, /startswith/u);
  assert.match(source, /malformed, swapped/u);
  // The repository lookup must be bound to a variable BEFORE any pipe: inside
  // `.ref | startswith(...)`, `.` is the ref string, so an inline
  // `$repositories[.key]` there indexes a string and aborts the seal step
  // (first observed live in run 30747167299 after all seven images published).
  assert.match(source, /\(\$repositories\[\.key\]\) as \$repo \|/u);
  assert.doesNotMatch(
    source,
    /startswith\([\s\S]{0,80}\$repositories\[\.key\]/u,
    "repository lookup must not be re-evaluated inside the ref pipe",
  );
});
