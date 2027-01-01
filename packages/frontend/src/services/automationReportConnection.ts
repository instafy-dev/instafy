import { currentSession, isCurrentAccountSelected, onSignedInPersonChange } from "../auth/session";
import { reserveAutomationReportReceipt } from "./automationReportReceipt";
import {
  CONTROLLER_RELOAD_REQUIRED_EVENT,
  controllerRequestContextUserId,
  resolveControllerRequestContext,
} from "./runtimeController/core";

export interface AutomationReportConnection {
  reporterId: string;
  projectId: string | null;
  /** Abort on source space change or bridge unmount. Keep alive after dialog close. */
  signal: AbortSignal;
  /** Invite the reporter to open the normal form. Never submit on their behalf. */
  onInvitation: () => void | Promise<void>;
}

const invitation = /^submit ([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}) ([a-f0-9]{64})$/;

/** One authenticated Studio connection. Completion means only that it closed.
 * A disconnect never confirms delivery and must not trigger a retry. */
export function openAutomationReportReceipt({
  reporterId, projectId, signal, onInvitation,
}: AutomationReportConnection): Promise<void> {
  if (!reporterId || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const lifetime = new AbortController();
    const handshake = window.setTimeout(close, 12_000);
    let expiry: number | undefined;
    let socket: WebSocket | undefined;
    let unsubscribe: (() => void) | undefined;

    function close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      window.clearTimeout(handshake);
      window.clearTimeout(expiry);
      signal.removeEventListener("abort", close);
      window.removeEventListener("pagehide", close);
      window.removeEventListener(CONTROLLER_RELOAD_REQUIRED_EVENT, close);
      unsubscribe?.();
      socket?.close();
      resolve();
    }

    async function connect() {
      signal.addEventListener("abort", close, { once: true });
      window.addEventListener("pagehide", close);
      window.addEventListener(CONTROLLER_RELOAD_REQUIRED_EVENT, close);
      unsubscribe = onSignedInPersonChange(close);
      const context = await resolveControllerRequestContext(null);
      const session = await currentSession();
      if (context.credentialSource !== "ambient" || !context.accessToken ||
          controllerRequestContextUserId(context) !== reporterId || session?.userId !== reporterId ||
          session.accessToken !== context.accessToken || !session.expiresAt) return close();
      const expires = session.expiresAt * 1000;
      const live = () => !lifetime.signal.aborted && isCurrentAccountSelected() && Date.now() < expires;
      if (!live()) return close();
      expiry = window.setTimeout(close, expires - Date.now());
      const url = new URL(context.baseUrl);
      const loopback = import.meta.env.DEV && url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if ((!loopback && url.protocol !== "https:") || url.username || url.password || /[?#]/.test(context.baseUrl)) return close();
      url.protocol = loopback ? "ws:" : "wss:";
      url.pathname = url.pathname.replace(/\/$/, "") + "/support/automation-receipt";

      const connection = new WebSocket(url);
      socket = connection;
      let phase: "opening" | "ready" | "invitation" | "claimed" = "opening";
      function current(next: typeof context) {
        return live() && connection.readyState === WebSocket.OPEN &&
          next.credentialSource === "ambient" && next.accessToken === context.accessToken &&
          next.baseUrl === context.baseUrl && next.generation === context.generation;
      }
      async function authenticate() {
        if (phase !== "opening" || !current(await resolveControllerRequestContext(null))) return close();
        phase = "ready";
        connection.send(JSON.stringify({ accessToken: context.accessToken }));
      }
      async function receive(data: unknown) {
        if (!live() || typeof data !== "string") return close();
        if (phase === "ready" && data === "ready") {
          window.clearTimeout(handshake);
          phase = "invitation";
          return;
        }
        const match = invitation.exec(data);
        if (phase !== "invitation" || !match) return close();
        phase = "claimed";
        if (!current(await resolveControllerRequestContext(null))) return close();
        const reply = reserveAutomationReportReceipt({
          reporterId, projectId, reproductionSha256: match[2], signal: lifetime.signal,
        });
        if (!reply) return close();
        await onInvitation();
        const receipt = await reply;
        if (!receipt || !current(await resolveControllerRequestContext(null))) return close();
        connection.send(match[1] + " " + receipt);
      }

      connection.addEventListener("close", close);
      connection.addEventListener("error", close);
      connection.addEventListener("open", () => void authenticate().catch(close), { once: true });
      connection.addEventListener("message", event => void receive(event.data).catch(close));
    }

    void connect().catch(close);
  });
}
