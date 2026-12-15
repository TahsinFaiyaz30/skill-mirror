import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "@/lib/db/schema";
import { initializeMockDatabase } from "@/lib/db/mockSetup";
import type { Database } from "@/lib/db";
import { validateRuntimeEnv } from "@/lib/config/env";
import { defaultOpeningConfig } from "@/lib/config/sessionConfig";
import { ApiError, paginationMeta, parsePagination } from "@/lib/utils/http";

const ctx = vi.hoisted(() => ({
  database: null as unknown as Database,
  user: null as { id: string; email: string } | null,
}));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return { ...actual, db: async () => ctx.database };
});

vi.mock("@/lib/config/env", async (original) => ({
  ...(await original<typeof import("@/lib/config/env")>()),
  localMock: true,
}));

vi.mock("@/lib/auth/mock", () => ({
  mockUser: async () =>
    ctx.user
      ? { id: ctx.user.id, email: ctx.user.email, provider: "email" }
      : null,
}));

import { listOpenings } from "@/lib/api/opening";
import { createInvites, listInvites } from "@/lib/api/invitation";
import { exportCsv } from "@/lib/api/hiring-results";

let pg: PGlite;
let database: Database;

async function createUser(email: string, fullName: string) {
  const id = randomUUID();
  await pg.query(
    "INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ($1,$2,$3)",
    [id, email, JSON.stringify({ full_name: fullName })],
  );
  return { id, email };
}

beforeAll(async () => {
  pg = await PGlite.create({ extensions: { citext } });
  await initializeMockDatabase(pg);
  database = drizzle(pg, { schema }) as unknown as Database;
  ctx.database = database;
}, 30000);

afterAll(async () => {
  if (pg) await pg.close();
});

describe("Stage 3–4 Architecture, Config Validation & Scalability Audit", () => {
  it("parses and bounds pagination query params cleanly and rejects invalid inputs", () => {
    const def = parsePagination(new Request("http://localhost/api/openings"));
    expect(def).toEqual({ limit: 100, offset: 0, explicit: false });

    const capped = parsePagination(
      new Request("http://localhost/api/openings?limit=9999&offset=25"),
      { defaultLimit: 50, maxLimit: 200 },
    );
    expect(capped).toEqual({ limit: 200, offset: 25, explicit: true });
    expect(paginationMeta(500, 200, 25)).toEqual({
      total: 500,
      limit: 200,
      offset: 25,
      hasMore: true,
    });

    expect(() =>
      parsePagination(new Request("http://localhost/api/openings?limit=0")),
    ).toThrow(ApiError);
    expect(() =>
      parsePagination(new Request("http://localhost/api/openings?offset=-5")),
    ).toThrow(ApiError);
  });

  it("validates runtime environment variables with fail-fast strict mode and mock bypass", () => {
    const mockRes = validateRuntimeEnv({
      env: {
        NEXT_PUBLIC_AI_MODE: "mock",
        NEXT_PUBLIC_APP_URL: "http://localhost:3000",
      },
    });
    expect(mockRes.ok).toBe(true);
    expect(mockRes.mode).toBe("local_mock");
    expect(mockRes.missing).toEqual([]);

    const prodIncomplete = validateRuntimeEnv({
      env: {
        NEXT_PUBLIC_AI_MODE: "live",
        NEXT_PUBLIC_APP_URL: "https://app.skillmirror.example",
      },
    });
    expect(prodIncomplete.ok).toBe(false);
    expect(prodIncomplete.missing).toContain("DATABASE_URL");
    expect(prodIncomplete.missing).toContain("CERT_SIGNING_SECRET");
    expect(prodIncomplete.missing).toContain("GEMINI_API_KEY (or GEMINI_API_KEYS)");

    expect(() =>
      validateRuntimeEnv({
        strict: true,
        env: {
          NEXT_PUBLIC_AI_MODE: "live",
          NEXT_PUBLIC_APP_URL: "https://app.skillmirror.example",
        },
      }),
    ).toThrow(/Missing required runtime environment variables/);
  });

  it("applies scalability migration indexes and enforces thin route layer across src/app/api", async () => {
    const idxResult = await pg.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE '%_idx'`,
    );
    const names = new Set(idxResult.rows.map((r) => r.indexname));
    expect(names.has("openings_org_updated_idx")).toBe(true);
    expect(names.has("interview_sessions_opening_kind_status_idx")).toBe(true);
    expect(names.has("invitations_org_created_idx")).toBe(true);
    expect(names.has("invitations_candidate_created_idx")).toBe(true);
    expect(names.has("candidate_reviews_org_idx")).toBe(true);
    expect(names.has("reports_status_completed_idx")).toBe(true);

    // Confirm zero API route files under src/app/api import @/lib/db directly.
    const routeDir = path.join(process.cwd(), "src", "app", "api");
    const stack = [routeDir];
    const violatingRoutes: string[] = [];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.name === "route.ts") {
          const src = fs.readFileSync(full, "utf8");
          if (/from ["']@\/lib\/db/.test(src)) {
            violatingRoutes.push(path.relative(process.cwd(), full));
          }
        }
      }
    }
    expect(violatingRoutes).toEqual([]);
  });

  it("paginates openings with SQL GROUP BY counts, batches invite duplicates, and masks Blind-Review CSV exports", async () => {
    const recruiter = await createUser("arch-recruiter@example.test", "Arch Recruiter");
    ctx.user = recruiter;

    const [org] = await database
      .insert(schema.organizations)
      .values({
        name: "Scale Audit Org",
        slug: "scale-audit-" + randomUUID().slice(0, 6),
        createdBy: recruiter.id,
      })
      .returning();
    await database.insert(schema.orgMembers).values({
      orgId: org.id,
      userId: recruiter.id,
      role: "owner",
    });

    const [op1, op2] = await database
      .insert(schema.openings)
      .values([
        {
          orgId: org.id,
          title: "Backend Scale Role",
          roleTitle: "Backend Engineer",
          roleFamily: "software_engineering",
          seniority: "mid",
          status: "active",
          blindReviewEnabled: true,
          config: defaultOpeningConfig,
          createdBy: recruiter.id,
        },
        {
          orgId: org.id,
          title: "Frontend Scale Role",
          roleTitle: "Frontend Engineer",
          roleFamily: "software_engineering",
          seniority: "senior",
          status: "active",
          blindReviewEnabled: false,
          config: defaultOpeningConfig,
          createdBy: recruiter.id,
        },
      ])
      .returning();

    // Test batched createInvites with in-batch duplicate + invalid email.
    const createRes = await createInvites(
      new Request(`http://localhost/api/openings/${op1.id}/invitations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          candidates: [
            { email: "alice@example.test", name: "Alice Realname" },
            { email: "ALICE@example.test", name: "Alice Duplicate" },
            { email: "bob@example.test", name: "Bob Realname" },
            { email: "not-an-email", name: "Invalid" },
          ],
        }),
      }),
      { params: Promise.resolve({ id: op1.id }) },
    );
    expect(createRes.status).toBe(200);
    const createdPayload = await createRes.json();
    expect(createdPayload.invitations).toHaveLength(2);
    expect(createdPayload.skipped).toHaveLength(2);

    // Test paginated listOpenings with SQL aggregated counts.
    const listRes = await listOpenings(
      new Request("http://localhost/api/openings?limit=1&offset=0"),
    );
    expect(listRes.status).toBe(200);
    const listData = await listRes.json();
    expect(listData.items).toHaveLength(1);
    expect(listData.pagination).toEqual({
      total: 2,
      limit: 1,
      offset: 0,
      hasMore: true,
    });

    // Fetch all openings to check aggregated counts.
    const allRes = await listOpenings(
      new Request("http://localhost/api/openings?limit=10&offset=0"),
    );
    const allData = await allRes.json();
    const first = allData.items.find((o: { id: string }) => o.id === op1.id);
    const second = allData.items.find((o: { id: string }) => o.id === op2.id);
    expect(first.counts.invited).toBe(2);
    expect(second.counts.invited).toBe(0);

    // Test paginated listInvites.
    const invitesRes = await listInvites(
      new Request(`http://localhost/api/openings/${op1.id}/invitations?limit=1&offset=0`),
      { params: Promise.resolve({ id: op1.id }) },
    );
    const invitesData = await invitesRes.json();
    expect(invitesData.items).toHaveLength(1);
    expect(invitesData.pagination).toEqual({
      total: 2,
      limit: 1,
      offset: 0,
      hasMore: true,
    });

    // Test Blind-Review CSV export masks candidate names & emails when unrevealed.
    const csvRes = await exportCsv(
      new Request(`http://localhost/api/openings/${op1.id}/export.csv`),
      { params: Promise.resolve({ id: op1.id }) },
    );
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain("Candidate #");
    expect(csvText).not.toContain("Alice Realname");
    expect(csvText).not.toContain("alice@example.test");
    expect(csvText).not.toContain("Bob Realname");
    expect(csvText).not.toContain("bob@example.test");
  });
});
