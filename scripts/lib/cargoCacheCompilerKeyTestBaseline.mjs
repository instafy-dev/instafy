import assert from "node:assert/strict";

// Test-only inverse of the change that put the compiler into the cargo cache
// keys of Build's eleven Rust children; not runtime authority. Those keys named
// the lockfiles alone while every job installed the newest stable Rust: after a
// release Cargo rebuilt in full what the cached target directory held, the key
// still matched exactly, and main never saved a fresh entry. Each child's
// "Set up stable Rust" step now writes a fingerprint of `rustc -vV` as a step
// output, and both cache steps of the job end their key with it.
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
const previousSetup = [
  "      - name: Set up stable Rust\n",
  "        run: |\n",
  "          rustup toolchain install stable --profile minimal\n",
  "          rustup default stable\n",
].join("");
const setup = [
  "      - name: Set up stable Rust\n",
  "        id: rustc\n",
  "        run: |\n",
  "          rustup toolchain install stable --profile minimal\n",
  "          rustup default stable\n",
  "          rustc_version=\"$(rustc -vV)\"\n",
  "          fingerprint=\"$(sha256sum <<<\"$rustc_version\" | cut -c1-16)\"\n",
  "          [[ \"$fingerprint\" =~ ^[0-9a-f]{16}$ ]] || exit 1\n",
  "          echo \"fingerprint=$fingerprint\" >> \"$GITHUB_OUTPUT\"\n",
].join("");
const previousKeyEnd = "-${{ hashFiles('packages/*/Cargo.lock') }}\n";
const keyEnd = "-${{ hashFiles('packages/*/Cargo.lock') }}-${{ steps.rustc.outputs.fingerprint }}\n";

function replaceExactly(source, from, to, count, label) {
  assert.equal(source.split(from).length - 1, count, `${label} must occur exactly ${count} time(s)`);
  return source.replaceAll(from, () => to);
}

export function withoutCargoCacheCompilerKey(file, source) {
  if (file !== "build.yml") return source;
  source = replaceExactly(source, comment, "", 1, "cargo cache key comment");
  source = replaceExactly(source, setup, previousSetup, 11, "Rust setup step with the compiler fingerprint");
  source = replaceExactly(source, keyEnd, previousKeyEnd, 22, "Rust cargo cache key with the compiler fingerprint");
  for (const remaining of ["id: rustc", "steps.rustc", "rustc_version", "fingerprint="]) {
    assert.ok(!source.includes(remaining), `${file}: unreviewed ${remaining}`);
  }
  return source;
}
