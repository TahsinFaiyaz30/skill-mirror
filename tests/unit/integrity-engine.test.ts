import { describe, expect, it } from "vitest";
import {
  analyzeInterviewIntegrity,
  computeLexicalDensity,
  sanitizeIntegrityTelemetry,
} from "@/lib/integrity/engine";

const scriptedDenseReply =
  "Distributed transaction orchestration requires deterministic idempotency keys, saga compensation workflows, bounded backpressure queues, partitioned write-ahead persistence, monotonic fencing tokens, quorum consensus replication, circuit breaker isolation, telemetry correlation identifiers, adaptive concurrency throttling, and zero-downtime schema migrations ensuring strong eventual consistency across microservices architectures.";

const naturalHumanReply =
  "So, um, when we ran into that latency spike, I first looked at the database graphs and, like, noticed one query was doing a full table scan. We added an index, tested it in staging, and then rolled it out carefully while watching error rates drop back down.";

describe("Server-side anti-cheat & integrity engine (Phase 7)", () => {
  it("flags synthetic teleprompter cadence, uniform dead air, tab switches, and paste events in Hiring Mode", () => {
    const summary = analyzeInterviewIntegrity({
      kind: "company",
      telemetry: {
        tabSwitchTimestamps: [12_000, 48_000, 91_000],
        focusLossCount: 5,
        totalHiddenMs: 36_000,
        pasteCount: 2,
        events: [
          { type: "visibility_hidden", tMs: 12_000 },
          { type: "paste", tMs: 49_000 },
          { type: "visibility_hidden", tMs: 48_000 },
          { type: "paste", tMs: 92_000 },
          { type: "visibility_hidden", tMs: 91_000 },
        ],
        turnLatencies: [],
      },
      turns: [
        {
          turnIdx: 1,
          itemKind: "technical",
          askEndMs: 10_000,
          answerStartMs: 15_500, // 5.5s uniform dead air
          answerEndMs: 33_000,
          transcript: scriptedDenseReply,
          wpm: 168,
          responseLatencyMs: 5500,
          longPauseCount: 0,
          pauseVarianceMs: 120,
        },
        {
          turnIdx: 2,
          itemKind: "technical",
          askEndMs: 45_000,
          answerStartMs: 50_800, // 5.8s uniform dead air
          answerEndMs: 68_000,
          transcript: scriptedDenseReply,
          wpm: 171,
          responseLatencyMs: 5800,
          longPauseCount: 0,
          pauseVarianceMs: 110,
        },
        {
          turnIdx: 3,
          itemKind: "behavioral",
          askEndMs: 88_000,
          answerStartMs: 93_400, // 5.4s uniform dead air
          answerEndMs: 111_000,
          transcript: scriptedDenseReply,
          wpm: 166,
          responseLatencyMs: 5400,
          longPauseCount: 0,
          pauseVarianceMs: 130,
        },
      ],
    });

    const codes = summary.flags.map((f) => f.code);
    expect(codes).toContain("tab_switches");
    expect(codes).toContain("paste_detected");
    expect(codes).toContain("uniform_dead_air");
    expect(codes).toContain("teleprompter_cadence");
    expect(summary.riskLevel).toBe("elevated");
    expect(summary.score).toBeLessThanOrEqual(50);
    expect(summary.disclaimer).toContain("never auto-rejects");
  });

  it("produces a clean summary for normal human interview traces", () => {
    const summary = analyzeInterviewIntegrity({
      kind: "company",
      telemetry: {
        tabSwitchTimestamps: [],
        focusLossCount: 1,
        totalHiddenMs: 0,
        pasteCount: 0,
        events: [{ type: "window_blur", tMs: 20_000 }],
        turnLatencies: [],
      },
      turns: [
        {
          turnIdx: 1,
          itemKind: "technical",
          askEndMs: 10_000,
          answerStartMs: 11_800,
          answerEndMs: 36_000,
          transcript: naturalHumanReply,
          wpm: 132,
          responseLatencyMs: 1800,
          longPauseCount: 1,
          pauseVarianceMs: 480,
        },
        {
          turnIdx: 2,
          itemKind: "behavioral",
          askEndMs: 42_000,
          answerStartMs: 45_600,
          answerEndMs: 74_000,
          transcript: naturalHumanReply,
          wpm: 118,
          responseLatencyMs: 3600,
          longPauseCount: 2,
          pauseVarianceMs: 620,
        },
        {
          turnIdx: 3,
          itemKind: "technical",
          askEndMs: 80_000,
          answerStartMs: 81_200,
          answerEndMs: 106_000,
          transcript: naturalHumanReply,
          wpm: 141,
          responseLatencyMs: 1200,
          longPauseCount: 1,
          pauseVarianceMs: 390,
        },
      ],
    });

    expect(summary.riskLevel).toBe("clean");
    expect(summary.score).toBe(100);
    expect(summary.flags).toEqual([]);
  });

  it("keeps Practice Mode strictly non-punitive even with tab switches or scripted answers", () => {
    const practice = analyzeInterviewIntegrity({
      kind: "practice",
      telemetry: {
        tabSwitchTimestamps: [5000, 15000, 25000],
        focusLossCount: 8,
        totalHiddenMs: 45_000,
        pasteCount: 4,
        events: [],
        turnLatencies: [],
      },
      turns: [
        {
          turnIdx: 1,
          itemKind: "technical",
          askEndMs: 1000,
          answerStartMs: 6500,
          answerEndMs: 24000,
          transcript: scriptedDenseReply,
          wpm: 170,
          responseLatencyMs: 5500,
          longPauseCount: 0,
        },
      ],
    });

    expect(practice.riskLevel).toBe("clean");
    expect(practice.score).toBe(100);
    expect(practice.flags).toEqual([]);
    expect(practice.disclaimer).toContain("non-punitive");
  });

  it("sanitizes non-monotonic / negative timestamps and measures lexical density accurately", () => {
    const clean = sanitizeIntegrityTelemetry({
      tabSwitchTimestamps: [9000, -50, 2000],
      focusLossCount: -3,
      totalHiddenMs: -100,
      pasteCount: 0,
      events: [
        { type: "paste", tMs: 5000 },
        { type: "window_blur", tMs: -10 },
        { type: "window_blur", tMs: 1000 },
      ],
      turnLatencies: [],
    });
    expect(clean.tabSwitchTimestamps).toEqual([2000, 9000]);
    expect(clean.focusLossCount).toBe(1);
    expect(clean.pasteCount).toBe(1);
    expect(clean.events.map((e) => e.tMs)).toEqual([1000, 5000]);

    const dense = computeLexicalDensity(scriptedDenseReply);
    const casual = computeLexicalDensity(naturalHumanReply);
    expect(dense.lexicalDensity).toBeGreaterThan(casual.lexicalDensity);
    expect(casual.fillerRate).toBeGreaterThan(dense.fillerRate);
  });
});
