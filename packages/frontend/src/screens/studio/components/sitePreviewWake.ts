import { ControllerApiError } from "../../../services/runtimeController/core";
import { isSitePreviewsUnavailable, sitePreviewShownState, type ControllerSitePreview, type SitePreviewWakeResult } from "../../../services/runtimeController/previews";

/**
 * Open on a stopped site that `instafy preview open` knows how to start: ask
 * the controller to wake it (no Octo turn, no credits, no chat message), then
 * follow the preview until the site answers. Nothing here knows what the site is.
 */
export const WAKE_POLL_MS = 2_000;
/** A runtime cold start plus the site's own start; past this the card says so and offers the button again. */
export const WAKE_TIMEOUT_MS = 150_000;

export class PreviewWakeError extends Error {
  /** The preview is gone or this person may no longer see it: waking again will not help. */
  get gone(): boolean { return this.problem !== null; }
  readonly problem: "missing" | "no_access" | null;
  constructor(message: string, problem: "missing" | "no_access" | null = null) {
    super(message);
    this.name = "PreviewWakeError";
    this.problem = problem;
  }
}

const GONE_STATUSES = new Set([403, 404, 410]);

/** The controller refuses a read-only member who would start a stopped runtime (it costs the space credits). */
export const START_NEEDS_BUILDER = "start_needs_builder";
/** What a member who may not start the machine reads, before pressing anything and after a refusal alike. */
export const START_NEEDS_BUILDER_TEXT = "Only people who can edit this space can start it. Ask one of them to open it.";
/** The space runs on someone's own computer, which is offline: nothing in Studio can start it. */
export const RUNTIME_OFFLINE = "runtime_offline";
/**
 * A start that failed on the machine. The wake's own line is the machine's words (a port, a command, an exit status),
 * kept in the record and the logs; the person reads what to do next.
 */
export const START_FAILED_TEXT = "Couldn't start it. Ask Octo to start it again.";

function wakeRefusal(cause: unknown): PreviewWakeError {
  if (cause instanceof ControllerApiError && GONE_STATUSES.has(cause.status) && cause.code !== START_NEEDS_BUILDER) {
    return new PreviewWakeError(wakeErrorText(cause), cause.status === 403 ? "no_access" : "missing");
  }
  return new PreviewWakeError(wakeErrorText(cause));
}

/** One short line for the card: what went wrong, never a stack or a URL. */
export function wakeErrorText(cause: unknown): string {
  if (cause instanceof PreviewWakeError) return cause.message;
  if (cause instanceof ControllerApiError) {
    if (cause.code === START_NEEDS_BUILDER) return START_NEEDS_BUILDER_TEXT;
    if (cause.code === RUNTIME_OFFLINE) return "The computer this space runs on is offline.";
    if (cause.status === 403) return "You can't open this preview.";
    if (GONE_STATUSES.has(cause.status)) return "This preview is gone.";
    if (cause.status === 429) return "Asked too often. Try again in a minute.";
    if (cause.status === 409) return "This preview can't be started from here.";
  }
  return "Couldn't start it.";
}

function abortError(): Error {
  const error = new Error("The wake was cancelled.");
  error.name = "AbortError";
  return error;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type WakeOptions = {
  wake: (signal?: AbortSignal) => Promise<SitePreviewWakeResult>;
  get: (signal?: AbortSignal) => Promise<ControllerSitePreview>;
  onPreview?: (preview: ControllerSitePreview) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
};

const timedOut = () => new PreviewWakeError("It's taking too long to start.");

/**
 * Resolves once the site answers (with the record that said so, or null when
 * the controller answered `live` straight away). Throws `PreviewWakeError`
 * when the wake failed, the preview is gone or it took too long, and an
 * AbortError when `signal` aborts.
 */
export async function wakeUntilLive(deps: WakeOptions): Promise<ControllerSitePreview | null> {
  const { signal } = deps;
  if (signal?.aborted) throw abortError();
  // Include session lookup and a stalled POST or health read in the same
  // deadline. Abort fetch, but also stop waiting if lookup never settles.
  const request = new AbortController();
  const cancel = () => request.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, deps.timeoutMs ?? WAKE_TIMEOUT_MS);
  try {
    const stopped = new Promise<never>((_, reject) => {
      request.signal.addEventListener("abort", () => reject(signal?.aborted ? abortError() : timedOut()), { once: true });
    });
    return await Promise.race([followWake(deps, request.signal), stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

async function followWake(deps: WakeOptions, signal: AbortSignal): Promise<ControllerSitePreview | null> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.timeoutMs ?? WAKE_TIMEOUT_MS);
  let lostReply = false;
  try {
    const result = await deps.wake(signal);
    if (signal.aborted) throw abortError();
    if (result.state === "live") return null;
  } catch (cause) {
    if (signal.aborted) throw abortError();
    // A dropped connection or gateway error can hide an accepted start. Check
    // the record once for evidence before following it. Never repeat the POST.
    lostReply = cause instanceof TypeError || (cause instanceof ControllerApiError &&
      [502, 503, 504].includes(cause.status) && !isSitePreviewsUnavailable(cause));
    if (!lostReply) throw wakeRefusal(cause);
  }
  let confirmingFailure = false;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) throw timedOut();
    await sleep(Math.min(deps.intervalMs ?? WAKE_POLL_MS, remaining), signal);
    if (signal.aborted) throw abortError();
    if (now() >= deadline) throw timedOut();
    let preview: ControllerSitePreview | null = null;
    try {
      preview = await deps.get(signal);
    } catch (cause) {
      if (signal.aborted) throw abortError();
      if (cause instanceof ControllerApiError) {
        if (GONE_STATUSES.has(cause.status) || cause.status === 401 || cause.status === 429 || isSitePreviewsUnavailable(cause)) {
          throw wakeRefusal(cause);
        }
      }
      // A passing network or server error: keep following until the deadline.
    }
    if (signal.aborted) throw abortError();
    if (preview) {
      deps.onPreview?.(preview);
      const state = preview.wake?.state;
      if (state !== "failed" && state !== "waking" && sitePreviewShownState(preview) === "live") return preview;
      if (state === "waking") lostReply = false;
      // The tunnel can start answering just after the controller's last
      // probe. Keep the progress indicator through one more fresh reading.
      if (state === "failed" && confirmingFailure) throw new PreviewWakeError(START_FAILED_TEXT);
      confirmingFailure = state === "failed";
    }
    if (lostReply) throw new PreviewWakeError("Couldn't start it.");
  }
}
