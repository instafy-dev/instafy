import { beforeEach, describe, expect, it } from "vitest";
import {
  createDeviceToggleExecutor,
  resetSimulatedDevicePowerState,
  resolveDeviceTogglePrompt,
} from "../deviceToggleCapability";

describe("device toggle capability", () => {
  beforeEach(() => {
    resetSimulatedDevicePowerState();
  });

  it("parses supported desk lamp prompts", () => {
    expect(resolveDeviceTogglePrompt("@octo turn on the desk lamp")).toMatchObject({
      deviceId: "desk_lamp",
      targetState: "on",
    });
    expect(resolveDeviceTogglePrompt("@octo switch off the lamp")).toMatchObject({
      deviceId: "desk_lamp",
      targetState: "off",
    });
    expect(resolveDeviceTogglePrompt("@octo hello")).toBeNull();
  });

  it.each([
    "turn on the lamp",
    "Could you switch off the lights, please?",
    "hey octo, toggle my desk lamp",
    "activate the light",
  ])("takes %j to the lamp", (prompt) => {
    expect(resolveDeviceTogglePrompt(prompt)).toMatchObject({ deviceId: "desk_lamp" });
  });

  it.each([
    "Add a light/dark theme toggle",
    "add a toggle that switches between light and dark",
    "toggle the light mode",
    "turn on the light theme",
    "make the background light and activate the menu on hover",
    "the traffic light demo should toggle every second",
    "add a switch to turn off the lights",
    "make a smart home app that can turn on the lamp",
  ])("leaves %j to the agent", (prompt) => {
    expect(resolveDeviceTogglePrompt(prompt)).toBeNull();
  });

  it("toggles simulated device state through the executor", () => {
    const executor = createDeviceToggleExecutor({});

    const first = executor.execute({
      capabilityId: "device_toggle",
      actionId: "set_device_power",
      input: {
        prompt: "@octo turn on the desk lamp",
      },
    });
    expect(first).toMatchObject({
      ok: true,
      capabilityId: "device_toggle",
      actionId: "set_device_power",
      value: {
        powerState: "on",
      },
    });

    const second = executor.execute({
      capabilityId: "device_toggle",
      actionId: "set_device_power",
      input: {
        prompt: "@octo toggle the lamp",
      },
    });
    expect(second).toMatchObject({
      ok: true,
      value: {
        powerState: "off",
      },
    });
  });
});
