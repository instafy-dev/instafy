import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveAccess = vi.hoisted(() => vi.fn());
vi.mock("../projectProviderAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projectProviderAccess")>()),
  resolveProjectCapabilityProviderAccess: resolveAccess,
}));

import { executeLocalCapabilityPrompt, resolveSingleLocalCapabilityHandleForPrompt } from "../localCapabilityRuntime";

const ask = (prompt: string) =>
  executeLocalCapabilityPrompt({ handle: "octo", prompt, sessionId: "session", runtimeMode: "test", projectId: "space" });

describe("a camera or lamp request in a space without the device", () => {
  beforeEach(() => {
    // What access answers when nothing offers the capability: the capability's own id.
    resolveAccess.mockReset().mockImplementation(async ({ capabilityId }: { capabilityId: string }) => ({
      providerId: capabilityId,
      provider: null,
      allowed: false,
      source: "project_integration_denied",
      reason: `No discoverable provider for capability ${capabilityId} is attached to this project.`,
    }));
  });

  it.each([
    ["take a photo", "Octo cannot use Camera in this project yet."],
    ["turn on the lamp", "Octo cannot use Simulated devices in this project yet."],
  ])("names the device a person knows for %j", async (prompt, sentence) => {
    const result = await ask(prompt);
    expect(result.responseText).toContain(sentence);
    expect(result.responseText).not.toMatch(/camera_observation|device_toggle/u);
  });

  it("uses a found provider's own title", async () => {
    resolveAccess.mockResolvedValue({
      providerId: "porch-camera",
      provider: { id: "porch-camera", title: "Porch camera" },
      allowed: false,
      source: "project_integration_denied",
      reason: "Provider porch-camera is not attached to this project.",
    });
    expect((await ask("take a photo")).responseText).toContain("Octo cannot use Porch camera in this project yet.");
  });
});

describe("resolveSingleLocalCapabilityHandleForPrompt", () => {
  it("leaves a message that carries files to the agent", () => {
    const resolve = (carriesAttachments: boolean) =>
      resolveSingleLocalCapabilityHandleForPrompt({ targetHandles: ["octo"], prompt: "look at this!", carriesAttachments });
    expect(resolve(false)).toBe("octo");
    expect(resolve(true)).toBeNull();
  });
});
