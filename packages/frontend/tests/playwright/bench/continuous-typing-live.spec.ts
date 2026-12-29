import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

import { OWN_AI_SMALL_MODEL_ID } from "../../../src/ai/modelDefaults.js";
import {
  captureAuthenticatedSession,
  deleteDisposableTestUser,
  ensureRealDefaultCodexCredential,
  getControllerUrl,
  getSupabaseUrl,
  loginAsGuest,
  prepareStudio,
  purgeRealUserCredential,
  requestHostedRuntime,
  teardownPlaywrightProject,
} from "../utils/harness.js";
import { fiveMinuteRequests, runContinuousTypingBench, typingProfile, verifyTypingDeliveries } from "./continuousTypingBench.js";

function localOrigin(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("The live typing benchmark requires dedicated loopback origins.");
  }
  // Match browser controller requests in services/runtimeController/core.ts.
  if (url.protocol === "http:" && url.hostname === "127.0.0.1") url.hostname = "localhost";
  return url.origin;
}

function localController(token: string) {
  const origin = localOrigin(getControllerUrl());
  return async function api<T>(path: string, method = "GET", data?: object): Promise<T> {
    const response = await fetch(origin + path, {
      method, redirect: "error", body: data ? JSON.stringify(data) : undefined,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
    if (!response.ok) throw new Error(`Benchmark controller request failed (HTTP ${response.status}).`);
    return await response.json() as T;
  };
}

async function setupGroup(api: ReturnType<typeof localController>, userId: string, project: string, credentialId: string) {
  const profiles = await api<{ id: string; handle: string }[]>(`/me/agents?projectId=${encodeURIComponent(project)}`);
  const primary = profiles.find(agent => agent.handle === "octo");
  if (!primary) throw new Error("Missing the disposable default agent.");
  const personal = { credentialId, model: OWN_AI_SMALL_MODEL_ID };
  await api(`/me/agents/${encodeURIComponent(primary.id)}`, "PATCH", {
    ...personal, description: "UI designer for mobile apps.",
  });
  await api("/me/agents", "POST", {
    ...personal, handle: "sage", displayName: "Sage", provider: "openai", description: "Database engineer specializing in PostgreSQL.",
  });
  const chat = await api<{ conversationId: string }>(`/projects/${encodeURIComponent(project)}/conversations/blank`, "POST", {
    metadata: { ["instafy_conversation_routing_v1_" + userId]: {
      assistantEnabled: true, extraAgentHandles: ["sage"], updatedAt: new Date().toISOString(),
    } },
  });
  return chat.conversationId;
}

test.use({ trace: "off", video: "off", screenshot: "off" });

test.describe("Continuous typing with a personal subscription", () => {
  test.skip(process.env.PLAYWRIGHT_RUN_BENCH !== "1" || process.env.PLAYWRIGHT_LIVE_CONTINUOUS_TYPING !== "1",
    "Set PLAYWRIGHT_RUN_BENCH=1 and PLAYWRIGHT_LIVE_CONTINUOUS_TYPING=1 to spend subscription quota.");
  test.describe.configure({ timeout: 12 * 60_000, retries: 0 });

  let userId: string | null = null;
  let projectId: string | null = null;
  let credentialId: string | null = null;

  test.afterEach(async ({ page }) => {
    try {
      if (credentialId) await purgeRealUserCredential(page, credentialId);
    } finally {
      try {
        if (projectId) {
          await teardownPlaywrightProject(page, projectId, {
            source: "bench:continuous-typing", deleteExclusiveOrg: true,
          });
        }
      } finally {
        if (userId) await deleteDisposableTestUser(userId);
      }
    }
  });

  test("keeps the stream intact and delivers each intended thought once", async ({ page, baseURL }, info) => {
    const env = process.env;
    const profile = env.PLAYWRIGHT_CONTINUOUS_TYPING_PROFILE ?? "standard";
    const script = typingProfile(profile, env.PLAYWRIGHT_CONTINUOUS_TYPING_DURATION_MS);
    const nominalMs = script.reduce((ms, s) => ms + s.delay * s.phrases.join(s.separator ?? " ").length, 0);
    test.setTimeout(9 * 60_000 + nominalMs + script.length * 20_000);
    if (!baseURL || env.PLAYWRIGHT_EXTERNAL_STACK !== "1" || env.PLAYWRIGHT_EXTERNAL_BASE_URL ||
        env.PLAYWRIGHT_ALLOW_HOSTED_SUPABASE === "1" || env.DEV_PROVIDER_ENDPOINT ||
        env.PLAYWRIGHT_SKIP_CODEX === "1" || !existsSync(join(homedir(), ".codex", "auth.json"))) {
      throw new Error("Use the local BYOC stack and codex login described in docs/Onboarding-Benchmarking.md.");
    }
    localOrigin(baseURL);
    const controller = localOrigin(getControllerUrl());
    const supabase = localOrigin(getSupabaseUrl());
    if (controller !== localOrigin(env.VITE_CONTROLLER_URL || getControllerUrl()) ||
        supabase !== localOrigin(env.VITE_SUPABASE_URL || getSupabaseUrl())) {
      throw new Error("Studio and the test harness must use the same local services.");
    }

    page.setDefaultTimeout(45_000);
    userId = (await loginAsGuest(page)).disposableUserId;
    if (!userId) throw new Error("A fresh disposable guest is required.");
    const project = await prepareStudio(page, { waitForHostedRuntime: false });
    const session = await captureAuthenticatedSession(page);
    if (!project || session?.userId !== userId) throw new Error("Disposable Studio setup failed.");
    projectId = project;
    // The harness checks remote_dynamic and seeds the sanitized subscription
    // from Node. Never send the auth file through a browser or recorded request.
    const credential = await ensureRealDefaultCodexCredential(page).catch(() => {
      throw new Error("Failed to connect the local Codex subscription through the BYOC proxy.");
    });
    credentialId = credential.credentialId;
    if (!credential.created || !credential.isDefault || credential.kind !== "codex_auth_json") {
      throw new Error("Expected a fresh default subscription credential.");
    }
    await requestHostedRuntime(page, { projectId, timeoutMs: 180_000 });
    const api = localController(session.accessToken);
    if (profile === "group" || profile === "five-minute") {
      const chat = await setupGroup(api, userId, projectId, credentialId);
      const params = new URLSearchParams({ projectId, conversationId: chat });
      await page.goto("/studio?" + params, { waitUntil: "domcontentloaded" });
      await page.getByTestId("chat-input").waitFor();
    }
    await expect(page.getByTestId("chat-bubble-user")).toHaveCount(0);
    await page.getByTestId("composer-action-menu-trigger").click();
    await page.getByTestId("composer-action-menu-continuous-typing").click();

    const chats = new Set<string>();
    page.on("request", request => {
      const url = new URL(request.url());
      if (request.method() !== "POST" || url.origin !== controller) return;
      const match = url.pathname.match(/^\/conversations\/([\da-f-]+)\/(messages|send-intents)$/i);
      if (match) chats.add(match[1]);
    });
    const summary = await runContinuousTypingBench(page, controller, event => {
      if (event.type === "result") console.log(JSON.stringify(event.result));
    }, script);
    const save = (verification: Awaited<ReturnType<typeof verifyTypingDeliveries>> | null) =>
      writeFileSync(info.outputPath("continuous-typing.json"), JSON.stringify({
        profile, nominalMs, delays: script.map(s => s.delay), ...summary, verification,
      }, null, 2), { mode: 0o600 });
    save(null);
    const { scenarios, ...metrics } = summary;
    console.log(JSON.stringify(metrics));
    // Superseded checks may be canceled. At least one real decision must finish.
    expect(scenarios.some(s => s.checks > s.failedChecks)).toBe(true);
    if (profile === "five-minute" || profile === "sustained") {
      const [first] = script;
      const duration = first.delay * (first.phrases.join(first.separator ?? " ").length - 1);
      expect.soft(scenarios[0].typingMs).toBeGreaterThanOrEqual(duration - 100);
    }
    for (const scenario of scenarios) {
      expect.soft(scenario, scenario.id).toMatchObject({
        sequenceMatched: true, targetsMatched: true, isolated: true, timingValid: true, textIntact: true, focused: true,
        duplicates: 0, refusedSteers: 0, unconfirmed: 0, missed: 0, premature: 0, lostWords: 0,
      });
      expect.soft(scenario.retained, scenario.id).not.toBe(false);
      for (const timing of scenario.timings) {
        expect.soft(timing.previewMs, scenario.id).not.toBeNull();
        expect.soft(timing.dispatchMs, scenario.id).not.toBeNull();
        expect.soft(timing.ackMs, scenario.id).not.toBeNull();
      }
    }

    // Both direct and queued requests need their own successful run.
    // Steering updates a previously started run.
    const accepted = scenarios.flatMap(s => s.accepted);
    const expectedRuns = accepted.filter(a => a.channel !== "steer").length;
    expect(expectedRuns).toBeGreaterThan(0);
    expect(chats.size).toBe(1);
    const chat = [...chats][0];
    const grading = profile === "five-minute" ? fiveMinuteRequests : undefined;
    await expect.poll(async () => {
      const verification = await verifyTypingDeliveries(api, chat, accepted, grading);
      save(verification);
      const { total, completed, ordered } = verification;
      return { total, completed, ordered };
    }, { timeout: 180_000 }).toEqual({ total: expectedRuns, completed: expectedRuns, ordered: true });
    if (grading) {
      const result = await verifyTypingDeliveries(api, chat, accepted, grading);
      save(result);
      expect(result).toMatchObject({ ordered: true, inspected: grading.length, correct: grading.length });
    }
  });
});
