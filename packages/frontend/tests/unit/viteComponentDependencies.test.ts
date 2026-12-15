import { once } from "node:events";
import { createServer } from "node:http";
import { request } from "@playwright/test";
import { describe, expect, it, onTestFinished } from "vitest";
import { resolveViteReactDependencies } from "../playwright/component/viteComponentDependencies.js";

const entry = "/src/main.tsx";
const react = "/node_modules/.vite-browser-ui-ci/deps/react.js?v=aaa";
const reactDomClient = "/node_modules/.vite-browser-ui-ci/deps/react-dom_client.js?v=bbb";

async function viteFixture(faultPath: string, fault: "reset-once" | "reset" | "http" | "missing") {
  const calls = new Map<string, number>();
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    const count = (calls.get(path) ?? 0) + 1;
    calls.set(path, count);
    if (path === faultPath) {
      if (fault === "reset" || (fault === "reset-once" && count === 1)) {
        res.destroy();
        return;
      }
      if (fault === "http") {
        res.writeHead(503).end();
        return;
      }
      if (fault === "missing") {
        res.end(`import "${react}";`);
        return;
      }
    }
    res.end(path === entry ? `import "${react}"; import "${reactDomClient}";` : "");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  const client = await request.newContext({ baseURL: `http://127.0.0.1:${address.port}` });
  onTestFinished(async () => {
    await client.dispose();
    server.close();
    await once(server, "close");
  });
  return { calls, resolve: () => resolveViteReactDependencies({ request: client }) };
}

describe("Vite component setup", () => {
  it.each([entry, react, reactDomClient])("recovers a single connection reset on %s", async path => {
    const { calls, resolve } = await viteFixture(path, "reset-once");
    await expect(resolve()).resolves.toEqual({ react, reactDomClient });
    for (const url of [entry, react, reactDomClient]) {
      expect(calls.get(url)).toBe(url === path ? 2 : 1);
    }
  });

  it("fails after a second connection reset", async () => {
    const { calls, resolve } = await viteFixture(reactDomClient, "reset");
    await expect(resolve()).rejects.toThrow();
    expect(calls.get(reactDomClient)).toBe(2);
  });

  it("surfaces an HTTP failure without retrying", async () => {
    const { calls, resolve } = await viteFixture(react, "http");
    await expect(resolve()).rejects.toThrow("Vite React dependency returned 503");
    expect(calls.get(react)).toBe(1);
  });

  it("rejects a missing dependency without guessing its URL", async () => {
    const { calls, resolve } = await viteFixture(entry, "missing");
    await expect(resolve()).rejects.toThrow("Could not resolve");
    expect([...calls]).toEqual([[entry, 1]]);
  });
});
