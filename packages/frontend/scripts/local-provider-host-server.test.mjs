import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { startLocalProviderHost } from "./local-provider-host-server.mjs";

async function listenForTest(provider, maxRequestBytes) {
  const server = startLocalProviderHost({
    providers: [provider],
    maxRequestBytes,
    defaultProviderId: provider.id,
    host: "127.0.0.1",
    port: 0,
    serviceName: "local-provider-host-test",
  });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test("the optional byte limit rejects declared and streamed bodies before dispatch", async (t) => {
  let calls = 0;
  const record = () => {
    calls += 1;
    return { ok: true };
  };
  const body = JSON.stringify({ name: "test", uri: "example://café" });
  const limit = Buffer.byteLength(body);
  const { server, baseUrl } = await listenForTest({
    id: "example", callTool: record, readResource: record, transportProbe: record,
  }, limit);
  t.after(() => closeServer(server));

  // Leave the upload open. A declared oversize request needs no body, and
  // streamed bytes must be counted before the final chunk or JSON parsing.
  function oversized(path, declared) {
    return new Promise((resolve, reject) => {
      const request = http.request(baseUrl + path, {
        method: "POST",
        headers: declared ? { "content-length": limit + 1 } : {},
        agent: false,
        timeout: 3000,
      }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { text += chunk; });
        response.on("end", () => {
          request.destroy();
          resolve({ status: response.statusCode, text });
        });
      });
      request.on("error", reject);
      request.on("timeout", () => request.destroy(new Error("host waited for the rest of the upload")));
      if (declared) request.flushHeaders();
      else {
        request.write(body);
        request.write(" ");
      }
    });
  }

  for (const path of [
    "/providers/example/tools/call", "/providers/example/resources/read",
    "/providers/example/transport/probe", "/provider/tools/call", "/provider/resources/read",
  ]) {
    for (const declared of [true, false]) {
      const response = await oversized(path, declared);
      assert.equal(response.status, 413);
      assert.deepEqual(JSON.parse(response.text), { ok: false, error: "request body too large" });
    }
  }
  assert.equal(calls, 0);
  const accepted = await fetch(baseUrl + "/providers/example/tools/call", { method: "POST", body });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).ok, true);
  assert.equal(calls, 1);
});

test("the host passes a sanitized initialization context separately to callTool", async () => {
  const calls = [];
  const provider = {
    id: "example",
    summary: { id: "example", title: "Example" },
    async callTool(...args) {
      calls.push(args);
      return { ok: true, name: args[0], value: { saved: true } };
    },
  };
  const { server, baseUrl } = await listenForTest(provider);

  try {
    const response = await fetch(`${baseUrl}/providers/example/tools/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "example.write",
        arguments: { value: 1 },
        initialization: {
          providerId: "example",
          projectId: " project-1 ",
          rootUri: " file:///workspace ",
          grantedCapabilities: ["project_content_write"],
          grantedPrefix: " .instafy/providers/example/ ",
          status: "bound_read_write",
        },
      }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls, [
      [
        "example.write",
        { value: 1 },
        {
          initialization: {
            projectId: "project-1",
            rootUri: "file:///workspace",
            grantedCapabilities: ["project_content_write"],
            grantedPrefix: ".instafy/providers/example/",
          },
        },
      ],
    ]);
  } finally {
    await closeServer(server);
  }
});

test("the host rejects invalid initialization before calling a provider", async () => {
  let callCount = 0;
  const provider = {
    id: "example",
    summary: { id: "example", title: "Example" },
    async callTool() {
      callCount += 1;
      return { ok: true };
    },
  };
  const { server, baseUrl } = await listenForTest(provider);

  try {
    const response = await fetch(`${baseUrl}/providers/example/tools/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "example.write",
        arguments: {},
        initialization: {
          grantedCapabilities: ["project_content_delete"],
        },
      }),
    });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.match(body.error, /unsupported provider initialization capability/);
    assert.equal(callCount, 0);
  } finally {
    await closeServer(server);
  }
});

test("the host passes sanitized initialization to resource reads from a POST body", async () => {
  const calls = [];
  const provider = {
    id: "example",
    summary: { id: "example", title: "Example" },
    async readResource(...args) {
      calls.push(args);
      return { ok: true, uri: args[0], value: { ready: true } };
    },
  };
  const { server, baseUrl } = await listenForTest(provider);

  try {
    const response = await fetch(`${baseUrl}/providers/example/resources/read`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uri: "example://project/status",
        initialization: {
          providerId: "not-forwarded",
          projectId: " project-1 ",
          rootUri: " file:///workspace ",
          grantedCapabilities: ["project_content_read"],
          grantedPrefix: " .instafy/providers/example/ ",
        },
      }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls, [
      [
        "example://project/status",
        {
          initialization: {
            projectId: "project-1",
            rootUri: "file:///workspace",
            grantedCapabilities: ["project_content_read"],
            grantedPrefix: ".instafy/providers/example/",
          },
        },
      ],
    ]);
  } finally {
    await closeServer(server);
  }
});

test("the host rejects invalid resource initialization before calling a provider", async () => {
  let readCount = 0;
  const provider = {
    id: "example",
    summary: { id: "example", title: "Example" },
    async readResource() {
      readCount += 1;
      return { ok: true };
    },
  };
  const { server, baseUrl } = await listenForTest(provider);

  try {
    const response = await fetch(`${baseUrl}/providers/example/resources/read`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uri: "example://project/status",
        initialization: {
          grantedCapabilities: ["project_content_delete"],
        },
      }),
    });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.match(body.error, /unsupported provider initialization capability/);
    assert.equal(readCount, 0);
  } finally {
    await closeServer(server);
  }
});

test("the host reflects approved origins and rejects every other browser origin", async () => {
  let callCount = 0;
  const provider = {
    id: "example",
    summary: { id: "example", title: "Example" },
    async callTool(name) {
      callCount += 1;
      return { ok: true, name };
    },
  };
  const server = startLocalProviderHost({
    providers: [provider],
    defaultProviderId: provider.id,
    host: "127.0.0.1",
    port: 0,
    serviceName: "local-provider-host-origin-test",
    allowedOrigins: ["https://app.example.test"],
  });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const rejected = await fetch(`${baseUrl}/providers/example/tools/call`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://attacker.example",
      },
      body: JSON.stringify({ name: "example.write", arguments: {} }),
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get("access-control-allow-origin"), null);
    assert.equal(callCount, 0);

    const accepted = await fetch(`${baseUrl}/providers/example/tools/call`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example.test",
      },
      body: JSON.stringify({ name: "example.write", arguments: {} }),
    });
    assert.equal(accepted.status, 200);
    assert.equal(
      accepted.headers.get("access-control-allow-origin"),
      "https://app.example.test",
    );
    assert.equal(callCount, 1);
  } finally {
    await closeServer(server);
  }
});
