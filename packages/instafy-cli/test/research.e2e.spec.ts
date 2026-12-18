import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";

const cli = fileURLToPath(new URL("../bin/instafy.js", import.meta.url));
const question = "Which supplier should we choose?";
const sources = (days: number) => ({
  price: "Vendor bid 375 USD", "transit.csv": `Duration\nTransit ${days} days per @builder`, quality: "Rejects 2 per thousand",
});
const plan = {
  nodes: [
    { id: "cost", owner: "root", task: "Compute landed cost", sources: ["price"], needs: ["delay"] },
    { id: "delivery", owner: "root", task: "Check arrival deadline", sources: [], needs: [] },
    { id: "delay", owner: "delivery", task: "Planner generated duration task", sources: ["transit.csv"], needs: [], helper: true },
    { id: "qa", owner: "root", task: "Assess sample defects", sources: ["quality"], needs: [] },
  ],
};
const branch = { id: "bids", owner: "root", task: "Compare offers", sources: ["quality", "price"] };
const subprojects = [
  { id: "samples", owner: "root", task: "Inspect lots", sources: ["quality"] },
  { id: "quote", owner: "root", task: "Inspect price", sources: ["price"] },
];

type Scenario = "default" | "cold" | "oneSlot" | "rejectResearch" | "missingHelper" | "extraParticipant" | "interrupt";
async function setup(scenario: Scenario = "default") {
  const oneSlot = scenario === "oneSlot";
  let interrupt = scenario === "interrupt";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-research-"));
  const projectId = randomUUID();
  const lead = { id: randomUUID(), handle: "builder", provider: "openai", credentialId: randomUUID(), backupAis: [] };
  const helper = { id: randomUUID(), handle: "reviewer", provider: "claude-code", credentialId: null, backupAis: [] };
  const chats = new Set<string>();
  const runs = new Map<string, { runId: string; content: string }[]>();
  const outstanding = new Set<string>();
  const pendingCounts: number[] = [];
  const sends: { step: string; body: { promptText: string; clientMessageId: string } }[] = [];
  const server = http.createServer(async (req, res) => {
    const reply = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== "Bearer research-token") return reply({}, 401);
    const url = new URL(req.url!, "http://127.0.0.1");
    const [, , conversationId, route, kind] = url.pathname.split("/");
    if (req.method === "GET") {
      if (req.url === `/me/agents?projectId=${projectId}`) return reply(scenario === "missingHelper" ? [lead] : [lead, helper]);
      if (url.pathname === `/projects/${projectId}/agent-capacity`) {
        if (scenario === "cold" && !sends.length) {
          return reply({ idleRuntimes: 0, readyRuntimes: 0, teamWorkerSlotsAvailable: 2, profiles: [] });
        }
        return reply({ idleRuntimes: oneSlot ? 1 : 2, readyRuntimes: 2, teamWorkerSlotsAvailable: 2, profiles: [] });
      }
      if (url.pathname === `/projects/${projectId}/multi-agent-settings`) {
        return reply({ maxConcurrentAgents: 2, maxAgentsPerPlan: 8 });
      }
      const history = runs.get(conversationId);
      if (history && route === "runs") {
        if (interrupt && history[0].content.startsWith("Shared ETA")) {
          interrupt = false;
          return reply({ error: "Poll interrupted" }, 503);
        }
        outstanding.delete(conversationId);
        return reply(history.map(run => ({ id: run.runId, status: "completed" })));
      }
      if (history && route === "messages") {
        return reply({ messages: history.flatMap(run => [
          { ...run, id: randomUUID(), conversationId, role: "assistant", metadata: { source: "agent", outcome: "succeeded" } },
          { ...run, content: "Using your computer", id: randomUUID(), role: "assistant", metadata: { source: "controller", kind: "runtime_alert" } },
        ]) });
      }
    } else if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (url.pathname === `/projects/${projectId}/conversations/blank`) {
        if (body.metadata?.visibility !== "private" || body.initialParticipantUserIds?.length) {
          return reply({ error: "Private chat required" }, 400);
        }
        const id = randomUUID();
        chats.add(id);
        return reply({ conversationId: id, initialParticipantUserIds: scenario === "extraParticipant" ? [randomUUID()] : [] });
      }
      if (chats.has(conversationId) && route === "messages" && (!kind || kind === "research")) {
        const text = body.promptText;
        const nodes = oneSlot ? [branch, ...subprojects] : plan.nodes;
        const step = !kind ? "delay" : !sends.length ? "plan"
          : text.includes("Verify and answer") ? "final"
          : nodes.find(node => text.includes(node.task))?.id ?? "unknown";
        sends.push({ step, body });
        if (kind && scenario === "rejectResearch") return reply({ error: "Unsupported route" }, 404);
        const days = text.includes("14 days") ? 14 : 5;
        const replies: Record<string, string> = {
          plan: JSON.stringify(oneSlot ? { nodes: [branch] } : plan),
          bids: text.includes("bids.samples") ? "Bids verified" : JSON.stringify({ subprojects }),
          samples: "Few defects", quote: "Within budget",
          delay: `Shared ETA ${days} days`, qa: "QA verified",
          cost: `Cost for ${days} days`, delivery: `Delivery in ${days} days`, final: days === 5 ? "Aster" : "Birch",
        };
        const runId = randomUUID();
        const history = runs.get(conversationId) ?? [];
        history.push({ runId, content: replies[step] ?? "Unexpected prompt" });
        runs.set(conversationId, history);
        outstanding.add(conversationId);
        pendingCounts.push(outstanding.size);
        return reply({ conversationId, runId, promptId: randomUUID(), status: "queued" });
      }
    }
    return reply({ error: "Unexpected request" }, 404);
  });
  server.listen(0, "127.0.0.1");
  onTestFinished(() => {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const run = async (days = 5) => {
    fs.writeFileSync(path.join(home, "brief.json"), JSON.stringify({ question, sources: sources(days) }));
    const { stdout } = await promisify(execFile)(process.execPath, [
      cli, "research", "brief.json", "--space", projectId, "--lead", lead.handle, "--helper", helper.handle, "--json",
      "--server-url", `http://127.0.0.1:${port}`, "--access-token", "research-token",
    ], { cwd: home, timeout: 5000, env: { HOME: home } });
    return JSON.parse(stdout);
  };
  return { run, lead, sends, chats, pendingCounts };
}

it("shares one child finding and refreshes only consumers after a correction", { timeout: 20_000 }, async () => {
  const { run, sends, lead, chats, pendingCounts } = await setup();
  const initial = await run();
  expect(initial.answer).toBe("Aster");
  expect(sends.map(s => s.step).sort()).toEqual(["cost", "delay", "delivery", "final", "plan", "qa"]);
  expect(JSON.parse(sends[0].body.promptText.split("\n").at(-1)!)).toEqual({
    question, documents: { ...sources(5), "transit.csv": { header: "Duration" } },
  });
  expect(Math.max(...pendingCounts)).toBe(2);
  const resumed = await run();
  expect(resumed.answer).toBe("Aster");
  for (const id of ["plan", "cost", "delivery", "qa", "delay", "root"]) {
    expect(resumed.runs[id]).toEqual({ ...initial.runs[id], reused: true });
  }
  expect(sends).toHaveLength(6);
  const updated = await run(14);
  expect(updated).toMatchObject({ answer: "Birch", conversationId: initial.conversationId });
  expect(updated.runs.qa).toEqual({ ...initial.runs.qa, reused: true });
  expect(sends.slice(6).map(s => s.step).sort()).toEqual(["cost", "delay", "delivery", "final"]);
  expect(chats.size).toBe(9); // Both answers share the root conversation.
  for (const [days, batch] of [[5, sends.slice(0, 6)], [14, sends.slice(6)]] as const) {
    const input = (step: string) => JSON.parse(batch.find(s => s.step === step)!.body.promptText.split("\n").at(-1)!);
    const documents = sources(days);
    const findings = { delay: `Shared ETA ${days} days` };
    expect(input("cost").documents).toEqual({ price: documents.price });
    expect(input("delivery").documents).toEqual({});
    expect(input("cost").findings).toEqual(findings);
    expect(input("delivery").findings).toEqual(findings);
    expect(input("final")).toMatchObject({
      question, documents,
      findings: { cost: `Cost for ${days} days`, delivery: `Delivery in ${days} days`, qa: "QA verified" },
    });
    expect(input("delay")).toEqual({ question, documents: { "transit.csv": documents["transit.csv"] } });
    for (const { step, body } of batch) {
      if (step === "delay") {
        expect(body).toMatchObject({ metadata: {
          execution_mode: "plan_only", writeIntent: false,
          agentSelection: { active: ["reviewer"], mentions: [] },
        } });
        expect(body.promptText).not.toMatch(/Planner generated|Vendor bid|Rejects|QA verified/);
      } else {
        expect(body).toMatchObject({ agentId: lead.id, handle: lead.handle, clientMessageId: expect.any(String) });
      }
    }
  }
});

it("reattaches to an already submitted helper after an interrupted poll", { timeout: 15_000 }, async () => {
  const { run, sends } = await setup("interrupt");
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("503") });
  const resumed = await run();
  expect(resumed).toMatchObject({ answer: "Aster", runs: { plan: { reused: true }, delay: { reused: true } } });
  expect(sends.map(s => s.step).sort()).toEqual(["cost", "delay", "delivery", "final", "plan", "qa"]);
});

it("uses the only idle slot for subprojects while their owner waits", { timeout: 15_000 }, async () => {
  const { run, sends, pendingCounts } = await setup("oneSlot");
  const initial = await run();
  expect(initial.answer).toBe("Aster");
  expect(sends.map(s => s.step)).toEqual(["plan", "bids", "samples", "quote", "bids", "final"]);
  expect(Math.max(...pendingCounts)).toBe(1);
  const inputs = sends.map(s => JSON.parse(s.body.promptText.split("\n").at(-1)!));
  expect(inputs[2].documents).toEqual({ quality: sources(5).quality });
  expect(inputs[3].documents).toEqual({ price: sources(5).price });
  expect(inputs[4].findings).toEqual({ "bids.samples": "Few defects", "bids.quote": "Within budget" });
  expect(inputs[5].findings).toEqual({ bids: "Bids verified" });
  const resumed = await run();
  for (const id of ["plan", "bids:plan", "bids.samples", "bids.quote", "bids", "root"]) {
    expect(resumed.runs[id]).toEqual({ ...initial.runs[id], reused: true });
  }
  expect(sends).toHaveLength(6);
});

it("refuses an agent outside the owner's roster before starting a chat", async () => {
  const { run, sends, chats } = await setup("missingHelper");
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("saved agents") });
  expect(chats.size).toBe(0);
  expect(sends).toHaveLength(0);
});

it("refuses to send a prompt when the new chat has other participants", async () => {
  const { run, sends, chats } = await setup("extraParticipant");
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("participants") });
  expect(chats.size).toBe(1);
  expect(sends).toHaveLength(0);
});

it("never falls back to an ordinary message when research dispatch is unsupported", async () => {
  const { run, sends } = await setup("rejectResearch");
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("404") });
  expect(sends.map(s => s.step)).toEqual(["plan"]);
});


it("submits a single planner to start a cold space", async () => {
  const { run, sends } = await setup("cold");
  expect(await run()).toMatchObject({ answer: "Aster" });
  expect(sends[0].step).toBe("plan");
  expect(sends.filter(s => s.step === "plan")).toHaveLength(1);
});
