import { pluginKeyAuth, signInReturnUrl } from "@instafy/sdk/plugin-auth";
import type { Cookie, WebContents } from "electron";
export { pluginKeyAuth, signInReturnUrl };

export type PersonalBrowserHumanInputRequest = {
  version: 1;
  handoffId: string;
  origin: string;
  createdAtMs: number;
  expiresAtMs: number;
  fields: Array<{ label: string }>;
};

export function requireHumanInputIndices(payload: unknown): number[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Human input requires observed field indices.");
  }
  const record = payload as Record<string, unknown>;
  const indices = record.indices;
  if (Object.keys(record).some((key) => key !== "indices") ||
      !Array.isArray(indices) || indices.length < 1 || indices.length > 8 ||
      indices.some((value) => !Number.isInteger(value) || value < 0 || value > 499) ||
      new Set(indices).size !== indices.length) {
    throw new Error("Human input requires one to eight unique fresh field indices.");
  }
  return indices as number[];
}

/** Automatic continuation is only offered for a plain HTTPS settings URL. */
export function guidedSetupDestination(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && value === url.href && value === url.origin + url.pathname
      ? url : null;
  } catch {
    return null;
  }
}

/**
 * One guided handoff, scoped to the WebContents that highlighted the field.
 * Neither a redirect nor a cookie alone proves that the user finished. Only
 * consider a server cookie that applies to the destination after the person
 * interacted with the login page. Never inspect a key, cookie name or value.
 */
export function watchGuidedSignIn(
  contents: WebContents,
  destination: URL,
  request: PersonalBrowserHumanInputRequest,
  readyPage: (page: WebContents, requiredAction?: string) => Promise<boolean>,
  notify: () => void,
) {
  const cookies = contents.session.cookies;
  const returnUrl = signInReturnUrl(destination.href);
  const requiredAction = pluginKeyAuth(destination.href)?.signedInControl;
  let interacted = false;
  let changed = false;
  let ready = false;
  let stopped = false;
  let generation = 0;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const atDestination = () => !stopped && Date.now() < request.expiresAtMs && !contents.isDestroyed() &&
    !contents.isLoadingMainFrame() && contents.getURL() === returnUrl;
  const check = async () => {
    const before = generation;
    return atDestination() && await readyPage(contents, requiredAction).catch(() => false) && before === generation && atDestination();
  };
  const input = (_event: unknown, event: { type: string; code?: string }) => {
    if (event.type !== "mouseDown" && event.type !== "keyDown") return;
    if (event.code === "Escape" || ready || contents.getURL() === returnUrl) return stop();
    interacted = true;
  };
  const start = ({ isMainFrame }: { isMainFrame: boolean }) => {
    if (!isMainFrame) return;
    generation++;
    clearTimeout(settle);
    if (ready) stop();
  };
  const schedule = () => {
    if (!changed || ready || !atDestination()) return;
    const before = ++generation;
    clearTimeout(settle);
    // Let an SPA render its next challenge. A sparse loading shell is not
    // evidence. Leave manual continuation available on every failure.
    let remaining = 6;
    const sample = async () => {
      const clear = await check();
      if (before !== generation || !atDestination()) return;
      if (clear) {
        ready = true;
        cookies.off("changed", cookie);
        notify();
      } else if (--remaining) {
        settle = setTimeout(sample, 750);
      }
    };
    settle = setTimeout(sample, 750);
  };
  const cookie = (_event: unknown, item: Cookie, cause: string, removed: boolean) => {
    if (!interacted || removed || !item.httpOnly || !item.secure || (cause !== "inserted" && cause !== "explicit")) return;
    const domain = item.domain?.replace(/^\./, "");
    if (!domain || (destination.hostname !== domain && (item.hostOnly !== false || !destination.hostname.endsWith("." + domain)))) return;
    const path = new URL(returnUrl).pathname;
    if (!item.path || (item.path !== path && !path.startsWith(
      item.path.endsWith("/") ? item.path : item.path + "/"))) return;
    changed = true;
    schedule();
  };
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(expire);
    clearTimeout(settle);
    cookies.off("changed", cookie);
    contents.off("before-input-event", input);
    contents.off("before-mouse-event", input);
    contents.off("did-start-navigation", start);
    contents.off("did-stop-loading", schedule);
    contents.off("did-navigate-in-page", schedule);
    contents.off("destroyed", stop);
    if (ready) notify();
  }
  const expire = setTimeout(stop, Math.max(0, request.expiresAtMs - Date.now()));
  expire.unref();
  cookies.on("changed", cookie);
  contents.on("before-input-event", input);
  contents.on("before-mouse-event", input);
  contents.on("did-start-navigation", start);
  contents.on("did-stop-loading", schedule);
  contents.on("did-navigate-in-page", schedule);
  contents.on("destroyed", stop);
  return {
    handoffId: request.handoffId,
    matches: (page: WebContents | null) => ready && page === contents && atDestination(),
    // The bridge waits up to 30s for the worker. Release the shield even if
    // its startup or the renderer fails before the final confirmation.
    waitForWorker() {
      settle = setTimeout(stop, 35_000);
      settle.unref();
    },
    check,
    stop,
  };
}
