import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  requireOpening,
  requireOrgMember,
  requireSessionAccess,
} from "@/lib/auth/guards";
import { db, type Database } from "@/lib/db";
import { authIdentity } from "@/lib/db/authSchema";
import {
  candidateCvs,
  candidateReviews,
  interviewSessions,
  invitations,
  openings,
  profiles,
  reports,
} from "@/lib/db/schema";
import { encodeCSV } from "@/lib/hiring/csv";
import { computeOpeningCohortPercentiles } from "@/lib/hiring/cohort";
import {
  blindCandidateAlias,
  buildComplianceAuditExport,
  maskCandidateRowForBlindReview,
  maskPlaybackForBlindReview,
  maskRecruiterReportForBlindReview,
} from "@/lib/hiring/compliance";
import { mean, present } from "@/lib/utils/math";
import {
  body,
  fail,
  json,
  paginationMeta,
  parsePagination,
  route,
  type Params,
} from "@/lib/utils/http";
import { playbackLinks } from "./reports";

const org = ["org_member"] as const;
async function candidateRows(
  database: Database,
  openingId: string,
  page?: { limit: number; offset: number },
) {
  const query = database
    .select({
      invite: invitations,
      session: interviewSessions,
      profile: profiles,
      report: reports,
      review: candidateReviews,
    })
    .from(invitations)
    .leftJoin(
      interviewSessions,
      eq(interviewSessions.id, invitations.sessionId),
    )
    .leftJoin(profiles, eq(profiles.id, invitations.candidateUserId))
    .leftJoin(reports, eq(reports.sessionId, interviewSessions.id))
    .leftJoin(
      candidateReviews,
      eq(candidateReviews.sessionId, interviewSessions.id),
    )
    .where(eq(invitations.openingId, openingId))
    .orderBy(desc(invitations.createdAt));

  return page ? query.limit(page.limit).offset(page.offset) : query;
}
export const candidates = route(async (request, context: Params<"id">) => {
  const { opening, database } = await requireOpening((await context.params).id);
  const { limit, offset } = parsePagination(request, {
    defaultLimit: 100,
    maxLimit: 500,
  });
  const [[totalRow], rows, previews, superseded, percentiles] =
    await Promise.all([
      database
        .select({ value: count() })
        .from(invitations)
        .where(eq(invitations.openingId, opening.id)),
      candidateRows(database, opening.id, { limit, offset }),
    database
      .select({
        sessionId: interviewSessions.id,
        name: profiles.fullName,
        status: interviewSessions.status,
        createdAt: interviewSessions.createdAt,
        weightedScore: reports.overallScore,
        recommendation: reports.verdict,
      })
      .from(interviewSessions)
      .leftJoin(reports, eq(reports.sessionId, interviewSessions.id))
      .innerJoin(profiles, eq(profiles.id, interviewSessions.userId))
      .where(
        and(
          eq(interviewSessions.openingId, opening.id),
          eq(interviewSessions.kind, "preview"),
        ),
      )
      .orderBy(desc(interviewSessions.createdAt)),
    database
      .select({
        sessionId: interviewSessions.id,
        name: profiles.fullName,
        status: interviewSessions.status,
        createdAt: interviewSessions.createdAt,
        weightedScore: reports.overallScore,
        recommendation: reports.verdict,
      })
      .from(interviewSessions)
      .leftJoin(reports, eq(reports.sessionId, interviewSessions.id))
      .innerJoin(profiles, eq(profiles.id, interviewSessions.userId))
      .where(
        and(
          eq(interviewSessions.openingId, opening.id),
          eq(interviewSessions.status, "superseded"),
        ),
      )
      .orderBy(desc(interviewSessions.createdAt)),
    computeOpeningCohortPercentiles(database, opening.id),
  ]);
  const items = rows.map(({ invite, session, profile, report, review }) => {
    const data = report?.data,
      active =
        data?.technical.competencies.filter((item) => !item.notAssessed) ?? [];
    const average = (values: number[]) =>
      values.length ? Math.round(mean(values)! * 10) / 10 : null;
    const revealed = Boolean(review?.blindRevealedAt);
    const rawRow = {
      invitationId: invite.id,
      sessionId: session?.id ?? null,
      name: profile?.fullName || invite.name,
      email: invite.email,
      status: invite.status,
      completedAt: report?.completedAt ?? null,
      weightedScore: report?.overallScore ?? null,
      cohortPercentile:
        (session?.id ? percentiles.get(session.id) : null) ??
        report?.cohortPercentile ??
        null,
      recommendation: data?.headline.recommendation ?? null,
      avgCeiling: average(active.map((x) => x.ceiling).filter(present)),
      techTheta: average(active.map((x) => x.theta)),
      maturityLevel: data?.softSkills.maturityLevel ?? null,
      integrityBadge: data?.integrity.badge ?? null,
      decision: review?.decision ?? null,
      rating: review?.rating ?? null,
      candidateDeleted: invite.status === "completed" && !invite.sessionId,
      reportReady: report?.status === "completed",
      blindMasked: false,
      blindRevealed: revealed,
    };
    return maskCandidateRowForBlindReview(
      rawRow,
      opening.blindReviewEnabled,
      revealed,
    );
  });
  return json({
    items,
    previews,
    superseded,
    openingFlags: {
      hiringSafeMode: opening.hiringSafeMode,
      blindReviewEnabled: opening.blindReviewEnabled,
    },
    pagination: paginationMeta(Number(totalRow?.value ?? 0), limit, offset),
  });
});
async function hiringSession(id: string) {
  await requireOrgMember();
  const result = await requireSessionAccess(id, org);
  if (result.session.kind === "practice")
    fail("NOT_FOUND", "Interview not found.");
  return result;
}
export const hiringReport = route(async (_request, context: Params<"id">) => {
  const { session, database } = await hiringSession((await context.params).id);
  const [[report], [review], [candidate], [opening], [cv], percentiles] =
    await Promise.all([
      database.select().from(reports).where(eq(reports.sessionId, session.id)),
      database
        .select()
        .from(candidateReviews)
        .where(eq(candidateReviews.sessionId, session.id)),
      database
        .select({ name: profiles.fullName, email: authIdentity.email })
        .from(profiles)
        .innerJoin(authIdentity, eq(authIdentity.id, profiles.id))
        .where(eq(profiles.id, session.userId)),
      database
        .select({
          id: openings.id,
          title: openings.title,
          hiringSafeMode: openings.hiringSafeMode,
          blindReviewEnabled: openings.blindReviewEnabled,
        })
        .from(openings)
        .where(eq(openings.id, session.openingId!)),
      session.cvId
        ? database
            .select({ parsed: candidateCvs.parsed })
            .from(candidateCvs)
            .where(eq(candidateCvs.id, session.cvId))
        : [],
      session.openingId
        ? computeOpeningCohortPercentiles(database, session.openingId)
        : Promise.resolve(new Map<string, number>()),
    ]);
  if (!report?.data || report.status !== "completed")
    fail("NOT_FOUND", "The report is not available yet.");
  const parsed = cv?.parsed;
  const blindEnabled = Boolean(opening?.blindReviewEnabled);
  const revealed = Boolean(review?.blindRevealedAt);
  const cohortPercentile =
    percentiles.get(session.id) ?? report.cohortPercentile ?? null;
  const payload = maskRecruiterReportForBlindReview(
    {
      report: {
        ...report.data,
        ...(cohortPercentile !== null ? { cohortPercentile } : {}),
      },
      review: review
        ? {
            decision: review.decision,
            rating: review.rating,
            notes: review.notes,
            blindRevealedAt: review.blindRevealedAt?.toISOString() ?? null,
          }
        : null,
      candidate: {
        name: candidate?.name ?? "",
        email: candidate?.email ?? "",
        cvSummary: parsed
          ? {
              headline: parsed.headline,
              seniority: parsed.seniority_estimate,
              years: parsed.total_years_experience,
              topSkills: parsed.skills
                .filter((s) => !parsed.skills_removed.includes(s.name))
                .slice(0, 8)
                .map((s) => s.name),
            }
          : null,
      },
      opening,
      cohortPercentile,
      blindReview: {
        enabled: blindEnabled,
        revealed,
        revealedAt: review?.blindRevealedAt?.toISOString() ?? null,
      },
    },
    session.id,
    blindEnabled,
    revealed,
  );
  return json(payload);
});
export const hiringPlayback = route(async (_request, context: Params<"id">) => {
  const { session, database } = await hiringSession((await context.params).id);
  const [[opening], [review]] = await Promise.all([
    session.openingId
      ? database
          .select({ blindReviewEnabled: openings.blindReviewEnabled })
          .from(openings)
          .where(eq(openings.id, session.openingId))
      : [],
    database
      .select({ blindRevealedAt: candidateReviews.blindRevealedAt })
      .from(candidateReviews)
      .where(eq(candidateReviews.sessionId, session.id)),
  ]);
  const blindEnabled = Boolean(opening?.blindReviewEnabled);
  const revealed = Boolean(review?.blindRevealedAt);
  if (blindEnabled && !revealed) {
    return json(
      maskPlaybackForBlindReview(
        { segments: [], landmarksUrl: null, snapshots: {}, deleted: false },
        true,
        false,
      ),
    );
  }
  return json(await playbackLinks(database, session));
});
export const updateReview = route(async (request, context: Params<"id">) => {
  const { session, database, user } = await hiringSession(
    (await context.params).id,
  );
  const input = await body(
    request,
    z.object({
      decision: z.enum(["advance", "hold", "reject"]).nullable().optional(),
      rating: z.number().int().min(1).max(5).nullable().optional(),
      notes: z.string().max(5000).optional(),
      reveal: z.boolean().optional(),
    }),
  );
  const { reveal, ...fields } = input;
  const revealPatch = reveal
    ? { blindRevealedAt: new Date(), blindRevealedBy: user.id }
    : {};
  const [review] = await database
    .insert(candidateReviews)
    .values({
      sessionId: session.id,
      orgId: session.orgId!,
      reviewerId: user.id,
      ...fields,
      ...revealPatch,
    })
    .onConflictDoUpdate({
      target: candidateReviews.sessionId,
      set: {
        ...fields,
        ...revealPatch,
        reviewerId: user.id,
        updatedAt: new Date(),
      },
    })
    .returning();
  return json({ review });
});
export const compare = route(async (request) => {
  const { org } = await requireOrgMember(),
    database = await db();
  const ids = z
    .array(z.uuid())
    .min(2)
    .max(3)
    .parse(new URL(request.url).searchParams.get("ids")?.split(",") ?? []);
  if (new Set(ids).size !== ids.length)
    fail("BAD_REQUEST", "Choose two or three different candidates.");
  const rows = await database
    .select({
      session: interviewSessions,
      profile: profiles,
      report: reports,
      review: candidateReviews,
    })
    .from(interviewSessions)
    .innerJoin(reports, eq(reports.sessionId, interviewSessions.id))
    .innerJoin(profiles, eq(profiles.id, interviewSessions.userId))
    .leftJoin(
      candidateReviews,
      eq(candidateReviews.sessionId, interviewSessions.id),
    )
    .where(
      and(
        inArray(interviewSessions.id, ids),
        eq(interviewSessions.orgId, org.id),
        eq(reports.status, "completed"),
      ),
    )
    .orderBy(asc(interviewSessions.createdAt));
  if (rows.length !== ids.length)
    fail("NOT_FOUND", "Candidate interview not found.");
  if (new Set(rows.map(({ session }) => session.openingId)).size !== 1)
    fail("BAD_REQUEST", "Choose completed interviews from the same opening.");
  const openingId = rows[0].session.openingId!;
  const [[opening], percentiles] = await Promise.all([
    database
      .select({ blindReviewEnabled: openings.blindReviewEnabled })
      .from(openings)
      .where(eq(openings.id, openingId)),
    computeOpeningCohortPercentiles(database, openingId),
  ]);
  const blindEnabled = Boolean(opening?.blindReviewEnabled);
  return json({
    items: ids.map((id) => {
      const row = rows.find(({ session }) => session.id === id)!;
      const data = row.report.data!;
      const must =
        data.companyView?.coverage.filter((item) => item.mustAsk) ?? [];
      const masked = blindEnabled && !row.review?.blindRevealedAt;
      return {
        sessionId: id,
        name: masked ? blindCandidateAlias(id) : row.profile.fullName,
        blindMasked: masked,
        recommendation: data.headline.recommendation,
        weightedScore: data.headline.overallScore,
        cohortPercentile:
          percentiles.get(id) ?? row.report.cohortPercentile ?? null,
        components: data.components,
        competencies: data.technical.competencies,
        softSkills: data.softSkills.dimensions,
        coveragePct: must.length
          ? Math.round(
              (must.filter((item) => item.status === "asked").length * 100) /
                must.length,
            )
          : 100,
        strengths: data.summaryLists.strengths,
        gaps: data.summaryLists.growthAreas,
        decision: row.review?.decision ?? null,
      };
    }),
  });
});
export const complianceAudit = route(async (_request, context: Params<"id">) => {
  const { opening, database } = await requireOpening((await context.params).id);
  const [rows, percentiles] = await Promise.all([
    candidateRows(database, opening.id),
    computeOpeningCohortPercentiles(database, opening.id),
  ]);
  const audit = buildComplianceAuditExport({
    opening,
    rows: rows.map(({ invite, session, report, review }) => ({
      invitationId: invite.id,
      sessionId: session?.id ?? null,
      status: invite.status,
      completedAt: report?.completedAt ?? null,
      overallScore: report?.overallScore ?? null,
      cohortPercentile:
        (session?.id ? percentiles.get(session.id) : null) ??
        report?.cohortPercentile ??
        null,
      components: report?.data?.components ?? null,
      recommendation: report?.data?.headline.recommendation ?? null,
      integrityBadge: report?.data?.integrity.badge ?? null,
      decision: review?.decision ?? null,
    })),
  });
  return new Response(JSON.stringify(audit, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="compliance-audit-${opening.id}.json"`,
      "Cache-Control": "no-store",
    },
  });
});
export const exportCsv = route(async (_request, context: Params<"id">) => {
  const { opening, database } = await requireOpening((await context.params).id);
  const rows = await candidateRows(database, opening.id);
  const keys = [
    ...new Set(
      rows.flatMap(
        ({ report }) =>
          report?.data?.technical.competencies.map((c) => c.key) ?? [],
      ),
    ),
  ].sort();
  const header = [
    "name",
    "email",
    "status",
    "completed_at",
    "weighted_score",
    "recommendation",
    "technical",
    "behavioral",
    "cv",
    "soft",
    ...keys.flatMap((key) => [key + "_ceiling", key + "_theta"]),
    "integrity",
    "decision",
    "rating",
    "notes",
  ];
  const result = encodeCSV([
    header,
    ...rows.map(({ invite, session, profile, report, review }) => {
      const data = report?.data;
      const blindMasked =
        opening.blindReviewEnabled && !review?.blindRevealedAt;
      return [
        blindMasked
          ? blindCandidateAlias(session?.id ?? invite.id)
          : profile?.fullName || invite.name,
        blindMasked ? "" : invite.email,
        invite.status,
        report?.completedAt?.toISOString(),
        report?.overallScore,
        data?.headline.recommendation,
        data?.components.technical,
        data?.components.behavioral,
        data?.components.cv,
        data?.components.soft,
        ...keys.flatMap((key) => {
          const comp = data?.technical.competencies.find(
            (c) => c.key === key && !c.notAssessed,
          );
          return [comp?.ceiling, comp?.theta];
        }),
        data?.integrity.badge,
        review?.decision,
        review?.rating,
        review?.notes,
      ];
    }),
  ]);
  return new Response(result, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition":
        'attachment; filename="skill-mirror-candidates.csv"',
      "Cache-Control": "no-store",
    },
  });
});
