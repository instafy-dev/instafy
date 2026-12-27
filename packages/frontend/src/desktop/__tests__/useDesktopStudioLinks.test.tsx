// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useBlocker } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { registerAppRouter } from "../../navigation/appRouterBridge";
import { useDesktopStudioLinks } from "../useDesktopStudioLinks";

it("routes Desktop clicks through draft blockers, checks the account and releases the listener", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const account = "11111111-1111-4111-8111-111111111111";
  const event = "22222222-2222-4222-8222-222222222222";
  const project = "33333333-3333-4333-8333-333333333333";
  const receipt = `/studio?projectId=${project}&notificationEventId=${event}&notificationAccountId=${account}`;
  let pending = true;
  let deliver: ((path: string) => void) | null = null;
  const bridge = {
    notify: vi.fn(),
    onStudioLink(listener: (path: string) => void) {
      deliver = listener;
      return () => { deliver = null; };
    },
  };
  window.instafyDesktop = bridge;
  function Studio() {
    useDesktopStudioLinks(account);
    const blocker = useBlocker(() => pending);
    return <span>{blocker.state}</span>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const router = createMemoryRouter([{ path: "/studio", element: <Studio /> }], { initialEntries: ["/studio?panel=settings"] });
  const unregister = registerAppRouter(router);
  const send = (path: string) => act(async () => { deliver!(path); });
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    for (const path of ["/login", "//example.test/studio", "/studio#code", receipt.replace(account, event), receipt + "&extra=1"]) {
      await send(path);
      expect(container.textContent).toBe("unblocked");
    }
    await send(receipt);
    expect(container.textContent).toBe("blocked");
    expect(router.state.location.search).toBe("?panel=settings");
    pending = false;
    await act(async () => { for (const blocker of router.state.blockers.values()) blocker.proceed?.(); });
    expect(router.state.location.search).toBe(receipt.slice("/studio".length));
    await send("/studio?panel=home");
    expect(router.state.location.search).toBe("?panel=home");
  } finally {
    await act(async () => root.unmount());
    unregister();
    router.dispose();
    delete window.instafyDesktop;
    vi.unstubAllGlobals();
  }
  expect(deliver).toBeNull();
});
