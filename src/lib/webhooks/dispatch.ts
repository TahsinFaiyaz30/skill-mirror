import { eq } from "drizzle-orm";
import type { Database } from "@/lib/db";
import {
  openings,
  webhookDeliveries,
  type SessionRow,
} from "@/lib/db/schema";
import { publicEnv } from "@/lib/config/env";
import type { ReportData } from "@/types/report";
import {
  signWebhookPayload,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "./sign";

export type WebhookEventType = "interview.completed" | "scorecard.ready";

export type WebhookDeliveryOptions = {
  maxAttempts?: number;
  baseBackoffMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function deliverWebhookWithRetries(
  database: Database,
  params: {
    orgId: string;
    openingId: string | null;
    sessionId: string | null;
    eventType: WebhookEventType;
    targetUrl: string;
    secret: string;
    payload: Record<string, unknown>;
  },
  options: WebhookDeliveryOptions = {},
): Promise<{
  deliveryId: string;
  status: "delivered" | "failed";
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
}> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseBackoffMs = options.baseBackoffMs ?? 250;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;

  const [created] = await database
    .insert(webhookDeliveries)
    .values({
      orgId: params.orgId,
      openingId: params.openingId,
      sessionId: params.sessionId,
      eventType: params.eventType,
      targetUrl: params.targetUrl,
      payload: params.payload,
      status: "pending",
      attempts: 0,
    })
    .returning({ id: webhookDeliveries.id });

  const rawBody = JSON.stringify(params.payload);
  let attempts = 0;
  let lastStatusCode: number | null = null;
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    const { signature, timestamp } = signWebhookPayload(rawBody, params.secret);
    try {
      const response = await fetchImpl(params.targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "SkillMirror-Webhooks/2.0",
          [WEBHOOK_SIGNATURE_HEADER]: signature,
          [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
          "X-SkillMirror-Event": params.eventType,
          "X-SkillMirror-Delivery": created.id,
        },
        body: rawBody,
        signal: AbortSignal.timeout(10_000),
      });
      lastStatusCode = response.status;
      if (response.ok) {
        const now = new Date();
        await database
          .update(webhookDeliveries)
          .set({
            status: "delivered",
            attempts,
            lastStatusCode,
            lastError: null,
            nextRetryAt: null,
            deliveredAt: now,
          })
          .where(eq(webhookDeliveries.id, created.id));
        return {
          deliveryId: created.id,
          status: "delivered",
          attempts,
          lastStatusCode,
          lastError: null,
        };
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Network error";
    }

    const delayMs = baseBackoffMs * 2 ** (attempt - 1);
    const nextRetry = attempt < maxAttempts ? new Date(Date.now() + delayMs) : null;
    await database
      .update(webhookDeliveries)
      .set({
        status: attempt < maxAttempts ? "pending" : "failed",
        attempts,
        lastStatusCode,
        lastError,
        nextRetryAt: nextRetry,
      })
      .where(eq(webhookDeliveries.id, created.id));

    if (attempt < maxAttempts) {
      await sleepImpl(delayMs);
    }
  }

  return {
    deliveryId: created.id,
    status: "failed",
    attempts,
    lastStatusCode,
    lastError,
  };
}

export async function dispatchOpeningWebhooks(
  database: Database,
  session: SessionRow,
  report: ReportData,
  options: WebhookDeliveryOptions = {},
) {
  if (!session.openingId || !session.orgId || session.kind !== "company") return [];
  const [opening] = await database
    .select({
      id: openings.id,
      title: openings.title,
      orgId: openings.orgId,
      hiringSafeMode: openings.hiringSafeMode,
      blindReviewEnabled: openings.blindReviewEnabled,
      webhookUrl: openings.webhookUrl,
      webhookSecret: openings.webhookSecret,
    })
    .from(openings)
    .where(eq(openings.id, session.openingId));
  if (!opening?.webhookUrl) return [];
  const secret = opening.webhookSecret || "skillmirror-default-webhook-secret";

  const basePayload = {
    event: "scorecard.ready" as WebhookEventType,
    timestamp: new Date().toISOString(),
    opening: {
      id: opening.id,
      title: opening.title,
      hiringSafeMode: opening.hiringSafeMode,
      blindReviewEnabled: opening.blindReviewEnabled,
    },
    session: {
      id: session.id,
      status: "completed",
      completedAt: new Date().toISOString(),
      overallScore: report.headline.overallScore,
      recommendation: report.headline.recommendation,
      cohortPercentile: report.cohortPercentile ?? null,
      integrityBadge: report.headline.integrityBadge,
    },
  };

  if (
    (publicEnv.aiMode === "mock" ||
      process.env.NEXT_PUBLIC_AI_MODE === "mock" ||
      session.aiMode === "mock") &&
    !options.fetchImpl
  ) {
    // In mock mode without a custom fetch, log delivery rows without external HTTP traffic.
    const results = [];
    for (const eventType of ["interview.completed", "scorecard.ready"] as const) {
      const payload = { ...basePayload, event: eventType };
      const [row] = await database
        .insert(webhookDeliveries)
        .values({
          orgId: opening.orgId,
          openingId: opening.id,
          sessionId: session.id,
          eventType,
          targetUrl: opening.webhookUrl,
          payload,
          status: "delivered",
          attempts: 1,
          lastStatusCode: 200,
          deliveredAt: new Date(),
        })
        .returning({ id: webhookDeliveries.id });
      results.push({
        deliveryId: row.id,
        status: "delivered" as const,
        attempts: 1,
        lastStatusCode: 200,
        lastError: null,
      });
    }
    return results;
  }

  const results = [];
  for (const eventType of ["interview.completed", "scorecard.ready"] as const) {
    results.push(
      await deliverWebhookWithRetries(
        database,
        {
          orgId: opening.orgId,
          openingId: opening.id,
          sessionId: session.id,
          eventType,
          targetUrl: opening.webhookUrl,
          secret,
          payload: { ...basePayload, event: eventType },
        },
        options,
      ),
    );
  }
  return results;
}
