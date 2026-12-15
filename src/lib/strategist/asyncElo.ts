import type { InterviewConfig, TurnScores } from "@/types/interview";
import { updateTheta } from "./elo";
import { applyStaircase, finishAtCap } from "./staircase";
import type { Item, StrategistState } from "./state";

export type PendingAsyncScore = {
  turnIdx: number;
  item: Pick<
    Item,
    "kind" | "competencyKey" | "level" | "source" | "parentSource" | "followUpType"
  >;
  scores: TurnScores;
};

/**
 * Deterministic, order-preserving coordinator for decoupled async rubric scoring & Elo updates.
 *
 * When live turn-taking advances immediately without waiting for heavy LLM rubric evaluation,
 * async scoring tasks may finish out of order (e.g., Turn 3 finishes before Turn 2).
 * `AsyncEloCoordinator` buffers completed evaluations and applies `updateTheta` + `stepStaircase`
 * strictly in monotonic `turnIdx` order so ability estimates (`theta`) and difficulty ladders
 * (`L1-L5`) remain 100% deterministic.
 */
export class AsyncEloCoordinator {
  private readonly expectedQueue: number[] = [];
  private readonly completed = new Map<number, PendingAsyncScore>();
  private readonly appliedOrder: number[] = [];
  private state: StrategistState;
  private readonly config: InterviewConfig;

  constructor(initialState: StrategistState, config: InterviewConfig) {
    this.state = structuredClone(initialState);
    this.config = config;
  }

  get currentState(): StrategistState {
    return this.state;
  }

  get appliedTurnIndices(): readonly number[] {
    return this.appliedOrder;
  }

  get pendingTurnIndices(): readonly number[] {
    return [...this.expectedQueue];
  }

  /** Registers a turn whose full Zod rubric evaluation has been dispatched asynchronously. */
  registerPendingTurn(turnIdx: number) {
    if (
      !this.expectedQueue.includes(turnIdx) &&
      !this.appliedOrder.includes(turnIdx)
    ) {
      this.expectedQueue.push(turnIdx);
      this.expectedQueue.sort((a, b) => a - b);
    }
  }

  /**
   * Records a completed async evaluation and drains all contiguous ready turns in strict
   * monotonic `turnIdx` order, updating `theta` and `L1-L5` difficulty for the next turn.
   */
  resolveEvaluation(entry: PendingAsyncScore): {
    applied: number[];
    state: StrategistState;
  } {
    if (!this.expectedQueue.includes(entry.turnIdx)) {
      this.registerPendingTurn(entry.turnIdx);
    }
    this.completed.set(entry.turnIdx, entry);

    const applied: number[] = [];
    while (
      this.expectedQueue.length > 0 &&
      this.completed.has(this.expectedQueue[0])
    ) {
      const nextIdx = this.expectedQueue.shift()!;
      const ready = this.completed.get(nextIdx)!;
      this.completed.delete(nextIdx);
      this.applyOne(ready);
      this.appliedOrder.push(nextIdx);
      applied.push(nextIdx);
    }
    return { applied, state: this.state };
  }

  private applyOne(entry: PendingAsyncScore) {
    const { item, scores } = entry;
    const historyItem = this.state.history.find(
      (h) => h.turnIdx === entry.turnIdx,
    );
    if (historyItem) {
      historyItem.total = scores.total;
      historyItem.outcome = scores.outcome;
    }
    if (
      item.kind !== "technical" ||
      !item.competencyKey ||
      item.level == null ||
      scores.scoringFailed
    ) {
      return;
    }
    const comp = this.state.technical.comps[item.competencyKey];
    if (!comp) return;

    comp.theta = updateTheta(comp.theta, item.level, scores.total);
    const parent = item.parentSource ?? item.source;
    if (parent === "ai_plan" && this.config.mode !== "scripted") {
      if (item.followUpType !== "strong") {
        let updated = applyStaircase(
          comp,
          item.level,
          scores.outcome === "pass" ? "pass" : "fail",
        );
        updated = finishAtCap(updated, this.config.techMaxItems);
        this.state.technical.comps[item.competencyKey] = updated;
      }
    }
  }
}

/**
 * Splits a multi-sentence interviewer response into natural sentence chunks
 * for low-latency sentence-level streaming TTS (first sentence starts playing
 * while subsequent sentences are synthesized in parallel).
 */
export function splitIntoSentences(text: string): string[] {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (!cleaned) return [];
  const raw = cleaned.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) ?? [cleaned];
  const merged: string[] = [];
  for (const part of raw) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // Avoid ultra-short orphan fragments like "Great." by combining if < 18 chars
    if (merged.length > 0 && trimmed.length < 18) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${trimmed}`;
    } else {
      merged.push(trimmed);
    }
  }
  return merged;
}
