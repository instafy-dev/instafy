import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_MODEL_BYTES } from "../../../ar/modelFile";
import {
  createPlacementCode, matchesPlacementScope, matchPlacementHint, parsePlacementCode, placementHint, verifyPlacementCode,
  type Placement, type Saved, type Scope,
} from "../placementCode";

const now = Date.UTC(2026, 0, 1);
const expires = now + 15 * 60_000;
const scope: Scope = {
  projectId: "space-42", originId: "lab-local", path: "Models/Small arch.glb", liveBlobOid: "a".repeat(40),
};
const saved: Saved = { revision: "b".repeat(40), bytes: new Uint8Array([4, 8, 15, 16, 23, 42]) };
const placement: Placement = { scalePermille: 1157, orientation: "on-back" };
// Independent SHA-256 vector. The submitted revision need not be the live file.
const vector = "p1.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.1157b.1767226500000." +
  "sfuUEX8GG500r1z4FkBeuw.JJgnf-4crQavVm30WzFZlZdpL1lQPU2-w7Cj6GUZCQg";

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("chat placement hints", () => {
  const chat = "chat-12";
  const hint = vector + ".rTiKChpFADqe0vZFYdQwUg";
  const paths = ["Other.glb", scope.path];

  it("finds the exact tab offline while keeping paths and chat identifiers out of the suffix", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const viewer = { ...scope, url: "https://private.invalid/view", decision: "approve" };
    const result = await placementHint(vector, viewer, chat);
    expect(result).toBe(hint);
    expect(encodeURIComponent(result)).toBe(result);
    for (const value of [...Object.values(viewer), chat]) expect(result).not.toContain(value);
    expect(await matchPlacementHint(result, scope, chat, paths)).toEqual({ path: scope.path, text: vector });
    expect(fetch).not.toHaveBeenCalled();
    expect(() => parsePlacementCode(hint)).toThrow();
    expect(parsePlacementCode(vector).revision).toBe(saved.revision);
  });

  it("rejects a different project, origin, chat, exact path or placement", async () => {
    for (const change of [{ projectId: "space-43" }, { originId: "lab-cloud" }]) {
      expect(await matchPlacementHint(hint, { ...scope, ...change }, chat, paths)).toBeNull();
    }
    expect(await matchPlacementHint(hint, scope, "chat-13", paths)).toBeNull();
    expect(await matchPlacementHint(hint, scope, chat, ["Models/Small Arch.glb"])).toBeNull();
    for (const other of [hint.replace("1157b", "1158b"), hint.replace("JJgn", "AJgn"), hint.replace("rTiK", "aTiK")]) {
      expect(await matchPlacementHint(other, scope, chat, paths)).toBeNull();
    }
  });

  it("accepts up to 30 unique open paths and rejects duplicates", async () => {
    const thirty = [...Array.from({ length: 29 }, (_, i) => i + ".glb"), scope.path];
    expect(await matchPlacementHint(hint, scope, chat, thirty)).toEqual({ path: scope.path, text: vector });
    for (const candidates of [[], [...paths, scope.path], [...paths, "Other.glb"], [...thirty, "Extra.glb"]]) {
      expect(await matchPlacementHint(hint, scope, chat, candidates)).toBeNull();
    }
  });

  it("rejects missing or malformed fields and expires even while hashing", async () => {
    for (const bad of [vector, "", hint + ".", hint + "=", hint.slice(0, -1), hint.slice(0, -1) + "h",
      hint.replace("p1.", "p2."), hint.replace("1157b", "001b")]) {
      expect(await matchPlacementHint(bad, scope, chat, paths)).toBeNull();
    }
    for (const change of [{ originId: "" }, { projectId: " " }, { path: "../arch.glb" }, { path: "note.md" }]) {
      await expect(placementHint(vector, { ...scope, ...change }, chat)).rejects.toThrow();
    }
    await expect(placementHint(vector, scope, "bad\0chat")).rejects.toThrow();
    await expect(placementHint("p1.invalid", scope, chat)).rejects.toThrow();
    const matching = matchPlacementHint(hint, scope, chat, paths);
    const creating = placementHint(vector, scope, chat);
    vi.setSystemTime(expires);
    await expect(creating).rejects.toThrow();
    expect(await matching).toBeNull();
    expect(await matchPlacementHint(hint, scope, chat, paths)).toBeNull();
    await expect(placementHint(vector, scope, chat)).rejects.toThrow();
  });
});

describe("saved placement codes", () => {
  it("binds only the saved model, selected placement and scope in a compact fragment-safe code", async () => {
    const viewer = { ...scope, url: "https://private.invalid/view", allowCamera: true };
    const job = { ...placement, printer: "bench", decision: "approve" };
    const text = await createPlacementCode(viewer, saved, job);
    expect(text).toBe(vector);
    expect(encodeURIComponent(text)).toBe(text);
    for (const value of Object.values(scope)) expect(text).not.toContain(value);
    const code = parsePlacementCode(text);
    expect(code).toMatchObject({ version: 1, revision: saved.revision, placement, expiresAt: expires });
    expect(await matchesPlacementScope(scope, code)).toBe(true);
    await expect(verifyPlacementCode(scope, saved, code)).resolves.toBeUndefined();
  });

  it.each([100, 1000, 3000])("round-trips an upright model at %i permille", async scalePermille => {
    const upright = { scalePermille, orientation: "upright" } as const;
    const code = parsePlacementCode(await createPlacementCode(scope, saved, upright));
    expect(code.placement).toEqual(upright);
    await expect(verifyPlacementCode(scope, saved, code)).resolves.toBeUndefined();
  });

  it("rejects extra fields, unknown versions and noncanonical numbers, tags, padding and unused bits", () => {
    const short = vector.replace("1157b", "100u");
    for (const text of [
      "", short + ".", " " + short, short + "\n", short + "=", short.replace("p1.", "p2."),
      short.replace(saved.revision, saved.revision.toUpperCase()), short.replace("100u", "100x"),
      short.replace("100u", "0100u"), short.replace("100u", "99u"), short.replace("100u", "3001b"),
      short.replace(String(expires), "0" + expires), short.replace(String(expires), String(expires + 1)),
      short.replace("Beuw.", "Beux."), short.slice(0, -1) + "h", short.slice(0, -1),
      vector + ".approved", "p1." + "a".repeat(20_000),
    ]) expect(() => parsePlacementCode(text)).toThrow();
  });

  it("rechecks the exact lifetime even if a parsed code was kept open", async () => {
    const code = parsePlacementCode(vector);
    vi.setSystemTime(expires - 1);
    await expect(verifyPlacementCode(scope, saved, code)).resolves.toBeUndefined();
    vi.setSystemTime(expires);
    expect(() => parsePlacementCode(vector)).toThrow();
    expect(await matchesPlacementScope(scope, code)).toBe(false);
    await expect(verifyPlacementCode(scope, saved, code)).rejects.toThrow();
  });

  it("rejects identical bytes at a different path, project, origin or live file", async () => {
    const code = parsePlacementCode(vector);
    for (const change of [
      { projectId: "space-43" }, { originId: "lab-cloud" }, { path: "Models/Small Arch.glb" },
      { liveBlobOid: "f".repeat(40) },
    ]) {
      const other = { ...scope, ...change };
      expect(await matchesPlacementScope(other, code)).toBe(false);
      await expect(verifyPlacementCode(other, saved, code)).rejects.toThrow();
    }
  });

  it("a matching scope cannot validate different bytes, revision, scale, orientation, expiry or digest", async () => {
    const code = parsePlacementCode(vector);
    const bytes = saved.bytes.slice();
    bytes[bytes.length - 1]++;
    await expect(verifyPlacementCode(scope, { ...saved, bytes }, code)).rejects.toThrow();
    await expect(verifyPlacementCode(scope, { ...saved, revision: "c".repeat(40) }, code)).rejects.toThrow();
    for (const text of [
      vector.replace("1157b", "1158b"), vector.replace("1157b", "1157u"),
      vector.replace(String(expires), String(expires - 1)), vector.replace("JJgn", "AJgn"),
    ]) {
      const modified = parsePlacementCode(text);
      expect(await matchesPlacementScope(scope, modified)).toBe(true);
      await expect(verifyPlacementCode(scope, saved, modified)).rejects.toThrow();
    }
    const revision = "c".repeat(40);
    const modified = parsePlacementCode(vector.replace(saved.revision, revision));
    await expect(verifyPlacementCode(scope, { ...saved, revision }, modified)).rejects.toThrow();
  });

  it("refuses missing identifiers, noncanonical Git ids, invalid sizes and unsupported placements", async () => {
    for (const change of [{ projectId: "" }, { originId: " " }, { path: "" }, { liveBlobOid: "abc" }]) {
      await expect(createPlacementCode({ ...scope, ...change }, saved, placement)).rejects.toThrow();
    }
    for (const change of [
      { revision: "A".repeat(40) }, { bytes: new Uint8Array() }, { bytes: new Uint8Array(MAX_MODEL_BYTES + 1) },
    ]) await expect(createPlacementCode(scope, { ...saved, ...change }, placement)).rejects.toThrow();
    for (const scalePermille of [99, 3001, 150.5, NaN]) {
      await expect(createPlacementCode(scope, saved, { ...placement, scalePermille })).rejects.toThrow();
    }
    // @ts-expect-error Exercise runtime validation of an unsupported orientation.
    await expect(createPlacementCode(scope, saved, { ...placement, orientation: "other" })).rejects.toThrow();
  });
});
