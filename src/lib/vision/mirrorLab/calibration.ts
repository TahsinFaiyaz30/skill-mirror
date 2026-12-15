import { clamp, mean } from "@/lib/utils/math";
import type { Calibration } from "@/types/interview";
import type {
  GazeReading,
  MirrorLabCalibration,
  PostureReading,
} from "./types";

export const CALIBRATION_DURATION_MS = 3000;
export const CALIBRATION_MIN_SAMPLES = 3;
export const CALIBRATION_STORAGE_KEY =
  "skillmirror:mirror-lab:calibration:v1";

type CalibrationSample = {
  gazeX: number;
  gazeY: number;
  yaw: number;
  pitch: number;
  roll: number;
  lookInLeft: number;
  lookOutLeft: number;
  lookInRight: number;
  lookOutRight: number;
  lookUp: number;
  lookDown: number;
  posture?: {
    shoulderMidX: number;
    shoulderMidY: number;
    shoulderWidth: number;
    neckRatio: number;
    shoulderTilt: number;
  };
};

/**
 * Computes a 10% trimmed mean when enough samples exist, dropping single-frame
 * outlier spikes while remaining deterministic.
 */
function trimmedMean(values: number[]): number {
  if (values.length === 0) return 0;
  if (values.length < 5) return mean(values) ?? 0;
  const sorted = [...values].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * 0.1);
  return mean(sorted.slice(trim, sorted.length - trim)) ?? 0;
}

export type CalibrationProgress = {
  active: boolean;
  elapsedMs: number;
  remainingMs: number;
  progress: number;
  countdownSec: number;
  validSamples: number;
  droppedSamples: number;
};

/**
 * Collects 3 seconds of gaze, head-pose, and posture readings while the user
 * looks at their camera lens, filtering out blinks and low-confidence frames.
 */
export class CalibrationCollector {
  private readonly durationMs: number;
  private readonly minSamples: number;

  private startedAtMs: number | null = null;
  private samples: CalibrationSample[] = [];
  private droppedSamples = 0;

  constructor(
    durationMs = CALIBRATION_DURATION_MS,
    minSamples = CALIBRATION_MIN_SAMPLES,
  ) {
    this.durationMs = durationMs;
    this.minSamples = minSamples;
  }

  start(nowMs: number): void {
    this.startedAtMs = nowMs;
    this.samples = [];
    this.droppedSamples = 0;
  }

  cancel(): void {
    this.startedAtMs = null;
    this.samples = [];
    this.droppedSamples = 0;
  }

  isActive(): boolean {
    return this.startedAtMs !== null;
  }

  addFrame(gaze: GazeReading, posture: PostureReading): boolean {
    if (this.startedAtMs === null) return false;
    if (!gaze.hasFace || gaze.isBlinking || gaze.lowConfidence) {
      this.droppedSamples += 1;
      return false;
    }

    const bs = gaze.blendshapes;
    this.samples.push({
      gazeX: gaze.rawGazeX,
      gazeY: gaze.rawGazeY,
      yaw: gaze.headPose.yaw,
      pitch: gaze.headPose.pitch,
      roll: gaze.headPose.roll,
      lookInLeft: bs.eyeLookInLeft,
      lookOutLeft: bs.eyeLookOutLeft,
      lookInRight: bs.eyeLookInRight,
      lookOutRight: bs.eyeLookOutRight,
      lookUp: (bs.eyeLookUpLeft + bs.eyeLookUpRight) / 2,
      lookDown: (bs.eyeLookDownLeft + bs.eyeLookDownRight) / 2,
      posture:
        posture.valid && posture.shoulderMid
          ? {
              shoulderMidX: posture.shoulderMid.x,
              shoulderMidY: posture.shoulderMid.y,
              shoulderWidth: posture.shoulderWidth,
              neckRatio: posture.neckRatio,
              shoulderTilt: posture.shoulderTiltDeg,
            }
          : undefined,
    });
    return true;
  }

  getProgress(nowMs: number): CalibrationProgress {
    if (this.startedAtMs === null) {
      return {
        active: false,
        elapsedMs: 0,
        remainingMs: this.durationMs,
        progress: 0,
        countdownSec: Math.ceil(this.durationMs / 1000),
        validSamples: this.samples.length,
        droppedSamples: this.droppedSamples,
      };
    }
    const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
    const remainingMs = Math.max(0, this.durationMs - elapsedMs);
    const progress = clamp(elapsedMs / this.durationMs, 0, 1);
    const countdownSec = Math.max(1, Math.ceil(remainingMs / 1000));
    return {
      active: true,
      elapsedMs,
      remainingMs,
      progress,
      countdownSec,
      validSamples: this.samples.length,
      droppedSamples: this.droppedSamples,
    };
  }

  isComplete(nowMs: number): boolean {
    if (this.startedAtMs === null) return false;
    return nowMs - this.startedAtMs >= this.durationMs;
  }

  finalize(nowMs: number): MirrorLabCalibration | null {
    if (this.startedAtMs === null) return null;
    const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
    const valid = this.samples;
    this.startedAtMs = null;

    if (valid.length < this.minSamples) {
      return null;
    }

    const postureSamples = valid
      .map((s) => s.posture)
      .filter((p): p is NonNullable<CalibrationSample["posture"]> => Boolean(p));

    const calibration: MirrorLabCalibration = {
      version: 1,
      capturedAt: new Date().toISOString(),
      durationMs: Math.round(elapsedMs),
      sampleCount: valid.length,
      gaze: {
        gazeX0: trimmedMean(valid.map((s) => s.gazeX)),
        gazeY0: trimmedMean(valid.map((s) => s.gazeY)),
        yaw0: trimmedMean(valid.map((s) => s.yaw)),
        pitch0: trimmedMean(valid.map((s) => s.pitch)),
        roll0: trimmedMean(valid.map((s) => s.roll)),
        lookInLeft0: trimmedMean(valid.map((s) => s.lookInLeft)),
        lookOutLeft0: trimmedMean(valid.map((s) => s.lookOutLeft)),
        lookInRight0: trimmedMean(valid.map((s) => s.lookInRight)),
        lookOutRight0: trimmedMean(valid.map((s) => s.lookOutRight)),
        lookUp0: trimmedMean(valid.map((s) => s.lookUp)),
        lookDown0: trimmedMean(valid.map((s) => s.lookDown)),
      },
      posture:
        postureSamples.length > 0
          ? {
              shoulderMidX0: trimmedMean(
                postureSamples.map((p) => p.shoulderMidX),
              ),
              shoulderMidY0: trimmedMean(
                postureSamples.map((p) => p.shoulderMidY),
              ),
              shoulderWidth0: trimmedMean(
                postureSamples.map((p) => p.shoulderWidth),
              ),
              neckRatio0: trimmedMean(postureSamples.map((p) => p.neckRatio)),
              shoulderTilt0: trimmedMean(
                postureSamples.map((p) => p.shoulderTilt),
              ),
            }
          : {
              shoulderMidX0: 0.5,
              shoulderMidY0: 0.72,
              shoulderWidth0: 0.36,
              neckRatio0: 0.42,
              shoulderTilt0: 0,
            },
    };

    return calibration;
  }
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isValidMirrorLabCalibration(
  value: unknown,
): value is MirrorLabCalibration {
  if (!value || typeof value !== "object") return false;
  const obj = value as Partial<MirrorLabCalibration>;
  if (obj.version !== 1) return false;
  if (!obj.gaze || typeof obj.gaze !== "object") return false;
  if (!obj.posture || typeof obj.posture !== "object") return false;
  return (
    Number.isFinite(obj.gaze.gazeX0) &&
    Number.isFinite(obj.gaze.gazeY0) &&
    Number.isFinite(obj.gaze.yaw0) &&
    Number.isFinite(obj.gaze.pitch0) &&
    Number.isFinite(obj.posture.neckRatio0) &&
    Number.isFinite(obj.posture.shoulderWidth0)
  );
}

export function saveCalibration(
  calibration: MirrorLabCalibration,
  storage?: StorageLike | null,
): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    store.setItem(CALIBRATION_STORAGE_KEY, JSON.stringify(calibration));
    return true;
  } catch {
    return false;
  }
}

export function loadCalibration(
  storage?: StorageLike | null,
): MirrorLabCalibration | null {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(CALIBRATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidMirrorLabCalibration(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearCalibration(storage?: StorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(CALIBRATION_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/**
 * Exports Mirror Lab's personal calibration into the gaze & posture subset
 * used by SkillMirror's pre-interview calibration check.
 */
export function toPreInterviewCalibration(
  calibration: MirrorLabCalibration,
): Pick<Calibration, "gaze" | "posture"> {
  return {
    gaze: {
      yaw0: calibration.gaze.yaw0,
      pitch0: calibration.gaze.pitch0,
      h0: 0.5,
      v0: 0.5,
      blendshapeYaw0: calibration.gaze.gazeX0,
      blendshapePitch0: calibration.gaze.gazeY0,
      lookInLeft0: calibration.gaze.lookInLeft0,
      lookOutLeft0: calibration.gaze.lookOutLeft0,
      lookInRight0: calibration.gaze.lookInRight0,
      lookOutRight0: calibration.gaze.lookOutRight0,
      lookUp0: calibration.gaze.lookUp0,
      lookDown0: calibration.gaze.lookDown0,
      calibratedDurationMs: calibration.durationMs,
    },
    posture: {
      neckRatio0: calibration.posture.neckRatio0,
      shoulderWidth0: calibration.posture.shoulderWidth0,
      shoulderMidX0: calibration.posture.shoulderMidX0,
      shoulderMidY0: calibration.posture.shoulderMidY0,
    },
  };
}
