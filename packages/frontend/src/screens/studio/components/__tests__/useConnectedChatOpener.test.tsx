// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConnectedChatOpener } from "../useConnectedChatOpener";

const source = "6aee136e-40bd-4e8d-a705-4fd19d7778ad";
const target = "e9aac03b-ab7d-4596-89a6-aeac5744b723";
const chat = "f72f60cc-91c3-4629-9870-8d0b46618ff1";
const user = "0b4b73e9-2bb3-4f3d-b746-05d73d555ef6";
const reference = { projectId: source, connectedProjectId: target, conversationControllerId: chat };
const link = { projectId: target, conversationId: chat };
const navigate = vi.fn();
const showStatus = vi.fn();
const request = vi.fn();
let current = true;
vi.mock("../../../../providers/AuthProvider", () => ({
  useAuth: () => ({ user: { id: user }, session: { user: { id: user }, access_token: "fixture" } }),
}));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus }) }));
vi.mock("../../../../auth/session", () => ({
  isCurrentAccountSelected: () => true, currentAccountSlot: "a", accountSwitchingAvailable: true,
  isAccountSignedIn: () => current,
}));
vi.mock("../../../../services/runtimeController/core", () => ({
  isAccountSwitchingAllowed: () => true,
  resolveControllerRequestContext: async (accessToken: string) => ({ accessToken, baseUrl: "https://controller.test" }),
}));

describe("connected chat navigation", () => {
  let root: Root;
  let open: ReturnType<typeof useConnectedChatOpener>;
  function Probe({ visit = "first" }) {
    open = useConnectedChatOpener(source, source, "home", visit, navigate);
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", request);
    vi.clearAllMocks();
    current = true;
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("validates only the clicked chat with the current account and opens its exact destination", async () => {
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json(link));
    await act(async () => { expect(open(reference)).toBe(true); });
    expect(request).toHaveBeenCalledWith(`https://controller.test/projects/${source}/connections/${target}/chats/${chat}`,
      expect.objectContaining({ method: "GET", headers: expect.objectContaining({ authorization: "Bearer fixture" }) }));
    expect(navigate).toHaveBeenCalledWith({ kind: "conversation", projectId: target, conversationControllerId: chat });
  });

  it("refuses stale, malformed, redirected and revoked destinations", async () => {
    expect(open({ ...reference, projectId: target })).toBe(false);
    expect(open({ ...reference, connectedProjectId: "../untrusted" })).toBe(false);
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json({ ...link, projectId: source })).mockResolvedValueOnce(new Response(null, { status: 404 }));
    await act(async () => { open(reference); });
    await act(async () => { open(reference); });
    expect(navigate).not.toHaveBeenCalled();
    expect(showStatus).toHaveBeenCalledTimes(2);
    expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("space connection"), "info", 4000, { forceVisible: true });
  });

  it("ignores a delayed response after leaving the visit or changing accounts", async () => {
    let finish!: (value: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => { open(reference); });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<Probe visit="another" />));
    await act(async () => finish(Response.json(link)));
    request.mockResolvedValueOnce(Response.json(link));
    await act(async () => { open(reference); current = false; });
    expect(navigate).not.toHaveBeenCalled();
    expect(showStatus).not.toHaveBeenCalled();
  });
});
