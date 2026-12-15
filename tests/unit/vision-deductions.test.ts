import { describe, expect, it, vi } from "vitest";
import {
  LIVE_VISION_FPS_TARGET,
  MAX_DEDUCTION_SNAPSHOTS,
} from "@/lib/config/constants";
import {
  calibrateGaze,
  defaultCalibration,
  FeatureExtractor,
  type FaceFeatures,
  type FrameFeatures,
} from "@/lib/vision/features";
import {
  computeDeductionClipWindow,
  computeMarkImpact,
  VisionDeductionTracker,
} from "@/lib/vision/deductions";

const identityMatrix = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
];

function yawMatrix(deg: number) {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [
    c, 0, -s, 0,
    0, 1, 0, 0,
    s, 0, c, 0,
    0, 0, 0, 1,
  ];
}

const dummyPoints = [
  { x: 0.35, y: 0.25 },
  { x: 0.65, y: 0.65 },
];

describe("Vision module overhaul (Phase 4)", () => {
  it("throttles live interview inference targets to 5-8 FPS (never 60 FPS)", () => {
    expect(LIVE_VISION_FPS_TARGET.face).toBeGreaterThanOrEqual(5);
    expect(LIVE_VISION_FPS_TARGET.face).toBeLessThanOrEqual(8);
    expect(LIVE_VISION_FPS_TARGET.pose).toBeGreaterThanOrEqual(5);
    expect(LIVE_VISION_FPS_TARGET.pose).toBeLessThanOrEqual(8);
    expect(LIVE_VISION_FPS_TARGET.hand).toBeGreaterThanOrEqual(5);
    expect(LIVE_VISION_FPS_TARGET.hand).toBeLessThanOrEqual(8);
  });

  it("ignores blink frames whenever eyeBlinkLeft > 0.5 or eyeBlinkRight > 0.5", () => {
    const extractor = new FeatureExtractor();
    // Extreme off-camera blendshape values, but user is blinking -> must be ignored
    const blinkLeft = extractor.face(
      [
        {
          points: dummyPoints,
          matrix: identityMatrix,
          shapes: {
            eyeBlinkLeft: 0.65,
            eyeBlinkRight: 0.1,
            eyeLookInLeft: 0.9,
            eyeLookOutRight: 0.9,
          },
        },
      ],
      16 / 9,
      1000,
      defaultCalibration.gaze,
    );
    expect(blinkLeft.isBlinking).toBe(true);
    expect(blinkLeft.eyeContact).toBe(true);
    expect(blinkLeft.gazeYaw).toBe(0);

    const blinkRight = extractor.face(
      [
        {
          points: dummyPoints,
          matrix: identityMatrix,
          shapes: {
            eyeBlinkLeft: 0.1,
            eyeBlinkRight: 0.55,
            eyeLookOutLeft: 0.9,
            eyeLookInRight: 0.9,
          },
        },
      ],
      16 / 9,
      1200,
      defaultCalibration.gaze,
    );
    expect(blinkRight.isBlinking).toBe(true);
    expect(blinkRight.eyeContact).toBe(true);
  });

  it("calibrates personal 3-second gaze baseline (filtering blinks) and evaluates live gaze relative to it", () => {
    const extractor = new FeatureExtractor();
    // Suppose candidate's webcam is slightly offset: head yaw = +12 deg, slight upward gaze blendshape
    const calFrames: FaceFeatures[] = [];
    for (let t = 0; t < 3000; t += 200) {
      const isBlinkFrame = t === 1000;
      calFrames.push(
        extractor.face(
          [
            {
              points: dummyPoints,
              matrix: yawMatrix(12),
              shapes: {
                eyeBlinkLeft: isBlinkFrame ? 0.8 : 0.05,
                eyeBlinkRight: isBlinkFrame ? 0.8 : 0.05,
                eyeLookInLeft: 0.25,
                eyeLookOutLeft: 0.05,
                eyeLookInRight: 0.05,
                eyeLookOutRight: 0.25,
                eyeLookUpLeft: 0.15,
                eyeLookUpRight: 0.15,
                eyeLookDownLeft: 0.05,
                eyeLookDownRight: 0.05,
              },
            },
          ],
          16 / 9,
          t,
          defaultCalibration.gaze,
        ),
      );
    }
    const baseline = calibrateGaze(calFrames);
    expect(baseline).not.toBeNull();
    expect(baseline!.yaw0).toBeCloseTo(12, 0);
    expect(baseline!.blendshapeYaw0).toBeCloseTo(0.2, 2);
    expect(baseline!.calibratedDurationMs).toBe(3000);

    // Live frame at candidate's personal calibrated posture => eyeContact MUST be true
    const onBaseline = extractor.face(
      [
        {
          points: dummyPoints,
          matrix: yawMatrix(12),
          shapes: {
            eyeLookInLeft: 0.25,
            eyeLookOutLeft: 0.05,
            eyeLookInRight: 0.05,
            eyeLookOutRight: 0.25,
            eyeLookUpLeft: 0.15,
            eyeLookUpRight: 0.15,
            eyeLookDownLeft: 0.05,
            eyeLookDownRight: 0.05,
          },
        },
      ],
      16 / 9,
      5000,
      baseline!,
    );
    expect(onBaseline.eyeContact).toBe(true);
    expect(Math.abs(onBaseline.gazeYaw)).toBeLessThan(1);

    // Looking far away from calibrated baseline => eyeContact MUST be false
    const offBaseline = extractor.face(
      [
        {
          points: dummyPoints,
          matrix: yawMatrix(12),
          shapes: {
            eyeLookInLeft: 0.85,
            eyeLookOutLeft: 0,
            eyeLookInRight: 0,
            eyeLookOutRight: 0.85,
            eyeLookUpLeft: 0.1,
            eyeLookUpRight: 0.1,
            eyeLookDownLeft: 0,
            eyeLookDownRight: 0,
          },
        },
      ],
      16 / 9,
      5200,
      baseline!,
    );
    expect(offBaseline.eyeContact).toBe(false);
    expect(Math.abs(offBaseline.gazeYaw)).toBeGreaterThan(15);
  });

  it("ignores < 2.5s glances, ignores blink interruptions, and triggers exact deduction after > 3s off-gaze", () => {
    const thresholdReached = vi.fn();
    const tracker = new VisionDeductionTracker({
      thresholdMs: 3000,
      callbacks: { onThresholdReached: thresholdReached },
    });

    const mkFrame = (
      tMs: number,
      eyeContact: boolean,
      isBlinking = false,
    ): FrameFeatures => ({
      tMs,
      state: "L",
      turnIdx: 1,
      face: {
        yaw: 0,
        pitch: 0,
        roll: 0,
        count: 1,
        box: { left: 0.3, right: 0.7, top: 0.2, bottom: 0.7 },
        h: 0.5,
        ev: 0,
        gazeBlendX: eyeContact ? 0 : 0.8,
        gazeBlendY: 0,
        isBlinking,
        eyeBlinkLeft: isBlinking ? 0.8 : 0,
        eyeBlinkRight: isBlinking ? 0.8 : 0,
        gazeYaw: eyeContact ? 0 : 28,
        gazePitch: 0,
        eyeContact,
        blinkAt: null,
        nod: false,
        smile: 0,
        browTension: 0,
        lipPress: 0,
        jawOpen: 0,
        expression: [],
        points: dummyPoints,
      },
    });

    // Brief 2.2s glance away -> MUST NOT trigger a deduction
    for (let t = 1000; t <= 3200; t += 200) {
      tracker.update(mkFrame(t, false));
    }
    tracker.update(mkFrame(3400, true));
    expect(tracker.deductions).toHaveLength(0);
    expect(thresholdReached).not.toHaveBeenCalled();

    // Sustained 4.0s off-gaze with a blink frame in the middle -> MUST trigger exactly 1 deduction
    for (let t = 5000; t <= 9000; t += 200) {
      tracker.update(mkFrame(t, false, t === 6400));
    }
    tracker.update(mkFrame(9200, true));

    expect(thresholdReached).toHaveBeenCalledTimes(1);
    expect(tracker.deductions).toHaveLength(1);
    expect(tracker.deductions[0]).toMatchObject({
      type: "gaze_aversion",
      startMs: 5000,
      endMs: 9000,
      durationMs: 4000,
      turnIdx: 1,
      markImpact: computeMarkImpact("gaze_aversion", 4000),
    });
  });

  it("caps freeze-frame snapshots to top 5 highest-impact deductions and computes exact video seek window", () => {
    const tracker = new VisionDeductionTracker({ thresholdMs: 3000 });
    const mkPosture = (tMs: number, slouch: boolean): FrameFeatures => ({
      tMs,
      state: "L",
      turnIdx: 1,
      pose: {
        valid: true,
        mid: { x: 0.5, y: 0.5 },
        sw: 0.4,
        tilt: 0,
        neckRatio: slouch ? 0.4 : 0.7,
        slouch,
        leanRatio: 1,
        swayStd: 0,
        armsCrossed: false,
        points: [],
      },
    });

    // Create 7 deductions of increasing duration and attach a snapshot to every one
    let cursor = 1000;
    for (let i = 0; i < 7; i++) {
      const dur = 3500 + i * 1000;
      tracker.update(mkPosture(cursor, true));
      tracker.update(mkPosture(cursor + dur, true));
      tracker.update(mkPosture(cursor + dur + 200, false));
      const created = tracker.deductions.at(-1)!;
      tracker.attachSnapshot(created.id, `u/s/snapshots/${created.id}.jpg`);
      cursor += dur + 1000;
    }

    const final = tracker.finish(cursor);
    const withSnaps = final.filter((d) => Boolean(d.snapshotPath));
    expect(withSnaps).toHaveLength(MAX_DEDUCTION_SNAPSHOTS);

    // Verify report clip player seek & auto-pause math
    expect(computeDeductionClipWindow({ startMs: 12000, endMs: 16500 })).toEqual({
      clipStartMs: 10000,
      clipEndMs: 16500,
      seekSeconds: 10,
      pauseAtSeconds: 16.5,
    });
    // Clamps to 0 when startMs < 2000
    expect(computeDeductionClipWindow({ startMs: 1200, endMs: 4500 })).toEqual({
      clipStartMs: 0,
      clipEndMs: 4500,
      seekSeconds: 0,
      pauseAtSeconds: 4.5,
    });
  });
});
