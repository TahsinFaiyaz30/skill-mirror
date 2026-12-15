import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import { initializeMockDatabase } from "@/lib/db/mockSetup";
import type { Database } from "@/lib/db";
import { goldenFixture } from "../fixtures/session-01/fixture";
import { buildReport } from "@/lib/report/buildReport";
import {
  signWebhookPayload,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@/lib/webhooks/sign";
import { deliverWebhookWithRetries } from "@/lib/webhooks/dispatch";
import { generateOrgApiKey } from "@/lib/webhooks/apiKeys";

const services = vi.hoisted(() => ({
  database: null as unknown as Database,
}));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return { ...actual, db: async () => services.database };
});

import { getOpeningScorecardsV1 } from "@/lib/api/ats";

let pg: PGlite;
let database: Database;

async function createUser(email: string, fullName: string) {
  const id = randomUUID();
  await pg.query(
    "INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ($1,$2,$3)",
    [id, email, JSON.stringify({ full_name: fullName })],
  );
  return id;
}

beforeAll(async () => {
  pg = await PGlite.create({ extensions: { citext } });
  await initializeMockDatabase(pg);
  database = drizzle(pg, { schema }) as unknown as Database;
  services.database = database;
}, 30000);

afterAll(async () => {
  if (pg) await pg.close();
});

describe("Signed webhooks & ATS REST integration layer (Phase 8)", () => {
  it("generates and verifies HMAC-SHA256 webhook signatures and rejects tampering or replay", () => {
    const rawBody = JSON.stringify({ event: "scorecard.ready", score: 88 });
    const secret = "whsec_super_secret_key_1234";
    const now = 1_765_000_000;

    const { signature, timestamp } = signWebhookPayload(rawBody, secret, now);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(timestamp).toBe(String(now));

    expect(
      verifyWebhookSignature(rawBody, signature, timestamp, secret, 300, now + 30),
    ).toBe(true);
    // Tampered payload fails verification
    expect(
      verifyWebhookSignature(
        rawBody + " ",
        signature,
        timestamp,
        secret,
        300,
        now + 30,
      ),
    ).toBe(false);
    // Wrong secret fails verification
    expect(
      verifyWebhookSignature(
        rawBody,
        signature,
        timestamp,
        "wrong-secret",
        300,
        now + 30,
      ),
    ).toBe(false);
    // Expired timestamp beyond replay tolerance fails verification
    expect(
      verifyWebhookSignature(
        rawBody,
        signature,
        timestamp,
        secret,
        300,
        now + 601,
      ),
    ).toBe(false);
  });

  it("retries failed webhook deliveries with exponential backoff and logs every delivery attempt", async () => {
    const ownerId = await createUser("wh-owner@example.test", "Owner");
    const orgId = randomUUID();
    await database.insert(schema.organizations).values({
      id: orgId,
      name: "WebhookCo",
      slug: "webhookco-" + orgId.slice(0, 6),
      createdBy: ownerId,
    });

    const backoffDelays: number[] = [];
    const seenHeaders: Array<{ sig: string; ts: string; body: string }> = [];
    let attempt = 0;
    const secret = "whsec_retry_test_secret";

    const result = await deliverWebhookWithRetries(
      database,
      {
        orgId,
        openingId: null,
        sessionId: null,
        eventType: "scorecard.ready",
        targetUrl: "https://ats.example.test/webhook",
        secret,
        payload: { event: "scorecard.ready", sessionId: "sess-1" },
      },
      {
        maxAttempts: 3,
        baseBackoffMs: 100,
        sleepImpl: async (ms) => {
          backoffDelays.push(ms);
        },
        fetchImpl: async (_url, init) => {
          attempt++;
          const headers = init?.headers as Record<string, string>;
          seenHeaders.push({
            sig: headers[WEBHOOK_SIGNATURE_HEADER],
            ts: headers[WEBHOOK_TIMESTAMP_HEADER],
            body: String(init?.body ?? ""),
          });
          if (attempt < 3) {
            return new Response("Temporary outage", { status: 503 });
          }
          return new Response("OK", { status: 200 });
        },
      },
    );

    expect(result.status).toBe("delivered");
    expect(result.attempts).toBe(3);
    expect(result.lastStatusCode).toBe(200);
    expect(backoffDelays).toEqual([100, 200]);

    // Every emitted webhook carried a valid HMAC-SHA256 signature
    for (const h of seenHeaders) {
      expect(verifyWebhookSignature(h.body, h.sig, h.ts, secret)).toBe(true);
    }

    const [logged] = await database
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.id, result.deliveryId));
    expect(logged.status).toBe("delivered");
    expect(logged.attempts).toBe(3);
    expect(logged.deliveredAt).not.toBeNull();
  });

  it("authenticates GET /api/v1/openings/[id]/scorecards via API key and respects hiring_safe_mode & blind_review_enabled", async () => {
    const ownerId = await createUser("ats-owner@example.test", "ATS Owner");
    const otherOwnerId = await createUser("other-owner@example.test", "Other");
    const candA = await createUser("ats-cand-a@example.test", "Alice Visible");
    const candB = await createUser("ats-cand-b@example.test", "Bob Hidden");

    const orgId = randomUUID();
    const otherOrgId = randomUUID();
    const openingId = randomUUID();
    const sessA = randomUUID();
    const sessB = randomUUID();
    const invA = randomUUID();
    const invB = randomUUID();

    await database.insert(schema.organizations).values([
      {
        id: orgId,
        name: "AtsOrg",
        slug: "atsorg-" + orgId.slice(0, 6),
        createdBy: ownerId,
      },
      {
        id: otherOrgId,
        name: "OtherOrg",
        slug: "otherorg-" + otherOrgId.slice(0, 6),
        createdBy: otherOwnerId,
      },
    ]);

    const fixture = goldenFixture("scored");
    await database.insert(schema.openings).values({
      id: openingId,
      orgId,
      title: "Staff Backend Engineer",
      roleTitle: "Backend Engineer",
      roleFamily: "software_engineering",
      seniority: "staff",
      status: "active",
      config: fixture.session.config as never,
      hiringSafeMode: true,
      blindReviewEnabled: true,
      locked: true,
    });

    const built = buildReport(
      fixture.session,
      fixture.turns,
      fixture.baseline,
      fixture.timeline,
      fixture.pitch,
      fixture.events,
      fixture.words,
      [],
    ).report;

    for (const [sid, uid, iid, email, score] of [
      [sessA, candA, invA, "ats-cand-a@example.test", 86],
      [sessB, candB, invB, "ats-cand-b@example.test", 64],
    ] as const) {
      await database.insert(schema.interviewSessions).values({
        ...fixture.session,
        id: sid,
        userId: uid,
        kind: "company",
        orgId,
        openingId,
        invitationId: null,
        status: "completed",
      });
      await database.insert(schema.invitations).values({
        id: iid,
        openingId,
        orgId,
        email,
        token: randomUUID(),
        status: "completed",
        expiresAt: new Date(Date.now() + 86_400_000),
        candidateUserId: uid,
        sessionId: sid,
      });
      await database.insert(schema.reports).values({
        sessionId: sid,
        status: "completed",
        overallScore: score,
        verdict: score >= 70 ? "Recommend advance" : "Consider",
        data: {
          ...built,
          headline: { ...built.headline, overallScore: score },
        },
        completedAt: new Date(),
      });
    }

    // Reveal candidate A only; candidate B remains masked in Blind-Review Mode
    await database.insert(schema.candidateReviews).values({
      sessionId: sessA,
      orgId,
      reviewerId: ownerId,
      decision: "advance",
      rating: 5,
      notes: "Strong systems depth.",
      blindRevealedAt: new Date(),
      blindRevealedBy: ownerId,
    });

    const orgKey = generateOrgApiKey();
    const otherKey = generateOrgApiKey();
    await database.insert(schema.orgApiKeys).values([
      {
        orgId,
        name: "Greenhouse Sync",
        keyPrefix: orgKey.keyPrefix,
        keyHash: orgKey.keyHash,
        createdBy: ownerId,
      },
      {
        orgId: otherOrgId,
        name: "Other Org Key",
        keyPrefix: otherKey.keyPrefix,
        keyHash: otherKey.keyHash,
        createdBy: otherOwnerId,
      },
    ]);

    // 1. Missing key -> 401
    const unauth = await getOpeningScorecardsV1(
      new Request(`http://localhost:3000/api/v1/openings/${openingId}/scorecards`),
      { params: Promise.resolve({ id: openingId }) },
    );
    expect(unauth.status).toBe(401);

    // 2. Cross-org key -> 404
    const crossOrg = await getOpeningScorecardsV1(
      new Request(`http://localhost:3000/api/v1/openings/${openingId}/scorecards`, {
        headers: { Authorization: `Bearer ${otherKey.rawKey}` },
      }),
      { params: Promise.resolve({ id: openingId }) },
    );
    expect(crossOrg.status).toBe(404);

    // 3. Valid org key -> 200 with Hiring-Safe & Blind-Review enforced
    const okRes = await getOpeningScorecardsV1(
      new Request(`http://localhost:3000/api/v1/openings/${openingId}/scorecards`, {
        headers: { Authorization: `Bearer ${orgKey.rawKey}` },
      }),
      { params: Promise.resolve({ id: openingId }) },
    );
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.apiVersion).toBe("2026-v1");
    expect(body.opening).toMatchObject({
      id: openingId,
      hiringSafeMode: true,
      blindReviewEnabled: true,
    });
    expect(body.count).toBe(2);

    const cardA = body.scorecards.find(
      (c: { sessionId: string }) => c.sessionId === sessA,
    );
    const cardB = body.scorecards.find(
      (c: { sessionId: string }) => c.sessionId === sessB,
    );

    // Candidate A was revealed -> real name & email visible
    expect(cardA.candidate.name).toBe("Alice Visible");
    expect(cardA.candidate.email).toBe("ats-cand-a@example.test");
    expect(cardA.candidate.blindMasked).toBe(false);
    expect(cardA.cohortPercentile).toBe(75);
    expect(cardA.review.decision).toBe("advance");

    // Candidate B was NOT revealed -> name masked, email null
    expect(cardB.candidate.name).toMatch(/^Candidate #[0-9A-F]{4}$/);
    expect(cardB.candidate.email).toBeNull();
    expect(cardB.candidate.blindMasked).toBe(true);
    expect(cardB.cohortPercentile).toBe(25);

    // Hiring-Safe Mode enforced -> softSkills empty, soft weight 0%
    expect(cardA.softSkills).toEqual([]);
    expect(cardA.components.soft).toBeNull();
    expect(cardA.components.effectiveWeights.soft).toBe(0);
    expect(cardB.softSkills).toEqual([]);
    expect(cardB.components.effectiveWeights.soft).toBe(0);
  });
});
