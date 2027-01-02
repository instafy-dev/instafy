import fs from "node:fs";
import path from "node:path";
import kleur from "kleur";
import {
  resolveControllerUrl,
  resolveUserAccessTokenWithSource,
  type AccessTokenSource,
} from "./config.js";
import { fetchWithControllerAuth } from "./controller-fetch.js";
import { formatAuthRejectedError, formatAuthRequiredError } from "./errors.js";
import {
  resolveRuntimeBoundControllerUrl,
  resolveRuntimeControllerCredential,
} from "./runtime-controller-binding.js";
import { normalizeAgentHandle } from "./agent-handle.js";
import { isRfc3339 } from "./time.js";
import { resolveSpaceId } from "./space-id.js";

type AutomationRecord = {
  id: string;
  name: string;
  promptText?: string;
  mode: "prompt" | "space_review";
  scheduleKind: string;
  runAt: string | null;
  intervalHours: number | null;
  byDay: string[];
  byHour: number | null;
  byMinute: number | null;
  timezone: string;
  runtimeMode: string;
  runtimeProvider: string | null;
  silentWhenNothingToReport: boolean;
  maxSkippedRuns: number;
  stopWhenResolved: boolean;
  agent?: string;
  resultVisibility: "private" | "team";
  status: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
};

type ResultVisibility = "private" | "team";

type AutomationsCommonOptions = {
  project?: string;
  controllerUrl?: string;
  accessToken?: string;
  json?: boolean;
  cwd?: string;
};

export type AutomationsCreateOptions = AutomationsCommonOptions & {
  name: string;
  mode?: "prompt" | "space_review";
  agent?: string;
  prompt?: string;
  scheduleKind?: "weekly" | "hourly" | "once";
  runAt?: string;
  intervalHours?: number;
  days?: string;
  time?: string;
  timezone?: string;
  runtimeMode?: "auto" | "hosted" | "existing";
  runtimeProvider?: string;
  silentWhenNothingToReport?: boolean;
  maxSkippedRuns?: string;
  stopWhenResolved?: boolean;
  resultVisibility?: ResultVisibility;
  paused?: boolean;
};

export type AutomationsUpdateOptions = AutomationsCommonOptions & {
  automationId: string;
  name?: string;
  prompt?: string;
  promptFile?: string;
  scheduleKind?: "weekly" | "hourly" | "once";
  runAt?: string;
  intervalHours?: number;
  days?: string;
  time?: string;
  timezone?: string;
  runtimeMode?: "auto" | "hosted" | "existing";
  runtimeProvider?: string;
  silentWhenNothingToReport?: boolean;
  maxSkippedRuns?: string;
  stopWhenResolved?: boolean;
  resultVisibility?: ResultVisibility;
};

export type AutomationsUpdateStatusOptions = AutomationsCommonOptions & {
  automationId: string;
  status: "active" | "paused";
};

export type AutomationsRunOptions = AutomationsCommonOptions & {
  automationId: string;
};

export type AutomationsDeleteOptions = AutomationsCommonOptions & {
  automationId: string;
};

type ControllerAuth = {
  controllerUrl: string;
  accessToken: string;
  tokenSource: AccessTokenSource;
  profile: string | null;
  cwd: string;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuidParam(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  return UUID_PATTERN.test(value) ? value : null;
}

function resolveProjectId(project?: string, cwd: string = process.cwd()): string {
  return resolveSpaceId(project, {
    variables: ["SPACE_ID"],
    cwd,
    missing: "No space configured. Run `instafy space init` in this folder, set SPACE_ID, or pass --space.",
  });
}

function resolveControllerAuth(
  options: AutomationsCommonOptions,
  retryCommand: string,
): ControllerAuth {
  const cwd = options.cwd ?? process.cwd();
  // A runtime turn has a leased job credential, not an interactive login. Keep
  // it bound to its controller rather than falling back to a user profile.
  const runtimeCredential = options.accessToken?.trim()
    ? null
    : resolveRuntimeControllerCredential();
  if (runtimeCredential) {
    const controllerUrl = resolveControllerUrl({
      controllerUrl: options.controllerUrl ?? runtimeCredential.controllerUrl,
      cwd,
    });
    return {
      controllerUrl: resolveRuntimeBoundControllerUrl(runtimeCredential, controllerUrl),
      accessToken: runtimeCredential.token,
      tokenSource: "env",
      profile: null,
      cwd,
    };
  }
  const controllerUrl = resolveControllerUrl({
    controllerUrl: options.controllerUrl ?? null,
    cwd,
  });

  const resolved = resolveUserAccessTokenWithSource({
    accessToken: options.accessToken ?? null,
    cwd,
  });

  if (!resolved.token) {
    throw formatAuthRequiredError({
      retryCommand,
      advancedHint:
        "pass --access-token, or set INSTAFY_ACCESS_TOKEN / SUPABASE_ACCESS_TOKEN",
    });
  }

  return {
    controllerUrl,
    accessToken: resolved.token,
    tokenSource: resolved.source,
    profile: resolved.profile,
    cwd,
  };
}

async function controllerJsonRequest(
  auth: ControllerAuth,
  retryCommand: string,
  params: {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
  },
): Promise<unknown> {
  const url = `${auth.controllerUrl.replace(/\/$/, "")}${params.path}`;
  const headers = new Headers();
  headers.set("accept", "application/json");

  let bodyText: string | undefined;
  if (params.body !== undefined) {
    headers.set("content-type", "application/json");
    bodyText = JSON.stringify(params.body);
  }

  const response = (
    await fetchWithControllerAuth({
      url,
      init: {
        method: params.method,
        headers,
        body: bodyText,
        redirect: "error",
      },
      accessToken: auth.accessToken,
      tokenSource: auth.tokenSource,
      profile: auth.profile,
      cwd: auth.cwd,
    })
  ).response;

  const text = await response.text().catch(() => "");
  if (response.status === 401 || response.status === 403) {
    throw formatAuthRejectedError({
      status: response.status,
      responseBody: text,
      retryCommand,
      advancedHint: "run `instafy login`, or pass --access-token",
    });
  }
  if (!response.ok) {
    throw new Error(`Request failed (${response.status} ${response.statusText}): ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

function selectedAgent(record: Record<string, unknown>): string | undefined {
  const metadata = record.metadata as { agentSelection?: { active?: unknown; mentions?: unknown } } | undefined;
  const { active, mentions } = metadata?.agentSelection ?? {};
  const handles = Array.isArray(mentions) && mentions.length ? mentions : active;
  if (Array.isArray(handles) && handles.length === 1) return normalizeAgentHandle(handles[0]);
}

function applyCheckOptions(body: Record<string, unknown>, options: AutomationsCreateOptions | AutomationsUpdateOptions) {
  const { maxSkippedRuns, stopWhenResolved } = options;
  if (maxSkippedRuns !== undefined) {
    if (!/^[0-7]$/.test(maxSkippedRuns)) throw new Error("--max-skipped-runs must be an integer from 0 to 7.");
    body.maxSkippedRuns = Number(maxSkippedRuns);
  }
  if (stopWhenResolved !== undefined) body.stopWhenResolved = stopWhenResolved;
  // A partial update may leave these fields unchanged. The controller checks the merged record.
  if ((body.maxSkippedRuns || stopWhenResolved) && (body.mode === "space_review" || body.resultVisibility === "team" ||
      body.silentWhenNothingToReport === false ||
      (body.scheduleKind !== undefined && body.scheduleKind !== "weekly" && body.scheduleKind !== "hourly"))) {
    const flag = stopWhenResolved ? "--stop-when-resolved" : "--max-skipped-runs";
    throw new Error(`${flag} requires a private hourly or weekly prompt with --silent-when-nothing-to-report.`);
  }
}

function checkSavedOptions(payload: unknown, body: Record<string, unknown>, agent?: string) {
  const record = payload as Record<string, unknown> | null;
  if ((body.maxSkippedRuns !== undefined && record?.maxSkippedRuns !== body.maxSkippedRuns) ||
      (body.stopWhenResolved !== undefined && record?.stopWhenResolved !== body.stopWhenResolved) ||
      (agent && (!record || selectedAgent(record) !== agent))) {
    throw new Error("The controller did not confirm the requested settings. The automation may have been saved. Check `instafy automations list` before retrying.");
  }
}

function normalizeAutomationRecord(input: unknown): AutomationRecord | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!id || !name) return null;

  const toMaybeNumber = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const toMaybeString = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;

  return {
    id,
    name,
    mode: record.mode === "space_review" ? "space_review" : "prompt",
    scheduleKind: typeof record.scheduleKind === "string" ? record.scheduleKind : "",
    runAt: toMaybeString(record.runAt),
    intervalHours: toMaybeNumber(record.intervalHours),
    byDay: Array.isArray(record.byDay)
      ? record.byDay.filter((entry): entry is string => typeof entry === "string")
      : [],
    byHour: toMaybeNumber(record.byHour),
    byMinute: toMaybeNumber(record.byMinute),
    timezone: typeof record.timezone === "string" ? record.timezone : "UTC",
    runtimeMode: typeof record.runtimeMode === "string" ? record.runtimeMode : "auto",
    runtimeProvider: toMaybeString(record.runtimeProvider),
    silentWhenNothingToReport: record.silentWhenNothingToReport === true,
    maxSkippedRuns: toMaybeNumber(record.maxSkippedRuns) ?? 0,
    stopWhenResolved: record.stopWhenResolved === true,
    agent: selectedAgent(record),
    resultVisibility: record.resultVisibility === "team" ? "team" : "private",
    status: typeof record.status === "string" ? record.status : "active",
    nextRunAt: toMaybeString(record.nextRunAt),
    lastRunAt: toMaybeString(record.lastRunAt),
    lastError: toMaybeString(record.lastError),
  };
}

function listToRecords(payload: unknown, includePrompts = false): AutomationRecord[] {
  if (!Array.isArray(payload)) return [];
  const out: AutomationRecord[] = [];
  for (const item of payload) {
    const normalized = normalizeAutomationRecord(item);
    if (!normalized) continue;
    if (includePrompts && normalized.mode === "prompt" && normalized.scheduleKind !== "event" &&
        typeof item.promptText === "string") {
      normalized.promptText = item.promptText;
    }
    out.push(normalized);
  }
  return out;
}

function defaultTimezone(): string {
  const clientTimezone = process.env["INSTAFY_CLIENT_TIMEZONE"]?.trim();
  if (clientTimezone) return clientTimezone;
  if (resolveRuntimeControllerCredential()?.kind === "job") {
    throw new Error("The client's timezone is unknown. Resolve the user's timezone and pass --timezone explicitly before creating an automation.");
  }
  const hostTimezone = process.env["TZ"]?.trim();
  if (hostTimezone) return hostTimezone;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim()) return tz.trim();
  } catch {
    // ignore
  }
  return "UTC";
}

function parseTime(raw: string | undefined | null): { hour: number; minute: number } {
  const value = (raw ?? "09:00").trim();
  const match = /^([0-9]{1,2}):([0-9]{2})$/.exec(value);
  if (!match) {
    throw new Error("Invalid time. Use HH:MM (24h), e.g. 09:00");
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || hour < 0 || hour > 23) {
    throw new Error("Hour must be between 0 and 23");
  }
  if (!Number.isFinite(minute) || minute < 0 || minute > 59) {
    throw new Error("Minute must be between 0 and 59");
  }
  return { hour, minute };
}

function normalizeDays(raw: string | undefined | null): string[] {
  const value = (raw ?? "mo,tu,we,th,fr").trim();
  const parts = value
    .split(/[,\s]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const allowed = new Set(["mo", "tu", "we", "th", "fr", "sa", "su"]);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (!allowed.has(part)) {
      throw new Error("days must be a comma-separated list of mo,tu,we,th,fr,sa,su");
    }
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  if (out.length === 0) {
    throw new Error("days must include at least one weekday");
  }
  return out;
}

// A running job may request a delay only for itself. No saved login, machine
// credential, caller-selected origin or automation ID can authorize this.
export async function automationsDefer(raw: string) {
  if (!/^[1-7]$/.test(raw)) throw new Error("--skip must be an integer from 1 to 7.");
  const skip = Number(raw);
  const credential = resolveRuntimeControllerCredential();
  if (credential?.kind !== "job") throw new Error("Deferring requires an active automation job.");
  const receipt = await controllerJsonRequest({
    controllerUrl: credential.controllerUrl,
    accessToken: credential.token,
    tokenSource: "env",
    profile: null,
    cwd: process.cwd(),
  }, "instafy automations defer", {
    method: "POST",
    path: "/automations/current/defer",
    body: { skip },
  }) as { skip?: unknown; nextRunAt?: unknown } | null;
  if (receipt?.skip !== skip || typeof receipt.nextRunAt !== "string" || !isRfc3339(receipt.nextRunAt)) {
    throw new Error("The controller did not confirm the request.");
  }
  return { skip, nextRunAt: receipt.nextRunAt };
}

export async function automationsList(options: AutomationsCommonOptions & { includePrompts?: boolean }) {
  if (options.includePrompts && !options.json) throw new Error("--include-prompts requires --json.");
  const auth = resolveControllerAuth(options, "instafy login");
  const projectId = resolveProjectId(options.project, auth.cwd);

  const payload = await controllerJsonRequest(auth, "instafy login", {
    method: "GET",
    path: `/projects/${encodeURIComponent(projectId)}/automations`,
  });

  const records = listToRecords(payload, options.includePrompts);

  if (options.json) {
    console.log(JSON.stringify(records, null, 2));
    return;
  }

  if (records.length === 0) {
    console.log(kleur.gray("No automations."));
    return;
  }

  for (const record of records) {
    const schedule = (() => {
      if (record.scheduleKind === "event") return "event draft";
      if (record.scheduleKind === "once") {
        const when = record.runAt ?? record.nextRunAt;
        return when ? `once at ${when}` : "once";
      }
      if (record.scheduleKind === "weekly") {
        return `${record.byDay.join(" ")} ${String(record.byHour ?? 9).padStart(2, "0")}:${String(
          record.byMinute ?? 0,
        ).padStart(2, "0")} (${record.timezone})`;
      }
      return `every ${record.intervalHours ?? 24}h`;
    })();
    const status = record.status === "paused" ? kleur.gray("paused") : kleur.green("active");
    const next = record.nextRunAt ? kleur.cyan(record.nextRunAt) : kleur.gray("n/a");
    const mode = record.mode === "space_review" ? " · space review" : "";
    const delivery = record.silentWhenNothingToReport ? " · findings only" : "";
    const agent = record.agent ? ` · @${record.agent}` : "";
    const skips = record.maxSkippedRuns ? ` · skip limit ${record.maxSkippedRuns}` : "";
    const stop = record.stopWhenResolved ? " · stop when resolved" : "";
    const sharing =
      record.resultVisibility === "team"
        ? ` · ${kleur.cyan("team-visible")}`
        : "";
    console.log(`${kleur.bold(record.name)}  ${kleur.gray(record.id)}`);
    console.log(
      `  ${schedule} · ${record.runtimeMode}${mode}${agent}${delivery}${skips}${stop}${sharing} · ${status} · next ${next}`,
    );
    if (record.lastError) {
      console.log(`  ${kleur.red(record.lastError)}`);
    }
  }
}

export async function automationsCreate(options: AutomationsCreateOptions) {
  const auth = resolveControllerAuth(options, "instafy login");
  const projectId = resolveProjectId(options.project, auth.cwd);

  const name = options.name.trim();
  if (!name) {
    throw new Error("--name is required");
  }
  const mode = options.mode ?? "prompt";
  if (mode !== "prompt" && mode !== "space_review") {
    throw new Error("--mode must be prompt or space_review");
  }
  const promptText = options.prompt?.trim();
  if (mode === "prompt" && !promptText) {
    throw new Error("--prompt is required for prompt mode");
  }
  if (mode === "space_review") {
    if (options.prompt !== undefined) {
      throw new Error("--mode space_review uses the built-in review instructions; omit --prompt");
    }
    if (options.resultVisibility === "team") {
      throw new Error("--mode space_review requires private results; omit --share-results or team visibility");
    }
    if (options.silentWhenNothingToReport === false) {
      throw new Error("--mode space_review requires quiet runs");
    }
  }

  const scheduleKind = options.scheduleKind ?? "weekly";
  if (options.timezone !== undefined && !options.timezone.trim()
    && resolveRuntimeControllerCredential()?.kind === "job") {
    throw new Error("--timezone must not be empty for a runtime job. Resolve the user's timezone before creating an automation.");
  }
  const timezone = (options.timezone ?? defaultTimezone()).trim() || "UTC";

  const body: Record<string, unknown> = {
    name,
    ...(options.mode !== undefined ? { mode } : {}),
    ...(mode === "prompt" ? { promptText } : {}),
    scheduleKind,
    timezone,
    runtimeMode: options.runtimeMode ?? "auto",
    runtimeProvider: options.runtimeProvider?.trim() || undefined,
    silentWhenNothingToReport: mode === "space_review" || (options.silentWhenNothingToReport ?? false),
    resultVisibility: mode === "space_review" ? "private" : options.resultVisibility,
    status: options.paused ? "paused" : "active",
  };

  let agent: string | undefined;
  if (options.agent !== undefined) {
    if (mode !== "prompt" || options.resultVisibility === "team") {
      throw new Error("--agent requires a private prompt automation.");
    }
    agent = normalizeAgentHandle(options.agent);
    if (!agent) throw new Error("--agent must be a single agent handle such as @octo.");
    body.metadata = { agentSelection: { active: [agent] } };
  }
  applyCheckOptions(body, options);

  if (scheduleKind === "once") {
    const runAt = options.runAt?.trim();
    if (!runAt) {
      throw new Error("--run-at is required when --schedule-kind=once");
    }
    body.runAt = runAt;
  } else if (scheduleKind === "hourly") {
    const interval = Number(options.intervalHours ?? 24);
    if (!Number.isFinite(interval) || interval < 1) {
      throw new Error("--interval-hours must be >= 1");
    }
    body.intervalHours = interval;
  } else {
    const { hour, minute } = parseTime(options.time);
    body.byDay = normalizeDays(options.days);
    body.byHour = hour;
    body.byMinute = minute;
  }

  const payload = await controllerJsonRequest(auth, "instafy login", {
    method: "POST",
    path: `/projects/${encodeURIComponent(projectId)}/automations`,
    body,
  });

  checkSavedOptions(payload, body, agent);
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const record = normalizeAutomationRecord(payload);
  if (!record) {
    console.log(kleur.green("Automation created."));
    return;
  }
  console.log(`${kleur.green("Created")} ${kleur.bold(record.name)} (${record.id})`);
}

const SCHEDULE_KINDS = new Set(["weekly", "hourly", "once"]);
const RUNTIME_MODES = new Set(["auto", "hosted", "existing"]);

const UPDATE_FIELD_FLAGS =
  "--name, --prompt, --prompt-file, --schedule-kind, --run-at, --interval-hours, --days, --time, " +
  "--timezone, --runtime-mode, --runtime-provider, --silent-when-nothing-to-report, " +
  "--no-silent-when-nothing-to-report, --share-results, --no-share-results, " +
  "--result-visibility, --max-skipped-runs, --stop-when-resolved, --no-stop-when-resolved";

function readUpdatePrompt(
  options: Pick<AutomationsUpdateOptions, "prompt" | "promptFile">,
  cwd: string,
): string | undefined {
  const hasPrompt = typeof options.prompt === "string";
  const hasPromptFile = typeof options.promptFile === "string";
  if (hasPrompt && hasPromptFile) {
    throw new Error("Pass either --prompt or --prompt-file, not both");
  }
  if (hasPromptFile) {
    const promptPath = path.resolve(cwd, (options.promptFile ?? "").trim());
    let raw: string;
    try {
      raw = fs.readFileSync(promptPath, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to read --prompt-file ${promptPath}: ${message}`);
    }
    const promptText = raw.trim();
    if (!promptText) {
      throw new Error(`--prompt-file ${promptPath} is empty`);
    }
    return promptText;
  }
  if (hasPrompt) {
    const promptText = (options.prompt ?? "").trim();
    if (!promptText) {
      throw new Error("--prompt must not be empty");
    }
    return promptText;
  }
  return undefined;
}

function buildAutomationUpdateBody(
  options: AutomationsUpdateOptions,
  cwd: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};

  if (typeof options.name === "string") {
    const name = options.name.trim();
    if (!name) {
      throw new Error("--name must not be empty");
    }
    body.name = name;
  }

  const promptText = readUpdatePrompt(options, cwd);
  if (promptText !== undefined) {
    body.promptText = promptText;
  }

  if (typeof options.scheduleKind === "string") {
    const scheduleKind = options.scheduleKind.trim().toLowerCase();
    if (!SCHEDULE_KINDS.has(scheduleKind)) {
      throw new Error("--schedule-kind must be weekly, hourly, or once");
    }
    body.scheduleKind = scheduleKind;
  }

  if (typeof options.runAt === "string") {
    const runAt = options.runAt.trim();
    if (!runAt) {
      throw new Error("--run-at must not be empty");
    }
    body.runAt = runAt;
  }

  if (options.intervalHours !== undefined) {
    const interval = Number(options.intervalHours);
    if (!Number.isFinite(interval) || interval < 1) {
      throw new Error("--interval-hours must be >= 1");
    }
    body.intervalHours = interval;
  }

  if (typeof options.days === "string") {
    body.byDay = normalizeDays(options.days);
  }

  if (typeof options.time === "string") {
    const { hour, minute } = parseTime(options.time);
    body.byHour = hour;
    body.byMinute = minute;
  }

  if (typeof options.timezone === "string") {
    const timezone = options.timezone.trim();
    if (!timezone) {
      throw new Error("--timezone must not be empty");
    }
    body.timezone = timezone;
  }

  if (typeof options.runtimeMode === "string") {
    const runtimeMode = options.runtimeMode.trim().toLowerCase();
    if (!RUNTIME_MODES.has(runtimeMode)) {
      throw new Error("--runtime-mode must be auto, hosted, or existing");
    }
    body.runtimeMode = runtimeMode;
  }

  if (typeof options.runtimeProvider === "string") {
    const runtimeProvider = options.runtimeProvider.trim();
    if (!runtimeProvider) {
      throw new Error("--runtime-provider must not be empty");
    }
    body.runtimeProvider = runtimeProvider;
  }

  if (typeof options.silentWhenNothingToReport === "boolean") {
    body.silentWhenNothingToReport = options.silentWhenNothingToReport;
  }

  if (options.resultVisibility !== undefined) {
    body.resultVisibility = options.resultVisibility;
  }

  applyCheckOptions(body, options);
  return body;
}

export async function automationsUpdate(options: AutomationsUpdateOptions) {
  const automationId = normalizeUuidParam(options.automationId);
  if (!automationId) {
    throw new Error("automationId must be a UUID");
  }

  const cwd = options.cwd ?? process.cwd();
  const body = buildAutomationUpdateBody(options, cwd);
  if (Object.keys(body).length === 0) {
    throw new Error(`Nothing to update. Pass at least one of ${UPDATE_FIELD_FLAGS}.`);
  }

  const auth = resolveControllerAuth(options, "instafy login");
  const payload = await controllerJsonRequest(auth, "instafy login", {
    method: "PATCH",
    path: `/automations/${encodeURIComponent(automationId)}`,
    body,
  });

  checkSavedOptions(payload, body);
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const record = normalizeAutomationRecord(payload);
  if (!record) {
    console.log(kleur.green("Automation updated."));
    return;
  }
  const sharing =
    record.resultVisibility === "team"
      ? " · results shared with the team"
      : record.resultVisibility === "private"
        ? " · results kept private"
        : "";
  console.log(`${kleur.green("Updated")} ${kleur.bold(record.name)} (${record.id})${sharing}`);
}

export async function automationsUpdateStatus(options: AutomationsUpdateStatusOptions) {
  const auth = resolveControllerAuth(options, "instafy login");
  const automationId = normalizeUuidParam(options.automationId);
  if (!automationId) {
    throw new Error("automationId must be a UUID");
  }

  const payload = await controllerJsonRequest(auth, "instafy login", {
    method: "PATCH",
    path: `/automations/${encodeURIComponent(automationId)}`,
    body: { status: options.status },
  });

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(kleur.green(`Updated ${automationId} -> ${options.status}`));
}

export async function automationsRun(options: AutomationsRunOptions) {
  const auth = resolveControllerAuth(options, "instafy login");
  const automationId = normalizeUuidParam(options.automationId);
  if (!automationId) {
    throw new Error("automationId must be a UUID");
  }

  await controllerJsonRequest(auth, "instafy login", {
    method: "POST",
    path: `/automations/${encodeURIComponent(automationId)}/run`,
  });

  if (options.json) {
    console.log(JSON.stringify({ ok: true }, null, 2));
    return;
  }

  console.log(kleur.green("Queued."));
}

export async function automationsDelete(options: AutomationsDeleteOptions) {
  const auth = resolveControllerAuth(options, "instafy login");
  const automationId = normalizeUuidParam(options.automationId);
  if (!automationId) {
    throw new Error("automationId must be a UUID");
  }

  await controllerJsonRequest(auth, "instafy login", {
    method: "DELETE",
    path: `/automations/${encodeURIComponent(automationId)}`,
  });

  if (options.json) {
    console.log(JSON.stringify({ ok: true }, null, 2));
    return;
  }

  console.log(kleur.green("Deleted."));
}
