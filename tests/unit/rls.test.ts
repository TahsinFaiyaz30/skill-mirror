import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { initializeMockDatabase } from "@/lib/db/mockSetup";

const owner = "10000000-0000-4000-8000-000000000001";
const candidate = "10000000-0000-4000-8000-000000000002";
const outsider = "10000000-0000-4000-8000-000000000003";
const org = "20000000-0000-4000-8000-000000000001";
const opening = "30000000-0000-4000-8000-000000000001";
const company = "40000000-0000-4000-8000-000000000001";
const practice = "40000000-0000-4000-8000-000000000002";
let pg: PGlite;
beforeAll(async () => {
  pg = await PGlite.create({ extensions: { citext } });
  await initializeMockDatabase(pg);
  for (const [id, email] of [
    [owner, "owner@example.test"],
    [candidate, "candidate@example.test"],
    [outsider, "outsider@example.test"],
  ])
    await pg.query(
      'INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ($1,$2,\'{"full_name":"Fixture user"}\')',
      [id, email],
    );
  await pg.query(
    "INSERT INTO organizations(id,name,slug,created_by) VALUES ($1,'Northstar','northstar',$2)",
    [org, owner],
  );
  await pg.query(
    "INSERT INTO org_members(org_id,user_id,role) VALUES ($1,$2,'owner')",
    [org, owner],
  );
  await pg.query(
    "INSERT INTO openings(id,org_id,title,role_title,role_family,seniority,config,locked) VALUES ($1,$2,'Backend','Backend','software_engineering','mid','{}',true)",
    [opening, org],
  );
  await pg.query(
    "INSERT INTO interview_sessions(id,user_id,kind,org_id,opening_id,company,role_title,role_family,seniority,length_minutes,voice_name,ai_mode,config,plan) VALUES ($1,$2,'company',$3,$4,'Northstar','Backend','software_engineering','mid',20,'Kore','mock','{}','{}')",
    [company, candidate, org, opening],
  );
  await pg.query(
    "INSERT INTO interview_sessions(id,user_id,company,role_title,role_family,seniority,length_minutes,voice_name,ai_mode,config) VALUES ($1,$2,'Northstar','Backend','software_engineering','mid',10,'Kore','mock','{}')",
    [practice, candidate],
  );
  await pg.query(
    "INSERT INTO reports(session_id,status) VALUES ($1,'completed'),($2,'completed')",
    [company, practice],
  );
  await pg.query(
    "INSERT INTO storage.objects(bucket_id,name) VALUES ('recordings',$1),('recordings',$2)",
    [
      candidate + "/" + company + "/video/seg-000.webm",
      candidate + "/" + practice + "/video/seg-000.webm",
    ],
  );
}, 30000);
afterAll(async () => {
  if (pg) await pg.close();
});
const asUser = (id: string, query: string, params: unknown[] = []) =>
  pg.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE authenticated");
    await tx.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [id]);
    return tx.query(query, params);
  });
describe("Postgres row level security", () => {
  it("restricts CV storage path writes to server-managed uploads", async () => {
    const result = await asUser(
      candidate,
      "SELECT has_table_privilege('candidate_cvs','SELECT') AS readable, has_column_privilege('candidate_cvs','storage_path','UPDATE') AS writable, has_column_privilege('candidate_cvs','storage_path','INSERT') AS insertable",
    );
    expect(result.rows).toEqual([
      { readable: true, writable: false, insertable: false },
    ]);
  });
  it("creates each profile and grants users access to their own profile only", async () => {
    const result = await asUser(candidate, "SELECT id FROM profiles");
    expect(result.rows).toEqual([{ id: candidate }]);
    await expect(
      asUser(candidate, "UPDATE profiles SET intent='hiring' WHERE id=$1", [
        candidate,
      ]),
    ).rejects.toThrow(/permission denied/i);
  });
  it("allows practice results and denies the company report to its candidate", async () => {
    expect(
      (await asUser(candidate, "SELECT session_id FROM reports")).rows,
    ).toEqual([{ session_id: practice }]);
    expect(
      (await asUser(owner, "SELECT session_id FROM reports")).rows,
    ).toEqual([{ session_id: company }]);
    expect(
      (await asUser(outsider, "SELECT session_id FROM reports")).rows,
    ).toEqual([]);
  });
  it("permits own session status while hiding plans, config and strategist state", async () => {
    expect(
      (
        await asUser(
          candidate,
          "SELECT id,status FROM interview_sessions WHERE id=$1",
          [company],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await asUser(
          outsider,
          "SELECT id,status FROM interview_sessions WHERE id=$1",
          [company],
        )
      ).rows,
    ).toEqual([]);
    for (const column of ["plan", "config", "strategist_state"])
      await expect(
        asUser(
          candidate,
          "SELECT " + column + " FROM interview_sessions WHERE id=$1",
          [company],
        ),
      ).rejects.toThrow(/permission denied/i);
  });
  it("applies candidate playback visibility to direct storage reads", async () => {
    const result = await asUser(candidate, "SELECT name FROM storage.objects");
    expect(result.rows).toEqual([
      { name: candidate + "/" + practice + "/video/seg-000.webm" },
    ]);
    expect(
      (await asUser(outsider, "SELECT name FROM storage.objects")).rows,
    ).toEqual([]);
  });
  it("restricts organization rows and rejects edits to a locked interview design", async () => {
    expect((await asUser(outsider, "SELECT id FROM openings")).rows).toEqual(
      [],
    );
    expect((await asUser(owner, "SELECT id FROM openings")).rows).toEqual([
      { id: opening },
    ]);
    await expect(
      asUser(
        owner,
        "UPDATE openings SET config='{\"changed\":true}' WHERE id=$1",
        [opening],
      ),
    ).rejects.toThrow(/locked/);
    await expect(
      asUser(owner, "DELETE FROM openings WHERE id=$1", [opening]),
    ).rejects.toThrow(/Close the opening/);
  });

  it("allows 2-minute length_minutes for both practice and company sessions after 0007 migration", async () => {
    const shortPractice = "40000000-0000-4000-8000-000000000003";
    const shortCompany = "40000000-0000-4000-8000-000000000004";
    await pg.query(
      "INSERT INTO interview_sessions(id,user_id,company,role_title,role_family,seniority,length_minutes,voice_name,ai_mode,config) VALUES ($1,$2,'Northstar','Backend','software_engineering','mid',2,'Kore','mock','{}')",
      [shortPractice, candidate],
    );
    await pg.query(
      "INSERT INTO interview_sessions(id,user_id,kind,org_id,opening_id,company,role_title,role_family,seniority,length_minutes,voice_name,ai_mode,config,plan) VALUES ($1,$2,'company',$3,$4,'Northstar','Backend','software_engineering','mid',2,'Kore','mock','{}','{}')",
      [shortCompany, candidate, org, opening],
    );
    const check = await pg.query<{ length_minutes: number }>(
      "SELECT length_minutes FROM interview_sessions WHERE id IN ($1, $2) ORDER BY length_minutes",
      [shortPractice, shortCompany],
    );
    expect(check.rows.map((r) => r.length_minutes)).toEqual([2, 2]);
  });

  it("enforces RLS and column protections on v2 schema additions (0009 migration)", async () => {
    // 1. Opening v2 flags default cleanly and are readable by org members only
    const openingRow = await asUser(
      owner,
      "SELECT hiring_safe_mode, blind_review_enabled, webhook_url FROM openings WHERE id=$1",
      [opening],
    );
    expect(openingRow.rows).toEqual([
      {
        hiring_safe_mode: false,
        blind_review_enabled: false,
        webhook_url: null,
      },
    ]);

    // 2. Processing metadata columns are readable by owner/candidate while integrity & vision_deductions remain restricted
    const procCols = await asUser(
      candidate,
      "SELECT processing_error, processing_started_at, completed_at FROM interview_sessions WHERE id=$1",
      [practice],
    );
    expect(procCols.rows).toHaveLength(1);
    for (const hiddenCol of [
      "integrity_telemetry",
      "integrity_flags",
      "vision_deductions",
    ]) {
      await expect(
        asUser(
          candidate,
          `SELECT ${hiddenCol} FROM interview_sessions WHERE id=$1`,
          [company],
        ),
      ).rejects.toThrow(/permission denied/i);
    }

    // 3. audio_chunks enforces session ownership/org membership and blocks direct client writes
    await pg.query(
      "INSERT INTO audio_chunks(session_id,chunk_index,storage_path,start_ms,end_ms,duration_ms,bytes,status) VALUES ($1,0,$2,0,30000,30000,1024,'uploaded')",
      [company, candidate + "/" + company + "/audio/chunk-000.webm"],
    );
    expect(
      (await asUser(candidate, "SELECT chunk_index FROM audio_chunks")).rows,
    ).toEqual([{ chunk_index: 0 }]);
    expect(
      (await asUser(owner, "SELECT chunk_index FROM audio_chunks")).rows,
    ).toEqual([{ chunk_index: 0 }]);
    expect(
      (await asUser(outsider, "SELECT chunk_index FROM audio_chunks")).rows,
    ).toEqual([]);
    await expect(
      asUser(
        candidate,
        "INSERT INTO audio_chunks(session_id,chunk_index,storage_path) VALUES ($1,1,'x')",
        [company],
      ),
    ).rejects.toThrow(/permission denied/i);

    // 4. webhook_deliveries and org_api_keys enforce org membership and hide key_hash
    await pg.query(
      "INSERT INTO webhook_deliveries(org_id,opening_id,session_id,event_type,target_url,payload) VALUES ($1,$2,$3,'interview.completed','https://hooks.example.test','{}')",
      [org, opening, company],
    );
    expect(
      (await asUser(owner, "SELECT event_type FROM webhook_deliveries")).rows,
    ).toEqual([{ event_type: "interview.completed" }]);
    expect(
      (await asUser(candidate, "SELECT event_type FROM webhook_deliveries"))
        .rows,
    ).toEqual([]);

    await pg.query(
      "INSERT INTO org_api_keys(org_id,name,key_prefix,key_hash) VALUES ($1,'ATS Key','sm_live_','hash-secret-123')",
      [org],
    );
    expect(
      (await asUser(owner, "SELECT name, key_prefix FROM org_api_keys")).rows,
    ).toEqual([{ name: "ATS Key", key_prefix: "sm_live_" }]);
    expect(
      (await asUser(outsider, "SELECT name FROM org_api_keys")).rows,
    ).toEqual([]);
    await expect(
      asUser(owner, "SELECT key_hash FROM org_api_keys"),
    ).rejects.toThrow(/permission denied/i);
  });
});
