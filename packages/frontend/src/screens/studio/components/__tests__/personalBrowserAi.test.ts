import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registeredTurnEngines, registerTurnEngines } from "../../../../features/turnEngineRegistry";
import type { ControllerAgentProfile } from "../../../../sdk/instafy";
import { personalBrowserAiTarget } from "../personalBrowserAi";

const originalEngines = registeredTurnEngines();
beforeAll(() => registerTurnEngines([{
  id: "local-engine",
  agentAi: {
    label: "Local engine", icon: null, description: "", offeredBy: () => true, describeSaveRefusal: () => null,
  },
}]));
afterAll(() => registerTurnEngines(originalEngines));

const managed = { hasDefaultCredential: false, managedAi: { enabled: true } };
const ownDefault = { ...managed, hasDefaultCredential: true };
const octo = { id: "1", handle: "octo", displayName: "Octo", provider: "assistant", credentialId: null };
const agents = new Map<string, Pick<ControllerAgentProfile, "id" | "handle" | "displayName" | "provider" | "credentialId">>([
  ["octo", octo],
  ["helper", { id: "2", handle: "helper", displayName: " Helper ", provider: "openai", credentialId: null }],
  ["writer", { id: "3", handle: "writer", displayName: null, provider: "openai", credentialId: "own" }],
  ["local", { id: "4", handle: "local", displayName: null, provider: "local-engine", credentialId: null }],
]);

describe("personalBrowserAiTarget", () => {
  it("uses Octo’s pinned connection even if the account defaults to Instafy AI", () => {
    const pinned = new Map([["octo", { ...octo, credentialId: "own" }]]);
    expect(personalBrowserAiTarget([" @Octo "], pinned, managed)).toEqual({
      handle: "octo", name: "Octo", agentId: "1", kind: "personal",
    });
  });

  it("uses the named recipient and the account default only when needed", () => {
    expect(personalBrowserAiTarget(["@WRITER"], agents, managed)).toEqual({
      handle: "writer", name: "@writer", agentId: "3", kind: "personal",
    });
    expect(personalBrowserAiTarget(["octo"], agents, ownDefault)?.kind).toBe("personal");
    expect(personalBrowserAiTarget(["octo"], agents, managed)?.kind).toBe("managed");
  });

  it("names the first managed recipient even with mixed targets and an exhausted allowance", () => {
    const usedUp = { hasDefaultCredential: false, managedAi: { enabled: true, available: false } };
    expect(personalBrowserAiTarget(["missing", "local", "writer", "@Helper", "octo"], agents, usedUp)).toEqual({
      handle: "helper", name: "Helper", agentId: "2", kind: "managed",
    });
  });

  it("does not infer an AI from an unresolved profile, unloaded default, or disabled managed AI", () => {
    expect(personalBrowserAiTarget(["writer", "missing"], agents, managed)).toEqual({
      handle: "missing", name: "@missing", kind: "unknown",
    });
    for (const managedAi of [null, { enabled: false }]) {
      const account = { hasDefaultCredential: false, managedAi };
      expect(personalBrowserAiTarget(["octo"], agents, account)?.kind).toBe("unknown");
      expect(personalBrowserAiTarget(["writer"], agents, account)?.kind).toBe("personal");
    }
  });

  it("only requests setup on a managed-disabled server when it explicitly requires a connection", () => {
    const account = { hasDefaultCredential: false, managedAi: { enabled: false } };
    expect(personalBrowserAiTarget(["octo"], agents, account, true)?.kind).toBe("missing");
    expect(personalBrowserAiTarget(["octo"], agents, account, false)?.kind).toBe("unknown");
    expect(personalBrowserAiTarget(["writer"], agents, account, true)?.kind).toBe("personal");
  });

  it("distinguishes an engine-only message from one that reaches an agent on a connection", () => {
    expect(personalBrowserAiTarget(["local"], agents, managed)?.kind).toBe("engine");
    expect(personalBrowserAiTarget(["local"], agents, ownDefault)?.kind).toBe("engine");
    expect(personalBrowserAiTarget(["local", "writer"], agents, managed)?.kind).toBe("personal");
    expect(personalBrowserAiTarget(["local", "missing"], agents, managed)?.kind).toBe("unknown");
  });

  it("returns no target for a message that reaches no agent", () => {
    expect(personalBrowserAiTarget([], agents, managed)).toBeNull();
    expect(personalBrowserAiTarget(["", " @ "], agents, managed)).toBeNull();
  });
});
