import { describe, expect, it } from "vitest";
import {
  CALIBRATION_DURATION_MS,
  CalibrationCollector,
  CoachingStateMachine,
  DEFAULT_DEBOUNCE_MS,
  DrillSessionTracker,
  GazeTracker,
  LEFT_IRIS_INDEX,
  POSE_INDEX,
  PostureTracker,
  PresencePointsTracker,
  RIGHT_IRIS_INDEX,
  clearCalibration,
  computeBlendshapeGazeVector,
  computeCoverTransform,
  extractHeadPoseFromMatrix,
  loadCalibration,
  projectDirectionVector,
  projectLandmark,
  saveCalibration,
  toPreInterviewCalibration,
  type MirrorLabCalibration,
  type NormalizedLandmark,
  type RawFaceFrame,
  type RawPoseFrame,
} from "@/lib/vision/mirrorLab";

function makeRotationMatrix(yawDeg = 0, pitchDeg = 0, rollDeg = 0): number[] {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const r = (rollDeg * Math.PI) / 180;

  // Build matrix consistent with extractHeadPoseFromMatrix:
  // yaw = atan2(m[8], m[10]), pitch = asin(-m[9]), roll = atan2(m[1], m[5])
  const m = new Array<number>(16).fill(0);
  m[0] = Math.cos(r);
  m[1] = Math.sin(r);
  m[5] = Math.cos(r);
  m[8] = Math.sin(y) * Math.cos(p);
  m[9] = -Math.sin(p);
  m[10] = Math.cos(y) * Math.cos(p);
  m[15] = 1;
  return m;
}

function makeFaceFrame(overrides?: {
  blendshapes?: Record<string, number>;
  yawDeg?: number;
  pitchDeg?: number;
  rollDeg?: number;
  confidence?: number;
  irisLeft?: NormalizedLandmark;
  irisRight?: NormalizedLandmark;
}): RawFaceFrame {
  const landmarks: NormalizedLandmark[] = Array.from({ length: 478 }, () => ({
    x: 0.5,
    y: 0.45,
    z: 0,
  }));
  landmarks[LEFT_IRIS_INDEX] = overrides?.irisLeft ?? { x: 0.44, y: 0.42 };
  landmarks[RIGHT_IRIS_INDEX] = overrides?.irisRight ?? { x: 0.56, y: 0.42 };

  return {
    landmarks,
    blendshapes: overrides?.blendshapes ?? {},
    matrix: makeRotationMatrix(
      overrides?.yawDeg ?? 0,
      overrides?.pitchDeg ?? 0,
      overrides?.rollDeg ?? 0,
    ),
    confidence: overrides?.confidence ?? 0.95,
  };
}

function makePoseFrame(overrides?: {
  nose?: NormalizedLandmark;
  leftEar?: NormalizedLandmark;
  rightEar?: NormalizedLandmark;
  leftShoulder?: NormalizedLandmark;
  rightShoulder?: NormalizedLandmark;
  leftElbow?: NormalizedLandmark;
  rightElbow?: NormalizedLandmark;
  leftWrist?: NormalizedLandmark;
  rightWrist?: NormalizedLandmark;
}): RawPoseFrame {
  const landmarks: NormalizedLandmark[] = Array.from({ length: 33 }, () => ({
    x: 0.5,
    y: 0.5,
    visibility: 0.95,
  }));
  landmarks[POSE_INDEX.NOSE] = overrides?.nose ?? {
    x: 0.5,
    y: 0.42,
    visibility: 0.98,
  };
  landmarks[POSE_INDEX.LEFT_EAR] = overrides?.leftEar ?? {
    x: 0.43,
    y: 0.43,
    visibility: 0.95,
  };
  landmarks[POSE_INDEX.RIGHT_EAR] = overrides?.rightEar ?? {
    x: 0.57,
    y: 0.43,
    visibility: 0.95,
  };
  landmarks[POSE_INDEX.LEFT_SHOULDER] = overrides?.leftShoulder ?? {
    x: 0.34,
    y: 0.62,
    visibility: 0.98,
  };
  landmarks[POSE_INDEX.RIGHT_SHOULDER] = overrides?.rightShoulder ?? {
    x: 0.66,
    y: 0.62,
    visibility: 0.98,
  };
  landmarks[POSE_INDEX.LEFT_ELBOW] = overrides?.leftElbow ?? {
    x: 0.28,
    y: 0.82,
    visibility: 0.9,
  };
  landmarks[POSE_INDEX.RIGHT_ELBOW] = overrides?.rightElbow ?? {
    x: 0.72,
    y: 0.82,
    visibility: 0.9,
  };
  landmarks[POSE_INDEX.LEFT_WRIST] = overrides?.leftWrist ?? {
    x: 0.3,
    y: 0.95,
    visibility: 0.9,
  };
  landmarks[POSE_INDEX.RIGHT_WRIST] = overrides?.rightWrist ?? {
    x: 0.7,
    y: 0.95,
    visibility: 0.9,
  };
  return { landmarks };
}

describe("Mirror Lab Phase 1 — Gaze & Head-Pose Math", () => {
  it("extracts yaw, pitch, and roll from a 4x4 facial transformation matrix", () => {
    const pose = extractHeadPoseFromMatrix(makeRotationMatrix(18, -12, 6));
    expect(pose.yaw).toBeCloseTo(18, 1);
    expect(pose.pitch).toBeCloseTo(-12, 1);
    expect(pose.roll).toBeCloseTo(6, 1);
  });

  it("computes horizontal and vertical gaze vectors from MediaPipe blendshapes", () => {
    const rightGaze = computeBlendshapeGazeVector({
      eyeLookInLeft: 0.7,
      eyeLookOutLeft: 0.0,
      eyeLookInRight: 0.0,
      eyeLookOutRight: 0.7,
      eyeLookUpLeft: 0.0,
      eyeLookUpRight: 0.0,
      eyeLookDownLeft: 0.1,
      eyeLookDownRight: 0.1,
      eyeBlinkLeft: 0.05,
      eyeBlinkRight: 0.05,
    });
    expect(rightGaze.gazeX).toBeCloseTo(0.7, 3);
    expect(rightGaze.gazeY).toBeCloseTo(-0.1, 3);
    expect(rightGaze.isBlinking).toBe(false);
  });

  it("suppresses blink frames and holds previous gaze state without false off-gaze", () => {
    const tracker = new GazeTracker({ emaAlpha: 0.3 });

    const baselineFrame = tracker.update(makeFaceFrame());
    expect(baselineFrame.offCamera).toBe(false);
    expect(baselineFrame.isBlinking).toBe(false);

    // During blink, MediaPipe eyeLookDown often spikes — blink guard must freeze previous state.
    const blinkFrame = tracker.update(
      makeFaceFrame({
        blendshapes: {
          eyeBlinkLeft: 0.82,
          eyeBlinkRight: 0.79,
          eyeLookDownLeft: 0.9,
          eyeLookDownRight: 0.9,
        },
        pitchDeg: -22,
      }),
    );

    expect(blinkFrame.isBlinking).toBe(true);
    expect(blinkFrame.offCamera).toBe(false);
    expect(blinkFrame.smoothedGazeY).toBeCloseTo(baselineFrame.smoothedGazeY, 4);
  });

  it("applies EMA smoothing to avoid single-frame indicator jitter", () => {
    const tracker = new GazeTracker({ emaAlpha: 0.3 });
    tracker.update(makeFaceFrame());

    const step1 = tracker.update(
      makeFaceFrame({
        blendshapes: { eyeLookInLeft: 0.8, eyeLookOutRight: 0.8 },
      }),
    );
    // 0.3 * 0.8 + 0.7 * 0 = 0.24
    expect(step1.smoothedGazeX).toBeCloseTo(0.24, 3);

    const step2 = tracker.update(
      makeFaceFrame({
        blendshapes: { eyeLookInLeft: 0.8, eyeLookOutRight: 0.8 },
      }),
    );
    // 0.3 * 0.8 + 0.7 * 0.24 = 0.408
    expect(step2.smoothedGazeX).toBeCloseTo(0.408, 3);
  });

  it("emits low_confidence on glare/asymmetric eye signals instead of false off-gaze", () => {
    const tracker = new GazeTracker();
    tracker.update(makeFaceFrame());

    // Simulate contradictory left/right eye blendshape glare over 2 frames.
    const glareShapes = {
      eyeLookInLeft: 0.9,
      eyeLookOutLeft: 0,
      eyeLookInRight: 0.9,
      eyeLookOutRight: 0,
    };
    tracker.update(makeFaceFrame({ blendshapes: glareShapes }));
    const reading = tracker.update(makeFaceFrame({ blendshapes: glareShapes }));

    expect(reading.lowConfidence).toBe(true);
    expect(reading.lowConfidenceReason).toBe("glare_or_unstable");
    expect(reading.offCamera).toBe(false);
  });
});

describe("Mirror Lab Phase 1 — Posture & Gesture Math", () => {
  it("detects shoulder tilt and forward slouch relative to baseline", () => {
    const tracker = new PostureTracker();
    const upright = tracker.update(makePoseFrame(), 1000);
    expect(upright.valid).toBe(true);
    expect(upright.isSlouching).toBe(false);
    expect(upright.isTilted).toBe(false);

    // Tilt shoulders sharply (~16 degrees).
    const tilted = tracker.update(
      makePoseFrame({
        leftShoulder: { x: 0.34, y: 0.57, visibility: 0.95 },
        rightShoulder: { x: 0.66, y: 0.67, visibility: 0.95 },
      }),
      1100,
    );
    expect(tilted.isTilted).toBe(true);
    expect(Math.abs(tilted.shoulderTiltDeg)).toBeGreaterThan(10);

    // Slouch forward: ears drop close to shoulder line.
    const calibration: MirrorLabCalibration = {
      version: 1,
      capturedAt: new Date().toISOString(),
      durationMs: 3000,
      sampleCount: 30,
      gaze: {
        gazeX0: 0,
        gazeY0: 0,
        yaw0: 0,
        pitch0: 0,
        roll0: 0,
        lookInLeft0: 0,
        lookOutLeft0: 0,
        lookInRight0: 0,
        lookOutRight0: 0,
        lookUp0: 0,
        lookDown0: 0,
      },
      posture: {
        shoulderMidX0: 0.5,
        shoulderMidY0: 0.62,
        shoulderWidth0: 0.32,
        neckRatio0: upright.neckRatio,
        shoulderTilt0: 0,
      },
    };

    const slouched = tracker.update(
      makePoseFrame({
        leftEar: { x: 0.43, y: 0.55, visibility: 0.95 },
        rightEar: { x: 0.57, y: 0.55, visibility: 0.95 },
        nose: { x: 0.5, y: 0.55, visibility: 0.95 },
      }),
      1200,
      calibration,
    );
    expect(slouched.isSlouching).toBe(true);
    expect(slouched.slouchRatio).toBeLessThan(0.8);
  });

  it("detects hand-near-face proximity strictly from Pose wrist landmarks (15, 16)", () => {
    const tracker = new PostureTracker();
    const calm = tracker.update(makePoseFrame(), 1000);
    expect(calm.handNearFace).toBe(false);

    const touching = tracker.update(
      makePoseFrame({
        rightWrist: { x: 0.54, y: 0.46, visibility: 0.95 },
      }),
      1100,
    );
    expect(touching.handNearFace).toBe(true);
    expect(touching.rightWristNearFace).toBe(true);
    expect(touching.leftWristNearFace).toBe(false);
  });

  it("detects excessive torso sway / fidgeting velocity", () => {
    const tracker = new PostureTracker();
    let latest = tracker.update(makePoseFrame(), 0);
    for (let i = 1; i <= 12; i++) {
      const shift = i % 2 === 0 ? 0.1 : -0.1;
      latest = tracker.update(
        makePoseFrame({
          leftShoulder: { x: 0.34 + shift, y: 0.62, visibility: 0.95 },
          rightShoulder: { x: 0.66 + shift, y: 0.62, visibility: 0.95 },
        }),
        i * 100,
      );
    }
    expect(latest.isFidgeting).toBe(true);
    expect(latest.torsoSwayVelocity).toBeGreaterThan(0.38);
  });
});

describe("Mirror Lab Phase 1 — Calibration Collector & Persistence", () => {
  it("averages 3s baseline while dropping blink and low-confidence outlier frames", () => {
    const gazeTracker = new GazeTracker({ emaAlpha: 1 });
    const postureTracker = new PostureTracker();
    const collector = new CalibrationCollector(CALIBRATION_DURATION_MS, 3);

    collector.start(1000);

    // 10 valid frames at yaw ~ 4 deg, gazeX ~ 0.1
    for (let i = 0; i < 10; i++) {
      const g = gazeTracker.update(
        makeFaceFrame({
          yawDeg: 4,
          pitchDeg: -2,
          blendshapes: { eyeLookInLeft: 0.1, eyeLookOutRight: 0.1 },
        }),
      );
      const p = postureTracker.update(makePoseFrame(), 1000 + i * 250);
      expect(collector.addFrame(g, p)).toBe(true);
    }

    // Blink frame must be dropped.
    const blinkGaze = gazeTracker.update(
      makeFaceFrame({
        yawDeg: 35,
        blendshapes: { eyeBlinkLeft: 0.9, eyeLookDownLeft: 0.9 },
      }),
    );
    const pBlink = postureTracker.update(makePoseFrame(), 3600);
    expect(collector.addFrame(blinkGaze, pBlink)).toBe(false);

    // Low confidence frame must be dropped.
    const lowConfGaze = gazeTracker.update(
      makeFaceFrame({ confidence: 0.2, yawDeg: -40 }),
    );
    expect(collector.addFrame(lowConfGaze, pBlink)).toBe(false);

    expect(collector.isComplete(4000)).toBe(true);
    const cal = collector.finalize(4000);
    expect(cal).not.toBeNull();
    expect(cal!.sampleCount).toBe(10);
    expect(cal!.gaze.yaw0).toBeCloseTo(4, 1);
    expect(cal!.gaze.pitch0).toBeCloseTo(-2, 1);
    expect(cal!.gaze.gazeX0).toBeCloseTo(0.1, 2);

    // Verify storage round-trip & pre-interview export.
    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    };
    expect(saveCalibration(cal!, storage)).toBe(true);
    const loaded = loadCalibration(storage);
    expect(loaded?.gaze.yaw0).toBeCloseTo(4, 1);

    const exported = toPreInterviewCalibration(loaded!);
    expect(exported.gaze.yaw0).toBeCloseTo(4, 1);
    expect(exported.gaze.blendshapeYaw0).toBeCloseTo(0.1, 2);
    expect(exported.posture.shoulderWidth0).toBeGreaterThan(0.2);

    clearCalibration(storage);
    expect(loadCalibration(storage)).toBeNull();
  });
});

describe("Mirror Lab Phase 1 — Debounced Coaching State Machine & Drills", () => {
  it("ignores < 2.5s glances, flips to drifting after 2.5s, and recovers with hysteresis", () => {
    const gazeTracker = new GazeTracker({ emaAlpha: 1 });
    const postureTracker = new PostureTracker();
    const sm = new CoachingStateMachine({
      debounceMs: DEFAULT_DEBOUNCE_MS,
      recoveryMs: 600,
    });

    const centeredGaze = gazeTracker.update(makeFaceFrame());
    const offGaze = gazeTracker.update(makeFaceFrame({ yawDeg: 28 }));
    const uprightPose = postureTracker.update(makePoseFrame(), 0);

    // Seed at t = 0
    let state = sm.update(0, centeredGaze, uprightPose);
    expect(state.eyeContact.status).toBe("aligned");

    // 2.0s off-camera glance — must stay aligned.
    for (let t = 200; t <= 2000; t += 200) {
      state = sm.update(t, offGaze, uprightPose);
    }
    expect(state.eyeContact.status).toBe("aligned");

    // Brief recovery decays deviation.
    for (let t = 2200; t <= 3600; t += 200) {
      state = sm.update(t, centeredGaze, uprightPose);
    }
    expect(state.eyeContact.deviationMs).toBe(0);

    // Sustained 2.6s off-camera gaze — flips to drifting!
    for (let t = 3800; t <= 6400; t += 200) {
      state = sm.update(t, offGaze, uprightPose);
    }
    expect(state.eyeContact.status).toBe("drifting");

    // Single 200ms centered frame must NOT immediately clear drifting (hysteresis).
    state = sm.update(6600, centeredGaze, uprightPose);
    expect(state.eyeContact.status).toBe("drifting");

    // After 600ms centered, smoothly recovers to aligned.
    state = sm.update(6800, centeredGaze, uprightPose);
    state = sm.update(7000, centeredGaze, uprightPose);
    state = sm.update(7200, centeredGaze, uprightPose);
    expect(state.eyeContact.status).toBe("aligned");
  });

  it("accumulates drill alignment percentages accurately", () => {
    const gazeTracker = new GazeTracker({ emaAlpha: 1 });
    const postureTracker = new PostureTracker();
    const sm = new CoachingStateMachine({ debounceMs: 1000, recoveryMs: 200 });
    const drill = new DrillSessionTracker("elevator_pitch");

    const centered = gazeTracker.update(makeFaceFrame());
    const upright = postureTracker.update(makePoseFrame(), 0);

    drill.start(0);
    for (let t = 500; t <= 30000; t += 500) {
      const state = sm.update(t, centered, upright);
      drill.record(t, state);
    }
    const result = drill.finalize(30000);
    expect(result.completed).toBe(true);
    expect(result.eyeAlignedPct).toBe(100);
    expect(result.postureAlignedPct).toBe(100);
    expect(result.calmStabilityScore).toBeGreaterThanOrEqual(95);
    expect(result.pointsEarned).toBeGreaterThan(0);
  });

  it("detects rapid eye movement and tracks green/red presence points cleanly", () => {
    const gazeTracker = new GazeTracker({ emaAlpha: 1 });
    const postureTracker = new PostureTracker();
    const sm = new CoachingStateMachine({ debounceMs: 2500, recoveryMs: 400 });
    const points = new PresencePointsTracker();

    const upright = postureTracker.update(makePoseFrame(), 0);
    let lastGaze = gazeTracker.update(makeFaceFrame(), null, 0);
    let state = sm.update(0, lastGaze, upright);
    points.update(0, state);

    // 6.5s of steady green posture + eyes + hands earns points + streak bonus.
    for (let t = 500; t <= 6500; t += 500) {
      lastGaze = gazeTracker.update(makeFaceFrame(), null, t);
      state = sm.update(t, lastGaze, upright);
      points.update(t, state);
    }
    const greenSnap = points.getSnapshot();
    expect(greenSnap.points).toBeGreaterThanOrEqual(45);
    expect(greenSnap.greenCount).toBeGreaterThan(0);
    expect(greenSnap.redCount).toBe(0);

    // Rapid left-right eye darting triggers rapidEyeMovement and a red point deduction.
    let rapidDetected = false;
    for (let t = 6700; t <= 8500; t += 200) {
      const side = Math.floor(t / 200) % 2 === 0 ? 0.8 : -0.8;
      lastGaze = gazeTracker.update(
        makeFaceFrame({
          blendshapes: {
            eyeLookInLeft: Math.max(0, side),
            eyeLookOutLeft: Math.max(0, -side),
            eyeLookOutRight: Math.max(0, side),
            eyeLookInRight: Math.max(0, -side),
          },
        }),
        null,
        t,
      );
      if (lastGaze.rapidEyeMovement) rapidDetected = true;
      state = sm.update(t, lastGaze, upright);
      points.update(t, state);
    }
    expect(rapidDetected).toBe(true);
    expect(state.eyeContact.status).toBe("drifting");
    expect(points.getSnapshot().redCount).toBeGreaterThan(0);
  });
});

describe("Mirror Lab Phase 1 — Object-Cover Coordinate Projection", () => {
  it("projects normalized coordinates accurately under aspect-ratio crop and horizontal mirror", () => {
    // 16:9 source (1280x720) rendered into square 400x400 viewport via object-cover:
    // scale = 400 / 720 = 0.5555..., drawnHeight = 400, drawnWidth = 711.11..., offsetX = -155.55...
    const transform = computeCoverTransform(1280, 720, 400, 400);
    expect(transform.drawnHeight).toBeCloseTo(400, 2);
    expect(transform.offsetY).toBeCloseTo(0, 2);
    expect(transform.offsetX).toBeLessThan(0);

    // Center point (0.5, 0.5) maps to exact viewport center (200, 200) whether mirrored or not.
    const centerMirrored = projectLandmark({ x: 0.5, y: 0.5 }, transform, true);
    const centerRaw = projectLandmark({ x: 0.5, y: 0.5 }, transform, false);
    expect(centerMirrored.x).toBeCloseTo(200, 2);
    expect(centerMirrored.y).toBeCloseTo(200, 2);
    expect(centerRaw.x).toBeCloseTo(200, 2);

    // Off-center point x = 0.35 in unmirrored video appears mirrored at x = 0.65 (> 200px).
    const offMirrored = projectLandmark({ x: 0.35, y: 0.25 }, transform, true);
    const offRaw = projectLandmark({ x: 0.35, y: 0.25 }, transform, false);
    expect(offMirrored.x).toBeGreaterThan(200);
    expect(offRaw.x).toBeLessThan(200);
    expect(offMirrored.x + offRaw.x).toBeCloseTo(400, 2);
    expect(offMirrored.y).toBeCloseTo(100, 2);

    // Direction vector flips horizontal component when mirrored.
    const vec = projectDirectionVector(0.6, -0.3, true);
    expect(vec.dx).toBeCloseTo(-0.6, 4);
    expect(vec.dy).toBeCloseTo(-0.3, 4);
  });
});
