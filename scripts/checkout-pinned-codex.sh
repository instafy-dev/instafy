#!/usr/bin/env bash
# CI only. cargo fmt --all can silently omit missing path dependencies.
set -euo pipefail

entry=$(git ls-tree HEAD -- codex)
gitlink=$'^160000 commit ([0-9a-f]{40})\tcodex$'
if [[ ! $entry =~ $gitlink ]]; then
  echo "Expected a Codex gitlink in the checked-out commit" >&2
  exit 1
fi
pin=${BASH_REMATCH[1]}

# Leave an existing checkout or symlink alone. A fresh clone can have an
# empty directory at the gitlink even without submodule initialization.
if [[ -e codex || -L codex ]]; then rmdir codex; fi
# Keep partial Git repositories out of the public source inventory.
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/rustfmt-codex.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT

# Fetch the one public commit directly. Never use a PR's .gitmodules URL,
# default branch, credential helper or URL rewrite.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
for attempt in 1 2; do
  # A killed git fetch may leave shallow.lock or an incomplete pack.
  repo="$scratch/$attempt"
  git init -q "$repo"
  if timeout --kill-after=5s 60s git -C "$repo" fetch --no-tags --no-recurse-submodules --depth=1 \
      https://github.com/instafy-dev/codex "$pin"; then
    break
  else
    status=$?
  fi
  if [[ $attempt == 2 ]]; then exit "$status"; fi
  echo "Codex fetch failed ($status), retrying once" >&2
  sleep 2
done

# Checkout and validation failures are final. Only expose a complete tree.
if [[ $(git -C "$repo" rev-parse FETCH_HEAD) != "$pin" ]]; then
  echo "Codex fetch did not return the pinned commit $pin" >&2
  exit 1
fi
git -C "$repo" checkout -q --detach "$pin"
if [[ $(git -C "$repo" rev-parse HEAD) != "$pin" || ! -s "$repo/codex-rs/core/Cargo.toml" ]]; then
  echo "Incomplete Codex checkout at $pin" >&2
  exit 1
fi
mv "$repo" codex
