"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowRight,
  Award,
  Camera,
  CameraOff,
  CheckCircle2,
  Cpu,
  Crosshair,
  Eye,
  Flame,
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
  PresencePointsTracker,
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
  type PresencePointsSnapshot,
  type RuntimeTelemetry,
  type SyntheticScenario,
} from "@/lib/vision/mirrorLab";

const INITIAL_COACHING: CoachingState = {
  eyeContact: { status: "inactive", deviationMs: 0, recoveryMs: 0, hint: null },
  posture: { status: "inactive", deviationMs: 0, recoveryMs: 0, hint: null },
  hands: { status: "inactive", deviationMs: 0, recoveryMs: 0, hint: null },
  overallCalmScore: 100,
};

const INITIAL_POINTS: PresencePointsSnapshot = {
  points: 0,
  streakSec: 0,
  greenCount: 0,
  redCount: 0,
  recentEvents: [],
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
      return "Needs fix";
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
        bg: "rgba(34, 197, 94, 0.11)",
        border: "rgba(34, 197, 94, 0.42)",
        dot: "#22c55e",
        text: "#86efac",
      };
    case "drifting":
      return {
        bg: "rgba(239, 68, 68, 0.13)",
        border: "rgba(239, 68, 68, 0.48)",
        dot: "#ef4444",
        text: "#fca5a5",
      };
    case "low_confidence":
      return {
        bg: "rgba(148, 163, 184, 0.12)",
        border: "rgba(148, 163, 184, 0.3)",
        dot: "#94a3b8",
        text: "#cbd5e1",
      };
    case "inactive":
    default:
      return {
        bg: "var(--surface)",
        border: "var(--border)",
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
  const [pointsSnapshot, setPointsSnapshot] =
    useState<PresencePointsSnapshot>(INITIAL_POINTS);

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
  const pointsTrackerRef = useRef<PresencePointsTracker>(
    new PresencePointsTracker(),
  );
  const drillTrackerRef = useRef<DrillSessionTracker | null>(null);
  const viewportSizeRef = useRef<{ width: number; height: number }>({
    width: 960,
    height: 540,
  });
  const lastUiSyncRef = useRef<number>(0);

  useEffect(() => {
    togglesRef.current = toggles;
  }, [toggles]);

  useEffect(() => {
    calibrationRef.current = calibration;
  }, [calibration]);

  useEffect(() => {
    const saved = loadCalibration();
    if (!saved) return;
    const id = window.setTimeout(() => {
      setCalibration(saved);
    }, 0);
    return () => window.clearTimeout(id);
  }, []);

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

  useEffect(() => {
    syntheticScenarioRef.current = syntheticScenario;
    runtimeRef.current?.setSyntheticScenario(syntheticScenario);
  }, [syntheticScenario]);

  useEffect(() => {
    let cancelled = false;
    let acquiredStream: MediaStream | null = null;

    gazeTrackerRef.current.reset();
    postureTrackerRef.current.reset();
    coachingMachineRef.current.reset();
    pointsTrackerRef.current.reset();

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

        const gaze = gazeTrackerRef.current.update(rawFrame.face, cal, tMs);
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
        const nextPoints = pointsTrackerRef.current.update(tMs, nextCoaching);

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

        if (tMs - lastUiSyncRef.current >= 140) {
          lastUiSyncRef.current = tMs;
          setCoaching(nextCoaching);
          setPointsSnapshot(nextPoints);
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
            "Webcam access is unavailable in this browser. Switch to the Simulated Feed to preview Mirror Lab.",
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
              ? "Camera permission was denied. Allow webcam access in your browser settings or try the Simulated Feed."
              : "Could not access your webcam. Check that no other app is using it, or try the Simulated Feed.";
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

  const handleResetPoints = useCallback(() => {
    pointsTrackerRef.current.reset();
    setPointsSnapshot(INITIAL_POINTS);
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

  const anyRed =
    coaching.posture.status === "drifting" ||
    coaching.eyeContact.status === "drifting" ||
    coaching.hands.status === "drifting";
  const allGreen =
    coaching.posture.status === "aligned" &&
    coaching.eyeContact.status === "aligned" &&
    coaching.hands.status === "aligned";

  const stageBorderColor = anyRed
    ? "rgba(239, 68, 68, 0.55)"
    : allGreen
      ? "rgba(34, 197, 94, 0.45)"
      : "var(--border-strong)";

  const statusItems: Array<{
    key: string;
    label: string;
    goodText: string;
    pointTag: string;
    state: CoachingState["eyeContact"];
    icon: typeof Eye;
  }> = [
    {
      key: "posture",
      label: "Posture",
      goodText: "Sitting tall & level",
      pointTag: coaching.posture.status === "drifting" ? "−5 pts" : "+5 pts",
      state: coaching.posture,
      icon: Activity,
    },
    {
      key: "eye",
      label: "Eye Contact",
      goodText: "Steady gaze on camera",
      pointTag: coaching.eyeContact.status === "drifting" ? "−5 pts" : "+5 pts",
      state: coaching.eyeContact,
      icon: Eye,
    },
    {
      key: "hands",
      label: "Hands & Calmness",
      goodText: "Relaxed, natural gestures",
      pointTag: coaching.hands.status === "drifting" ? "−3 pts" : "+5 pts",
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
      description: "Shoulder line and spine alignment guide",
    },
    {
      key: "eyeGaze",
      label: "Eye Gaze Tracker",
      description: "Iris focus rings, lens target, and eye movement cue",
    },
    {
      key: "handsFidget",
      label: "Gesture & Fidget Guide",
      description: "Wrist markers and hand-near-face alert",
    },
  ];

  return (
    <div className="stack" data-testid="mirror-lab-studio">
      {/* Compact Header */}
      <div className="between" style={{ gap: "14px", flexWrap: "wrap" }}>
        <div className="stack-xs">
          <div className="cluster" style={{ gap: "10px", flexWrap: "wrap" }}>
            <h1 style={{ fontSize: "1.75rem", fontWeight: 600 }}>Mirror Lab</h1>
            <span className="badge success">Practice Mode • On-device</span>
          </div>
          <p className="muted">
            Green signals earn points for good posture, steady eyes, and calm
            gestures; red signals show what to adjust right away.
          </p>
        </div>
        <div className="cluster" style={{ gap: "10px", flexWrap: "wrap" }}>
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
            className="button accent"
            onClick={handleSaveAndGoToInterview}
          >
            Save Calibration &amp; Go to Interview
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Dismissible quiet coaching note (flat hairline strip, no card) */}
      {!noteDismissed && (
        <div role="note" className="mirror-lab-note-strip">
          <div className="cluster" style={{ gap: "8px" }}>
            <Info
              size={14}
              aria-hidden="true"
              style={{ color: "var(--muted)", flexShrink: 0 }}
            />
            <span className="small muted">
              Self-coaching preview — gaze accuracy can vary with glasses or
              lighting. Everything stays private on your device.
            </span>
          </div>
          <button
            type="button"
            className="button ghost"
            aria-label="Dismiss coaching note"
            onClick={() => setNoteDismissed(true)}
            style={{ padding: "2px 6px", minHeight: "auto" }}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Prominent Camera-First Studio Layout (open hairline canvas, zero clutter) */}
      <div className="mirror-lab-layout">
        {/* MAIN PROMINENT COLUMN: Large Camera Display + Open Green/Red Signals + Points */}
        <div className="mirror-lab-stage-col">
          <div>
            <div
              ref={viewportRef}
              style={{
                position: "relative",
                width: "100%",
                aspectRatio: "16 / 9",
                minHeight: "360px",
                borderRadius: "14px",
                overflow: "hidden",
                background: "#121316",
                border: `1.5px solid ${stageBorderColor}`,
                transition: "border-color 220ms ease",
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

              {/* Synced HiDPI minimal HUD overlay */}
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
                  background: "rgba(20, 21, 23, 0.82)",
                  border: "1px solid var(--border-strong)",
                  fontSize: "0.75rem",
                  color: "var(--foreground)",
                  backdropFilter: "blur(6px)",
                }}
              >
                <Cpu
                  size={13}
                  aria-hidden="true"
                  style={{ color: "#22c55e" }}
                />
                <span>{delegateBadge}</span>
                {telemetry.fps > 0 && (
                  <span className="mono muted">• {telemetry.fps} FPS</span>
                )}
              </div>

              {/* Top-right Live Points HUD Badge */}
              <div
                data-testid="camera-points-badge"
                style={{
                  position: "absolute",
                  top: "12px",
                  right: "12px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "7px",
                  padding: "5px 12px",
                  borderRadius: "999px",
                  background: "rgba(20, 21, 23, 0.84)",
                  border: `1px solid ${stageBorderColor}`,
                  fontSize: "0.78rem",
                  fontWeight: 700,
                  color: "var(--foreground)",
                  backdropFilter: "blur(6px)",
                }}
              >
                <Award
                  size={14}
                  aria-hidden="true"
                  style={{ color: "var(--orange)" }}
                />
                <span className="mono">{pointsSnapshot.points} pts</span>
                {pointsSnapshot.streakSec >= 3 && (
                  <span
                    className="mono"
                    style={{
                      color: "#86efac",
                      fontSize: "0.72rem",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "3px",
                    }}
                  >
                    <Flame size={12} aria-hidden="true" />
                    {pointsSnapshot.streakSec}s
                  </span>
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
                    bottom: "18px",
                    transform: "translateX(-50%)",
                    padding: "10px 20px",
                    borderRadius: "12px",
                    background: "rgba(20, 21, 23, 0.9)",
                    border: "1px solid rgba(34, 197, 94, 0.55)",
                    color: "#f2f4f1",
                    fontSize: "0.9rem",
                    fontWeight: 600,
                    textAlign: "center",
                    backdropFilter: "blur(8px)",
                    minWidth: "270px",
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
                    background: "rgba(20, 21, 23, 0.95)",
                  }}
                >
                  <CameraOff
                    size={28}
                    aria-hidden="true"
                    style={{ color: "#f87171" }}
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
                      className="button accent"
                      onClick={() => setSimulated(true)}
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      Try Simulated Feed
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Simulated Scenario Quick-Switcher (open row right under camera) */}
            {simulated && (
              <div
                className="between"
                style={{
                  marginTop: "10px",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <span className="small muted">Test live signals:</span>
                <div
                  className="cluster"
                  style={{ gap: "6px", flexWrap: "wrap" }}
                >
                  {(
                    [
                      ["steady", "Steady (Green)"],
                      ["rapid_eyes", "Fast Eyes (Red)"],
                      ["gaze_drift", "Look Away (Red)"],
                      ["slouch", "Bad Posture (Red)"],
                      ["hand_near_face", "Hand Near Face (Red)"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={
                        syntheticScenario === id
                          ? "button sm"
                          : "button ghost sm"
                      }
                      style={{
                        padding: "4px 10px",
                        minHeight: "30px",
                        fontSize: "0.78rem",
                      }}
                      onClick={() => setSyntheticScenario(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Open Flat Green / Red Signal Strip (hairline dividers, no boxes) */}
          <div
            className="mirror-lab-signals-grid"
            aria-label="Real-time presence status"
          >
            {statusItems.map((item) => {
              const Icon = item.icon;
              const palette = statusColors(item.state.status);
              const isGreen = item.state.status === "aligned";
              const isRed = item.state.status === "drifting";
              return (
                <div
                  key={item.key}
                  className="mirror-lab-signal-item"
                  data-testid={`status-pill-${item.key}`}
                >
                  <div className="between" style={{ gap: "8px" }}>
                    <span
                      className="cluster"
                      style={{
                        gap: "6px",
                        fontSize: "0.84rem",
                        fontWeight: 600,
                        color: "var(--soft)",
                      }}
                    >
                      <Icon size={14} aria-hidden="true" />
                      {item.label}
                    </span>
                    <span
                      className="cluster"
                      style={{ gap: "6px", fontSize: "0.75rem" }}
                    >
                      {(isGreen || isRed) && (
                        <strong
                          className="mono"
                          style={{ color: palette.text }}
                        >
                          {item.pointTag}
                        </strong>
                      )}
                      <span
                        style={{
                          width: "9px",
                          height: "9px",
                          borderRadius: "999px",
                          background: palette.dot,
                          boxShadow: isGreen
                            ? "0 0 0 3px rgba(34, 197, 94, 0.24)"
                            : isRed
                              ? "0 0 0 3px rgba(239, 68, 68, 0.28)"
                              : undefined,
                        }}
                        aria-hidden="true"
                      />
                    </span>
                  </div>
                  <strong style={{ fontSize: "0.96rem", color: palette.text }}>
                    {statusLabel(item.state.status)}
                  </strong>
                  <p className="small muted" style={{ fontSize: "0.78rem" }}>
                    {item.state.hint ??
                      (isGreen ? item.goodText : "Waiting for camera…")}
                  </p>
                </div>
              );
            })}
          </div>

          {/* Open Flat Practice Points Strip (no card box) */}
          <section
            className="mirror-lab-points-bar"
            aria-label="Collected practice points"
            data-testid="presence-points-panel"
          >
            <div className="between" style={{ gap: "12px", flexWrap: "wrap" }}>
              <div
                className="cluster"
                style={{ gap: "12px", flexWrap: "wrap" }}
              >
                <div className="cluster" style={{ gap: "7px" }}>
                  <Award
                    size={17}
                    aria-hidden="true"
                    style={{ color: "var(--orange)" }}
                  />
                  <strong style={{ fontSize: "0.96rem" }}>
                    Practice Points
                  </strong>
                </div>
                <span
                  data-testid="presence-points"
                  className="mono"
                  style={{
                    fontSize: "1.15rem",
                    fontWeight: 700,
                    color: "#86efac",
                  }}
                >
                  {pointsSnapshot.points} pts
                </span>
                <span className="small muted">
                  <strong className="mono" style={{ color: "#86efac" }}>
                    {pointsSnapshot.greenCount}
                  </strong>{" "}
                  green ·{" "}
                  <strong className="mono" style={{ color: "#fca5a5" }}>
                    {pointsSnapshot.redCount}
                  </strong>{" "}
                  red
                  {pointsSnapshot.streakSec > 0 && (
                    <>
                      {" "}
                      ·{" "}
                      <strong
                        className="mono"
                        style={{ color: "var(--orange)" }}
                      >
                        {pointsSnapshot.streakSec}s streak
                      </strong>
                    </>
                  )}
                </span>
              </div>
              <button
                type="button"
                className="button ghost sm"
                onClick={handleResetPoints}
              >
                <RotateCcw size={13} aria-hidden="true" />
                Reset Points
              </button>
            </div>

            {pointsSnapshot.recentEvents.length > 0 ? (
              <div
                className="cluster"
                style={{ gap: "8px", flexWrap: "wrap" }}
                aria-label="Recent signal events"
              >
                {pointsSnapshot.recentEvents.map((ev) => {
                  const isPos = ev.tone === "green";
                  return (
                    <span
                      key={ev.id}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        padding: "3px 9px",
                        borderRadius: "999px",
                        fontSize: "0.75rem",
                        background: isPos
                          ? "rgba(34, 197, 94, 0.1)"
                          : "rgba(239, 68, 68, 0.11)",
                        color: isPos ? "#86efac" : "#fca5a5",
                      }}
                    >
                      <strong className="mono">
                        {ev.delta > 0 ? `+${ev.delta}` : ev.delta}
                      </strong>
                      <span>{ev.reason}</span>
                    </span>
                  );
                })}
              </div>
            ) : (
              <p className="small muted">
                Hold steady posture, eye contact, and calm gestures to earn +5
                points every 2 seconds (and +10 streak bonuses).
              </p>
            )}
          </section>
        </div>

        {/* FLAT OPEN SIDE RAIL: Hairline-separated Visual Guides, Calibration & Drills */}
        <div className="mirror-lab-rail">
          {/* Interactive Overlay Layer Toggles */}
          <section className="mirror-lab-section" aria-label="Overlay layers">
            <div className="between">
              <h2 style={{ fontSize: "0.96rem", fontWeight: 600 }}>
                Visual Guides
              </h2>
              <span className="small muted">On / Off</span>
            </div>
            <div>
              {layerControls.map((layer) => {
                const checked = toggles[layer.key];
                return (
                  <div key={layer.key} className="mirror-lab-toggle-row">
                    <div>
                      <div style={{ fontSize: "0.86rem", fontWeight: 600 }}>
                        {layer.label}
                      </div>
                      <p className="muted small" style={{ fontSize: "0.75rem" }}>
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
                        width: "42px",
                        height: "23px",
                        borderRadius: "999px",
                        border: "1px solid var(--border-strong)",
                        background: checked ? "#22c55e" : "var(--surface-3)",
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
                          left: checked ? "21px" : "2px",
                          width: "17px",
                          height: "17px",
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
          <section
            className="mirror-lab-section"
            aria-label="Personal calibration"
          >
            <div className="between" style={{ gap: "8px" }}>
              <div className="cluster" style={{ gap: "7px" }}>
                <Crosshair
                  size={15}
                  aria-hidden="true"
                  style={{ color: "#22c55e" }}
                />
                <h2 style={{ fontSize: "0.96rem", fontWeight: 600 }}>
                  Camera Calibration
                </h2>
              </div>
              {calibration && (
                <span
                  data-testid="calibration-saved-badge"
                  className="badge success"
                >
                  <CheckCircle2 size={12} aria-hidden="true" />
                  Baseline saved
                </span>
              )}
            </div>

            <p className="small muted">
              Look straight at your camera for 3 seconds so posture and eye
              signals match your desk height.
            </p>

            {calibratingUI.active && (
              <div
                style={{
                  width: "100%",
                  height: "5px",
                  borderRadius: "999px",
                  background: "var(--surface-3)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    width: `${Math.round(calibratingUI.progress * 100)}%`,
                    height: "100%",
                    background: "#22c55e",
                    transition: "width 120ms linear",
                  }}
                />
              </div>
            )}

            {calibratingUI.notice && (
              <p
                className="small"
                role="status"
                style={{ color: "#86efac", fontSize: "0.8rem" }}
              >
                {calibratingUI.notice}
              </p>
            )}

            <div className="cluster" style={{ gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="button sm"
                disabled={calibratingUI.active}
                onClick={handleStartCalibration}
              >
                <Crosshair size={14} aria-hidden="true" />
                {calibratingUI.active
                  ? `Calibrating... ${calibratingUI.countdownSec}`
                  : "Calibrate (3s)"}
              </button>
              {calibration && (
                <button
                  type="button"
                  className="button ghost sm"
                  onClick={handleResetCalibration}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  Reset Baseline
                </button>
              )}
            </div>
          </section>

          {/* Zero-Cost Micro-Drills Section */}
          <section
            className="mirror-lab-section"
            aria-label="Self-coaching micro-drills"
          >
            <div className="between" style={{ gap: "8px" }}>
              <div className="cluster" style={{ gap: "7px" }}>
                <Timer
                  size={15}
                  aria-hidden="true"
                  style={{ color: "var(--orange)" }}
                />
                <h2 style={{ fontSize: "0.96rem", fontWeight: 600 }}>
                  Quick Warm-Up Drills
                </h2>
              </div>
              <span className="small muted">Free · Instant</span>
            </div>

            <div role="radiogroup" aria-label="Select a micro-drill">
              {DRILL_PRESETS.map((preset) => {
                const selected = preset.id === selectedDrillId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={
                      "mirror-lab-drill-btn" + (selected ? " is-selected" : "")
                    }
                    onClick={() => handleSelectDrill(preset.id)}
                  >
                    <div className="between" style={{ gap: "8px" }}>
                      <strong style={{ fontSize: "0.84rem" }}>
                        {preset.title}
                      </strong>
                      <span className="mono small muted">
                        {preset.durationSec}s
                      </span>
                    </div>
                    <p
                      className="muted small"
                      style={{ marginTop: "2px", fontSize: "0.75rem" }}
                    >
                      {preset.subtitle}
                    </p>
                  </button>
                );
              })}
            </div>

            <div
              className="stack-xs"
              style={{
                paddingTop: "10px",
                borderTop: "1px solid var(--border)",
              }}
            >
              <div className="between">
                <span className="small muted">Speaking prompt</span>
                <span
                  className="mono"
                  data-testid="drill-timer"
                  style={{ fontSize: "1rem", fontWeight: 700 }}
                >
                  {formatTimer(drillRemainingMs)}
                </span>
              </div>
              <p className="small" style={{ lineHeight: 1.42 }}>
                {selectedPreset.prompt}
              </p>
              <div className="cluster" style={{ gap: "8px", marginTop: "4px" }}>
                {!drillActive ? (
                  <button
                    type="button"
                    className="button sm"
                    onClick={handleStartDrill}
                  >
                    <Play size={13} aria-hidden="true" />
                    Start Drill
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button secondary sm"
                    onClick={handleFinishDrill}
                  >
                    <Square size={13} aria-hidden="true" />
                    Finish &amp; Score
                  </button>
                )}
                {drillActive && (
                  <span className="small muted">
                    {Math.round(drillElapsedMs / 1000)}s elapsed
                  </span>
                )}
              </div>
            </div>

            {/* Instant Local Drill Scorecard (sole subtle focal card when complete) */}
            {drillResult && (
              <div
                className="card stack-sm"
                data-testid="drill-scorecard"
                style={{
                  padding: "14px",
                  borderColor: "rgba(34, 197, 94, 0.45)",
                  background: "rgba(34, 197, 94, 0.07)",
                }}
              >
                <div className="between">
                  <strong style={{ fontSize: "0.92rem", color: "#86efac" }}>
                    Drill Scorecard
                  </strong>
                  <span
                    className="mono small"
                    style={{ color: "var(--orange)" }}
                  >
                    +{drillResult.pointsEarned} pts
                  </span>
                </div>

                <div className="grid-3" style={{ gap: "8px" }}>
                  <div className="stack-xs">
                    <span className="small muted">Eye-aligned</span>
                    <strong className="mono" style={{ fontSize: "1.05rem" }}>
                      {drillResult.eyeAlignedPct}%
                    </strong>
                  </div>
                  <div className="stack-xs">
                    <span className="small muted">Posture-aligned</span>
                    <strong className="mono" style={{ fontSize: "1.05rem" }}>
                      {drillResult.postureAlignedPct}%
                    </strong>
                  </div>
                  <div className="stack-xs">
                    <span className="small muted">Calm stability</span>
                    <strong className="mono" style={{ fontSize: "1.05rem" }}>
                      {drillResult.calmStabilityScore}/100
                    </strong>
                  </div>
                </div>

                <p className="small muted">{drillResult.summaryTip}</p>

                <button
                  type="button"
                  className="button accent sm"
                  onClick={handleSaveAndGoToInterview}
                >
                  Save Calibration &amp; Go to Interview
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
