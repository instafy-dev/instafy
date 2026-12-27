import { describe, expect, it, vi } from "vitest";
import type { ControllerAgentProfile } from "@instafy/sdk/agents";
import { agentRoutes, attachmentRefusal, firstRouteWarning, routeWarning } from "../agentRoute";

vi.mock("../../../../features/turnEngineRegistry", () => ({
  turnEngineAgentAiOf: (id: string) => id === "local" ? { engineId: id, agentAi: { label: "Local" } } : null,
  registeredTurnEngines: () => [{
    id: "local", agentAi: { label: "Local" },
    signIns: { refKey: "claudeCodeLoginId", firstForAgent: () => "login" },
  }],
}));

const owner = { hasDefaultCredential: true };
const personal = { id: "c", kind: "codex_auth_json", metadata: null, revokedAt: null };
const builder = {
  handle: "build", provider: "openai", credentialId: "c", id: "a", displayName: "Builder", description: null,
  bio: null, avatarSeed: "a", createdAt: "", updatedAt: "", model: null, runtimeId: null, reasoningEffort: null,
} satisfies ControllerAgentProfile;
const reviewer = { ...builder, handle: "review", id: "b", provider: "local", credentialId: null };
const now = Date.parse("2026-01-02T09:00:00Z");
const resetsAt = "2026-01-02T10:00:00Z";

describe("private composer preview", () => {
  it("uses the registered engine, and the personal connection on the other role", () => {
    const routes = agentRoutes([builder, reviewer], [personal], personal, owner, now);
    expect(routes.get("review")?.provider).toBe("Local");
    expect(routes.get("build")?.provider).toBe("Codex");
    expect(routeWarning([...routes.values()], now)).toBeNull();
  });
  it("does not claim a different provider for an agent using managed AI", () => {
    const managed = { hasDefaultCredential: false, managedAi: { enabled: true } };
    const routes = agentRoutes([{ ...builder, credentialId: null }], [], null, managed, now);
    expect(routes.get("build")).toMatchObject({ provider: "Instafy AI", providerKey: null });
  });
  it("marks an unavailable managed default as blocked without blocking explicit accounts or backups", () => {
    const managed = { hasDefaultCredential: false, managedAi: { enabled: true, available: false } };
    const inherited = { ...builder, handle: "default", credentialId: null };
    const backup = { ...inherited, handle: "backup", primaryLimit: { resetsAt, backup: { credentialId: personal.id } } };
    const routes = agentRoutes([inherited, builder, backup], [personal], null, managed, now);
    expect(routes.get("default")).toMatchObject({ provider: "Instafy AI", blocked: true });
    expect(routes.get("build")).toMatchObject({ provider: "Codex", blocked: false });
    expect(routes.get("backup")).toMatchObject({ provider: "Codex", blocked: false, backup: true });
  });
  it("warns before using the same backup provider, only until reset", () => {
    const limited = { ...reviewer, primaryLimit: { resetsAt, backup: { credentialId: personal.id } } };
    const routes = agentRoutes([builder, limited], [personal], personal, owner, now);
    expect(routeWarning([...routes.values()], now)).toContain("Both agents would use Codex.");
    expect(agentRoutes([limited], [personal], personal, owner, Date.parse(resetsAt)).get("review")?.provider).toBe("Local");
  });
  it("offers a different action when there is no available backup", () => {
    const routes = agentRoutes([{ ...reviewer, primaryLimit: { resetsAt, backup: null } }], [], null, owner, now);
    expect(routeWarning([...routes.values()], now)).toContain("Check again around");
  });
  it("honors the controller's attachment choice and keeps owner labels separate from providers", () => {
    const work = { ...personal, id: "work", label: "Work", kind: "openai_api_key" };
    const limited = {
      ...builder,
      routeHint: {
        reason: "limited" as const,
        text: { backup: { claudeCodeLoginId: "login" }, blocked: false, checkAt: resetsAt },
        attachments: { backup: { credentialId: work.id }, blocked: false, checkAt: resetsAt },
      },
    };
    const routes = (hasAttachments: boolean) => agentRoutes(
      [limited, reviewer], [personal, work], personal, owner, now, { hasAttachments },
    );
    expect(routes(false).get("build")).toMatchObject({ provider: "Local", backup: true, blocked: false });
    expect(routes(false).get("build")?.connectionKey).toBe(routes(false).get("review")?.connectionKey);
    expect(routes(true).get("build")).toMatchObject({
      provider: "OpenAI", providerKey: "openai", backup: true, accountLabel: "Work", blocked: false,
    });
    expect(routes(true).get("review")).toMatchObject({ blocked: true, issue: "attachments" });
    expect(routeWarning([...routes(true).values()], now)).not.toContain("Work");
  });
  it("says which agents can't take an attachment, and why, only while the message carries one", () => {
    const choice = { backup: { claudeCodeLoginId: "login" }, blocked: false, checkAt: resetsAt };
    const onlyEngineBackup = { ...builder, handle: "limited", routeHint: { reason: "limited" as const, text: choice, attachments: choice } };
    const refusal = (hasAttachments: boolean, handles: string[]) => attachmentRefusal(agentRoutes(
      [builder, reviewer, onlyEngineBackup], [personal], personal, owner, now, { hasAttachments },
    ), handles);
    const onLocal = "@review runs on Local, which can’t take attachments yet. Remove it or change AI.";
    expect(refusal(true, ["review"])).toBe(onLocal);
    expect(refusal(true, ["build", "review"])).toBe(onLocal);
    // Its own AI could take it: only the backup it would use now can't.
    expect(refusal(true, ["limited"])).toBe("@limited can’t use this attachment here. Remove it or change AI.");
    expect(refusal(true, ["build"])).toBeNull();
    expect(refusal(true, ["someone-new"])).toBeNull();
    expect(refusal(false, ["review", "limited"])).toBeNull();
  });
  it("does not claim the primary can accept a turn without its login", () => {
    const choice = { backup: { credentialId: personal.id }, blocked: false, checkAt: null };
    const agent = { ...reviewer, routeHint: { reason: "missing" as const, text: choice, attachments: choice } };
    const routes = agentRoutes([agent], [personal], personal, owner, now);
    expect(routes.get("review")).toMatchObject({ provider: "Codex", engine: false, backup: true, blocked: false });
    expect(routeWarning([...routes.values()], now)).toContain("@review has no Local sign-in.");
  });
  it("warns about both limits and opens the blocked agent first, including its earliest backup", () => {
    const choice = { backup: { credentialId: personal.id }, blocked: true, checkAt: resetsAt };
    const waiting = { ...builder, routeHint: { reason: "limited" as const, text: choice, attachments: choice } };
    const backup = { ...reviewer, primaryLimit: { resetsAt, backup: { credentialId: personal.id } } };
    const routes = [...agentRoutes([backup, waiting], [personal], personal, owner, now).values()];
    expect(firstRouteWarning(routes, now)?.handle).toBe("build");
    const warning = routeWarning(routes, now);
    expect(warning).toContain("@build");
    expect(warning).toContain("@review");
    expect(warning).not.toContain("Both agents");
    expect(warning).not.toContain("resets");
    expect(warning).toContain("Check again around");
  });
  it("distinguishes accounts on the same provider without deriving a label from private fields", () => {
    const work = { ...personal, id: "w", label: "Work" };
    const other = { ...personal, label: "person@example.com", metadata: { account_id: "opaque" } };
    const routes = agentRoutes([builder, { ...builder, handle: "other", credentialId: work.id }],
      [other, work], personal, owner, now);
    expect(routes.get("build")?.connectionKey).not.toBe(routes.get("other")?.connectionKey);
    expect(routes.get("build")?.providerKey).toBe(routes.get("other")?.providerKey);
    expect(routes.get("build")?.accountLabel).toBeNull();
    expect(routes.get("other")?.accountLabel).toBe("Work");
    expect(agentRoutes([builder], [{ ...personal, label: "Browser upload" }], personal, owner, now)
      .get("build")?.accountLabel).toBeNull();
  });
});
