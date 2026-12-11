import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const PINNED =
  /^https:\/\/github\.com\/rathole-org\/rathole\/releases\/download\/v0\.5\.0\/rathole-[\w.-]+\.zip$/;
const LATEST =
  /^https:\/\/github\.com\/rathole-org\/rathole\/releases\/latest\/download\/rathole-[\w.-]+\.zip$/;

// RATHOLE_VERSION is read when the module loads. Each case loads it afresh with the variable it
// names, and the variable is put back as it was found.
const inherited = process.env.RATHOLE_VERSION;
const caches: string[] = [];
afterEach(() => {
  for (const dir of caches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (inherited === undefined) delete process.env.RATHOLE_VERSION;
  else process.env.RATHOLE_VERSION = inherited;
});

/**
 * The addresses one download asks for, with RATHOLE_VERSION set to `variable` (unset when
 * undefined) and `version` as the caller's option (left out when undefined). Nothing is
 * downloaded: the fetch answers 404, and the download fails after its address was asked for.
 */
async function addressesAskedFor(variable: string | undefined, version?: string): Promise<string[]> {
  if (variable === undefined) delete process.env.RATHOLE_VERSION;
  else process.env.RATHOLE_VERSION = variable;
  vi.resetModules();
  const { ensureRatholeBinary } = await import("./rathole.js");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-rathole-cache-"));
  caches.push(cacheDir);
  const asked: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    asked.push(String(input));
    return new Response("not here", { status: 404 });
  };

  await expect(
    ensureRatholeBinary({ cacheDir, fetchImpl, ...(version === undefined ? {} : { version }) }),
  ).rejects.toThrow("failed to download rathole (404)");
  return asked;
}

describe("the tunnel client's download", () => {
  it("asks the project's own releases, not the address it moved from", async () => {
    expect(await addressesAskedFor(undefined, "0.5.0")).toEqual([expect.stringMatching(PINNED)]);
  });

  it("asks for the version the brokers run when none is named", async () => {
    expect(await addressesAskedFor(undefined)).toEqual([expect.stringMatching(PINNED)]);
  });

  it("takes a version that is empty or blank for none", async () => {
    expect(await addressesAskedFor("")).toEqual([expect.stringMatching(PINNED)]);
    expect(await addressesAskedFor("  ")).toEqual([expect.stringMatching(PINNED)]);
    expect(await addressesAskedFor(undefined, "  ")).toEqual([expect.stringMatching(PINNED)]);
  });

  it("asks for the version named, by the variable or by the caller", async () => {
    expect(await addressesAskedFor("latest")).toEqual([expect.stringMatching(LATEST)]);
    expect(await addressesAskedFor(undefined, "latest")).toEqual([expect.stringMatching(LATEST)]);
    expect(await addressesAskedFor("0.4.8")).toEqual([
      expect.stringMatching(
        /^https:\/\/github\.com\/rathole-org\/rathole\/releases\/download\/v0\.4\.8\/rathole-[\w.-]+\.zip$/,
      ),
    ]);
  });
});
