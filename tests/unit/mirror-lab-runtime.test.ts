import { describe, expect, it, vi } from "vitest";
import {
  CoachingStateMachine,
  DEFAULT_FACE_MODEL_PATH,
  DEFAULT_POSE_MODEL_PATH,
  DEFAULT_WASM_ROOT,
  GazeTracker,
  MirrorLabRuntime,
  PostureTracker,
  createSyntheticLandmarkFrame,
  loadDualLandmarkers,
  type FaceLandmarkerLike,
  type MirrorLabRawFrame,
  type PoseLandmarkerLike,
  type RuntimeTelemetry,
} from "@/lib/vision/mirrorLab";
import { runWithQuietMediaPipeInfo } from "@/lib/vision/mediapipeLogs";

function makeFakeDoc(initiallyHidden = false) {
  let hidden = initiallyHidden;
  const listeners = new Set<() => void>();
  return {
    get hidden() {
      return hidden;
    },
    setHidden(next: boolean) {
      hidden = next;
      for (const fn of listeners) fn();
    },
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === "visibilitychange" && typeof fn === "function") {
        listeners.add(fn as () => void);
      }
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === "visibilitychange" && typeof fn === "function") {
        listeners.delete(fn as () => void);
      }
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

describe("Mirror Lab Phase 2 — Dual Landmarker Loader & Runtime", () => {
  it("falls back automatically from GPU to CPU delegate when GPU init fails", async () => {
    const faceCloseGpu = vi.fn();
    const faceCloseCpu = vi.fn();
    const poseCloseCpu = vi.fn();
    const delegatesTried: string[] = [];

    const createFileset = vi.fn(async () => ({ wasm: true }));
    const createFace = vi.fn(async (_fs: unknown, cfg: Record<string, unknown>) => {
      const base = cfg.baseOptions as { delegate: string; modelAssetPath: string };
      delegatesTried.push(`face:${base.delegate}`);
      expect(cfg.runningMode).toBe("VIDEO");
      expect(cfg.outputFaceBlendshapes).toBe(true);
      expect(cfg.outputFacialTransformationMatrixes).toBe(true);
      expect(base.modelAssetPath).toBe(DEFAULT_FACE_MODEL_PATH);
      return {
        detectForVideo: vi.fn(() => ({})),
        close: base.delegate === "GPU" ? faceCloseGpu : faceCloseCpu,
      } satisfies FaceLandmarkerLike;
    });

    const createPose = vi.fn(async (_fs: unknown, cfg: Record<string, unknown>) => {
      const base = cfg.baseOptions as { delegate: string; modelAssetPath: string };
      delegatesTried.push(`pose:${base.delegate}`);
      expect(cfg.runningMode).toBe("VIDEO");
      expect(base.modelAssetPath).toBe(DEFAULT_POSE_MODEL_PATH);
      if (base.delegate === "GPU") {
        throw new Error("WebGL2 context unavailable");
      }
      return {
        detectForVideo: vi.fn(() => ({})),
        close: poseCloseCpu,
      } satisfies PoseLandmarkerLike;
    });

    const bundle = await loadDualLandmarkers(
      {
        wasmRoot: DEFAULT_WASM_ROOT,
        faceModelPath: DEFAULT_FACE_MODEL_PATH,
        poseModelPath: DEFAULT_POSE_MODEL_PATH,
      },
      { createFileset, createFace, createPose },
    );

    expect(bundle.delegate).toBe("CPU");
    expect(delegatesTried).toEqual([
      "face:GPU",
      "pose:GPU",
      "face:CPU",
      "pose:CPU",
    ]);
    // Partial GPU FaceLandmarker must be closed before retrying CPU.
    expect(faceCloseGpu).toHaveBeenCalledTimes(1);
    expect(faceCloseCpu).not.toHaveBeenCalled();
  });

  it("throttles inference to 12-15 FPS with monotonic timestamps, pauses on hidden tab, and cleans up resources", async () => {
    const faceTimestamps: number[] = [];
    const poseTimestamps: number[] = [];
    const faceClose = vi.fn();
    const poseClose = vi.fn();
    const trackStop = vi.fn();

    const face: FaceLandmarkerLike = {
      detectForVideo: vi.fn((_v, ts) => {
        faceTimestamps.push(ts);
        return {
          faceLandmarks: [[{ x: 0.5, y: 0.5 }]],
          faceBlendshapes: [{ categories: [{ categoryName: "eyeBlinkLeft", score: 0.05 }] }],
        };
      }),
      close: faceClose,
    };
    const pose: PoseLandmarkerLike = {
      detectForVideo: vi.fn((_v, ts) => {
        poseTimestamps.push(ts);
        return { landmarks: [[{ x: 0.5, y: 0.4, visibility: 0.9 }]] };
      }),
      close: poseClose,
    };

    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextRafId = 1;
    const cancelledIds: number[] = [];

    const doc = makeFakeDoc(false);
    const frames: MirrorLabRawFrame[] = [];
    const statuses: string[] = [];

    const runtime = new MirrorLabRuntime({
      targetFps: 14, // ~71.4ms between frames
      loader: async () => ({ face, pose, delegate: "GPU" }),
      onFrame: (frame) => frames.push(frame),
      onTelemetry: (t: RuntimeTelemetry) => statuses.push(t.status),
      requestFrame: (cb) => {
        const id = nextRafId++;
        rafQueue.push({ id, cb });
        return id;
      },
      cancelFrame: (id) => {
        cancelledIds.push(id);
      },
      doc,
    });

    const fakeVideo = {
      readyState: 4,
      videoWidth: 1280,
      videoHeight: 720,
      srcObject: {} as MediaStream,
    } as unknown as HTMLVideoElement;

    const fakeStream = {
      getTracks: () => [{ stop: trackStop } as unknown as MediaStreamTrack],
    } as unknown as MediaStream;

    await runtime.start(fakeVideo, fakeStream);
    expect(doc.listenerCount()).toBe(1);

    // Simulate 60fps RAF ticks over 240ms (every 16ms): 14 FPS should process ~3-4 frames, not 15!
    for (let t = 100; t <= 340; t += 16) {
      const next = rafQueue.shift();
      next?.cb(t);
    }

    expect(frames.length).toBeGreaterThanOrEqual(3);
    expect(frames.length).toBeLessThanOrEqual(5);
    // Timestamps passed to detectForVideo must be strictly monotonically increasing.
    for (let i = 1; i < faceTimestamps.length; i++) {
      expect(faceTimestamps[i]).toBeGreaterThan(faceTimestamps[i - 1]);
      expect(poseTimestamps[i]).toBe(faceTimestamps[i]);
    }

    // Tab becomes hidden -> pauses RAF loop cleanly.
    const countBeforeHide = frames.length;
    doc.setHidden(true);
    expect(runtime.getTelemetry().status).toBe("paused");
    expect(cancelledIds.length).toBeGreaterThanOrEqual(1);

    // Even if a stale callback fires while hidden, it must not run inference.
    const stale = rafQueue.shift();
    stale?.cb(500);
    expect(frames.length).toBe(countBeforeHide);

    // Tab becomes visible -> resumes cleanly.
    doc.setHidden(false);
    expect(runtime.getTelemetry().status).toBe("running");
    expect(rafQueue.length).toBeGreaterThanOrEqual(1);

    // Stop -> guarantees complete resource cleanup.
    runtime.stop();
    expect(faceClose).toHaveBeenCalledTimes(1);
    expect(poseClose).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(doc.listenerCount()).toBe(0);
    expect(fakeVideo.srcObject).toBeNull();
    expect(statuses.at(-1)).toBe("stopped");
  });

  it("drives deterministic synthetic frames through the full coaching pipeline without a webcam", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const frames: MirrorLabRawFrame[] = [];

    const runtime = new MirrorLabRuntime({
      simulated: true,
      syntheticScenario: "steady",
      targetFps: 14,
      onFrame: (frame) => frames.push(frame),
      requestFrame: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelFrame: () => {},
      doc: makeFakeDoc(false),
    });

    await runtime.start(null, null);
    expect(runtime.getTelemetry().delegate).toBe("SIMULATED");

    const gaze = new GazeTracker();
    const posture = new PostureTracker();
    const coaching = new CoachingStateMachine();

    // Advance simulated timestamps cleanly.
    for (let t = 100; t <= 4000; t += 100) {
      const cb = rafQueue.shift();
      cb?.(t);
    }

    expect(frames.length).toBeGreaterThan(20);
    let lastState = null;
    for (const f of frames) {
      const g = gaze.update(f.face);
      const p = posture.update(f.pose, f.tMs);
      lastState = coaching.update(f.tMs, g, p);
    }
    expect(lastState?.eyeContact.status).toBe("aligned");
    expect(lastState?.posture.status).toBe("aligned");
    expect(lastState?.hands.status).toBe("aligned");

    // Verify synthetic drift scenario deterministically triggers off-camera gaze.
    const driftFrame = createSyntheticLandmarkFrame(5000, "gaze_drift");
    const driftGaze = new GazeTracker({ emaAlpha: 1 }).update(driftFrame.face);
    expect(driftGaze.offCamera).toBe(true);

    runtime.stop();
  });

  it("reroutes benign TFLite XNNPACK INFO logs away from console.error while preserving real errors", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      runWithQuietMediaPipeInfo(() => {
        console.error("INFO: Created TensorFlow Lite XNNPACK delegate for CPU.");
        console.error("Real unexpected error");
      });

      expect(infoSpy).toHaveBeenCalledWith(
        "INFO: Created TensorFlow Lite XNNPACK delegate for CPU.",
      );
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith("Real unexpected error");
    } finally {
      errSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });
});
