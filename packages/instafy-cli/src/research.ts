import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ControllerApiError, requestControllerApiJson } from "./api.js";
import { resolveControllerUrl } from "./config.js";
import { readResearchHint, researchScope } from "./research-history.js";
import {
  checkWebReceipt, discoveryPrompt, followUpPrompt, liveFocus, prepareWebAccounts, webCheck, webQuestion, webReviewPrompt,
  type WebCheck,
} from "./research-web.js";
import { researchReply, ResearchRunFailed } from "./chat.js";
import { isUuid } from "./conversations.js";
import { resolveSpaceId } from "./space-id.js";
import { resolveRuntimeControllerCredential } from "./runtime-controller-binding.js";
import {
  decisionPrompt, expandBranch, legacyPlanPrompt, parseDecision, parsePlan, readBrief, subdivision,
  taskPrompt, withVerification, type Decision, type Task, type TeamRoute,
} from "./research-plan.js";

type Options = {
  lead: string; helper?: string; helperIfNeeded?: string; project?: string; study?: string; web?: boolean;
  followUp?: boolean;
  accessToken?: string; controllerUrl?: string; json?: boolean; learn?: string;
};
type Profile = { id: string; handle: string; provider: string; credentialId?: string; claudeCodeLoginId?: string; updatedAt?: string };
type Capacity = { idleRuntimes: number; readyRuntimes: number; teamWorkerSlotsAvailable: number };
type Settings = { maxAgentsPerPlan: number; maxConcurrentAgents: number };
type Receipt = { conversationId: string; runId: string; reused: boolean };
type Work = { id: string; promptText: string; helper: boolean; revisions: string[] };

const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function uuid(value: unknown): string {
  if (typeof value !== "string" || !isUuid(value)) throw new Error("Missing or invalid research ID.");
  return value;
}

// Only opaque IDs and initial prompt flags live in this journal. A stopped
// coordinator can reattach without persisting credentials, prompts or replies.
function journal(directory: string) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  function checked(key: string, value: unknown) {
    if (key !== "advice" && key !== "recheck") return uuid(value);
    if (value !== "on" && value !== "off") throw new Error(`Missing or invalid research ${key} flag.`);
    return value;
  }
  function read(key: string) {
    try { return checked(key, fs.readFileSync(path.join(directory, key), "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }
  async function once(key: string, create: () => Promise<string>) {
    const saved = read(key);
    if (saved) return saved;
    const value = checked(key, await create());
    // Concurrent resumptions must converge on one chat before either sends.
    const temp = path.join(directory, randomUUID());
    fs.writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
    try { fs.linkSync(temp, path.join(directory, key)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally { fs.unlinkSync(temp); }
    return checked(key, read(key));
  }
  return { read, once };
}

export async function research(file: string, options: Options) {
  if (resolveRuntimeControllerCredential() || process.env.RUNTIME_ID) {
    throw new Error("Start research from your signed-in CLI outside an agent job.");
  }
  const web = !!options.web;
  if (options.followUp && (!web || options.helper !== undefined)) {
    throw new Error("Use --follow-up with --web. For an optional helper, use --helper-if-needed.");
  }
  if (options.learn !== undefined && (web || !options.helper || options.helperIfNeeded !== undefined)) {
    throw new Error("Use --learn with a document brief and --helper.");
  }
  const adaptive = options.helperIfNeeded !== undefined;
  if (adaptive && (!web || options.helper !== undefined)) {
    throw new Error("Use --helper-if-needed with --web and omit --helper.");
  }
  const brief = web ? { question: webQuestion(file, options.study), sources: {} } : readBrief(fs.readFileSync(file, "utf8"));
  const names = Object.keys(brief.sources);
  const space = resolveSpaceId(options.project, { missing: "Pass --space with your space ID." });
  const auth = { controllerUrl: resolveControllerUrl(options), accessToken: options.accessToken };
  const project = `/projects/${space}`;
  function get<T>(path: string, query?: string[]) {
    return requestControllerApiJson<T>({ ...auth, method: "GET", path, query });
  }
  function post<T>(path: string, jsonBody: unknown) {
    return requestControllerApiJson<T>({ ...auth, method: "POST", path, jsonBody });
  }
  const profiles = await get<Profile[]>("/me/agents", [`projectId=${space}`]);
  function select(handle: string, optional = false) {
    const bare = handle.replace(/^@/, "").toLowerCase();
    const profile = profiles.find(agent => agent.handle === bare);
    if (!/^[a-z0-9][a-z0-9_-]{0,19}$/.test(bare)) throw new Error("Choose one of your saved agents.");
    if (!profile && optional) return;
    if (!profile) throw new Error("Choose one of your saved agents.");
    uuid(profile.id);
    return profile;
  }
  const lead = select(options.lead);
  const helper = adaptive ? select(options.helperIfNeeded!, true) : options.helper ? select(options.helper) : undefined;
  const optionalCheck = adaptive || !!options.followUp;
  const localSolo = web && !helper && !optionalCheck && lead.provider === "claude-code";
  if (!localSolo && (lead.provider === "claude-code" || !lead.credentialId)) {
    throw new Error("Choose a lead with a personal proxy connection.");
  }
  if (!adaptive && helper && helper.provider !== "claude-code" && !helper.credentialId) {
    throw new Error("Choose a helper with a personal connection.");
  }
  if (helper?.id === lead.id) throw new Error("Choose a distinct helper or omit --helper.");
  const settings = await get<Settings>(project + "/multi-agent-settings");
  const limit = Math.min(settings.maxAgentsPerPlan, settings.maxConcurrentAgents, 4);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Invalid space team limits.");
  if (web && !adaptive && helper && settings.maxAgentsPerPlan < 2) throw new Error("The space allows only one agent. Omit --helper.");
  if (web) await prepareWebAccounts(helper && !adaptive ? [lead, helper] : [lead], project, get);
  let check: WebCheck | undefined;
  let warning: string | undefined;
  const scope = options.learn === undefined ? undefined :
    researchScope(auth.controllerUrl, space, options.learn, lead, helper!);
  const episode = scope && digest(scope, brief);
  const hint = scope && limit > 1 ? readResearchHint(scope, episode!) : undefined;
  const study = web ? randomUUID() : digest("research-v1", auth.controllerUrl, space, options.study ?? "default",
    [lead, helper].map(p => p && [p.id, p.updatedAt]), brief.question, names,
    ...(scope ? [scope, hint] : []));
  const state = web ? {
    read: (_key: string) => undefined,
    once: async (_key: string, create: () => Promise<string>) => uuid(await create()),
  } : journal(path.join(os.homedir(), ".instafy", "research", study));
  // An in-flight job itself reduces idle capacity. A retry must reuse the
  // original prompt and message ID even if the free slot count has changed.
  const advice = hint && await state.once("advice", async () => {
    const cap = await get<Capacity>(project + "/agent-capacity");
    const counts = [cap.idleRuntimes, cap.readyRuntimes, cap.teamWorkerSlotsAvailable];
    return counts.every(n => Number.isInteger(n) && n >= 2) ? "on" : "off";
  });
  const experience = advice === "on" ? hint : undefined;
  async function blank(title: string, parentConversationId?: string) {
    const chat = await post<{ conversationId: string; initialParticipantUserIds: string[] }>(project + "/conversations/blank", {
      metadata: { visibility: "private", title }, parentConversationId,
      threadKind: parentConversationId ? "research" : undefined,
    });
    if (chat.initialParticipantUserIds?.length !== 0) throw new Error("Expected a private research chat with no other participants.");
    return chat.conversationId;
  }
  // Prompts identify submitted runs. Pin the writer before creating the root
  // so older studies resume without sending a second verification turn.
  const recheck = !web && await state.once("recheck", async () => state.read("root") ? "off" : "on") === "on";
  const root = await state.once("root", () => blank("Research"));
  async function currentAccount(selected: Profile) {
    const roster = await get<Profile[]>("/me/agents", [`projectId=${space}`]);
    return roster.find(p => p.handle === selected.handle && p.id === selected.id &&
      p.provider === selected.provider && p.credentialId === selected.credentialId &&
      p.claudeCodeLoginId === selected.claudeCodeLoginId);
  }
  const receipts = new Map<string, Receipt>();
  const results = new Map<string, string>();
  const revisions = new Map<string, string>();
  async function submit(work: Work, revision: string, discovery: boolean) {
    const { id, promptText } = work;
    if (Buffer.byteLength(promptText) > 96_000) throw new Error("Research handoff is too large. Narrow the question.");
    const conversationId = id === "root" ? root :
      await state.once(`chat-${revision}`, () => blank(id === "plan" ? "Research plan" : id, root));
    const key = `run-${revision}`;
    const reused = !!state.read(key);
    const runId = await state.once(key, async () => {
      if (scope) {
        const roster = await get<Profile[]>("/me/agents", [`projectId=${space}`]);
        const a = roster.find(p => p.handle === lead.handle);
        const b = roster.find(p => p.handle === helper!.handle);
        if (!a || !b || researchScope(auth.controllerUrl, space, options.learn!, a, b) !== scope ||
            (limit > 1 && readResearchHint(scope, episode!) !== hint)) {
          throw new Error("The agents or the local observations changed. Review the study before continuing.");
        }
        if (work.helper || (experience && id === "root" && !work.revisions.length)) {
          await prepareWebAccounts([b], project, get);
        }
      }
      const clientMessageId = digest(study, revision, conversationId);
      const url = `/conversations/${conversationId}/messages`;
      // Generated text always uses the guarded route. Never retry it as an
      // ordinary owner message, even against a controller without the route.
      const recipient = work.helper ? helper! : lead;
      const local = recipient.provider === "claude-code";
      if (!discovery && (!work.helper || !local)) {
        if (web) {
          const current = await currentAccount(lead);
          if (!current) throw new Error("The lead's primary account changed before review. Check the private chats.");
          await prepareWebAccounts([current], project, get);
        }
        return (await post<{ runId: string }>(url + "/research", {
          promptText, handle: recipient.handle, agentId: recipient.id, clientMessageId,
        })).runId;
      }
      const handles = [recipient.handle];
      return (await post<{ runId: string }>(url, {
        // A hint for this send only. Older controllers can ignore it.
        researchPartner: adaptive && discovery && work.id === "root" && limit > 1 && helper?.provider === "claude-code"
          ? { leadId: lead.id, helperId: helper.id } : undefined,
        promptText: discovery ? webPrompt(work) : promptText,
        intent: "feature", metadata: {
          agentReview: scope && work.helper ? { mode: "feedback", targetAgentId: recipient.id } : undefined,
          clientMessageId, execution_mode: local ? "plan_only" : "apply", writeIntent: false,
          workspaceMode: local ? undefined : "shared_read",
          agentSelection: { active: handles, mentions: [], writeScopes: { [recipient.handle]: "read_only" } },
        },
      })).runId;
    });
    receipts.set(id, { conversationId, runId, reused });
    revisions.set(id, revision);
  }

  function webPrompt(work: Work) {
    if (check && (work.helper || work.id === "recheck")) {
      return discoveryPrompt(brief.question, "helper", check.focus, check.purpose);
    }
    if (options.followUp) return followUpPrompt(brief.question, useHelper);
    return discoveryPrompt(brief.question, work.helper ? "helper" : adaptive ? "adaptive" : helper ? "lead" : "solo");
  }

  // Parent nodes don't occupy a slot while waiting for inputs. The capacity
  // snapshot limits new sends. The controller owns actual leases and placement.
  const deadline = Date.now() + 30 * 60_000;
  async function execute(tasks: Task[], phase: "lead" | "discovery" | TeamRoute) {
    const active = new Map<string, Task>();
    const tree = new Map(tasks.map(t => [t.id, t]));
    function depth(task: Task): number {
      return task.id === "root" ? 0 : 1 + depth(tree.get(task.owner)!);
    }
    const pending = new Set(tasks);
    function isCheck(task: Task) {
      return optionalCheck && phase === "discovery" && task.id !== "root";
    }
    function requestCheck(request: WebCheck) {
      if (check) return;
      check = request;
      if (request.by === "lead") {
        pending.add(first("recheck", ""));
        return;
      }
      if (!helper || settings.maxAgentsPerPlan < 2 || (helper.provider !== "claude-code" && !helper.credentialId)) {
        warning = "The requested second check is unavailable. Showing the lead's answer.";
        return;
      }
      pending.add({ ...first("helper", ""), helper: true });
    }
    let nextObservation = 0;
    while (active.size || pending.size) {
      if (Date.now() > deadline) {
        throw new Error(web ? `Web research is still pending. Check private chat ${root} and its threads before retrying.` :
          "Research is still pending. Repeat the command to resume.");
      }
      // Offer work tied to its owner's computer first. A flexible proxy job
      // can otherwise occupy the only runtime eligible for that helper.
      const ready = [...pending].filter(task => task.needs.every(id => results.has(id)));
      if (helper?.provider === "claude-code") ready.sort((a, b) => Number(b.helper) - Number(a.helper));
      let slots: number | undefined;
      let cold = false;
      for (const task of ready) {
        const findings = Object.fromEntries(task.needs.map(id => [id, results.get(id)!]));
        const work = {
          id: task.id, helper: task.helper, revisions: task.needs.map(id => revisions.get(id)!),
          promptText: phase === "lead" || phase === "discovery" ? task.task : taskPrompt(brief, task, findings, depth(task), phase, recheck),
        };
        const revision = digest(work);
        if (!state.read(`run-${revision}`)) {
          if (slots === undefined) {
            const cap = await get<Capacity>(project + "/agent-capacity");
            // With a cold space, dispatching one proxy job lets the controller
            // start the runtime. Never create extra work for busy machines.
            cold = cap.readyRuntimes === 0 && !active.size;
            if (cold && localSolo) throw new Error("Connect the computer running your agent before starting web research.");
            const available = cold ? 1 : Math.min(cap.idleRuntimes, cap.readyRuntimes - active.size);
            slots = Math.min(available, cap.teamWorkerSlotsAvailable - active.size, limit - active.size);
            if (!Number.isInteger(slots)) throw new Error("Invalid research capacity.");
          }
          // A local helper needs the owner's computer and cannot start
          // a proxy runtime. Leave the cold slot for eligible work.
          if (slots <= 0 || (cold && (task.helper ? helper : lead)?.provider === "claude-code")) {
            if (isCheck(task) && !active.size) {
              pending.delete(task);
              warning = "No capacity for a second check. Showing the lead's answer.";
            }
            continue;
          }
          slots--;
        }
        if (isCheck(task)) {
          // A handle can change owners while the lead is searching or waiting
          // for capacity. Recheck the intended recipient just before the send.
          const selected = task.helper ? helper! : lead;
          try {
            if (task.helper) {
              const latest = await get<Settings>(project + "/multi-agent-settings");
              if (!Number.isInteger(latest.maxAgentsPerPlan) || latest.maxAgentsPerPlan < 2) {
                warning = "The space no longer allows a second agent. Showing the lead's answer.";
                pending.delete(task);
                continue;
              }
            }
            const current = await currentAccount(selected);
            if (!current) {
              warning = task.helper ? "The selected helper changed. Showing the lead's answer."
                : "The lead changed. Showing the original answer.";
              pending.delete(task);
              continue;
            }
            await prepareWebAccounts([current], project, get);
            selected.claudeCodeLoginId = current.claudeCodeLoginId;
          } catch {
            warning = task.helper ? "Could not confirm the helper is ready. Showing the lead's answer."
              : "Could not confirm the lead is ready. Showing the original answer.";
            pending.delete(task);
            continue;
          }
        }
        try {
          await submit(work, revision, phase === "discovery");
        } catch (error) {
          // A refused optional turn is safe to skip. Ambiguous sends, account
          // errors and invalid private-chat receipts must still stop the run.
          if (!isCheck(task) || !(error instanceof ControllerApiError) || ![422, 429].includes(error.status)) throw error;
          warning = "The controller declined the second check. Showing the lead's answer.";
          pending.delete(task);
          continue;
        }
        pending.delete(task);
        active.set(task.id, task);
      }
      const finished = await Promise.all([...active].map(async ([id, task]) => {
        const { conversationId, runId } = receipts.get(id)!;
        const watching = optionalCheck && phase === "discovery" && id === "root";
        let early: WebCheck | undefined;
        const text = await researchReply(conversationId, runId, auth,
          web || scope ? metadata => checkWebReceipt(metadata, task.helper ? helper! : lead) : undefined,
          watching && adaptive && !check ? {
            due: Date.now() >= nextObservation,
            observe(run, messages) {
              nextObservation = Date.now() + 2500;
              early = liveFocus(run, messages, lead, brief.question, options.followUp);
            },
          } : undefined).catch(error => {
            if (!isCheck(task) || !(error instanceof ResearchRunFailed)) throw error;
            active.delete(id);
            warning = "The second check did not finish successfully. Showing the lead's answer.";
            return null;
          });
        if (early) requestCheck(early);
        if (text === null) return !!early || !active.has(id);
        active.delete(id);
        if (watching) {
          const [line, ...rest] = text.split(/\r?\n/);
          const request = webCheck(line, brief.question, options.followUp);
          const report = rest.join("\n").trim();
          if (options.followUp && request && (!report || webCheck(report.split(/\r?\n/, 1)[0], brief.question, true))) {
            throw new Error("Expected one follow-up request and a provisional answer.");
          }
          if (request && report) requestCheck(request);
          results.set(id, request && report ? report : text);
          return true;
        }
        const children = phase === "recursive" ? subdivision(text, task, depth(task))
          : phase === "legacy" && id !== "root" && !task.helper ? expandBranch(text, task, depth(task))
          : null;
        if (children) {
          if (receipts.size + pending.size + children.length + 1 > 16) {
            throw new Error("Research would exceed 16 turns. Narrow the question.");
          }
          // Preserve the planning receipt. Requeue the owner for synthesis
          // only once the subprojects have finished, without holding a lease.
          receipts.set(id + ":plan", receipts.get(id)!);
          receipts.delete(id);
          for (const child of children) {
            tree.set(child.id, child);
            pending.add(child);
          }
          pending.add({ ...task, needs: children.map(child => child.id) });
        } else {
          results.set(id, text);
        }
        return true;
      }));
      if (!finished.some(Boolean)) await sleep(900);
    }
  }

  const useHelper = !!helper && settings.maxAgentsPerPlan >= 2;
  const schema = legacyPlanPrompt(brief, useHelper);
  const leadRevision = (id: string, promptText: string) => digest({ id, helper: false, revisions: [], promptText });
  const first = (id: string, task: string): Task => ({ id, owner: "root", needs: [], helper: false, sources: [], task });
  async function decide(): Promise<Decision> {
    // Older versions always sent a separate planner. Finish those studies on
    // their original graph, including pending and interrupted turns.
    const previous = leadRevision("plan", schema);
    if (state.read("run-" + previous) || state.read("chat-" + previous)) {
      await execute([first("plan", schema)], "lead");
      return { route: "legacy", tasks: parsePlan(results.get("plan")!, names, useHelper) };
    }
    const prompt = decisionPrompt(brief, useHelper, limit, experience);
    const layout = "layout-" + digest(schema, limit);
    const cached = !state.read("run-" + leadRevision("root", prompt)) && state.read(layout);
    if (cached) {
      // Only a validated, index-only work assignment may be reused across
      // table corrections. Never use a previous answer as a new decision.
      const reply = await researchReply(root, cached, auth,
        scope ? metadata => checkWebReceipt(metadata, lead) : undefined);
      if (!reply) throw new Error("The saved research plan is not ready.");
      const decision = parseDecision(reply, names, useHelper);
      if (decision.route === "solo") throw new Error("Expected a saved work assignment.");
      receipts.set("plan", { conversationId: root, runId: cached, reused: true });
      return decision;
    }
    await execute([first("root", prompt)], "lead");
    const decision = parseDecision(results.get("root")!, names, useHelper);
    if (decision.route !== "solo") {
      const plan = receipts.get("root")!;
      await state.once(layout, async () => plan.runId);
      receipts.set("plan", plan);
      receipts.delete("root");
      results.delete("root");
    }
    return decision;
  }
  function print(answer: string, route: "solo" | TeamRoute) {
    if (options.json) {
      const learning = scope ? { scope, episode, advised: !!experience } : undefined;
      const followUp = options.followUp ? (check
        ? { ...check, status: warning ? "unavailable" : "completed" }
        : { status: "stopped" }) : undefined;
      console.log(JSON.stringify({ conversationId: root, answer, route, runs: Object.fromEntries(receipts), warning, learning, followUp }));
    } else {
      if (warning) console.error(warning);
      console.log(answer.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ""));
    }
  }
  if (web) {
    if (optionalCheck || !helper) {
      await execute([first("root", "")], "discovery");
      if (!results.has("helper") && !results.has("recheck")) return print(results.get("root")!, "solo");
      receipts.set("lead", receipts.get("root")!);
      results.set("lead", results.get("root")!);
    } else {
      await execute([first("lead", ""), { ...first("helper", ""), helper: true }], "discovery");
    }
    const review = webReviewPrompt(brief.question, results.get("lead")!, results.get("helper") ?? results.get("recheck")!, check);
    await execute([first("root", review)], "lead");
    return print(results.get("root")!, results.has("helper") ? "delegate" : "solo");
  }
  const decision = await decide();
  const { route } = decision;
  if (decision.route !== "solo") await execute(withVerification(decision.tasks, names), decision.route);
  const answer = decision.route === "solo" ? decision.answer : results.get("root")!;
  print(answer, route);
}
