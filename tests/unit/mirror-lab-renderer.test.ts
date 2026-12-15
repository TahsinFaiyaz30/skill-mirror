import { describe, expect, it, vi } from "vitest";
import {
  CoachingStateMachine,
  GazeTracker,
  PostureTracker,
  createSyntheticLandmarkFrame,
  getCoachingPalette,
  renderMirrorLabOverlay,
  renderOverlaySnapshot,
  resolveOverlayDrawPlan,
  syncCanvasToViewport,
  type CoachingState,
  type LayerToggles,
} from "@/lib/vision/mirrorLab";

function makeMockCtx() {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const record =
    (fn: string) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
    };

  const ctx = {
    save: vi.fn(record("save")),
    restore: vi.fn(record("restore")),
    setTransform: vi.fn(record("setTransform")),
    clearRect: vi.fn(record("clearRect")),
    fillRect: vi.fn(record("fillRect")),
    beginPath: vi.fn(record("beginPath")),
    closePath: vi.fn(record("closePath")),
    moveTo: vi.fn(record("moveTo")),
    lineTo: vi.fn(record("lineTo")),
    quadraticCurveTo: vi.fn(record("quadraticCurveTo")),
    arc: vi.fn(record("arc")),
    ellipse: vi.fn(record("ellipse")),
    stroke: vi.fn(record("stroke")),
    fill: vi.fn(record("fill")),
    setLineDash: vi.fn(record("setLineDash")),
    fillText: vi.fn(record("fillText")),
    translate: vi.fn(record("translate")),
    scale: vi.fn(record("scale")),
    drawImage: vi.fn(record("drawImage")),
    createRadialGradient: vi.fn(() => ({
      addColorStop: vi.fn(),
    })),
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
  } as unknown as CanvasRenderingContext2D;

  return { ctx, calls };
}

function buildState(scenario: "steady" | "gaze_drift" | "slouch" | "hand_near_face") {
  const gazeTracker = new GazeTracker({ emaAlpha: 1 });
  const postureTracker = new PostureTracker();
  const sm = new CoachingStateMachine({ debounceMs: 1000, recoveryMs: 300 });

  let gaze = gazeTracker.update(createSyntheticLandmarkFrame(0, scenario).face);
  let posture = postureTracker.update(
    createSyntheticLandmarkFrame(0, scenario).pose,
    0,
  );
  let coaching: CoachingState = sm.update(0, gaze, posture);

  for (let t = 250; t <= 1500; t += 250) {
    const f = createSyntheticLandmarkFrame(t, scenario);
    gaze = gazeTracker.update(f.face);
    posture = postureTracker.update(f.pose, t);
    coaching = sm.update(t, gaze, posture);
  }

  return { gaze, posture, coaching };
}

describe("Mirror Lab Phase 3 — Coaching Canvas Overlay Renderer", () => {
  it("maps coaching states to calm emerald/amber/slate palettes (never harsh red)", () => {
    expect(getCoachingPalette("aligned").stroke).toContain("52, 211, 153");
    expect(getCoachingPalette("drifting").stroke).toContain("251, 191, 36");
    expect(getCoachingPalette("low_confidence").stroke).toContain("148, 163, 184");
  });

  it("synchronizes canvas backing dimensions cleanly for HiDPI displays", () => {
    const canvas = {
      width: 0,
      height: 0,
      style: { width: "", height: "" } as CSSStyleDeclaration,
    };
    const res = syncCanvasToViewport(canvas, 640, 360, 2);
    expect(res.backingWidth).toBe(1280);
    expect(res.backingHeight).toBe(720);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(720);
    expect(canvas.style.width).toBe("640px");
    expect(canvas.style.height).toBe("360px");
  });

  it("isolates layer toggles cleanly and only shows hand halo after debounce", () => {
    const steady = buildState("steady");
    const onlyGaze: LayerToggles = {
      postureSkeleton: false,
      eyeGaze: true,
      handsFidget: false,
    };

    const planGaze = resolveOverlayDrawPlan({
      width: 640,
      height: 360,
      sourceWidth: 1280,
      sourceHeight: 720,
      toggles: onlyGaze,
      ...steady,
    });
    expect(planGaze.drawGaze).toBe(true);
    expect(planGaze.drawPosture).toBe(false);
    expect(planGaze.drawHands).toBe(false);
    expect(planGaze.showHandHalo).toBe(false);

    const handTouch = buildState("hand_near_face");
    const planHands = resolveOverlayDrawPlan({
      width: 640,
      height: 360,
      sourceWidth: 1280,
      sourceHeight: 720,
      toggles: { postureSkeleton: false, eyeGaze: false, handsFidget: true },
      ...handTouch,
    });
    expect(planHands.drawHands).toBe(true);
    expect(planHands.showHandHalo).toBe(true);
    expect(planHands.handsPalette.stroke).toContain("251, 191, 36");
  });

  it("mirrors geometry horizontally while keeping text labels strictly unmirrored", () => {
    const drift = buildState("gaze_drift");
    const { ctx } = makeMockCtx();

    const plan = renderMirrorLabOverlay(ctx, {
      width: 640,
      height: 360,
      dpr: 2,
      sourceWidth: 1280,
      sourceHeight: 720,
      mirrored: true,
      toggles: { postureSkeleton: true, eyeGaze: true, handsFidget: true },
      ...drift,
    });

    // Transform must stay positive (dpr, 0, 0, dpr) — never negative X scale on text!
    expect(ctx.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    expect(ctx.scale).not.toHaveBeenCalled();

    // Unmirrored text labels rendered cleanly.
    const texts = (ctx.fillText as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0],
    );
    expect(texts).toContain("Camera lens");
    expect(texts).toContain("Return gaze to lens");

    // Drift arrow must be projected in mirrored coordinates.
    expect(plan.showDriftArrow).toBe(true);
    expect(plan.gazeArrow).not.toBeNull();
  });

  it("stamps clean coaching vectors onto freeze-frame snapshot exports", () => {
    const drift = buildState("gaze_drift");
    const { ctx } = makeMockCtx();
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ctx),
      toDataURL: vi.fn(() => "data:image/jpeg;base64,MOCK_SNAPSHOT"),
    } as unknown as HTMLCanvasElement;

    const url = renderOverlaySnapshot({} as CanvasImageSource, {
      width: 480,
      height: 270,
      sourceWidth: 1280,
      sourceHeight: 720,
      mirrored: true,
      toggles: { postureSkeleton: true, eyeGaze: true, handsFidget: false },
      quality: 0.5,
      canvasFactory: () => fakeCanvas,
      ...drift,
    });

    expect(url).toBe("data:image/jpeg;base64,MOCK_SNAPSHOT");
    expect(ctx.drawImage).toHaveBeenCalledTimes(1);
    expect(fakeCanvas.toDataURL).toHaveBeenCalledWith("image/jpeg", 0.5);
  });
});
