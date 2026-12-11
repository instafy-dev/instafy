// The port rules and the loopback probe every `instafy preview` command shares.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { PREVIEW_EXIT_PORT_NOT_ALLOWED, PreviewCommandError, noAnswerMessage, parsePreviewPort, probeLocalSite, reservedPreviewPorts } from "../src/local-site.js";
import { previewOpen } from "../src/preview.js";
import { ipv6LoopbackAvailable, listenAvoiding, listenOnAnyPort, listenOnIpv6LoopbackOnly, unusedLoopbackPort } from "./loopback-servers.mjs";

const closers: Array<() => void> = [];
afterAll(() => {
  for (const close of closers) close();
});

async function listen(server: http.Server | net.Server, host: string): Promise<number> {
  // Never on a port `preview open` refuses (exit 3), which the operating system can pick.
  const port = await listenAvoiding(server, reservedPreviewPorts(), { host });
  closers.push(() => server.close());
  return port;
}

const hasIpv6 = await ipv6LoopbackAvailable();

function exitCodeOf(fn: () => unknown): number | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof PreviewCommandError ? error.exitCode : -1;
  }
}

describe("reserved preview ports", () => {
  it("refuses Instafy's default ports with no settings", () => {
    const denied = reservedPreviewPorts({});
    for (const port of [5900, 8789, 9222, 9223, 9225, 9226, 43127, 54332]) expect(denied.has(port), String(port)).toBe(true);
    expect(denied.has(4173)).toBe(false);
  });

  it("also refuses the port each Instafy setting moves a service to, and keeps the default refused", () => {
    const env = {
      INSTAFY_VNC_PORT: "5901",
      INSTAFY_PLAYWRIGHT_CDP_PORT: "9333",
      INSTAFY_PLAYWRIGHT_CDP_URL: "http://127.0.0.1:9334",
      INSTAFY_BROWSER_EGRESS_PROXY_BIND: "127.0.0.1:9336",
      ORIGIN_BIND_PORT: "54400",
      PROXY_BASE_URL: "http://host.docker.internal:18789",
      INSTAFY_PROVIDER_HOST_URL: "http://127.0.0.1:18790/",
      INSTAFY_PERSONAL_BROWSER_CONTROL_URL: "http://[::1]:43200",
    };
    const denied = reservedPreviewPorts(env);
    for (const port of [5901, 9333, 9334, 9336, 54400, 18789, 18790, 43200, 5900, 9223, 54332]) expect(denied.has(port), String(port)).toBe(true);
    for (const [name, value] of Object.entries(env)) {
      const port = Number(value.match(/(\d+)\/?$/)![1]);
      expect(exitCodeOf(() => parsePreviewPort(port, { [name]: value })), name).toBe(PREVIEW_EXIT_PORT_NOT_ALLOWED);
      expect(exitCodeOf(() => parsePreviewPort(port, {})), name).toBeNull();
    }
  });

  it("ignores an empty or unreadable Instafy setting (its default stays refused)", () => {
    const denied = reservedPreviewPorts({ INSTAFY_VNC_PORT: "", ORIGIN_BIND_PORT: "soon", PROXY_BASE_URL: "not a url" });
    expect(denied.has(5900)).toBe(true);
    expect(denied.has(54332)).toBe(true);
  });

  it("INSTAFY_PREVIEW_DENY_PORTS adds ports, and a malformed entry refuses every port", () => {
    expect(exitCodeOf(() => parsePreviewPort("4321", { INSTAFY_PREVIEW_DENY_PORTS: "4000, 4321" }))).toBe(PREVIEW_EXIT_PORT_NOT_ALLOWED);
    expect(exitCodeOf(() => parsePreviewPort("4322", { INSTAFY_PREVIEW_DENY_PORTS: "4000, 4321" }))).toBeNull();
    expect(exitCodeOf(() => parsePreviewPort("4173", { INSTAFY_PREVIEW_DENY_PORTS: "4000,43O0" }))).toBe(PREVIEW_EXIT_PORT_NOT_ALLOWED);
    // the old, unprefixed name means nothing
    expect(exitCodeOf(() => parsePreviewPort("4321", { PREVIEW_DENY_PORTS: "4321" }))).toBeNull();
  });

  it("refuses ports outside 1024-65535 and non-numbers", () => {
    for (const raw of ["80", "70000", "abc", "", "3000.5"]) expect(exitCodeOf(() => parsePreviewPort(raw, {})), raw).toBe(PREVIEW_EXIT_PORT_NOT_ALLOWED);
    expect(parsePreviewPort("4173", {})).toBe(4173);
  });
});

// The operating system can pick a port the CLI keeps for Instafy (43127 and 54332 are inside Linux's ephemeral range,
// 32768-60999), and a test's site there was refused with exit 3. These tests decide the picks, so they need no luck.
describe("test servers stay off the ports a preview refuses", () => {
  /** Picks each of `ports` in turn, then whatever the operating system gives; the server really listens every time. */
  function picksFirst(ports: number[]) {
    const picked: number[] = [];
    const bind = async (server: net.Server, host: string) => {
      const given = await listenOnAnyPort(server, host);
      const port = picked.length < ports.length ? ports[picked.length]! : given;
      picked.push(port);
      return port;
    };
    return { bind, picked };
  }

  it("picks again when the first port is reserved, and the site it starts can be previewed", async () => {
    const server = http.createServer((_req, res) => res.end("site"));
    closers.push(() => server.close());
    const { bind, picked } = picksFirst([43127]);
    const port = await listenAvoiding(server, reservedPreviewPorts({}), { bind });
    expect(picked[0]).toBe(43127);
    expect(picked).toHaveLength(2);
    expect(port).toBe(picked[1]);
    expect((server.address() as net.AddressInfo).port).toBe(port);
    expect(parsePreviewPort(port, {})).toBe(port);
    expect(await probeLocalSite(port, "/")).toMatchObject({ listening: true, status: 200, host: "127.0.0.1" });
  });

  it("keeps picking past every reserved port, on the host it is given", async () => {
    const reserved = [...reservedPreviewPorts({})];
    const server = net.createServer();
    closers.push(() => server.close());
    const { bind, picked } = picksFirst(reserved);
    const port = await listenAvoiding(server, reserved, { host: "127.0.0.1", bind });
    expect(picked.slice(0, reserved.length)).toEqual(reserved);
    expect(reserved).not.toContain(port);
    expect(server.address()).toMatchObject({ address: "127.0.0.1", port });
  });

  it("gives up with the server closed when every pick is reserved, and needs the ports to avoid", async () => {
    const server = net.createServer();
    const { bind, picked } = picksFirst(Array(50).fill(54332));
    await expect(listenAvoiding(server, reservedPreviewPorts({}), { bind })).rejects.toThrow(/Every port the operating system picked was one to avoid, after 20 tries \(54332, /);
    expect(picked).toHaveLength(20);
    expect(server.listening).toBe(false);
    await expect(listenAvoiding(server, undefined as unknown as number[])).rejects.toThrow(TypeError);
    expect(server.listening).toBe(false);
  });
});

describe("probeLocalSite", () => {
  it("nothing on either loopback address: no host, and both addresses named", async () => {
    const port = await unusedLoopbackPort();
    const probe = await probeLocalSite(port, "/");
    expect(probe).toMatchObject({ listening: false, status: null, host: null });
    expect(probe.reason).toMatch(/127\.0\.0\.1: ECONNREFUSED/);
    if (hasIpv6) expect(probe.reason).toMatch(/\[::1\]: ECONNREFUSED/);
    expect(probe.timedOut).toBeFalsy();
    expect(noAnswerMessage(port, probe, `port ${port}`, "retry")).toMatch(/^Nothing is answering on port \d+ \(.*\)\. Start the site first, then retry\.$/);
  });

  it("a 500 is an answer: a host and status, but not `listening` (which means below 500)", async () => {
    const port = await listen(
      http.createServer((_req, res) => {
        res.writeHead(500);
        res.end();
      }),
      "127.0.0.1",
    );
    expect(await probeLocalSite(port, "/")).toMatchObject({ listening: false, status: 500, host: "127.0.0.1" });
  });

  it("a server that accepts and never answers times out, and IPv6 is not tried after it", async () => {
    const port = await listen(
      net.createServer((socket) => closers.push(() => socket.destroy())),
      "127.0.0.1",
    );
    const probe = await probeLocalSite(port, "/", 300);
    expect(probe).toMatchObject({ listening: false, status: null, host: null });
    expect(probe.reason).toBe("127.0.0.1: no answer within 0.3 s");
    expect(probe.timedOut).toBe(true);
    expect(noAnswerMessage(port, probe, `port ${port}`, "retry")).toMatch(/accepted the connection .* still be starting or compiling: do not start a second server/);
  });

  it.skipIf(!hasIpv6)("a server on [::1] only is found there", async () => {
    // On a port where nothing answers on 127.0.0.1, which the probe tries first.
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    const port = await listenOnIpv6LoopbackOnly(server);
    closers.push(() => server.close());
    expect(await probeLocalSite(port, "/")).toMatchObject({ listening: true, status: 200, host: "[::1]" });
  });
});

// A card's command run in a folder with no page (a space's top-level folder) posted a card whose page answered 404,
// and the server it started kept serving that folder under a card nobody used. `open` reads the probe's answer too:
// a page that is not there gets no card, and the server is never asked for a preview.
describe("a page that answers 404", () => {
  it("gets no card: open says so before it asks the server for anything", async () => {
    const requests: string[] = [];
    const controllerPort = await listen(
      http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        res.writeHead(500);
        res.end();
      }),
      "127.0.0.1",
    );
    const sitePort = await listen(
      http.createServer((_req, res) => {
        res.writeHead(404);
        res.end("Not found");
      }),
      "127.0.0.1",
    );
    // the CLI's record of its previews lives under HOME: a home of the test's own
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-home-"));
    const saved = process.env.HOME;
    process.env.HOME = home;
    let failure: unknown = null;
    try {
      await previewOpen({
        project: randomUUID(),
        controllerUrl: `http://127.0.0.1:${controllerPort}`,
        controllerToken: "test-token",
        port: sitePort,
        title: "A page",
        thumbnail: false,
      });
    } catch (error) {
      failure = error;
    } finally {
      process.env.HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
    expect(failure).toBeInstanceOf(PreviewCommandError);
    expect((failure as PreviewCommandError).exitCode).toBe(2);
    expect((failure as Error).message).toBe(
      `The page at http://127.0.0.1:${sitePort}/ answered HTTP 404: there is no page there, so no card was posted. ` +
        "Run the command inside the site's own folder (the one with its page), or pass --path with a page the site has.",
    );
    expect(requests).toEqual([]);
  });
});
