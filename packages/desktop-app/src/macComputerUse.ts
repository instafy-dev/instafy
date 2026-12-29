import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { app, dialog, type BrowserWindow, type MessageBoxOptions } from "electron";
import { bindStudio, isStudioWindow, studioTarget } from "./macStudioBinding";
import { showMacAccessSetup, type AccessCheck } from "./macComputerUseSetup";
import {
  MAC_ACTIONS,
  PersonalBrowserControlError,
  type MacComputerUseOperation,
} from "./personalBrowserControlServer";
import { hasCredentialWord, redactText } from "./personalBrowserRedaction";

type Action = typeof MAC_ACTIONS[number];
type AppChoice = { pid: number; name: string };
type Element = { index: number; role: string; label?: string; value?: string; actions: Action[] };
type WindowInfo = { app: string; window: string };
type Snapshot = WindowInfo & { elements: Element[]; truncated: boolean };
type Request =
  | { op: "list" }
  | { op: "accessibility" | "test" }
  | { op: "bind"; pid: number }
  | { op: "snapshot" }
  | { op: "act"; index: number; action: Action; text?: string };
type Result = { ok: false; code: string } | { ok: true } |
  ({ ok: true } & ({ apps: AppChoice[] } | { trusted: boolean } | WindowInfo | Snapshot));

const descriptions: Record<Action, string> = {
  press: "Press", set_value: "Replace all text in", increment: "Increase", decrement: "Decrease",
  scroll_up: "Scroll up in", scroll_down: "Scroll down in",
};

function refused(code: string, message: string) {
  return new PersonalBrowserControlError(403, code, message);
}

function ended() {
  return refused("mac_session_ended", "Mac computer use stopped. Ask the person before continuing.");
}

// A process owns all AX references for exactly one grant. Never put app data in
// command arguments, a shell, log output or a file. Kill the child on revocation.
export function launchMacHelper(onExit: () => void) {
  const executable = app.isPackaged
    ? path.join(process.resourcesPath, "..", "Helpers", "instafy-computer-use")
    : path.join(__dirname, "..", "build", "instafy-computer-use");
  const child = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"], env: {} });
  const reader = createInterface({ input: child.stdout });
  let pending: ((reply?: Result) => void) | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    reader.close();
    child.kill("SIGKILL");
    pending?.();
    onExit();
  }
  child.once("error", close);
  child.once("exit", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  reader.on("line", (line) => {
    if (!pending) return close();
    try {
      pending(JSON.parse(line) as Result);
    } catch {
      close();
    }
  });
  return {
    close,
    request(command: Request) {
      return new Promise<Result>((resolve, reject) => {
        if (closed || pending) return reject(ended());
        const deadline = setTimeout(close, 5500);
        pending = (reply) => {
          clearTimeout(deadline);
          pending = undefined;
          if (reply) resolve(reply);
          else reject(ended());
        };
        child.stdin.write(JSON.stringify(command) + "\n");
      });
    },
  };
}

export type MacHelper = ReturnType<typeof launchMacHelper>;

type Session = {
  helper: MacHelper;
  owner: BrowserWindow;
  abort: AbortController;
  grantTimer?: NodeJS.Timeout;
  grantExpires?: number;
  awaitingAction?: boolean;
  target?: WindowInfo;
  busy: boolean;
  snapshot?: Snapshot & { snapshotId: string };
};

const timeouts = {
  app: [60_000, "App selection timed out", "No app was selected within one minute. No window was shared."],
  setup: [300_000, "Accessibility setup timed out", "Setup closed after five minutes. No window was shared."],
  window: [60_000, "Window approval timed out", "No window was shared because the one-minute review period ended."],
  action: [30_000, "Action approval timed out", "The agent did not run the action. Mac window access stopped after 30 seconds without approval."],
  grant: [300_000, "Mac window access ended", "The five-minute session ended. Your agents can no longer read or control the window."],
} as const;
type TimeoutKind = keyof typeof timeouts;

function sensitive(text?: string) {
  return hasCredentialWord(text) || redactText(text, { strict: true }).masked > 0;
}

// Untrusted app content must stay on the quoted side of a native prompt.
function quote(text: string) {
  return JSON.stringify(text.replace(/[\p{Cf}\u2028\u2029]/gu, "\uFFFD"));
}

export class MacComputerUse {
  private session?: Session;
  private notice?: AbortController;

  constructor(
    private readonly changed: () => void,
    private readonly launch = launchMacHelper,
    private readonly ask = (owner: BrowserWindow, options: MessageBoxOptions) => dialog.showMessageBox(owner, options),
    private readonly setup = showMacAccessSetup,
    private readonly studioOrigin?: () => string,
  ) {}

  get state() {
    return this.session?.target ? "active" : this.session ? "choosing" : "off";
  }

  get identity(): object | undefined {
    const session = this.session;
    return session?.target && this.live(session) ? session.abort : undefined;
  }

  private live(session: Session) {
    return this.session === session && (session.grantExpires === undefined || Date.now() < session.grantExpires) &&
      !session.owner.isDestroyed() && session.owner.isVisible();
  }

  stop() {
    this.notice?.abort();
    this.notice = undefined;
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    clearTimeout(session.grantTimer);
    session.abort.abort();
    session.helper.close();
    this.changed();
  }

  private expire(session: Session, kind: TimeoutKind) {
    const [, message, explanation] = timeouts[kind];
    const pending = kind === "grant" && session.awaitingAction ? " The pending action was not run." : "";
    this.inform(session, message, explanation + pending + "\n\nTo start again, choose Instafy → Use a Mac App…");
  }

  private inform(session: Session, message: string, detail: string) {
    if (this.session !== session) return;
    const { owner } = session;
    // Revoke first. The informational sheet never holds up a tool response
    // and dismissing it can never resume the expired request.
    this.stop();
    if (this.session || owner.isDestroyed() || !owner.isVisible()) return;
    const notice = this.notice = new AbortController();
    const dismiss = () => notice.abort();
    owner.once("hide", dismiss);
    owner.once("minimize", dismiss);
    void this.ask(owner, {
      type: "info", message, detail,
      buttons: ["OK"], cancelId: 0, defaultId: 0, noLink: true, signal: notice.signal,
    }).catch(() => { /* The owning window can close during dismissal. */ }).finally(() => {
      if (this.notice === notice) this.notice = undefined;
      owner.off("hide", dismiss);
      owner.off("minimize", dismiss);
    });
  }

  // Measure only the time spent waiting for this decision. Listing apps,
  // binding a window and earlier decisions never consume the next deadline.
  private async decide<T>(session: Session, kind: Exclude<TimeoutKind, "grant">, ask: () => Promise<T>) {
    if (!this.live(session)) throw ended();
    const duration = timeouts[kind][0];
    const deadline = Date.now() + duration;
    const timeout = setTimeout(() => this.expire(session, kind), duration);
    const clear = () => clearTimeout(timeout);
    session.abort.signal.addEventListener("abort", clear, { once: true });
    session.awaitingAction = kind === "action";
    try {
      const answer = await ask();
      // Check wall time as well. A queued native response can beat a delayed timer.
      if (session.grantExpires !== undefined && Date.now() >= session.grantExpires) this.expire(session, "grant");
      else if (Date.now() >= deadline) this.expire(session, kind);
      if (!this.live(session)) throw ended();
      return answer;
    } finally {
      session.awaitingAction = false;
      clear();
      session.abort.signal.removeEventListener("abort", clear);
    }
  }

  private async prompt(session: Session, message: string, detail: string, buttons: string[]) {
    if (!this.live(session)) throw ended();
    // Electron keeps its abort handler after a sheet closes. Only abort a
    // pending sheet, never an old sheet whose native ID may have been reused.
    const sheet = new AbortController();
    const cancel = () => sheet.abort();
    session.abort.signal.addEventListener("abort", cancel, { once: true });
    try {
      const { response } = await this.ask(session.owner, {
        type: "question", message, detail, buttons,
        cancelId: 0, defaultId: 0, noLink: true, signal: sheet.signal,
      });
      return response;
    } finally {
      session.abort.signal.removeEventListener("abort", cancel);
    }
  }

  private newHelper() {
    const helper = this.launch(() => {
      if (this.session?.helper === helper) this.stop();
    });
    return helper;
  }

  private async checkAccess(session: Session, refresh: boolean): Promise<AccessCheck> {
    if (!this.live(session) || session.target) throw ended();
    // macOS may not propagate a new grant to an already-running process.
    // On return from Settings or a manual test, use a fresh, unbound helper.
    if (refresh) {
      const previous = session.helper;
      session.helper = this.newHelper();
      previous.close();
    }
    const status = await session.helper.request({ op: "accessibility" });
    if (!status.ok || !("trusted" in status)) return "failed";
    if (!status.trusted) return "missing";
    if (!this.live(session)) throw ended();
    const result = await session.helper.request({ op: "test" });
    return result.ok ? "ready" : result.code === "accessibility_required" ? "missing" : "failed";
  }

  async start(owner: BrowserWindow) {
    if (this.session) return;
    this.notice?.abort();
    const session: Session = {
      owner, abort: new AbortController(), busy: false,
      helper: this.newHelper(),
    };
    this.session = session;
    const stop = () => { if (this.session === session) this.stop(); };
    owner.once("hide", stop);
    owner.once("minimize", stop);
    session.abort.signal.addEventListener("abort", () => {
      owner.off("hide", stop);
      owner.off("minimize", stop);
    }, { once: true });
    this.changed();
    try {
      const list = await session.helper.request({ op: "list" });
      if (!this.live(session)) return;
      const origin = this.studioOrigin?.();
      const offerStudio = origin && isStudioWindow(owner, origin);
      const apps = list.ok && "apps" in list ? list.apps : [];
      if (!apps.length && !offerStudio) {
        this.inform(session, "Open a supported Mac app first",
          "Open a window in TextEdit, Calculator, Preview, Stickies, Freeform or Dictionary, then try again.");
        return;
      }
      const choice = await this.decide(session, "app", () => this.prompt(session, "Which Mac app can your agents use?",
        "Choose an app within one minute. You’ll review its current window before sharing anything.",
        ["Cancel", ...apps.map((app) => app.name), ...(offerStudio ? ["Instafy"] : [])]));
      if (choice < 1 || !this.live(session)) return;
      let target: WindowInfo;
      let detail: string;
      if (offerStudio && choice === apps.length + 1 && origin) {
        if (!isStudioWindow(owner, origin)) return;
        const previous = session.helper;
        session.helper = bindStudio(owner, origin, () => this.live(session) ? session.grantExpires ?? 0 : 0, stop);
        previous.close();
        target = studioTarget;
        detail = "For 5 minutes, any agent you send a task to in this device’s browser can see and press selected buttons in this Studio window. These control the sidebar, view layout, Jump to latest and opening the composer menu. This access excludes chat text, drafts, Send, account settings and approval dialogs.";
      } else {
        const selected = apps[choice - 1];
        if (!selected) return;
        let bound = await session.helper.request({ op: "bind", pid: selected.pid });
        while (!bound.ok && bound.code === "accessibility_required" && this.live(session)) {
          const ready = await this.decide(session, "setup", () =>
            this.setup(owner, session.abort.signal, (refresh) => this.checkAccess(session, refresh)));
          if (!ready || !this.live(session)) return;
          bound = await session.helper.request({ op: "bind", pid: selected.pid });
        }
        if (!bound.ok || !("window" in bound) || bound.app !== selected.name || sensitive(bound.window)) {
          this.inform(session, "That window isn’t available",
            "Choose an open, unminimized document without sensitive information or a dialog.");
          return;
        }
        target = { app: bound.app, window: bound.window };
        detail = "For 5 minutes, any agent you send a task to in this device’s browser can read text and controls in this window. Contents go to the AI and may appear in this space. Only share a window without private information.";
      }
      const approved = await this.decide(session, "window", () => this.prompt(session, `Share this ${target.app} window with your agents?`,
        `Window ${quote(target.window)}\n\n${detail}\n\nThis replaces browser tools. You’ll approve each action. Stop from the browser toolbar or pause agent control. You have one minute to decide.`,
        ["Cancel", "Allow for 5 Minutes"]));
      if (approved !== 1 || !this.live(session)) return;
      session.target = target;
      session.grantExpires = Date.now() + timeouts.grant[0];
      session.grantTimer = setTimeout(() => this.expire(session, "grant"), timeouts.grant[0]);
      this.changed();
    } catch (error) {
      if (!session.abort.signal.aborted) throw error;
    } finally {
      if (!session.target && this.session === session) this.stop();
    }
  }

  async perform(operation: MacComputerUseOperation, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.session;
    if (!session?.target || !this.live(session)) throw ended();
    if (session.busy) throw refused("mac_busy", "Wait for the current Mac action to finish.");
    session.busy = true;
    const previous = session.snapshot;
    session.snapshot = undefined;
    try {
      if (operation === "mac_snapshot") {
        const result = await session.helper.request({ op: "snapshot" });
        if (!this.live(session) || !result.ok || !("elements" in result) ||
            result.app !== session.target.app || result.window !== session.target.window ||
            sensitive(result.window)) {
          if (this.session === session) this.stop();
          throw ended();
        }
        session.snapshot = {
          snapshotId: randomUUID(), app: result.app, window: result.window, truncated: result.truncated,
          elements: result.elements.filter((element) => !sensitive(element.label) && !sensitive(element.value)),
        };
        return session.snapshot;
      }
      const { action, text, index, snapshotId } = args;
      const element = previous?.elements.find((entry) => entry.index === index);
      if (!element || !previous || previous.snapshotId !== snapshotId) {
        throw refused("mac_stale_snapshot", "Take a fresh mac_snapshot before acting.");
      }
      const allowed = MAC_ACTIONS.find((name) => name === action && element.actions.includes(name));
      // The helper reads at most 512 UTF-16 units. Do not write a value
      // longer than the person can review and the agent can verify.
      if (!allowed || (allowed === "set_value"
        ? typeof text !== "string" || text.length > 512 || /\p{Cf}/u.test(text) || text.includes("\0") || sensitive(text)
        : text !== undefined)) {
        throw refused("mac_invalid_action", "That action or text is unavailable. Leave it to the person.");
      }
      const replacement = typeof text === "string" ? `\n\nReplace with ${quote(text)}` : "";
      const description = element.label || element.value || element.role;
      const current = allowed === "set_value" && element.label && element.value
        ? `\n\nCurrent text ${quote(element.value)}` : "";
      // The runtime's MCP deadline is 40s. Never execute a late approval.
      const approved = await this.decide(session, "action", () => this.prompt(session, `Allow this action in ${previous.app}?`,
        `Window ${quote(previous.window)}\n\n${descriptions[allowed]} ${quote(description)}${current}${replacement}\n\nApproval expires in 30 seconds or when window access ends, whichever comes first.`,
        ["Stop", "Allow Once"]));
      if (approved !== 1 || !this.live(session)) {
        if (this.session === session) this.stop();
        throw refused("mac_denied", "The person stopped Mac computer use. Do not retry.");
      }
      const result = await session.helper.request({
        op: "act", index: element.index, action: allowed, ...(typeof text === "string" ? { text } : {}),
      });
      if (!this.live(session)) throw ended();
      if (!result.ok) {
        if (result.code === "stale_snapshot") throw refused("mac_stale_snapshot", "The control changed. Take a new mac_snapshot.");
        this.stop();
        throw refused("mac_action_failed", "The Mac action could not be verified. Do not repeat it.");
      }
      return { applied: true };
    } finally {
      session.busy = false;
    }
  }
}
