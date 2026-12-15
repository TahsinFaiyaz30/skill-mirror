export type NormalizedLandmark = {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
};

export type HeadPose = {
  yaw: number;
  pitch: number;
  roll: number;
};

export type GazeBlendshapes = {
  eyeLookInLeft: number;
  eyeLookOutLeft: number;
  eyeLookUpLeft: number;
  eyeLookDownLeft: number;
  eyeLookInRight: number;
  eyeLookOutRight: number;
  eyeLookUpRight: number;
  eyeLookDownRight: number;
  eyeBlinkLeft: number;
  eyeBlinkRight: number;
};

export type RawFaceFrame = {
  landmarks: NormalizedLandmark[];
  blendshapes?: Record<string, number>;
  matrix?: ArrayLike<number>;
  confidence?: number;
};

export type RawPoseFrame = {
  landmarks: NormalizedLandmark[];
};

export type MirrorLabRawFrame = {
  tMs: number;
  face: RawFaceFrame | null;
  pose: RawPoseFrame | null;
};

export type GazeDriftDirection = "center" | "left" | "right" | "up" | "down";

export type LowConfidenceReason =
  | "no_face"
  | "low_visibility"
  | "glare_or_unstable";

export type GazeReading = {
  hasFace: boolean;
  rawGazeX: number;
  rawGazeY: number;
  smoothedGazeX: number;
  smoothedGazeY: number;
  headPose: HeadPose;
  combinedYawDeg: number;
  combinedPitchDeg: number;
  eyeVelocity: number;
  rapidEyeMovement: boolean;
  isBlinking: boolean;
  lowConfidence: boolean;
  lowConfidenceReason: LowConfidenceReason | null;
  offCamera: boolean;
  driftDirection: GazeDriftDirection;
  driftVector: { x: number; y: number };
  irisLeft: NormalizedLandmark | null;
  irisRight: NormalizedLandmark | null;
  blendshapes: GazeBlendshapes;
};

export type UpperBodyLandmarks = {
  nose: NormalizedLandmark;
  leftEar: NormalizedLandmark | null;
  rightEar: NormalizedLandmark | null;
  leftShoulder: NormalizedLandmark;
  rightShoulder: NormalizedLandmark;
  leftElbow: NormalizedLandmark | null;
  rightElbow: NormalizedLandmark | null;
  leftWrist: NormalizedLandmark | null;
  rightWrist: NormalizedLandmark | null;
};

export type PostureReading = {
  valid: boolean;
  shoulderTiltDeg: number;
  shoulderTiltDeltaDeg: number;
  neckRatio: number;
  slouchRatio: number;
  isSlouching: boolean;
  isTilted: boolean;
  torsoSwayVelocity: number;
  swayStd: number;
  isFidgeting: boolean;
  handNearFace: boolean;
  leftWristNearFace: boolean;
  rightWristNearFace: boolean;
  shoulderMid: { x: number; y: number } | null;
  shoulderWidth: number;
  landmarks: UpperBodyLandmarks | null;
};

export type MirrorLabCalibration = {
  version: 1;
  capturedAt: string;
  durationMs: number;
  sampleCount: number;
  gaze: {
    gazeX0: number;
    gazeY0: number;
    yaw0: number;
    pitch0: number;
    roll0: number;
    lookInLeft0: number;
    lookOutLeft0: number;
    lookInRight0: number;
    lookOutRight0: number;
    lookUp0: number;
    lookDown0: number;
  };
  posture: {
    shoulderMidX0: number;
    shoulderMidY0: number;
    shoulderWidth0: number;
    neckRatio0: number;
    shoulderTilt0: number;
  };
};

export type CoachingIndicatorStatus =
  | "aligned"
  | "drifting"
  | "low_confidence"
  | "inactive";

export type CoachingDimensionState = {
  status: CoachingIndicatorStatus;
  deviationMs: number;
  recoveryMs: number;
  hint: string | null;
};

export type CoachingState = {
  eyeContact: CoachingDimensionState;
  posture: CoachingDimensionState;
  hands: CoachingDimensionState;
  overallCalmScore: number;
};

export type LayerToggles = {
  postureSkeleton: boolean;
  eyeGaze: boolean;
  handsFidget: boolean;
};

export type DrillId = "elevator_pitch" | "steady_posture" | "calm_delivery";

export type DrillPreset = {
  id: DrillId;
  title: string;
  subtitle: string;
  durationSec: number;
  focusLabel: string;
  prompt: string;
};

export type PresencePointEvent = {
  id: number;
  tMs: number;
  delta: number;
  signal: "posture" | "eye" | "hands" | "streak";
  tone: "green" | "red";
  reason: string;
};

export type PresencePointsSnapshot = {
  points: number;
  streakSec: number;
  greenCount: number;
  redCount: number;
  recentEvents: PresencePointEvent[];
};

export type DrillResult = {
  presetId: DrillId;
  title: string;
  durationSec: number;
  elapsedMs: number;
  completed: boolean;
  eyeAlignedPct: number;
  postureAlignedPct: number;
  handsCalmPct: number;
  calmStabilityScore: number;
  pointsEarned: number;
  summaryTip: string;
};

export type CoverTransform = {
  sourceWidth: number;
  sourceHeight: number;
  targetWidth: number;
  targetHeight: number;
  scale: number;
  drawnWidth: number;
  drawnHeight: number;
  offsetX: number;
  offsetY: number;
};
