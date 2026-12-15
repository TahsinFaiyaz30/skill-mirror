"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowRight,
  Camera,
  CameraOff,
  CheckCircle2,
  Cpu,
  Crosshair,
  Eye,
  Hand,
  Info,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Timer,
  X,
} from "lucide-react";
import { localMock } from "@/lib/config/env";
import {
  CALIBRATION_DURATION_MS,
  CalibrationCollector,
  CoachingStateMachine,
  DRILL_PRESETS,
  DrillSessionTracker,
  GazeTracker,
  MirrorLabRuntime,
  PostureTracker,
  clearCalibration,
  loadCalibration,
  renderMirrorLabOverlay,
  saveCalibration,
  syncCanvasToViewport,
  type CoachingIndicatorStatus,
  type CoachingState,
  type DrillId,
  type DrillResult,
  type LayerToggles,
  type MirrorLabCalibration,
  type RuntimeTelemetry,
  type SyntheticScenario,
} from "@/lib/vision/mirrorLab";

const INITIAL_COACHING: CoachingState = {
  eyeContact: { status: "inactive", deviationMs: 0, recoveryMs: 0, hint: null },
  posture: { status: "inactive", deviationMs: 0, recoveryMs: 0, hint: null },
  hands: { status: "inactive", deviationMs: 0, recoveryMs: 0, hint: null },
  overallCalmScore: 100,
};

const INITIAL_TOGGLES: LayerToggles = {
  postureSkeleton: true,
  eyeGaze: true,
  handsFidget: true,
};

function statusLabel(status: CoachingIndicatorStatus): string {
  switch (status) {
    case "aligned":
      return "Aligned";
    case "drifting":
      return "Gentle drift";
    case "low_confidence":
      return "Low light";
    case "inactive":
    default:
      return "Waiting";
  }
}

function statusColors(status: CoachingIndicatorStatus): {
  bg: string;
  border: string;
  dot: string;
  text: string;
} {
  switch (status) {
    case "aligned":
      return {
        bg: "rgba(52, 211, 153, 0.12)",
        border: "rgba(52, 211, 153, 0.35)",
        dot: "#34d399",
        text: "#a7f3d0",
      };
    case "drifting":
      return {
        bg: "rgba(251, 191, 36, 0.14)",
        border: "rgba(251, 191, 36, 0.38)",
        dot: "#fbbf24",
        text: "#fde68a",
      };
    case "low_confidence":
      return {
        bg: "rgba(148, 163, 184, 0.14)",
        border: "rgba(148, 163, 184, 0.32)",
        dot: "#94a3b8",
        text: "#cbd5e1",
      };
    case "inactive":
    default:
      return {
        bg: "rgba(148, 163, 184, 0.08)",
        border: "rgba(148, 163, 184, 0.22)",
        dot: "#64748b",
        text: "#94a3b8",
      };
  }
}

function formatTimer(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function MirrorLabStudio({
  initialDemo = false,
}: {
  initialDemo?: boolean;
}) {
  const router = useRouter();
  const defaultSimulated = localMock || initialDemo;

  const [simulated, setSimulated] = useState<boolean>(defaultSimulated);
  const [syntheticScenario, setSyntheticScenario] =
    useState<SyntheticScenario>("steady");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState<number>(0);

  const [toggles, setToggles] = useState<LayerToggles>(INITIAL_TOGGLES);
  const [noteDismissed, setNoteDismissed] = useState<boolean>(false);

  const [telemetry, setTelemetry] = useState<RuntimeTelemetry>({
    status: "idle",
    delegate: defaultSimulated ? "SIMULATED" : "GPU",
    fps: 0,
    sourceWidth: 1280,
    sourceHeight: 720,
    simulated: defaultSimulated,
  });
  const [coaching, setCoaching] = useState<CoachingState>(INITIAL_COACHING);

  const [calibration, setCalibration] = useState<MirrorLabCalibration | null>(
    null,
  );
  const [calibratingUI, setCalibratingUI] = useState<{
    active: boolean;
    countdownSec: number;
    progress: number;
    notice: string | null;
  }>({
    active: false,
    countdownSec: 3,
    progress: 0,
    notice: null,
  });

  const [selectedDrillId, setSelectedDrillId] =
    useState<DrillId>("elevator_pitch");
  const [drillActive, setDrillActive] = useState<boolean>(false);
  const [drillRemainingMs, setDrillRemainingMs] = useState<number>(30_000);
  const [drillElapsedMs, setDrillElapsedMs] = useState<number>(0);
  const [drillResult, setDrillResult] = useState<DrillResult | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const runtimeRef = useRef<MirrorLabRuntime | null>(null);

  const togglesRef = useRef<LayerToggles>(toggles);
  const calibrationRef = useRef<MirrorLabCalibration | null>(calibration);
  const syntheticScenarioRef = useRef<SyntheticScenario>(syntheticScenario);
  const collectorRef = useRef<CalibrationCollector>(
    new CalibrationCollector(CALIBRATION_DURATION_MS, 3),
  );
  const gazeTrackerRef = useRef<GazeTracker>(new GazeTracker());
  const postureTrackerRef = useRef<PostureTracker>(new PostureTracker());
  const coachingMachineRef = useRef<CoachingStateMachine>(
    new CoachingStateMachine(),
  );
  const drillTrackerRef = useRef<DrillSessionTracker | null>(null);
  const viewportSizeRef = useRef<{ width: number; height: number }>({
    width: 640,
    height: 360,
  });
  const lastUiSyncRef = useRef<number>(0);

  // Keep refs synced with React state for zero-allocation RAF access.
  useEffect(() => {
    togglesRef.current = toggles;
  }, [toggles]);

  useEffect(() => {
    calibrationRef.current = calibration;
  }, [calibration]);

  // Load any previously saved personal calibration on client mount.
  useEffect(() => {
    const saved = loadCalibration();
    if (!saved) return;
    const id = window.setTimeout(() => {
      setCalibration(saved);
    }, 0);
    return () => window.clearTimeout(id);
  }, []);

  // Keep canvas backing buffer DPI-sharp via ResizeObserver.
  useEffect(() => {
    const viewport = viewportRef.current;
    const canvas = canvasRef.current;
    if (!viewport || !canvas) return;

    const sync = () => {
      const rect = viewport.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      viewportSizeRef.current = { width: rect.width, height: rect.height };
      syncCanvasToViewport(
        canvas,
        rect.width,
        rect.height,
        window.devicePixelRatio || 1,
      );
    };

    sync();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => sync());
      observer.observe(viewport);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  // Update synthetic scenario cleanly without restarting the runtime.
  useEffect(() => {
    syntheticScenarioRef.current = syntheticScenario;
    runtimeRef.current?.setSyntheticScenario(syntheticScenario);
  }, [syntheticScenario]);

  // Main dual-landmarker runtime lifecycle with complete teardown on unmount.
  useEffect(() => {
    let cancelled = false;
    let acquiredStream: MediaStream | null = null;

    gazeTrackerRef.current.reset();
    postureTrackerRef.current.reset();
    coachingMachineRef.current.reset();

    const runtime = new MirrorLabRuntime({
      targetFps: 14,
      simulated,
      syntheticScenario: syntheticScenarioRef.current,
      onTelemetry: (next) => {
        if (!cancelled) setTelemetry(next);
      },
      onFrame: (rawFrame, currentTelemetry) => {
        if (cancelled) return;
        const tMs = rawFrame.tMs;
        const cal = calibrationRef.current;

        const gaze = gazeTrackerRef.current.update(rawFrame.face, cal);
        const posture = postureTrackerRef.current.update(
          rawFrame.pose,
          tMs,
          cal,
        );
        const nextCoaching = coachingMachineRef.current.update(
          tMs,
          gaze,
          posture,
        );

        // Process 3-second calibration collector when active.
        const collector = collectorRef.current;
        let calOverlay:
          | { active: boolean; countdownSec: number; progress: number }
          | undefined;
        if (collector.isActive()) {
          collector.addFrame(gaze, posture);
          const prog = collector.getProgress(tMs);
          calOverlay = {
            active: true,
            countdownSec: prog.countdownSec,
            progress: prog.progress,
          };

          if (collector.isComplete(tMs)) {
            const finalized = collector.finalize(tMs);
            if (finalized) {
              saveCalibration(finalized);
              calibrationRef.current = finalized;
              setCalibration(finalized);
              setCalibratingUI({
                active: false,
                countdownSec: 3,
                progress: 1,
                notice: `Personal baseline saved (${finalized.sampleCount} frames averaged).`,
              });
            } else {
              setCalibratingUI({
                active: false,
                countdownSec: 3,
                progress: 0,
                notice:
                  "Could not collect enough steady frames. Center your face and try again.",
              });
            }
          } else {
            setCalibratingUI((prev) => ({
              ...prev,
              active: true,
              countdownSec: prog.countdownSec,
              progress: prog.progress,
            }));
          }
        }

        // Process active zero-cost micro-drill tracker.
        const activeDrill = drillTrackerRef.current;
        if (activeDrill) {
          const tick = activeDrill.record(tMs, nextCoaching);
          if (tick.done) {
            const res = activeDrill.finalize(tMs);
            drillTrackerRef.current = null;
            setDrillActive(false);
            setDrillRemainingMs(0);
            setDrillElapsedMs(res.elapsedMs);
            setDrillResult(res);
          } else if (tMs - lastUiSyncRef.current >= 140) {
            setDrillRemainingMs(tick.remainingMs);
            setDrillElapsedMs(tick.elapsedMs);
          }
        }

        // Render minimal coaching canvas HUD at 12-15 FPS.
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d");
        if (canvas && ctx) {
          const { width, height } = viewportSizeRef.current;
          const dpr =
            typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
          renderMirrorLabOverlay(ctx, {
            width,
            height,
            dpr,
            sourceWidth: currentTelemetry.sourceWidth,
            sourceHeight: currentTelemetry.sourceHeight,
            mirrored: true,
            simulatedBackdrop: currentTelemetry.simulated,
            toggles: togglesRef.current,
            gaze,
            posture,
            coaching: nextCoaching,
            calibrating: calOverlay,
          });
        }

        // Throttle React HUD state updates slightly (~6-7 Hz) to keep DOM super light.
        if (tMs - lastUiSyncRef.current >= 140) {
          lastUiSyncRef.current = tMs;
          setCoaching(nextCoaching);
          setTelemetry(currentTelemetry);
        }
      },
    });

    runtimeRef.current = runtime;

    const boot = async () => {
      setCameraError(null);
      if (simulated) {
        await runtime.start(null, null);
        return;
      }

      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        if (!cancelled) {
          setCameraError(
            "Webcam access is unavailable in this browser. Switch to the Simulated Studio Feed to preview Mirror Lab.",
          );
        }
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            facingMode: "user",
          },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        acquiredStream = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
        }
        await runtime.start(video, stream);
      } catch (err) {
        if (!cancelled) {
          const message =
            err instanceof Error && err.name === "NotAllowedError"
              ? "Camera permission was denied. Allow webcam access in your browser settings or try the Simulated Studio Feed."
              : "Could not access your webcam. Check that no other app is using it, or try the Simulated Studio Feed.";
          setCameraError(message);
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
      runtime.stop();
      if (acquiredStream) {
        acquiredStream.getTracks().forEach((t) => t.stop());
      }
      if (runtimeRef.current === runtime) {
        runtimeRef.current = null;
      }
    };
  }, [simulated, retryCount]);

  const toggleLayer = useCallback((key: keyof LayerToggles) => {
    setToggles((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleStartCalibration = useCallback(() => {
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    collectorRef.current.start(now);
    setCalibratingUI({
      active: true,
      countdownSec: 3,
      progress: 0,
      notice: null,
    });
  }, []);

  const handleResetCalibration = useCallback(() => {
    collectorRef.current.cancel();
    clearCalibration();
    calibrationRef.current = null;
    setCalibration(null);
    setCalibratingUI({
      active: false,
      countdownSec: 3,
      progress: 0,
      notice: "Personal baseline cleared.",
    });
  }, []);

  const selectedPreset =
    DRILL_PRESETS.find((p) => p.id === selectedDrillId) ?? DRILL_PRESETS[0];

  const handleSelectDrill = useCallback((id: DrillId) => {
    if (drillTrackerRef.current) {
      drillTrackerRef.current = null;
      setDrillActive(false);
    }
    setSelectedDrillId(id);
    const preset = DRILL_PRESETS.find((p) => p.id === id) ?? DRILL_PRESETS[0];
    setDrillRemainingMs(preset.durationSec * 1000);
    setDrillElapsedMs(0);
    setDrillResult(null);
  }, []);

  const handleStartDrill = useCallback(() => {
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const tracker = new DrillSessionTracker(selectedDrillId);
    tracker.start(now);
    drillTrackerRef.current = tracker;
    setDrillResult(null);
    setDrillElapsedMs(0);
    setDrillRemainingMs(tracker.getPreset().durationSec * 1000);
    setDrillActive(true);
  }, [selectedDrillId]);

  const handleFinishDrill = useCallback(() => {
    const tracker = drillTrackerRef.current;
    if (!tracker) return;
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const res = tracker.finalize(now);
    drillTrackerRef.current = null;
    setDrillActive(false);
    setDrillElapsedMs(res.elapsedMs);
    setDrillResult(res);
  }, []);

  const handleSaveAndGoToInterview = useCallback(() => {
    if (calibrationRef.current) {
      saveCalibration(calibrationRef.current);
    }
    router.push("/dashboard");
  }, [router]);

  const delegateBadge =
    telemetry.delegate === "SIMULATED"
      ? "On-device • Simulated"
      : `On-device • ${telemetry.delegate}`;

  const statusItems: Array<{
    key: string;
    label: string;
    state: CoachingState["eyeContact"];
    icon: typeof Eye;
  }> = [
    {
      key: "eye",
      label: "Eye Contact",
      state: coaching.eyeContact,
      icon: Eye,
    },
    {
      key: "posture",
      label: "Posture",
      state: coaching.posture,
      icon: Activity,
    },
    {
      key: "hands",
      label: "Hands & Calmness",
      state: coaching.hands,
      icon: Hand,
    },
  ];

  const layerControls: Array<{
    key: keyof LayerToggles;
    label: string;
    description: string;
  }> = [
    {
      key: "postureSkeleton",
      label: "Posture Skeleton",
      description: "Shoulder level bar, vertical spine guide, and upper joints",
    },
    {
      key: "eyeGaze",
      label: "Eye Gaze Tracker",
      description: "Iris focus rings, lens target zone, and gaze drift arrow",
    },
    {
      key: "handsFidget",
      label: "Gesture & Fidget Guide",
      description: "Wrist markers and soft proximity halo after 2.5s debounce",
    },
  ];

  return (
    <div className="stack" data-testid="mirror-lab-studio">
      {/* Header */}
      <div className="between" style={{ gap: "16px", flexWrap: "wrap" }}>
        <div className="stack-xs">
          <div className="cluster" style={{ gap: "10px" }}>
            <h1 style={{ fontSize: "1.75rem", fontWeight: 600 }}>
              Mirror Lab
            </h1>
            <span
              className="badge"
              style={{
                background: "rgba(52, 211, 153, 0.14)",
                color: "#a7f3d0",
                borderColor: "rgba(52, 211, 153, 0.3)",
              }}
            >
              Practice Mode • 100% On-device
            </span>
          </div>
          <p className="muted">
            Calm, real-time camera presence coaching with zero LLM or API calls.
          </p>
        </div>
        <div className="cluster" style={{ gap: "10px" }}>
          <button
            type="button"
            className="button secondary"
            onClick={() => setSimulated((prev) => !prev)}
            aria-label={
              simulated ? "Switch to live camera" : "Switch to simulated feed"
            }
          >
            {simulated ? (
              <>
                <Camera size={15} aria-hidden="true" />
                Use Live Camera
              </>
            ) : (
              <>
                <Sparkles size={15} aria-hidden="true" />
                Simulated Feed
              </>
            )}
          </button>
          <button
            type="button"
            className="button"
            onClick={handleSaveAndGoToInterview}
          >
            Save Calibration &amp; Go to Interview
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Dismissible honest coaching accuracy note */}
      {!noteDismissed && (
        <div
          role="note"
          className="card between"
          style={{
            padding: "11px 16px",
            gap: "12px",
            borderColor: "rgba(148, 163, 184, 0.25)",
            background: "rgba(15, 23, 42, 0.6)",
          }}
        >
          <div className="cluster" style={{ gap: "10px" }}>
            <Info
              size={16}
              aria-hidden="true"
              style={{ color: "#94a3b8", flexShrink: 0 }}
            />
            <span className="small muted">
              Self-coaching preview — gaze accuracy can vary with glasses or
              lighting. Nothing recorded here is sent to servers or used in
              Hiring Mode.
            </span>
          </div>
          <button
            type="button"
            className="button ghost"
            aria-label="Dismiss coaching note"
            onClick={() => setNoteDismissed(true)}
            style={{ padding: "4px 6px" }}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Main Responsive Studio Grid */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
          gap: "20px",
          alignItems: "start",
        }}
      >
        {/* Left Column: Camera Viewport + Real-Time Status Strip */}
        <div className="stack" style={{ gridColumn: "span 1" }}>
          <div
            className="card"
            style={{
              padding: "12px",
              overflow: "hidden",
              borderColor: "rgba(148, 163, 184, 0.2)",
            }}
          >
            <div
              ref={viewportRef}
              style={{
                position: "relative",
                width: "100%",
                aspectRatio: "16 / 9",
                borderRadius: "12px",
                overflow: "hidden",
                background: "#0b1120",
              }}
            >
              {/* Raw unmirrored <video> fed to MediaPipe; visually mirrored via CSS ONLY */}
              <video
                ref={videoRef}
                playsInline
                muted
                aria-label="Mirror Lab webcam preview"
                style={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  objectFit: "cover",
                  transform: "scaleX(-1)",
                  opacity: simulated || cameraError ? 0 : 1,
                }}
              />

              {/* Synced HiDPI minimal HUD overlay (never mirrors text labels) */}
              <canvas
                ref={canvasRef}
                data-testid="mirror-lab-canvas"
                aria-label="Mirror Lab presence overlay"
                style={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  pointerEvents: "none",
                }}
              />

              {/* Top-left Device/FPS Badge */}
              <div
                style={{
                  position: "absolute",
                  top: "12px",
                  left: "12px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "5px 10px",
                  borderRadius: "999px",
                  background: "rgba(15, 23, 42, 0.78)",
                  border: "1px solid rgba(148, 163, 184, 0.28)",
                  fontSize: "0.75rem",
                  color: "#e2e8f0",
                  backdropFilter: "blur(6px)",
                }}
              >
                <Cpu size={13} aria-hidden="true" style={{ color: "#34d399" }} />
                <span>{delegateBadge}</span>
                {telemetry.fps > 0 && (
                  <span className="mono muted">• {telemetry.fps} FPS</span>
                )}
              </div>

              {/* Guided 3-Second Calibration Banner inside Viewport */}
              {calibratingUI.active && (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="calibration-countdown"
                  style={{
                    position: "absolute",
                    left: "50%",
                    bottom: "16px",
                    transform: "translateX(-50%)",
                    padding: "10px 18px",
                    borderRadius: "12px",
                    background: "rgba(15, 23, 42, 0.88)",
                    border: "1px solid rgba(52, 211, 153, 0.45)",
                    color: "#ecfdf5",
                    fontSize: "0.875rem",
                    fontWeight: 500,
                    textAlign: "center",
                    backdropFilter: "blur(8px)",
                    minWidth: "260px",
                  }}
                >
                  Look directly at your camera lens...{" "}
                  <strong className="mono">{calibratingUI.countdownSec}</strong>
                </div>
              )}

              {/* Camera Error / Permission Recovery State */}
              {!simulated && cameraError && (
                <div
                  role="alert"
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "12px",
                    padding: "24px",
                    textAlign: "center",
                    background: "rgba(11, 17, 32, 0.94)",
                  }}
                >
                  <CameraOff
                    size={28}
                    aria-hidden="true"
                    style={{ color: "#fbbf24" }}
                  />
                  <p style={{ maxWidth: "420px", fontSize: "0.92rem" }}>
                    {cameraError}
                  </p>
                  <div className="cluster" style={{ gap: "10px" }}>
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => setRetryCount((c) => c + 1)}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      Retry Camera
                    </button>
                    <button
                      type="button"
                      className="button"
                      onClick={() => setSimulated(true)}
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      Try Simulated Feed
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Simulated Scenario Quick-Switcher (visible in simulated/demo mode) */}
            {simulated && (
              <div
                className="between"
                style={{
                  marginTop: "10px",
                  paddingTop: "10px",
                  borderTop: "1px solid rgba(148, 163, 184, 0.14)",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <span className="small muted">Simulated feed posture:</span>
                <div className="cluster" style={{ gap: "6px", flexWrap: "wrap" }}>
                  {(
                    [
                      ["steady", "Steady"],
                      ["gaze_drift", "Gaze Drift"],
                      ["slouch", "Slouch"],
                      ["hand_near_face", "Hand Near Face"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={
                        syntheticScenario === id
                          ? "button small"
                          : "button ghost small"
                      }
                      style={{ padding: "4px 10px", fontSize: "0.78rem" }}
                      onClick={() => setSyntheticScenario(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Real-Time Status Strip: Three Calm Pills */}
          <div
            className="grid-3"
            style={{ gap: "12px" }}
            aria-label="Real-time presence status"
          >
            {statusItems.map((item) => {
              const Icon = item.icon;
              const palette = statusColors(item.state.status);
              return (
                <div
                  key={item.key}
                  className="card stack-xs"
                  data-testid={`status-pill-${item.key}`}
                  style={{
                    padding: "12px 14px",
                    background: palette.bg,
                    borderColor: palette.border,
                  }}
                >
                  <div className="between" style={{ gap: "8px" }}>
                    <span
                      className="cluster"
                      style={{ gap: "6px", fontSize: "0.84rem", fontWeight: 500 }}
                    >
                      <Icon size={15} aria-hidden="true" />
                      {item.label}
                    </span>
                    <span
                      style={{
                        width: "8px",
                        height: "8px",
                        borderRadius: "999px",
                        background: palette.dot,
                      }}
                      aria-hidden="true"
                    />
                  </div>
                  <strong style={{ fontSize: "0.92rem", color: palette.text }}>
                    {statusLabel(item.state.status)}
                  </strong>
                  {item.state.hint && (
                    <p className="small muted" style={{ fontSize: "0.76rem" }}>
                      {item.state.hint}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Right Column: Overlay Toggles, 3-Second Calibration & Zero-Cost Micro-Drills */}
        <div className="stack">
          {/* Interactive Overlay Layer Toggles */}
          <section className="card stack-sm" aria-label="Overlay layers">
            <div className="between">
              <h2 style={{ fontSize: "1.02rem", fontWeight: 600 }}>
                Overlay Layers
              </h2>
              <span className="small muted">Minimal HUD</span>
            </div>
            <div className="stack-xs">
              {layerControls.map((layer) => {
                const checked = toggles[layer.key];
                return (
                  <div
                    key={layer.key}
                    className="between"
                    style={{
                      padding: "10px 12px",
                      borderRadius: "10px",
                      background: "rgba(15, 23, 42, 0.45)",
                      border: "1px solid rgba(148, 163, 184, 0.14)",
                      gap: "12px",
                    }}
                  >
                    <div>
                      <div style={{ fontSize: "0.9rem", fontWeight: 500 }}>
                        {layer.label}
                      </div>
                      <p className="muted small" style={{ fontSize: "0.78rem" }}>
                        {layer.description}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      aria-label={layer.label}
                      onClick={() => toggleLayer(layer.key)}
                      style={{
                        position: "relative",
                        width: "44px",
                        height: "24px",
                        borderRadius: "999px",
                        border: "1px solid rgba(148, 163, 184, 0.35)",
                        background: checked
                          ? "rgba(52, 211, 153, 0.85)"
                          : "rgba(51, 65, 85, 0.85)",
                        cursor: "pointer",
                        flexShrink: 0,
                        transition: "background 160ms ease",
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          position: "absolute",
                          top: "2px",
                          left: checked ? "22px" : "2px",
                          width: "18px",
                          height: "18px",
                          borderRadius: "999px",
                          background: "#ffffff",
                          transition: "left 160ms ease",
                        }}
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 3-Second Personal Baseline Calibration */}
          <section className="card stack-sm" aria-label="Personal calibration">
            <div className="between" style={{ gap: "10px" }}>
              <div className="cluster" style={{ gap: "8px" }}>
                <Crosshair
                  size={16}
                  aria-hidden="true"
                  style={{ color: "#34d399" }}
                />
                <h2 style={{ fontSize: "1.02rem", fontWeight: 600 }}>
                  3-Second Camera Calibration
                </h2>
              </div>
              {calibration && (
                <span
                  data-testid="calibration-saved-badge"
                  className="badge"
                  style={{
                    background: "rgba(52, 211, 153, 0.14)",
                    color: "#a7f3d0",
                    borderColor: "rgba(52, 211, 153, 0.35)",
                  }}
                >
                  <CheckCircle2 size={12} aria-hidden="true" />
                  Baseline saved
                </span>
              )}
            </div>

            <p className="small muted">
              Look directly at your webcam lens for 3 seconds so Mirror Lab
              measures eye contact and posture relative to your natural setup.
            </p>

            {calibratingUI.active && (
              <div
                style={{
                  width: "100%",
                  height: "6px",
                  borderRadius: "999px",
                  background: "rgba(148, 163, 184, 0.2)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    width: `${Math.round(calibratingUI.progress * 100)}%`,
                    height: "100%",
                    background: "#34d399",
                    transition: "width 120ms linear",
                  }}
                />
              </div>
            )}

            {calibratingUI.notice && (
              <p
                className="small"
                role="status"
                style={{ color: "#a7f3d0", fontSize: "0.82rem" }}
              >
                {calibratingUI.notice}
              </p>
            )}

            <div className="cluster" style={{ gap: "10px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="button"
                disabled={calibratingUI.active}
                onClick={handleStartCalibration}
              >
                <Crosshair size={15} aria-hidden="true" />
                {calibratingUI.active
                  ? `Calibrating... ${calibratingUI.countdownSec}`
                  : "Calibrate (3s)"}
              </button>
              {calibration && (
                <button
                  type="button"
                  className="button ghost"
                  onClick={handleResetCalibration}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  Reset Baseline
                </button>
              )}
            </div>
          </section>

          {/* Zero-Cost Micro-Drills Panel */}
          <section className="card stack-sm" aria-label="Self-coaching micro-drills">
            <div className="between" style={{ gap: "8px" }}>
              <div className="cluster" style={{ gap: "8px" }}>
                <Timer
                  size={16}
                  aria-hidden="true"
                  style={{ color: "#34d399" }}
                />
                <h2 style={{ fontSize: "1.02rem", fontWeight: 600 }}>
                  Zero-Cost Micro-Drills
                </h2>
              </div>
              <span className="small muted">$0 API calls</span>
            </div>

            <div className="stack-xs" role="radiogroup" aria-label="Select a micro-drill">
              {DRILL_PRESETS.map((preset) => {
                const selected = preset.id === selectedDrillId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => handleSelectDrill(preset.id)}
                    style={{
                      textAlign: "left",
                      padding: "10px 12px",
                      borderRadius: "10px",
                      cursor: "pointer",
                      background: selected
                        ? "rgba(52, 211, 153, 0.12)"
                        : "rgba(15, 23, 42, 0.45)",
                      border: selected
                        ? "1px solid rgba(52, 211, 153, 0.45)"
                        : "1px solid rgba(148, 163, 184, 0.16)",
                      color: "inherit",
                    }}
                  >
                    <div className="between" style={{ gap: "8px" }}>
                      <strong style={{ fontSize: "0.88rem" }}>
                        {preset.title}
                      </strong>
                      <span className="mono small muted">
                        {preset.durationSec}s
                      </span>
                    </div>
                    <p
                      className="muted small"
                      style={{ marginTop: "3px", fontSize: "0.78rem" }}
                    >
                      {preset.subtitle}
                    </p>
                  </button>
                );
              })}
            </div>

            <div
              className="inset stack-xs"
              style={{
                padding: "12px",
                borderRadius: "10px",
                background: "rgba(15, 23, 42, 0.6)",
              }}
            >
              <div className="between">
                <span className="small muted">Drill prompt</span>
                <span
                  className="mono"
                  data-testid="drill-timer"
                  style={{ fontSize: "1.05rem", fontWeight: 600 }}
                >
                  {formatTimer(drillRemainingMs)}
                </span>
              </div>
              <p className="small" style={{ lineHeight: 1.45 }}>
                {selectedPreset.prompt}
              </p>
              <div className="cluster" style={{ gap: "10px", marginTop: "4px" }}>
                {!drillActive ? (
                  <button
                    type="button"
                    className="button"
                    onClick={handleStartDrill}
                  >
                    <Play size={14} aria-hidden="true" />
                    Start Drill
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={handleFinishDrill}
                  >
                    <Square size={14} aria-hidden="true" />
                    Finish &amp; Score
                  </button>
                )}
                {drillActive && (
                  <span className="small muted">
                    Tracking live ({Math.round(drillElapsedMs / 1000)}s elapsed)
                  </span>
                )}
              </div>
            </div>

            {/* Instant Local Drill Scorecard */}
            {drillResult && (
              <div
                className="card stack-sm"
                data-testid="drill-scorecard"
                style={{
                  padding: "14px",
                  borderColor: "rgba(52, 211, 153, 0.4)",
                  background: "rgba(16, 185, 129, 0.08)",
                }}
              >
                <div className="between">
                  <strong style={{ fontSize: "0.95rem", color: "#a7f3d0" }}>
                    Local Drill Scorecard
                  </strong>
                  <span className="small muted">
                    {Math.max(1, Math.round(drillResult.elapsedMs / 1000))}s
                    recorded
                  </span>
                </div>

                <div className="grid-3" style={{ gap: "10px" }}>
                  <div className="stack-xs">
                    <span className="small muted">Eye-aligned</span>
                    <strong className="mono" style={{ fontSize: "1.15rem" }}>
                      {drillResult.eyeAlignedPct}%
                    </strong>
                  </div>
                  <div className="stack-xs">
                    <span className="small muted">Posture-aligned</span>
                    <strong className="mono" style={{ fontSize: "1.15rem" }}>
                      {drillResult.postureAlignedPct}%
                    </strong>
                  </div>
                  <div className="stack-xs">
                    <span className="small muted">Calm stability</span>
                    <strong className="mono" style={{ fontSize: "1.15rem" }}>
                      {drillResult.calmStabilityScore}/100
                    </strong>
                  </div>
                </div>

                <p className="small muted">{drillResult.summaryTip}</p>

                <button
                  type="button"
                  className="button"
                  onClick={handleSaveAndGoToInterview}
                >
                  Save Calibration &amp; Go to Interview
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
