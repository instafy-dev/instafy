// @vitest-environment jsdom
import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { currentSession, isCurrentAccountSelected, onSignedInPersonChange } from "../../auth/session";
import { resolveControllerRequestContext } from "../runtimeController/core";
import { prepareAutomationReportReceipt, waitForAutomationReportReceipt } from "../automationReportReceipt";
import { openAutomationReportReceipt } from "../automationReportConnection";

vi.mock("../../auth/session", () => ({
  currentSession: vi.fn(), isCurrentAccountSelected: vi.fn(), onSignedInPersonChange: vi.fn(),
}));
vi.mock("../runtimeController/core", () => ({
  CONTROLLER_RELOAD_REQUIRED_EVENT: "controller-swap",
  resolveControllerRequestContext: vi.fn(),
  controllerRequestContextUserId: () => reporterId,
}));

const reporterId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const nonce = "33333333-3333-4333-8333-333333333333";
const receipt = { id: "44444444-4444-4444-8444-444444444444", createdAt: "2026-03-01T04:05:06.010001+00:00" };
const steps = "Open a file";
const reproductionSha256 = createHash("sha256").update(steps).digest("hex");
const invite = "submit " + nonce + " " + reproductionSha256;
const context = { accessToken: "test-session", baseUrl: "https://controller.example", generation: 1, credentialSource: "ambient" as const };
let logout: () => void;
let session: AbortController;
let expiresAt: number;
const invited = vi.fn();
const connected = vi.fn();
const flush = async () => { for (let i = 0; i < 16; ++i) await Promise.resolve(); };
const submit = (text = steps) => prepareAutomationReportReceipt(reporterId, projectId, text, () => true)?.claim();

class Socket extends EventTarget {
  static OPEN = 1;
  sent: string[] = [];
  readyState = 0;
  constructor(readonly url: string) { super(); connected(this); }
  send(bytes: string) { this.sent.push(bytes); }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  receive(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data })); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

function connect() {
  return openAutomationReportReceipt({ reporterId, projectId, signal: session.signal, onInvitation: invited });
}

async function start() {
  const end = connect();
  await flush();
  const socket: Socket = connected.mock.calls[0][0];
  expect(String(socket.url)).toBe("wss://controller.example/support/automation-receipt");
  expect(socket.sent).toEqual([]);
  socket.open();
  await flush();
  expect(socket.sent).toEqual([JSON.stringify({ accessToken: context.accessToken })]);
  return { socket, end };
}

beforeEach(() => {
  session = new AbortController();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("WebSocket", Socket);
  expiresAt = Math.floor(Date.now() / 1000) + 3600;
  vi.mocked(resolveControllerRequestContext).mockResolvedValue(context);
  vi.mocked(currentSession).mockResolvedValue({ userId: reporterId, expiresAt, accessToken: context.accessToken });
  vi.mocked(isCurrentAccountSelected).mockReturnValue(true);
  vi.mocked(onSignedInPersonChange).mockImplementation(fn => { logout = fn; return vi.fn(); });
});
afterEach(() => {
  session.abort();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("cannot spend an identical replacement invitation while checking the original steps", async () => {
  const first = new AbortController();
  const request = { reporterId, projectId, reproductionSha256 };
  const old = waitForAutomationReportReceipt({ ...request, signal: first.signal });
  const prepared = prepareAutomationReportReceipt(reporterId, projectId, steps, () => true);
  const checking = prepared?.matches();
  first.abort();
  const next = waitForAutomationReportReceipt({ ...request, signal: session.signal });
  expect(await old).toBeNull();
  expect(await checking).toBe(true);
  expect(prepared?.claim()).toBeUndefined();
  await submit()?.(receipt);
  expect(await next).toBe(JSON.stringify(receipt));
});

it("reserves before notifying the bridge, sends one exact reply and waits for server closure", async () => {
  let complete: ReturnType<typeof submit>;
  invited.mockImplementation(() => { complete = submit(); });
  const { socket, end } = await start();
  socket.receive("ready");
  expect(invited).not.toHaveBeenCalled();
  expect(submit()).toBeUndefined();
  socket.receive(invite);
  await flush();
  expect(invited.mock.calls).toEqual([[]]);
  expect(socket.sent).toHaveLength(1);
  expect(complete).toBeTypeOf("function");
  await complete!({ ...receipt, ...{ extra: "private" } });
  await flush();
  expect(socket.sent.slice(1)).toEqual([nonce + " " + JSON.stringify(receipt)]);
  expect(submit()).toBeUndefined();
  expect(socket.readyState).toBe(Socket.OPEN);
  socket.close();
  expect(await end).toBeUndefined();
});

it.each(["http://controller.example", "https://user@controller.example", "https://controller.example?x=y", "ws://localhost"])(
  "refuses an unsafe or ambiguous controller %s", async baseUrl => {
    vi.mocked(resolveControllerRequestContext).mockResolvedValue({ ...context, baseUrl });
    await connect();
    expect(connected).not.toHaveBeenCalled();
  },
);

it("does not use injected credentials, stale sessions or another user's controller", async () => {
  vi.mocked(resolveControllerRequestContext).mockResolvedValueOnce({ ...context, credentialSource: "fixed" });
  await connect();
  for (const change of [{ userId: projectId }, { expiresAt: 1 }, { accessToken: "other" }]) {
    vi.mocked(currentSession).mockResolvedValue({ userId: reporterId, expiresAt, accessToken: context.accessToken, ...change });
    await connect();
  }
  expect(connected).not.toHaveBeenCalled();
});

it.each([invite, "ready\n", invite + "\n", invite.toUpperCase(), invite.replace("-4333", "-1333"), "ready", null])(
  "closes on an invalid frame or sequence (%s)", async frame => {
    const { socket, end } = await start();
    if (frame !== invite) socket.receive("ready");
    socket.receive(frame);
    await end;
    expect(invited).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(3);
  },
);

it("does not open a second form when another bridge already owns the invitation", async () => {
  const occupied = waitForAutomationReportReceipt({ reporterId, projectId, reproductionSha256, signal: session.signal });
  const { socket, end } = await start();
  socket.receive("ready");
  socket.receive(invite);
  await flush();
  expect(invited).not.toHaveBeenCalled();
  expect(socket.readyState).toBe(3);
  session.abort();
  await Promise.all([end, occupied]);
});

it.each(["abort", "logout", "expiry", "duplicate", "change", "switch", "disconnect", "mismatch"])(
  "never sends a pending reply after %s", async fault => {
    vi.useFakeTimers();
    const { socket, end } = await start();
    socket.receive("ready");
    socket.receive(invite);
    await flush();
    const complete = submit(fault === "mismatch" ? "another report" : steps);
    expect(complete).toBeTypeOf("function");
    if (fault === "abort") session.abort();
    if (fault === "logout") logout();
    if (fault === "expiry") vi.advanceTimersByTime(3_600_000);
    if (fault === "duplicate") socket.receive(invite);
    if (fault === "change") vi.mocked(resolveControllerRequestContext).mockResolvedValue({ ...context, generation: 2 });
    if (fault === "switch") vi.mocked(isCurrentAccountSelected).mockReturnValue(false);
    if (fault === "disconnect") socket.close();
    await complete!(receipt);
    await end;
    expect(socket.sent).toHaveLength(1);
    expect(socket.readyState).toBe(3);
  },
);

it("rechecks the original login before sending the handshake", async () => {
  const end = connect();
  await flush();
  const socket: Socket = connected.mock.calls[0][0];
  vi.mocked(resolveControllerRequestContext).mockResolvedValue({ ...context, accessToken: "replacement" });
  socket.open();
  await end;
  expect(socket.sent).toEqual([]);
  expect(socket.readyState).toBe(3);
});

it("an invitation withdrawn during session verification never opens a form", async () => {
  const { socket, end } = await start();
  socket.receive("ready");
  vi.mocked(resolveControllerRequestContext).mockImplementationOnce(async () => {
    session.abort();
    return context;
  });
  socket.receive(invite);
  await end;
  expect(socket.sent).toHaveLength(1);
  expect(invited).not.toHaveBeenCalled();
  expect(submit()).toBeUndefined();
});

it("closes when the server does not acknowledge the handshake", async () => {
  vi.useFakeTimers();
  const { socket, end } = await start();
  vi.advanceTimersByTime(12_000);
  await end;
  expect(socket.readyState).toBe(3);
  expect(invited).not.toHaveBeenCalled();
});
