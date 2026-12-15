import { clamp } from "@/lib/utils/math";
import {
  runAsyncWithQuietMediaPipeInfo,
  runWithQuietMediaPipeInfo,
} from "../mediapipeLogs";
import { LEFT_IRIS_INDEX, RIGHT_IRIS_INDEX } from "./gaze";
import { POSE_INDEX } from "./posture";
import type {
  MirrorLabRawFrame,
  NormalizedLandmark,
  RawFaceFrame,
  RawPoseFrame,
} from "./types";

export const DEFAULT_WASM_ROOT = "/mediapipe/wasm";
export const DEFAULT_FACE_MODEL_PATH = "/mediapipe/models/face_landmarker.task";
export const DEFAULT_POSE_MODEL_PATH =
  "/mediapipe/models/pose_landmarker_lite.task";

export const MIN_TARGET_FPS = 12;
export const MAX_TARGET_FPS = 15;
export const DEFAULT_TARGET_FPS = 14;

export type VisionDelegate = "GPU" | "CPU" | "SIMULATED";

export type SyntheticScenario =
  | "steady"
  | "gaze_drift"
  | "rapid_eyes"
  | "slouch"
  | "hand_near_face";

export type RuntimeStatus =
  | "idle"
  | "loading"
  | "running"
  | "paused"
  | "error"
  | "stopped";

export type RuntimeTelemetry = {
  status: RuntimeStatus;
  delegate: VisionDelegate;
  fps: number;
  sourceWidth: number;
  sourceHeight: number;
  simulated: boolean;
  error?: string;
};

export interface FaceLandmarkerLike {
  detectForVideo(
    video: HTMLVideoElement,
    timestampMs: number,
  ): {
    faceLandmarks?: Array<Array<{ x: number; y: number; z?: number }>>;
    faceBlendshapes?: Array<{
      categories?: Array<{ categoryName: string; score: number }>;
    }>;
    facialTransformationMatrixes?: Array<{ data: ArrayLike<number> }>;
  };
  close(): void;
}

export interface PoseLandmarkerLike {
  detectForVideo(
    video: HTMLVideoElement,
    timestampMs: number,
  ): {
    landmarks?: Array<
      Array<{ x: number; y: number; z?: number; visibility?: number }>
    >;
  };
  close(): void;
}

export type LandmarkerBundle = {
  face: FaceLandmarkerLike;
  pose: PoseLandmarkerLike;
  delegate: "GPU" | "CPU";
};

export type LandmarkerLoaderOptions = {
  wasmRoot: string;
  faceModelPath: string;
  poseModelPath: string;
};

export type LandmarkerLoader = (
  options: LandmarkerLoaderOptions,
) => Promise<LandmarkerBundle>;

/**
 * Loads FaceLandmarker + PoseLandmarker (lite) using MediaPipe Web `VIDEO`
 * running mode with automatic GPU -> CPU fallback if WebGL2/GPU fails.
 * Never loads HandLandmarker (strict 2-model ceiling).
 */
export async function loadDualLandmarkers(
  options: LandmarkerLoaderOptions,
  deps?: {
    createFileset?: (wasmRoot: string) => Promise<unknown>;
    createFace?: (
      fileset: unknown,
      config: Record<string, unknown>,
    ) => Promise<FaceLandmarkerLike>;
    createPose?: (
      fileset: unknown,
      config: Record<string, unknown>,
    ) => Promise<PoseLandmarkerLike>;
  },
): Promise<LandmarkerBundle> {
  let createFileset = deps?.createFileset;
  let createFace = deps?.createFace;
  let createPose = deps?.createPose;

  if (!createFileset || !createFace || !createPose) {
    const vision = await import("@mediapipe/tasks-vision");
    createFileset =
      createFileset ??
      ((root: string) => vision.FilesetResolver.forVisionTasks(root));
    createFace =
      createFace ??
      ((fileset: unknown, config: Record<string, unknown>) =>
        vision.FaceLandmarker.createFromOptions(
          fileset as Parameters<typeof vision.FaceLandmarker.createFromOptions>[0],
          config as Parameters<typeof vision.FaceLandmarker.createFromOptions>[1],
        ) as Promise<FaceLandmarkerLike>);
    createPose =
      createPose ??
      ((fileset: unknown, config: Record<string, unknown>) =>
        vision.PoseLandmarker.createFromOptions(
          fileset as Parameters<typeof vision.PoseLandmarker.createFromOptions>[0],
          config as Parameters<typeof vision.PoseLandmarker.createFromOptions>[1],
        ) as Promise<PoseLandmarkerLike>);
  }

  const fileset = await createFileset(options.wasmRoot);

  const initForDelegate = async (
    delegate: "GPU" | "CPU",
  ): Promise<LandmarkerBundle> => {
    let face: FaceLandmarkerLike | null = null;
    try {
      face = await runAsyncWithQuietMediaPipeInfo(() =>
        createFace!(fileset, {
          baseOptions: {
            modelAssetPath: options.faceModelPath,
            delegate,
          },
          runningMode: "VIDEO",
          numFaces: 1,
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: true,
        }),
      );

      const pose = await runAsyncWithQuietMediaPipeInfo(() =>
        createPose!(fileset, {
          baseOptions: {
            modelAssetPath: options.poseModelPath,
            delegate,
          },
          runningMode: "VIDEO",
          numPoses: 1,
        }),
      );

      return { face, pose, delegate };
    } catch (err) {
      face?.close();
      throw err;
    }
  };

  try {
    return await initForDelegate("GPU");
  } catch {
    return await initForDelegate("CPU");
  }
}

function makeRotationMatrix(yawDeg: number, pitchDeg: number, rollDeg: number): number[] {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const r = (rollDeg * Math.PI) / 180;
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

/**
 * Generates deterministic synthetic face + pose landmark frames for
 * `NEXT_PUBLIC_AI_MODE=mock`, `?demo=1`, or camera-less preview/E2E testing.
 * Feeds the exact same math, calibration, coaching state machine, and HUD renderer.
 */
export function createSyntheticLandmarkFrame(
  tMs: number,
  scenario: SyntheticScenario = "steady",
): MirrorLabRawFrame {
  const sec = tMs / 1000;
  const breath = Math.sin(sec * 1.4) * 0.004;
  const microSway = Math.sin(sec * 0.9) * 0.003;

  // Natural periodic blink (~180ms every 4.5s) to exercise blink suppression live.
  const blinkCycle = sec % 4.5;
  const isNaturalBlink = blinkCycle > 4.2 && blinkCycle < 4.38;

  let yawDeg = Math.sin(sec * 0.7) * 1.8;
  const pitchDeg = Math.cos(sec * 0.6) * 1.2;
  const rollDeg = Math.sin(sec * 0.5) * 0.8;
  let lookX = Math.sin(sec * 0.8) * 0.04;
  let lookY = Math.cos(sec * 0.5) * 0.03;

  if (scenario === "gaze_drift") {
    yawDeg = 24;
    lookX = 0.52;
    lookY = -0.1;
  } else if (scenario === "rapid_eyes") {
    // Rapid left-right eye darting to demonstrate fast eye-movement red signal.
    lookX = Math.sin(sec * 16) * 0.65;
    lookY = Math.cos(sec * 12) * 0.25;
    yawDeg = Math.sin(sec * 6) * 4;
  }

  const faceLandmarks: NormalizedLandmark[] = Array.from({ length: 478 }, () => ({
    x: 0.5 + microSway,
    y: 0.36 + breath,
    z: 0,
  }));

  const irisShiftX = lookX * 0.015;
  const irisShiftY = -lookY * 0.01;
  faceLandmarks[LEFT_IRIS_INDEX] = {
    x: 0.455 + microSway + irisShiftX,
    y: 0.355 + breath + irisShiftY,
    z: 0,
  };
  faceLandmarks[RIGHT_IRIS_INDEX] = {
    x: 0.545 + microSway + irisShiftX,
    y: 0.355 + breath + irisShiftY,
    z: 0,
  };

  const blendshapes: Record<string, number> = {
    eyeLookInLeft: Math.max(0, lookX),
    eyeLookOutLeft: Math.max(0, -lookX),
    eyeLookOutRight: Math.max(0, lookX),
    eyeLookInRight: Math.max(0, -lookX),
    eyeLookUpLeft: Math.max(0, lookY),
    eyeLookUpRight: Math.max(0, lookY),
    eyeLookDownLeft: isNaturalBlink ? 0.65 : Math.max(0, -lookY),
    eyeLookDownRight: isNaturalBlink ? 0.65 : Math.max(0, -lookY),
    eyeBlinkLeft: isNaturalBlink ? 0.85 : 0.04,
    eyeBlinkRight: isNaturalBlink ? 0.85 : 0.04,
  };

  const slouchOffset = scenario === "slouch" ? 0.11 : 0;
  const tiltOffset = scenario === "slouch" ? 0.045 : 0;

  const poseLandmarks: NormalizedLandmark[] = Array.from({ length: 33 }, () => ({
    x: 0.5 + microSway,
    y: 0.5,
    visibility: 0.95,
  }));
  poseLandmarks[POSE_INDEX.NOSE] = {
    x: 0.5 + microSway,
    y: 0.37 + breath + slouchOffset,
    visibility: 0.98,
  };
  poseLandmarks[POSE_INDEX.LEFT_EAR] = {
    x: 0.43 + microSway,
    y: 0.38 + breath + slouchOffset,
    visibility: 0.95,
  };
  poseLandmarks[POSE_INDEX.RIGHT_EAR] = {
    x: 0.57 + microSway,
    y: 0.38 + breath + slouchOffset,
    visibility: 0.95,
  };
  poseLandmarks[POSE_INDEX.LEFT_SHOULDER] = {
    x: 0.33 + microSway,
    y: 0.62 + breath - tiltOffset,
    visibility: 0.98,
  };
  poseLandmarks[POSE_INDEX.RIGHT_SHOULDER] = {
    x: 0.67 + microSway,
    y: 0.62 + breath + tiltOffset,
    visibility: 0.98,
  };
  poseLandmarks[POSE_INDEX.LEFT_ELBOW] = {
    x: 0.25 + microSway,
    y: 0.83 + breath,
    visibility: 0.92,
  };
  poseLandmarks[POSE_INDEX.RIGHT_ELBOW] = {
    x: 0.75 + microSway,
    y: 0.83 + breath,
    visibility: 0.92,
  };
  poseLandmarks[POSE_INDEX.LEFT_WRIST] = {
    x: 0.29 + microSway,
    y: 0.94 + breath,
    visibility: 0.9,
  };
  poseLandmarks[POSE_INDEX.RIGHT_WRIST] =
    scenario === "hand_near_face"
      ? {
          x: 0.53 + microSway,
          y: 0.42 + breath,
          visibility: 0.95,
        }
      : {
          x: 0.71 + microSway,
          y: 0.94 + breath,
          visibility: 0.9,
        };

  return {
    tMs,
    face: {
      landmarks: faceLandmarks,
      blendshapes,
      matrix: makeRotationMatrix(yawDeg, pitchDeg, rollDeg),
      confidence: 0.96,
    },
    pose: {
      landmarks: poseLandmarks,
    },
  };
}

export type MirrorLabRuntimeOptions = {
  targetFps?: number;
  wasmRoot?: string;
  faceModelPath?: string;
  poseModelPath?: string;
  simulated?: boolean;
  syntheticScenario?: SyntheticScenario;
  onFrame: (frame: MirrorLabRawFrame, telemetry: RuntimeTelemetry) => void;
  onTelemetry?: (telemetry: RuntimeTelemetry) => void;
  loader?: LandmarkerLoader;
  requestFrame?: (cb: FrameRequestCallback) => number;
  cancelFrame?: (id: number) => void;
  now?: () => number;
  doc?: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;
};

/**
 * Throttled 12-15 FPS browser runtime managing `FaceLandmarker` +
 * `PoseLandmarker` (lite) in `VIDEO` mode (or deterministic synthetic mode)
 * with monotonic timestamp gating, visibility-change pausing, and strict
 * resource teardown.
 */
export class MirrorLabRuntime {
  private readonly targetFps: number;
  private readonly minFrameIntervalMs: number;
  private readonly wasmRoot: string;
  private readonly faceModelPath: string;
  private readonly poseModelPath: string;
  private readonly loader: LandmarkerLoader;
  private readonly requestFrame: (cb: FrameRequestCallback) => number;
  private readonly cancelFrame: (id: number) => void;
  private readonly now: () => number;
  private readonly doc:
    | Pick<Document, "hidden" | "addEventListener" | "removeEventListener">
    | null;

  private readonly onFrame: MirrorLabRuntimeOptions["onFrame"];
  private readonly onTelemetry?: MirrorLabRuntimeOptions["onTelemetry"];

  private simulated: boolean;
  private syntheticScenario: SyntheticScenario;
  private bundle: LandmarkerBundle | null = null;
  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private rafId: number | null = null;
  private status: RuntimeStatus = "idle";
  private delegate: VisionDelegate = "GPU";
  private lastProcessedMs = -Infinity;
  private lastMonotonicTimestampMs = 0;
  private frameTimestamps: number[] = [];
  private disposed = false;

  constructor(options: MirrorLabRuntimeOptions) {
    this.targetFps = clamp(
      options.targetFps ?? DEFAULT_TARGET_FPS,
      MIN_TARGET_FPS,
      MAX_TARGET_FPS,
    );
    this.minFrameIntervalMs = 1000 / this.targetFps;
    this.wasmRoot = options.wasmRoot ?? DEFAULT_WASM_ROOT;
    this.faceModelPath = options.faceModelPath ?? DEFAULT_FACE_MODEL_PATH;
    this.poseModelPath = options.poseModelPath ?? DEFAULT_POSE_MODEL_PATH;
    this.simulated = options.simulated ?? false;
    this.syntheticScenario = options.syntheticScenario ?? "steady";
    this.onFrame = options.onFrame;
    this.onTelemetry = options.onTelemetry;
    this.loader = options.loader ?? loadDualLandmarkers;
    this.requestFrame =
      options.requestFrame ??
      ((cb) =>
        typeof window !== "undefined"
          ? window.requestAnimationFrame(cb)
          : (setTimeout(() => cb(Date.now()), 16) as unknown as number));
    this.cancelFrame =
      options.cancelFrame ??
      ((id) => {
        if (typeof window !== "undefined") window.cancelAnimationFrame(id);
        else clearTimeout(id);
      });
    this.now =
      options.now ??
      (() =>
        typeof performance !== "undefined" ? performance.now() : Date.now());
    this.doc =
      options.doc ?? (typeof document !== "undefined" ? document : null);
  }

  setSyntheticScenario(scenario: SyntheticScenario): void {
    this.syntheticScenario = scenario;
  }

  getTelemetry(): RuntimeTelemetry {
    const sourceWidth = this.simulated
      ? 1280
      : Math.max(1, this.video?.videoWidth || 1280);
    const sourceHeight = this.simulated
      ? 720
      : Math.max(1, this.video?.videoHeight || 720);
    return {
      status: this.status,
      delegate: this.delegate,
      fps: this.computeFps(),
      sourceWidth,
      sourceHeight,
      simulated: this.simulated,
    };
  }

  private emitTelemetry(error?: string): void {
    const base = this.getTelemetry();
    this.onTelemetry?.(error ? { ...base, error } : base);
  }

  private computeFps(): number {
    if (this.frameTimestamps.length < 2) return 0;
    const first = this.frameTimestamps[0];
    const last = this.frameTimestamps[this.frameTimestamps.length - 1];
    const span = last - first;
    if (span <= 0) return 0;
    return Math.round(((this.frameTimestamps.length - 1) * 1000) / span);
  }

  private nextMonotonicTimestamp(rawNow: number): number {
    const floored = Math.floor(rawNow);
    const next =
      floored <= this.lastMonotonicTimestampMs
        ? this.lastMonotonicTimestampMs + 1
        : floored;
    this.lastMonotonicTimestampMs = next;
    return next;
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed || this.status === "stopped" || this.status === "idle") {
      return;
    }
    if (this.doc?.hidden) {
      if (this.rafId !== null) {
        this.cancelFrame(this.rafId);
        this.rafId = null;
      }
      this.status = "paused";
      this.emitTelemetry();
    } else if (this.status === "paused") {
      this.status = "running";
      this.emitTelemetry();
      this.scheduleNextTick();
    }
  };

  async start(video: HTMLVideoElement | null, stream?: MediaStream | null): Promise<void> {
    this.disposed = false;
    this.video = video;
    this.stream = stream ?? null;
    this.status = "loading";
    this.lastProcessedMs = -Infinity;
    this.frameTimestamps = [];
    this.emitTelemetry();

    if (this.simulated) {
      this.delegate = "SIMULATED";
    } else {
      try {
        this.bundle = await this.loader({
          wasmRoot: this.wasmRoot,
          faceModelPath: this.faceModelPath,
          poseModelPath: this.poseModelPath,
        });
        if (this.disposed) {
          this.closeBundle();
          return;
        }
        this.delegate = this.bundle.delegate;
      } catch (err) {
        this.status = "error";
        this.emitTelemetry(
          err instanceof Error
            ? err.message
            : "Failed to initialize on-device vision models.",
        );
        return;
      }
    }

    this.doc?.addEventListener("visibilitychange", this.handleVisibilityChange);

    if (this.doc?.hidden) {
      this.status = "paused";
      this.emitTelemetry();
      return;
    }

    this.status = "running";
    this.emitTelemetry();
    this.scheduleNextTick();
  }

  private scheduleNextTick(): void {
    if (this.disposed || this.status !== "running") return;
    this.rafId = this.requestFrame((rafTs) => {
      this.rafId = null;
      this.tick(Number.isFinite(rafTs) ? rafTs : this.now());
    });
  }

  private tick(timestampMs: number): void {
    if (this.disposed || this.status !== "running") return;
    if (this.doc?.hidden) {
      this.status = "paused";
      this.emitTelemetry();
      return;
    }

    const elapsed = timestampMs - this.lastProcessedMs;
    if (elapsed >= this.minFrameIntervalMs) {
      this.lastProcessedMs = timestampMs;
      const monoTs = this.nextMonotonicTimestamp(timestampMs);
      const rawFrame = this.captureFrame(monoTs);
      if (rawFrame) {
        this.frameTimestamps.push(monoTs);
        if (this.frameTimestamps.length > 20) {
          this.frameTimestamps.shift();
        }
        this.onFrame(rawFrame, this.getTelemetry());
      }
    }

    this.scheduleNextTick();
  }

  private captureFrame(monotonicTs: number): MirrorLabRawFrame | null {
    if (this.simulated) {
      return createSyntheticLandmarkFrame(monotonicTs, this.syntheticScenario);
    }

    const video = this.video;
    const bundle = this.bundle;
    if (!video || !bundle || video.readyState < 2 || video.videoWidth === 0) {
      return null;
    }

    // Always pass the unmirrored HTMLVideoElement into MediaPipe with strictly monotonic timestamps.
    const { faceResult, poseResult } = runWithQuietMediaPipeInfo(() => ({
      faceResult: bundle.face.detectForVideo(video, monotonicTs),
      poseResult: bundle.pose.detectForVideo(video, monotonicTs),
    }));

    let face: RawFaceFrame | null = null;
    const facePts = faceResult.faceLandmarks?.[0];
    if (facePts && facePts.length > 0) {
      const shapes: Record<string, number> = {};
      const cats = faceResult.faceBlendshapes?.[0]?.categories ?? [];
      for (const cat of cats) {
        shapes[cat.categoryName] = cat.score;
      }
      face = {
        landmarks: facePts,
        blendshapes: shapes,
        matrix: faceResult.facialTransformationMatrixes?.[0]?.data,
      };
    }

    let pose: RawPoseFrame | null = null;
    const posePts = poseResult.landmarks?.[0];
    if (posePts && posePts.length > 0) {
      pose = { landmarks: posePts };
    }

    return {
      tMs: monotonicTs,
      face,
      pose,
    };
  }

  private closeBundle(): void {
    if (!this.bundle) return;
    try {
      this.bundle.face.close();
    } catch {
      // Ignore double-close errors from WASM handles.
    }
    try {
      this.bundle.pose.close();
    } catch {
      // Ignore double-close errors from WASM handles.
    }
    this.bundle = null;
  }

  /**
   * Stops RAF loop, removes visibility listener, closes both MediaPipe
   * landmarkers, and stops all MediaStreamTracks cleanly.
   */
  stop(): void {
    this.disposed = true;
    if (this.rafId !== null) {
      this.cancelFrame(this.rafId);
      this.rafId = null;
    }
    this.doc?.removeEventListener(
      "visibilitychange",
      this.handleVisibilityChange,
    );
    this.closeBundle();

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      this.stream = null;
    }

    if (this.video) {
      try {
        this.video.srcObject = null;
      } catch {
        // Ignore video element cleanup errors in non-DOM mocks.
      }
      this.video = null;
    }

    this.status = "stopped";
    this.emitTelemetry();
  }
}
