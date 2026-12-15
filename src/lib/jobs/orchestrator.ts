import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, type Database } from "@/lib/db";
import { interviewSessions, reports } from "@/lib/db/schema";
import { publicEnv, serverEnv } from "@/lib/config/env";
import { processInterview } from "@/lib/report/pipeline";

export type StepOptions = {
  retries?: number;
  baseDelayMs?: number;
};

export interface StepRunner {
  run<T>(
    stepId: string,
    fn: () => Promise<T>,
    options?: StepOptions,
  ): Promise<T>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Local durable step runner with idempotent memoization per run and exponential backoff retries.
 * Mirrors Inngest's `step.run(id, fn)` contract so local dev, mock mode, and production Inngest
 * share identical orchestration logic.
 */
export class LocalStepRunner implements StepRunner {
  readonly completedSteps = new Map<string, unknown>();
  readonly attempts = new Map<string, number>();

  constructor(private sleep: (ms: number) => Promise<void> = defaultSleep) {}

  async run<T>(
    stepId: string,
    fn: () => Promise<T>,
    options: StepOptions = {},
  ): Promise<T> {
    if (this.completedSteps.has(stepId)) {
      return this.completedSteps.get(stepId) as T;
    }
    const maxRetries = Math.max(0, options.retries ?? 2);
    const baseDelayMs = options.baseDelayMs ?? 150;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      this.attempts.set(stepId, attempt);
      try {
        const result = await fn();
        this.completedSteps.set(stepId, result);
        return result;
      } catch (error) {
        lastError = error;
        if (attempt <= maxRetries) {
          await this.sleep(baseDelayMs * 2 ** (attempt - 1));
        }
      }
    }
    throw lastError;
  }
}

export const DURABLE_JOB_EVENT = "interview/processing.requested";
export const DURABLE_JOB_ID = "skillmirror-process-interview";

export type EnqueueResult = {
  queued: boolean;
  driver: "inngest" | "local";
  jobId: string;
};

const activeLocalJobs = new Map<string, Promise<unknown>>();

export async function waitForLocalJobs() {
  const pending = [...activeLocalJobs.values()];
  if (pending.length) {
    await Promise.allSettled(pending);
  }
}

export function activeLocalJobCount() {
  return activeLocalJobs.size;
}

/**
 * Executes the full post-interview processing pipeline through a durable StepRunner.
 * Loops cleanly if `processInterview` yields due to per-invocation budget limits,
 * ensuring 10- and 20-minute interviews finish reliably across discrete steps.
 */
export async function runDurableInterviewPipeline(
  database: Database,
  sessionId: string,
  runner: StepRunner = new LocalStepRunner(),
  options: { maxRounds?: number; retriesPerRound?: number } = {},
) {
  const maxRounds = Math.max(1, options.maxRounds ?? 12);
  const retries = options.retriesPerRound ?? 2;

  const session = await runner.run(
    `load-session:${sessionId}`,
    async () => {
      const [row] = await database
        .select()
        .from(interviewSessions)
        .where(eq(interviewSessions.id, sessionId));
      return row ?? null;
    },
    { retries },
  );

  if (!session) {
    return { status: "failed" as const, error: "Session not found." };
  }
  if (session.status === "completed") {
    return {
      status: "completed" as const,
      progress: 100,
      step: "finalize",
      busy: false,
    };
  }

  // Ensure a queued report record exists before executing steps.
  await runner.run(
    `ensure-report:${sessionId}`,
    async () => {
      await database
        .insert(reports)
        .values({ sessionId, status: "queued" })
        .onConflictDoNothing();
      return true;
    },
    { retries },
  );

  let lastResult: Awaited<ReturnType<typeof processInterview>> = {
    status: "queued",
    progress: 0,
    step: "verify_media",
    busy: false,
  };

  for (let round = 1; round <= maxRounds; round++) {
    const [latest] = await database
      .select()
      .from(interviewSessions)
      .where(eq(interviewSessions.id, sessionId));
    if (!latest) break;
    if (latest.status === "completed") {
      return {
        status: "completed" as const,
        progress: 100,
        step: "finalize",
        busy: false,
      };
    }

    lastResult = await runner.run(
      `process-round-${round}:${sessionId}`,
      async () => {
        const res = await processInterview(database, latest);
        if (res.status === "failed") {
          throw new Error("Pipeline round failed");
        }
        return res;
      },
      { retries },
    );

    if (
      lastResult.status === "completed" ||
      lastResult.busy ||
      lastResult.status === "running"
    ) {
      break;
    }
  }

  return lastResult;
}

/**
 * Enqueues post-interview processing without blocking the HTTP response.
 * - If `INNGEST_EVENT_KEY` is configured in non-mock mode, publishes an event to Inngest.
 * - Otherwise runs asynchronously in a deduplicated local background queue so
 *   `NEXT_PUBLIC_AI_MODE=mock` and local development work out of the box.
 */
export async function enqueueInterviewProcessing(
  sessionId: string,
  options: { database?: Database; fetchImpl?: typeof fetch } = {},
): Promise<EnqueueResult> {
  const jobId = randomUUID();
  const env = serverEnv();
  const eventKey = env.INNGEST_EVENT_KEY;

  if (eventKey && publicEnv.aiMode !== "mock") {
    const endpoint =
      env.INNGEST_EVENT_API_URL ?? `https://inn.gs/e/${encodeURIComponent(eventKey)}`;
    const fetchImpl = options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: jobId,
          name: DURABLE_JOB_EVENT,
          data: { sessionId, jobId },
          ts: Date.now(),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) {
        return { queued: true, driver: "inngest", jobId };
      }
      console.warn("Inngest enqueue returned non-2xx, falling back to local runner", {
        status: response.status,
        sessionId,
      });
    } catch (error) {
      console.warn("Inngest enqueue failed, falling back to local runner", {
        error: error instanceof Error ? error.message : "unknown",
        sessionId,
      });
    }
  }

  if (!activeLocalJobs.has(sessionId)) {
    const task = new Promise<void>((resolve) => {
      setTimeout(() => {
        void (async () => {
          try {
            const database = options.database ?? (await db());
            await runDurableInterviewPipeline(database, sessionId);
          } catch (error) {
            console.error("SkillMirror background job error", {
              sessionId,
              error: error instanceof Error ? error.message : "unknown",
            });
          } finally {
            activeLocalJobs.delete(sessionId);
            resolve();
          }
        })();
      }, 0);
    });
    activeLocalJobs.set(sessionId, task);
  }

  return { queued: true, driver: "local", jobId };
}
