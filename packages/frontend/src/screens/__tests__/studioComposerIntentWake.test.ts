import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// IdleStopHold exercises the recovery effects. The layout used to install
// capture listeners that bypassed them on pointerdown, before even one
// character was typed. Keep that global wiring out of the layout.
const screensDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const studioLayout = fs.readFileSync(path.resolve(screensDir, "StudioLayout.tsx"), "utf8");

describe("StudioLayout machine wake", () => {
  it("leaves machine requests to Send and the machine controls", () => {
    expect(studioLayout).not.toMatch(/\buseComposerIntentWake\b/);
    expect(studioLayout).not.toMatch(/\bclearIdlePaused\b/);
    expect(studioLayout).not.toMatch(/\bclearRestoredAwaitingIntent\b/);
    expect(studioLayout).not.toMatch(/\bensureHostedRuntime\s*\(/);
  });
});
