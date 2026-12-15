import { clamp } from "@/lib/utils/math";
import type {
  CoachingDimensionState,
  CoachingState,
  DrillId,
  DrillPreset,
  DrillResult,
  GazeReading,
  PostureReading,
  PresencePointEvent,
  PresencePointsSnapshot,
} from "./types";

export const DEFAULT_DEBOUNCE_MS = 2500;
export const DEFAULT_RECOVERY_MS = 650;

export const DRILL_PRESETS: readonly DrillPreset[] = [
  {
    id: "elevator_pitch",
    title: "30s Elevator Pitch — Eye Contact Lock",
    subtitle: "Keep a natural gaze near the lens while introducing yourself.",
    durationSec: 30,
    focusLabel: "Eye Contact",
    prompt:
      "Introduce yourself, your core craft, and one project you are proud of in 30 seconds.",
  },
  {
    id: "steady_posture",
    title: "45s Steady Posture Hold",
    subtitle: "Maintain level shoulders and upright alignment without slouching.",
    durationSec: 45,
    focusLabel: "Posture Alignment",
    prompt:
      "Walk through a tough problem you solved recently while keeping shoulders relaxed and level.",
  },
  {
    id: "calm_delivery",
    title: "60s Calm Delivery & Hand Control",
    subtitle: "Speak calmly with minimal torso sway and hands away from face.",
    durationSec: 60,
    focusLabel: "Hands & Calmness",
    prompt:
      "Explain a complex concept from your field as if mentoring a new teammate.",
  },
] as const;

export type CoachingStateOptions = {
  debounceMs?: number;
  recoveryMs?: number;
};

type ChannelTracker = {
  status: "aligned" | "drifting";
  deviationMs: number;
  recoveryMs: number;
};

function createChannel(): ChannelTracker {
  return { status: "aligned", deviationMs: 0, recoveryMs: 0 };
}

function stepChannel(
  channel: ChannelTracker,
  isDeviating: boolean,
  dtMs: number,
  debounceMs: number,
  recoveryMsThreshold: number,
): void {
  if (dtMs <= 0) return;
  if (isDeviating) {
    channel.recoveryMs = 0;
    channel.deviationMs += dtMs;
    if (channel.status === "aligned" && channel.deviationMs >= debounceMs) {
      channel.status = "drifting";
    }
  } else if (channel.status === "drifting") {
    channel.recoveryMs += dtMs;
    if (channel.recoveryMs >= recoveryMsThreshold) {
      channel.status = "aligned";
      channel.deviationMs = 0;
      channel.recoveryMs = 0;
    }
  } else {
    // Decay brief glances smoothly so isolated <2.5s glances don't accumulate.
    channel.deviationMs = Math.max(0, channel.deviationMs - dtMs * 1.5);
    channel.recoveryMs = 0;
  }
}

/**
 * Debounced, hysteresis-stabilized coaching state machine.
 * Transitions `aligned` -> `drifting` ONLY after continuous deviation > 2.5s
 * and returns to `aligned` after calm recovery hysteresis.
 */
export class CoachingStateMachine {
  private readonly debounceMs: number;
  private readonly recoveryMs: number;

  private lastTMs: number | null = null;
  private eye = createChannel();
  private posture = createChannel();
  private hands = createChannel();

  constructor(options: CoachingStateOptions = {}) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.recoveryMs = options.recoveryMs ?? DEFAULT_RECOVERY_MS;
  }

  reset(): void {
    this.lastTMs = null;
    this.eye = createChannel();
    this.posture = createChannel();
    this.hands = createChannel();
  }

  update(
    tMs: number,
    gaze: GazeReading,
    posture: PostureReading,
  ): CoachingState {
    const dtMs =
      this.lastTMs === null ? 0 : clamp(tMs - this.lastTMs, 0, 500);
    this.lastTMs = tMs;

    let eyeState: CoachingDimensionState;
    if (!gaze.hasFace) {
      this.eye = createChannel();
      eyeState = {
        status: "inactive",
        deviationMs: 0,
        recoveryMs: 0,
        hint: "Center your face in the frame",
      };
    } else if (gaze.lowConfidence) {
      // Never flag low-confidence / eyeglass glare frames as drifting.
      this.eye.recoveryMs = 0;
      eyeState = {
        status: "low_confidence",
        deviationMs: this.eye.deviationMs,
        recoveryMs: 0,
        hint:
          gaze.lowConfidenceReason === "glare_or_unstable"
            ? "Soft glare detected — angle light slightly away from glasses"
            : "Low lighting — eye tracking paused briefly",
      };
    } else {
      const eyeDeviating = gaze.offCamera || gaze.rapidEyeMovement;
      // Fast eye darting uses a shorter debounce (1.1s) so rapid saccades surface promptly.
      const effectiveEyeDebounce = gaze.rapidEyeMovement
        ? Math.min(this.debounceMs, 1100)
        : this.debounceMs;
      stepChannel(
        this.eye,
        eyeDeviating,
        dtMs,
        effectiveEyeDebounce,
        this.recoveryMs,
      );
      eyeState = {
        status: this.eye.status,
        deviationMs: this.eye.deviationMs,
        recoveryMs: this.eye.recoveryMs,
        hint:
          this.eye.status === "drifting"
            ? gaze.rapidEyeMovement
              ? "Eyes moving too quickly — pause and look steadily at the camera"
              : "Bring your gaze back toward the camera lens"
            : null,
      };
    }

    let postureState: CoachingDimensionState;
    let handsState: CoachingDimensionState;

    if (!posture.valid) {
      this.posture = createChannel();
      this.hands = createChannel();
      postureState = {
        status: "inactive",
        deviationMs: 0,
        recoveryMs: 0,
        hint: "Step slightly back so shoulders are visible",
      };
      handsState = {
        status: "inactive",
        deviationMs: 0,
        recoveryMs: 0,
        hint: null,
      };
    } else {
      const postureDeviating = posture.isSlouching || posture.isTilted;
      stepChannel(
        this.posture,
        postureDeviating,
        dtMs,
        this.debounceMs,
        this.recoveryMs,
      );
      postureState = {
        status: this.posture.status,
        deviationMs: this.posture.deviationMs,
        recoveryMs: this.posture.recoveryMs,
        hint:
          this.posture.status === "drifting"
            ? posture.isSlouching
              ? "Lift chest slightly and sit tall"
              : "Level your shoulders"
            : null,
      };

      const handsDeviating = posture.handNearFace || posture.isFidgeting;
      stepChannel(
        this.hands,
        handsDeviating,
        dtMs,
        this.debounceMs,
        this.recoveryMs,
      );
      handsState = {
        status: this.hands.status,
        deviationMs: this.hands.deviationMs,
        recoveryMs: this.hands.recoveryMs,
        hint:
          this.hands.status === "drifting"
            ? posture.handNearFace
              ? "Rest hands away from your face"
              : "Settle torso sway for a steadier presence"
            : null,
      };
    }

    // Calm composite stability score (0-100).
    // Absence from camera ("inactive") must NOT score 100% — penalize missing presence directly.
    let penalty = 0;
    if (eyeState.status === "inactive") penalty += 40;
    else if (eyeState.status === "drifting") penalty += 30;
    else if (eyeState.status === "aligned") {
      penalty += clamp((eyeState.deviationMs / this.debounceMs) * 12, 0, 12);
    }
    if (postureState.status === "inactive") penalty += 35;
    else if (postureState.status === "drifting") penalty += 30;
    else if (postureState.status === "aligned") {
      penalty += clamp((postureState.deviationMs / this.debounceMs) * 12, 0, 12);
    }
    if (handsState.status === "inactive") penalty += 25;
    else if (handsState.status === "drifting") penalty += 25;
    else if (handsState.status === "aligned") {
      penalty += clamp((handsState.deviationMs / this.debounceMs) * 10, 0, 10);
    }

    return {
      eyeContact: eyeState,
      posture: postureState,
      hands: handsState,
      overallCalmScore: Math.round(clamp(100 - penalty, 0, 100)),
    };
  }
}

/**
 * Collects live practice points from green & red presence signals:
 * - Sustained green signals earn +5 pts per 2s interval (+10 pts for 6s all-green streak)
 * - Active red signals deduct -5 pts (posture/eyes) or -3 pts (hands/fidget), floored at 0
 */
export class PresencePointsTracker {
  private lastTMs: number | null = null;
  private points = 0;
  private greenCount = 0;
  private redCount = 0;
  private allGreenStreakMs = 0;
  private streakAwardMs = 0;
  private nextEventId = 1;
  private recentEvents: PresencePointEvent[] = [];

  private eyeGreenMs = 0;
  private postureGreenMs = 0;
  private handsGreenMs = 0;

  private eyeRedCooldownMs = 0;
  private postureRedCooldownMs = 0;
  private handsRedCooldownMs = 0;
  private prevEyeDrifting = false;
  private prevPostureDrifting = false;
  private prevHandsDrifting = false;

  reset(): void {
    this.lastTMs = null;
    this.points = 0;
    this.greenCount = 0;
    this.redCount = 0;
    this.allGreenStreakMs = 0;
    this.streakAwardMs = 0;
    this.recentEvents = [];
    this.eyeGreenMs = 0;
    this.postureGreenMs = 0;
    this.handsGreenMs = 0;
    this.eyeRedCooldownMs = 0;
    this.postureRedCooldownMs = 0;
    this.handsRedCooldownMs = 0;
    this.prevEyeDrifting = false;
    this.prevPostureDrifting = false;
    this.prevHandsDrifting = false;
  }

  private pushEvent(
    tMs: number,
    delta: number,
    signal: PresencePointEvent["signal"],
    tone: "green" | "red",
    reason: string,
  ): void {
    this.points = Math.max(0, this.points + delta);
    if (tone === "green") this.greenCount += 1;
    else this.redCount += 1;
    this.recentEvents = [
      { id: this.nextEventId++, tMs, delta, signal, tone, reason },
      ...this.recentEvents,
    ].slice(0, 6);
  }

  update(tMs: number, state: CoachingState): PresencePointsSnapshot {
    const dtMs =
      this.lastTMs === null ? 0 : clamp(tMs - this.lastTMs, 0, 500);
    this.lastTMs = tMs;

    if (dtMs > 0) {
      // Posture signal points
      if (state.posture.status === "aligned") {
        this.prevPostureDrifting = false;
        this.postureRedCooldownMs = 0;
        this.postureGreenMs += dtMs;
        if (this.postureGreenMs >= 2000) {
          this.postureGreenMs -= 2000;
          this.pushEvent(tMs, 5, "posture", "green", "Good upright posture");
        }
      } else if (state.posture.status === "drifting") {
        this.postureGreenMs = 0;
        this.postureRedCooldownMs += dtMs;
        if (!this.prevPostureDrifting || this.postureRedCooldownMs >= 3000) {
          this.prevPostureDrifting = true;
          this.postureRedCooldownMs = 0;
          this.pushEvent(
            tMs,
            -5,
            "posture",
            "red",
            state.posture.hint ?? "Incorrect posture",
          );
        }
      }

      // Eye movement signal points
      if (state.eyeContact.status === "aligned") {
        this.prevEyeDrifting = false;
        this.eyeRedCooldownMs = 0;
        this.eyeGreenMs += dtMs;
        if (this.eyeGreenMs >= 2000) {
          this.eyeGreenMs -= 2000;
          this.pushEvent(tMs, 5, "eye", "green", "Steady eye contact");
        }
      } else if (state.eyeContact.status === "drifting") {
        this.eyeGreenMs = 0;
        this.eyeRedCooldownMs += dtMs;
        if (!this.prevEyeDrifting || this.eyeRedCooldownMs >= 3000) {
          this.prevEyeDrifting = true;
          this.eyeRedCooldownMs = 0;
          this.pushEvent(
            tMs,
            -5,
            "eye",
            "red",
            state.eyeContact.hint ?? "Unsteady eye movement",
          );
        }
      }

      // Hands & gestures signal points
      if (state.hands.status === "aligned") {
        this.prevHandsDrifting = false;
        this.handsRedCooldownMs = 0;
        this.handsGreenMs += dtMs;
        if (this.handsGreenMs >= 2000) {
          this.handsGreenMs -= 2000;
          this.pushEvent(tMs, 5, "hands", "green", "Calm hands & movement");
        }
      } else if (state.hands.status === "drifting") {
        this.handsGreenMs = 0;
        this.handsRedCooldownMs += dtMs;
        if (!this.prevHandsDrifting || this.handsRedCooldownMs >= 3000) {
          this.prevHandsDrifting = true;
          this.handsRedCooldownMs = 0;
          this.pushEvent(
            tMs,
            -3,
            "hands",
            "red",
            state.hands.hint ?? "Restless hand movement",
          );
        }
      }

      // All-green streak bonus
      const allGreen =
        state.eyeContact.status === "aligned" &&
        state.posture.status === "aligned" &&
        state.hands.status === "aligned";
      if (allGreen) {
        this.allGreenStreakMs += dtMs;
        this.streakAwardMs += dtMs;
        if (this.streakAwardMs >= 6000) {
          this.streakAwardMs -= 6000;
          this.pushEvent(
            tMs,
            10,
            "streak",
            "green",
            "All signals green streak!",
          );
        }
      } else {
        this.allGreenStreakMs = 0;
        this.streakAwardMs = 0;
      }
    }

    return this.getSnapshot();
  }

  getSnapshot(): PresencePointsSnapshot {
    return {
      points: this.points,
      streakSec: Math.floor(this.allGreenStreakMs / 1000),
      greenCount: this.greenCount,
      redCount: this.redCount,
      recentEvents: this.recentEvents,
    };
  }
}

/**
 * Tracks a timed zero-cost self-coaching micro-drill completely on-device.
 */
export class DrillSessionTracker {
  private readonly preset: DrillPreset;
  private readonly pointsTracker = new PresencePointsTracker();
  private startedAtMs: number | null = null;
  private lastTMs: number | null = null;
  private totalActiveMs = 0;
  private eyeAlignedMs = 0;
  private eyeTrackedMs = 0;
  private postureAlignedMs = 0;
  private postureTrackedMs = 0;
  private handsCalmMs = 0;
  private handsTrackedMs = 0;
  private calmScoreWeightedSum = 0;

  constructor(presetId: DrillId) {
    const found = DRILL_PRESETS.find((p) => p.id === presetId);
    if (!found) {
      throw new Error(`Unknown Mirror Lab drill preset: ${presetId}`);
    }
    this.preset = found;
  }

  getPreset(): DrillPreset {
    return this.preset;
  }

  start(nowMs: number): void {
    this.startedAtMs = nowMs;
    this.lastTMs = nowMs;
    this.pointsTracker.reset();
    this.totalActiveMs = 0;
    this.eyeAlignedMs = 0;
    this.eyeTrackedMs = 0;
    this.postureAlignedMs = 0;
    this.postureTrackedMs = 0;
    this.handsCalmMs = 0;
    this.handsTrackedMs = 0;
    this.calmScoreWeightedSum = 0;
  }

  record(nowMs: number, state: CoachingState): {
    elapsedMs: number;
    remainingMs: number;
    done: boolean;
  } {
    if (this.startedAtMs === null) {
      this.start(nowMs);
    }
    this.pointsTracker.update(nowMs, state);
    const dtMs =
      this.lastTMs === null ? 0 : clamp(nowMs - this.lastTMs, 0, 500);
    this.lastTMs = nowMs;

    if (dtMs > 0) {
      this.totalActiveMs += dtMs;
      this.calmScoreWeightedSum += state.overallCalmScore * dtMs;

      // Count "inactive" (nobody visible on camera) against tracked denominator;
      // exclude only transient "low_confidence" glare frames.
      if (state.eyeContact.status !== "low_confidence") {
        this.eyeTrackedMs += dtMs;
        if (state.eyeContact.status === "aligned") this.eyeAlignedMs += dtMs;
      }

      if (state.posture.status !== "low_confidence") {
        this.postureTrackedMs += dtMs;
        if (state.posture.status === "aligned") this.postureAlignedMs += dtMs;
      }

      if (state.hands.status !== "low_confidence") {
        this.handsTrackedMs += dtMs;
        if (state.hands.status === "aligned") this.handsCalmMs += dtMs;
      }
    }

    const elapsedMs = Math.max(0, nowMs - (this.startedAtMs ?? nowMs));
    const targetMs = this.preset.durationSec * 1000;
    const remainingMs = Math.max(0, targetMs - elapsedMs);
    return {
      elapsedMs,
      remainingMs,
      done: elapsedMs >= targetMs,
    };
  }

  finalize(nowMs: number): DrillResult {
    const elapsedMs =
      this.startedAtMs === null ? 0 : Math.max(0, nowMs - this.startedAtMs);
    const targetMs = this.preset.durationSec * 1000;
    const completed = elapsedMs >= targetMs * 0.98;

    const eyeAlignedPct =
      this.eyeTrackedMs > 0
        ? Math.round((this.eyeAlignedMs / this.eyeTrackedMs) * 100)
        : 0;
    const postureAlignedPct =
      this.postureTrackedMs > 0
        ? Math.round((this.postureAlignedMs / this.postureTrackedMs) * 100)
        : 0;
    const handsCalmPct =
      this.handsTrackedMs > 0
        ? Math.round((this.handsCalmMs / this.handsTrackedMs) * 100)
        : 0;
    const calmStabilityScore =
      this.totalActiveMs > 0
        ? Math.round(this.calmScoreWeightedSum / this.totalActiveMs)
        : 0;

    let summaryTip =
      "Strong, grounded presence — you are ready to take this baseline into a practice interview.";
    if (eyeAlignedPct === 0 && postureAlignedPct === 0) {
      summaryTip =
        "No one was detected on camera during this drill — step into frame and try again.";
    } else if (eyeAlignedPct < 75) {
      summaryTip =
        "Try glancing back toward the camera lens at the end of each key sentence.";
    } else if (postureAlignedPct < 75) {
      summaryTip =
        "Relax your shoulders back and raise your screen slightly so your chin stays level.";
    } else if (handsCalmPct < 75) {
      summaryTip =
        "Anchor your hands near desk height between points to reduce restless movement.";
    }

    return {
      presetId: this.preset.id,
      title: this.preset.title,
      durationSec: this.preset.durationSec,
      elapsedMs: Math.round(elapsedMs),
      completed,
      eyeAlignedPct,
      postureAlignedPct,
      handsCalmPct,
      calmStabilityScore,
      pointsEarned: this.pointsTracker.getSnapshot().points,
      summaryTip,
    };
  }
}
