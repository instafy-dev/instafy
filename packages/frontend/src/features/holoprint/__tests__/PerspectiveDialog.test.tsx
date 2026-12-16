// @vitest-environment jsdom
import { act, type ComponentProps, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import PerspectiveDialog from "../PerspectiveDialog";
import type { SavedModelActionProps } from "../../frontendFeatureModule";

const renderView = vi.hoisted(() => vi.fn<(props: { onCapture: (active: boolean) => void }) => React.ReactElement>(() => <div data-preview />));
vi.mock("../PerspectivePreview", () => ({ PerspectivePreview: renderView }));
vi.mock("../../../components/aria/StudioModal", () => ({
  StudioDialogModal: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("../../../components/aria/StudioDialogLayout", () => ({
  StudioDialogHeader: ({ description }: { description: React.ReactNode }) => <header>{description}</header>,
  StudioDialogBody: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));

const bytes = new Uint8Array([1, 2, 3]);
const revision = "12345678".repeat(5);
const scope = { projectId: "space", originId: "origin", path: "part.glb", blobOid: "f".repeat(40) };
const saved = { revision, bytes };
type Props = ComponentProps<typeof PerspectiveDialog>;

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.createElement("div");
  const root = createRoot(el);
  const viewer: SavedModelActionProps = {
    ...scope, blockedReason: null, verifySaved: vi.fn(async () => revision), readSaved: vi.fn(async () => saved),
  };
  const render = async (change: Partial<SavedModelActionProps> = {}, review?: Props["review"]) => {
    await act(async () => root.render(<PerspectiveDialog viewer={{ ...viewer, ...change }} review={review} close={vi.fn()} />));
  };
  afterEachCleanup = () => act(() => root.unmount());
  return { viewer, el, render };
}
let afterEachCleanup: (() => void) | undefined;
afterEach(() => {
  afterEachCleanup?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("uses the chosen saved bytes and never resumes the session after a live model change", async () => {
  const { viewer, el, render } = setup();
  await render();
  expect(el.textContent).toContain("part.glb · 12345678");
  expect(renderView.mock.calls.at(-1)?.[0]).toMatchObject({ bytes });
  await render({ blobOid: "d".repeat(40) });
  expect(el.querySelector("[data-preview]")).toBeNull();
  await render();
  expect(el.textContent).toContain("model changed");
  expect(el.querySelector("[data-preview]")).toBeNull();
  expect(viewer.readSaved).toHaveBeenCalledTimes(1);
});

it("won’t read a blocked draft", async () => {
  const blocked = setup();
  await blocked.render({ blockedReason: "Save a copy" });
  expect(blocked.viewer.readSaved).not.toHaveBeenCalled();
  expect(blocked.el.textContent).toContain("Save a copy");
});

it("aborts pending reads and ignores completion on a revoked space", async () => {
  const { el, render } = setup();
  let resolve!: (value: typeof saved) => void;
  const readSaved = vi.fn<SavedModelActionProps["readSaved"]>(() => new Promise<typeof saved>(done => { resolve = done; }));
  await render({ readSaved });
  await render({ blockedReason: "Unavailable" });
  expect(readSaved.mock.calls[0][0].aborted).toBe(true);
  await act(async () => resolve(saved));
  expect(renderView).not.toHaveBeenCalled();
  expect(el.textContent).toContain("Unavailable");
});

it("revalidates before using the exact reviewed snapshot and placement", async () => {
  const { render, viewer } = setup();
  const settings = { orientation: "on-back" as const, scalePermille: 1250 };
  const snapshot = { bytes, source: { ...scope, revision, sha256: "a".repeat(64) }, attachmentKey: "station" };
  await render({}, { snapshot, settings });
  expect(viewer.verifySaved).toHaveBeenCalledOnce();
  expect(viewer.readSaved).not.toHaveBeenCalled();
  expect(renderView.mock.calls.at(-1)?.[0]).toMatchObject({ bytes, placement: settings });
});

it("doesn't expose stale review bytes when the access check fails", async () => {
  const { render, el } = setup();
  const snapshot = { bytes, source: { ...scope, revision, sha256: "a".repeat(64) }, attachmentKey: "station" };
  await render({ verifySaved: async () => { throw Error("private detail"); } }, {
    snapshot, settings: { orientation: "upright", scalePermille: 1000 },
  });
  expect(renderView).not.toHaveBeenCalled();
  expect(el.textContent).toContain("Couldn’t verify");
  expect(el.textContent).not.toContain("private detail");
});

it("rechecks while capturing and tears down the preview even without editor notifications", async () => {
  vi.useFakeTimers();
  const { render, viewer, el } = setup();
  const check = vi.mocked(viewer.verifySaved);
  check.mockResolvedValueOnce("a".repeat(40)).mockRejectedValueOnce(Error("private detail"));
  await render();
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(check).not.toHaveBeenCalled();
  await act(() => renderView.mock.calls.at(-1)![0].onCapture(true));
  expect(check).toHaveBeenCalledOnce();
  expect(el.querySelector("[data-preview]")).not.toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(check).toHaveBeenCalledTimes(2);
  expect(el.querySelector("[data-preview]")).toBeNull();
  expect(el.textContent).toContain("Reopen Perspective");
  expect(el.textContent).not.toContain("private detail");
});

it("cancels the check on stop and bounds an unresponsive check without overlapping calls", async () => {
  vi.useFakeTimers();
  const { render, viewer, el } = setup();
  const check = vi.mocked(viewer.verifySaved).mockImplementation(() => new Promise(() => {}));
  await render();
  const capture = renderView.mock.calls.at(-1)![0].onCapture;
  await act(() => capture(true));
  await act(() => capture(false));
  expect(check.mock.calls[0][0].aborted).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(el.querySelector("[data-preview]")).not.toBeNull();
  expect(check).toHaveBeenCalledOnce();
  await act(() => capture(true));
  await act(() => vi.advanceTimersByTimeAsync(12_000));
  expect(check).toHaveBeenCalledTimes(2);
  expect(check.mock.calls[1][0].aborted).toBe(true);
  expect(el.querySelector("[data-preview]")).toBeNull();
});
