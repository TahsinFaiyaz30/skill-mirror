import type { CoverTransform } from "./types";

/**
 * Computes the CSS `object-cover` scale & crop offsets mapping a video source
 * (`sourceWidth x sourceHeight`) into a rendered viewport (`targetWidth x targetHeight`).
 */
export function computeCoverTransform(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): CoverTransform {
  const sw = Math.max(1, sourceWidth);
  const sh = Math.max(1, sourceHeight);
  const tw = Math.max(1, targetWidth);
  const th = Math.max(1, targetHeight);

  const scale = Math.max(tw / sw, th / sh);
  const drawnWidth = sw * scale;
  const drawnHeight = sh * scale;
  const offsetX = (tw - drawnWidth) / 2;
  const offsetY = (th - drawnHeight) / 2;

  return {
    sourceWidth: sw,
    sourceHeight: sh,
    targetWidth: tw,
    targetHeight: th,
    scale,
    drawnWidth,
    drawnHeight,
    offsetX,
    offsetY,
  };
}

/**
 * Projects a normalized MediaPipe `[0..1]` landmark (from an unmirrored video
 * frame) onto canvas CSS pixel coordinates matching a visually mirrored
 * `object-cover` video preview.
 */
export function projectLandmark(
  point: { x: number; y: number },
  transform: CoverTransform,
  mirrored = true,
): { x: number; y: number; visible: boolean } {
  const normX = mirrored ? 1 - point.x : point.x;
  const x = transform.offsetX + normX * transform.drawnWidth;
  const y = transform.offsetY + point.y * transform.drawnHeight;
  const visible =
    x >= 0 &&
    x <= transform.targetWidth &&
    y >= 0 &&
    y <= transform.targetHeight;

  return { x, y, visible };
}

/**
 * Projects a directional vector (e.g. gaze drift vector) into canvas space.
 * Note: In image coordinates +Y is downward, while gaze +Y is upward, so callers
 * pass screen-oriented dy or flip Y explicitly.
 */
export function projectDirectionVector(
  dx: number,
  dy: number,
  mirrored = true,
): { dx: number; dy: number } {
  return {
    dx: mirrored ? -dx : dx,
    dy,
  };
}
