// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useHostAudioDiagnostics } from "../useHostAudioDiagnostics";

it("follows idle device changes and resumes periodic checks for active voice", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const devices = Object.assign(new EventTarget(), { enumerateDevices: vi.fn(async () => []) });
  const previous = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { value: devices, configurable: true });
  const root = createRoot(document.createElement("div"));
  function Probe({ idle }: { idle: boolean }) {
    useHostAudioDiagnostics({ idle, refreshIntervalMs: 15_000 });
    return null;
  }
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const changed = () => act(async () => { devices.dispatchEvent(new Event("devicechange")); });
  try {
    await act(async () => root.render(<Probe idle />));
    await advance(60_000);
    expect(devices.enumerateDevices).toHaveBeenCalledOnce();
    await changed();
    expect(devices.enumerateDevices).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<Probe idle={false} />));
    expect(devices.enumerateDevices).toHaveBeenCalledTimes(3);
    await advance(30_000);
    expect(devices.enumerateDevices).toHaveBeenCalledTimes(5);
    await act(async () => root.render(<Probe idle />));
    devices.enumerateDevices.mockClear();
    await advance(60_000);
    expect(devices.enumerateDevices).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await changed();
    expect(devices.enumerateDevices).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    if (previous) Object.defineProperty(navigator, "mediaDevices", previous);
    else Reflect.deleteProperty(navigator, "mediaDevices");
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
