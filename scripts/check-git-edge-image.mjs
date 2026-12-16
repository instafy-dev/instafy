import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

function docker(args) {
  const result = spawnSync("docker", args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000, maxBuffer: 64 * 1024,
  });
  if (result.status !== 0 || result.error) throw new Error("Docker check failed.");
  return result;
}

// The release image includes bash. Only contact the disposable container's
// own loopback interface. A health probe must leave the quiet timer alone.
const probe = String.raw`
set -eu
fetch() {
  exec 3<>/dev/tcp/127.0.0.1/8080 || return 1
  printf 'GET %s HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' "$1" >&3 || return 1
  cat <&3
}
for attempt in {1..50}; do
  if response=$(fetch "$1" 2>/dev/null); then
    [[ "$response" == "HTTP/1.1 $2 "* ]] || exit 1
    [[ "$2" != 200 || "$response" == *$'\r\n\r\nok' ]] || exit 1
    exit 0
  fi
  sleep 0.1
done
exit 1
`;

// Only the full ID returned by this invocation of create can be stopped or
// removed. Never accept a container identifier from the caller.
export async function checkGitEdgeImage(image, commit, run = docker, pause = sleep, now = () => performance.now()) {
  let stage = "image";
  let container;
  function check(condition) {
    if (!condition) throw new Error();
  }
  try {
    check(typeof image === "string" && /^[a-z0-9][a-zA-Z0-9._:/@-]{0,255}$/u.test(image));
    // Docker can omit empty Cmd and Volumes keys entirely.
    const format = "{{.Id}} {{.Os}} {{.Architecture}} {{json .Config.Entrypoint}} " +
      '{{if or (index .Config "Cmd") (index .Config "Volumes")}}extra{{else}}plain{{end}}';
    const inspect = run(["image", "inspect", "--format", format, image]).stdout.trim();
    const [id, os, arch, entrypoint, mode, ...extra] = inspect.split(" ");
    check(/^sha256:[a-f0-9]{64}$/u.test(id) && os === "linux" && !extra.length &&
      entrypoint === '["/usr/local/bin/git-edge"]' && mode === "plain");
    if (commit !== undefined) {
      check(/^[0-9a-f]{40}$/u.test(commit) && arch === "amd64" &&
        image === "ghcr.io/instafy-dev/instafy-git-edge:" + commit);
      const revision = '{{index .Config.Labels "org.opencontainers.image.revision"}}';
      check(run(["image", "inspect", "--format", revision, id]).stdout.trim() === commit);
    }
    stage = "create";
    const created = run(["create", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--user=65534:65534", "--pids-limit=64", "--log-driver=local",
      "-e", "RUST_LOG=off", "-e", "TOKIO_WORKER_THREADS=2", "-e", "GIT_EDGE_BIND_HOST=127.0.0.1",
      "-e", "GIT_EDGE_BIND_PORT=8080", "-e", "GIT_SHARDS=http://127.0.0.1:9/",
      "-e", "GIT_JWKS_URL=http://127.0.0.1:9/jwks", id]).stdout.trim();
    check(/^[a-f0-9]{64}$/u.test(created));
    container = created;
    stage = "start";
    run(["start", container]);
    const request = (path, status) => run(["exec", container, "/bin/bash", "-c", probe, "probe", path, status]);
    stage = "health";
    request("/healthz", "200");
    await pause(2100);
    stage = "activity";
    const before = now();
    request("/invalid", "404");
    await pause(1200);
    request("/healthz", "200");
    stage = "stop";
    run(["stop", "--signal", "SIGUSR1", "--timeout", "7", container]);
    const elapsed = now() - before;
    const state = "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}} {{.RestartCount}} {{.Image}}";
    check(run(["inspect", "--type", "container", "--format", state, container]).stdout.trim() === "exited 0 false 0 " + id);
    stage = "acknowledgement";
    const { stdout, stderr } = run(["logs", container]);
    const match = /^git-edge maintenance quiet-seconds=([1-9][0-9]*)\ngit-edge maintenance drain complete\n$/u.exec(stderr);
    check(stdout === "" && match && Number(match[1]) <= Math.floor(elapsed / 1000));
    return id;
  } catch {
    throw new Error("Git edge image check failed at " + stage + ".");
  } finally {
    if (container) {
      try {
        run(["rm", "--force", container]);
      } catch {
        throw new Error("Git edge image check failed at cleanup.");
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (![3, 4].includes(process.argv.length)) {
    console.error("Usage: node scripts/check-git-edge-image.mjs IMAGE [RELEASE_COMMIT]");
    process.exitCode = 1;
  } else {
    try {
      console.log(await checkGitEdgeImage(process.argv[2], process.argv[3]));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
