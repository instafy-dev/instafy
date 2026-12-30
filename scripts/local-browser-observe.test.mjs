// Run the observer with in-memory Playwright doubles so the page callbacks,
// limits and number of browser round trips are checked without a browser.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const script = fs.readFileSync(new URL("../packages/runtime-agent/assets/local-browser-observe.js", import.meta.url), "utf8");

async function observe(observations, href = "https://example.org/") {
  let output = "";
  let error = "";
  const calls = { fields: [], metadata: 0, closed: 0 };
  const page = {
    goto() {},
    locator(selector) {
      return {
        count: () => selector === "missing" ? 0 : 2,
        first: () => ({
          evaluate(read, options) {
            calls.fields.push(selector);
            return read({
              selector,
              get innerText() {
                assert.notEqual(selector, "style");
                return "  " + "x".repeat(4_001);
              },
            }, options);
          },
        }),
      };
    },
    evaluate(read, options) {
      calls.metadata++;
      return read(options);
    },
  };
  const browser = {
    newContext: () => ({ newPage: () => page }),
    close() { calls.closed++; },
  };
  await vm.runInNewContext(script, {
    URL,
    require: () => ({ chromium: { launch: () => browser } }),
    process: {
      env: { INSTAFY_LOCAL_BROWSER_PROXY_URL: "http://127.0.0.1:8080" },
      argv: ["node", JSON.stringify({ url: "https://example.org/", observations })],
      stdout: { write: data => { output += data; } },
      stderr: { write: data => { error += data; } },
    },
    location: { href },
    document: { title: "t".repeat(1_001) },
    getComputedStyle(element) {
      assert.notEqual(element.selector, "text");
      return { getPropertyValue: name => name === "color" ? " red " : "z".repeat(1_001) };
    },
  });
  assert.equal(calls.closed, 1);
  return { calls, error, result: output ? JSON.parse(output) : null };
}

test("owner-local observations read only requested fields once per matching selector", async () => {
  const request = (selector, text, computedStyles) => ({ name: selector, selector, text, computedStyles });
  const { calls, error, result } = await observe([
    request("both", true, ["color", "content"]),
    request("style", false, ["color"]),
    request("text", true, []),
    request("count", false, []),
    request("missing", true, ["color"]),
  ]);
  assert.equal(error, "");
  assert.deepEqual(calls.fields, ["both", "style", "text"]);
  assert.equal(calls.metadata, 1);
  assert.equal(result.title, "t".repeat(1_000));
  assert.equal(result.url, "https://example.org/");
  const row = (selector, count, text, computedStyles) => ({ name: selector, selector, count, text, computedStyles });
  assert.deepEqual(result.observations, [
    row("both", 2, "x".repeat(4_000), { color: "red", content: "z".repeat(1_000) }),
    row("style", 2, null, { color: "red" }),
    row("text", 2, "x".repeat(4_000), {}),
    row("count", 2, null, {}),
    row("missing", 0, null, {}),
  ]);
});

test("the combined title and URL read rejects an oversized final address", async () => {
  const { result, error } = await observe([], "https://example.org/" + "x".repeat(4_096));
  assert.equal(result, null);
  assert.equal(error, "final page URL exceeds the local browser size limit\n");
});
