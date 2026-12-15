import { and, eq, isNotNull } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { interviewSessions, reports } from "@/lib/db/schema";

/**
 * Computes the deterministic percentile rank (0..100) of `score` within `cohortScores`
 * using the standard mid-rank formula:
 *   percentile = ((countBelow + 0.5 * countEqual) / total) * 100
 * Rounded to 1 decimal place. Returns null if cohort is empty.
 */
export function computeCohortPercentile(
  score: number,
  cohortScores: readonly number[],
): number | null {
  if (!cohortScores.length) return null;
  let below = 0;
  let equal = 0;
  for (const s of cohortScores) {
    if (s < score) below++;
    else if (s === score) equal++;
  }
  const raw = ((below + 0.5 * equal) / cohortScores.length) * 100;
  return Math.round(raw * 10) / 10;
}

/**
 * Computes deterministic percentile rankings for all completed candidates
 * in a Hiring Mode opening via Drizzle.
 */
export async function computeOpeningCohortPercentiles(
  database: Database,
  openingId: string,
): Promise<Map<string, number>> {
  const rows = await database
    .select({
      sessionId: interviewSessions.id,
      overallScore: reports.overallScore,
    })
    .from(interviewSessions)
    .innerJoin(reports, eq(reports.sessionId, interviewSessions.id))
    .where(
      and(
        eq(interviewSessions.openingId, openingId),
        eq(interviewSessions.kind, "company"),
        eq(reports.status, "completed"),
        isNotNull(reports.overallScore),
      ),
    );
  const scores = rows
    .map((r) => r.overallScore)
    .filter((s): s is number => typeof s === "number");
  const result = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.overallScore !== "number") continue;
    const pct = computeCohortPercentile(row.overallScore, scores);
    if (pct !== null) result.set(row.sessionId, pct);
  }
  return result;
}

/**
 * Computes the cohort percentile for a specific candidate session in an opening,
 * including the candidate's own `currentScore` even if not yet committed as completed.
 */
export async function cohortPercentileForSession(
  database: Database,
  openingId: string,
  sessionId: string,
  currentScore: number,
): Promise<number | null> {
  const rows = await database
    .select({
      sessionId: interviewSessions.id,
      overallScore: reports.overallScore,
    })
    .from(interviewSessions)
    .innerJoin(reports, eq(reports.sessionId, interviewSessions.id))
    .where(
      and(
        eq(interviewSessions.openingId, openingId),
        eq(interviewSessions.kind, "company"),
        eq(reports.status, "completed"),
        isNotNull(reports.overallScore),
      ),
    );
  const cohortScores = rows
    .filter((r) => r.sessionId !== sessionId)
    .map((r) => r.overallScore)
    .filter((s): s is number => typeof s === "number");
  cohortScores.push(currentScore);
  return computeCohortPercentile(currentScore, cohortScores);
}
