// @vitest-environment jsdom

import { expect, it, vi } from "vitest";

it("keeps a late composer resize in the account that is leaving", async () => {
  vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
  try {
    const first = await import("../composerOutline");
    sessionStorage.setItem("instafy.account.127", "11111111-1111-4111-8111-111111111111");
    vi.resetModules(); // The new document selects the other account.
    const second = await import("../composerOutline");
    first.rememberComposerRow(new DOMRect(0, 0, 356, 92));
    const row = document.createElement("div");
    Object.defineProperty(row, "clientWidth", { value: 356 });
    second.sizeComposerOutline(row);
    expect(row.style.height).toBe("");
    first.sizeComposerOutline(row);
    expect(row.style.height).toBe("92px");
  } finally {
    sessionStorage.clear();
    vi.unstubAllEnvs();
  }
});
