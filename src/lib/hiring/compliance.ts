import { createHash } from "node:crypto";
import { overallScore } from "@/lib/report/scoring";
import { mean, median } from "@/lib/utils/math";
import type { Playback, Weights } from "@/types/interview";
import type { ComponentScores, ReportData } from "@/types/report";
import type { CandidateRow, RecruiterReport } from "@/types/hiring";

/**
 * Re-normalizes weights deterministically across content dimensions (technical, behavioral, cv)
 * when Hiring-Safe Compliance Mode is enabled, excluding body-language & tone (`soft`) metrics
 * from the final score computation.
 */
export function applyHiringSafeScoring(
  components: ComponentScores,
  weights: Weights,
): {
  overallScore: number;
  effectiveWeights: Weights;
  components: ComponentScores;
} {
  const safeComponents: ComponentScores = {
    technical: components.technical,
    behavioral: components.behavioral,
    cv: components.cv,
    soft: null,
  };
  const safeWeights: Weights = {
    technical: weights.technical,
    behavioral: weights.behavioral,
    cv: weights.cv,
    soft: 0,
  };
  const { score, effectiveWeights } = overallScore(safeComponents, safeWeights);
  return {
    overallScore: score,
    effectiveWeights,
    components: safeComponents,
  };
}

/**
 * Deterministically maps an invitation or session ID to an anonymized candidate label
 * such as `"Candidate #A4F2"` for Blind-Review Mode.
 */
export function blindCandidateAlias(identifier: string): string {
  const hex = createHash("sha256")
    .update(`skillmirror-blind:${identifier}`)
    .digest("hex")
    .slice(0, 4)
    .toUpperCase();
  return `Candidate #${hex}`;
}

export function maskCandidateRowForBlindReview<
  T extends Pick<
    CandidateRow,
    "invitationId" | "sessionId" | "name" | "email" | "blindMasked" | "blindRevealed"
  >,
>(row: T, blindReviewEnabled: boolean, revealed: boolean): T {
  if (!blindReviewEnabled || revealed) {
    return {
      ...row,
      blindMasked: false,
      blindRevealed: revealed,
    };
  }
  const alias = blindCandidateAlias(row.sessionId ?? row.invitationId);
  return {
    ...row,
    name: alias,
    email: "blind-review@redacted",
    blindMasked: true,
    blindRevealed: false,
  };
}

export function maskRecruiterReportForBlindReview(
  payload: RecruiterReport,
  sessionId: string,
  blindReviewEnabled: boolean,
  revealed: boolean,
): RecruiterReport {
  if (!blindReviewEnabled || revealed) {
    return payload;
  }
  const alias = blindCandidateAlias(sessionId);
  const maskedReport: ReportData = {
    ...payload.report,
    visionDeductions: (payload.report.visionDeductions ?? []).map((d) => ({
      ...d,
      snapshotPath: null,
      snapshotUrl: null,
    })),
  };
  return {
    ...payload,
    report: maskedReport,
    candidate: {
      name: alias,
      email: "blind-review@redacted",
      cvSummary: payload.candidate.cvSummary,
    },
  };
}

export function maskPlaybackForBlindReview(
  playback: Playback,
  blindReviewEnabled: boolean,
  revealed: boolean,
): Playback & { blindMasked?: boolean } {
  if (!blindReviewEnabled || revealed) return playback;
  return {
    segments: [],
    landmarksUrl: null,
    snapshots: {},
    deleted: false,
    blindMasked: true,
  };
}

export type ComplianceAuditCandidate = {
  candidateAlias: string;
  status: string;
  completedAt: string | null;
  weightedScore: number | null;
  cohortPercentile: number | null;
  components: ComponentScores | null;
  recommendation: string | null;
  integrityBadge: string | null;
  decision: string | null;
};

export type ComplianceAuditReport = {
  schemaVersion: 1;
  generatedAt: string;
  opening: {
    id: string;
    title: string;
    roleTitle: string;
    seniority: string;
    hiringSafeMode: boolean;
    blindReviewEnabled: boolean;
    nonverbalPolicy: string;
    configuredWeights: Weights;
    passThreshold: number;
  };
  summary: {
    totalInvited: number;
    totalCompleted: number;
    meanScore: number | null;
    medianScore: number | null;
    passRatePct: number | null;
    decisions: { advance: number; hold: number; reject: number; pending: number };
  };
  candidates: ComplianceAuditCandidate[];
};

export function buildComplianceAuditExport(params: {
  opening: {
    id: string;
    title: string;
    roleTitle: string;
    seniority: string;
    hiringSafeMode: boolean;
    blindReviewEnabled: boolean;
    config: {
      evaluation: {
        nonverbalPolicy: string;
        weights: Weights;
        passThreshold: number;
      };
    };
  };
  rows: Array<{
    invitationId: string;
    sessionId: string | null;
    status: string;
    completedAt: Date | string | null;
    overallScore: number | null;
    cohortPercentile: number | null;
    components: ComponentScores | null;
    recommendation: string | null;
    integrityBadge: string | null;
    decision: string | null;
  }>;
}): ComplianceAuditReport {
  const { opening, rows } = params;
  const completedScores = rows
    .filter((r) => typeof r.overallScore === "number")
    .map((r) => r.overallScore as number);
  const threshold = opening.config.evaluation.passThreshold;
  const passed = completedScores.filter((s) => s >= threshold).length;

  const decisions = { advance: 0, hold: 0, reject: 0, pending: 0 };
  for (const row of rows) {
    if (row.decision === "advance") decisions.advance++;
    else if (row.decision === "hold") decisions.hold++;
    else if (row.decision === "reject") decisions.reject++;
    else decisions.pending++;
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    opening: {
      id: opening.id,
      title: opening.title,
      roleTitle: opening.roleTitle,
      seniority: opening.seniority,
      hiringSafeMode: opening.hiringSafeMode,
      blindReviewEnabled: opening.blindReviewEnabled,
      nonverbalPolicy: opening.hiringSafeMode
        ? "off"
        : opening.config.evaluation.nonverbalPolicy,
      configuredWeights: opening.config.evaluation.weights,
      passThreshold: threshold,
    },
    summary: {
      totalInvited: rows.length,
      totalCompleted: completedScores.length,
      meanScore: completedScores.length
        ? Math.round(mean(completedScores)! * 10) / 10
        : null,
      medianScore: completedScores.length
        ? Math.round(median(completedScores)! * 10) / 10
        : null,
      passRatePct: completedScores.length
        ? Math.round((passed / completedScores.length) * 1000) / 10
        : null,
      decisions,
    },
    candidates: rows.map((row) => ({
      candidateAlias: blindCandidateAlias(row.sessionId ?? row.invitationId),
      status: row.status,
      completedAt:
        row.completedAt instanceof Date
          ? row.completedAt.toISOString()
          : (row.completedAt ?? null),
      weightedScore: row.overallScore,
      cohortPercentile: row.cohortPercentile,
      components: row.components,
      recommendation: row.recommendation,
      integrityBadge: row.integrityBadge,
      decision: row.decision,
    })),
  };
}
