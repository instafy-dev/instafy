// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerModelActions } from "../../modelActionRegistry";
import { ModelLinkReceivers } from "../../../screens/studio/components/SavedModelActions";
import { readCurrentModelIdentity, readModelVersion } from "../../../screens/studio/components/modelVersionHistory";
import PlacementReceiver from "../PlacementReceiver";
import { createPlacementCode, placementHint } from "../placementCode";

vi.mock("../../../screens/studio/components/modelVersionHistory", () => ({
  readCurrentModelIdentity: vi.fn(), readModelVersion: vi.fn(), verifiedModelRevision: vi.fn(),
}));
vi.mock("../PlacementDialog", () => ({
  default: ({ request, close, viewer }: { request: string; close: () => void; viewer: { path: string } }) =>
    <button data-confirm={request} onClick={close}>{viewer.path}</button>,
}));

function Route() {
  const { search, hash } = useLocation();
  return <output>{search + hash}</output>;
}

const scope = { projectId: "space", path: "arch.glb", originId: "lab", liveBlobOid: "c".repeat(40) };
const saved = { revision: "a".repeat(40), bytes: new Uint8Array([5, 6]) };
const identity = { blobOid: scope.liveBlobOid, rev: "b".repeat(40) };
const query = "?projectId=space&conversationControllerId=chat&panel=chat";
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  registerModelActions([{ id: "fixture", Action: () => null, Receiver: PlacementReceiver }]);
  vi.mocked(readCurrentModelIdentity).mockResolvedValue(identity);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  registerModelActions([]);
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const confirm = () => host.querySelector<HTMLButtonElement>("[data-confirm]");
const route = () => host.querySelector("output")?.textContent;

async function fixture(legacy = false) {
  const code = await createPlacementCode(scope, saved, { orientation: "on-back", scalePermille: 1250 });
  const hint = legacy ? code : await placementHint(code, scope, "chat");
  const link = query + "#model-placement=" + hint;
  const render = ({ chat = "chat", active = "stone.glb", open = true, dirty = false, pending = false } = {}) =>
    act(async () => {
      const paths = ["stone.glb", "notes.md", "third.glb", ...(open ? [scope.path] : [])];
      const tabs = { conversationId: chat, files: paths.map(path => ({ path })), dirtyFiles: new Set(dirty ? [scope.path] : []) };
      root.render(<MemoryRouter initialEntries={["/studio" + link]}>
        <Route />
        <ModelLinkReceivers projectId={scope.projectId} originId={scope.originId} tabs={tabs}
          activePath={active} activeBlob={pending ? null : scope.liveBlobOid} />
      </MemoryRouter>);
    });
  const opened = () => vi.waitFor(async () => {
    await flush();
    expect(confirm()?.getAttribute("data-confirm")).toBe(code);
    expect(confirm()?.textContent).toBe(scope.path);
    expect(route()).toBe(query);
  });
  return { link, render, opened };
}

it("keeps older links pending until the matching chat and active model are ready", async () => {
  const { link, render, opened } = await fixture(true);
  await render({ chat: "other", active: scope.path });
  await render();
  await render({ active: scope.path, pending: true });
  await flush();
  expect(route()).toBe(link);
  expect(confirm()).toBeNull();
  await render({ active: scope.path });
  await opened();
  await act(async () => confirm()!.click());
  await render({ active: scope.path });
  expect(confirm()).toBeNull();
  expect(readCurrentModelIdentity).not.toHaveBeenCalled();
  expect(readModelVersion).not.toHaveBeenCalled();
});

it("resolves only the matching open clean background model and consumes the hint once", async () => {
  const { render, opened, link } = await fixture();
  for (const skip of [{ chat: "other" }, { open: false }, { dirty: true }, { active: scope.path, pending: true }]) {
    await render(skip);
    await flush();
    expect(route()).toBe(link);
    expect(confirm()).toBeNull();
    expect(readCurrentModelIdentity).not.toHaveBeenCalled();
  }
  await render();
  await opened();
  expect(readCurrentModelIdentity).toHaveBeenCalledTimes(1);
  expect(readCurrentModelIdentity).toHaveBeenCalledWith(
    { projectId: "space", originId: "lab", path: "arch.glb" }, expect.any(AbortSignal));
  expect(readModelVersion).not.toHaveBeenCalled();
  await render({ open: false });
  await render();
  expect(confirm()).toBeNull();
  expect(readCurrentModelIdentity).toHaveBeenCalledTimes(1);
});

it("discards a late lookup when the linked tab closes", async () => {
  let finish!: (value: typeof identity) => void;
  vi.mocked(readCurrentModelIdentity).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const { render, link } = await fixture();
  await render({ active: "notes.md" });
  await vi.waitFor(() => expect(readCurrentModelIdentity).toHaveBeenCalledTimes(1));
  const signal = vi.mocked(readCurrentModelIdentity).mock.calls[0][1]!;
  await render({ open: false });
  expect(signal.aborted).toBe(true);
  finish(identity);
  await flush();
  expect(confirm()).toBeNull();
  expect(route()).toBe(link);
});

it("does not accept a path match after the file changes", async () => {
  vi.mocked(readCurrentModelIdentity).mockResolvedValueOnce({ ...identity, blobOid: "d".repeat(40) });
  const { render, link } = await fixture();
  await render();
  await vi.waitFor(() => expect(readCurrentModelIdentity).toHaveBeenCalledTimes(1));
  await flush();
  expect(confirm()).toBeNull();
  expect(route()).toBe(link);
  expect(readModelVersion).not.toHaveBeenCalled();
});
