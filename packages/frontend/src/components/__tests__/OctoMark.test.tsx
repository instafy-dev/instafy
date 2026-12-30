// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import octoMarkGeometry from "../../assets/octo-mark.geometry.json";
import { OctoMark, OctoScrollMotionScope } from "../OctoMark";
import * as geometry from "../octoMarkMotionGeometry";

describe("OctoMark", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("keeps the canonical geometry in the exact idle pose by default", async () => {
    await act(async () => {
      root.render(<OctoMark title="Instafy" />);
    });

    const mark = container.querySelector("svg");
    expect(mark?.getAttribute("data-octo-motion")).toBe("idle");
    expect(mark?.getAttribute("aria-label")).toBe("Instafy");
    expect(
      Array.from(container.querySelectorAll("path"), (path) => path.getAttribute("d")),
    ).toEqual(octoMarkGeometry.paths);
    expect(container.querySelectorAll('[data-octo-part="body"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-octo-part="tentacle"]')).toHaveLength(4);
    expect(container.querySelectorAll('[data-octo-part="node"]')).toHaveLength(4);
  });

  it("requests scroll frames only while a reactive mark is subscribed", async () => {
    const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    const sourceRef = { current: container };
    const render = (reactive: boolean) => act(async () => root.render(
      <OctoScrollMotionScope sourceRef={sourceRef}>
        <OctoMark scrollReactive={reactive} />
      </OctoScrollMotionScope>,
    ));
    try {
      await render(false);
      container.scrollTop = 100;
      container.dispatchEvent(new Event("scroll"));
      expect(frames).not.toHaveBeenCalled();
      await render(true);
      container.scrollTop = 120;
      container.dispatchEvent(new Event("scroll"));
      expect(frames).toHaveBeenCalledOnce();
      await render(false);
      act(() => frames.mock.calls[0][0](performance.now()));
      expect(frames).toHaveBeenCalledOnce();
    } finally { frames.mockRestore(); }
  });

  it("uses the last visibility entry to pause and resume both the spring and thinking motion", async () => {
    const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    const observe = vi.fn();
    const disconnect = vi.fn();
    let deliver!: (entries: IntersectionObserverEntry[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof deliver) { deliver = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    const sourceRef = { current: container };
    const render = (reactive: boolean) => act(async () => root.render(
      <OctoScrollMotionScope sourceRef={sourceRef}>
        <OctoMark motion="thinking" scrollReactive={reactive} />
      </OctoScrollMotionScope>,
    ));
    try {
      await render(false);
      expect(observe).not.toHaveBeenCalled();
      await render(true);
      const mark = container.querySelector("svg")!;
      expect(observe).toHaveBeenCalledWith(mark);
      const entry = (isIntersecting: boolean, width = 24, height = 24): IntersectionObserverEntry => ({
        target: mark, isIntersecting, boundingClientRect: new DOMRect(0, 0, width, height),
        intersectionRect: isIntersecting ? new DOMRect(0, 0, width, height) : new DOMRect(),
        intersectionRatio: isIntersecting ? 1 : 0, rootBounds: null, time: performance.now(),
      });
      const away = entry(false);
      const visible = entry(true);
      act(() => deliver([visible, away]));
      expect(mark.querySelectorAll("animate, animateTransform")).toHaveLength(0);
      container.scrollTop += 20;
      container.dispatchEvent(new Event("scroll"));
      expect(frames).not.toHaveBeenCalled();

      // An intersecting zero-sized mark can grow without a new delivery.
      act(() => deliver([away, entry(true, 0, 0)]));
      expect(mark.querySelectorAll('animate[data-octo-animation="tentacle"]')).toHaveLength(4);
      container.scrollTop += 20;
      container.dispatchEvent(new Event("scroll"));
      expect(frames).toHaveBeenCalledOnce();
      const stale = deliver;
      await render(false);
      expect(disconnect).toHaveBeenCalledOnce();
      await render(true);
      act(() => stale([away]));
      expect(mark.dataset.octoAnimated).toBe("true");
    } finally {
      frames.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("skips visibility tracking for a reactive mark when motion is reduced", async () => {
    const observe = vi.fn();
    vi.stubGlobal("IntersectionObserver", class { observe = observe; disconnect = vi.fn(); });
    vi.stubGlobal("matchMedia", () => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    try {
      await act(async () => root.render(<OctoMark motion="thinking" scrollReactive />));
      expect(observe).not.toHaveBeenCalled();
      expect(container.querySelector("svg")?.dataset.octoAnimated).toBe("false");
    } finally { vi.unstubAllGlobals(); }
  });

  it("samples once per scrolling frame and shares the moving paths while settling", async () => {
    let top = 0;
    const readTop = vi.fn(() => top);
    Object.defineProperty(container, "scrollTop", { configurable: true, get: readTop });
    const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    const warp = vi.spyOn(geometry, "applyOctoScrollDeformationToPath");
    const tick = (time: number) => act(() => frames.mock.calls.at(-1)![0](time));
    try {
      await act(async () => root.render(
        <OctoScrollMotionScope sourceRef={{ current: container }}>
          <OctoMark scrollReactive />
          <OctoMark scrollReactive motion="thinking" />
        </OctoScrollMotionScope>,
      ));
      const [idle, thinking] = container.querySelectorAll("svg");
      const arm = (mark: SVGSVGElement) => mark.querySelector('[data-octo-part="tentacle"]')?.getAttribute("d");
      const rest = arm(idle);
      readTop.mockClear();
      container.dispatchEvent(new Event("scroll"));
      container.dispatchEvent(new Event("scroll"));
      // Another scroll handler can pin the transcript before this frame.
      top = 60;
      const start = performance.now();
      tick(start);
      expect(readTop).toHaveBeenCalledOnce();
      expect(warp).toHaveBeenCalledTimes(4);
      const first = arm(idle);
      expect(first).not.toBe(rest);
      expect(arm(thinking)).toBe(first);
      expect(thinking.dataset.octoLimbDriver).toBe("scroll");
      tick(start + 16);
      expect(readTop).toHaveBeenCalledOnce();
      expect(warp).toHaveBeenCalledTimes(8);
      expect(arm(idle)).not.toBe(first);
      expect(arm(thinking)).toBe(arm(idle));

      top = 2_000;
      container.dispatchEvent(new Event("scroll"));
      tick(start + 32);
      expect(readTop).toHaveBeenCalledTimes(2);
      expect(arm(idle)).toBe(rest);
      expect(arm(thinking)).toBe(rest);
      expect(thinking.dataset.octoLimbDriver).toBe("thinking");
      expect(frames).toHaveBeenCalledTimes(3);
    } finally {
      warp.mockRestore();
      frames.mockRestore();
    }
  });

  it("opts into thinking motion without changing the underlying paths", async () => {
    await act(async () => {
      root.render(<OctoMark motion="thinking" />);
    });

    expect(container.querySelector("svg")?.getAttribute("data-octo-motion")).toBe("thinking");
    expect(container.querySelector("svg")?.getAttribute("data-octo-animated")).toBe("true");
    expect(container.querySelectorAll('animate[data-octo-animation="tentacle"]')).toHaveLength(
      4,
    );
    expect(
      container.querySelectorAll('animateTransform[data-octo-animation="node"]'),
    ).toHaveLength(4);
    for (let arm = 1; arm <= 4; arm += 1) {
      const tentacle = container.querySelector(
        `[data-octo-part="tentacle"][data-octo-arm="${arm}"]`,
      );
      const node = container.querySelector(
        `[data-octo-part="node"][data-octo-arm="${arm}"]`,
      );
      expect(tentacle).not.toBeNull();
      expect(node).not.toBeNull();

      const pathAnimation = tentacle?.querySelector("animate");
      const nodeAnimation = node?.querySelector("animateTransform");
      const pathFrames = pathAnimation?.getAttribute("values")?.split(";") ?? [];
      const nodeFrames = nodeAnimation?.getAttribute("values")?.split(";") ?? [];
      expect(pathFrames).toHaveLength(geometry.OCTO_MOTION_PHASES.length + 2);
      expect(pathFrames[0]).toBe(octoMarkGeometry.paths[arm]);
      expect(pathFrames.at(-1)).toBe(octoMarkGeometry.paths[arm]);
      expect(nodeFrames).toHaveLength(geometry.OCTO_MOTION_PHASES.length + 2);
      expect(nodeFrames[0]).toBe("0 0");
      expect(nodeFrames.at(-1)).toBe("0 0");
      expect(nodeAnimation?.getAttribute("begin")).toBe(
        pathAnimation?.getAttribute("begin"),
      );
    }

    await act(async () => {
      root.render(<OctoMark motion="idle" />);
    });
    expect(container.querySelectorAll("animate, animateTransform")).toHaveLength(0);
    expect(
      Array.from(container.querySelectorAll("path"), (path) => path.getAttribute("d")),
    ).toEqual(octoMarkGeometry.paths);
  });

  // The circles in left-to-right order (by cx), whatever order the geometry
  // lists them in.
  function nodesLeftToRight(): SVGCircleElement[] {
    return Array.from(container.querySelectorAll<SVGCircleElement>('[data-octo-part="node"]')).sort(
      (a, b) => Number(a.getAttribute("cx")) - Number(b.getAttribute("cx")),
    );
  }

  it("keeps the one-ink mark unchanged by default and for colorway ink", async () => {
    await act(async () => {
      root.render(<OctoMark className="h-7 w-7" />);
    });
    const defaultMarkup = container.innerHTML;
    const mark = container.querySelector("svg") as SVGSVGElement;
    expect(mark.getAttribute("class")).toBe("octo-mark h-7 w-7");
    expect(mark.hasAttribute("data-octo-colorway")).toBe(false);
    expect(container.querySelectorAll("circle[style]")).toHaveLength(0);
    expect(container.querySelector("g")?.getAttribute("fill")).toBe("currentColor");

    await act(async () => {
      root.render(<OctoMark className="h-7 w-7" colorway="ink" />);
    });
    expect(container.innerHTML).toBe(defaultMarkup);
  });

  it("colours the crew nodes left to right from the --octo-dot variables", async () => {
    await act(async () => {
      root.render(<OctoMark colorway="crew" />);
    });
    const mark = container.querySelector("svg") as SVGSVGElement;
    expect(mark.getAttribute("data-octo-colorway")).toBe("crew");
    expect(mark.classList.contains("octo-mark")).toBe(true);
    expect(mark.classList.contains("octo-mark--crew")).toBe(true);
    expect(mark.classList.contains("octo-mark--crew-hidpi")).toBe(false);
    expect(nodesLeftToRight().map((node) => node.style.fill)).toEqual([
      "var(--octo-dot-1, currentColor)",
      "var(--octo-dot-2, currentColor)",
      "var(--octo-dot-3, currentColor)",
      "var(--octo-dot-4, currentColor)",
    ]);
    // Only the nodes take colour: the body and arms stay one ink.
    expect(container.querySelectorAll("path[style]")).toHaveLength(0);
    expect(
      Array.from(container.querySelectorAll("path"), (path) => path.getAttribute("d")),
    ).toEqual(octoMarkGeometry.paths);
  });

  it("marks crew-hidpi lockups so the nodes fall back to one ink at 1x", async () => {
    await act(async () => {
      root.render(<OctoMark colorway="crew-hidpi" />);
    });
    const mark = container.querySelector("svg") as SVGSVGElement;
    expect(mark.getAttribute("data-octo-colorway")).toBe("crew-hidpi");
    expect(mark.classList.contains("octo-mark--crew")).toBe(true);
    expect(mark.classList.contains("octo-mark--crew-hidpi")).toBe(true);
    expect(nodesLeftToRight().map((node) => node.style.fill)).toEqual([
      "var(--octo-dot-1, currentColor)",
      "var(--octo-dot-2, currentColor)",
      "var(--octo-dot-3, currentColor)",
      "var(--octo-dot-4, currentColor)",
    ]);
  });

  it.each(["ink", "crew", "crew-hidpi"] as const)(
    "always draws four nodes, idle and thinking, for colorway %s",
    async (colorway) => {
      await act(async () => {
        root.render(<OctoMark colorway={colorway} />);
      });
      expect(container.querySelectorAll('[data-octo-part="node"]')).toHaveLength(4);
      await act(async () => {
        root.render(<OctoMark colorway={colorway} motion="thinking" />);
      });
      expect(container.querySelectorAll('[data-octo-part="node"]')).toHaveLength(4);
      expect(container.querySelectorAll('animateTransform[data-octo-animation="node"]')).toHaveLength(4);
      expect(container.querySelector("svg")?.getAttribute("data-octo-animated")).toBe("true");
    },
  );
});
