// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioDraftsProvider, useStudioDraftState, useStudioNavigationProtection } from "../../workspace/StudioDrafts";
import { StudioDraftNavigationGuard, useStudioGuardedAccountChange, useStudioGuardedNavigation } from "../StudioDraftNavigationGuard";
import { ChatAttachmentDraftsProvider, useChatAttachmentDrafts } from "../../screens/studio/components/ChatAttachmentDrafts";

vi.mock("../../components/aria/StudioModal", () => ({
  StudioDialogModal: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => isOpen ? <div role="dialog">{children}</div> : null,
}));

describe("Studio draft navigation", () => {
  let root: Root;
  let container: HTMLDivElement;
  let router: ReturnType<typeof createMemoryRouter>;
  let busy = false;
  const discarded = vi.fn();
  const canChangeAccount = vi.fn(() => true);
  let edit: (value: string) => void;
  let startFlow: () => void;
  let guarded: (action: () => void) => void;
  let guardAccountChange: ReturnType<typeof useStudioGuardedAccountChange>;
  let stageAttachment: (sending: boolean) => void;
  let finish: () => void;
  const reportRestartBlocked = vi.fn<(_blocked: boolean) => Promise<void>>().mockResolvedValue(undefined);

  function Editor() {
    const [name, setName] = useStudioDraftState("profile:user:name", "Alex");
    const [open, setOpen] = useState(false);
    const [pending, setPending] = useState(busy);
    edit = setName;
    startFlow = () => setOpen(true);
    finish = () => { setPending(false); setOpen(false); };
    useStudioNavigationProtection(open, "agent editor", pending ? undefined : () => { discarded(); setOpen(false); });
    return <output>{name}</output>;
  }
  function Page() {
    guarded = useStudioGuardedNavigation();
    guardAccountChange = useStudioGuardedAccountChange();
    const { store } = useChatAttachmentDrafts("test");
    stageAttachment = sending => store.update("test", () => [
      { id: "image", previewUrl: "", file: new File(["sample"], "sample.txt"), sending },
    ]);
    const location = useLocation();
    return location.search.includes("settings") ? <Editor /> : <p>Other page</p>;
  }
  function App() {
    return <StudioDraftsProvider><ChatAttachmentDraftsProvider>
      <StudioDraftNavigationGuard canChangeAccount={canChangeAccount}><Page /></StudioDraftNavigationGuard>
    </ChatAttachmentDraftsProvider></StudioDraftsProvider>;
  }
  const navigate = (to: string | number) => act(async () => {
    if (typeof to === "number") await router.navigate(to);
    else await router.navigate(to);
  });
  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  const dialog = () => container.querySelector('[role="dialog"]');
  beforeEach(async () => {
    reportRestartBlocked.mockClear();
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true, value: { desktopUpdaterSetRestartBlocked: reportRestartBlocked },
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    busy = false;
    discarded.mockClear();
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    router = createMemoryRouter([{ path: "*", element: <App /> }], { initialEntries: ["/studio?panel=settings"] });
    await act(async () => root.render(<RouterProvider router={router} />));
  });
  afterEach(async () => {
    await act(async () => root.unmount()); router.dispose(); container.remove();
    Reflect.deleteProperty(window, "instafyDesktop");
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("defers automatic restarts for drafts, protected editors and unsent chat attachments", async () => {
    expect(reportRestartBlocked).toHaveBeenLastCalledWith(false);
    await act(async () => edit("Draft"));
    expect(reportRestartBlocked).toHaveBeenLastCalledWith(true);
    await navigate("/elsewhere"); await click("Discard and leave");
    await navigate("/studio?panel=settings");
    expect(reportRestartBlocked).toHaveBeenLastCalledWith(false);
    await act(async () => startFlow());
    expect(reportRestartBlocked).toHaveBeenLastCalledWith(true);
    await act(async () => finish());
    expect(reportRestartBlocked).toHaveBeenLastCalledWith(false);
    await act(async () => stageAttachment(false));
    expect(reportRestartBlocked).toHaveBeenLastCalledWith(true);
  });

  it("retains ordinary edits across panels and Back/Forward without a dialog", async () => {
    await act(async () => edit("Unfinished name"));
    await navigate("/studio?panel=credits");
    expect(dialog()).toBeNull();
    await navigate(-1);
    expect(container.querySelector("output")?.textContent).toBe("Unfinished name");
    await navigate(1);
    expect(container.querySelector("output")).toBeNull();
    await navigate(-1);
    expect(container.querySelector("output")?.textContent).toBe("Unfinished name");
  });

  it("guards leaving Studio and unload while edits exist, and clears them only on discard", async () => {
    await act(async () => edit("Unfinished name"));
    const unload = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await navigate("/elsewhere");
    expect(router.state.location.pathname).toBe("/studio");
    await click("Keep editing");
    expect(container.querySelector("output")?.textContent).toBe("Unfinished name");
    await navigate("/elsewhere"); await click("Discard and leave");
    expect(router.state.location.pathname).toBe("/elsewhere");
    await navigate("/studio?panel=settings");
    expect(container.querySelector("output")?.textContent).toBe("Alex");
    const cleanUnload = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
  });

  it("keeps edits on a canceled account switch and lets a confirmed switch reload immediately", async () => {
    const action = vi.fn(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    await act(async () => edit("Draft"));
    await act(async () => guardAccountChange(action));
    await click("Keep editing");
    expect(action).not.toHaveBeenCalled();
    expect(container.querySelector("output")?.textContent).toBe("Draft");
    await act(async () => guardAccountChange(action));
    await click("Discard and leave");
    expect(action).toHaveBeenCalledOnce();
    expect(action).toHaveReturnedWith(true);
  });

  it("keeps edits if the controller binding changes before confirmation", async () => {
    const action = vi.fn();
    await act(async () => edit("Draft"));
    await act(async () => guardAccountChange(action));
    canChangeAccount.mockReturnValueOnce(false);
    await click("Discard and leave");
    expect(action).not.toHaveBeenCalled();
    expect(container.querySelector("output")?.textContent).toBe("Draft");
  });

  it("preserves drafts and protected editors when the destination disappeared during confirmation", async () => {
    const action = vi.fn();
    const verify = vi.fn(async () => false);
    await act(async () => { edit("Draft"); startFlow(); });
    await act(async () => { guardAccountChange(action, verify); });
    expect(verify).not.toHaveBeenCalled();
    await click("Discard and leave");
    expect(verify).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(discarded).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("unfinished work is still here");
    await click("Keep editing");
    expect(container.querySelector("output")?.textContent).toBe("Draft");
  });

  it("withdraws a confirmation while the fresh access check is in flight", async () => {
    const action = vi.fn();
    let finishCheck!: (allowed: boolean) => void;
    await act(async () => edit("Draft"));
    await act(async () => {
      guardAccountChange(action, () => new Promise(resolve => { finishCheck = resolve; }));
    });
    await click("Discard and leave");
    expect(dialog()?.textContent).toContain("Checking access");
    await click("Keep editing");
    await act(async () => finishCheck(true));
    expect(action).not.toHaveBeenCalled();
    expect(container.querySelector("output")?.textContent).toBe("Draft");
  });

  it("keeps drafts and the unload warning if the browser refuses the final switch", async () => {
    await act(async () => edit("Draft"));
    await act(async () => { guardAccountChange(() => false, async () => true); });
    await click("Discard and leave");
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    expect(container.querySelector("output")?.textContent).toBe("Draft");
  });

  it("checks attachments after refreshing the target session and waits for active uploads", async () => {
    const switchNow = guardAccountChange;
    const action = vi.fn();
    await act(async () => stageAttachment(true));
    await act(async () => switchNow(action));
    expect(dialog()?.textContent).toContain("Work is still in progress");
    expect(action).not.toHaveBeenCalled();
    await act(async () => stageAttachment(false));
    expect(dialog()?.textContent).toContain("unsent attachments");
    await click("Discard and leave");
    expect(action).toHaveBeenCalledOnce();
  });

  it("keeps complex editors mounted on Back until explicitly discarded", async () => {
    await navigate("/studio?panel=credits"); await navigate("/studio?panel=settings");
    await act(async () => startFlow());
    await navigate(-1);
    expect(dialog()).not.toBeNull();
    expect(container.querySelector("output")).not.toBeNull();
    await click("Keep editing"); expect(discarded).not.toHaveBeenCalled();
    await navigate(-1); await click("Discard and leave");
    expect(discarded).toHaveBeenCalledOnce();
    expect(router.state.location.search).toBe("?panel=credits");
    expect(dialog()).toBeNull();
  });

  it("runs an imperative tab continuation once without a second Router confirmation", async () => {
    await act(async () => startFlow());
    const action = vi.fn(() => { void router.navigate("/studio?panel=credits"); });
    await act(async () => guarded(action));
    expect(action).not.toHaveBeenCalled();
    await click("Discard and leave");
    expect(action).toHaveBeenCalledOnce();
    expect(discarded).toHaveBeenCalledOnce();
    expect(router.state.location.search).toBe("?panel=credits");
    expect(dialog()).toBeNull();
  });

  it("allows canonical URL hydration and opening a drawer without prompting or releasing the editor", async () => {
    await act(async () => startFlow());
    await navigate("/studio?panel=settings&conversationControllerId=resolved&workspaceTab=history");
    expect(dialog()).toBeNull();
    expect(discarded).not.toHaveBeenCalled();
    await navigate("/studio?panel=credits");
    expect(dialog()).not.toBeNull();
    await click("Keep editing");
    expect(router.state.location.search).toContain("panel=settings");
  });

  it("waits for in-flight work and then allows the pending destination", async () => {
    busy = true;
    await navigate("/studio?panel=credits"); await navigate("/studio?panel=settings");
    await act(async () => startFlow());
    await navigate("/studio?panel=credits");
    expect(dialog()?.textContent).toContain("Work is still in progress");
    expect(dialog()?.textContent).not.toContain("Discard and leave");
    await act(async () => finish());
    await click("Continue");
    expect(router.state.location.search).toBe("?panel=credits");
  });
});
