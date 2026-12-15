import * as C from "@/lib/config/constants";
import type { VisionDeduction, VisionDeductionType } from "@/types/interview";
import type { FrameFeatures } from "./features";

export type DeductionRule = {
  type: VisionDeductionType;
  thresholdMs: number;
  baseImpact: number;
  impactPerExtraSec: number;
  maxImpact: number;
  reason: string;
};

export const DEDUCTION_RULES: Record<VisionDeductionType, DeductionRule> = {
  gaze_aversion: {
    type: "gaze_aversion",
    thresholdMs: C.GAZE_AVERSION_MIN_MS,
    baseImpact: -1.5,
    impactPerExtraSec: -0.35,
    maxImpact: -5.0,
    reason:
      "Sustained off-camera gaze away from your calibrated lens baseline.",
  },
  poor_posture: {
    type: "poor_posture",
    thresholdMs: C.GAZE_AVERSION_MIN_MS,
    baseImpact: -1.0,
    impactPerExtraSec: -0.25,
    maxImpact: -4.0,
    reason: "Prolonged slouching or posture drop below your calibrated baseline.",
  },
  fidgeting: {
    type: "fidgeting",
    thresholdMs: C.FIDGET_MIN_MS,
    baseImpact: -1.0,
    impactPerExtraSec: -0.2,
    maxImpact: -3.5,
    reason: "Continuous repetitive hand fidgeting while answering.",
  },
  face_missing: {
    type: "face_missing",
    thresholdMs: C.GAZE_AVERSION_MIN_MS,
    baseImpact: -2.0,
    impactPerExtraSec: -0.5,
    maxImpact: -6.0,
    reason: "Candidate face left the camera frame for an extended duration.",
  },
  multiple_faces: {
    type: "multiple_faces",
    thresholdMs: C.GAZE_AVERSION_MIN_MS,
    baseImpact: -3.0,
    impactPerExtraSec: -0.5,
    maxImpact: -8.0,
    reason: "More than one face detected continuously in the camera frame.",
  },
};

export function computeMarkImpact(
  type: VisionDeductionType,
  durationMs: number,
): number {
  const rule = DEDUCTION_RULES[type];
  const extraSec = Math.max(0, (durationMs - rule.thresholdMs) / 1000);
  const raw = rule.baseImpact + extraSec * rule.impactPerExtraSec;
  const clamped = Math.max(rule.maxImpact, Math.min(rule.baseImpact, raw));
  return Math.round(clamped * 10) / 10;
}

/**
 * Computes the report video player seek window for a mark-deduction proof card:
 * seeks 2 seconds before the violation start (`Math.max(0, (startMs - 2000) / 1000)`)
 * and auto-pauses at `endMs / 1000`.
 */
export function computeDeductionClipWindow(
  deduction: Pick<VisionDeduction, "startMs" | "endMs">,
) {
  const clipStartMs = Math.max(0, deduction.startMs - 2000);
  const clipEndMs = Math.max(clipStartMs + 500, deduction.endMs);
  return {
    clipStartMs,
    clipEndMs,
    seekSeconds: clipStartMs / 1000,
    pauseAtSeconds: clipEndMs / 1000,
  };
}

/**
 * Captures a compressed offscreen `<canvas>` JPEG (`quality: 0.5`) from the live video element.
 */
export async function captureCompressedFreezeFrame(
  video: HTMLVideoElement,
  quality = C.DEDUCTION_JPEG_QUALITY,
  maxWidth = 480,
): Promise<Blob | null> {
  if (
    typeof document === "undefined" ||
    video.readyState < 2 ||
    video.videoWidth === 0 ||
    video.videoHeight === 0
  ) {
    return null;
  }
  const scale = Math.min(1, maxWidth / video.videoWidth);
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality);
  });
}

type PendingViolation = {
  id: string;
  startMs: number;
  lastActiveMs: number;
  turnIdx: number | null;
  thresholdTriggered: boolean;
  snapshotPath: string | null;
};

export type DeductionTrackerCallbacks = {
  /** Fired once when a continuous violation crosses the 3-second threshold. */
  onThresholdReached?: (event: {
    id: string;
    type: VisionDeductionType;
    startMs: number;
    tMs: number;
    turnIdx: number | null;
  }) => void;
  /** Fired when a debounced violation finishes. */
  onDeduction?: (deduction: VisionDeduction) => void;
};

/**
 * Debounced vision violation tracker:
 * - Only records a violation if off-camera gaze, poor posture, or fidgeting persists
 *   continuously for >= thresholdMs (default 3000ms, strictly > 2.5s).
 * - Blink frames (`face.isBlinking === true`) are ignored so blinks never trigger or
 *   falsely advance off-camera gaze duration.
 * - Retains freeze-frame snapshots only for the top 5 highest-impact deductions.
 */
export class VisionDeductionTracker {
  private active = new Map<VisionDeductionType, PendingViolation>();
  private readonly items: VisionDeduction[] = [];
  private readonly thresholdMs: number;
  private readonly callbacks: DeductionTrackerCallbacks;

  constructor(
    options: {
      thresholdMs?: number;
      callbacks?: DeductionTrackerCallbacks;
    } = {},
  ) {
    this.thresholdMs = options.thresholdMs ?? C.GAZE_AVERSION_MIN_MS;
    this.callbacks = options.callbacks ?? {};
  }

  get deductions(): VisionDeduction[] {
    return this.items;
  }

  /**
   * Attaches a snapshot path to an active or completed deduction by ID,
   * pruning snapshot references beyond the top 5 highest-impact events.
   */
  attachSnapshot(deductionId: string, snapshotPath: string) {
    for (const pending of this.active.values()) {
      if (pending.id === deductionId) {
        pending.snapshotPath = snapshotPath;
        return;
      }
    }
    const completed = this.items.find((d) => d.id === deductionId);
    if (completed) {
      completed.snapshotPath = snapshotPath;
      this.pruneSnapshotsToTopK();
    }
  }

  private observeCondition(
    type: VisionDeductionType,
    violated: boolean,
    tMs: number,
    turnIdx: number | null,
  ) {
    const existing = this.active.get(type);
    if (violated) {
      if (!existing) {
        this.active.set(type, {
          id: crypto.randomUUID(),
          startMs: tMs,
          lastActiveMs: tMs,
          turnIdx,
          thresholdTriggered: false,
          snapshotPath: null,
        });
        return;
      }
      existing.lastActiveMs = tMs;
      if (
        !existing.thresholdTriggered &&
        tMs - existing.startMs >= this.thresholdMs
      ) {
        existing.thresholdTriggered = true;
        this.callbacks.onThresholdReached?.({
          id: existing.id,
          type,
          startMs: existing.startMs,
          tMs,
          turnIdx: existing.turnIdx,
        });
      }
      return;
    }

    if (existing) {
      this.close(type, existing.lastActiveMs);
    }
  }

  private close(type: VisionDeductionType, endMs: number) {
    const item = this.active.get(type);
    if (!item) return;
    this.active.delete(type);
    const durationMs = Math.max(0, endMs - item.startMs);
    if (durationMs < this.thresholdMs) return;
    const deduction: VisionDeduction = {
      id: item.id,
      type,
      startMs: item.startMs,
      endMs,
      durationMs,
      markImpact: computeMarkImpact(type, durationMs),
      reason: DEDUCTION_RULES[type].reason,
      turnIdx: item.turnIdx,
      snapshotPath: item.snapshotPath,
      snapshotUrl: null,
    };
    this.items.push(deduction);
    this.pruneSnapshotsToTopK();
    this.callbacks.onDeduction?.(deduction);
  }

  private pruneSnapshotsToTopK(maxSnapshots = C.MAX_DEDUCTION_SNAPSHOTS) {
    const withSnaps = this.items.filter((d) => Boolean(d.snapshotPath));
    if (withSnaps.length <= maxSnapshots) return;
    // Highest-impact events have the most negative markImpact (or longest duration on tie).
    const sorted = [...withSnaps].sort(
      (a, b) => a.markImpact - b.markImpact || b.durationMs - a.durationMs,
    );
    const keepIds = new Set(sorted.slice(0, maxSnapshots).map((d) => d.id));
    for (const item of this.items) {
      if (item.snapshotPath && !keepIds.has(item.id)) {
        item.snapshotPath = null;
      }
    }
  }

  update(frame: FrameFeatures) {
    const { tMs, state, turnIdx, face, pose, hand } = frame;
    const answering = state === "L" || state === "P";

    if (face) {
      // Blink filtering: ignore blink frames completely for gaze aversion tracking.
      if (!face.isBlinking) {
        const offGaze = answering && face.count > 0 && !face.eyeContact;
        this.observeCondition("gaze_aversion", offGaze, tMs, turnIdx);
      }
      this.observeCondition("face_missing", face.count === 0, tMs, turnIdx);
      this.observeCondition("multiple_faces", face.count >= 2, tMs, turnIdx);
    }

    if (pose) {
      this.observeCondition(
        "poor_posture",
        answering && pose.valid && pose.slouch,
        tMs,
        turnIdx,
      );
    }

    if (hand) {
      this.observeCondition(
        "fidgeting",
        answering && hand.fidgeting,
        tMs,
        turnIdx,
      );
    }
  }

  finish(tMs: number): VisionDeduction[] {
    for (const [type, pending] of [...this.active.entries()]) {
      this.close(type, Math.max(pending.lastActiveMs, tMs));
    }
    this.pruneSnapshotsToTopK();
    return [...this.items].sort(
      (a, b) => a.markImpact - b.markImpact || a.startMs - b.startMs,
    );
  }
}
