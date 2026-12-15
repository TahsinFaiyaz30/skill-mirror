import { clamp, deviation, mean } from "@/lib/utils/math";
import type {
  MirrorLabCalibration,
  NormalizedLandmark,
  PostureReading,
  RawPoseFrame,
  UpperBodyLandmarks,
} from "./types";

const RAD_TO_DEG = 180 / Math.PI;

export const POSE_INDEX = {
  NOSE: 0,
  LEFT_EAR: 7,
  RIGHT_EAR: 8,
  LEFT_SHOULDER: 11,
  RIGHT_SHOULDER: 12,
  LEFT_ELBOW: 13,
  RIGHT_ELBOW: 14,
  LEFT_WRIST: 15,
  RIGHT_WRIST: 16,
} as const;

export type PostureTrackerOptions = {
  tiltThresholdDeg?: number;
  slouchRatioThreshold?: number;
  swayVelocityThreshold?: number;
  swayStdThreshold?: number;
  handFaceDistanceRatio?: number;
  minVisibility?: number;
  swayWindowMs?: number;
};

type SwaySample = {
  tMs: number;
  x: number;
  y: number;
  sw: number;
};

function getLandmark(
  landmarks: NormalizedLandmark[],
  idx: number,
  minVisibility: number,
): NormalizedLandmark | null {
  const pt = landmarks[idx];
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  if (typeof pt.visibility === "number" && pt.visibility < minVisibility) {
    return null;
  }
  return pt;
}

function dist2D(
  a: { x: number; y: number },
  b: { x: number; y: number },
): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Extracts posture alignment, forward slouch, torso sway/fidget velocity,
 * and hand-near-face proximity strictly from PoseLandmarker upper-body points
 * (never requires a 3rd HandLandmarker model).
 */
export class PostureTracker {
  private readonly tiltThresholdDeg: number;
  private readonly slouchRatioThreshold: number;
  private readonly swayVelocityThreshold: number;
  private readonly swayStdThreshold: number;
  private readonly handFaceDistanceRatio: number;
  private readonly minVisibility: number;
  private readonly swayWindowMs: number;

  private swayHistory: SwaySample[] = [];

  constructor(options: PostureTrackerOptions = {}) {
    this.tiltThresholdDeg = options.tiltThresholdDeg ?? 7.5;
    this.slouchRatioThreshold = options.slouchRatioThreshold ?? 0.8;
    this.swayVelocityThreshold = options.swayVelocityThreshold ?? 0.38;
    this.swayStdThreshold = options.swayStdThreshold ?? 0.065;
    this.handFaceDistanceRatio = options.handFaceDistanceRatio ?? 0.58;
    this.minVisibility = options.minVisibility ?? 0.35;
    this.swayWindowMs = options.swayWindowMs ?? 1500;
  }

  reset(): void {
    this.swayHistory = [];
  }

  update(
    pose: RawPoseFrame | null,
    tMs: number,
    calibration?: MirrorLabCalibration | null,
  ): PostureReading {
    const empty: PostureReading = {
      valid: false,
      shoulderTiltDeg: 0,
      shoulderTiltDeltaDeg: 0,
      neckRatio: 0,
      slouchRatio: 1,
      isSlouching: false,
      isTilted: false,
      torsoSwayVelocity: 0,
      swayStd: 0,
      isFidgeting: false,
      handNearFace: false,
      leftWristNearFace: false,
      rightWristNearFace: false,
      shoulderMid: null,
      shoulderWidth: 0,
      landmarks: null,
    };

    if (!pose || pose.landmarks.length < 13) {
      return empty;
    }

    const ls = getLandmark(
      pose.landmarks,
      POSE_INDEX.LEFT_SHOULDER,
      this.minVisibility,
    );
    const rs = getLandmark(
      pose.landmarks,
      POSE_INDEX.RIGHT_SHOULDER,
      this.minVisibility,
    );
    const nose = getLandmark(
      pose.landmarks,
      POSE_INDEX.NOSE,
      this.minVisibility,
    );

    if (!ls || !rs || !nose) {
      return empty;
    }

    const shoulderWidth = dist2D(ls, rs);
    if (shoulderWidth < 0.04) {
      return empty;
    }

    const leftEar = getLandmark(
      pose.landmarks,
      POSE_INDEX.LEFT_EAR,
      this.minVisibility,
    );
    const rightEar = getLandmark(
      pose.landmarks,
      POSE_INDEX.RIGHT_EAR,
      this.minVisibility,
    );
    const leftElbow = getLandmark(
      pose.landmarks,
      POSE_INDEX.LEFT_ELBOW,
      this.minVisibility,
    );
    const rightElbow = getLandmark(
      pose.landmarks,
      POSE_INDEX.RIGHT_ELBOW,
      this.minVisibility,
    );
    const leftWrist = getLandmark(
      pose.landmarks,
      POSE_INDEX.LEFT_WRIST,
      this.minVisibility,
    );
    const rightWrist = getLandmark(
      pose.landmarks,
      POSE_INDEX.RIGHT_WRIST,
      this.minVisibility,
    );

    const shoulderMid = {
      x: (ls.x + rs.x) / 2,
      y: (ls.y + rs.y) / 2,
    };

    // Shoulder tilt angle relative to horizontal (+ means right shoulder lower).
    const dx = Math.abs(ls.x - rs.x);
    const shoulderTiltDeg =
      Math.atan2(rs.y - ls.y, Math.max(dx, 0.001)) * RAD_TO_DEG;
    const baseTilt = calibration?.posture.shoulderTilt0 ?? 0;
    const shoulderTiltDeltaDeg = shoulderTiltDeg - baseTilt;
    const isTilted = Math.abs(shoulderTiltDeltaDeg) > this.tiltThresholdDeg;

    // Vertical neck lift normalized by shoulder width (ears if visible, fallback to nose).
    const headAnchor =
      leftEar && rightEar
        ? { x: (leftEar.x + rightEar.x) / 2, y: (leftEar.y + rightEar.y) / 2 }
        : nose;

    const neckHeight = shoulderMid.y - headAnchor.y;
    const neckRatio = neckHeight / shoulderWidth;
    const baseNeckRatio = calibration?.posture.neckRatio0 ?? 0.42;
    const slouchRatio =
      baseNeckRatio > 0.05 ? clamp(neckRatio / baseNeckRatio, 0, 2) : 1;

    // Also detect substantial drop of shoulders in frame if calibrated.
    const shoulderDrop = calibration
      ? (shoulderMid.y - calibration.posture.shoulderMidY0) / shoulderWidth
      : 0;

    const isSlouching =
      slouchRatio < this.slouchRatioThreshold || shoulderDrop > 0.28;

    // Torso sway velocity & positional spread over rolling window.
    this.swayHistory.push({
      tMs,
      x: shoulderMid.x,
      y: shoulderMid.y,
      sw: shoulderWidth,
    });
    this.swayHistory = this.swayHistory.filter(
      (s) => tMs - s.tMs <= this.swayWindowMs && s.tMs <= tMs,
    );

    let torsoSwayVelocity = 0;
    let swayStd = 0;

    if (this.swayHistory.length >= 2) {
      let totalNormDist = 0;
      let totalDtSec = 0;
      for (let i = 1; i < this.swayHistory.length; i++) {
        const prev = this.swayHistory[i - 1];
        const curr = this.swayHistory[i];
        const dtSec = (curr.tMs - prev.tMs) / 1000;
        if (dtSec > 0.005) {
          const avgSw = Math.max((curr.sw + prev.sw) / 2, 0.05);
          totalNormDist +=
            Math.hypot(curr.x - prev.x, curr.y - prev.y) / avgSw;
          totalDtSec += dtSec;
        }
      }
      if (totalDtSec > 0.05) {
        torsoSwayVelocity = totalNormDist / totalDtSec;
      }

      const avgSw = Math.max(
        mean(this.swayHistory.map((s) => s.sw)) ?? 0.3,
        0.05,
      );
      const stdX = deviation(this.swayHistory.map((s) => s.x / avgSw)) ?? 0;
      const stdY = deviation(this.swayHistory.map((s) => s.y / avgSw)) ?? 0;
      swayStd = Math.hypot(stdX, stdY);
    }

    const isFidgeting =
      torsoSwayVelocity > this.swayVelocityThreshold ||
      swayStd > this.swayStdThreshold;

    // Hand-near-face detection using Pose wrists (15, 16) vs nose/face anchor.
    const leftWristNearFace = Boolean(
      leftWrist &&
        dist2D(leftWrist, nose) / shoulderWidth < this.handFaceDistanceRatio,
    );
    const rightWristNearFace = Boolean(
      rightWrist &&
        dist2D(rightWrist, nose) / shoulderWidth < this.handFaceDistanceRatio,
    );
    const handNearFace = leftWristNearFace || rightWristNearFace;

    const landmarks: UpperBodyLandmarks = {
      nose,
      leftEar,
      rightEar,
      leftShoulder: ls,
      rightShoulder: rs,
      leftElbow,
      rightElbow,
      leftWrist,
      rightWrist,
    };

    return {
      valid: true,
      shoulderTiltDeg,
      shoulderTiltDeltaDeg,
      neckRatio,
      slouchRatio,
      isSlouching,
      isTilted,
      torsoSwayVelocity,
      swayStd,
      isFidgeting,
      handNearFace,
      leftWristNearFace,
      rightWristNearFace,
      shoulderMid,
      shoulderWidth,
      landmarks,
    };
  }
}
