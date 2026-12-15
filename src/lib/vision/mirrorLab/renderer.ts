import { clamp } from "@/lib/utils/math";
import {
  computeCoverTransform,
  projectDirectionVector,
  projectLandmark,
} from "./projection";
import type {
  CoachingIndicatorStatus,
  CoachingState,
  CoverTransform,
  GazeReading,
  LayerToggles,
  PostureReading,
} from "./types";

export type OverlayPalette = {
  stroke: string;
  softFill: string;
  glow: string;
  label: string;
};

/**
 * Clear visual signal color mapping:
 * - aligned -> unmistakable Green (correct posture, steady eye contact, calm hands)
 * - drifting -> unmistakable Red (incorrect posture, eyes moving too quickly / looking away, restless hands)
 * - low_confidence / inactive -> muted slate
 */
export function getCoachingPalette(
  status: CoachingIndicatorStatus,
): OverlayPalette {
  switch (status) {
    case "aligned":
      return {
        stroke: "rgba(34, 197, 94, 0.94)", // green-500
        softFill: "rgba(34, 197, 94, 0.16)",
        glow: "rgba(34, 197, 94, 0.36)",
        label: "#86efac",
      };
    case "drifting":
      return {
        stroke: "rgba(239, 68, 68, 0.95)", // red-500
        softFill: "rgba(239, 68, 68, 0.18)",
        glow: "rgba(239, 68, 68, 0.36)",
        label: "#fca5a5",
      };
    case "low_confidence":
      return {
        stroke: "rgba(148, 163, 184, 0.8)", // slate-400
        softFill: "rgba(148, 163, 184, 0.14)",
        glow: "rgba(148, 163, 184, 0.2)",
        label: "#cbd5e1",
      };
    case "inactive":
    default:
      return {
        stroke: "rgba(148, 163, 184, 0.45)",
        softFill: "rgba(148, 163, 184, 0.08)",
        glow: "rgba(148, 163, 184, 0.12)",
        label: "#94a3b8",
      };
  }
}

export type CanvasSyncResult = {
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  backingWidth: number;
  backingHeight: number;
};

/**
 * Synchronizes an HTML5 canvas backing buffer to the rendered CSS box and
 * `window.devicePixelRatio` so HUD vectors stay crisp on HiDPI screens.
 */
export function syncCanvasToViewport(
  canvas: Pick<HTMLCanvasElement, "width" | "height" | "style">,
  cssWidth: number,
  cssHeight: number,
  dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
): CanvasSyncResult {
  const safeDpr = clamp(Number.isFinite(dpr) ? dpr : 1, 1, 3);
  const w = Math.max(1, Math.round(cssWidth));
  const h = Math.max(1, Math.round(cssHeight));
  const backingWidth = Math.round(w * safeDpr);
  const backingHeight = Math.round(h * safeDpr);

  if (canvas.width !== backingWidth) canvas.width = backingWidth;
  if (canvas.height !== backingHeight) canvas.height = backingHeight;
  if (canvas.style) {
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
  }

  return {
    cssWidth: w,
    cssHeight: h,
    dpr: safeDpr,
    backingWidth,
    backingHeight,
  };
}

export type MirrorLabRenderInput = {
  width: number;
  height: number;
  dpr?: number;
  sourceWidth: number;
  sourceHeight: number;
  mirrored?: boolean;
  simulatedBackdrop?: boolean;
  toggles: LayerToggles;
  gaze: GazeReading;
  posture: PostureReading;
  coaching: CoachingState;
  calibrating?: {
    active: boolean;
    countdownSec: number;
    progress: number;
  };
};

export type OverlayDrawPlan = {
  transform: CoverTransform;
  drawPosture: boolean;
  drawGaze: boolean;
  drawHands: boolean;
  posturePalette: OverlayPalette;
  gazePalette: OverlayPalette;
  handsPalette: OverlayPalette;
  showHandHalo: boolean;
  showDriftArrow: boolean;
  lensTarget: { x: number; y: number };
  irisLeft: { x: number; y: number } | null;
  irisRight: { x: number; y: number } | null;
  gazeArrow: { fromX: number; fromY: number; toX: number; toY: number } | null;
  statusLabel: string | null;
};

/**
 * Computes pure, deterministic draw state for all three toggleable HUD layers
 * so geometry, colors, and unmirrored text labels are cleanly testable.
 */
export function resolveOverlayDrawPlan(
  input: MirrorLabRenderInput,
): OverlayDrawPlan {
  const mirrored = input.mirrored ?? true;
  const transform = computeCoverTransform(
    input.sourceWidth,
    input.sourceHeight,
    input.width,
    input.height,
  );

  const posturePalette = getCoachingPalette(input.coaching.posture.status);
  const gazePalette = getCoachingPalette(input.coaching.eyeContact.status);
  const handsPalette = getCoachingPalette(input.coaching.hands.status);

  const drawPosture = Boolean(
    input.toggles.postureSkeleton && input.posture.valid && input.posture.landmarks,
  );
  const drawGaze = Boolean(input.toggles.eyeGaze);
  const drawHands = Boolean(
    input.toggles.handsFidget && input.posture.valid && input.posture.landmarks,
  );

  const lensTarget = {
    x: input.width / 2,
    y: Math.max(28, Math.min(44, input.height * 0.085)),
  };

  const irisLeft =
    input.gaze.hasFace && input.gaze.irisLeft
      ? projectLandmark(input.gaze.irisLeft, transform, mirrored)
      : null;
  const irisRight =
    input.gaze.hasFace && input.gaze.irisRight
      ? projectLandmark(input.gaze.irisRight, transform, mirrored)
      : null;

  const driftMag = Math.hypot(input.gaze.driftVector.x, input.gaze.driftVector.y);
  const showDriftArrow =
    drawGaze &&
    input.gaze.hasFace &&
    !input.gaze.lowConfidence &&
    (input.coaching.eyeContact.status === "drifting" || driftMag > 0.22);

  let gazeArrow: OverlayDrawPlan["gazeArrow"] = null;
  if (showDriftArrow) {
    const originX =
      irisLeft && irisRight ? (irisLeft.x + irisRight.x) / 2 : lensTarget.x;
    const originY =
      irisLeft && irisRight
        ? (irisLeft.y + irisRight.y) / 2
        : input.height * 0.38;

    // Gaze +Y is upward while canvas +Y is downward -> negate Y for screen space.
    const vec = projectDirectionVector(
      input.gaze.driftVector.x,
      -input.gaze.driftVector.y,
      mirrored,
    );
    const arrowLen = clamp(driftMag * 56, 18, 64);
    const norm = Math.max(Math.hypot(vec.dx, vec.dy), 0.001);
    gazeArrow = {
      fromX: originX,
      fromY: originY,
      toX: originX + (vec.dx / norm) * arrowLen,
      toY: originY + (vec.dy / norm) * arrowLen,
    };
  }

  const showHandHalo =
    drawHands && input.coaching.hands.status === "drifting";

  let statusLabel: string | null = null;
  if (drawGaze && input.coaching.eyeContact.status === "low_confidence") {
    statusLabel = "Low light / glare";
  } else if (drawGaze && input.coaching.eyeContact.status === "drifting") {
    statusLabel = input.gaze.rapidEyeMovement
      ? "Eyes moving too fast"
      : "Return gaze to lens";
  }

  return {
    transform,
    drawPosture,
    drawGaze,
    drawHands,
    posturePalette,
    gazePalette,
    handsPalette,
    showHandHalo,
    showDriftArrow,
    lensTarget,
    irisLeft: irisLeft ? { x: irisLeft.x, y: irisLeft.y } : null,
    irisRight: irisRight ? { x: irisRight.x, y: irisRight.y } : null,
    gazeArrow,
    statusLabel,
  };
}

function drawRoundedPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawSimulatedStudioBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const grad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.36,
    24,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.72,
  );
  grad.addColorStop(0, "#172133");
  grad.addColorStop(1, "#0b1120");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Subtle architectural grid lines for simulated feed clarity.
  ctx.save();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
  ctx.lineWidth = 1;
  const step = 48;
  for (let x = step; x < width; x += step) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = step; y < height; y += step) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Soft silhouette outline centered for visual context when no physical camera is active.
  ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.ellipse(
    width * 0.5,
    height * 0.36,
    width * 0.075,
    height * 0.14,
    0,
    0,
    Math.PI * 2,
  );
  ctx.stroke();
  ctx.restore();
}

function drawPostureLayer(
  ctx: CanvasRenderingContext2D,
  input: MirrorLabRenderInput,
  plan: OverlayDrawPlan,
): void {
  const lm = input.posture.landmarks;
  if (!lm) return;

  const mirrored = input.mirrored ?? true;
  const proj = (pt: { x: number; y: number }) =>
    projectLandmark(pt, plan.transform, mirrored);

  const ls = proj(lm.leftShoulder);
  const rs = proj(lm.rightShoulder);
  const shoulderMid = { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 };
  const headTop =
    lm.leftEar && lm.rightEar
      ? proj({
          x: (lm.leftEar.x + lm.rightEar.x) / 2,
          y: (lm.leftEar.y + lm.rightEar.y) / 2,
        })
      : proj(lm.nose);

  const palette = plan.posturePalette;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  // Ideal horizontal shoulder level reference (subtle dashed guide).
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.moveTo(Math.min(ls.x, rs.x) - 18, shoulderMid.y);
  ctx.lineTo(Math.max(ls.x, rs.x) + 18, shoulderMid.y);
  ctx.stroke();

  // Ideal vertical spine reference line.
  ctx.beginPath();
  ctx.moveTo(shoulderMid.x, shoulderMid.y + 42);
  ctx.lineTo(shoulderMid.x, headTop.y - 12);
  ctx.stroke();
  ctx.restore();

  // Active shoulder level bar.
  ctx.strokeStyle = palette.stroke;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(ls.x, ls.y);
  ctx.lineTo(rs.x, rs.y);
  ctx.stroke();

  // Active spine alignment segment.
  ctx.beginPath();
  ctx.moveTo(shoulderMid.x, shoulderMid.y);
  ctx.lineTo(headTop.x, headTop.y);
  ctx.stroke();

  // Upper-arm connectors (shoulder -> elbow -> wrist) with restrained opacity.
  const drawLimb = (
    shoulder: { x: number; y: number },
    elbow: { x: number; y: number } | null,
    wrist: { x: number; y: number } | null,
  ) => {
    if (!elbow) return;
    const e = proj(elbow);
    ctx.strokeStyle = palette.stroke;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(shoulder.x, shoulder.y);
    ctx.lineTo(e.x, e.y);
    if (wrist) {
      const w = proj(wrist);
      ctx.lineTo(w.x, w.y);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Subtle elbow joint dot.
    ctx.fillStyle = palette.softFill;
    ctx.strokeStyle = palette.stroke;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(e.x, e.y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  };

  drawLimb(ls, lm.leftElbow, lm.leftWrist);
  drawLimb(rs, lm.rightElbow, lm.rightWrist);

  // Subtle shoulder & center-spine joints.
  for (const joint of [ls, rs, shoulderMid]) {
    ctx.fillStyle = palette.softFill;
    ctx.strokeStyle = palette.stroke;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(joint.x, joint.y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  ctx.restore();
}

function drawGazeLayer(
  ctx: CanvasRenderingContext2D,
  input: MirrorLabRenderInput,
  plan: OverlayDrawPlan,
): void {
  const palette = plan.gazePalette;

  ctx.save();

  // 1. Top-center camera-lens target zone (always unmirrored text!).
  const { x: tx, y: ty } = plan.lensTarget;
  const pillW = 112;
  const pillH = 24;
  drawRoundedPill(ctx, tx - pillW / 2, ty - pillH / 2, pillW, pillH, 12);
  ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
  ctx.fill();
  ctx.strokeStyle = palette.stroke;
  ctx.lineWidth = 1.25;
  ctx.stroke();

  // Small target dot inside lens pill.
  ctx.fillStyle = palette.stroke;
  ctx.beginPath();
  ctx.arc(tx - pillW / 2 + 14, ty, 3.5, 0, Math.PI * 2);
  ctx.fill();

  // Crisp unmirrored label.
  ctx.fillStyle = palette.label;
  ctx.font = "500 11px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("Camera lens", tx - pillW / 2 + 24, ty + 0.5);

  // 2. Subtle iris focus rings around landmarks 468 & 473 (NO 478-dot mesh!).
  const drawIrisRing = (pt: { x: number; y: number } | null) => {
    if (!pt) return;
    ctx.save();
    ctx.strokeStyle = palette.stroke;
    ctx.fillStyle = palette.softFill;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = palette.stroke;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  drawIrisRing(plan.irisLeft);
  drawIrisRing(plan.irisRight);

  // 3. Directional gaze drift vector arrow when gaze moves away from baseline.
  if (plan.gazeArrow) {
    const { fromX, fromY, toX, toY } = plan.gazeArrow;
    const angle = Math.atan2(toY - fromY, toX - fromX);
    const headLen = 9;

    ctx.strokeStyle = palette.stroke;
    ctx.lineWidth = 2.25;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(fromX, fromY);
    ctx.lineTo(toX, toY);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(toX, toY);
    ctx.lineTo(
      toX - headLen * Math.cos(angle - Math.PI / 6),
      toY - headLen * Math.sin(angle - Math.PI / 6),
    );
    ctx.moveTo(toX, toY);
    ctx.lineTo(
      toX - headLen * Math.cos(angle + Math.PI / 6),
      toY - headLen * Math.sin(angle + Math.PI / 6),
    );
    ctx.stroke();
  }

  // 4. Optional calm status hint below lens target (unmirrored).
  if (plan.statusLabel) {
    ctx.font = "500 11px ui-sans-serif, system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillStyle = palette.label;
    ctx.fillText(plan.statusLabel, tx, ty + pillH / 2 + 8);
  }

  // 5. Guided 3-second calibration countdown ring near camera lens target.
  if (input.calibrating?.active) {
    const ringY = ty + pillH / 2 + 34;
    ctx.save();
    ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(tx, ringY, 18, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = "rgba(52, 211, 153, 0.95)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(
      tx,
      ringY,
      18,
      -Math.PI / 2,
      -Math.PI / 2 + Math.PI * 2 * clamp(input.calibrating.progress, 0, 1),
    );
    ctx.stroke();

    ctx.fillStyle = "#ecfdf5";
    ctx.font = "600 13px ui-sans-serif, system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(input.calibrating.countdownSec), tx, ringY + 0.5);
    ctx.restore();
  }

  ctx.restore();
}

function drawHandsLayer(
  ctx: CanvasRenderingContext2D,
  input: MirrorLabRenderInput,
  plan: OverlayDrawPlan,
): void {
  const lm = input.posture.landmarks;
  if (!lm) return;

  const mirrored = input.mirrored ?? true;
  const proj = (pt: { x: number; y: number }) =>
    projectLandmark(pt, plan.transform, mirrored);
  const palette = plan.handsPalette;

  ctx.save();
  const wrists = [
    { pt: lm.leftWrist, nearFace: input.posture.leftWristNearFace },
    { pt: lm.rightWrist, nearFace: input.posture.rightWristNearFace },
  ];

  for (const wrist of wrists) {
    if (!wrist.pt) continue;
    const p = proj(wrist.pt);

    // Subtle wrist indicator ring.
    ctx.strokeStyle = palette.stroke;
    ctx.fillStyle = palette.softFill;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Soft proximity halo ONLY when prolonged hand-to-face or sway crosses debounce.
    if (plan.showHandHalo && (wrist.nearFace || input.posture.isFidgeting)) {
      ctx.strokeStyle = palette.glow;
      ctx.fillStyle = palette.softFill;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 22, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  // If fidget sway triggered without hand-near-face, draw a gentle stability arc around shoulders.
  if (plan.showHandHalo && input.posture.isFidgeting && input.posture.shoulderMid) {
    const mid = proj(input.posture.shoulderMid);
    ctx.strokeStyle = palette.glow;
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(mid.x, mid.y, 28, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * Renders the minimal Mirror Lab coaching HUD onto an HTML5 2D canvas context.
 * Never mirrors text labels — geometry projection handles mirroring cleanly.
 */
export function renderMirrorLabOverlay(
  ctx: CanvasRenderingContext2D,
  input: MirrorLabRenderInput,
): OverlayDrawPlan {
  const dpr = clamp(input.dpr ?? 1, 1, 3);
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, input.width, input.height);

  if (input.simulatedBackdrop) {
    drawSimulatedStudioBackdrop(ctx, input.width, input.height);
  }

  const plan = resolveOverlayDrawPlan(input);

  if (plan.drawPosture) {
    drawPostureLayer(ctx, input, plan);
  }
  if (plan.drawGaze) {
    drawGazeLayer(ctx, input, plan);
  }
  if (plan.drawHands) {
    drawHandsLayer(ctx, input, plan);
  }

  ctx.restore();
  return plan;
}

/**
 * Stamps the clean Mirror Lab gaze/posture vector HUD onto a freeze-frame
 * image/video snapshot (e.g. for optional post-interview report deduction proof).
 */
export function renderOverlaySnapshot(
  source: CanvasImageSource,
  options: Omit<MirrorLabRenderInput, "dpr" | "simulatedBackdrop"> & {
    quality?: number;
    canvasFactory?: () => HTMLCanvasElement;
  },
): string | null {
  const canvas =
    options.canvasFactory?.() ??
    (typeof document !== "undefined" ? document.createElement("canvas") : null);
  if (!canvas) return null;

  const width = Math.max(1, Math.round(options.width));
  const height = Math.max(1, Math.round(options.height));
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const mirrored = options.mirrored ?? true;
  ctx.save();
  if (mirrored) {
    ctx.translate(width, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(source, 0, 0, width, height);
  ctx.restore();

  // Stamp unmirrored coaching overlay vectors onto the captured frame.
  const plan = resolveOverlayDrawPlan({
    ...options,
    width,
    height,
    dpr: 1,
    simulatedBackdrop: false,
  });
  if (plan.drawPosture) {
    drawPostureLayer(
      ctx,
      { ...options, width, height, dpr: 1, simulatedBackdrop: false },
      plan,
    );
  }
  if (plan.drawGaze) {
    drawGazeLayer(
      ctx,
      { ...options, width, height, dpr: 1, simulatedBackdrop: false },
      plan,
    );
  }
  if (plan.drawHands) {
    drawHandsLayer(
      ctx,
      { ...options, width, height, dpr: 1, simulatedBackdrop: false },
      plan,
    );
  }

  try {
    return canvas.toDataURL("image/jpeg", clamp(options.quality ?? 0.5, 0.1, 1));
  } catch {
    return null;
  }
}
