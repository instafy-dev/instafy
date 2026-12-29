// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackTypingPeers } from "../peerTyping";

describe("peer typing", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("uses no timer at rest and renews a peer without publishing an unchanged list", () => {
    const changed = vi.fn();
    const peers = trackTypingPeers(changed);
    expect(vi.getTimerCount()).toBe(0);
    peers.update("a", true);
    vi.advanceTimersByTime(2000);
    peers.update("a", true);
    vi.advanceTimersByTime(3499);
    expect(changed).toHaveBeenCalledExactlyOnceWith(["a"]);
    vi.advanceTimersByTime(1);
    expect(changed).toHaveBeenLastCalledWith([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles stops and expiry independently and ignores late events from a closed channel", () => {
    const changed = vi.fn();
    const peers = trackTypingPeers(changed);
    peers.update("a", true);
    peers.update("b", true);
    vi.advanceTimersByTime(1000);
    peers.update("c", true);
    peers.update("b", false);
    peers.update("b", false);
    expect(changed).toHaveBeenLastCalledWith(["a", "c"]);
    vi.advanceTimersByTime(2500);
    expect(changed).toHaveBeenLastCalledWith(["c"]);
    peers.dispose();
    peers.update("d", true);
    vi.advanceTimersByTime(5000);
    expect(changed).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
  });
});
