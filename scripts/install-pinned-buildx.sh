#!/usr/bin/env bash
# The setup action resolves even an exact version through a mutable catalog.
# Give it a verified plugin in an empty, job-local config before registry login.
set -euo pipefail

version=v0.35.0
case "${RUNNER_OS}:${RUNNER_ARCH}" in
  Linux:X64)
    arch=amd64
    digest=d41ece72044243b4f58b343441ae37446d9c29a7d6b5e11c61847bbcf8f7dfda
    ;;
  Linux:ARM64)
    arch=arm64
    digest=c4248d6cbc4a619a7e0b4609c11e509ad4ac0b475e1c64817c0ac20c5d90c766
    ;;
  *) echo "Unsupported Buildx runner" >&2; exit 1 ;;
esac

config="$(mktemp -d "$RUNNER_TEMP/buildx.XXXXXXXX")"
mkdir "$config/cli-plugins"
plugin="$config/cli-plugins/docker-buildx"
curl -q --proto '=https' --tlsv1.2 --fail --location --silent --show-error \
  --retry 3 --retry-max-time 90 --max-time 60 \
  "https://github.com/docker/buildx/releases/download/$version/buildx-$version.linux-$arch" \
  --output "$plugin"
if [[ "$(sha256sum < "$plugin" | cut -d' ' -f1)" != "$digest" ]]; then
  echo "Buildx checksum mismatch" >&2
  exit 1
fi
chmod 0755 "$plugin"

# Match setup-buildx-action's availability probe, then verify Docker selected
# the requested release before handing this config to the rest of the job.
export DOCKER_CONFIG="$config"
docker buildx >/dev/null
test "$(docker buildx version)" = "github.com/docker/buildx $version a319e5b15052cf6557ceb666eb8ff6e32380b782"
printf 'DOCKER_CONFIG=%s\n' "$config" >> "$GITHUB_ENV"
