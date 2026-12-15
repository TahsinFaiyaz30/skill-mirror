import { describe, expect, it } from "vitest";
import {
  clearRubricTemplateCacheForTest,
  getCachedBaseRubricTemplate,
  rubricTemplateCacheSize,
} from "@/lib/ai/rubricTemplates";
import {
  AsyncEloCoordinator,
  splitIntoSentences,
} from "@/lib/strategist/asyncElo";
import { updateTheta } from "@/lib/strategist/elo";
import { startInterview } from "@/lib/strategist/engine";
import { buildScores, mockP4 } from "@/lib/strategist/scoring";
import { buildSessionConfig } from "@/lib/config/sessionConfig";
import { mockBlueprint, mockLadder } from "@/lib/ai/mock/fixtures";
import { assembleChunkManifest } from "@/lib/recording/chunkedAudio";

describe("Low-latency interview workflow optimizations (Phase 5)", () => {
  it("caches base rubric templates by role family for fast plan initialization", () => {
    clearRubricTemplateCacheForTest();
    expect(rubricTemplateCacheSize()).toBe(0);

    const first = getCachedBaseRubricTemplate("software_engineering");
    const second = getCachedBaseRubricTemplate("software_engineering");
    expect(first).toBe(second); // same cached object reference
    expect(first.defaultCompetencies).toEqual([
      "system_design",
      "dsa",
      "backend_apis",
    ]);
    expect(Object.keys(first.ladders.dsa)).toEqual(["1", "2", "3", "4", "5"]);

    const pm = getCachedBaseRubricTemplate("product");
    expect(pm.defaultCompetencies).toContain("product_sense");
    expect(rubricTemplateCacheSize()).toBe(2);
  });

  it("splits multi-sentence interviewer directives cleanly for sentence-level streaming TTS", () => {
    const sentences = splitIntoSentences(
      "Thanks for walking through that architecture. How would you handle a sudden 10x spike in writes? Be specific about backpressure and storage limits.",
    );
    expect(sentences).toEqual([
      "Thanks for walking through that architecture.",
      "How would you handle a sudden 10x spike in writes?",
      "Be specific about backpressure and storage limits.",
    ]);

    // Short ack gets merged with the adjacent sentence so TTS doesn't waste a round-trip
    expect(splitIntoSentences("Got it. What metric moved most?")).toEqual([
      "Got it.",
      "What metric moved most?",
    ]);
    expect(
      splitIntoSentences("Let's dive into your database indexing strategy. Ready?"),
    ).toEqual(["Let's dive into your database indexing strategy. Ready?"]);
  });

  it("applies out-of-order async Elo updates strictly in monotonic turn order", () => {
    const config = buildSessionConfig("practice", {
      lengthMinutes: 10,
      voiceName: "Kore",
    });
    const bp = mockBlueprint(config, "software_engineering");
    const plan = {
      ...bp,
      expected_level: 3,
      technical: [
        {
          ...bp.technical[0],
          key: "dsa" as const,
          start_level: 2,
          ladder: mockLadder("dsa"),
        },
      ],
    };
    const initial = startInterview({
      config,
      plan,
      firstName: "Jamie",
      company: "Northstar",
      roleTitle: "Backend Engineer",
    });
    const startTheta = initial.technical.comps.dsa.theta;

    const coordinator = new AsyncEloCoordinator(initial, config);
    coordinator.registerPendingTurn(2);
    coordinator.registerPendingTurn(3);

    const strongScores = buildScores(
      "technical",
      mockP4("I designed a bounded queue with measured p99 latency.").output,
      "mock",
      "balanced",
      { mockTotal: 3.5 },
    );
    const weakScores = buildScores(
      "technical",
      mockP4("Not sure.").output,
      "mock",
      "balanced",
      { mockTotal: 1.2 },
    );

    // Turn 3 finishes BEFORE Turn 2 — must buffer Turn 3 and wait for Turn 2
    const res3 = coordinator.resolveEvaluation({
      turnIdx: 3,
      item: {
        kind: "technical",
        competencyKey: "dsa",
        level: 3,
        source: "ai_plan",
      },
      scores: weakScores,
    });
    expect(res3.applied).toEqual([]);
    expect(coordinator.currentState.technical.comps.dsa.theta).toBe(startTheta);

    // Now Turn 2 finishes -> BOTH Turn 2 and Turn 3 apply in exact [2, 3] order!
    const res2 = coordinator.resolveEvaluation({
      turnIdx: 2,
      item: {
        kind: "technical",
        competencyKey: "dsa",
        level: 2,
        source: "ai_plan",
      },
      scores: strongScores,
    });
    expect(res2.applied).toEqual([2, 3]);
    expect(coordinator.appliedTurnIndices).toEqual([2, 3]);
    expect(coordinator.pendingTurnIndices).toEqual([]);

    // Verify exact theta matches sequential updateTheta(updateTheta(start, 2, 3.5), 3, 1.2)
    const expectedTheta = updateTheta(
      updateTheta(startTheta, 2, strongScores.total),
      3,
      weakScores.total,
    );
    expect(coordinator.currentState.technical.comps.dsa.theta).toBeCloseTo(
      expectedTheta,
      8,
    );
  });

  it("assembles ordered audio chunk manifests, deduplicates retries, and detects gaps", () => {
    const manifest = assembleChunkManifest([
      {
        chunkIndex: 2,
        storagePath: "u/s/audio/chunk-002.webm",
        startMs: 90000,
        endMs: 120000,
        durationMs: 30000,
        bytes: 12000,
        turnIdx: 3,
        status: "uploaded",
      },
      {
        chunkIndex: 0,
        storagePath: "u/s/audio/chunk-000.webm",
        startMs: 0,
        endMs: 45000,
        durationMs: 45000,
        bytes: 18000,
        turnIdx: 1,
        status: "failed",
      },
      {
        chunkIndex: 0,
        storagePath: "u/s/audio/chunk-000.webm",
        startMs: 0,
        endMs: 45000,
        durationMs: 45000,
        bytes: 18500,
        turnIdx: 1,
        status: "assembled",
      },
      {
        chunkIndex: 1,
        storagePath: "u/s/audio/chunk-001.webm",
        startMs: 45000,
        endMs: 90000,
        durationMs: 45000,
        bytes: 19000,
        turnIdx: 2,
        status: "uploaded",
      },
    ]);

    expect(manifest.complete).toBe(true);
    expect(manifest.missingIndices).toEqual([]);
    expect(manifest.chunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2]);
    expect(manifest.chunks[0].status).toBe("assembled");
    expect(manifest.totalDurationMs).toBe(120000);
    expect(manifest.totalBytes).toBe(49500);

    // Missing chunk 1 is accurately reported
    const gapped = assembleChunkManifest([
      {
        chunkIndex: 0,
        storagePath: "u/s/audio/chunk-000.webm",
        startMs: 0,
        endMs: 45000,
        durationMs: 45000,
        bytes: 18000,
        turnIdx: 1,
        status: "uploaded",
      },
      {
        chunkIndex: 2,
        storagePath: "u/s/audio/chunk-002.webm",
        startMs: 90000,
        endMs: 120000,
        durationMs: 30000,
        bytes: 12000,
        turnIdx: 2,
        status: "uploaded",
      },
    ]);
    expect(gapped.complete).toBe(false);
    expect(gapped.missingIndices).toEqual([1]);
  });
});
