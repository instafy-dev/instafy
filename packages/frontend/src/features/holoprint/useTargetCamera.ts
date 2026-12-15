import { useCameraFrames } from "../../camera/useCameraFrames";
import { detectTarget } from "./trackingTarget";

const tracking = {
  lens: "user",
  maxWidth: 640,
  maxHeight: 480,
  intervalMs: 50,
  unavailable: "Couldn’t open the front camera. Check camera access and try again.",
  interrupted: "The camera stopped. Restart tracking and calibrate again.",
  resized: "The camera view changed. Restart tracking and calibrate again.",
  analyze(image: ImageData) {
    const target = detectTarget(image);
    return target && { ...target, frameWidth: image.width, frameHeight: image.height };
  },
} as const;

export function useTargetCamera() {
  const { frame, ...camera } = useCameraFrames(tracking);
  return { ...camera, target: frame };
}
