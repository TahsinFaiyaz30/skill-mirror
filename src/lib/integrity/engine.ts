import { clamp, deviation, mean } from "@/lib/utils/math";
import type {
  IntegrityFlag,
  IntegritySummary,
  IntegrityTelemetry,
  IntegrityTelemetryEvent,
  SessionEvent,
  SessionKind,
  TurnLatencyStat,
} from "@/types/interview";

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "so", "to", "of", "in",
  "on", "at", "for", "with", "from", "by", "as", "is", "are", "was", "were",
  "be", "been", "being", "have", "has", "had", "do", "does", "did", "i", "we",
  "you", "he", "she", "it", "they", "me", "us", "my", "our", "your", "that",
  "this", "these", "those", "there", "here", "just", "very", "really", "also",
  "about", "into", "out", "up", "down", "can", "could", "would", "should",
  "will", "what", "which", "who", "when", "where", "why", "how", "not", "no",
]);

const FILLER_WORDS = new Set([
  "um", "uh", "erm", "hmm", "like", "basically", "actually", "literally", "well",
]);

const HIRING_DISCLAIMER =
  "Informational integrity signals for human review only. SkillMirror never auto-rejects candidates based on automated flags.";

const PRACTICE_DISCLAIMER =
  "Practice mode is non-punitive; automated anti-cheat flags are disabled.";

export function computeLexicalDensity(text: string): {
  wordCount: number;
  lexicalDensity: number;
  fillerRate: number;
  avgWordLength: number;
} {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) {
    return { wordCount: 0, lexicalDensity: 0, fillerRate: 0, avgWordLength: 0 };
  }
  let contentWords = 0;
  let fillers = 0;
  let chars = 0;
  for (const w of words) {
    chars += w.length;
    if (FILLER_WORDS.has(w)) fillers++;
    if (!STOP_WORDS.has(w) && !FILLER_WORDS.has(w) && w.length >= 4) {
      contentWords++;
    }
  }
  return {
    wordCount: words.length,
    lexicalDensity: Math.round((contentWords / words.length) * 1000) / 1000,
    fillerRate: Math.round((fillers / words.length) * 1000) / 1000,
    avgWordLength: Math.round((chars / words.length) * 100) / 100,
  };
}

/**
 * Server-side validation & sanitization of client-submitted integrity telemetry.
 * Ensures timestamps are non-negative and monotonically ordered.
 */
export function sanitizeIntegrityTelemetry(
  raw: IntegrityTelemetry | null | undefined,
): IntegrityTelemetry {
  if (!raw) {
    return {
      tabSwitchTimestamps: [],
      focusLossCount: 0,
      totalHiddenMs: 0,
      pasteCount: 0,
      events: [],
      turnLatencies: [],
    };
  }
  const cleanEvents: IntegrityTelemetryEvent[] = [...(raw.events ?? [])]
    .filter((e) => Number.isFinite(e.tMs) && e.tMs >= 0)
    .sort((a, b) => a.tMs - b.tMs)
    .slice(0, 500);

  const tabSwitchTimestamps = [...(raw.tabSwitchTimestamps ?? [])]
    .filter((t) => Number.isFinite(t) && t >= 0)
    .sort((a, b) => a - b)
    .slice(0, 200);

  const derivedHidden = cleanEvents.filter(
    (e) => e.type === "tab_switch" || e.type === "visibility_hidden",
  );
  const mergedTabTimestamps =
    tabSwitchTimestamps.length >= derivedHidden.length
      ? tabSwitchTimestamps
      : derivedHidden.map((e) => e.tMs);

  const derivedBlurCount = cleanEvents.filter(
    (e) => e.type === "window_blur",
  ).length;
  const derivedPasteCount = cleanEvents.filter(
    (e) => e.type === "paste",
  ).length;

  return {
    tabSwitchTimestamps: mergedTabTimestamps,
    focusLossCount: Math.max(0, raw.focusLossCount ?? 0, derivedBlurCount),
    totalHiddenMs: Math.max(0, raw.totalHiddenMs ?? 0),
    pasteCount: Math.max(0, raw.pasteCount ?? 0, derivedPasteCount),
    events: cleanEvents,
    turnLatencies: (raw.turnLatencies ?? []).slice(0, 100),
  };
}

export type IntegrityTurnInput = {
  turnIdx: number;
  itemKind: string;
  askEndMs: number | null;
  answerStartMs: number | null;
  answerEndMs: number | null;
  transcript: string;
  wpm?: number | null;
  responseLatencyMs?: number | null;
  longPauseCount?: number | null;
  pauseVarianceMs?: number | null;
};

/**
 * Independent server-side anti-cheat & integrity analysis engine for Hiring Mode.
 * - Practice mode (`kind === "practice"`) stays strictly non-punitive.
 * - Hiring mode computes explainable signals from validated telemetry + server-side turn
 *   response latency patterns + delivery cadence vs. lexical density.
 * - Never auto-rejects; surfaces transparent, timestamped flags for human review.
 */
export function analyzeInterviewIntegrity(params: {
  kind: SessionKind;
  telemetry?: IntegrityTelemetry | null;
  turns: readonly IntegrityTurnInput[];
  events?: readonly SessionEvent[];
}): IntegritySummary {
  const telemetry = sanitizeIntegrityTelemetry(params.telemetry);
  const events = params.events ?? [];

  // Derive independent per-turn latency & linguistic stats on the server
  const contentTurns = params.turns.filter((t) =>
    ["technical", "behavioral", "cv_deep_dive", "presentation"].includes(
      t.itemKind,
    ),
  );
  const analyzedTurns = contentTurns.map((turn) => {
    const ling = computeLexicalDensity(turn.transcript);
    const durationMs =
      turn.answerStartMs != null && turn.answerEndMs != null
        ? Math.max(0, turn.answerEndMs - turn.answerStartMs)
        : 0;
    const responseLatencyMs =
      turn.responseLatencyMs ??
      (turn.askEndMs != null && turn.answerStartMs != null
        ? Math.max(0, turn.answerStartMs - turn.askEndMs)
        : null);
    const derivedWpm =
      turn.wpm ??
      (durationMs >= 5000 && ling.wordCount > 0
        ? Math.round((ling.wordCount * 60_000) / durationMs)
        : null);
    return {
      turnIdx: turn.turnIdx,
      startMs: turn.answerStartMs ?? turn.askEndMs ?? 0,
      durationMs,
      responseLatencyMs,
      wpm: derivedWpm,
      longPauseCount: turn.longPauseCount ?? 0,
      pauseVarianceMs: turn.pauseVarianceMs ?? null,
      ...ling,
    };
  });

  const latencies = analyzedTurns
    .map((t) => t.responseLatencyMs)
    .filter((v): v is number => v !== null);
  const wpms = analyzedTurns
    .map((t) => t.wpm)
    .filter((v): v is number => v !== null);
  const densities = analyzedTurns
    .filter((t) => t.wordCount >= 15)
    .map((t) => t.lexicalDensity);

  // Merge tab_hidden events from SessionEvent stream as well
  const tabEvents = events.filter((e) => e.type === "tab_hidden");
  const tabTimestamps =
    telemetry.tabSwitchTimestamps.length >= tabEvents.length
      ? telemetry.tabSwitchTimestamps
      : tabEvents.map((e) => e.startMs);
  const totalHiddenMs = Math.max(
    telemetry.totalHiddenMs,
    tabEvents.reduce((s, e) => s + Math.max(0, e.endMs - e.startMs), 0),
  );

  const stats: IntegritySummary["stats"] = {
    tabSwitchCount: tabTimestamps.length,
    focusLossCount: telemetry.focusLossCount,
    pasteCount: telemetry.pasteCount,
    meanResponseLatencyMs: latencies.length
      ? Math.round(mean(latencies)!)
      : null,
    latencyStdDevMs:
      latencies.length >= 2 ? Math.round(deviation(latencies)!) : null,
    meanWpm: wpms.length ? Math.round(mean(wpms)!) : null,
    meanLexicalDensity: densities.length
      ? Math.round(mean(densities)! * 1000) / 1000
      : null,
  };

  // Practice Mode stays strictly non-punitive!
  if (params.kind === "practice") {
    return {
      riskLevel: "clean",
      score: 100,
      flags: [],
      stats,
      disclaimer: PRACTICE_DISCLAIMER,
    };
  }

  const flags: IntegrityFlag[] = [];
  let penalty = 0;

  // 1. Tab switching / visibility loss
  if (tabTimestamps.length >= 2 || totalHiddenMs >= 15_000) {
    const high = tabTimestamps.length >= 3 || totalHiddenMs >= 30_000;
    flags.push({
      code: "tab_switches",
      severity: high ? "high" : "medium",
      title: "Repeated tab switches during interview",
      explanation: `Browser tab lost visibility ${tabTimestamps.length} time(s) for a total of ${(totalHiddenMs / 1000).toFixed(1)}s.`,
      timestampsMs: tabTimestamps,
      evidence: { count: tabTimestamps.length, totalHiddenMs },
    });
    penalty += high ? 25 : 12;
  }

  // 2. Window focus loss (blur)
  if (telemetry.focusLossCount >= 4 && tabTimestamps.length < 2) {
    const blurTimes = telemetry.events
      .filter((e) => e.type === "window_blur")
      .map((e) => e.tMs);
    flags.push({
      code: "focus_loss",
      severity: telemetry.focusLossCount >= 7 ? "medium" : "low",
      title: "Frequent window focus loss",
      explanation: `Interview window lost focus ${telemetry.focusLossCount} times (e.g., clicking a second monitor or external app).`,
      timestampsMs: blurTimes,
      evidence: { focusLossCount: telemetry.focusLossCount },
    });
    penalty += telemetry.focusLossCount >= 7 ? 12 : 6;
  }

  // 3. Clipboard paste detection
  if (telemetry.pasteCount >= 1) {
    const pasteTimes = telemetry.events
      .filter((e) => e.type === "paste")
      .map((e) => e.tMs);
    const high = telemetry.pasteCount >= 3;
    flags.push({
      code: "paste_detected",
      severity: high ? "high" : "medium",
      title: "Clipboard paste activity detected",
      explanation: `${telemetry.pasteCount} paste event(s) logged during the live interview window.`,
      timestampsMs: pasteTimes,
      evidence: { pasteCount: telemetry.pasteCount },
    });
    penalty += high ? 20 : 10;
  }

  // 4. Abnormal uniform multi-second dead air before fluent complex replies
  const delayedComplex = analyzedTurns.filter(
    (t) =>
      t.responseLatencyMs !== null &&
      t.responseLatencyMs >= 4200 &&
      t.wordCount >= 35 &&
      t.lexicalDensity >= 0.45 &&
      t.fillerRate <= 0.03,
  );
  if (delayedComplex.length >= 3) {
    const complexLatencies = delayedComplex.map((t) => t.responseLatencyMs!);
    const meanLat = mean(complexLatencies)!;
    const stdLat = deviation(complexLatencies) ?? 0;
    if (meanLat >= 4500 && stdLat <= 1200) {
      flags.push({
        code: "uniform_dead_air",
        severity: "high",
        title: "Uniform multi-second pause before fluent complex replies",
        explanation: `Across ${delayedComplex.length} complex answers, response latency averaged ${(meanLat / 1000).toFixed(1)}s with unusually tight consistency (SD ${(stdLat / 1000).toFixed(2)}s), followed by dense, low-filler delivery.`,
        timestampsMs: delayedComplex.map((t) => t.startMs),
        evidence: {
          flaggedTurns: delayedComplex.map((t) => t.turnIdx),
          meanLatencyMs: Math.round(meanLat),
          stdDevMs: Math.round(stdLat),
        },
      });
      penalty += 25;
    }
  }

  // 5. Spoken delivery cadence vs. transcript linguistic density (teleprompter reading signal)
  const scriptedTurns = analyzedTurns.filter(
    (t) =>
      t.wordCount >= 35 &&
      t.wpm !== null &&
      t.wpm >= 145 &&
      t.wpm <= 220 &&
      t.lexicalDensity >= 0.52 &&
      t.avgWordLength >= 5.0 &&
      t.fillerRate <= 0.015 &&
      t.longPauseCount === 0 &&
      (t.pauseVarianceMs === null || t.pauseVarianceMs <= 220),
  );
  if (scriptedTurns.length >= 2) {
    const wpmSpread =
      scriptedTurns.length >= 2
        ? (deviation(scriptedTurns.map((t) => t.wpm!)) ?? 0)
        : 0;
    const high = scriptedTurns.length >= 3 && wpmSpread <= 14;
    flags.push({
      code: "teleprompter_cadence",
      severity: high ? "high" : "medium",
      title: "Possible script or teleprompter reading cadence",
      explanation: `${scriptedTurns.length} detailed answers showed unusually steady rapid delivery (${Math.round(mean(scriptedTurns.map((t) => t.wpm!))!)} WPM, zero long pauses, <1.5% fillers) paired with high written-style lexical density (${Math.round(mean(scriptedTurns.map((t) => t.lexicalDensity))! * 100)}%).`,
      timestampsMs: scriptedTurns.map((t) => t.startMs),
      evidence: {
        flaggedTurns: scriptedTurns.map((t) => t.turnIdx),
        meanWpm: Math.round(mean(scriptedTurns.map((t) => t.wpm!))!),
        wpmSpread: Math.round(wpmSpread * 10) / 10,
        meanLexicalDensity:
          Math.round(
            mean(scriptedTurns.map((t) => t.lexicalDensity))! * 1000,
          ) / 1000,
      },
    });
    penalty += high ? 25 : 15;
  }

  // 6. Corroborating multi-face or face-missing events
  const multiFace = events.filter((e) => e.type === "multiple_faces");
  if (multiFace.length > 0) {
    const totalMs = multiFace.reduce(
      (s, e) => s + Math.max(0, e.endMs - e.startMs),
      0,
    );
    if (totalMs >= 5000) {
      flags.push({
        code: "multi_face",
        severity: totalMs >= 10_000 ? "high" : "medium",
        title: "Additional face detected in frame",
        explanation: `More than one face appeared in the camera frame for ${(totalMs / 1000).toFixed(1)}s.`,
        timestampsMs: multiFace.map((e) => e.startMs),
        evidence: { count: multiFace.length, totalMs },
      });
      penalty += totalMs >= 10_000 ? 25 : 12;
    }
  }

  const score = clamp(100 - penalty, 0, 100);
  const highCount = flags.filter((f) => f.severity === "high").length;
  const riskLevel: IntegritySummary["riskLevel"] =
    flags.length === 0
      ? "clean"
      : highCount >= 2 || score <= 55
        ? "elevated"
        : highCount === 1 || score <= 75
          ? "moderate"
          : "low";

  return {
    riskLevel,
    score,
    flags,
    stats,
    disclaimer: HIRING_DISCLAIMER,
  };
}

export function buildTurnLatencyStat(turn: IntegrityTurnInput): TurnLatencyStat {
  const ling = computeLexicalDensity(turn.transcript);
  const answerDurationMs =
    turn.answerStartMs != null && turn.answerEndMs != null
      ? Math.max(0, turn.answerEndMs - turn.answerStartMs)
      : 0;
  return {
    turnIdx: turn.turnIdx,
    responseLatencyMs:
      turn.responseLatencyMs ??
      (turn.askEndMs != null && turn.answerStartMs != null
        ? Math.max(0, turn.answerStartMs - turn.askEndMs)
        : null),
    answerDurationMs,
    wordCount: ling.wordCount,
    wpm: turn.wpm ?? null,
    pauseVarianceMs: turn.pauseVarianceMs ?? null,
    lexicalDensity: ling.lexicalDensity,
  };
}
