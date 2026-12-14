// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FrontendFeatureComposition } from "../../features/frontendFeatureModule";
import { createInstafyRouter } from "../../router";
import { resolveNativeAppNavigationTarget } from "../nativeDeepLinks";

vi.mock("@capacitor/core", async importOriginal => {
  const core = await importOriginal<typeof import("@capacitor/core")>();
  return { ...core, Capacitor: { ...core.Capacitor, isNativePlatform: () => true } };
});
vi.mock("../../services/runtimeController/core", () => ({
  subscribeToControllerReloadRequired: () => () => undefined,
}));
vi.mock("../../components/RequireAuth", () => ({ RequireAuth: () => <div>Signed in</div> }));
vi.mock("../../mobile/ota/NativeOtaAppReady", () => ({ NativeOtaAppReady: () => null }));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([true, false])("preserves the native startup destination with a launch URL = %s", async withLink => {
  const router = createInstafyRouter({ routes: [] } as unknown as FrontendFeatureComposition);
  const root = createRoot(document.createElement("div"));
  const studio = "/studio?projectId=project&conversationControllerId=chat&panel=chat#model-placement=p1.example";
  // Capacitor can deliver the launch URL after the initial render commits
  // but before that render's passive effects run.
  function Launch() {
    useLayoutEffect(() => {
      if (withLink) void router.navigate(resolveNativeAppNavigationTarget("instafy:/" + studio)!);
    }, []);
    return null;
  }
  try {
    await act(async () => root.render(<><RouterProvider router={router} /><Launch /></>));
    const { pathname, search, hash } = router.state.location;
    expect(pathname + search + hash).toBe(withLink ? studio : "/studio");
    if (!withLink) expect(router.state.historyAction).toBe("REPLACE");
  } finally {
    await act(async () => root.unmount());
    router.dispose();
  }
});
