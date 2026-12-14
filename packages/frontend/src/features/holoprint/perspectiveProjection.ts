import { Box3, Matrix4, Mesh, Vector3, type Group, type PerspectiveCamera } from "three";

export type Eye = { x: number; y: number; z: number };
export type Dimensions = { width: number; height: number; depth: number };
export type Orientation = "upright" | "on-back";

// The printer uses Z-up. The display uses Y-up, with +Z toward the viewer.
// A model lying on its back maps (x, y, z) to (x, z, -y).
export function dimensions(spanMetres: Vector3, orientation: Orientation, scalePermille: number): Dimensions {
  const { x, y, z } = spanMetres;
  return {
    width: x * scalePermille,
    height: (orientation === "upright" ? y : z) * scalePermille,
    depth: (orientation === "upright" ? z : y) * scalePermille,
  };
}

// A single fixed fit for the entire tracking range. A point p projects to
// (p.x - eye.x * p.z / eye.z) / (1 - p.z / eye.z) on the display plane.
// Bound both signs of the lateral shift at the closest supported distance.
const closest = 300;
export function fitScale(span: Vector3, width: number, height: number) {
  const { x, y, z } = span;
  const fit = (size: number, limit: number, slope: number) =>
    limit / (size + z * (slope + limit / (2 * closest)));
  return Math.min(fit(x, width * 0.9, 0.6), fit(y, height * 0.9, 0.4));
}

// Keep the centre on the display plane for normal objects. Move only
// excessively deep models back, so no geometry passes through the eye.
export function depthOffset(depth: number) {
  return Math.min(0, (closest - depth) / 2);
}

// The display is a window at Z=0, measured in mm. Keep the camera parallel
// to the screen. A lookAt() rotation would move the window with the viewer.
export function projectScreen(camera: PerspectiveCamera, eye: Eye, width: number, height: number, depth: number) {
  const { x, y, z } = eye;
  if (![x, y, z, width, height, depth].every(Number.isFinite) || z <= 1 || width <= 0 || height <= 0 || depth < 0) {
    throw new Error("Invalid display or eye coordinates.");
  }
  camera.position.set(x, y, z);
  camera.quaternion.identity();
  camera.updateMatrixWorld();
  camera.near = 1;
  camera.far = z + depth + 100;
  const k = camera.near / z;
  camera.projectionMatrix.makePerspective(
    (-width / 2 - x) * k, (width / 2 - x) * k,
    (height / 2 - y) * k, (-height / 2 - y) * k, camera.near, camera.far,
  );
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}

const visible = new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1));

// Fast path for fully visible bounds. When only a corner of that box lies
// outside, check drawn vertices to avoid false warnings on round shapes.
// For large scans, warn conservatively rather than reprojecting the entire
// mesh in JavaScript on every frame of tracking.
export function clipped(camera: PerspectiveCamera, model: Group, bounds: Box3) {
  const projection = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  if (visible.containsBox(bounds.clone().applyMatrix4(projection))) return false;
  const matrix = new Matrix4();
  const point = new Vector3();
  let outside = false;
  let remaining = 32_768;
  model.traverseVisible(mesh => {
    if (outside || !(mesh instanceof Mesh)) return;
    matrix.multiplyMatrices(projection, mesh.matrixWorld);
    const { index, attributes: { position } } = mesh.geometry;
    const count = index?.count ?? position.count;
    remaining -= count;
    if (remaining < 0) {
      outside = true;
      return;
    }
    for (let i = 0; i < count; i++) {
      point.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix);
      if (!visible.containsPoint(point)) {
        outside = true;
        break;
      }
    }
  });
  return outside;
}
