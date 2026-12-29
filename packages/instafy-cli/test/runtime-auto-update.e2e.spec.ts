import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { listenOnAnyPort } from "./loopback-servers.mjs";

const original = "a".repeat(64);
const replacement = "b".repeat(64);
const tag = "registry.invalid/tests/runtime-agent:stable";
const newImage = "sha256:" + "2".repeat(64);

// Each existing container has a marker file. The supervisor's wait ends as
// soon as another invocation stops the container, as it would with Docker.
const fakeDocker = `#!/bin/sh
set -eu
cd "$HOME"
for last do :; done
case "$1" in
  version) exit 0 ;;
  run)
    case "$*" in *test-owner*|*header.*) exit 1 ;; esac
    if [ "$last" = "${tag}" ]; then id=${original}; else id=${replacement}; fi
    case "$RUNTIME_ACCESS_TOKEN" in *."$id") ;; *) exit 1 ;; esac
    test "$ORIGIN_ACCESS_TOKEN" = "$RUNTIME_ACCESS_TOKEN"
    echo "run $last" >> events
    : > "$id"
    echo "$id" ;;
  container) echo "sha256:${"1".repeat(64)}" ;;
  pull) echo "pull $last" >> events ;;
  image) echo "${newImage}" ;;
  wait)
    while [ -f "$last" ]; do /bin/sleep 0.05; done
    echo 0 ;;
  inspect) if [ -f "$last" ]; then echo true; else echo false; fi ;;
  stop|rm)
    case "$last" in ${original}|${replacement}) ;; *) exit 1 ;; esac
    echo "$1 $last" >> events
    if [ "$1" = stop ] && [ -f slow ] && [ "$last" = "${original}" ]; then
      # Model the CLI timeout while the agent is still finishing shutdown.
      kill -TERM $$
    fi
    /bin/rm -f -- "$last" ;;
  *) exit 1 ;;
esac
`;

it.skipIf(process.platform === "win32").each(["normal", "late exit", "stop before late exit"])(
  "updates a detached Docker runtime after an idle drain (%s)", async (mode) => {
  const projectId = randomUUID();
  const runtimeId = randomUUID();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-runtime-update-cli-"));
  const events = path.join(home, "events");
  const record = path.join(home, ".instafy", "cli-runtime-state.json");
  const entry = fileURLToPath(new URL("../bin/instafy.js", import.meta.url));
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [entry, "runtime", ...args], {
      cwd: home,
      // Only our stand-in can be found, even on a host with Docker installed.
      env: { HOME: home, PATH: home, INSTAFY_RUNTIME_AGENT_IMAGE: tag },
      timeout: 15_000,
    });
    return stdout;
  };
  const controller = http.createServer(async (req, res) => {
    const base = `/projects/${projectId}/runtime`;
    if (req.method !== "POST" || req.headers.authorization !== "Bearer test-owner") {
      res.writeHead(401).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    if (req.url === base + "/token") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const requested = JSON.parse(raw).runtimeId ?? "new";
      fs.appendFileSync(events, `mint ${requested}\n`);
      const claims = Buffer.from(JSON.stringify({ runtime_id: runtimeId })).toString("base64url");
      const signature = requested === "new" ? original : replacement;
      res.end(JSON.stringify({ runtimeId, token: `header.${claims}.${signature}` }));
    } else if (req.url === `${base}/${runtimeId}/drain-if-idle`) {
      fs.appendFileSync(events, "drain\n");
      res.end(JSON.stringify({
        ok: true, contractVersion: 1, runtimeId, status: "draining",
        activeJobCount: 0, drainExpiresAt: new Date(Date.now() + 90_000).toISOString(),
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    fs.writeFileSync(path.join(home, "docker"), fakeDocker, { mode: 0o700 });
    if (mode !== "normal") fs.writeFileSync(path.join(home, "slow"), "");
    const port = await listenOnAnyPort(controller, "127.0.0.1");
    expect(JSON.parse(await cli("auto-update", "status", "--json")).enabled).toBe(false);
    await cli("auto-update", "on");
    expect(JSON.parse(await cli("auto-update", "status", "--json")).enabled).toBe(true);
    await cli("start", "--runtime-mode", "docker", "--detach", "--space", projectId,
      "--server-url", `http://127.0.0.1:${port}`, "--access-token", "test-owner");

    if (mode !== "normal") {
      await vi.waitFor(() => {
        expect(fs.readFileSync(events, "utf8")).toContain(`stop ${original}`);
      }, { timeout: 15_000 });
      const stop = mode === "stop before late exit" ? cli("stop", "--json") : null;
      if (stop) {
        const { supervisorId } = JSON.parse(fs.readFileSync(record, "utf8"));
        await vi.waitFor(() => {
          expect(fs.existsSync(path.join(home, ".instafy", `stop-runtime-${supervisorId}`))).toBe(true);
        }, { timeout: 5_000 });
      }
      expect(fs.readFileSync(events, "utf8")).not.toContain(`mint ${runtimeId}`);
      fs.unlinkSync(path.join(home, original)); // docker wait finally confirms a clean exit
      if (stop) {
        expect(JSON.parse(await stop)).toMatchObject({ stopped: true, containerId: original });
        expect(fs.readFileSync(events, "utf8")).not.toContain(`mint ${runtimeId}`);
        expect(fs.existsSync(record)).toBe(false);
        return;
      }
    }

    await vi.waitFor(() => {
      expect(JSON.parse(fs.readFileSync(record, "utf8")).containerId).toBe(replacement);
    }, { timeout: 15_000 });
    expect(fs.readFileSync(events, "utf8").trim().split("\n")).toEqual([
      "mint new", `run ${tag}`, `pull ${tag}`, "drain", `stop ${original}`,
      `rm ${original}`, `mint ${runtimeId}`, `run ${newImage}`,
    ]);
    expect(fs.readFileSync(record, "utf8")).not.toMatch(/test-owner|header\./);
    expect(JSON.parse(await cli("status", "--json"))).toMatchObject({
      running: true, automaticUpdates: true, detached: true, projectId, runtimeId, containerId: replacement,
    });
    await cli("auto-update", "off");
    expect(JSON.parse(await cli("auto-update", "status", "--json")).enabled).toBe(false);
    expect(JSON.parse(await cli("status", "--json"))).toMatchObject({
      running: true, automaticUpdates: false, containerId: replacement,
    });
    expect(JSON.parse(await cli("stop", "--json"))).toMatchObject({ stopped: true, containerId: replacement });
    expect(JSON.parse(await cli("status", "--json")).running).toBe(false);
    expect(fs.existsSync(path.join(home, replacement))).toBe(false);
  } finally {
    fs.rmSync(path.join(home, "slow"), { force: true });
    fs.rmSync(path.join(home, original), { force: true });
    if (fs.existsSync(record)) await cli("stop", "--json").catch(() => undefined);
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
