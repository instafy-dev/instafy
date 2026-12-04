import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ensureRatholeBinary } from "./rathole.js";

const caches: string[] = [];
afterEach(() => {
  for (const dir of caches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the tunnel client's download", () => {
  // Nothing is downloaded here: the fetch answers 404, and the download fails after its address
  // was asked for.
  it("asks the project's own releases, not the address it moved from", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-rathole-cache-"));
    caches.push(cacheDir);
    const asked: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      asked.push(String(input));
      return new Response("not here", { status: 404 });
    };

    await expect(ensureRatholeBinary({ cacheDir, fetchImpl, version: "0.5.0" })).rejects.toThrow(
      "failed to download rathole (404)",
    );

    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(
      /^https:\/\/github\.com\/rathole-org\/rathole\/releases\/download\/v0\.5\.0\/rathole-[\w.-]+\.zip$/,
    );
  });
});
