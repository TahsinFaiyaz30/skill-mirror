import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import { initializeMockDatabase } from "@/lib/db/mockSetup";
import type { Database } from "@/lib/db";
import { goldenFixture } from "../fixtures/session-01/fixture";

const services = vi.hoisted(() => ({
  userId: "",
  database: null as unknown as Database,
  exists: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
  readObject: vi.fn<(...args: unknown[]) => Promise<Buffer | null>>(
    async () => null,
  ),
  putObject: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return { ...actual, db: async () => services.database };
});
vi.mock("@/lib/supabase/storage", async () => {
  const actual = await vi.importActual<typeof import("@/lib/supabase/storage")>(
    "@/lib/supabase/storage",
  );
  return {
    ...actual,
    exists: (...args: unknown[]) => services.exists(...args),
    readObject: (...args: unknown[]) => services.readObject(...args),
    putObject: (...args: unknown[]) => services.putObject(...args),
  };
});
vi.mock("@/lib/auth/guards", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth/guards")>(
    "@/lib/auth/guards",
  );
  return {
    ...actual,
    requireSessionAccess: async (id: string) => {
      const [session] = await services.database
        .select()
        .from(schema.interviewSessions)
        .where(eq(schema.interviewSessions.id, id));
      if (!session) throw new Error("Not found");
      return {
        session,
        database: services.database,
        user: { id: services.userId, email: "candidate@example.test" },
      };
    },
  };
});

import {
  LocalStepRunner,
  enqueueInterviewProcessing,
  runDurableInterviewPipeline,
  waitForLocalJobs,
} from "@/lib/jobs/orchestrator";
import {
  handleInngestEvent,
  inngestManifest,
  signInngestRequest,
  verifyInngestSignature,
} from "@/lib/jobs/inngest";
import { endSession } from "@/lib/api/media";
import {
  clearDispatchedEmailsForTest,
  getDispatchedEmailsForTest,
} from "@/lib/notifications/email";

let pg: PGlite;
let database: Database;

async function createUser(email: string) {
  const id = randomUUID();
  await pg.query(
    'INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ($1,$2,\'{"full_name":"Alex Test"}\')',
    [id, email],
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
  await waitForLocalJobs();
  if (pg) await pg.close();
});

beforeEach(() => {
  services.exists.mockReset().mockResolvedValue(true);
  services.readObject.mockReset().mockResolvedValue(null);
  services.putObject.mockReset().mockResolvedValue(undefined);
  clearDispatchedEmailsForTest();
});

describe("Durable background job runner & async pipeline (Phase 2)", () => {
  it("retries failing steps with exponential backoff and memoizes completed steps idempotently", async () => {
    const delays: number[] = [];
    const runner = new LocalStepRunner(async (ms) => {
      delays.push(ms);
    });
    let calls = 0;
    const result = await runner.run(
      "flaky-step",
      async () => {
        calls++;
        if (calls < 3) throw new Error("transient failure");
        return "recovered";
      },
      { retries: 3, baseDelayMs: 50 },
    );
    expect(result).toBe("recovered");
    expect(calls).toBe(3);
    expect(delays).toEqual([50, 100]);

    // Second invocation with same stepId returns memoized value without re-executing
    const again = await runner.run("flaky-step", async () => {
      calls++;
      return "should-not-run";
    });
    expect(again).toBe("recovered");
    expect(calls).toBe(3);
  });

  it("returns { status: 'processing' } in under 500ms from endSession and completes pipeline in background", async () => {
    const userId = await createUser("async-end@example.test");
    services.userId = userId;
    const { session: base, turns } = goldenFixture("off");
    const sessionId = randomUUID();
    await database.insert(schema.interviewSessions).values({
      ...base,
      id: sessionId,
      userId,
      kind: "practice",
      orgId: null,
      openingId: null,
      invitationId: null,
      lengthMinutes: 10,
      status: "in_progress",
      aiMode: "mock",
    });
    await database.insert(schema.turns).values(
      turns.map((turn) => ({
        ...turn,
        id: randomUUID(),
        sessionId,
      })),
    );
    await database.insert(schema.audioChunks).values({
      sessionId,
      chunkIndex: 0,
      storagePath: `${userId}/${sessionId}/audio/chunk-000.webm`,
      startMs: 0,
      endMs: 30000,
      durationMs: 30000,
      bytes: 4096,
      status: "uploaded",
    });

    const t0 = performance.now();
    const response = await endSession(
      new Request("http://localhost:3000/api/sessions/" + sessionId + "/end", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endReason: "completed",
          durationMs: 90000,
          baseline: null,
          media: {},
        }),
      }),
      { params: Promise.resolve({ id: sessionId }) },
    );
    const elapsedMs = performance.now() - t0;
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      ok: true,
      status: "processing",
      driver: "local",
    });
    expect(elapsedMs).toBeLessThan(500);

    await waitForLocalJobs();

    const [finished] = await database
      .select()
      .from(schema.interviewSessions)
      .where(eq(schema.interviewSessions.id, sessionId));
    expect(finished.status).toBe("completed");
    expect(finished.processingStartedAt).not.toBeNull();
    expect(finished.completedAt).not.toBeNull();
    expect(finished.processingError).toBeNull();

    const [chunk] = await database
      .select()
      .from(schema.audioChunks)
      .where(eq(schema.audioChunks.sessionId, sessionId));
    expect(chunk.status).toBe("assembled");

    const [report] = await database
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.sessionId, sessionId));
    expect(report.status).toBe("completed");
    expect(report.overallScore).not.toBeNull();

    // Give fire-and-forget notification microtask a brief tick
    await new Promise((r) => setTimeout(r, 25));
    expect(
      getDispatchedEmailsForTest().some((e) => e.sessionId === sessionId),
    ).toBe(true);
  });

  it("enforces hiring_safe_mode (skips tone/body-language scoring) and computes cohort percentile for Hiring Mode", async () => {
    const ownerId = await createUser("owner-safe@example.test");
    const candA = await createUser("cand-a@example.test");
    const candB = await createUser("cand-b@example.test");
    const orgId = randomUUID();
    const openingId = randomUUID();
    await database.insert(schema.organizations).values({
      id: orgId,
      name: "SafeCo",
      slug: "safeco-" + orgId.slice(0, 6),
      createdBy: ownerId,
    });
    await database.insert(schema.openings).values({
      id: openingId,
      orgId,
      title: "Safe Engineer",
      roleTitle: "Backend Engineer",
      roleFamily: "software_engineering",
      seniority: "mid",
      config: goldenFixture("scored").session.config as never,
      hiringSafeMode: true,
      locked: false,
    });

    // Insert an existing completed candidate with score 50
    const prevSessionId = randomUUID();
    const { session: base, turns } = goldenFixture("scored");
    await database.insert(schema.interviewSessions).values({
      ...base,
      id: prevSessionId,
      userId: candA,
      kind: "company",
      orgId,
      openingId,
      invitationId: null,
      status: "completed",
    });
    await database.insert(schema.reports).values({
      sessionId: prevSessionId,
      status: "completed",
      overallScore: 50,
    });

    // Run durable pipeline for candidate B under the Hiring-Safe opening
    const sessionB = randomUUID();
    await database.insert(schema.interviewSessions).values({
      ...base,
      id: sessionB,
      userId: candB,
      kind: "company",
      orgId,
      openingId,
      invitationId: null,
      status: "processing",
    });
    await database.insert(schema.turns).values(
      turns.map((turn) => ({
        ...turn,
        id: randomUUID(),
        sessionId: sessionB,
      })),
    );
    const result = await runDurableInterviewPipeline(database, sessionB);
    expect(result.status).toBe("completed");

    const [reportB] = await database
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.sessionId, sessionB));
    expect(reportB.status).toBe("completed");
    expect(reportB.data?.hiringSafeMode).toBe(true);
    expect(reportB.data?.session.nonverbalPolicy).toBe("off");
    expect(reportB.data?.softSkills.dimensions).toEqual([]);
    expect(reportB.cohortPercentile).not.toBeNull();
    expect(reportB.cohortPercentile).toBeGreaterThanOrEqual(25);
  });

  it("verifies Inngest webhook signatures and processes events via handleInngestEvent", async () => {
    const manifest = inngestManifest();
    expect(manifest.functions[0].id).toBe("skillmirror-process-interview");

    const secret = "test-inngest-signing-key";
    vi.stubEnv("INNGEST_SIGNING_KEY", secret);
    try {
      const userId = await createUser("inngest-user@example.test");
      const { session: base, turns } = goldenFixture("off");
      const sessionId = randomUUID();
      await database.insert(schema.interviewSessions).values({
        ...base,
        id: sessionId,
        userId,
        kind: "practice",
        orgId: null,
        openingId: null,
        invitationId: null,
        lengthMinutes: 10,
        status: "processing",
      });
      await database.insert(schema.turns).values(
        turns.map((turn) => ({
          ...turn,
          id: randomUUID(),
          sessionId,
        })),
      );

      const bodyStr = JSON.stringify({
        name: "interview/processing.requested",
        data: { sessionId },
      });

      // Invalid signature rejected with 401
      const badRes = await handleInngestEvent(
        new Request("http://localhost:3000/api/inngest", {
          method: "POST",
          headers: { "x-inngest-signature": "t=123&s=invalid" },
          body: bodyStr,
        }),
      );
      expect(badRes.status).toBe(401);

      const sig = signInngestRequest(bodyStr, secret);
      expect(verifyInngestSignature(bodyStr, sig, secret)).toBe(true);

      const okRes = await handleInngestEvent(
        new Request("http://localhost:3000/api/inngest", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-inngest-signature": sig,
          },
          body: bodyStr,
        }),
      );
      expect(okRes.status).toBe(200);
      const data = await okRes.json();
      expect(data.ok).toBe(true);
      expect(data.result.status).toBe("completed");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("deduplicates concurrent enqueueInterviewProcessing calls for the same session", async () => {
    const userId = await createUser("dedup-user@example.test");
    const { session: base, turns } = goldenFixture("off");
    const sessionId = randomUUID();
    await database.insert(schema.interviewSessions).values({
      ...base,
      id: sessionId,
      userId,
      kind: "practice",
      orgId: null,
      openingId: null,
      invitationId: null,
      lengthMinutes: 10,
      status: "processing",
    });
    await database.insert(schema.turns).values(
      turns.map((turn) => ({ ...turn, id: randomUUID(), sessionId })),
    );

    const [a, b] = await Promise.all([
      enqueueInterviewProcessing(sessionId, { database }),
      enqueueInterviewProcessing(sessionId, { database }),
    ]);
    expect(a.queued).toBe(true);
    expect(b.queued).toBe(true);
    await waitForLocalJobs();
    const [done] = await database
      .select()
      .from(schema.interviewSessions)
      .where(eq(schema.interviewSessions.id, sessionId));
    expect(done.status).toBe("completed");
  });
});
