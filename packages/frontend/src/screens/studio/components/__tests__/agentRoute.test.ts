import { describe, expect, it, vi } from "vitest";
import type { ControllerAgentProfile } from "@instafy/sdk/agents";
import { agentRoutes, routeWarning } from "../agentRoute";

vi.mock("../../../../features/turnEngineRegistry", () => ({
  turnEngineAgentAiOf: (id: string) => id === "local" ? { agentAi: { label: "Local" } } : null,
  registeredTurnEngines: () => [],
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
  it("warns before using the same backup provider, only until reset", () => {
    const limited = { ...reviewer, primaryLimit: { resetsAt, backup: { credentialId: personal.id } } };
    const routes = agentRoutes([builder, limited], [personal], personal, owner, now);
    expect(routeWarning([...routes.values()], now)).toContain("Both agents would use Codex.");
    expect(agentRoutes([limited], [personal], personal, owner, Date.parse(resetsAt)).get("review")?.provider).toBe("Local");
  });
  it("offers a different action when there is no available backup", () => {
    const routes = agentRoutes([{ ...reviewer, primaryLimit: { resetsAt, backup: null } }], [], null, owner, now);
    expect(routeWarning([...routes.values()], now)).toContain("Wait or change AI.");
  });
});
