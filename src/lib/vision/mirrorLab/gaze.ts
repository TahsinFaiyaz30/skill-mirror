import { clamp } from "@/lib/utils/math";
import type {
  GazeBlendshapes,
  GazeDriftDirection,
  GazeReading,
  HeadPose,
  LowConfidenceReason,
  MirrorLabCalibration,
  NormalizedLandmark,
  RawFaceFrame,
} from "./types";

const RAD_TO_DEG = 180 / Math.PI;

/** MediaPipe FaceLandmarker iris center indices (with refine/blendshapes). */
export const LEFT_IRIS_INDEX = 468;
export const RIGHT_IRIS_INDEX = 473;

export const BLINK_SUPPRESSION_THRESHOLD = 0.5;
export const DEFAULT_GAZE_EMA_ALPHA = 0.3;

export type GazeTrackerOptions = {
  emaAlpha?: number;
  yawThresholdDeg?: number;
  pitchThresholdDeg?: number;
  blendshapeXThreshold?: number;
  blendshapeYThreshold?: number;
  rapidEyeVelocityThreshold?: number;
  rapidEyeWindowMs?: number;
  minConfidence?: number;
};

const EMPTY_BLENDSHAPES: GazeBlendshapes = {
  eyeLookInLeft: 0,
  eyeLookOutLeft: 0,
  eyeLookUpLeft: 0,
  eyeLookDownLeft: 0,
  eyeLookInRight: 0,
  eyeLookOutRight: 0,
  eyeLookUpRight: 0,
  eyeLookDownRight: 0,
  eyeBlinkLeft: 0,
  eyeBlinkRight: 0,
};

const ZERO_POSE: HeadPose = { yaw: 0, pitch: 0, roll: 0 };

/**
 * Extracts head yaw, pitch, and roll (degrees) from MediaPipe's 4x4 facial
 * transformation matrix (`facialTransformationMatrixes[0].data`).
 */
export function extractHeadPoseFromMatrix(
  matrix?: ArrayLike<number> | null,
): HeadPose {
  if (!matrix || matrix.length < 11) {
    return { ...ZERO_POSE };
  }
  const m1 = Number(matrix[1]);
  const m5 = Number(matrix[5]);
  const m8 = Number(matrix[8]);
  const m9 = Number(matrix[9]);
  const m10 = Number(matrix[10]);
  if (
    !Number.isFinite(m1) ||
    !Number.isFinite(m5) ||
    !Number.isFinite(m8) ||
    !Number.isFinite(m9) ||
    !Number.isFinite(m10)
  ) {
    return { ...ZERO_POSE };
  }
  return {
    yaw: Math.atan2(m8, m10) * RAD_TO_DEG,
    pitch: Math.asin(clamp(-m9, -1, 1)) * RAD_TO_DEG,
    roll: Math.atan2(m1, m5) * RAD_TO_DEG,
  };
}

/**
 * Extracts the relevant eye gaze and blink blendshapes from MediaPipe's
 * faceBlendshapes dictionary. Always expects unmirrored camera input so
 * `*Left` and `*Right` anatomical semantics remain intact.
 */
export function extractGazeBlendshapes(
  shapes?: Record<string, number> | null,
): GazeBlendshapes {
  if (!shapes) return { ...EMPTY_BLENDSHAPES };
  const read = (key: keyof GazeBlendshapes) => {
    const val = shapes[key];
    return typeof val === "number" && Number.isFinite(val)
      ? clamp(val, 0, 1)
      : 0;
  };
  return {
    eyeLookInLeft: read("eyeLookInLeft"),
    eyeLookOutLeft: read("eyeLookOutLeft"),
    eyeLookUpLeft: read("eyeLookUpLeft"),
    eyeLookDownLeft: read("eyeLookDownLeft"),
    eyeLookInRight: read("eyeLookInRight"),
    eyeLookOutRight: read("eyeLookOutRight"),
    eyeLookUpRight: read("eyeLookUpRight"),
    eyeLookDownRight: read("eyeLookDownRight"),
    eyeBlinkLeft: read("eyeBlinkLeft"),
    eyeBlinkRight: read("eyeBlinkRight"),
  };
}

/**
 * Computes raw horizontal & vertical eye gaze vectors in [-1, 1] from
 * MediaPipe gaze blendshapes:
 * - Positive X: subject looking toward their anatomical right
 * - Negative X: subject looking toward their anatomical left
 * - Positive Y: subject looking upward
 * - Negative Y: subject looking downward
 */
export function computeBlendshapeGazeVector(bs: GazeBlendshapes): {
  gazeX: number;
  gazeY: number;
  asymmetry: number;
  isBlinking: boolean;
} {
  const leftEyeX = bs.eyeLookInLeft - bs.eyeLookOutLeft;
  const rightEyeX = bs.eyeLookOutRight - bs.eyeLookInRight;
  const gazeX = clamp((leftEyeX + rightEyeX) / 2, -1, 1);

  const up = (bs.eyeLookUpLeft + bs.eyeLookUpRight) / 2;
  const down = (bs.eyeLookDownLeft + bs.eyeLookDownRight) / 2;
  const gazeY = clamp(up - down, -1, 1);

  const asymmetry = Math.abs(leftEyeX - rightEyeX);
  const isBlinking =
    bs.eyeBlinkLeft > BLINK_SUPPRESSION_THRESHOLD ||
    bs.eyeBlinkRight > BLINK_SUPPRESSION_THRESHOLD;

  return { gazeX, gazeY, asymmetry, isBlinking };
}

function isValidLandmark(pt?: NormalizedLandmark | null): pt is NormalizedLandmark {
  if (!pt) return false;
  return (
    Number.isFinite(pt.x) &&
    Number.isFinite(pt.y) &&
    pt.x >= -0.05 &&
    pt.x <= 1.05 &&
    pt.y >= -0.05 &&
    pt.y <= 1.05
  );
}

function classifyDriftDirection(dx: number, dy: number): GazeDriftDirection {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < 0.001 && absY < 0.001) return "center";
  if (absX >= absY) return dx > 0 ? "right" : "left";
  return dy > 0 ? "up" : "down";
}

/**
 * Stateful gaze & head-pose tracker with blink suppression, EMA smoothing,
 * personal calibration offset, and glare/low-confidence protection.
 */
export class GazeTracker {
  private readonly alpha: number;
  private readonly yawThresholdDeg: number;
  private readonly pitchThresholdDeg: number;
  private readonly blendshapeXThreshold: number;
  private readonly blendshapeYThreshold: number;
  private readonly rapidEyeVelocityThreshold: number;
  private readonly rapidEyeWindowMs: number;
  private readonly minConfidence: number;

  private initialized = false;
  private smoothedGazeX = 0;
  private smoothedGazeY = 0;
  private smoothedYaw = 0;
  private smoothedPitch = 0;
  private smoothedRoll = 0;
  private lastReading: GazeReading | null = null;
  private prevIrisMid: { x: number; y: number } | null = null;
  private unstableStreak = 0;
  private gazeHistory: Array<{ tMs: number; x: number; y: number }> = [];

  constructor(options: GazeTrackerOptions = {}) {
    this.alpha = clamp(options.emaAlpha ?? DEFAULT_GAZE_EMA_ALPHA, 0.05, 1);
    this.yawThresholdDeg = options.yawThresholdDeg ?? 16;
    this.pitchThresholdDeg = options.pitchThresholdDeg ?? 14;
    this.blendshapeXThreshold = options.blendshapeXThreshold ?? 0.28;
    this.blendshapeYThreshold = options.blendshapeYThreshold ?? 0.26;
    this.rapidEyeVelocityThreshold = options.rapidEyeVelocityThreshold ?? 1.25;
    this.rapidEyeWindowMs = options.rapidEyeWindowMs ?? 1200;
    this.minConfidence = options.minConfidence ?? 0.45;
  }

  reset(): void {
    this.initialized = false;
    this.smoothedGazeX = 0;
    this.smoothedGazeY = 0;
    this.smoothedYaw = 0;
    this.smoothedPitch = 0;
    this.smoothedRoll = 0;
    this.lastReading = null;
    this.prevIrisMid = null;
    this.unstableStreak = 0;
    this.gazeHistory = [];
  }

  update(
    face: RawFaceFrame | null,
    calibration?: MirrorLabCalibration | null,
    tMs?: number,
  ): GazeReading {
    if (!face || face.landmarks.length < 10) {
      this.prevIrisMid = null;
      this.unstableStreak = 0;
      this.gazeHistory = [];
      const reading: GazeReading = {
        hasFace: false,
        rawGazeX: 0,
        rawGazeY: 0,
        smoothedGazeX: this.smoothedGazeX,
        smoothedGazeY: this.smoothedGazeY,
        headPose: { ...ZERO_POSE },
        combinedYawDeg: 0,
        combinedPitchDeg: 0,
        eyeVelocity: 0,
        rapidEyeMovement: false,
        isBlinking: false,
        lowConfidence: true,
        lowConfidenceReason: "no_face",
        offCamera: false,
        driftDirection: "center",
        driftVector: { x: 0, y: 0 },
        irisLeft: null,
        irisRight: null,
        blendshapes: { ...EMPTY_BLENDSHAPES },
      };
      this.lastReading = reading;
      return reading;
    }

    const bs = extractGazeBlendshapes(face.blendshapes);
    const { gazeX, gazeY, asymmetry, isBlinking } =
      computeBlendshapeGazeVector(bs);
    const rawPose = extractHeadPoseFromMatrix(face.matrix);
    const irisLeft = isValidLandmark(face.landmarks[LEFT_IRIS_INDEX])
      ? face.landmarks[LEFT_IRIS_INDEX]
      : null;
    const irisRight = isValidLandmark(face.landmarks[RIGHT_IRIS_INDEX])
      ? face.landmarks[RIGHT_IRIS_INDEX]
      : null;

    // Blink suppression: freeze previous gaze state so blinks never trigger false off-gaze.
    if (isBlinking && this.lastReading && this.lastReading.hasFace) {
      const held: GazeReading = {
        ...this.lastReading,
        isBlinking: true,
        blendshapes: bs,
        irisLeft: irisLeft ?? this.lastReading.irisLeft,
        irisRight: irisRight ?? this.lastReading.irisRight,
      };
      this.lastReading = held;
      return held;
    }

    // Low-confidence / glare guard.
    let lowConfidenceReason: LowConfidenceReason | null = null;
    if (
      typeof face.confidence === "number" &&
      face.confidence < this.minConfidence
    ) {
      lowConfidenceReason = "low_visibility";
    } else if (face.landmarks.length >= 474 && (!irisLeft || !irisRight)) {
      lowConfidenceReason = "low_visibility";
    } else {
      let irisJump = false;
      if (irisLeft && irisRight) {
        const mid = {
          x: (irisLeft.x + irisRight.x) / 2,
          y: (irisLeft.y + irisRight.y) / 2,
        };
        const interOcular = Math.hypot(
          irisRight.x - irisLeft.x,
          irisRight.y - irisLeft.y,
        );
        if (this.prevIrisMid && interOcular > 0.01) {
          const jumpRatio =
            Math.hypot(mid.x - this.prevIrisMid.x, mid.y - this.prevIrisMid.y) /
            interOcular;
          if (jumpRatio > 1.35) irisJump = true;
        }
        this.prevIrisMid = mid;
      }

      // Contradictory left/right eye blendshapes often happen with eyeglass glare.
      if (asymmetry > 0.55 || irisJump) {
        this.unstableStreak += 1;
      } else {
        this.unstableStreak = Math.max(0, this.unstableStreak - 1);
      }

      if (this.unstableStreak >= 2) {
        lowConfidenceReason = "glare_or_unstable";
      }
    }

    // EMA smoothing (skipped on the very first valid frame to seed immediately).
    if (!this.initialized) {
      this.smoothedGazeX = gazeX;
      this.smoothedGazeY = gazeY;
      this.smoothedYaw = rawPose.yaw;
      this.smoothedPitch = rawPose.pitch;
      this.smoothedRoll = rawPose.roll;
      this.initialized = true;
    } else {
      const a = this.alpha;
      this.smoothedGazeX = a * gazeX + (1 - a) * this.smoothedGazeX;
      this.smoothedGazeY = a * gazeY + (1 - a) * this.smoothedGazeY;
      this.smoothedYaw = a * rawPose.yaw + (1 - a) * this.smoothedYaw;
      this.smoothedPitch = a * rawPose.pitch + (1 - a) * this.smoothedPitch;
      this.smoothedRoll = a * rawPose.roll + (1 - a) * this.smoothedRoll;
    }

    const baseGazeX = calibration?.gaze.gazeX0 ?? 0;
    const baseGazeY = calibration?.gaze.gazeY0 ?? 0;
    const baseYaw = calibration?.gaze.yaw0 ?? 0;
    const basePitch = calibration?.gaze.pitch0 ?? 0;

    const deltaGazeX = this.smoothedGazeX - baseGazeX;
    const deltaGazeY = this.smoothedGazeY - baseGazeY;
    const deltaYaw = this.smoothedYaw - baseYaw;
    const deltaPitch = this.smoothedPitch - basePitch;

    // Combine head pose with eye-in-head angular offset (approx 32 deg full eye range).
    const combinedYawDeg = deltaYaw + deltaGazeX * 32;
    const combinedPitchDeg = deltaPitch + deltaGazeY * 26;

    const lowConfidence = lowConfidenceReason !== null;

    // Track eye-movement speed over a rolling 1.2s window (ignoring blinks & low confidence).
    let eyeVelocity = 0;
    let rapidEyeMovement = false;
    if (!lowConfidence && !isBlinking && typeof tMs === "number") {
      this.gazeHistory.push({ tMs, x: gazeX, y: gazeY });
      this.gazeHistory = this.gazeHistory.filter(
        (pt) => tMs - pt.tMs <= this.rapidEyeWindowMs && pt.tMs <= tMs,
      );
      if (this.gazeHistory.length >= 3) {
        let totalTravel = 0;
        let totalDtSec = 0;
        for (let i = 1; i < this.gazeHistory.length; i++) {
          const prev = this.gazeHistory[i - 1];
          const curr = this.gazeHistory[i];
          const dtSec = (curr.tMs - prev.tMs) / 1000;
          if (dtSec > 0.005) {
            totalTravel += Math.hypot(curr.x - prev.x, curr.y - prev.y);
            totalDtSec += dtSec;
          }
        }
        if (totalDtSec >= 0.25) {
          eyeVelocity = totalTravel / totalDtSec;
          rapidEyeMovement = eyeVelocity > this.rapidEyeVelocityThreshold;
        }
      }
    }

    const offCamera =
      !lowConfidence &&
      !isBlinking &&
      (Math.abs(combinedYawDeg) > this.yawThresholdDeg ||
        Math.abs(combinedPitchDeg) > this.pitchThresholdDeg ||
        Math.abs(deltaGazeX) > this.blendshapeXThreshold ||
        Math.abs(deltaGazeY) > this.blendshapeYThreshold);

    const driftVector = {
      x: clamp(combinedYawDeg / 30, -1, 1),
      y: clamp(combinedPitchDeg / 25, -1, 1),
    };

    const reading: GazeReading = {
      hasFace: true,
      rawGazeX: gazeX,
      rawGazeY: gazeY,
      smoothedGazeX: this.smoothedGazeX,
      smoothedGazeY: this.smoothedGazeY,
      headPose: {
        yaw: this.smoothedYaw,
        pitch: this.smoothedPitch,
        roll: this.smoothedRoll,
      },
      combinedYawDeg,
      combinedPitchDeg,
      eyeVelocity,
      rapidEyeMovement,
      isBlinking,
      lowConfidence,
      lowConfidenceReason,
      offCamera,
      driftDirection: offCamera
        ? classifyDriftDirection(driftVector.x, driftVector.y)
        : "center",
      driftVector,
      irisLeft,
      irisRight,
      blendshapes: bs,
    };

    this.lastReading = reading;
    return reading;
  }
}
