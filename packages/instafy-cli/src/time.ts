import { chatCitation } from "./connections.js";
import { shownPath } from "./terminal-text.js";
import { jsonObject, parseJson, readStdinBytes } from "./json-input.js";

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

export function isRfc3339(value: string): boolean {
  const match = RFC3339.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return false;
  }
  // Date.UTC treats years below 100 as 1900–1999.
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  return (
    calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() === month - 1 &&
    calendar.getUTCDate() === day &&
    !Number.isNaN(Date.parse(value))
  );
}

function instant(value: unknown, label: string): number {
  if (typeof value !== "string" || !isRfc3339(value)) {
    throw new Error(`${label} must be an RFC3339 timestamp with an offset or Z.`);
  }
  return Date.parse(value);
}

function durationMs(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`${label} must be a whole number of minutes from 0 to 4294967295.`);
  }
  return value * 60_000;
}

function utc(ms: number): string {
  const date = new Date(ms);
  if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) {
    throw new Error("Time comparison exceeds the four-digit UTC year range.");
  }
  return date.toISOString();
}

function displayClock(timezone: unknown) {
  if (timezone === undefined) return;
  const invalid = new Error("timezone must be UTC or a named IANA time zone, such as Asia/Seoul.");
  // Intl also accepts numeric offsets. Require a name, including aliases like GMT and Japan.
  if (typeof timezone !== "string" || !/^[A-Za-z][A-Za-z0-9._+/-]*$/u.test(timezone)) throw invalid;
  let clock: Intl.DateTimeFormat;
  try {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, timeZoneName: "longOffset", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", era: "short",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch { throw invalid; }
  // Intl accepts aliases and mixed case. The controller needs an exact zone name.
  const zone = clock.resolvedOptions().timeZone;
  // Format each instant separately. A window can cross an offset change.
  const format = (ms: number) => {
    const parts = Object.fromEntries(clock.formatToParts(ms).map(({ type, value }) => [type, value]));
    if (parts.era !== "AD" || parts.year.length > 4) throw new Error("Local time outside the four-digit year range.");
    const offset = parts.timeZoneName.replace(/^GMT/u, "") || "+00:00";
    const date = `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
    const milliseconds = new Date(ms).getUTCMilliseconds().toString().padStart(3, "0");
    const local = `${date}T${parts.hour}:${parts.minute}:${parts.second}.${milliseconds}${offset}`;
    // Some historical offsets include seconds, which RFC3339 cannot express.
    if (Date.parse(local) !== ms) throw new Error("Cannot represent this local offset as RFC3339.");
    return local;
  };
  return { zone, format };
}

// Compare independent actions available now. An unattended tail occupies
// the clock but leaves the person free to start the other action.
type ActionRow = {
  action?: string;
  slackMs: number;
  remainingMs: number;
  handsOnMinutes?: number;
};

function planActions(feasible: ActionRow[]) {
  const [a, b] = feasible;
  if (feasible.length !== 2 || a.handsOnMinutes === undefined || b.handsOnMinutes === undefined) {
    return { first: a?.action ?? null };
  }
  // An instantaneous action still has to happen before its cutoff.
  const fitsAfter = (next: ActionRow, delayMs: number) =>
    delayMs <= next.slackMs && delayMs < next.remainingMs;
  const forward = fitsAfter(b, a.handsOnMinutes * 60_000);
  if (!forward && !fitsAfter(a, b.handsOnMinutes * 60_000)) {
    return { first: null, bothFit: false };
  }
  const [first, second] = forward ? [a, b] : [b, a];
  const elapsedWork = first.remainingMs - first.slackMs;
  return { first: first.action, bothFit: true, overlapRequired: !fitsAfter(second, elapsedWork) };
}

export async function compareTime(options: { json?: boolean }) {
  const bytes = await readStdinBytes(65_536, "Time input");
  const input = jsonObject(parseJson(bytes, "Time input"), ["asOf", "timezone", "windows"], "Time input");
  const now = instant(input.asOf, "asOf");
  const clock = displayClock(input.timezone);
  // One clock per instant. Without a requested zone keep the original UTC output.
  const format = clock?.format ?? utc;
  if (!Array.isArray(input.windows) || input.windows.length > 256) {
    throw new Error("Provide an array of up to 256 windows.");
  }
  const named = input.windows.some(raw => raw && typeof raw === "object" && "action" in raw);
  const keys = new Set<string>();
  const actions = new Set<string>();
  const rows = input.windows.map((raw, index) => {
    const label = `windows[${index}]`;
    const { key, start, minutes, workMinutes, handsOnMinutes, conversationId, action } =
      jsonObject(raw, ["key", "start", "minutes", "workMinutes", "handsOnMinutes", "conversationId", "action"], label);
    if (named) {
      if (typeof action !== "string" || !action.trim() || [...action].length > 160 || shownPath(action) !== action) {
        throw new Error(`${label}.action must be a short single-line action (1–160 characters).`);
      }
      if (actions.has(action.trim())) throw new Error(`${label}.action must be unique.`);
      actions.add(action.trim());
      if (workMinutes === undefined) {
        throw new Error(`${label}.workMinutes is required with actions. Use null for an unknown duration.`);
      }
    }
    if (typeof key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key) || keys.has(key)) {
      throw new Error(`${label}.key must be a unique 1–64 character identifier starting with a letter or digit (letters, digits, _ and -).`);
    }
    keys.add(key);
    let citation: string | undefined;
    if (conversationId !== undefined) {
      if (typeof conversationId !== "string") throw new Error(`${label}.conversationId must be a UUID.`);
      citation = chatCitation(conversationId);
    }
    const cutoff = instant(start, `${label}.start`) + durationMs(minutes, `${label}.minutes`);
    const unknown = named && workMinutes === null;
    const duration = unknown || workMinutes === undefined ? 0 : durationMs(workMinutes, `${label}.workMinutes`);
    const startBy = cutoff - duration;
    if (handsOnMinutes !== undefined && (!named || unknown || durationMs(handsOnMinutes, `${label}.handsOnMinutes`) > duration)) {
      throw new Error(`${label}.handsOnMinutes requires a named action and cannot exceed its known workMinutes.`);
    }
    // A single marker keeps the latest start and finish together in replies.
    const work = workMinutes ? `|window=${workMinutes}` : "";
    return {
      key, conversationId, citation,
      action: typeof action === "string" ? action.trim() : undefined,
      workMinutes: named ? workMinutes : undefined,
      handsOnMinutes: named && !unknown ? Number(handsOnMinutes ?? workMinutes) : undefined,
      cutoff: format(cutoff), startBy: format(startBy), slackMs: startBy - now, remainingMs: cutoff - now,
      timeReference: clock && `[[time:${start}|${minutes}|${clock.zone}${work}]]`,
    };
  });
  rows.sort((a, b) => a.slackMs - b.slackMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const groups = {
    feasible: rows.filter(row => row.remainingMs > 0 && row.slackMs >= 0),
    atRisk: rows.filter(row => row.remainingMs > 0 && row.slackMs < 0),
    elapsed: rows.filter(row => row.remainingMs <= 0),
  };
  const plan = named ? planActions(groups.feasible) : undefined;
  if (options.json) {
    console.log(JSON.stringify({ asOf: input.asOf, plan, ...groups }));
    return;
  }
  console.log(`As of ${input.asOf}${clock ? ` · ${clock.zone}` : ""}`);
  if (plan?.bothFit === false) console.log("Neither order fits.");
  if (plan?.first) console.log(`First: ${plan.first}${plan.overlapRequired ? " (overlap required)" : ""}`);
  for (const [status, windows] of Object.entries(groups)) {
    for (const row of windows) {
      const { startBy, cutoff } = row;
      const showStart = startBy !== cutoff || (!named && !clock);
      console.log(`${status}  ${row.action ?? row.key}  ${showStart ? `start by ${startBy}  ` : ""}cutoff ${cutoff}`);
    }
  }
}
