import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { RuntimeMenuOption } from "../../../../runtime/useRuntimeMenu";
import { resolveInstafyAiMachine } from "../agentMachine";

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

  // MachinesPanel.test.tsx mounts the Machines page. ChatPanel cannot be
  // mounted in jsdom (see chatPanelTurnEngineWiring.test.ts), so this reads
  // its source.
  it("places the unpinned agents on Instafy AI in the chat's people list too", () => {
    const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
    const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");
    expect(chatPanel).toMatch(
      /if \(!pinnedId && onInstafyAi\) \{\s*option = resolveInstafyAiMachine\(option, runtimeMenu\.runtimeOptions\);\s*\}/,
    );
    expect(chatPanel).toContain('resolveRuntime(profile.runtimeId ?? null, credentialState === "managed")');
  });
});
