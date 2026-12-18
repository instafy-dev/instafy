import { useLayoutEffect, useState } from "react";
import type { ModelCameraView } from "./modelScene";

type Camera = {
  captureCamera(): ModelCameraView | null;
  setCamera(view: ModelCameraView | null): void;
};

// Keep input off React's render path. Each comparison owns a link, so a
// gesture in one dialog cannot move a live editor or another comparison.
export class ModelCameraLink {
  private readonly cameras = new Set<Camera>();
  private active?: Camera;
  private enabled = false;

  attach(camera: Camera) {
    if (this.enabled && this.active) camera.setCamera(this.active.captureCamera());
    this.cameras.add(camera);
    this.active ??= camera;
    return () => {
      this.cameras.delete(camera);
      if (this.active === camera) this.active = this.cameras.values().next().value;
    };
  }

  changed(source: Camera) {
    // Relinking adopts the last pane the user manipulated.
    this.active = source;
    if (!this.enabled || this.cameras.size < 2) return;
    const view = source.captureCamera();
    for (const camera of this.cameras) {
      if (camera !== source) camera.setCamera(view);
    }
  }

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    if (enabled && this.active) this.changed(this.active);
  }
}

export function useModelCameraLink(enabled: boolean) {
  const [link] = useState(() => new ModelCameraLink());
  useLayoutEffect(() => link.setEnabled(enabled), [link, enabled]);
  return link;
}
