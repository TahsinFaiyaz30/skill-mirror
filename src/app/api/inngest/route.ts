import { handleInngestEvent, inngestManifest } from "@/lib/jobs/inngest";
import { json, route } from "@/lib/utils/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const GET = route(async () => json(inngestManifest()));

export const PUT = route(async () =>
  json({ synced: true, ...inngestManifest() }),
);

export const POST = route(async (request) => handleInngestEvent(request));
