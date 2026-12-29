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

export async function compareTime(options: { json?: boolean }) {
  const bytes = await readStdinBytes(65_536, "Time input");
  const input = jsonObject(parseJson(bytes, "Time input"), ["asOf", "windows"], "Time input");
  const now = instant(input.asOf, "asOf");
  if (!Array.isArray(input.windows) || input.windows.length > 256) {
    throw new Error("Provide an array of up to 256 windows.");
  }
  const keys = new Set<string>();
  const rows = input.windows.map((raw, index) => {
    const label = `windows[${index}]`;
    const { key, start, minutes, workMinutes = 0 } =
      jsonObject(raw, ["key", "start", "minutes", "workMinutes"], label);
    if (typeof key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key) || keys.has(key)) {
      throw new Error(`${label}.key must be a unique 1–64 character identifier starting with a letter or digit (letters, digits, _ and -).`);
    }
    keys.add(key);
    const cutoff = instant(start, `${label}.start`) + durationMs(minutes, `${label}.minutes`);
    const startBy = cutoff - durationMs(workMinutes, `${label}.workMinutes`);
    return { key, cutoff: utc(cutoff), startBy: utc(startBy), slackMs: startBy - now, remainingMs: cutoff - now };
  });
  rows.sort((a, b) => a.slackMs - b.slackMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const groups = {
    feasible: rows.filter(row => row.remainingMs > 0 && row.slackMs >= 0),
    atRisk: rows.filter(row => row.remainingMs > 0 && row.slackMs < 0),
    elapsed: rows.filter(row => row.remainingMs <= 0),
  };
  if (options.json) {
    console.log(JSON.stringify({ asOf: input.asOf, ...groups }));
    return;
  }
  console.log(`As of ${input.asOf}`);
  for (const [status, windows] of Object.entries(groups)) {
    for (const row of windows) console.log(`${status}  ${row.key}  start by ${row.startBy}  cutoff ${row.cutoff}`);
  }
}
