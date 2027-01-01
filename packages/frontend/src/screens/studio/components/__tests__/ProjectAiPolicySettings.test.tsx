// @vitest-environment jsdom
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectAiPolicySettings } from "../ProjectAiPolicySettings";
import { useProjectAiPolicy } from "../useProjectAiPolicy";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/runtimeController/client", () => ({ controllerJsonRequest: request }));

function policy(allowManagedAi: boolean, canEdit = true, projectId = "alpha") {
  return { success: true, value: { projectId, allowManagedAi, canEdit } };
}

// A chat can stay mounted alongside settings.
function Observer({ projectId, userId }: { projectId: string; userId: string }) {
  return <output>{String(useProjectAiPolicy(projectId, userId).managedAiInSpace)}</output>;
}

describe("space AI policy", () => {
  let container: HTMLElement;
  let root: Root;
  let client: QueryClient;
  const toggle = () => container.querySelector<HTMLInputElement>('[role="switch"]');
  const observed = () => container.querySelector("output")?.textContent;
  const render = async (projectId = "alpha", userId = "owner") => {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <ProjectAiPolicySettings key={`${userId}:${projectId}`} userId={userId} projectId={projectId} />
        <Observer userId={userId} projectId={projectId} />
      </QueryClientProvider>,
    ));
  };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    notifyManager.setNotifyFunction(callback => { act(callback); });
    client = new QueryClient();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    request.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    notifyManager.setNotifyFunction(callback => { callback(); });
    vi.unstubAllGlobals();
  });

  it("uses the owner’s confirmed value, shares it with chat and never updates account defaults", async () => {
    let finish!: (value: ReturnType<typeof policy>) => void;
    request.mockResolvedValueOnce(policy(true))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(policy(true));
    await render();
    await vi.waitFor(() => expect(toggle()?.checked).toBe(true));
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "GET", path: "/projects/alpha/ai-policy" }));
    await act(async () => toggle()!.click());
    await vi.waitFor(() => expect(toggle()?.disabled).toBe(true));
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
      method: "PUT", path: "/projects/alpha/ai-policy", body: { allowManagedAi: false },
    }));
    expect(observed()).toBe("true");
    await act(async () => finish(policy(false)));
    await vi.waitFor(() => expect(observed()).toBe("false"));
    expect(toggle()?.checked).toBe(false);
    expect(container.textContent).toContain("Your AI");
    await act(async () => toggle()!.click());
    await vi.waitFor(() => expect(observed()).toBe("true"));
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ method: "PUT", body: { allowManagedAi: true } }));
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("keeps the current explanation in the same row and associates it with the switch", async () => {
    request.mockResolvedValueOnce(policy(true)).mockResolvedValueOnce(policy(false));
    await render();
    await vi.waitFor(() => expect(toggle()?.checked).toBe(true));
    const explanation = () => document.getElementById(toggle()!.getAttribute("aria-describedby")!);
    expect(explanation()?.textContent).toContain("team credits");
    await act(async () => toggle()!.click());
    await vi.waitFor(() => expect(toggle()?.checked).toBe(false));
    expect(explanation()?.textContent).toContain("Your AI → Connections");
    expect(explanation()?.textContent).toContain("tunnels");
    expect(toggle()!.closest("label")?.contains(explanation())).toBe(true);
  });

  it("drops owner access when the account changes and ignores a late save in another space", async () => {
    let finish!: (value: ReturnType<typeof policy>) => void;
    request.mockResolvedValueOnce(policy(true))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(policy(true, false, "beta"))
      .mockResolvedValueOnce(policy(false, false, "beta"));
    await render();
    await vi.waitFor(() => expect(toggle()?.checked).toBe(true));
    await act(async () => toggle()!.click());
    await vi.waitFor(() => expect(toggle()?.disabled).toBe(true));
    await render("beta");
    await vi.waitFor(() => expect(observed()).toBe("true"));
    await act(async () => finish(policy(false)));
    expect(toggle()?.checked).toBe(true);
    expect(toggle()?.disabled).toBe(true);
    await render("beta", "guest");
    await vi.waitFor(() => expect(toggle()?.checked).toBe(false));
    expect(toggle()?.disabled).toBe(true);
    expect(container.textContent).toContain("Only the space owner");
    await act(async () => toggle()!.click());
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("never guesses an allowance on missing, malformed or wrong-space replies", async () => {
    request.mockResolvedValueOnce({ success: false, error: "Not Found" })
      .mockResolvedValueOnce(policy(true, true, "beta"))
      .mockResolvedValueOnce({ success: true, value: { projectId: "alpha", allowManagedAi: 1, canEdit: true } })
      .mockResolvedValueOnce(policy(false));
    await render();
    for (let n = 0; n < 3; n++) {
      await vi.waitFor(() => expect(observed()).toBe("unavailable"));
      expect(toggle()).toBeNull();
      await act(async () => container.querySelector("button")!.click());
    }
    await vi.waitFor(() => expect(toggle()?.checked).toBe(false));
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("shows a live-turn refusal and re-reads without repeating the write", async () => {
    const error = "Wait for active Instafy AI turns to finish.";
    request.mockResolvedValueOnce(policy(true)).mockResolvedValueOnce({ success: false, error }).mockResolvedValueOnce(policy(true));
    await render();
    await vi.waitFor(() => expect(toggle()?.checked).toBe(true));
    await act(async () => toggle()!.click());
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain(error));
    expect(toggle()?.checked).toBe(true);
    expect(request.mock.calls.map(([options]) => options.method)).toEqual(["GET", "PUT", "GET"]);
  });
});
