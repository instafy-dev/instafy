import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { RuntimeMenuOption } from "../../../../runtime/useRuntimeMenu";
import {
  agentRunsOnInstafyAi,
  partnerMachineHint,
  resolveAgentTurnMachine,
  resolveInstafyAiMachine,
  resolveOwnMachine,
} from "../agentMachine";

vi.mock("../../../../features/turnEngineRegistry", () => ({
  turnEngineAgentAiOf: (provider: string | null) => (provider === "claude-code" ? { engineId: provider } : null),
}));

describe("partnerMachineHint", () => {
  it("only sends owners to Machines when a private machine is listed", () => {
    const first = { runtimeId: "a", provider: "self-hosted", isPrivateSelfHosted: true, isLocal: true,
      isPreferred: false, idleTtlSeconds: 30, health: "online" as const, status: "running" };
    const second = { ...first, runtimeId: "b" };
    expect(partnerMachineHint([], true)).toBe("desktop");
    expect(partnerMachineHint([], false)).toBe("instructions");
    expect(partnerMachineHint([{ ...first, provider: "hosted" }, { ...second, isPrivateSelfHosted: false }], false))
      .toBe("instructions");
    expect(partnerMachineHint([first, { ...second, health: "offline" }], false)).toBe("machines");
    expect(partnerMachineHint([first, { ...second, lastSeenAt: "2001-01-01T00:00:00Z" }], false)).toBe("machines");
    expect(partnerMachineHint([first, second], false)).toBeUndefined();
  });
});

describe("resolveOwnMachine", () => {
  it("is the machine an agent is pinned to, until that one is off or gone", () => {
    // A controller that does not say: it keeps the agent's turns there all the same.
    const unsaid = {};
    const on = { runsItsAgents: true };
    const machines = new Map<string, { runsItsAgents?: boolean }>([
      ["unsaid", unsaid],
      ["on", on],
      ["off", { runsItsAgents: false }],
    ]);
    expect(resolveOwnMachine("unsaid", machines)).toBe(unsaid);
    expect(resolveOwnMachine(" on ", machines)).toBe(on);
    for (const runtimeId of ["off", "gone", "", null, undefined]) {
      expect(resolveOwnMachine(runtimeId, machines)).toBeNull();
    }
  });
});

describe("resolveAgentTurnMachine", () => {
  type Machine = Pick<RuntimeMenuOption, "id" | "isAuto" | "isPrivateSelfHosted" | "runsItsAgents" | "state">;
  const machinesOf = (currentRuntime: Machine, runtimeOptions: Machine[]) => ({
    currentRuntime,
    runtimeOptions,
    runtimeOptionsById: new Map(runtimeOptions.flatMap((machine) => (machine.id ? [[machine.id, machine] as const] : []))),
  });
  const computer: Machine = { id: "computer", state: "online", isPrivateSelfHosted: true };
  const hosted: Machine = { id: "hosted", state: "online", isPrivateSelfHosted: false };
  const starting: Machine = { id: "starting", state: "booting", isPrivateSelfHosted: false, runsItsAgents: true };
  const off: Machine = { id: "off", state: "offline", isPrivateSelfHosted: false, runsItsAgents: false };

  it("is the agent's own machine while that one runs its agents, on any AI, and else the space's", () => {
    const machines = machinesOf(computer, [computer, hosted, starting, off]);
    for (const onInstafyAi of [false, true]) {
      expect(resolveAgentTurnMachine("starting", onInstafyAi, machines)).toEqual({ machine: starting, pinned: true });
    }
    expect(resolveAgentTurnMachine("off", false, machines)).toEqual({ machine: computer, pinned: false });
    // Instafy AI does not run on a person's own computer.
    expect(resolveAgentTurnMachine("off", true, machines)).toEqual({ machine: hosted, pinned: false });
    expect(resolveAgentTurnMachine(null, true, machinesOf(computer, [computer]))).toEqual({ machine: null, pinned: false });
  });

  it("names the machine that is up for Auto, and Auto only while none is", () => {
    const auto: Machine = { id: null, state: "online", isAuto: true };
    expect(resolveAgentTurnMachine(null, false, machinesOf(auto, [off, hosted])).machine).toBe(hosted);
    expect(resolveAgentTurnMachine(null, false, machinesOf(auto, [off])).machine).toBe(auto);
    expect(resolveAgentTurnMachine(null, false, machinesOf(off, [off, hosted])).machine).toBe(off);
  });

  // MachinesPanel.test.tsx mounts the Machines page, and
  // useChatAgentRoster.profiles.test.tsx the agent's card. ChatPanel cannot be
  // mounted in jsdom (see chatPanelTurnEngineWiring.test.ts), so this reads
  // its source.
  it("places each agent in the chat's people list, and on its card, by the same machines and AI", () => {
    const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
    const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");
    expect(chatPanel).toContain(
      "const { machine: option, pinned } = resolveAgentTurnMachine(runtimeId, onInstafyAi, runtimeMenu);",
    );
    expect(chatPanel).toMatch(
      /: pinned\s*\? "dedicated"\s*: "shared";\s*return \{\s*id: option\.id \?\? "shared-runtime",/,
    );
    expect(chatPanel).toContain(
      "resolveRuntime(profile.runtimeId ?? null, agentRunsOnInstafyAi(profile, agentDefaultAi) === true)",
    );
    expect(chatPanel).toMatch(/useAgentProfileCards\(\{[^}]*defaultAi: agentDefaultAi,\s*machines: runtimeMenu,/);
  });
});

describe("resolveInstafyAiMachine", () => {
  type Machine = Pick<RuntimeMenuOption, "id" | "isAuto" | "isPrivateSelfHosted" | "state">;
  const computer: Machine = { id: "computer", state: "online", isPrivateSelfHosted: true };
  const othersComputer: Machine = { id: "other-computer", state: "online", isPrivateSelfHosted: true };
  const stoppedHosted: Machine = { id: "stopped-hosted", state: "offline", isPrivateSelfHosted: false };
  const hosted: Machine = { id: "hosted", state: "online", isPrivateSelfHosted: false };
  const auto: Machine = { id: null, state: "online", isAuto: true };

  it("is the selected machine, unless that is a person's own computer", () => {
    const options = [computer, hosted, stoppedHosted];
    expect(resolveInstafyAiMachine(hosted, options)).toBe(hosted);
    expect(resolveInstafyAiMachine(stoppedHosted, options)).toBe(stoppedHosted);
    // A controller that does not say whose computer it is.
    const unsaid: Machine = { id: "unsaid", state: "online" };
    expect(resolveInstafyAiMachine(unsaid, [unsaid, hosted])).toBe(unsaid);
    // No machine is up: the policy stands for the one that will start.
    expect(resolveInstafyAiMachine(auto, options)).toBe(auto);
    expect(resolveInstafyAiMachine(null, options)).toBeNull();
  });

  it("is a hosted machine while a person's own computer is selected, one that is off only when none is not", () => {
    expect(resolveInstafyAiMachine(computer, [computer, othersComputer, auto, stoppedHosted, hosted])).toBe(hosted);
    const starting: Machine = { ...hosted, id: "starting", state: "booting" };
    expect(resolveInstafyAiMachine(computer, [computer, stoppedHosted, starting])).toBe(starting);
    expect(resolveInstafyAiMachine(computer, [computer, othersComputer, auto, stoppedHosted])).toBe(stoppedHosted);
    expect(resolveInstafyAiMachine(computer, [computer, othersComputer, auto])).toBeNull();
  });
});

describe("agentRunsOnInstafyAi", () => {
  const instafyAi = { hasDefaultCredential: false, managedAi: { enabled: true } };

  it("is an agent with no AI of its own, for a person with no default connection", () => {
    expect(agentRunsOnInstafyAi({}, instafyAi)).toBe(true);
    expect(agentRunsOnInstafyAi({ provider: "openai", credentialId: null }, instafyAi)).toBe(true);
    // Its prompts for the day are used up: the next one runs there all the same.
    const usedUp = { hasDefaultCredential: false, managedAi: { enabled: true, available: false } };
    expect(agentRunsOnInstafyAi({}, usedUp)).toBe(true);

    expect(agentRunsOnInstafyAi({}, { ...instafyAi, hasDefaultCredential: true })).toBe(false);
    expect(agentRunsOnInstafyAi({}, { hasDefaultCredential: false, managedAi: { enabled: false } })).toBe(false);
    expect(agentRunsOnInstafyAi({}, { hasDefaultCredential: false, managedAi: null })).toBe(false);
  });

  it("is unknown until the page has read the account, but never for an agent with its own AI", () => {
    expect(agentRunsOnInstafyAi({}, null)).toBeNull();
    for (const own of [{ credentialId: "credential-1" }, { provider: "claude-code" }]) {
      expect(agentRunsOnInstafyAi(own, null)).toBe(false);
      expect(agentRunsOnInstafyAi(own, instafyAi)).toBe(false);
    }
  });
});
