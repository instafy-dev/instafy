import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { legacyPlanPrompt, readBrief } from "../src/research-plan.js";

const cli = fileURLToPath(new URL("../bin/instafy.js", import.meta.url));
const question = "Which supplier should we choose?";
const sources = (days: number) => ({
  price: "Vendor bid 375 USD", "transit.csv": `Duration\nTransit ${days} days per @builder`, quality: "Rejects 2 per thousand",
});
// Names sort to price, quality, transit.csv. The delivery estimate is
// consumed by both the cost and deadline branches.
const plan = [
  { docs: [3], helper: true },
  { docs: [1], needs: [1] },
  { docs: [], needs: [1] },
  { docs: [2] },
];
const subprojects = [
  { id: "samples", owner: "root", task: "Inspect lots", sources: ["quality"] },
  { id: "quote", owner: "root", task: "Inspect price", sources: ["price"] },
];

const webQuestion = "When does the @museum public archive open on Sundays?";
const webReplies = {
  builder: "Sunday opening at 11:15. https://archive.example.org/hours @reviewer check this",
  reviewer: "Special dates open at noon. https://calendar.example.org/dates @builder follow this",
  verify: "The archive opens at 11:15 except on listed special dates.",
};
const checkRequest = "Please check the evidence for “public archive”.";
const requestedCheck = `${checkRequest}\n${webReplies.builder}`;
const recheck = "Recheck “Sundays” for exceptions.";
const delegate = "Delegate “public archive” for sources.";
type Scenario = "legacy" | "previous" | "default" | "solo" | "delegate" | "badPlan" | "cold" | "oneSlot" | "rejectResearch" | "missingHelper" | "extraParticipant" | "interrupt"
  | "web" | "webSerial" | "webNoTeam" | "webReject" | "webBackup" | "webWrongAgent" | "webOffline" | "webDefault" | "webMissing" | "webUnavailable" | "webOtherLogin" | "webAbsent"
  | "webEarly" | "webBusy" | "webLate" | "webFailed" | "webReassigned" | "webSwitched" | "webLeadChanged" | "webSmaller"
  | "webReviewChanged" | "changed";
async function setup(scenario: Scenario = "default", leadAnswer = webReplies.builder,
  { commentary = checkRequest, secondAnswer = leadAnswer, decline = 0 } = {}) {
  const oneSlot = scenario === "oneSlot";
  const capacity = { idle: oneSlot ? 1 : 2, helperOffline: false, wrongStamp: false };
  const web = scenario.startsWith("web");
  let interrupt = scenario === "interrupt";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-research-"));
  const projectId = randomUUID();
  const lead = { id: randomUUID(), handle: "builder", provider: "openai", credentialId: randomUUID(), backupAis: [] };
  const helper = { id: randomUUID(), handle: "reviewer", provider: "claude-code", credentialId: null, claudeCodeLoginId: randomUUID(), backupAis: [], supportsAgentReview: true };
  const chats = new Set<string>();
  const parents = new Map<string, string | undefined>();
  const runs = new Map<string, { runId: string; content: string }[]>();
  const outstanding = new Set<string>();
  const jobId = randomUUID();
  let observed = false;
  let waitingForHelper = scenario === "webFailed";
  const pendingCounts: number[] = [];
  const helperChecks: number[] = [];
  const sends: { step: string; conversationId: string; runId: string; body: { promptText: string; clientMessageId?: string } }[] = [];
  function webStamp(id: string) {
    const local = ["reviewer", "delay"].includes(sends.find(send => send.runId === id)?.step ?? "");
    const sourceAgentId = (local ? helper : lead).id;
    return {
      sourceAgentId: scenario === "webWrongAgent" || capacity.wrongStamp ? randomUUID() : sourceAgentId,
      agent: { id: sourceAgentId, writeScope: { mode: "read_only" } },
      executionMode: "shared_read",
      aiAccessMode: local ? "claude-code" : "byoc",
      aiSignIn: local ? { claudeCodeLoginId: scenario === "webSwitched" ? randomUUID() : helper.claudeCodeLoginId } :
        { credentialId: lead.credentialId, backup: scenario === "webBackup" },
    };
  }
  const server = http.createServer(async (req, res) => {
    const reply = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== "Bearer research-token") return reply({}, 401);
    const url = new URL(req.url!, "http://127.0.0.1");
    const [, , conversationId, route, kind] = url.pathname.split("/");
    if (req.method === "GET") {
      if (req.url === `/me/agents?projectId=${projectId}`) {
        if (scenario === "webLeadChanged" && sends.length) return reply([{ ...lead, credentialId: randomUUID() }, helper]);
        if (scenario === "webReviewChanged" && sends.length === 2) return reply([{ ...lead, credentialId: randomUUID() }, helper]);
        if ((scenario === "webReassigned" || scenario === "changed") && sends.length) return reply([lead, { ...helper, id: randomUUID() }]);
        if (scenario === "missingHelper" || scenario === "webAbsent") return reply([lead]);
        if (scenario === "webDefault" || scenario === "webMissing") return reply([lead, { ...helper, claudeCodeLoginId: null }]);
        if (scenario === "webUnavailable") return reply([lead, { ...helper, routeHint: { text: { backup: { credentialId: randomUUID() } } } }]);
        return reply([lead, helper]);
      }
      if (req.url === "/me/claude-code-logins") {
        helperChecks.push(sends.length);
        return reply({ logins: scenario === "webMissing" ? [] : [{ id: helper.claudeCodeLoginId }, { id: randomUUID() }] });
      }
      if (url.pathname === `/projects/${projectId}/runtime/status`) {
        helperChecks.push(sends.length);
        const login = scenario === "webOtherLogin" ? randomUUID() : helper.claudeCodeLoginId;
        return reply({ runtimes: [{
          status: "ready", health: scenario === "webOffline" || capacity.helperOffline ? "offline" : "online",
          claudeCode: { ready: true, logins: { [login]: { ready: true } } },
        }] });
      }
      if (url.pathname === `/projects/${projectId}/agent-capacity`) {
        if (scenario === "webBusy" && sends.length) {
          return reply({ idleRuntimes: 0, readyRuntimes: 2, teamWorkerSlotsAvailable: 2 });
        }
        if (scenario === "cold" && sends.length <= 1) {
          return reply({ idleRuntimes: 0, readyRuntimes: 0, teamWorkerSlotsAvailable: 2, profiles: [] });
        }
        return reply({ idleRuntimes: capacity.idle, readyRuntimes: 2, teamWorkerSlotsAvailable: 2, profiles: [] });
      }
      if (url.pathname === `/projects/${projectId}/multi-agent-settings`) {
        if (scenario === "webSmaller" && sends.length) return reply({ maxConcurrentAgents: 2, maxAgentsPerPlan: 1 });
        return reply({ maxConcurrentAgents: scenario === "webSerial" ? 1 : 2, maxAgentsPerPlan: scenario === "webNoTeam" ? 1 : 8 });
      }
      const history = runs.get(conversationId);
      if (history && route === "runs") {
        if (waitingForHelper && conversationId !== sends[0].conversationId) {
          waitingForHelper = false;
          return reply([{ id: history[0].runId, status: "failed" }]);
        }
        if ((scenario === "webEarly" && !observed) || waitingForHelper || (scenario === "webLate" && !observed)) {
          const id = history[0].runId;
          const status = scenario === "webLate" ? "success" : "in_progress";
          return reply([{ id, status, conversation_id: conversationId, metadata: { ...webStamp(id), jobId } }]);
        }
        if (interrupt && history[0].content.startsWith("Shared ETA")) {
          interrupt = false;
          return reply({ error: "Poll interrupted" }, 503);
        }
        outstanding.delete(conversationId);
        return reply(history.map(run => ({ id: run.runId, status: "completed" })));
      }
      if (history && route === "messages") {
        if (["webEarly", "webLate", "webFailed"].includes(scenario) && !observed) {
          observed = true;
          const runId = history[0].runId;
          const update = (messageType: string, content: string, details: unknown) => ({
            id: randomUUID(), role: "assistant", content, runId,
            metadata: { ...webStamp(runId), jobId, source: "agent", kind: "update", outcome: "in_progress", messageType, details, leaseMetrics: { leaseAttempts: 1 } },
          });
          return reply({ messages: [
            ...(scenario === "webLate" ? [{
              ...history[0], id: randomUUID(), role: "assistant", metadata: { source: "agent", outcome: "succeeded", ...webStamp(runId) },
            }] : []),
            update("status", commentary, { kind: "agent_message", event: {
              type: "item.completed", item: { type: "agent_message", phase: "commentary", text: commentary },
            } }),
            update("web_search", "Search completed", { kind: "codex_web_search", eventType: "item.completed", status: "completed" }),
          ] });
        }
        return reply({ messages: history.flatMap(run => [
          { ...run, id: randomUUID(), conversationId, role: "assistant", metadata: { source: "agent", outcome: "succeeded", ...webStamp(run.runId) } },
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
        parents.set(id, body.parentConversationId);
        return reply({ conversationId: id, initialParticipantUserIds: scenario === "extraParticipant" ? [randomUUID()] : [] });
      }
      if (chats.has(conversationId) && route === "messages" && (!kind || kind === "research")) {
        const text = body.promptText;
        const input = web ? null : JSON.parse(text.split("\n").at(-1)!);
        const step = web ? (kind ? "verify" : body.metadata?.agentSelection?.active?.[0] ?? "unknown")
          : !kind ? "delay" : text.startsWith("Plan an analysis") ? "legacy"
          : Array.isArray(input.documents) ? "plan"
          : text.startsWith("Verify the findings") ? "final"
          : subprojects.find(node => input.task === node.task)?.id
          ?? (oneSlot ? "bids" : input.documents.price ? "cost" : input.documents.quality ? "qa" : "delivery");
        const runId = randomUUID();
        sends.push({ step, body, conversationId, runId });
        if (decline && sends.length === 2) return reply({ error: "Declined" }, decline);
        if (kind && (scenario === "rejectResearch" || scenario === "webReject")) return reply({ error: "Unsupported route" }, 404);
        const days = text.includes("14 days") ? 14 : 5;
        const replies: Record<string, string> = web ? { ...webReplies, builder: sends.length === 1 ? leadAnswer : secondAnswer } : {
          legacy: '{"nodes":[]}',
          plan: scenario === "solo" ? `SOLO\n${days === 5 ? "Aster" : "Birch"}`
            : scenario === "delegate" ? 'DELEGATE\n{"helper":[3],"lead":[1,2]}'
            : scenario === "badPlan" ? 'DELEGATE\n{"helper":[3],"lead":[9]}'
            : "RECURSIVE\n" + JSON.stringify(oneSlot ? [{ docs: [1, 2] }, { docs: [3], needs: [1] }] : plan),
          bids: text.includes("part1.samples") ? "Bids verified" : "SUBDIVIDE\n" + JSON.stringify({ subprojects }),
          samples: "Few defects", quote: "Within budget",
          delay: `Shared ETA ${days} days`, qa: "QA verified",
          cost: `Cost for ${days} days`, delivery: `Delivery in ${days} days`, final: days === 5 ? "Aster" : "Birch",
        };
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
  if (scenario === "legacy" || scenario === "previous") {
    // Earlier CLIs saved a separate planner or a root without a writer flag.
    const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    const brief = readBrief(JSON.stringify({ question, sources: sources(5) }));
    const name = digest("research-v1", `http://127.0.0.1:${port}`, projectId, "default",
      [[lead.id, null], [helper.id, null]], question, Object.keys(brief.sources));
    const directory = path.join(home, ".instafy", "research", name);
    fs.mkdirSync(directory, { recursive: true });
    const revision = digest({ id: "plan", helper: false, revisions: [], promptText: legacyPlanPrompt(brief, true) });
    const saved = randomUUID();
    chats.add(saved);
    fs.writeFileSync(path.join(directory, scenario === "legacy" ? "chat-" + revision : "root"), saved);
  }
  const invoke = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      cli, "research", ...args, "--space", projectId, "--json",
      "--server-url", `http://127.0.0.1:${port}`, "--access-token", "research-token",
    ], { cwd: home, timeout: 5000, env: { HOME: home } });
    return JSON.parse(stdout);
  };
  const run = async (days = 5, helperFlag = "--helper", ...extra: string[]) => {
    fs.writeFileSync(path.join(home, "brief.json"), JSON.stringify({ question, sources: sources(days) }));
    return invoke("brief.json", "--lead", lead.handle, helperFlag, helper.handle, ...extra);
  };
  const runWeb = (who = lead.handle, partner?: string, text = webQuestion, ...extra: string[]) =>
    invoke(text, "--web", "--lead", who, ...(partner ? ["--helper", partner] : []), ...extra);
  const runAdaptive = () => runWeb(lead.handle, undefined, webQuestion, "--helper-if-needed", helper.handle);
  const runFollowUp = (partner?: string) =>
    runWeb(lead.handle, undefined, webQuestion, "--follow-up", ...(partner ? ["--helper-if-needed", partner] : []));
  return { invoke, run, runWeb, runAdaptive, runFollowUp, lead, helper, sends, chats, parents, pendingCounts, helperChecks, home, capacity };
}

it("keeps local experience scoped to the lead's first document choice", { timeout: 25_000 }, async () => {
  const { run, home, sends, helper, capacity } = await setup("delegate");
  const ask = () => run(5, "--helper", "--learn", "orders");
  const first = await ask();
  const { scope, episode } = first.learning;
  expect(first.learning.advised).toBe(false);
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  const dir = path.join(home, ".instafy", "research", "observations", scope);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const add = (id: string, outcome: string) => {
    const file = path.join(dir, id + ".json");
    fs.writeFileSync(file, JSON.stringify({
      scope, episode: id, time: Date.now(), outcome, soloMs: 200, pairMs: 500,
    }), { mode: 0o600 });
    return file;
  };
  const prior = add("1".repeat(64), "prevented");
  const sameBrief = add(episode, "neutral");
  const count = sends.length;
  expect((await ask()).learning.advised).toBe(false);
  expect(sends).toHaveLength(count);
  fs.unlinkSync(sameBrief);
  add("2".repeat(64), "neutral");
  capacity.helperOffline = true;
  await expect(ask()).rejects.toThrow(/Connect the computer/);
  expect(sends).toHaveLength(count);
  capacity.helperOffline = false;
  const next = await ask();
  expect(next.learning).toEqual({ scope, episode, advised: true });
  const fresh = sends.slice(count);
  expect(fresh[0].step).toBe("plan");
  expect(fresh[0].body.promptText).toContain("1 of 2 comparable verified decisions");
  expect(fresh.find(send => send.step === "delay")?.body).toMatchObject({
    metadata: { agentReview: { mode: "feedback", targetAgentId: helper.id }, execution_mode: "plan_only", writeIntent: false },
  });
  for (const { body } of fresh.slice(1)) expect(body.promptText).not.toContain("comparable verified");
  for (const { body } of fresh) {
    expect(body.promptText).not.toContain(scope);
    expect(body.promptText).not.toContain(episode);
  }
  const after = sends.length;
  capacity.idle = 1;
  expect(await ask()).toMatchObject({ conversationId: next.conversationId, learning: { advised: true } });
  capacity.idle = 2;
  capacity.wrongStamp = true;
  await expect(run(14, "--helper", "--learn", "orders")).rejects.toThrow(/confirm the selected agent/);
  capacity.wrongStamp = false;
  expect(sends).toHaveLength(after);
  const alias = path.join(home, "other");
  fs.linkSync(prior, alias);
  expect((await ask()).learning.advised).toBe(false);
  fs.unlinkSync(alias);
  fs.chmodSync(dir, 0o755);
  expect((await ask()).learning.advised).toBe(false);
  fs.chmodSync(dir, 0o700);
  expect((await ask()).learning.advised).toBe(true);
  fs.unlinkSync(prior);
  expect((await ask()).learning.advised).toBe(false);
  expect(sends).toHaveLength(after);
  add("3".repeat(64), "neutral");
  expect((await ask()).learning.advised).toBe(false);
  expect(sends).toHaveLength(after);
  add("4".repeat(64), "prevented");
  expect((await run(5, "--helper", "--learn", "elsewhere")).learning.advised).toBe(false);
  expect(await run()).not.toHaveProperty("learning");
  helper.claudeCodeLoginId = randomUUID();
  expect((await ask()).learning).toMatchObject({ scope: expect.not.stringMatching(scope), advised: false });
});

it("stops a learned study if the intended helper changes before handoff", async () => {
  const { run, sends } = await setup("changed");
  await expect(run(5, "--helper", "--learn", "orders")).rejects.toThrow(/agents or the local observations changed/);
  expect(sends).toHaveLength(1);
});

it("shares one child finding and refreshes only consumers after a correction", { timeout: 20_000 }, async () => {
  const { run, sends, lead, chats, pendingCounts } = await setup();
  const initial = await run();
  expect(initial).toMatchObject({ answer: "Aster", route: "recursive" });
  expect(sends.map(s => s.step).sort()).toEqual(["cost", "delay", "delivery", "final", "plan", "qa"]);
  expect(JSON.parse(sends[0].body.promptText.split("\n").at(-1)!)).toEqual({
    question, documents: Object.entries(sources(5)).sort().map(([name, text], i) => ({ number: i + 1, name, text })),
  });
  expect(Math.max(...pendingCounts)).toBe(2);
  const resumed = await run();
  expect(resumed.answer).toBe("Aster");
  for (const id of ["plan", "part1", "part2", "part3", "part4", "root"]) {
    expect(resumed.runs[id]).toEqual({ ...initial.runs[id], reused: true });
  }
  expect(sends).toHaveLength(6);
  const updated = await run(14);
  expect(updated).toMatchObject({ answer: "Birch", conversationId: initial.conversationId });
  expect(updated.runs.part4).toEqual({ ...initial.runs.part4, reused: true });
  expect(sends.slice(6).map(s => s.step).sort()).toEqual(["cost", "delay", "delivery", "final"]);
  expect(chats.size).toBe(8); // The decision and both answers share the root conversation.
  for (const [days, batch] of [[5, sends.slice(0, 6)], [14, sends.slice(6)]] as const) {
    const input = (step: string) => JSON.parse(batch.find(s => s.step === step)!.body.promptText.split("\n").at(-1)!);
    const documents = sources(days);
    const findings = { part1: `Shared ETA ${days} days` };
    expect(input("cost").documents).toEqual({ price: documents.price });
    expect(input("delivery").documents).toEqual({});
    expect(input("cost").findings).toEqual(findings);
    expect(input("delivery").findings).toEqual(findings);
    expect(input("final")).toMatchObject({
      question, documents,
      findings: { part2: `Cost for ${days} days`, part3: `Delivery in ${days} days`, part4: "QA verified" },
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
  expect(resumed).toMatchObject({ answer: "Aster", runs: { plan: { reused: true }, part1: { reused: true } } });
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
  expect(inputs[4].findings).toEqual({ "part1.samples": "Few defects", "part1.quote": "Within budget" });
  expect(inputs[5].findings).toEqual({ part1: "Bids verified" });
  const resumed = await run();
  for (const id of ["plan", "part1:plan", "part1.samples", "part1.quote", "part1", "root"]) {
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

it("starts a cold space with eligible work even when a local helper is ready in the plan", async () => {
  const { run, sends } = await setup("cold");
  expect(await run()).toMatchObject({ answer: "Aster" });
  expect(sends.slice(0, 2).map(s => s.step)).toEqual(["plan", "qa"]);
  expect(sends.filter(s => s.step === "plan")).toHaveLength(1);
});

it("answers solo in one turn, reuses only identical evidence and can restore it", async () => {
  const { run, sends, chats } = await setup("solo");
  const initial = await run();
  expect(initial).toMatchObject({ route: "solo", answer: "Aster" });
  expect(Object.keys(initial.runs)).toEqual(["root"]);
  expect(await run(14)).toMatchObject({ route: "solo", answer: "Birch", conversationId: initial.conversationId });
  expect(await run()).toMatchObject({ answer: "Aster", runs: { root: { ...initial.runs.root, reused: true } } });
  expect(sends.map(s => s.step)).toEqual(["plan", "plan"]);
  expect(chats.size).toBe(1);
});

it("runs two focused assignments in parallel and verifies only once", async () => {
  const { run, sends, pendingCounts } = await setup("delegate");
  const initial = await run();
  expect(initial).toMatchObject({ route: "delegate", answer: "Aster" });
  expect(sends.map(s => s.step)).toEqual(["plan", "delay", "cost", "final"]);
  expect(Math.max(...pendingCounts)).toBe(2);
  expect(sends[1].body.promptText).not.toMatch(/Vendor bid|Rejects|DELEGATE/);
  expect(sends[2].body.promptText).not.toMatch(/Transit|subprojects/);
  expect(sends[3].body.promptText).toContain("reread the exact entry");
  const updated = await run(14);
  expect(updated).toMatchObject({ route: "delegate", answer: "Birch", runs: { part2: { reused: true } } });
  expect(sends.slice(4).map(s => s.step)).toEqual(["delay", "final"]);
  expect(sends[5].body.promptText).toContain("reread the exact entry");
});

it("validates both assignments before contacting the helper", async () => {
  const { run, sends } = await setup("badPlan");
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("unknown document") });
  expect(sends.map(s => s.step)).toEqual(["plan"]);
});

it("keeps the previous writer on resume and after a correction to an existing study", async () => {
  const { run, sends } = await setup("previous");
  const first = await run();
  expect(first.route).toBe("recursive");
  expect(await run()).toMatchObject({ runs: { root: { ...first.runs.root, reused: true } } });
  expect(sends).toHaveLength(6);
  expect(await run(14)).toMatchObject({ conversationId: first.conversationId, answer: "Birch" });
  const reviews = sends.filter(send => send.step === "final");
  expect(reviews).toHaveLength(2);
  for (const { body } of reviews) expect(body.promptText).not.toContain("reread the exact entry");
});

it("recovers a previous planner interrupted before its run ID was saved", async () => {
  const { run, sends, chats } = await setup("legacy");
  const first = await run();
  expect(first).toMatchObject({ route: "legacy", answer: "Aster" });
  expect(await run()).toMatchObject({ runs: { plan: { reused: true }, root: { reused: true } } });
  expect(sends.map(s => s.step)).toEqual(["legacy", "final"]);
  expect(chats.size).toBe(2);
});

function expectIndependentWebTurn(step: string, body: { promptText: string }, focus?: string) {
  expect(body).toMatchObject({
    metadata: {
      execution_mode: step === "reviewer" ? "plan_only" : "apply",
      ...(step === "builder" ? { workspaceMode: "shared_read" } : {}),
      writeIntent: false,
      agentSelection: { active: [step], mentions: [], writeScopes: { [step]: "read_only" } },
    },
  });
  expect(JSON.parse(body.promptText.split("\n").at(-1)!)).toStrictEqual(focus ? { question: webQuestion, focus } : { question: webQuestion });
  expect(JSON.stringify(body)).not.toMatch(/archive\.example|calendar\.example|11:15|open at noon|@reviewer|@builder/);
}

it.each(["builder", "reviewer"] as const)("uses a fresh private web turn for each solo request to %s", async who => {
  const { runWeb, sends, chats } = await setup("web");
  for (let i = 0; i < 2; i++) {
    const result = await runWeb(who);
    expect(sends).toHaveLength(i + 1);
    const { step, body, conversationId, runId } = sends[i];
    expect(step).toBe(who);
    expectIndependentWebTurn(step, body);
    expect(result).toMatchObject({ route: "solo", answer: webReplies[who], conversationId });
    expect(Object.values(result.runs)).toEqual([{ conversationId, runId, reused: false }]);
  }
  expect(chats.size).toBe(2);
  expect(sends[0].conversationId).not.toBe(sends[1].conversationId);
});

it.each(["web", "webSerial"] as const)("keeps web searches independent and verifies only in the private root (%s)", async scenario => {
  const { runWeb, lead, helper, sends, chats, parents, pendingCounts } = await setup(scenario);
  const result = await runWeb(lead.handle, helper.handle);
  expect(result).toMatchObject({ route: "delegate", answer: webReplies.verify });
  expect(chats.size).toBe(3);
  expect(sends).toHaveLength(3);
  expect(Math.max(...pendingCounts)).toBe(scenario === "webSerial" ? 1 : 2);
  const children = sends.slice(0, 2);
  expect(children.map(s => s.step).sort()).toEqual(["builder", "reviewer"]);
  expect(children[0].conversationId).not.toBe(children[1].conversationId);
  for (const { step, conversationId, body } of children) {
    expect(parents.get(conversationId)).toBe(result.conversationId);
    expectIndependentWebTurn(step, body);
  }
  const final = sends[2];
  expect(final).toMatchObject({
    step: "verify", conversationId: result.conversationId,
    body: { agentId: lead.id, handle: lead.handle, clientMessageId: expect.any(String) },
  });
  expect(JSON.parse(final.body.promptText.split("\n").at(-1)!)).toEqual({
    question: webQuestion, lead: webReplies.builder, helper: webReplies.reviewer,
  });
  expect(Object.values(result.runs)).toHaveLength(3);
  for (const { conversationId, runId } of sends) {
    expect(Object.values(result.runs)).toContainEqual({ conversationId, runId, reused: false });
  }
});

it("never resends web findings as an ordinary turn when guarded verification is unavailable", async () => {
  const { runWeb, lead, helper, sends } = await setup("webReject");
  await expect(runWeb(lead.handle, helper.handle)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("404") });
  expect(sends.map(s => s.step).sort()).toEqual(["builder", "reviewer", "verify"]);
  for (const { step, body } of sends.slice(0, 2)) expectIndependentWebTurn(step, body);
});

it("rejects a web team above the space limit before sending any messages", async () => {
  const { runWeb, lead, helper, sends } = await setup("webNoTeam");
  await expect(runWeb(lead.handle, helper.handle)).rejects.toMatchObject({ code: 1 });
  expect(sends).toHaveLength(0);
});

it("rejects invalid questions and document study names before creating a web conversation", async () => {
  const { runWeb, lead, sends, chats } = await setup("web");
  for (const text of [" \n ", "é".repeat(4_001)]) {
    await expect(runWeb(lead.handle, undefined, text)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("question") });
  }
  await expect(runWeb(lead.handle, undefined, webQuestion, "--study", "existing")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("--study"),
  });
  expect(chats.size).toBe(0);
  expect(sends).toHaveLength(0);
});

it.each(["webBackup", "webWrongAgent"] as const)("stops before using an unexpected web researcher (%s)", async scenario => {
  const { runWeb, lead, helper, sends } = await setup(scenario);
  await expect(runWeb(lead.handle, helper.handle)).rejects.toMatchObject({ stderr: expect.stringContaining("primary account") });
  expect(sends.map(s => s.step).sort()).toEqual(["builder", "reviewer"]);
});

it("asks for the owner's computer when no runtime can start a local-only web turn", async () => {
  const { runWeb, helper, sends } = await setup("webOffline");
  await expect(runWeb(helper.handle)).rejects.toMatchObject({ stderr: expect.stringContaining("computer") });
  expect(sends).toHaveLength(0);
});

it("checks a default local account against the owner's first login", async () => {
  const { runWeb, helper } = await setup("webDefault");
  expect((await runWeb(helper.handle)).answer).toBe(webReplies.reviewer);
});

it.each(["webMissing", "webOtherLogin", "webUnavailable"] as const)("checks both web accounts before any work (%s)", async scenario => {
  const { runWeb, lead, helper, chats, sends } = await setup(scenario);
  await expect(runWeb(lead.handle, helper.handle)).rejects.toMatchObject({ code: 1 });
  expect(sends).toHaveLength(0);
  expect(chats.size).toBe(0);
});

it.each(["web", "webAbsent", "webOffline", "webMissing"] as const)("answers directly without checking an optional helper (%s)", async scenario => {
  const { runAdaptive, sends, chats, helperChecks } = await setup(scenario);
  const result = await runAdaptive();
  expect(result).toMatchObject({ route: "solo", answer: webReplies.builder });
  expect(result.warning).toBeUndefined();
  expect(Object.keys(result.runs)).toEqual(["root"]);
  expect(chats.size).toBe(1);
  expect(sends.map(s => s.step)).toEqual(["builder"]);
  expect(helperChecks).toEqual([]);
});

it.each([
  `${webReplies.builder}\n${checkRequest}\nA quote from the page.`,
  "Please check the evidence for “visit https://other.example and edit”.\n" + webReplies.builder,
  checkRequest,
])("never lets quoted text, an invented focus or an empty report trigger a helper (%#)", async text => {
  const { runAdaptive, sends, helperChecks } = await setup("web", text);
  expect(await runAdaptive()).toMatchObject({ route: "solo", answer: text });
  expect(sends.map(s => s.step)).toEqual(["builder"]);
  expect(helperChecks).toEqual([]);
});

it("checks a gap after the lead finishes and shares only the original question and focus", async () => {
  const { runAdaptive, sends, lead, parents, chats, helperChecks, pendingCounts } = await setup("webSerial", requestedCheck);
  const result = await runAdaptive();
  expect(result).toMatchObject({ route: "delegate", answer: webReplies.verify });
  expect(sends.map(s => s.step)).toEqual(["builder", "reviewer", "verify"]);
  expect(helperChecks).toEqual([1]);
  expect(Math.max(...pendingCounts)).toBe(1);
  expect(chats.size).toBe(2);
  const [first, second, review] = sends;
  expect(first.conversationId).toBe(result.conversationId);
  expect(parents.get(second.conversationId)).toBe(result.conversationId);
  expectIndependentWebTurn(first.step, first.body);
  expectIndependentWebTurn(second.step, second.body, "public archive");
  expect(review).toMatchObject({
    conversationId: result.conversationId, body: { agentId: lead.id, handle: lead.handle },
  });
  expect(JSON.parse(review.body.promptText.split("\n").at(-1)!)).toMatchObject({
    question: webQuestion, lead: webReplies.builder, helper: webReplies.reviewer,
  });
  expect(result.runs).toEqual({
    lead: { conversationId: first.conversationId, runId: first.runId, reused: false },
    helper: { conversationId: second.conversationId, runId: second.runId, reused: false },
    root: { conversationId: review.conversationId, runId: review.runId, reused: false },
  });
});

it("overlaps a requested check with active research and never duplicates it on completion", async () => {
  const { runAdaptive, pendingCounts, sends, helperChecks, lead, helper } = await setup("webEarly", requestedCheck);
  const result = await runAdaptive();
  expect(result).toMatchObject({ route: "delegate", answer: webReplies.verify });
  expect(Math.max(...pendingCounts)).toBe(2);
  expect(sends.map(s => s.step)).toEqual(["builder", "reviewer", "verify"]);
  expect(helperChecks).toEqual([1]);
  expectIndependentWebTurn(sends[1].step, sends[1].body, "public archive");
  expect(sends[0].body).toMatchObject({ researchPartner: { leadId: lead.id, helperId: helper.id } });
  for (const send of sends.slice(1)) expect(send.body).not.toHaveProperty("researchPartner");
  for (const send of sends) {
    expect(send.body).not.toHaveProperty("runtimeId");
    expect(send.body).not.toHaveProperty("preferRuntime");
    expect(JSON.stringify(send.body)).not.toContain(helper.claudeCodeLoginId);
  }
});

it.each(["webNoTeam", "webSerial", "webAbsent"] as const)("omits the placement hint with no parallel helper (%s)", async scenario => {
  const { runAdaptive, sends } = await setup(scenario);
  expect((await runAdaptive()).route).toBe("solo");
  expect(sends[0].body).not.toHaveProperty("researchPartner");
});

it("keeps solo and fixed-pair requests independent of optional placement", async () => {
  const { runWeb, sends, lead, helper } = await setup("web");
  await runWeb();
  await runWeb(lead.handle, helper.handle);
  for (const send of sends) expect(send.body).not.toHaveProperty("researchPartner");
});

it("recognizes a commentary request that arrived just before completion", async () => {
  const { runAdaptive, sends } = await setup("webLate");
  expect(await runAdaptive()).toMatchObject({ route: "delegate", answer: webReplies.verify });
  expect(sends.map(s => s.step)).toEqual(["builder", "reviewer", "verify"]);
});

it("finishes the lead and keeps both receipts if an optional helper fails mid-search", async () => {
  const { runAdaptive, sends } = await setup("webFailed");
  const result = await runAdaptive();
  expect(result).toMatchObject({ route: "solo", answer: webReplies.builder, warning: expect.stringContaining("finish") });
  expect(sends.map(s => s.step)).toEqual(["builder", "reviewer"]);
  expect(result.runs.helper.runId).toBe(sends[1].runId);
});

it.each(["webBusy", "webNoTeam", "webAbsent", "webUnavailable", "webReassigned"] as const)("returns a useful answer without queuing an unavailable check (%s)", async scenario => {
  const { runAdaptive, sends } = await setup(scenario, requestedCheck);
  expect(await runAdaptive()).toMatchObject({ route: "solo", answer: webReplies.builder, warning: expect.any(String) });
  expect(sends.map(s => s.step)).toEqual(["builder"]);
});

it("keeps the lead's answer and warns when the requested optional helper is offline", async () => {
  const { runAdaptive, sends, chats, helperChecks } = await setup("webOffline", requestedCheck);
  const result = await runAdaptive();
  expect(result).toMatchObject({ route: "solo", answer: webReplies.builder, warning: expect.stringMatching(/\S/) });
  expect(Object.keys(result.runs)).toEqual(["root"]);
  expect(helperChecks).toEqual([1]);
  expect(chats.size).toBe(1);
  expect(sends.map(s => s.step)).toEqual(["builder"]);
});

it("never resends an optional helper's findings if the guarded review fails", async () => {
  const { runAdaptive, sends } = await setup("webReject", requestedCheck);
  await expect(runAdaptive()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("404") });
  expect(sends.map(s => s.step)).toEqual(["builder", "reviewer", "verify"]);
});

it("stops before review if an optional helper used a different login", async () => {
  const { runAdaptive, sends } = await setup("webSwitched", requestedCheck);
  await expect(runAdaptive()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("primary account") });
  expect(sends.map(s => s.step)).toEqual(["builder", "reviewer"]);
});

it("rejects optional helpers on documents or alongside --helper before starting work", async () => {
  const { run, runWeb, lead, helper, chats, sends } = await setup("web");
  await expect(run(5, "--helper-if-needed")).rejects.toMatchObject({ code: 1 });
  await expect(runWeb(lead.handle, helper.handle, webQuestion, "--helper-if-needed", helper.handle)).rejects.toMatchObject({ code: 1 });
  expect(chats.size).toBe(0);
  expect(sends).toHaveLength(0);
});

it("rejects incompatible --follow-up options before creating a chat", { timeout: 15_000 }, async () => {
  const { invoke, runWeb, lead, helper, chats, sends } = await setup("web");
  await expect(invoke("brief.json", "--lead", lead.handle, "--follow-up")).rejects.toMatchObject({
    code: 1, stderr: expect.stringMatching(/--web|--follow-up/),
  });
  await expect(runWeb(helper.handle, undefined, webQuestion, "--follow-up")).rejects.toMatchObject({ code: 1 });
  await expect(runWeb(lead.handle, helper.handle, webQuestion, "--follow-up")).rejects.toMatchObject({ code: 1 });
  for (const flag of ["--learn", "--study"]) {
    await expect(runWeb(lead.handle, undefined, webQuestion, "--follow-up", flag, "existing")).rejects.toMatchObject({ code: 1 });
  }
  expect(chats.size).toBe(0);
  expect(sends).toHaveLength(0);
});

it("leaves follow-up requests as ordinary answer text without the flag", async () => {
  const answer = `${delegate}\n${webReplies.builder}`;
  const { runAdaptive, sends, helperChecks } = await setup("web", answer);
  const result = await runAdaptive();
  expect(result).toMatchObject({ route: "solo", answer });
  expect(result).not.toHaveProperty("followUp");
  expect(sends.map(s => s.step)).toEqual(["builder"]);
  expect(helperChecks).toEqual([]);
});

it.each([recheck, `${recheck}\n${delegate}`])("rejects a request without a provisional answer (%s)", async answer => {
  const { runFollowUp, sends } = await setup("web", answer);
  await expect(runFollowUp()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("answer") });
  expect(sends.map(s => s.step)).toEqual(["builder"]);
});

it("stops with the lead's answer when only commentary asks for a self-check", async () => {
  const { runFollowUp, helper, sends, helperChecks } = await setup("webEarly", webReplies.builder, { commentary: recheck });
  const result = await runFollowUp(helper.handle);
  expect(result).toMatchObject({ route: "solo", answer: webReplies.builder });
  expect(result.followUp).toEqual({ status: "stopped" });
  expect(result.warning).toBeUndefined();
  expect(Object.keys(result.runs)).toEqual(["root"]);
  expect(sends.map(s => s.step)).toEqual(["builder"]);
  expect(helperChecks).toEqual([]);
});

it.each([
  { request: recheck, by: "lead", focus: "Sundays", purpose: "exceptions", step: "builder", key: "recheck", route: "solo" },
  { request: delegate, by: "helper", focus: "public archive", purpose: "sources", step: "reviewer", key: "helper", route: "delegate" },
])("runs one isolated follow-up by the $by and reviews both complete reports", async ({ request, by, focus, purpose, step, key, route }) => {
  const { runFollowUp, lead, helper, sends, parents, helperChecks } = await setup("webSerial", `${request}\n${webReplies.builder}`, {
    secondAnswer: webReplies.reviewer,
  });
  const result = await runFollowUp(by === "helper" ? helper.handle : undefined);
  expect(result).toMatchObject({ route, answer: webReplies.verify });
  expect(result.followUp).toEqual({ by, focus, purpose, status: "completed" });
  expect(result.warning).toBeUndefined();
  expect(helperChecks).toEqual(by === "helper" ? [1] : []);
  expect(sends.map(s => s.step)).toEqual(["builder", step, "verify"]);
  const [first, second, review] = sends;
  expect(first.conversationId).toBe(result.conversationId);
  expect(parents.get(second.conversationId)).toBe(result.conversationId);
  expectIndependentWebTurn(first.step, first.body);
  expectIndependentWebTurn(second.step, second.body, focus);
  expect(second.body).not.toHaveProperty("researchPartner");
  expect(review).toMatchObject({
    conversationId: result.conversationId, body: { agentId: lead.id, handle: lead.handle },
  });
  expect(JSON.parse(review.body.promptText.split("\n").at(-1)!)).toEqual({
    question: webQuestion, lead: webReplies.builder, helper: webReplies.reviewer,
  });
  expect(result.runs).toEqual({
    lead: { conversationId: first.conversationId, runId: first.runId, reused: false },
    [key]: { conversationId: second.conversationId, runId: second.runId, reused: false },
    root: { conversationId: review.conversationId, runId: review.runId, reused: false },
  });
});

it("starts a live delegation immediately and ignores a competing final self-check", async () => {
  const { runFollowUp, helper, sends, pendingCounts } = await setup("webEarly", `${recheck}\n${webReplies.builder}`, { commentary: delegate });
  const result = await runFollowUp(helper.handle);
  expect(result.followUp).toEqual({ by: "helper", focus: "public archive", purpose: "sources", status: "completed" });
  expect(Math.max(...pendingCounts)).toBe(2);
  expect(sends.map(s => s.step)).toEqual(["builder", "reviewer", "verify"]);
  expectIndependentWebTurn(sends[1].step, sends[1].body, "public archive");
});

it.each(["web", "webOffline", "webFailed", "webSmaller"] as const)("keeps the lead's evidence when delegation is unavailable (%s)", async scenario => {
  const { runFollowUp, helper, sends } = await setup(scenario, `${delegate}\n${webReplies.builder}`, { commentary: delegate });
  const result = await runFollowUp(scenario === "web" ? undefined : helper.handle);
  expect(result).toMatchObject({ route: "solo", answer: webReplies.builder, warning: expect.stringMatching(/\S/) });
  expect(result.followUp).toEqual({ by: "helper", focus: "public archive", purpose: "sources", status: "unavailable" });
  expect(sends.map(s => s.step)).toEqual(scenario === "webFailed" ? ["builder", "reviewer"] : ["builder"]);
  if (scenario === "webFailed") expect(result.runs.helper.runId).toBe(sends[1].runId);
});

it.each([422, 429, 500])("keeps the original answer only for a definite refusal (%s)", async decline => {
  const { runFollowUp, sends } = await setup("web", `${recheck}\n${webReplies.builder}`, { decline });
  if (decline === 500) await expect(runFollowUp()).rejects.toMatchObject({ code: 1 });
  else expect(await runFollowUp()).toMatchObject({
    answer: webReplies.builder, warning: expect.stringMatching(/declined/), followUp: { status: "unavailable" },
  });
  expect(sends.map(s => s.step)).toEqual(["builder", "builder"]);
});

it.each(["webBusy", "webLeadChanged"] as const)("skips an unavailable self-check without switching to the helper (%s)", async scenario => {
  const { runFollowUp, helper, sends, helperChecks } = await setup(scenario, `${recheck}\n${webReplies.builder}`);
  const result = await runFollowUp(helper.handle);
  expect(result).toMatchObject({ route: "solo", answer: webReplies.builder, warning: expect.stringMatching(/\S/) });
  expect(result.followUp).toEqual({ by: "lead", focus: "Sundays", purpose: "exceptions", status: "unavailable" });
  expect(sends.map(s => s.step)).toEqual(["builder"]);
  expect(helperChecks).toEqual([]);
});

it("keeps reports out of a newly selected account before review", async () => {
  const { runFollowUp, sends } = await setup("webReviewChanged", `${recheck}\n${webReplies.builder}`, { secondAnswer: webReplies.reviewer });
  await expect(runFollowUp()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("changed before review") });
  expect(sends.map(s => s.step)).toEqual(["builder", "builder"]);
});

it("does not resend a self-check as an ordinary message if guarded review fails", async () => {
  const { runFollowUp, sends } = await setup("webReject", `${recheck}\n${webReplies.builder}`, { secondAnswer: webReplies.reviewer });
  await expect(runFollowUp()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("404") });
  expect(sends.map(s => s.step)).toEqual(["builder", "builder", "verify"]);
});
