// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ModelConversation } from "../../modelActionRegistry";
import PlacementAction from "../PlacementAction";
import { createPlacementCode } from "../placementCode";

vi.mock("../PlacementDialog", () => ({
  default: ({ request, close }: { request: string; close: () => void }) =>
    <button data-confirm={request} onClick={close}>Close preview</button>,
}));

function Route() {
  const { search, hash } = useLocation();
  return <output>{search + hash}</output>;
}

it("keeps the hint for the matching chat and file, then opens confirmation only once", async () => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const scope = { projectId: "space", path: "arch.glb", originId: "lab", liveBlobOid: "c".repeat(40) };
  const viewer = {
    ...scope, blockedReason: null, blobOid: scope.liveBlobOid, readSaved: vi.fn(), verifySaved: vi.fn(),
    history: { liveBlobOid: scope.liveBlobOid, read: vi.fn() },
  };
  const query = "?projectId=space&conversationControllerId=chat&panel=chat";
  try {
    const code = await createPlacementCode(scope, { revision: "a".repeat(40), bytes: new Uint8Array([5, 6]) },
      { orientation: "on-back", scalePermille: 1250 });
    const link = query + "#model-placement=" + code;
    const render = (chat: string, path: string) => act(async () => {
      root.render(<MemoryRouter initialEntries={["/studio" + link]}>
        <Route />
        <ModelConversation.Provider value={chat}><PlacementAction {...viewer} path={path} /></ModelConversation.Provider>
      </MemoryRouter>);
    });

    await render("other", scope.path);
    await render("chat", "other.glb");
    const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    await flush();
    expect(host.querySelector("output")?.textContent).toBe(link);
    expect(host.querySelector("[data-confirm]")).toBeNull();
    await render("chat", scope.path);
    await vi.waitFor(async () => {
      await flush();
      expect(host.querySelector("[data-confirm]")?.getAttribute("data-confirm")).toBe(code);
    });
    expect(host.querySelector("output")?.textContent).toBe(query);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-confirm]")!.click());
    await flush();
    expect(host.querySelector("[data-confirm]")).toBeNull();
    expect(viewer.readSaved).not.toHaveBeenCalled();
    expect(viewer.history.read).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
