import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { serverEnv } from "@/lib/config/env";
import {
  DURABLE_JOB_EVENT,
  DURABLE_JOB_ID,
  LocalStepRunner,
  runDurableInterviewPipeline,
} from "./orchestrator";

const inngestEventSchema = z.object({
  name: z.literal(DURABLE_JOB_EVENT),
  data: z.object({
    sessionId: z.string().uuid(),
    jobId: z.string().optional(),
  }),
});

export function signInngestRequest(
  rawBody: string,
  signingKey: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
) {
  const mac = createHmac("sha256", signingKey)
    .update(`${rawBody}${timestampSec}`)
    .digest("hex");
  return `t=${timestampSec}&s=${mac}`;
}

export function verifyInngestSignature(
  rawBody: string,
  header: string | null,
  signingKey: string,
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split("&").map((kv) => kv.split("=") as [string, string]),
  );
  const ts = Number(parts.t);
  const sig = parts.s;
  if (!Number.isFinite(ts) || !sig) return false;
  const expected = createHmac("sha256", signingKey)
    .update(`${rawBody}${ts}`)
    .digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function inngestManifest() {
  return {
    appId: "skill-mirror",
    framework: "nextjs",
    functions: [
      {
        id: DURABLE_JOB_ID,
        name: "Process Interview Pipeline",
        triggers: [{ event: DURABLE_JOB_EVENT }],
        retries: 3,
      },
    ],
  };
}

export async function handleInngestEvent(request: Request) {
  const rawBody = await request.text();
  const signingKey = serverEnv().INNGEST_SIGNING_KEY;
  if (signingKey) {
    const sig = request.headers.get("x-inngest-signature");
    if (!verifyInngestSignature(rawBody, sig, signingKey)) {
      return Response.json(
        { error: "Invalid Inngest signature." },
        { status: 401 },
      );
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const envelope =
    parsedJson &&
    typeof parsedJson === "object" &&
    "event" in parsedJson &&
    (parsedJson as { event?: unknown }).event
      ? (parsedJson as { event: unknown }).event
      : parsedJson;

  const parsed = inngestEventSchema.safeParse(envelope);
  if (!parsed.success) {
    return Response.json(
      { error: "Unsupported or invalid Inngest event payload." },
      { status: 400 },
    );
  }

  const database = await db();
  const runner = new LocalStepRunner();
  const result = await runDurableInterviewPipeline(
    database,
    parsed.data.data.sessionId,
    runner,
  );
  return Response.json({
    ok: true,
    functionId: DURABLE_JOB_ID,
    sessionId: parsed.data.data.sessionId,
    result,
    stepsExecuted: [...runner.completedSteps.keys()],
  });
}
