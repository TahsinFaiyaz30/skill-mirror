import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { orgApiKeys } from "@/lib/db/schema";
import { fail } from "@/lib/utils/http";

export const API_KEY_PREFIX = "sm_live_";

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function generateOrgApiKey(): {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
} {
  const rawKey = `${API_KEY_PREFIX}${randomBytes(24).toString("hex")}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 16),
    keyHash: hashApiKey(rawKey),
  };
}

export function extractApiKeyFromRequest(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const direct = request.headers.get("x-api-key")?.trim();
  if (direct) return direct;
  return null;
}

export async function authenticateApiKey(
  request: Request,
  database: Database,
): Promise<{ orgId: string; keyId: string; name: string }> {
  const rawKey = extractApiKeyFromRequest(request);
  if (!rawKey) {
    fail(
      "UNAUTHORIZED",
      "Missing API key. Supply Authorization: Bearer <key> or X-API-Key header.",
    );
  }
  const keyHash = hashApiKey(rawKey);
  const [record] = await database
    .select({
      id: orgApiKeys.id,
      orgId: orgApiKeys.orgId,
      name: orgApiKeys.name,
    })
    .from(orgApiKeys)
    .where(and(eq(orgApiKeys.keyHash, keyHash), isNull(orgApiKeys.revokedAt)))
    .limit(1);

  if (!record) {
    fail("UNAUTHORIZED", "Invalid or revoked API key.");
  }

  // Non-blocking touch of lastUsedAt
  await database
    .update(orgApiKeys)
    .set({ lastUsedAt: new Date() })
    .where(eq(orgApiKeys.id, record.id));

  return { orgId: record.orgId, keyId: record.id, name: record.name };
}
