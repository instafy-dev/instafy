import { describe, expect, it } from "vitest";

import {
  continuousTypingScenarios, correctTypingAnswer, fiveMinuteRequests, fiveMinuteTypingScenario,
  recordTypingReceipt, summarizeTypingScenario, sustainedTypingScenarios, typingAttempt,
  typingProfile, verifyTypingDeliveries, waitForTypingToSettle, type TypingScenario,
} from "../bench/continuousTypingBench.js";

type Observation = Parameters<typeof summarizeTypingScenario>[1];
type Attempt = Observation["attempts"][number];

function receipt(text: string, key: string, channel: "messages" | "steer" = "messages"): Attempt {
  return { channel, text, key, sentAt: 3400, ackAt: 3500, status: 200, outcome: channel === "steer" ? "accepted" : "queued" };
}

function summarize(input: string | TypingScenario, attempts: Attempt[], draft = "", previews: Observation["previews"] = []) {
  const scenario = typeof input === "string" ? continuousTypingScenarios.find(s => s.id === input)! : input;
  return summarizeTypingScenario(scenario, {
    attempts, draft, previews, phase: "idle", focused: true, startedAt: 1000,
    keys: Array.from(scenario.phrases.join(scenario.separator ?? " "), (_, i) => 1000 + (i + 1) * 10),
  });
}

describe("continuous typing benchmark", () => {
  const first = "give me three colors in hex for a landing page";
  const second = "then pick the best one for a button";

  it("exercises unaddressed requests in both directions and the enabled main assistant", () => {
    const group = typingProfile("group");
    const unnamed = group.filter(s => s.id === "unnamed" || s.id === "reverse");
    expect(unnamed.map(s => s.targets)).toEqual([["octo", "sage"], ["sage", "octo"]]);
    for (const scenario of unnamed) {
      expect(scenario.phrases.join(scenario.separator)).not.toMatch(/[@.!?]/);
      const attempts = scenario.phrases.flatMap((phrase, i) => [
        typingAttempt("/projects/project/composer/decision", {
          prefix: phrase.slice(0, phrase.lastIndexOf(" ")), suffix: "", candidates: ["octo", "sage"], wholeRequest: false,
        }, 1500)!,
        { ...receipt(phrase, String(i)), target: scenario.targets![i] },
      ]);
      expect(summarize(scenario, attempts)).toMatchObject({
        isolated: true, sequenceMatched: true, targetsMatched: true, jointProbes: 0, jointChecks: 0, jointCheckStartMs: null,
      });
    }
    expect(group.find(s => s.id === "general")?.targets).toEqual(["octo"]);
    expect(summarize("colors", [{ channel: "decision", key: "a", sentAt: 1200, text: "help", outcome: "clarify" }]).failedChecks).toBe(0);
  });

  it("allows only exact word boundaries in a scripted joint check", () => {
    const scenario = typingProfile("group").find(s => s.semanticSplit)!;
    const [db, design] = scenario.phrases;
    const text = scenario.phrases.join(" ");
    const body = { prefix: text, suffix: "", candidates: ["octo — UI", "sage — Database"], wholeRequest: false };
    const reply = { decision: "send", prefix: db, recipient: 1 };
    const check = (input: Partial<Parameters<typeof typingAttempt>[1]> = {}, result = reply) => {
      const attempt = typingAttempt("/projects/project/composer/decision", { ...body, ...input }, 1600)!;
      recordTypingReceipt(attempt, 200, result, 2400);
      return attempt;
    };
    const deliveries = [{ ...receipt(db, "a"), target: "sage" }, { ...receipt(design, "b"), target: "octo" }];
    const result = summarize(scenario, [check(), ...deliveries]);
    expect(result).toMatchObject({ sequenceMatched: true, targetsMatched: true, isolated: true, jointChecks: 1 });
    for (const change of [
      { wholeRequest: true }, { wholeRequest: undefined }, { candidates: undefined }, { candidates: ["octo"] },
      { prefix: db, suffix: " " + design }, { suffix: " private" }, { recent: "private" }, { prefix: text.slice(0, -1) },
      { prefix: db + " unrelated thou" }, { prefix: db + " private thought" }, { prefix: text + " private" },
    ]) {
      const invalid = summarize(scenario, [check(change), ...deliveries]);
      expect(invalid).toMatchObject({ isolated: false, sequenceMatched: false });
      expect(JSON.stringify(invalid)).not.toContain("private");
    }
    expect(summarize({ ...scenario, semanticSplit: false }, [check()]).isolated).toBe(false);
    const named = { ...scenario, phrases: [db, "@octo " + design] };
    expect(summarize(named, [check({ prefix: named.phrases.join(" ") })]).isolated).toBe(false);
    for (const attempts of [
      deliveries, [check(), check(), ...deliveries], [check(), ...deliveries.toReversed()],
      [check(), receipt(text, "joined")], [check({}, { ...reply, prefix: text }), ...deliveries],
      [check({}, { ...reply, recipient: 0 }), ...deliveries],
    ]) expect(summarize(scenario, attempts).sequenceMatched).toBe(false);
  });

  it("times the delivered joint cut separately from waits and superseded whole approvals", () => {
    const scenario = typingProfile("group").find(s => s.semanticSplit)!;
    const [db, design] = scenario.phrases;
    const probe = (words: number, sentAt: number, decision?: "whole" | "cut") => {
      const prefix = db + " " + design.split(" ").slice(0, words).join(" ");
      const attempt = typingAttempt("/projects/project/composer/decision", {
        prefix, suffix: "", candidates: ["octo", "sage"], wholeRequest: false,
      }, sentAt)!;
      recordTypingReceipt(attempt, 200, decision
        ? { decision: "send", recipient: 1, prefix: decision === "whole" ? prefix : db }
        : { decision: "wait" }, sentAt + 200);
      return attempt;
    };
    const stale = [probe(1, 1500), probe(2, 1800, "whole")];
    const cut = probe(4, 2100, "cut");
    const deliveries = [{ ...receipt(db, "a"), target: "sage" }, { ...receipt(design, "b"), target: "octo" }];
    expect(summarize(scenario, [...stale, cut, ...deliveries])).toMatchObject({
      sequenceMatched: true, isolated: true, jointProbes: 3, jointChecks: 1, jointCheckStartMs: 1100 - db.length * 10,
    });
    for (const attempts of [
      [...stale, ...deliveries], [cut], [{ ...cut, ackAt: 3500 }, ...deliveries],
      [cut, { ...deliveries[0], target: "octo" }, deliveries[1]],
    ]) expect(summarize(scenario, attempts)).toMatchObject({
      sequenceMatched: false, jointChecks: 0, jointCheckStartMs: null,
    });
  });

  it("types two specialists' requests for five minutes without pauses or editing typos", () => {
    const [stream] = typingProfile("five-minute");
    const input = stream.phrases.join(stream.separator);
    expect(stream).toBe(fiveMinuteTypingScenario);
    expect(stream.pause).toBeUndefined();
    expect(input).not.toMatch(/[.!?,\n]/);
    expect(input).toContain("trvael blog aobut rome use rome then @sage plese");
    expect(input).toContain("wiht 7 rows and 3 nulls give me teh nonnull coutn digits only then explain how that");
    expect(input.length * stream.delay).toBeGreaterThanOrEqual(300_000);
    expect(stream.phrases).toHaveLength(24);
    expect(new Set(stream.phrases).size).toBe(24);
    expect(stream.targets?.slice(0, 7)).toEqual(["octo", "sage", "octo", "octo", "sage", "sage", "octo"]);
    expect(typingProfile("five-minute", "150000")[0].delay).toBe(80);
    expect(stream.delay).toBe(160);
    expect(() => typingProfile("group", "invalid")).toThrow();
    expect(() => typingProfile("standard", "-1")).toThrow();
    expect(() => typingProfile("typo")).toThrow();
  });

  it("reads a queued request and a retried steer only from exact controller receipts", () => {
    const metadata = { agentSelection: { active: ["octo", "sage"], mentions: ["octo"] }, clientMessageId: "one" };
    const direct = typingAttempt("/conversations/chat/messages", { promptText: first, metadata }, 100)!;
    recordTypingReceipt(direct, 200, { status: "queued", runId: "run" }, 200);
    expect(direct).toMatchObject({ text: first, target: "octo", key: "one", outcome: "queued" });
    const path = "/conversations/chat/send-intents";
    const body = {
      mode: "queue", request: { promptText: second, metadata }, clientSendId: "two", targetAgentHandles: ["octo"],
    };
    const intent = typingAttempt(path, body, 300)!;
    const queued = { requestedMode: "queue", appliedMode: "queue", clientSendId: "two", state: "queued", queueEntry: { id: "q" } };
    recordTypingReceipt(intent, 200, queued, 400);
    expect(intent).toMatchObject({ channel: "queue", text: second, target: "octo", key: "two", outcome: "queued" });
    expect(summarize("colors", [direct, intent]).sequenceMatched).toBe(true);
    for (const change of [{ clientSendId: "wrong" }, { appliedMode: "steer" }, { state: "failed" }, { queueEntry: {} }]) {
      const bad = typingAttempt(path, body, 300)!;
      recordTypingReceipt(bad, 200, { ...queued, ...change }, 400);
      expect(summarize("colors", [direct, bad]).unconfirmed).toBe(1);
    }
    expect(typingAttempt(path, { ...body, targetAgentHandles: ["sage"] }, 300)?.target).toBeUndefined();
    const steer = () => typingAttempt(path, { ...body, mode: "steer", expectedActiveJobId: "job" }, 300)!;
    const applied = {
      requestedMode: "steer", appliedMode: "steer", clientSendId: "two", state: "applied",
      runId: "run", jobId: "job", messageId: "message",
    };
    const pending = steer();
    recordTypingReceipt(pending, 200, { ...applied, state: "pending" }, 400);
    expect(summarize("colors", [direct, pending]).unconfirmed).toBe(1);
    const retry = steer();
    recordTypingReceipt(retry, 200, applied, 500);
    expect(summarize("colors", [direct, pending, retry])).toMatchObject({ sequenceMatched: true, duplicates: 0 });
    for (const change of [{ requestedMode: "queue" }, { jobId: "other" }, { messageId: "" }, { runId: "" }]) {
      const bad = steer();
      recordTypingReceipt(bad, 200, { ...applied, ...change }, 400);
      expect(summarize("colors", [direct, bad]).unconfirmed).toBe(1);
    }
    const ended = steer();
    recordTypingReceipt(ended, 409, { code: "no_active_job" }, 400);
    expect(summarize("colors", [direct, ended])).toMatchObject({ refusedSteers: 1, unconfirmed: 0 });
  });

  it("grades strict short responses including the corrected count and a four-word Rome headline", () => {
    const headline = fiveMinuteRequests[0].expected;
    const count = fiveMinuteRequests[5].expected;
    expect(correctTypingAnswer(headline, "All Roads Lead Rome")).toBe(true);
    expect(correctTypingAnswer(headline, "All Roads Lead Paris")).toBe(false);
    expect(correctTypingAnswer(headline, "Rome beckons you")).toBe(false);
    expect(correctTypingAnswer(count, "The non-null count drops from 4 to 3.")).toBe(true);
    expect(correctTypingAnswer(count, "One more null makes the nonnull count 3.")).toBe(true);
    expect(correctTypingAnswer(count, "One more null makes the nonnull count 4.")).toBe(false);
    expect(correctTypingAnswer(count, "One more null makes the null count 3.")).toBe(false);
    expect(correctTypingAnswer(count, "It drops from four to three.")).toBe(true);
    expect(correctTypingAnswer(count, "The count drops from **4** to **3**.")).toBe(true);
    expect(correctTypingAnswer(count, "The count drops from 9 to 3.")).toBe(false);
    expect(correctTypingAnswer(count, "It drops from 4 to 2.")).toBe(false);
    expect(correctTypingAnswer(count, "It increases to 3.")).toBe(false);
    expect(correctTypingAnswer(count, "3")).toBe(false);
    expect(correctTypingAnswer("ffffff", "`FFFFFF`")).toBe(true);
    expect(correctTypingAnswer("ffffff", "#ffffff")).toBe(false);
    expect(correctTypingAnswer("4", "3 or 4")).toBe(false);
    expect(correctTypingAnswer("#0000ff", "0000ff")).toBe(false);
  });

  it("verifies every scripted result against its own question even when replies arrive in reverse order", async () => {
    const accepted = fiveMinuteRequests.map(q => ({ text: q.phrase, target: q.target, channel: "queue" }));
    const runs = accepted.map((q, i) => ({ id: String(i), status: "success", metadata: { agent: { handle: q.target } } }));
    const user = accepted.map((q, i) => ({
      role: "user", runId: runs[i].id, content: q.text, createdAt: new Date(i * 1000).toISOString(),
    }));
    const samples = [
      "Rome Beyond the Guidebooks", "3", "000000", "FFFFFF", "4", "The count drops from 4 to 3.",
      "#00FF00", "13", "font-size", "DISTINCT", "DMT", "69", "rem", "MAX", "#FF0000", "32", "320",
      "HAVING", "a", "12", "background-color", "6", "#0000FF", "MIN",
    ];
    const assistant = samples.map((content, i) => ({ ...user[i], role: "assistant", content }));
    const read = () => verifyTypingDeliveries(async <T,>(path: string) => (
      path.endsWith("/runs") ? runs : { messages: [...assistant.toReversed(), ...user], nextCursor: null }
    ) as T, "chat", accepted, fiveMinuteRequests);
    expect(await read()).toMatchObject({ ordered: true, inspected: 24, correct: 24 });
    [assistant[1].runId, assistant[4].runId] = [assistant[4].runId, assistant[1].runId];
    expect(await read()).toMatchObject({ ordered: true, inspected: 24, correct: 22 });
  });

  it("inspects actual final answers by run, ignoring commentary, hidden messages and tool output", async () => {
    const key = fiveMinuteRequests.slice(1, 3);
    const accepted = key.map(({ phrase, target }) => ({ text: phrase, target }));
    const runs = key.map(({ target }) => ({ id: target, status: "success", metadata: { agent: { handle: target } } }));
    const users = key.map(({ phrase, target }) => ({ role: "user", content: phrase, runId: target, createdAt: "2026-01-01" }));
    const answers = key.map(({ expected, target }) => ({
      role: "assistant", content: String(expected), runId: target, createdAt: "2026-01-02",
      metadata: { agent: { handle: target }, messageType: "status", details: { kind: "agent_message" } },
    }));
    const noise = [
      { kind: "agent_job_thread" }, { messageType: "mcp_tool_call" }, { presentation: { hidden: true } },
      { details: { event: { item: { phase: "commentary" } } } },
    ].map(metadata => ({ ...answers[0], metadata, content: "private" }));
    const read = async () => verifyTypingDeliveries(async <T,>(path: string) => (
      path.endsWith("/runs") ? runs : { messages: [...users, ...noise, ...answers.toReversed()], nextCursor: null }
    ) as T, "chat", accepted, key);
    const result = await read();
    expect(result).toMatchObject({ ordered: true, inspected: 2, correct: 2, answers: [{ actual: "3" }, { actual: "000000" }] });
    expect(JSON.stringify(result)).not.toContain("private");
    answers[0].content = "private arbitrary answer";
    const wrong = await read();
    expect(wrong).toMatchObject({ inspected: 2, correct: 1 });
    expect(JSON.stringify(wrong)).not.toContain("private");
    answers[0].content = "3";
    answers[0].metadata.agent.handle = "octo";
    expect(await read()).toMatchObject({ inspected: 1, correct: 1 });
    answers[0].metadata.agent.handle = "sage";
    answers.push(answers[0]);
    expect(await read()).toMatchObject({ inspected: 1, correct: 1 });
    answers.pop();
    answers.shift();
    expect(await read()).toMatchObject({ inspected: 1, correct: 1 });
    runs[1].status = "failed";
    expect(await read()).toMatchObject({ inspected: 0, correct: 0 });
  });

  it("keeps observing a single slow steer through receipt and leaves held drafts alone", async () => {
    const phases = ["checking", "pending", "sending", "sending", "sent", "idle", "held"];
    let elapsed = 0;
    const observe = () => waitForTypingToSettle(async () => phases.shift() ?? null, async ms => { elapsed += ms; });
    await observe();
    expect(phases).toEqual(["held"]);
    await observe();
    expect(elapsed).toBe(1250);
  });

  it("types the long stream continuously across many turns before observing the result", () => {
    const [long] = sustainedTypingScenarios;
    expect(long.phrases.length).toBeGreaterThanOrEqual(20);
    const content = long.phrases.join(" ");
    expect(content.startsWith(long.pause!.after)).toBe(true);
    expect(content.length * long.delay).toBeGreaterThan(100_000);
    expect(content).not.toMatch(/[.!?]/);
    expect(new Set(long.phrases).size).toBe(long.phrases.length);
  });

  it.each([
    continuousTypingScenarios.find(s => s.id === "nonstop")!,
    sustainedTypingScenarios[0],
  ])("keeps the typed misspelling in both preview and delivery in $id", scenario => {
    const expected = scenario.phrases;
    const raw = expected[0];
    expect(raw).toContain("trvael");
    const rewritten = raw.replace("trvael", "travel");
    const messages = expected.map((phrase, i) => receipt(phrase, String(i), i ? "steer" : "messages"));
    const result = summarize(scenario, messages, "", [{ at: 2400, text: raw }]);
    expect(result).toMatchObject({ expected, sequenceMatched: true, textIntact: true, lostWords: 0, missed: 0 });
    expect(result.accepted.map(a => a.text)).toEqual(expected);
    expect(result.timings[0]).toMatchObject({
      phrase: raw, previewMs: 1400 - raw.length * 10, dispatchMs: 2400 - raw.length * 10, ackMs: 2500 - raw.length * 10,
    });
    for (const wrong of [rewritten, raw + " extra", raw.replace("title", "headline")]) {
      expect(summarize(scenario, messages, "", [{ at: 2400, text: wrong }]).timings[0].previewMs).toBeNull();
      expect(summarize(scenario, [receipt(wrong, "0"), ...messages.slice(1)])).toMatchObject({
        sequenceMatched: false, textIntact: false, missed: 1,
      });
    }
    expect(summarize(scenario, [messages[1], messages[0], ...messages.slice(2)])).toMatchObject({
      sequenceMatched: false, textIntact: false,
    });
    const changedRetry = [{ ...receipt(rewritten, "0", "steer"), outcome: "pending" }, receipt(raw, "0", "steer")];
    expect(summarize(scenario, [...changedRetry, ...messages.slice(1)]).sequenceMatched).toBe(false);
  });

  it("counts separator keystrokes and checks retained drafts verbatim", () => {
    const raw = "write a messge";
    const next = "make it shorter";
    const scenario = { id: "length", delay: 10, phrases: [raw, next], separator: " then " };
    const attempts = [receipt(raw, "a"), receipt(next, "b")];
    const result = summarize(scenario, attempts, "", [{ at: 1500, text: raw }, { at: 1800, text: next }]);
    const end = (raw + " then " + next).length * 10;
    expect(result.timings[0]).toMatchObject({ endMs: raw.length * 10, previewMs: 500 - raw.length * 10 });
    expect(result.timings[1]).toMatchObject({
      endMs: end, previewMs: 800 - end, dispatchMs: 2400 - end, ackMs: 2500 - end,
    });
    expect(summarize(scenario, [], raw + " then " + next)).toMatchObject({
      textIntact: true, lostWords: 0, missed: 2, sequenceMatched: false,
    });
    expect(summarize(scenario, attempts.slice(0, 1), next)).toMatchObject({
      textIntact: true, lostWords: 0, missed: 1, sequenceMatched: false,
    });
    const held = { ...scenario, retain: true, phrases: [raw] };
    expect(summarize(held, [], raw)).toMatchObject({ retained: true, textIntact: true, lostWords: 0 });
    expect(summarize(held, [], "write a message")).toMatchObject({ retained: false, textIntact: false });
    expect(summarize(held, [], raw + " ").retained).toBe(false);
  });

  it("checks drafts and allows only the same agent's verbatim recent text", () => {
    const raw = "write a trvael blog";
    const rewritten = "write a travel blog";
    const phrases = ["@north " + raw, "try it again", "inspect the schema"];
    const targets = ["north", "north", "south"];
    const scenario = { id: "private", delay: 10, phrases, targets };
    const check = (text: string, recent?: string, suffix?: string) => summarize(scenario, [
      { channel: "decision", key: "check", text, recent, suffix, sentAt: 1300 },
    ]).isolated;
    expect(check(raw)).toBe(true);
    expect(check(rewritten)).toBe(false);
    expect(check(phrases[1], raw)).toBe(true);
    expect(check(phrases[1], rewritten)).toBe(false);
    expect(check(raw, undefined, " then " + phrases[2])).toBe(false);
    for (const leak of [raw, rewritten, "unrelated-private-data", "trvael blog"]) {
      expect(check(phrases[2], leak)).toBe(false);
    }
  });

  it("checks roster hints against confirmed recipients and counts them without reporting private text", () => {
    const phrases = ["@octo pick red", "@octo pick   blue", "@sage why are   joins slow", "would caching help here"];
    const targets = ["octo", "octo", "sage", "sage"];
    const scenario = { id: "continuity", delay: 10, phrases, targets };
    const candidates = ["octo — private-profile", "sage — Database"];
    const earlier = phrases.slice(0, 2).map((text, i) => ({ ...receipt(text, String(i)), target: "octo" }));
    const latest = { ...receipt(phrases[2], "2"), target: "sage", responseAt: 3550, ackAt: 3650 };
    const observe = (recent?: string, changes: Partial<Attempt> = {}, roster = candidates) => summarize(scenario, [
      ...earlier, { ...latest, ...changes }, typingAttempt("/projects/project/composer/decision", {
        prefix: phrases[3], candidates: roster, recent,
      }, 3600)!,
    ]);
    const last = "Last recipient #1: why are joins slow";
    const both = "Last recipient #1 (active): why are joins slow\nActive #0: pick blue";
    expect(observe()).toMatchObject({ isolated: true, rosterChecks: 1, continuityChecks: 0 });
    expect(observe(last).isolated).toBe(true);
    expect(observe(both)).toMatchObject({ isolated: true, rosterChecks: 1, continuityChecks: 1 });
    expect(observe(last, {}, [...candidates].reverse()).isolated).toBe(false);
    expect(observe(last, { responseAt: 3700 }).isolated).toBe(false);
    expect(observe(last, { outcome: "pending" }).isolated).toBe(false);
    expect(observe(last, { target: "octo" }).isolated).toBe(false);
    for (const invalid of [
      "Last recipient #0: pick blue", "Last recipient #1: @sage why are joins slow",
      last + "\nActive #0: pick red", both + "\nActive #0: pick blue", last + "\nprivate-data",
    ]) {
      const result = observe(invalid);
      expect(result.isolated).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-");
    }
  });

  it("allows only roster decisions to use bounded topic excerpts without splitting a surrogate pair", () => {
    const excerpt = "x".repeat(99);
    const phrases = ["@sage " + excerpt + "🐙rest", "explain that"];
    const scenario = { id: "long", delay: 10, phrases, targets: ["sage", "sage"] };
    const recent = "Last recipient #0: " + excerpt;
    const check = (hint: string, candidates?: string[]) => summarize(scenario, [
      { ...receipt(phrases[0], "1"), target: "sage" },
      typingAttempt("/projects/project/composer/decision", { prefix: phrases[1], candidates, recent: hint }, 3600)!,
    ]).isolated;
    expect(check(recent, ["sage", "octo"])).toBe(true);
    expect(check(recent + "🐙", ["sage", "octo"])).toBe(false);
    expect(check(recent)).toBe(false);
  });

  it("measures a joined correction against the whole original preview", () => {
    const raw = "write a trvael guide";
    const correction = "no i meant a blog";
    const scenario = { id: "joined", delay: 10, phrases: [raw, correction], allowJoined: true };
    const typed = raw + " " + correction;
    const result = summarize(scenario, [receipt(typed, "id")], "", [{ at: 1800, text: typed }]);
    expect(result).toMatchObject({
      expected: [typed], sequenceMatched: true, textIntact: true,
      timings: [{ phrase: typed, previewMs: 800 - typed.length * 10, ackMs: 2500 - typed.length * 10 }],
    });
  });

  it("checks all attempts against recipient order and counts the first steer per run", () => {
    const phrases = ["choose blue", "choose", "use teal", "go darker"];
    const targets = ["north", "south", "north", "south"];
    const attempts = phrases.map((phrase, index) => ({
      ...receipt(phrase, String(index), index === 0 ? "messages" : "steer"),
      target: targets[index], run: index === 2 ? "private-run-one" : "private-run-two",
    }));
    const observe = () => summarizeTypingScenario({ id: "group", delay: 10, phrases, targets }, {
      attempts, draft: "", phase: "idle", focused: true, startedAt: 1000, previews: [],
      keys: Array.from(phrases.join(" "), (_, i) => 1000 + (i + 1) * 10),
    });
    const result = observe();
    expect(result.targetsMatched).toBe(true);
    expect(result.timings.map(t => t.firstSteer)).toEqual([false, true, true, false]);
    expect(result.timings[1].endMs).toBe(180);
    attempts.unshift({ ...attempts[1], target: "private-name", outcome: "pending" });
    expect(observe().targetsMatched).toBe(false);
    expect(JSON.stringify(observe())).not.toContain("private-");
  });

  it("checks drafts and recent context for cross-recipient leaks without printing either", () => {
    const phrases = ["redesign the sidebar", "review the SQL query"];
    const targets = ["octo", "sage"];
    const check: Attempt = { channel: "decision", text: phrases[1], key: "check", sentAt: 1250 };
    const observe = (changes: Partial<Attempt>) => summarizeTypingScenario({
      id: "group", delay: 10, phrases, targets, separator: " then ",
    }, {
      attempts: [{ ...check, ...changes }, ...phrases.map((text, i) => ({ ...receipt(text, String(i)), target: targets[i] }))],
      draft: "", phase: "idle", focused: true, startedAt: 1000, previews: [],
      keys: Array.from(phrases.join(" then "), (_, i) => 1000 + (i + 1) * 10),
    });
    expect(observe({})).toMatchObject({ sequenceMatched: true, targetsMatched: true, isolated: true, textIntact: true });
    expect(observe({ recent: phrases[0] }).isolated).toBe(false);
    expect(observe({ text: phrases[0], suffix: " then " + phrases[1] }).isolated).toBe(false);
  });

  it("verifies the order and recipients of persisted inputs across controller pages", async () => {
    const accepted = [{ text: "one", target: "octo" }, { text: "two", target: "sage" }];
    const api = async <T,>(path: string) => {
      if (path.endsWith("/runs")) return accepted.map(row => ({
        id: row.target, metadata: { agent: { handle: row.target } }, status: "success",
      })) as T;
      const older = path.includes("&cursor=earlier");
      const content = older ? "one" : "two";
      return { nextCursor: older ? null : "earlier", messages: [
        { role: "user", runId: older ? "octo" : "sage", content, createdAt: older ? "2026-01-01" : "2026-01-02" },
        { role: "assistant", content: "private" },
      ] } as T;
    };
    expect(await verifyTypingDeliveries(api, "chat", accepted)).toEqual({ total: 2, completed: 2, ordered: true });
    expect((await verifyTypingDeliveries(api, "chat", accepted.toReversed())).ordered).toBe(false);
    expect((await verifyTypingDeliveries(api, "chat", [accepted[0], { text: "two", target: "octo" }])).ordered).toBe(false);
  });

  it("allows another agent to start ahead of a queue while checking each queue in order", async () => {
    const accepted = [
      { text: "joins", target: "sage", channel: "messages" },
      { text: "cache", target: "sage", channel: "queue" },
      { text: "cost", target: "sage", channel: "queue" },
      { text: "colour", target: "octo", channel: "messages" },
    ];
    const read = (order: number[]) => verifyTypingDeliveries(async <T,>(path: string) => {
      if (path.endsWith("/runs")) return accepted.map(({ target }, id) => ({
        id: String(id), status: "success", metadata: { agent: { handle: target } },
      })) as T;
      return { nextCursor: null, messages: order.map((id, i) => ({
        role: "user", runId: String(id), content: accepted[id].text, createdAt: "2026-01-0" + (i + 1),
      })) } as T;
    }, "chat", accepted);
    expect((await read([0, 3, 1, 2])).ordered).toBe(true);
    expect((await read([0, 3, 2, 1])).ordered).toBe(false);
    expect((await read([3, 0, 1, 2])).ordered).toBe(false);
  });

  it("measures each thought from its own final keystroke and counts retry receipts once", () => {
    const steer = receipt(second, "b", "steer");
    const result = summarize("colors", [
      receipt(first, "a"), { ...steer, sentAt: 2100, ackAt: 2380, outcome: "pending" }, steer, steer,
    ], "", [{ text: first, at: 1800 }]);
    expect(result).toMatchObject({
      sequenceMatched: true, duplicates: 0, unconfirmed: 0, deliveryAttempts: 4, lostWords: 0, textIntact: true,
    });
    expect(result.timings[0]).toMatchObject({ previewMs: 800 - first.length * 10, ackMs: 2500 - first.length * 10 });
    const secondEnd = (first.length + 1 + second.length) * 10;
    expect(result.timings[1]).toMatchObject({ previewMs: null, dispatchMs: 1100 - secondEnd, ackMs: 2500 - secondEnd });
  });

  it("keeps a confirmed refusal distinct from an unknown delivery and times the accepted request", () => {
    const declined = { ...receipt(second, "b", "steer"), status: 409, outcome: "steer_refused", sentAt: 1900 };
    const accepted = receipt(second, "c");
    const result = summarize("colors", [receipt(first, "a"), declined, accepted]);
    expect(result).toMatchObject({ sequenceMatched: true, refusedSteers: 1, unconfirmed: 0, duplicates: 0 });
    expect(result.timings[1].dispatchMs).toBe(2400 - (first.length + second.length + 1) * 10);
    expect(summarize("colors", [receipt(first, "a"), { ...declined, outcome: "unavailable" }, accepted]))
      .toMatchObject({ refusedSteers: 0, unconfirmed: 1 });
  });

  it("separates duplicate delivery, premature cuts, missing words, rejected steers and repeated checks", () => {
    const check: Attempt = { channel: "decision", text: first, key: "snapshot", sentAt: 1200, ackAt: 1900, outcome: "send" };
    const result = summarize("colors", [
      check, { ...check, ackAt: undefined, outcome: undefined },
      receipt(first, "a"), receipt(first, "b"), receipt("then pick", "c"),
      { ...receipt(second, "d", "steer"), status: 409 },
    ]);
    expect(result).toMatchObject({
      sequenceMatched: false, duplicates: 1, premature: 1, missed: 1, unconfirmed: 1, textIntact: false,
      checks: 2, repeatedChecks: 1, failedChecks: 1, checkDurationsMs: [700],
    });
    expect(result.lostWords).toBeGreaterThan(0);
  });

  it.each(["cancel", "unfinished"])("counts %s as retained only if untouched and never dispatched", id => {
    const text = continuousTypingScenarios.find(s => s.id === id)!.phrases[0];
    expect(summarize(id, [], text)).toMatchObject({ retained: true, missed: 0 });
    expect(summarize(id, [], "")).toMatchObject({ retained: false, textIntact: false });
    expect(summarize(id, [receipt(text, "a")])).toMatchObject({ retained: false, premature: 1 });
  });

  it("accepts either correction timing and never emits arbitrary network or draft content", () => {
    const paris = "give me a one line description of paris";
    const tokyo = "no i meant tokyo";
    expect(summarize("late-correction", [receipt(paris + " " + tokyo, "a")]).sequenceMatched).toBe(true);
    const early = { ...receipt(paris, "a"), sentAt: 1400 };
    expect(summarize("late-correction", [early, receipt(tokyo, "b", "steer")]).sequenceMatched).toBe(true);
    const pending = { ...early, channel: "steer" as const, outcome: "pending" };
    expect(summarize("late-correction", [pending, receipt(paris, "a", "steer"), receipt(tokyo, "b", "steer")])
      .sequenceMatched).toBe(true);
    expect(summarize("late-correction", [receipt(paris, "a"), receipt(tokyo, "b", "steer")]))
      .toMatchObject({ sequenceMatched: false, premature: 1 });
    const secret = "unrelated-private-data";
    const redacted = summarize("colors", [receipt(secret, secret)], secret, [{ text: secret, at: 1100 }]);
    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(redacted.accepted[0].text).toBeNull();
    expect(redacted.draft).toBeNull();
  });
});
