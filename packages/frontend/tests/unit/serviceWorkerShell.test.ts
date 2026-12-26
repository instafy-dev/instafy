import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SHELL = '<!doctype html><html><body><div id="root"></div></body></html>';
const ABUSE = readFileSync(new URL("../../public/abuse.html", import.meta.url), "utf8");

// Runs public/sw.js with a fake network and cache, then sends it one page load, or a request of another mode.
async function navigate(path: string, body: string, contentType: string, { mode = "navigate", storageFull = false } = {}) {
  const stored = new Map<string, string>([["/index.html", SHELL.replace("<body>", "<body>old")]]);
  const cache = {
    put: async (key: string, response: Response) => {
      if (storageFull) throw new DOMException("No room left", "QuotaExceededError");
      stored.set(key, await response.text());
    },
    match: async (key: string) => (stored.has(key) ? new Response(stored.get(key)) : undefined),
  };
  const listeners = new Map<string, (event: unknown) => void>();
  const context = vm.createContext({
    URL,
    Response,
    Promise,
    caches: { open: async () => cache },
    fetch: async () => new Response(body, { headers: { "Content-Type": contentType } }),
    self: {
      location: { origin: "https://studio.example.test" },
      addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    },
  });
  vm.runInContext(readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8"), context);
  let reply: Promise<Response> | undefined;
  listeners.get("fetch")?.({
    request: { url: `https://studio.example.test${path}`, mode, method: "GET" },
    respondWith: (response: Promise<Response>) => {
      reply = response;
    },
  });
  const served = await reply;
  return { served: await served?.text(), shell: stored.get("/index.html") };
}

describe("service worker offline shell", () => {
  it("keeps the app shell from a page load of the app", async () => {
    const { served, shell } = await navigate("/studio", SHELL, "text/html; charset=utf-8");
    expect(served).toBe(SHELL);
    expect(shell).toBe(SHELL);
  });

  it("does not replace the shell with a page served as its own file", async () => {
    for (const [path, body, type] of [
      ["/abuse", ABUSE, "text/html; charset=utf-8"],
      ["/robots.txt", "User-agent: *", "text/plain"],
    ]) {
      const { served, shell } = await navigate(path, body, type);
      expect(served, path).toBe(body);
      expect(shell, path).toContain("<body>old");
    }
  });

  it("serves what the browser has no room to keep", async () => {
    const page = await navigate("/studio", SHELL, "text/html; charset=utf-8", { storageFull: true });
    expect(page.served).toBe(SHELL);
    const file = await navigate("/assets/monacoEditor-abc.js", "the editor", "text/javascript", { mode: "cors", storageFull: true });
    expect(file.served).toBe("the editor");
  });
});
