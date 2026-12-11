import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureRatholeBinary } from "../dist/rathole.js";
import { resolveTunnelServerAddress } from "../dist/tunnel.js";

describe("resolveTunnelServerAddress", () => {
  it("keeps a public ingress unchanged, in or out of a container", () => {
    expect(resolveTunnelServerAddress("ingress.instafy.dev:37000", {}, true)).toBe("ingress.instafy.dev:37000");
    expect(resolveTunnelServerAddress("203.0.113.7:37000", {}, false)).toBe("203.0.113.7:37000");
  });

  it("keeps a loopback ingress on the host itself", () => {
    expect(resolveTunnelServerAddress("127.0.0.1:37000", {}, false)).toBe("127.0.0.1:37000");
  });

  it("dials the Docker host for a loopback ingress inside a container", () => {
    // A local broker advertises 127.0.0.1:37000; from a runtime container that is the container itself.
    expect(resolveTunnelServerAddress("127.0.0.1:37000", {}, true)).toBe("host.docker.internal:37000");
    expect(resolveTunnelServerAddress("localhost:37000", {}, true)).toBe("host.docker.internal:37000");
    expect(resolveTunnelServerAddress("[::1]:37000", {}, true)).toBe("host.docker.internal:37000");
  });

  it("lets INSTAFY_TUNNEL_SERVER_HOST override the host and keeps the port", () => {
    const env = { INSTAFY_TUNNEL_SERVER_HOST: "192.168.0.10" };
    expect(resolveTunnelServerAddress("127.0.0.1:37000", env, true)).toBe("192.168.0.10:37000");
    expect(resolveTunnelServerAddress("ingress.instafy.dev:37000", env, false)).toBe("192.168.0.10:37000");
  });

  it("leaves an address it cannot parse alone", () => {
    expect(resolveTunnelServerAddress("not-an-address", {}, true)).toBe("not-an-address");
  });
});

// Where the CLI gets the tunnel client when none is installed: the version the tunnel broker stack
// and Desktop run, from the project's own releases. Nothing is downloaded here: the fetch answers
// 404, and the download fails after its address was asked for. These are in this file because CI
// runs the CLI's test files by name (scripts/check-javascript-ci.test.mjs), and this one is named.
const PINNED = /^https:\/\/github\.com\/rathole-org\/rathole\/releases\/download\/v0\.5\.0\/rathole-[\w.-]+\.zip$/;

const caches: string[] = [];
afterEach(() => {
  for (const dir of caches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.RATHOLE_VERSION;
});

async function addressAskedFor(version?: string, install = ensureRatholeBinary): Promise<string[]> {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-rathole-cache-"));
  caches.push(cacheDir);
  const asked: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    asked.push(String(input));
    return new Response("not here", { status: 404 });
  };
  await expect(
    install({ cacheDir, fetchImpl, ...(version === undefined ? {} : { version }) }),
  ).rejects.toThrow("failed to download rathole (404)");
  return asked;
}

describe("the tunnel client's download", () => {
  it("asks the project's own releases for the version the tunnel broker runs", async () => {
    const asked = await addressAskedFor();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(PINNED);
  });

  it("takes a version that is set but empty for no choice, not for the latest release", async () => {
    expect((await addressAskedFor("  "))[0]).toMatch(PINNED);

    // RATHOLE_VERSION is read when the module loads.
    process.env.RATHOLE_VERSION = "";
    vi.resetModules();
    const fresh = await import("../dist/rathole.js");
    expect((await addressAskedFor(undefined, fresh.ensureRatholeBinary))[0]).toMatch(PINNED);
  });

  it("asks for another version when one is named", async () => {
    const [latest] = await addressAskedFor("latest");
    expect(latest).toMatch(/^https:\/\/github\.com\/rathole-org\/rathole\/releases\/latest\/download\/rathole-/);
    const [older] = await addressAskedFor("0.4.8");
    expect(older).toMatch(/^https:\/\/github\.com\/rathole-org\/rathole\/releases\/download\/v0\.4\.8\/rathole-/);
  });
});
