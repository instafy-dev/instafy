type Bounds = Pick<DOMRect, "top" | "left" | "bottom" | "right" | "width" | "height">;

/** Work in coordinates with the button above the panel, then reflect the path
 * onto the actual edge chosen by React Aria. Nothing covers the button label. */
export function popoverJoin(panel: Bounds, button: Bounds, placement: string, field: boolean) {
  const horizontal = placement === "left" || placement === "right";
  const span = horizontal ? panel.height : panel.width;
  const depth = horizontal ? panel.width : panel.height;
  const start = horizontal ? button.top - panel.top : button.left - panel.left;
  const end = horizontal ? button.bottom - panel.bottom : button.right - panel.right;
  const gap = placement === "top" ? button.top - panel.bottom
    : placement === "bottom" ? panel.top - button.bottom
    : placement === "left" ? button.left - panel.right
    : placement === "right" ? panel.left - button.right : NaN;

  // Allow for subpixel rounding. Don't span a displaced, clipped or oversized
  // anchor, or join a field whose list is wider than the field.
  if (!(gap >= -1 && gap <= 3) || depth < 32 || span < 32 ||
      start < -1 || end > 1 || span + end - start < 24 ||
      (field && (horizontal || start > 1 || end < -1))) return null;

  const left = start <= 1 ? 0 : start;
  const right = end >= -1 ? span : span + end;
  const a = Math.min(13, left / 2);
  const b = Math.min(13, (span - right) / 2);
  const edge = -13;
  // The open path fills across the small positioning gap without stroking
  // a seam. Each shoulder independently disappears on a flush edge.
  const path = [
    `M ${left} ${edge}`,
    a && `V ${-a} C ${left} ${-a / 4} ${left - a / 4} 0 ${left - a} 0 H ${a} Q 0 0 0 ${a}`,
    `V ${depth - 16} q 0 16 16 16 H ${span - 16} q 16 0 16 -16`,
    b && `V ${b} Q ${span} 0 ${span - b} 0 H ${right + b} C ${right + b / 4} 0 ${right} ${-b / 4} ${right} ${-b}`,
    `V ${edge}`,
  ].filter(Boolean).join(" ");
  const transform = placement === "top" ? `translate(0 ${depth}) scale(1 -1)`
    : placement === "left" ? `matrix(0 1 -1 0 ${depth} 0)`
    : placement === "right" ? "matrix(0 1 1 0 0 0)" : "";
  // Clip after drop-shadow so the panel cannot cast a dark seam across
  // the real button. Both rectangles are in the portal's coordinate space.
  const clip = `path(evenodd, "M -40 -40 H ${panel.width + 40} V ${panel.height + 40} H -40 Z ` +
    `M ${button.left - panel.left} ${button.top - panel.top} h ${button.width} v ${button.height} h ${-button.width} Z")`;
  return { path, transform, clip };
}

/** Only the decoration follows the portal. Keep positioning, dismissal and
 * the original trigger's hit target and focus management with React Aria. */
export function connectPopover(panel: HTMLElement, button: Element, path: SVGPathElement, field: boolean) {
  const clear = () => {
    panel.removeAttribute("data-studio-popover-joined");
    button.removeAttribute("data-studio-popover-anchor");
  };
  const update = () => {
    const side = panel.dataset.placement ?? "";
    const join = popoverJoin(panel.getBoundingClientRect(), button.getBoundingClientRect(), side, field);
    if (!join) return clear();
    path.setAttribute("d", join.path);
    path.setAttribute("transform", join.transform);
    if (path.ownerSVGElement) path.ownerSVGElement.style.clipPath = join.clip;
    panel.dataset.studioPopoverJoined = side;
    button.setAttribute("data-studio-popover-anchor", side);
  };
  update();
  const positions = new MutationObserver(update);
  positions.observe(panel, { attributes: true, attributeFilter: ["style", "data-placement"] });
  const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
  sizes?.observe(panel);
  sizes?.observe(button);
  return () => {
    positions.disconnect();
    sizes?.disconnect();
    clear();
  };
}
