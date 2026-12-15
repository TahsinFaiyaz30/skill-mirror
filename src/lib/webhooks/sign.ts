import { createHmac, timingSafeEqual } from "node:crypto";

export const WEBHOOK_SIGNATURE_HEADER = "X-SkillMirror-Signature";
export const WEBHOOK_TIMESTAMP_HEADER = "X-SkillMirror-Timestamp";

/**
 * Signs a webhook body using HMAC-SHA256 over `${timestamp}.${rawBody}`.
 * Format: `sha256=<hex>`
 */
export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): { signature: string; timestamp: string } {
  const timestamp = String(timestampSec);
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return {
    signature: `sha256=${digest}`,
    timestamp,
  };
}

/**
 * Verifies an incoming `X-SkillMirror-Signature` and `X-SkillMirror-Timestamp`
 * using constant-time comparison and an optional replay tolerance window (default 300s).
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  timestampHeader: string,
  secret: string,
  toleranceSeconds = 300,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > toleranceSeconds) {
    return false;
  }
  const expected = signWebhookPayload(rawBody, secret, ts).signature;
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
