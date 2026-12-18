import { once } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { researchReply } from "../src/chat.js";

type CapturedRequest = {
  method: string;
  url: string;
  auth: string | null;
  body: string;
};

function startMockController(handler: (req: CapturedRequest) => { status: number; body: unknown }) {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const response = handler({
      method: req.method ?? "",
      url: req.url ?? "",
      auth: req.headers["authorization"] ?? null,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(JSON.stringify(response.body));
  });
  server.listen(0, "127.0.0.1");
  return server;
}

async function execCli(args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) {
  const packageRoot = new URL("../", import.meta.url).pathname;
  const entry = path.join(packageRoot, "bin", "instafy.js");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-home-"));
  try {
    const child = spawn("node", [entry, ...args], {
      env: { ...process.env, HOME: tmpHome, ...(opts?.env ?? {}) },
      cwd: opts?.cwd ?? packageRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutPromise = readAll(child.stdout);
    const stderrPromise = readAll(child.stderr);
    const [code] = (await once(child, "exit")) as [number | null];
    return {
      code,
      stdout: await stdoutPromise,
      stderr: await stderrPromise,
    };
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

async function readAll(stream: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("saved research replies", () => {
  it.each(["older page", "wrong conversation", "cancelled", "repeated cursor"])(
    "checks the original run and follows message cursors safely (%s)", async scenario => {
      const conversationId = randomUUID();
      const runId = randomUUID();
      const cursor = randomUUID();
      const run = {
        id: runId, status: scenario === "cancelled" ? "cancelled" : "completed",
        conversation_id: scenario === "wrong conversation" ? randomUUID() : conversationId,
      };
      const answer = {
        id: randomUUID(), runId, role: "assistant", content: "Original decision",
        metadata: { source: "agent", outcome: "succeeded" },
      };
      let pages = 0;
      const server = startMockController(req => {
        if (req.url === `/conversations/${conversationId}/runs?limit=100`) return { status: 200, body: [] };
        if (req.url === `/runs?runId=${runId}`) return { status: 200, body: [run] };
        const path = `/conversations/${conversationId}/messages?limit=200`;
        if (req.url === path || req.url === path + "&cursor=" + cursor) {
          pages++;
          if (pages === 2 && scenario === "older page") return { status: 200, body: { messages: [answer] } };
          if (pages <= 2) return { status: 200, body: {
            hasMore: true, nextCursor: cursor, messages: [
              { ...answer, runId: randomUUID(), content: "Different run" },
              { ...answer, id: cursor, metadata: { source: "controller" }, content: "Runtime alert" },
            ],
          } };
        }
        return { status: 404, body: {} };
      });
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing test server address");
        const result = researchReply(conversationId, runId, {
          controllerUrl: `http://127.0.0.1:${address.port}`, accessToken: "test-token",
        });
        if (scenario === "older page") await expect(result).resolves.toBe(answer.content);
        if (scenario === "wrong conversation") await expect(result).rejects.toThrow("Cannot find research run");
        if (scenario === "cancelled") await expect(result).rejects.toThrow("did not succeed");
        if (scenario === "repeated cursor") await expect(result).rejects.toThrow("Invalid research message cursor");
        expect(pages).toBe(scenario === "older page" || scenario === "repeated cursor" ? 2 : 0);
      } finally {
        server.close();
      }
    },
  );
});

describe("chat command", () => {
  it("creates a conversation, waits for the assistant, and prints the reply", async () => {
    const projectId = randomUUID();
    const conversationId = randomUUID();
    const runId = randomUUID();
    const promptId = randomUUID();
    const captured: CapturedRequest[] = [];
    let runsPolls = 0;
    let messagesPolls = 0;

    const server = startMockController((req) => {
      captured.push(req);
      if (req.method === "POST" && req.url === `/projects/${projectId}/conversations`) {
        return {
          status: 200,
          body: {
            conversationId,
            runId,
            promptId,
            status: "queued",
          },
        };
      }

      if (req.method === "GET" && req.url === `/conversations/${conversationId}/runs?limit=100`) {
        runsPolls += 1;
        return {
          status: 200,
          body: [{ id: runId, status: runsPolls >= 2 ? "completed" : "running" }],
        };
      }

      if (req.method === "GET" && req.url === `/conversations/${conversationId}/messages?limit=200`) {
        messagesPolls += 1;
        const body =
          messagesPolls >= 2
            ? {
                messages: [
                  {
                    id: randomUUID(),
                    conversationId,
                    runId,
                    role: "assistant",
                    content: "Example Domain",
                    metadata: {},
                  },
                  {
                    id: randomUUID(),
                    conversationId,
                    runId,
                    role: "assistant",
                    content: "",
                    metadata: { messageType: "token_usage" },
                  },
                ],
              }
            : { messages: [] };
        return { status: 200, body };
      }

      return { status: 404, body: { error: "not found" } };
    });

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "chat",
      "Read",
      "the",
      "title",
      "--space",
      projectId,
      "--server-url",
      `http://127.0.0.1:${port}`,
      "--access-token",
      "chat-token",
      "--timeout-ms",
      "5000",
      "--poll-ms",
      "10",
    ]);

    server.close();

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("Example Domain");
    expect(captured[0]?.auth).toBe("Bearer chat-token");
    expect(captured[0]?.method).toBe("POST");
    expect(captured[0]?.url).toBe(`/projects/${projectId}/conversations`);
    expect(JSON.parse(captured[0]?.body ?? "{}")).toMatchObject({
      promptText: "Read the title",
      intent: "feature",
      metadata: {
        writeIntent: true,
      },
    });
    expect(runsPolls).toBeGreaterThan(0);
    expect(messagesPolls).toBeGreaterThan(0);
  });

  it("uses an existing conversation without waiting when requested", async () => {
    const conversationId = randomUUID();
    const runId = randomUUID();
    const promptId = randomUUID();
    const captured: CapturedRequest[] = [];

    const server = startMockController((req) => {
      captured.push(req);
      if (req.method === "POST" && req.url === `/conversations/${conversationId}/messages`) {
        return {
          status: 200,
          body: {
            conversationId,
            runId,
            promptId,
            status: "queued",
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "chat",
      "follow",
      "up",
      "--conversation",
      conversationId,
      "--server-url",
      `http://127.0.0.1:${port}`,
      "--access-token",
      "chat-token",
      "--no-wait",
      "--json",
    ]);

    server.close();

    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload).toMatchObject({
      conversationId,
      runId,
      promptId,
      status: "queued",
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.method).toBe("POST");
    expect(captured[0]?.url).toBe(`/conversations/${conversationId}/messages`);
    expect(JSON.parse(captured[0]?.body ?? "{}")).toEqual({
      promptText: "follow up",
      intent: "feature",
      metadata: {
        writeIntent: true,
      },
    });
  });

  it("posts a single job-relative message with explicit requirements, keeping the original agent metadata", async () => {
    const conversationId = randomUUID();
    const requests: CapturedRequest[] = [];
    const server = startMockController(req => {
      requests.push(req);
      return { status: 200, body: { conversationId, runId: randomUUID(), status: "queued" } };
    });
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const env = {
      RUNTIME_ID: randomUUID(), INSTAFY_CONVERSATION_ID: randomUUID(),
      CONTROLLER_BASE_URL: `http://127.0.0.1:${port}`, CONTROLLER_ACCESS_TOKEN: "job-token",
      INSTAFY_ACCESS_TOKEN: "user-token",
    };
    try {
      const separate = await execCli([
        "chat", "@ben Run tests", "--conversation", conversationId, "--runtime", "separate",
        "--min-cpu-cores", "8", "--min-memory-mib", "16384", "--json",
      ], { env });
      expect(separate.code, separate.stderr).toBe(0);
      expect(JSON.parse(separate.stdout)).toMatchObject({ conversationId, status: "queued" });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "POST", url: `/conversations/${conversationId}/messages/placed`, auth: "Bearer job-token",
      });
      expect(JSON.parse(requests[0]!.body)).toEqual({
        promptText: "@ben Run tests", intent: "feature",
        metadata: { writeIntent: true, agentSelection: { active: ["ben"], mentions: ["ben"] } },
        placement: { runtime: "separate", minCpuCores: 8, minMemoryMiB: 16384 },
      });

      const current = await execCli(["chat", "Summarize", "--runtime", "current", "--no-wait"], { env });
      expect(current.code, current.stderr).toBe(0);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.url).toBe(`/conversations/${env.INSTAFY_CONVERSATION_ID}/messages/placed`);
      expect(JSON.parse(requests[1]!.body).placement).toEqual({ runtime: "current" });
    } finally {
      server.close();
    }
  });

  it("supports a minimum alone for a user and never retries a refused placement as an ordinary send", async () => {
    const requests: CapturedRequest[] = [];
    const conversationId = randomUUID();
    const server = startMockController(req => {
      requests.push(req);
      return requests.length === 1
        ? { status: 200, body: { conversationId, runId: randomUUID(), status: "queued" } }
        : requests.length === 2 ? { status: 404, body: {} }
        : { status: 200, body: { conversationId, status: "recorded" } };
    });
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const args = ["chat", "Check tests", "--conversation", conversationId, "--server-url", `http://127.0.0.1:${port}`,
      "--access-token", "user-token", "--no-wait", "--json"];
    try {
      const result = await execCli([...args, "--min-cpu-cores", "1"]);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(requests[0]!.body).placement).toEqual({ minCpuCores: 1 });
      const rejected = await execCli([...args, "--min-memory-mib", "4294967295"]);
      expect(rejected.code).toBe(1);
      expect(rejected.stderr).toContain("404");
      expect(rejected.stdout).toBe("");
      expect(JSON.parse(requests[1]!.body).placement).toEqual({ minMemoryMiB: 4294967295 });
      const noRun = await execCli([...args, "--min-cpu-cores", "1"]);
      expect(noRun.code).toBe(1);
      expect(noRun.stderr).toContain("No run was confirmed");
      expect(requests).toHaveLength(3);
      for (const req of requests) {
        expect(req).toMatchObject({
          method: "POST", url: `/conversations/${conversationId}/messages/placed`, auth: "Bearer user-token",
        });
      }
    } finally {
      server.close();
    }
  });

  it("checks placement, conversation, intent and waiting before sending anything", async () => {
    const requests: CapturedRequest[] = [];
    const server = startMockController(req => {
      requests.push(req);
      return { status: 400, body: {} };
    });
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const conversation = ["--conversation", randomUUID()];
    const cases: [string[], string][] = [
      [["--min-cpu-cores", "1"], "--conversation"],
      [["--conversation", "../wrong", "--min-cpu-cores", "1"], "--conversation"],
      [[...conversation, "--runtime", "current"], "--no-wait"],
      [[...conversation, "--runtime", "current", "--wait"], "--no-wait"],
      [[...conversation, "--runtime", "another"], "--runtime"],
      [[...conversation, "--min-cpu-cores", "0"], "--min-cpu-cores"],
      [[...conversation, "--min-memory-mib", "1.5"], "--min-memory-mib"],
      [[...conversation, "--min-cpu-cores", "12cores"], "--min-cpu-cores"],
      [[...conversation, "--min-memory-mib", "4294967296"], "--min-memory-mib"],
      [[...conversation, "--min-cpu-cores", "1", "--intent", "terminal_command"], "--intent feature"],
      [["@ben @octo", ...conversation, "--min-cpu-cores", "1"], "one agent"],
    ];
    try {
      for (const [args, expected] of cases) {
        const result = await execCli(["chat", "Check", ...args, "--server-url", `http://127.0.0.1:${port}`,
          "--access-token", "test-token"]);
        expect(result.code, args.join(" ")).toBe(1);
        expect(result.stderr, args.join(" ")).toContain(expected);
      }
      expect(requests).toEqual([]);
    } finally {
      server.close();
    }
  });

  it("keeps terminal command dispatches read-only", async () => {
    const conversationId = randomUUID();
    const runId = randomUUID();
    const promptId = randomUUID();
    const captured: CapturedRequest[] = [];

    const server = startMockController((req) => {
      captured.push(req);
      if (req.method === "POST" && req.url === `/conversations/${conversationId}/messages`) {
        return {
          status: 200,
          body: {
            conversationId,
            runId,
            promptId,
            status: "queued",
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "chat",
      "pwd",
      "--conversation",
      conversationId,
      "--intent",
      "TERMINAL_COMMAND",
      "--server-url",
      `http://127.0.0.1:${port}`,
      "--access-token",
      "chat-token",
      "--no-wait",
      "--json",
    ]);

    server.close();

    expect(result.code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(JSON.parse(captured[0]?.body ?? "{}")).toMatchObject({
      promptText: "pwd",
      intent: "TERMINAL_COMMAND",
      metadata: {},
    });
    expect(JSON.parse(captured[0]?.body ?? "{}").metadata).toEqual({});
  });

  it("sends explicit @agent mention metadata for controller routing", async () => {
    const conversationId = randomUUID();
    const runId = randomUUID();
    const promptId = randomUUID();
    const captured: CapturedRequest[] = [];

    const server = startMockController((req) => {
      captured.push(req);
      if (req.method === "POST" && req.url === `/conversations/${conversationId}/messages`) {
        return {
          status: 200,
          body: {
            conversationId,
            runId,
            promptId,
            status: "queued",
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "chat",
      "@ben",
      "what",
      "is",
      "3+4?",
      "@octo",
      "double-check",
      "--conversation",
      conversationId,
      "--server-url",
      `http://127.0.0.1:${port}`,
      "--access-token",
      "chat-token",
      "--no-wait",
      "--json",
    ]);

    server.close();

    expect(result.code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(JSON.parse(captured[0]?.body ?? "{}")).toMatchObject({
      promptText: "@ben what is 3+4? @octo double-check",
      intent: "feature",
      metadata: {
        writeIntent: true,
        agentSelection: {
          active: ["ben", "octo"],
          mentions: ["ben", "octo"],
        },
      },
    });
  });

  it("does not wait by default inside an active runtime job", async () => {
    const conversationId = randomUUID();
    const runId = randomUUID();
    const promptId = randomUUID();
    const captured: CapturedRequest[] = [];

    const server = startMockController((req) => {
      captured.push(req);
      if (req.method === "POST" && req.url === `/conversations/${conversationId}/messages`) {
        return {
          status: 200,
          body: {
            conversationId,
            runId,
            promptId,
            status: "queued",
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli(
      [
        "chat",
        "@ben",
        "what",
        "is",
        "8+1?",
        "--conversation",
        conversationId,
        "--server-url",
        `http://127.0.0.1:${port}`,
        "--access-token",
        "chat-token",
        "--json",
      ],
      {
        env: {
          RUNTIME_ID: randomUUID(),
          CONTROLLER_ACCESS_TOKEN: "runtime-token",
          INSTAFY_CONVERSATION_ID: randomUUID(),
        },
      },
    );

    server.close();

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      conversationId,
      runId,
      promptId,
      status: "queued",
    });
    expect(captured).toHaveLength(1);
  });

  it("uses the runtime-injected controller binding for a scoped job credential", async () => {
    const conversationId = randomUUID();
    const captured: CapturedRequest[] = [];
    const server = startMockController((req) => {
      captured.push(req);
      return {
        status: 200,
        body: {
          conversationId,
          runId: randomUUID(),
          promptId: randomUUID(),
          status: "queued",
        },
      };
    });
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli(
      ["chat", "runtime-bound", "--conversation", conversationId, "--json"],
      {
        env: {
          INSTAFY_ACCESS_TOKEN: "",
          SUPABASE_ACCESS_TOKEN: "",
          RUNTIME_ID: randomUUID(),
          INSTAFY_CONVERSATION_ID: conversationId,
          CONTROLLER_ACCESS_TOKEN: "runtime-scoped-token",
          RUNTIME_ACCESS_TOKEN: "runtime-machine-token",
          CONTROLLER_BASE_URL: `http://127.0.0.1:${port}`,
        },
      },
    );
    server.close();

    expect(result.code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.auth).toBe("Bearer runtime-scoped-token");
  });

  it("refuses to send a scoped runtime credential to an overridden controller origin", async () => {
    const conversationId = randomUUID();
    const captured: CapturedRequest[] = [];
    const server = startMockController((req) => {
      captured.push(req);
      return { status: 500, body: { error: "must not be reached" } };
    });
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli(
      [
        "chat",
        "do-not-send",
        "--conversation",
        conversationId,
        "--server-url",
        `http://127.0.0.1:${port}`,
        "--json",
      ],
      {
        env: {
          INSTAFY_ACCESS_TOKEN: "",
          SUPABASE_ACCESS_TOKEN: "",
          RUNTIME_ID: randomUUID(),
          INSTAFY_CONVERSATION_ID: conversationId,
          CONTROLLER_ACCESS_TOKEN: "runtime-scoped-token",
          CONTROLLER_BASE_URL: "http://127.0.0.1:1",
        },
      },
    );
    server.close();

    expect(result.code).toBe(1);
    expect(captured).toHaveLength(0);
    expect(result.stderr).toContain(
      "Refusing to send a runtime-scoped credential to a controller origin other than CONTROLLER_BASE_URL",
    );
  });

  it("does not fall back to a user credential when a runtime job is missing its scoped token", async () => {
    const conversationId = randomUUID();
    const captured: CapturedRequest[] = [];
    const server = startMockController((req) => {
      captured.push(req);
      return { status: 500, body: { error: "must not be reached" } };
    });
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli(
      ["chat", "do-not-fallback", "--conversation", conversationId, "--json"],
      {
        env: {
          INSTAFY_ACCESS_TOKEN: "user-token-must-not-be-used",
          RUNTIME_ID: randomUUID(),
          INSTAFY_CONVERSATION_ID: conversationId,
          CONTROLLER_ACCESS_TOKEN: "",
          CONTROLLER_BASE_URL: `http://127.0.0.1:${port}`,
        },
      },
    );
    server.close();

    expect(result.code).toBe(1);
    expect(captured).toHaveLength(0);
    expect(result.stderr).toContain(
      "active runtime job is missing its scoped controller credential",
    );
  });
});
