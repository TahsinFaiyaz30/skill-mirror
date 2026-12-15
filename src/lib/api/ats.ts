import { and, count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { requireOpening, requireOrgMember } from "@/lib/auth/guards";
import { db } from "@/lib/db";
import {
  candidateReviews,
  interviewSessions,
  invitations,
  openings,
  orgApiKeys,
  profiles,
  reports,
  webhookDeliveries,
} from "@/lib/db/schema";
import { computeOpeningCohortPercentiles } from "@/lib/hiring/cohort";
import {
  applyHiringSafeScoring,
  blindCandidateAlias,
} from "@/lib/hiring/compliance";
import {
  authenticateApiKey,
  generateOrgApiKey,
} from "@/lib/webhooks/apiKeys";
import {
  body,
  fail,
  json,
  ok,
  paginationMeta,
  parsePagination,
  route,
  uuidParam,
  type Params,
} from "@/lib/utils/http";

/**
 * GET /api/v1/openings/[id]/scorecards
 * API-key-authenticated ATS REST endpoint returning structured, comparable candidate scorecards
 * while respecting `hiring_safe_mode` and `blind_review_enabled`.
 */
export const getOpeningScorecardsV1 = route(
  async (request, context: Params<"id">) => {
    const database = await db();
    const { orgId } = await authenticateApiKey(request, database);
    const openingId = uuidParam((await context.params).id);
    const { limit, offset } = parsePagination(request, {
      defaultLimit: 100,
      maxLimit: 500,
    });

    const [opening] = await database
      .select()
      .from(openings)
      .where(and(eq(openings.id, openingId), eq(openings.orgId, orgId)))
      .limit(1);

    if (!opening) {
      fail("NOT_FOUND", "Opening not found for this organization.");
    }

    const where = and(
      eq(invitations.openingId, opening.id),
      eq(interviewSessions.kind, "company"),
      eq(reports.status, "completed"),
    );

    const [[totalRow], rows, percentiles] = await Promise.all([
      database
        .select({ value: count() })
        .from(invitations)
        .innerJoin(
          interviewSessions,
          eq(interviewSessions.id, invitations.sessionId),
        )
        .innerJoin(reports, eq(reports.sessionId, interviewSessions.id))
        .where(where),
      database
        .select({
          invite: invitations,
          session: interviewSessions,
          profile: profiles,
          report: reports,
          review: candidateReviews,
        })
        .from(invitations)
        .innerJoin(
          interviewSessions,
          eq(interviewSessions.id, invitations.sessionId),
        )
        .innerJoin(reports, eq(reports.sessionId, interviewSessions.id))
        .leftJoin(profiles, eq(profiles.id, invitations.candidateUserId))
        .leftJoin(
          candidateReviews,
          eq(candidateReviews.sessionId, interviewSessions.id),
        )
        .where(where)
        .orderBy(desc(reports.completedAt))
        .limit(limit)
        .offset(offset),
      computeOpeningCohortPercentiles(database, opening.id),
    ]);

    const scorecards = rows.map(
      ({ invite, session, profile, report, review }) => {
        const data = report.data;
        const blindMasked =
          opening.blindReviewEnabled && !review?.blindRevealedAt;
        const candidateName = blindMasked
          ? blindCandidateAlias(session.id)
          : profile?.fullName || invite.name || "";
        const candidateEmail = blindMasked ? null : invite.email;

        const baseComponents = data?.components ?? {
          technical: null,
          behavioral: null,
          cv: null,
          soft: null,
          effectiveWeights: opening.config.evaluation.weights,
        };
        const safeResult = opening.hiringSafeMode
          ? applyHiringSafeScoring(
              {
                technical: baseComponents.technical,
                behavioral: baseComponents.behavioral,
                cv: baseComponents.cv,
                soft: baseComponents.soft,
              },
              opening.config.evaluation.weights,
            )
          : null;

        const overallScore = safeResult
          ? safeResult.overallScore
          : (report.overallScore ?? data?.headline.overallScore ?? null);
        const components = safeResult
          ? {
              ...safeResult.components,
              effectiveWeights: safeResult.effectiveWeights,
            }
          : baseComponents;

        return {
          sessionId: session.id,
          invitationId: invite.id,
          completedAt:
            report.completedAt?.toISOString() ??
            session.completedAt?.toISOString() ??
            null,
          candidate: {
            name: candidateName,
            email: candidateEmail,
            blindMasked,
            revealedAt: review?.blindRevealedAt?.toISOString() ?? null,
          },
          overallScore,
          cohortPercentile:
            percentiles.get(session.id) ?? report.cohortPercentile ?? null,
          recommendation: data?.headline.recommendation ?? report.verdict ?? null,
          hiringSafeMode: opening.hiringSafeMode,
          components,
          competencies: (data?.technical.competencies ?? []).map((comp) => ({
            key: comp.key,
            displayName: comp.subLabel ?? comp.displayName,
            ceiling: comp.ceiling,
            theta: comp.theta,
            score: comp.score,
            notAssessed: comp.notAssessed,
          })),
          softSkills: opening.hiringSafeMode
            ? []
            : (data?.softSkills.dimensions ?? []).map((dim) => ({
                key: dim.key,
                label: dim.label,
                score: dim.score,
                level: dim.level,
              })),
          integrity: {
            badge: data?.headline.integrityBadge ?? null,
            riskLevel:
              data?.integritySummary?.riskLevel ??
              session.integrityFlags?.riskLevel ??
              null,
            score:
              data?.integritySummary?.score ??
              session.integrityFlags?.score ??
              null,
            flagsCount:
              data?.integritySummary?.flags.length ??
              session.integrityFlags?.flags.length ??
              0,
          },
          review: review
            ? {
                decision: review.decision,
                rating: review.rating,
                notes: review.notes,
              }
            : null,
        };
      },
    );

    return json({
      apiVersion: "2026-v1",
      opening: {
        id: opening.id,
        title: opening.title,
        roleTitle: opening.roleTitle,
        seniority: opening.seniority,
        status: opening.status,
        hiringSafeMode: opening.hiringSafeMode,
        blindReviewEnabled: opening.blindReviewEnabled,
      },
      count: scorecards.length,
      scorecards,
      pagination: paginationMeta(Number(totalRow?.value ?? 0), limit, offset),
    });
  },
);

export const listOrgApiKeys = route(async () => {
  const { org } = await requireOrgMember();
  const database = await db();
  const items = await database
    .select({
      id: orgApiKeys.id,
      name: orgApiKeys.name,
      keyPrefix: orgApiKeys.keyPrefix,
      lastUsedAt: orgApiKeys.lastUsedAt,
      revokedAt: orgApiKeys.revokedAt,
      createdAt: orgApiKeys.createdAt,
    })
    .from(orgApiKeys)
    .where(eq(orgApiKeys.orgId, org.id))
    .orderBy(desc(orgApiKeys.createdAt));
  return json({ items });
});

export const createOrgApiKey = route(async (request) => {
  const { org, user } = await requireOrgMember();
  const input = await body(
    request,
    z.object({
      name: z.string().trim().min(2).max(80),
    }),
  );
  const { rawKey, keyPrefix, keyHash } = generateOrgApiKey();
  const database = await db();
  const [created] = await database
    .insert(orgApiKeys)
    .values({
      orgId: org.id,
      name: input.name,
      keyPrefix,
      keyHash,
      createdBy: user.id,
    })
    .returning({
      id: orgApiKeys.id,
      name: orgApiKeys.name,
      keyPrefix: orgApiKeys.keyPrefix,
      createdAt: orgApiKeys.createdAt,
    });
  // Return `apiKey` once upon creation; never persisted in plaintext.
  return json({ apiKey: rawKey, key: created }, 201);
});

export const revokeOrgApiKey = route(
  async (_request, context: Params<"keyId">) => {
    const { org } = await requireOrgMember();
    const { keyId } = await context.params;
    const database = await db();
    const [updated] = await database
      .update(orgApiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(orgApiKeys.id, keyId), eq(orgApiKeys.orgId, org.id)))
      .returning({ id: orgApiKeys.id });
    if (!updated) fail("NOT_FOUND", "API key not found.");
    return ok();
  },
);

export const listOpeningWebhookDeliveries = route(
  async (_request, context: Params<"id">) => {
    const { opening, database } = await requireOpening(
      (await context.params).id,
    );
    const items = await database
      .select({
        id: webhookDeliveries.id,
        eventType: webhookDeliveries.eventType,
        targetUrl: webhookDeliveries.targetUrl,
        status: webhookDeliveries.status,
        attempts: webhookDeliveries.attempts,
        lastStatusCode: webhookDeliveries.lastStatusCode,
        lastError: webhookDeliveries.lastError,
        deliveredAt: webhookDeliveries.deliveredAt,
        createdAt: webhookDeliveries.createdAt,
      })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.openingId, opening.id))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(50);
    return json({ items });
  },
);
