import { once } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

type CapturedRequest = {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
};

function startMockController(handler: (req: CapturedRequest) => { status: number; body: unknown }) {
  const captured: CapturedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const request = {
      method: req.method ?? "",
      url: req.url ?? "",
      auth: typeof req.headers.authorization === "string" ? req.headers.authorization : null,
      body: rawBody ? JSON.parse(rawBody) : null,
    };
    captured.push(request);
    const response = handler(request);
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(JSON.stringify(response.body));
  });
  server.listen(0, "127.0.0.1");
  return { server, captured };
}

async function execCli(args: string[], opts?: { env?: NodeJS.ProcessEnv }) {
  const packageRoot = new URL("../", import.meta.url).pathname;
  const entry = path.join(packageRoot, "bin", "instafy.js");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-home-"));
  try {
    const child = spawn("node", [entry, ...args], {
      env: { ...process.env, HOME: tmpHome, ...(opts?.env ?? {}) },
      cwd: packageRoot,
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

describe("agents command", () => {
  it("shows a space's idle hardware and team slots without disclosing identifiers", async () => {
    const projectId = randomUUID();
    const snapshot = {
      readyRuntimes: 4, idleRuntimes: 3, separateIdleRuntimes: null, teamWorkerSlotsAvailable: 0,
      profiles: [
        { cpuCores: 8, memoryMiB: 16384, count: 2 },
        { cpuCores: null, memoryMiB: null, count: 1 },
      ],
    };
    const { server, captured } = startMockController(() => ({
      status: 200,
      body: { ...snapshot, projectId, profiles: snapshot.profiles.map(p => ({ ...p, runtimeId: randomUUID() })) },
    }));
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const args = ["agents", "capacity", "--space", projectId, "--server-url", `http://127.0.0.1:${port}`, "--access-token", "user-token"];
    try {
      const json = await execCli([...args, "--json"]);
      expect(json.code, json.stderr).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual(snapshot);
      expect(captured).toEqual([{
        method: "GET", url: `/projects/${projectId}/agent-capacity`, auth: "Bearer user-token", body: null,
      }]);

      const summary = await execCli(args);
      expect(summary.code, summary.stderr).toBe(0);
      expect(summary.stdout).toContain("4 ready, 3 idle");
      expect(summary.stdout).toContain("Team worker slots available · 0");
      expect(summary.stdout).toContain("8 CPU cores, 16384 MiB");
      expect(summary.stdout).toContain("unknown CPU, unknown memory");
      expect(summary.stdout).not.toContain("other idle runtimes");
    } finally {
      server.close();
    }
  });

  it("keeps capacity bound to the active job and refuses an overridden controller", async () => {
    const projectId = randomUUID();
    const snapshot = {
      readyRuntimes: 1, idleRuntimes: 0, separateIdleRuntimes: 0, teamWorkerSlotsAvailable: 3, profiles: [],
      currentPlacement: { runtime: "separate", minMemoryMiB: 512 },
    };
    const { server, captured } = startMockController(() => ({
      status: 200, body: { ...snapshot, currentPlacement: { ...snapshot.currentPlacement, runtimeId: randomUUID() } },
    }));
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const env = {
      PROJECT_ID: projectId, RUNTIME_ID: randomUUID(), INSTAFY_CONVERSATION_ID: randomUUID(),
      CONTROLLER_BASE_URL: `http://127.0.0.1:${port}`, CONTROLLER_ACCESS_TOKEN: "job-token",
      INSTAFY_ACCESS_TOKEN: "user-token", RUNTIME_ACCESS_TOKEN: "machine-token",
    };
    try {
      const result = await execCli(["agents", "capacity", "--json"], { env });
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(snapshot);
      const denied = await execCli(["agents", "capacity", "--server-url", "http://127.0.0.1:1"], { env });
      expect(denied.code).toBe(1);
      expect(denied.stderr).toContain("CONTROLLER_BASE_URL");
      expect(captured).toEqual([{
        method: "GET", url: `/projects/${projectId}/agent-capacity`, auth: "Bearer job-token", body: null,
      }]);
    } finally {
      server.close();
    }
  });

  it("does not invent capacity or query other routes when the controller cannot provide it", async () => {
    const { server, captured } = startMockController(() => ({ status: 404, body: {} }));
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    try {
      const result = await execCli(["agents", "capacity", "--space", randomUUID(), "--json",
        "--server-url", `http://127.0.0.1:${port}`, "--access-token", "user-token"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("404");
      expect(result.stdout).toBe("");
      expect(captured).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it("reads shared settings and patches only explicitly selected fields", async () => {
    const projectId = randomUUID();
    const settings = {
      maxAgentsPerPlan: 64,
      maxConcurrentAgents: 8,
      maxNativeSubagents: 3,
      canManage: true,
      limits: {
        maxAgentsPerPlan: { min: 1, max: 256, default: 64 },
        maxConcurrentAgents: { min: 1, max: 64, default: 8 },
        maxNativeSubagents: { min: 1, max: 64, default: 3 },
      },
    };
    const { server, captured } = startMockController((req) => ({
      status: 200,
      body: { ...settings, ...(req.body as object ?? {}) },
    }));
    await once(server, "listening");
    const address = server.address() as { port: number };
    const args = ["agents", "settings", "--space", projectId, "--server-url", `http://127.0.0.1:${address.port}`, "--access-token", "settings-token"];
    try {
      const read = await execCli([...args, "--json"]);
      expect(read.code, read.stderr).toBe(0);
      expect(JSON.parse(read.stdout)).toEqual(settings);
      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({ method: "GET", url: `/projects/${projectId}/multi-agent-settings`, auth: "Bearer settings-token", body: null });

      const update = await execCli([...args, "--max-concurrent-agents", "12", "--json"]);
      expect(update.code, update.stderr).toBe(0);
      expect(JSON.parse(update.stdout)).toMatchObject({ maxAgentsPerPlan: 64, maxConcurrentAgents: 12 });
      expect(captured).toHaveLength(3);
      expect(captured[2]).toMatchObject({ method: "PATCH", url: `/projects/${projectId}/multi-agent-settings`, auth: "Bearer settings-token", body: { maxConcurrentAgents: 12 } });

      const nativeUpdate = await execCli([...args, "--max-native-subagents", "10", "--json"]);
      expect(nativeUpdate.code, nativeUpdate.stderr).toBe(0);
      expect(JSON.parse(nativeUpdate.stdout)).toMatchObject({ maxNativeSubagents: 10, maxConcurrentAgents: 8 });
      expect(captured).toHaveLength(5);
      expect(captured[4]).toMatchObject({ method: "PATCH", body: { maxNativeSubagents: 10 } });
    } finally {
      server.close();
    }
  });

  it("rejects invalid setting values without mutation and respects controller bounds", async () => {
    const { server, captured } = startMockController(() => ({
      status: 200,
      body: {
        maxAgentsPerPlan: 64,
        maxConcurrentAgents: 8,
        canManage: true,
        limits: {
          maxAgentsPerPlan: { min: 1, max: 256, default: 64 },
          maxConcurrentAgents: { min: 1, max: 16, default: 8 },
        },
      },
    }));
    await once(server, "listening");
    const address = server.address() as { port: number };
    const args = ["agents", "settings", "--space", randomUUID(), "--server-url", `http://127.0.0.1:${address.port}`, "--access-token", "settings-token"];
    try {
      for (const value of ["0", "-1", "1.5", "8agents", "1e2", "9007199254740992"]) {
        const result = await execCli([...args, "--max-concurrent-agents", value]);
        expect(result.code, value).toBe(1);
        expect(result.stderr).toContain("positive whole number");
      }
      expect(captured).toHaveLength(0);

      const result = await execCli([...args, "--max-concurrent-agents", "17"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("between 1 and 16");
      expect(captured.map((req) => req.method)).toEqual(["GET"]);
    } finally {
      server.close();
    }
  });

  it("allows read-only settings inspection but does not attempt an unauthorized update", async () => {
    const { server, captured } = startMockController(() => ({
      status: 200,
      body: {
        maxAgentsPerPlan: 64,
        maxConcurrentAgents: 8,
        canManage: false,
        limits: {
          maxAgentsPerPlan: { min: 1, max: 256, default: 64 },
          maxConcurrentAgents: { min: 1, max: 64, default: 8 },
        },
      },
    }));
    await once(server, "listening");
    const address = server.address() as { port: number };
    const args = ["agents", "settings", "--space", randomUUID(), "--server-url", `http://127.0.0.1:${address.port}`, "--access-token", "viewer-token"];
    try {
      const read = await execCli(args);
      expect(read.code, read.stderr).toBe(0);
      expect(read.stdout).toContain("Read-only");
      const update = await execCli([...args, "--max-agents-per-plan", "100"]);
      expect(update.code).toBe(1);
      expect(update.stderr).toContain("do not have permission");
      expect(captured.map((req) => req.method)).toEqual(["GET", "GET"]);
    } finally {
      server.close();
    }
  });

  it("requires a terminal for interactive settings instead of hanging in automation", async () => {
    const result = await execCli(["agents", "settings", "--interactive", "--space", randomUUID()]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--interactive requires a terminal");
  });

  it("lists scoped agent context cards with filters", async () => {
    const projectId = randomUUID();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const { server, captured } = startMockController(() => ({
      status: 200,
      body: [
        {
          id: randomUUID(),
          agentId,
          agent: { id: agentId, handle: "octo", displayName: "Octo" },
          scopeKind: "conversation",
          scopeId: conversationId,
          title: "Family note",
          context: "The user said their uncle is named Tom.",
          updatedAt: "2026-04-28T10:00:00.000Z",
        },
      ],
    }));

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "agents",
      "context",
      "list",
      "--space",
      projectId,
      "--agent",
      "@octo",
      "--scope-kind",
      "conversation",
      "--query",
      "uncle",
      "--server-url",
      `http://127.0.0.1:${port}`,
      "--access-token",
      "agent-token",
    ]);

    server.close();

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Agent context");
    expect(result.stdout).toContain("@octo");
    expect(result.stdout).toContain("conversation:");
    expect(result.stdout).toContain("uncle is named Tom");

    expect(captured).toHaveLength(1);
    expect(captured[0].auth).toBe("Bearer agent-token");
    const url = new URL(`http://localhost${captured[0].url}`);
    expect(url.pathname).toBe(`/projects/${projectId}/agent-contexts`);
    expect(url.searchParams.get("agent")).toBe("@octo");
    expect(url.searchParams.get("scopeKind")).toBe("conversation");
    expect(url.searchParams.get("q")).toBe("uncle");
  });

  it("puts a scoped context card using runtime env defaults", async () => {
    const projectId = randomUUID();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const { server, captured } = startMockController((req) => ({
      status: 200,
      body: {
        id: randomUUID(),
        agentId,
        agent: { id: agentId, handle: "octo", displayName: "Octo" },
        scopeKind: "conversation",
        scopeId: (req.body as { scopeId?: string }).scopeId,
        context: (req.body as { context?: string }).context,
        updatedAt: "2026-04-28T10:00:00.000Z",
      },
    }));

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli(
      [
        "agents",
        "context",
        "put",
        "--agent",
        "@octo",
        "--server-url",
        `http://127.0.0.1:${port}`,
        "--access-token",
        "agent-token",
        "The user said their uncle is named Tom.",
      ],
      {
        env: {
          SPACE_ID: projectId,
          INSTAFY_CONVERSATION_ID: conversationId,
        },
      },
    );

    server.close();

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Saved");
    expect(result.stdout).toContain("@octo");

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe("POST");
    expect(captured[0].auth).toBe("Bearer agent-token");
    expect(captured[0].url).toBe(`/projects/${projectId}/agent-contexts`);
    expect(captured[0].body).toMatchObject({
      agent: "@octo",
      scopeKind: "conversation",
      scopeId: conversationId,
      context: "The user said their uncle is named Tom.",
    });
  });

  it("rejects an environment conversation that is not an id before saving a card", async () => {
    const projectId = randomUUID();
    const agentId = randomUUID();
    const { server, captured } = startMockController((req) => ({
      status: 200,
      body: {
        id: randomUUID(),
        agentId,
        agent: { id: agentId, handle: "octo", displayName: "Octo" },
        scopeKind: "conversation",
        scopeId: (req.body as { scopeId?: string }).scopeId,
        context: (req.body as { context?: string }).context,
        updatedAt: "2026-04-28T10:00:00.000Z",
      },
    }));

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const put = (extraArgs: string[], env: NodeJS.ProcessEnv) =>
      execCli(
        [
          "agents",
          "context",
          "put",
          "--agent",
          "@octo",
          ...extraArgs,
          "--server-url",
          `http://127.0.0.1:${port}`,
          "--access-token",
          "agent-token",
          "The user said their uncle is named Tom.",
        ],
        { env: { SPACE_ID: projectId, ...env } },
      );

    try {
      // The value becomes the card's scope, so a path, a query or a stray word would file
      // the card where no conversation reads it.
      for (const value of ["../../projects/x", "abc?limit=1&x=", "not-a-uuid"]) {
        for (const [name, env] of [
          ["INSTAFY_CONVERSATION_ID", { INSTAFY_CONVERSATION_ID: value, CONVERSATION_ID: randomUUID() }],
          ["CONVERSATION_ID", { INSTAFY_CONVERSATION_ID: "", CONVERSATION_ID: value }],
        ] as const) {
          const label = `${name}=${value}`;
          const result = await put([], env);

          expect(result.code, label).toBe(1);
          expect(result.stderr, label).toContain(`${name} is not a conversation id.`);
          expect(captured, label).toEqual([]);
        }
      }

      // An explicit --scope-id never reads the environment.
      const conversationId = randomUUID();
      const explicit = await put(["--scope-id", conversationId], {
        INSTAFY_CONVERSATION_ID: "../../projects/x",
      });
      expect(explicit.code).toBe(0);
      expect(captured).toHaveLength(1);
      expect(captured[0].body).toMatchObject({ scopeKind: "conversation", scopeId: conversationId });
    } finally {
      server.close();
    }
  });

  it("shows live plan-group status per worker lane", async () => {
    const groupId = randomUUID();
    const conversationId = randomUUID();
    const { server, captured } = startMockController(() => ({
      status: 200,
      body: {
        groupId,
        conversationId,
        hasLeadContinuation: false,
        hasEarlyCheckpoint: true,
        allTerminal: false,
        workers: [
          {
            jobId: randomUUID(),
            handle: "codec",
            status: "leased",
            outcome: null,
            summary: null,
            errorMessage: null,
            scopeSummary: "Serialization implementation",
            lastMessage: "Reviewing encoder edge cases.",
            terminal: false,
          },
          {
            jobId: randomUUID(),
            handle: "tests",
            status: "failed",
            outcome: "error",
            summary: "Lane failed before reporting.",
            errorMessage: "runtime exited",
            scopeSummary: "Test coverage",
            lastMessage: null,
            terminal: true,
          },
        ],
      },
    }));

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "agents",
      "status",
      groupId,
      "--server-url",
      `http://127.0.0.1:${port}`,
      "--access-token",
      "agent-token",
    ]);

    server.close();

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Plan group ${groupId}`);
    expect(result.stdout).toContain("hasEarlyCheckpoint: true");
    expect(result.stdout).toContain("@codec");
    expect(result.stdout).toContain("running");
    expect(result.stdout).toContain("@tests");
    expect(result.stdout).toContain("error: runtime exited");

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe("GET");
    expect(captured[0].auth).toBe("Bearer agent-token");
    expect(captured[0].url).toBe(`/agent/plan-groups/${groupId}/status`);
  });

  it("cancels a plan group with a reason", async () => {
    const groupId = randomUUID();
    const { server, captured } = startMockController(() => ({
      status: 200,
      body: {
        ok: true,
        canceledRunIds: [randomUUID()],
        canceledJobIds: [randomUUID(), randomUUID()],
      },
    }));

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "agents",
      "cancel",
      "--group",
      groupId,
      "--reason",
      "plan invalidated",
      "--server-url",
      `http://127.0.0.1:${port}`,
      "--access-token",
      "agent-token",
    ]);

    server.close();

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Canceled 2 job(s) and 1 run(s)");
    expect(result.stdout).toContain(groupId);

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe("POST");
    expect(captured[0].auth).toBe("Bearer agent-token");
    expect(captured[0].url).toBe(`/jobs/plan-groups/${groupId}/cancel`);
    expect(captured[0].body).toMatchObject({ reason: "plan invalidated" });
  });

  it("rejects cancel without exactly one of --group or --job", async () => {
    const result = await execCli(["agents", "cancel", "--reason", "noop"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("exactly one of --group <groupId> or --job <jobId>");
  });

  it("explains missing sign-in without leaking controller auth internals", async () => {
    const projectId = randomUUID();
    const { server } = startMockController(() => ({
      status: 401,
      body: { message: "user session required" },
    }));

    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const result = await execCli([
      "agents",
      "context",
      "list",
      "--space",
      projectId,
      "--agent",
      "@octo",
      "--scope-kind",
      "project",
      "--scope-id",
      projectId,
      "--server-url",
      `http://127.0.0.1:${port}`,
    ]);

    server.close();

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Sign in to Instafy");
    expect(result.stderr).toContain("Run: instafy login");
    expect(result.stderr).toContain("For automation:");
    expect(result.stderr).not.toContain("user session required");
    expect(result.stderr).not.toContain("Server:");
  });
});
