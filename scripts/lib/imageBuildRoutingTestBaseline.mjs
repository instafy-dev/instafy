import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Test-only inverse of the finite routing/builder delta; not runtime authority.
const amd64Builder = "image=moby/buildkit@sha256:040d34121c27906c4ff9ac152a30d52bf2c5d328d3bb748916bb3d2743c02528";
const builderDeltas = {
  "publish-production-services.yml": `          # Match the amd64 build target so an ARM Docker host uses its registered
          # translator, not BuildKit's QEMU fallback after a failed x86 probe.
          driver-opts: \${{ runner.environment == 'self-hosted' && '${amd64Builder}' || '' }}
`,
  "publish-runtime-agent.yml": `          # Only x86 targets need the amd64 BuildKit v0.32.2 image on BUILD.
          # Keep ARM targets and hosted builders native; never force ARM via QEMU.
          driver-opts: \${{ runner.environment == 'self-hosted' && matrix.architecture == 'amd64' && '${amd64Builder}' || '' }}
`,
};
export const imageBuildSelector = (file,fallback)=>`    runs-on: >-\n      \${{ vars.TRUSTED_AMD64_BUILD_RUNNER_MODE == 'self-hosted'\n          && github.repository == 'instafy-dev/instafy'\n          && github.repository_id == '1309636737'\n          && github.event.repository.private == true\n          && github.event_name == 'workflow_dispatch'\n          && github.ref == 'refs/heads/main'\n          && github.ref_protected == true\n          && github.workflow_ref == 'instafy-dev/instafy/.github/workflows/${file}@refs/heads/main'\n          && github.workflow_sha == github.sha\n          && inputs.commit_sha == github.sha\n          && fromJSON('{"group":"org/instafy-trusted-build","labels":["self-hosted","Linux","X64","instafy-build"]}')\n          || ${fallback} }}\n`;
export const coordinatorBuildBranch = `          || vars.TRUSTED_AMD64_BUILD_RUNNER_MODE == 'self-hosted'
          && github.repository == 'instafy-dev/instafy'
          && github.repository_id == '1309636737'
          && github.event.repository.private == true
          && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')
          && github.ref == 'refs/heads/main'
          && github.ref_protected == true
          && github.workflow_ref == 'instafy-dev/instafy/.github/workflows/continuous-image-publication.yml@refs/heads/main'
          && github.workflow_sha == github.sha
          && (github.event_name == 'schedule' || inputs.commit_sha == github.sha)
          && fromJSON('{"group":"org/instafy-trusted-build","labels":["self-hosted","Linux","X64","instafy-build"]}')
`;
export const coordinatorBuildPreflight = `      - name: Qualify trusted image reconciliation runner
        if: runner.environment == 'self-hosted' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')
        shell: bash
        run: |
          node <<'NODE'
          const assert = require('node:assert/strict');
          const { execFileSync } = require('node:child_process');
          assert.equal(process.env.GITHUB_REPOSITORY, 'instafy-dev/instafy');
          assert.equal(process.env.GITHUB_REPOSITORY_ID, '1309636737');
          assert.ok(['schedule', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME));
          assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
          assert.equal(process.env.GITHUB_REF_PROTECTED, 'true');
          assert.equal(process.env.GITHUB_WORKFLOW_REF, 'instafy-dev/instafy/.github/workflows/continuous-image-publication.yml@refs/heads/main');
          assert.match(process.env.GITHUB_SHA, /^[0-9a-f]{40}$/);
          assert.equal(process.env.GITHUB_WORKFLOW_SHA, process.env.GITHUB_SHA);
          assert.equal(process.platform, 'linux');
          assert.equal(process.arch, 'x64');
          assert.ok(Number.isSafeInteger(process.getuid()) && process.getuid() > 0);
          assert.equal(process.versions.node.split('.')[0], '22');
          assert.equal(process.env.RUNNER_OS, 'Linux');
          assert.equal(process.env.RUNNER_ARCH, 'X64');
          assert.ok(!process.env.INSTAFY_ENV_DIR);
          for (const tool of ['bash', 'gh', 'jq', 'date']) {
            execFileSync('/bin/bash', ['-c', 'command -v "$1" >/dev/null', 'public-image-build-preflight', tool], { timeout: 1000, stdio: 'ignore' });
          }
          assert.equal(execFileSync('date', ['-u', '-d', '1970-01-01T00:00:00Z', '+%s'], { timeout: 1000, encoding: 'utf8' }).trim(), '0');
          NODE

`;

// Test-only inverse of the registry layer-cache change. It restores the exact
// publisher bytes that withoutImageBuildRouting was pinned against, so those
// pins still prove that nothing else in either publisher changed.
const runtimeLayerCacheExport = `      # Write the layer cache only after this cell's image passed the gates and
      # was pushed and recorded. This cache-only build repeats the audit build on
      # the same builder with the same context, file, target, platform, build
      # arguments and labels, so it resolves from this job's BuildKit state. It
      # creates no image, tag or local copy and cannot change published bytes.
      # A failed or slow export costs a later release a cold build, nothing more.
      # ignore-error makes BuildKit report a failed cache write only in the
      # progress log, so the step also warns when that log shows an error.
      - name: Export the scanned build's layer cache
        shell: bash
        env:
          BUILDER: \${{ steps.buildx.outputs.name }}
          TARGET: \${{ matrix.target }}
          PLATFORM: \${{ matrix.platform }}
          RELEASE_COMMIT: \${{ needs.authorize.outputs.commit_sha }}
          CACHE_REF: ghcr.io/instafy-dev/instafy-build-cache:publish-runtime-agent-\${{ matrix.flavor }}-\${{ matrix.architecture }}
        run: |
          set -euo pipefail
          status=0
          log="$(mktemp)"
          trap 'rm -f "$log"' EXIT
          timeout --kill-after=1m 15m docker buildx build \\
            --builder "$BUILDER" \\
            --progress=plain \\
            --platform "$PLATFORM" \\
            --file docker/runtime/Dockerfile \\
            --target "$TARGET" \\
            --build-arg BUILD_PROFILE=release \\
            --build-arg BUILD_ARTIFACT_DIR=release \\
            --label "org.opencontainers.image.source=https://github.com/instafy-dev/instafy" \\
            --label "org.opencontainers.image.revision=\${RELEASE_COMMIT}" \\
            --label "org.opencontainers.image.version=\${RELEASE_COMMIT}" \\
            --provenance=false \\
            --sbom=false \\
            --output type=cacheonly \\
            --cache-to "type=registry,ref=\${CACHE_REF},mode=max,oci-mediatypes=true,image-manifest=true,ignore-error=true" \\
            . 2>&1 | tee "$log" || status=$?
          if [[ "$status" != "0" ]]; then
            echo "::warning::The layer cache export stopped with status \${status}. The published image is unaffected; the next release may build cold."
          elif grep -Eq '^#[0-9]+ ERROR: ' "$log"; then
            echo "::warning::The layer cache export reported an error (see the ERROR lines above). The published image is unaffected; the next release may build cold."
          fi
`;
const registryLayerCacheDeltas = {
  "publish-production-services.yml": [
    ["          RELEASE_COMMIT: ${{ needs.authorize.outputs.commit_sha }}\n        run: |\n          set -euo pipefail\n          release_tag=",
      "          RELEASE_COMMIT: ${{ needs.authorize.outputs.commit_sha }}\n          CACHE_KEY: ${{ matrix.key }}\n          CACHE_EXPORT_OPTIONS: ${{ runner.environment == 'self-hosted' && ',timeout=2m,ignore-error=true' || '' }}\n        run: |\n          set -euo pipefail\n          release_tag="],
    ['            --label "org.opencontainers.image.revision=${RELEASE_COMMIT}" \\\n            --load \\\n',
      '            --label "org.opencontainers.image.revision=${RELEASE_COMMIT}" \\\n            --cache-from "type=gha,scope=production-${CACHE_KEY}" \\\n            --cache-to "type=gha,scope=production-${CACHE_KEY},mode=max${CACHE_EXPORT_OPTIONS}" \\\n            --load \\\n'],
  ],
  "publish-runtime-agent.yml": [
    ["    # still preventing a wedged BuildKit worker from consuming six hours. The\n    # extra 16 minutes cover the layer cache export's own bound, so a slow\n    # export cannot time out a cell that has already published its image.\n    timeout-minutes: 91\n",
      "    # still preventing a wedged BuildKit worker from consuming six hours.\n    timeout-minutes: 75\n"],
    ["      - name: Set up Docker Buildx\n        id: buildx\n", "      - name: Set up Docker Buildx\n"],
    ["      # rebuild that could change bytes.\n      # The layer cache is only read here, anonymously, so this build needs no\n      # registry credentials; it is written after publication, below. The final\n      # stage (the matrix target) never comes from the cache, so its OS and npm\n      # packages are current when the scan runs.\n",
      "      # rebuild that could change bytes.\n"],
    ["          cache-from: type=registry,ref=ghcr.io/instafy-dev/instafy-build-cache:publish-runtime-agent-${{ matrix.flavor }}-${{ matrix.architecture }}\n          no-cache-filters: ${{ matrix.target }}\n",
      "          cache-from: type=gha,scope=publish-runtime-agent-${{ matrix.flavor }}-${{ matrix.architecture }}\n          cache-to: type=gha,scope=publish-runtime-agent-${{ matrix.flavor }}-${{ matrix.architecture }},mode=max${{ runner.environment == 'self-hosted' && ',timeout=2m,ignore-error=true' || '' }}\n"],
    [`          retention-days: 7\n\n${runtimeLayerCacheExport}\n  assemble-release-manifest:\n`,
      "          retention-days: 7\n\n  assemble-release-manifest:\n"],
  ],
};

export function withoutRegistryLayerCache(file, source) {
  for (const [added, original] of registryLayerCacheDeltas[file] ?? []) {
    assert.equal(source.split(added).length, 2);
    source = source.replace(added, () => original);
  }
  return source;
}

// Test-only inverse of the Docker Hub mirror change. The BuildKit image choice
// moved from driver-opts into a resolver step that prefers the same digest on
// the GHCR mirror (hosted builders now pin the multi-platform index instead of
// the action's unpinned default), every docker-container builder gained the
// docker.io registry mirror, and the imagetools-only manifest job switched to
// the docker driver, which needs no BuildKit image.
const hostedBuilder = "moby/buildkit@sha256:cec9f139f45e93c5c69c60f8b07cfad9f43f4ef6b6a6cd917527fea5ff2e3dea";
const setupBuildx = (id) => `      - name: Set up Docker Buildx\n${id}        uses: docker/setup-buildx-action@8d2750c68a42422c14e847fe6c8ac0403b4cbd6f # v3
        with:
          version: v0.35.0
`;
const resolveBuilder = (comment, selection) => `      # dockerd pulls the BuildKit image itself, outside BuildKit's registry
      # mirror; take the pinned digest from the GHCR mirror when it serves it.
      - name: Resolve the BuildKit image
        id: buildkit
        env:
${comment}          BUILDKIT_IMAGE: \${{ ${selection} && '${amd64Builder.slice("image=".length)}' || '${hostedBuilder}' }}
        run: node scripts/resolve-buildkit-image.mjs

`;
const mirroredBuilder = `          driver-opts: image=\${{ steps.buildkit.outputs.image }}
          # BuildKit pulls Docker Hub images by digest from the GHCR mirror and
          # falls back to Docker Hub for anything the mirror lacks.
          buildkitd-config-inline: |
            [registry."docker.io"]
            mirrors = ["ghcr.io/instafy-dev/dockerhub"]
`;
const dockerHubMirrorDeltas = {
  "publish-production-services.yml": [
    [resolveBuilder(`          # Match the amd64 build target so an ARM Docker host uses its registered
          # translator, not BuildKit's QEMU fallback after a failed x86 probe.
          # Hosted builders run the native image of the multi-platform index.
`, "runner.environment == 'self-hosted'") + setupBuildx("") + mirroredBuilder,
    setupBuildx("") + builderDeltas["publish-production-services.yml"]],
  ],
  "publish-runtime-agent.yml": [
    [resolveBuilder(`          # Only x86 targets need the amd64 BuildKit v0.32.2 image on BUILD.
          # Keep ARM targets and hosted builders on the native image of the
          # multi-platform index; never force ARM via QEMU.
`, "runner.environment == 'self-hosted' && matrix.architecture == 'amd64'") + setupBuildx("        id: buildx\n") + mirroredBuilder,
    setupBuildx("        id: buildx\n") + builderDeltas["publish-runtime-agent.yml"]],
    [`    steps:\n      # Only imagetools runs here. The docker driver needs no BuildKit image,
      # so this job pulls nothing from Docker Hub.
${setupBuildx("")}          driver: docker\n`, `    steps:\n${setupBuildx("")}`],
  ],
};

export function withoutDockerHubMirror(file, source) {
  for (const [added, original] of dockerHubMirrorDeltas[file] ?? []) {
    assert.equal(source.split(added).length, 2);
    source = source.replace(added, () => original);
  }
  return source;
}

// Undo the exact installer and service checkout changes before reconstructing
// the reviewed mirror, cache and routing baselines.
export function withoutImageBuildDeltas(file, source) {
  if (file === "publish-runtime-agent.yml") {
    const script = readFileSync(new URL("../install-pinned-buildx.sh", import.meta.url), "utf8");
    const inline = "      - name: Install pinned Buildx for imagetools\n        run: |\n" +
      script.replace(/^(?=.)/gmu, "          ") + "\n";
    const original = setupBuildx("") + "          driver: docker\n";
    const local = original.replace("          version: v0.35.0\n", "");
    assert.equal(source.split(inline + "      # Only imagetools").length, 2);
    assert.equal(source.split(local).length, 2);
    source = source.replace(inline, "").replace(local, original);
  }
  if (file === "publish-production-services.yml" || file === "publish-runtime-agent.yml") {
    const install = "      - name: Install pinned Buildx\n        run: bash scripts/install-pinned-buildx.sh\n\n";
    const original = setupBuildx(file === "publish-runtime-agent.yml" ? "        id: buildx\n" : "");
    const local = original.replace("          version: v0.35.0\n", "");
    assert.equal(source.split(install + "      # dockerd pulls").length, 2);
    assert.equal(source.split(local + mirroredBuilder).length, 2);
    source = source.replace(install, "").replace(local + mirroredBuilder, () => original + mirroredBuilder);
  }
  if (file === "publish-production-services.yml") {
    const checkout = "          submodules: ${{ matrix.key == 'proxy' && 'recursive' || 'false' }}\n";
    assert.equal(source.split(checkout).length, 2);
    source = source.replace(checkout, "          submodules: recursive\n");
  }
  return withoutImageBuildRouting(file, withoutRegistryLayerCache(file, withoutDockerHubMirror(file, source)));
}

export function withoutImageBuildRouting(file, source) {
  if (file === "continuous-image-publication.yml") {
    assert.equal(source.split(coordinatorBuildBranch).length, 2);
    assert.equal(source.split(coordinatorBuildPreflight).length, 2);
    const narrowed = "        if: runner.environment == 'self-hosted' && github.event_name == 'push'\n";
    assert.equal(source.split(narrowed).length, 2);
    return source.replace(coordinatorBuildBranch, "").replace(coordinatorBuildPreflight, "")
      .replace(narrowed, "        if: runner.environment == 'self-hosted'\n");
  }
  if (!["publish-production-services.yml", "publish-runtime-agent.yml"].includes(file)) return source;
  assert.equal(source.split(builderDeltas[file]).length, 2);
  source = source.replace(builderDeltas[file], "");
  const cacheOptions = "${{ runner.environment == 'self-hosted' && ',timeout=2m,ignore-error=true' || '' }}";
  const cacheDeltas = file === "publish-production-services.yml" ? [
    [`          CACHE_EXPORT_OPTIONS: ${cacheOptions}\n`, ""],
    ['--cache-to "type=gha,scope=production-${CACHE_KEY},mode=max${CACHE_EXPORT_OPTIONS}"',
      '--cache-to "type=gha,scope=production-${CACHE_KEY},mode=max"'],
  ] : [
    [`          cache-to: type=gha,scope=publish-runtime-agent-\${{ matrix.flavor }}-\${{ matrix.architecture }},mode=max${cacheOptions}\n`,
      "          cache-to: type=gha,scope=publish-runtime-agent-${{ matrix.flavor }}-${{ matrix.architecture }},mode=max\n"],
  ];
  for (const [added, original] of cacheDeltas) {
    assert.equal(source.split(added).length, 2);
    source = source.replace(added, original);
  }
  const ordinary = imageBuildSelector(file, "'ubuntu-latest'");
  assert.equal(source.split(ordinary).length, file === "publish-production-services.yml" ? 5 : 4);
  let normalized = source.replaceAll(ordinary, "    runs-on: ubuntu-latest\n");
  if (file === "publish-runtime-agent.yml") {
    const comment = "      # Hosted cells build natively; the trusted BUILD daemon must support the\n      # amd64 target platform. Scan each image before any registry login.\n";
    assert.equal(normalized.split(comment).length, 2);
    normalized = normalized.replace(comment, "      # Build and scan on the native architecture before any registry login.\n");
    const matrix = imageBuildSelector(file, "matrix.runner");
    assert.equal(normalized.split(matrix).length, 2);
    normalized = normalized.replace(matrix, "    runs-on: ${{ matrix.runner }}\n");
    for (const [key, original, replacement] of [
      ["TRIVY_ASSET", "matrix.trivy_asset", "runner.environment == 'self-hosted' && 'Linux-64bit' || matrix.trivy_asset"],
      ["TRIVY_SHA256", "matrix.trivy_sha256", "runner.environment == 'self-hosted' && 'bbb64b9695866ce4a7a8f5c9592002c5961cab378577fa3f8a040df362b9b2ea' || matrix.trivy_sha256"],
    ]) {
      const added = "          " + key + ": $" + "{{ " + replacement + " }}\n";
      assert.equal(normalized.split(added).length, 2);
      normalized = normalized.replace(added, "          " + key + ": $" + "{{ " + original + " }}\n");
    }
  }
  return normalized;
}
