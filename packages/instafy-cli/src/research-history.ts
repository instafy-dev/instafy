import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A personal, local preview for owners who grade repeated work. Only the
// trusted evaluator writes observations. A model can never supply an instruction.
type Profile = {
  id: string; provider: string; updatedAt?: string; credentialId?: string; claudeCodeLoginId?: string;
  routeHint?: unknown; primaryLimit?: unknown; backupAis?: unknown[]; supportsAgentReview?: boolean;
};
type Observation = {
  scope: string; episode: string; time: number; soloMs: number; pairMs: number;
  outcome: "neutral" | "regressed" | "prevented" | "evidence" | "uncertain";
};
const digest = (fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const lifetime = 30 * 86_400_000;

export function researchScope(controller: string, space: string, series: string, lead: Profile, helper: Profile) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(series)) {
    throw new Error("Use a short name for this series of similar questions.");
  }
  // Both profiles come from /me/agents for the current space. A default
  // local login can change between runs, so require a named primary.
  const pair = [lead, helper].map(p => {
    const account = p.provider === "claude-code" ? p.claudeCodeLoginId : p.credentialId;
    if (!account || p.routeHint || p.primaryLimit || !Array.isArray(p.backupAis) || p.backupAis.length) {
      throw new Error("Learning requires two available primary accounts without backup routes.");
    }
    if (p.provider === "claude-code" && !p.supportsAgentReview) {
      throw new Error("This controller does not support a handoff to a specific local agent.");
    }
    return [p.id, p.provider, account, p.updatedAt];
  });
  if (lead.id === helper.id || pair[0][2] === pair[1][2]) {
    throw new Error("Choose agents using different primary accounts for learning.");
  }
  return digest(["research-experience-v1", controller, space, pair, series]);
}

export function historyHint(scope: string, rows: unknown, now = Date.now()): string | undefined {
  if (!Array.isArray(rows) || rows.length > 64 || !Number.isSafeInteger(now)) return;
  const seen = new Set<string>();
  const fresh: Observation[] = [];
  for (const row of rows) {
    if (!row || Object.keys(row).sort().join(",") !== "episode,outcome,pairMs,scope,soloMs,time" ||
        row.scope !== scope || typeof row.episode !== "string" || !/^[a-f0-9]{64}$/.test(row.episode) ||
        seen.has(row.episode) || !Number.isSafeInteger(row.time) || row.time <= 0 || row.time > now ||
        !["neutral", "regressed", "prevented", "evidence", "uncertain"].includes(row.outcome) ||
        ![row.pairMs, row.soloMs].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 1_800_000)) return;
    seen.add(row.episode);
    if (now - row.time < lifetime) fresh.push(row);
  }
  const n = fresh.length;
  if (n < 2 || fresh.some(row => row.outcome === "regressed" || row.outcome === "uncertain")) return;
  const caught = fresh.filter(row => row.outcome === "prevented").length;
  if (caught) {
    return "In " + caught + " of " + n + " comparable verified decisions here, a second reader caught a material error that the final answer fixed. Consider a separate check when a similar risk exists. A past catch is not proof of a problem here.";
  }
  if (fresh.every(row => row.outcome === "neutral" && row.pairMs > row.soloMs)) {
    return "On " + n + " comparable verified decisions here, the lead was correct and a second pass added time without a verified new finding. Prefer handling a similar case yourself unless a specific uncertainty could change the decision.";
  }
}

export function readResearchHint(scope: string, episode: string): string | undefined {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (!process.getuid || !O_NOFOLLOW || !/^[a-f0-9]{64}$/.test(scope)) return;
  try {
    const uid = process.getuid();
    let root = path.resolve(os.homedir());
    for (const part of ["", ".instafy", "research", "observations", scope]) {
      root = path.join(root, part);
      const dir = fs.lstatSync(root);
      if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022)) return;
      if ((part === scope || part === "observations") && (dir.mode & 0o777) !== 0o700) return;
    }
    const entries = fs.readdirSync(root).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    if (entries.length > 64) return;
    const rows: unknown[] = [];
    for (const name of entries) {
      if (name === episode + ".json") continue;
      const fd = fs.openSync(path.join(root, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 1024 || stat.uid !== uid ||
            stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) return;
        const text = fs.readFileSync(fd, "utf8").trim();
        const row = JSON.parse(text);
        if (row?.episode !== name.slice(0, -5) || JSON.stringify(row) !== text) return;
        rows.push(row);
      } finally { fs.closeSync(fd); }
    }
    return historyHint(scope, rows);
  } catch {
    return;
  }
}
