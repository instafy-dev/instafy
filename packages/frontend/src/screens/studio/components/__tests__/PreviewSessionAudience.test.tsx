// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreviewSessionAudience, type PreviewSessionCandidate } from "../PreviewSessionAudience";

const people = ["Leo", "Nora", "Kai", "Sam", "Vi", "Lou", "Mia", "Bo", "Kim"].map(name => ({
  userId: name.toLowerCase(), name,
}));

describe("PreviewSessionAudience", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onInvite = vi.fn();
  const render = async (candidates: PreviewSessionCandidate[], isPrivateChat?: boolean, pending = false) => {
    await act(async () => root.render(<PreviewSessionAudience compact testId="start"
      candidates={candidates} isPrivateChat={isPrivateChat} pending={pending} onInvite={onInvite} />));
  };
  const button = (suffix = "") => container.querySelector<HTMLButtonElement>(`[data-testid="start${suffix}"]`)!;
  const boxes = () => Array.from(container.querySelectorAll<HTMLInputElement>("input[type=checkbox]"));
  const click = async (el: HTMLElement) => { await act(async () => el.click()); };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    onInvite.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("offers a named start to a private pair only on a deliberate press", async () => {
    await render([], true);
    expect(container.textContent).toBe("");
    await render(people.slice(0, 1), true);
    expect(button().textContent).toBe("Start with Leo");
    expect(button("-choose")).toBeNull();
    expect(boxes()).toHaveLength(0);
    expect(onInvite).not.toHaveBeenCalled();
    await click(button());
    expect(onInvite).toHaveBeenCalledExactlyOnceWith(["leo"]);
  });

  it("shows all eight names and the count before inviting the entire private chat", async () => {
    const guests = people.slice(0, 8);
    await render(guests, true);
    expect(button().textContent).toBe("Start with this chat");
    expect(container.textContent).toContain("8 guests · " + guests.map(p => p.name).join(", "));
    expect(boxes()).toHaveLength(0);
    await click(button());
    expect(onInvite).toHaveBeenCalledExactlyOnceWith(guests.map(p => p.userId));
  });

  it.each([false, undefined])("never defaults to everyone unless privacy is known (%s)", async isPrivateChat => {
    await render(people.slice(0, 3), isPrivateChat);
    expect(button()).toBeNull();
    expect(button("-choose").textContent).toBe("Start group");
    await click(button("-choose"));
    expect(button().disabled).toBe(true);
    expect(boxes().every(box => !box.checked)).toBe(true);
    await click(button("-all"));
    expect(button().textContent).toBe("Start with 3 people");
    expect(container.textContent).toContain("3 guests · Leo, Nora, Kai");
    await click(button("-choose")); // Cancel
    await click(button("-choose"));
    expect(button().disabled).toBe(true);
    expect(onInvite).not.toHaveBeenCalled();
    await click(button("-all"));
    await click(button());
    expect(onInvite).toHaveBeenCalledExactlyOnceWith(["leo", "nora", "kai"]);
  });

  it("keeps the confirmation in place for small public groups", async () => {
    await render(people.slice(0, 2), false);
    await click(button("-choose"));
    expect(button("-choose").closest("fieldset")).toBe(button("-all").closest("fieldset"));
    await click(button("-all"));
    const guests = button().getAttribute("aria-describedby")!.split(" ")[0];
    const summary = document.getElementById(guests);
    expect(summary?.textContent).toContain("Leo, Nora");
    expect(summary?.classList.contains("sr-only")).toBe(true);
    await click(boxes()[1]);
    expect(button().textContent).toBe("Start with Leo");
    await click(button());
    expect(onInvite).toHaveBeenCalledExactlyOnceWith(["leo"]);
  });

  it("requires a choice beyond eight, keeps everyone available and lets the user swap guests", async () => {
    await render(people, true);
    await click(button("-choose"));
    expect(button("-all")).toBeNull();
    expect(boxes()).toHaveLength(9);
    expect(button().disabled).toBe(true);
    for (const box of boxes().slice(0, 8)) await click(box);
    expect(boxes()[8].disabled).toBe(true);
    expect(container.textContent).toContain("8 of 8 guests selected");
    await click(boxes()[0]);
    const search = container.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "KiM");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(boxes()).toHaveLength(1);
    await click(boxes()[0]);
    expect(container.textContent).toContain("8 guests · Nora, Kai, Sam, Vi, Lou, Mia, Bo, Kim");
    await click(button());
    expect(onInvite).toHaveBeenCalledExactlyOnceWith(people.slice(1).map(p => p.userId));
  });

  it("drops removed people from an edited subset and prevents resubmission while pending", async () => {
    await render(people.slice(0, 3), true);
    await click(button("-choose"));
    await click(boxes()[2]);
    await render(people.slice(1, 4), true, true);
    expect(button().textContent).toBe("Start with Nora");
    expect(button().disabled).toBe(true);
    expect(boxes().every(box => box.disabled)).toBe(true);
    await render(people.slice(1, 4), true);
    await click(button());
    expect(onInvite).toHaveBeenCalledExactlyOnceWith(["nora"]);
  });
});
