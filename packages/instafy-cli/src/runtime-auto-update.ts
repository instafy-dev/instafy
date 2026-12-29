import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanUrl, fetchWithControllerAuth } from "./controller-fetch.js";
import { resolveActiveProfileName, resolveConfiguredAccessToken, type AccessTokenSource } from "./config.js";
import { checkRuntimeUpdate, currentRuntimeRevision, type RuntimeUpdateSource } from "./runtime-update-source.js";

const preference = path.join(os.homedir(), ".instafy", "cli-runtime-auto-update");

export function runtimeUpdatesEnabled(): boolean {
  try {
    return readFileSync(preference, "utf8").trim() === "on";
  } catch {
    return false;
  }
}

export function runtimeAutoUpdate(choice: string, json = false): void {
  if (choice === "on" || choice === "off") {
    mkdirSync(path.dirname(preference), { recursive: true });
    const temp = `${preference}.${randomUUID()}`;
    writeFileSync(temp, choice + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, preference);
  } else if (choice !== "status") {
    throw new Error("Choose on, off or status.");
  }
  const enabled = runtimeUpdatesEnabled();
  if (json) console.log(JSON.stringify({ enabled }));
  else console.log(enabled
    ? "Runtime auto-update is on. Start a runtime to follow its tagged Docker image or local binary when idle."
    : "Runtime auto-update is off.");
}

export interface RuntimeUpdateAccount {
  controllerUrl: string;
  projectId: string;
  runtimeId: string;
  tokenSource: AccessTokenSource;
  controllerAccessToken: string;
  profile: string | null;
  cwd: string;
}

export function runtimeOwnerToken(account: RuntimeUpdateAccount): string {
  if (account.tokenSource !== "config") return account.controllerAccessToken;
  // A folder's binding can change while this command is running. Stay with the
  // profile used at startup. The controller checks immutable runtime ownership.
  if (resolveActiveProfileName(account) !== account.profile) throw new Error("Profile changed.");
  const token = resolveConfiguredAccessToken(account);
  if (!token) throw new Error("Login required.");
  return token;
}

async function changeDrain(account: RuntimeUpdateAccount, action: "drain-if-idle" | "resume") {
  const { controllerUrl, projectId, runtimeId, tokenSource, profile, cwd } = account;
  const url = `${cleanUrl(controllerUrl)}/projects/${encodeURIComponent(projectId)}/runtime/${encodeURIComponent(runtimeId)}/${action}`;
  const { response } = await fetchWithControllerAuth({
    url, profile, cwd, tokenSource, accessToken: runtimeOwnerToken(account),
    init: { method: "POST", signal: AbortSignal.timeout(10_000) },
  });
  if (action === "drain-if-idle" && response.status === 409) return null;
  if (!response.ok) throw new Error("Controller could not confirm runtime activity.");
  const data = await response.json();
  if (data?.ok !== true || data.contractVersion !== 1 || data.runtimeId !== runtimeId) {
    throw new Error("Controller did not confirm this runtime.");
  }
  return data;
}

// The activity snapshot and the refusal of new leases must come from the same
// transaction. Never use a status poll (or the absence of terminal input) as
// evidence that an agent is idle.
export async function tryRuntimeUpdate(options: {
  account: RuntimeUpdateAccount;
  source: RuntimeUpdateSource;
  revision: string;
  enabled: () => boolean;
  replace: (revision: string) => Promise<void>;
}): Promise<"current" | "deferred" | "replaced"> {
  const { account, source, revision, enabled, replace } = options;
  if (!enabled()) return "deferred";
  const next = await checkRuntimeUpdate(source, revision);
  if (!next) return "current";
  if (!enabled()) return "deferred";
  // A busy machine never changes state. Older controllers must not fall
  // back to a manual drain, which could disrupt a queued placement.
  const status = await changeDrain(account, "drain-if-idle");
  if (status === null) return "deferred";
  if (status.status !== "draining") {
    throw new Error("Controller did not confirm a drain.");
  }
  let committed = false;
  try {
    // Refuse stale, malformed or busy replies. Recheck the file after the
    // network round trip, and the opt-in immediately before stopping.
    if (status.activeJobCount !== 0 || typeof status.drainExpiresAt !== "string" ||
        (source.runner === "process" && await currentRuntimeRevision(source) !== next) ||
        !(Date.parse(status.drainExpiresAt) - Date.now() >= 45_000) ||
        !enabled()) return "deferred";
    await replace(next);
    committed = true;
    return "replaced";
  } finally {
    if (!committed) {
      const resumed = await changeDrain(account, "resume");
      if (resumed.status !== "ready" || resumed.drainExpiresAt !== null) {
        throw new Error("Controller did not confirm a resume.");
      }
    }
  }
}
