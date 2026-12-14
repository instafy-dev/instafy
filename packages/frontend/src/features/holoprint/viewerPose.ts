import { TARGET_MM, type Target } from "./trackingTarget";

export type Sample = Target & { frameWidth: number; frameHeight: number };
export type Eye = { x: number; y: number; z: number };
export const centered = (z: number): Eye => ({ x: 0, y: 0, z });

// Raw camera x increases to the viewer's left. Convert each observation
// separately before subtracting the neutral pose. Otherwise moving directly
// forward would cause drift when the camera is above the display center.
function offset(sample: Sample) {
  const scale = TARGET_MM / sample.width;
  return {
    x: (sample.frameWidth / 2 - sample.x) * scale,
    y: (sample.frameHeight / 2 - sample.y) * scale,
  };
}

/** Assumes a fixed, level camera with a centered principal point, and a
 * front-facing marker parallel to the screen. Distance is a visual estimate. */
export function viewerPose(reference: Sample, current: Sample, distance: number): Eye | null {
  if (current.frameWidth !== reference.frameWidth || current.frameHeight !== reference.frameHeight ||
      !(current.width > 0) || !(reference.width > 0)) return null;
  const start = offset(reference);
  const next = offset(current);
  const z = distance * reference.width / current.width;
  const x = next.x - start.x;
  const y = next.y - start.y;
  if (!(z >= 300 && z <= 1400 && Math.abs(x) <= 0.6 * z && Math.abs(y) <= 0.4 * z)) return null;
  return { x, y, z };
}

export function manualPose(x: number, y: number, z: number): Eye {
  return {
    x: Math.max(-z * 0.6, Math.min(z * 0.6, x)),
    y: Math.max(-z * 0.4, Math.min(z * 0.4, y)),
    z,
  };
}
