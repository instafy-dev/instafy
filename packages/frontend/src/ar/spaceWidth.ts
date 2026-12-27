// Use tenths of a millimetre throughout the calculation. A comma or a
// period can be the decimal key. Never guess at a thousands separator.
function tenths(text: string) {
  const match = /^(\d{1,6})(?:[.,](\d))?$/.exec(text.trim());
  return match ? Number(match[1]) * 10 + Number(match[2] ?? 0) : null;
}

export function spaceWidth(width: string, clearance: string) {
  const gap = tenths(width);
  const side = tenths(clearance);
  if (gap === null || gap <= 0 || side === null) return null;
  const outer = gap - 2 * side;
  if (outer <= 0) return null;
  return { gap: gap / 10, side: side / 10, outer: outer / 10 };
}

export function widthNote(size: NonNullable<ReturnType<typeof spaceWidth>>, approximate: boolean) {
  const source = approximate ? "Estimated opening width" : "Opening width";
  return `${source} ${size.gap} mm. Allow ${size.side} mm on each side for a finished outer width of ${size.outer} mm.`;
}
