# Runtime image builds

`docker/runtime/Dockerfile` builds the runtime image (`--target runtime`) and the
browser-enabled dev image (`--target runtime-webdev`). The local scripts are
`pnpm build:image:agent` and `pnpm build:image:agent:webdev`. They build for the
machine's native platform unless `DOCKER_BUILD_PLATFORM` is set. The `:push`
scripts and CI build `linux/amd64` with `BUILD_PROFILE=release`.

The build is incremental. A one-file runtime-agent change recompiles only
runtime-agent and rebuilds the image in under a minute. This page explains how
that works, what makes a build slow again and how to force a clean build.

The runtime publishers and [image scan](Testing.md#nightly-image-scan) fetch
the pinned Codex submodule for every runtime flavor. In the seven-service
matrix, only the proxy copies Codex into its build. Both workflows skip
submodule checkout for the other six services. If another service starts
using Codex, update the checkout condition in both `image-scan.yml` and
`publish-production-services.yml` and run
`node --test scripts/check-image-scan-workflow.test.mjs scripts/check-image-build-routing.test.mjs`.

## Stages and layer order

| stage | what it does | rebuilt when |
|---|---|---|
| `node-runtime`, `browser-*-builder`, `cli-builder` | Node runtime, the Go helpers and the `instafy` CLI | their own package sources change |
| `chef` | `cargo chef prepare` writes `recipe.json` using placeholders for runtime-agent, runtime-contracts, git-service, origin-http-server and the openai-proxy-server dev dependency | Package manifests, runtime-agent's lock, runtime-contracts' `build.rs`, `codex/codex-rs`, `codex/third_party/v8`, `proto` |
| `builder-deps` | Install the toolchain, fetch rusty_v8 and run `cargo chef cook` with the real protobuf build script and empty contract, Git and Origin libraries | The download depends on `Cargo.lock`, `codex/third_party/v8` and `scripts/fetch-rusty-v8.sh`. The cook depends on the `chef` inputs, `docker/runtime/cargo-config.toml` and `docker/runtime/cargo-source-stamps.sh` |
| `builder` | Replace all three libraries with their real sources before checking source stamps and building runtime-agent, codex-code-mode-host and codex-linux-sandbox | the cook, `packages/runtime-contracts/src/`, `packages/git-service/src/`, `packages/origin-http-server/src/`, runtime-agent's `Cargo.toml`/`Cargo.lock`, `src/`, `assets/instafy/`, `assets/skill-pack-space/`, `assets/*.js`, and the `packages/browser-action-policy/*.js` scripts the Shared Browser controller embeds |
| `binary-export` | only the three binaries (`--target binary-export --output type=local,dest=...`) for hot-swapping into a running container | `builder` |
| `browser-extensions` | downloads and checks the uBlock Origin Lite release once for both runtime images | `UBOLITE_*` arguments |
| `runtime`, `runtime-webdev` | apt/Chromium and the browser host stack (X/VNC, window manager, `xdpyinfo`, ffmpeg), npm, private Playwright, private Node (base only), rathole, entrypoint, Go helpers, CLI, **then** the Rust binaries | each layer only by its own inputs; a binary change re-exports the binary layers and the few small layers after them |

Both images run `docker/runtime/install-browser-playwright.cjs` at build time.
It copies Playwright to `/opt/instafy/browser-host/node_modules` and verifies
that Playwright and its core resolve inside that directory. For Playwright
1.61.1 it verifies both bundle digests, requires each rewrite target to
occur exactly once and checks the order of the MCP block boundaries.
A mismatch fails the build before either bundle is rewritten. The private
copy defers the CLI, MCP schemas and optional utility modules until first use.
Other versions keep the stock implementation. Review the upstream module
boundaries and exercise the browser and deferred exports before updating
the transformation for a new version.

Origin uses the Git policy library with server features disabled. A fresh builder
restoring the cooked layer compiles the three real libraries during the application
build. Edits to `packages/git-service/src/policy.rs` invalidate that build while
leaving dependency preparation cached. A warm local target can reuse unchanged
libraries. Keep new build scripts and any files they read in the dependency inputs.
Changes confined to the agent, Git or Origin README and top-level `tests/`
directories leave these stages cached.

## Playwright upgrade checks

[Playwright upgrades](../.github/workflows/playwright-upgrades.yml) runs daily
at 05:26 UTC. An independent job resolves the Dockerfile's exact `playwright`
and `@playwright/test` pins in a temporary lockfile with scripts disabled,
checks `playwright-core` and runs `npm audit`. Any known advisory or incomplete
audit fails the job. See the Actions summary for affected packages and severity.
This covers the npm dependency tree. Image and browser updates still need review.

The first scheduled run compares npm latest if it is newer than the pin.
Later runs check every newer stable release published since the last successful
scheduled discovery, including patches outside the latest release line.
Use **Run workflow** with an exact newer version to retry a failed comparison.
Leaving the version empty selects latest. No job changes the pin or publishes an image.

The benchmark runs the Shared Browser controller with synthetic data in an
offline, unprivileged container. Both versions use the same running Chromium
from the pinned Webdev image. Only reviewed versions get the private rewrites.
A stock result includes the cost of losing those optimizations. Each read
starts a fresh controller. Browser launch, page loading and the first origin
approval are outside the measurements. The Actions summary reports median
elapsed time, container CPU time and controller RSS for standby and reads of
3 and 535 controls. The JSON artifact is retained for 30 days.

To run the checks locally with Node and npm, plus Docker for the comparison,
choose a stable candidate newer than the pin.

```sh
node scripts/playwright-upgrades.mjs audit
node scripts/playwright-upgrades.mjs discover
CANDIDATE=1.66.1 node scripts/playwright-upgrades.mjs benchmark
```

## The shared compiled cache

Both cargo steps (`cook` and `build`) compile into one BuildKit cache mount:

```
id=instafy-runtime-agent-target-${BUILD_PROFILE}-${TARGETARCH}, sharing=locked
```

The mount does not depend on any layer. It keeps every compiled crate when the
cook layer is rebuilt or removed by BuildKit's cleanup. A changed path crate or
codex bump recompiles only the crates that changed. dev, release, amd64 and
arm64 each get their own mount. Every checkout that builds this Dockerfile on
the same Docker daemon shares the mount, and `sharing=locked` makes builds from
different worktrees take turns.

Cargo decides whether a path crate is fresh by comparing file mtimes, and
BuildKit's `COPY` keeps the checkout's mtimes. That is unsafe for a shared
target: an older-timestamped but different file would reuse stale code.
`cargo-source-stamps` (run around each cargo step) makes the check
content-based:

- `prepare` sets every path-crate source file to a fixed 2000-01-01 mtime. It
  then gives a new mtime to each file whose sha256 differs from the last
  successful build or from any failed build since. The new mtime is the current
  time, or one second past the newest fingerprint in `target/` if the clock
  stepped back.
- `commit` runs only after cargo succeeds. It records the manifest and sets the
  rebuilt files back to the fixed mtime. After a failed build the files keep
  counting as changed.
- Source file names with a backslash or newline are refused rather than
  guessed at.

Registry and git crates, the profile, features, `RUSTFLAGS`, the toolchain and
`env!` inputs are already part of cargo's own fingerprint.

Dev builds keep only line tables (`docker/runtime/cargo-config.toml`, the same
setting Codex uses), and dependencies keep no incremental state. A dev target is
about 7.4 GB and runtime-agent is about 730 MB. Debuggers still get file and
line numbers but no variable or type info. Release builds are unchanged.

### Release builds and CI

The multi-arch workflow shows its commit and `update_channel_tags` in the
run title. The automatic build uses `false` and publishes the commit-specific
indexes. An explicit `true` also requests updates to `latest` and `webdev`.
The title describes the request. Verify the sealed manifest for the result.

The service and runtime publishers retry a failed push of the same scanned
image up to three times, after 5, 10 and 15 seconds. They accept only Docker's
`unknown blob` response or a list containing only
`manifest blob unknown: blob unknown to registry` errors after recognized
layer progress. Mixed failures and unfamiliar output stop the push. Only a
successful attempt can supply the digest for the registry visibility check.

Exported layer caches (the registry cache in CI) never contain cache mounts.
Release builds therefore also copy the cooked target into the `builder-deps`
layer at `/src/cooked-target`. `builder` fills an empty mount from that copy
when the mount does not hold that cook. `CARGO_DEPS_LAYER=1` or `0` forces the
copy on or off; the default is on for `release` only. This path has not yet
been timed in CI. Expect 20–40 s for the copy on a fresh runner, and the release
target is stored twice while the cook runs, so watch runner disk space.

## Expected rebuild times

Measured on an Apple Silicon Mac, Docker VM with 24 GB, `runtime-webdev`, dev
profile, arm64.

| change | full image build | what cargo compiles |
|---|---|---|
| nothing | ~2 s | nothing |
| runtime-agent test or README | ~2 s | nothing |
| one runtime-agent `.rs` file, binary changes and ships | 40–42 s (cargo 11–13 s, layer export ~15 s) | runtime-agent |
| one runtime-agent `.rs` comment (binary identical) | 32–38 s | runtime-agent |
| runtime-contracts or another path crate | ~48 s | that crate, its dependants, runtime-agent |
| cook re-runs with the compiled cache kept (Dockerfile or cargo config edit) | 47 s – 2.5 min | the stub crates, v8 and runtime-agent |
| cold: empty compiled cache | ~6 min | ~970 crates |
| old Dockerfile (before this layout) | 17 min on a 24 GB VM, 31–58 min on 8 GB | ~1,036 crates |

The fast numbers assume BuildKit still has the earlier layers. Docker Desktop's
build cache cleanup (`builder.gc.defaultKeepStorage` in `~/.docker/daemon.json`,
20 GB by default) removes the least recently used records once the cache is
over the cap. The compiled cache mount alone is about 7.4 GB, so a few builds
from other worktrees or projects can push out the runtime stages' apt, Chromium
and npm layers, and even the mount itself.

- Losing builder layers costs about 3 min. The cook re-runs, but the mount
  still holds every crate.
- Losing the runtime stages' layers costs as long as apt, npm and Playwright
  take to download again.
- Losing the mount costs one cold build of about 6 min.

To keep builds fast, raise the cap (for example to 60–100 GB, disk space
permitting) in Docker Desktop, under Settings, Docker Engine, then restart
Docker.

## Browser host cost

Both runtime images carry the on-demand browser host (see
[Shared Browser](Shared-Browser.md#on-demand-browser-host)). No browser process
runs until something starts the host, so on an idle machine its cost should be
image bytes and a few milliseconds at boot. The manual **Runtime browser cost**
workflow (`.github/workflows/runtime-browser-cost.yml`) measures that on a
hosted runner, with no secrets, between an image without the stack and one with
it. Pass two public image references, for example the amd64 architecture tags
`ghcr.io/instafy-dev/instafy-runtime-agent:<commit>-linux-amd64` of a release
before and after the browser host. Locally:

```bash
scripts/runtime-browser-cost.sh <before-image> <after-image>
```

It records image size and a cold pull, boot time to the entrypoint's final
`exec` line (median of 5) and memory after 60 s idle for both images, then, for
the after image: 20 host starts on one persisted profile (start to CDP ready),
memory at about:blank and after a 5,000-row table and an animated canvas page,
container CPU during 60 s of CDP screencast, and `/tmp` growth. The gates are
an image increase of at most 400 MB, a boot increase of at most 0.5 s, an idle
memory increase of at most 16 MiB and a start p95 of at most 15 s. CPU is
reported, not gated. The run fails when a gate fails, and its artifact holds
this page with the section below replaced by the new numbers.

<!-- runtime-browser-cost:start -->
Not measured yet: the first images with the browser host have not been
published.
<!-- runtime-browser-cost:end -->

## Forcing a clean build

- **Re-run the Docker layers but keep the compiled crates:**
  `docker buildx build --no-cache ...`. `--no-cache` does not clear cache
  mounts, so cargo still finds nothing to recompile beyond what changed.
- **Recompile everything:** remove the compiled cache mount for that profile
  and architecture, then build. List it with
  `docker buildx du --verbose | grep -B4 'instafy-runtime-agent-target-dev-arm64'`,
  where the `ID:` line is the record. Remove it with
  `docker buildx prune --filter id=<ID>`. Do not use a plain
  `docker builder prune`: it also drops every other project's cache.
- **Release builds in CI** get a fresh BuildKit instance for each job, so their
  mount starts empty and is filled from the `builder-deps` layer. Dropping the
  registry cache for that run makes it cook from scratch.
