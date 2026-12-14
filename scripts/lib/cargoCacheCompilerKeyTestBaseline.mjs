import assert from "node:assert/strict";

// Test-only inverse for Build, Shared Browser and Controller DB. When stable Rust
// changed, the old key still matched and main never saved the rebuilt target.
// The setup step now writes a fingerprint of `rustc -vV` as a step output,
// and both cache steps of the job end their key with it.
// check-rust-ci binds those lines directly. Whole-workflow baselines reviewed
// before the change are still checked through this inverse: every rewritten
// text must occur exactly the expected number of times, so any other edit to
// these lines fails here instead of passing quietly.
const comment = [
  "  # Every Rust child's cargo cache key ends with a fingerprint of the compiler\n",
  "  # its \"Set up stable Rust\" step installed. rustup installs the newest stable,\n",
  "  # and Cargo rebuilds in full a target directory another rustc built. Keyed by\n",
  "  # the lockfiles alone, the stale entry still matched exactly, so main never\n",
  "  # saved a fresh one.\n",
  "  #\n",
].join("");
const previousSetup = title => [
  `      - name: ${title}\n`,
  "        run: |\n",
  "          rustup toolchain install stable --profile minimal\n",
  "          rustup default stable\n",
].join("");
const setup = title => [
  `      - name: ${title}\n`,
  "        id: rustc\n",
  "        run: |\n",
  "          rustup toolchain install stable --profile minimal\n",
  "          rustup default stable\n",
  "          rustc_version=\"$(rustc -vV)\"\n",
  "          fingerprint=\"$(sha256sum <<<\"$rustc_version\" | cut -c1-16)\"\n",
  "          [[ \"$fingerprint\" =~ ^[0-9a-f]{16}$ ]] || exit 1\n",
  "          echo \"fingerprint=$fingerprint\" >> \"$GITHUB_OUTPUT\"\n",
].join("");

function replaceExactly(source, from, to, count, label) {
  assert.equal(source.split(from).length - 1, count, `${label} must occur exactly ${count} time(s)`);
  return source.replaceAll(from, () => to);
}

export function withoutCargoCacheCompilerKey(file, source) {
  const count = { "build.yml": 11, "browser-e2e.yml": 2, "controller-db-tests.yml": 1 }[file];
  if (!count) return source;
  if (file === "build.yml") source = replaceExactly(source, comment, "", 1, "cargo cache key comment");
  const title = file === "browser-e2e.yml" ? "Set up Rust" : "Set up stable Rust";
  const lock = file === "controller-db-tests.yml" ? "packages/runtime-controller/Cargo.lock" : "packages/*/Cargo.lock";
  const key = `-\${{ hashFiles('${lock}') }}`;
  source = replaceExactly(source, setup(title), previousSetup(title), count, "Rust setup step with the compiler fingerprint");
  source = replaceExactly(source, key + "-${{ steps.rustc.outputs.fingerprint }}\n", key + "\n",
    2 * count, "Rust cargo cache key with the compiler fingerprint");
  for (const remaining of ["id: rustc", "steps.rustc", "rustc_version", "fingerprint="]) {
    assert.ok(!source.includes(remaining), `${file}: unreviewed ${remaining}`);
  }
  return source;
}
