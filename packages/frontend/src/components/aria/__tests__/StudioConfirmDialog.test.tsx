/** @vitest-environment jsdom */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioConfirmDialog } from "../StudioConfirmDialog";

describe("StudioConfirmDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onCancel = vi.fn();
  const onConfirm = vi.fn();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const render = (children: ReactNode = null, confirmDisabled = false) => act(async () => root.render(
    <StudioConfirmDialog
      isOpen title="Delete automation?" detail="Check reports" body="It won't run again."
      cancelLabel="Cancel" confirmLabel="Delete" confirmDisabled={confirmDisabled}
      onCancel={onCancel} onConfirm={onConfirm} testId="confirm"
    >
      {children}
    </StudioConfirmDialog>,
  ));
  const dialog = () => document.querySelector('[role="dialog"]')!;
  const description = () => document.getElementById(dialog().getAttribute("aria-describedby")!);
  const button = (name: string) => document.querySelector<HTMLButtonElement>(`[data-testid="confirm-${name}"]`)!;

  // The focus starts on Cancel, so a screen reader would skip what is above it.
  it("is read out with its text, and says a choice that shows up later", async () => {
    await render();
    expect(dialog().getAttribute("aria-label")).toBe("Delete automation? Check reports");
    expect(document.activeElement).toBe(button("cancel"));
    expect(description()?.textContent).toBe("It won't run again.");
    // It announces only what changes in it, so it's there before the choice is.
    const live = description()!.querySelector('[aria-live="polite"]');
    expect(live?.childNodes).toHaveLength(0);
    await render(<label><input type="checkbox" /> Also stop the run in progress</label>);
    expect(description()!.querySelector('[aria-live="polite"]')).toBe(live);
    expect(live?.textContent).toContain("Also stop the run in progress");
    expect(description()?.textContent).toContain("It won't run again.");
  });

  it("holds its action while that isn't ready, and never Cancel", async () => {
    await render(null, true);
    expect(button("confirm").disabled).toBe(true);
    await act(async () => button("confirm").click());
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => button("cancel").click());
    expect(onCancel).toHaveBeenCalledOnce();
    await render();
    await act(async () => button("confirm").click());
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});
