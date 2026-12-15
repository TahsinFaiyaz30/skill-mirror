import { describe, expect, it } from "vitest";
import { goldenFixture } from "../fixtures/session-01/fixture";
import { buildReport } from "@/lib/report/buildReport";
import { computeCohortPercentile } from "@/lib/hiring/cohort";
import {
  applyHiringSafeScoring,
  blindCandidateAlias,
  buildComplianceAuditExport,
  maskCandidateRowForBlindReview,
  maskPlaybackForBlindReview,
  maskRecruiterReportForBlindReview,
} from "@/lib/hiring/compliance";
import type { RecruiterReport } from "@/types/hiring";

describe("Hiring-Safe compliance, cohort calibration & Blind-Review mode (Phase 6)", () => {
  it("re-normalizes weights deterministically across content dimensions in Hiring-Safe mode without touching standard golden fixture scoring", () => {
    const res = applyHiringSafeScoring(
      { technical: 80, behavioral: 60, cv: 90, soft: 20 },
      { technical: 45, behavioral: 20, cv: 15, soft: 20 },
    );
    // Soft is completely excluded (0% weight, null score)
    expect(res.components.soft).toBeNull();
    expect(res.effectiveWeights.soft).toBe(0);
    // Remaining weights (45, 20, 15 -> sum 80) re-normalize to sum 100
    expect(
      res.effectiveWeights.technical +
        res.effectiveWeights.behavioral +
        res.effectiveWeights.cv,
    ).toBe(100);
    // Expected weighted mean: (45*80 + 20*60 + 15*90) / 80 = 6150 / 80 = 76.875 -> 77
    expect(res.overallScore).toBe(77);

    // Verify buildReport in hiringSafeMode excludes body-language/tone & sets flag,
    // while standard golden fixture scoring remains completely unchanged.
    const standardFixture = goldenFixture("scored");
    const standardBuilt = buildReport(
      standardFixture.session,
      standardFixture.turns,
      standardFixture.baseline,
      standardFixture.timeline,
      standardFixture.pitch,
      standardFixture.events,
      standardFixture.words,
      [],
    );
    const safeBuilt = buildReport(
      standardFixture.session,
      standardFixture.turns,
      standardFixture.baseline,
      standardFixture.timeline,
      standardFixture.pitch,
      standardFixture.events,
      standardFixture.words,
      [],
      { hiringSafeMode: true },
    );
    expect(standardBuilt.report.hiringSafeMode).toBeUndefined();
    expect(standardBuilt.report.softSkills.dimensions.length).toBeGreaterThan(0);

    expect(safeBuilt.report.hiringSafeMode).toBe(true);
    expect(safeBuilt.report.session.nonverbalPolicy).toBe("off");
    expect(safeBuilt.report.softSkills.dimensions).toEqual([]);
    expect(safeBuilt.report.components.soft).toBeNull();
    expect(safeBuilt.report.components.effectiveWeights.soft).toBe(0);
  });

  it("computes deterministic cohort percentile rankings accurately", () => {
    const scores = [50, 65, 75, 75, 90];
    // Below 50: 0, equal: 1 -> (0 + 0.5)/5 * 100 = 10.0
    expect(computeCohortPercentile(50, scores)).toBe(10);
    // Below 75: 2, equal: 2 -> (2 + 1.0)/5 * 100 = 60.0
    expect(computeCohortPercentile(75, scores)).toBe(60);
    // Below 90: 4, equal: 1 -> (4 + 0.5)/5 * 100 = 90.0
    expect(computeCohortPercentile(90, scores)).toBe(90);
    expect(computeCohortPercentile(80, [])).toBeNull();
  });

  it("strips candidate PII, thumbnails, and video playback server-side in Blind-Review mode until revealed", () => {
    const alias = blindCandidateAlias("session-abc-123");
    expect(alias).toMatch(/^Candidate #[0-9A-F]{4}$/);
    expect(blindCandidateAlias("session-abc-123")).toBe(alias);

    const row = maskCandidateRowForBlindReview(
      {
        invitationId: "inv-1",
        sessionId: "session-abc-123",
        name: "Jane Realname",
        email: "jane@company.com",
        blindMasked: false,
        blindRevealed: false,
      },
      true,
      false,
    );
    expect(row.name).toBe(alias);
    expect(row.email).toBe("blind-review@redacted");
    expect(row.blindMasked).toBe(true);
    expect(row.blindRevealed).toBe(false);

    // Once revealed, real identity is returned
    const revealedRow = maskCandidateRowForBlindReview(
      {
        invitationId: "inv-1",
        sessionId: "session-abc-123",
        name: "Jane Realname",
        email: "jane@company.com",
        blindMasked: false,
        blindRevealed: true,
      },
      true,
      true,
    );
    expect(revealedRow.name).toBe("Jane Realname");
    expect(revealedRow.email).toBe("jane@company.com");
    expect(revealedRow.blindMasked).toBe(false);

    // Recruiter report masking strips candidate PII and deduction snapshot URLs
    const { session, turns, baseline, timeline, pitch, events, words } =
      goldenFixture("scored");
    const built = buildReport(
      session,
      turns,
      baseline,
      timeline,
      pitch,
      events,
      words,
      [],
    );
    built.report.visionDeductions = [
      {
        id: "ded-1",
        type: "gaze_aversion",
        startMs: 5000,
        endMs: 9000,
        durationMs: 4000,
        markImpact: -1.8,
        reason: "Off-camera gaze",
        snapshotPath: "u/s/snapshots/ded-1.jpg",
        snapshotUrl: "https://signed.example/ded-1.jpg",
      },
    ];
    const recruiterPayload: RecruiterReport = {
      report: built.report,
      review: null,
      candidate: {
        name: "Jane Realname",
        email: "jane@company.com",
        cvSummary: null,
      },
      opening: { id: "open-1", title: "Backend Engineer" },
    };
    const maskedReport = maskRecruiterReportForBlindReview(
      recruiterPayload,
      "session-abc-123",
      true,
      false,
    );
    expect(maskedReport.candidate.name).toBe(alias);
    expect(maskedReport.candidate.email).toBe("blind-review@redacted");
    expect(maskedReport.report.visionDeductions?.[0].snapshotPath).toBeNull();
    expect(maskedReport.report.visionDeductions?.[0].snapshotUrl).toBeNull();

    // Playback masking strips video segments & snapshots completely
    const maskedPlayback = maskPlaybackForBlindReview(
      {
        segments: [
          {
            index: 0,
            startMs: 0,
            endMs: 60000,
            url: "https://signed.example/seg-000.webm",
          },
        ],
        landmarksUrl: "https://signed.example/landmarks.bin.gz",
        snapshots: { "ev-1": "https://signed.example/ev-1.jpg" },
        deleted: false,
      },
      true,
      false,
    );
    expect(maskedPlayback.segments).toEqual([]);
    expect(maskedPlayback.snapshots).toEqual({});
    expect(maskedPlayback.landmarksUrl).toBeNull();
    expect(maskedPlayback.blindMasked).toBe(true);
  });

  it("builds an anonymized compliance audit JSON export with zero PII", () => {
    const audit = buildComplianceAuditExport({
      opening: {
        id: "open-99",
        title: "Staff Platform Engineer",
        roleTitle: "Platform Engineer",
        seniority: "staff",
        hiringSafeMode: true,
        blindReviewEnabled: true,
        config: {
          evaluation: {
            nonverbalPolicy: "scored",
            weights: { technical: 45, behavioral: 20, cv: 15, soft: 20 },
            passThreshold: 70,
          },
        },
      },
      rows: [
        {
          invitationId: "inv-1",
          sessionId: "sess-1",
          status: "completed",
          completedAt: new Date("2026-12-01T10:00:00Z"),
          overallScore: 82,
          cohortPercentile: 75,
          components: { technical: 85, behavioral: 78, cv: 80, soft: null },
          recommendation: "Recommend advance",
          integrityBadge: "clean",
          decision: "advance",
        },
        {
          invitationId: "inv-2",
          sessionId: "sess-2",
          status: "completed",
          completedAt: new Date("2026-12-01T11:00:00Z"),
          overallScore: 64,
          cohortPercentile: 25,
          components: { technical: 62, behavioral: 68, cv: 65, soft: null },
          recommendation: "Consider",
          integrityBadge: "clean",
          decision: "hold",
        },
      ],
    });
    expect(audit.opening.hiringSafeMode).toBe(true);
    expect(audit.opening.nonverbalPolicy).toBe("off");
    expect(audit.summary).toMatchObject({
      totalInvited: 2,
      totalCompleted: 2,
      meanScore: 73,
      medianScore: 73,
      passRatePct: 50,
      decisions: { advance: 1, hold: 1, reject: 0, pending: 0 },
    });
    expect(audit.candidates).toHaveLength(2);
    expect(audit.candidates[0].candidateAlias).toMatch(/^Candidate #[0-9A-F]{4}$/);
    expect(JSON.stringify(audit)).not.toContain("@");
  });
});
