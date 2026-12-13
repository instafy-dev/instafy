import { Capacitor } from "@capacitor/core";
import { useEffect, useRef } from "react";

export interface ShakeDetectorState {
  lastMagnitude: number | null;
  armed: boolean;
  firstPeakAt: number | null;
  lastPeakAt: number | null;
  peakCount: number;
  lastTriggeredAt: number;
}

export interface ShakeSample {
  magnitude: number;
  timestamp: number;
  includesGravity?: boolean;
}

export interface ShakeDetectorSnapshot extends ShakeDetectorState {
  lastSampleAt: number | null;
  lastSource: string | null;
}

export const NATIVE_SHAKE_REPORT_EVENT = "instafy:native-shake";

// DeviceMotion reports m/s². Count separate excursions from near rest, never
// both sides of one impact. A lower rearm threshold rejects noisy plateaus.
const WITH_GRAVITY = { peak: 22, rearm: 13 };
const LINEAR = { peak: 14, rearm: 6 };
const MIN_PEAK_INTERVAL_MS = 100;
const SHAKE_WINDOW_MS = 800;
const SHAKE_REQUIRED_PEAKS = 3;
const SHAKE_COOLDOWN_MS = 8_000;

export const INITIAL_SHAKE_DETECTOR_STATE: ShakeDetectorState = {
  lastMagnitude: null,
  armed: false,
  firstPeakAt: null,
  lastPeakAt: null,
  peakCount: 0,
  lastTriggeredAt: Number.NEGATIVE_INFINITY,
};

function resetGesture(lastTriggeredAt: number): ShakeDetectorState {
  return { ...INITIAL_SHAKE_DETECTOR_STATE, lastTriggeredAt };
}

export function advanceShakeDetector(
  state: ShakeDetectorState,
  { magnitude, timestamp, includesGravity = true }: ShakeSample,
): { nextState: ShakeDetectorState; triggered: boolean } {
  if (!Number.isFinite(magnitude) || magnitude < 0 || !Number.isFinite(timestamp)) {
    return { nextState: resetGesture(state.lastTriggeredAt), triggered: false };
  }

  const { peak, rearm } = includesGravity ? WITH_GRAVITY : LINEAR;
  const expired = state.firstPeakAt != null && timestamp - state.firstPeakAt > SHAKE_WINDOW_MS;
  const next = {
    ...state,
    lastMagnitude: magnitude,
    armed: magnitude <= rearm || (state.armed && magnitude < peak),
    firstPeakAt: expired ? null : state.firstPeakAt,
    peakCount: expired ? 0 : state.peakCount,
  };
  if (
    !state.armed || magnitude < peak ||
    timestamp - state.lastTriggeredAt < SHAKE_COOLDOWN_MS ||
    (state.lastPeakAt != null && timestamp - state.lastPeakAt < MIN_PEAK_INTERVAL_MS)
  ) {
    return { nextState: next, triggered: false };
  }

  if (next.peakCount + 1 >= SHAKE_REQUIRED_PEAKS) {
    return {
      nextState: { ...resetGesture(timestamp), lastMagnitude: magnitude },
      triggered: true,
    };
  }
  return {
    nextState: {
      ...next,
      firstPeakAt: next.firstPeakAt ?? timestamp,
      lastPeakAt: timestamp,
      peakCount: next.peakCount + 1,
    },
    triggered: false,
  };
}

function motionMagnitude(source: DeviceMotionEventAcceleration | null) {
  if (source?.x == null || source.y == null || source.z == null) return null;
  return Math.hypot(source.x, source.y, source.z);
}

export function useShakeToReport({
  enabled,
  onShake,
  onShakeDetected,
  onDetectorStateChange,
}: {
  enabled: boolean;
  onShake: () => Promise<void> | void;
  onShakeDetected?: (source: string | null) => void;
  onDetectorStateChange?: (snapshot: ShakeDetectorSnapshot) => void;
}) {
  const onShakeRef = useRef(onShake);
  const onShakeDetectedRef = useRef(onShakeDetected);
  const onDetectorStateChangeRef = useRef(onDetectorStateChange);
  const runningRef = useRef(false);
  const detectorRef = useRef<ShakeDetectorState>(INITIAL_SHAKE_DETECTOR_STATE);

  useEffect(() => {
    onShakeRef.current = onShake;
  }, [onShake]);

  useEffect(() => {
    onShakeDetectedRef.current = onShakeDetected;
  }, [onShakeDetected]);

  useEffect(() => {
    onDetectorStateChangeRef.current = onDetectorStateChange;
  }, [onDetectorStateChange]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const clearGesture = () => {
      // Opening the dialog suspends listeners. Closing it must not cancel the cooldown.
      detectorRef.current = resetGesture(detectorRef.current.lastTriggeredAt);
    };

    const triggerShake = (source: string) => {
      if (runningRef.current) return;
      runningRef.current = true;
      onShakeDetectedRef.current?.(source);
      void Promise.resolve(onShakeRef.current()).finally(() => {
        runningRef.current = false;
      });
    };

    const handleNativeShake = (event: Event) => {
      if (document.hidden) return;
      // Capacitor puts the source on the event. The iOS bridge also sends
      // CustomEvent.detail. Older shells report single bumps as "accelerometer".
      const source = event instanceof CustomEvent
        ? event.detail?.source
        : (event as Event & { source?: unknown }).source;
      if (source !== "uikit" && source !== "simulated") return;
      const now = Date.now();
      if (source === "uikit") {
        if (now - detectorRef.current.lastTriggeredAt < SHAKE_COOLDOWN_MS) return;
        detectorRef.current = resetGesture(now);
      }
      onDetectorStateChangeRef.current?.({
        ...detectorRef.current,
        lastSampleAt: now,
        lastSource: source,
      });
      triggerShake(source);
    };

    const handleMotion = (event: DeviceMotionEvent) => {
      if (document.hidden) return;
      const total = motionMagnitude(event.accelerationIncludingGravity);
      const magnitude = total ?? motionMagnitude(event.acceleration);
      if (magnitude == null) {
        clearGesture();
        return;
      }
      const timestamp = Date.now();
      const { nextState, triggered } = advanceShakeDetector(detectorRef.current, {
        magnitude,
        timestamp,
        includesGravity: total != null,
      });
      detectorRef.current = nextState;
      onDetectorStateChangeRef.current?.({
        ...nextState,
        lastSampleAt: timestamp,
        lastSource: "motion",
      });
      if (triggered) triggerShake("motion");
    };

    if (Capacitor.isNativePlatform()) {
      window.addEventListener(NATIVE_SHAKE_REPORT_EVENT, handleNativeShake);
    }
    window.addEventListener("devicemotion", handleMotion);
    document.addEventListener("visibilitychange", clearGesture);
    return () => {
      clearGesture();
      document.removeEventListener("visibilitychange", clearGesture);
      window.removeEventListener("devicemotion", handleMotion);
      window.removeEventListener(NATIVE_SHAKE_REPORT_EVENT, handleNativeShake);
    };
  }, [enabled]);
}
