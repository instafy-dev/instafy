// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NATIVE_KEYBOARD_LEAD_MS, useStudioViewportState } from "../useStudioViewportState";

const capacitor = vi.hoisted(() => ({ platform: "web" }));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => capacitor.platform } }));

class TestViewport extends EventTarget {
  width = 400;
  offsetLeft = 0;
  height = 800;
  offsetTop = 0;
  scale = 1;
}

describe("Studio viewport and software-keyboard state", () => {
  let root: Root;
  let container: HTMLDivElement;
  let viewport: TestViewport;
  let frames: Map<number, FrameRequestCallback>;
  let state: ReturnType<typeof useStudioViewportState>;
  const mounted = vi.fn();
  const unmounted = vi.fn();
  function Editor() {
    useEffect(() => { mounted(); return unmounted; }, []);
    return <input aria-label="Inert draft" defaultValue="kept draft" />;
  }
  function Harness({ trackKeyboard = true, trackPreviewKeyboard }: { trackKeyboard?: boolean; trackPreviewKeyboard?: boolean }) {
    state = useStudioViewportState({ trackKeyboard, trackPreviewKeyboard });
    return <><Editor /><button>Navigation</button></>;
  }
  const render = async (trackKeyboard = true) => {
    await act(async () => root.render(<Harness trackKeyboard={trackKeyboard} />));
    await flush();
  };
  const flush = async () => act(async () => {
    const pending = [...frames.values()]; frames.clear();
    pending.forEach(callback => callback(0));
  });
  const resize = async (height: number, layoutHeight = window.innerHeight, offsetTop = 0) => {
    viewport.height = height; viewport.offsetTop = offsetTop;
    vi.stubGlobal("innerHeight", layoutHeight);
    window.dispatchEvent(new Event("resize")); viewport.dispatchEvent(new Event("resize"));
    await flush();
  };
  const focus = async (element: HTMLElement = container.querySelector("input")!) => {
    element.focus(); await flush();
  };
  // What @capacitor/keyboard sends from the iPhone app as the keyboard starts to move.
  const keyboardWillShow = async (keyboardHeight: number) => {
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("keyboardWillShow"), { keyboardHeight }));
    });
  };
  const keyboardWillHide = async () => {
    await act(async () => { window.dispatchEvent(new Event("keyboardWillHide")); });
  };
  beforeEach(() => {
    capacitor.platform = "web";
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mounted.mockClear(); unmounted.mockClear(); frames = new Map(); viewport = new TestViewport();
    vi.stubGlobal("visualViewport", viewport);
    vi.stubGlobal("innerHeight", 800); vi.stubGlobal("innerWidth", 400);
    vi.stubGlobal("screen", { orientation: { type: "portrait-primary", angle: 0 } });
    vi.stubGlobal("scrollX", 0); vi.stubGlobal("scrollY", 0); vi.stubGlobal("scrollTo", vi.fn());
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      const id = ++nextFrame; frames.set(id, callback); return id;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn((id: number) => frames.delete(id)));
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    vi.useRealTimers();
    delete document.documentElement.dataset.iphoneKeyboard;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("preserves the existing rounded Studio height and page-pan correction", async () => {
    viewport.height = 449.14;
    vi.stubGlobal("scrollX", 12); vi.stubGlobal("scrollY", 376);
    await render(false);
    expect(state).toEqual({ viewportHeightPx: 449, keyboardOpen: false });
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("does not hide navigation for focus or hardware-keyboard typing alone", async () => {
    await render(); await focus();
    const input = container.querySelector("input")!;
    input.value = "inert hardware-keyboard draft"; input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(state.keyboardOpen).toBe(false);
    expect(document.activeElement).toBe(input);
    await resize(755);
    expect(state.keyboardOpen).toBe(false); // normal browser/status chrome, not IME
  });

  it("detects iOS visual-only shrink and restores while the editor stays focused", async () => {
    await render(); await focus();
    const input = container.querySelector("input")!;
    await resize(430);
    expect(state).toEqual({ viewportHeightPx: 430, keyboardOpen: true });
    expect(window.innerHeight).toBe(800);
    await resize(800);
    expect(state.keyboardOpen).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("kept draft");
    expect(container.querySelector("input")).toBe(input);
    expect(mounted).toHaveBeenCalledOnce(); expect(unmounted).not.toHaveBeenCalled();
  });

  it("detects Android layout+visual resize without mistaking the short height for landscape", async () => {
    await render(); await focus();
    await resize(330, 330);
    expect(window.innerWidth).toBeGreaterThan(window.innerHeight);
    expect(state.keyboardOpen).toBe(true);
    await resize(800, 800);
    expect(state.keyboardOpen).toBe(false);
  });

  it("does not ratchet the closed baseline down through individually small IME animation frames", async () => {
    await render(); await focus();
    for (const height of [770, 730, 690, 650, 600, 500]) await resize(height, height);
    expect(state.keyboardOpen).toBe(true);
    container.querySelector("input")!.blur(); await flush();
    await resize(700, 700); // closing animation drops below the open threshold
    expect(state.keyboardOpen).toBe(false);
    await focus(); await resize(620, 620);
    expect(state.keyboardOpen).toBe(true); // the true closed800 baseline survives
    await resize(800, 800);
    expect(state.keyboardOpen).toBe(false);
  });

  it("does not overwrite the closed baseline when blur precedes the IME close animation", async () => {
    await render(); await focus(); await resize(430, 430);
    container.querySelector("input")!.blur(); await flush();
    expect(state.keyboardOpen).toBe(true);
    await resize(500, 500);
    expect(state.keyboardOpen).toBe(true);
    await resize(800, 800);
    expect(state.keyboardOpen).toBe(false);
    await focus(); await resize(430, 430);
    expect(state.keyboardOpen).toBe(true);
  });

  it("ignores viewport shrink without a focused text editor", async () => {
    await render(); await focus(container.querySelector("button")!);
    await resize(430);
    expect(state.keyboardOpen).toBe(false);
  });

  it.each(["checkbox", "button", "range", "date"])("does not treat %s inputs as software text keyboards", async type => {
    await render(); const input = container.querySelector("input")!; input.type = type;
    await focus(input); await resize(430);
    expect(state.keyboardOpen).toBe(false);
  });

  it("does not treat a read-only editor as an opening keyboard", async () => {
    await render(); const input = container.querySelector("input")!; input.readOnly = true;
    await focus(input); await resize(430);
    expect(state.keyboardOpen).toBe(false);
  });

  it("recognizes a focused preview through visual and layout shrink without reading the frame", async () => {
    await render();
    const frame = document.createElement("iframe");
    container.dataset.previewCompact = "composer";
    frame.dataset.siteKeyboard = "true";
    container.append(frame);
    Object.defineProperty(frame, "contentDocument", { get: () => { throw Error("must not inspect a preview"); } });
    await focus(frame);
    expect(state.keyboardOpen).toBe(false);
    await resize(460);
    expect(state.previewKeyboardOpen).toBe(true);
    await resize(29, 311);
    expect(state.viewportHeightPx).toBe(29);
    expect(state.previewKeyboardOpen).toBe(true);
    await resize(800);
    expect(state.previewKeyboardOpen).toBeFalsy();
    for (const height of [770, 740, 670, 520, 325]) await resize(height, height);
    expect(state.previewKeyboardOpen).toBe(true);
    expect(document.activeElement).toBe(frame);
    await resize(800, 800);
    expect(state.keyboardOpen).toBe(false);
    expect(state.previewKeyboardOpen).toBeFalsy();
  });

  async function rotatePreview(landscapeHeight: number) {
    const userActivation = { isActive: true };
    vi.stubGlobal("navigator", { userActivation });
    vi.stubGlobal("innerWidth", 812);
    vi.stubGlobal("innerHeight", 311);
    viewport.width = 812; viewport.height = 311;
    await render();
    const frame = document.createElement("iframe");
    frame.dataset.siteKeyboard = "true"; container.dataset.previewCompact = "composer";
    container.append(frame); await focus(frame);
    await resize(29);
    expect(state.previewKeyboardOpen).toBe(true);
    if (landscapeHeight === 307) await resize(225);
    await resize(landscapeHeight);
    userActivation.isActive = false;
    window.dispatchEvent(new Event("orientationchange")); await flush();
    vi.stubGlobal("innerWidth", 375);
    await resize(landscapeHeight, 664);
    viewport.width = 375;
    return { frame, userActivation };
  }

  it("keeps the full height through Safari's stale resize after Done and rotation, including a trip to Chat", async () => {
    const { frame, userActivation } = await rotatePreview(307);
    expect(state.viewportHeightPx).toBe(664);
    await resize(321);
    expect(state.viewportHeightPx).toBe(664);
    expect(state.previewKeyboardOpen).toBeFalsy();
    userActivation.isActive = true;
    await focus(container.querySelector("button")!);
    await focus(frame); await resize(321);
    expect(state.viewportHeightPx).toBe(664);
    await resize(322);
    expect(state.viewportHeightPx).toBe(322);
    expect(state.previewKeyboardOpen).toBe(true);
    await resize(664);
    expect(state.keyboardOpen).toBe(false);
    expect(document.activeElement).toBe(frame);
  });

  it.each([29, -17])("keeps tracking a real keyboard through rotation from a %i px preview", async height => {
    await rotatePreview(height);
    await resize(321);
    expect(state.previewKeyboardOpen).toBe(true);
    expect(state.viewportHeightPx).toBe(321);
  });

  it("ignores other frames, hidden sites and pinch zoom, and releases preview mode on chat focus", async () => {
    await render();
    const frame = document.createElement("iframe"); container.append(frame);
    await focus(frame); await resize(400);
    expect(state.keyboardOpen).toBe(false);
    container.dataset.previewCompact = "composer";
    frame.dataset.siteKeyboard = "true";
    frame.hidden = true;
    await resize(410);
    expect(state.keyboardOpen).toBe(false);
    frame.hidden = false;
    viewport.scale = 2; await resize(420);
    expect(state.keyboardOpen).toBe(false);
    viewport.scale = 1; await resize(430);
    expect(state.previewKeyboardOpen).toBe(true);
    await focus();
    expect(state.keyboardOpen).toBe(true);
    expect(state.previewKeyboardOpen).toBeFalsy();
    await render(false); await focus(frame); await resize(400);
    expect(state.keyboardOpen).toBe(false);
    expect(state.previewKeyboardOpen).toBeFalsy();
  });

  it("tracks only an unsplit preview on wide touch layouts with header tabs", async () => {
    vi.stubGlobal("innerWidth", 932);
    await act(async () => root.render(<Harness trackKeyboard={false} trackPreviewKeyboard />));
    await flush();
    await focus(); await resize(460);
    expect(state.keyboardOpen).toBe(false);
    expect(state.previewKeyboardOpen).toBeFalsy();
    const frame = document.createElement("iframe"); container.append(frame);
    frame.dataset.siteKeyboard = "true";
    await focus(frame); await resize(450);
    expect(state.previewKeyboardOpen).toBeFalsy(); // split
    await resize(800);
    expect(state.viewportHeightPx).toBeNull();
    container.dataset.previewCompact = "header";
    window.dispatchEvent(new Event("blur")); await flush();
    expect(state.viewportHeightPx).toBe(800); // keep the frame stable before the first layout shrink
    await resize(440);
    expect(state.previewKeyboardOpen).toBe(true);
    expect(state.keyboardOpen).toBe(false);
    await resize(190, 190);
    expect(state.viewportHeightPx).toBe(190);
    expect(state.previewKeyboardOpen).toBe(true);
    await resize(800, 800);
    expect(state.previewKeyboardOpen).toBeFalsy();
  });

  it("recognizes editable focus in a portal without reading its value", async () => {
    await render();
    const input = document.createElement("textarea"); document.body.append(input);
    Object.defineProperty(input, "value", { get: () => { throw Error("must not read field value"); } });
    try { await focus(input); await resize(430); expect(state.keyboardOpen).toBe(true); }
    finally { input.remove(); }
  });

  it("recognizes contenteditable focus inside an open shadow root", async () => {
    await render(); const host = document.createElement("div"); container.append(host);
    const editor = document.createElement("div"); editor.tabIndex = 0;
    Object.defineProperty(editor, "isContentEditable", { value: true });
    host.attachShadow({ mode: "open" }).append(editor);
    await focus(editor); await resize(430);
    expect(state.keyboardOpen).toBe(true);
  });

  it("does not mistake pinch zoom for a keyboard or poison the unzoomed baseline", async () => {
    await render(); await focus(); viewport.scale = 2; await resize(400);
    expect(state).toEqual({ viewportHeightPx: 400, keyboardOpen: false });
    viewport.scale = 1; await resize(800);
    expect(state.keyboardOpen).toBe(false);
    await resize(430);
    expect(state.keyboardOpen).toBe(true);
  });

  it("accounts for visual-viewport pan instead of counting its offset as additional occlusion", async () => {
    await render(); await focus(); await resize(430, 800, 370);
    expect(state.keyboardOpen).toBe(false);
    await resize(430, 800, 20);
    expect(state.keyboardOpen).toBe(true);
  });

  it("uses an independent baseline after a width/orientation change", async () => {
    await render(); await focus(); await resize(430, 430);
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("screen", { orientation: { type: "landscape-primary", angle: 90 } });
    window.dispatchEvent(new Event("orientationchange")); await resize(390, 390);
    expect(state.keyboardOpen).toBe(false);
    await resize(220, 220);
    expect(state.keyboardOpen).toBe(true);
    await resize(390, 390);
    expect(state.keyboardOpen).toBe(false);
  });

  it("does not use the full physical display as the split-screen baseline", async () => {
    vi.stubGlobal("innerHeight", 500); viewport.height = 500;
    await render(); await focus();
    expect(state.keyboardOpen).toBe(false);
    await resize(300, 300); expect(state.keyboardOpen).toBe(true);
  });

  it("lets CSS follow desktop resizes unless the visual viewport is smaller", async () => {
    await render(false); await focus();
    expect(state.viewportHeightPx).toBeNull();
    await resize(430, 430);
    expect(state).toEqual({ viewportHeightPx: null, keyboardOpen: false });
    await resize(380, 430);
    expect(state).toEqual({ viewportHeightPx: 380, keyboardOpen: false });
    await resize(430, 430);
    expect(state.viewportHeightPx).toBeNull();
  });

  it("only reports keyboard visibility when tracking is enabled", async () => {
    await render(); await focus(); await resize(430, 430);
    expect(state.keyboardOpen).toBe(true);
    await render(false);
    expect(state.keyboardOpen).toBe(false);
  });

  it("falls back to layout viewport resize when VisualViewport is unavailable", async () => {
    vi.stubGlobal("visualViewport", undefined);
    await render(); await focus(); await resize(430, 430);
    expect(state).toEqual({ viewportHeightPx: 430, keyboardOpen: true });
    await resize(800, 800); expect(state.keyboardOpen).toBe(false);
  });

  it("rejects invalid geometry and recovers on the next usable viewport", async () => {
    await render(); await focus(); await resize(Number.NaN);
    expect(state).toEqual({ viewportHeightPx: null, keyboardOpen: false });
    await resize(430); expect(state.keyboardOpen).toBe(true);
  });

  it("coalesces event bursts and removes its only viewport listener set and pending RAF on unmount", async () => {
    const add = vi.spyOn(viewport, "addEventListener");
    const remove = vi.spyOn(viewport, "removeEventListener");
    await render();
    expect(add.mock.calls.map(([event]) => event)).toEqual(["resize", "scroll"]);
    window.dispatchEvent(new Event("focusin")); window.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("resize")); viewport.dispatchEvent(new Event("scroll"));
    expect(frames.size).toBe(1);
    await act(async () => root.render(null));
    expect(frames.size).toBe(0);
    expect(remove.mock.calls.map(([event]) => event)).toEqual(["resize", "scroll"]);
    window.dispatchEvent(new Event("resize")); viewport.dispatchEvent(new Event("resize"));
    expect(frames.size).toBe(0);
  });

  it("moves only a focused chat with the iPhone keyboard, including after blur", async () => {
    capacitor.platform = "ios";
    await render(); await focus();
    container.className = "chat-composer-form";
    const input = container.querySelector("input")!;
    document.documentElement.dataset.iphoneKeyboard = "";
    input.dataset.keyboardTap = "first";
    expect(state.keyboardMotion).toBeUndefined();
    await keyboardWillShow(336);
    expect(state.keyboardMotion).toBe("opening");
    await act(async () => { window.dispatchEvent(new Event("keyboardDidShow")); });
    await resize(464, 464);
    expect(state.keyboardMotion).toBeUndefined();
    expect(input.hasAttribute("data-keyboard-tap")).toBe(false);
    expect(document.documentElement.dataset.iphoneKeyboard).toBe("ready");
    input.blur();
    await keyboardWillHide(); await resize(800, 800);
    expect(state.keyboardMotion).toBe("closing");
    // WebKit can briefly echo a keyboard-sized viewport after restoring.
    await resize(470, 470);
    expect(state.viewportHeightPx).toBe(800);
    await resize(800, 800);
    await act(async () => { window.dispatchEvent(new Event("keyboardDidHide")); });
    expect(state.keyboardMotion).toBeUndefined();
  });

  it("starts iPhone dismissal when the draft hands focus to the transcript", async () => {
    capacitor.platform = "ios";
    container.className = "chat-composer-form";
    await render(); await focus(); await keyboardWillShow(336); await resize(464, 464);
    await act(async () => { window.dispatchEvent(new Event("keyboardDidShow")); });
    const transcript = container.appendChild(document.createElement("div"));
    transcript.className = "chat-transcript-scroll";
    transcript.tabIndex = -1;
    await act(async () => {
      transcript.focus();
      expect(state.keyboardMotion).toBe("closing");
      expect(state.dismissStartPx).toBe(464);
      expect(state.waitingForDismissResize).toBe(true);
      expect(state.viewportHeightPx).toBe(800);
    });
    // A full-width resize can carry WebKit's old scale for one frame.
    viewport.scale = 800 / 476;
    await resize(476, 476);
    expect(state.viewportHeightPx).toBe(800);
    viewport.scale = 1;
    // A queued native hide can arrive after the resize but before a stale echo.
    await resize(800, 800); await keyboardWillHide(); await resize(470, 470);
    expect(state.viewportHeightPx).toBe(800);
    await resize(464, 464);
    expect(state.viewportHeightPx).toBe(800);
    expect(state.dismissStartPx).toBe(464);
    expect(state.waitingForDismissResize).toBeUndefined();
    expect(document.activeElement).toBe(transcript);
    expect(state.keyboardOpen).toBe(false);
  });

  it("reverses an opening before the web view shrinks and ignores late completion", async () => {
    capacitor.platform = "ios";
    container.className = "chat-composer-form";
    await render(); await focus(); await keyboardWillShow(336);
    await keyboardWillHide();
    await act(async () => { window.dispatchEvent(new Event("keyboardDidShow")); });
    expect(state.keyboardMotion).toBe("closing");
    expect(state.viewportHeightPx).toBe(800);
  });

  it("moves to an iPhone keyboard as it starts to open, before the app's web view shrinks", async () => {
    capacitor.platform = "ios";
    await render(); await focus();
    // The plugin shrinks the web view only after the keyboard's animation and
    // another 0.2 s; the Studio takes the announced room at once, inside the
    // event, without waiting for an animation frame WebKit may hold back.
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("keyboardWillShow"), { keyboardHeight: 336 }));
    });
    expect(frames.size).toBe(0);
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
    await resize(464, 464); // the web view catches up: nothing moves again
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
    await keyboardWillHide(); await resize(800, 800);
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
  });

  it("follows a keyboard that grows while open at once and one that shrinks with the web view", async () => {
    capacitor.platform = "ios";
    await render(); await focus();
    await keyboardWillShow(336); await resize(464, 464);
    await keyboardWillShow(380); // taller, e.g. the suggestion bar after a send
    expect(state.viewportHeightPx).toBe(420);
    await resize(420, 420);
    await keyboardWillShow(300); // shorter: growing past the web view would cut the composer off
    expect(state.viewportHeightPx).toBe(420);
    await resize(500, 500);
    expect(state).toEqual({ viewportHeightPx: 500, keyboardOpen: true });
  });

  const openIosKeyboard = async () => {
    capacitor.platform = "ios";
    await render(); await focus();
    await keyboardWillShow(336); await resize(464, 464);
  };

  it.each([[null, 100], [140, 100], [80, 80]])("aligns a portrait turn starting at %s with the iPhone keyboard", async (startTime, expected) => {
    capacitor.platform = "ios";
    vi.stubGlobal("screen", { orientation: { type: "landscape-primary", angle: 90 } });
    vi.stubGlobal("innerWidth", 800);
    viewport.width = 800;
    await resize(400, 400);
    await render(); await focus();
    await keyboardWillShow(208); await resize(192, 192);

    container.className = "studio-context-layout";
    container.dataset.rotating = "return";
    const workspace = document.createElement("div");
    workspace.className = "studio-context-workspace";
    const header = document.createElement("header");
    workspace.append(header);
    container.prepend(workspace);
    const reveal = { animationName: "studio-return-header", startTime };
    const other = { animationName: "fade", startTime: 170 };
    let hidden = true;
    Object.assign(header, { getAnimations: () => hidden ? [] : [other, reveal] });
    const turn = { animationName: "studio-keyboard-turn", startTime };
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    Object.assign(container, { getAnimations: () => {
      clock.mockReturnValue(140); // The saved chat took 40ms to rewrap.
      return [turn];
    } });

    act(() => { window.dispatchEvent(new Event("keyboardDidHide")); });
    expect(turn.startTime).toBe(expected);
    // The short landscape keyboard hides the title until the viewport grows.
    hidden = false;
    vi.stubGlobal("innerWidth", 400);
    viewport.width = 400;
    await resize(800, 800);
    expect(reveal.startTime).toBe(expected);
    expect(other.startTime).toBe(170);
  });

  it("does not save a full-height window as the open portrait keyboard during a turn", async () => {
    capacitor.platform = "ios";
    await render(); await focus();
    await keyboardWillShow(336); // The web view hasn't shrunk yet.
    vi.stubGlobal("screen", { width: 400, height: 800, orientation: { type: "portrait-primary", angle: 0 } });
    act(() => { window.dispatchEvent(Object.assign(new Event("instafyKeyboardRotation"), { width: 800, height: 192 })); });
    expect(state.rotationStartPx).toBeUndefined();
  });

  it.each(["hide", "resize", "resize before hint"])("uses the incoming landscape size before keyboard show (%s first)", async order => {
    container.className = "studio-context-layout chat-composer-form";
    await openIosKeyboard();
    vi.stubGlobal("screen", { width: 400, height: 800, orientation: { type: "portrait-primary", angle: 0 } });
    const widen = async () => {
      vi.stubGlobal("innerWidth", 800);
      viewport.width = 800;
      await resize(400, 400);
    };
    const turn = { animationName: "studio-keyboard-turn", startTime: null };
    if (order === "resize before hint") {
      await widen();
      await widen(); // A second frame can arrive before the native hint.
      expect(state.keyboardOpen).toBe(true);
      container.dataset.rotating = "keyboard";
      Object.assign(container, { getAnimations: () => [turn] });
    }
    act(() => {
      window.dispatchEvent(Object.assign(new Event("instafyKeyboardRotation"), { width: 800, height: 192, keyboardOnLeft: true }));
    });
    expect(container.hasAttribute("data-keyboard-left")).toBe(true);
    if (order === "resize") {
      expect(state).toMatchObject({ rotating: true, rotationStartPx: 464, viewportHeightPx: 192 });
      await widen();
    }
    act(() => { window.dispatchEvent(new Event("keyboardDidHide")); });
    expect(state).toMatchObject({ rotating: true, rotationStartPx: 464, viewportHeightPx: 192 });
    if (order === "resize before hint") expect(turn.startTime).not.toBeNull();
    await keyboardWillHide();
    await widen();
    expect(state).toMatchObject({ viewportHeightPx: 192, rotationStartPx: 464, keyboardOpen: true });
    vi.stubGlobal("screen", { orientation: { type: "landscape-primary", angle: 90 } });
    await keyboardWillShow(208);
    window.dispatchEvent(new Event("keyboardDidShow"));
    await resize(192, 192);
    expect(state.viewportHeightPx).toBe(192);
    expect(state.rotationStartPx).toBeUndefined();
  });

  it.each([true, false])("clears the landscape keyboard before a delayed resize (announced %s)", async announced => {
    capacitor.platform = "ios";
    await render(); await focus();
    if (announced) await keyboardWillShow(336);
    await resize(464, 464);
    act(() => {
      window.dispatchEvent(new Event("keyboardDidHide"));
      // WebKit can paint landscape before React gets another turn.
      expect(state).toEqual({ viewportHeightPx: 200, keyboardOpen: true });
    });
    await keyboardWillHide();
    vi.stubGlobal("innerWidth", 800);
    viewport.width = 800;
    vi.stubGlobal("screen", { orientation: { type: "landscape-primary", angle: 90 } });
    // The show events can beat the resize. Do not expose the full height.
    await keyboardWillShow(200);
    window.dispatchEvent(new Event("keyboardDidShow"));
    await resize(400, 400);
    expect(state).toMatchObject({ viewportHeightPx: 200, keyboardOpen: true });
  });

  it.each(["none", "before show", "after show", "already shrunk"])("keeps the dock hidden until the landscape web view shrinks or turns back (stall: %s)", async stall => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    container.className = "chat-composer-form";
    const waitForResize = async () => {
      act(() => { vi.advanceTimersByTime(NATIVE_KEYBOARD_LEAD_MS); });
      await flush();
      expect(state).toMatchObject({ keyboardOpen: true, viewportHeightPx: 192 });
    };
    await openIosKeyboard();
    vi.stubGlobal("screen", { width: 400, height: 800, orientation: { type: "portrait-primary", angle: 0 } });
    act(() => {
      window.dispatchEvent(Object.assign(new Event("instafyKeyboardRotation"), { width: 800, height: 192 }));
      window.dispatchEvent(new Event("keyboardDidHide"));
    });
    await keyboardWillHide();
    vi.stubGlobal("innerWidth", 800);
    viewport.width = 800;
    vi.stubGlobal("screen", { width: 800, height: 400, orientation: { type: "landscape-primary", angle: 90 } });
    if (stall === "before show") await resize(13, 13);
    const wide = stall === "already shrunk" ? 192 : 400;
    await resize(wide, wide);
    if (stall === "before show") await waitForResize();
    await keyboardWillShow(208);
    act(() => { window.dispatchEvent(new Event("keyboardDidShow")); });
    if (stall === "after show" || stall === "already shrunk") await waitForResize();
    expect(state.viewportHeightPx).toBe(192);
    // UIKit reverses direction before the delayed 192 px resize.
    act(() => { window.dispatchEvent(new Event("keyboardDidHide")); });
    await keyboardWillHide();
    expect(state).toMatchObject({ keyboardOpen: true, viewportHeightPx: 192 });
    vi.stubGlobal("innerWidth", 400);
    viewport.width = 400;
    await resize(800, 800);
    expect(state).toMatchObject({ keyboardOpen: true, viewportHeightPx: 464, rotationStartPx: 192 });
  });

  it.each([[646, false], [800, false], [646, true], [800, true]] as const)("keeps the composer in view on return (%i px, width first %s)", async (height, widthFirst) => {
    await openIosKeyboard();
    const turn = async (width: number, height: number) => {
      // Capacitor forwards did-hide before the queued will-hide on rotation.
      window.dispatchEvent(new Event("keyboardDidHide"));
      await keyboardWillHide();
      vi.stubGlobal("innerWidth", width);
      viewport.width = width;
      await resize(height, height);
      expect(state.rotating).toBe(width === 800 ? true : undefined);
      expect(state.keyboardOpen).toBe(true);
    };
    if (widthFirst) {
      // WebKit can already be in landscape when iOS sends did-hide.
      vi.stubGlobal("innerWidth", 800);
      viewport.width = 800;
      await resize(13, 13);
      window.dispatchEvent(new Event("keyboardDidHide"));
      await keyboardWillHide();
    } else {
      await turn(800, 13);
      expect(state.viewportHeightPx).toBe(200);
    }
    vi.stubGlobal("screen", { width: 800, height: 400, orientation: { type: "landscape-primary", angle: 90 } });
    await resize(400, 400);
    await keyboardWillShow(200);
    window.dispatchEvent(new Event("keyboardDidShow"));
    expect(state).toMatchObject({ viewportHeightPx: 200, keyboardOpen: true });
    await resize(200, 200);

    // The portrait announcement can arrive while WebKit is between sizes.
    if (widthFirst) {
      // WebKit can narrow before did-hide, still reporting landscape and its keyboard.
      vi.stubGlobal("innerWidth", 400);
      viewport.width = 400;
      vi.stubGlobal("innerHeight", 600);
      viewport.height = 600;
      if (height === 800) await resize(600, 600, 400); // WebKit pans by the 400px height change.
    }
    await turn(400, height);
    expect(state.viewportHeightPx).toBe(464);
    expect(state.rotationStartPx).toBe(200);
    vi.stubGlobal("screen", { orientation: { type: "portrait-primary", angle: 0 } });
    await keyboardWillShow(336);
    expect(state.viewportHeightPx).toBe(464);
    window.dispatchEvent(new Event("keyboardDidShow"));
    await resize(464, 464);
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });

    // WebKit can revert to the old width just for the keyboard announcement.
    await turn(800, 400);
    vi.stubGlobal("screen", { orientation: { type: "landscape-primary", angle: 90 } });
    vi.stubGlobal("innerWidth", 400);
    await keyboardWillShow(200);
    window.dispatchEvent(new Event("keyboardDidShow"));
    vi.stubGlobal("innerWidth", 800);
    await resize(400, 400);
    expect(state).toMatchObject({ viewportHeightPx: 200, keyboardOpen: true });
  });

  it.each(["timeout", "hardware keyboard", "resize without hint"])("drops the rotation estimate on %s", async reason => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    container.className = "chat-composer-form";
    await openIosKeyboard();
    if (reason === "resize without hint") {
      vi.stubGlobal("screen", { width: 400, height: 800, orientation: { type: "portrait-primary", angle: 0 } });
      vi.stubGlobal("innerWidth", 800);
      viewport.width = 800;
      await resize(400, 400);
    }
    if (reason === "hardware keyboard") {
      window.dispatchEvent(Object.assign(new Event("instafyKeyboardRotation"), { width: 800, height: 200 }));
    }
    window.dispatchEvent(new Event("keyboardDidHide"));
    await keyboardWillHide();
    vi.stubGlobal("innerWidth", 800);
    viewport.width = 800;
    await resize(400, 400);
    expect(state.viewportHeightPx).toBe(200);
    if (reason !== "hardware keyboard") {
      vi.advanceTimersByTime(NATIVE_KEYBOARD_LEAD_MS); await flush();
    } else {
      await keyboardWillShow(0);
    }
    expect(state).toEqual({ viewportHeightPx: 400, keyboardOpen: false });
  });

  it("restores Studio synchronously on hide, before the web view grows", async () => {
    await openIosKeyboard();
    container.querySelector("input")!.blur(); await flush();
    expect(state.keyboardOpen).toBe(true);
    await keyboardWillHide();
    expect(frames.size).toBe(0);
    expect(window.innerHeight).toBe(464);
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
    await resize(800, 800, 336); // WebKit can pan for one frame as the web view grows.
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
  });

  it("leads another iOS keyboard when WebKit restores both dimensions but leaves its old scale", async () => {
    await openIosKeyboard();
    await keyboardWillHide();
    viewport.scale = 800 / 464;
    await resize(800, 800);
    expect(state.keyboardOpen).toBe(false);
    await keyboardWillShow(336);
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
  });

  it("still respects a narrowed, zoomed viewport during an iOS keyboard announcement", async () => {
    capacitor.platform = "ios";
    await render(); await focus();
    viewport.scale = 2; viewport.width = 200;
    await resize(400, 800);
    await keyboardWillShow(336);
    expect(state).toEqual({ viewportHeightPx: 400, keyboardOpen: false });
  });

  it.each(["before", "after"])("handles WebKit panning %s hide while the editor keeps focus", async order => {
    await openIosKeyboard();
    if (order === "before") await resize(800, 800, 336);
    await keyboardWillHide();
    if (order === "after") await resize(800, 800, 336);
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
    await resize(800, 800);
    await keyboardWillShow(336);
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
  });

  it("uses the actual pre-keyboard height after a same-width window resize", async () => {
    capacitor.platform = "ios";
    await render(); await focus();
    await resize(700, 700);
    await keyboardWillShow(336); await resize(364, 364);
    await keyboardWillHide();
    expect(state).toEqual({ viewportHeightPx: 700, keyboardOpen: false });
    await resize(700, 700);
    expect(state).toEqual({ viewportHeightPx: 700, keyboardOpen: false });
  });

  it("retains the original height when the keyboard reopens during dismissal", async () => {
    await openIosKeyboard();
    await keyboardWillHide(); await keyboardWillShow(336);
    window.dispatchEvent(new Event("keyboardDidHide")); // The first dismissal finishes late.
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
    await keyboardWillHide();
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
  });

  it("stops predicting a close when the window resizes independently", async () => {
    await openIosKeyboard();
    await keyboardWillHide(); await resize(400, 400);
    expect(state.viewportHeightPx).toBe(400);
  });

  it("closes immediately before the web view has even shrunk", async () => {
    capacitor.platform = "ios";
    await render(); await focus(); await keyboardWillShow(336);
    expect(state.viewportHeightPx).toBe(464);
    await keyboardWillHide();
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
  });

  it("follows measured geometry when it missed the opening event", async () => {
    capacitor.platform = "ios";
    await render(); await focus(); await resize(464, 464);
    await keyboardWillShow(336); // A later suggestion-bar event arrives after resizing.
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
    container.querySelector("input")!.blur(); await flush();
    await keyboardWillHide();
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
    await resize(800, 800);
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
  });

  it("remembers a long-open keyboard but expires an unconfirmed close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await openIosKeyboard();
    vi.advanceTimersByTime(NATIVE_KEYBOARD_LEAD_MS); await flush();
    await keyboardWillHide();
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
    vi.advanceTimersByTime(NATIVE_KEYBOARD_LEAD_MS); await flush();
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
  });

  it("hands back to measured geometry when the web view never resizes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    capacitor.platform = "ios";
    await render(); await focus();
    await keyboardWillShow(336);
    expect(state.viewportHeightPx).toBe(464);
    await act(async () => { vi.advanceTimersByTime(NATIVE_KEYBOARD_LEAD_MS); });
    await flush();
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
  });

  it("ignores keyboard announcements outside the iPhone app and empty ones inside it", async () => {
    await render(); await focus();
    await keyboardWillShow(336); // web and Android resize with the keyboard on their own
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
    await resize(464, 464); await keyboardWillHide();
    expect(state).toEqual({ viewportHeightPx: 464, keyboardOpen: true });
    await resize(800, 800);
    capacitor.platform = "ios";
    await render(false); await render(); await focus();
    await keyboardWillShow(0); // a hardware keyboard's bar, which the plugin reports as 0
    expect(state).toEqual({ viewportHeightPx: 800, keyboardOpen: false });
  });
});
