import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DEFAULT_SLOT,
  Dialog,
  Popover,
  PopoverContext,
  composeRenderProps,
  type PopoverProps,
} from "react-aria-components";
import {
  DARK_FLOATING_BG_CLASS,
  DARK_FLOATING_SHADOW_CLASS,
  DARK_FLOATING_SOLID_BG_CLASS,
} from "../../theme/darkSurfaces";
import { connectPopover } from "./popoverJoin";
import "./StudioPopover.css";

const POPOVER_BASE =
  [
    "relative flex min-h-0 flex-col overflow-hidden rounded-2xl text-slate-700",
    "shadow-[0_18px_42px_-26px_rgba(0,0,0,0.18)] outline-none",
    "dark:text-slate-100",
    DARK_FLOATING_BG_CLASS,
    DARK_FLOATING_SHADOW_CLASS,
  ].join(" ");

type TriggerRefLike = { current: Element | null };

export type StudioPopoverProps = PopoverProps & {
  /** Shared geometry for anchored actions or a trigger-width field picker. */
  layout?: "menu" | "form";
  /** Join navigation pickers to the trigger. Form pickers join only at matching widths. */
  joinTrigger?: boolean;
  /** Disconnected floating content, such as message bubbles, owns its surfaces. */
  surface?: "default" | "none";
};

const POPOVER_LAYOUT_CLASSES = {
  menu: "min-w-[min(12rem,var(--studio-popover-max-width))]",
  form: "min-w-[min(var(--trigger-width),var(--studio-popover-max-width))]",
};

// Tighten just the edge facing the trigger, including when React Aria flips placement.
const ANCHORED_SURFACE =
  "data-[placement=top]:rounded-b-lg data-[placement=bottom]:rounded-t-lg data-[placement=left]:rounded-r-lg data-[placement=right]:rounded-l-lg";

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null;
}

function isTriggerRefLike(value: unknown): value is TriggerRefLike {
  return isRecord(value) && "current" in value;
}

export function StudioPopover({
  children,
  className,
  style,
  layout,
  joinTrigger = layout === "form",
  surface = "default",
  offset,
  containerPadding,
  isNonModal = false,
  shouldCloseOnInteractOutside,
  triggerRef,
  ...props
}: StudioPopoverProps) {
  const [popoverNode, setPopoverNode] = useState<HTMLElement | null>(null);
  const contextValue = useContext(PopoverContext);
  const resolvedContainerPadding = containerPadding ?? (layout ? 8 : undefined);
  const joinPath = useRef<SVGPathElement>(null);
  const canJoin = joinTrigger && layout && surface === "default" && offset === undefined;

  useLayoutEffect(() => {
    if (!layout || !popoverNode) return;
    const doc = popoverNode.ownerDocument;
    const view = doc.defaultView;
    if (!view) return;
    let layoutWidth = doc.documentElement.clientWidth;
    let frame = 0;
    const keepInsideLayoutViewport = () => {
      const box = popoverNode.getBoundingClientRect();
      const padding = resolvedContainerPadding ?? 0;
      const left = Math.min(Math.max(box.left, padding), Math.max(padding, layoutWidth - padding - box.width));
      const delta = left - box.left;
      if (Math.abs(delta) < 0.5) return;
      // React Aria freezes positioning while visualViewport.scale changes.
      // After rotation, a stale offscreen popover can itself zoom the mobile
      // viewport out, preventing Aria from correcting its position. Clamp to
      // the layout viewport, without remounting or losing keyboard focus.
      const positionedLeft = Number.parseFloat(popoverNode.style.left);
      if (Number.isFinite(positionedLeft)) popoverNode.style.left = `${positionedLeft + delta}px`;
    };
    const onResize = () => {
      const width = doc.documentElement.clientWidth;
      // Pinch zoom and the on-screen keyboard change the visual viewport only;
      // let React Aria retain its normal behavior for those interactions.
      if (!width || width === layoutWidth) return;
      layoutWidth = width;
      keepInsideLayoutViewport();
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(keepInsideLayoutViewport);
    };
    view.addEventListener("resize", onResize);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
    observer?.observe(doc.documentElement);
    return () => {
      view.removeEventListener("resize", onResize);
      observer?.disconnect();
      view.cancelAnimationFrame(frame);
    };
  }, [layout, popoverNode, resolvedContainerPadding]);

  const resolvedTriggerRef = useMemo(() => {
    const context = (() => {
      if (!isRecord(contextValue) || !("slots" in contextValue)) {
        return contextValue;
      }
      const slots = (contextValue as { slots?: unknown }).slots;
      if (!isRecord(slots)) {
        return contextValue;
      }
      const slotValue = slots[DEFAULT_SLOT];
      return slotValue ?? contextValue;
    })();

    const contextTriggerRef = isRecord(context) && "triggerRef" in context ? context.triggerRef : null;
    return triggerRef ?? (isTriggerRefLike(contextTriggerRef) ? contextTriggerRef : null);
  }, [contextValue, triggerRef]);

  useLayoutEffect(() => {
    const button = resolvedTriggerRef?.current;
    if (!canJoin || !popoverNode || !button || !joinPath.current) return;
    return connectPopover(popoverNode, button, joinPath.current, layout === "form");
  }, [canJoin, layout, popoverNode, resolvedTriggerRef]);

  const resolvedCloseOnInteractOutside = useMemo(() => {
    return (element: Element) => {
      if (resolvedTriggerRef?.current?.contains(element)) {
        return false;
      }
      if (shouldCloseOnInteractOutside) {
        return shouldCloseOnInteractOutside(element);
      }
      return true;
    };
  }, [resolvedTriggerRef, shouldCloseOnInteractOutside]);

  return (
    <Popover
      {...props}
      data-studio-popover=""
      data-studio-popover-layout={layout}
      ref={setPopoverNode}
      offset={offset ?? (layout ? 2 : undefined)}
      containerPadding={resolvedContainerPadding}
      isNonModal={isNonModal}
      triggerRef={triggerRef}
      shouldCloseOnInteractOutside={resolvedCloseOnInteractOutside}
      style={layout ? composeRenderProps(style, (value) => ({
        "--studio-popover-max-width": `calc(100vw - ${(resolvedContainerPadding ?? 0) * 2}px)`,
        ...value,
      })) : style}
      className={composeRenderProps(className, (value) =>
        [
          surface === "none" ? "relative flex min-h-0 flex-col outline-none" : POPOVER_BASE,
          layout && `p-2 max-w-[var(--studio-popover-max-width)] ${POPOVER_LAYOUT_CLASSES[layout]}`,
          layout && surface === "default" && ANCHORED_SURFACE,
          value,
        ].filter(Boolean).join(" ")
      )}
      children={composeRenderProps(children, (resolvedChildren) => (
        <>
          {surface === "default" ? <div
            aria-hidden="true"
            data-studio-popover-surface=""
            className={[
              "pointer-events-none absolute inset-0 rounded-[inherit] border border-slate-200/70 bg-white/[0.98] shadow-[inherit]",
              `${DARK_FLOATING_SOLID_BG_CLASS} dark:border-transparent`,
            ].join(" ")}
          /> : null}
          {canJoin ? <svg aria-hidden="true" data-studio-popover-join="" focusable="false">
            <path ref={joinPath} />
          </svg> : null}
          {/* Flex shrinking accounts for the popover's own padding when React
              Aria limits its height. Keep decoration outside the scroll area;
              the small gutter preserves focus rings without moving content. */}
          <div
            data-studio-popover-content=""
            className="relative z-10 -m-1 min-h-0 overflow-y-auto overscroll-contain p-1 dark:[color-scheme:dark]"
          >
            {resolvedChildren}
          </div>
        </>
      ))}
    >
    </Popover>
  );
}

export function StudioDialogPopover({
  children,
  ...props
}: StudioPopoverProps & { children: ReactNode }) {
  return (
    <StudioPopover {...props}>
      <Dialog className="outline-none">{children}</Dialog>
    </StudioPopover>
  );
}
