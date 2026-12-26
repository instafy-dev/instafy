import type { ReadyResult } from "@capawesome/capacitor-live-update";

type StartupResult = Readonly<Pick<ReadyResult, "currentBundleId" | "rollback">>;

// The plugin clears rollback on ready(). Keep only the first observation
// for this document, even if it failed. A later refresh cannot recover it.
let startup: StartupResult | null | undefined;

export function recordNativeOtaStartup(result: ReadyResult | null): void {
  if (startup !== undefined) return;
  const bundle = result?.currentBundleId;
  startup = typeof result?.rollback === "boolean" &&
    (bundle === null || (typeof bundle === "string" && bundle.trim().length > 0))
    ? Object.freeze({ currentBundleId: bundle, rollback: result.rollback })
    : null;
}

export function readNativeOtaStartup(): StartupResult | null {
  return startup ?? null;
}
