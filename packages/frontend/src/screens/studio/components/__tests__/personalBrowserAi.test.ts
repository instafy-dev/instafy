import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registeredTurnEngines, registerTurnEngines } from "../../../../features/turnEngineRegistry";
import type { ControllerAgentProfile } from "../../../../sdk/instafy";
import { personalBrowserAiConnected, personalBrowserAiTarget, restoredPersonalBrowserHandles } from "../personalBrowserAi";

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
    expect(personalBrowserAiTarget(["missing", "writer", "@Helper", "octo"], agents, usedUp)).toEqual({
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

  it("holds the whole browser turn when any target would run on an engine", () => {
    expect(personalBrowserAiTarget(["local"], agents, managed)?.kind).toBe("engine");
    expect(personalBrowserAiTarget(["local"], agents, ownDefault)?.kind).toBe("engine");
    for (const other of ["writer", "missing", "octo"]) {
      expect(personalBrowserAiTarget([other, "local"], agents, managed)).toMatchObject({
        handle: "local", kind: "engine",
      });
    }
  });

  it("uses the controller's connection backup for a limited engine when logins cannot take the turn", () => {
    const local = agents.get("local")!;
    const choice = { backup: { credentialId: "own" }, checkAt: new Date(Date.now() + 60_000).toISOString(), blocked: false };
    const profile = {
      ...local,
      routeHint: {
        reason: "limited" as const, text: { ...choice, backup: { claudeCodeLoginId: "other-login" } },
        attachments: choice,
      },
    };
    const roster = new Map([["local", profile]]);
    expect(personalBrowserAiTarget(["local"], roster, managed)?.kind).toBe("personal");
    expect(personalBrowserAiConnected(["local"], roster, [{ id: "own" }])).toBe(true);
    profile.routeHint.attachments = { ...choice, checkAt: new Date(0).toISOString() };
    expect(personalBrowserAiTarget(["local"], roster, managed)?.kind).toBe("engine");
    expect(personalBrowserAiConnected(["local"], roster, [{ id: "own" }])).toBe(false);
  });

  it("requires a live connection on every recipient before bypassing the account gate", () => {
    const connections = [{ id: "own" }];
    expect(personalBrowserAiConnected(["@Writer"], agents, connections)).toBe(true);
    expect(personalBrowserAiConnected(["writer"], agents, [])).toBe(false);
    for (const others of [[], ["writer", "octo"], ["writer", "local"], ["writer", "unknown"]]) {
      expect(personalBrowserAiConnected(others, agents, connections)).toBe(false);
    }
  });

  it("checks a restored device draft's original recipient until it names someone else", () => {
    const saved = { runtimeOverride: { runtimeId: "here", runtimeDisplayName: null, preferRuntime: false }, targetAgentHandles: ["writer"] };
    expect(restoredPersonalBrowserHandles(saved, "here", [])).toEqual(["writer"]);
    expect(restoredPersonalBrowserHandles(saved, "here", ["local"])).toEqual(["local"]);
    expect(restoredPersonalBrowserHandles(saved, "elsewhere", [])).toBeNull();
    expect(restoredPersonalBrowserHandles({ targetAgentHandles: ["writer"] }, "here", [])).toBeNull();
    expect(restoredPersonalBrowserHandles({ ...saved, metadata: { artifactContext: {} } }, "here", [])).toBeNull();
  });

  it("returns no target for a message that reaches no agent", () => {
    expect(personalBrowserAiTarget([], agents, managed)).toBeNull();
    expect(personalBrowserAiTarget(["", " @ "], agents, managed)).toBeNull();
  });
});
